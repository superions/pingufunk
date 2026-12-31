import { expect, type Page } from "@playwright/test";

export const E2E_PASSWORD = process.env.PINGUFUNK_E2E_PASSWORD ?? "e2e-desktop-secret-2026";

export interface RuntimeErrorMonitor {
  consoleErrors: string[];
  pageErrors: string[];
  cspViolations: string[];
  assertClean: () => Promise<void>;
}

/**
 * Attach console-error, uncaught-pageerror, and SecurityPolicyViolation listeners
 * to assert zero runtime or CSP errors throughout a desktop E2E journey.
 */
export async function attachRuntimeErrorMonitor(page: Page): Promise<RuntimeErrorMonitor> {
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  const cspViolations: string[] = [];

  await page.addInitScript(() => {
    const store = [] as string[];
    Reflect.set(window, "__pfCspViolations", store);
    window.addEventListener("securitypolicyviolation", (event) => {
      store.push(`${event.violatedDirective}: ${event.blockedURI || "inline"}`);
    });
  });

  page.on("console", (msg) => {
    if (msg.type() === "error") {
      consoleErrors.push(msg.text());
    }
  });
  page.on("pageerror", (err) => {
    pageErrors.push(err.message);
  });

  return {
    consoleErrors,
    pageErrors,
    cspViolations,
    async assertClean() {
      const observedCsp = await page.evaluate(() => {
        const list = Reflect.get(window, "__pfCspViolations");
        return Array.isArray(list) ? (list as string[]) : [];
      });
      cspViolations.push(...observedCsp);
      expect(consoleErrors, "Unexpected browser console errors").toEqual([]);
      expect(pageErrors, "Unexpected uncaught page errors").toEqual([]);
      expect(cspViolations, "Unexpected CSP violations").toEqual([]);
    },
  };
}

/** Authenticate the desktop browser context via `/login` using the configured E2E password. */
export async function signInDesktop(page: Page, targetPath = "/"): Promise<void> {
  await page.goto(`/login?next=${encodeURIComponent(targetPath)}`);
  await page.locator("#ui-login-password").fill(E2E_PASSWORD);
  await page.getByRole("button", { name: /Anmelden|Sign in/i }).click();
  await page.waitForURL((url) => !url.pathname.startsWith("/login"));
}
