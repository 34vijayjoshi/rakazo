# Rakazo — All Changes & Fixes (2026-12-01)

This document summarizes every feature, bug fix, security update, and performance/RAM optimization implemented, tested, and deployed on `gogibeta/rakazo` on **2026-12-01**.

---

## 1. Cloudflare-Style Code Mode (`code_mode` Tool & Sandboxed TypeScript Executor)

Inspired by Cloudflare's `cloudflare/agents` Code Mode architecture, Rakazo now supports executing multi-step tool workflows as a single TypeScript or JavaScript snippet inside an isolated Node.js sandbox instead of burning tokens on separate per-tool round-trips.

- **New module (`packages/adapters/src/code-mode.ts` + `code-mode.test.ts`)**:
  - **TypeScript declaration generator (`generateCodeModeTypes`)**: Converts eligible MCP and agent tool JSON Schemas into compact `declare const codemode: { ... }` TypeScript signatures, plus built-in progressive discovery helpers (`codemode.search(query)` and `codemode.describe(toolName)`).
  - **Native TypeScript type stripping**: Uses Node.js 24's built-in `module.stripTypeScriptTypes` to accept both TypeScript and JavaScript snippets with zero extra compiler dependencies.
  - **Sandboxed execution (`executeCodeMode`)**: Runs each snippet inside a short-lived `worker_threads` worker with:
    - `env: {}` (no host environment secrets)
    - `resourceLimits: { maxOldGenerationSizeMb: 128, maxYoungGenerationSizeMb: 32, stackSizeMb: 4 }`
    - Null-prototype `node:vm` context exposing only `codemode`, captured `console`, and safe JS built-ins (no `process`, `require`, `fs`, or `fetch`)
    - Hard timeout preemption via `worker.terminate()` (default `30s`, max `120s`) that kills even synchronous `while (true) {}` loops
    - Per-execution inner tool-call cap (`40`), structured JSON unwrapping, safe non-`Error` throw normalization, and bounded output truncation (`24,000` chars)
  - **Host-side safety**: Every `codemode.<tool>(args)` call dispatches through Rakazo's existing `applyTool` pipeline, preserving approval rules, MCP sessions, injection shielding, and audit logs. Interactive/sensitive tools (`secret_ask`, `request_takeover`, `reply_to_user`, `message_user`) are excluded from `code_mode`.
- **Configurable in Settings (`Settings → Organization → Service keys → Code Mode`)**:
  - **Off**: Standard individual tool calls only.
  - **Hybrid** _(default)_: Exposes `code_mode` alongside normal tools so agents can chain multi-step workflows, loops, and in-sandbox filtering in one turn.
  - **Compact MCP**: Collapses connected MCP server tools (`>= 2` tools) into the single `code_mode` tool with compact `.d.ts` signatures to minimize prompt token usage.

---

## 2. Model Auto-Failover Toggle (Model Settings)

- **UI (`apps/web/src/pages/ModelSettingsOverlay.tsx`)**: Added an **Automatic model failover** (`On` / `Off`) card directly below **Main model** in Model Settings.
- **API & Contracts (`packages/contracts/src/rpc.ts`, `packages/contracts/src/service-credentials.ts`, `apps/api/src/routes/models.ts`, `apps/api/src/service-credentials-config.ts`)**:
  - Added `models.autoFailover` and `models.setAutoFailover` RPC procedures persisted in the encrypted deployment settings record (`autoFailoverEnabled`, default `true`).
- **Runtime (`packages/adapters/src/executor.ts`)**:
  - When **On**: Backup models, pooled credential keys, and connected fallback models work as before.
  - When **Off**: Fallback candidates are cleared (`fallbackModels: []`), so if the main or bot-selected model fails, Rakazo stays on that model and surfaces the exact error returned by the model instead of silently switching.

---

## 3. RAM Usage, Persistence & Safe Code Audit

- **V8 Heap Caps (`infra/compose/docker-compose*.yml`)**: Added `--max-old-space-size=640` to `api` and `--max-old-space-size=1024` to `worker` so V8 runs garbage collection proactively and keeps steady-state container RSS lower.
- **Bounded Run Budget Map (`packages/adapters/src/pi-runtime-tools.ts`)**: Capped `toolCallBudgetsByRun` at `500` entries with oldest-entry eviction so paused/abandoned runs cannot accumulate indefinitely in worker memory.
- **Service Credentials Round-Trip Fix (`packages/adapters/src/service-credentials.ts`)**: Fixed `parseServiceCredentials` to preserve `monidEnabled`, `maxToolCallsPerTurn`, `autoFailoverEnabled`, and `codeMode` across DB reloads (previously only `decisionEngine` and API keys were parsed back).
- **Dead-Code Audit**: Audited `apps/api/src`, `packages/core/src`, and `packages/adapters/src` for orphan modules (`0` unreferenced TypeScript source files found; verified `wuying-screen-assets.ts` is actively imported by `apps/web/vite.config.ts`, so no files were recklessly removed and no existing languages/Rust code were altered).

