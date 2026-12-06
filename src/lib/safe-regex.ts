export const MAX_REGEX_LENGTH = 512;

function parseRegexQuantifier(
  pattern: string,
  pos: number
): { end: number; repeating: boolean } | null {
  const ch = pattern[pos];
  if (ch === "+" || ch === "*") {
    const lazy = pattern[pos + 1] === "?" ? 1 : 0;
    return { end: pos + 1 + lazy, repeating: true };
  }
  if (ch === "?") {
    const lazy = pattern[pos + 1] === "?" ? 1 : 0;
    return { end: pos + 1 + lazy, repeating: false };
  }
  if (ch === "{") {
    const match = /^\{(\d+)(?:,(\d*))?\}/.exec(pattern.slice(pos));
    if (!match) return null;
    const min = Number(match[1]);
    const hasComma = match[0].includes(",");
    const max = hasComma ? (match[2] === "" ? Infinity : Number(match[2])) : min;
    const lazy = pattern[pos + match[0].length] === "?" ? 1 : 0;
    return { end: pos + match[0].length + lazy, repeating: max > 1 };
  }
  return null;
}

function hasCatastrophicQuantifierRisk(pattern: string): boolean {
  const stack: Array<{ hasRepeatingQuantifier: boolean; hasAlternation: boolean }> = [];
  let inCharClass = false;
  let i = 0;

  while (i < pattern.length) {
    const ch = pattern[i];
    if (ch === "\\") {
      i += 2;
      if (!inCharClass) {
        const q = parseRegexQuantifier(pattern, i);
        if (q) {
          if (q.repeating && stack.length > 0)
            stack[stack.length - 1].hasRepeatingQuantifier = true;
          i = q.end;
        }
      }
      continue;
    }
    if (inCharClass) {
      i++;
      if (ch === "]") {
        inCharClass = false;
        const q = parseRegexQuantifier(pattern, i);
        if (q) {
          if (q.repeating && stack.length > 0)
            stack[stack.length - 1].hasRepeatingQuantifier = true;
          i = q.end;
        }
      }
      continue;
    }
    if (ch === "[") {
      inCharClass = true;
      i++;
      continue;
    }
    if (ch === "(") {
      stack.push({ hasRepeatingQuantifier: false, hasAlternation: false });
      i++;
      // Skip non-quantifier group modifiers such as (?:...), (?=...), (?!...), (?<=...), (?<name>...).
      if (pattern[i] === "?") {
        i++;
        if (pattern[i] === "<") {
          if (pattern[i + 1] === "=" || pattern[i + 1] === "!") {
            i += 2;
          } else {
            const closeName = pattern.indexOf(">", i + 1);
            if (closeName !== -1) i = closeName + 1;
          }
        } else if (pattern[i] === ":" || pattern[i] === "=" || pattern[i] === "!") {
          i++;
        }
      }
      continue;
    }
    if (ch === "|") {
      if (stack.length > 0) stack[stack.length - 1].hasAlternation = true;
      i++;
      continue;
    }
    if (ch === ")") {
      const frame = stack.pop();
      i++;
      const q = parseRegexQuantifier(pattern, i);
      if (q) {
        if (q.repeating && frame) {
          if (frame.hasRepeatingQuantifier || frame.hasAlternation) return true;
          if (stack.length > 0) stack[stack.length - 1].hasRepeatingQuantifier = true;
        } else if (frame && stack.length > 0) {
          if (frame.hasRepeatingQuantifier) stack[stack.length - 1].hasRepeatingQuantifier = true;
          if (frame.hasAlternation) stack[stack.length - 1].hasAlternation = true;
        }
        i = q.end;
      } else if (frame && stack.length > 0) {
        if (frame.hasRepeatingQuantifier) stack[stack.length - 1].hasRepeatingQuantifier = true;
        if (frame.hasAlternation) stack[stack.length - 1].hasAlternation = true;
      }
      continue;
    }
    i++;
    const q = parseRegexQuantifier(pattern, i);
    if (q) {
      if (q.repeating && stack.length > 0) stack[stack.length - 1].hasRepeatingQuantifier = true;
      i = q.end;
    }
  }
  return false;
}

/**
 * Reject syntactically invalid, overly long (> 512 chars), or nested-quantifier ReDoS patterns.
 * Prevents catastrophic backtracking in user-supplied rulesets while allowing benign optional groups.
 */
export function validateSafeRegex(pattern: string): { ok: true } | { ok: false; error: string } {
  if (pattern.length > MAX_REGEX_LENGTH) {
    return {
      ok: false,
      error: `Regex überschreitet das Limit von ${MAX_REGEX_LENGTH} Zeichen.`,
    };
  }
  try {
    // Compile once to verify valid ECMAScript RegExp syntax.
    void new RegExp(pattern);
  } catch {
    return { ok: false, error: "Ungültige Regex-Syntax." };
  }
  if (hasCatastrophicQuantifierRisk(pattern)) {
    return {
      ok: false,
      error: "Regex enthält verschachtelte Quantifier (ReDoS-Risiko) und wurde abgelehnt.",
    };
  }
  return { ok: true };
}
