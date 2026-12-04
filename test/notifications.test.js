import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildTimeline } from '../src/timeline.js';
import {
  buildTransitions,
  buildNotificationPlan,
  DryRunDispatcher,
  normalizeLegacySends,
  auditNotificationCoverage,
} from '../src/notifications.js';

function fixture() {
  return {
    incident: { id: 'T-NOTIFY-1' },
    incidentEvents: [
      { id: 'e-open', type: 'incident_opened', at: '2026-01-01T10:00:00+08:00', severity: 'SEV-3' },
      { id: 'e-up', type: 'severity_change', at: '2026-01-01T10:10:00+08:00', changeId: 'c1', severity: 'SEV-1' },
      { id: 'e-up-dup', type: 'severity_change', at: '2026-01-01T10:10:02+08:00', changeId: 'c1', severity: 'SEV-1' },
      { id: 'e-down', type: 'severity_change', at: '2026-01-01T10:20:00+08:00', changeId: 'c2', severity: 'SEV-2' },
      { id: 'e-close', type: 'incident_closed', at: '2026-01-01T10:30:00+08:00' },
    ],
    impactScopes: [
      { id: 's1', at: '2026-01-01T10:00:00+08:00', affectedUsers: 100, regions: ['r1'], services: [{ id: 'a', criticality: 'tier1', errorRate: 0.25 }] },
      { id: 's2', at: '2026-01-01T10:10:00+08:00', affectedUsers: 900000, regions: ['r1', 'r2'], services: [{ id: 'a', criticality: 'tier0', errorRate: 0.7 }] },
      { id: 's3', at: '2026-01-01T10:20:00+08:00', affectedUsers: 60000, regions: ['r1'], services: [{ id: 'a', criticality: 'tier1', errorRate: 0.5 }] },
    ],
    sloDefinitions: [{ id: 'sl', serviceId: 'a', availabilityTarget: 0.99, windowSeconds: 3600, trafficRps: 1 }],
    recoveryEvents: [{ id: 'r1', at: '2026-01-01T10:28:00+08:00', type: 'service_recovered', targets: ['a'] }],
    notificationRouting: {
      'SEV-1': [
        { recipientId: 'pay', type: 'team', name: '支付', channel: 'pager', endpoint: 'p' },
        { recipientId: 'checkout', type: 'team', name: '结账', channel: 'pager', endpoint: 'c' },
      ],
      'SEV-2': [
        { recipientId: 'checkout', type: 'team', name: '结账', channel: 'pager', endpoint: 'c' },
        { recipientId: 'sre', type: 'team', name: 'SRE', channel: 'pager', endpoint: 's' },
      ],
      'SEV-3': [{ recipientId: 'checkout', type: 'team', name: '结账', channel: 'slack', endpoint: '#' }],
    },
  };
}

test('只在首次开单和等级变化时生成通知转换，同等级范围刷新不通知', () => {
  const timeline = buildTimeline(fixture());
  const transitions = buildTransitions(timeline);
  assert.deepEqual(
    transitions.map((t) => [t.stageId, t.severity, t.trigger]),
    [
      ['stage-1', 'SEV-3', 'opened'],
      ['stage-2', 'SEV-1', 'escalated'],
      ['stage-3', 'SEV-2', 'downgraded'],
    ],
  );
  assert.equal(transitions[1].changeId, 'c1');
  assert.equal(transitions[1].sourceEventId, 'e-up');
});

test('通知计划按阶段×接收对象展开，键全局唯一', () => {
  const input = fixture();
  const timeline = buildTimeline(input);
  const plan = buildNotificationPlan({ incidentId: 'T-NOTIFY-1', routing: input.notificationRouting, transitions: buildTransitions(timeline) });
  assert.equal(plan.records.length, 1 + 2 + 2);
  const keys = plan.records.map((record) => record.key);
  assert.equal(new Set(keys).size, keys.length);
  const sev1 = plan.records.filter((record) => record.stageId === 'stage-2');
  assert.deepEqual(sev1.map((record) => record.recipientId).sort(), ['checkout', 'pay']);
  assert.ok(plan.records.every((record) => record.deliveryMode === 'dry-run'));
});

