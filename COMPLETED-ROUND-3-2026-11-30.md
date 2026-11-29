# Rakazo — Completed Work Summary (Round 3, 2026-11-30)

_Record of Round 3 fixes following live testing on build `a8906952b` (PR #169)._

---

## Round 3 Fix (OPEN R3-1 — Phantom Remember / Claim-Guard Recovery)

- **Root cause:** In `packages/adapters/src/pi-runtime.ts`, when a weak model fabricated a tool step line in prose (e.g. `Remember (succeeded) — Remembered: ...`) instead of emitting a real tool call, `unsupportedToolClaims()` caught it — but immediately threw `ModelOutputError(unsupportedToolClaimText(claimed))`. That terminated the run without re-prompting the model and surfaced the raw internal guard instruction as `"The model provider returned an error"`.
- **Fix (`packages/core/src/tool-claims.ts`, `packages/adapters/src/pi-runtime.ts`):**
  - Replaced the fatal throw with a bounded internal recovery loop (`MAX_TOOL_CLAIM_RETRIES = 2`) that calls `await agent.prompt(unsupportedToolClaimText(claimed))` inside the same run, giving the model a direct chance to invoke the real `remember` tool (or answer honestly without fabricating) without the user re-sending anything.
  - Preserves pause/approval handling if the real tool call triggers an approval card on a tainted chat.
  - Added `honestToolClaimFailureText(claims)` in `packages/core/src/tool-claims.ts`: if the model still fabricates after 2 retries, the run finishes with an honest user-facing message (`"I couldn't save that to memory right now. Please try again."` for `remember`, or `"I couldn't complete that action right now. Please try again."` for other tools) — never shipping a fake success step line and never surfacing raw guard internals as a provider error.
- **Regression tests (`packages/adapters/src/pi-runtime-tool-claims.test.ts`):**
  - Covers a fabricated `Remember (succeeded)` response that recovers on internal retry by invoking the real `remember` tool and returning a normal confirmation reply.
  - Covers repeated fabrication across initial turn + 2 retries, verifying the run terminates cleanly with the honest failure message and zero provider errors.

## Verified Closed Live on `a8906952b` (from Round 2)

- **OPEN 1 / FIX-3 (Composer Attach `+` button):** Verified end-to-end live (floating attachment menu opens, `.txt` and `.docx` uploaded and read accurately by Chief).
- **OPEN 2 copy ("Never ask" Approvals copy):** Verified live; clean chats save without an approval card while tainted chats prompt to prevent prompt injection.
