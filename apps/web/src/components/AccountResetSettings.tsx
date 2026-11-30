import { Trans, useLingui } from "@lingui/react/macro";
import { Button, Spinner } from "@rakazo/ui-web";
import { useState } from "react";
import { botsSidebarDensityPreference } from "../lib/bots-sidebar-density-pref";
import { composerEnterToSendPreference } from "../lib/composer-enter-to-send-pref";
import { diagnosticLogsPreference } from "../lib/diagnostic-log-store";
import { remoteImagesPreference } from "../lib/remote-images-preference";
import { responseStreamingPreference } from "../lib/response-streaming";
import { rpc } from "../lib/rpc";
import { toolActivityPreference } from "../lib/tool-activity-preference";
import { setUiAppearance } from "../lib/ui-appearance";
import { errorText } from "../lib/user-error";
import { SuccessPop } from "./ai/primitives";
import { SettingsRow } from "./SettingsRows";

export type GranularResetScope =
  | "memory"
  | "chats"
  | "groups"
  | "approvals"
  | "consents"
  | "preferences";

const ALL_SCOPES: GranularResetScope[] = [
  "memory",
  "chats",
  "groups",
  "approvals",
  "consents",
  "preferences",
];

function resetLocalPreferences(): void {
  try {
    setUiAppearance("system");
  } catch {
    // Ignore in environments without matchMedia.
  }
  botsSidebarDensityPreference.set("comfortable");
  composerEnterToSendPreference.set(true);
  responseStreamingPreference.set(false);
  toolActivityPreference.set(false);
  remoteImagesPreference.set(false);
  diagnosticLogsPreference.set(true);
}

export function AccountResetSettings({ onReset }: { onReset?: () => Promise<void> }) {
  const { t } = useLingui();
  const [selectedScopes, setSelectedScopes] = useState<GranularResetScope[]>(["memory"]);
  const [confirming, setConfirming] = useState(false);
  const [pending, setPending] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const options: Array<{ id: GranularResetScope; label: string; hint: string }> = [
    {
      id: "memory",
      label: t`Memory`,
      hint: t`Clears saved facts and memory documents in this space.`,
    },
    {
      id: "chats",
      label: t`Chat messages`,
      hint: t`Clears conversation history while keeping your bots intact.`,
    },
    {
      id: "groups",
      label: t`Group chats`,
      hint: t`Deletes multi-bot group conversations in this space.`,
    },
    {
      id: "approvals",
      label: t`Approval rules`,
      hint: t`Clears saved action approval rules and auto-review preferences.`,
    },
    {
      id: "consents",
      label: t`Links & consents`,
      hint: t`Clears trusted link domains and AI data consent records.`,
    },
    {
      id: "preferences",
      label: t`UI preferences`,
      hint: t`Resets theme, timezone, avatar style, and local composer preferences.`,
    },
  ];

  const allSelected = selectedScopes.length === ALL_SCOPES.length;
  const selectedLabels = options
    .filter((opt) => selectedScopes.includes(opt.id))
    .map((opt) => opt.label);

  function toggleScope(scope: GranularResetScope) {
    setConfirming(false);
    setDone(false);
    setError(null);
    setSelectedScopes((prev) =>
      prev.includes(scope) ? prev.filter((item) => item !== scope) : [...prev, scope],
    );
  }

  function toggleAll() {
    setConfirming(false);
    setDone(false);
    setError(null);
    setSelectedScopes(allSelected ? [] : [...ALL_SCOPES]);
  }

  async function runReset() {
    if (pending || selectedScopes.length === 0) return;
    setPending(true);
    setDone(false);
    setError(null);
    try {
      await rpc.account.reset({ scopes: selectedScopes });
      if (selectedScopes.includes("preferences")) {
        resetLocalPreferences();
      }
      setConfirming(false);
      setDone(true);
      await onReset?.().catch(() => undefined);
    } catch (cause) {
      setError(errorText(cause, t`Could not reset data`));
    } finally {
      setPending(false);
    }
  }

  return (
    <SettingsRow
      label={<Trans>Reset data</Trans>}
      control={
        <div className="flex items-center gap-2">
          {done ? <SuccessPop label={t`Reset`} /> : null}
          {!confirming ? (
            <Button
              type="button"
              variant="destructive"
              size="sm"
              data-testid="account-reset-start"
              disabled={pending || selectedScopes.length === 0}
              onClick={() => {
                setDone(false);
                setError(null);
                setConfirming(true);
              }}
            >
              <Trans>Reset…</Trans>
            </Button>
          ) : null}
        </div>
      }
    >
      <div className="mt-3 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-body-sm text-muted-foreground">
            <Trans>Select one or more categories to reset independently.</Trans>
          </p>
          <button
            type="button"
            data-testid="account-reset-scope-all"
            disabled={pending}
            onClick={toggleAll}
            className="text-body-sm font-medium text-foreground underline-offset-2 hover:underline disabled:opacity-50"
          >
            {allSelected ? <Trans>Clear selection</Trans> : <Trans>Select all</Trans>}
          </button>
        </div>
        <fieldset
          aria-label={t`Reset scope`}
          className="grid grid-cols-1 gap-2 border-0 p-0 sm:grid-cols-2"
        >
          {options.map((opt) => {
            const active = selectedScopes.includes(opt.id);
            return (
              <label
                key={opt.id}
                data-testid={`account-reset-scope-${opt.id}`}
                className={`flex cursor-pointer items-start gap-2.5 rounded-md border px-3 py-2 text-left transition-colors ${
                  active
                    ? "border-destructive/60 bg-destructive/10 text-foreground"
                    : "border-border bg-background text-muted-foreground hover:text-foreground"
                }`}
              >
                <input
                  type="checkbox"
                  checked={active}
                  disabled={pending}
                  onChange={() => toggleScope(opt.id)}
                  className="mt-0.5 size-4 accent-destructive"
                />
                <span className="min-w-0">
                  <span className="block text-body-sm font-medium text-foreground">
                    {opt.label}
                  </span>
                  <span className="block text-caption text-muted-foreground">{opt.hint}</span>
                </span>
              </label>
            );
          })}
        </fieldset>
        {confirming ? (
          <div
            className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2"
            data-testid="account-reset-confirm-bar"
          >
            <p className="text-body-sm text-foreground">
              <Trans>Confirm reset ({selectedLabels.join(", ")})? This cannot be undone.</Trans>
            </p>
            <div className="flex items-center gap-2">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={pending}
                onClick={() => setConfirming(false)}
              >
                <Trans>Cancel</Trans>
              </Button>
              <Button
                type="button"
                variant="destructive"
                size="sm"
                data-testid="account-reset-confirm"
                disabled={pending}
                aria-busy={pending}
                onClick={() => void runReset()}
              >
                {pending ? <Spinner aria-hidden /> : null}
                <Trans>Confirm reset</Trans>
              </Button>
            </div>
          </div>
        ) : null}
        {error ? (
          <p role="alert" className="text-body-sm text-destructive">
            {error}
          </p>
        ) : null}
      </div>
    </SettingsRow>
  );
}
