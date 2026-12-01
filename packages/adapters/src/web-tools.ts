import type {
  AdapterContext,
  BrowserProvider,
  ComputerRef,
  WebFetchProvider,
  WebSearchProvider,
} from "@rakazo/adapter-kit";
import { CombinedWebProvider } from "./combined-web.js";
import { clampMaxChars, clampMaxResults, clampOffset, pageWindow } from "./web-limits.js";
import { assertSafeWebUrl } from "./web-ssrf.js";

export type WebFetchBrowserFallback = {
  browser: BrowserProvider;
  computer: ComputerRef;
};

export async function webSearchFromTool(
  search: WebSearchProvider,
  context: AdapterContext,
  args: Record<string, unknown>,
) {
  const query = String(args.query ?? "").trim();
  if (!query) return { error: "query is required" };
  try {
    const request = {
      query,
      maxResults: clampMaxResults(args.maxResults),
      signal: context.signal,
    };
    if (search instanceof CombinedWebProvider) {
      const { hits, status } = await search.searchWithStatus(request, context);
      return { results: hits, sources: status };
    }
    const results = await search.search(request, context);
    return { results };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

async function tryBrowserFetchFallback(
  browserFallback: WebFetchBrowserFallback,
  url: string,
  maxChars: number,
  offset: number,
  context: AdapterContext,
) {
  try {
    await assertSafeWebUrl(url);
    const nav = await browserFallback.browser.navigate(
      browserFallback.computer,
      { url, signal: context.signal },
      context,
    );
    if (nav.fallback || nav.error || !nav.tree?.trim()) return null;
    const window = pageWindow(nav.tree, maxChars, offset);
    return {
      url,
      finalUrl: nav.url || url,
      title: nav.title || "",
      text: window.text,
      truncated: window.truncated,
      totalChars: nav.tree.length,
      source: "browser" as const,
    };
  } catch {
    return null;
  }
}

export async function webFetchFromTool(
  fetchProvider: WebFetchProvider,
  context: AdapterContext,
  args: Record<string, unknown>,
  browserFallback?: WebFetchBrowserFallback,
) {
  const url = String(args.url ?? "").trim();
  if (!url) return { error: "url is required" };
  let maxChars = 0;
  let offset = 0;
  try {
    maxChars = clampMaxChars(args.maxChars);
    offset = clampOffset(args.offset);
    const request = {
      url,
      maxChars,
      offset,
      signal: context.signal,
    };
    const result =
      fetchProvider instanceof CombinedWebProvider
        ? await fetchProvider.fetchWithStatus(request, context)
        : await fetchProvider.fetch(request, context);
    if (!result.text.trim() && browserFallback) {
      const viaBrowser = await tryBrowserFetchFallback(
        browserFallback,
        url,
        maxChars,
        offset,
        context,
      );
      if (viaBrowser) return viaBrowser;
    }
    return result;
  } catch (error) {
    if (browserFallback && maxChars > 0) {
      const viaBrowser = await tryBrowserFetchFallback(
        browserFallback,
        url,
        maxChars,
        offset,
        context,
      );
      if (viaBrowser) return viaBrowser;
    }
    return { error: error instanceof Error ? error.message : String(error) };
  }
}
