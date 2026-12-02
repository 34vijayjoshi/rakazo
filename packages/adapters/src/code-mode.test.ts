import type { ConnectorTool } from "@rakazo/adapter-kit";
import { describe, expect, it } from "vitest";
import {
  buildCodeModeTool,
  executeCodeMode,
  formatCodeModeToolResult,
  generateCodeModeTypes,
  normalizeCodeModeSource,
  sanitizeCodeModeName,
} from "./code-mode.js";

const SAMPLE_TOOLS: ConnectorTool[] = [
  {
    name: "github-list.issues",
    description: "List GitHub issues for a repository.",
    inputSchema: {
      type: "object",
      properties: {
        repo: { type: "string" },
        state: { type: "string", enum: ["open", "closed"] },
        limit: { type: "integer" },
      },
      required: ["repo"],
    },
  },
  {
    name: "web_fetch",
    description: "Fetch a URL.",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string" },
      },
      required: ["url"],
    },
  },
  {
    name: "secret_ask",
    description: "Must be excluded from code_mode.",
    inputSchema: { type: "object", properties: {} },
  },
];

describe("code-mode", () => {
  it("sanitizes tool names and excludes interactive/secret tools from declarations", () => {
    expect(sanitizeCodeModeName("github-list.issues")).toBe("github_list_issues");
    expect(sanitizeCodeModeName("3d-render")).toBe("_3d_render");
    expect(sanitizeCodeModeName("delete")).toBe("delete_");

    const bundle = generateCodeModeTypes(SAMPLE_TOOLS);
    expect(bundle.jsToTool.get("github_list_issues")).toBe("github-list.issues");
    expect(bundle.toolToJs.has("secret_ask")).toBe(false);
    expect(bundle.declarations).toContain("declare const codemode:");
    expect(bundle.declarations).toContain(
      'github_list_issues(input: { repo: string; state?: "open" | "closed"; limit?: number }): Promise<unknown>;',
    );
  });

  it("executes TypeScript code chaining multiple tools and filtering results in-sandbox", async () => {
    const built = buildCodeModeTool(SAMPLE_TOOLS, "hybrid");
    expect(built).not.toBeNull();
    const calls: Array<{ name: string; args: Record<string, unknown> }> = [];

    const out = await executeCodeMode({
      bundle: built!.bundle,
      code: `
        const issues = (await codemode.github_list_issues({ repo: "gogibeta/rakazo", state: "open" })) as Array<{ id: number; title: string; bug: boolean }>;
        const bugs = issues.filter((i: { bug: boolean }) => i.bug);
        console.log("found bugs:", bugs.length);
        const detail = await codemode.web_fetch({ url: "https://example.com/" + bugs[0].id });
        return { count: bugs.length, detail };
      `,
      invokeTool: async (name, args) => {
        calls.push({ name, args });
        if (name === "github-list.issues") {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify([
                  { id: 1, title: "Feature", bug: false },
                  { id: 2, title: "Crash", bug: true },
                ]),
              },
            ],
          };
        }
        return {
          content: [{ type: "text", text: JSON.stringify({ ok: true, url: args.url }) }],
        };
      },
    });

    expect(out.ok).toBe(true);
    expect(out.toolCalls).toBe(2);
    expect(calls[0]?.name).toBe("github-list.issues");
    expect(calls[1]?.name).toBe("web_fetch");
    expect(out.logs).toEqual(["found bugs: 1"]);
    expect(out.result).toEqual({
      count: 1,
      detail: { ok: true, url: "https://example.com/2" },
    });
  });

  it("supports codemode.search() and codemode.describe() progressive discovery", async () => {
    const bundle = generateCodeModeTypes(SAMPLE_TOOLS);
    const out = await executeCodeMode({
      bundle,
      code: `
        const found = await codemode.search("github");
        const sig = await codemode.describe("github_list_issues");
        return { found, sig };
      `,
      invokeTool: async () => ({ content: [{ type: "text", text: "unused" }] }),
    });
    expect(out.ok).toBe(true);
    expect(out.toolCalls).toBe(0);
    const res = out.result as { found: Array<{ name: string }>; sig: string };
    expect(res.found.map((f) => f.name)).toEqual(["github_list_issues"]);
    expect(res.sig).toContain("github_list_issues(");
  });

  it("blocks access to process, require, and fetch inside the sandbox", async () => {
    const bundle = generateCodeModeTypes(SAMPLE_TOOLS);
    const out = await executeCodeMode({
      bundle,
      code: `
        return {
          hasProcess: typeof process !== "undefined",
          hasRequire: typeof require !== "undefined",
          hasFetch: typeof fetch !== "undefined",
        };
      `,
      invokeTool: async () => ({ content: [{ type: "text", text: "" }] }),
    });
    expect(out.ok).toBe(true);
    expect(out.result).toEqual({ hasProcess: false, hasRequire: false, hasFetch: false });
  });

  it("preempts synchronous infinite loops via worker.terminate() timeout", async () => {
    const bundle = generateCodeModeTypes(SAMPLE_TOOLS);
    const out = await executeCodeMode({
      bundle,
      timeoutMs: 1000,
      code: `while (true) {}`,
      invokeTool: async () => ({ content: [{ type: "text", text: "" }] }),
    });
    expect(out.ok).toBe(false);
    expect(out.error).toContain("timed out");
  });

  it("normalizes non-Error throws safely and truncates oversized output", async () => {
    const bundle = generateCodeModeTypes(SAMPLE_TOOLS);
    const out = await executeCodeMode({
      bundle,
      code: `throw "plain string failure";`,
      invokeTool: async () => ({ content: [{ type: "text", text: "" }] }),
    });
    expect(out.ok).toBe(false);
    expect(out.error).toBe("plain string failure");

    const formatted = formatCodeModeToolResult(
      { ok: true, result: "x".repeat(500), logs: [], toolCalls: 0 },
      100,
    );
    expect(formatted.content[0]?.type === "text" && formatted.content[0].text).toContain(
      "--- TRUNCATED",
    );
  });

  it("strips markdown fences and handles async arrow functions", () => {
    const src = normalizeCodeModeSource(
      "```ts\nasync () => { const x: number = 42; return x; }\n```",
    );
    expect(src).toContain("__cm_main");
    expect(src).not.toContain(": number");
  });

  it("blocks host-realm VM sandbox escape via Error/console/codemode constructors", async () => {
    const bundle = generateCodeModeTypes(SAMPLE_TOOLS);
    const vectors = [
      `return Error.constructor("return process")().version;`,
      `return console.log.constructor("return process")().version;`,
      `return codemode.web_search.constructor("return process")().version;`,
      `return codemode.web_search({ query: "x" }).constructor.constructor("return process")().version;`,
      `const r = await codemode.web_search({ query: "x" }); return r.constructor.constructor("return process")().version;`,
    ];
    for (const code of vectors) {
      const out = await executeCodeMode({
        bundle,
        code,
        invokeTool: async () => ({
          content: [{ type: "text", text: JSON.stringify({ ok: true }) }],
        }),
      });
      expect(out.ok).toBe(false);
    }
  });
});
