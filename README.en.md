<div align="center">
  <img src="docs/assets/hero-banner.png" alt="Team-Hub — Multi-Model AI Dev Team Orchestration Ledger" width="100%" />

  <h1>Team-Hub</h1>
  <p><strong>Run a team of AI agents from the Orca conversation you already use.</strong></p>
  <p>
    Core team · On-demand specialists · Owner approval for consequential decisions
  </p>

  <p>
    <a href="https://orca.dev/plugins/pople5201/orca-agent-team-hub"><img src="https://img.shields.io/badge/Orca-Listing%20status-4f46e5?style=flat-square" alt="Orca listing status" /></a>
    <a href="https://github.com/stablyai/orca"><img src="https://img.shields.io/badge/Built%20for-Orca%20%3E%3D1.4.276-6366f1?style=flat-square" alt="Built for Orca >=1.4.276" /></a>
    <a href="https://github.com/pople5201/Orca-agent-team-hub/releases"><img src="https://img.shields.io/github/v/release/pople5201/Orca-agent-team-hub?style=flat-square&color=4f46e5" alt="GitHub Release" /></a>
    <a href="https://github.com/pople5201/Orca-agent-team-hub/actions/workflows/ci.yml"><img src="https://github.com/pople5201/Orca-agent-team-hub/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-6366f1.svg?style=flat-square" alt="License: MIT" /></a>
    <img src="https://img.shields.io/badge/Node.js-%3E%3D22.5-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js >=22.5" />
    <img src="https://img.shields.io/badge/Dependencies-Zero%20Native%20Deps-0ea5e9?style=flat-square" alt="Zero Dependencies" />
    <img src="https://img.shields.io/badge/PRs%20%26%20Feedback-Welcome-f59e0b?style=flat-square" alt="PRs Welcome" />
  </p>

  <p>
    <a href="README.md">简体中文</a> · <strong>English</strong> · <a href="https://github.com/pople5201/Orca-agent-team-hub/releases">Releases</a> · <a href="https://github.com/pople5201/Orca-agent-team-hub/discussions">Discussions</a>
  </p>
</div>

## Bring an idea to one conversation. Get the team's answer there.

Team-Hub organizes Orca conversations into a small team. **You set the direction. The Lead clarifies what matters. The PM gets it done.**

| Who | What they do |
| --- | --- |
| You | Describe the outcome, make consequential decisions and check the final result. |
| Lead | Ask the questions that could change the plan and recommend a course of action. |
| PM | Assign work, check evidence, request corrections and report back to the conversation that asked. |
| Specialists | Produce the prototype, implement the change, collect sources or verify the numbers. |
| Independent reviewer | Look at every five completed tickets together and flag recurring causes of rework. |

**Why separate the Lead and the PM?** Suppose you ask whether to match a competitor's lower price. The Lead asks whether the plans have the same benefits and whether the discount expires after a month. The PM assigns research, normalization and verification. You get a comparable price table with sources and a recommendation. Changing live prices requires a separate decision.

**Start small.** The core team template starts with a Lead, a PM and a generalist. When the PM assigns a ready ticket to an eligible specialist, Team-Hub can create the missing workspace and open a chat. Future tasks reuse it. Existing teams keep their roles.

**Switch conversations freely.** Start work in A, then discuss another idea in B. Replies wait for A if it is busy. If A disappears, the most recently used available Lead conversation in that project can receive the result.

**Check every ticket. Improve the process every five.** Three consecutive retrospective batches with evidence of the same problem generate a proposal. The PM can adopt or revoke local checklist items. Changes to permissions, models, architecture or global rules require the owner to decide.

