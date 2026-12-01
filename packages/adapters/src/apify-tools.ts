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
export function normalizeApifyActorId(actorId: string): string {
  const trimmed = actorId.trim();
  if (!trimmed) return "";
  if (trimmed.includes("/") && !trimmed.includes("~")) {
    return trimmed.replace("/", "~");
  }
  return trimmed;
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
  const res = await fetchFn(`${APIFY_API_BASE}/acts?my=true&limit=${limit}`, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
    },
    signal: options.signal ?? AbortSignal.timeout(20_000),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`Apify API error (${res.status}): ${body.slice(0, 300) || res.statusText}`);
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
  const items = payload.data?.items ?? [];
  return items
    .filter((item): item is typeof item & { id: string; name: string } =>
      Boolean(item.id && item.name),
    )
    .map((item) => ({
      id: item.id,
      name: item.name,
      ...(item.username ? { username: item.username } : {}),
      fullName: item.username ? `${item.username}/${item.name}` : item.name,
      ...(item.title ? { title: item.title } : {}),
      ...(item.description ? { description: item.description.slice(0, 280) } : {}),
    }));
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
    const scope = args.scope === "store" ? "store" : "mine";
    const query = typeof args.query === "string" ? args.query.trim() : "";
    const limit =
      typeof args.limit === "number" ? Math.min(Math.max(Math.trunc(args.limit), 1), 100) : 50;
    try {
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
