# Complete Summary of All Changes & Fixes (2026-11-30)

This file records every change actually made and verified across **Rakazo (`gogibeta/rakazo`)** and **QwenPaw (`m_agq5wqqo2fvypym7rjlpvngc2m` + `Chalupandey07/qwenpaw-deploy`)**.

---

## 1. Rakazo (`gogibeta/rakazo` — `grokagent.pages.dev/app`)

**Merged in PR #174 (`ffbe327`):**

### Problems Found (from `rakazo-diagnostic-logs-2026-11-30.json` & live UI)

- **Post-reset blank screen & RPC `NOT_FOUND` cascade:** Running Reset → Chats executed `tx.thread.deleteMany({ where: { spaceId } })`, deleting every bot's primary `Thread` row while leaving the bots (`grok`, `chief`) intact. That caused `IsolationError("Bot is missing its thread")` across `spaces/list` (68×), `bootstrap` (11×), `bots/update` (5×), and `bots/list` (2×), leaving the sidebar blank, Activity clicks dead, and Settings white-screening.
- **Dead `"Select a bot"` header button:** Clicking `"Select a bot"` called `onTogglePanel`, which did nothing when no bot was active.
- **Single-select coarse Reset UI:** Users could only pick one coarse option (`All`, `Memory only`, `Chats only`, `All settings`) and could not pick combinations (e.g., 2 of 3) or granular filters.
- **Database row-security error:** `apps/api/src/marketing-email.ts` queried `prisma.user.findFirst` outside `runAsSystem`, causing `User.findFirst ran outside runAsTenant/runAsSystem`.
- **New chat `404 model_not_found`:** Recent runs failed because the configured default model `"gpt-6-astra"` is not supported by the active provider account (switchable in Settings → Models once Settings opens cleanly).

### Changes Committed to `gogibeta/rakazo`

- **`packages/db/src/repos.ts` & `apps/api/src/bot-thread.ts`:** Added `ensurePrimaryThread` self-healing in `listSpaceBotsForSpaces`, `listBots`, `getBot`, and `requireBotThread` so any bot missing its primary thread automatically gets a fresh primary thread on read.
- **`apps/api/src/routes/account.ts`:** Updated `account.reset` (`chats` scope) to delete messages, thread events, runs, and non-primary threads while preserving every bot's primary `Thread` row. Added granular scope handling for `groups`, `approvals`, `consents`, and `preferences` (keeping `settings` backward-compatible).
- **`packages/contracts/src/rpc.ts`:** Expanded `account.reset` scope enum to `memory | chats | groups | approvals | consents | preferences | settings`.
- **`apps/web/src/components/AccountResetSettings.tsx` & `AccountResetSettings.test.tsx`:** Replaced single-select radio buttons with multi-select checkboxes across 6 independent categories (`Memory`, `Chat messages`, `Group chats`, `Approval rules`, `Links & consents`, `UI preferences`) plus `Select all` / `Clear selection`, and updated unit tests.
- **`apps/web/src/pages/shell/chat-header.tsx`:** Wired `"Select a bot"` to call `onOpenNavigation()` when no bot is active.
- **`apps/api/src/marketing-email.ts`:** Wrapped `user.findFirst` and `emailSend.createMany` in `runAsSystem("send welcome email", ...)`.
- **`docs/FIX-REPORT-2026-11-30.md`:** Added detailed Rakazo bug diagnosis and fix report.

---

## 2. QwenPaw Console (`m_agq5wqqo2fvypym7rjlpvngc2m` & `Chalupandey07/qwenpaw-deploy`)

**Live container:** `qwenpaw-agentx:2.3.0-source15` (`healthy` on `8088-agq5wqqo2fvypym7rjlpvngc2m.instabox.tech`)  
**Repo sync:** Merged in `Chalupandey07/qwenpaw-deploy` PR #1 (`abe32bd`)

### Changes Deployed Across `source13` → `source15`

- **Model switch persistence (`source13`):** Wired `GroupedModelSelector` (`index-BqTDFN8W.js`) and `ModelPickerPopover` (`index-CnLdusPY.js`) to always persist via `PUT /api/models/active`, and patched `app/routers/agents.py` (`PATCH /{agentId}/backend-settings`) to save `active_model` for native `qwenpaw` agents instead of returning `409`.
- **Native `/status`, `/vault`, `/computer` pages (`source13`):** Added dedicated console HTML pages and FastAPI routes in `app/_app.py` before the SPA catch-all (including a **Watchdog** status row on `/status`), stopping direct-URL redirects to `/chat`.
- **Cron Jobs SVG errors (`source13`):** Patched `spark-button` in `ui-vendor-DR_QBOVf.js` to preserve numeric icon `size` and map `"small"` / `"middle"` / `"large"` to `14` / `16` / `18`, eliminating all 6 `<svg width="small" height="small">` console errors.
- **Imports page `403 Forbidden` (`source13`):** Updated `_local_only()` in `app/routers/portability_imports.py` to allow authenticated users (`is_auth_enabled()` + `request.state.user`), restoring HTTP 200 on `/api/agents/default/portability/imports/sources` and `.../jobs/current` behind proxies.
- **Eliminated 45 req/s infinite API loop on `/chat` (`source14`):** Memoized `session` and `onActiveModels` in `ThinkingControl` (`index-BqTDFN8W.js`), cutting 4-second idle `/chat` requests from 113 `thinking-default` + 53 `/api/models` down to 3 + 1 (97.5% reduction).
- **UI & layout fixes (`source13`–`source15`):**
  - Fixed `.rk-model-popover` / `.rk-model-groups` nested scroll trap so the model list scrolls smoothly down and back up.
  - Fixed sidebar agent switcher hit-area overlap (`pointer-events: none` on `toolHeaderHitArea`, elevated agent switcher z-index).
  - Stripped raw Markdown (`**`, `| -`) from `GET /api/agents` descriptions (`app/routers/agents.py`).
  - Added `302` redirects for `/settings/tool-offload` → `/offload-policy` and `/ACP` → `/acp` (`app/_app.py`).
  - Added `#f7f7f5` boot background on `html, body` (`index.html`), fixed `categor(ies)` typo (`ResetSettings`), and improved composer trigger & timestamp contrast (`index-DJVxHrNC.css`).
- **Active provider switch:** Switched `default` agent from `xingchiapi / gpt-6-astra` (`401 USER_INACTIVE`) to verified working `millionseek / deepseek-v4.1-flash-free` (live-tested with `DesktopScreenshot` computer-use tool).
- **Automated Daily Cache Cleaner on InstaBox:**
  - Installed `/usr/local/bin/qwenpaw-daily-cache-clean.sh` + systemd timer `qwenpaw-cache-clean.timer` (daily `04:00 UTC`, `Persistent=true`).
  - Safely prunes stale Docker build cache (>24h), dangling images, `pip`/`npm`/`apt` caches, stale `/tmp` files (>24h, excluding sockets/X11), caps `qwenpaw.log` (>20 MB copytruncate) and systemd journal (50 MB), and logs to `/data/home/qwenpaw/cache-cleaner.log` (never touching `auth.json`, chats, `history.db`, `MEMORY.md`, or backups).
  - Reclaimed 639.5 MB Docker build cache and reduced root disk usage from 93% → 88%.
- **`Chalupandey07/qwenpaw-deploy` PR #1 (`abe32bd`):** Synced `instabox/docker-compose.yml` to `qwenpaw-agentx:2.3.0-source15` (on top of the already-merged `aicontrol-browser` and pre-start checklist commits).
