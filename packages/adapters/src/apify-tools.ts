import type { ConnectorTool } from "@rakazo/adapter-kit";

export const APIFY_LIST_ACTORS_TOOL_NAME = "apify_list_actors";
export const APIFY_RUN_ACTOR_TOOL_NAME = "apify_run_actor";
export const APIFY_GET_DATASET_TOOL_NAME = "apify_get_dataset";

const APIFY_API_BASE = "https://api.apify.com/v2";
const MAX_APIFY_OUTPUT_CHARS = 24_000;

export interface ApifyActorSummary {
  id: string;
  name: string;
  username?: string;
  fullName: string;
  title?: string;
  description?: string;
}

/**
 * Apify REST API v2 requires `username~actor-name` in path segments rather than `username/actor-name`.
 */
export type ParsedApifyTarget =
  | { kind: "mine" }
  | { kind: "user"; username: string }
  | { kind: "actor"; actorId: string };

/**
 * Parses an Apify profile URL, actor URL, console actor URL, `@username`, or `username/actor-name`.
 */
export function parseApifyTarget(rawInput?: string): ParsedApifyTarget {
  const trimmed = (rawInput ?? "").trim();
  if (!trimmed) return { kind: "mine" };

  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      const host = parsed.hostname.toLowerCase();
      const segments = parsed.pathname.split("/").filter(Boolean);
      if (host.includes("console.apify.com") && segments[0] === "actors" && segments[1]) {
        return { kind: "actor", actorId: normalizeApifyActorId(segments[1]) };
      }
      if (segments[0] === "store") {
        const userParam = parsed.searchParams.get("username")?.trim();
        if (userParam) return { kind: "user", username: userParam.replace(/^@/, "") };
      }
      if (segments.length >= 2 && segments[0] && segments[1]) {
        const first = segments[0].replace(/^@/, "");
        const second = segments[1];
        if (!["store", "pricing", "docs", "blog", "partners"].includes(first.toLowerCase())) {
          return { kind: "actor", actorId: `${first}~${second}` };
        }
      }
      if (segments.length === 1 && segments[0]) {
        return { kind: "user", username: segments[0].replace(/^@/, "") };
      }
    } catch {
      // Fall through to plain-text parsing
    }
  }

  if (trimmed.includes("/") || trimmed.includes("~")) {
    return { kind: "actor", actorId: normalizeApifyActorId(trimmed.replace(/^@/, "")) };
  }
  return { kind: "user", username: trimmed.replace(/^@/, "") };
}

const SAFE_APIFY_ACTOR_ID = /^[A-Za-z0-9._~-]+$/;

export function normalizeApifyActorId(actorId: string): string {
  const trimmed = actorId.trim();
  if (!trimmed) return "";
  const normalized =
    trimmed.includes("/") && !trimmed.includes("~") ? trimmed.replace("/", "~") : trimmed;
  if (normalized.includes("..") || !SAFE_APIFY_ACTOR_ID.test(normalized)) {
    return "";
  }
  return normalized;
}

function truncateJsonPayload(value: unknown, maxChars = MAX_APIFY_OUTPUT_CHARS): string {
  const raw = JSON.stringify(value);
  if (raw.length <= maxChars) return raw;
  return `${raw.slice(0, maxChars)}\n... [truncated ${raw.length - maxChars} chars; pass a smaller maxItems or filter inside code_mode]`;
}

