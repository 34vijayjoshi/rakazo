# Rakazo / AgentX continuation handoff

Updated **2026-11-29**. This document supersedes the 2026-11-28 handover for current GitHub status. It is written for a fresh coding agent working from a clean clone. It contains no credentials, production identifiers, local machine paths, wallet addresses, account IDs, or private deployment details.

## 0. Read this first

- Repository: `https://github.com/gogibeta/rakazo.git`
- Default branch: `main`
- Current `main` commit verified for this handoff: `571979a1d0020e5a7d5255761228f18d26dfe980`
- This handoff is published on branch `ag/handoff-2026-11-29`.
- The unfinished model-settings work is published as a **non-mergeable WIP checkpoint** on `ag/port-model-settings` at `0138d8e2420f172b97ddd942611a867499cae25b`.
- PRs #160 and #161 are open, green on their exact heads, and **not merged**. They were not covered by the earlier merge authorization.
- No deployment has been performed. Merging never authorizes deployment.
- `AGENTS.md` remains authoritative. Read it before changing code.

## 1. Clone and set up

```bash
git clone https://github.com/gogibeta/rakazo.git
cd rakazo
git fetch origin
git switch ag/handoff-2026-11-29
```

To inspect or continue the unfinished T21 checkpoint instead:

```bash
git switch ag/port-model-settings
```

To start a new task cleanly from current `main`:

```bash
git switch main
git pull --ff-only
git switch -c ag/<task-slug>
```

Required toolchain:

- Node `^24.15.0 || >=26.0.0`; the verified development version was Node 24.15.0.
- pnpm `12.18.0`.

```bash
corepack enable
corepack prepare pnpm@12.18.0 --activate
pnpm install
node --version
pnpm --version
```

For local runtime work, copy `.env.example` to `.env`, generate local-only secrets, and never commit `.env`. Follow `docs/self-host.md` for the current local and Compose instructions.

## 2. Current GitHub state

### 2.1 Merged since the previous handover

