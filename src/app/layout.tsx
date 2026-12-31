import type { Metadata } from "next";
import { headers } from "next/headers";
import { Inter } from "next/font/google";
import "./globals.css";
import { MaintenanceBanner } from "@/components/layout/maintenance-banner";
import { Sidebar } from "@/components/layout/sidebar";
import { ToastProvider } from "@/components/shared/toast-provider";
import { LiveEventsProvider } from "@/contexts/live-events-context";
import { LocaleProvider } from "@/contexts/locale-context";
import { SettingsProvider } from "@/contexts/settings-context";
import { ThemeProvider } from "@/contexts/theme-context";
import { PRODUCT_DESCRIPTION, PRODUCT_NAME } from "@/lib/brand";

const inter = Inter({ subsets: ["latin"] });

export const metadata: Metadata = {
  title: {
    default: PRODUCT_NAME,
    template: `%s — ${PRODUCT_NAME}`,
  },
  description: PRODUCT_DESCRIPTION,
  applicationName: PRODUCT_NAME,
  icons: {
    icon: [
      { url: "/branding/pingufunk-mark.svg", type: "image/svg+xml" },
      { url: "/branding/pingufunk-icon.png", type: "image/png", sizes: "64x64" },
    ],
    apple: "/logo.png",
  },
};

const THEME_INIT_SCRIPT = `(function(){try{var s=localStorage.getItem('pingufunk-theme');var m=window.matchMedia('(prefers-color-scheme: dark)').matches;var d=s==='dark'||(s!=='light'&&m);document.documentElement.classList.toggle('dark',d);document.documentElement.style.colorScheme=d?'dark':'light';var l=localStorage.getItem('pingufunk-locale');if(l==='en'||l==='de'){document.documentElement.lang=l;}}catch(e){}})();`;

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  // Per-request cryptographic nonce forwarded by `src/proxy.ts` for strict CSP without script `'unsafe-inline'`.
  const nonce = (await headers()).get("x-nonce") ?? undefined;

  return (
    <html lang="de" suppressHydrationWarning>
      <head>
        <script nonce={nonce} dangerouslySetInnerHTML={{ __html: THEME_INIT_SCRIPT }} />
      </head>
      <body className={`${inter.className} overflow-hidden`}>
        <LocaleProvider>
          <ThemeProvider>
            <SettingsProvider>
              <LiveEventsProvider>
                <ToastProvider>
                  <a
                    href="#main-content"
                    className="sr-only focus:not-sr-only focus:fixed focus:left-3 focus:top-3 focus:z-50 focus:rounded-md focus:bg-primary focus:px-3 focus:py-2 focus:text-sm focus:font-medium focus:text-primary-foreground focus:shadow-md"
                  >
                    Zum Hauptinhalt springen
                  </a>
                  <div className="flex h-screen overflow-hidden">
                    <Sidebar />
                    <div className="flex-1 min-w-0 flex flex-col overflow-hidden">
                      <MaintenanceBanner />
                      <main
                        id="main-content"
                        tabIndex={-1}
                        className="relative flex-1 min-w-0 overflow-y-auto"
                      >
                        {children}
                      </main>
                    </div>
                  </div>
                </ToastProvider>
              </LiveEventsProvider>
            </SettingsProvider>
          </ThemeProvider>
        </LocaleProvider>
      </body>
    </html>
  );
}