export async function fetchMyApifyActors(
  apiKey: string,
  options: { limit?: number; fetchFn?: typeof fetch; signal?: AbortSignal } = {},
): Promise<ApifyActorSummary[]> {
  const token = apiKey.trim();
  if (!token) throw new Error("Apify API token is required.");
  const limit = Math.min(Math.max(options.limit ?? 100, 1), 200);
  const fetchFn = options.fetchFn ?? fetch;
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: "application/json",
  };
  const signal = options.signal ?? AbortSignal.timeout(20_000);

  // Fetch /v2/users/me in parallel so we filter /v2/acts?my=true strictly to actors OWNED
  // by this user (excluding third-party Store actors they merely ran in the past).
  const [meRes, actsRes] = await Promise.all([
    fetchFn(`${APIFY_API_BASE}/users/me`, { method: "GET", headers, signal }).catch(() => null),
    fetchFn(`${APIFY_API_BASE}/acts?my=true&limit=${limit}`, { method: "GET", headers, signal }),
  ]);
  if (!actsRes.ok) {
    const body = await actsRes.text().catch(() => "");
    throw new Error(
      `Apify API error (${actsRes.status}): ${body.slice(0, 300) || actsRes.statusText}`,
    );
  }
  let ownerId: string | undefined;
  let ownerUsername: string | undefined;
  if (meRes?.ok) {
    const mePayload = (await meRes.json().catch(() => null)) as {
      data?: { id?: string; username?: string };
    } | null;
    ownerId = mePayload?.data?.id?.trim() || undefined;
    ownerUsername = mePayload?.data?.username?.trim().toLowerCase() || undefined;
  }

  const payload = (await actsRes.json()) as {
    data?: {
      items?: Array<{
        id?: string;
        userId?: string;
        name?: string;
        username?: string;
        title?: string;
        description?: string;
      }>;
    };
  };
  const items = payload.data?.items ?? [];
  return items
    .filter((item): item is typeof item & { id: string; name: string } => {
      if (!item.id || !item.name) return false;
      if (ownerId && item.userId) return item.userId === ownerId;
      if (ownerUsername && item.username) return item.username.toLowerCase() === ownerUsername;
      return true;
    })
    .map((item) => ({
      id: item.id,
      name: item.name,
      ...(item.username ? { username: item.username } : {}),
      fullName: item.username ? `${item.username}/${item.name}` : item.name,
      ...(item.title ? { title: item.title } : {}),
      ...(item.description ? { description: item.description.slice(0, 280) } : {}),
    }));
}

function mapApifyActorItem(item: {
  id?: string;
  name?: string;
  username?: string;
  title?: string;
  description?: string;
}): ApifyActorSummary | null {
  if (!item.id || !item.name) return null;
  return {
    id: item.id,
    name: item.name,
    ...(item.username ? { username: item.username } : {}),
    fullName: item.username ? `${item.username}/${item.name}` : item.name,
    ...(item.title ? { title: item.title } : {}),
    ...(item.description ? { description: item.description.slice(0, 280) } : {}),
  };
}

/**
 * Loads actors either from the authenticated user's own account (`source` omitted),
 * from another user's public Apify profile URL / username, or from a direct actor URL / `username/actor`.
 */
