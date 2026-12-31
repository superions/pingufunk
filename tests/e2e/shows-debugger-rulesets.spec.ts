import { expect, test } from "@playwright/test";
import { attachRuntimeErrorMonitor, signInDesktop } from "./helpers";

test.describe("Desktop shows -> match-debugger -> rulesets visual builder journey", () => {
  test("lists wanted Arr series on /shows, runs zero-write Match-Debugger, and builds/dry-runs/saves a ruleset", async ({
    page,
  }) => {
    const monitor = await attachRuntimeErrorMonitor(page);
    await signInDesktop(page, "/shows");

    // 1. Verify seeded wanted Arr series renders on `/shows`.
    await expect(page.getByText("Nordlicht Krimi").first()).toBeVisible();

    // 2. Open Match-Debugger (`/logs?tab=match&kind=series&tvdbId=777001`), run explain, verify matches.
    await page.goto("/logs?tab=match&kind=series&tvdbId=777001");
    await expect(page.getByText(/Schatten am Fjord/i).first()).toBeVisible();

    // 3. Navigate to `/rulesets` and build a new ruleset via the visual builder.
    await page.goto("/rulesets");
    await page.getByRole("button", { name: /Neues Ruleset/i }).click();

    const dialog = page.locator("dialog[open]");
    await expect(dialog).toBeVisible();
    await dialog.locator("#rs-topic").fill("Nordlicht Krimi");
    await dialog.locator("#rs-tvdb").fill("777001");
    await dialog.locator("#rs-show-name").fill("Nordlicht Krimi");
    await dialog.locator("#rs-season-regex").fill("S(\\d+)");
    await dialog.locator("#rs-episode-regex").fill("E(\\d+)");

    // Add a visual `NotContains` filter row excluding "Making of".
    await dialog.getByRole("button", { name: /Filter hinzufügen/i }).click();
    const filterCount = await dialog.locator('select[aria-label$="Attribut"]').count();
    await dialog.getByLabel(`Filter ${filterCount} Attribut`).selectOption("title");
    await dialog.getByLabel(`Filter ${filterCount} Operator`).selectOption("NotContains");
    await dialog.getByLabel(`Filter ${filterCount} Wert`).fill("Making of");

    // 4. Execute Dry-Run against local seeded catalogue and confirm 2 matches + 1 rejected ("Making of").
    await dialog.getByRole("button", { name: /Testen|Dry-Run/i }).click();
    await expect(dialog.getByText(/2 Treffer/i)).toBeVisible();
    await expect(dialog.getByText(/1 Abgelehnt/i)).toBeVisible();
    await expect(dialog.getByText(/Schatten am Fjord/i).first()).toBeVisible();

    // 5. Save the ruleset and confirm persistence across full reload.
    await dialog.getByRole("button", { name: /Speichern/i }).click();
    await expect(dialog).toBeHidden();
    await page.reload();
    await expect(page.getByText("Nordlicht Krimi").first()).toBeVisible();
    await expect(page.getByText("777001").first()).toBeVisible();

    await monitor.assertClean();
  });
});
