import { stripTypeScriptTypes } from "node:module";
import { Worker } from "node:worker_threads";
import type { AgentToolExecutionResult, ConnectorTool } from "@rakazo/adapter-kit";
import type { CodeMode } from "@rakazo/contracts";

export const CODE_MODE_TOOL_NAME = "code_mode";
export const DEFAULT_CODE_MODE_TIMEOUT_MS = 30_000;
export const MAX_CODE_MODE_TIMEOUT_MS = 120_000;
export const DEFAULT_CODE_MODE_MAX_CALLS = 40;
export const DEFAULT_CODE_MODE_MAX_OUTPUT_CHARS = 24_000;

/** Interactive or sensitive tools that must stay direct rather than running inside code_mode. */
const EXCLUDED_CODE_MODE_TOOLS = new Set([
  CODE_MODE_TOOL_NAME,
  "secret_ask",
  "request_takeover",
  "reply_to_user",
  "message_user",
]);

const JS_RESERVED_WORDS = new Set([
  "await",
  "break",
  "case",
  "catch",
  "class",
  "const",
  "continue",
  "debugger",
  "default",
  "delete",
  "do",
  "else",
  "enum",
  "export",
  "extends",
  "false",
  "finally",
  "for",
  "function",
  "if",
  "import",
  "in",
  "instanceof",
  "new",
  "null",
  "return",
  "super",
  "switch",
  "this",
  "throw",
  "true",
  "try",
  "typeof",
  "var",
  "void",
  "while",
  "with",
  "yield",
  "search",
  "describe",
]);

/** Sanitizes an MCP or agent tool name into a valid JavaScript identifier. */
export function sanitizeCodeModeName(name: string): string {
  let clean = name.replace(/[^a-zA-Z0-9_$]+/g, "_").replace(/^_+|_+$/g, "");
  if (!clean) clean = "tool";
  if (/^[0-9]/.test(clean)) clean = `_${clean}`;
  if (JS_RESERVED_WORDS.has(clean)) clean = `${clean}_`;
  return clean;
}

/** Converts a JSON Schema fragment into a compact TypeScript type string. */
export function jsonSchemaToTsType(schema: unknown, depth = 0): string {
  if (depth > 4 || !schema || typeof schema !== "object") return "unknown";
  const node = schema as Record<string, unknown>;

  if (Array.isArray(node.enum) && node.enum.length > 0) {
    return node.enum
      .slice(0, 20)
      .map((item) => JSON.stringify(item))
      .join(" | ");
  }
  if (node.const !== undefined) {
    return JSON.stringify(node.const);
  }
  if (Array.isArray(node.anyOf) && node.anyOf.length > 0) {
    return node.anyOf
      .slice(0, 6)
      .map((branch) => jsonSchemaToTsType(branch, depth + 1))
      .join(" | ");
  }
  if (Array.isArray(node.oneOf) && node.oneOf.length > 0) {
    return node.oneOf
      .slice(0, 6)
      .map((branch) => jsonSchemaToTsType(branch, depth + 1))
      .join(" | ");
  }

  const rawType = Array.isArray(node.type) ? node.type[0] : node.type;
  if (rawType === "string") return "string";
  if (rawType === "number" || rawType === "integer") return "number";
  if (rawType === "boolean") return "boolean";
  if (rawType === "null") return "null";
  if (rawType === "array") {
    const itemType = node.items ? jsonSchemaToTsType(node.items, depth + 1) : "unknown";
    return `Array<${itemType}>`;
  }
  if (rawType === "object" || (node.properties && typeof node.properties === "object")) {
    const props = (node.properties ?? {}) as Record<string, unknown>;
    const required = new Set(
      Array.isArray(node.required)
        ? node.required.filter((entry): entry is string => typeof entry === "string")
        : [],
    );
    const entries = Object.entries(props).slice(0, 24);
    if (entries.length === 0) return "Record<string, unknown>";
    const fields = entries.map(([key, propSchema]) => {
      const safeKey = /^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(key) ? key : JSON.stringify(key);
      const opt = required.has(key) ? "" : "?";
      return `${safeKey}${opt}: ${jsonSchemaToTsType(propSchema, depth + 1)}`;
    });
    return `{ ${fields.join("; ")} }`;
  }
  return "unknown";
}

