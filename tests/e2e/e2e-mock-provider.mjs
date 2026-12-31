// Preload guard for deterministic desktop Playwright E2E runs (`ui.e2e`).
// Strictly forbids outbound non-loopback network traffic so E2E tests execute
// 100% offline against the seeded disposable SQLite DB and catalogue.sqlite.

const nativeFetch = globalThis.fetch;

globalThis.fetch = async (input, init) => {
  const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  const parsed = new URL(rawUrl, "http://127.0.0.1");
  if (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost") {
    return nativeFetch(input, init);
  }
  throw new Error(
    `Outbound external network blocked in ui.e2e: ${parsed.origin}${parsed.pathname}`
  );
};
