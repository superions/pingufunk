/** Structural contract satisfied by `HttpRequestBudget` so `src/types/` stays dependency-free. */
export interface RequestBudgetLike {
  readonly deadlineAt: number;
  readonly remainingAttempts: number;
  assertAvailable(): void;
  takeAttempt(): void;
}