export interface CodeModeTypeBundle {
  declarations: string;
  /** Maps sanitized JS identifier -> original Rakazo tool name. */
  jsToTool: Map<string, string>;
  /** Maps original Rakazo tool name -> sanitized JS identifier. */
  toolToJs: Map<string, string>;
  /** Compact catalog used by codemode.search() and codemode.describe(). */
  catalog: Array<{
    jsName: string;
    toolName: string;
    description: string;
    signature: string;
  }>;
}

export function eligibleCodeModeTools(tools: readonly ConnectorTool[]): ConnectorTool[] {
  return tools.filter((tool) => !EXCLUDED_CODE_MODE_TOOLS.has(tool.name));
}

/**
 * Generates compact TypeScript declarations (`declare const codemode: { ... }`)
 * inspired by Cloudflare's Code Mode so the model can chain multiple tools in one turn.
 */
export function generateCodeModeTypes(
  tools: readonly ConnectorTool[],
  options: { maxInlineTools?: number } = {},
): CodeModeTypeBundle {
  const eligible = eligibleCodeModeTools(tools);
  const jsToTool = new Map<string, string>();
  const toolToJs = new Map<string, string>();
  const catalog: CodeModeTypeBundle["catalog"] = [];

  for (const tool of eligible) {
    const base = sanitizeCodeModeName(tool.name);
    let candidate = base;
    let suffix = 2;
    while (jsToTool.has(candidate)) {
      candidate = `${base}_${suffix++}`;
    }
    jsToTool.set(candidate, tool.name);
    toolToJs.set(tool.name, candidate);
    const inputTs = jsonSchemaToTsType(tool.inputSchema);
    const shortDesc = (tool.description ?? "").replace(/\s+/g, " ").trim().slice(0, 140);
    const signature = `${candidate}(input: ${inputTs}): Promise<unknown>;`;
    catalog.push({
      jsName: candidate,
      toolName: tool.name,
      description: shortDesc,
      signature,
    });
  }

  const maxInline = options.maxInlineTools ?? 45;
  const shown = catalog.slice(0, maxInline);
  const lines: string[] = [
    "declare const codemode: {",
    "  /** Search available tools by keyword (progressive discovery). */",
    "  search(query: string): Promise<Array<{ name: string; description: string }>>;",
    "  /** Inspect the full TypeScript signature for a specific tool name. */",
    "  describe(toolName: string): Promise<string>;",
  ];
  for (const entry of shown) {
    if (entry.description) {
      lines.push(`  /** ${entry.description.replace(/\*\//g, "* /")} */`);
    }
    lines.push(`  ${entry.signature}`);
  }
  if (catalog.length > shown.length) {
    lines.push(
      `  // ... ${catalog.length - shown.length} additional tools available via codemode.search(query) and codemode.describe(name)`,
    );
  }
  lines.push("};");

  return {
    declarations: lines.join("\n"),
    jsToTool,
    toolToJs,
    catalog,
  };
}

/**
 * Strips markdown code fences and TypeScript type annotations (via Node 24's built-in
 * `stripTypeScriptTypes`) and normalizes the snippet into an executable async function body.
 */
export function normalizeCodeModeSource(rawCode: string): string {
  let code = rawCode.trim();
  const fenceMatch = code.match(/^```(?:ts|typescript|js|javascript)?\s*\n([\s\S]*?)\n?```$/i);
  if (fenceMatch?.[1] !== undefined) {
    code = fenceMatch[1].trim();
  }
  if (!code) {
    throw new Error("code_mode requires a non-empty TypeScript or JavaScript snippet.");
  }

  // Wrap bare body vs arrow/function expression before stripping TS types so return statements parse cleanly.
  const looksLikeAsyncArrow =
    /^(?:async\s+)?(?:\([^)]*\)|[a-zA-Z_$][a-zA-Z0-9_$]*)\s*=>/.test(code) ||
    /^async\s+function\b/.test(code);

  const wrappedTs = looksLikeAsyncArrow
    ? `const __cm_main = (${code});`
    : `const __cm_main = async () => {\n${code}\n};`;

  let stripped: string;
  try {
    stripped = stripTypeScriptTypes(wrappedTs, { mode: "strip" });
  } catch {
    // Fallback: treat as plain JavaScript if the snippet contains constructs stripTypeScriptTypes rejects.
    stripped = wrappedTs;
  }
  return `${stripped}\nreturn await __cm_main();`;
}

