import { parseTime, round } from './time.js';
import { DEFAULT_SEVERITY_POLICY, classifyScope, SEVERITY_RANK } from './policy.js';

export function findStageAtMs(stages, ms) {
  if (!Array.isArray(stages) || stages.length === 0) {
    return null;
  }
  for (const stage of stages) {
    if (ms >= stage.startMs && ms < stage.endMs) {
      return stage;
    }
  }
  const last = stages[stages.length - 1];
  if (ms >= last.startMs && ms <= last.endMs) {
    return last;
  }
  if (ms < stages[0].startMs) {
    return stages[0];
  }
  return last;
}

export function buildTimeline(input) {
  const policy =
    Array.isArray(input.severityPolicy) && input.severityPolicy.length > 0
      ? input.severityPolicy
      : DEFAULT_SEVERITY_POLICY;
  const lateThresholdSeconds = Number(input.processing?.lateThresholdSeconds ?? 300);

  const scopes = (input.impactScopes ?? [])
    .map((scope, index) => ({
      ...scope,
      id: scope.id ?? `scope-${index + 1}`,
      _index: index,
      startMs: parseTime(scope.at, `impactScopes[${index}].at`),
    }))
    .sort((left, right) => left.startMs - right.startMs || left._index - right._index);

  const events = (input.incidentEvents ?? [])
    .map((event, index) => ({
      ...event,
      _index: index,
      atMs: parseTime(event.at, `incidentEvents[${index}].at`),
      receivedMs: event.receivedAt
        ? parseTime(event.receivedAt, `incidentEvents[${index}].receivedAt`)
        : null,
    }))
    .sort((left, right) => left.atMs - right.atMs || left._index - right._index);

  const recoveryLastMs = (input.recoveryEvents ?? []).reduce((max, event, index) => {
    try {
      return Math.max(max, parseTime(event.at, `recoveryEvents[${index}].at`));
    } catch {
      return max;
    }
  }, Number.NEGATIVE_INFINITY);

  const openEvent = events.find((event) => event.type === 'incident_opened');
  const closeEvent = events.find((event) => event.type === 'incident_closed');
  const windowStartMs = Math.min(
    openEvent?.atMs ?? Number.POSITIVE_INFINITY,
    scopes[0]?.startMs ?? Number.POSITIVE_INFINITY,
    events[0]?.atMs ?? Number.POSITIVE_INFINITY,
  );
  const windowEndMs =
    closeEvent?.atMs ??
    Math.max(
      scopes[scopes.length - 1]?.startMs ?? Number.NEGATIVE_INFINITY,
      events[events.length - 1]?.atMs ?? Number.NEGATIVE_INFINITY,
      recoveryLastMs,
      windowStartMs,
    );
  const windowStartAt = openEvent?.at ?? scopes[0]?.at ?? events[0]?.at ?? new Date(windowStartMs).toISOString();
  const windowEndAt = closeEvent?.at ?? scopes[scopes.length - 1]?.at ?? events[events.length - 1]?.at ?? new Date(windowEndMs).toISOString();

  const classifications = scopes.map((scope) => classifyScope(scope, policy));

  const stages = scopes.map((scope, index) => {
    const classification = classifications[index];
    const previousSeverity = index > 0 ? classifications[index - 1].severity : null;
    const startMs = scope.startMs;
    const nextScope = scopes[index + 1];
    const endMs = nextScope ? nextScope.startMs : windowEndMs;
    const endAt = nextScope ? nextScope.at : windowEndAt;

    let entryReason;
    if (index === 0) {
      entryReason = 'incident_opened';
    } else if (!previousSeverity) {
      entryReason = 'scope_snapshot';
    } else if (SEVERITY_RANK[classification.severity] < SEVERITY_RANK[previousSeverity]) {
      entryReason = 'escalated_by_scope';
    } else if (SEVERITY_RANK[classification.severity] > SEVERITY_RANK[previousSeverity]) {
      entryReason = 'downgraded_by_scope';
    } else {
      entryReason = 'scope_refinement_same_severity';
    }

    return {
      id: `stage-${index + 1}`,
      index,
      startAt: scope.at,
      endAt,
      startMs,
      endMs,
      durationSeconds: round((endMs - startMs) / 1000, 3),
      severity: classification.severity,
      policyRuleId: classification.ruleId,
      policyDescription: classification.description,
      metrics: classification.metrics,
      scopeId: scope.id,
      scopeSourceEventId: scope.sourceEventId ?? null,
      scope: {
        id: scope.id,
        at: scope.at,
        affectedUsers: Number(scope.affectedUsers ?? 0),
        regions: Array.isArray(scope.regions) ? [...scope.regions] : [],
        services: Array.isArray(scope.services)
          ? scope.services.map((service) => ({ ...service }))
          : [],
      },
      entryReason,
      severityChangeEvents: [],
      statusWritebacks: [],
      lifecycleEvents: [],
    };
  });

  const eventStageMap = {};
  const assertedMismatches = [];

  for (const event of events) {
    const stage = findStageAtMs(stages, event.atMs);
    if (!stage) {
      continue;
    }
    eventStageMap[event.id] = stage.id;
    const reference = {
      eventId: event.id,
      at: event.at,
      receivedAt: event.receivedAt ?? null,
      type: event.type,
      changeId: event.changeId ?? null,
      actor: event.actor ?? null,
    };

    if (event.type === 'severity_change') {
      stage.severityChangeEvents.push({
        ...reference,
        fromSeverity: event.fromSeverity ?? null,
        assertedSeverity: typeof event.severity === 'string' ? event.severity : null,
        matchesPolicy: typeof event.severity === 'string' && event.severity === stage.severity,
        detail: event.detail ?? null,
      });
      if (typeof event.severity === 'string' && event.severity !== stage.severity) {
        assertedMismatches.push({
          kind: 'event-asserted-mismatch',
          eventId: event.id,
          eventType: event.type,
          at: event.at,
          stageId: stage.id,
          expectedSeverity: stage.severity,
          assertedSeverity: event.severity,
          changeId: event.changeId ?? null,
        });
      }
    } else if (event.type === 'status_writeback') {
      stage.statusWritebacks.push({
        ...reference,
        status: event.status ?? null,
        claimedSeverity: typeof event.severity === 'string' ? event.severity : null,
        note: event.note ?? event.detail ?? null,
      });
      if (typeof event.severity === 'string' && event.severity !== stage.severity) {
        assertedMismatches.push({
          kind: 'event-asserted-mismatch',
          eventId: event.id,
          eventType: event.type,
          at: event.at,
          stageId: stage.id,
          expectedSeverity: stage.severity,
          assertedSeverity: event.severity,
          changeId: event.changeId ?? null,
        });
      }
    } else {
      stage.lifecycleEvents.push(reference);
    }
  }

  const changeGroups = new Map();
  for (const event of events) {
    if (!event.changeId) {
      continue;
    }
    if (!changeGroups.has(event.changeId)) {
      changeGroups.set(event.changeId, []);
    }
    changeGroups.get(event.changeId).push(event);
  }

  const duplicateGroups = [];
  const duplicateEventIds = new Set();
  for (const [changeId, group] of changeGroups) {
    if (group.length < 2) {
      continue;
    }
    const ordered = [...group].sort((left, right) => left.atMs - right.atMs || left._index - right._index);
    const primary = ordered[0];
    const duplicates = ordered.slice(1);
    duplicateGroups.push({
      changeId,
      primaryEventId: primary.id,
      primaryAt: primary.at,
      duplicateEventIds: duplicates.map((event) => event.id),
      duplicateCount: duplicates.length,
    });
    for (const duplicate of duplicates) {
      duplicateEventIds.add(duplicate.id);
    }
  }

  const arrivalOrder = (input.incidentEvents ?? [])
    .map((event, index) => {
      const atMs = parseTime(event.at, `incidentEvents[${index}].at`);
      const receiveMs = event.receivedAt
        ? parseTime(event.receivedAt, `incidentEvents[${index}].receivedAt`)
        : atMs;
      return { event, index, atMs, receiveMs };
    })
    .sort((left, right) => left.receiveMs - right.receiveMs || left.index - right.index);

  const lateArrivals = [];
  let eventTimeWatermark = Number.NEGATIVE_INFINITY;
  for (const item of arrivalOrder) {
    const { event, atMs, receiveMs } = item;
    const lagSeconds = round((receiveMs - atMs) / 1000, 3);
    const outOfOrder = atMs < eventTimeWatermark;
    const isLate = lagSeconds > lateThresholdSeconds;
    if (isLate || outOfOrder) {
      const stage = findStageAtMs(stages, atMs);
      lateArrivals.push({
        eventId: event.id,
        type: event.type,
        at: event.at,
        receivedAt: event.receivedAt ?? event.at,
        arrivalLagSeconds: lagSeconds,
        lateThresholdSeconds,
        isLate,
        outOfOrder,
        eventTimeWatermarkAtArrival: Number.isFinite(eventTimeWatermark)
          ? new Date(eventTimeWatermark).toISOString()
          : null,
        stageId: stage?.id ?? null,
        disposition: '按事件发生时间重新归位到权威时间线，不按到达顺序追加到末尾',
      });
    }
    eventTimeWatermark = Math.max(eventTimeWatermark, atMs);
  }

  return {
    incidentId: input.incident?.id ?? 'INC-UNKNOWN',
    policy,
    window: { startAt: windowStartAt, endAt: windowEndAt },
    stages,
    duplicateGroups,
    duplicateEventIds: [...duplicateEventIds],
    lateArrivals,
    assertedMismatches,
    eventStageMap,
  };
}
