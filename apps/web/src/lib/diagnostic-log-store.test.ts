// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  buildExportableDiagnosticLog,
  clearClientDiagnosticEntries,
  diagnosticLogsPreference,
  getClientDiagnosticEntries,
  recordDiagnosticIssue,
  redactDiagnosticText,
  summarizeClientIssues,
} from "./diagnostic-log-store";

describe("diagnostic-log-store", () => {
  beforeEach(() => {
    window.localStorage.clear();
    diagnosticLogsPreference.set(true);
    clearClientDiagnosticEntries();
  });

  afterEach(() => {
    window.localStorage.clear();
    clearClientDiagnosticEntries();
  });

  it("is auto-enabled by default and stops recording when disabled", () => {
    expect(diagnosticLogsPreference.get()).toBe(true);
    recordDiagnosticIssue({ level: "error", source: "console.error", msg: "first boom" });
    expect(getClientDiagnosticEntries()).toHaveLength(1);

    diagnosticLogsPreference.set(false);
    expect(diagnosticLogsPreference.get()).toBe(false);
    recordDiagnosticIssue({ level: "error", source: "console.error", msg: "ignored boom" });
    expect(getClientDiagnosticEntries()).toHaveLength(1);
  });

  it("redacts secrets and API keys before storing", () => {
    const redacted = redactDiagnosticText(
      "Failed with Bearer eyJhbGciOiJIUzI1NiJ9.secret and sk-1234567890abcdef token=mysecret123",
    );
    expect(redacted).not.toContain("eyJhbGciOiJIUzI1NiJ9");
    expect(redacted).not.toContain("sk-1234567890abcdef");
    expect(redacted).not.toContain("mysecret123");
    expect(redacted).toContain("[REDACTED]");
  });

  it("groups duplicate issues and builds a fast-scannable export payload", () => {
    recordDiagnosticIssue({
      level: "warn",
      source: "console.warn",
      msg: "slow render 12000ms",
    });
    recordDiagnosticIssue({
      level: "error",
      source: "rpc",
      msg: "Request 11111111-2222-3333-4444-555555555555 failed",
    });
    recordDiagnosticIssue({
      level: "error",
      source: "rpc",
      msg: "Request aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee failed",
    });

    const summary = summarizeClientIssues();
    expect(summary).toHaveLength(2);
    expect(summary[0]?.level).toBe("error");
    expect(summary[0]?.count).toBe(2);

    const exported = buildExportableDiagnosticLog({ issueIndex: [], recentRunErrors: [] });
    expect(exported.format).toBe("rakazo-diagnostic-export-v1");
    expect(exported.SCAN_SUMMARY.clientErrors).toBe(2);
    expect(exported.SCAN_SUMMARY.clientWarnings).toBe(1);
    expect(exported.SCAN_SUMMARY.topClientIssues).toHaveLength(2);
  });
});
