import { Badge } from "@/components/ui/badge";

/** Render a WCAG-AA semantic status pill for SABnzbd / Pingufunk queue and history states. */
export function getStatusBadge(status: string) {
  switch (status.toLowerCase()) {
    case "downloading":
      return <Badge variant="info">Lädt</Badge>;
    case "extracting":
    case "converting":
      return <Badge variant="warning">Konvertiert</Badge>;
    case "queued":
      return <Badge variant="secondary">Warteschlange</Badge>;
    case "completed":
      return <Badge variant="success">Abgeschlossen</Badge>;
    case "failed":
      return <Badge variant="error">Fehlgeschlagen</Badge>;
    case "paused":
      return <Badge variant="outline">Pausiert</Badge>;
    default:
      return <Badge variant="outline">{status}</Badge>;
  }
}
