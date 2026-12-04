import { validateInput } from './input.js';
import { buildTimeline } from './timeline.js';
import {
  buildTransitions,
  buildNotificationPlan,
  DryRunDispatcher,
  normalizeLegacySends,
  auditNotificationCoverage,
} from './notifications.js';
import { computeBudgetImpact, computeLegacyBudget } from './budget.js';
import { buildRecoveryOrder } from './recovery.js';
import { SEVERITY_RANK } from './policy.js';

const TOOL_VERSION = '1.0.0';

export function runValidation(input) {
  validateInput(input);

  const incidentId = input.incident?.id ?? 'INC-UNKNOWN';
  const legacySystem = input.legacySystem ?? {};

  const timeline = buildTimeline(input);
  const transitions = buildTransitions(timeline);
  const plan = buildNotificationPlan({
    incidentId,
    routing: input.notificationRouting,
    transitions,
  });

  const dispatcher = new DryRunDispatcher();
  dispatcher.dispatchAll(plan.records);

  // 重复升级事件会再次产生投递意图；用同一幂等键重放，验证重复通知被抑制。
  for (const duplicateEventId of timeline.duplicateEventIds) {
    const stageId = timeline.eventStageMap[duplicateEventId];
    const transition = transitions.find((item) => item.stageId === stageId);
    if (!transition) {
      continue;
    }
    const recipients = input.notificationRouting[transition.severity] ?? [];
    const duplicateEvent = input.incidentEvents.find((event) => event.id === duplicateEventId);
    for (const recipient of recipients) {
      dispatcher.dispatch({
        key: `${incidentId}::${stageId}::${recipient.recipientId}`,
        incidentId,
        stageId,
        severity: transition.severity,
        recipientId: recipient.recipientId,
        sourceEventId: duplicateEventId,
        at: duplicateEvent?.at ?? transition.at,
      });
    }
  }

  const dispatchSummary = dispatcher.summary();

  const legacySends = normalizeLegacySends(legacySystem.sentNotifications);
  const lockedSeverity = legacySystem.lockedSeverity ?? timeline.stages[0]?.severity ?? 'SEV-3';
  const notificationAudit = auditNotificationCoverage(plan.records, legacySends, timeline, lockedSeverity);

  const budget = computeBudgetImpact(input, timeline);
  const budgetAudit = computeLegacyBudget(budget, legacySystem);
  const recovery = buildRecoveryOrder(input, timeline);

  const legacyStickyWrongLevels = timeline.stages
    .map((stage) => ({
      kind: 'legacy-sticky-severity',
      code: 'WRONG_LEVEL_LEGACY_STICKY',
      stageId: stage.id,
      stageIndex: stage.index,
      at: stage.startAt,
      expectedSeverity: stage.severity,
      actualSeverity: lockedSeverity,
      differs: stage.severity !== lockedSeverity,
      detail: `旧通知/预算系统把等级粘滞在初始 ${lockedSeverity}，而范围策略判定该阶段为 ${stage.severity}`,
    }))
    .filter((item) => item.differs)
    .map(({ differs, ...rest }) => rest);

  const assertedWrongLevels = timeline.assertedMismatches.map((mismatch) => ({
    ...mismatch,
    code: 'WRONG_LEVEL_ASSERTED_BY_EVENT',
    actualSeverity: mismatch.assertedSeverity,
    detail: `事件携带的等级 ${mismatch.assertedSeverity} 与影响范围策略判定的 ${mismatch.expectedSeverity} 不一致（常见于晚到的旧状态回写）`,
  }));

  const wrongLevels = [...legacyStickyWrongLevels, ...assertedWrongLevels];

  const severityPath = timeline.stages.map((stage) => stage.severity);
  const highestSeverity = severityPath.reduce((best, current) =>
    SEVERITY_RANK[current] < SEVERITY_RANK[best] ? current : best,
  severityPath[0] ?? 'SEV-4');

  const missedEscalation = notificationAudit.missed.filter((record) => record.trigger === 'escalated');

  const findings = buildFindings({
    wrongLevels,
    notificationAudit,
    timeline,
    dispatchSummary,
    budgetAudit,
    recovery,
    plan,
    lockedSeverity,
  });

  const stageViews = timeline.stages.map(({ startMs, endMs, ...view }) => view);

  return {
    ok: true,
    toolVersion: TOOL_VERSION,
    incident: {
      id: incidentId,
      title: input.incident?.title ?? null,
      owner: input.incident?.owner ?? null,
    },
    window: timeline.window,
    summary: {
      stageCount: timeline.stages.length,
      severityPath,
      highestSeverity,
      transitionCount: transitions.length,
      requiredNotificationCount: plan.records.length,
      dryRunDeliveryCount: dispatchSummary.deliveryCount,
      suppressedDuplicateAttemptCount: dispatchSummary.suppressedCount,
      duplicateUpgradeGroupCount: timeline.duplicateGroups.length,
      duplicateUpgradeEventCount: timeline.duplicateEventIds.length,
      missedNotificationCount: notificationAudit.missed.length,
      missedEscalationNotificationCount: missedEscalation.length,
      staleLegacySendCount: notificationAudit.staleLegacySends.length,
      wrongLevelCount: wrongLevels.length,
      lateWritebackCount: timeline.lateArrivals.length,
      recoveryMilestoneCount: recovery.order.length,
      recoveryPhaseCount: recovery.phases.length,
      correctBudgetErrorSeconds: budget.totals.incidentErrorSeconds,
      legacyBudgetErrorSeconds: budgetAudit.totals.incidentErrorSeconds,
      budgetUnderreportedSeconds: budgetAudit.underreportedTotalSeconds,
      notificationMode: 'dry-run',
    },
    stages: stageViews,
    severityAudit: {
      lockedLegacySeverity: lockedSeverity,
      wrongLevels,
      legacyStickyWrongLevels,
      assertedMismatches: assertedWrongLevels,
      duplicateGroups: timeline.duplicateGroups,
    },
    notifications: {
      deliveryMode: 'dry-run',
      doesNotSendRealNotifications: true,
      note: '本工具只生成通知计划与幂等投递记录，不调用 PagerDuty/Slack/邮件/短信等任何外部渠道',
      requiredCount: plan.records.length,
      required: plan.records,
      deliveries: dispatchSummary.deliveries,
      suppressedAttempts: dispatchSummary.suppressedAttempts,
      suppressedCount: dispatchSummary.suppressedCount,
      routingGaps: plan.routingGaps,
    },
    notificationAudit: {
      legacySendCount: notificationAudit.legacySendCount,
      coveredCount: notificationAudit.coveredCount,
      missed: notificationAudit.missed,
      staleLegacySends: notificationAudit.staleLegacySends,
      coverageByStage: notificationAudit.coverageByStage,
    },
    budget,
    budgetAudit,
    recovery,
    lateWritebacks: timeline.lateArrivals,
    findings,
  };
}

