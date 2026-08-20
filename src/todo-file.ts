/**
 * Filesystem helpers - locate, read, validate, write the todo document.
 * Pure `node:fs` + `node:path`: deterministic and cross-platform
 * (Windows / macOS / Linux).
 */
import fs from "node:fs"
import path from "node:path"
import { createDefaultTodo, sanitizeDocument, type TodoDocument } from "./schema"

export interface TodoFileOptions {
  filePath?: string
  ignoreMode?: "gitinfo" | "none"
}

export function locateTodoFile(directory: string, filePath?: string): string {
  if (filePath && path.isAbsolute(filePath)) return filePath
  return filePath ? path.join(directory, filePath) : path.join(directory, ".opencode", "todo.json")
}

/** Deterministic branch detection by reading .git/HEAD (no shell required). */
export function gitBranch(directory: string): string | null {
  try {
    const headPath = path.join(directory, ".git", "HEAD")
    const head = fs.readFileSync(headPath, "utf8").trim()
    if (head.startsWith("ref:")) {
      const ref = head.slice(4).trim()
      return ref.replace(/^refs\/heads\//, "")
    }
    return null
  } catch {
    return null
  }
}

/**
 * Keep the todo file local-only per project by appending it to
 * `.git/info/exclude` (does not touch the repository or `.gitignore`).
 */
export function ensureGitIgnoreLocal(directory: string, filePath?: string): void {
  try {
    const excludePath = path.join(directory, ".git", "info", "exclude")
    if (!fs.existsSync(excludePath)) return
    const entry = path.relative(directory, locateTodoFile(directory, filePath)).split(path.sep).join("/")
    if (!entry) return
    const existing = fs.readFileSync(excludePath, "utf8")
    if (existing.split(/\r?\n/).some((line) => line.trim() === entry)) return
    fs.appendFileSync(excludePath, `\n# opencode-todo-sync (auto-managed, local only)\n${entry}\n`)
  } catch {
    /* best effort */
  }
}

export function loadDocument(
  directory: string,
  opts: TodoFileOptions = {},
): { doc: TodoDocument; created: boolean; storedPath: string } {
  const storedPath = locateTodoFile(directory, opts.filePath)
  const dirPath = path.dirname(storedPath)

  try {
    fs.mkdirSync(dirPath, { recursive: true })
  } catch {
    /* fall through to best-effort reads below */
  }

  const branch = gitBranch(directory)

  if (!fs.existsSync(storedPath)) {
    const doc = createDefaultTodo(path.basename(directory), branch)
    try {
      fs.writeFileSync(storedPath, JSON.stringify(doc, null, 2) + "\n", "utf8")
    } catch {
      /* un-writable dir: still return an in-memory doc so the session works */
    }
    return { doc, created: true, storedPath }
  }

  let raw: unknown = null
  try {
    raw = JSON.parse(fs.readFileSync(storedPath, "utf8"))
  } catch {
    raw = null
  }

  const doc = sanitizeDocument(raw)
  if (doc.metadata.branch !== branch && branch) {
    doc.metadata.branch = branch
    try {
      fs.writeFileSync(storedPath, JSON.stringify(doc, null, 2) + "\n", "utf8")
    } catch {
      /* ignore */
    }
  }
  return { doc, created: false, storedPath }
}

export function saveDocument(directory: string, storedPath: string, doc: TodoDocument): void {
  doc.metadata.last_updated = new Date().toISOString()
  const branch = gitBranch(directory)
  if (branch) doc.metadata.branch = branch
  fs.writeFileSync(storedPath, JSON.stringify(doc, null, 2) + "\n", "utf8")
}

export function appendHistory(
  doc: TodoDocument,
  event: string,
  detail?: string,
): void {
  doc.history.push({ ts: new Date().toISOString(), event, detail })
}