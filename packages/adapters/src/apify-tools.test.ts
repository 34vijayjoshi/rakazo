import { describe, expect, it } from "vitest";
import {
  APIFY_GET_DATASET_TOOL_NAME,
  APIFY_LIST_ACTORS_TOOL_NAME,
  APIFY_RUN_ACTOR_TOOL_NAME,
  buildApifyTools,
  fetchApifyActorsFromSource,
  fetchMyApifyActors,
  normalizeApifyActorId,
  parseApifyTarget,
  runApifyTool,
} from "./apify-tools.js";

describe("apify-tools", () => {
  it("normalizes username/actor-name to username~actor-name", () => {
    expect(normalizeApifyActorId("apify/rag-web-browser")).toBe("apify~rag-web-browser");
    expect(normalizeApifyActorId("apify~rag-web-browser")).toBe("apify~rag-web-browser");
    expect(normalizeApifyActorId("abc123")).toBe("abc123");
  });

  it("parses Apify profile URLs, actor URLs, console URLs, and usernames", () => {
    expect(parseApifyTarget("")).toEqual({ kind: "mine" });
    expect(parseApifyTarget("https://apify.com/apify")).toEqual({
      kind: "user",
      username: "apify",
    });
    expect(parseApifyTarget("@clockworks")).toEqual({ kind: "user", username: "clockworks" });
    expect(parseApifyTarget("https://apify.com/apify/rag-web-browser")).toEqual({
      kind: "actor",
      actorId: "apify~rag-web-browser",
    });
    expect(parseApifyTarget("https://console.apify.com/actors/3ox4R101TgZz67sLr")).toEqual({
      kind: "actor",
      actorId: "3ox4R101TgZz67sLr",
    });
  });

  it("fetches only user-owned actors via /v2/users/me + /v2/acts?my=true (excluding third-party ran actors)", async () => {
    const calls: string[] = [];
    const actors = await fetchMyApifyActors("apify_api_test", {
      fetchFn: (async (input: RequestInfo | URL) => {
        const url = String(input);
        calls.push(url);
        if (url.endsWith("/v2/users/me")) {
          return new Response(JSON.stringify({ data: { id: "user-gogi", username: "gogibeta" } }), {
            status: 200,
          });
        }
        return new Response(
          JSON.stringify({
            data: {
              items: [
                {
                  id: "act1",
                  userId: "user-gogi",
                  name: "x-search",
                  username: "gogibeta",
                  title: "X Search Scraper",
                  description: "Searches X posts",
                },
                {
                  id: "act-3p",
                  userId: "user-apify",
                  name: "instagram-scraper",
                  username: "apify",
                  title: "Instagram Scraper",
                  description: "Third-party actor run earlier",
                },
              ],
            },
          }),
          { status: 200 },
        );
      }) as typeof fetch,
    });
    expect(calls.some((u) => u.includes("/v2/users/me"))).toBe(true);
    expect(calls.some((u) => u.includes("/v2/acts?my=true&limit=100"))).toBe(true);
    expect(actors).toEqual([
      {
        id: "act1",
        name: "x-search",
        username: "gogibeta",
        fullName: "gogibeta/x-search",
        title: "X Search Scraper",
        description: "Searches X posts",
      },
    ]);
  });

  it("fetches another user's public actors from a profile URL", async () => {
    let url = "";
    const res = await fetchApifyActorsFromSource("apify_token", "https://apify.com/compass", {
      fetchFn: (async (input: RequestInfo | URL) => {
        url = String(input);
        return new Response(
          JSON.stringify({
            data: {
              items: [
                {
                  id: "a9",
                  name: "crawler-google-places",
                  username: "compass",
                  title: "Google Maps Scraper",
                },
              ],
            },
          }),
          { status: 200 },
        );
      }) as typeof fetch,
    });
    expect(url).toContain("/v2/store?username=compass");
    expect(res.actors[0]?.fullName).toBe("compass/crawler-google-places");
  });

  it("runs an actor synchronously and returns structured items", async () => {
    let calledUrl = "";
    const out = await runApifyTool(
      APIFY_RUN_ACTOR_TOOL_NAME,
      { actorId: "gogibeta/reddit-search", input: { query: "rakazo" }, maxItems: 5 },
      "apify_api_test",
      {
        fetchFn: (async (input: RequestInfo | URL) => {
          calledUrl = String(input);
          return new Response(JSON.stringify([{ title: "Post 1", score: 42 }]), { status: 201 });
        }) as typeof fetch,
      },
    );
    expect(calledUrl).toContain("/v2/acts/gogibeta~reddit-search/run-sync-get-dataset-items");
    expect(calledUrl).toContain("maxItems=5");
    expect(JSON.parse(out)).toMatchObject({
      ok: true,
      count: 1,
      items: [{ title: "Post 1", score: 42 }],
    });
  });

  it("builds all 3 Apify tools with saved actor hints", () => {
    const tools = buildApifyTools([
      { id: "1", name: "reddit-search", username: "me", fullName: "me/reddit-search" },
    ]);
    expect(tools.map((t) => t.name)).toEqual([
      APIFY_LIST_ACTORS_TOOL_NAME,
      APIFY_RUN_ACTOR_TOOL_NAME,
      APIFY_GET_DATASET_TOOL_NAME,
    ]);
    expect(tools[1]?.description).toContain("me/reddit-search");
  });

  it("rejects path traversal and injection characters in actor IDs", () => {
    expect(normalizeApifyActorId("../../users/me")).toBe("");
    expect(normalizeApifyActorId("owner/actor?token=abc")).toBe("");
    expect(normalizeApifyActorId("agentxpro/web-search-api")).toBe("agentxpro~web-search-api");
  });
});