export function truncateCodeModeOutput(
  text: string,
  maxChars = DEFAULT_CODE_MODE_MAX_OUTPUT_CHARS,
): string {
  if (text.length <= maxChars) return text;
  const omitted = text.length - maxChars;
  return `${text.slice(0, maxChars)}\n--- TRUNCATED (${omitted} characters omitted) ---`;
}

/** Unwraps an AgentToolExecutionResult or raw tool return value into a JS value for sandbox code. */
function unwrapToolResultForSandbox(result: unknown): unknown {
  if (result === null || result === undefined) return null;
  if (typeof result === "string") {
    const trimmed = result.trim();
    if (
      (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
      (trimmed.startsWith("[") && trimmed.endsWith("]"))
    ) {
      try {
        return JSON.parse(trimmed);
      } catch {
        return result;
      }
    }
    return result;
  }
  if (typeof result !== "object") return result;
  const record = result as Record<string, unknown>;
  if (record.isError === true) {
    const content = Array.isArray(record.content) ? record.content : [];
    const errText =
      content
        .map((part) =>
          part && typeof part === "object" && (part as { type?: string }).type === "text"
            ? String((part as { text?: unknown }).text ?? "")
            : "",
        )
        .filter(Boolean)
        .join("\n")
        .trim() || "Tool execution failed.";
    throw new Error(errText);
  }
  if (Array.isArray(record.content)) {
    const textParts = record.content
      .filter(
        (part): part is { type: "text"; text: string } =>
          Boolean(part) &&
          typeof part === "object" &&
          (part as { type?: string }).type === "text" &&
          typeof (part as { text?: unknown }).text === "string",
      )
      .map((part) => part.text);
    if (textParts.length === 0) return record.details ?? null;
    const joined = textParts.join("\n").trim();
    if (
      (joined.startsWith("{") && joined.endsWith("}")) ||
      (joined.startsWith("[") && joined.endsWith("]"))
    ) {
      try {
        return JSON.parse(joined);
      } catch {
        return joined;
      }
    }
    return joined;
  }
  return result;
}

const VM_BOOTSTRAP_SCRIPT = `(() => {
  const hostCall = globalThis.__bridgeCall;
  const hostLog = globalThis.__bridgeLog;
  const catalog = JSON.parse(globalThis.__catalogJson || "[]");
  delete globalThis.__bridgeCall;
  delete globalThis.__bridgeLog;
  delete globalThis.__catalogJson;

  const formatArg = (v) => {
    if (typeof v === "string") return v;
    try { return JSON.stringify(v); } catch { return String(v); }
  };

  const vmConsole = Object.create(null);
  vmConsole.log = (...args) => hostLog("", args.map(formatArg));
  vmConsole.info = (...args) => hostLog("", args.map(formatArg));
  vmConsole.warn = (...args) => hostLog("[warn]", args.map(formatArg));
  vmConsole.error = (...args) => hostLog("[error]", args.map(formatArg));
  Object.freeze(vmConsole);

  const vmCodemode = new Proxy(Object.create(null), {
    get(_target, prop) {
      if (typeof prop !== "string" || prop === "then" || prop === "toJSON") {
        return undefined;
      }
      if (prop === "search") {
        return async (query) => {
          const q = String(query || "").toLowerCase().trim();
          const terms = q.split(/\\s+/).filter(Boolean);
          return catalog
            .filter((item) => {
              if (terms.length === 0) return true;
              const hay = (item.jsName + " " + item.toolName + " " + item.description).toLowerCase();
              return terms.every((t) => hay.includes(t));
            })
            .slice(0, 50)
            .map((item) => ({ name: item.jsName, description: item.description }));
        };
      }
      if (prop === "describe") {
        return async (name) => {
          const key = String(name || "").trim();
          const found = catalog.find((item) => item.jsName === key || item.toolName === key);
          if (!found) return "Tool not found: " + key;
          return (found.description ? "/** " + found.description + " */\\n" : "") + found.signature;
        };
      }
      return (input) =>
        new Promise((resolve, reject) => {
          let inputJson = "{}";
          try {
            inputJson = JSON.stringify(input === undefined ? {} : input);
          } catch (e) {
            reject(new Error("Invalid tool input: " + String(e)));
            return;
          }
          hostCall(prop, inputJson, (errMsg, jsonRes) => {
            if (errMsg) {
              reject(new Error(String(errMsg)));
              return;
            }
            if (jsonRes === undefined) {
              resolve(undefined);
              return;
            }
            try {
              resolve(JSON.parse(jsonRes));
            } catch {
              resolve(String(jsonRes));
            }
          });
        });
    },
  });

  Object.defineProperty(globalThis, "console", {
    value: vmConsole,
    enumerable: true,
    writable: false,
    configurable: false,
  });
  Object.defineProperty(globalThis, "codemode", {
    value: vmCodemode,
    enumerable: true,
    writable: false,
    configurable: false,
  });
})();`;

const WORKER_BOOTSTRAP_SCRIPT = `
const { parentPort, workerData } = require("node:worker_threads");
const vm = require("node:vm");

const logs = [];
const MAX_LOGS = 200;
const pushLog = (prefix, args) => {
  if (logs.length >= MAX_LOGS) return;
  const line = args.map((arg) => {
    if (typeof arg === "string") return arg;
    try { return JSON.stringify(arg); } catch { return String(arg); }
  }).join(" ");
  logs.push(prefix ? prefix + " " + line : line);
};

let nextCallId = 1;
const pending = new Map();

parentPort.on("message", (msg) => {
  if (!msg || msg.type !== "tool_result") return;
  const entry = pending.get(msg.id);
  if (!entry) return;
  pending.delete(msg.id);
  if (msg.error) {
    entry.reject(new Error(String(msg.error)));
  } else {
    entry.resolve(msg.result);
  }
});

const callHost = (method, input) =>
  new Promise((resolve, reject) => {
    const id = nextCallId++;
    pending.set(id, { resolve, reject });
    parentPort.postMessage({ type: "tool_call", id, method, input });
  });

const catalog = workerData.catalog || [];

const __bridgeCall = (prop, inputJson, cb) => {
  let parsed = {};
  if (typeof inputJson === "string" && inputJson.length > 0) {
    try {
      parsed = JSON.parse(inputJson);
    } catch {
      parsed = {};
    }
  }
  callHost(prop, parsed).then(
    (res) => {
      try {
        cb(null, res === undefined ? undefined : JSON.stringify(res));
      } catch (serErr) {
        cb(serErr instanceof Error ? serErr.message : String(serErr));
      }
    },
    (err) => {
      cb(err instanceof Error ? err.message : String(err));
    },
  );
};
Object.setPrototypeOf(__bridgeCall, null);

const __bridgeLog = (prefix, serializedArgs) => {
  pushLog(prefix, Array.isArray(serializedArgs) ? serializedArgs : [String(serializedArgs ?? "")]);
};
Object.setPrototypeOf(__bridgeLog, null);

const sandbox = Object.create(null);
sandbox.__bridgeCall = __bridgeCall;
sandbox.__bridgeLog = __bridgeLog;
sandbox.__catalogJson = JSON.stringify(catalog);

const context = vm.createContext(sandbox, {
  codeGeneration: { strings: false, wasm: false },
});

// Build console and codemode strictly inside the VM realm so no host-realm
// Function/Object/Promise prototypes are reachable from untrusted code.
vm.runInContext(workerData.vmBootstrap, context, { filename: "code_mode_bootstrap.js" });

(async () => {
  try {
    const runner = vm.runInContext(
      "(async () => {\\n" + workerData.code + "\\n})",
      context,
      { filename: "code_mode.js" },
    );
    const result = await runner();
    parentPort.postMessage({ type: "done", result, logs });
  } catch (err) {
    const message = err && typeof err === "object" && "message" in err ? String(err.message) : String(err);
    parentPort.postMessage({ type: "error", error: message, logs });
  }
})();
`;

export interface ExecuteCodeModeOptions {
  code: string;
  bundle: CodeModeTypeBundle;
  invokeTool: (toolName: string, args: Record<string, unknown>) => Promise<unknown>;
  timeoutMs?: number;
  maxCalls?: number;
  maxOutputChars?: number;
  signal?: AbortSignal;
}

export interface CodeModeExecutionOutput {
  ok: boolean;
  result?: unknown;
  error?: string;
  logs: string[];
  toolCalls: number;
}

/**
 * Executes a TypeScript/JavaScript snippet inside a memory-bounded, env-stripped
 * Node.js worker_threads sandbox with null-prototype vm isolation and hard timeout preemption.
 */
export async function executeCodeMode(
  options: ExecuteCodeModeOptions,
): Promise<CodeModeExecutionOutput> {
  const timeoutMs = Math.min(
    Math.max(1_000, Math.floor(options.timeoutMs ?? DEFAULT_CODE_MODE_TIMEOUT_MS)),
    MAX_CODE_MODE_TIMEOUT_MS,
  );
  const maxCalls = Math.max(1, options.maxCalls ?? DEFAULT_CODE_MODE_MAX_CALLS);

  let normalizedCode: string;
  try {
    normalizedCode = normalizeCodeModeSource(options.code);
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
      logs: [],
      toolCalls: 0,
    };
  }

  return await new Promise<CodeModeExecutionOutput>((resolve) => {
    let settled = false;
    let toolCalls = 0;

    const worker = new Worker(WORKER_BOOTSTRAP_SCRIPT, {
      eval: true,
      env: {},
      workerData: {
        code: normalizedCode,
        catalog: options.bundle.catalog,
        vmBootstrap: VM_BOOTSTRAP_SCRIPT,
      },
      resourceLimits: {
        maxOldGenerationSizeMb: 64,
        maxYoungGenerationSizeMb: 16,
        stackSizeMb: 4,
      },
    });

    const finish = (output: CodeModeExecutionOutput) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      void worker.terminate().catch(() => undefined);
      resolve(output);
    };

    const onAbort = () => {
      finish({
        ok: false,
        error: "Code Mode execution aborted.",
        logs: [],
        toolCalls,
      });
    };
    if (options.signal?.aborted) {
      onAbort();
      return;
    }
    options.signal?.addEventListener("abort", onAbort, { once: true });

    const timer = setTimeout(() => {
      finish({
        ok: false,
        error: `Code Mode execution timed out after ${timeoutMs}ms.`,
        logs: [],
        toolCalls,
      });
    }, timeoutMs);

    worker.on("message", async (msg: Record<string, unknown>) => {
      if (settled) return;
      if (msg.type === "done") {
        finish({
          ok: true,
          result: msg.result,
          logs: Array.isArray(msg.logs) ? msg.logs.map(String) : [],
          toolCalls,
        });
        return;
      }
      if (msg.type === "error") {
        finish({
          ok: false,
          error: typeof msg.error === "string" ? msg.error : String(msg.error ?? "Unknown error"),
          logs: Array.isArray(msg.logs) ? msg.logs.map(String) : [],
          toolCalls,
        });
        return;
      }
      if (msg.type === "tool_call") {
        const id = msg.id;
        const method = typeof msg.method === "string" ? msg.method : "";
        const realToolName =
          options.bundle.jsToTool.get(method) ??
          (options.bundle.toolToJs.has(method) ? method : undefined);
        if (!realToolName) {
          worker.postMessage({
            type: "tool_result",
            id,
            error: `Unknown tool "${method}". Call codemode.search("") to list available tools.`,
          });
          return;
        }
        if (toolCalls >= maxCalls) {
          worker.postMessage({
            type: "tool_result",
            id,
            error: `Code Mode exceeded the per-execution limit of ${maxCalls} tool calls.`,
          });
          return;
        }
        toolCalls += 1;
        const rawInput =
          msg.input && typeof msg.input === "object" && !Array.isArray(msg.input)
            ? (msg.input as Record<string, unknown>)
            : {};
        try {
          const toolResult = await options.invokeTool(realToolName, rawInput);
          const unwrapped = unwrapToolResultForSandbox(toolResult);
          if (!settled) {
            worker.postMessage({ type: "tool_result", id, result: unwrapped });
          }
        } catch (err) {
          if (!settled) {
            worker.postMessage({
              type: "tool_result",
              id,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }
      }
    });

    worker.on("error", (err) => {
      finish({
        ok: false,
        error: err instanceof Error ? err.message : String(err),
        logs: [],
        toolCalls,
      });
    });

    worker.on("exit", (code) => {
      if (!settled) {
        finish({
          ok: false,
          error: `Code Mode sandbox exited unexpectedly (code ${code}).`,
          logs: [],
          toolCalls,
        });
      }
    });
  });
}

/** Formats a CodeModeExecutionOutput into an AgentToolExecutionResult with bounded output size. */
export function formatCodeModeToolResult(
  output: CodeModeExecutionOutput,
  maxOutputChars = DEFAULT_CODE_MODE_MAX_OUTPUT_CHARS,
): AgentToolExecutionResult {
  const sections: string[] = [];
  if (output.logs.length > 0) {
    sections.push(`Console logs:\n${output.logs.join("\n")}`);
  }
  if (output.ok) {
    const serialized =
      output.result === undefined
        ? "(no return value)"
        : typeof output.result === "string"
          ? output.result
          : JSON.stringify(output.result, null, 2);
    sections.push(`Result:\n${serialized}`);
  } else {
    sections.push(`Error: ${output.error ?? "Code Mode execution failed."}`);
  }
  const text = truncateCodeModeOutput(sections.join("\n\n"), maxOutputChars);
  return {
    kind: "agent_tool_result",
    content: [{ type: "text", text }],
    details: {
      ok: output.ok,
      toolCalls: output.toolCalls,
      logCount: output.logs.length,
    },
  };
}

/**
 * Builds the `code_mode` ConnectorTool definition with compact TypeScript declarations
 * for all eligible tools.
 */
export function buildCodeModeTool(
  tools: readonly ConnectorTool[],
  mode: Exclude<CodeMode, "off">,
): { tool: ConnectorTool; bundle: CodeModeTypeBundle } | null {
  const bundle = generateCodeModeTypes(tools);
  if (bundle.catalog.length === 0) return null;

  const modeHint =
    mode === "compact"
      ? "Connected MCP tools are accessed through this single tool to save context tokens."
      : "Use this tool to chain multiple tool calls, filter/aggregate results in-sandbox, or run loops in one turn instead of separate tool calls.";

  const description = [
    `Execute a TypeScript or JavaScript async snippet in an isolated sandbox with typed bindings to your tools. ${modeHint}`,
    "Return the final value you want back (intermediate data stays in the sandbox and does not consume tokens). You can use `await codemode.<tool>(args)`, `await codemode.search(query)`, and `await codemode.describe(name)`.",
    "",
    "```ts",
    bundle.declarations,
    "```",
  ].join("\n");

  const tool: ConnectorTool = {
    name: CODE_MODE_TOOL_NAME,
    description,
    inputSchema: {
      type: "object",
      properties: {
        code: {
          type: "string",
          description:
            "TypeScript or JavaScript code body (or `async () => { ... }`) using `await codemode.<tool>(args)` and returning the final result.",
        },
        timeoutMs: {
          type: "integer",
          minimum: 1000,
          maximum: MAX_CODE_MODE_TIMEOUT_MS,
          description: "Optional execution timeout in milliseconds (default 30000, max 120000).",
        },
      },
      required: ["code"],
      additionalProperties: false,
    },
  };

  return { tool, bundle };
}
