import { parseTime, round } from './time.js';
import { findStageAtMs } from './timeline.js';

const CONFIRMABLE_RECOVERY_TYPES = new Set([
  'rollback_completed',
  'config_fix_applied',
  'traffic_shift_completed',
  'health_check_passed',
  'service_recovered',
  'mitigation_completed',
]);

export function buildRecoveryOrder(input, timeline) {
  const lateThresholdSeconds = Number(input.processing?.lateThresholdSeconds ?? 300);
  const rawEvents = Array.isArray(input.recoveryEvents) ? input.recoveryEvents : [];

  const events = rawEvents.map((event, index) => ({
    ...event,
    _index: index,
    atMs: parseTime(event.at, `recoveryEvents[${index}].at`),
    receivedMs: event.receivedAt
      ? parseTime(event.receivedAt, `recoveryEvents[${index}].receivedAt`)
      : null,
  }));

  const sorted = [...events].sort((left, right) => left.atMs - right.atMs || left._index - right._index);

  const order = sorted.map((event, index) => {
    const stage = findStageAtMs(timeline.stages, event.atMs);
    const lagSeconds = event.receivedMs === null ? 0 : round((event.receivedMs - event.atMs) / 1000, 3);
    return {
      seq: index + 1,
      id: event.id,
      at: event.at,
      receivedAt: event.receivedAt ?? null,
      arrivalLagSeconds: lagSeconds,
      lateArrival: lagSeconds > lateThresholdSeconds,
      type: event.type,
      phase: event.phase ?? null,
      phaseTitle: event.phaseTitle ?? event.phase ?? null,
      targets: Array.isArray(event.targets)
        ? [...event.targets]
        : event.target
          ? [event.target]
          : [],
      detail: event.detail ?? null,
      actor: event.actor ?? null,
      stageId: stage?.id ?? null,
      severityAtEvent: stage?.severity ?? null,
    };
  });

  const phaseMap = new Map();
  for (const item of order) {
    const key = item.phase ?? '__unphased__';
    if (!phaseMap.has(key)) {
      phaseMap.set(key, {
        phase: item.phase ?? null,
        title: item.phaseTitle ?? (item.phase ?? '未分阶段'),
        milestoneSeqs: [],
        milestoneIds: [],
      });
    }
    const bucket = phaseMap.get(key);
    bucket.milestoneSeqs.push(item.seq);
    bucket.milestoneIds.push(item.id);
  }
  const phases = [...phaseMap.values()];

  const serviceSequences = {};
  for (const item of order) {
    for (const target of item.targets) {
      if (!serviceSequences[target]) {
        serviceSequences[target] = [];
      }
      serviceSequences[target].push({
        seq: item.seq,
        eventId: item.id,
        at: item.at,
        type: item.type,
      });
    }
  }

  const scopeChecks = verifyRecoveryAgainstScopes(order, timeline);

  return {
    mode: 'event-time-ordered',
    order,
    phases,
    serviceSequences,
    scopeChecks,
  };
}

function classifyTargetOutcome(beforeService, afterService) {
  const beforeRate = beforeService ? Number(beforeService.errorRate ?? 0) : null;
  const afterRate = afterService ? Number(afterService.errorRate ?? 0) : null;

  if (afterService && afterRate !== null && afterRate < 0.05) {
    return { outcome: 'recovered', confirmed: true, beforeErrorRate: beforeRate, afterErrorRate: afterRate };
  }
  if (afterService === undefined || afterService === null) {
    return {
      outcome: beforeService ? 'removed-from-impact-scope' : 'not-tracked-in-scope',
      confirmed: true,
      beforeErrorRate: beforeRate,
      afterErrorRate: null,
    };
  }
  if (beforeRate !== null && afterRate !== null) {
    const delta = afterRate - beforeRate;
    if (delta <= -0.05) {
      return { outcome: 'improved', confirmed: true, beforeErrorRate: beforeRate, afterErrorRate: afterRate, delta: round(delta, 4) };
    }
    if (delta >= 0.05) {
      return { outcome: 'regressed', confirmed: false, beforeErrorRate: beforeRate, afterErrorRate: afterRate, delta: round(delta, 4) };
    }
    return { outcome: 'unchanged', confirmed: true, beforeErrorRate: beforeRate, afterErrorRate: afterRate, delta: round(delta, 4) };
  }
  return { outcome: 'not-observed', confirmed: true, beforeErrorRate: beforeRate, afterErrorRate: afterRate };
}

function verifyRecoveryAgainstScopes(order, timeline) {
  const scopePoints = timeline.stages.map((stage) => ({
    atMs: stage.startMs,
    stageId: stage.id,
    services: stage.scope.services ?? [],
  }));

  return order.map((item) => {
    const eventMs = Date.parse(item.at);
    const before = [...scopePoints].reverse().find((point) => point.atMs <= eventMs);
    let after = scopePoints.find((point) => point.atMs >= eventMs);
    let basis = 'next-scope-snapshot';
    if (!after) {
      after = scopePoints[scopePoints.length - 1] ?? null;
      basis = 'last-scope-snapshot';
    }

    const targets = item.targets.map((target) => {
      const beforeService = before?.services.find((service) => service.id === target) ?? null;
      const afterService = after?.services.find((service) => service.id === target) ?? null;
      const result = classifyTargetOutcome(beforeService, afterService);
      return {
        serviceId: target,
        beforeStageId: before?.stageId ?? null,
        afterStageId: after?.stageId ?? null,
        ...result,
      };
    });

    const confirmable = CONFIRMABLE_RECOVERY_TYPES.has(item.type);
    const confirmed = confirmable ? targets.every((target) => target.confirmed) : null;

    return {
      eventId: item.id,
      seq: item.seq,
      at: item.at,
      type: item.type,
      confirmable,
      basis,
      targets,
      confirmed,
    };
  });
}