function buildFindings(context) {
  const {
    wrongLevels,
    notificationAudit,
    timeline,
    dispatchSummary,
    budgetAudit,
    recovery,
    plan,
    lockedSeverity,
  } = context;
  const findings = [];

  for (const item of wrongLevels) {
    findings.push({
      code: item.code,
      severity: 'high',
      message:
        item.kind === 'legacy-sticky-severity'
          ? `${item.stageId}（${item.at}）正确等级为 ${item.expectedSeverity}，旧系统仍按 ${item.actualSeverity} 计算`
          : `${item.eventId}（${item.at}）携带等级 ${item.assertedSeverity}，与范围判定 ${item.expectedSeverity} 冲突`,
      refs: [item.stageId, item.eventId].filter(Boolean),
    });
  }

  if (notificationAudit.missed.length > 0) {
    const escalationMissed = notificationAudit.missed.filter((record) => record.trigger === 'escalated');
    findings.push({
      code: 'MISSED_NOTIFICATION',
      severity: 'critical',
      message: `发现 ${notificationAudit.missed.length} 条漏通知，其中升级阶段 ${escalationMissed.length} 条；漏通知对象：${[...new Set(notificationAudit.missed.map((record) => record.name))].join('、')}`,
      refs: notificationAudit.missed.map((record) => record.recipientId),
    });
  }

  if (timeline.duplicateGroups.length > 0) {
    findings.push({
      code: 'DUPLICATE_UPGRADE_COLLAPSED',
      severity: 'info',
      message: `识别并合并 ${timeline.duplicateGroups.length} 组重复升级事件（${timeline.duplicateGroups
        .map((group) => `${group.changeId} 的 ${group.duplicateEventIds.join(', ')}`)
        .join('；')}），每个阶段-接收对象只生成一条通知`,
      refs: timeline.duplicateGroups.map((group) => group.changeId),
    });
  }

  if (dispatchSummary.suppressedCount > 0) {
    findings.push({
      code: 'DUPLICATE_NOTIFICATION_SUPPRESSED',
      severity: 'info',
      message: `幂等层抑制 ${dispatchSummary.suppressedCount} 次重复通知投递尝试，无重复通知发出`,
      refs: dispatchSummary.suppressedAttempts.map((attempt) => attempt.sourceEventId).filter(Boolean),
    });
  }

  for (const late of timeline.lateArrivals) {
    findings.push({
      code: 'LATE_WRITEBACK_REORDERED',
      severity: 'medium',
      message: `${late.eventId} 的状态回写晚到 ${late.arrivalLagSeconds} 秒（事件时间 ${late.at}，到达 ${late.receivedAt}），已按事件时间归位到 ${late.stageId}`,
      refs: [late.eventId, late.stageId].filter(Boolean),
    });
  }

  if (budgetAudit.underreportedTotalSeconds > 0) {
    const missingSloNames = budgetAudit.underreportedBySlo
      .filter((item) => item.underreportedErrorSeconds > 0)
      .map((item) => `${item.sloId} 少计 ${item.underreportedErrorSeconds} 误差秒`);
    findings.push({
      code: 'BUDGET_UNDERREPORTED',
      severity: 'high',
      message: `旧错误预算按初始范围/等级 ${lockedSeverity} 归因，少计 ${budgetAudit.underreportedTotalSeconds} 误差秒；${missingSloNames.join('；')}`,
      refs: budgetAudit.underreportedBySlo.filter((item) => item.underreportedErrorSeconds > 0).map((item) => item.sloId),
    });
  }

  if (plan.routingGaps.length > 0) {
    findings.push({
      code: 'ROUTING_GAP',
      severity: 'warning',
      message: `${plan.routingGaps.length} 个阶段缺少通知路由配置`,
      refs: plan.routingGaps.map((gap) => gap.severity),
    });
  }

  findings.push({
    code: 'RECOVERY_ORDER',
    severity: 'info',
    message: `恢复顺序：${recovery.order.map((item) => `${item.seq}.${item.id}(${item.type}@${item.at})`).join(' → ')}`,
    refs: recovery.order.map((item) => item.id),
  });

  findings.push({
    code: 'DRY_RUN_ONLY',
    severity: 'info',
    message: '本工具为离线分级验证器，不会发送任何通知，也不写入外部通知或预算系统',
    refs: [],
  });

  return findings;
}
