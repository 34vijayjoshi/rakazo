# Rakazo — Completed Work Summary (Round 1 & Round 2, 2026-11-29 – 2026-11-30)

_Consolidated record of all fixes, optimizations, and features implemented, verified, and merged._

---

## Round 2 Fixes (2026-11-30 — from `FIXES-FOR-ANTIGRAVITY-2026-11-29-NIGHT.md`)

1. **OPEN 1 (FIX-3) — Composer Attach (`+`) button menu & native file-picker binding**
   - **Root cause:** Clicking the `+` button relied on programmatic `fileInputRef.current?.click()` on a hidden `aria-hidden="true"` `<input type="file">`, which can be blocked by browser/WebView user-activation rules and renders no visible in-app attachment UI.
   - **Fix (`apps/web/src/pages/shell/composer.tsx`):** Clicking the Attach (`+`) button now opens a visible floating attachment menu (`data-testid="composer-attach-menu"`) anchored above the button with a native `<label htmlFor={fileInputId}>` (**Upload files…**, `data-testid="composer-attach-upload"`) bound directly to the file `<input>` (so browsers trigger the OS file picker natively with zero JS `.click()` blocking), plus supported-formats guidance and Escape/outside-click dismissal.
   - **Regression test (`apps/web/src/pages/shell/composer.test.tsx`):** Clicks the real `Attach file` button, verifies the menu opens and `<label htmlFor>` matches the `<input type="file">` `id`, selects `.txt` and `.docx` files, and verifies `onAttachmentPick` is invoked and the menu closes.

2. **OPEN 2 (FIX-2 remainder) — Memory-save confirmation copy under "Never ask"**
   - **Clarification (`apps/web/src/components/ApprovalRulesSettings.tsx` & `.test.tsx`):** Clean chats save facts automatically in "Never ask" mode; chats that have read outside content intentionally pause and show the "Review before remember" confirmation card to block prompt-injection memory poisoning. Updated the Settings → Approvals **"Never ask"** description to state this explicitly: _"Asks only before purchases, the first use of your computer, and saving to memory after reading outside content. Only Block rules apply."_

3. **OPEN 3 — Automatic failover across connected models on provider credit-limit / quota errors**
   - **Root cause:** `pi-runtime-fallback.ts` already fails over on `402` / credit-limit / quota errors (`isAccountExhaustion` → `isRetryableProviderUnavailable`), but `packages/adapters/src/executor.ts` only populated `runFallbackModels` from same-connection key pools and explicit `userModelRoleChoice` backups. Workspaces with multiple connected models and no explicit backup chain configured had `fallbackModels: []`, so a single exhausted credit pool killed the run.
   - **Fix (`packages/adapters/src/executor.ts`):** When a non-scripted run has no explicit backup chain configured, `executor.ts` now automatically appends up to 5 of the user's other connected models (from `userModelPreference`, ordered by most recently updated, deduplicated against the active connection/model and pool) as automatic last-resort fallback candidates. Explicit user-configured backup chains still take strict precedence when present.
   - **Regression test:** Added unit test verifying automatic connected-model fallback candidates are populated when no explicit backup chain is configured.

---

## Round 1 Fixes & Features (2026-11-29 — Merged & Verified Live on `52a38da9`)

- **PR #162** (`b975bb657`): T21 model-settings pack + `vault-settings.spec.ts` back-button fix.
- **PR #165** (`1807b7c75`): T23 zero-data-retention toggle + Biome fix + HTTP 400 validation error mapping.
- **PR #166** (`5fa392a19`): T25 routine lifecycle pack + `remember.until` tool parameter + memory eval fix.
- **PR #167** (`f1fd1440d`):
  - **FIX-1:** `Translation catalogs` workflow gracefully skips PR publishing when `GH_DEPENDENCY_UPDATES_PAT` is absent (verified green on `main`).
  - **FIX-2:** Fixed phantom refusal on `remember` in Never Ask mode so tainted owner-started runs render a clickable approval card.
  - **FIX-4:** Added loading spinners for chat transcript initial load and Usage settings panel (verified live).
  - **FIX-5:** Widened Settings desktop left-nav (`228px`) with `overflow-x-hidden` and truncation so "Custom connections" does not clip (verified live).
- **PR #168** (`52a38da90`):
  - Added consolidated `PENDING-2026-11-29.md`.
  - Removed 2 dead mobile/iOS CLI files (`ios-screenshot-publish.ts`, `ios-screenshot-seed.ts`, -1,053 lines).
  - Fixed unbounded `proxiedFetches` Map RAM/socket leak in `packages/adapters/src/proxy-dispatcher.ts` (O(1) 64-entry LRU cache closing evicted dispatchers).
  - Fixed `hidden` file input on Account Data Import in `AccountDataSettings.tsx`.
  - Added auto-enabled, user-toggleable **Diagnostic Log Saving** (`DiagnosticRingBuffer` server sink + `diagnostics.logs` RPC + client `diagnostic-log-store.ts` with secret redaction and fast-scannable `SCAN_SUMMARY` JSON export + Clear logs) — verified live.
  - Added **Selective Reset** (`account.reset` RPC + `AccountResetSettings.tsx` supporting **All**, **Memory only**, **Chats only**, or **All settings** with two-step confirmation) — verified live.
