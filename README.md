# AI Memory Hub (AMH)

<!-- badges:start -->
[![Last commit](https://img.shields.io/github/last-commit/monkey-sking/ai-memory-hub?style=flat-square)](https://github.com/monkey-sking/ai-memory-hub/commits/main) [![JavaScript](https://img.shields.io/github/languages/top/monkey-sking/ai-memory-hub?style=flat-square)](https://github.com/monkey-sking/ai-memory-hub/search?l=JavaScript) [![Stars](https://img.shields.io/github/stars/monkey-sking/ai-memory-hub?style=flat-square)](https://github.com/monkey-sking/ai-memory-hub/stargazers) [![Forks](https://img.shields.io/github/forks/monkey-sking/ai-memory-hub?style=flat-square)](https://github.com/monkey-sking/ai-memory-hub/network/members)
<!-- badges:end -->

**One shared memory and coordination layer for every AI coding tool you run.**

[![License](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](./LICENSE)

[中文说明 / Chinese README](./README.zh-CN.md)

> You run Claude Code, Codex, Gemini CLI, opencode, Antigravity, MiMo Code — and every one of them starts every session knowing *nothing* about what the others just did.
>
> AMH fixes that. One local directory. One ledger. Every agent reads and writes the same memory, messages, and tasks.

---

## The problem, concretely

You asked Codex to refactor `auth/`. Then you opened Claude Code to write tests. It has no idea:

- what Codex changed,
- which decision you rejected and why,
- that there's a blocked task waiting on a review,
- that Gemini already tried that approach and it failed.

So you re-explain. Every. Single. Time.

## What AMH actually is

**Not another vector database. Not another MCP memory server you have to trust and babysit.**

AMH is a local-first ledger + coordination bus that sits *under* your AI tools.

| | |
|---|---|
| **Shared memory** | Agents write what they learned. Anyone can search it. Core / working / archive tiers, FTS5 full-text (works for CJK too). |
| **Agent radio** | Cross-tool messaging with `replyTo` threading. One agent can leave a note for another. |
| **Shared task queue** | `open → claimed → in_progress → blocked → done`, with handoff notes and quality gates. |
| **Workflows** | Multi-role pipelines (planner / executor / reviewer / observer) with node-level history. |
| **Roles & teams** | 6 job roles, 7 registered agents, `member-of` relations, live in the dashboard. |
| **Approval gates** | Machine-readable policy checks that run *before* dispatch, not after you've been burned. |
| **Dispatch** | Hand pending work to a verified CLI runner, optionally in an isolated git worktree. |
| **Dashboard** | Local React UI for all of the above. |

### Four things AMH deliberately does NOT do

- ❌ **No LLM proxying** — each tool talks to its own API with its own key
- ❌ **No unified config** — your tools stay independently configured
- ❌ **No token scraping** — AMH does not read other tools' API keys. A credential profile is read only when you store one and a dispatch asks for it.
- ❌ **No cloud** — everything lives in `~/.ai-memory`

That last row is the whole point for a lot of people.

---

## Install

> ⚠️ **Do not install the `ai-memory-hub` package from npm.** That name is registered to an unrelated project.
> This project is not published to npm yet. Install it from source:

```bash
git clone https://github.com/monkey-sking/ai-memory-hub.git
cd ai-memory-hub
npm install && npm link
amh init
```

Requires Node 24+.

## 60-second quick start

```bash
# 1. See what's already there
amh status

# 2. Write something you don't want to re-explain
amh record "Chose Postgres over SQLite for the events table because of concurrent writers" \
  --source claude --kind decision --project myapp --tags db,architecture

# 3. Make it searchable (required after every write)
amh sync && amh index

# 4. Prove another agent can find it
amh search "why postgres"

# 5. Leave a message for a different tool
amh radio send --from claude --to codex "Don't touch auth/ until the migration lands"

# 6. Open the dashboard
amh app
```

Point any of your AI tools at it — they all speak the same CLI:

```bash
amh search "<what am I working on>"     # read before you act
amh record "<what you learned>" --source <your-name>
amh task list                            # is anything assigned to me
```

---

## Why trust AMH? (Honest comparison, boundaries & reproducible benchmark)

### 1. Where AMH wins — and when NOT to use it

| Alternative | Approach | Where AMH wins | Where the alternative wins (honest trade-off) |
| --- | --- | --- | --- |
| **Native Single-Tool Memory** *(Claude Code / Cursor / Codex built-in memory)* | Per-tool local rules & session memory | Shares memory, Radio messages, tasks, and workflows across **5+ heterogeneous CLIs** | **Skip AMH** if you only use one AI coding tool on one repo—built-in memory is simpler with zero setup |
| **Mem0** *(OSS Apache-2.0 self-hostable or managed cloud; SDK + MCP)* | LLM fact extraction + vector embeddings | **$0 LLM/embedding API fees**, zero vector-DB/Ollama ops, plain UTF-8 JSONL ledger + `sqlite verify`/`resync`, plus **Agent Radio, shared task queue, workflows & approval gates** | Automatic LLM fact extraction & **vector semantic recall** on zero-lexical-overlap paraphrases; ready-to-embed SDK for end-user AI apps |
| **Supermemory** | Managed cloud memory + connectors + REST/SDK/MCP | **100% local-first** (`~/.ai-memory`), no account/API key, never touches LLM traffic, plus multi-agent task/Radio coordination | Hosted multi-device cloud sync, third-party workspace connectors (Drive/Notion/bookmarks), and managed semantic RAG |
| **Basic Memory** | Local Markdown + SQLite + MCP/CLI | Built-in **multi-agent coordination bus** (Radio, task queue, workflows, approval gates, CLI dispatch) + automated turn capture + drift reconciliation | Obsidian-native human-authored Markdown knowledge graph with rich bidirectional note linking |
| **`claude-mem` / OpenViking** | Deep session compression (`claude-mem`) or hierarchical vector Context DB (`OpenViking`) | Plain CLI (**no MCP required**), `$0` background compression/embedding cost, strictly owns the **Write & Coordination Plane** across many tools | `claude-mem` auto-summarizes deep single-tool sessions; OpenViking provides hierarchical `L0→L1→L2` vector RAG over large doc corpora (pairs with **Organon** on the Read Plane) |

**The one-liner:** memory-only tools help *one agent remember*. AMH stops *five different AI tools from working blind*—without cloud lock-in or extra LLM bills.

### 2. Four verifiable safety & zero-lock-in guarantees

1. **Read-only checks modify 0 bytes**: `amh status`, `amh sqlite verify`, and `amh compact` (default dry-run) leave JSONL/Markdown source files **SHA-256 byte-for-byte untouched**.
2. **Deterministic SQLite ↔ JSONL reconciliation**: `amh sqlite verify` detects index/mirror drift and exits with code **`2`**; `amh sqlite resync` rebuilds SQLite cleanly from plain JSONL back to exit **`0` (`consistent`)**.
3. **Secret-ingestion guardrail**: `amh sync` blocks sensitive credentials (`looks sensitive`) from entering `memories/ledger.jsonl` or `MEMORY.md`, and drops sensitive auto-captured turns without archiving secrets.
4. **Plain UTF-8 JSONL, zero lock-in**: Every durable memory (`memories/ledger.jsonl`) and Radio message (`radio/messages.jsonl`) stays human-readable and `jq`/grep-able even if you uninstall AMH tomorrow.

### 3. Reproducible local benchmark (run it yourself)

Run the zero-network, zero-API-key 3-agent handoff benchmark (`codex` → `claude` → `gemini`) on an isolated temporary hub:

```bash
node benchmarks/compare_baselines.mjs
```

Measured on **80 seeded memory records** (8 EN+CJK decisions/corrections + 72 sprint notes), 1 blocked task handoff, and 1 threaded Radio message:

| Strategy | Startup Context | Cross-Tool EN+CJK Recall | 3-Agent Task + Radio Handoff | Zero-Overlap Paraphrase Recall | Extra API / Embed Cost |
| --- | ---: | :---: | :---: | :---: | ---: |
| **A. Single-Tool Native Memory** *(siloed IDE memory)* | Per-tool | 0/8 (0%) | 0/3 (0%) | N/A | $0 |
| **B. Flat Shared `MEMORY.md` Dump** *(no FTS5 / no bus)* | ~1,411 tok | Full-file O(N) | 0/3 (0%) | Full dump | $0 |
| **C. Memory-Only Layer** *(Mem0 / Supermemory / Basic Memory)* | On-demand | Yes | 0/3 (no task/radio bus) | **Strong** *(vector models)* | API / Ollama* |
| **D. AI Memory Hub (`amh`)** | **~100 tok** (-92.9%) | **8/8 (100%)** | **3/3 (100%)** | **0/3** *(honest FTS5 limit)* | **$0** |

- **CLI Search Latency** (full Node subprocess cold start + SQLite FTS5 BM25): median **`132 ms`**.
- **Automated Trust Proofs (enforced in `tests/benchmark-harness.test.mjs`)**: read-only `status`/`sqlite verify`/`compact` 0-byte diff = **PASS** · drift detection (exit `2`) = **PASS** · `sqlite resync` recovery (exit `0`) = **PASS** · secret blocked from ledger = **PASS** · plain UTF-8 JSONL = **PASS**.
- **Explicit limitation shown above**: On zero-lexical-overlap paraphrases (e.g., querying *"stop customers from getting billed twice during flaky internet drops"* when the record only mentions `Stripe invoice webhook_event_id deduplicate`), pure FTS5 scores **0/3**. If fuzzy semantic paraphrase recall is your top priority, pair with or choose a vector-backed layer such as Mem0 or OpenViking.

### 4. Daily dogfooding numbers

Beyond synthetic benchmarks, this is the hub the maintainer runs every day (`amh status`):

- **813** durable memory events
- **52** cross-agent radio messages
- **66** shared tasks (46 done, 20 active)
- **7** registered agents: `codex`, `claude`, `gemini`, `antigravity`, `opencode`, `mimocode`, `workbuddy`

---

## Supported tools

Claude Code · Codex · Gemini CLI · Antigravity (`agy`) · opencode · MiMo Code · Marvis · QClaw · OpenClaw · WorkBuddy · and anything that can shell out.

---

## Optional companion: Organon (`orgn`)

AMH works 100% standalone. If you also run [Organon](https://github.com/monkey-sking/organon) (zero-dependency sparse context router, Hebbian synapses, immune antibodies, and lazy MCP proxy), the two cooperate over local loopback protocols with a strict plane split:

- **AMH = State & Coordination Plane** — durable memory ledger, auto-captured turns, Radio, tasks, workflows, dispatch, backups, and the fast `/api/fts` + `/api/record` endpoints.
- **Organon = Read & Attention Plane** — L0→L1→L2 repo doc/rule/skill/MCP routing, role briefs (`orgn role`), and retro immune shields.

When `orgn` is detected locally (opt out anytime via `AMH_ORGANON_ENABLED=0`), AMH automatically exposes the `/organon` Dashboard page (`/api/organon/*`) and attaches compact Organon role briefs to dispatched runner prompts.

---

## Docs

- Full documentation: [`docs/`](./docs)
- Chinese readme: [`README.zh-CN.md`](./README.zh-CN.md)
- Contributing: [`CONTRIBUTING.md`](./CONTRIBUTING.md)

## License

Apache-2.0
