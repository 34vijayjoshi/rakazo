import type { AdapterContext } from "@rakazo/adapter-kit";
import { describe, expect, it } from "vitest";
import { CombinedWebProvider } from "./combined-web.js";
import { FakeWebProvider } from "./fake-web.js";
import { webFetchFromTool, webSearchFromTool } from "./web-tools.js";

const ctx: AdapterContext = {
  operationId: "1",
  traceId: "1",
  spaceId: "w",
  userId: "u",
  signal: new AbortController().signal,
};

function fakeWith(hits: { title: string; url: string; snippet: string }[]): FakeWebProvider {
  const fake = new FakeWebProvider();
  fake.searchHits = hits;
  return fake;
}

describe("CombinedWebProvider", () => {
  it("behaves like the fallback alone without a primary", async () => {
    const fallback = fakeWith([{ title: "A", url: "https://a.test/", snippet: "" }]);
    const provider = new CombinedWebProvider({ fallback });
    expect(provider.describe().capabilities.keyless).toBe(true);
    const hits = await provider.search({ query: "q" }, ctx);
    expect(hits.map((hit) => hit.url)).toEqual(["https://a.test/"]);
  });

  it("merges primary hits first and removes duplicates", async () => {
    const primary = fakeWith([
      { title: "A", url: "https://a.test/", snippet: "" },
      { title: "B", url: "https://b.test/page", snippet: "" },
    ]);
    const fallback = fakeWith([
      { title: "B again", url: "https://b.test/page/", snippet: "" },
      { title: "C", url: "https://c.test/", snippet: "" },
    ]);
    const provider = new CombinedWebProvider({ primary, fallback });
    const hits = await provider.search({ query: "q", maxResults: 10 }, ctx);
    expect(hits.map((hit) => hit.title)).toEqual(["A", "B", "C"]);
  });

  it("keeps fallback uniques when the primary fills the requested page", async () => {
    // A full primary page is the case that used to hide the second source: five primary hits
    // filled a five-result request, so the merge returned before reading the fallback at all.
    const primary = fakeWith(
      Array.from({ length: 5 }, (_, index) => ({
        title: `P${index}`,
        url: `https://primary.test/${index}`,
        snippet: "",
      })),
    );
    const fallback = fakeWith(
      Array.from({ length: 5 }, (_, index) => ({
        title: `F${index}`,
        url: `https://fallback.test/${index}`,
        snippet: "",
      })),
    );
    const provider = new CombinedWebProvider({ primary, fallback });
    const hits = await provider.search({ query: "q", maxResults: 5 }, ctx);

    // All five primary hits lead, and every fallback hit none of them covered still reaches the
    // caller: the merged list is twice the request, primary first.
    expect(hits.map((hit) => hit.title)).toEqual([
      "P0",
      "P1",
      "P2",
      "P3",
      "P4",
      "F0",
      "F1",
      "F2",
      "F3",
      "F4",
    ]);
    expect(hits).toHaveLength(10);
  });

  it("still dedupes across sides at the doubled cap", async () => {
    // Overlap counts once: a duplicate must not consume one of the extra slots.
    const primary = fakeWith(
      Array.from({ length: 5 }, (_, index) => ({
        title: `P${index}`,
        url: `https://primary.test/${index}`,
        snippet: "",
      })),
    );
    const fallback = fakeWith([
      { title: "P0 again", url: "https://primary.test/0", snippet: "" },
      { title: "F0", url: "https://fallback.test/0", snippet: "" },
      { title: "F1", url: "https://fallback.test/1", snippet: "" },
    ]);
    const provider = new CombinedWebProvider({ primary, fallback });
    const hits = await provider.search({ query: "q", maxResults: 5 }, ctx);

    expect(hits.map((hit) => hit.title)).toEqual(["P0", "P1", "P2", "P3", "P4", "F0", "F1"]);
  });

  it("caps a short request at twice its own count, not the maximum", async () => {
    // maxResults: 2 asks each side for two, so at most four unique hits come back.
    const primary = fakeWith([
      { title: "P0", url: "https://primary.test/0", snippet: "" },
      { title: "P1", url: "https://primary.test/1", snippet: "" },
      { title: "P2", url: "https://primary.test/2", snippet: "" },
    ]);
    const fallback = fakeWith([
      { title: "F0", url: "https://fallback.test/0", snippet: "" },
      { title: "F1", url: "https://fallback.test/1", snippet: "" },
    ]);
    const provider = new CombinedWebProvider({ primary, fallback });
    const hits = await provider.search({ query: "q", maxResults: 2 }, ctx);

    expect(hits).toHaveLength(4);
    expect(hits.map((hit) => hit.title)).toEqual(["P0", "P1", "F0", "F1"]);
  });

  it("uses fallback hits when the primary search fails", async () => {
    const primary = fakeWith([]);
    primary.searchError = new Error("primary down");
    const fallback = fakeWith([{ title: "A", url: "https://a.test/", snippet: "" }]);
    const provider = new CombinedWebProvider({ primary, fallback });
    const hits = await provider.search({ query: "q" }, ctx);
    expect(hits.map((hit) => hit.url)).toEqual(["https://a.test/"]);
  });

  it("reports the primary as failed while still merging fallback hits", async () => {
    const primary = fakeWith([]);
    primary.searchError = new Error("primary key rejected");
    const fallback = fakeWith([{ title: "A", url: "https://a.test/", snippet: "" }]);
    const provider = new CombinedWebProvider({ primary, fallback });
    const result = await provider.searchWithStatus({ query: "q" }, ctx);
    expect(result.hits.map((hit) => hit.url)).toEqual(["https://a.test/"]);
    expect(result.status.primary).toBe("failed");
    expect(result.status.fallback).toBe("ok");
    expect(result.status.primaryFailures).toBe(1);
    expect(provider.lastStatus().primaryFailures).toBe(1);
  });

  it("marks an empty side as empty and resets the failure counter on recovery", async () => {
    const primary = fakeWith([]);
    primary.searchError = new Error("down");
    const fallback = fakeWith([]);
    const provider = new CombinedWebProvider({ primary, fallback });
    const failed = await provider.searchWithStatus({ query: "q" }, ctx);
    expect(failed.status).toEqual({ primary: "failed", fallback: "empty", primaryFailures: 1 });
    primary.searchError = undefined;
    const recovered = await provider.searchWithStatus({ query: "q" }, ctx);
    expect(recovered.status).toEqual({ primary: "empty", fallback: "empty", primaryFailures: 0 });
  });

  it("records both search failures before rejecting", async () => {
    const primary = fakeWith([]);
    primary.searchError = new Error("primary down");
    const fallback = fakeWith([]);
    fallback.searchError = new Error("fallback down");
    const provider = new CombinedWebProvider({ primary, fallback });

    await expect(provider.searchWithStatus({ query: "q" }, ctx)).rejects.toThrow("fallback down");
    expect(provider.lastStatus()).toEqual({
      primary: "failed",
      fallback: "failed",
      primaryFailures: 1,
    });
  });

  it("records a fallback-only search failure", async () => {
    const fallback = fakeWith([]);
    fallback.searchError = new Error("fallback down");
    const provider = new CombinedWebProvider({ fallback });

    await expect(provider.searchWithStatus({ query: "q" }, ctx)).rejects.toThrow("fallback down");
    expect(provider.lastStatus()).toEqual({
      primary: undefined,
      fallback: "failed",
      primaryFailures: 0,
    });
  });

  it("names the source that served a fetch and reports a primary failure", async () => {
    const primary = fakeWith([]);
    primary.fetchError = new Error("render failed");
    const fallback = fakeWith([]);
    const provider = new CombinedWebProvider({ primary, fallback });
    const page = await provider.fetchWithStatus({ url: "https://a.test/" }, ctx);
    expect(page.source).toBe("fallback");
    expect(page.text).toBe("Hello from fake web");
    expect(provider.lastStatus()).toEqual({
      primary: "failed",
      fallback: "ok",
      primaryFailures: 1,
    });
  });

  it("resets the failure counter and records an unattempted fallback after primary recovery", async () => {
    const primary = fakeWith([]);
    primary.fetchError = new Error("render failed");
    const fallback = fakeWith([]);
    const provider = new CombinedWebProvider({ primary, fallback });
    await provider.fetchWithStatus({ url: "https://a.test/" }, ctx);

    primary.fetchError = undefined;
    const page = await provider.fetchWithStatus({ url: "https://a.test/" }, ctx);
    expect(page.source).toBe("primary");
    expect(provider.lastStatus()).toEqual({
      primary: "ok",
      fallback: undefined,
      primaryFailures: 0,
    });
  });

  it("marks an empty fallback fetch as empty", async () => {
    const primary = fakeWith([]);
    primary.fetchError = new Error("render failed");
    const fallback = fakeWith([]);
    fallback.fetchResult = { ...fallback.fetchResult, text: "   " };
    const provider = new CombinedWebProvider({ primary, fallback });

    const page = await provider.fetchWithStatus({ url: "https://a.test/" }, ctx);
    expect(page.source).toBe("fallback");
    expect(provider.lastStatus().fallback).toBe("empty");
  });

  it("records both fetch failures before rejecting", async () => {
    const primary = fakeWith([]);
    primary.fetchError = new Error("primary down");
    const fallback = fakeWith([]);
    fallback.fetchError = new Error("fallback down");
    const provider = new CombinedWebProvider({ primary, fallback });

    await expect(provider.fetchWithStatus({ url: "https://a.test/" }, ctx)).rejects.toThrow(
      "fallback down",
    );
    expect(provider.lastStatus()).toEqual({
      primary: "failed",
      fallback: "failed",
      primaryFailures: 1,
    });
  });

  it("records fallback-only fetch outcomes", async () => {
    const fallback = fakeWith([]);
    const provider = new CombinedWebProvider({ fallback });
    const page = await provider.fetchWithStatus({ url: "https://a.test/" }, ctx);
    expect(page.source).toBe("fallback");
    expect(provider.lastStatus()).toEqual({
      primary: undefined,
      fallback: "ok",
      primaryFailures: 0,
    });

    fallback.fetchError = new Error("fallback down");
    await expect(provider.fetchWithStatus({ url: "https://a.test/" }, ctx)).rejects.toThrow(
      "fallback down",
    );
    expect(provider.lastStatus().fallback).toBe("failed");
  });

  it("falls back for fetch when the primary fetch fails", async () => {
    const primary = fakeWith([]);
    primary.fetchError = new Error("render failed");
    const fallback = fakeWith([]);
    const provider = new CombinedWebProvider({ primary, fallback });
    const page = await provider.fetch({ url: "https://a.test/" }, ctx);
    expect(page.text).toBe("Hello from fake web");
  });
});