| PR | Merge commit | Result |
| --- | --- | --- |
| [#152](https://github.com/gogibeta/rakazo/pull/152) | `88713c7229fc7b6154b1ca99b9d30a8adf934702` | Fixed the browser-barrel `node:crypto` failure on #118. |
| [#118](https://github.com/gogibeta/rakazo/pull/118) | `2934548539c088368fc6abddbae4bad71bce27f3` | Prompt auto-versioning is now on `main`. |
| [#153](https://github.com/gogibeta/rakazo/pull/153) | `ab8cdadb195795cc96553dd99e93b2765b7ce07c` | Mobile app and mobile build/release machinery removed. |
| [#154](https://github.com/gogibeta/rakazo/pull/154) | `62c074ebaf554d75793e93c9bc206256f28f44ab` | Drex redacts secrets before decide. |
| [#155](https://github.com/gogibeta/rakazo/pull/155) | `510641c42e0e6667d35d9ad907fc06caf1e65501` | Default-model and subagent-role changes ask first. |
| [#156](https://github.com/gogibeta/rakazo/pull/156) | `17ebdffe3ab3b5cd25db0b224488b9aadeb89eab` | Combined search reports per-source status. |
| [#157](https://github.com/gogibeta/rakazo/pull/157) | `b22b00ac1b66a20dbadbf42723dffeaaac7ce93c` | Wallet skill text safety fix. |
| [#158](https://github.com/gogibeta/rakazo/pull/158) | `571979a1d0020e5a7d5255761228f18d26dfe980` | Vault credential requests use private HTTPS endpoints. |
| [#159](https://github.com/gogibeta/rakazo/pull/159) | `cfd4b1c666936fe2d5314cee6f19a306d7b0d8b1` | Sign-in rate limiting is configurable outside production. |

The earlier merge order (#152, then #118, then #153–#158 as green) has been completed. Do not treat those PRs as pending.

### 2.2 Open and green, but not authorized for merge

| PR | Branch | Exact head | Checks | State |
| --- | --- | --- | --- | --- |
| [#160](https://github.com/gogibeta/rakazo/pull/160) | `ag/port-attachment-types` | `333c82ca64675bff481980aaa81374b994a35941` | 28 success, 5 skipped | Open, mergeable, green, no review comments |
| [#161](https://github.com/gogibeta/rakazo/pull/161) | `ag/port-api-worker-memory` | `ff0a4d3bc624283cce3587aea5c795ffe506e8ab` | 31 success, 4 skipped | Open, mergeable, green, no review comments |

Both PRs received the required repeated observation with no bot signal. They remain unmerged because the existing authorization covered #152, #118, and #153–#158 only.

### 2.3 Older merged work that may still await rollout

PRs #146–#151 were previously merged but not confirmed live. PRs #152–#159 are also merged code, not proof of deployment. Verify rollout status with the owner; never infer it from a green merge.

The previous handover reported 62 of 107 plan items complete. Merging #152/#118 closes the remaining #118 fix path, and merging #154–#157 closes the K3–K6 code work, but no fresh item-by-item audit was run after those merges. Do not publish a new completion total without re-auditing the plan.

## 3. Work completed in this continuation

### T18 — attachment types

Implemented upstream #6468, #5196, and #5095 for web chat:

- Word and PowerPoint attachments.
- HEIC/HEIF and QuickTime/3GP media.
- RAR and 7z archives.
- Mobile hunks were skipped because the mobile app is removed.

Result: PR #160, green and open.

### T19 — configurable sign-in rate limiting

Implemented upstream #6549 as a deployment toggle without broadening the auth change.

Result: PR #159, merged.

### T20 — API/worker memory reduction

Implemented upstream #6974 on `ag/port-api-worker-memory`.

Key changes:

- Preserved source-map mappings while removing embedded `sourcesContent`.
- Prebuilt the page runtime during server bundling.
- Loaded `esbuild` and `jsdom` dynamically only when needed.

Measured parent-process RSS:

| Stage | API before | API after | Worker before | Worker after |
| --- | ---: | ---: | ---: | ---: |
| Idle | 271.27 MiB | 226.25 MiB | 225.17 MiB | 186.79 MiB |
| Controlled logged stacks | 356.12 MiB | 309.01 MiB | 282.99 MiB | 243.01 MiB |
| Page-runtime request, parent only | 356.82 MiB | 311.07 MiB | 283.63 MiB | 242.77 MiB |

The API process tree after the page-runtime request measured `394.22 → 311.07 MiB`. The page-runtime asset remained byte-identical: 427,540 bytes, ETag `"page-runtime-Z3uSkq_4m4-hcrBuNbwgfd"`, SHA-256 `677b9292aff89b8fa172b06e35bc207ddca659f9b21171f9c77718e08a203d62`.

Result: PR #161, green and open.

### T21 — model-settings pack

Only a partial foundation exists. It is committed as WIP so another agent can inspect or continue it. Biome formatting has been applied, but it has not been typechecked, tested, reviewed in a browser, opened as a PR, or approved for merge.

## 4. Upstream port queue

| Task | Upstream | Current state |
| --- | --- | --- |
| T17 | #5398 configurable approval window | **Pending.** No branch or PR exists. Port only configurability; the fork already has approval expiry. |
| T18 | #6468, #5196, #5095 attachment types | **Code complete.** PR #160 open and green. |
| T19 | #6549 sign-in rate limiter | **Complete.** PR #159 merged. |
| T20 | #6974 API/worker memory cut | **Code complete.** PR #161 open and green. |
| T21 | #4413, #5463, #5361, #5360 | **Partial WIP.** #4413 foundation only; #5463 and #5361 not ported; #5360 requires a separate run-ancestry prerequisite. |
| T22 | #6814 option cards | **Pending.** |
| T23 | #5096 zero-data-retention toggle | **Pending.** |
| T24 | #6584 passing facts memory, plus #6543 if clean | **Pending.** Preserve the existing outside-content save confirmation guard. |
| T25 | #6576, #6629, #6598 routine lifecycle | **Pending.** |
| T26 | Protected-browser hardening | **Held.** Do not start until sequenced with vault hardening. |
| T27 | #6707 bots through API/MCP/CLI | **Held.** Do not start until the wallet/vault line settles. |

General upstream-port rules:

- Verify first whether equivalent behavior already exists on `main`.
- Fetch the exact upstream PR diff; do not approximate it.
- Skip every mobile hunk.
- Use one branch per feature pack and one commit per upstream task.
- Run touched tests locally, then use exact-head CI as the test machine of record.
- Record any skipped hunks and why.

## 5. T21 exact technical handoff

### 5.1 Scope decision

Use one model-settings PR with separate commits for:

1. #4413 per-model settings.
2. #5463 default thinking level.
3. #5361 cached input tokens.

Handle #5360 routine usage in a separate follow-up PR because the required delegated-run ancestry does not exist locally.

### 5.2 WIP checkpoint

- Branch: `ag/port-model-settings`
- WIP commit: `0138d8e2420f172b97ddd942611a867499cae25b`
- Base: `571979a1d0020e5a7d5255761228f18d26dfe980`
- Status: non-mergeable, unverified, no PR.

Inspect the complete file list and diff with:

```bash
git switch ag/port-model-settings
git show --stat --oneline 0138d8e2420f172b97ddd942611a867499cae25b
git show 0138d8e2420f172b97ddd942611a867499cae25b
```

### 5.3 Already implemented in the WIP

Contracts and exports:

- `ModelSettingsSchema`, `ModelSettingsSaveSchema`, and `MAX_MODEL_SETTINGS_PER_CONNECTION`.
- Encrypted `modelSettings` on model credentials.
- Catalog `defaultCapabilities`, `contextWindow`, and `maxTokens`.
- `saveModelSettings` RPC contract.
- Core, UI, and adapter export surfaces.

Encrypted model-secret storage:

- Per-model `models` map inside every stored secret kind.
- Null-prototype parsing so special model IDs cannot mutate object prototypes.
- Empty per-model entries are preserved when they intentionally suppress legacy defaults.
- OAuth serialization preserves model settings.
- Plain API keys remain plain until per-model settings require structured storage.

Settings resolution:

- Own model settings take precedence over legacy connection defaults.
- Known catalog models keep catalog-authoritative image and reasoning capabilities.
- Compatible endpoints and live-only models can use explicit capability settings.
- Empty own entries suppress inherited legacy values where appropriate.
- Live catalog entries expose per-model image, reasoning, thinking-level, context, and output-limit settings.

Credential lifecycle:

- OAuth refresh persists through `persistRefreshedModelCredential` and `updateStoredModelSecret`.
- Reconnect retirement reads and preserves the current settings copy.
- Retirement uses the source secret ID/ciphertext as a compare-and-swap fence and retries when a settings save wins.
- Pooled-key overlays inherit the active connection's per-model settings.
- The old max-token-only refresh/retirement persistence path was removed from the main run path.

Runtime and catalog behavior:

- Runtime model resolution only applies saved capabilities to unlisted fallback models, not known catalog cards.
- Explicit compatible-endpoint image `false` overrides operator-declared vision.
- Model-connect preserves settings across reconnect and compatible-model replacement.
- Connection-level thinking is no longer treated as the current model's effort; #5463 must add the correct precedence.

Reusable UI and form foundations:

- `packages/core/src/model-settings-form.ts` and tests.
- `packages/ui-web/src/model-settings-fields.tsx` and tests.
- New web model-settings panel/provider-page files.
- Adapter model-settings and credential-refresh tests.

No mobile files were touched.

### 5.4 Missing before #4413 is complete

API:

- Implement `saveConnectionModelSettings` in `apps/api/src/model-credentials.ts`.
- Add the expected source-secret ID/ciphertext conflict fence to credential input and the serializable transaction.
- Return a conflict instead of overwriting a newer settings copy.
- Validate model membership, default-limit/output-room rules, and the 200-settings limit.
- Add reconnect-setting preparation and preservation.
- Wire the RPC handler in `apps/api/src/routes/models.ts`.
- Update `apps/api/src/routes/context.ts` and `apps/api/src/thread-image-admission.ts` to use resolved per-model settings.
- Update `apps/api/src/team-chat-judge.ts` to the new retirement signature and settings-preserving OAuth persistence.
- Update affected API tests, including backups, router, and image admission.

Web/core:

- `apps/web/src/pages/model-settings/provider-page.tsx` imports `SettingsListRow` from `providers-section.tsx`, but that symbol is not exported.
- `apps/web/src/pages/ModelSettingsOverlay.tsx` neither imports nor renders the new panel/provider page, so the screens are unreachable.
- Port `apps/web/src/pages/model-settings/use-model-settings.ts` and the shared-row changes in `providers-section.tsx`.
- Port the remaining hooks, components, and contract dependencies referenced by the new model-settings pages.
- Finish onboarding, routine, and bot-panel integration.
- Remove upstream-only collateral that does not exist in this fork.
- Clean unused imports and upstream comment blocks that violate local style.
- Add or update web E2E coverage for the changed screen.
- Run the UI declutter review from a real screenshot.

Known compile blockers:

- `apps/api/src/team-chat-judge.ts` still calls `retireToReconnectMarker` with the old max-token argument and still contains the old max-token-only OAuth persistence closure. The function now accepts four arguments.
- `apps/web/src/pages/model-settings/provider-page.tsx` imports a non-exported `SettingsListRow`.

Known runtime/conformance gaps:

- `models.saveModelSettings` is declared and called by the new panel, but `apps/api/src/routes/models.ts` has no handler.
- The new model-settings screens are not reachable from `ModelSettingsOverlay.tsx`.

Other compile errors are unknown because no typecheck has run.

### 5.5 #5463 required thinking precedence

Implement exactly:

1. Explicit run, bot, or role choice.
2. The model's own saved thinking level.
3. The connection level only when the connection's own default model is the selected model.
4. `"medium"` for reasoning-capable models; `"off"` for non-reasoning models.

The WIP removed the old connection-level fallback, so this port is required to restore correct behavior. It still stores only boolean `reasoning` and renders a "Supports thinking" checkbox. Add per-model `thinkingLevel`, shared saved/default-level resolution, a thinking-level picker, and propagation through runs, the engagement judge, credit routing, computer fallback, bots, and routines. Mobile remains out of scope because the app was removed.

Upstream merge commit: `dea1a69ad5ad986f2b7d881bcda09de30b0f9209`.

### 5.6 #5361 required cached-token accounting

- `cachedTokens` is nullable.
- If any call in an aggregate lacks a measurement, the aggregate cached-token value is unknown.
- A measured zero is known only when `totalTokens` is non-null.
- A plain Prisma `_sum` cannot express these semantics; use an explicit aggregate/query strategy and deterministic tests.

Expected touch points include `apps/api/src/routes/content.ts`, `apps/web/src/pages/settings/UsageSettingsPanel.tsx`, `packages/contracts/src/billing/usage.ts`, and their tests.

Upstream merge commit: `4fb3cdcfb3d13a37b64545f1f8258e5beb69a3ec`.

### 5.7 #5360 separate prerequisite

The local schema has no `Run.delegatedFromRunId`. `continuesRunId` is not equivalent. The fork also lacks `usage.breakdown`, the related contracts/filters, and routine usage UI.

A separate task must add real delegated-run ancestry writes, a backward-compatible migration, contracts, API filtering/aggregation, and UI before routine usage can be ported.

Upstream merge commit: `0cd93f634e3b5c0a403c0b8bf402ff877c749a41`.

### 5.8 #4413 reference

Upstream merge commit: `12798a27bbfed061ea030fab0487786aadfcee79`.

Fetch the exact diff when continuing:

```bash
gh pr diff 4413 --repo elie222/rakazo
gh pr diff 5463 --repo elie222/rakazo
gh pr diff 5361 --repo elie222/rakazo
gh pr diff 5360 --repo elie222/rakazo
```

### 5.9 T21 completion checklist

- [ ] Fix both known compile blockers.
- [ ] Finish API save/reconnect/conflict fencing.
- [ ] Wire the RPC and all model-settings consumers.
- [ ] Finish web integration and dependencies.
- [ ] Add #5463 thinking precedence and tests.
- [ ] Add #5361 cached-token accounting and tests.
- [ ] Verify settings survive OAuth refresh, reconnect retirement, pooled keys, and connection replacement.
- [ ] Verify unreadable secrets fail safely instead of destroying settings.
- [ ] Verify catalog authority for known models and explicit capability control for compatible/live models.
- [ ] Run touched tests, typechecks, Biome, and web build.
- [ ] Review the changed screen in a browser and apply the UI declutter checklist.
- [ ] Commit each upstream task separately.
- [ ] Push, open one PR, and watch exact-head CI plus review bots to completion.
- [ ] Do not merge without new explicit approval; the earlier merge authorization does not cover T21.

## 6. Remaining 107-item plan status

This is a condensed status map, not a replacement for the original plan text. Owner-blocked items stay blocked until the owner decides.

| Area | Status |
| --- | --- |
| M1–M3 | Done. |
| M4 | Standing owner-decision list. |
| M5 | Blocked pending owner acceptance of live-host RAM baseline measurements. |
| M6 | Pending owner-hands disk cleanup before large image pulls. |
| M7 | Done. |
| Steps 1–3 | Done: wallet soft-delete/restore, password re-wrap, legacy key readability. |
| Steps 4–9, 11 | Done. |
| Step 10 | Pending. Spec is not in the repo; recover it before building. Gates Step 18. |
| Step 12 | Done through merged #152 and #118. |
| Step 13 | Done through merged #154–#157. |
| Step 14 | Done: Camofox base-image probe passed on x86_64 and arm64. |
| Step 15 | Pending. Restart from `main`; old uncommitted work is disregarded. Depends on M6. |
| Step 16 | Pending after Step 15. |
| Step 17 | Pending after M5. |
| Step 18 | Blocked by Step 10. Gates Steps 19–22. |
| Step 19 | Pending after Step 18. |
| Step 20 | Pending after Step 18. Add run checkpoints and chain-key links. |
| Step 21 | Partly done. Claim guard merged; `remember` extension remains after Step 18. |
| Step 22 | Pending after Steps 18/20/21 and owner decisions OD-d/OD-e. |
| Step 23 | Frozen and optional. Rebuild from `main` only if the owner asks. |
| Steps 24–25 | Live acceptance/benchmark work, not a coding-agent task. |
| Step 26 | Pending after Step 16 and OD-f. |
| Step 27 | Blocked on owner decision for vault ingress proxy location. Security-class, solo PR. |
| Step 28 | Disregarded old WIP. Restart after Step 27; driver interface and intent/binding approval scope. |
| Steps 29–30 | Done in merged #150/#151; rollout not confirmed. |
| Step 31 | Pending after Step 28 and OD-a. |
| Step 32 | Pending after Step 27, passkey decision, and OD-j. Security-class, solo PR. |
| Steps 33–34 | Pending after Steps 31/32. |
| Step 35 | Pending owner-hands re-seal after Step 33 is stable. |
| Step 36 | Pending after Step 35 and OD-g. |
| Steps 37–45 | Pending Camofox migration chain; respect dependencies and rollback gates. |
| Steps 46–48 | Pending Rust gates, M5, and OD-g. |
| Steps 49–56 | Pending non-EVM chain drivers after Steps 28/32/33. |
| Step 57 | Pending. Recover the item-level remainder before starting. |

## 7. Owner-only decisions and owner-hands

An agent must never decide these:

- Rollout approval for any merged PR.
- Merge approval for PRs #160, #161, the T21 WIP/future PR, or any other PR outside the completed #152/#118/#153–#158 authorization.
- Vault ingress proxy location for Step 27.
- Passkey approval over the intent hash for Step 32.
- OD-a: mainnet policy.
- OD-d/OD-e: live run-view choices.
- OD-f: sysmon act-mode approval.
- OD-g: RSS/RAM threshold for Rust conversions.
- OD-h: branch protection on `main`.
- OD-i: hardware-wallet support.
- OD-j: wallet unlock grant TTL.
- OD-k: default backup model chain.
- Whether the existing live-host baseline satisfies M5.

Owner-hands only:

- Live wallet signing or broadcast tests.
- Step 35 wallet re-seal.
- Production disk cleanup under M6.
- Production secret/connector entry or rotation.
- Revocation of any exposed credential.
- Deployment environment changes and rollout/restart windows.
- Live acceptance checks that require the owner in the app.

## 8. Non-negotiable working and security rules

- Never merge without full CI green on the exact head and a read of the full diff.
- Wait for review bots and answer every actionable comment. After the last push or reply, run a full watch again.
- If no bot has ever appeared, require two consecutive observations separated by a full wait.
- Never resolve review threads without explicit owner approval.
- Wallet, security, and auth changes go solo on their own branch and PR with extra review.
- One commit per task; small related packs may share a branch/PR.
- Signing happens only inside the vault signer. The model/agent and the rest of the system must never see keys or seeds.
- Adding a wallet or chain must ask which chain system it is; never silently assume EVM.
- `fill_wallet` is forbidden as a live path.
- Never run live signing or broadcast tests.
- Never use `SELECT *` on `deployment_settings`; it can print sealed ciphertext.
- All keys and tokens are entered by the owner in secure app settings, never in chat, plain files, or third-party models.
- This is a public repository: no secrets, `.env` files, private URLs, personal/customer data, production data, local paths, hostnames, account identifiers, or machine identifiers in tracked content or PR text.
- Do not resurrect mobile code. Skip mobile hunks in upstream diffs.
- Do not use the frozen boxes' uncommitted work. Start from `main`.
- Keep heavy checks sequential on small machines; do not run full suites concurrently.
- A test run with zero tests is a harness failure, not a pass.
- Do not run the desktop Playwright suite on a maintainer machine as routine verification; CI owns that job.
- Format with Biome. Never run Prettier.
- Use top-level `import type`; never inline type imports.
- Keep provider/model-specific details in adapters and composition roots.
- Do not require a hosted vendor for the core product.
- Load optional heavy packages with dynamic `import()` only when configured.
- Feature PRs do not run `intl:extract` or edit translation catalogs.
- Do not edit `CHANGELOG.md` in feature PRs.
- UI changes require a real screenshot review with the UX declutter checklist and a web build.
- Keep tests deterministic and offline by default.
- Use fake placeholders in tests and documentation.

## 9. Deployment and rollout rules

Merging does not deploy. Rollout happens only on the owner's word.

1. Verify the published image's creation timestamp is after the merge time.
2. Deployment Compose files do not update automatically with image pulls. Any new environment passthrough must be added manually on the deployment host after making a backup.
3. Verify configuration inside containers using booleans only, never secret values.
4. Warn the owner before every rollout or restart window.
5. Verify the feature live and tell the owner exactly where to click.
6. Complete the owed disk cleanup before a large image pull.

## 10. Suggested order for the next coding agent

1. Read `AGENTS.md` and this handoff.
2. Confirm whether the owner wants to continue `ag/port-model-settings` or restart T21 from `main`.
3. If continuing, fix the known API blocker and finish #4413 first. If restarting, discard the WIP by creating a fresh branch from `main`; do not reset or delete the published WIP branch.
4. Add #5463 and #5361 as separate commits, verify the whole pack, and open one T21 PR.
5. Scope #5360 separately with real delegated-run ancestry.
6. Complete T17, then T22–T25, one feature pack at a time.
7. Leave #160 and #161 unmerged until the owner explicitly authorizes them.
8. Keep T26/T27 held.
9. Resume the larger plan only when its owner decisions and prerequisites are cleared.
10. Never deploy from a coding task.

## 11. Extra instructions carried forward from the owner

- Open PRs for completed tasks, push every task branch, and create one commit per task.
- The earlier merge authorization was limited to #152, then #118, plus #153–#158 as they became green. That queue is complete.
- Continue authorized work without routine confirmation; pause only for decisions explicitly reserved for the owner.
- The current request changed the immediate plan: pause the unfinished T21 implementation and publish this handoff so another agent can continue.
- The T21 WIP is a checkpoint, not a completed task or a merge candidate.
- Do not merge, deploy, resolve threads, perform live wallet actions, or make owner-only decisions from this handoff.
- The next agent should use the clone and branch commands above and treat GitHub as the source of truth for current PR state.

## 12. Quick definition of done for any new task

- [ ] Branch starts from current `main` unless the task explicitly builds on another approved branch.
- [ ] Diff is public-safe and contains no unrelated changes.
- [ ] Touched tests pass locally; zero-test runs are rejected.
- [ ] Typecheck and Biome pass for touched workspaces.
- [ ] Web build passes for web changes.
- [ ] UI changes are verified in a browser and decluttered.
- [ ] One commit per task with a public-safe message.
- [ ] Branch is pushed and PR opened when authorized.
- [ ] Exact-head CI is fully green.
- [ ] Review bots have completed and every actionable comment is answered.
- [ ] A full watch occurred after the final push or reply.
- [ ] Merge happens only with explicit authorization for that PR.
- [ ] Deployment remains a separate owner action.
