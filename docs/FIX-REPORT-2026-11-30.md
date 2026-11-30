# Rakazo (`grokagent.pages.dev`) Bug Diagnosis & Fix Report — 2026-11-30

## Summary of Issues Found (from `rakazo-diagnostic-logs-2026-11-30.json` & live UI)

1. **Blank screen after Reset, dead Activity clicks (`grok` / `chief`), and repeated Settings white screens**
   - **Root Cause:** `apps/api/src/routes/account.ts` (`account.reset` with `chats` scope) ran `tx.thread.deleteMany({ where: { spaceId } })`, which deleted every bot's primary `Thread` row while leaving the `Bot` rows in place.
   - **Cascade Failure:** Because `packages/db/src/repos.ts` (`listSpaceBotsForSpaces`, `listBots`, `getBot`) and `apps/api/src/bot-thread.ts` (`requireBotThread`) require every bot to have a primary thread, every subsequent RPC call threw `IsolationError("Bot is missing its thread")`, logged as:
     - `rpc spaces/list not found` (68×)
     - `rpc bootstrap not found` (11×)
     - `rpc bots/update not found` (5×)
     - `rpc bots/list not found` (2×)
   - With `bootstrap` and `spaces/list` failing, the sidebar rendered empty, clicking existing bots in Activity kept the blank screen, and Settings white-screened while retrying missing RPCs.

2. **Dead `"Select a bot"` header button**
   - **Root Cause:** `apps/web/src/pages/shell/chat-header.tsx` wired the `"Select a bot"` header pill to `onTogglePanel`, which is a no-op when `active` is `undefined`.

3. **Reset UI lacked multi-select and granular filter options**
   - **Root Cause:** `apps/web/src/components/AccountResetSettings.tsx` forced a single-select radio (`all`, `memory`, `chats`, `settings`) even though the backend accepted an array of scopes. Users could not select a subset (e.g., 2 of 3) or clear specific items without wiping unrelated data.

4. **Database row-security error in welcome email flow**
   - **Root Cause:** `apps/api/src/marketing-email.ts` called `deps.prisma.user.findFirst` and `deps.prisma.emailSend.createMany` outside `runAsSystem`, triggering `User.findFirst ran outside runAsTenant/runAsSystem`.

5. **New chats failing with `"Your model provider can't run this model. Choose a model"`**
   - **Root Cause:** Recent runs (`cmx3kph3k...`, `cmx3j0bht...`, `cmx3izd6u...`) failed with HTTP 404 `model_not_found`:
     `Model "gpt-6-astra" is not supported by any configured account in this group`.
   - **Action Needed in UI:** Once Settings loads cleanly after this deploy, switch the workspace default model in **Settings → Models** to a model supported by your active provider account.

## Fixes Implemented

- **`packages/db/src/repos.ts` & `apps/api/src/bot-thread.ts`:** Added `ensurePrimaryThread` self-healing in `listSpaceBotsForSpaces`, `listBots`, `getBot`, and `requireBotThread` so any existing bot missing its primary `Thread` automatically gets a fresh primary thread recreated on read (healing existing accounts immediately on deploy).
- **`apps/api/src/routes/account.ts`:** Rewrote `account.reset` (`chats` scope) to delete messages, thread events, runs, and non-primary threads while preserving every bot's primary `Thread` row. Added granular support for `groups`, `approvals`, `consents`, and `preferences` (while keeping `settings` backward-compatible).
- **`packages/contracts/src/rpc.ts`:** Expanded the `account.reset` scope enum to `memory | chats | groups | approvals | consents | preferences | settings`.
- **`apps/web/src/components/AccountResetSettings.tsx` & `AccountResetSettings.test.tsx`:** Replaced single-select buttons with multi-select checkboxes across 6 independent categories (`Memory`, `Chat messages`, `Group chats`, `Approval rules`, `Links & consents`, `UI preferences`) plus `Select all` / `Clear selection`, and updated unit tests.
- **`apps/web/src/pages/shell/chat-header.tsx`:** Clicking `"Select a bot"` when no bot is active now calls `onOpenNavigation()` to open the sidebar/bot list.
- **`apps/api/src/marketing-email.ts`:** Wrapped `user.findFirst` and `emailSend.createMany` inside `runAsSystem("send welcome email", ...)`.
