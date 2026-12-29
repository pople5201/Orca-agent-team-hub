<div align="center">
  <img src="docs/assets/hero-banner.png" alt="Team-Hub — Multi-Model AI Dev Team Orchestration Ledger" width="100%" />

  <h1>Team-Hub</h1>
  <p><strong>Run a team of AI agents from the Orca conversation you already use.</strong></p>
  <p>
    Core team · On-demand specialists · Owner approval for consequential decisions
  </p>

  <p>
    <a href="https://orca.dev/plugins/pople5201/orca-agent-team-hub"><img src="https://img.shields.io/badge/Orca%20Marketplace-pople5201.team--hub-4f46e5?style=flat-square" alt="Orca Plugins Marketplace" /></a>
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

> These features are in the **1.1.0-rc.2 source candidate**. The v1.0.3 link below installs an older release. For the candidate, use the local source instructions.

---

## 🖼️ Live Workspace & Dashboard Previews

### 1. Orca 3-Pane Multi-Model Workspace + Sidebar Plugin

**Left**: Auto-grouped Git Worktree hierarchy (`Lead` + `PM` ↳ specialist workers across Claude / Codex / Gemini). **Center**: Live PM/worker chat invoking `team-hub` MCP tools (`team_status`, `task_review`, `task_merge`). **Right**: Native **Team-Hub** orchestration sidebar with real-time KPIs, Epic progress, auto-wake toggles, primary-session reuse, and switchable Web-Lead bridge:

<div align="center">
  <img src="docs/assets/orca-workspace-demo.png" alt="Team-Hub in Orca 3-Pane Workspace Preview" width="100%" />
</div>

### 2. Full-Screen Local Web Dashboard (Obsidian Glass)

Zero-build, dark Obsidian Glass local dashboard auto-hosted at `http://127.0.0.1:3888`:

<div align="center">
  <img src="docs/assets/web-board-demo.png" alt="Team-Hub Web Dashboard Preview" width="100%" />
</div>

### Switching agents in the same Orca chat

When Orca keeps the chat ID, you can switch the agent, model or reasoning effort without rebinding. The sidebar and Web Board show the current selection. Hover over the agent label to see the launch preset. Complete or cancel a pending switch in Orca. Deliveries stay queued during that transition and while the primary chat waits for human input. Bind a new chat explicitly if you want to replace the primary.

Compact `team_status` reports the current `agent`, `model` and `effort`. Full status and `decision_record(action="list_members")` expose `session_runtime`, with a separate `staged_target` for pending changes. The `preferred_*` fields remain launch presets. If session metadata is unavailable, Team-Hub falls back to the binding snapshot or preset.

---

## 🔥 What Problems Does It Solve?

| Common Multi-Agent Pain Point | Naive Prompt / Swarm Scripts | Team-Hub Approach |
| :--- | :--- | :--- |
| **Parallel edits overwriting each other** | Multiple agents share one directory | Isolated **Git Worktree + branch + `.agent-role` anchor per role**; PM exclusively merges into `integration_branch` |
| **Role boundary drift & self-review** | Soft prompt instructions only | **3-tier authoritative identity chain (`.agent-role` > branch > env)** enforced inside MCP; `cross_review` hard-blocks self-review |
| **Crashes, stalls & infinite retry burn** | Ephemeral chat memory | **SQLite WAL atomic ledger + TTL lease sweep + `max_retries` circuit breaker** escalating to `NEEDS_LEAD` |
| **Repeating previously rejected designs** | Re-explaining history every chat | Persistent **`VETO` decision ledger & per-role memory cards** injected automatically on `task_claim` |
| **Runaway window/tab spawning** | Spawns a new session on every ping | **Single primary session reuse + coalesced `pending_deliveries` queue** drained cleanly when target goes idle |
| **Painful setup & native build failures** | Manual config editing & C++ sqlite builds | **Zero npm dependencies (Node 22 built-in `node:sqlite`) + portable `~/.team-hub/mcp-entry.mjs` + auto-synced `SKILL.md`** |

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
| Full-screen local Web Board (`127.0.0.1:3888`) | ✅ Auto-hosted | ✅ Manual `npm run daemon` |
| Orca sidebar panel + auto worktree hierarchy grouping | ✅ | ❌ |
| ~2s handoff auto-wake, per-request Lead replies and PM/worker chat reuse | ✅ | ❌ (manual handoffs) |
| Live Agent/model discovery + unified session manager | ✅ | ❌ |

### Option A · Install the older v1.0.3 release

1. Open **Orca → Settings → Plugins** (`⌘⌥X`):
   - **Community Marketplace**: Search **`Team-Hub`** ([orca.dev/plugins/pople5201/orca-agent-team-hub](https://orca.dev/plugins/pople5201/orca-agent-team-hub)) and click **Review & Install**;
   - **Or install immediately from Git URL**: Click **`+ Add Plugin` → `From a Git URL…`** and paste:
     ```text
     https://github.com/pople5201/Orca-agent-team-hub#v1.0.3
     ```
2. Approve capabilities and enable. On activation, Team-Hub automatically bootstraps `~/.team-hub/mcp-entry.mjs`, syncs `SKILL.md` to your local CLI skill homes, and hosts the full-screen Web Board at `http://127.0.0.1:3888`.
3. Open **Team-Hub** in Orca's sidebar and click **`+ 建项目`** to scaffold a multi-role team on any Git repo!

### Option B: Install from Local Source into Orca (For Contributors / Dev)

```bash
git clone https://github.com/pople5201/Orca-agent-team-hub.git
cd Orca-agent-team-hub
./scripts/install.sh
```

This single script runs the test suite, generates the portable `~/.team-hub/mcp-entry.mjs` launcher, syncs `SKILL.md` to your local agent skill homes, registers the Orca v2 plugin, and hosts the local Web Board at `http://127.0.0.1:3888`.

### Option C: Ledger + Web Board Only (Without Orca · Lite Mode)

If you don't use Orca yet, you can still attach the underlying Stdio MCP ledger to Claude Code / Codex / Cursor and run the local Web Board manually (**note: sidebar UI, auto-wake, and session management are Orca-only**):

```bash
git clone https://github.com/pople5201/Orca-agent-team-hub.git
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

Then initialize worktrees and launch the dashboard:

```bash
./scripts/init-worktrees.sh /path/to/your-git-repo
npm run daemon
```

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
