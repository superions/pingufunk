import { expect, it } from "vitest";
import nextConfig from "../../next.config";

it("emits baseline HTTP security headers across all routes without restricting dark-mode init", async () => {
  expect(typeof nextConfig.headers).toBe("function");
  const rules = await nextConfig.headers!();
  const catchAll = rules.find((rule) => rule.source === "/:path*");
  expect(catchAll).toBeDefined();

  const headerMap = new Map(
    (catchAll?.headers ?? []).map((entry) => [entry.key.toLowerCase(), entry.value])
  );
  expect(headerMap.get("x-content-type-options")).toBe("nosniff");
  expect(headerMap.get("x-frame-options")).toBe("DENY");
  expect(headerMap.get("referrer-policy")).toBe("no-referrer");
  expect(headerMap.get("permissions-policy")).toBe("camera=(), microphone=(), geolocation=()");
  expect(headerMap.get("cross-origin-resource-policy")).toBe("same-origin");
});
