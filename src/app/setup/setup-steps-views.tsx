"use client";

import {
  ArrowLeft,
  ArrowRight,
  Check,
  CheckCircle,
  FolderOpen,
  Loader2,
  Tv,
  X,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useLocale } from "@/contexts/locale-context";
import type { I18nKey } from "@/lib/i18n";

const SETUP_STEPS: ReadonlyArray<{ id: string; titleKey: I18nKey }> = [
  { id: "welcome", titleKey: "setup.step.welcome" },
  { id: "paths", titleKey: "setup.step.paths" },
  { id: "api", titleKey: "setup.step.api" },
  { id: "arr", titleKey: "setup.step.arr" },
  { id: "done", titleKey: "setup.step.done" },
];

export function SetupStepperNav({
  currentStep,
  onSelectStep,
}: {
  currentStep: number;
  onSelectStep: (step: number) => void;
}) {
  const { t } = useLocale();
  const activeStepTitle = t(SETUP_STEPS[currentStep].titleKey);

  return (
    <nav aria-label={t("setup.navAria")} className="mb-8">
      <ol className="flex items-center justify-between mb-3">
        {SETUP_STEPS.map((step, index) => {
          const isCurrent = index === currentStep;
          const isDone = index < currentStep;
          const stepTitle = t(step.titleKey);
          return (
            <li key={step.id} className="flex items-center flex-1 last:flex-none">
              <button
                type="button"
                aria-current={isCurrent ? "step" : undefined}
                aria-label={t("setup.stepAria", { index: index + 1, title: stepTitle })}
                onClick={() => onSelectStep(index)}
                className={`flex shrink-0 items-center gap-2 whitespace-nowrap rounded-full px-2.5 py-1 text-xs font-medium transition-colors cursor-pointer ${
                  isCurrent
                    ? "bg-primary text-primary-foreground"
                    : isDone
                      ? "bg-primary/15 text-primary hover:bg-primary/25"
                      : "bg-muted text-muted-foreground hover:text-foreground"
                }`}
              >
                <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-xs font-semibold">
                  {isDone ? <Check className="w-3.5 h-3.5" /> : index + 1}
                </span>
                <span className="hidden sm:inline pr-1">{stepTitle}</span>
              </button>
              {index < SETUP_STEPS.length - 1 && (
                <div
                  className={`h-0.5 min-w-4 flex-1 mx-2 ${isDone ? "bg-primary" : "bg-muted"}`}
                  aria-hidden="true"
                />
              )}
            </li>
          );
        })}
      </ol>
      <p className="text-center text-sm text-muted-foreground">
        {t("setup.stepCounter", {
          current: currentStep + 1,
          total: SETUP_STEPS.length,
          title: activeStepTitle,
        })}
      </p>
    </nav>
  );
}

export function SetupWelcomeStep({ onStart }: { onStart: () => void }) {
  const { t } = useLocale();
  return (
    <div className="text-center py-8">
      <div className="w-16 h-16 bg-primary/10 rounded-full flex items-center justify-center mx-auto mb-4">
        <Tv className="w-8 h-8 text-primary" />
      </div>
      <h1 className="text-2xl font-bold mb-2">{t("setup.welcomeTitle")}</h1>
      <p className="text-muted-foreground mb-6 max-w-md mx-auto">{t("setup.welcomeBody")}</p>
      <Button onClick={onStart} size="lg">
        {t("setup.welcomeStart")}
        <ArrowRight className="w-4 h-4" />
      </Button>
    </div>
  );
}

