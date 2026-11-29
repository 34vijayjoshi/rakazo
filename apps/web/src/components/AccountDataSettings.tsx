import { Trans, useLingui } from "@lingui/react/macro";
import { isIdentityConfirmationRequired } from "@rakazo/contracts";
import { Button, Label, Spinner, Switch } from "@rakazo/ui-web";
import { useId, useRef, useState } from "react";
import {
  buildExportableDiagnosticLog,
  clearClientDiagnosticEntries,
  diagnosticLogsPreference,
} from "../lib/diagnostic-log-store";
import { recheckSessionOnUnauthorized, rpc } from "../lib/rpc";
import { errorText } from "../lib/user-error";
import { SuccessPop } from "./ai/primitives";
import { useIdentityConfirmation } from "./ConfirmIdentityDialog";
import { SettingsRow } from "./SettingsRows";

export function AccountDataSettings({
  onImported,
  onImportAgent,
}: {
  onImported?: () => Promise<void>;
  onImportAgent?: () => void;
}) {
  const { t } = useLingui();
  const { withIdentityConfirmation, identityDialog } = useIdentityConfirmation();
  const fileInput = useRef<HTMLInputElement>(null);
  const [pending, setPending] = useState<"export" | "import" | "diagnostics" | "logs" | null>(null);
  const [imported, setImported] = useState(false);
  const [copied, setCopied] = useState(false);
  const [logsExported, setLogsExported] = useState(false);
  const [logsCleared, setLogsCleared] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const saveDiagnosticLogs = diagnosticLogsPreference.use();
  const diagnosticLogsId = useId();

  async function copyDiagnostics() {
    if (pending) return;
    setPending("diagnostics");
    setCopied(false);
    setError(null);
    try {
      const { report } = await rpc.diagnostics.report();
      await navigator.clipboard.writeText(report);
      setCopied(true);
    } catch (cause) {
      setError(errorText(cause, t`Could not continue`));
    } finally {
      setPending(null);
    }
  }

  async function exportDiagnosticLogs() {
    if (pending) return;
    setPending("logs");
    setLogsExported(false);
    setLogsCleared(false);
    setError(null);
    try {
      const serverBundle = await rpc.diagnostics.logs().catch(() => null);
      const payload = buildExportableDiagnosticLog(serverBundle);
      const blob = new Blob([`${JSON.stringify(payload, null, 2)}\n`], {
        type: "application/json",
      });
      const url = URL.createObjectURL(blob);
      const dateStamp = new Date().toISOString().slice(0, 10);
      const link = document.createElement("a");
      link.href = url;
      link.download = `rakazo-diagnostic-logs-${dateStamp}.json`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      setLogsExported(true);
    } catch (cause) {
      setError(errorText(cause, t`Could not export logs`));
    } finally {
      setPending(null);
    }
  }

  function clearLogs() {
    clearClientDiagnosticEntries();
    setLogsExported(false);
    setLogsCleared(true);
  }

  async function exportData() {
    if (pending) return;
    setPending("export");
    setImported(false);
    setError(null);
    try {
      const { token } = await withIdentityConfirmation(() => rpc.export.accountToken());
      // A download link, not a fetch, so the browser or Electron saves the stream natively.
      const link = document.createElement("a");
      link.href = `/api/account/export?token=${encodeURIComponent(token)}`;
      link.download = "";
      link.click();
    } catch (cause) {
      if (!isIdentityConfirmationRequired(cause)) setError(errorText(cause, t`Could not continue`));
    } finally {
      setPending(null);
    }
  }

  async function importData(file: File) {
    if (pending) return;
    setPending("import");
    setImported(false);
    setError(null);
    try {
      const response = await fetch("/api/account/import", {
        method: "POST",
        headers: { "content-type": "application/zip" },
        credentials: "include",
        body: file,
      });
      recheckSessionOnUnauthorized(response.status);
      if (!response.ok) {
        const body = (await response.json().catch(() => null)) as {
          error?: unknown;
        } | null;
        setError(typeof body?.error === "string" ? body.error : t`Could not continue`);
        return;
      }
      await onImported?.().catch(() => undefined);
      setImported(true);
    } catch {
      setError(t`Could not reach the server`);
    } finally {
      setPending(null);
    }
  }

  return (
    <>
      <SettingsRow
        label={<Trans>Your data</Trans>}
        control={
          <>
            {imported ? <SuccessPop label={t`Done`} /> : null}
            <Button
              type="button"
              variant="secondary"
              size="sm"
              aria-label={t`Export data`}
              data-testid="account-export"
              disabled={pending !== null}
              aria-busy={pending === "export"}
              onClick={() => void exportData()}
            >
              {pending === "export" ? <Spinner aria-hidden /> : null}
              <Trans>Export</Trans>
            </Button>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              aria-label={t`Import data`}
              data-testid="account-import"
              disabled={pending !== null}
              aria-busy={pending === "import"}
              onClick={() => fileInput.current?.click()}
            >
              {pending === "import" ? <Spinner aria-hidden /> : null}
              <Trans>Import</Trans>
            </Button>
            <input
              ref={fileInput}
              type="file"
              accept=".zip,application/zip"
              tabIndex={-1}
              aria-hidden="true"
              className="sr-only"
              data-testid="account-import-file"
              onChange={(event) => {
                const file = event.target.files?.[0];
                event.target.value = "";
                if (file) void importData(file);
              }}
            />
          </>
        }
      >
        {error ? (
          <p role="alert" className="mt-2 text-body-sm text-destructive">
            {error}
          </p>
        ) : null}
      </SettingsRow>
      <SettingsRow
        label={
          <Label htmlFor={diagnosticLogsId} className="text-body font-normal text-foreground">
            <Trans>Save diagnostic logs</Trans>
          </Label>
        }
        control={
          <Switch
            id={diagnosticLogsId}
            data-testid="diagnostic-logs-toggle"
            checked={saveDiagnosticLogs}
            onCheckedChange={(checked) => diagnosticLogsPreference.set(checked)}
          />
        }
      >
        <p className="mt-1 text-body-sm text-muted-foreground">
          <Trans>
            Automatically tracks errors and warnings in a compact, redacted log you can export to
            quickly scan for bugs.
          </Trans>
        </p>
      </SettingsRow>
      <SettingsRow
        label={<Trans>Diagnostics</Trans>}
        control={
          <div className="flex flex-wrap items-center justify-end gap-2">
            {copied ? <SuccessPop label={t`Copied`} /> : null}
            {logsExported ? <SuccessPop label={t`Exported`} /> : null}
            {logsCleared ? <SuccessPop label={t`Cleared`} /> : null}
            <Button
              type="button"
              variant="secondary"
              size="sm"
              aria-label={t`Export diagnostic logs`}
              data-testid="account-diagnostics-export-logs"
              disabled={pending !== null}
              aria-busy={pending === "logs"}
              onClick={() => void exportDiagnosticLogs()}
            >
              {pending === "logs" ? <Spinner aria-hidden /> : null}
              <Trans>Export logs</Trans>
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              aria-label={t`Clear diagnostic logs`}
              data-testid="account-diagnostics-clear-logs"
              disabled={pending !== null}
              onClick={clearLogs}
            >
              <Trans>Clear logs</Trans>
            </Button>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              aria-label={t`Copy diagnostics`}
              data-testid="account-diagnostics-copy"
              disabled={pending !== null}
              aria-busy={pending === "diagnostics"}
              onClick={() => void copyDiagnostics()}
            >
              {pending === "diagnostics" ? <Spinner aria-hidden /> : null}
              <Trans>Copy diagnostics</Trans>
            </Button>
          </div>
        }
      />
      {onImportAgent ? (
        <SettingsRow
          label={<Trans>Agent from another app</Trans>}
          control={
            <Button
              type="button"
              variant="secondary"
              size="sm"
              aria-label={t`Import an agent`}
              data-testid="agent-import-open"
              disabled={pending !== null}
              onClick={onImportAgent}
            >
              <Trans>Import</Trans>
            </Button>
          }
        />
      ) : null}
      {identityDialog}
    </>
  );
}
