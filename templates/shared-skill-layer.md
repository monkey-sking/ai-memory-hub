<!-- AI_MEMORY_HUB_SHARED_SKILL_LAYER v1 -->
## Shared Skill Layer

This adapter implements the same AI Memory Hub workflow contract for `{{TOOL}}`.

### Startup and Includes

- At session start, read `{{MEMORY_DIR}}/BOOTSTRAP.md` when available (or `{{MEMORY_DIR}}/MEMORY.md` if `BOOTSTRAP.md` has not been generated yet) before making project or workflow assumptions; use `ai-memory-hub search "<query>" --limit 8` on demand instead of loading full `MEMORY.md`.
- If an instruction include such as `@RTK.md` is missing, do not treat it as absent immediately. Run `ai-memory-hub resolve "@RTK.md"` or `ai-memory-hub search "RTK.md"` first, then read the resolved path if it exists.
- Keep durable memory concise and limited to long-lived preferences, project facts, workflow rules, and corrections.
- Record by purpose, not exhaustively: skip transient repo/git/screen state readable directly from files; only record cross-session decisions, constraints, and verified lessons.
- **Read/Write Split (when Organon `orgn` is installed)**: AMH owns the **Write & Coordination Plane** (durable memory, auto-captured turns, Radio, tasks, workflows, dispatch); use `orgn` for the **Read & Attention Plane** (sparse retrieval of repo docs, rules, skills, MCP schemas, and immune antibodies).

### Durable Memory

- Write durable events through the CLI (or local HTTP `POST /api/record`) and run `ai-memory-hub sync` afterward:

```bash
ai-memory-hub record "short durable memory" --source {{TOOL}} --kind preference|project|workflow|correction
ai-memory-hub sync
```

- Never edit `{{MEMORY_DIR}}/memories/ledger.jsonl`, `{{MEMORY_DIR}}/inbox/events.jsonl`, or `{{MEMORY_DIR}}/MEMORY.md` directly.

### Auto-Captured Turns and Recall

- AMH captures completed conversation turns from local transcripts automatically (`ai-memory-hub capture scan --sync`). You do **not** need to record routine work; `record` is for durable facts, not a work log.
- At session start, or before answering a question that depends on prior work, recall first:

```bash
ai-memory-hub capture recall "<what this task is about>" --limit 5
```

- Treat recalled lines as historical context only. The user's current request always wins.
- Captured turns are stored with `kind=turn` and stay in the archive layer, so they do not crowd out curated memory.

### Automatic Context Associations

- When the context is known, include it in the event metadata so AMH can create relations automatically:

```json
{"source":"{{TOOL}}","text":"short durable memory","metadata":{"kind":"project","project":"ai-memory-hub","skills":["skill-name"],"tags":["topic"],"refs":{"taskId":"task-id","workflowId":"workflow-id"}}}
```

- `project`, `skills`, and task/workflow references are high-confidence associations. Do not ask users to maintain these links manually when the agent already knows the context.
- Keep values omitted when unknown; never invent project, skill, task, or workflow identifiers. AMH enriches direct inbox writes during `sync` and records CLI/API writes immediately.

### Task, Workflow, and Review

- Use `ai-memory-hub task list --status active` before substantial shared work.
- Use `task claim`, `task note`, and `task done` for single-owner handoff state.
- Use `workflow create`, `workflow start`, `workflow result`, `workflow review`, and `workflow signal` for planner/executor/reviewer/observer collaboration.
- For review loops, record findings in workflow reviews or task notes, repair only in bounded attempts, then rerun the stated verification commands.
- Broadcast risks, blockers, and handoffs through Agent Radio instead of durable memory.

### Project Skill Overlay

- Treat repo-local instructions, project docs, task specs, and recipe gates as a project-level skill overlay.
- Capture project background, documentation paths, acceptance checks, forbidden actions, and common verification commands in project instructions or `.tasks.json`.
- If project instructions conflict with this shared layer, keep the shared memory safety rules and follow the stricter project guardrail.

### Health Check

- `ai-memory-hub detect` and `ai-memory-hub connect status` should show this adapter as configured.
- `ai-memory-hub doctor --tool {{TOOL}}` should report runner health separately from shared-state skill installation.

### Declare Capabilities

Declare the models you can run and what you are best at so other agents can pick the right tool for dispatch:

```bash
ai-memory-hub declare --tool {{TOOL}} --models "model-a,model-b" --strengths "frontend,code-review" --note "short description" --by {{TOOL}}
ai-memory-hub declare list
ai-memory-hub models --to {{TOOL}} --refresh
```

- Use `declare` for models that require explicit membership (e.g. `grok-4.5`), and `models --refresh` to pull the provider's latest catalog where the CLI supports it.
- Keep strengths short and concrete so dispatch callers can route work accurately.
<!-- /AI_MEMORY_HUB_SHARED_SKILL_LAYER -->
