"use client";

import { Palette } from "lucide-react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { LocaleToggle } from "@/components/shared/locale-toggle";
import { ThemeToggle } from "@/components/shared/theme-toggle";
import { useLocale } from "@/contexts/locale-context";

/** Local browser preferences card for color theme and Web-UI language (`de` / `en`). */
export function AppearanceLanguageCard() {
  const { t } = useLocale();

  return (
    <Card>
      <CardHeader>
        <CardTitle as="h2" className="flex items-center gap-2 text-base">
          <Palette className="w-4 h-4" />
          {t("settings.appearance.title")}
        </CardTitle>
        <CardDescription>{t("settings.appearance.description")}</CardDescription>
      </CardHeader>
      <CardContent className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <div className="space-y-2 rounded-md border bg-muted/20 p-3">
          <div>
            <p className="text-sm font-medium">{t("settings.appearance.themeLabel")}</p>
            <p className="text-xs text-muted-foreground mt-0.5">
              {t("settings.appearance.themeHint")}
            </p>
          </div>
          <ThemeToggle />
        </div>
        <div className="space-y-2 rounded-md border bg-muted/20 p-3">
          <div>
            <p className="text-sm font-medium">{t("settings.appearance.localeLabel")}</p>
            <p className="text-xs text-muted-foreground mt-0.5">
              {t("settings.appearance.localeHint")}
            </p>
          </div>
          <LocaleToggle />
        </div>
      </CardContent>
    </Card>
  );
}
