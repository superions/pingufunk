// Bounded two-phase scheduler for the Pingufunk test matrix runner.
// Phase 1 runs eligible read-only light-parallel guards concurrently up to
// maxParallel with captured output; Phase 2 runs all remaining suites serially.

export function planExecutionPhases(
  selected,
  { maxParallel = 4, hasExtraArgs = false, isRunnable = () => true } = {}
) {
  if (hasExtraArgs || maxParallel <= 1) {
    return {
      parallelWave: [],
      serialQueue: [...selected],
      effectiveMaxParallel: 1,
    };
  }

  const parallelCandidates = selected.filter(
    (suite) => suite.execution_class === "light-parallel" && isRunnable(suite)
  );
  if (parallelCandidates.length < 2) {
    return {
      parallelWave: [],
      serialQueue: [...selected],
      effectiveMaxParallel: 1,
    };
  }

  const parallelIds = new Set(parallelCandidates.map((suite) => suite.id));
  const serialQueue = selected.filter((suite) => !parallelIds.has(suite.id));

  return {
    parallelWave: parallelCandidates,
    serialQueue,
    effectiveMaxParallel: Math.min(maxParallel, parallelCandidates.length),
  };
}

export async function executePlannedSuites(
  selected,
  {
    maxParallel = 4,
    hasExtraArgs = false,
    isRunnable = () => true,
    executeSuite,
    classifyResult,
    onSuiteStart = () => {},
    onSuiteComplete = () => {},
  }
) {
  const plan = planExecutionPhases(selected, {
    maxParallel,
    hasExtraArgs,
    isRunnable,
  });
  const results = [];
  let exitCode = 0;
  let aborted = false;

  const mergeExitCode = (policyExitCode) => {
    if (policyExitCode === 0) return;
    if (exitCode === 0) {
      exitCode = policyExitCode;
    } else if (exitCode === 125 && policyExitCode !== 125) {
      // Product failures always take precedence over strict runtime-budget failures.
      exitCode = policyExitCode;
    }
  };

  if (plan.parallelWave.length > 0) {
    let nextIndex = 0;
    const worker = async () => {
      while (!aborted && nextIndex < plan.parallelWave.length) {
        const currentIndex = nextIndex;
        nextIndex += 1;
        const suite = plan.parallelWave[currentIndex];
        const result = await executeSuite(suite, { buffered: true });
        results.push(result);
        onSuiteComplete(suite, result, { buffered: true });
        const policy = classifyResult(result, suite);
        mergeExitCode(policy.exitCode);
        if (!policy.shouldContinue) {
          aborted = true;
        }
      }
    };

    const workers = Array.from({ length: plan.effectiveMaxParallel }, () => worker());
    await Promise.all(workers);
  }

  if (!aborted) {
    for (const suite of plan.serialQueue) {
      onSuiteStart(suite, { buffered: false });
      const result = await executeSuite(suite, { buffered: false });
      results.push(result);
      onSuiteComplete(suite, result, { buffered: false });
      const policy = classifyResult(result, suite);
      mergeExitCode(policy.exitCode);
      if (!policy.shouldContinue) {
        break;
      }
    }
  }

  return {
    plan,
    results,
    exitCode,
  };
}