test('DryRunDispatcher 幂等：同一键重复投递被抑制且只保留一条投递', () => {
  const dispatcher = new DryRunDispatcher();
  const request = {
    key: 'INC::stage-2::pay',
    incidentId: 'INC',
    stageId: 'stage-2',
    severity: 'SEV-1',
    recipientId: 'pay',
    sourceEventId: 'e-up',
    at: '2026-01-01T10:10:00+08:00',
  };
  const first = dispatcher.dispatch(request);
  const second = dispatcher.dispatch({ ...request, sourceEventId: 'e-up-dup' });
  assert.equal(first.dispatched, true);
  assert.equal(second.dispatched, false);
  assert.equal(second.record.status, 'duplicate-suppressed');
  assert.equal(dispatcher.deliveries.length, 1);
  assert.equal(dispatcher.suppressedAttempts.length, 1);
  assert.equal(dispatcher.suppressedAttempts[0].sourceEventId, 'e-up-dup');
});

test('重复升级事件重放全部命中幂等键，SEV-1 每个接收对象只投递一次', () => {
  const input = fixture();
  const timeline = buildTimeline(input);
  const plan = buildNotificationPlan({ incidentId: input.incident.id, routing: input.notificationRouting, transitions: buildTransitions(timeline) });
  const dispatcher = new DryRunDispatcher();
  dispatcher.dispatchAll(plan.records);
  for (const duplicateEventId of timeline.duplicateEventIds) {
    const stageId = timeline.eventStageMap[duplicateEventId];
    const recipients = input.notificationRouting['SEV-1'];
    for (const recipient of recipients) {
      dispatcher.dispatch({
        key: `${input.incident.id}::${stageId}::${recipient.recipientId}`,
        stageId,
        severity: 'SEV-1',
        recipientId: recipient.recipientId,
        sourceEventId: duplicateEventId,
      });
    }
  }
  const summary = dispatcher.summary();
  assert.equal(summary.deliveryCount, 5);
  assert.equal(summary.suppressedCount, 2);
  assert.ok(summary.deliveries.filter((d) => d.stageId === 'stage-2').length === 2);
});

test('漏通知审计：旧系统只覆盖 SEV-3 路由时，SEV-1 新对象全部记为漏通知', () => {
  const input = fixture();
  const timeline = buildTimeline(input);
  const plan = buildNotificationPlan({ incidentId: input.incident.id, routing: input.notificationRouting, transitions: buildTransitions(timeline) });
  const legacySends = normalizeLegacySends([
    { id: 'l1', at: '2026-01-01T10:00:02+08:00', eventId: 'e-open', severity: 'SEV-3', recipientId: 'checkout' },
    { id: 'l2', at: '2026-01-01T10:10:05+08:00', eventId: 'e-up', severity: 'SEV-3', recipientId: 'checkout' },
  ]);
  const audit = auditNotificationCoverage(plan.records, legacySends, timeline, 'SEV-3');
  const missedRecipientsAtStage2 = audit.missed
    .filter((record) => record.stageId === 'stage-2')
    .map((record) => record.recipientId)
    .sort();
  assert.deepEqual(missedRecipientsAtStage2, ['pay']);
  assert.equal(audit.missed.filter((record) => record.trigger === 'escalated').length, 1);
  assert.equal(audit.staleLegacySends.length, 0);
});

test('漏通知审计能识别旧系统发错渠道的错位发送', () => {
  const input = fixture();
  const timeline = buildTimeline(input);
  const plan = buildNotificationPlan({ incidentId: input.incident.id, routing: input.notificationRouting, transitions: buildTransitions(timeline) });
  const legacySends = normalizeLegacySends([
    { id: 'l1', at: '2026-01-01T10:00:02+08:00', recipientId: 'checkout' },
    { id: 'l2', at: '2026-01-01T10:10:05+08:00', recipientId: 'checkout' },
    { id: 'l3', at: '2026-01-01T10:10:06+08:00', recipientId: 'wrong-channel' },
  ]);
  const audit = auditNotificationCoverage(plan.records, legacySends, timeline, 'SEV-3');
  assert.deepEqual(audit.staleLegacySends.map((send) => send.id), ['l3']);
});

test('路由缺失时记录 routingGaps 而不是抛异常', () => {
  const timeline = buildTimeline(fixture());
  const transitions = buildTransitions(timeline);
  const plan = buildNotificationPlan({
    incidentId: 'T-NOTIFY-1',
    routing: { 'SEV-3': [{ recipientId: 'c', name: 'c', channel: 'x' }] },
    transitions,
  });
  assert.equal(plan.records.length, 1);
  assert.deepEqual(plan.routingGaps.map((gap) => gap.severity), ['SEV-1', 'SEV-2']);
});
