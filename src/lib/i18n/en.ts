import type { MessageDictionary } from "./de";

/**
 * English Web-UI dictionary.
 * Typed against `MessageDictionary` so TypeScript 7 fails compilation if any key drifts from `de.ts`.
 */
export const EN_MESSAGES: MessageDictionary = {
  // Navigation & shell
  "shell.skipToContent": "Skip to main content",
  "nav.mainAria": "Main navigation",
  "nav.sectionsAria": "Sections",
  "nav.group.operations": "Operations",
  "nav.group.library": "Library",
  "nav.group.system": "System",
  "nav.dashboard": "Dashboard",
  "nav.search": "Search",
  "nav.downloads": "Downloads",
  "nav.logs": "Diagnostics",
  "nav.shows": "Library",
  "nav.rulesets": "Rulesets",
  "nav.settings": "Settings",
  "nav.setup": "Setup",
  "nav.sidebarExpand": "Expand sidebar",
  "nav.sidebarCollapse": "Collapse sidebar",
  "nav.logout": "Sign out",
  "nav.livePrefix": "Live",
  "nav.liveTooltipPrefix": "Live updates",

  // Live SSE status
  "sse.connected": "Connected",
  "sse.connecting": "Connecting…",
  "sse.limit_reached": "Limit reached (503)",
  "sse.polling": "Polling fallback",

  // Maintenance banner
  "maintenance.bannerPrefix": "Maintenance mode active",
  "maintenance.bannerSuffix": "— writes, downloads, and background syncs are paused.",
  "maintenance.disabledTooltip": "Disabled in maintenance mode",

  // Theme & language switchers
  "theme.ariaGroup": "Choose color theme",
  "theme.light": "Light",
  "theme.dark": "Dark",
  "theme.system": "System",
  "theme.collapsedTitle": "Theme: {current} (click for {next})",
  "theme.collapsedAria": "Switch color theme (currently {current})",
  "locale.ariaGroup": "Choose language",
  "locale.de": "Deutsch",
  "locale.en": "English",
  "locale.collapsedTitle": "Language: {current} (click for {next})",
  "locale.collapsedAria": "Switch language (currently {current})",

  // Shared UI primitives
  "common.copy": "Copy",
  "common.copied": "Copied",
  "common.refresh": "Refresh",
  "common.refreshing": "Refreshing…",
  "common.reload": "Reload",
  "common.back": "Back",
  "common.next": "Next",
  "common.cancel": "Cancel",
  "common.save": "Save",
  "common.discard": "Discard",
  "common.saveChanges": "Save changes",
  "common.unsavedAria": "Unsaved changes",
  "common.unsavedOne": "unsaved change",
  "common.unsavedMany": "unsaved changes",
  "common.actionFailed": "Action failed.",

  // Download status pills
  "status.downloading": "Downloading",
  "status.converting": "Converting",
  "status.queued": "Queued",
  "status.completed": "Completed",
  "status.failed": "Failed",
  "status.paused": "Paused",

  // Expiry badges
  "expiry.today": "Expires today",
  "expiry.oneDay": "Expires in 1 day",
  "expiry.days": "Expires in {days} days",

  // Dashboard
  "dashboard.title": "Dashboard",
  "dashboard.description": "Operational status, active downloads, and expiry radar",
  "dashboard.setupBannerAria": "Initial setup notice",
  "dashboard.setupBannerTitle": "Setup incomplete:",
  "dashboard.setupBannerBody":
    "Configure download path, Sonarr/Radarr, and quality rules in a few quick steps.",
  "dashboard.setupBannerAction": "Start setup",
  "dashboard.quickSearchTitle": "Search Mediathek",
  "dashboard.quickSearchDesc": "Find shows, movies, and YouTube channels directly",
  "dashboard.quickDownloadsTitle": "Manage downloads",
  "dashboard.quickDownloadsSummary": "{active} active, {history} in history",
  "dashboard.expiringAria": "Expiry radar",
  "dashboard.expiringInactive": "Expiry radar inactive: Sonarr and Radarr are not connected yet.",
  "dashboard.expiringConnect": "Connect in setup",
  "dashboard.expiringTitle": "Expiring soon (≤ 7 days)",
  "dashboard.expiringOpenLibrary": "Open library",
  "dashboard.expiringEmpty": "No missing Sonarr/Radarr titles expire within the next 7 days.",
  "dashboard.kindSeries": "Series",
  "dashboard.kindMovie": "Movie",
  "dashboard.activeTitle": "Active downloads",
  "dashboard.activeRefreshAria": "Refresh downloads",
  "dashboard.activeEmptyTitle": "No active downloads",
  "dashboard.activeEmptyDesc":
    "Jobs queued via Sonarr, Radarr, or web search will appear here live.",
  "dashboard.activeLoadError": "Could not load download status. Please try again.",
  "dashboard.transferPaused": "Paused",
  "dashboard.transferQueued": "Waiting in queue",
  "dashboard.transferMuxing": "Muxing…",
  "dashboard.transferRemaining": "{time} remaining",
  "dashboard.transferRunning": "Transferring…",
  "dashboard.actionResume": "Resume",
  "dashboard.actionPause": "Pause",
  "dashboard.actionCancel": "Cancel and remove",
  "dashboard.toastResumed": "Download resumed.",
  "dashboard.toastPaused": "Download paused.",
  "dashboard.toastCancelled": "Download cancelled and removed.",
  "dashboard.cancelDialogTitle": "Cancel and remove download?",
  "dashboard.cancelDialogDesc": 'The job "{name}" will be removed from the queue immediately.',
  "dashboard.cancelDialogConfirm": "Cancel & remove",
  "dashboard.recentTitle": "Recent activity",
  "dashboard.recentViewAll": "View all",
  "dashboard.recentEmpty": "No downloads in history",

  // Ops health strip
  "ops.aria": "Operational status",
  "ops.writesActive": "Writes enabled",
  "ops.maintenanceMode": "Maintenance mode",
  "ops.workerDisabled": "disabled",
  "ops.workerIdle": "idle",
  "ops.workerPaused": "paused",
  "ops.workerActive": "active",
  "ops.catalogue": "Catalogue: {count} items",
  "ops.seriesCount": "{count} series",
  "ops.moviesCount": "{count} movies",
  "ops.staleSuffix": "stale",
  "ops.catalogueError": "Catalogue sync error",
  "ops.staleSnapshot": "Inventory snapshot stale ({apps}). Run sync in Library or Settings.",
  "ops.enrichmentRunning": "Running",
  "ops.enrichmentReady": "Ready",
  "ops.sourceModules": "Source modules ({enabled}/{total}):",
  "ops.unhealthyCount": "({count} degraded)",

  // Downloads page
  "downloads.title": "Downloads",
  "downloads.description": "Manage queue, priorities, transport lanes, speed limit, and history",
  "downloads.updatedPrefix": "Updated",
  "downloads.pageRange": "{range} of {total} · up to {pageSize} per page",

  // Search page
  "search.title": "Search",
  "search.description":
    "Search the local Mediathek catalogue, SRF, and YouTube sources with direct batch enqueue",
  "search.emptyTitle": "Start searching",
  "search.emptyDesc":
    'Enter a show, movie, or short title (even 1 character like "M") or pick an example:',

  // Library / Shows page
  "shows.title": "Library (Sonarr & Radarr)",
  "shows.description":
    "Read-only match of your monitored Sonarr and Radarr inventory against the local Mediathek catalogue & expiry radar",
  "shows.tabWanted": "Monitored library",
  "shows.tabCache": "Historical shows",

  // Rulesets page
  "rulesets.title": "Rulesets",
  "rulesets.description":
    "Matching rules for Mediathek series plus bundled templates to test and clone.",
  "rulesets.new": "New ruleset",
  "rulesets.importJson": "Import JSON",
  "rulesets.tabCustom": "Custom rulesets",
  "rulesets.tabBundled": "Bundled rulesets",

  // Diagnostics / Logs page
  "logs.title": "Diagnostics & Live Activity",
  "logs.description":
    "Persistent, redacted audit log of Newznab, SAB, sync, and worker events plus read-only match debugger.",
  "logs.tabLive": "Audit log & Live",
  "logs.tabMatch": "Match debugger",
  "logs.tabDiagnosisTitle": "Latest search diagnosis from this browser tab",
  "logs.tabDiagnosisReload": "Reload report",
  "logs.tabDiagnosisHint":
    "Loaded automatically on open (valid for up to 5 minutes). No search terms, media URLs, library data, or tokens are stored.",
  "logs.lookupLabel": "Look up Diagnostic ID (X-Pingufunk-Diagnostic-Id)",
  "logs.lookupPlaceholder": "Paste UUID from X-Pingufunk-Diagnostic-Id…",
  "logs.lookupSubmit": "Fetch",
  "logs.lookupInvalid": "Please enter a valid diagnostic UUID.",
  "logs.guidanceTitle": "Inspect states separately",

  // Settings page & Appearance card
  "settings.title": "Settings",
  "settings.description":
    "Configure downloads, matching, sources, server secrets, caches, and system status.",
  "settings.reloadSaved": "Reload saved state",
  "settings.loadError": "Could not load settings. No fallback values will be saved.",
  "settings.searchAria": "Search settings",
  "settings.searchPlaceholder": "Search setting (e.g. Proxy, Sonarr, SponsorBlock, Backup)…",
  "settings.searchNoMatch": "No matching settings section found.",
  "settings.tab.general": "General",
  "settings.tab.api": "API Keys",
  "settings.tab.matching": "Matching",
  "settings.tab.youtube": "YouTube",
  "settings.tab.cache": "Cache",
  "settings.tab.system": "System",
  "settings.appearance.title": "Appearance & Language",
  "settings.appearance.description":
    "Color theme and UI language are stored locally in your browser. External Newznab/SAB protocols remain unchanged.",
  "settings.appearance.themeLabel": "Color theme",
  "settings.appearance.themeHint": "Switch between light, dark, or operating-system theme.",
  "settings.appearance.localeLabel": "Web-UI language",
  "settings.appearance.localeHint":
    "Switches navigation, interface labels, and date/number formatting between German and English.",
  "settings.general.title": "General Settings",
  "settings.general.description": "Download path, media processing, and quality preferences",
  "settings.general.unsaved": "Unsaved",
  "settings.general.downloadPath": "Download path",
  "settings.general.downloadPathHelp": "Directory for completed downloads",
  "settings.general.quality": "Preferred quality",
  "settings.general.qualityAll": "All qualities",
  "settings.general.qualityBest": "Best available only",
  "settings.general.quality1080": "1080p (Full HD) only",
  "settings.general.quality720": "720p (HD) only",
  "settings.general.quality480": "480p (SD) only",
  "settings.general.qualityHelp": "Which qualities should be advertised in the Newznab feed?",
  "settings.general.mkvTitle": "Convert MP4 to MKV",
  "settings.general.mkvDesc":
    "Disable if an external tool such as Tdarr handles remuxing. Downloaded MP4 files remain untouched.",
  "settings.general.subsTitle": "Download and embed subtitles",
  "settings.general.subsDesc":
    "Downloads available broadcaster subtitles (TTML/VTT → SRT) and muxes them losslessly into MKV or writes a sidecar .srt for MP4.",
  "settings.general.origAudioTitle": "Keep original audio as second track",
  "settings.general.origAudioDesc":
    "ARD (MP4→MKV), ARTE & ZDF/3sat (HLS→MKV): preserves a verified original-language track alongside German (default) — never audio description.",
  "settings.general.surroundTitle": "Prefer 5.1 surround audio",
  "settings.general.surroundDesc":
    'Prefers multichannel audio over stereo when HLS manifests advertise CHANNELS="6" (DD5.1 / DDP5.1).',
  "settings.general.addAudioTitle": "Mux additional audio tracks (AD / KS)",
  "settings.general.addAudioDesc":
    "Muxes optional secondary tracks (e.g. audio description with visual_impaired disposition, clear speech) in one FFmpeg pass.",
  "settings.general.coverTitle": "Embed cover art",
  "settings.general.coverDesc":
    "Fetches broadcaster/YouTube thumbnails with SSRF protection (max 5 MiB) and embeds them as MKV attachments.",
  "settings.general.nfoTitle": "Write sidecar .nfo",
  "settings.general.nfoDesc":
    "Generates a Kodi/Jellyfin/Plex-compatible .nfo metadata file and moves it atomically next to the video file.",

  // Setup wizard
  "setup.navAria": "Setup steps",
  "setup.stepAria": "Step {index}: {title}",
  "setup.stepCounter": "Step {current} of {total}: {title}",
  "setup.step.welcome": "Welcome",
  "setup.step.paths": "Paths",
  "setup.step.api": "API Keys & Check",
  "setup.step.arr": "*arr Setup",
  "setup.step.done": "Done",
  "setup.welcomeTitle": "Welcome to Pingufunk",
  "setup.welcomeBody":
    "Pingufunk indexes German-language public broadcaster Mediatheks and exposes them to Sonarr and Radarr. This wizard guides you through the initial setup.",
  "setup.welcomeStart": "Get started",
  "setup.pathTitle": "Download path",
  "setup.pathSubtitle": "Where should completed downloads be stored?",
  "setup.pathHelp":
    'Validates local path syntax without URLs or control characters; changes are saved immediately on "Next".',
  "setup.pathValidate": "Validate input",
  "setup.pathValid": "Path syntax valid",
  "setup.pathInvalid": "Invalid path input",
  "setup.doneTitle": "Setup complete!",
  "setup.doneBody": 'Pingufunk is ready. You can adjust any option later under "Settings".',
  "setup.doneSummary": "Summary:",
  "setup.doneConfigured": "Configured",
  "setup.doneNotConfigured": "Not configured",
  "setup.doneToDashboard": "Go to dashboard",

  // Login page
  "login.title": "Web-UI Sign In",
  "login.description": "Sign in with the server-side configured Pingufunk password.",
  "login.checking": "Checking session status…",
  "login.passwordLabel": "Password",
  "login.passwordPlaceholder": "Enter Web-UI password",
  "login.showPassword": "Show password",
  "login.hidePassword": "Hide password",
  "login.rateLimited": "Too many sign-in attempts. Please retry in {seconds} s.",
  "login.waiting": "Wait ({seconds} s)…",
  "login.submit": "Sign in",
  "login.cookieHint":
    "Your session is protected by an HttpOnly cookie and can be revoked server-side.",
  "login.failed": "Sign-in failed",
  "login.networkError": "Network error while signing in",
};
