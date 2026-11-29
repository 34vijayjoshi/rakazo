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

export type ResetChoice = "all" | "memory" | "chats" | "settings";

function scopesForChoice(choice: ResetChoice): Array<"memory" | "chats" | "settings"> {
  if (choice === "all") return ["memory", "chats", "settings"];
  return [choice];
}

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
  const [choice, setChoice] = useState<ResetChoice>("memory");
  const [confirming, setConfirming] = useState(false);
  const [pending, setPending] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const options: Array<{ id: ResetChoice; label: string; hint: string }> = [
    {
      id: "all",
      label: t`All`,
      hint: t`Clears memory, all chats, and resets all settings to defaults.`,
    },
    {
      id: "memory",
      label: t`Memory only`,
      hint: t`Clears saved facts and memory documents in this space.`,
    },
    {
      id: "chats",
      label: t`Chats only`,
      hint: t`Deletes all conversations and message history in this space.`,
    },
    {
      id: "settings",
      label: t`All settings`,
      hint: t`Resets approval rules, preferences, and local UI settings to defaults.`,
    },
  ];

  const selected = options.find((opt) => opt.id === choice) ?? options[0]!;

  async function runReset() {
    if (pending) return;
    setPending(true);
    setDone(false);
    setError(null);
    try {
      const scopes = scopesForChoice(choice);
      await rpc.account.reset({ scopes });
      if (scopes.includes("settings")) {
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
              disabled={pending}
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
        <fieldset
          aria-label={t`Reset scope`}
          className="grid grid-cols-2 gap-2 border-0 p-0 sm:grid-cols-4"
        >
          {options.map((opt) => {
            const active = choice === opt.id;
            return (
              <button
                key={opt.id}
                type="button"
                aria-pressed={active}
                data-testid={`account-reset-scope-${opt.id}`}
                disabled={pending}
                onClick={() => {
                  setChoice(opt.id);
                  setConfirming(false);
                  setDone(false);
                  setError(null);
                }}
                className={`rounded-md border px-3 py-1.5 text-left text-body-sm transition-colors ${
                  active
                    ? "border-destructive/60 bg-destructive/10 font-medium text-foreground"
                    : "border-border bg-background text-muted-foreground hover:text-foreground"
                }`}
              >
                {opt.label}
              </button>
            );
          })}
        </fieldset>
        <p className="text-body-sm text-muted-foreground">{selected.hint}</p>
        {confirming ? (
          <div
            className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2"
            data-testid="account-reset-confirm-bar"
          >
            <p className="text-body-sm text-foreground">
              <Trans>Confirm reset ({selected.label})? This cannot be undone.</Trans>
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
