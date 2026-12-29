# Changelog

All notable changes to **Team-Hub** are documented in this file.

## [1.1.0] - 2026-12-29

### Local security and privacy

- Address the two blockers in [Orca directory review #1](https://github.com/pople5201/Orca-agent-team-hub/issues/1). The embedded Web Board starts on demand and generates a new random credential on each start. A one-time panel link expires after 60 seconds. API access requires authentication, including health and image requests. Cross-origin requests and query-string credentials are rejected.
- Remove the HTTP endpoints for listing or deleting provider sessions and restarting MCP processes. Use the Orca panel for those actions. Standalone servers require `TEAM_HUB_TOKEN` and a loopback address.
- Make external skills opt-in per destination. Installation and activation no longer copy skills. The panel can remove unmodified originals and protects custom files. The MCP launcher follows the active package, ignoring older launch targets and external overrides.
- Document read-only Orca database access and the effects of user-initiated history cleanup in both installation guides.

### Team workflow

- Start with a Lead, PM and generalist. Add specialists as tasks become ready. Existing teams keep their members.
- Return each result to its originating Lead chat. Hold busy conversations and use an available same-project fallback if the original disappears. Follow in-place Orca model changes without rebinding.
- Clarify requirements, split work into verifiable tickets and accept code, prototypes, research or price comparisons. Require `decision_scope` for new MCP tickets and an explicit owner decision for consequential work.
- Review each batch of five completed tickets independently. Recurring issues in three consecutive batches can lead to reversible project checklist items. Only the owner can request plans for global rules, permissions, model or architecture changes.

### Upgrading

Back up the ledger and enable only one copy. Existing tasks keep their state during migration to schema 6. Reconnect older chats for MCP 1.5.0. The sidebar and health API now report the plugin manifest version.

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
