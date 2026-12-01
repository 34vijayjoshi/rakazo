import type {
  AdapterContext,
  DecisionProvider,
  DecisionRequest,
  DecisionResult,
} from "@rakazo/adapter-kit";
import type { DecisionEngineConfig } from "@rakazo/contracts";
import { DEFAULT_JEV_MODEL, naceApiKey, typesafeApiKey } from "./auto-review.js";
import { DEFAULT_DREX_MODEL } from "./decision-models.js";
import { HttpDecisionProvider } from "./http-decisions.js";

/** A decision provider plus the model the deployment pinned for bot-facing calls. */
export type ConfiguredDecision = {
  provider: DecisionProvider;
  model: string;
};

/** Decision-service keys & optional mode/endpoint overrides saved in Settings. */
export interface StoredDecisionKeys {
  naceApiKey?: string;
  typesafeApiKey?: string;
  decisionEngine?: Partial<DecisionEngineConfig>;
}

/**
 * Combined JEV + DREX provider (`mode: "jev_drex"`).
 * Uses JEV for ultra-fast single-pass text decisions and DREX for large-context (>32k chars)
 * decisions, automatically failing over to the other engine if either call fails.
 */
export class CombinedDecisionProvider implements DecisionProvider {
  constructor(
    private readonly jev: ConfiguredDecision,
    private readonly drex: ConfiguredDecision,
  ) {}

  async decide(request: DecisionRequest, context: AdapterContext): Promise<DecisionResult> {
    const stateLen = JSON.stringify(request.state ?? "").length;
    const preferDrex = stateLen > 32_000;
    const first = preferDrex ? this.drex : this.jev;
    const second = preferDrex ? this.jev : this.drex;
    try {
      return await first.provider.decide({ ...request, model: first.model }, context);
    } catch {
      return await second.provider.decide({ ...request, model: second.model }, context);
    }
  }
}

/**
 * The deployment's decision endpoint for `decide`, browser action control, and admission
 * context pruning. Respects `decisionEngine.mode` (`off` | `jev` | `drex` | `jev_drex`).
 * When `decisionEngine.mode` is explicitly `"off"`, returns `undefined` unless overridden
 * by direct environment variables with no saved mode.
 */
export function createConfiguredDecision(
  env: NodeJS.ProcessEnv = process.env,
  stored: StoredDecisionKeys = {},
): ConfiguredDecision | undefined {
  const cfg = stored.decisionEngine;
  const mode = cfg?.mode;
  const nace = naceApiKey(env) ?? savedKey(stored.naceApiKey);
  const typesafe = typesafeApiKey(env) ?? savedKey(stored.typesafeApiKey);
  const drexModel = savedKey(cfg?.drexModel) ?? DEFAULT_DREX_MODEL;
  const jevModel = savedKey(cfg?.jevModel) ?? DEFAULT_JEV_MODEL;
  const drexBaseUrl = savedKey(cfg?.drexBaseUrl);
  const jevBaseUrl = savedKey(cfg?.jevBaseUrl);

  if (mode === "off") return undefined;

  if (mode === "jev") {
    if (!typesafe) return undefined;
    return {
      provider: new HttpDecisionProvider("typesafe", { apiKey: typesafe, baseUrl: jevBaseUrl }),
      model: jevModel,
    };
  }

  if (mode === "drex") {
    if (!nace) return undefined;
    return {
      provider: new HttpDecisionProvider("nace", { apiKey: nace, baseUrl: drexBaseUrl }),
      model: drexModel,
    };
  }

  if (mode === "jev_drex") {
    const jevConfigured = typesafe
      ? {
          provider: new HttpDecisionProvider("typesafe", { apiKey: typesafe, baseUrl: jevBaseUrl }),
          model: jevModel,
        }
      : undefined;
    const drexConfigured = nace
      ? {
          provider: new HttpDecisionProvider("nace", { apiKey: nace, baseUrl: drexBaseUrl }),
          model: drexModel,
        }
      : undefined;
    if (jevConfigured && drexConfigured) {
      return {
        provider: new CombinedDecisionProvider(jevConfigured, drexConfigured),
        model: jevConfigured.model,
      };
    }
    return drexConfigured ?? jevConfigured;
  }

  // Legacy/env-only default when no explicit mode was saved: preserve existing precedence.
  if (nace) {
    return {
      provider: new HttpDecisionProvider("nace", { apiKey: nace, baseUrl: drexBaseUrl }),
      model: drexModel,
    };
  }
  if (typesafe) {
    return {
      provider: new HttpDecisionProvider("typesafe", { apiKey: typesafe, baseUrl: jevBaseUrl }),
      model: jevModel,
    };
  }
  return undefined;
}

function savedKey(value: string | undefined): string | undefined {
  return value?.trim() || undefined;
}
