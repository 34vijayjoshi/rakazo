import type { AdapterContext, DecisionProvider } from "@rakazo/adapter-kit";
import { describe, expect, it, vi } from "vitest";
import { pruneToolOutputAtAdmission } from "./admission-context-pruner.js";
import { CombinedDecisionProvider, createConfiguredDecision } from "./configured-decision.js";
import { selectBrowserActionWithDecision } from "./decision-browser.js";
import {
  decisionModelsUrl,
  decisionSystemOneUrl,
  fetchDecisionProviderModels,
  normalizeDecisionBaseUrl,
} from "./http-decisions.js";

const ctx: AdapterContext = {
  operationId: "op-1",
  spaceId: "space-1",
  userId: "user-1",
  traceId: "trace-1",
  signal: new AbortController().signal,
};

describe("JEV / DREX URL normalization & model discovery", () => {
  it("normalizes custom base URLs with or without /v1 or /v1/systemone", () => {
    expect(normalizeDecisionBaseUrl("typesafe", "https://100milionseek.top")).toBe(
      "https://100milionseek.top",
    );
    expect(decisionSystemOneUrl("typesafe", "https://100milionseek.top/v1/")).toBe(
      "https://100milionseek.top/v1/systemone",
    );
    expect(decisionModelsUrl("nace", "https://console.nace.ai/v1/systemone")).toBe(
      "https://console.nace.ai/v1/models",
    );
  });

  it("parses Nace { models: [{ name }] } and falls back cleanly on 404", async () => {
    const naceRes = await fetchDecisionProviderModels({
      provider: "drex",
      baseUrl: "https://console.nace.ai",
      apiKey: "nace_sk_test",
      fetch: async () =>
        new Response(
          JSON.stringify({
            models: [
              { name: "drex-max-v1.2", description: "Multimodal 262k" },
              { name: "drex-max-finance", description: "Finance tuned" },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
    });
    expect(naceRes.source).toBe("live");
    expect(naceRes.models.map((m) => m.id)).toEqual(["drex-max-v1.2", "drex-max-finance"]);

    const fallbackRes = await fetchDecisionProviderModels({
      provider: "jev",
      baseUrl: "https://100milionseek.top",
      apiKey: "hms-test",
      fetch: async () => new Response("Not Found", { status: 404 }),
    });
    expect(fallbackRes.source).toBe("fallback");
    expect(fallbackRes.models.some((m) => m.id === "jev-1.13-free")).toBe(true);
  });
});

describe("createConfiguredDecision modes (off | jev | drex | jev_drex)", () => {
  it("respects mode=off, mode=jev, mode=drex, and mode=jev_drex with failover", async () => {
    expect(
      createConfiguredDecision(
        {},
        {
          typesafeApiKey: "hms-test",
          naceApiKey: "nace-test",
          decisionEngine: { mode: "off" },
        },
      ),
    ).toBeUndefined();

    const jevOnly = createConfiguredDecision(
      {},
      {
        typesafeApiKey: "hms-test",
        decisionEngine: {
          mode: "jev",
          jevBaseUrl: "https://100milionseek.top",
          jevModel: "jev-1.13-free",
        },
      },
    );
    expect(jevOnly?.model).toBe("jev-1.13-free");

    const combo = createConfiguredDecision(
      {},
      {
        typesafeApiKey: "hms-test",
        naceApiKey: "nace-test",
        decisionEngine: {
          mode: "jev_drex",
          jevModel: "jev-1.13-free",
          drexModel: "drex-max-v1.2",
        },
      },
    );
    expect(combo?.provider).toBeInstanceOf(CombinedDecisionProvider);

    const jevFail: DecisionProvider = {
      decide: vi.fn(async () => {
        throw new Error("jev busy");
      }),
    };
    const drexOk: DecisionProvider = {
      decide: vi.fn(async (req) => ({
        model: req.model,
        answers: { q: { type: "choice" as const, choice: "allow", confidence: 0.9 } },
      })),
    };
    const combined = new CombinedDecisionProvider(
      { provider: jevFail, model: "jev-1.13-free" },
      { provider: drexOk, model: "drex-max-v1.2" },
    );
    const out = await combined.decide(
      {
        model: "jev-1.13-free",
        state: { text: "short state" },
        questions: {
          q: {
            type: "choice" as const,
            instructions: "ok?",
            criteria: { allow: "yes", deny: "no" },
          },
        },
      },
      ctx,
    );
    expect(jevFail.decide).toHaveBeenCalledOnce();
    expect(drexOk.decide).toHaveBeenCalledOnce();
    expect(out.model).toBe("drex-max-v1.2");
  });
});

describe("selectBrowserActionWithDecision & pruneToolOutputAtAdmission", () => {
  it("selects browser operation and target ref in one speculative fan-out call", async () => {
    const decision: DecisionProvider = {
      decide: vi.fn(async () => ({
        model: "jev-1.13-free",
        answers: {
          operation: { type: "choice" as const, choice: "CLICK", confidence: 0.94 },
          target: { type: "choice" as const, choice: "e2", confidence: 0.91 },
        },
      })),
    };
    const action = await selectBrowserActionWithDecision(
      decision,
      "jev-1.13-free",
      {
        goal: "Open pricing",
        url: "https://example.com",
        snapshot: '- link "Docs" [e1]\n- link "Pricing" [e2]\n- button "Sign in" [e3]',
      },
      ctx,
    );
    expect(action).toEqual({
      operation: "CLICK",
      operationConfidence: 0.94,
      targetRef: "e2",
      targetConfidence: 0.91,
    });
  });

  it("prunes oversized tool output at admission with lossless chunk pointers", async () => {
    const big = Array.from({ length: 12 }, (_, i) => `SECTION_${i}: ${"x".repeat(1500)}`).join(
      "\n",
    );
    const decision: DecisionProvider = {
      decide: vi.fn(async (req) => {
        const answers: Record<string, { type: "choice"; choice: string; confidence: number }> = {};
        for (const key of Object.keys(req.questions)) {
          answers[key] = {
            type: "choice" as const,
            choice: key === "c2" ? "keep" : "drop",
            confidence: 0.9,
          };
        }
        return { model: "drex-max-v1.2", answers };
      }),
    };
    const pruned = await pruneToolOutputAtAdmission(big, {
      goal: "Find SECTION_2",
      thresholdChars: 4_000,
      maxChars: 5_000,
      decision,
      model: "drex-max-v1.2",
      context: ctx,
    });
    expect(pruned.pruned).toBe(true);
    expect(pruned.strategy).toBe("decision");
    expect(pruned.text).toContain("SECTION_0");
    expect(pruned.text).toContain("SECTION_2");
    expect(pruned.text).toContain("[pruned chunk ");
    expect(pruned.retainedChars).toBeLessThan(big.length);
  });
});
