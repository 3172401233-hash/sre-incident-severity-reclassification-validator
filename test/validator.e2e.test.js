import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { runValidation } from '../src/validator.js';

const samplePath = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'examples', 'incident-input.json');

async function loadSample() {
  const raw = await readFile(samplePath, 'utf8');
  return JSON.parse(raw);
}

test('端到端：SEV-3 起步、范围扩大升级 SEV-1、降级与恢复全链路', async () => {
  const input = await loadSample();
  const report = runValidation(input);

  assert.equal(report.ok, true);
  assert.deepEqual(report.summary.severityPath, ['SEV-3', 'SEV-3', 'SEV-1', 'SEV-2', 'SEV-3', 'SEV-4']);
  assert.equal(report.summary.highestSeverity, 'SEV-1');
  assert.equal(report.summary.stageCount, 6);

  const expansion = report.stages.find((stage) => stage.severity === 'SEV-1');
  assert.equal(expansion.id, 'stage-3');
  assert.equal(expansion.scope.affectedUsers, 820000);
  assert.deepEqual(expansion.scope.regions, ['cn-east-1', 'cn-north-1']);
  assert.ok(expansion.scope.services.some((service) => service.id === 'payment-core' && service.criticality === 'tier0'));
  assert.equal(expansion.policyRuleId, 'sev1-massive-or-critical-cross-region');
});

test('端到端：重复升级事件被合并，SEV-1 通知每对象恰好一条且重复投递被幂等抑制', async () => {
  const input = await loadSample();
  const report = runValidation(input);

  assert.equal(report.severityAudit.duplicateGroups.length, 1);
  assert.deepEqual(report.severityAudit.duplicateGroups[0], {
    changeId: 'chg-sev1-0126',
    primaryEventId: 'evt-up-1',
    primaryAt: '2026-12-05T01:26:05+08:00',
    duplicateEventIds: ['evt-up-1-dup'],
    duplicateCount: 1,
  });

  assert.equal(report.summary.requiredNotificationCount, 14);
  assert.equal(report.summary.dryRunDeliveryCount, 14);
  assert.equal(report.notifications.deliveries.length, 14);
  assert.ok(report.notifications.deliveries.every((delivery) => delivery.status === 'dry-run-dispatched'));
  assert.ok(report.notifications.required.every((record) => record.deliveryMode === 'dry-run'));

  const sev1Deliveries = report.notifications.deliveries.filter((delivery) => delivery.stageId === 'stage-3');
  assert.equal(sev1Deliveries.length, 6);
  assert.equal(new Set(sev1Deliveries.map((d) => d.recipientId)).size, 6);

  assert.equal(report.summary.suppressedDuplicateAttemptCount, 6);
  assert.ok(report.notifications.suppressedAttempts.every((attempt) => attempt.sourceEventId === 'evt-up-1-dup'));
});

test('端到端：输出错误等级（旧系统粘滞 + 晚到回写旧标签）', async () => {
  const input = await loadSample();
  const report = runValidation(input);

  assert.equal(report.summary.wrongLevelCount, 4);
  const sticky = report.severityAudit.legacyStickyWrongLevels;
  assert.deepEqual(sticky.map((item) => [item.stageId, item.expectedSeverity, item.actualSeverity]), [
    ['stage-3', 'SEV-1', 'SEV-3'],
    ['stage-4', 'SEV-2', 'SEV-3'],
    ['stage-6', 'SEV-4', 'SEV-3'],
  ]);
  const asserted = report.severityAudit.assertedMismatches;
  assert.equal(asserted.length, 1);
  assert.equal(asserted[0].eventId, 'evt-wb-late');
  assert.equal(asserted[0].expectedSeverity, 'SEV-2');
  assert.equal(asserted[0].assertedSeverity, 'SEV-1');
});

