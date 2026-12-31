import { expect, test } from "@playwright/test";
import { attachRuntimeErrorMonitor, signInDesktop } from "./helpers";

test.describe("Desktop settings dirty-state, reload discard, theme toggle, and zero CSP errors", () => {
  test("tracks unsaved dirty drafts, discards cleanly on reload, toggles light/dark theme, and triggers 0 CSP violations", async ({
    page,
  }) => {
    const monitor = await attachRuntimeErrorMonitor(page);
    await signInDesktop(page, "/settings?tab=matching");

    // 1. Edit matching.sonarr.tolerancePercent to trigger dirty state & StickySaveBar.
    const toleranceInput = page.locator("#series-tolerance");
    await expect(toleranceInput).toBeVisible();
    const initialValue = await toleranceInput.inputValue();
    const dirtyValue = initialValue === "18" ? "22" : "18";
    await toleranceInput.fill(dirtyValue);

    await expect(page.getByText(/ungespeicherte Änderung/i).first()).toBeVisible();

    // 2. Click discard/reload button -> draft reverts to persisted server value.
    await page
      .getByRole("button", { name: /Verwerfen|Gespeicherten Stand neu laden/i })
      .first()
      .click();
    await expect(toleranceInput).toHaveValue(initialValue);

    // 3. Persist a real setting change via StickySaveBar and verify reload retains it.
    await toleranceInput.fill(dirtyValue);
    const saveBar = page.getByRole("region", { name: /Ungespeicherte|Unsaved/i });
    await expect(saveBar).toBeVisible();
    await saveBar.getByRole("button", { name: /Änderungen speichern|Save changes/i }).click();
    await expect(page.getByText(/gespeichert/i).first()).toBeVisible();
    await page.reload();
    await expect(page.locator("#series-tolerance")).toHaveValue(dirtyValue);

    // 4. Toggle theme to Dark and back to Light, verifying DOM class + localStorage persistence.
    await page.getByRole("button", { name: /Dunkel|Dark/i }).click();
    await expect
      .poll(() => page.evaluate(() => document.documentElement.classList.contains("dark")))
      .toBe(true);
    await expect
      .poll(() => page.evaluate(() => window.localStorage.getItem("pingufunk-theme")))
      .toBe("dark");

    await page.getByRole("button", { name: /Hell|Light/i }).click();
    await expect
      .poll(() => page.evaluate(() => document.documentElement.classList.contains("dark")))
      .toBe(false);

    // 5. Assert zero console errors, zero uncaught page errors, and zero CSP violations.
    await monitor.assertClean();
  });
});
