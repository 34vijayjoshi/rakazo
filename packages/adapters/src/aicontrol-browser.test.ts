import type { AdapterContext, ComputerRef } from "@rakazo/adapter-kit";
import { describe, expect, it, vi } from "vitest";
import { AicontrolBrowserProvider, parseAicontrolSnapshot } from "./aicontrol-browser.js";
import { createBrowserProvider, resolveBrowserProviderKind } from "./browser-provider-factory.js";

const computer: ComputerRef = {
  id: "comp-1",
  botId: "bot-1",
  kind: "docker",
  providerRef: "docker-1",
};

const context: AdapterContext = {
  operationId: "op-1",
  spaceId: "space-1",
  userId: "user-1",
  traceId: "trace-1",
  signal: new AbortController().signal,
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("parseAicontrolSnapshot", () => {
  it("extracts element refs, roles, names, and values from aicontrol snapshot lines", () => {
    const nodes = parseAicontrolSnapshot(
      [
        '- heading "Example Domain"',
        '- link "More information..." [e1]',
        '- textbox "Search": hello [e2]',
        "- button: Submit [e3]",
      ].join("\n"),
    );

    expect(nodes).toEqual([
      { ref: "e1", role: "link", name: "More information..." },
      { ref: "e2", role: "textbox", name: "Search", value: "hello" },
      { ref: "e3", role: "button", name: "Submit" },
    ]);
  });
});

describe("AicontrolBrowserProvider", () => {
  it("resolves BROWSER_PROVIDER=aicontrol and aicontrol-browser via factory", () => {
    expect(resolveBrowserProviderKind({ BROWSER_PROVIDER: "aicontrol" })).toBe("aicontrol");
    expect(resolveBrowserProviderKind({ BROWSER_PROVIDER: "aicontrol-browser" })).toBe("aicontrol");
    expect(createBrowserProvider("aicontrol").describe()).toMatchObject({
      id: "aicontrol",
      capabilities: { page: true, refs: true, keyless: true },
    });
  });

  it("creates a tab on first navigate, reuses it on warm navigate, and runs click/fill actions", async () => {
    const calls: Array<{ method: string; url: string; body?: unknown }> = [];
    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ method, url, body });

      if (method === "POST" && url.endsWith("/tabs")) {
        return jsonResponse({ tabId: "tab-123", url: "https://example.com", title: "Example" });
      }
      if (method === "POST" && url.endsWith("/tabs/tab-123/navigate")) {
        return jsonResponse({ url: "https://iana.org", title: "IANA" });
      }
      if (method === "POST" && url.endsWith("/tabs/tab-123/click")) {
        return jsonResponse({ ok: true });
      }
      if (method === "POST" && url.endsWith("/tabs/tab-123/type")) {
        return jsonResponse({ ok: true });
      }
      if (method === "GET" && url.includes("/tabs/tab-123/snapshot")) {
        return jsonResponse({
          url: calls.some((c) => c.url.endsWith("/navigate"))
            ? "https://iana.org"
            : "https://example.com",
          title: calls.some((c) => c.url.endsWith("/navigate")) ? "IANA" : "Example",
          snapshot: '- link "More info" [e1]\n- textbox "Query" [e2]',
        });
      }
      return jsonResponse({ error: "unexpected" }, 500);
    }) as unknown as typeof fetch;

    const provider = new AicontrolBrowserProvider({
      baseUrl: "http://127.0.0.1:9377",
      fetchFn,
    });

    const first = await provider.navigate(computer, { url: "https://example.com" }, context);
    expect(first).toMatchObject({
      url: "https://example.com",
      title: "Example",
      elements: [
        { ref: "e1", role: "link", name: "More info" },
        { ref: "e2", role: "textbox", name: "Query" },
      ],
    });

    const second = await provider.navigate(computer, { url: "https://iana.org" }, context);
    expect(second.url).toBe("https://iana.org");
    expect(calls.filter((c) => c.url.endsWith("/tabs"))).toHaveLength(1);
    expect(calls.filter((c) => c.url.endsWith("/tabs/tab-123/navigate"))).toHaveLength(1);

    const acted = await provider.act(
      computer,
      {
        actions: [
          { kind: "fill", ref: "e2", text: "dns", origin: "https://iana.org" },
          { kind: "click", ref: "e1" },
        ],
      },
      context,
    );
    expect(acted).toMatchObject({ ok: true, completed: 2, url: "https://iana.org" });
  });

  it("refuses fill when origin does not match the current tab origin", async () => {
    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === "POST" && url.endsWith("/tabs")) {
        return jsonResponse({ tabId: "tab-1", url: "https://evil.example", title: "Evil" });
      }
      return jsonResponse({
        url: "https://evil.example",
        title: "Evil",
        snapshot: '- textbox "Password" [e1]',
      });
    }) as unknown as typeof fetch;

    const provider = new AicontrolBrowserProvider({ fetchFn });
    await provider.navigate(computer, { url: "https://evil.example" }, context);

    const acted = await provider.act(
      computer,
      {
        actions: [{ kind: "fill", ref: "e1", text: "secret", origin: "https://trusted.example" }],
      },
      context,
    );
    expect(acted.ok).toBe(false);
    expect(acted.completed).toBe(0);
    expect(acted.error).toContain("does not match expected");
  });

  it("falls back cleanly to computer_act when aicontrol-browser is unreachable", async () => {
    const fetchFn = vi.fn(async () => {
      throw new Error("ECONNREFUSED");
    }) as unknown as typeof fetch;

    const provider = new AicontrolBrowserProvider({ fetchFn });
    const nav = await provider.navigate(computer, { url: "https://example.com" }, context);
    expect(nav.fallback).toBe("computer_act");
    expect(nav.error).toContain("ECONNREFUSED");
  });
});
