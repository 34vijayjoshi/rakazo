import { randomUUID } from "node:crypto";
import type {
  AdapterContext,
  AgentUsage,
  DecisionProvider,
  DecisionProviderOptions,
  DecisionRequest,
  DecisionResult,
} from "@rakazo/adapter-kit";
import { DecisionProviderError } from "@rakazo/adapter-kit";
import { z } from "zod";
import { estimateTextTokens, lowTextTokens } from "./context-selection.js";
import { decisionModel } from "./decision-models.js";
import { readBodyCapped } from "./web-ssrf.js";

const answerSchema = z.object({
  type: z.literal("choice"),
  choice: z.string(),
  confidence: z.number().min(0).max(1).optional(),
});
const responseSchema = z.object({
  id: z.string().optional(),
  model: z.string().optional(),
  answers: z.record(z.string(), z.unknown()),
  usage: z
    .object({
      input_tokens: z.number().int().nonnegative().optional(),
      output_tokens: z.number().int().nonnegative().optional(),
      cost: z.number().nonnegative().optional(),
    })
    .optional(),
});

/** Implementations of the same decision protocol; endpoint and auth never come from model output. */
const DEFAULT_SYSTEMONE_BASE_URLS = {
  openrouter: "https://openrouter.ai",
  nace: "https://console.nace.ai",
  typesafe: "https://api.typesafe.ai",
} as const;

/**
 * Normalizes a user-supplied JEV or DREX base URL (e.g. `https://100milionseek.top`,
 * `https://100milionseek.top/v1`, or `https://console.nace.ai/v1/systemone`) to its
 * clean origin/root without trailing `/v1` or `/v1/systemone`.
 */
export function normalizeDecisionBaseUrl(
  provider: "openrouter" | "typesafe" | "nace",
  baseUrl?: string,
): string {
  const raw = baseUrl?.trim();
  if (!raw) return DEFAULT_SYSTEMONE_BASE_URLS[provider];
  return raw
    .replace(/\/+$/, "")
    .replace(/\/v1\/systemone$/i, "")
    .replace(/\/v1\/models$/i, "")
    .replace(/\/v1$/i, "");
}

export function decisionSystemOneUrl(
  provider: "openrouter" | "typesafe" | "nace",
  baseUrl?: string,
): string {
  if (provider === "openrouter" && !baseUrl?.trim()) {
    return "https://openrouter.ai/api/alpha/decisions";
  }
  return `${normalizeDecisionBaseUrl(provider, baseUrl)}/v1/systemone`;
}

export function decisionModelsUrl(provider: "typesafe" | "nace", baseUrl?: string): string {
  return `${normalizeDecisionBaseUrl(provider, baseUrl)}/v1/models`;
}

const FALLBACK_DECISION_MODELS = {
  jev: [
    { id: "jev-latest", label: "Jev Latest (auto)" },
    { id: "jev-1.14.0", label: "Jev 1.14.0" },
    { id: "jev-1.13-free", label: "Jev 1.13 Free (100milionseek)" },
    { id: "jev-1.13.0", label: "Jev 1.13.0" },
  ],
  drex: [
    { id: "drex-latest", label: "Drex Latest (drex-max-v1.2)" },
    { id: "drex-max-v1.2", label: "Drex Max v1.2 (262K multimodal)" },
    { id: "drex-max-finance", label: "Drex Max Finance (262K)" },
  ],
} as const;

/**
 * Fetches available models from a JEV or DREX endpoint (`GET <baseUrl>/v1/models`).
 * Supports OpenAI/TypeSafe `{ data: [{ id }] }`, Nace `{ models: [{ name, description }] }`,
 * and plain arrays. Falls back cleanly with known defaults if a custom gateway does not
 * expose `/v1/models`.
 */