describe("combined web tools", () => {
  it("returns per-source search status and propagates the run signal", async () => {
    const primary = fakeWith([{ title: "A", url: "https://a.test/", snippet: "" }]);
    const fallback = fakeWith([]);
    const provider = new CombinedWebProvider({ primary, fallback });
    const controller = new AbortController();
    const context = { ...ctx, signal: controller.signal };

    const result = await webSearchFromTool(provider, context, { query: " q ", maxResults: 2 });
    expect(result).toEqual({
      results: [{ title: "A", url: "https://a.test/", snippet: "" }],
      sources: { primary: "ok", fallback: "empty", primaryFailures: 0 },
    });
    expect(primary.lastSearch?.query).toBe("q");
    expect(primary.lastSearch?.signal).toBe(controller.signal);
    expect(fallback.lastSearch?.signal).toBe(controller.signal);
  });

  it("validates search arguments before calling either source", async () => {
    const primary = fakeWith([]);
    const fallback = fakeWith([]);
    const provider = new CombinedWebProvider({ primary, fallback });

    await expect(webSearchFromTool(provider, ctx, { query: " " })).resolves.toEqual({
      error: "query is required",
    });
    expect(primary.lastSearch).toBeUndefined();
    expect(fallback.lastSearch).toBeUndefined();
  });

  it("turns a failed combined search into a tool error", async () => {
    const primary = fakeWith([]);
    primary.searchError = new Error("primary down");
    const fallback = fakeWith([]);
    fallback.searchError = new Error("fallback down");
    const provider = new CombinedWebProvider({ primary, fallback });

    await expect(webSearchFromTool(provider, ctx, { query: "q" })).resolves.toEqual({
      error: "fallback down",
    });
    expect(provider.lastStatus()).toEqual({
      primary: "failed",
      fallback: "failed",
      primaryFailures: 1,
    });
  });

  it("names the fetch source and propagates limits and the run signal", async () => {
    const primary = fakeWith([]);
    primary.fetchError = new Error("render failed");
    const fallback = fakeWith([]);
    const provider = new CombinedWebProvider({ primary, fallback });
    const controller = new AbortController();
    const context = { ...ctx, signal: controller.signal };

    const result = await webFetchFromTool(provider, context, {
      url: " https://a.test/ ",
      maxChars: 5,
      offset: 2,
    });
    expect(result).toMatchObject({
      source: "fallback",
      url: "https://a.test/",
      text: "llo from fake web",
    });
    expect(primary.lastFetch?.signal).toBe(controller.signal);
    expect(fallback.lastFetch).toMatchObject({
      url: "https://a.test/",
      maxChars: 100,
      offset: 2,
      signal: controller.signal,
    });
  });

  it("validates fetch arguments before calling either source", async () => {
    const primary = fakeWith([]);
    const fallback = fakeWith([]);
    const provider = new CombinedWebProvider({ primary, fallback });

    await expect(webFetchFromTool(provider, ctx, { url: " " })).resolves.toEqual({
      error: "url is required",
    });
    expect(primary.lastFetch).toBeUndefined();
    expect(fallback.lastFetch).toBeUndefined();
  });

  it("turns a failed combined fetch into a tool error", async () => {
    const primary = fakeWith([]);
    primary.fetchError = new Error("primary down");
    const fallback = fakeWith([]);
    fallback.fetchError = new Error("fallback down");
    const provider = new CombinedWebProvider({ primary, fallback });

    await expect(webFetchFromTool(provider, ctx, { url: "https://a.test/" })).resolves.toEqual({
      error: "fallback down",
    });
    expect(provider.lastStatus()).toEqual({
      primary: "failed",
      fallback: "failed",
      primaryFailures: 1,
    });
  });
});
