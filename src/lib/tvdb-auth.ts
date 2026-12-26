export interface TvdbLoginPayload {
  apikey: string;
  pin?: string;
}

export function buildTvdbLoginPayload(
  apiKey: string | null | undefined,
  pin?: string | null
): TvdbLoginPayload | null {
  const trimmedApiKey = apiKey?.trim();
  if (!trimmedApiKey) {
    return null;
  }

  const trimmedPin = pin?.trim();
  if (!trimmedPin) {
    return { apikey: trimmedApiKey };
  }

  return { apikey: trimmedApiKey, pin: trimmedPin };
}
