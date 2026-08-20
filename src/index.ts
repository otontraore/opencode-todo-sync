/**
 * opencode-todo-sync - a persistent, anti-hallucination Plan & Todo system
 * for OpenCode, modeled on the way Antigravity and GitHub Copilot handle
 * planning: the file is the source of truth, the context window never is.
 *
 * Global install: applies to every project automatically.
 * Project install: add "opencode-todo-sync" to the project's opencode.json.
 */
import type { Plugin } from "@opencode-ai/plugin"
import { makeTools } from "./tools"
import {
  appendHistory,
  ensureGitIgnoreLocal,
  gitBranch,
  loadDocument,
  saveDocument,
  type TodoFileOptions,
} from "./todo-file"
import { runAudit, type AuditLanguage } from "./audit"
import { makeTask, nextTaskId } from "./schema"

export interface TodoSyncOptions {
  /**
   * Location of the todo file, relative to the project root (default
   * `.opencode/todo.json`). Absolute paths are also accepted.
   */
  filePath?: string
  /** Language of the injected system rules and generated audit tasks.
   *  Default: "en". */
  language?: AuditLanguage
  /** Run a deterministic repository audit on the first run to seed the plan.
   *  Default: true. */
  autoAudit?: boolean
  /** Auto-complete the in-progress task when a test/build/lint command
   *  succeeds. Default: true. */
  autoComplete?: boolean
  /** Regex alternation matched against bash commands for autoComplete.
   *  Default: "test|build|compile|lint|check|verify". */
  commandPatterns?: string
  /** Inject the operating rules alongside the todo state into every turn.
   *  Default: true. */
  injectRules?: boolean
  /** Best-effort sync of OpenCode's native todo tool into the JSON file
   *  (via the todo.updated event). Default: true. */
  syncNativeTodo?: boolean
  /** Keep the todo file strictly local by appending it to `.git/info/exclude`.
   *  Default: "gitinfo". */
  ignoreMode?: "gitinfo" | "none"
}

const DEFAULTS = {
  language: "en" as AuditLanguage,
  autoAudit: true,
  autoComplete: true,
  commandPatterns: "test|build|compile|lint|check|verify",
  injectRules: true,
  syncNativeTodo: true,
  ignoreMode: "gitinfo",
} satisfies Partial<TodoSyncOptions>

const EN = (storedPath: string) =>
  [
    "[OPENCODE TODO-SYNC - AUTHORITATIVE PLAN & TASK STATE]",
    `The plan and tasks for THIS project live in the strict JSON file \`${storedPath}\`.`,
    "This state is re-read from disk before every reply. It is NEVER reconstructed from memory or prior turns.",
    "",
    "OPERATING RULES:",
    "1. Review the plan and tasks before starting any work.",
    '2. Work on the task marked "in_progress"; otherwise pick the highest-priority "pending" task and move it to "in_progress" with todo_update.',
    "3. When a task is actually finished, mark it completed with todo_done (never just claim it in prose).",
    "4. Change state ONLY through the provided tools: todo_read, todo_add, todo_update, todo_done, todo_audit. Do NOT hand-edit the JSON.",
    '5. Never invent tasks or statuses. If something is ambiguous or blocked, mark it "blocked" with a history entry.',
    "6. If a test/build/lint command you ran succeeded, the plugin may auto-complete the in-progress task; verify with todo_read before continuing.",
    "7. Keep history append-only: record what you did, never rewrite the past.",
  ].join("\n")

