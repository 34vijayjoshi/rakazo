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
