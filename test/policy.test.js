import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_SEVERITY_POLICY,
  classifyScope,
  compareSeverity,
  isMoreSevere,
} from '../src/policy.js';

const scope = (overrides = {}) => ({
  affectedUsers: 0,
  regions: [],
  services: [],
  ...overrides,
});

test('初始小范围：checkout tier1 错误率 22%、1200 用户判定 SEV-3', () => {
  const result = classifyScope(
    scope({
      affectedUsers: 1200,
      regions: ['cn-east-1'],
      services: [{ id: 'checkout-web', criticality: 'tier1', errorRate: 0.22 }],
    }),
    DEFAULT_SEVERITY_POLICY,
  );
  assert.equal(result.severity, 'SEV-3');
  assert.equal(result.ruleId, 'sev3-significant-local-impact');
});

test('范围扩大：tier0 payment-core + 82 万用户 + 双区域判定 SEV-1', () => {
  const result = classifyScope(
    scope({
      affectedUsers: 820000,
      regions: ['cn-east-1', 'cn-north-1'],
      services: [
        { id: 'payment-core', criticality: 'tier0', errorRate: 0.62 },
        { id: 'checkout-web', criticality: 'tier1', errorRate: 0.55 },
      ],
    }),
    DEFAULT_SEVERITY_POLICY,
  );
  assert.equal(result.severity, 'SEV-1');
  assert.equal(result.metrics.topTierRank, 0);
  assert.equal(result.metrics.regionCount, 2);
  assert.equal(result.metrics.maxErrorRate, 0.62);
});

test('部分恢复：仅 checkout、3.8 万用户、错误率 47% 判定 SEV-2（降级）', () => {
  const result = classifyScope(
    scope({
      affectedUsers: 38000,
      regions: ['cn-east-1'],
      services: [{ id: 'checkout-web', criticality: 'tier1', errorRate: 0.47 }],
    }),
    DEFAULT_SEVERITY_POLICY,
  );
  assert.equal(result.severity, 'SEV-2');
});

test('继续恢复：6400 用户、错误率 9% 仍按用户阈值判定 SEV-3', () => {
  const result = classifyScope(
    scope({
      affectedUsers: 6400,
      regions: ['cn-east-1'],
      services: [{ id: 'checkout-web', criticality: 'tier1', errorRate: 0.09 }],
    }),
    DEFAULT_SEVERITY_POLICY,
  );
  assert.equal(result.severity, 'SEV-3');
});

test('影响范围清空：兜底判定 SEV-4', () => {
  const result = classifyScope(scope({ affectedUsers: 0, regions: [], services: [] }), DEFAULT_SEVERITY_POLICY);
  assert.equal(result.severity, 'SEV-4');
  assert.equal(result.ruleId, 'sev4-minor-or-recovered');
});

test('9800 用户 + 41% 错误率的中间态保持 SEV-3，不被错误提升到 SEV-2', () => {
  const result = classifyScope(
    scope({
      affectedUsers: 9800,
      regions: ['cn-east-1'],
      services: [{ id: 'checkout-web', criticality: 'tier1', errorRate: 0.41 }],
    }),
    DEFAULT_SEVERITY_POLICY,
  );
  assert.equal(result.severity, 'SEV-3');
});

test('自定义策略优先于默认策略', () => {
  const customPolicy = [
    { id: 'custom-all-sev1', severity: 'SEV-1', always: true },
    ...DEFAULT_SEVERITY_POLICY,
  ];
  const result = classifyScope(scope(), customPolicy);
  assert.equal(result.severity, 'SEV-1');
  assert.equal(result.ruleId, 'custom-all-sev1');
});

test('策略缺少兜底规则时抛出明确错误', () => {
  assert.throws(
    () => classifyScope(scope(), [{ id: 'only-sev1', severity: 'SEV-1', metric: 'affectedUsers', op: 'gte', value: 1 }]),
    /没有任何规则命中/,
  );
});

test('等级排序：SEV-1 比 SEV-3 更严重', () => {
  assert.ok(isMoreSevere('SEV-1', 'SEV-3'));
  assert.ok(!isMoreSevere('SEV-3', 'SEV-1'));
  assert.ok(compareSeverity('SEV-1', 'SEV-2') < 0);
  assert.equal(compareSeverity('SEV-2', 'SEV-2'), 0);
  assert.throws(() => isMoreSevere('SEV-9', 'SEV-1'), /未知事故等级/);
});
