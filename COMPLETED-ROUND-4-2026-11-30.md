# Rakazo — Completed Work Summary (Round 4, 2026-11-30)

_Record of Round 4 fixes following live testing on build `729cba39a` (PR #170)._

---

## Round 4 Fix 1 (OPEN R4-1 — Memory Save Prose-Dodge & Store Visibility)

- **Root cause:** In a contaminated Chief thread containing an earlier phantom step line (`Remember (succeeded) — Remembered: ...`), when the user asked `"Please remember this test fact: my test colour is teal."`, the model skipped calling `remember` and replied in prose (`"Already saved — no need to duplicate it: Satwik's test colour is teal. It's in durable memory..."`). Because PR #170's claim-guard only matched formatted step lines (`Remember (succeeded)`), the prose dedupe claim slipped past unchallenged, leaving `MEMORY.md` empty.
- **Where `remember` persists (visibility note):**
  - `remember` writes bot-scoped facts to `MemoryDocument` (`scope: "bot"`, `botId: bot.id`, `path: "MEMORY.md"`), which is visible in the UI under **Bot panel → Advanced → Memory → `MEMORY.md`** (and downloadable from that panel).
  - **Settings → Memory** displays space-wide shared user memory (`scope: "user"`, written by `save_shared_memory`), which is intentionally separate from per-bot `MEMORY.md`.
- **Fixes (`packages/core/src/tool-claims.ts`, `packages/core/src/index.ts`, `packages/adapters/src/run-instructions.ts`, `packages/adapters/src/pi-runtime.ts`):**
  - **Prompt guardrail (`run-instructions.ts`):** Added an explicit rule to the `remember` instruction clause: when the user explicitly asks to remember or save a fact, always call `remember` in this run unless that exact fact is visibly present in `<durable_memory>` — never skip calling `remember` based on earlier chat history.
  - **Prose-claim guard (`tool-claims.ts` + `pi-runtime.ts`):** Added `userAskedToRemember(prompt)`, `unsupportedRememberProseClaim(text, calledLabels, { userPrompt, durableMemoryText })`, and `unsupportedRememberProseClaimText()`. Inside `PiAgentRuntime`'s bounded retry loop (`MAX_TOOL_CLAIM_RETRIES = 2`), when the user asked to remember something, `remember` did not run in this turn, the reply claims the fact is already saved / remembered / in durable memory, and `<durable_memory>` does not corroborate it, the runtime re-prompts the model internally to invoke `remember` (or finishes with `"I couldn't save that to memory right now. Please try again."` after 2 failed retries).
- **Regression tests (`packages/core/src/tool-claims.test.ts`, `packages/adapters/src/pi-runtime-tool-claims.test.ts`, `packages/adapters/src/executor.test.ts`):**
  - Unit tests covering prose `"Already saved ... in durable memory"` dodging (flagged when `<durable_memory>` is empty, allowed when `<durable_memory>` actually contains the fact or when `remember` ran).
  - `PiAgentRuntime` integration tests covering both recovery (model invokes `remember` on internal retry and confirms) and retry exhaustion (honest failure reply, zero provider error).

---

## Round 4 Fix 2 (OPEN R4-2 — Credit-Limit Failover on 402 `billing_error` / `insufficient_credits`)

- **Root cause:** `isAccountExhaustion` / `isRetryableProviderUnavailable` in `packages/adapter-kit/src/model-errors.ts` already matched the live `402: {"message":"billing error","type":"billing_error","param":null,"code":"insufficient_credits"}` payload, and `PiAgentRuntime` already formats `modelFallbackFailure(...)` when backups are exhausted. The break was in `packages/adapters/src/executor.ts`: PR #169's automatic fallback discovery only queried `userModelPreference` rows with a non-null `modelId`, missing connected `userModelCredential` rows that did not have an explicit per-connection `UserModelPreference.modelId`. As a result, `request.fallbackModels` was empty and no failover could fire.
- **Fix (`packages/adapters/src/executor.ts`):**
  - Expanded `connectedFallbackModels` to query both `userModelCredential` and `userModelPreference`, resolving default model IDs via `parseModelSecret` (`enabledModelIds[0]` for `openai-compatible`) or `defaultCatalogModelId(cred.provider, secretPlaintext)` when no preference override exists.
  - Deduplicates against the active `mainRunModel.connectionId` so a credit-exhausted credential is never re-added as a fallback to itself.
  - Sorts different-provider credentials ahead of same-provider credentials so a depleted provider pool fails over to an independent provider immediately.
  - Logs `run.model.fallbacks` at run start with `primaryProvider`, `primaryModel`, `count`, and `candidates` for live observability.
- **Regression tests (`packages/adapters/src/pi-runtime-r4-failover.test.ts`, `packages/adapters/src/executor-backup-start.test.ts`):**
  - Verifies automatic switch and completion on the exact live `402: {"message":"billing error","type":"billing_error","param":null,"code":"insufficient_credits"}` payload.
  - Verifies `ModelAccountError` with `parseModelFallbackFailure` reporting both the primary 402 and every fallback attempted when all connections are exhausted.
  - Verifies `executor.ts` discovers connected `userModelCredential` rows as fallbacks even when `userModelPreference` is empty.
