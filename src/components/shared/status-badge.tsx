import { Badge } from "@/components/ui/badge";
import { DEFAULT_LOCALE, translate, type Locale } from "@/lib/i18n";

/** Render a WCAG-AA semantic status pill for SABnzbd / Pingufunk queue and history states. */
export function getStatusBadge(status: string, locale: Locale = DEFAULT_LOCALE) {
  switch (status.toLowerCase()) {
    case "downloading":
      return <Badge variant="info">{translate(locale, "status.downloading")}</Badge>;
    case "extracting":
    case "converting":
      return <Badge variant="warning">{translate(locale, "status.converting")}</Badge>;
    case "queued":
      return <Badge variant="secondary">{translate(locale, "status.queued")}</Badge>;
    case "completed":
      return <Badge variant="success">{translate(locale, "status.completed")}</Badge>;
    case "failed":
      return <Badge variant="error">{translate(locale, "status.failed")}</Badge>;
    case "paused":
      return <Badge variant="outline">{translate(locale, "status.paused")}</Badge>;
    default:
      return <Badge variant="outline">{status}</Badge>;
  }
}
