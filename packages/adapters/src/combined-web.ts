import type {
  AdapterContext,
  WebFetchRequest,
  WebFetchResult,
  WebProvider,
  WebSearchHit,
  WebSearchRequest,
} from "@rakazo/adapter-kit";
import { clampMaxResults } from "./web-limits.js";

export type CombinedWebOptions = {
  /** Rendered/listed first when present (for example TinyFish with an API key). */
  primary?: WebProvider;
  /** Always-available fallback (the keyless HTTP provider). */
  fallback: WebProvider;
};

/** One source's outcome, so a failed side is visible instead of silently dropped. */
export type CombinedWebSourceStatus = "ok" | "empty" | "failed";

export type CombinedWebStatus = {
  primary: CombinedWebSourceStatus | undefined;
  fallback: CombinedWebSourceStatus | undefined;
  /** Consecutive calls whose primary side failed; a broken key must not look like a quiet web. */
  primaryFailures: number;
};

export type CombinedWebSearchResult = {
  hits: WebSearchHit[];
  status: CombinedWebStatus;
};

export type CombinedWebFetchResult = WebFetchResult & { source: "primary" | "fallback" };

/**
 * Combined web backend: with a primary configured, search runs both sides and
 * merges their hits (primary first, duplicates removed), keeping up to twice
 * the requested count so a full primary page cannot crowd out fallback
 * uniques. Fetch prefers the primary, falling back on error. Without a primary
 * it behaves exactly like the fallback alone.
 */
export class CombinedWebProvider implements WebProvider {
  private readonly primary?: WebProvider;
  private readonly fallback: WebProvider;
  private primaryFailures = 0;
  private status: CombinedWebStatus = {
    primary: undefined,
    fallback: undefined,
    primaryFailures: 0,
  };

  constructor(options: CombinedWebOptions) {
    this.primary = options.primary;
    this.fallback = options.fallback;
  }

  /** Per-source status of the last call, for the tool result and diagnostics. */
  lastStatus(): CombinedWebStatus {
    return { ...this.status, primaryFailures: this.primaryFailures };
  }

  describe() {
    return {
      id: "tinyfish-ddg",
      contractVersion: "1",
      adapterVersion: "0.1.0",
      capabilities: {
        search: true,
        fetch: true,
        keyless: !this.primary,
        native: false,
        readability: true,
      },
    };
  }

  async search(request: WebSearchRequest, context: AdapterContext): Promise<WebSearchHit[]> {
    return (await this.searchWithStatus(request, context)).hits;
  }

  /** Search that reports each source's outcome alongside the merged hits. */
  async searchWithStatus(
    request: WebSearchRequest,
    context: AdapterContext,
  ): Promise<CombinedWebSearchResult> {
    if (!this.primary) {
      try {
        const hits = await this.fallback.search(request, context);
        const status: CombinedWebStatus = {
          primary: undefined,
          fallback: hits.length ? "ok" : "empty",
          primaryFailures: this.primaryFailures,
        };
        this.status = status;
        return { hits, status: { ...status } };
      } catch (error) {
        this.status = {
          primary: undefined,
          fallback: "failed",
          primaryFailures: this.primaryFailures,
        };
        throw error;
      }
    }
    const maxResults = clampMaxResults(request.maxResults);
    // Each side answers for the count alone, then the merge keeps room for both. A primary page
    // that fills the request must not hide the fallback's unique hits, which is what the research
    // step sees. The limit is doubled, not unbounded, so the model still gets a readable list.
    const sideRequest = { ...request, maxResults };
    const [primary, fallback] = await Promise.allSettled([
      this.primary.search(sideRequest, context),
      this.fallback.search(sideRequest, context),
    ]);
    this.primaryFailures = primary.status === "rejected" ? this.primaryFailures + 1 : 0;
    const status: CombinedWebStatus = {
      primary: sourceStatus(primary),
      fallback: sourceStatus(fallback),
      primaryFailures: this.primaryFailures,
    };
    this.status = status;
    if (primary.status === "rejected" && fallback.status === "rejected") throw fallback.reason;
    const merged: WebSearchHit[] = [];
    const seen = new Set<string>();
    // Both sides are read in full before the cap applies, so uniques are never cut short by where
    // a hit happened to sit in its own list.
    for (const result of [primary, fallback]) {
      if (result.status !== "fulfilled") continue;
      for (const hit of result.value) {
        const key = dedupeKey(hit.url);
        if (seen.has(key)) continue;
        seen.add(key);
        merged.push(hit);
      }
    }
    return { hits: merged.slice(0, maxResults * 2), status: { ...status } };
  }

  async fetch(request: WebFetchRequest, context: AdapterContext): Promise<WebFetchResult> {
    const { source: _source, ...result } = await this.fetchWithStatus(request, context);
    return result;
  }

  /** Fetch that names which source answered and reports a primary error instead of hiding it. */
  async fetchWithStatus(
    request: WebFetchRequest,
    context: AdapterContext,
  ): Promise<CombinedWebFetchResult> {
    if (!this.primary) {
      try {
        const result = await this.fallback.fetch(request, context);
        this.status = {
          primary: undefined,
          fallback: fetchSourceStatus(result),
          primaryFailures: this.primaryFailures,
        };
        return { ...result, source: "fallback" };
      } catch (error) {
        this.status = {
          primary: undefined,
          fallback: "failed",
          primaryFailures: this.primaryFailures,
        };
        throw error;
      }
    }
    try {
      const result = await this.primary.fetch(request, context);
      this.primaryFailures = 0;
      if (result.text.trim()) {
        this.status = {
          primary: "ok",
          fallback: undefined,
          primaryFailures: this.primaryFailures,
        };
        return { ...result, source: "primary" };
      }
      // Primary returned an empty body (e.g. stripped/JS-gated page): try keyless HTTP fallback.
      try {
        const fallbackResult = await this.fallback.fetch(request, context);
        this.status = {
          primary: "empty",
          fallback: fetchSourceStatus(fallbackResult),
          primaryFailures: this.primaryFailures,
        };
        if (fallbackResult.text.trim()) {
          return { ...fallbackResult, source: "fallback" };
        }
      } catch {
        this.status = {
          primary: "empty",
          fallback: "failed",
          primaryFailures: this.primaryFailures,
        };
        return { ...result, source: "primary" };
      }
      return { ...result, source: "primary" };
    } catch {
      this.primaryFailures += 1;
      this.status = {
        primary: "failed",
        fallback: undefined,
        primaryFailures: this.primaryFailures,
      };
      try {
        const result = await this.fallback.fetch(request, context);
        this.status = {
          primary: "failed",
          fallback: fetchSourceStatus(result),
          primaryFailures: this.primaryFailures,
        };
        return { ...result, source: "fallback" };
      } catch (fallbackError) {
        this.status = {
          primary: "failed",
          fallback: "failed",
          primaryFailures: this.primaryFailures,
        };
        throw fallbackError;
      }
    }
  }
}

function sourceStatus(result: PromiseSettledResult<WebSearchHit[]>): CombinedWebSourceStatus {
  if (result.status === "rejected") return "failed";
  return result.value.length ? "ok" : "empty";
}

function fetchSourceStatus(result: WebFetchResult): CombinedWebSourceStatus {
  return result.text.trim() ? "ok" : "empty";
}

function dedupeKey(value: string): string {
  try {
    const url = new URL(value);
    url.hash = "";
    const path = url.pathname.length > 1 ? url.pathname.replace(/\/$/, "") : url.pathname;
    return `${url.protocol}//${url.host}${path}${url.search}`;
  } catch {
    return value;
  }
}
