export type ThemePreference = "system" | "light" | "dark";

export const THEME_STORAGE_KEY = "pingufunk.theme";

function parseThemePreference(raw: string | null | undefined): ThemePreference {
  if (raw === "light" || raw === "dark" || raw === "system") return raw;
  return "system";
}

export function readStoredTheme(): ThemePreference {
  if (typeof window === "undefined") return "system";
  try {
    return parseThemePreference(window.localStorage.getItem(THEME_STORAGE_KEY));
  } catch {
    return "system";
  }
}

function resolveDarkMode(preference: ThemePreference, systemPrefersDark: boolean): boolean {
  if (preference === "dark") return true;
  if (preference === "light") return false;
  return systemPrefersDark;
}

export function applyThemePreference(preference: ThemePreference): boolean {
  if (typeof document === "undefined" || typeof window === "undefined") return false;
  const prefersDark =
    typeof window.matchMedia === "function"
      ? window.matchMedia("(prefers-color-scheme: dark)").matches
      : false;
  const isDark = resolveDarkMode(preference, prefersDark);
  document.documentElement.classList.toggle("dark", isDark);
  document.documentElement.dataset.theme = preference;
  return isDark;
}

export function persistThemePreference(preference: ThemePreference): boolean {
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, preference);
    } catch {
      /* Ignore storage quota or private-mode restrictions. */
    }
  }
  return applyThemePreference(preference);
}

/**
 * Flicker-free inline initialization script executed in `<head>` before hydration.
 * Must stay strictly synchronized with `THEME_STORAGE_KEY` and `resolveDarkMode`.
 */
export const THEME_INIT_SCRIPT = `(function(){try{var p=localStorage.getItem('${THEME_STORAGE_KEY}');if(p!=='light'&&p!=='dark')p='system';var d=p==='dark'||(p==='system'&&window.matchMedia&&window.matchMedia('(prefers-color-scheme: dark)').matches);document.documentElement.classList.toggle('dark',!!d);document.documentElement.dataset.theme=p;}catch(e){}})();`;
