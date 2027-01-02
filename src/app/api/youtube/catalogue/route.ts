import { NextResponse } from "next/server";
import { z } from "zod";
import { withApiHandler } from "@/lib/api-handler";
import { readBoundedProviderJson } from "@/lib/bounded-provider-json";
import { checkCsrfOrigin } from "@/lib/csrf-guard";
import { writesEnabled } from "@/lib/write-gate";
import {
  YOUTUBE_REGISTRY_BYTES,
  youtubeSaveSchema,
  YoutubeCatalogueDataError,
} from "@/lib/youtube-catalogue";
import { YoutubeCookiesConfigurationError } from "@/lib/ytdlp-cookies";
import { YoutubeMetadataError } from "@/sources/registry";
import {
  youtubeCatalogueSnapshot,
  youtubeCataloguePage,
  saveYoutubeCatalogue,
  YoutubeCatalogueError,
} from "@/orchestration/youtube/registry-store";
import {
  refreshYoutubeCatalogue,
  inspectYoutubeSource,
  cancelYoutubeCatalogue,
} from "@/orchestration/youtube/registry-refresh";

export const runtime = "nodejs";
const revision = z.string().regex(/^[a-f0-9]{64}$/);
const actionSchema = z.discriminatedUnion("action", [
  youtubeSaveSchema,
  z.object({ action: z.literal("inspect"), url: z.string().min(1).max(256) }).strict(),
  z.object({ action: z.literal("refresh"), revision }).strict(),
  z.object({ action: z.literal("cancel") }).strict(),
]);

function failure(error: unknown) {
  const status =
    error instanceof YoutubeCatalogueError
      ? error.status
      : error instanceof YoutubeCookiesConfigurationError
        ? 503
        : error instanceof YoutubeMetadataError || error instanceof YoutubeCatalogueDataError
          ? 502
          : 503;
  const message =
    error instanceof YoutubeCookiesConfigurationError
      ? "YouTube-Cookies-Datei (PINGUFUNK_YTDLP_COOKIES_FILE) ist fehlkonfiguriert."
      : error instanceof YoutubeCatalogueError ||
          error instanceof YoutubeMetadataError ||
          error instanceof YoutubeCatalogueDataError
        ? error.message
        : "YouTube-Katalog unbestätigt. Gespeicherten Stand neu laden.";
  return NextResponse.json(
    { error: message, ...(status === 500 ? { committed: "unknown" } : {}) },
    { status }
  );
}

export const GET = withApiHandler({ scope: "YouTubeCatalogue" }, async ({ request }) => {
  const page = request.nextUrl.searchParams.get("page");
  const mapping = request.nextUrl.searchParams.get("mapping");
  if (
    [...request.nextUrl.searchParams.keys()].some((key) => !["page", "mapping"].includes(key)) ||
    (mapping !== null && (!mapping || mapping.length > 160)) ||
    (page !== null && (!/^\d{1,3}$/.test(page) || Number(page) >= (mapping === null ? 800 : 1000)))
  )
    return NextResponse.json({ error: "Ungültige Inventarseite." }, { status: 400 });
  try {
    if (mapping !== null) {
      const { youtubeMappingReport } = await import("@/orchestration/youtube/report");
      return NextResponse.json(await youtubeMappingReport(mapping, Number(page ?? 0)));
    }
    return NextResponse.json(
      page === null ? await youtubeCatalogueSnapshot() : await youtubeCataloguePage(Number(page))
    );
  } catch (error) {
    return failure(error);
  }
});

export const POST = withApiHandler({ scope: "YouTubeCatalogue" }, async ({ request }) => {
  // Enforce CSRF + Pingufunk-origin header before write-gate so cross-origin requests always fail with 403.
  const csrfBlocked = checkCsrfOrigin(request);
  if (
    csrfBlocked ||
    request.headers.get("X-Pingufunk-Catalogue") !== "1" ||
    request.headers.get("sec-fetch-site") === "same-site"
  )
    return NextResponse.json({ error: "Katalogänderungen nur aus Pingufunk." }, { status: 403 });
  if (!writesEnabled()) {
    return NextResponse.json({ error: "Schreibzugriff ist deaktiviert." }, { status: 503 });
  }
  let body: z.infer<typeof actionSchema>;
  try {
    body = actionSchema.parse(
      await readBoundedProviderJson(
        new Response(request.body, { headers: request.headers }),
        Date.now() + 5000,
        YOUTUBE_REGISTRY_BYTES,
        request.signal
      )
    );
  } catch {
    return NextResponse.json(
      {
        error:
          "Ungültige Eingabe: Kanal-/Quellen-ID, Ziel-ID und Registergrenzen prüfen (64 Kanäle, 256 Zuordnungen, max. 1 MiB).",
      },
      { status: 400 }
    );
  }
  try {
    switch (body.action) {
      case "save":
        return NextResponse.json({ success: true, snapshot: await saveYoutubeCatalogue(body) });
      case "inspect":
        return NextResponse.json(await inspectYoutubeSource(body.url));
      case "refresh":
        await refreshYoutubeCatalogue(body.revision);
        return NextResponse.json({ success: true }, { status: 202 });
      case "cancel":
        await cancelYoutubeCatalogue();
        return NextResponse.json({ success: true });
    }
  } catch (error) {
    return failure(error);
  }
});
