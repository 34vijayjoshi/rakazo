import type { AssistantMessage, Model } from "@earendil-works/pi-ai";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import type { AgentRunRequest, AgentRuntimeEvent } from "@rakazo/adapter-kit";
import { ModelAccountError } from "@rakazo/adapter-kit";
import type * as Core from "@rakazo/core";
import { parseModelFallbackFailure } from "@rakazo/core";
import { beforeEach, describe, expect, it, vi } from "vitest";

const providerState = vi.hoisted(() => ({
  models: new Map<string, Model<"openai-completions">>(),
  stream: vi.fn(),
  delay: vi.fn<(delayMs: number, signal?: AbortSignal) => Promise<void>>(async () => undefined),
}));

vi.mock("@rakazo/core", async (importOriginal) => ({
  ...(await importOriginal<typeof Core>()),
  abortableDelay: providerState.delay,
}));

vi.mock("@earendil-works/pi-ai/providers/all", () => ({
  builtinModels: () => ({
    getModel: (provider: string, id: string) => providerState.models.get(`${provider}/${id}`),
    streamSimple: (...args: unknown[]) => providerState.stream(...args),
  }),
}));

vi.mock("./pi-local-provider.js", () => ({ registerLocalProvider: (models: unknown) => models }));
vi.mock("./pi-openai-compatible-provider.js", () => ({
  OPENAI_COMPATIBLE_PROVIDER_ID: "openai-compatible",
  registerOpenAiCompatibleCatalog: (models: unknown) => models,
  registerOpenAiCompatibleRuntime: (models: unknown) => models,
}));

import { PiAgentRuntime } from "./pi-runtime.js";

const LIVE_402_BILLING_ERROR =
  '402: {"message":"billing error","type":"billing_error","param":null,"code":"insufficient_credits"}';

function makeModel(provider: string, id: string): Model<"openai-completions"> {
  return {
    provider,
    id,
    name: id,
    api: "openai-completions",
    baseUrl: "https://models.invalid/v1",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 4_096,
  };
}

const primaryModel = makeModel("openrouter", "deepseek-v4.1-flash-free");
const backupModel1 = makeModel("openai", "gpt-4o-mini");
const backupModel2 = makeModel("anthropic", "claude-3-5-haiku-latest");