const FR = (storedPath: string) =>
  [
    "[OPENCODE TODO-SYNC - ÉTAT AUTORITATIF DU PLAN & DES TÂCHES]",
    `Le plan et les tâches de CE projet vivent dans le fichier JSON strict \`${storedPath}\`.`,
    "Cet état est relu depuis le disque avant chaque réponse. Il n'est JAMAIS reconstruit depuis la mémoire ou les tours précédents.",
    "",
    "RÈGLES DE FONCTIONNEMENT :",
    "1. Consultez le plan et les tâches avant de commencer tout travail.",
    '2. Travaillez sur la tâche marquée "in_progress" ; sinon choisissez la tâche "pending" la plus prioritaire et passez-la à "in_progress" avec todo_update.',
    "3. Quand une tâche est réellement terminée, marquez-la completed avec todo_done (jamais seulement en prose).",
    "4. Modifiez l'état UNIQUEMENT via les outils fournis : todo_read, todo_add, todo_update, todo_done, todo_audit. Ne réécrivez jamais le JSON à la main.",
    '5. N\'inventez jamais de tâches ou de statuts. En cas d\'ambiguïté ou de blocage, marquez "blocked" avec une entrée d\'historique.',
    "6. Si une commande test/build/lint réussit, le plugin peut auto-compléter la tâche en cours ; vérifiez avec todo_read avant de continuer.",
    "7. L'historique est append-only : enregistrez ce que vous avez fait, ne réécrivez jamais le passé.",
  ].join("\n")

const TODO_EVENT_TYPES = new Set(["todo.updated", "session.created", "session.compacted"])