---

## 4. Earlier Changes Shipped Today (2026-12-01)

- **PR #182 (`f302e0ac5`)**: Configurable per-turn tool-call limit (`1` to `Unlimited` / `0`, default `250`) in **Settings → Organization → Service keys**, with immediate live runtime enforcement (no container restart required).
- **PR #181 (`baecc6961`)**: Fixed `Never ask` still prompting `Review before remember` in owner-started chats (`packages/adapters/src/run-tool-gate.ts`), made all 3 approval modes (`Never ask`, `Only for risky`, `Ask`) always visible in `ApprovalRulesSettings.tsx`, and raised the default per-turn tool-call limit from `60` to `250`.
- **PR #180 (`8d61e8348`)**: Added **Monid Web Search & Fetch** On/Off toggle (`monidEnabled`), JEV/DREX `web_search` reranking, prompt-injection shield, `shell` stdout admission pruning, doom-loop guard, dynamic skill manifest gating, `/v1/systemone` model filtering for mixed JEV gateways, and retry backoff on HTTP `429`/`503`/`529`.
- **PR #179 (`97549dcf6`)**: Optional **JEV / DREX / JEV+DREX** decision-engine integration (default `off`), editable custom base URLs, encrypted API keys, live model-list fetching (`fetchDecisionModels`), speculative browser action assist, and cache-safe admission context pruning.
- **PR #178 (`fab4603de`)**: Security dependency overrides (`glob`, `cross-spawn`, `engine.io`) for `pnpm audit`.
- **PR #177 (`5806c1f29`)**: 3-tier `web_fetch` cascade (`Monid /free/fetch` → keyless HTTP → `aicontrol-browser`).

---

## 9. Browser Auto-Stop on Run Completion & Alibaba Open Code Review Integration

### 9.1 Automatic Browser Stop When Task Finishes or Model Stops

- **Lifecycle hook (`BrowserProvider.stopSession`)**: Added optional `stopSession(computer, context)` to `BrowserProvider` in `packages/adapter-kit/src/interfaces.ts`.
- **AICcontrol Firefox tab cleanup**: Implemented `AicontrolBrowserProvider.stopSession` in `packages/adapters/src/aicontrol-browser.ts` to close tracked tabs via `DELETE /tabs/:tabId?userId=...` using a dedicated 5-second timeout signal so tabs close cleanly even when a run is cancelled or aborted.
- **Desktop Chromium & run teardown**: Tracked `browserUsed` across `browser_navigate`, `browser_snapshot`, `browser_act`, `web_fetch`, `computer_act`, and `computer_observe` (including calls executed inside `code_mode`). In `finishRunAttempt` (`packages/adapters/src/run-lifecycle.ts`), whenever a run ends (`!lease.retainComputer`, skipping only during active human browser takeover) and **Auto-stop browser when task finishes** is enabled (default `On`), Rakazo invokes `browser.stopSession(...)` and disables `keepWarm` on screen release so Chromium exits immediately and releases RAM.
- **Settings UI & persistence**: Added `autoStopBrowserEnabled` (default `true`) across `packages/contracts/src/service-credentials.ts`, `packages/adapters/src/service-credentials.ts`, `apps/api/src/service-credentials-config.ts`, and **Settings → Organization → Service keys → Auto-stop browser when task finishes** (`apps/web/src/components/ServiceCredentialsSettings.tsx`). Also fixed the Settings `dirty` check so toggling Code Mode, Monid, Tool-call limit, or Auto-stop browser alone enables the Save button.

### 9.2 Alibaba Open Code Review (`alibaba/open-code-review`) Integration

- **Deterministic + AI Code Review Tools (`packages/adapters/src/open-code-review.ts`)**:
  - Added built-in `ocr_review` (workspace/branch/commit diff review + line verification) and `ocr_scan` (full-file/directory audit) tools wired into `packages/adapters/src/executor.ts` and usable both directly and inside `code_mode`.
  - **Delegation Mode (default, zero extra API key)**: Deterministically filters lockfiles/dist/binaries, groups related files (`foo.ts` + `foo.test.ts`, localized files) into cohesive review bundles (`bundleReviewFiles`), matches built-in security/correctness rules (`SQLi`, `XSS`, `command injection`, `hardcoded secrets`, `NPE`, `async/concurrency races`), and integrates `ocr delegate preview` when the `ocr` CLI is present.
  - **Post-review line/position verifier (`verifyReviewFindings`)**: Parses unified diff hunks, verifies every `file:line` against actual changed lines, snaps minor LLM line drift (≤ 3 lines), flags out-of-diff findings, and sorts by severity.
  - **Native Mode (`mode: "native"`)**: Runs `ocr review --format json` / `ocr scan --format json` when `@alibaba-group/open-code-review` is installed.
