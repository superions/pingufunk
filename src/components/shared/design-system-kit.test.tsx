import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState, type ReactNode } from "react";

vi.mock("next/navigation", () => ({
  usePathname: () => "/downloads",
  useRouter: () => ({ push: vi.fn() }),
}));

vi.mock("next/link", () => ({
  default: ({
    href,
    children,
    ...props
  }: {
    href: string;
    children: ReactNode;
    className?: string;
  }) => (
    <a href={href} {...props}>
      {children}
    </a>
  ),
}));

import { ThemeProvider, THEME_STORAGE_KEY } from "@/contexts/theme-context";
import { LiveEventsProvider, useLiveEventsStatus } from "@/contexts/live-events-context";
import { useLiveEvents } from "@/hooks/use-live-events";
import { MaintenanceBanner } from "@/components/layout/maintenance-banner";
import { Sidebar } from "@/components/layout/sidebar";
import { ThemeToggle } from "./theme-toggle";
import { ToastProvider, useToast } from "./toast-provider";
import { PageHeader } from "./page-header";
import { EmptyState } from "./empty-state";
import { CardSkeleton, TableSkeleton } from "./skeletons";
import { FilterPillGroup } from "./filter-pill-group";
import { ProgressBar } from "./progress-bar";
import { CopyButton } from "./copy-button";
import { SearchableCombobox } from "./searchable-combobox";
import { ConfirmDialog } from "./confirm-dialog";
import { StickySaveBar } from "./sticky-save-bar";
import { Select } from "@/components/ui/select";

class MockSharedEventSource {
  static instances: MockSharedEventSource[] = [];
  closed = false;
  private listeners = new Map<string, Set<EventListener>>();

  constructor(public readonly url: string) {
    MockSharedEventSource.instances.push(this);
  }

  addEventListener(type: string, listener: EventListener): void {
    const set = this.listeners.get(type) ?? new Set<EventListener>();
    set.add(listener);
    this.listeners.set(type, set);
  }

  removeEventListener(type: string, listener: EventListener): void {
    this.listeners.get(type)?.delete(listener);
  }

  emit(type: string, event: Event = new Event(type)): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }

  close(): void {
    this.closed = true;
  }
}