test('端到端：漏通知精确到阶段与接收对象，SEV-1 升级团队全部在列', async () => {
  const input = await loadSample();
  const report = runValidation(input);

  assert.equal(report.summary.missedNotificationCount, 8);
  assert.equal(report.summary.missedEscalationNotificationCount, 5);

  const missedStage3 = report.notificationAudit.missed
    .filter((record) => record.stageId === 'stage-3')
    .map((record) => record.recipientId)
    .sort();
  assert.deepEqual(missedStage3, [
    'chan-sev1-warroom',
    'person-exec-standby',
    'person-incident-commander',
    'team-payments-oncall',
    'team-platform-sre',
  ]);

  const missedStage4 = report.notificationAudit.missed
    .filter((record) => record.stageId === 'stage-4')
    .map((record) => record.recipientId)
    .sort();
  assert.deepEqual(missedStage4, ['chan-sev2-room', 'team-platform-sre']);

  assert.deepEqual(report.notificationAudit.staleLegacySends.map((send) => send.id).sort(), ['ls-4', 'ls-6']);
  assert.equal(report.notificationAudit.coverageByStage.find((b) => b.stageId === 'stage-3').missed, 5);
});

test('端到端：错误预算按阶段等级归因，旧预算漏掉 payment-core', async () => {
  const input = await loadSample();
  const report = runValidation(input);

  assert.equal(report.summary.correctBudgetErrorSeconds, 4669.2);
  assert.equal(report.summary.legacyBudgetErrorSeconds, 3032.4);
  assert.equal(report.summary.budgetUnderreportedSeconds, 1636.8);

  assert.deepEqual(report.budget.totals.bySeverity, {
    'SEV-3': 593.4,
    'SEV-1': 3088.8,
    'SEV-2': 987,
    'SEV-4': 0,
  });

  const payment = report.budget.sloSummaries.find((slo) => slo.sloId === 'slo-payment-core-availability');
  assert.equal(payment.incidentErrorSeconds, 1636.8);
  assert.ok(Math.abs(payment.budgetUsedFraction - 0.700926) < 1e-6);

  const underPayment = report.budgetAudit.underreportedBySlo.find((item) => item.sloId === 'slo-payment-core-availability');
  assert.equal(underPayment.legacyAttributedErrorSeconds, 0);
  assert.equal(underPayment.underreportedErrorSeconds, 1636.8);
  assert.equal(report.budgetAudit.severityMisattributedSeconds, 2439);
});

test('端到端：晚到回写被检测并归位到 SEV-2 阶段', async () => {
  const input = await loadSample();
  const report = runValidation(input);
  assert.equal(report.lateWritebacks.length, 1);
  const late = report.lateWritebacks[0];
  assert.equal(late.eventId, 'evt-wb-late');
  assert.equal(late.outOfOrder, true);
  assert.equal(late.stageId, 'stage-4');
  assert.equal(late.arrivalLagSeconds, 3900);
});

test('端到端：分阶段恢复顺序与范围交叉验证全部通过', async () => {
  const input = await loadSample();
  const report = runValidation(input);
  assert.deepEqual(report.recovery.order.map((item) => item.id), ['rec-1', 'rec-2', 'rec-3', 'rec-4']);
  assert.deepEqual(report.recovery.phases.map((phase) => phase.phase), ['phase-mitigate', 'phase-restore', 'phase-verify']);
  assert.ok(report.recovery.scopeChecks.every((check) => check.confirmed === true));
  assert.deepEqual(report.recovery.serviceSequences['payment-core'].map((item) => item.eventId), ['rec-1', 'rec-3']);
});

test('端到端：报告可 JSON 序列化且包含关键发现与 dry-run 声明', async () => {
  const input = await loadSample();
  const report = runValidation(input);
  const serialized = JSON.stringify(report);
  assert.ok(serialized.length > 1000);
  const codes = report.findings.map((finding) => finding.code);
  for (const code of [
    'WRONG_LEVEL_LEGACY_STICKY',
    'WRONG_LEVEL_ASSERTED_BY_EVENT',
    'MISSED_NOTIFICATION',
    'DUPLICATE_UPGRADE_COLLAPSED',
    'DUPLICATE_NOTIFICATION_SUPPRESSED',
    'LATE_WRITEBACK_REORDERED',
    'BUDGET_UNDERREPORTED',
    'RECOVERY_ORDER',
    'DRY_RUN_ONLY',
  ]) {
    assert.ok(codes.includes(code), `缺少发现项 ${code}`);
  }
  assert.equal(report.notifications.doesNotSendRealNotifications, true);
});

test('端到端：非法输入抛出校验错误', async () => {
  await assert.rejects(
    async () => runValidation({ incidentEvents: [], impactScopes: [], sloDefinitions: [], recoveryEvents: [], notificationRouting: {} }),
    /缺少必需输入 incidentEvents/,
  );
});
