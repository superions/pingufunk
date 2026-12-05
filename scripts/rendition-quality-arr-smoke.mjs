#!/usr/bin/env node
// Runs all 8 native rendition/audio/TBA/runtime-conflict variants on a single
// owned Arr stack (Sonarr + Radarr + Prowlarr), resetting only the fast
// Pingufunk container + virgin SQLite database between variants.

import {
  up,
  load,
  disposeOwned,
  disposeOnSignal,
  bootstrap,
  movieFixture,
  seriesFixture,
  movieSearch,
  boundaries,
  resetPingufunkScenario,
  updateSonarrEpisodeFixture,
} from "./arr-test-instances.mjs";

const variants = [
  {
    name: "720p",
    renditionQuality: "720p",
    placeholderEpisode: true,
    localizedEpisode: false,
    runtimeConflict: false,
    sonarr: { title: "TBA", runtime: 10, airDate: "2024-01-01" },
  },
  {
    name: "runtime-conflict",
    renditionQuality: "720p",
    placeholderEpisode: true,
    localizedEpisode: false,
    runtimeConflict: true,
    sonarr: { title: "TBA", runtime: 50, airDate: "2099-01-01" },
  },
  {
    name: "localized-720p",
    renditionQuality: "720p",
    placeholderEpisode: false,
    localizedEpisode: true,
    runtimeConflict: false,
    sonarr: { title: "Synthetic Episode", runtime: 10, airDate: "2024-01-01" },
  },
  {
    name: "unknown",
    renditionQuality: "unknown",
    placeholderEpisode: false,
    localizedEpisode: false,
    runtimeConflict: false,
  },
  {
    name: "conflicting",
    renditionQuality: "conflicting",
    placeholderEpisode: false,
    localizedEpisode: false,
    runtimeConflict: false,
  },
  {
    name: "ard-1080p",
    renditionQuality: "ard-1080p",
    placeholderEpisode: false,
    localizedEpisode: false,
    runtimeConflict: false,
  },
  {
    name: "arte-missing",
    renditionQuality: "arte-missing",
    placeholderEpisode: false,
    localizedEpisode: false,
    runtimeConflict: false,
  },
  {
    name: "arte-empty",
    renditionQuality: "arte-empty",
    placeholderEpisode: false,
    localizedEpisode: false,
    runtimeConflict: false,
  },
];

process.env.PINGUFUNK_ARR_QA_SOURCE_AUDIO = "1";
process.env.PINGUFUNK_ARR_QA_MOVIE_CORRELATION = "1";
process.env.PINGUFUNK_ARR_QA_TBA = "1";
process.env.PINGUFUNK_ARR_QA_RENDITION_QUALITY = "720p";
delete process.env.PINGUFUNK_ARR_QA_LOCALIZED_EPISODE;
delete process.env.PINGUFUNK_ARR_QA_RUNTIME_CONFLICT;

let root, manifest;
const removeSignalHandlers = disposeOnSignal(() => [root, manifest]);

try {
  root = await up((allocated, current) => {
    root = allocated;
    manifest = current;
  });
  manifest = load(root);
  await bootstrap(root, manifest);
  // Seed Radarr and Sonarr fixtures concurrently (disjoint containers and DB files).
  await Promise.all([movieFixture(root, manifest), seriesFixture(root, manifest)]);

  let currentSonarrKey = "TBA|10|2024-01-01";
  for (let index = 0; index < variants.length; index++) {
    const variant = variants[index];
    if (index > 0) {
      await resetPingufunkScenario(root, manifest, variant);
    }
    await movieSearch(root, manifest, "radarr");
    if (variant.sonarr) {
      const nextKey = `${variant.sonarr.title}|${variant.sonarr.runtime}|${variant.sonarr.airDate}`;
      if (nextKey !== currentSonarrKey) {
        await updateSonarrEpisodeFixture(root, manifest, variant.sonarr);
        currentSonarrKey = nextKey;
      }
      await movieSearch(root, manifest, "sonarr");
    }
    console.log(`Disposable native rendition gate passed: ${variant.name}`);
  }
  await boundaries(root, manifest);
} catch (error) {
  console.error(
    error?.message?.startsWith("Owned") || error?.message?.startsWith("Exact")
      ? error.message
      : "Owned native rendition gate failed; private diagnostics suppressed"
  );
  process.exitCode = 1;
} finally {
  removeSignalHandlers();
  if (manifest) {
    try {
      disposeOwned(root, manifest);
    } catch {
      console.error("Owned rendition cleanup incomplete; fixture retained for inspection");
      process.exitCode = 1;
    }
  }
}