function makeMessage(
  target: Model<"openai-completions">,
  content: AssistantMessage["content"],
  stopReason: AssistantMessage["stopReason"],
  errorMessage?: string,
): AssistantMessage {
  return {
    role: "assistant",
    content,
    api: target.api,
    provider: target.provider,
    model: target.id,
    usage: {
      input: 4,
      output: 2,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 6,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason,
    ...(errorMessage ? { errorMessage } : {}),
    timestamp: Date.now(),
  };
}

function streamError(target: Model<"openai-completions">, errorMessage: string) {
  const s = new AssistantMessageEventStream();
  const msg = makeMessage(target, [], "error", errorMessage);
  queueMicrotask(() => {
    s.push({ type: "start", partial: makeMessage(target, [], "stop") });
    s.push({ type: "error", reason: "error", error: msg });
  });
  return s;
}

function streamReply(target: Model<"openai-completions">, text: string) {
  const s = new AssistantMessageEventStream();
  const msg = makeMessage(target, [{ type: "text", text }], "stop");
  queueMicrotask(() => {
    s.push({ type: "start", partial: msg });
    s.push({ type: "text_start", contentIndex: 0, partial: msg });
    s.push({ type: "text_delta", contentIndex: 0, delta: text, partial: msg });
    s.push({ type: "text_end", contentIndex: 0, content: text, partial: msg });
    s.push({ type: "done", reason: "stop", message: msg });
  });
  return s;
}

function makeRequest(fallbackModels: AgentRunRequest["fallbackModels"]): AgentRunRequest {
  return {
    runId: "run-r4-failover",
    threadId: "thread-r4-failover",
    botId: "bot-chief",
    prompt: "What is my test colour? Answer only from your saved memory, not from guesses.",
    instructions: "You are Chief.",
    history: [],
    tools: [],
    model: {
      provider: primaryModel.provider,
      id: primaryModel.id,
      apiKey: "primary-key",
      connectionId: "cred-primary",
    },
    fallbackModels,
    resolveFallbackModel: async (provider, id, connectionId) => ({
      provider,
      id,
      apiKey: `key-for-${provider}`,
      ...(connectionId ? { connectionId } : {}),
    }),
    executeTool: async () => ({ output: "ok", ok: true }),
  };
}

describe("PiAgentRuntime 402 billing_error / insufficient_credits failover (OPEN R4-2)", () => {
  beforeEach(() => {
    providerState.models.clear();
    providerState.models.set(`${primaryModel.provider}/${primaryModel.id}`, primaryModel);
    providerState.models.set(`${backupModel1.provider}/${backupModel1.id}`, backupModel1);
    providerState.models.set(`${backupModel2.provider}/${backupModel2.id}`, backupModel2);
    providerState.stream.mockReset();
    providerState.delay.mockClear();
  });

  it("automatically switches to a fallback connection and completes on the exact 402 billing_error shape", async () => {
    const calledModels: string[] = [];

    providerState.stream.mockImplementation((model: Model<"openai-completions">) => {
      calledModels.push(`${model.provider}/${model.id}`);
      if (model.provider === "openrouter") {
        return streamError(model, LIVE_402_BILLING_ERROR);
      }
      return streamReply(model, "Your test colour is teal.");
    });

    const runtime = new PiAgentRuntime();
    const events: AgentRuntimeEvent[] = [];
    for await (const event of runtime.run(
      makeRequest([
        {
          provider: backupModel1.provider,
          id: backupModel1.id,
          connectionId: "cred-backup-1",
        },
      ]),
    )) {
      events.push(event);
    }

    expect(calledModels).toEqual(["openrouter/deepseek-v4.1-flash-free", "openai/gpt-4o-mini"]);
    const done = events.find((e) => e.type === "done");
    expect(done).toEqual({ type: "done", text: "Your test colour is teal." });
  });

  it("reports both the primary failure and every fallback tried when all connections return 402", async () => {
    const calledModels: string[] = [];

    providerState.stream.mockImplementation((model: Model<"openai-completions">) => {
      calledModels.push(`${model.provider}/${model.id}`);
      return streamError(model, LIVE_402_BILLING_ERROR);
    });

    const runtime = new PiAgentRuntime();
    let caught: unknown;
    try {
      for await (const _event of runtime.run(
        makeRequest([
          {
            provider: backupModel1.provider,
            id: backupModel1.id,
            connectionId: "cred-backup-1",
          },
          {
            provider: backupModel2.provider,
            id: backupModel2.id,
            connectionId: "cred-backup-2",
          },
        ]),
      )) {
        // drain
      }
    } catch (error) {
      caught = error;
    }

    expect(calledModels).toEqual([
      "openrouter/deepseek-v4.1-flash-free",
      "openai/gpt-4o-mini",
      "anthropic/claude-3-5-haiku-latest",
    ]);
    expect(caught).toBeInstanceOf(ModelAccountError);
    const parsed = parseModelFallbackFailure((caught as Error).message);
    expect(parsed).toBeDefined();
    expect(parsed?.primaryError).toContain("insufficient_credits");
    expect(parsed?.backups.map((b) => `${b.provider}/${b.modelId}`)).toEqual([
      "openai/gpt-4o-mini",
      "anthropic/claude-3-5-haiku-latest",
    ]);
  });

  it("automatically fails over when the primary provider returns 404 model_not_found", async () => {
    const calledModels: string[] = [];
    const LIVE_404_MODEL_NOT_FOUND =
      'openai-compatible API error (404): {"message":"Model \\"gpt-6-astra\\" is not supported by any configured account in this group","type":"model_not_found"}';

    providerState.stream.mockImplementation((model: Model<"openai-completions">) => {
      calledModels.push(`${model.provider}/${model.id}`);
      if (model.provider === "openrouter") {
        return streamError(model, LIVE_404_MODEL_NOT_FOUND);
      }
      return streamReply(model, "Hello from fallback model.");
    });

    const runtime = new PiAgentRuntime();
    const events: AgentRuntimeEvent[] = [];
    for await (const event of runtime.run(
      makeRequest([
        {
          provider: backupModel1.provider,
          id: backupModel1.id,
          connectionId: "cred-backup-1",
        },
      ]),
    )) {
      events.push(event);
    }

    expect(calledModels).toEqual(["openrouter/deepseek-v4.1-flash-free", "openai/gpt-4o-mini"]);
    const done = events.find((e) => e.type === "done");
    expect(done).toEqual({ type: "done", text: "Hello from fallback model." });
  });
});
