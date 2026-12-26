/**
 * Validates that a disposable PostgreSQL integration test URL points solely to a
 * loopback database (and optional scoped role) without logging secrets on failure.
 */
export function assertDisposablePostgresUrl(
  url: string | undefined,
  options: { databasePath: string; username?: string; errorMessage: string }
): asserts url is string {
  let parsed: URL | null = null;
  try {
    parsed = new URL(url ?? "");
  } catch {
    parsed = null;
  }
  const safe =
    parsed !== null &&
    ["postgresql:", "postgres:"].includes(parsed.protocol) &&
    ["127.0.0.1", "localhost"].includes(parsed.hostname) &&
    parsed.pathname === options.databasePath &&
    (options.username === undefined || parsed.username === options.username);
  if (!safe) {
    throw new Error(options.errorMessage);
  }
}