export const TodoSyncPlugin: Plugin = async ({ directory, $ }, rawOptions) => {
  const opts: TodoSyncOptions = { ...DEFAULTS, ...rawOptions }
  const resolved = {
    language: opts.language ?? "en",
    autoAudit: opts.autoAudit ?? true,
    autoComplete: opts.autoComplete ?? true,
    commandPatterns: opts.commandPatterns ?? "test|build|compile|lint|check|verify",
    injectRules: opts.injectRules ?? true,
    syncNativeTodo: opts.syncNativeTodo ?? true,
    ignoreMode: opts.ignoreMode ?? "gitinfo",
  }
  const dir = directory || process.cwd()
  const fileOpts: TodoFileOptions = { filePath: opts.filePath, ignoreMode: resolved.ignoreMode }
  const tools = makeTools({ filePath: opts.filePath, ignoreMode: resolved.ignoreMode, lang: resolved.language })

  const listTrackedFiles = async () => {
    const r = await $`git ls-files`.quiet().nothrow()
    const out = String(r.stdout ?? "")
    if (out.trim()) return out.split(/\r?\n/).filter(Boolean)
    throw new Error("not a git repo")
  }

  // ---- init ---------------------------------------------------------------
  const init = async () => {
    const { doc, created, storedPath } = loadDocument(dir, fileOpts)
    if (resolved.ignoreMode === "gitinfo") ensureGitIgnoreLocal(dir, opts.filePath)
    if (created && resolved.autoAudit) {
      try {
        const proposal = await runAudit(dir, gitBranch(dir), listTrackedFiles, { lang: resolved.language })
        doc.plan = proposal.proposal.plan
        doc.tasks = proposal.proposal.tasks
        doc.metadata.current_focus = proposal.proposal.metadata.current_focus
        appendHistory(doc, "init", `Auto-audit seeded the initial plan (${proposal.facts.length} facts).`)
        saveDocument(dir, storedPath, doc)
      } catch {
        /* audit optional: keep the default seeded document */
      }
    }
  }

  try {
    await init()
  } catch {
    /* never block the session on plugin init */
  }

  return {
    tool: tools,
    "experimental.chat.system.transform": async (_input, output) => {
      try {
        const { doc, storedPath } = loadDocument(dir, fileOpts)
        const state = JSON.stringify(doc, null, 2)
        const rules = resolved.language === "fr" ? FR(storedPath) : EN(storedPath)
        output.system.push(resolved.injectRules ? `${rules}\n\n${state}` : `[OPENCODE TODO-SYNC STATE]\n${state}`)
      } catch {
        /* injection must never break a turn */
      }
    },

    "experimental.session.compacting": async (_input, output) => {
      try {
        const { doc } = loadDocument(dir, fileOpts)
        output.context.push(
          `## Persistent Plan & Tasks (authoritative - quoted verbatim from disk)\n\`\`\`json\n${JSON.stringify(doc, null, 2)}\n\`\`\`\nDo not summarize or rewrite this state: it is the source of truth and will be re-injected fresh after compaction.`,
        )
      } catch {
        /* best effort */
      }
    },

    event: async ({ event }) => {
      try {
        const type = (event as { type?: string }).type
        if (!type || !TODO_EVENT_TYPES.has(type)) return

        // After a reset / compaction the file must exist and stay valid so the
        // next turn is built exclusively from real, persisted state.
        const { doc, storedPath, created } = loadDocument(dir, fileOpts)
        if (created) {
          appendHistory(doc, "recover", "State file re-created after session boundary.")
          saveDocument(dir, storedPath, doc)
        }

        if (type === "todo.updated" && resolved.syncNativeTodo) {
          const props = (event as any).properties
          const items: unknown[] = Array.isArray(props?.todo)
            ? props.todo
            : Array.isArray(props?.todos)
              ? props.todos
              : Array.isArray(props?.items)
                ? props.items
                : []
          let changed = false
          for (const it of items) {
            const raw = (it ?? {}) as Record<string, unknown>
            const text =
              typeof raw.text === "string" && raw.text.trim()
                ? raw.text
                : typeof raw.title === "string" && raw.title.trim()
                  ? raw.title
                  : null
            if (!text) continue
            const status = normalizeNativeStatus(raw.status ?? raw.state)
            const existing = doc.tasks.find((t) => t.text === text)
            if (existing && status) {
              if (existing.status !== status) {
                existing.status = status
                existing.updated_at = new Date().toISOString()
                changed = true
              }
            } else if (status) {
              doc.tasks.push(makeTask({ text, status }, nextTaskId(doc)))
              changed = true
            }
          }
          if (changed) saveDocument(dir, storedPath, doc)
        }
      } catch {
        /* best effort; native todo shape varies across versions */
      }
    },

    "tool.execute.after": async (input, output) => {
      try {
        if (!resolved.autoComplete) return
        if (input.tool !== "bash") return
        const args = (input as { args?: { command?: unknown } }).args
        const cmd = String(args?.command ?? "")
        const pattern = new RegExp(`\\b(?:${resolved.commandPatterns})\\b`, "i")
        if (!pattern.test(cmd)) return

        const out = (output as { output?: unknown }).output
        const outText = typeof out === "string" ? out : String(out ?? "")
        const meta = (output as { metadata?: any }).metadata
        const exitRaw = meta?.exit ?? (output as any)?.exit
        const match = outText.match(/Exit(?: code)?:?\s*(-?\d+)/)
        const exitNum = exitRaw === undefined ? (match ? Number(match[1]) : undefined) : Number(exitRaw)
        const succeeded = exitNum === undefined ? !/(error|failed|non-zero)/i.test(outText) : exitNum === 0
        if (!succeeded) return

        const { doc, storedPath } = loadDocument(dir, fileOpts)
        const active = doc.tasks.find((t) => t.status === "in_progress")
        if (!active) return
        active.status = "completed"
        active.updated_at = new Date().toISOString()
        doc.metadata.current_focus = `Validated by successful command: ${cmd}`
        appendHistory(doc, "auto-complete", `#${active.id} ${active.text} - ${cmd}`)
        saveDocument(dir, storedPath, doc)
      } catch {
        /* never let a plugin error interfere with a tool result */
      }
    },
  }
}

function normalizeNativeStatus(value: unknown): "pending" | "in_progress" | "completed" | "blocked" | null {
  if (typeof value !== "string") return null
  const map: Record<string, "pending" | "in_progress" | "completed" | "blocked"> = {
    pending: "pending",
    "in-progress": "in_progress",
    in_progress: "in_progress",
    active: "in_progress",
    completed: "completed",
    done: "completed",
    blocked: "blocked",
    stuck: "blocked",
  }
  return map[value.toLowerCase()] ?? null
}

export default TodoSyncPlugin