import type { SourceModule } from "./types";
import { ardSource } from "./ard";
import { zdfSource } from "./zdf";
import { arteSource } from "./arte";
import { srfSource } from "./srf";
import { orfSource } from "./orf";
import { kikaSource } from "./kika";
import { phoenixSource } from "./phoenix";
import { youtubeSource } from "./youtube";
import { genericSource } from "./generic";

/** The 9 isolated source modules evaluated in specificity order behind the error firewall. */
export const sourceModules: readonly SourceModule[] = [
  ardSource,
  zdfSource,
  arteSource,
  srfSource,
  orfSource,
  kikaSource,
  phoenixSource,
  youtubeSource,
  genericSource,
];
