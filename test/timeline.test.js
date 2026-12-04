import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildTimeline } from '../src/timeline.js';

const routing = {
  'SEV-1': [{ recipientId: 'r1', type: 'team', name: 'R1', channel: 'pager', endpoint: 'x' }],
  'SEV-3': [{ recipientId: 'r3', type: 'team', name: 'R3', channel: 'slack', endpoint: 'y' }],
  'SEV-4': [{ recipientId: 'r4', type: 'channel', name: 'R4', channel: 'slack', endpoint: 'z' }],
};

function buildFixture() {
  return {
    incident: { id: 'T-ORDER-1' },
    processing: { lateThresholdSeconds: 60 },
    incidentEvents: [
      {
        id: 'e-open', type: 'incident_opened',
        at: '2026-01-01T10:00:00+08:00', receivedAt: '2026-01-01T10:00:01+08:00',
        severity: 'SEV-3',
      },
      {
        id: 'e-up', type: 'severity_change',
        at: '2026-01-01T10:10:00+08:00', receivedAt: '2026-01-01T10:10:01+08:00',
        changeId: 'chg-1', fromSeverity: 'SEV-3', severity: 'SEV-1',
      },
      {
        id: 'e-up-dup', type: 'severity_change',
        at: '2026-01-01T10:10:02+08:00', receivedAt: '2026-01-01T10:10:03+08:00',
        changeId: 'chg-1', fromSeverity: 'SEV-3', severity: 'SEV-1',
      },
      {
        id: 'e-wb-late', type: 'status_writeback',
        at: '2026-01-01T10:05:00+08:00', receivedAt: '2026-01-01T10:30:00+08:00',
        status: 'monitoring', severity: 'SEV-1',
      },
      {
        id: 'e-close', type: 'incident_closed',
        at: '2026-01-01T10:20:00+08:00', receivedAt: '2026-01-01T10:20:01+08:00',
      },
    ],
    impactScopes: [
      {
        id: 's1', at: '2026-01-01T10:00:00+08:00', sourceEventId: 'e-open',
        affectedUsers: 100, regions: ['r1'],
        services: [{ id: 'svc-a', criticality: 'tier1', errorRate: 0.3 }],
      },
      {
        id: 's2', at: '2026-01-01T10:10:00+08:00', sourceEventId: 'e-up',
        affectedUsers: 900000, regions: ['r1', 'r2'],
        services: [{ id: 'svc-a', criticality: 'tier0', errorRate: 0.7 }],
      },
      {
        id: 's3', at: '2026-01-01T10:15:00+08:00',
        affectedUsers: 10, regions: ['r1'],
        services: [{ id: 'svc-a', criticality: 'tier1', errorRate: 0.01 }],
      },
    ],
    sloDefinitions: [
      { id: 'sl-a', serviceId: 'svc-a', availabilityTarget: 0.99, windowSeconds: 3600, trafficRps: 10 },
    ],
    notificationRouting: routing,
    recoveryEvents: [
      { id: 'rec-a', at: '2026-01-01T10:18:00+08:00', type: 'service_recovered', targets: ['svc-a'] },
    ],
  };
}

test('按事件时间构建阶段等级路径与时长', () => {
  const timeline = buildTimeline(buildFixture());
  assert.deepEqual(timeline.stages.map((stage) => stage.severity), ['SEV-3', 'SEV-1', 'SEV-4']);
  assert.equal(timeline.stages[0].durationSeconds, 600);
  assert.equal(timeline.stages[1].durationSeconds, 300);
  assert.equal(timeline.stages[2].durationSeconds, 300);
  assert.equal(timeline.window.endAt, '2026-01-01T10:20:00+08:00');
});

test('重复升级事件按 changeId 分组，仅保留一个主事件', () => {
  const timeline = buildTimeline(buildFixture());
  assert.equal(timeline.duplicateGroups.length, 1);
  assert.deepEqual(timeline.duplicateGroups[0], {
    changeId: 'chg-1',
    primaryEventId: 'e-up',
    primaryAt: '2026-01-01T10:10:00+08:00',
    duplicateEventIds: ['e-up-dup'],
    duplicateCount: 1,
  });
  assert.deepEqual(timeline.duplicateEventIds, ['e-up-dup']);
});

test('晚到状态回写按事件时间归位到早期阶段，并被识别为乱序到达', () => {
  const timeline = buildTimeline(buildFixture());
  const late = timeline.lateArrivals.find((item) => item.eventId === 'e-wb-late');
  assert.ok(late, '应当产出晚到记录');
  assert.equal(late.outOfOrder, true);
  assert.equal(late.isLate, true);
  assert.equal(late.arrivalLagSeconds, 1500);
  assert.equal(late.stageId, 'stage-1');
  assert.equal(timeline.eventStageMap['e-wb-late'], 'stage-1');
});

test('晚到回写携带的旧等级与范围判定冲突时进入 assertedMismatches', () => {
  const timeline = buildTimeline(buildFixture());
  const mismatch = timeline.assertedMismatches.find((item) => item.eventId === 'e-wb-late');
  assert.ok(mismatch);
  assert.equal(mismatch.expectedSeverity, 'SEV-3');
  assert.equal(mismatch.assertedSeverity, 'SEV-1');
  assert.equal(mismatch.stageId, 'stage-1');
});

test('边界时刻事件归入新阶段（左闭右开）', () => {
  const timeline = buildTimeline(buildFixture());
  assert.equal(timeline.eventStageMap['e-up'], 'stage-2');
  assert.equal(timeline.eventStageMap['e-up-dup'], 'stage-2');
  assert.equal(timeline.eventStageMap['e-close'], 'stage-3');
});

test('无效时间戳抛出带字段名的错误', () => {
  const input = buildFixture();
  input.impactScopes[0].at = 'not-a-time';
  assert.throws(() => buildTimeline(input), /impactScopes\[0\]\.at/);
});
