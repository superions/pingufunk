import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ApiClientError } from "@/lib/api-client";

const { apiFetchMock } = vi.hoisted(() => ({
  apiFetchMock: vi.fn(),
}));

vi.mock("@/lib/api-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api-client")>();
  return {
    ...actual,
    apiFetch: apiFetchMock,
  };
});

import { EnrichmentCacheCard } from "./enrichment-cache-card";

const HEALTH_PAYLOAD = {
  enrichmentHealth: {
    totals: { total: 10, okComplete: 8, okIncomplete: 2, unavailable: 0 },
    modules: [
      { sourceModule: "ard", total: 7, okComplete: 5, okIncomplete: 2, unavailable: 0 },
      { sourceModule: "zdf", total: 3, okComplete: 3, okIncomplete: 0, unavailable: 0 },
    ],
  },
};

describe("EnrichmentCacheCard", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    cleanup();
  });

  it("requires confirmation dialog before sending DELETE /api/cache?scope=enrichment and shows deletedCount", async () => {
    const user = userEvent.setup();
    apiFetchMock
      .mockResolvedValueOnce(HEALTH_PAYLOAD)
      .mockResolvedValueOnce({ success: true, deletedCount: 7 })
      .mockResolvedValueOnce({
        enrichmentHealth: {
          totals: { total: 3, okComplete: 3, okIncomplete: 0, unavailable: 0 },
          modules: [
            { sourceModule: "ard", total: 0, okComplete: 0, okIncomplete: 0, unavailable: 0 },
            { sourceModule: "zdf", total: 3, okComplete: 3, okIncomplete: 0, unavailable: 0 },
          ],
        },
      });

    render(<EnrichmentCacheCard />);
    await waitFor(() => expect(screen.getByText("ARD")).toBeTruthy());

    await user.click(screen.getByRole("button", { name: "Cache leeren (ARD)" }));

    // Confirmation dialog opens, no DELETE fired yet
    expect(screen.getByText("Enrichment-Cache für ARD leeren?")).toBeTruthy();
    expect(apiFetchMock).toHaveBeenCalledTimes(1);

    await user.click(screen.getByRole("button", { name: "Cache leeren" }));

    await waitFor(() => expect(screen.getByText("ARD: 7 Einträge gelöscht.")).toBeTruthy());
    expect(apiFetchMock).toHaveBeenNthCalledWith(
      2,
      "/api/cache?scope=enrichment&sourceModule=ard",
      expect.objectContaining({ method: "DELETE" })
    );
  });

  it("surfaces HTTP 503 maintenance mode alert when clearing is blocked", async () => {
    const user = userEvent.setup();
    apiFetchMock.mockResolvedValueOnce(HEALTH_PAYLOAD).mockRejectedValueOnce(
      new ApiClientError({
        status: 503,
        message: "Wartungsmodus aktiv: Schreibvorgänge sind deaktiviert.",
        headers: new Headers(),
      })
    );

    render(<EnrichmentCacheCard />);
    await waitFor(() => expect(screen.getByText("ARD")).toBeTruthy());

    await user.click(screen.getByRole("button", { name: "Alle Sender leeren" }));
    await user.click(screen.getByRole("button", { name: "Cache leeren" }));

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Wartungsmodus aktiv");
  });
});