export async function fetchDecisionProviderModels(options: {
  provider: "jev" | "drex";
  baseUrl?: string;
  apiKey?: string;
  fetch?: typeof globalThis.fetch;
  signal?: AbortSignal;
}): Promise<{
  models: Array<{ id: string; label?: string }>;
  source: "live" | "fallback";
  note?: string;
}> {
  const mappedProvider = options.provider === "drex" ? "nace" : "typesafe";
  const url = decisionModelsUrl(mappedProvider, options.baseUrl);
  const fetchFn = options.fetch ?? fetch;
  try {
    const headers: Record<string, string> = { Accept: "application/json" };
    if (options.apiKey?.trim()) {
      headers.Authorization = `Bearer ${options.apiKey.trim()}`;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12_000);
    const onAbort = () => controller.abort();
    options.signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const response = await fetchFn(url, {
        method: "GET",
        headers,
        signal: controller.signal,
      });
      if (!response.ok) {
        return {
          models: [...FALLBACK_DECISION_MODELS[options.provider]],
          source: "fallback",
          note: `Endpoint returned HTTP ${response.status} on /v1/models; showing known defaults (you can also type any model ID).`,
        };
      }
      const body = (await response.json()) as unknown;
      const entries: unknown[] = Array.isArray(body)
        ? body
        : body && typeof body === "object"
          ? Array.isArray((body as Record<string, unknown>).data)
            ? ((body as Record<string, unknown>).data as unknown[])
            : Array.isArray((body as Record<string, unknown>).models)
              ? ((body as Record<string, unknown>).models as unknown[])
              : []
          : [];
      const hasEndpointTag = entries.some(
        (item) =>
          item &&
          typeof item === "object" &&
          typeof (item as Record<string, unknown>).endpoint === "string",
      );
      const filteredEntries =
        options.provider === "jev" && hasEndpointTag
          ? entries.filter(
              (item) =>
                item &&
                typeof item === "object" &&
                (item as Record<string, unknown>).endpoint === "/v1/systemone",
            )
          : entries;
      const parsed: Array<{ id: string; label?: string }> = [];
      const seen = new Set<string>();
      for (const item of filteredEntries) {
        if (!item || typeof item !== "object") continue;
        const rec = item as Record<string, unknown>;
        const rawId =
          typeof rec.id === "string"
            ? rec.id.trim()
            : typeof rec.name === "string"
              ? rec.name.trim()
              : "";
        if (!rawId || seen.has(rawId)) continue;
        seen.add(rawId);
        const desc = typeof rec.description === "string" ? rec.description.trim() : "";
        parsed.push(desc ? { id: rawId, label: `${rawId} — ${desc.slice(0, 80)}` } : { id: rawId });
      }
      if (parsed.length > 0) {
        return { models: parsed, source: "live" };
      }
      return {
        models: [...FALLBACK_DECISION_MODELS[options.provider]],
        source: "fallback",
        note: "No models returned by /v1/models; showing known defaults.",
      };
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
    }
  } catch (error) {
    return {
      models: [...FALLBACK_DECISION_MODELS[options.provider]],
      source: "fallback",
      note: `Could not reach ${url} (${error instanceof Error ? error.message : String(error)}); showing known defaults.`,
    };
  }
}

export class HttpDecisionProvider implements DecisionProvider {
  constructor(
    private readonly provider: "openrouter" | "typesafe" | "nace",
    private readonly options: DecisionProviderOptions,
  ) {
    if (!options.apiKey.trim()) throw new DecisionProviderError("authentication");
  }

