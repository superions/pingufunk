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
  // Expose the mapped Arr-visible path when DOWNLOAD_FOLDER_PATH_MAPPING is set so
  // Sonarr/Radarr `get_config` `complete_dir` matches history `storage` paths.
  const downloadPath =
    getDownloadPathMapping() || downloadPathSetting || getDownloadFolderPathEnv() || "/downloads";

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
