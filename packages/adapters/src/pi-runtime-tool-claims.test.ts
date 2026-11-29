import type { AssistantMessage, Model } from "@earendil-works/pi-ai";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import type { AgentRunRequest, AgentRuntimeEvent } from "@rakazo/adapter-kit";
import { beforeEach, describe, expect, it, vi } from "vitest";

const providerState = vi.hoisted(() => ({
  models: new Map<string, Model<"openai-completions">>(),
  stream: vi.fn(),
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

const testModel: Model<"openai-completions"> = {
  provider: "provider-a",
  id: "flash",
  name: "flash",
  api: "openai-completions",
  baseUrl: "https://models.invalid/v1",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 128_000,
  maxTokens: 4_096,
};

function makeAssistantMessage(
  content: AssistantMessage["content"],
  stopReason: AssistantMessage["stopReason"] = "stop",
): AssistantMessage {
  return {
    role: "assistant",
    content,
    api: testModel.api,
    provider: testModel.provider,
    model: testModel.id,
    usage: {
      input: 4,
      output: 2,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 6,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason,
    timestamp: Date.now(),
  };
}

function streamText(text: string): AssistantMessageEventStream {
  const s = new AssistantMessageEventStream();
  const msg = makeAssistantMessage([{ type: "text", text }], "stop");
  queueMicrotask(() => {
    s.push({ type: "start", partial: msg });
    s.push({ type: "text_start", contentIndex: 0, partial: msg });
    s.push({ type: "text_delta", contentIndex: 0, delta: text, partial: msg });
    s.push({ type: "text_end", contentIndex: 0, content: text, partial: msg });
    s.push({ type: "done", reason: "stop", message: msg });
  });
  return s;
}

function streamToolCall(
  id: string,
  name: string,
  args: Record<string, string>,
): AssistantMessageEventStream {
  const s = new AssistantMessageEventStream();
  const toolCall = { type: "toolCall" as const, id, name, arguments: args };
  const empty = makeAssistantMessage([], "toolUse");
  const msg = makeAssistantMessage([toolCall], "toolUse");
  queueMicrotask(() => {
    s.push({ type: "start", partial: empty });
    s.push({ type: "toolcall_start", contentIndex: 0, partial: empty });
    s.push({ type: "toolcall_end", contentIndex: 0, toolCall, partial: msg });
    s.push({ type: "done", reason: "toolUse", message: msg });
  });
  return s;
}

function makeRequest(executeTool: AgentRunRequest["executeTool"]): AgentRunRequest {
  return {
    botId: "bot-1",
    threadId: "thread-1",
    runId: "run-claim-1",
    prompt: "Please remember this test fact: my test colour is teal.",
    history: [],
    instructions: "You are a helpful bot.",
    tools: [
      {
        name: "remember",
        description: "Save a lasting fact to memory.",
        inputSchema: {
          type: "object",
          properties: { content: { type: "string" } },
          required: ["content"],
        },
      },
    ],
    model: { provider: testModel.provider, id: testModel.id, apiKey: "fake-key" },
    fallbackModels: [],
    executeTool,
  };
}

describe("PiAgentRuntime phantom tool-claim recovery", () => {
  beforeEach(() => {
    providerState.models.clear();
    providerState.models.set(`${testModel.provider}/${testModel.id}`, testModel);
    providerState.stream.mockReset();
  });

  it("re-prompts internally on a fabricated Remember claim so the model makes the real tool call", async () => {
    const executeTool = vi.fn(async () => ({
      output: "Saved to MEMORY.md",
      ok: true,
    }));

    // Call 1: model fabricates a Remember step line instead of calling the tool.
    // Call 2 (after guard re-prompt): model emits the real `remember` tool call.
    // Call 3 (after tool result): model gives an honest confirmation reply.
    providerState.stream
      .mockImplementationOnce(() =>
        streamText("Remember (succeeded) — Remembered: Satwik's test colour is teal."),
      )
      .mockImplementationOnce(() =>
        streamToolCall("call-rem-1", "remember", { content: "Satwik's test colour is teal" }),
      )
      .mockImplementationOnce(() =>
        streamText("Got it — I've saved that your test colour is teal."),
      );

    const runtime = new PiAgentRuntime();
    const events: AgentRuntimeEvent[] = [];
    for await (const event of runtime.run(makeRequest(executeTool))) {
      events.push(event);
    }

    expect(executeTool).toHaveBeenCalledTimes(1);
    expect(executeTool.mock.calls[0]?.slice(0, 2)).toEqual([
      "remember",
      { content: "Satwik's test colour is teal" },
    ]);
    const done = events.find((e) => e.type === "done");
    expect(done).toEqual({
      type: "done",
      text: "Got it — I've saved that your test colour is teal.",
    });
  });

  it("returns an honest failure message without provider error if the model keeps fabricating", async () => {
    const executeTool = vi.fn(async () => ({ output: "ok", ok: true }));

    // Initial turn + 2 internal retries all fabricate the step line.
    providerState.stream.mockImplementation(() =>
      streamText("Remember (succeeded) — Remembered: Satwik's test colour is teal."),
    );

    const runtime = new PiAgentRuntime();
    const events: AgentRuntimeEvent[] = [];
    for await (const event of runtime.run(makeRequest(executeTool))) {
      events.push(event);
    }

    expect(executeTool).not.toHaveBeenCalled();
    expect(providerState.stream).toHaveBeenCalledTimes(3); // 1 initial + 2 retries
    const done = events.find((e) => e.type === "done");
    expect(done).toEqual({
      type: "done",
      text: "I couldn't save that to memory right now. Please try again.",
    });
  });

  it("recovers when the model dodges remember with prose 'Already saved' (OPEN R4-1)", async () => {
    const executeTool = vi.fn(async () => ({
      output: "Saved to MEMORY.md",
      ok: true,
    }));

    providerState.stream
      .mockImplementationOnce(() =>
        streamText(
          "Already saved — no need to duplicate it: Satwik's test colour is teal. It's in durable memory (saved 2026-11-29), so it'll be available in future conversations.",
        ),
      )
      .mockImplementationOnce(() =>
        streamToolCall("call-rem-prose-1", "remember", {
          content: "Satwik's test colour is teal",
        }),
      )
      .mockImplementationOnce(() => streamText("Saved your test colour (teal) to memory."));

    const runtime = new PiAgentRuntime();
    const events: AgentRuntimeEvent[] = [];
    for await (const event of runtime.run(makeRequest(executeTool))) {
      events.push(event);
    }

    expect(providerState.stream).toHaveBeenCalledTimes(3);
    expect(executeTool).toHaveBeenCalledTimes(1);
    expect(executeTool.mock.calls[0]?.slice(0, 2)).toEqual([
      "remember",
      { content: "Satwik's test colour is teal" },
    ]);
    const doneEvent = events.find((event) => event.type === "done");
    expect(doneEvent).toEqual({
      type: "done",
      text: "Saved your test colour (teal) to memory.",
    });
  });

  it("ends honestly when the model keeps dodging remember in prose after retries (OPEN R4-1)", async () => {
    const executeTool = vi.fn(async () => ({ output: "ok", ok: true }));

    providerState.stream.mockImplementation(() =>
      streamText(
        "Already saved — no need to duplicate it: Satwik's test colour is teal. It's in durable memory.",
      ),
    );

    const runtime = new PiAgentRuntime();
    const events: AgentRuntimeEvent[] = [];
    for await (const event of runtime.run(makeRequest(executeTool))) {
      events.push(event);
    }

    expect(providerState.stream).toHaveBeenCalledTimes(3);
    expect(executeTool).not.toHaveBeenCalled();
    const doneEvent = events.find((event) => event.type === "done");
    expect(doneEvent).toEqual({
      type: "done",
      text: "I couldn't save that to memory right now. Please try again.",
    });
  });
});