  async decide(request: DecisionRequest, context: AdapterContext): Promise<DecisionResult> {
    context.signal.throwIfAborted();
    const body = JSON.stringify(request);
    const callId = randomUUID();
    const pricing = decisionModel(this.provider, request.model);
    // Byte count plus a generous protocol allowance bounds tokenizer expansion.
    const inputTokensEstimate = Buffer.byteLength(body, "utf8") + 4096;
    const reservation = await this.options.callObserver?.beforeCall({
      callId,
      runId: context.runId,
      provider: this.provider,
      modelId: request.model,
      operationKind: "setup",
      inputTokensEstimate,
      maxOutputTokens: 0,
      maxCostUsd: pricing
        ? (inputTokensEstimate * pricing.inputUsdPerMillion) / 1_000_000
        : undefined,
    });
    let usage: AgentUsage | null = null;
    const pricingSnapshot = pricing ? { input: pricing.inputUsdPerMillion } : null;
    // Deliberately low, for a sent request whose usage never arrives.
    const countedTokens = {
      inputTokens: lowTextTokens(body),
      outputTokens: 0,
    };
    let sent = false;
    try {
      sent = true;
      const endpoint = decisionSystemOneUrl(this.provider, this.options.baseUrl);
      const doFetch = () =>
        (this.options.fetch ?? fetch)(endpoint, {
          method: "POST",
          redirect: "error",
          signal: context.signal,
          headers: {
            Authorization: `Bearer ${this.options.apiKey}`,
            Accept: "application/json",
            "Content-Type": "application/json",
          },
          body,
        });
      let response = await doFetch().catch((error: unknown) => {
        // A connection failure the caller did not cause never reached the provider.
        if (!context.signal.aborted) sent = false;
        throw error;
      });
      if (
        (response.status === 429 || response.status === 503 || response.status === 529) &&
        !context.signal.aborted
      ) {
        void response.body?.cancel().catch(() => undefined);
        await new Promise((resolve) => setTimeout(resolve, 1_000));
        if (!context.signal.aborted) {
          response = await doFetch().catch((error: unknown) => {
            if (!context.signal.aborted) sent = false;
            throw error;
          });
        }
      }
      if (!response.ok) {
        if (response.status >= 400 && response.status < 500)
          usage = { inputTokens: 0, outputTokens: 0, costUsd: 0, usageSource: "provider-rejected" };
        void response.body?.cancel().catch(() => undefined);
        throw new DecisionProviderError(
          response.status === 401 || response.status === 403
            ? "authentication"
            : response.status === 422
              ? "invalid"
              : response.status === 429 || response.status === 529
                ? "busy"
                : "unavailable",
        );
      }
      const parsed = responseSchema.parse(
        JSON.parse(
          new TextDecoder().decode(await readBodyCapped(response, 64_000, context.signal)),
        ),
      );
      if (parsed.id && reservation)
        await this.options.callObserver?.onRequestId?.(reservation, parsed.id);
      usage = {
        inputTokens: parsed.usage?.input_tokens ?? null,
        outputTokens: parsed.usage?.output_tokens ?? null,
        costUsd: parsed.usage?.cost ?? null,
        costSource: parsed.usage?.cost === undefined ? null : "provider-reported",
        pricingSnapshot,
        ...(parsed.usage?.cost === undefined ? { countedTokens } : {}),
        providerRequestId: parsed.id ?? null,
        usageSource: "response",
        operationKind: "setup",
      };
      const answers: DecisionResult["answers"] = {};
      for (const [id, question] of Object.entries(request.questions)) {
        const answer = answerSchema.safeParse(parsed.answers[id]);
        if (!answer.success || !Object.hasOwn(question.criteria, answer.data.choice))
          throw new DecisionProviderError("invalid_response");
        answers[id] = answer.data;
      }
      return { model: parsed.model ?? request.model, answers, usage };
    } catch (error) {
      if (error instanceof DecisionProviderError) throw error;
      // Transport and validation errors can contain credentials or supplied state.
      throw new DecisionProviderError("unavailable");
    } finally {
      try {
        if (usage)
          await this.options.onUsage?.({
            type: "usage",
            ...usage,
            provider: this.provider,
            model: request.model,
            callId,
          });
      } finally {
        if (reservation)
          await this.options.callObserver?.afterCall(
            reservation,
            usage ??
              (sent
                ? {
                    inputTokens: null,
                    outputTokens: null,
                    costUsd: null,
                    operationKind: "setup",
                    pricingSnapshot,
                    countedTokens: context.signal.aborted
                      ? {
                          ...countedTokens,
                          ifStopped: { inputTokens: estimateTextTokens(body), outputTokens: 0 },
                        }
                      : countedTokens,
                  }
                : null),
          );
      }
    }
  }
}
