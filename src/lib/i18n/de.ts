/**
 * Canonical German (default) Web-UI dictionary.
 * `I18nKey` is derived directly from this object so TypeScript 7 guarantees 100% key parity
 * with `src/lib/i18n/en.ts` at compile time.
 */
export const DE_MESSAGES = {
  // Navigation & shell
  "shell.skipToContent": "Zum Hauptinhalt springen",
  "nav.mainAria": "Hauptnavigation",
  "nav.sectionsAria": "Bereiche",
  "nav.group.operations": "Betrieb",
  "nav.group.library": "Bibliothek",
  "nav.group.system": "System",
  "nav.dashboard": "Dashboard",
  "nav.search": "Suche",
  "nav.downloads": "Downloads",
  "nav.logs": "Diagnose",
  "nav.shows": "Bestand",
  "nav.rulesets": "Rulesets",
  "nav.settings": "Einstellungen",
  "nav.setup": "Setup",
  "nav.sidebarExpand": "Seitenleiste ausklappen",
  "nav.sidebarCollapse": "Seitenleiste einklappen",
  "nav.logout": "Abmelden",
  "nav.livePrefix": "Live",
  "nav.liveTooltipPrefix": "Live-Updates",

  // Live SSE status
  "sse.connected": "Verbunden",
  "sse.connecting": "Verbinde…",
  "sse.limit_reached": "Limit erreicht (503)",
  "sse.polling": "Polling-Fallback",

  // Maintenance banner
  "maintenance.bannerPrefix": "Wartungsmodus aktiv",
  "maintenance.bannerSuffix": "— Schreibvorgänge, Downloads und Hintergrund-Syncs sind pausiert.",
  "maintenance.disabledTooltip": "Im Wartungsmodus deaktiviert",

  // Theme & language switchers
  "theme.ariaGroup": "Farbschema wählen",
  "theme.light": "Hell",
  "theme.dark": "Dunkel",
  "theme.system": "System",
  "theme.collapsedTitle": "Farbschema: {current} (klicken für {next})",
  "theme.collapsedAria": "Farbschema wechseln (aktuell {current})",
  "locale.ariaGroup": "Sprache wählen",
  "locale.de": "Deutsch",
  "locale.en": "English",
  "locale.collapsedTitle": "Sprache: {current} (klicken für {next})",
  "locale.collapsedAria": "Sprache wechseln (aktuell {current})",

  // Shared UI primitives
  "common.copy": "Kopieren",
  "common.copied": "Kopiert",
  "common.refresh": "Aktualisieren",
  "common.refreshing": "Aktualisiere…",
  "common.reload": "Erneut laden",
  "common.back": "Zurück",
  "common.next": "Weiter",
  "common.cancel": "Abbrechen",
  "common.save": "Speichern",
  "common.discard": "Verwerfen",
  "common.saveChanges": "Änderungen speichern",
  "common.unsavedAria": "Ungespeicherte Änderungen",
  "common.unsavedOne": "ungespeicherte Änderung",
  "common.unsavedMany": "ungespeicherte Änderungen",
  "common.actionFailed": "Aktion fehlgeschlagen.",

  // Download status pills
  "status.downloading": "Lädt",
  "status.converting": "Konvertiert",
  "status.queued": "Warteschlange",
  "status.completed": "Abgeschlossen",
  "status.failed": "Fehlgeschlagen",
  "status.paused": "Pausiert",

  // Expiry badges
  "expiry.today": "Läuft heute ab",
  "expiry.oneDay": "Läuft in 1 Tag ab",
  "expiry.days": "Läuft in {days} Tagen ab",

  // Dashboard
  "dashboard.title": "Dashboard",
  "dashboard.description": "Betriebsstatus, aktive Downloads und Ablauf-Radar",
  "dashboard.setupBannerAria": "Erststart-Hinweis",
  "dashboard.setupBannerTitle": "Ersteinrichtung offen:",
  "dashboard.setupBannerBody":
    "Konfiguriere Download-Pfad, Sonarr/Radarr und Qualitätsregeln in wenigen Schritten.",
  "dashboard.setupBannerAction": "Setup starten",
  "dashboard.quickSearchTitle": "Mediathek durchsuchen",
  "dashboard.quickSearchDesc": "Sendungen, Filme und YouTube-Kanäle gezielt finden",
  "dashboard.quickDownloadsTitle": "Downloads verwalten",
  "dashboard.quickDownloadsSummary": "{active} aktiv, {history} in History",
  "dashboard.expiringAria": "Ablauf-Radar",
  "dashboard.expiringInactive":
    "Ablauf-Radar inaktiv: Sonarr und Radarr sind noch nicht verbunden.",
  "dashboard.expiringConnect": "Im Setup verbinden",
  "dashboard.expiringTitle": "Läuft bald ab (≤ 7 Tage)",
  "dashboard.expiringOpenLibrary": "Bestand öffnen",
  "dashboard.expiringEmpty":
    "Keine fehlenden Sonarr-/Radarr-Titel laufen in den nächsten 7 Tagen ab.",
  "dashboard.kindSeries": "Serie",
  "dashboard.kindMovie": "Film",
  "dashboard.activeTitle": "Aktive Downloads",
  "dashboard.activeRefreshAria": "Downloads aktualisieren",
  "dashboard.activeEmptyTitle": "Keine aktiven Downloads",
  "dashboard.activeEmptyDesc":
    "Sobald Sonarr, Radarr oder die Web-Suche Aufträge einreiht, erscheinen sie hier live.",
  "dashboard.activeLoadError":
    "Download-Status konnte nicht geladen werden. Bitte erneut versuchen.",
  "dashboard.transferPaused": "Pausiert",
  "dashboard.transferQueued": "Wartet in Queue",
  "dashboard.transferMuxing": "Wird gemuxt…",
  "dashboard.transferRemaining": "{time} verbleibend",
  "dashboard.transferRunning": "Transfer läuft…",
  "dashboard.actionResume": "Fortsetzen",
  "dashboard.actionPause": "Pausieren",
  "dashboard.actionCancel": "Abbrechen und entfernen",
  "dashboard.toastResumed": "Download fortgesetzt.",
  "dashboard.toastPaused": "Download pausiert.",
  "dashboard.toastCancelled": "Download abgebrochen und entfernt.",
  "dashboard.cancelDialogTitle": "Download abbrechen und entfernen?",
  "dashboard.cancelDialogDesc": "Der Auftrag „{name}“ wird sofort aus der Queue entfernt.",
  "dashboard.cancelDialogConfirm": "Abbrechen & entfernen",
  "dashboard.recentTitle": "Letzte Aktivitäten",
  "dashboard.recentViewAll": "Alle anzeigen",
  "dashboard.recentEmpty": "Keine Downloads in der History",

  // Ops health strip
  "ops.aria": "Betriebsstatus",
  "ops.writesActive": "Schreibbetrieb aktiv",
  "ops.maintenanceMode": "Wartungsmodus",
  "ops.workerDisabled": "deaktiviert",
  "ops.workerIdle": "wartend",
  "ops.workerPaused": "pausiert",
  "ops.workerActive": "aktiv",
  "ops.catalogue": "Katalog: {count} Einträge",
  "ops.seriesCount": "{count} Serien",
  "ops.moviesCount": "{count} Filme",
  "ops.staleSuffix": "veraltet",
  "ops.catalogueError": "Katalog-Sync-Fehler",
  "ops.staleSnapshot":
    "Bestands-Snapshot veraltet ({apps}). Sync unter Bestand oder Einstellungen ausführen.",
  "ops.enrichmentRunning": "Aktiv",
  "ops.enrichmentReady": "Bereit",
  "ops.sourceModules": "Sendermodule ({enabled}/{total}):",
  "ops.unhealthyCount": "({count} gestört)",

  // Downloads page
  "downloads.title": "Downloads",
  "downloads.description":
    "Verwalte Queue, Prioritäten, Transport-Lanes, Bandbreitenlimit und History",
  "downloads.updatedPrefix": "Aktualisiert",
  "downloads.pageRange": "{range} von {total} · höchstens {pageSize} pro Seite",

  // Search page
  "search.title": "Suche",
  "search.description":
    "Durchsuche den lokalen Mediathek-Katalog, SRF und YouTube-Quellen mit direktem Batch-Download",
  "search.emptyTitle": "Suche starten",
  "search.emptyDesc":
    "Gib einen Sendungs-, Film- oder Kurztitel (auch 1 Zeichen wie „M“) ein oder wähle ein Beispiel:",

  // Library / Shows page
  "shows.title": "Bestand (Sonarr & Radarr)",
  "shows.description":
    "Read-only-Abgleich deiner überwachten Sonarr- und Radarr-Einträge mit lokalem Mediathek-Katalog & Ablauf-Radar",
  "shows.tabWanted": "Gesuchter Bestand",
  "shows.tabCache": "Historische Shows",

  // Rulesets page
  "rulesets.title": "Rulesets",
  "rulesets.description":
    "Matching-Regeln für Mediathek-Serien sowie gebündelte Vorlagen zum Testen und Übernehmen.",
  "rulesets.new": "Neues Ruleset",
  "rulesets.importJson": "JSON importieren",
  "rulesets.tabCustom": "Eigene Rulesets",
  "rulesets.tabBundled": "Gebündelte Rulesets",

  // Diagnostics / Logs page
  "logs.title": "Diagnose & Live-Aktivität",
  "logs.description":
    "Persistentes, redaktiertes Audit-Log aller Newznab-, SAB-, Sync- und Worker-Ereignisse sowie schreibfreier Match-Debugger.",
  "logs.tabLive": "Audit-Log & Live",
  "logs.tabMatch": "Match-Diagnose",
  "logs.tabDiagnosisTitle": "Letzte Suchdiagnose dieses Browser-Tabs",
  "logs.tabDiagnosisReload": "Bericht neu lesen",
  "logs.tabDiagnosisHint":
    "Automatisch beim Öffnen geladen (max. 5 Minuten gültig). Keine Suchtexte, Medien-URLs, Bibliotheksdaten oder Tokens gespeichert.",
  "logs.lookupLabel": "Diagnose-ID abrufen (X-Pingufunk-Diagnostic-Id)",
  "logs.lookupPlaceholder": "UUID aus X-Pingufunk-Diagnostic-Id einfügen…",
  "logs.lookupSubmit": "Abrufen",
  "logs.lookupInvalid": "Bitte eine gültige Diagnose-UUID eingeben.",
  "logs.guidanceTitle": "Die Zustände getrennt prüfen",

  // Settings page & Appearance card
  "settings.title": "Einstellungen",
  "settings.description":
    "Konfiguration für Downloads, Matching, Quellen, Server-Secrets, Caches und Systemstatus.",
  "settings.reloadSaved": "Gespeicherten Stand neu laden",
  "settings.loadError":
    "Einstellungen konnten nicht geladen werden. Es werden keine Ersatzwerte gespeichert.",
  "settings.searchAria": "Einstellungen durchsuchen",
  "settings.searchPlaceholder": "Einstellung suchen (z. B. Proxy, Sonarr, SponsorBlock, Backup)…",
  "settings.searchNoMatch": "Keine passende Einstellungs-Sektion gefunden.",
  "settings.tab.general": "Allgemein",
  "settings.tab.api": "API-Keys",
  "settings.tab.matching": "Matching",
  "settings.tab.youtube": "YouTube",
  "settings.tab.cache": "Cache",
  "settings.tab.system": "System",
  "settings.appearance.title": "Darstellung & Sprache",
  "settings.appearance.description":
    "Farbschema und Oberfläche-Sprache werden lokal im Browser gespeichert. Externe Newznab-/SAB-Protokolle bleiben unverändert.",
  "settings.appearance.themeLabel": "Farbschema",
  "settings.appearance.themeHint": "Wechselt zwischen hellem, dunklem oder System-Farbschema.",
  "settings.appearance.localeLabel": "Sprache der Web-UI",
  "settings.appearance.localeHint":
    "Schaltet Navigation, Oberflächen-Texte sowie Datums- und Zahlenformate zwischen Deutsch und Englisch um.",
  "settings.general.title": "Allgemeine Einstellungen",
  "settings.general.description": "Download-Pfad, Verarbeitung und Qualitätspräferenzen",
  "settings.general.unsaved": "Ungespeichert",
  "settings.general.downloadPath": "Download-Pfad",
  "settings.general.downloadPathHelp": "Verzeichnis für heruntergeladene Dateien",
  "settings.general.quality": "Bevorzugte Qualität",
  "settings.general.qualityAll": "Alle Qualitäten",
  "settings.general.qualityBest": "Nur beste verfügbare",
  "settings.general.quality1080": "Nur 1080p (Full HD)",
  "settings.general.quality720": "Nur 720p (HD)",
  "settings.general.quality480": "Nur 480p (SD)",
  "settings.general.qualityHelp": "Welche Qualitäten sollen im Newznab-Feed angezeigt werden?",
  "settings.general.mkvTitle": "MP4 in MKV konvertieren",
  "settings.general.mkvDesc":
    "Deaktivieren, wenn ein externes Tool wie Tdarr die Medienverarbeitung übernimmt. Heruntergeladene MP4-Dateien bleiben dann unverändert.",
  "settings.general.subsTitle": "Untertitel herunterladen und einbetten",
  "settings.general.subsDesc":
    "Lädt verfügbare Mediathek-Untertitel (TTML/VTT → SRT) herunter und muxt sie verlustfrei in MKV bzw. legt sie bei MP4 als Sidecar-.srt ab.",
  "settings.general.origAudioTitle": "Originalton als zweite Tonspur beibehalten",
  "settings.general.origAudioDesc":
    "ARD (MP4→MKV), ARTE & ZDF/3sat (HLS→MKV): behält neben Deutsch (Standard) eine verifizierte Originaltonspur bei — niemals Audiodeskription.",
  "settings.general.surroundTitle": "5.1-Surround bevorzugen",
  "settings.general.surroundDesc":
    'Wählt bei HLS-Manifesten mit CHANNELS="6" (DD5.1 / DDP5.1) bevorzugt Mehrkanalton statt Stereo.',
  "settings.general.addAudioTitle": "Zusatz-Tonspuren (AD / KS) muxen",
  "settings.general.addAudioDesc":
    "Muxt optionale Zusatzspuren (z. B. Audiodeskription mit visual_impaired-Disposition, Klare Sprache) in einem FFmpeg-Pass.",
  "settings.general.coverTitle": "Cover-Art einbetten",
  "settings.general.coverDesc":
    "Lädt verfügbare Sender-/YouTube-Vorschaubilder SSRF-geprüft (max. 5 MiB) und bettet sie als MKV-Anhang ein.",
  "settings.general.nfoTitle": "Sidecar-.nfo schreiben",
  "settings.general.nfoDesc":
    "Erzeugt eine Kodi-/Jellyfin-/Plex-kompatible .nfo-Metadatendatei und verschiebt sie atomar neben die Videodatei.",

  // Setup wizard
  "setup.navAria": "Setup-Schritte",
  "setup.stepAria": "Schritt {index}: {title}",
  "setup.stepCounter": "Schritt {current} von {total}: {title}",
  "setup.step.welcome": "Willkommen",
  "setup.step.paths": "Pfade",
  "setup.step.api": "API-Keys & Prüfung",
  "setup.step.arr": "*arr Setup",
  "setup.step.done": "Fertig",
  "setup.welcomeTitle": "Willkommen bei Pingufunk",
  "setup.welcomeBody":
    "Pingufunk indiziert Inhalte aus deutschsprachigen Mediatheken und macht sie für Sonarr und Radarr verfügbar. Dieser Assistent führt dich durch die Einrichtung.",
  "setup.welcomeStart": "Los geht's",
  "setup.pathTitle": "Download-Pfad",
  "setup.pathSubtitle": "Wo sollen die Downloads gespeichert werden?",
  "setup.pathHelp":
    "Prüft lokale Pfadsyntax ohne URL oder Steuerzeichen; Änderungen werden beim Klick auf „Weiter“ direkt gespeichert.",
  "setup.pathValidate": "Eingabe prüfen",
  "setup.pathValid": "Pfadsyntax gültig",
  "setup.pathInvalid": "Ungültige Pfadeingabe",
  "setup.doneTitle": "Setup abgeschlossen!",
  "setup.doneBody":
    'Pingufunk ist jetzt eingerichtet. Du kannst alle Optionen jederzeit unter "Einstellungen" anpassen.',
  "setup.doneSummary": "Zusammenfassung:",
  "setup.doneConfigured": "Konfiguriert",
  "setup.doneNotConfigured": "Nicht konfiguriert",
  "setup.doneToDashboard": "Zum Dashboard",

  // Login page
  "login.title": "Web-UI Anmeldung",
  "login.description": "Melde dich mit dem serverseitig konfigurierten Pingufunk-Passwort an.",
  "login.checking": "Sitzungsstatus wird geprüft…",
  "login.passwordLabel": "Passwort",
  "login.passwordPlaceholder": "Web-UI Passwort eingeben",
  "login.showPassword": "Passwort anzeigen",
  "login.hidePassword": "Passwort verbergen",
  "login.rateLimited": "Zu viele Anmeldeversuche. Bitte in {seconds} s erneut versuchen.",
  "login.waiting": "Warten ({seconds} s)…",
  "login.submit": "Anmelden",
  "login.cookieHint":
    "Sitzung wird per HttpOnly-Cookie geschützt und kann serverseitig widerrufen werden.",
  "login.failed": "Anmeldung fehlgeschlagen",
  "login.networkError": "Netzwerkfehler bei der Anmeldung",
} as const;

export type I18nKey = keyof typeof DE_MESSAGES;
export type MessageDictionary = Record<I18nKey, string>;
