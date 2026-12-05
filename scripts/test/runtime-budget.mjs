/**
 * Evaluate one measured runtime against the declared budget and its shared
 * fluctuation band (+20% default) so ordinary host variance does not become
 * a strict failure while genuine regressions remain visible and blocking.
 */
export function evaluateRuntimeBudget(elapsedMs, budget, fluctuationTolerancePercent) {
  if (!budget || !Number.isFinite(elapsedMs)) return null;

  const baselineMs = Number(budget.baseline_ms);
  const warnBudgetMs = Number(budget.warn_budget_ms);
  const strictBudgetMs = Number(budget.strict_budget_ms);
  const toleranceMultiplier = 1 + fluctuationTolerancePercent / 100;
  const warnToleranceCeilingMs = Math.round(warnBudgetMs * toleranceMultiplier);
  const strictToleranceCeilingMs = Math.round(strictBudgetMs * toleranceMultiplier);
  const rawWarnExceeded = elapsedMs > warnBudgetMs;
  const rawStrictExceeded = elapsedMs > strictBudgetMs;
  const warnExceeded = elapsedMs > warnToleranceCeilingMs;
  const strictExceeded = elapsedMs > strictToleranceCeilingMs;

  const status = strictExceeded
    ? "strict-exceeded"
    : rawStrictExceeded
      ? "strict-fluctuation-tolerated"
      : warnExceeded
        ? "warn-exceeded"
        : rawWarnExceeded
          ? "warn-fluctuation-tolerated"
          : "within";

  return {
    status,
    baselineMs,
    warnBudgetMs,
    strictBudgetMs,
    fluctuationTolerancePercent,
    warnToleranceCeilingMs,
    strictToleranceCeilingMs,
    rawWarnExceeded,
    rawStrictExceeded,
    warnExceeded,
    strictExceeded,
    toleratedFluctuation: status.endsWith("fluctuation-tolerated"),
    costCenter: budget.cost_center ?? "",
    decision: budget.decision ?? "",
  };
}
