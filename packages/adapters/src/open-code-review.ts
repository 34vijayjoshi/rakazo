import { execFile } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type { ConnectorTool } from "@rakazo/adapter-kit";

const execFileAsync = promisify(execFile);

export const OCR_REVIEW_TOOL_NAME = "ocr_review";
export const OCR_SCAN_TOOL_NAME = "ocr_scan";

export type OcrSeverity = "critical" | "high" | "medium" | "low" | "info";

export const SEVERITY_RANK: Record<OcrSeverity, number> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
  info: 4,
};

export interface ReviewFileInput {
  path: string;
  status?: string;
  content?: string;
}

export interface ReviewBundle {
  id: string;
  stem: string;
  files: string[];
  rules: MatchedReviewRule[];
}

export interface MatchedReviewRule {
  id: string;
  category: "security" | "correctness" | "concurrency" | "reliability";
  severity: OcrSeverity;
  title: string;
  guidance: string;
  matchedFiles: string[];
}

export interface DiffHunkRange {
  file: string;
  startLine: number;
  endLine: number;
}

export interface CandidateReviewFinding {
  file: string;
  line: number;
  severity: OcrSeverity;
  category?: string;
  ruleId?: string;
  message: string;
  suggestion?: string;
}

export interface VerifiedReviewFinding extends CandidateReviewFinding {
  verified: boolean;
  adjustedLine?: number;
  verificationNote?: string;
}

const IGNORED_PATH_SEGMENTS = new Set([
  "node_modules",
  "dist",
  "build",
  ".git",
  "coverage",
  ".next",
  ".turbo",
  "vendor",
]);

const IGNORED_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".ico",
  ".svg",
  ".woff",
  ".woff2",
  ".ttf",
  ".eot",
  ".pdf",
  ".zip",
  ".tar",
  ".gz",
  ".map",
  ".lock",
  ".min.js",
  ".min.css",
]);

const IGNORED_BASENAMES = new Set([
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "Cargo.lock",
  "go.sum",
  "poetry.lock",
]);

interface BuiltinReviewRule {
  id: string;
  category: MatchedReviewRule["category"];
  severity: OcrSeverity;
  title: string;
  guidance: string;
  extensions: readonly string[];
  contentPattern?: RegExp;
}

