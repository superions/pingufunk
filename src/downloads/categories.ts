import { prisma } from "@/lib/db";
import { isValidDownloadCategory, parseCategoryListSetting } from "@/lib/download-path-input";
import { configuredSetting } from "@/lib/settings-schema";
import { publicDownloadCategory } from "@/lib/download-paths";

const STANDARD_SAB_CATEGORIES = [
  "sonarr",
  "tv",
  "radarr",
  "movies",
  "sonarr_blackhole",
  "radarr_blackhole",
] as const;

/** Combine standard SAB categories + configured `download.categories` + distinct active DB categories. */
export async function getAvailableCategories(): Promise<string[]> {
  const { getSetting } = await import("@/lib/settings");
  const seen = new Set<string>(STANDARD_SAB_CATEGORIES);
  const ordered: string[] = [...STANDARD_SAB_CATEGORIES];

  const rawConfigured = await getSetting("download.categories");
  if (rawConfigured !== null) {
    const configured = configuredSetting("download.categories", rawConfigured);
    for (const category of parseCategoryListSetting(configured) ?? []) {
      if (!seen.has(category)) {
        seen.add(category);
        ordered.push(category);
      }
    }
  }

  try {
    const distinctRows = await prisma.download.findMany({
      distinct: ["category"],
      select: { category: true },
    });
    for (const row of distinctRows) {
      const pub = publicDownloadCategory(row.category);
      if (pub !== "default" && isValidDownloadCategory(pub) && !seen.has(pub)) {
        seen.add(pub);
        ordered.push(pub);
      }
    }
  } catch {
    // Keep standard + configured categories even if DB read is mocked or empty.
  }

  return ordered;
}

export async function getCategoriesResponse(): Promise<{ categories: string[] }> {
  const categories = await getAvailableCategories();
  return { categories: ["*", ...categories] };
}

export async function getConfigResponse(): Promise<object> {
  const { getSetting } = await import("@/lib/settings");
  const [downloadPathSetting, categories] = await Promise.all([
    getSetting("download.path"),
    getAvailableCategories(),
  ]);
  const downloadPath = downloadPathSetting || process.env.DOWNLOAD_FOLDER_PATH || "/downloads";

  return {
    config: {
      misc: {
        complete_dir: downloadPath,
        enable_tv_sorting: false,
        enable_movie_sorting: false,
        pre_check: false,
        history_retention: "-1",
        history_retention_option: "all",
      },
      categories: categories.map((name) => ({
        name,
        pp: "",
        script: "Default",
        dir: "",
        priority: -100,
      })),
      sorters: [],
    },
  };
}
