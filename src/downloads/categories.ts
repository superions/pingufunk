import { getAvailableCategories } from "@/lib/download-paths";
import { getDownloadFolderPathEnv, getDownloadPathMapping } from "@/lib/env";

export { getAvailableCategories };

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
  const downloadPath = downloadPathSetting || getDownloadFolderPathEnv() || "/downloads";
  // Report the Arr-visible root when DOWNLOAD_FOLDER_PATH_MAPPING is active so `complete_dir`
  // and category `dir` align with `history[].storage`.
  const reportedCompleteDir = getDownloadPathMapping() || downloadPath;

  return {
    config: {
      misc: {
        complete_dir: reportedCompleteDir,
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
        dir: name === "default" ? "" : name,
        priority: -100,
      })),
      sorters: [],
    },
  };
}
