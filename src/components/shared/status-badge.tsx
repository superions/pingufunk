import { Badge } from "@/components/ui/badge";

export function getStatusBadge(status: string) {
  switch (status.toLowerCase()) {
    case "downloading":
      return <Badge className="bg-blue-600 text-white hover:bg-blue-600">Lädt</Badge>;
    case "extracting":
    case "converting":
      return <Badge className="bg-amber-700 text-white hover:bg-amber-700">Konvertiert</Badge>;
    case "queued":
      return <Badge variant="secondary">Warteschlange</Badge>;
    case "completed":
      return (
        <Badge className="bg-emerald-700 text-white hover:bg-emerald-700">Abgeschlossen</Badge>
      );
    case "failed":
      return <Badge variant="destructive">Fehlgeschlagen</Badge>;
    case "paused":
      return <Badge variant="outline">Pausiert</Badge>;
    default:
      return <Badge variant="outline">{status}</Badge>;
  }
}
