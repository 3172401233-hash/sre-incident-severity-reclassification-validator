import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildTimeline } from '../src/timeline.js';
import { buildRecoveryOrder } from '../src/recovery.js';

function recoveryFixture() {
  return {
    incident: { id: 'T-REC-1' },
    processing: { lateThresholdSeconds: 60 },
    incidentEvents: [
      { id: 'o', type: 'incident_opened', at: '2026-12-05T01:00:00+08:00' },
      { id: 'c', type: 'incident_closed', at: '2026-12-05T03:20:00+08:00' },
    ],
    impactScopes: [
      {
        id: 's1', at: '2026-12-05T01:00:00+08:00',
        affectedUsers: 820000, regions: ['a', 'b'],
        services: [
          { id: 'payment-core', criticality: 'tier0', errorRate: 0.62 },
          { id: 'checkout-web', criticality: 'tier1', errorRate: 0.55 },
        ],
      },
      {
        id: 's2', at: '2026-12-05T02:10:00+08:00',
        affectedUsers: 38000, regions: ['a'],
        services: [{ id: 'checkout-web', criticality: 'tier1', errorRate: 0.47 }],
      },
      {
        id: 's3', at: '2026-12-05T02:45:00+08:00',
        affectedUsers: 6400, regions: ['a'],
        services: [{ id: 'checkout-web', criticality: 'tier1', errorRate: 0.09 }],
      },
      { id: 's4', at: '2026-12-05T03:06:00+08:00', affectedUsers: 0, regions: [], services: [] },
    ],
    sloDefinitions: [
      { id: 'sl-p', serviceId: 'payment-core', availabilityTarget: 0.999, windowSeconds: 2592000, trafficRps: 10 },
      { id: 'sl-c', serviceId: 'checkout-web', availabilityTarget: 0.995, windowSeconds: 2592000, trafficRps: 10 },
    ],
    notificationRouting: {},
    recoveryEvents: [
      {
        id: 'rec-4', at: '2026-12-05T03:18:00+08:00',
        type: 'traffic_shift_completed', phase: 'phase-verify', phaseTitle: '验证-流量',
        targets: ['checkout-web'],
      },
      {
        id: 'rec-1', at: '2026-12-05T02:05:00+08:00', receivedAt: '2026-12-05T03:30:00+08:00',
        type: 'rollback_completed', phase: 'phase-mitigate', phaseTitle: '止血-回滚',
        targets: ['payment-core'],
      },
      {
        id: 'rec-3', at: '2026-12-05T03:05:00+08:00',
        type: 'health_check_passed', phase: 'phase-verify', phaseTitle: '验证-健康检查',
        targets: ['payment-core', 'checkout-web'],
      },
      {
        id: 'rec-2', at: '2026-12-05T02:40:00+08:00',
        type: 'config_fix_applied', phase: 'phase-restore', phaseTitle: '恢复-配置',
        targets: ['checkout-web'],
      },
    ],
  };
}

test('恢复事件数组乱序输入时仍按事件时间输出恢复顺序', () => {
  const timeline = buildTimeline(recoveryFixture());
  const recovery = buildRecoveryOrder(recoveryFixture(), timeline);
  assert.deepEqual(recovery.order.map((item) => item.id), ['rec-1', 'rec-2', 'rec-3', 'rec-4']);
  assert.deepEqual(recovery.order.map((item) => item.seq), [1, 2, 3, 4]);
  assert.equal(recovery.order[0].severityAtEvent, 'SEV-1');
  assert.equal(recovery.order[1].severityAtEvent, 'SEV-2');
  assert.equal(recovery.order[2].severityAtEvent, 'SEV-3');
  assert.equal(recovery.order[3].severityAtEvent, 'SEV-4');
});

test('晚到的恢复事件被标记但不改变事件时间顺序', () => {
  const timeline = buildTimeline(recoveryFixture());
  const recovery = buildRecoveryOrder(recoveryFixture(), timeline);
  const rec1 = recovery.order.find((item) => item.id === 'rec-1');
  assert.equal(rec1.lateArrival, true);
  assert.equal(rec1.arrivalLagSeconds, 5100);
  assert.equal(recovery.order[0].id, 'rec-1');
});

test('按 phase 聚合分阶段恢复，保持首次出现顺序', () => {
  const timeline = buildTimeline(recoveryFixture());
  const recovery = buildRecoveryOrder(recoveryFixture(), timeline);
  assert.deepEqual(recovery.phases.map((phase) => phase.phase), ['phase-mitigate', 'phase-restore', 'phase-verify']);
  assert.deepEqual(recovery.phases[0].milestoneSeqs, [1]);
  assert.deepEqual(recovery.phases[1].milestoneSeqs, [2]);
  assert.deepEqual(recovery.phases[2].milestoneSeqs, [3, 4]);
});

test('按服务输出各自的恢复序列', () => {
  const timeline = buildTimeline(recoveryFixture());
  const recovery = buildRecoveryOrder(recoveryFixture(), timeline);
  assert.deepEqual(recovery.serviceSequences['payment-core'].map((item) => item.eventId), ['rec-1', 'rec-3']);
  assert.deepEqual(recovery.serviceSequences['checkout-web'].map((item) => item.eventId), ['rec-2', 'rec-3', 'rec-4']);
});

test('恢复动作与后续范围快照交叉验证：回滚/修复均被范围数据确认', () => {
  const timeline = buildTimeline(recoveryFixture());
  const recovery = buildRecoveryOrder(recoveryFixture(), timeline);
  const checksById = Object.fromEntries(recovery.scopeChecks.map((check) => [check.eventId, check]));
  assert.equal(checksById['rec-1'].confirmed, true);
  assert.equal(checksById['rec-1'].targets[0].serviceId, 'payment-core');
  assert.equal(checksById['rec-1'].targets[0].outcome, 'removed-from-impact-scope');
  assert.equal(checksById['rec-2'].confirmed, true);
  assert.equal(checksById['rec-2'].targets[0].outcome, 'improved');
  assert.ok(checksById['rec-2'].targets[0].afterErrorRate < checksById['rec-2'].targets[0].beforeErrorRate);
  assert.equal(checksById['rec-3'].confirmed, true);
  assert.equal(checksById['rec-4'].confirmed, true);
});

test('恢复后错误率反弹会被交叉验证标记为未确认', () => {
  const input = recoveryFixture();
  input.recoveryEvents = [
    { id: 'rec-bad', at: '2026-12-05T02:20:00+08:00', type: 'config_fix_applied', phase: 'p', targets: ['checkout-web'] },
  ];
  input.impactScopes = [
    { id: 's1', at: '2026-12-05T01:00:00+08:00', affectedUsers: 100, regions: ['a'], services: [{ id: 'checkout-web', criticality: 'tier1', errorRate: 0.3 }] },
    { id: 's2', at: '2026-12-05T02:30:00+08:00', affectedUsers: 100, regions: ['a'], services: [{ id: 'checkout-web', criticality: 'tier1', errorRate: 0.6 }] },
  ];
  input.incidentEvents = [
    { id: 'o', type: 'incident_opened', at: '2026-12-05T01:00:00+08:00' },
    { id: 'c', type: 'incident_closed', at: '2026-12-05T03:00:00+08:00' },
  ];
  const timeline = buildTimeline(input);
  const recovery = buildRecoveryOrder(input, timeline);
  const check = recovery.scopeChecks[0];
  assert.equal(check.confirmed, false);
  assert.equal(check.targets[0].outcome, 'regressed');
});
