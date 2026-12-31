import { expect, test } from "@playwright/test";
import { attachRuntimeErrorMonitor, E2E_PASSWORD } from "./helpers";

test.describe("Desktop auth login and server-side session revocation", () => {
  test("redirects unauthenticated visits, rejects bad credentials, signs in, and revokes old session cookies on logout", async ({
    page,
    request,
    baseURL,
  }) => {
    const monitor = await attachRuntimeErrorMonitor(page);

    // 1. Unauthenticated visit to `/` redirects to `/login`.
    await page.goto("/");
    await expect(page).toHaveURL(/\/login/);

    // 2. Wrong password returns 401 and displays an error alert.
    await page.locator("#ui-login-password").fill("wrong-password-123");
    await page.getByRole("button", { name: /Anmelden|Sign in/i }).click();
    await expect(page.getByRole("alert")).toBeVisible();
    await expect(page).toHaveURL(/\/login/);

    // 3. Valid password signs in and renders Dashboard.
    await page.locator("#ui-login-password").fill(E2E_PASSWORD);
    await page.getByRole("button", { name: /Anmelden|Sign in/i }).click();
    await expect(page).toHaveURL(`${baseURL}/`);
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();

    // Capture the active session cookie prior to logout for replay test.
    const cookies = await page.context().cookies();
    const sessionCookie = cookies.find((c) => c.name === "pingufunk_ui_session");
    expect(sessionCookie?.value).toBeTruthy();

    // Verify captured cookie authorizes protected API before logout.
    const beforeLogout = await request.get("/api/settings", {
      headers: { Cookie: `${sessionCookie!.name}=${sessionCookie!.value}` },
    });
    expect(beforeLogout.status()).toBe(200);

    // 4. Logout via Sidebar button invalidates the server-side session epoch.
    const logoutBtn = page.getByRole("button", { name: /Abmelden|Sign out/i });
    await expect(logoutBtn).toBeVisible();
    await logoutBtn.click();
    await expect(page).toHaveURL(/\/login/);

    // 5. Replaying the previously valid cookie fails closed with HTTP 401!
    const replayed = await request.get("/api/settings", {
      headers: { Cookie: `${sessionCookie!.name}=${sessionCookie!.value}` },
    });
    expect(replayed.status()).toBe(401);

    // Protected route redirects back to `/login`.
    await page.goto("/settings");
    await expect(page).toHaveURL(/\/login/);

    // Ignore the intentional HTTP 401 console resource message from the wrong-password test.
    const unexpectedConsole = monitor.consoleErrors.filter((msg) => !msg.includes("401"));
    expect(unexpectedConsole).toEqual([]);
    expect(monitor.pageErrors).toEqual([]);
  });
});