export function SetupPathStep({
  downloadPath,
  pathIsValidNow,
  pathValid,
  isValidating,
  isSaving,
  canContinue,
  onChangePath,
  onValidate,
  onBack,
  onContinue,
}: {
  downloadPath: string;
  pathIsValidNow: boolean;
  pathValid: boolean | null;
  isValidating: boolean;
  isSaving: boolean;
  canContinue: boolean;
  onChangePath: (value: string) => void;
  onValidate: () => void;
  onBack: () => void;
  onContinue: () => void;
}) {
  const { t } = useLocale();
  return (
    <div className="space-y-6">
      <div className="flex items-center gap-3">
        <FolderOpen className="w-6 h-6 text-primary shrink-0" />
        <div>
          <h2 className="text-xl font-bold">{t("setup.pathTitle")}</h2>
          <p className="text-sm text-muted-foreground">{t("setup.pathSubtitle")}</p>
        </div>
      </div>

      <div>
        <label htmlFor="setup-download-path" className="text-sm font-medium block mb-1">
          {t("setup.pathTitle")}
        </label>
        <Input
          id="setup-download-path"
          value={downloadPath}
          aria-invalid={!pathIsValidNow}
          onChange={(e) => onChangePath(e.target.value)}
          placeholder="/downloads"
        />
        <p className="text-xs text-muted-foreground mt-1">{t("setup.pathHelp")}</p>
      </div>

      {pathValid !== null && (
        <Badge
          variant="outline"
          className={
            pathValid
              ? "border-status-success-border bg-status-success-surface text-status-success"
              : "border-status-error-border bg-status-error-surface text-status-error"
          }
        >
          {pathValid ? <Check className="w-3 h-3 mr-1" /> : <X className="w-3 h-3 mr-1" />}
          {pathValid ? t("setup.pathValid") : t("setup.pathInvalid")}
        </Badge>
      )}

      <div className="flex justify-between">
        <Button variant="outline" onClick={onBack}>
          <ArrowLeft className="w-4 h-4" />
          {t("common.back")}
        </Button>
        <div className="flex gap-2">
          <Button variant="outline" onClick={onValidate} disabled={isValidating}>
            {t("setup.pathValidate")}
          </Button>
          <Button onClick={onContinue} disabled={!canContinue}>
            {isSaving ? <Loader2 className="w-4 h-4 animate-spin" /> : null}
            {t("common.next")}
            <ArrowRight className="w-4 h-4" />
          </Button>
        </div>
      </div>
    </div>
  );
}

export function SetupDoneStep({
  downloadPath,
  tvdbConfigured,
  tmdbConfigured,
  isFinishing,
  writesEnabled,
  onFinish,
}: {
  downloadPath: string;
  tvdbConfigured: boolean;
  tmdbConfigured: boolean;
  isFinishing: boolean;
  writesEnabled: boolean;
  onFinish: () => void;
}) {
  const { t } = useLocale();
  return (
    <div className="text-center py-8">
      <div className="w-16 h-16 bg-status-success-surface rounded-full flex items-center justify-center mx-auto mb-4">
        <CheckCircle className="w-8 h-8 text-status-success" />
      </div>
      <h2 className="text-2xl font-bold mb-2">{t("setup.doneTitle")}</h2>
      <p className="text-muted-foreground mb-6 max-w-md mx-auto">{t("setup.doneBody")}</p>

      <div className="bg-muted p-4 rounded-lg text-left mb-6 max-w-sm mx-auto">
        <h3 className="font-medium mb-2">{t("setup.doneSummary")}</h3>
        <ul className="text-sm space-y-1 text-muted-foreground">
          <li>
            {t("setup.pathTitle")}: {downloadPath}
          </li>
          <li>TVDB: {tvdbConfigured ? t("setup.doneConfigured") : t("setup.doneNotConfigured")}</li>
          <li>TMDB: {tmdbConfigured ? t("setup.doneConfigured") : t("setup.doneNotConfigured")}</li>
        </ul>
      </div>

      <Button
        onClick={onFinish}
        size="lg"
        disabled={isFinishing || !writesEnabled}
        title={!writesEnabled ? t("maintenance.disabledTooltip") : undefined}
      >
        {isFinishing ? <Loader2 className="w-4 h-4 animate-spin" /> : null}
        {t("setup.doneToDashboard")}
        <ArrowRight className="w-4 h-4" />
      </Button>
    </div>
  );
}
