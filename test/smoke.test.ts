import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"

import { createDefaultTodo, makeTask, nextTaskId, sanitizeDocument } from "../src/schema"
import { ensureGitIgnoreLocal, gitBranch, loadDocument, saveDocument } from "../src/todo-file"
import { fsListFiles, runAudit } from "../src/audit"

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