export async function fetchApifyActorsFromSource(
  apiKey: string,
  source?: string,
  options: { limit?: number; fetchFn?: typeof fetch; signal?: AbortSignal } = {},
): Promise<{ actors: ApifyActorSummary[]; target: ParsedApifyTarget }> {
  const target = parseApifyTarget(source);
  if (target.kind === "mine") {
    const actors = await fetchMyApifyActors(apiKey, options);
    return { actors, target };
  }

  const token = apiKey.trim();
  const fetchFn = options.fetchFn ?? fetch;
  const headers: Record<string, string> = { Accept: "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;

  if (target.kind === "actor") {
    const res = await fetchFn(`${APIFY_API_BASE}/acts/${encodeURIComponent(target.actorId)}`, {
      method: "GET",
      headers,
      signal: options.signal ?? AbortSignal.timeout(20_000),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(
        `Apify actor lookup failed (${res.status}): ${body.slice(0, 300) || res.statusText}`,
      );
    }
    const payload = (await res.json()) as {
      data?: {
        id?: string;
        name?: string;
        username?: string;
        title?: string;
        description?: string;
      };
    };
    const mapped = payload.data ? mapApifyActorItem(payload.data) : null;
    return { actors: mapped ? [mapped] : [], target };
  }

  const limit = Math.min(Math.max(options.limit ?? 100, 1), 200);
  const url = new URL(`${APIFY_API_BASE}/store`);
  url.searchParams.set("username", target.username);
  url.searchParams.set("limit", String(limit));
  const res = await fetchFn(url.toString(), {
    method: "GET",
    headers,
    signal: options.signal ?? AbortSignal.timeout(20_000),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(
      `Apify user lookup failed (${res.status}): ${body.slice(0, 300) || res.statusText}`,
    );
  }
  const payload = (await res.json()) as {
    data?: {
      items?: Array<{
        id?: string;
        name?: string;
        username?: string;
        title?: string;
        description?: string;
      }>;
    };
  };
  const actors = (payload.data?.items ?? [])
    .map(mapApifyActorItem)
    .filter((item): item is ApifyActorSummary => item !== null);
  return { actors, target };
}

export async function runApifyTool(
  toolName: string,
  args: Record<string, unknown>,
  apiKey: string,
  options: { signal?: AbortSignal; fetchFn?: typeof fetch } = {},
): Promise<string> {
  const token = apiKey.trim();
  if (!token) {
    return JSON.stringify({
      ok: false,
      error:
        "Apify API token is not configured. Save an Apify API token in Settings -> Service keys.",
    });
  }
  const fetchFn = options.fetchFn ?? fetch;

  if (toolName === APIFY_LIST_ACTORS_TOOL_NAME) {
    const source =
      typeof args.url === "string" && args.url.trim()
        ? args.url.trim()
        : typeof args.username === "string" && args.username.trim()
          ? args.username.trim()
          : "";
    const scope = args.scope === "store" ? "store" : "mine";
    const query = typeof args.query === "string" ? args.query.trim() : "";
    const limit =
      typeof args.limit === "number" ? Math.min(Math.max(Math.trunc(args.limit), 1), 100) : 50;
    try {
      if (source) {
        const { actors, target } = await fetchApifyActorsFromSource(token, source, {
          limit,
          fetchFn,
          signal: options.signal,
        });
        const filtered = query
          ? actors.filter((a) =>
              `${a.fullName} ${a.title ?? ""} ${a.description ?? ""}`
                .toLowerCase()
                .includes(query.toLowerCase()),
            )
          : actors;
        return truncateJsonPayload({
          ok: true,
          scope: target.kind,
          source,
          count: filtered.length,
          actors: filtered,
        });
      }
      if (scope === "mine") {
        const actors = await fetchMyApifyActors(token, { limit, fetchFn, signal: options.signal });
        const filtered = query
          ? actors.filter((a) =>
              `${a.fullName} ${a.title ?? ""} ${a.description ?? ""}`
                .toLowerCase()
                .includes(query.toLowerCase()),
            )
          : actors;
        return truncateJsonPayload({
          ok: true,
          scope: "mine",
          count: filtered.length,
          actors: filtered,
        });
      }
      const url = new URL(`${APIFY_API_BASE}/store`);
      if (query) url.searchParams.set("search", query);
      url.searchParams.set("limit", String(limit));
      const res = await fetchFn(url.toString(), {
        method: "GET",
        headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
        signal: options.signal ?? AbortSignal.timeout(20_000),
      });
      if (!res.ok) {
        const body = await res.text().catch(() => "");
        return JSON.stringify({
          ok: false,
          error: `Apify Store error (${res.status}): ${body.slice(0, 300)}`,
        });
      }
      const payload = (await res.json()) as {
        data?: {
          items?: Array<{
            id?: string;
            name?: string;
            username?: string;
            title?: string;
            description?: string;
          }>;
        };
      };
      const actors = (payload.data?.items ?? []).map((item) => ({
        id: item.id ?? "",
        name: item.name ?? "",
        username: item.username,
        fullName:
          item.username && item.name
            ? `${item.username}/${item.name}`
            : (item.name ?? item.id ?? ""),
        title: item.title,
        description: item.description?.slice(0, 280),
      }));
      return truncateJsonPayload({ ok: true, scope: "store", count: actors.length, actors });
    } catch (error) {
      return JSON.stringify({
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  if (toolName === APIFY_RUN_ACTOR_TOOL_NAME) {
    const rawActorId = typeof args.actorId === "string" ? args.actorId : "";
    const actorId = normalizeApifyActorId(rawActorId);
    if (!actorId) {
      return JSON.stringify({
        ok: false,
        error: "actorId is required (e.g. 'username/actor-name' or actor ID).",
      });
    }
    const input =
      args.input && typeof args.input === "object" && !Array.isArray(args.input) ? args.input : {};
    const maxItems =
      typeof args.maxItems === "number"
        ? Math.min(Math.max(Math.trunc(args.maxItems), 1), 200)
        : 20;
    const timeoutSecs =
      typeof args.timeoutSecs === "number"
        ? Math.min(Math.max(Math.trunc(args.timeoutSecs), 5), 240)
        : 60;
    const memoryMbytes =
      typeof args.memoryMbytes === "number"
        ? Math.min(Math.max(Math.trunc(args.memoryMbytes), 128), 8192)
        : undefined;

    const url = new URL(
      `${APIFY_API_BASE}/acts/${encodeURIComponent(actorId)}/run-sync-get-dataset-items`,
    );
    url.searchParams.set("maxItems", String(maxItems));
    url.searchParams.set("timeout", String(timeoutSecs));
    if (memoryMbytes) url.searchParams.set("memory", String(memoryMbytes));

    try {
      const res = await fetchFn(url.toString(), {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify(input),
        signal: options.signal ?? AbortSignal.timeout((timeoutSecs + 15) * 1000),
      });
      if (!res.ok) {
        const body = await res.text().catch(() => "");
        return JSON.stringify({
          ok: false,
          actorId: rawActorId,
          status: res.status,
          error: body.slice(0, 500) || res.statusText,
        });
      }
      const items = (await res.json()) as unknown;
      const list = Array.isArray(items) ? items : [items];
      return truncateJsonPayload({
        ok: true,
        actorId: rawActorId,
        count: list.length,
        items: list,
      });
    } catch (error) {
      return JSON.stringify({
        ok: false,
        actorId: rawActorId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  if (toolName === APIFY_GET_DATASET_TOOL_NAME) {
    const datasetId = typeof args.datasetId === "string" ? args.datasetId.trim() : "";
    if (!datasetId) {
      return JSON.stringify({ ok: false, error: "datasetId is required." });
    }
    const limit =
      typeof args.limit === "number" ? Math.min(Math.max(Math.trunc(args.limit), 1), 200) : 25;
    const offset = typeof args.offset === "number" ? Math.max(Math.trunc(args.offset), 0) : 0;
    const url = new URL(`${APIFY_API_BASE}/datasets/${encodeURIComponent(datasetId)}/items`);
    url.searchParams.set("limit", String(limit));
    url.searchParams.set("offset", String(offset));
    try {
      const res = await fetchFn(url.toString(), {
        method: "GET",
        headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
        signal: options.signal ?? AbortSignal.timeout(20_000),
      });
      if (!res.ok) {
        const body = await res.text().catch(() => "");
        return JSON.stringify({
          ok: false,
          error: `Apify dataset error (${res.status}): ${body.slice(0, 300)}`,
        });
      }
      const items = (await res.json()) as unknown;
      const list = Array.isArray(items) ? items : [items];
      return truncateJsonPayload({ ok: true, datasetId, count: list.length, items: list });
    } catch (error) {
      return JSON.stringify({
        ok: false,
        datasetId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return JSON.stringify({ ok: false, error: `Unknown Apify tool: ${toolName}` });
}

export function buildApifyTools(savedActors?: readonly ApifyActorSummary[]): ConnectorTool[] {
  const savedHint =
    savedActors && savedActors.length > 0
      ? ` User's loaded actors: ${savedActors
          .slice(0, 12)
          .map((a) => a.fullName)
          .join(", ")}.`
      : "";
  return [
    {
      name: APIFY_LIST_ACTORS_TOOL_NAME,
      description: `List the user's own Apify actors (scope='mine') or search the Apify Store (scope='store') for web search, Reddit, X/Twitter, and scraping actors.${savedHint}`,
      inputSchema: {
        type: "object",
        properties: {
          scope: {
            type: "string",
            enum: ["mine", "store"],
            description: "List 'mine' (user's created actors, default) or search 'store'.",
          },
          url: {
            type: "string",
            description:
              "Optional Apify profile URL or actor URL (e.g. 'https://apify.com/apify' or 'https://apify.com/apify/rag-web-browser') to load another user's public actors.",
          },
          username: {
            type: "string",
            description: "Optional Apify username to list all of that user's public actors.",
          },
          query: { type: "string", description: "Optional search/filter keyword." },
          limit: {
            type: "number",
            description: "Maximum number of actors to return (default 50).",
          },
        },
      },
    },
    {
      name: APIFY_RUN_ACTOR_TOOL_NAME,
      description: `Run any Apify actor synchronously and return its dataset items (works for user's own actors, web search, Reddit search, X search, scrapers, etc.).${savedHint}`,
      inputSchema: {
        type: "object",
        properties: {
          actorId: {
            type: "string",
            description:
              "Actor ID or 'username/actor-name' (e.g. 'apify/rag-web-browser' or one of the user's actors).",
          },
          input: {
            type: "object",
            description: "JSON input object passed to the actor.",
          },
          maxItems: {
            type: "number",
            description: "Maximum dataset items to return (default 20, max 200).",
          },
          timeoutSecs: {
            type: "number",
            description: "Run timeout in seconds (default 60, max 240).",
          },
          memoryMbytes: {
            type: "number",
            description: "Optional memory allocation in MB (e.g. 512, 1024, 2048).",
          },
        },
        required: ["actorId"],
      },
    },
    {
      name: APIFY_GET_DATASET_TOOL_NAME,
      description: "Fetch items from an existing Apify dataset by datasetId.",
      inputSchema: {
        type: "object",
        properties: {
          datasetId: { type: "string", description: "Apify dataset ID." },
          limit: { type: "number", description: "Max items to fetch (default 25)." },
          offset: { type: "number", description: "Pagination offset (default 0)." },
        },
        required: ["datasetId"],
      },
    },
  ];
}
