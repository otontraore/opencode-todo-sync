/**
 * opencode-todo-sync - strict, versioned JSON schema.
 *
 * The schema is the contract between the plugin, the AI and any external
 * tooling. Every read/write path in the plugin validates against it so the
 * file can never drift into an unparseable or inconsistent shape.
 */

export type TodoStatus = "pending" | "in_progress" | "completed" | "blocked"
export type TodoPriority = "low" | "medium" | "high"
export type TodoStage = "planning" | "implementing" | "reviewing" | "done"

export const TODO_STATUSES = ["pending", "in_progress", "completed", "blocked"] as const
export const TODO_PRIORITIES = ["low", "medium", "high"] as const
export const TODO_STAGES = ["planning", "implementing", "reviewing", "done"] as const
export const TODO_VERSION = 1 as const

export interface TodoTask {
  id: number
  text: string
  status: TodoStatus
  priority: TodoPriority
  phase_id: number | null
  tags: string[]
  labels: string[]
  created_at: string
  updated_at: string
  estimated_min: number | null
  actual_min: number | null
}

export interface PlanPhase {
  id: number
  title: string
  status: TodoStatus
  created_at: string
  updated_at: string
}

export interface HistoryEntry {
  ts: string
  event: string
  detail?: string
}

export interface TodoDocument {
  schema_version: typeof TODO_VERSION
  metadata: {
    project: string
    branch: string | null
    created_at: string
    last_updated: string
    current_focus: string | null
    stage: TodoStage
  }
  plan: PlanPhase[]
  tasks: TodoTask[]
  history: HistoryEntry[]
}

export interface NewTaskInput {
  text: string
  status?: TodoStatus
  priority?: TodoPriority
  phase_id?: number | null
  tags?: string[]
  labels?: string[]
  estimated_min?: number | null
  actual_min?: number | null
}

export function makeTask(input: NewTaskInput, id: number): TodoTask {
  const now = new Date().toISOString()
  return {
    id,
    text: input.text,
    status: input.status ?? "pending",
    priority: input.priority ?? "medium",
    phase_id: input.phase_id ?? null,
    tags: input.tags ?? [],
    labels: input.labels ?? [],
    created_at: now,
    updated_at: now,
    estimated_min: input.estimated_min ?? null,
    actual_min: input.actual_min ?? null,
  }
}

export function makePhase(id: number, title: string, status: TodoStatus = "pending"): PlanPhase {
  const now = new Date().toISOString()
  return { id, title, status, created_at: now, updated_at: now }
}

export function nextTaskId(doc: Pick<TodoDocument, "tasks">): number {
  return Math.max(0, ...doc.tasks.map((t) => t.id)) + 1
}

export interface CoherenceCheck {
  ok: boolean
  issues: string[]
}

/**
 * Deterministic coherence/health report for a document.
 * Verifies schema version, enum values, unique ids, phase references and
 * history shape. Used by `todo_stat` so the "plan & todos are coherent and
 * up to date" verdict is computed by code, never by the model's judgement.
 */
export function checkCoherence(doc: TodoDocument): CoherenceCheck {
  const issues: string[] = []
  if (doc.schema_version !== TODO_VERSION) {
    issues.push(`schema_version is ${doc.schema_version}, expected ${TODO_VERSION}`)
  }
  if (!isString(doc.metadata.project) || !doc.metadata.project.trim()) {
    issues.push("metadata.project is missing")
  }
  if ((TODO_STAGES as readonly string[]).indexOf(doc.metadata.stage) === -1) {
    issues.push(`metadata.stage is invalid: ${String(doc.metadata.stage)}`)
  }

  const phaseIds = new Set(doc.plan.map((p) => p.id))
  const seenIds = new Set<number>()
  for (const t of doc.tasks) {
    if (seenIds.has(t.id)) issues.push(`duplicate task id: ${t.id}`)
    seenIds.add(t.id)
    if ((TODO_STATUSES as readonly string[]).indexOf(t.status) === -1) {
      issues.push(`task #${t.id}: invalid status ${String(t.status)}`)
    }
    if ((TODO_PRIORITIES as readonly string[]).indexOf(t.priority) === -1) {
      issues.push(`task #${t.id}: invalid priority ${String(t.priority)}`)
    }
    if (t.phase_id !== null && !phaseIds.has(t.phase_id)) {
      issues.push(`task #${t.id}: phase_id ${t.phase_id} does not exist in plan`)
    }
  }

  for (const p of doc.plan) {
    if ((TODO_STATUSES as readonly string[]).indexOf(p.status) === -1) {
      issues.push(`phase #${p.id}: invalid status ${String(p.status)}`)
    }
  }

  for (const h of doc.history) {
    if (!isString(h.ts) || !isString(h.event)) {
      issues.push("history entry missing ts/event")
    }
  }

  return { ok: issues.length === 0, issues }
}

