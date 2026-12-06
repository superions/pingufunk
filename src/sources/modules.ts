import type { ApiResultItem } from "@/types";
import type { SourceModule, SourceModuleId } from "./types";
import { ardSource } from "./ard";
import { zdfSource } from "./zdf";
import { arteSource } from "./arte";
import { srfSource } from "./srf";
import { orfSource } from "./orf";
import { youtubeSource } from "./youtube";
import { genericSource } from "./generic";

/** The 7 isolated source modules evaluated in specificity order behind the error firewall. */
export const sourceModules: readonly SourceModule[] = [
  ardSource,
  zdfSource,
  arteSource,
  srfSource,
  orfSource,
  youtubeSource,
  genericSource,
];

export function getSourceModule(id: SourceModuleId): SourceModule {
  const found = sourceModules.find((mod) => mod.id === id);
  if (!found) throw new Error(`Unknown source module: ${id}`);
  return found;
}

export function selectSourceModule(item: ApiResultItem): SourceModule {
  return sourceModules.find((mod) => mod.matches(item)) ?? genericSource;
}
