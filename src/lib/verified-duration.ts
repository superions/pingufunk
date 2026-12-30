/**
 * 24fps-to-25fps PAL speedup ratio (`24/25 = 0.96`, ~4.17% faster playback -> 4.0% shorter runtime).
 * German/European public-broadcaster 25fps transfers shorten cinema/US 24fps sources asymmetrically;
 * PAL speedup never lengthens a title, so only the lower runtime bound accounts for it (plus up to
 * 60s of integer-minute metadata rounding, capped by `delta`, for programmes >= 10 minutes).
 */
const PAL_25FPS_DURATION_RATIO = 24 / 25;
const PAL_MIN_EXPECTED_SECONDS = 600;
const PAL_ROUNDING_GRACE_SECONDS = 60;

/** Inclusive seconds-based check with 25fps PAL speedup awareness; unknown expected duration is not verified. */
export function verifiedDurationCheck(
  sourceSeconds: number,
  expectedSeconds: number | null,
  minimumSeconds: number,
  tolerancePercent: number
): { accepted: boolean; expectedVerified: boolean } {
  if (
    !Number.isFinite(sourceSeconds) ||
    sourceSeconds <= 0 ||
    !Number.isFinite(minimumSeconds) ||
    minimumSeconds < 0 ||
    !Number.isFinite(tolerancePercent) ||
    tolerancePercent < 0 ||
    tolerancePercent > 25
  )
    return { accepted: false, expectedVerified: false };
  if (expectedSeconds === null)
    return { accepted: sourceSeconds >= minimumSeconds, expectedVerified: false };
  if (!Number.isFinite(expectedSeconds) || expectedSeconds <= 0)
    return { accepted: false, expectedVerified: false };
  const delta =
    tolerancePercent === 0
      ? 0
      : Math.min(expectedSeconds * 0.25, Math.max(5, (expectedSeconds * tolerancePercent) / 100));
  let lowerBound = expectedSeconds - delta;
  if (tolerancePercent > 0 && expectedSeconds >= PAL_MIN_EXPECTED_SECONDS) {
    const palExpected = expectedSeconds * PAL_25FPS_DURATION_RATIO;
    const palGrace = Math.min(PAL_ROUNDING_GRACE_SECONDS, delta);
    lowerBound = Math.max(expectedSeconds * 0.75, Math.min(lowerBound, palExpected - palGrace));
  }
  const upperBound = expectedSeconds + delta;
  const accepted =
    sourceSeconds >= Math.min(minimumSeconds, lowerBound) &&
    sourceSeconds >= lowerBound &&
    sourceSeconds <= upperBound;
  return { accepted, expectedVerified: accepted };
}
