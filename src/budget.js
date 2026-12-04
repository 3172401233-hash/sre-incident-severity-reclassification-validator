import { round } from './time.js';

export function computeBudgetImpact(input, timeline) {
  const slos = Array.isArray(input.sloDefinitions) ? input.sloDefinitions : [];
  const budgetConfig = input.errorBudget ?? {};
  const windowSeconds = Number(
    budgetConfig.windowSeconds ?? slos[0]?.windowSeconds ?? 2592000,
  );
  const balances = budgetConfig.balances ?? {};
  const entries = [];

  for (const stage of timeline.stages) {
    const servicesById = new Map((stage.scope.services ?? []).map((service) => [service.id, service]));

    for (const slo of slos) {
      const impactedService = servicesById.get(slo.serviceId);
      const errorRate = impactedService ? Number(impactedService.errorRate ?? 0) : 0;
      const trafficRps = Number(slo.trafficRps ?? 0);
      const durationSeconds = Number(stage.durationSeconds ?? 0);
      const errorSeconds = durationSeconds * errorRate;
      const failedRequests = trafficRps * errorSeconds;
      const sloWindowSeconds = Number(slo.windowSeconds ?? windowSeconds);
      const availabilityTarget = Number(slo.availabilityTarget ?? 0.999);
      const budgetSeconds = Number(
        slo.budgetSeconds ?? sloWindowSeconds * (1 - availabilityTarget),
      );

      entries.push({
        entryId: `budget-${stage.index + 1}-${slo.id}`,
        stageId: stage.id,
        stageIndex: stage.index,
        severity: stage.severity,
        at: stage.startAt,
        sloId: slo.id,
        serviceId: slo.serviceId,
        sloName: slo.name ?? slo.id,
        durationSeconds: round(durationSeconds, 3),
        errorRate: round(errorRate, 6),
        trafficRps,
        errorSeconds: round(errorSeconds, 3),
        failedRequests: Math.round(failedRequests),
        budgetSeconds: round(budgetSeconds, 3),
        budgetUsedFraction: round(errorSeconds / budgetSeconds, 6),
        impacted: errorRate > 0,
      });
    }
  }

  const sloSummaries = slos.map((slo) => {
    const sloEntries = entries.filter((entry) => entry.sloId === slo.id);
    const incidentErrorSeconds = round(
      sloEntries.reduce((sum, entry) => sum + entry.errorSeconds, 0),
      3,
    );
    const priorConsumedSeconds = Number(
      balances[slo.id]?.consumedSecondsBeforeIncident ?? 0,
    );
    const sloWindowSeconds = Number(slo.windowSeconds ?? windowSeconds);
    const availabilityTarget = Number(slo.availabilityTarget ?? 0.999);
    const budgetSeconds = Number(slo.budgetSeconds ?? sloWindowSeconds * (1 - availabilityTarget));
    const totalConsumedSeconds = round(priorConsumedSeconds + incidentErrorSeconds, 3);
    const burnBySeverity = {};
    for (const entry of sloEntries) {
      burnBySeverity[entry.severity] = round(
        (burnBySeverity[entry.severity] ?? 0) + entry.errorSeconds,
        3,
      );
    }
    return {
      sloId: slo.id,
      serviceId: slo.serviceId,
      sloName: slo.name ?? slo.id,
      criticality: slo.criticality ?? null,
      availabilityTarget,
      windowSeconds: sloWindowSeconds,
      budgetSeconds: round(budgetSeconds, 3),
      trafficRps: Number(slo.trafficRps ?? 0),
      consumedSecondsBeforeIncident: priorConsumedSeconds,
      incidentErrorSeconds,
      totalConsumedSeconds,
      remainingBudgetSeconds: round(budgetSeconds - totalConsumedSeconds, 3),
      budgetUsedFraction: round(totalConsumedSeconds / budgetSeconds, 6),
      burnBySeverity,
    };
  });

  const bySeverity = {};
  for (const entry of entries) {
    bySeverity[entry.severity] = round(
      (bySeverity[entry.severity] ?? 0) + entry.errorSeconds,
      3,
    );
  }

  return {
    windowSeconds,
    entries,
    sloSummaries,
    totals: {
      incidentErrorSeconds: round(entries.reduce((sum, entry) => sum + entry.errorSeconds, 0), 3),
      failedRequests: entries.reduce((sum, entry) => sum + entry.failedRequests, 0),
      bySeverity,
    },
  };
}

export function computeLegacyBudget(correctBudget, legacySystem = {}) {
  const allSloIds = correctBudget.sloSummaries.map((summary) => summary.sloId);
  const scopeSloIds = Array.isArray(legacySystem.budgetScopeSloIds) && legacySystem.budgetScopeSloIds.length > 0
    ? legacySystem.budgetScopeSloIds
    : allSloIds.slice(0, 1);
  const lockedSeverity = legacySystem.lockedSeverity ?? 'SEV-3';
  const scopeSet = new Set(scopeSloIds);

  const legacyEntries = correctBudget.entries
    .filter((entry) => scopeSet.has(entry.sloId))
    .map((entry) => ({
      ...entry,
      correctSeverity: entry.severity,
      severity: lockedSeverity,
      severityRetagged: entry.severity !== lockedSeverity,
    }));

  const bySeverity = { [lockedSeverity]: round(
    legacyEntries.reduce((sum, entry) => sum + entry.errorSeconds, 0),
    3,
  ) };

  const underreportedBySlo = correctBudget.sloSummaries.map((summary) => {
    const legacyAttributed = scopeSet.has(summary.sloId) ? summary.incidentErrorSeconds : 0;
    return {
      sloId: summary.sloId,
      serviceId: summary.serviceId,
      correctIncidentErrorSeconds: summary.incidentErrorSeconds,
      legacyAttributedErrorSeconds: round(legacyAttributed, 3),
      underreportedErrorSeconds: round(summary.incidentErrorSeconds - legacyAttributed, 3),
    };
  });

  const severityMisattributed = legacyEntries
    .filter((entry) => entry.severityRetagged && entry.errorSeconds > 0)
    .map((entry) => ({
      entryId: entry.entryId,
      stageId: entry.stageId,
      sloId: entry.sloId,
      correctSeverity: entry.correctSeverity,
      taggedSeverity: lockedSeverity,
      errorSeconds: entry.errorSeconds,
    }));

  return {
    scopeSloIds: [...scopeSet],
    lockedSeverity,
    legacyEntries,
    totals: {
      incidentErrorSeconds: round(legacyEntries.reduce((sum, entry) => sum + entry.errorSeconds, 0), 3),
    },
    bySeverity,
    correctBySeverity: correctBudget.totals.bySeverity,
    underreportedBySlo,
    underreportedTotalSeconds: round(
      underreportedBySlo.reduce((sum, item) => sum + item.underreportedErrorSeconds, 0),
      3,
    ),
    severityMisattributed,
    severityMisattributedSeconds: round(
      severityMisattributed.reduce((sum, item) => sum + item.errorSeconds, 0),
      3,
    ),
  };
}
