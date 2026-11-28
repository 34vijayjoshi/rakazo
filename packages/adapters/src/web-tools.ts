import type { AdapterContext, WebFetchProvider, WebSearchProvider } from "@rakazo/adapter-kit";
import { CombinedWebProvider } from "./combined-web.js";
import { clampMaxChars, clampMaxResults, clampOffset } from "./web-limits.js";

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

export async function webFetchFromTool(
  fetchProvider: WebFetchProvider,
  context: AdapterContext,
  args: Record<string, unknown>,
) {
  const url = String(args.url ?? "").trim();
  if (!url) return { error: "url is required" };
  try {
    const request = {
      url,
      maxChars: clampMaxChars(args.maxChars),
      offset: clampOffset(args.offset),
      signal: context.signal,
    };
    if (fetchProvider instanceof CombinedWebProvider) {
      return await fetchProvider.fetchWithStatus(request, context);
    }
    return await fetchProvider.fetch(request, context);
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}