describe("R6.1a Design System, Theme Switcher, 1-Stream LiveEventsProvider, Toast & Shared Primitives", () => {
  beforeEach(() => {
    MockSharedEventSource.instances = [];
    window.localStorage.clear();
    document.documentElement.classList.remove("dark");
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("persists Light/Dark/System theme selection and reacts live to matchMedia changes", () => {
    let mediaListener: ((e: MediaQueryListEvent) => void) | null = null;
    vi.stubGlobal("matchMedia", () => ({
      matches: false,
      addEventListener: (_: string, cb: (e: MediaQueryListEvent) => void) => {
        mediaListener = cb;
      },
      removeEventListener: () => {
        mediaListener = null;
      },
    }));

    render(
      <ThemeProvider>
        <ThemeToggle />
      </ThemeProvider>
    );

    expect(document.documentElement.classList.contains("dark")).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Dunkel" }));
    expect(document.documentElement.classList.contains("dark")).toBe(true);
    expect(window.localStorage.getItem(THEME_STORAGE_KEY)).toBe("dark");

    fireEvent.click(screen.getByRole("button", { name: "Hell" }));
    expect(document.documentElement.classList.contains("dark")).toBe(false);
    expect(window.localStorage.getItem(THEME_STORAGE_KEY)).toBe("light");

    fireEvent.click(screen.getByRole("button", { name: "System" }));
    act(() => {
      mediaListener?.({ matches: true } as MediaQueryListEvent);
    });
    expect(document.documentElement.classList.contains("dark")).toBe(true);
  });

  it("shares exactly 1 EventSource across Sidebar + multiple useLiveEvents consumers and reports 503 limit_reached", async () => {
    vi.stubGlobal("EventSource", MockSharedEventSource);
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith("/api/downloads")) {
        return new Response(
          JSON.stringify({ queue: { slots: [{ nzo_id: "1" }, { nzo_id: "2" }] } }),
          {
            status: 200,
            headers: { "content-type": "application/json" },
          }
        );
      }
      if (url.startsWith("/api/shows")) {
        return new Response(JSON.stringify({ summary: { expiringSoonCount: 3 } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url === "/api/auth/session") {
        return new Response(JSON.stringify({ enabled: false, authenticated: false }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url === "/api/events") {
        return new Response("limit reached", { status: 503 });
      }
      return new Response(JSON.stringify({ writesEnabled: false }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const onQueueA = vi.fn();
    const onQueueB = vi.fn();

    function Consumer({ cb }: { cb: () => void }) {
      const connected = useLiveEvents({ onQueueUpdated: cb });
      const { status } = useLiveEventsStatus();
      return (
        <span data-testid="sse-state">
          {connected ? "on" : "off"}:{status}
        </span>
      );
    }

    render(
      <ThemeProvider>
        <LiveEventsProvider>
          <Sidebar />
          <MaintenanceBanner />
          <Consumer cb={onQueueA} />
          <Consumer cb={onQueueB} />
        </LiveEventsProvider>
      </ThemeProvider>
    );

    // Exactly ONE EventSource opened despite Sidebar + 2 page consumers!
    expect(MockSharedEventSource.instances).toHaveLength(1);
    const es = MockSharedEventSource.instances[0];

    act(() => {
      es.emit("open");
      es.emit("queue.updated");
    });
    expect(onQueueA).toHaveBeenCalledTimes(1);
    expect(onQueueB).toHaveBeenCalledTimes(1);

    await waitFor(() => {
      expect(screen.getByText(/Wartungsmodus aktiv/)).toBeTruthy();
      expect(screen.getByText("Live: Verbunden")).toBeTruthy();
    });

    // Simulate SSE error -> probe returns 503 -> surfaces explicit `limit_reached` state.
    act(() => {
      es.emit("error");
    });
    await waitFor(() => {
      expect(screen.getByText("Live: Limit erreicht (503)")).toBeTruthy();
    });
  });

  it("renders accessible Toast notifications, keyboard-navigable SearchableCombobox, ConfirmDialog, and StickySaveBar", async () => {
    const onSave = vi.fn();
    const onDiscard = vi.fn();
    const onFilter = vi.fn();
    const onSelectCombo = vi.fn();
    const onConfirm = vi.fn();

    function ToastTrigger() {
      const { pushToast } = useToast();
      return (
        <button
          type="button"
          onClick={() =>
            pushToast({
              title: "Gespeichert",
              description: "Änderungen übernommen.",
              variant: "success",
            })
          }
        >
          Toast auslösen
        </button>
      );
    }

    function Harness() {
      const [dialogOpen, setDialogOpen] = useState(false);
      return (
        <ToastProvider>
          <PageHeader title="Testbereich" description="Beschreibung" />
          <EmptyState title="Leer" description="Keine Einträge" />
          <CardSkeleton count={2} columns={2} />
          <TableSkeleton rows={2} columns={3} />
          <FilterPillGroup
            ariaLabel="Statusfilter"
            value="all"
            onChange={onFilter}
            options={[
              { value: "all", label: "Alle", count: 5 },
              { value: "blocked", label: "Blockiert", count: 2 },
            ]}
          />
          <ProgressBar value={65} label="Transfer" showPercent variant="info" />
          <CopyButton value="copy-me" />
          <Select aria-label="Auswahl" defaultValue="a">
            <option value="a">A</option>
            <option value="b">B</option>
          </Select>
          <SearchableCombobox
            ariaLabel="Serie wählen"
            value=""
            onChange={onSelectCombo}
            options={[
              { value: "1", label: "Tatort", subtitle: "ARD" },
              { value: "2", label: "Terra X", subtitle: "ZDF" },
            ]}
          />
          <button type="button" onClick={() => setDialogOpen(true)}>
            Dialog öffnen
          </button>
          <ConfirmDialog
            open={dialogOpen}
            onOpenChange={setDialogOpen}
            title="Eintrag löschen?"
            description="Unwiderruflich."
            variant="destructive"
            confirmLabel="Endgültig löschen"
            onConfirm={onConfirm}
          />
          <StickySaveBar dirtyCount={2} onSave={onSave} onDiscard={onDiscard} />
          <ToastTrigger />
        </ToastProvider>
      );
    }

    render(<Harness />);

    // Toast trigger + dismiss
    fireEvent.click(screen.getByRole("button", { name: "Toast auslösen" }));
    expect(screen.getByText("Gespeichert")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Benachrichtigung schließen" }));
    expect(screen.queryByText("Gespeichert")).toBeNull();

    // FilterPillGroup
    fireEvent.click(screen.getByRole("button", { name: /Blockiert/ }));
    expect(onFilter).toHaveBeenCalledWith("blocked");

    // SearchableCombobox keyboard selection (filter -> Enter)
    const combo = screen.getByRole("textbox", { name: "Serie wählen" });
    fireEvent.focus(combo);
    fireEvent.change(combo, { target: { value: "Terra" } });
    fireEvent.keyDown(combo, { key: "Enter" });
    expect(onSelectCombo).toHaveBeenCalledWith("2");

    // ProgressBar semantics (`<progress>` element)
    const bar = screen.getByRole("progressbar", { name: "Transfer" }) as HTMLProgressElement;
    expect(bar.value).toBe(65);

    // StickySaveBar actions
    fireEvent.click(screen.getByRole("button", { name: /Änderungen speichern/ }));
    fireEvent.click(screen.getByRole("button", { name: /Verwerfen/ }));
    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onDiscard).toHaveBeenCalledTimes(1);

    // ConfirmDialog modal flow
    fireEvent.click(screen.getByRole("button", { name: "Dialog öffnen" }));
    fireEvent.click(screen.getByRole("button", { name: "Endgültig löschen" }));
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });
});