export function createDefaultTodo(projectName: string, branch: string | null): TodoDocument {
  const now = new Date().toISOString()
  const phase = makePhase(1, "Architecture & Audit", "in_progress")
  return {
    schema_version: TODO_VERSION,
    metadata: {
      project: projectName || "project",
      branch,
      created_at: now,
      last_updated: now,
      current_focus: "Initial onboarding",
      stage: "planning",
    },
    plan: [phase],
    tasks: [
      makeTask(
        {
          text: "Analyze the project architecture and map its core modules",
          priority: "high",
          phase_id: phase.id,
          tags: ["audit"],
          status: "in_progress",
        },
        1,
      ),
      makeTask(
        {
          text: "Document stack, tooling and entrypoints in .opencode/todo.json",
          priority: "medium",
          phase_id: phase.id,
          tags: ["audit"],
        },
        2,
      ),
    ],
    history: [] as HistoryEntry[],
  }
}

const isString = (v: unknown): v is string => typeof v === "string"
const isFiniteNumber = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v)

export function isTodoDocument(value: unknown): value is TodoDocument {
  if (!value || typeof value !== "object") return false
  const doc = value as Record<string, unknown>
  if (!doc.metadata || typeof doc.metadata !== "object") return false
  if (!Array.isArray(doc.plan) || !Array.isArray(doc.tasks)) return false
  return true
}

/**
 * Coerce arbitrary/unknown input into a valid TodoDocument.
 * - Corrupted or missing fields are repaired with safe defaults.
 * - Invalid enum values fall back to the canonical default.
 * - Never throws: used on every read so a broken file can never crash a turn.
 */
export function sanitizeDocument(value: unknown): TodoDocument {
  const raw = (value && typeof value === "object" ? value : {}) as Record<string, any>
  const now = new Date().toISOString()

  const rawMeta = (raw.metadata && typeof raw.metadata === "object" ? raw.metadata : {}) as Record<string, any>

  const hasStatus = (v: unknown): v is TodoStatus => (TODO_STATUSES as readonly string[]).includes(v as string)
  const hasPriority = (v: unknown): v is TodoPriority => (TODO_PRIORITIES as readonly string[]).includes(v as string)
  const hasStage = (v: unknown): v is TodoStage => (TODO_STAGES as readonly string[]).includes(v as string)

  const tasks: TodoTask[] = (Array.isArray(raw.tasks) ? raw.tasks : []).map((t: any, i: number) => ({
    id: Number.isInteger(t?.id) ? (t.id as number) : i + 1,
    text: isString(t?.text) && t.text.trim() ? t.text : `Task ${i + 1}`,
    status: hasStatus(t?.status) ? t.status : "pending",
    priority: hasPriority(t?.priority) ? t.priority : "medium",
    phase_id: Number.isInteger(t?.phase_id) ? (t.phase_id as number) : null,
    tags: Array.isArray(t?.tags) ? t.tags.filter(isString) : [],
    labels: Array.isArray(t?.labels) ? t.labels.filter(isString) : [],
    created_at: isString(t?.created_at) ? t.created_at : now,
    updated_at: isString(t?.updated_at) ? t.updated_at : now,
    estimated_min: isFiniteNumber(t?.estimated_min) ? t.estimated_min : null,
    actual_min: isFiniteNumber(t?.actual_min) ? t.actual_min : null,
  }))

  const plan: PlanPhase[] = (Array.isArray(raw.plan) ? raw.plan : []).map((p: any, i: number) => ({
    id: Number.isInteger(p?.id) ? (p.id as number) : i + 1,
    title: isString(p?.title) && p.title.trim() ? p.title : `Phase ${i + 1}`,
    status: hasStatus(p?.status) ? p.status : "pending",
    created_at: isString(p?.created_at) ? p.created_at : now,
    updated_at: isString(p?.updated_at) ? p.updated_at : now,
  }))

  const history: HistoryEntry[] = (Array.isArray(raw.history) ? raw.history : []).filter(
    (h: any): h is HistoryEntry => Boolean(h && typeof h === "object" && isString(h.ts) && isString(h.event)),
  )

  return {
    schema_version: TODO_VERSION,
    metadata: {
      project: isString(rawMeta.project) ? rawMeta.project : "project",
      branch: isString(rawMeta.branch) ? rawMeta.branch : null,
      created_at: isString(rawMeta.created_at) ? rawMeta.created_at : now,
      last_updated: isString(rawMeta.last_updated) ? rawMeta.last_updated : now,
      current_focus: isString(rawMeta.current_focus) ? rawMeta.current_focus : null,
      stage: hasStage(rawMeta.stage) ? rawMeta.stage : "planning",
    },
    plan,
    tasks,
    history,
  }
}