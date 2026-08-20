import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"

import { checkCoherence, createDefaultTodo, makeTask, nextTaskId, sanitizeDocument } from "../src/schema"
import { ensureGitIgnoreLocal, gitBranch, loadDocument, saveDocument } from "../src/todo-file"
import { findLastModifiedFile, fsListFiles, runAudit } from "../src/audit"

function makeFakeRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "todo-sync-test-"))
  fs.mkdirSync(path.join(dir, ".git"), { recursive: true })
  fs.mkdirSync(path.join(dir, ".git", "info"), { recursive: true })
  fs.mkdirSync(path.join(dir, "src"), { recursive: true })
  fs.mkdirSync(path.join(dir, "tests"), { recursive: true })
  fs.writeFileSync(path.join(dir, ".git", "HEAD"), "ref: refs/heads/main\n")
  fs.writeFileSync(
    path.join(dir, ".git", "info", "exclude"),
    "# git ls-files --others --exclude-from=.git/info/exclude\n",
  )
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ dependencies: { next: "15.0.0", react: "19.0.0" } }))
  fs.writeFileSync(path.join(dir, "src", "index.ts"), "export const ping = 1\n")
  fs.writeFileSync(path.join(dir, "tests", "app.test.ts"), "it('works', () => 1)\n")
  fs.writeFileSync(path.join(dir, "Dockerfile"), "FROM node:22\n")
  return dir
}

test("sanitizeDocument repairs corrupt input", () => {
  const doc = sanitizeDocument({ tasks: [{ status: "bogus" }], plan: [] })
  assert.equal(doc.schema_version, 1)
  assert.equal(doc.tasks[0]!.status, "pending")
  assert.equal(doc.tasks[0]!.priority, "medium")
  const empty = sanitizeDocument(null)
  assert.equal(empty.tasks.length, 0)
})

test("createDefaultTodo + makeTask + nextTaskId", () => {
  const doc = createDefaultTodo("my-app", "main")
  assert.equal(doc.metadata.project, "my-app")
  assert.equal(doc.metadata.branch, "main")
  const id = nextTaskId(doc)
  const task = makeTask({ text: "New task", priority: "high" }, id)
  assert.equal(task.status, "pending")
  assert.equal(task.priority, "high")
  doc.tasks.push(task)
  assert.equal(nextTaskId(doc), id + 1)
})

test("gitBranch read from .git/HEAD", () => {
  const dir = makeFakeRepo()
  assert.equal(gitBranch(dir), "main")
})

test("loadDocument creates file, detects branch and respects ignoreMode", () => {
  const dir = makeFakeRepo()
  ensureGitIgnoreLocal(dir)
  const { doc, created, storedPath } = loadDocument(dir)
  assert.equal(created, true)
  assert.equal(doc.metadata.branch, "main")
  assert.ok(fs.existsSync(storedPath))
  const exclude = fs.readFileSync(path.join(dir, ".git", "info", "exclude"), "utf8")
  assert.ok(exclude.includes(".opencode/todo.json"))

  saveDocument(dir, storedPath, doc)
  const again = loadDocument(dir)
  assert.equal(again.created, false)
  assert.equal(again.doc.tasks.length, doc.tasks.length)
  assert.ok(fs.existsSync(storedPath))
  assert.match(fs.readFileSync(storedPath, "utf8"), /"schema_version": 1/)
})

test("checkCoherence reports clean doc as ok and flags corruption", () => {
  const doc = createDefaultTodo("my-app", "main")
  assert.equal(checkCoherence(doc).ok, true)

  doc.schema_version = 99
  doc.tasks.push({ ...makeTask({ text: "Orphan" }, 1), phase_id: 404 })
  doc.tasks.push({ ...makeTask({ text: "Dup id", status: "bogus" as never }, 1) })
  doc.plan[0]!.status = "nope" as typeof doc.plan[0].status
  const report = checkCoherence(doc)
  assert.equal(report.ok, false)
  assert.ok(report.issues.some((i) => i.includes("schema_version")))
  assert.ok(report.issues.some((i) => i.includes("phase_id 404")))
  assert.ok(report.issues.some((i) => i.includes("duplicate task id")))
  assert.ok(report.issues.some((i) => i.includes("invalid status")))
})

test("findLastModifiedFile skips project-state dirs and reports newest file", () => {
  const dir = makeFakeRepo()
  const target = path.join(dir, "src", "index.ts")
  fs.writeFileSync(target, "export const ping = 2\n")
  const later = new Date(Date.now() + 60_000)
  fs.utimesSync(target, later, later)
  const result = findLastModifiedFile(dir)
  assert.ok(result)
  assert.equal(result.path, "src/index.ts")
  assert.ok(!result.path.includes("node_modules"))
  assert.ok(!result.path.includes(".opencode"))
  assert.ok(!Number.isNaN(Date.parse(result.mtime)))
})

test("todo_stat tool returns a coherent, fresh report", async () => {
  const dir = makeFakeRepo()
  ensureGitIgnoreLocal(dir)
  const { doc, storedPath } = loadDocument(dir)
  doc.tasks = []
  doc.metadata.stage = "implementing"
  doc.tasks.push({ ...makeTask({ text: "Build the thing", priority: "high" }, 1), status: "in_progress" })
  doc.metadata.current_focus = "Build the thing"
  saveDocument(dir, storedPath, doc)

  const { makeTools } = await import("../src/tools")
  const tools = makeTools({})
  const stat = JSON.parse(await tools.todo_stat.execute({}, { directory: dir } as never))

  assert.equal(stat.tool, "todo_stat")
  assert.equal(stat.tasks.in_progress, 1)
  assert.equal(stat.tasks.total, 1)
  assert.equal(stat.remaining[0].id, 1)
  assert.equal(stat.coherence.ok, true)
  assert.equal(stat.up_to_date, true)
  assert.ok(stat.last_usage.last_updated)
  assert.ok(stat.last_modified_file)
  assert.ok(!Number.isNaN(Date.parse(stat.last_usage.file_mtime)))
})

test("runAudit detects stack and facts deterministically", async () => {
  const dir = makeFakeRepo()
  const result = await runAudit(dir, "main", fsListFiles)
  assert.equal(result.branch, "main")
  assert.ok(result.facts.some((f) => f.label === "Node.js / npm"))
  assert.ok(result.facts.some((f) => f.label === "Docker"))
  assert.ok(result.proposal.plan.length >= 1)
  assert.ok(result.proposal.tasks.length > 0)
  assert.equal(result.proposal.metadata.project, path.basename(dir))
})