import { expect, test } from "@playwright/test";
import { attachRuntimeErrorMonitor, signInDesktop } from "./helpers";

test.describe("Desktop setup wizard journey", () => {
  test("navigates all clickable setup steps, exposes Arr setup tabs, and verifies zero runtime errors", async ({
    page,
  }) => {
    const monitor = await attachRuntimeErrorMonitor(page);
    await signInDesktop(page, "/setup");

    await expect(page).toHaveURL(/\/setup/);
    await expect(page.getByRole("heading", { level: 1 })).toContainText(
      /Willkommen|Einrichtung|Setup/i
    );

    // Click through all 5 step indicators cleanly on desktop viewport.
    const stepButtons = page.locator("ol button");
    await expect(stepButtons).toHaveCount(5);

    // Step 2 (index 1): Download paths
    await stepButtons.nth(1).click();
    await expect(page.getByText(/Download-Pfad|Speicherpfad/i).first()).toBeVisible();

    // Step 3 (index 2): API keys & integrations
    await stepButtons.nth(2).click();
    await expect(page.getByText(/Sonarr|Radarr|TVDB|TMDB/i).first()).toBeVisible();

    // Step 4 (index 3): Sonarr/Radarr setup tabs & copy controls
    await stepButtons.nth(3).click();
    await expect(page.getByRole("tab", { name: /Sonarr/i })).toBeVisible();
    await expect(page.getByRole("tab", { name: /Radarr/i })).toBeVisible();
    await page.getByRole("tab", { name: /Radarr/i }).click();
    await expect(page.getByText(/Newznab|SABnzbd/i).first()).toBeVisible();

    // Step 5 (index 4): Completion step
    await stepButtons.nth(4).click();
    await expect(
      page.getByRole("button", { name: /Dashboard|Abschließen|Fertig/i }).first()
    ).toBeVisible();

    await monitor.assertClean();
  });
});
