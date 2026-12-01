import { describe, expect, it } from "vitest";
import {
  APIFY_GET_DATASET_TOOL_NAME,
  APIFY_LIST_ACTORS_TOOL_NAME,
  APIFY_RUN_ACTOR_TOOL_NAME,
  buildApifyTools,
  fetchMyApifyActors,
  normalizeApifyActorId,
  runApifyTool,
} from "./apify-tools.js";

describe("apify-tools", () => {
  it("normalizes username/actor-name to username~actor-name", () => {
    expect(normalizeApifyActorId("apify/rag-web-browser")).toBe("apify~rag-web-browser");
    expect(normalizeApifyActorId("apify~rag-web-browser")).toBe("apify~rag-web-browser");
    expect(normalizeApifyActorId("abc123")).toBe("abc123");
  });

  it("fetches user's own actors via /v2/acts?my=true", async () => {
    const calls: string[] = [];
    const actors = await fetchMyApifyActors("apify_api_test", {
      fetchFn: (async (input: RequestInfo | URL) => {
        calls.push(String(input));
        return new Response(
          JSON.stringify({
            data: {
              items: [
                {
                  id: "act1",
                  name: "x-search",
                  username: "gogibeta",
                  title: "X Search Scraper",
                  description: "Searches X posts",
                },
              ],
            },
          }),
          { status: 200 },
        );
      }) as typeof fetch,
    });
    expect(calls[0]).toContain("/v2/acts?my=true&limit=100");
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
});