const BUILTIN_REVIEW_RULES: readonly BuiltinReviewRule[] = [
  {
    id: "SEC-SQLI-001",
    category: "security",
    severity: "critical",
    title: "SQL injection via interpolated query",
    guidance:
      "Ensure SQL queries use parameterized placeholders instead of template/string interpolation.",
    extensions: [".ts", ".tsx", ".js", ".jsx", ".py", ".go", ".java", ".rb", ".php"],
    contentPattern: /\b(SELECT|INSERT|UPDATE|DELETE)\b[^\n]*(\$\{|\+\s*\w+|%s)/i,
  },
  {
    id: "SEC-XSS-001",
    category: "security",
    severity: "high",
    title: "Potential XSS or unsafe HTML injection",
    guidance:
      "Verify untrusted input is sanitized or escaped before passing to innerHTML / dangerouslySetInnerHTML.",
    extensions: [".ts", ".tsx", ".js", ".jsx", ".vue", ".svelte", ".html"],
    contentPattern: /(dangerouslySetInnerHTML|\.innerHTML\s*=|document\.write\s*\()/,
  },
  {
    id: "SEC-CMDI-001",
    category: "security",
    severity: "critical",
    title: "Command injection / shell execution risk",
    guidance: "Prefer execFile/spawn with argument arrays over shell string interpolation.",
    extensions: [".ts", ".tsx", ".js", ".jsx", ".py", ".go", ".rb", ".sh"],
    contentPattern: /\b(execSync|exec\(|os\.system|subprocess\.(run|Popen)\([^)]*shell\s*=\s*True)/,
  },
  {
    id: "SEC-SECRET-001",
    category: "security",
    severity: "critical",
    title: "Possible hardcoded secret or credential",
    guidance: "Confirm no real API keys, tokens, or private keys are committed in source code.",
    extensions: [
      ".ts",
      ".tsx",
      ".js",
      ".jsx",
      ".py",
      ".go",
      ".java",
      ".json",
      ".yml",
      ".yaml",
      ".env",
    ],
    contentPattern:
      /(sk-[a-zA-Z0-9]{20,}|ghp_[a-zA-Z0-9]{20,}|AIza[0-9A-Za-z\-_]{30,}|BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY)/,
  },
  {
    id: "COR-NPE-001",
    category: "correctness",
    severity: "medium",
    title: "Null/undefined dereference & non-null assertion check",
    guidance:
      "Verify optional fields, array index accesses, and non-null assertions (`!`) cannot throw at runtime.",
    extensions: [".ts", ".tsx", ".js", ".jsx", ".java", ".go", ".py", ".kt"],
  },
  {
    id: "CON-RACE-001",
    category: "concurrency",
    severity: "high",
    title: "Async race condition, missing await, or shared-state safety",
    guidance:
      "Check shared Maps/caches for unbounded growth, missing await on promises, and abort/timeout cleanup.",
    extensions: [".ts", ".tsx", ".js", ".jsx", ".go", ".java", ".py", ".rs"],
    contentPattern: /\b(async\s+|Promise\.|new\s+Map\(|go\s+func|synchronized|Mutex)/,
  },
];

/** Returns true if a file path should be skipped during code review (lockfiles, binaries, dist). */
export function shouldIgnoreReviewFile(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, "/").replace(/^\.\//, "");
  if (!normalized) return true;
  const parts = normalized.split("/");
  if (parts.some((seg) => IGNORED_PATH_SEGMENTS.has(seg))) return true;
  const base = parts[parts.length - 1] ?? "";
  if (IGNORED_BASENAMES.has(base)) return true;
  const lower = base.toLowerCase();
  for (const ext of IGNORED_EXTENSIONS) {
    if (lower.endsWith(ext)) return true;
  }
  return false;
}

/**
 * Computes a deterministic grouping stem so related files (e.g. `foo.ts` + `foo.test.ts`,
 * `messages_en.json` + `messages_zh.json`, `Button.tsx` + `Button.css`) are bundled together.
 */
export function reviewFileStem(filePath: string): string {
  const normalized = filePath.replace(/\\/g, "/").replace(/^\.\//, "");
  const dir = path.posix.dirname(normalized);
  let base = path.posix.basename(normalized);
  // Strip compound test/spec/locale suffixes
  base = base
    .replace(/\.(test|spec|stories|styles|module)\.[^.]+$/i, "")
    .replace(/([_-])(en|zh|ja|ko|fr|de|es|tr|vi|ru)(-[A-Z]{2})?(\.[^.]+)$/i, "")
    .replace(/\.[^.]+$/, "");
  return dir === "." ? base : `${dir}/${base}`;
}

/** Deterministically matches built-in security/correctness rules against a set of files. */
export function matchReviewRules(files: readonly ReviewFileInput[]): MatchedReviewRule[] {
  const matched: MatchedReviewRule[] = [];
  for (const rule of BUILTIN_REVIEW_RULES) {
    const hits: string[] = [];
    for (const file of files) {
      const ext = path.posix.extname(file.path).toLowerCase();
      if (!rule.extensions.includes(ext)) continue;
      if (rule.contentPattern) {
        if (file.content && rule.contentPattern.test(file.content)) {
          hits.push(file.path);
        }
      } else {
        hits.push(file.path);
      }
    }
    if (hits.length > 0) {
      matched.push({
        id: rule.id,
        category: rule.category,
        severity: rule.severity,
        title: rule.title,
        guidance: rule.guidance,
        matchedFiles: hits,
      });
    }
  }
  return matched.sort((a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity]);
}

/**
 * Deterministically filters noise files and groups related files into bounded review bundles,
 * mirroring Alibaba Open Code Review's smart file-bundling pipeline.
 */
export function bundleReviewFiles(
  files: readonly ReviewFileInput[],
  maxFilesPerBundle = 6,
): ReviewBundle[] {
  const groups = new Map<string, ReviewFileInput[]>();
  for (const file of files) {
    if (shouldIgnoreReviewFile(file.path)) continue;
    const stem = reviewFileStem(file.path);
    const list = groups.get(stem) ?? [];
    list.push(file);
    groups.set(stem, list);
  }

  const bundles: ReviewBundle[] = [];
  let idx = 1;
  for (const [stem, items] of [...groups.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    for (let i = 0; i < items.length; i += maxFilesPerBundle) {
      const slice = items.slice(i, i + maxFilesPerBundle);
      bundles.push({
        id: `bundle-${idx++}`,
        stem,
        files: slice.map((f) => f.path).sort(),
        rules: matchReviewRules(slice),
      });
    }
  }
  return bundles;
}

/** Parses unified git diff output into exact changed new-file line ranges per file. */
export function parseUnifiedDiffRanges(diffText: string): DiffHunkRange[] {
  const ranges: DiffHunkRange[] = [];
  let currentFile = "";
  for (const line of diffText.split(/\r?\n/)) {
    if (line.startsWith("+++ b/")) {
      currentFile = line.slice("+++ b/".length).trim();
      continue;
    }
    if (line.startsWith("+++ /dev/null")) {
      currentFile = "";
      continue;
    }
    if (!currentFile) continue;
    const match = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (match?.[1]) {
      const start = Number.parseInt(match[1], 10);
      const count = match[2] !== undefined ? Number.parseInt(match[2], 10) : 1;
      if (count > 0) {
        ranges.push({ file: currentFile, startLine: start, endLine: start + count - 1 });
      }
    }
  }
  return ranges;
}

/**
 * Deterministically verifies candidate AI review findings against actual changed diff hunks
 * (or file line counts), snapping minor line drift (<= 3 lines) and sorting by severity.
 */
export function verifyReviewFindings(
  findings: readonly CandidateReviewFinding[],
  diffRanges: readonly DiffHunkRange[],
  snapTolerance = 3,
): VerifiedReviewFinding[] {
  const byFile = new Map<string, DiffHunkRange[]>();
  for (const r of diffRanges) {
    const list = byFile.get(r.file) ?? [];
    list.push(r);
    byFile.set(r.file, list);
  }

  const verified: VerifiedReviewFinding[] = findings.map((finding) => {
    const normFile = finding.file.replace(/\\/g, "/").replace(/^\.\//, "");
    const ranges = byFile.get(normFile);
    if (!ranges || ranges.length === 0) {
      return {
        ...finding,
        file: normFile,
        verified: false,
        verificationNote: "File is not in the reviewed diff.",
      };
    }
    for (const r of ranges) {
      if (finding.line >= r.startLine && finding.line <= r.endLine) {
        return { ...finding, file: normFile, verified: true };
      }
    }
    // Check nearest hunk within snapTolerance to fix minor LLM line-number drift
    let closestLine: number | undefined;
    let bestDist = Number.POSITIVE_INFINITY;
    for (const r of ranges) {
      const candidate = finding.line < r.startLine ? r.startLine : r.endLine;
      const dist = Math.abs(finding.line - candidate);
      if (dist < bestDist) {
        bestDist = dist;
        closestLine = candidate;
      }
    }
    if (closestLine !== undefined && bestDist <= snapTolerance) {
      return {
        ...finding,
        file: normFile,
        line: closestLine,
        adjustedLine: closestLine,
        verified: true,
        verificationNote: `Snapped line ${finding.line} -> ${closestLine} to nearest changed hunk.`,
      };
    }
    return {
      ...finding,
      file: normFile,
      verified: false,
      verificationNote: `Line ${finding.line} is outside changed diff hunks for ${normFile}.`,
    };
  });

  return verified.sort((a, b) => {
    if (a.verified !== b.verified) return a.verified ? -1 : 1;
    const sev = (SEVERITY_RANK[a.severity] ?? 4) - (SEVERITY_RANK[b.severity] ?? 4);
    if (sev !== 0) return sev;
    return a.file.localeCompare(b.file) || a.line - b.line;
  });
}

async function isOcrCliAvailable(cwd: string): Promise<boolean> {
  try {
    await execFileAsync("ocr", ["--version"], { cwd, timeout: 5_000 });
    return true;
  } catch {
    return false;
  }
}

function collectFilesRecursive(
  rootDir: string,
  targetPath: string,
  limit = 100,
): ReviewFileInput[] {
  const full = path.resolve(rootDir, targetPath);
  if (!existsSync(full)) return [];
  const results: ReviewFileInput[] = [];
  const walk = (current: string) => {
    if (results.length >= limit) return;
    const stat = statSync(current);
    if (stat.isFile()) {
      const rel = path.relative(rootDir, current).replace(/\\/g, "/");
      if (shouldIgnoreReviewFile(rel)) return;
      let content: string | undefined;
      if (stat.size <= 256_000) {
        try {
          content = readFileSync(current, "utf8");
        } catch {
          content = undefined;
        }
      }
      results.push({ path: rel, content });
      return;
    }
    if (stat.isDirectory()) {
      for (const entry of readdirSync(current)) {
        if (IGNORED_PATH_SEGMENTS.has(entry)) continue;
        walk(path.join(current, entry));
        if (results.length >= limit) break;
      }
    }
  };
  walk(full);
  return results;
}

const SAFE_GIT_REF = /^[A-Za-z0-9._/@^~-]+$/;

function validateGitRef(ref: string | undefined, field: string): string | null {
  if (!ref) return null;
  if (ref.startsWith("-") || ref.includes("..") || !SAFE_GIT_REF.test(ref)) {
    return `Invalid ${field} ref: ${ref}`;
  }
  return null;
}

function resolveContainedPath(baseDir: string, target: string): string | null {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(resolvedBase, target);
  if (resolvedTarget === resolvedBase || resolvedTarget.startsWith(`${resolvedBase}${path.sep}`)) {
    return resolvedTarget;
  }
  return null;
}

export async function runOpenCodeReview(args: {
  cwd?: string;
  mode?: "delegate" | "native" | "verify";
  from?: string;
  commit?: string;
  findings?: CandidateReviewFinding[];
}): Promise<Record<string, unknown>> {
  const cwd = path.resolve(args.cwd || process.cwd());
  const mode = args.mode ?? "delegate";

  const commitErr = validateGitRef(args.commit, "commit");
  if (commitErr) return { ok: false, error: commitErr };
  const fromErr = validateGitRef(args.from, "from");
  if (fromErr) return { ok: false, error: fromErr };

  const gitDiffArgs = args.commit
    ? ["show", "--unified=3", args.commit, "--"]
    : args.from
      ? ["diff", "--unified=3", `${args.from}...HEAD`, "--"]
      : ["diff", "--unified=3", "HEAD", "--"];

  let diffText = "";
  try {
    const res = await execFileAsync("git", gitDiffArgs, {
      cwd,
      timeout: 15_000,
      maxBuffer: 8 * 1024 * 1024,
    });
    diffText = res.stdout;
  } catch (error) {
    return {
      ok: false,
      error: `git diff failed in ${cwd}: ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  const diffRanges = parseUnifiedDiffRanges(diffText);

  if (mode === "verify") {
    const verified = verifyReviewFindings(args.findings ?? [], diffRanges);
    return {
      ok: true,
      mode: "verify",
      total: verified.length,
      verifiedCount: verified.filter((f) => f.verified).length,
      findings: verified,
    };
  }

  const hasCli = await isOcrCliAvailable(cwd);
  if (mode === "native") {
    if (!hasCli) {
      return {
        ok: false,
        mode: "native",
        error:
          "The `ocr` CLI (@alibaba-group/open-code-review) is not installed on this host. Use mode='delegate' (zero extra API key, built-in deterministic pipeline) or install `@alibaba-group/open-code-review`.",
      };
    }
    const cliArgs = ["review", "--format", "json"];
    if (args.commit) cliArgs.push("--commit", args.commit);
    else if (args.from) cliArgs.push("--from", args.from);
    try {
      const res = await execFileAsync("ocr", cliArgs, {
        cwd,
        timeout: 180_000,
        maxBuffer: 8 * 1024 * 1024,
      });
      try {
        return { ok: true, mode: "native", engine: "ocr-cli", result: JSON.parse(res.stdout) };
      } catch {
        return {
          ok: true,
          mode: "native",
          engine: "ocr-cli",
          rawOutput: res.stdout.slice(0, 20_000),
        };
      }
    } catch (error) {
      return {
        ok: false,
        mode: "native",
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  // Delegation mode: use `ocr delegate preview` if available, else built-in deterministic pipeline
  const changedPaths = [...new Set(diffRanges.map((r) => r.file))];
  const files: ReviewFileInput[] = changedPaths.map((rel) => {
    const full = resolveContainedPath(cwd, rel);
    let content: string | undefined;
    if (full && existsSync(full)) {
      try {
        if (statSync(full).size <= 256_000) content = readFileSync(full, "utf8");
      } catch {
        content = undefined;
      }
    }
    return { path: rel, content };
  });
  const bundles = bundleReviewFiles(files);

  let cliPreview: string | undefined;
  if (hasCli) {
    try {
      const cliArgs = ["delegate", "preview"];
      if (args.from) cliArgs.push("--from", args.from);
      if (args.commit) cliArgs.push("--commit", args.commit);
      const res = await execFileAsync("ocr", cliArgs, { cwd, timeout: 30_000 });
      cliPreview = res.stdout.slice(0, 12_000);
    } catch {
      cliPreview = undefined;
    }
  }

  return {
    ok: true,
    mode: "delegate",
    engine: cliPreview ? "ocr-cli+rakazo" : "rakazo-deterministic",
    changedFileCount: changedPaths.length,
    bundleCount: bundles.length,
    bundles,
    diffHunks: diffRanges,
    ...(cliPreview ? { cliPreview } : {}),
    diffExcerpt: diffText.slice(0, 20_000),
    nextStep:
      "Review each bundle against its matched rules, then call ocr_review with mode='verify' and your candidate findings to verify exact diff line numbers before reporting.",
  };
}

export async function runOpenCodeScan(args: {
  cwd?: string;
  targetPath?: string;
  mode?: "delegate" | "native";
}): Promise<Record<string, unknown>> {
  const cwd = path.resolve(args.cwd || process.cwd());
  const targetPath = args.targetPath || ".";
  const mode = args.mode ?? "delegate";

  if (!resolveContainedPath(cwd, targetPath)) {
    return {
      ok: false,
      error: `targetPath escapes workspace directory: ${targetPath}`,
    };
  }

  if (mode === "native") {
    const hasCli = await isOcrCliAvailable(cwd);
    if (!hasCli) {
      return {
        ok: false,
        mode: "native",
        error:
          "The `ocr` CLI (@alibaba-group/open-code-review) is not installed on this host. Use mode='delegate' or install `@alibaba-group/open-code-review`.",
      };
    }
    try {
      const res = await execFileAsync("ocr", ["scan", "--path", targetPath, "--format", "json"], {
        cwd,
        timeout: 180_000,
        maxBuffer: 8 * 1024 * 1024,
      });
      try {
        return { ok: true, mode: "native", engine: "ocr-cli", result: JSON.parse(res.stdout) };
      } catch {
        return {
          ok: true,
          mode: "native",
          engine: "ocr-cli",
          rawOutput: res.stdout.slice(0, 20_000),
        };
      }
    } catch (error) {
      return {
        ok: false,
        mode: "native",
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  const files = collectFilesRecursive(cwd, targetPath, 120);
  const bundles = bundleReviewFiles(files);
  return {
    ok: true,
    mode: "delegate",
    engine: "rakazo-deterministic",
    scannedFileCount: files.length,
    bundleCount: bundles.length,
    bundles,
  };
}

export function buildOpenCodeReviewTools(): ConnectorTool[] {
  return [
    {
      name: OCR_REVIEW_TOOL_NAME,
      description:
        "Deterministic + AI code review (inspired by Alibaba Open Code Review). In default 'delegate' mode (no extra API key), filters noise, bundles related files, matches security/correctness rules (SQLi, XSS, NPE, races, secrets), and extracts diff hunks. Use mode='verify' to deterministically validate finding line numbers against the diff, or mode='native' to run the `ocr` CLI directly.",
      inputSchema: {
        type: "object",
        properties: {
          mode: {
            type: "string",
            enum: ["delegate", "native", "verify"],
            description: "Review mode (default: 'delegate').",
          },
          cwd: {
            type: "string",
            description: "Repository directory path (defaults to current workspace).",
          },
          from: { type: "string", description: "Base branch/ref for diff review (e.g. 'main')." },
          commit: { type: "string", description: "Single commit SHA to review." },
          findings: {
            type: "array",
            description: "Candidate findings to verify when mode='verify'.",
            items: {
              type: "object",
              properties: {
                file: { type: "string" },
                line: { type: "number" },
                severity: { type: "string", enum: ["critical", "high", "medium", "low", "info"] },
                message: { type: "string" },
                ruleId: { type: "string" },
                suggestion: { type: "string" },
              },
              required: ["file", "line", "severity", "message"],
            },
          },
        },
      },
    },
    {
      name: OCR_SCAN_TOOL_NAME,
      description:
        "Full-file/directory security & correctness audit (inspired by Alibaba Open Code Review `ocr scan`). Deterministically bundles related files and matches built-in multi-language rules without needing a git diff.",
      inputSchema: {
        type: "object",
        properties: {
          mode: {
            type: "string",
            enum: ["delegate", "native"],
            description: "Scan mode (default: 'delegate').",
          },
          cwd: { type: "string", description: "Repository directory path." },
          targetPath: {
            type: "string",
            description: "Relative directory or file path to scan (default: '.').",
          },
        },
      },
    },
  ];
}
