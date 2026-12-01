import type { AdapterContext, DecisionProvider } from "@rakazo/adapter-kit";

export interface AdmissionPruneOptions {
  /** User goal or query to score chunk relevance against. */
  goal: string;
  /** Maximum characters to retain in the admitted tool output (default: 12000). */
  maxChars?: number;
  /** Minimum character length before pruning triggers (default: 12000). */
  thresholdChars?: number;
  /** Optional JEV / DREX decision provider for semantic relevance scoring. */
  decision?: DecisionProvider;
  /** Model ID for the JEV / DREX provider. */
  model?: string;
  /** Adapter context for abort signal / tracing. */
  context?: AdapterContext;
}

export interface AdmissionPruneResult {
  text: string;
  pruned: boolean;
  strategy: "none" | "decision" | "deterministic";
  originalChars: number;
  retainedChars: number;
  droppedChunks: number;
}

const DEFAULT_THRESHOLD_CHARS = 12_000;
const DEFAULT_MAX_CHARS = 12_000;
const CHUNK_TARGET_CHARS = 1_600;
const MAX_SCORED_CHUNKS = 24;

/**
 * Splits a large tool output (such as a browser snapshot, web page, or terminal log)
 * into line-aligned chunks so kept sections stay verbatim with zero paraphrasing.
 */
function splitIntoChunks(text: string, targetChars = CHUNK_TARGET_CHARS): string[] {
  const lines = text.split(/\r?\n/);
  const chunks: string[] = [];
  let current: string[] = [];
  let currentLen = 0;
  for (const line of lines) {
    const addLen = line.length + 1;
    if (current.length > 0 && currentLen + addLen > targetChars) {
      chunks.push(current.join("\n"));
      current = [line];
      currentLen = addLen;
    } else {
      current.push(line);
      currentLen += addLen;
    }
  }
  if (current.length > 0) chunks.push(current.join("\n"));
  return chunks;
}

function deterministicHeadTailPrune(text: string, maxChars: number): AdmissionPruneResult {
  const headChars = Math.floor(maxChars * 0.65);
  const tailChars = Math.max(0, maxChars - headChars - 96);
  const droppedChars = Math.max(0, text.length - headChars - tailChars);
  const prunedText = `${text.slice(0, headChars)}\n\n[... pruned ${droppedChars} chars at admission to preserve context budget ...]\n\n${text.slice(text.length - tailChars)}`;
  return {
    text: prunedText,
    pruned: true,
    strategy: "deterministic",
    originalChars: text.length,
    retainedChars: prunedText.length,
    droppedChunks: 1,
  };
}

/**
 * Cache-safe admission context pruner (inspired by `tamaratran/jev-pruner` and
 * `Waxmell114514/jev-compaction`).
 *
 * Prunes oversized tool outputs *before* they enter the LLM's cached prefix so prompt
 * caches and encrypted reasoning traces are never invalidated mid-conversation. When a
 * JEV or DREX decision provider is active, scores all candidate chunks in ONE parallel
 * `/v1/systemone` call (rank-based selection, keeping high-signal chunks verbatim and
 * leaving compact lossless pointers for dropped chunks). Falls back cleanly to
 * deterministic head+tail pruning if no decision provider is enabled or if scoring fails.
 */
export async function pruneToolOutputAtAdmission(
  text: string,
  options: AdmissionPruneOptions,
): Promise<AdmissionPruneResult> {
  const threshold = options.thresholdChars ?? DEFAULT_THRESHOLD_CHARS;
  const maxChars = options.maxChars ?? DEFAULT_MAX_CHARS;
  if (text.length <= threshold) {
    return {
      text,
      pruned: false,
      strategy: "none",
      originalChars: text.length,
      retainedChars: text.length,
      droppedChunks: 0,
    };
  }

  if (!options.decision || !options.model || !options.context) {
    return deterministicHeadTailPrune(text, maxChars);
  }

  const rawChunks = splitIntoChunks(text);
  // Coalesce if there are more chunks than MAX_SCORED_CHUNKS so one /v1/systemone call scores everything.
  const chunks =
    rawChunks.length <= MAX_SCORED_CHUNKS
      ? rawChunks
      : splitIntoChunks(text, Math.ceil(text.length / MAX_SCORED_CHUNKS));

  if (chunks.length <= 2) {
    return deterministicHeadTailPrune(text, maxChars);
  }

  // Always pin chunk 0 (page header / top context) and score the remaining chunks in parallel.
  const questions: Record<
    string,
    { type: "choice"; instructions: string; criteria: Record<string, string> }
  > = {};
  for (let i = 1; i < chunks.length; i++) {
    questions[`c${i}`] = {
      type: "choice",
      instructions: `Is chunk c${i} needed to answer or act on: "${options.goal}"?`,
      criteria: {
        keep: "Directly relevant controls, facts, errors, or data needed for the goal.",
        drop: "Boilerplate, navigation clutter, repetitive rows, or unrelated text.",
      },
    };
  }

  try {
    const stateObj: Record<string, string> = {};
    for (let i = 1; i < chunks.length; i++) {
      stateObj[`c${i}`] = chunks[i] ?? "";
    }
    const result = await options.decision.decide(
      {
        model: options.model,
        state: { goal: options.goal, chunks: stateObj },
        questions,
      },
      options.context,
    );

    // Rank-based selection (more robust than raw thresholds across domains).
    const scored = chunks.slice(1).map((chunk, offset) => {
      const idx = offset + 1;
      const ans = result.answers[`c${idx}`];
      const keepScore =
        ans?.type === "choice"
          ? ans.choice === "keep"
            ? 0.5 + (ans.confidence ?? 0.5) * 0.5
            : 0.5 - (ans.confidence ?? 0.5) * 0.5
          : 0.5;
      return { idx, chunk, keepScore };
    });
    scored.sort((a, b) => b.keepScore - a.keepScore);

    const keptIndexes = new Set<number>([0]);
    let usedChars = chunks[0]?.length ?? 0;
    for (const item of scored) {
      if (usedChars + item.chunk.length + 2 > maxChars) continue;
      keptIndexes.add(item.idx);
      usedChars += item.chunk.length + 2;
    }

    const parts: string[] = [];
    let droppedChunks = 0;
    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i] ?? "";
      if (keptIndexes.has(i)) {
        parts.push(chunk);
      } else {
        droppedChunks += 1;
        parts.push(`[pruned chunk ${i}: ${chunk.length} chars omitted]`);
      }
    }
    const prunedText = parts.join("\n\n");
    return {
      text: prunedText,
      pruned: droppedChunks > 0,
      strategy: "decision",
      originalChars: text.length,
      retainedChars: prunedText.length,
      droppedChunks,
    };
  } catch {
    return deterministicHeadTailPrune(text, maxChars);
  }
}