- **Built-in Agent Skills**: Added **Open Code Review** and **Open Code Review Delegate** to `packages/adapters/src/builtin-skills.ts`.
- **Optional GitHub Actions PR Reviewer**: Added `.github/workflows/open-code-review.yml`, gated on `secrets.OCR_API_KEY` so PR CI skips cleanly when unset and runs `alibaba/open-code-review@main` automatically when configured.

---

## 10. Performance Optimization (Model Settings, Website, Postgres), Apify Integration & Camoufox Cleanup

### 10.1 Root-Cause Speed Fixes

- **Model Settings (`Main model`) speedup (`apps/api/src/routes/context.ts`)**: Added in-flight promise coalescing plus a bounded 15-second per-user/space TTL cache (with explicit invalidation hook `invalidateChatCatalog`) around `chatCatalog`. Opening Model Settings previously triggered 4–6 simultaneous uncached `catalogForSpace` passes (each querying Postgres, decrypting secrets via Vault, and probing upstream provider catalogs); concurrent calls now share a single pass.
- **Website load speedup (`apps/web/vite.config.ts`)**: Added gzip compression (cached in-memory up to 128 entries via Node `zlib.gzipSync`) and `Cache-Control: public, max-age=31536000, immutable` on content-hashed `/assets/*` in the production preview server — cutting the main JS bundle transfer from ~845 KB uncompressed to ~200 KB and eliminating `no-cache` revalidations on repeat loads.
- **PostgreSQL SSD tuning (InstaBox `rakazo-postgres-1`)**: Tuned `random_page_cost = 1.1`, `work_mem = 16MB`, `effective_cache_size = 1GB`, `maintenance_work_mem = 128MB`, `shared_buffers = 256MB`, and `effective_io_concurrency = 200`, followed by `VACUUM ANALYZE`.

### 10.2 Apify Integration (`apifyApiKey`, Load My Actors, Tools & Skill)

- **Settings & RPC**: Added `apifyApiKey` and `apifyActors` across `packages/contracts/src/service-credentials.ts`, `packages/contracts/src/rpc.ts`, `packages/adapters/src/service-credentials.ts`, `apps/api/src/service-credentials-config.ts`, `apps/api/src/routes/service-credentials.ts`, and `packages/testkit/src/authorization.test.ts`. Added **Apify API token** + **Load my actors** button (`serviceCredentials.fetchApifyActors`) in **Settings → Organization → Service keys**.
- **Built-in Apify Tools (`packages/adapters/src/apify-tools.ts`)**: Added `apify_list_actors`, `apify_run_actor` (sync run + dataset items with `maxItems`/`timeoutSecs` caps and `username/actor` → `username~actor` normalization), and `apify_get_dataset`, wired into `executor.ts` and `code_mode` whenever an Apify token is configured.
- **Built-in Agent Skill**: Added **Apify Actors** to `packages/adapters/src/builtin-skills.ts`.

### 10.3 Camoufox Removal & `aicontrol-browser` Update (InstaBox)

- Removed all Camoufox clones and browser caches from InstaBox (~1.4 GB freed; `/data` dropped to 56% / 8.8 GB free).
- Updated `/data/workspace/aicontrol-browser` to `gogibeta/aicontrol-browser@9f936d9` (low-RAM Gecko prefs + slim dependencies) and restarted cleanly on port `9377`.

---

## 11. Deep Stack Optimizations (Brotli, Compiled Vault/Supervisor, Docker Slimming, `MALLOC_ARENA_MAX=2` & Fresh `aicontrol-browser@a55c4a1`)

- **Brotli + Gzip static asset serving (`apps/web/vite.config.ts`)**: Upgraded the production preview middleware to negotiate Brotli (`br`, quality 6) first with `gzip` fallback and `Cache-Control: public, max-age=31536000, immutable` on `/assets/*`.
- **Compiled `vault` & `sandbox-supervisor` (`apps/vault/package.json`, `infra/sandboxes/supervisor/package.json`)**: Added `build-server.mjs` builds and switched both services from `tsx src/index.ts` to compiled `node --max-old-space-size=256 dist/index.js`, eliminating `tsx` runtime RAM and startup overhead.
- **Docker image slimming & native memory tuning (`infra/compose/Dockerfile`)**: Added `MALLOC_ARENA_MAX=2`, stripped `apps/web/dist/assets/*.map` (~35 MB), `apps/web/e2e`, `packages/testkit`, and unit test files from the runtime image stage.
- **Clean reinstall of `gogibeta/aicontrol-browser@a55c4a1` (InstaBox)**: Removed old browser repo/caches and 891 MB of unused macOS/Windows font packs (`1.3 GB -> 338 MB`), restarted with `MALLOC_ARENA_MAX=2` + `--max-old-space-size=256`.
