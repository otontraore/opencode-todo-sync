# opencode-todo-sync

Persistent, **anti-hallucination Plan & Todo** state for [OpenCode](https://opencode.ai) - modeled on how **Antigravity** and **GitHub Copilot** handle planning.

One strict, versioned JSON file per project (`.opencode/todo.json`) is the **single source of truth**. It is re-read from disk before every AI reply, injected into the context *verbatim* before session compaction, and - most importantly - the AI can only change it through **deterministic custom tools** that validate the schema in code.

> **Context window = RAM (volatile). Filesystem = disk (persistent).**
> This plugin moves your plan and task state out of the context window and onto disk.

![License](https://img.shields.io/badge/license-MIT-green)
![TypeScript](https://img.shields.io/badge/TypeScript-strict-blue)

---

## Why

- **Strict JSON > free-form Markdown.** The AI cannot quietly rewrite your plan: every write is schema-validated by the plugin, not by the model's mood.
- **Zero hallucination on reset / compact / new session.** State is never reconstructed from memory. A fresh session is built exclusively from what is really on disk.
- **Works in every project, no setup.** Install once globally; the plugin creates the file, runs a deterministic repo audit, and gets out of the way.
- **File stays local.** By default the todo file is appended to `.git/info/exclude` - no merge conflicts, no repo pollution.

---

## How it works

| OpenCode hook | What the plugin does |
| --- | --- |
| **Plugin init** | Creates `.opencode/todo.json` if missing (strict schema). On first run, runs `todo_audit` and seeds an initial plan from real repo facts. |
| `experimental.chat.system.transform` | Re-reads the JSON from disk and injects it **before every reply**, together with operating rules. The AI is told the file is authoritative and must be changed only via the tools. |
| `experimental.session.compacting` | Injects the real JSON **verbatim** into the compaction prompt, so the summary is generated from the file - never from the model's memory. |
| `event` (`session.*`, `todo.updated`) | Re-validates / re-creates the file across session boundaries; best-effort sync of OpenCode's native todo tool into the JSON. |
| `tool.execute.after` | When a `test` / `build` / `lint` / `check` bash command succeeds, auto-completes the `in_progress` task and records it in history. |

---

## Install

### 1. From npm (recommended)

Add it to your **global** config so it applies to every project:

`~/.config/opencode/opencode.json`

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugin": ["opencode-todo-sync"]
}
```

Or per-project in `opencode.json`:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugin": ["opencode-todo-sync"]
}
```

With options:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugin": [
    ["opencode-todo-sync", { "language": "fr", "autoAudit": true }]
  ]
}
```

> **Restart OpenCode after install.** Config and plugins are loaded once at startup. Requires Node 18+ / Bun (OpenCode bundles its own).

### 2. Local development

Clone this repo and drop it into OpenCode's global plugin directory (auto-discovery):

```bash
git clone https://github.com/otontraore/opencode-todo-sync
cp -r opencode-todo-sync ~/.config/opencode/plugins/opencode-todo-sync
```

---

## First use in an existing project

1. **Open the project folder** in OpenCode. Nothing else to do.
2. The plugin creates `.opencode/todo.json` and - on the very first run - runs a **deterministic audit** (`git ls-files`, manifests, CI, Docker, structure) and seeds a proposed plan of `pending` tasks. `todo_audit` only ever reports **real facts**; it never invents anything.
3. Review/confirm the plan (or run `todo_audit` again), then let the agent work through the tasks. Progress is written to disk every step of the way.

No manual setup. No configuration files in your repo.

---

## Options

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `filePath` | `string` | `.opencode/todo.json` | Location of the todo file (relative to the project root or absolute). |
| `language` | `"en" \| "fr"` | `"en"` | Language of the injected system rules and auto-generated audit tasks. |
| `autoAudit` | `boolean` | `true` | Run the deterministic repo audit to seed an initial plan on first run. |
| `autoComplete` | `boolean` | `true` | Auto-complete the `in_progress` task when a test/build/lint command succeeds. |
| `commandPatterns` | `string` (regex alternation) | `"test\|build\|compile\|lint\|check\|verify"` | Pattern matched against `bash` commands for `autoComplete`. |
| `injectRules` | `boolean` | `true` | Inject the operating rules alongside the state every turn. |
| `syncNativeTodo` | `boolean` | `true` | Best-effort sync of OpenCode's native `todoread`/`todowrite` into the JSON file. |
| `ignoreMode` | `"gitinfo" \| "none"` | `"gitinfo"` | `gitinfo` appends the file to `.git/info/exclude` (local only). `none` leaves the file visible to git. |

---

## Custom tools (the "lock")

The agent changes state **only** through these tools. Each validates input against the strict schema before writing.

| Tool | Purpose |
| --- | --- |
| `todo_read` | Read the current plan, tasks (filterable by `status` / `phase_id`) and recent history. |
| `todo_add` | Add one or more schema-validated tasks. |
| `todo_update` | Update a task: `status`, `priority`, `text`, `tags`, `labels`, `phase_id`, estimates. |
| `todo_done` | Mark a task `completed`, promote the next highest-priority `pending` task to `in_progress`, set `current_focus`, log history. |
| `todo_audit` | Deterministic repo scan → proposed plan. `apply: true` replaces the plan/tasks with the proposal. |

---

## JSON schema

File: `.opencode/todo.json`. Versioned (`schema_version: 1`). Enums are fixed, so tooling can validate deterministically.

```jsonc
{
  "schema_version": 1,
  "metadata": {
    "project": "my-app",
    "branch": "main",
    "created_at": "2026-08-20T09:00:00.000Z",
    "last_updated": "2026-08-20T09:15:00.000Z",
    "current_focus": "Add user authentication",
    "stage": "implementing"              // planning | implementing | reviewing | done
  },
  "plan": [
    { "id": 1, "title": "Architecture & Audit", "status": "in_progress", "created_at": "...", "updated_at": "..." }
  ],
  "tasks": [
    {
      "id": 1,
      "text": "Explore the codebase structure and map the core modules",
      "status": "in_progress",            // pending | in_progress | completed | blocked
      "priority": "high",                  // low | medium | high
      "phase_id": 1,
      "tags": ["audit"],
      "labels": [],
      "created_at": "...",
      "updated_at": "...",
      "estimated_min": 30,
      "actual_min": null
    }
  ],
  "history": [
    { "ts": "2026-08-20T09:15:00.000Z", "event": "completed", "detail": "#1 Explore the codebase structure" }
  ]
}
```

The TypeScript types (`TodoDocument`, `TodoTask`, `PlanPhase`, …) are exported from `opencode-todo-sync/schema` so external tooling can validate or extend the file:

```ts
import { sanitizeDocument, isTodoDocument } from "opencode-todo-sync/schema"
```

---

## Anti-hallucination guarantee

1. **The file is re-read from disk before every reply.** Whatever the model "remembers" is irrelevant - it works from what is on disk.
2. **Compaction is fed the real file**, verbatim, and is explicitly told not to rewrite it. The summary is a summary of facts.
3. **After a reset or compact, the fresh context is rebuilt only from the file.** The plugin re-creates/repairs it on `session.created` / `session.compacted` if anything happened to it.
4. **`todo_audit` only emits real repo facts** (files, manifests, CI, Docker, structure) as `pending` proposals. It never infers state from memory.
5. **Corrupted or deleted file** → rebuilt from an empty, neutral schema. No hallucinated data is ever restored.
6. **Every write is validated in code.** The AI cannot hand-write JSON; it must go through the `todo_*` tools.

---

## Team usage

- `.opencode/todo.json` is **local-only** by default (`gitinfo` mode) → no merge conflicts; every developer gets their own copy.
- Want a shared board? Set `ignoreMode: "none"` and commit the file deliberately - every agent on the team then works from the same tracked plan.
- Copy a plan across machines by copying the file itself.

---

## Development

```bash
npm install        # or: bun install
npm run typecheck  # strict TypeScript check
npm run build      # compile to dist/
```

Releasing to npm: push a `v*` tag (e.g. `v0.1.0`); the [publish workflow](.github/workflows/publish.yml) builds and publishes automatically using the `NPM_TOKEN` secret.

Zero runtime dependencies.

---

## License

[MIT](LICENSE) © 2026 [OTON TRAORE](https://github.com/otontraore)