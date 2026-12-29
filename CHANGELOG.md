# Changelog

All notable changes to **Team-Hub** are documented in this file.

## [Unreleased]

### 1.1.0-rc.2

- Start with a Lead, PM and generalist. Assign a ready ticket to add a supported specialist and reuse their workspace on later requests.
- Require an explicit decision scope on new MCP tickets. Hold consequential work for an owner choice in Orca. Approval is tied to the task and its assignment.
- Turn repeated findings across three adjacent five-ticket reviews into proposals. PMs can adopt or revoke project checklist items. Only the owner can request a plan for changes to global rules, access, models or architecture.
- Upgrade the local ledger to schema 6 and MCP to 1.5.0. Existing tasks keep their prior state.


### Team model 1.1.0-rc.1

- Store Lead request origins and address the outbox per conversation. Validate worktrees, retain ambiguous deliveries and keep human decisions attached to the original chat.
- Add concise role guides for requirement interviews, specs, ticket breakdown and independent retrospectives. Reuse one retrospective conversation per project after five new completions.
- Support artifacts with verifiable references and review notes. Add a market, pricing and growth template.
- Migrate existing ledgers to schema 5 without replaying historical completions. The MCP schema is now 1.4.0. Web Lead mode exposes only Lead tools.
- Gate web returns on a registered conversation in the dedicated agent-owned ego-browser space. Hold drafts, busy windows and uncertain receipts.


### Orca chat continuity
- Follow the bound chat ID across in-place agent, model and effort changes in the sidebar, Web Board and MCP. Keep launch presets separate and avoid rotating a worker for a change already applied inside Orca.
- Hold queued deliveries while a switch is pending or the primary chat is waiting for human input. Keep the original binding when an open chat briefly rejects mail during handover.
- Deduplicate chats across panes, exclude terminal IDs from chat selection, and ignore stale native handles and pre-switch quota errors. Older Team-Hub databases gain an optional launch preset snapshot on first use.

## [1.0.3] - 2026-12-13

### 2-Tier Merged PM Governance (`merged_pm`)
- **Single-Chat Governance When No `lead` Exists**: Whenever a project has no active `lead` member (either via `lite_tool` 3-role preset, unchecking `lead` during provisioning, or deleting `lead` later), Team-Hub automatically enters `governance_mode: "merged_pm"`. `pm` inherits `epic_manage(create/finalize_review)`, `decision_record(add/supersede)`, and `task_arbitrate(resolve)` authority while strict 3-tier separation remains untouched whenever an active `lead` exists.
- **Leaner 3-Role `lite_tool` Template**: Streamlined `lite_tool` to 3 roles (`pm` 总控兼负责人 + `builder` + `qa_review`) so lightweight scripts, reconciliation dashboards, and internal tools need only one governance chat while preserving independent cross-model blind review.
- **End-to-End Routing & UI Parity**: Updated Orca worker wake/escalation/backlog routing, auto human-decision detection, `notify_role("lead")` rerouting, startup prompts, and sidebar panel badges (`⚡ 兼总负责人`) to adapt seamlessly between 3-tier and 2-tier merged modes.

## [1.0.2] - 2026-12-13

### New Project Template
- **Lightweight Small-Tool Template (`lite_tool`, 4 roles)**: Added a lean 4-role template (`lead`, `pm`, `builder`, `qa_review`) purpose-built for automation scripts, reconciliation/data tools, CLIs, bots, and lightweight internal apps — eliminating unnecessary frontend/UI/SEO/ops roles while preserving independent testing and cross-model read-only code review.
- **Web Board Provision Dialog Parity**: Aligned Web Board role checkboxes with `default_checked` metadata from `templates.js`.

## [1.0.1] - 2026-12-12

### Orca Community Plugins Marketplace
- **Marketplace Listing Ready**: Removed deprecated `publisher` field from `orca-plugin.json` (derived automatically from GitHub owner `pople5201`), added `author`, `repository`, `homepage`, square app `icon` (`docs/assets/icon.png`), 16:9 `cover` (`docs/assets/orca-cover.jpg`), and `screenshots` (`orca-workspace-demo.png` & `web-board-demo.png`).
- **One-Click Install Docs**: Documented Orca Community Plugins Marketplace & Git URL (`https://github.com/pople5201/Orca-agent-team-hub#v1.0.1`) installation in `README.md` and `README.en.md`.

### Reliability & Bug Fixes
- **Fixed `保存并开新对话` (`saveMemberProfile`) no-op in Orca Sidebar**: Stripped `undefined` properties via `toJsonSafe()` before `orca.plugin.request(...)` so Orca's strict `z.json()` IPC validator accepts non-governance worker profiles; pinned `#notice` toast to sticky viewport top with loading states and added regression test coverage.
- **Eliminated `Team-Hub 邮箱不可用` & Stale Worker Wakes**: Added explicit one-way dispatch hints to handoff prompts and `SKILL.md` so agents never call `orca orchestration reply/send` against synthetic `team_hub`; pruned obsolete `TASK_SUBMITTED` / `TASK_CROSS_REVIEWED` deliveries for workers once a task leaves `IN_REVIEW` (approved/merged/cancelled).

## [1.0.0] - 2026-12-09

### Highlights
- **Plug-and-Play Orca v2 Plugin**: Zero hardcoded local paths in `orca-plugin.json`; automatic `~/.team-hub/mcp-entry.mjs` bootstrap and `SKILL.md` synchronization on activation or `./scripts/install.sh`.
- **Zero-Dependency Local Ledger**: Built directly on Node 22+ `node:sqlite` (WAL mode + `BEGIN IMMEDIATE` transactions) and pure ESM — no `npm install` or native compilation.
- **3-Tier Orchestration State Machine**: `Lead → PM → Functional Workers` with 3-level identity verification (`.agent-role` > Git branch > env), DAG dependency cycle detection, lease TTL auto-reclaim, `max_retries` circuit breaker (`NEEDS_LEAD`), cross-model blind review (`cross_review`), and persistent `VETO` decision ledger.
- **Role × Model Decoupling**: 4 built-in project templates (`web_site`, `software_dev`, `research_intel`, `content_studio`), custom role creation, and live runtime agent/model/effort discovery.
- **Single Primary Session Reuse & Coalesced Delivery Queue**: Durable `pending_deliveries` table batches handoff notifications while a target role is busy and drains automatically on idle.
- **Refined Dual UI**:
  - Adaptive Light/Dark Orca sidebar panel (`src/plugin/panel.html`)
  - Full-screen Obsidian Glass Web Dashboard (`src/daemon/web-server.js`, default `http://127.0.0.1:3888`)
- **Optional Switchable Web-Lead Companion**: `extras/web-lead-proxy/` with zero-dependency read-only code/git inspector MCP (`lead-readonly-mcp.mjs`) and SSE proxy launcher.
- **Guarded GitHub Sync**: `scripts/sync-github.sh` with automated privacy/secret scanning and test gate.
