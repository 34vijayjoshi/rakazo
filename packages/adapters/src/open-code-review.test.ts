import { describe, expect, it } from "vitest";
import {
  buildOpenCodeReviewTools,
  bundleReviewFiles,
  matchReviewRules,
  OCR_REVIEW_TOOL_NAME,
  OCR_SCAN_TOOL_NAME,
  parseUnifiedDiffRanges,
  reviewFileStem,
  runOpenCodeReview,
  runOpenCodeScan,
  shouldIgnoreReviewFile,
  verifyReviewFindings,
} from "./open-code-review.js";

describe("open-code-review deterministic pipeline", () => {
  it("ignores lockfiles, build artifacts, and binary assets", () => {
    expect(shouldIgnoreReviewFile("pnpm-lock.yaml")).toBe(true);
    expect(shouldIgnoreReviewFile("apps/web/dist/index.js")).toBe(true);
    expect(shouldIgnoreReviewFile("assets/logo.png")).toBe(true);
    expect(shouldIgnoreReviewFile("packages/adapters/src/executor.ts")).toBe(false);
  });

  it("groups related source/test and localized files into cohesive review bundles", () => {
    expect(reviewFileStem("src/auth.test.ts")).toBe("src/auth");
    expect(reviewFileStem("src/auth.ts")).toBe("src/auth");
    expect(reviewFileStem("i18n/messages_en.json")).toBe("i18n/messages");
    expect(reviewFileStem("i18n/messages_zh.json")).toBe("i18n/messages");

    const bundles = bundleReviewFiles([
      { path: "pnpm-lock.yaml" },
      {
        path: "src/auth.ts",
        content:
          "export async function login(q: string) { return `SELECT * FROM users WHERE id = $" +
          "{q}`; }",
      },
      {
        path: "src/auth.test.ts",
        content: "import { login } from './auth'; test('ok', () => {});",
      },
      { path: "i18n/messages_en.json", content: "{}" },
      { path: "i18n/messages_zh.json", content: "{}" },
    ]);

    expect(bundles).toHaveLength(2);
    const authBundle = bundles.find((b) => b.stem === "src/auth");
    expect(authBundle?.files).toEqual(["src/auth.test.ts", "src/auth.ts"]);
    expect(authBundle?.rules.map((r) => r.id)).toContain("SEC-SQLI-001");
    const i18nBundle = bundles.find((b) => b.stem === "i18n/messages");
    expect(i18nBundle?.files).toEqual(["i18n/messages_en.json", "i18n/messages_zh.json"]);
  });

  it("matches security and concurrency rules accurately", () => {
    const rules = matchReviewRules([
      {
        path: "src/view.tsx",
        content:
          "export const V = ({ html }: { html: string }) => <div dangerouslySetInnerHTML={{ __html: html }} />;",
      },
      {
        path: "src/cmd.ts",
        content:
          "import { execSync } from 'node:child_process'; export const run = (a: string) => execSync(a);",
      },
    ]);
    const ids = rules.map((r) => r.id);
    expect(ids).toContain("SEC-XSS-001");
    expect(ids).toContain("SEC-CMDI-001");
    // Sorted by severity: critical before high
    expect(rules[0]?.severity).toBe("critical");
  });

  it("parses unified diff hunks and verifies/snaps finding line numbers", () => {
    const diff = [
      "diff --git a/src/foo.ts b/src/foo.ts",
      "--- a/src/foo.ts",
      "+++ b/src/foo.ts",
      "@@ -10,4 +12,6 @@ export function foo() {",
      "   const x = 1;",
      "+  const y = 2;",
    ].join("\n");

    const ranges = parseUnifiedDiffRanges(diff);
    expect(ranges).toEqual([{ file: "src/foo.ts", startLine: 12, endLine: 17 }]);

    const verified = verifyReviewFindings(
      [
        { file: "src/foo.ts", line: 14, severity: "medium", message: "Exact hit" },
        { file: "src/foo.ts", line: 19, severity: "critical", message: "Slightly drifted line" },
        { file: "src/foo.ts", line: 99, severity: "high", message: "Way outside diff" },
        { file: "src/other.ts", line: 5, severity: "high", message: "Unchanged file" },
      ],
      ranges,
    );

    expect(verified[0]).toMatchObject({
      file: "src/foo.ts",
      line: 17,
      adjustedLine: 17,
      severity: "critical",
      verified: true,
    });
    expect(verified[1]).toMatchObject({
      file: "src/foo.ts",
      line: 14,
      severity: "medium",
      verified: true,
    });
    expect(verified[2]?.verified).toBe(false);
    expect(verified[3]?.verified).toBe(false);
  });

  it("exposes ocr_review and ocr_scan tools", () => {
    const tools = buildOpenCodeReviewTools();
    expect(tools.map((t) => t.name)).toEqual([OCR_REVIEW_TOOL_NAME, OCR_SCAN_TOOL_NAME]);
  });

  it("rejects git flag injection and path traversal inputs", async () => {
    const badCommit = await runOpenCodeReview({ commit: "--output=/tmp/pwn" });
    expect(badCommit.ok).toBe(false);
    expect(String(badCommit.error)).toContain("Invalid commit ref");

    const badFrom = await runOpenCodeReview({ from: "--exec=id" });
    expect(badFrom.ok).toBe(false);
    expect(String(badFrom.error)).toContain("Invalid from ref");

    const badScan = await runOpenCodeScan({ targetPath: "../../etc" });
    expect(badScan.ok).toBe(false);
    expect(String(badScan.error)).toContain("escapes workspace directory");
  });
});
