export const SEVERITY_ORDER = ['SEV-1', 'SEV-2', 'SEV-3', 'SEV-4'];

export const SEVERITY_RANK = {
  'SEV-1': 1,
  'SEV-2': 2,
  'SEV-3': 3,
  'SEV-4': 4,
};

export const TIER_RANK = {
  tier0: 0,
  tier1: 1,
  tier2: 2,
};

export const DEFAULT_SEVERITY_POLICY = [
  {
    id: 'sev1-massive-or-critical-cross-region',
    severity: 'SEV-1',
    description: '50 万以上用户受影响，或 tier0 服务跨两区域/错误率 ≥50%',
    any: [
      { metric: 'affectedUsers', op: 'gte', value: 500000 },
      {
        all: [
          { metric: 'topTierRank', op: 'lte', value: 0 },
          { metric: 'regionCount', op: 'gte', value: 2 },
        ],
      },
      {
        all: [
          { metric: 'topTierRank', op: 'lte', value: 0 },
          { metric: 'maxErrorRate', op: 'gte', value: 0.5 },
        ],
      },
    ],
  },
  {
    id: 'sev2-major-impact',
    severity: 'SEV-2',
    description: '5 万以上用户、tier0 受损、跨区域或最大错误率 ≥45%',
    any: [
      { metric: 'affectedUsers', op: 'gte', value: 50000 },
      { metric: 'topTierRank', op: 'lte', value: 0 },
      { metric: 'regionCount', op: 'gte', value: 2 },
      { metric: 'maxErrorRate', op: 'gte', value: 0.45 },
    ],
  },
  {
    id: 'sev3-significant-local-impact',
    severity: 'SEV-3',
    description: '5 千以上用户、tier1 服务错误率 ≥20%，或两个以上服务受损',
    any: [
      { metric: 'affectedUsers', op: 'gte', value: 5000 },
      {
        all: [
          { metric: 'topTierRank', op: 'lte', value: 1 },
          { metric: 'maxErrorRate', op: 'gte', value: 0.2 },
        ],
      },
      { metric: 'affectedServiceCount', op: 'gte', value: 2 },
    ],
  },
  {
    id: 'sev4-minor-or-recovered',
    severity: 'SEV-4',
    description: '轻微影响或影响范围已清空（恢复基线）',
    always: true,
  },
];

export function scopeMetrics(scope) {
  const services = Array.isArray(scope?.services) ? scope.services : [];
  const errorRates = services.map((service) => Number(service.errorRate ?? 0));
  const tierRanks = services.map((service) => TIER_RANK[service.criticality] ?? 2);
  return {
    affectedUsers: Number(scope?.affectedUsers ?? 0),
    regionCount: Array.isArray(scope?.regions) ? scope.regions.length : 0,
    affectedServiceCount: services.length,
    maxErrorRate: errorRates.length > 0 ? Math.max(...errorRates) : 0,
    topTierRank: tierRanks.length > 0 ? Math.min(...tierRanks) : 2,
  };
}

function evalLeaf(condition, metrics) {
  const actual = metrics[condition.metric];
  const expected = condition.value;
  switch (condition.op) {
    case 'gte':
      return actual >= expected;
    case 'gt':
      return actual > expected;
    case 'lte':
      return actual <= expected;
    case 'lt':
      return actual < expected;
    case 'eq':
      return actual === expected;
    case 'neq':
      return actual !== expected;
    case 'in':
      return Array.isArray(expected) && expected.includes(actual);
    case 'notIn':
      return Array.isArray(expected) && !expected.includes(actual);
    default:
      throw new Error(`未知分级条件操作符: ${condition.op}`);
  }
}

export function evalCondition(condition, metrics) {
  if (!condition || typeof condition !== 'object') {
    return false;
  }
  if (condition.always === true) {
    return true;
  }
  if (Array.isArray(condition.all)) {
    return condition.all.every((child) => evalCondition(child, metrics));
  }
  if (Array.isArray(condition.any)) {
    return condition.any.some((child) => evalCondition(child, metrics));
  }
  return evalLeaf(condition, metrics);
}

export function classifyScope(scope, policy = DEFAULT_SEVERITY_POLICY) {
  if (!Array.isArray(policy) || policy.length === 0) {
    throw new Error('分级策略不能为空');
  }
  const metrics = scopeMetrics(scope);
  for (const rule of policy) {
    if (evalCondition(rule, metrics)) {
      if (!SEVERITY_RANK[rule.severity]) {
        throw new Error(`策略规则 ${rule.id ?? '(unnamed)'} 使用了未知等级: ${rule.severity}`);
      }
      return {
        severity: rule.severity,
        ruleId: rule.id ?? null,
        description: rule.description ?? null,
        metrics,
      };
    }
  }
  throw new Error('分级策略没有任何规则命中（需要 SEV-4 兜底规则）');
}

export function severityRank(severity) {
  const rank = SEVERITY_RANK[severity];
  if (rank === undefined) {
    throw new Error(`未知事故等级: ${severity}`);
  }
  return rank;
}

export function isMoreSevere(left, right) {
  return severityRank(left) < severityRank(right);
}

export function compareSeverity(left, right) {
  return severityRank(left) - severityRank(right);
}
