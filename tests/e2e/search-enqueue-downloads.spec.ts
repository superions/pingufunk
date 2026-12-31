import { expect, test } from "@playwright/test";
import { attachRuntimeErrorMonitor, signInDesktop } from "./helpers";

test.describe("Desktop search -> enqueue -> downloads (SSE + bulk + history delete)", () => {
  test("searches local catalogue, enqueues result, observes live SSE update, runs bulk queue action, and deletes history", async ({
    page,
    baseURL,
  }) => {
    const monitor = await attachRuntimeErrorMonitor(page);
    await signInDesktop(page, "/search");

    // 1. Search seeded local catalogue without any external calls.
    const searchInput = page.locator('input[data-search-input="true"]').first();
    await expect(searchInput).toBeVisible();
    await searchInput.fill("Nordlicht");
    const searchResponsePromise = page.waitForResponse((res) => res.url().includes("/api/search?"));
    await page.getByRole("button", { name: /^Suchen$|^Search$/i }).click();
    const searchResponse = await searchResponsePromise;
    expect(searchResponse.status()).toBe(200);
    const searchPayload = (await searchResponse.json()) as {
      results: Array<{ title: string; nzbDownloads: Record<string, string> }>;
    };
    const secondNzb = searchPayload.results.find((r) => r.title.includes("Sturm im Hafen"))
      ?.nzbDownloads?.hd;
    expect(secondNzb).toBeTruthy();

    await expect(page.getByText(/Schatten am Fjord/i).first()).toBeVisible();
    await expect(page.getByText(/1080p/i).first()).toBeVisible();

    // 2. Enqueue the "Schatten am Fjord" result card into the paused download queue.
    const fjordCard = page
      .locator("div.rounded-xl, [data-slot='card']")
      .filter({ hasText: /Schatten am Fjord/i })
      .first();
    await fjordCard.getByRole("button", { name: /Herunterladen|Download/i }).click();
    await expect(fjordCard.getByText(/Eingereiht|Queued/i).first()).toBeVisible();

    // 3. Open `/downloads`, verify SSE connection + enqueued row.
    await page.goto("/downloads");
    await expect(page.getByText(/Live: Verbunden|Live: Connected/i)).toBeVisible();
    await expect(page.getByText(/Schatten am Fjord/i).first()).toBeVisible();

    // 4. Trigger a second server-authored NZB enqueue via API while `/downloads` stays open and assert live SSE update (no reload).
    const enqueueStatus = await page.evaluate(
      async ({ origin, nzbContent }) => {
        const response = await fetch(`${origin}/api/downloads`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "enqueue",
            nzb: nzbContent,
            category: "sonarr",
          }),
        });
        return response.status;
      },
      { origin: baseURL!, nzbContent: secondNzb! }
    );
    expect(enqueueStatus).toBe(200);
    await expect(page.getByText(/Sturm im Hafen/i).first()).toBeVisible();

    // 5. Select all visible queue items and run a bulk action (`Pausieren`, then `Entfernen` -> ConfirmDialog).
    const selectAllQueue = page.getByRole("checkbox", {
      name: /Alle angezeigten Queue-Einträge auswählen/i,
    });
    await selectAllQueue.check();
    const bulkRegion = page.getByRole("region", {
      name: /Massenaktionen für ausgewählte Queue-Einträge/i,
    });
    await expect(bulkRegion).toBeVisible();
    await bulkRegion.getByRole("button", { name: /Pausieren/i }).click();
    await expect(page.getByText(/Pausiert|Paused/i).first()).toBeVisible();

    // Clean up both queued rows via bulk delete + ConfirmDialog.
    await selectAllQueue.check();
    await bulkRegion.getByRole("button", { name: /Entfernen/i }).click();
    const confirmDeleteQueue = page.getByRole("alertdialog");
    await expect(confirmDeleteQueue).toBeVisible();
    await confirmDeleteQueue.getByRole("button", { name: /Alle entfernen|Entfernen/i }).click();
    await expect(page.getByText(/Sturm im Hafen/i)).toHaveCount(0);

    // 6. Switch to History tab and delete the seeded completed history item via ConfirmDialog.
    await page.getByRole("tab", { name: /Verlauf|History/i }).click();
    await expect(page.getByText(/Nordlicht\.Krimi\.S01E00\.Pilot/i)).toBeVisible();
    const historyDeleteBtn = page.getByRole("button", { name: /Eintrag .* löschen/i }).first();
    await historyDeleteBtn.click();
    const confirmDeleteHistory = page.getByRole("alertdialog");
    await expect(confirmDeleteHistory).toBeVisible();
    await confirmDeleteHistory.getByRole("button", { name: /Eintrag löschen|Löschen/i }).click();
    await expect(page.getByText(/Nordlicht\.Krimi\.S01E00\.Pilot/i)).toHaveCount(0);

    await monitor.assertClean();
  });
});
