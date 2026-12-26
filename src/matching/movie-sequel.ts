const ROMAN_SEQUEL_NUMBERS: Readonly<Record<string, number>> = {
  ii: 2,
  iii: 3,
  iv: 4,
  v: 5,
  vi: 6,
  vii: 7,
  viii: 8,
  ix: 9,
  x: 10,
};

function parseSequelToken(token: string): number | null {
  if (token === "1" || token === "i") return 1;
  if (token in ROMAN_SEQUEL_NUMBERS) return ROMAN_SEQUEL_NUMBERS[token];
  const parsed = Number(token);
  return Number.isSafeInteger(parsed) && parsed >= 1 && parsed <= 19 ? parsed : null;
}

const BARE_SEQUEL_PATTERN =
  /^(?:(?:teil|part)\s+([1-9]|1\d|i|ii|iii|iv|v|vi|vii|viii|ix|x)|([1-9]|1\d)\.\s*(?:teil|part)|([1-9]|1\d|ii|iii|iv|v|vi|vii|viii|ix|x))$/;

const LEADING_SEQUEL_PATTERN =
  /^(?:(?:teil|part)\s+([1-9]|1\d|i|ii|iii|iv|v|vi|vii|viii|ix|x)|([1-9]|1\d)\.\s*(?:teil|part)|([1-9]|1\d|ii|iii|iv|v|vi|vii|viii|ix|x))(?:\s|$)/;

const EMBEDDED_SEQUEL_PATTERN =
  /^(.+?)\s+(?:(?:teil|part)\s+([1-9]|1\d|i|ii|iii|iv|v|vi|vii|viii|ix|x)|([1-9]|1\d)\.\s*(?:teil|part)|([1-9]|1\d|ii|iii|iv|v|vi|vii|viii|ix|x))(?:\s|$)/;

/**
 * Extract an explicit sequel/instalment number and franchise stem from a normalized movie title.
 * Handles trailing or mid-title Arabic 1..19, Roman II..X, `teil/part N`, and German ordinal `N. teil`.
 * Ignores leading-zero codes (`007`), years (`1997`, `2049`), and numbers >= 20 (`47`, `451`).
 */
export function extractSequelInfo(normalized: string): { stem: string; number: number | null } {
  const trimmed = normalized.trim();
  if (!trimmed) return { stem: "", number: null };
  const match = EMBEDDED_SEQUEL_PATTERN.exec(trimmed);
  if (!match) return { stem: trimmed, number: null };
  const token = match[2] ?? match[3] ?? match[4];
  return { stem: match[1].trim(), number: token ? parseSequelToken(token) : null };
}

function findSequelAfterStem(haystack: string, stem: string): number | null {
  if (!stem) return null;
  let idx = haystack.indexOf(stem);
  while (idx !== -1) {
    const leftOk = idx === 0 || haystack[idx - 1] === " ";
    const after = idx + stem.length;
    if (leftOk && haystack[after] === " ") {
      const match = LEADING_SEQUEL_PATTERN.exec(haystack.slice(after + 1));
      if (match) {
        const token = match[1] ?? match[2] ?? match[3];
        const parsed = token ? parseSequelToken(token) : null;
        if (parsed !== null) return parsed;
      }
    }
    idx = haystack.indexOf(stem, idx + 1);
  }
  return null;
}

function isSequelNumberPairConflict(a: number | null, b: number | null): boolean {
  if (a === b) return false;
  return !((a === null && b === 1) || (a === 1 && b === null));
}

/**
 * Detect incompatible sequel/instalment numbering between two normalized movie titles while
 * preserving subtitled numbered/Roman titles (e.g. `Terminator 2 – Tag der Abrechnung`,
 * `Malcolm X – Director's Cut`, `Apollo 13 – Director's Cut`) and `null` <-> `1` equivalence.
 */
export function hasSequelNumberConflict(
  targetName: string,
  candidateTitle: string,
  topicMode = false
): boolean {
  const bareMatch = BARE_SEQUEL_PATTERN.exec(candidateTitle.trim());
  const target = extractSequelInfo(targetName);
  if (bareMatch) {
    const bareNum = parseSequelToken(bareMatch[1] ?? bareMatch[2] ?? bareMatch[3] ?? "");
    return isSequelNumberPairConflict(target.number, bareNum);
  }

  const candidate = extractSequelInfo(candidateTitle);
  const effectiveCandidateNum =
    findSequelAfterStem(candidateTitle, target.stem) ?? candidate.number;
  const effectiveTargetNum = findSequelAfterStem(targetName, candidate.stem) ?? target.number;

  // Under an already-numbered franchise topic (e.g. topic="Men in Black 3", title="Der Film"),
  // allow unnumbered descriptive titles unless they repeat the unnumbered franchise stem.
  if (topicMode && effectiveTargetNum !== null && effectiveCandidateNum === null) {
    return (
      candidateTitle === target.stem ||
      candidateTitle.startsWith(`${target.stem} `) ||
      candidateTitle.endsWith(` ${target.stem}`) ||
      candidateTitle.includes(` ${target.stem} `)
    );
  }

  return isSequelNumberPairConflict(effectiveTargetNum, effectiveCandidateNum);
}
