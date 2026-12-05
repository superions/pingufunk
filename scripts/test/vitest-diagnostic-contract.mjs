export const DEFAULT_VITEST_DIAGNOSTIC_TIMEOUT_SECONDS = 300;
export const DIRECT_VITEST_MAX_WORKERS = 8;

export class VitestDiagnosticUsageError extends Error {}

function workerCount(args) {
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === "--maxWorkers" || argument === "--max-workers") {
      return Number(args[index + 1]);
    }
    const match = argument.match(/^--max(?:W|w)orkers=(\d+)$/);
    if (match) return Number(match[1]);
  }
  return null;
}

function isBoundedRun(args) {
  return args[0] === "run" || args.includes("--run");
}

const VALUE_FLAGS_NOT_SCOPING = new Set([
  "--exclude",
  "--maxWorkers",
  "--max-workers",
  "--reporter",
  "--outputFile",
  "--testNamePattern",
  "-t",
  "--mode",
  "--root",
  "--pool",
  "--bail",
  "--sequence.seed",
  "--coverage.reporter",
  "--coverage.provider",
]);

function hasScope(args) {
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if ((index === 0 && argument === "run") || argument === "--run") {
      continue;
    }
    if (argument === "--project" || argument === "--config") {
      if (args[index + 1] && !args[index + 1].startsWith("-")) return true;
      index += 1;
      continue;
    }
    if (argument.startsWith("--project=") && argument.length > "--project=".length) return true;
    if (argument.startsWith("--config=") && argument.length > "--config=".length) return true;
    if (VALUE_FLAGS_NOT_SCOPING.has(argument)) {
      index += 1;
      continue;
    }
    if (!argument.startsWith("-")) return true;
  }
  return false;
}

export function createVitestDiagnosticContract(vitestArgs, { matrixSuiteId = null } = {}) {
  if (vitestArgs.length === 0) {
    throw new VitestDiagnosticUsageError("missing Vitest arguments");
  }
  const boundedRun = isBoundedRun(vitestArgs);
  const configuredWorkers = workerCount(vitestArgs);
  if (boundedRun && !hasScope(vitestArgs)) {
    throw new VitestDiagnosticUsageError(
      "refusing an unscoped Vitest run; pass a file path, --project or --config"
    );
  }
  if (
    !matrixSuiteId &&
    configuredWorkers !== null &&
    (!Number.isSafeInteger(configuredWorkers) ||
      configuredWorkers <= 0 ||
      configuredWorkers > DIRECT_VITEST_MAX_WORKERS)
  ) {
    throw new VitestDiagnosticUsageError(
      `direct runs may use at most ${DIRECT_VITEST_MAX_WORKERS} workers`
    );
  }

  return {
    args:
      boundedRun && configuredWorkers === null
        ? [...vitestArgs, `--maxWorkers=${DIRECT_VITEST_MAX_WORKERS}`]
        : vitestArgs,
    boundedRun,
    command: "node (installed Vitest CLI)",
    matrixSuiteId,
    timeoutSeconds: matrixSuiteId ? null : DEFAULT_VITEST_DIAGNOSTIC_TIMEOUT_SECONDS,
  };
}
