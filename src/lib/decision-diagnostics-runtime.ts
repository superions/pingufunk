import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import {
  DecisionFailure,
  parseDecisionEvent,
  type DecisionEvent,
  type DecisionReport,
  type DecisionStage,
  type DecisionReason,
  type EvidenceStatus,
} from "@/lib/decision-diagnostics";

const CAPACITY = 128;
const EVENT_CAPACITY = 64;
const TTL_MS = 5 * 60_000;
const DIAGNOSTICS_STATE_KEY = Symbol.for("pingufunk.decision-diagnostics-runtime.v1");

interface Context {
  events: Map<string, DecisionEvent>;
  overflow: boolean;
  closed: boolean;
}

interface DecisionDiagnosticsRuntimeState {
  scope: AsyncLocalStorage<Context>;
  reports: Map<string, { report: DecisionReport; expires: number }>;
  active: number;
}

/**
 * Share ALS scope and report store across Next.js Turbopack server bundles via `globalThis`
 * so route handlers and source/matching modules observe the same request diagnostic scope.
 */
function getRuntimeState(): DecisionDiagnosticsRuntimeState {
  const holder = globalThis as Record<PropertyKey, unknown>;
  const existing = holder[DIAGNOSTICS_STATE_KEY] as DecisionDiagnosticsRuntimeState | undefined;
  if (existing) return existing;
  const created: DecisionDiagnosticsRuntimeState = {
    scope: new AsyncLocalStorage<Context>(),
    reports: new Map(),
    active: 0,
  };
  holder[DIAGNOSTICS_STATE_KEY] = created;
  return created;
}

/** Preserve categorical evidence through safe exceptions and this request's report. */
export function decisionFailure(
  stage: DecisionStage,
  reason: DecisionReason,
  evidence: EvidenceStatus
): DecisionFailure {
  const error = new DecisionFailure(stage, reason, evidence);
  const event = error.diagnostic;
  recordDecision(event.stage, event.reason, event.evidence);
  return error;
}

/** Aggregate bounded categorical facts in this request only, never a private search string. */
export function recordDecision(
  stage: DecisionStage,
  reason: DecisionReason,
  evidence: EvidenceStatus,
  count = 1
): void {
  const context = getRuntimeState().scope.getStore();
  if (!context || context.closed) return;
  const event = parseDecisionEvent({ stage, reason, evidence, count });
  if (!event) {
    context.overflow = true;
    return;
  }
  const key = `${event.stage}:${event.reason}:${event.evidence}`;
  const existing = context.events.get(key);
  if (existing) {
    const sum = existing.count + event.count;
    existing.count = Math.min(1_000_000, sum);
    if (sum > 1_000_000) context.overflow = true;
  } else if (context.events.size < EVENT_CAPACITY) context.events.set(key, event);
  else context.overflow = true;
}

/**
 * Return a defensive copy of categorical decision counters recorded so far in the
 * active `withDecisionDiagnostics` scope (`[]` outside an active scope).
 */
export function snapshotCurrentDecisions(): DecisionEvent[] {
  const context = getRuntimeState().scope.getStore();
  if (!context || context.closed) return [];
  return [...context.events.values()].map((event) => ({ ...event }));
}

function expireReports(state: DecisionDiagnosticsRuntimeState) {
  for (const [id, entry] of state.reports)
    if (entry.expires <= Date.now()) state.reports.delete(id);
}

/** New random correlation per operation; caller headers never select another report. */
export async function withDecisionDiagnostics<T>(operation: () => Promise<T>): Promise<{
  result: T;
  report: DecisionReport;
}> {
  const state = getRuntimeState();
  const id = randomUUID();
  const context: Context = { events: new Map(), overflow: state.active >= CAPACITY, closed: false };
  const enrolled = state.active < CAPACITY;
  if (enrolled) state.active++;
  let stateLabel: DecisionReport["state"] = "recorded";
  let report!: DecisionReport;
  let result!: T;
  try {
    result = await state.scope.run(enrolled ? context : { ...context, closed: true }, operation);
  } catch (error) {
    stateLabel = "failed";
    throw error;
  } finally {
    context.closed = true;
    if (enrolled) state.active--;
    report = {
      version: 1,
      correlationId: id,
      state: stateLabel,
      events: [...context.events.values()],
      overflow: context.overflow,
    };
    expireReports(state);
    while (state.reports.size >= CAPACITY) state.reports.delete(state.reports.keys().next().value!);
    state.reports.set(id, { report, expires: Date.now() + TTL_MS });
  }
  return { result, report: structuredClone(report) };
}

/** Internal lookup only. No HTTP reader is implicitly authorized by this owner. */
export function readDecisionReport(id: string): DecisionReport | null {
  const state = getRuntimeState();
  expireReports(state);
  if (!/^[a-f\d-]{36}$/.test(id)) return null;
  const report = state.reports.get(id)?.report;
  return report ? structuredClone(report) : null;
}