[Workflow and examples in Chinese](docs/team-decisions.md) · [Feedback](https://github.com/pople5201/Orca-agent-team-hub/issues)

**[Download v1.1.0](https://github.com/pople5201/Orca-agent-team-hub/releases/tag/v1.1.0)** · [Install in Orca](#installation) · [Local data and permissions](#local-data-and-permissions)

---

## 🖼️ Live Workspace & Dashboard Previews

### 1. Orca 3-Pane Multi-Model Workspace + Sidebar Plugin

**Left**: Auto-grouped Git Worktree hierarchy (`Lead` + `PM` ↳ specialist workers across Claude / Codex / Gemini). **Center**: Live PM/worker chat invoking `team-hub` MCP tools (`team_status`, `task_review`, `task_merge`). **Right**: Native **Team-Hub** orchestration sidebar with real-time KPIs, Epic progress, auto-wake toggles, primary-session reuse, and switchable Web-Lead bridge:

<div align="center">
  <img src="docs/assets/orca-workspace-demo.png" alt="Team-Hub in Orca 3-Pane Workspace Preview" width="100%" />
</div>

### 2. Full-Screen Local Web Dashboard (Obsidian Glass)

Open the full-screen Web Board from the sidebar. It starts on demand and listens on loopback only.

<div align="center">
  <img src="docs/assets/web-board-demo.png" alt="Team-Hub Web Dashboard Preview" width="100%" />
</div>

### Switching agents in the same Orca chat

When Orca keeps the chat ID, you can switch the agent, model or reasoning effort without rebinding. The sidebar and Web Board show the current selection. Hover over the agent label to see the launch preset. Complete or cancel a pending switch in Orca. Deliveries stay queued during that transition and while the primary chat waits for human input. PMs and workers can explicitly replace their primary chat. Lead chats can coexist.

Compact `team_status` reports the current `agent`, `model` and `effort`. Full status and `decision_record(action="list_members")` expose `session_runtime`, with a separate `staged_target` for pending changes. The `preferred_*` fields remain launch presets. If session metadata is unavailable, Team-Hub falls back to the binding snapshot or preset.

---

## 🔥 What Problems Does It Solve?

| Common Multi-Agent Pain Point | Naive Prompt / Swarm Scripts | Team-Hub Approach |
| :--- | :--- | :--- |
| **Parallel edits overwriting each other** | Multiple agents share one directory | Isolated **Git Worktree + branch + `.agent-role` anchor per role**; PM exclusively merges into `integration_branch` |
| **Role boundary drift & self-review** | Soft prompt instructions only | **3-tier authoritative identity chain (`.agent-role` > branch > env)** enforced inside MCP; `cross_review` hard-blocks self-review |
| **Crashes, stalls & infinite retry burn** | Ephemeral chat memory | **SQLite WAL atomic ledger + TTL lease sweep + `max_retries` circuit breaker** escalating to `NEEDS_LEAD` |
| **Repeating previously rejected designs** | Re-explaining history every chat | Persistent **`VETO` decision ledger & per-role memory cards** injected automatically on `task_claim` |
| **Runaway window/tab spawning** | Spawns a new session on every ping | **Per-chat Lead replies, PM and worker chat reuse, and a `pending_deliveries` queue** drained cleanly when target goes idle |
| **Painful setup & native build failures** | Manual config editing & C++ sqlite builds | **Zero npm dependencies (Node 22 built-in `node:sqlite`) + portable `~/.team-hub/mcp-entry.mjs` + optional `SKILL.md`** |

---

## 🏛️ Architecture

```mermaid
flowchart LR
  User(("Human")) <--> Lead["Tier 1: Lead\n(Architecture, VETO, Arbitration)"]
  Lead <--> PM["Tier 2: PM\n(Task DAG, Gate Review, Integration Merge)"]

  subgraph Core["Team-Hub Local Ledger (Node 22 + SQLite WAL + Stdio MCP)"]
    DB[("SQLite WAL")]
    MCP["Stdio MCP Server (11 tools)"]
    UI["Orca Sidebar + Local Web Board"]
    MCP <--> DB
    UI <--> DB
  end

  subgraph Workers["Tier 3: Functional Workers (Isolated Git Worktrees · Any Model)"]
    W1["ui_design / frontend"]
    W2["backend / core_be"]
    W3["ops_release / qa / custom"]
  end

  PM <--> W1
  PM <--> W2
  PM <--> W3
  Lead -.-> MCP
  PM -.-> MCP
  W1 -.-> MCP
  W2 -.-> MCP
  W3 -.-> MCP
```

---

## Installation

### Prerequisites & Modes

- **Primary Host (Recommended / Battle-Tested)**: [**Orca**](https://github.com/stablyai/orca) `>= 1.4.276` (macOS / Linux)
- **Runtime**: **Node.js `>= 22.5.0`** (uses built-in `node:sqlite`, zero `npm install` needed) + **Git**

| Capability | Orca Plugin Mode (Primary · Full) | Without Orca (Lite · Ledger Only) |
| :--- | :---: | :---: |
| SQLite WAL ledger + 11 Stdio MCP tools | ✅ | ✅ |
| Full-screen local Web Board (`127.0.0.1:3888`) | ✅ Open from the panel | ✅ Set a token and run `npm run daemon` |
| Orca sidebar panel + auto worktree hierarchy grouping | ✅ | ❌ |
| ~2s handoff auto-wake, per-request Lead replies and PM/worker chat reuse | ✅ | ❌ (manual handoffs) |
| Live Agent/model discovery + unified session manager | ✅ | ❌ |

### Option A · Install v1.1.0 in Orca

1. In **Settings → Plugins → Add Plugin → From a Git URL**, paste the following address.

   ```text
   https://github.com/pople5201/Orca-agent-team-hub#v1.1.0
   ```

2. Review the publisher `pople5201`, version and permissions. Enable Team-Hub and check for `v1.1.0` in the sidebar.
3. Start a new project with the core team template or continue with your existing roles.

Back up the ledger and disable duplicate copies before upgrading to schema 6. Reconnect older MCP clients if needed. Git installation works independently of the [Orca listing status](https://orca.dev/plugins/pople5201/orca-agent-team-hub).

### Option B · Install from the tagged source

```bash
git clone --branch v1.1.0 --depth 1 https://github.com/pople5201/Orca-agent-team-hub.git
cd Orca-agent-team-hub
./scripts/install.sh
```

The script runs the tests, sets up the CLI and MCP launcher, and requests Orca installation. It leaves external skills untouched.

### Option C: Ledger + Web Board Only (Without Orca · Lite Mode)

If you don't use Orca yet, you can still attach the underlying Stdio MCP ledger to Claude Code / Codex / Cursor and run the local Web Board manually (**note: sidebar UI, auto-wake, and session management are Orca-only**):

```bash
git clone --branch v1.1.0 --depth 1 https://github.com/pople5201/Orca-agent-team-hub.git
cd Orca-agent-team-hub
./scripts/install.sh --skip-orca
```

Add one global Stdio MCP server to your agent client:

```json
{
  "mcpServers": {
    "team-hub": {
      "command": "node",
      "args": ["--no-warnings", "/Users/you/.team-hub/mcp-entry.mjs"]
    }
  }
}
```

Initialize worktrees with `./scripts/init-worktrees.sh /path/to/your-git-repo`. For the standalone board, set a private `TEAM_HUB_TOKEN` in the launching shell. Use a credential manager to generate 32 random bytes. Run `npm run daemon` and enter that token on `http://127.0.0.1:3888`. Keep it out of URLs.

## Local data and permissions

- The embedded board starts on demand. It uses a fresh secret per run and only the most recent one-time link is valid for 60 seconds. The browser keeps its bearer credential in memory. Reopen from the panel after a refresh. Standalone API clients send `Authorization: Bearer <token>`. Cross-origin calls are blocked. The board has no HTTP routes to list or remove provider sessions or restart MCP processes.
- In **外部技能** in the panel, choose each destination explicitly. Team-Hub can install `team-hub/SKILL.md` under `~/.agents/skills`, `~/.claude/skills`, `~/.codex/skills`, `~/.gemini/antigravity-cli/skills` or `~/.gemini/config/skills`. Other projects using that agent can then read it. Remove unchanged originals here before uninstalling. Custom edits and symlinks are protected.
- The trusted worker runs Node code as your OS user. It points `~/.team-hub/mcp-entry.mjs` at the active package's `src/mcp/server.js`.
- Team-Hub opens Orca's `agent-session-domain.db` read-only for workspace, model, tab and session metadata. We plan to migrate to the official Host API when it exposes these fields. Session management matches local provider files. Confirming single or bulk cleanup in the Orca panel permanently removes the selected closed histories under `~/.gemini/antigravity-cli` (including associated artifacts), `~/.claude/projects`, `~/.codex/sessions` or configured account directories. Check scope and back up first.

---

## 🌐 Optional Companion: Web-Browser Lead Proxy

Want to run your Tier-1 **Lead** in a web AI chat (e.g., Gemini Web / Claude Web) while keeping PM and workers local? See [`extras/web-lead-proxy/`](extras/web-lead-proxy/README.md) for the optional zero-dependency read-only code inspector MCP (`lead-readonly-mcp.mjs`) and SSE bridge. You can toggle between Orca native chat and Web Lead anytime without vendor lock-in.

---

## 🧠 Open Architecture Questions (Let's Discuss!)

We'd love real-world input on:
1. **3-Tier Hierarchy (`Lead → PM → Workers`) vs Flat Swarms**: At what project complexity does an explicit PM merge-gate pay for its extra hop?
2. **Long-lived primary sessions vs fresh per-task sessions**: How do you best balance accumulated project intuition against context-window degradation?
3. **Cross-model blind review & visual gates**: Beyond read-only diff cross-review and mandatory UI screenshots, what lightweight anti-hallucination gates work best in practice?

---

## 🧪 Testing & Contributing

```bash
npm test                 # Run full test suite (Node >= 22.5)
npm run validate:orca    # Validate Orca v2 plugin manifest
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for engineering invariants and contribution guidelines. Licensed under the [MIT License](LICENSE).
