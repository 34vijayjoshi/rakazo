import type { EmitLevel, LogEvent, LogSink } from "./types.js";

export const DEFAULT_DIAGNOSTIC_LOG_CAPACITY = 256;
const MAX_FIELD_CHARS = 320;
const MAX_STACK_LINES = 4;

export interface DiagnosticLogEntry {
  ts: string;
  level: EmitLevel;
  service: string;
  msg: string;
  op?: string;
  code?: string;
  errorName?: string;
  errorMsg?: string;
  stackTop?: string;
}

export interface DiagnosticIssueSummary {
  fingerprint: string;
  level: EmitLevel;
  service: string;
  count: number;
  firstSeen: string;
  lastSeen: string;
  sample: DiagnosticLogEntry;
}

function clip(value: unknown, max = MAX_FIELD_CHARS): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.length <= max ? trimmed : `${trimmed.slice(0, max - 1)}…`;
}

function compactStack(stack: unknown): string | undefined {
  if (typeof stack !== "string") return undefined;
  const lines = stack
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(0, MAX_STACK_LINES);
  if (lines.length === 0) return undefined;
  return clip(lines.join(" | "), MAX_FIELD_CHARS);
}

/**
 * Fixed-capacity O(1) circular ring buffer for warning/error log events.
 * Uses a pre-bounded backing array so memory usage stays constant (~150 KB max)
 * regardless of process uptime.
 */
export class DiagnosticRingBuffer implements LogSink {
  private readonly capacity: number;
  private readonly slots: Array<DiagnosticLogEntry | undefined>;
  private head = 0;
  private count = 0;
  private droppedTotal = 0;

  constructor(capacity = DEFAULT_DIAGNOSTIC_LOG_CAPACITY) {
    this.capacity = Math.max(1, Math.floor(capacity));
    this.slots = new Array<DiagnosticLogEntry | undefined>(this.capacity);
  }

  write(event: LogEvent): void {
    if (event.level !== "warn" && event.level !== "error" && !event.error) return;
    const entry: DiagnosticLogEntry = {
      ts: event.timestamp,
      level: event.level,
      service: event["service.name"],
      msg: clip(event.message) ?? "",
      ...(clip(event["rpc.path"] ?? event["http.route"] ?? event["job.name"], 120)
        ? { op: clip(event["rpc.path"] ?? event["http.route"] ?? event["job.name"], 120) }
        : {}),
      ...(clip(event.error?.code ?? event["error.code"], 64)
        ? { code: clip(event.error?.code ?? event["error.code"], 64) }
        : {}),
      ...(clip(event.error?.name, 80) ? { errorName: clip(event.error?.name, 80) } : {}),
      ...(clip(event.error?.message) ? { errorMsg: clip(event.error?.message) } : {}),
      ...(compactStack(event.error?.stack) ? { stackTop: compactStack(event.error?.stack) } : {}),
    };
    this.slots[this.head] = entry;
    this.head = (this.head + 1) % this.capacity;
    if (this.count < this.capacity) {
      this.count += 1;
    } else {
      this.droppedTotal += 1;
    }
  }

  /** Returns captured entries in chronological order (oldest first). */
  snapshot(limit?: number): DiagnosticLogEntry[] {
    if (this.count === 0) return [];
    const take = limit === undefined ? this.count : Math.min(this.count, Math.max(0, limit));
    const startOffset = this.count - take;
    const oldestIndex = (this.head - this.count + this.capacity) % this.capacity;
    const result: DiagnosticLogEntry[] = new Array(take);
    for (let i = 0; i < take; i += 1) {
      result[i] = this.slots[(oldestIndex + startOffset + i) % this.capacity]!;
    }
    return result;
  }

  /** Groups identical issues by fingerprint for instant bug triage. */
  summarizeIssues(
    entries: readonly DiagnosticLogEntry[] = this.snapshot(),
  ): DiagnosticIssueSummary[] {
    const groups = new Map<string, DiagnosticIssueSummary>();
    for (const entry of entries) {
      const fingerprint = [
        entry.level,
        entry.service,
        entry.op ?? "-",
        entry.code ?? entry.errorName ?? "-",
        normalizeFingerprintText(entry.errorMsg ?? entry.msg),
      ].join("|");
      const existing = groups.get(fingerprint);
      if (existing) {
        existing.count += 1;
        existing.lastSeen = entry.ts;
        existing.sample = entry;
      } else {
        groups.set(fingerprint, {
          fingerprint,
          level: entry.level,
          service: entry.service,
          count: 1,
          firstSeen: entry.ts,
          lastSeen: entry.ts,
          sample: entry,
        });
      }
    }
    return [...groups.values()].sort((a, b) => {
      if (a.level !== b.level) return a.level === "error" ? -1 : 1;
      if (b.count !== a.count) return b.count - a.count;
      return b.lastSeen.localeCompare(a.lastSeen);
    });
  }

  stats(): { capacity: number; stored: number; evicted: number } {
    return { capacity: this.capacity, stored: this.count, evicted: this.droppedTotal };
  }

  clear(): void {
    this.slots.fill(undefined);
    this.head = 0;
    this.count = 0;
    this.droppedTotal = 0;
  }
}

function normalizeFingerprintText(text: string): string {
  return text
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "<uuid>")
    .replace(/\d{4,}/g, "<num>")
    .slice(0, 120);
}

const sharedBuffer = new DiagnosticRingBuffer(DEFAULT_DIAGNOSTIC_LOG_CAPACITY);

export function getDiagnosticRingBuffer(): DiagnosticRingBuffer {
  return sharedBuffer;
}
