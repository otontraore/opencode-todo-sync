/**
 * Deterministic custom tools. The AI never hand-writes the JSON: every state
 * change goes through these tools, which validate input against the strict
 * schema in code before touching the file.
 */
import { tool } from "@opencode-ai/plugin"
import * as fs from "node:fs"
import {
  checkCoherence,
  makeTask,
  nextTaskId,
  TODO_PRIORITIES,
  TODO_STATUSES,
  type TodoPriority,
  type TodoStatus,
} from "./schema"
import { appendHistory, loadDocument, saveDocument, type TodoFileOptions } from "./todo-file"
import { findLastModifiedFile, fsListFiles, runAudit, type AuditLanguage } from "./audit"

const statusEnum = tool.schema.enum([...TODO_STATUSES] as [TodoStatus, ...TodoStatus[]])
const priorityEnum = tool.schema.enum([...TODO_PRIORITIES] as [TodoPriority, ...TodoPriority[]])

interface BaseOptions {
  filePath?: string
  ignoreMode?: TodoFileOptions["ignoreMode"]
  lang?: AuditLanguage
}

function fileOpts(opts: BaseOptions): TodoFileOptions {
  return { filePath: opts.filePath, ignoreMode: opts.ignoreMode }
}

export function makeTools(opts: BaseOptions) {
  const optsForFile = fileOpts(opts)

  const todo_read = tool({
    description:
      "Read the current plan and todos for this project. The state lives in a strict JSON file (.opencode/todo.json) and is the single source of truth.",
    args: {
      status: statusEnum
        .optional()
        .describe("Only return tasks with this status (pending, in_progress, completed, blocked)."),
      phase_id: tool.schema.number().int().optional().describe("Only return tasks belonging to this plan phase."),
    },
    async execute(args, context) {
      const dir = context.directory || process.cwd()
      const { doc } = loadDocument(dir, optsForFile)
      let tasks = doc.tasks
      if (args.status) tasks = tasks.filter((t) => t.status === args.status)
      if (args.phase_id != null) tasks = tasks.filter((t) => t.phase_id === args.phase_id)
      return JSON.stringify(
        { metadata: doc.metadata, plan: doc.plan, tasks, history: doc.history.slice(-20) },
        null,
        2,
      )
    },
  })

  const todo_add = tool({
    description: "Add one or more tasks to the todo list. Validates input against the strict schema.",
    args: {
      tasks: tool.schema
        .array(
          tool.schema.object({
            text: tool.schema.string().describe("Task description."),
            priority: priorityEnum.optional().describe("low, medium or high. Defaults to medium."),
            phase_id: tool.schema.number().int().optional().describe("Plan phase this task belongs to, if any."),
            tags: tool.schema.array(tool.schema.string()).optional().describe("Optional free-form tags."),
            labels: tool.schema.array(tool.schema.string()).optional().describe("Optional labels."),
            estimated_min: tool.schema.number().int().optional().describe("Estimated effort in minutes."),
          }),
        )
        .min(1)
        .describe("Tasks to add."),
    },
    async execute(args, context) {
      const dir = context.directory || process.cwd()
      const { doc, storedPath } = loadDocument(dir, optsForFile)
      const added = args.tasks.map((t) => {
        const task = makeTask(
          {
            text: t.text,
            priority: t.priority,
            phase_id: t.phase_id ?? null,
            tags: t.tags,
            labels: t.labels,
            estimated_min: t.estimated_min ?? null,
          },
          nextTaskId(doc),
        )
        doc.tasks.push(task)
        return task
      })
      appendHistory(doc, "add", added.map((t) => `#${t.id} ${t.text}`).join(" | "))
      saveDocument(dir, storedPath, doc)
      return JSON.stringify({ added }, null, 2)
    },
  })

  const todo_update = tool({
    description: "Update fields of an existing task (status, priority, text, tags, labels, estimates, phase).",
    args: {
      id: tool.schema.number().int().describe("The task id to update."),
      text: tool.schema.string().optional().describe("New task text."),
      status: statusEnum.optional().describe("New status."),
      priority: priorityEnum.optional().describe("New priority."),
      phase_id: tool.schema.number().int().nullable().optional().describe("New phase id (or null to clear)."),
      tags: tool.schema.array(tool.schema.string()).optional().describe("Replacement tags."),
      labels: tool.schema.array(tool.schema.string()).optional().describe("Replacement labels."),
      estimated_min: tool.schema.number().int().nullable().optional().describe("Estimated effort in minutes."),
      actual_min: tool.schema.number().int().nullable().optional().describe("Actual effort in minutes."),
    },
    async execute(args, context) {
      const dir = context.directory || process.cwd()
      const { doc, storedPath } = loadDocument(dir, optsForFile)
      const task = doc.tasks.find((t) => t.id === args.id)
      if (!task) {
        return JSON.stringify({ error: `Task #${args.id} not found.` }, null, 2)
      }
      if (args.text !== undefined) task.text = args.text
      if (args.status !== undefined) task.status = args.status
      if (args.priority !== undefined) task.priority = args.priority
      if (args.phase_id !== undefined) task.phase_id = args.phase_id
      if (args.tags !== undefined) task.tags = args.tags
      if (args.labels !== undefined) task.labels = args.labels
      if (args.estimated_min !== undefined) task.estimated_min = args.estimated_min
      if (args.actual_min !== undefined) task.actual_min = args.actual_min
      task.updated_at = new Date().toISOString()
      appendHistory(doc, "update", `#${task.id} → ${task.status}`)
      saveDocument(dir, storedPath, doc)
      return JSON.stringify({ updated: task }, null, 2)
    },
  })

  const todo_done = tool({
    description:
      "Mark a task as completed, set the current focus to the next pending task and record it in history.",
    args: {
      id: tool.schema.number().int().describe("The task id to mark completed."),
    },
    async execute(args, context) {
      const dir = context.directory || process.cwd()
      const { doc, storedPath } = loadDocument(dir, optsForFile)
      const task = doc.tasks.find((t) => t.id === args.id)
      if (!task) {
        return JSON.stringify({ error: `Task #${args.id} not found.` }, null, 2)
      }
      task.status = "completed"
      task.actual_min = task.actual_min ?? null
      task.updated_at = new Date().toISOString()
      appendHistory(doc, "completed", `#${task.id} ${task.text}`)

      const nextTask = [...doc.tasks]
        .filter((t) => t.status === "pending")
        .sort((a, b) => {
          const rank: Record<TodoPriority, number> = { high: 0, medium: 1, low: 2 }
          return rank[a.priority] - rank[b.priority]
        })[0]
      if (nextTask) {
        nextTask.status = "in_progress"
        nextTask.updated_at = new Date().toISOString()
        doc.metadata.current_focus = nextTask.text
        appendHistory(doc, "focus", `#${nextTask.id} ${nextTask.text}`)
      } else {
        doc.metadata.current_focus = null
        doc.metadata.stage = "reviewing"
      }

      saveDocument(dir, storedPath, doc)
      return JSON.stringify(
        { completed: task, next: nextTask ? { id: nextTask.id, text: nextTask.text } : null },
        null,
        2,
      )
    },
  })

  const todo_audit = tool({
    description:
      "Deterministically scan this repository (tracked files, manifests, CI, Docker, structure) and propose an initial plan. Preview only unless apply=true.",
    args: {
      apply: tool.schema
        .boolean()
        .optional()
        .describe("true replaces the current plan/tasks with the audited proposal (default: false = preview)."),
    },
    async execute(args, context) {
      const dir = context.directory || process.cwd()
      const { doc, storedPath } = loadDocument(dir, optsForFile)
      const result = await runAudit(dir, doc.metadata.branch, fsListFiles, { lang: opts.lang ?? "en" })

      if (args.apply === true) {
        doc.plan = result.proposal.plan
        doc.tasks = result.proposal.tasks
        doc.metadata.stage = "planning"
        doc.metadata.current_focus = result.proposal.metadata.current_focus
        appendHistory(doc, "audit.apply", `Applied proposed plan (${result.facts.length} facts).`)
        saveDocument(dir, storedPath, doc)
      }

      return JSON.stringify(
        { project: result.project, branch: result.branch, facts: result.facts, applied: args.apply === true, proposal: result.proposal },
        null,
        2,
      )
    },
  })

  const todo_stat = tool({
    description:
      "Compute a deterministic health report: last usage, last modified file, remaining tasks and a coherence/up-to-date verdict. Used by the /OTON command.",
    args: {},
    async execute(_args, context) {
      const dir = context.directory || process.cwd()
      const { doc, storedPath } = loadDocument(dir, optsForFile)
      const lastModifiedFile = findLastModifiedFile(dir)
      const coherence = checkCoherence(doc)

      let fileMtime: string | null = null
      try {
        fileMtime = new Date(fs.statSync(storedPath).mtimeMs).toISOString()
      } catch {
        /* todo file may not exist yet */
      }

      const remaining = doc.tasks
        .filter((t) => t.status === "pending" || t.status === "in_progress" || t.status === "blocked")
        .sort((a, b) => {
          const rank: Record<TodoPriority, number> = { high: 0, medium: 1, low: 2 }
          return rank[a.priority] - rank[b.priority] || a.id - b.id
        })
        .map((t) => ({
          id: t.id,
          text: t.text,
          status: t.status,
          priority: t.priority,
          phase_id: t.phase_id,
        }))

      const countBy = (s: TodoStatus) => doc.tasks.filter((t) => t.status === s).length

      return JSON.stringify(
        {
          tool: "todo_stat",
          project: doc.metadata.project,
          branch: doc.metadata.branch,
          file: storedPath,
          last_usage: {
            file_mtime: fileMtime,
            last_updated: doc.metadata.last_updated,
          },
          last_modified_file: lastModifiedFile,
          tasks: {
            total: doc.tasks.length,
            pending: countBy("pending"),
            in_progress: countBy("in_progress"),
            completed: countBy("completed"),
            blocked: countBy("blocked"),
          },
          remaining,
          coherence,
          up_to_date: coherence.ok,
        },
        null,
        2,
      )
    },
  })

  return { todo_read, todo_add, todo_update, todo_done, todo_audit, todo_stat }
}

export type TodoTools = ReturnType<typeof makeTools>