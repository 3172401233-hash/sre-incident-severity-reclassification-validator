import { SEVERITY_RANK } from './policy.js';

export function buildTransitions(timeline) {
  const transitions = [];
  timeline.stages.forEach((stage, index) => {
    if (index === 0) {
      transitions.push(makeTransition(stage, 'opened', stage.startAt));
      return;
    }
    const previous = timeline.stages[index - 1];
    if (stage.severity === previous.severity) {
      return;
    }
    const trigger =
      SEVERITY_RANK[stage.severity] < SEVERITY_RANK[previous.severity]
        ? 'escalated'
        : 'downgraded';
    transitions.push(makeTransition(stage, trigger, stage.startAt));
  });
  return transitions;
}

function makeTransition(stage, trigger, fallbackAt) {
  const matchedChange = stage.severityChangeEvents.find((event) => event.matchesPolicy);
  const firstChange = stage.severityChangeEvents[0] ?? null;
  const primary = matchedChange ?? firstChange;
  return {
    transitionId: stage.id,
    stageId: stage.id,
    stageIndex: stage.index,
    severity: stage.severity,
    trigger,
    at: primary?.at ?? fallbackAt,
    changeId: primary?.changeId ?? null,
    sourceEventId: primary?.eventId ?? stage.scopeSourceEventId,
  };
}

export function buildNotificationPlan({ incidentId, routing, transitions }) {
  const records = [];
  const routingGaps = [];

  for (const transition of transitions) {
    const recipients = routing?.[transition.severity];
    if (!Array.isArray(recipients) || recipients.length === 0) {
      routingGaps.push({
        stageId: transition.stageId,
        severity: transition.severity,
        trigger: transition.trigger,
        reason: `notificationRouting 中没有 ${transition.severity} 的接收对象`,
      });
      continue;
    }
    for (const recipient of recipients) {
      if (!recipient || typeof recipient.recipientId !== 'string') {
        routingGaps.push({
          stageId: transition.stageId,
          severity: transition.severity,
          trigger: transition.trigger,
          reason: '路由条目缺少 recipientId',
        });
        continue;
      }
      records.push({
        key: `${incidentId}::${transition.stageId}::${recipient.recipientId}`,
        incidentId,
        stageId: transition.stageId,
        stageIndex: transition.stageIndex,
        transitionId: transition.transitionId,
        severity: transition.severity,
        trigger: transition.trigger,
        at: transition.at,
        changeId: transition.changeId,
        sourceEventId: transition.sourceEventId,
        recipientId: recipient.recipientId,
        recipientType: recipient.type ?? 'team',
        name: recipient.name ?? recipient.recipientId,
        channel: recipient.channel ?? 'unknown',
        endpoint: recipient.endpoint ?? null,
        deliveryMode: 'dry-run',
        status: 'planned',
      });
    }
  }

  return { records, routingGaps };
}

export class DryRunDispatcher {
  constructor() {
    this.seenKeys = new Map();
    this.deliveries = [];
    this.suppressedAttempts = [];
  }

  dispatch(request) {
    if (this.seenKeys.has(request.key)) {
      const previous = this.seenKeys.get(request.key);
      const suppressed = {
        key: request.key,
        recipientId: request.recipientId ?? previous.recipientId,
        stageId: request.stageId ?? previous.stageId,
        severity: request.severity ?? previous.severity,
        sourceEventId: request.sourceEventId ?? null,
        attemptedAt: request.at ?? null,
        status: 'duplicate-suppressed',
        reason: '幂等键重复（重复升级事件或至少一次重投），不重复通知',
        duplicateOfDeliveryId: previous.deliveryId,
      };
      this.suppressedAttempts.push(suppressed);
      return { dispatched: false, record: suppressed };
    }

    const delivery = {
      ...request,
      status: 'dry-run-dispatched',
      deliveryId: `dry-run-${this.deliveries.length + 1}`,
      sentAt: request.at ?? null,
    };
    this.seenKeys.set(request.key, delivery);
    this.deliveries.push(delivery);
    return { dispatched: true, record: delivery };
  }

  dispatchAll(requests) {
    for (const request of requests) {
      this.dispatch(request);
    }
    return this.summary();
  }

  summary() {
    return {
      deliveryCount: this.deliveries.length,
      suppressedCount: this.suppressedAttempts.length,
      deliveries: this.deliveries,
      suppressedAttempts: this.suppressedAttempts,
    };
  }
}

export function normalizeLegacySends(sentNotifications) {
  return (sentNotifications ?? [])
    .map((send, index) => ({
      id: send.id ?? `legacy-send-${index + 1}`,
      recipientId: send.recipientId,
      at: send.at,
      atMs: Date.parse(send.at),
      eventId: send.eventId ?? null,
      severity: send.severity ?? null,
    }))
    .filter((send) => typeof send.recipientId === 'string' && Number.isFinite(send.atMs));
}

export function auditNotificationCoverage(planRecords, legacySends, timeline, lockedSeverity) {
  const stageById = new Map(timeline.stages.map((stage) => [stage.id, stage]));
  const missed = [];
  const coverage = [];
  const matchedSendIds = new Set();
  const timeToleranceMs = 1000;

  for (const record of planRecords) {
    const stage = stageById.get(record.stageId);
    const windowStart = stage ? Date.parse(stage.startAt) : Date.parse(record.at);
    const windowEnd = stage ? Date.parse(stage.endAt) : windowStart;
    const match = legacySends.find(
      (send) =>
        send.recipientId === record.recipientId &&
        send.atMs >= windowStart - timeToleranceMs &&
        send.atMs <= windowEnd + timeToleranceMs,
    );

    if (match) {
      matchedSendIds.add(match.id);
      coverage.push({
        key: record.key,
        stageId: record.stageId,
        severity: record.severity,
        trigger: record.trigger,
        recipientId: record.recipientId,
        covered: true,
        matchedSendId: match.id,
        matchedAt: match.at,
      });
    } else {
      missed.push({
        ...record,
        missReason: `旧通知系统粘滞在初始等级 ${lockedSeverity ?? '未知'} 路由，本阶段（${record.severity}/${record.trigger}）未向该对象发送通知`,
      });
      coverage.push({
        key: record.key,
        stageId: record.stageId,
        severity: record.severity,
        trigger: record.trigger,
        recipientId: record.recipientId,
        covered: false,
      });
    }
  }

  const staleLegacySends = legacySends
    .filter((send) => !matchedSendIds.has(send.id))
    .map((send) => ({
      ...send,
      staleReason: '该发送落在某个阶段窗口内，但该阶段的正确路由不包含此接收对象（旧系统按原等级错误路由）',
    }));

  const coverageByStage = new Map();
  for (const item of coverage) {
    if (!coverageByStage.has(item.stageId)) {
      coverageByStage.set(item.stageId, {
        stageId: item.stageId,
        severity: item.severity,
        trigger: item.trigger,
        required: 0,
        covered: 0,
        missed: 0,
      });
    }
    const bucket = coverageByStage.get(item.stageId);
    bucket.required += 1;
    if (item.covered) {
      bucket.covered += 1;
    } else {
      bucket.missed += 1;
    }
  }

  return {
    legacySendCount: legacySends.length,
    coveredCount: coverage.length - missed.length,
    missed,
    staleLegacySends,
    coverageByStage: [...coverageByStage.values()],
  };
}
