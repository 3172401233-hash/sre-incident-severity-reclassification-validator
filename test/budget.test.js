import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildTimeline } from '../src/timeline.js';
import { computeBudgetImpact, computeLegacyBudget } from '../src/budget.js';

function budgetFixture() {
  return {
    incident: { id: 'T-BUDGET-1' },
    incidentEvents: [
      { id: 'o', type: 'incident_opened', at: '2026-12-05T01:00:00+08:00' },
      { id: 'c', type: 'incident_closed', at: '2026-12-05T01:20:00+08:00' },
    ],
    impactScopes: [
      {
        id: 's1', at: '2026-12-05T01:00:00+08:00',
        affectedUsers: 1000, regions: ['r1'],
        services: [{ id: 'svc-a', criticality: 'tier1', errorRate: 0.5 }],
      },
      {
        id: 's2', at: '2026-12-05T01:10:00+08:00',
        affectedUsers: 0, regions: ['r1'],
        services: [{ id: 'svc-a', criticality: 'tier1', errorRate: 0 }],
      },
      {
        id: 's3', at: '2026-12-05T01:15:00+08:00',
        affectedUsers: 0, regions: [], services: [],
      },
    ],
    sloDefinitions: [
      { id: 'sl-a', serviceId: 'svc-a', name: 'A SLO', availabilityTarget: 0.99, windowSeconds: 3600, trafficRps: 100 },
      { id: 'sl-b', serviceId: 'svc-b', name: 'B SLO', availabilityTarget: 0.999, windowSeconds: 3600, trafficRps: 50 },
    ],
    errorBudget: {
      windowSeconds: 3600,
      balances: { 'sl-a': { consumedSecondsBeforeIncident: 10 } },
    },
    notificationRouting: {},
    recoveryEvents: [{ id: 'r1', at: '2026-12-05T01:18:00+08:00', type: 'service_recovered', targets: ['svc-a'] }],
  };
}

test('按阶段时长 × 错误率计算误差秒、失败请求与预算消耗比例', () => {
  const input = budgetFixture();
  const timeline = buildTimeline(input);
  const budget = computeBudgetImpact(input, timeline);

  const firstStageA = budget.entries.find((entry) => entry.stageId === 'stage-1' && entry.sloId === 'sl-a');
  assert.equal(firstStageA.durationSeconds, 600);
  assert.equal(firstStageA.errorSeconds, 300);
  assert.equal(firstStageA.failedRequests, 30000);
  assert.equal(firstStageA.budgetSeconds, 36);
  assert.ok(Math.abs(firstStageA.budgetUsedFraction - 300 / 36) < 1e-6);

  const summaryA = budget.sloSummaries.find((slo) => slo.sloId === 'sl-a');
  assert.equal(summaryA.incidentErrorSeconds, 300);
  assert.equal(summaryA.consumedSecondsBeforeIncident, 10);
  assert.equal(summaryA.totalConsumedSeconds, 310);
  assert.equal(summaryA.remainingBudgetSeconds, -274);

  const summaryB = budget.sloSummaries.find((slo) => slo.sloId === 'sl-b');
  assert.equal(summaryB.incidentErrorSeconds, 0);
  assert.equal(summaryB.budgetSeconds, 3.6);
});

test('预算按阶段正确等级归因（SEV-2 高错误阶段计入对应严重度桶）', () => {
  const input = budgetFixture();
  const timeline = buildTimeline(input);
  const budget = computeBudgetImpact(input, timeline);
  assert.equal(budget.totals.bySeverity['SEV-2'], 300);
  assert.equal(budget.totals.incidentErrorSeconds, 300);
});

test('旧预算只统计初始范围 SLO：遗漏 svc-b 时少计全部新增归因', () => {
  const input = budgetFixture();
  const timeline = buildTimeline(input);
  const budget = computeBudgetImpact(input, timeline);
  const legacy = computeLegacyBudget(budget, { lockedSeverity: 'SEV-3', budgetScopeSloIds: ['sl-a'] });
  assert.equal(legacy.totals.incidentErrorSeconds, 300);
  assert.equal(legacy.underreportedTotalSeconds, 0);

  const legacyMissingB = computeLegacyBudget(budget, { lockedSeverity: 'SEV-3', budgetScopeSloIds: ['sl-not-covered-by-legacy'] });
  assert.equal(legacyMissingB.totals.incidentErrorSeconds, 0);
  assert.equal(legacyMissingB.underreportedTotalSeconds, 300);
  assert.equal(legacyMissingB.underreportedBySlo[0].underreportedErrorSeconds, 300);
});

test('旧预算把高等级阶段的消耗错标为粘滞等级，并给出错标秒数', () => {
  const input = budgetFixture();
  const timeline = buildTimeline(input);
  const budget = computeBudgetImpact(input, timeline);
  const legacy = computeLegacyBudget(budget, { lockedSeverity: 'SEV-3', budgetScopeSloIds: ['sl-a'] });
  assert.deepEqual(legacy.bySeverity, { 'SEV-3': 300 });
  assert.equal(legacy.severityMisattributed.length, 1);
  assert.equal(legacy.severityMisattributed[0].correctSeverity, 'SEV-2');
  assert.equal(legacy.severityMisattributedSeconds, 300);
});
