/**
 * Deterministic project audit.
 *
 * `todo_audit` never "guesses" anything about the project: it only lists real
 * facts gathered from the filesystem (tracked files, manifests, structure) and
 * turns them into a *proposed* plan of pending tasks. The AI can then confirm
 * or adjust it - nothing is ever reconstructed from memory.
 */
import fs from "node:fs"
import path from "node:path"
import {
  createDefaultTodo,
  makePhase,
  makeTask,
  type TodoDocument,
} from "./schema"

export type FileLister = (root: string) => string[] | Promise<string[]>
export type AuditLanguage = "en" | "fr"

export interface AuditFact {
  type: "manifest" | "ci" | "docker" | "structure"
  label: string
  detail: string
}

export interface AuditResult {
  project: string
  branch: string | null
  facts: AuditFact[]
  proposal: TodoDocument
}

const SKIP_DIRS = new Set(["node_modules", ".git", ".opencode", "dist", "build", ".next", ".cache", "vendor", ".venv", "target"])

/** Recursive filesystem walk - used as a fallback when the repo is not git-tracked. */
export function fsListFiles(root: string): string[] {
  const out: string[] = []
  const walk = (dir: string) => {
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue
        walk(full)
      } else if (entry.isFile()) {
        out.push(full)
      }
    }
  }
  walk(root)
  return out
}

/** Most recently modified file in the worktree (project state dirs excluded). */
export function findLastModifiedFile(
  root: string,
): { path: string; mtime: string } | null {
  let bestAbs: string | null = null
  let bestMtime = -Infinity
  const walk = (dir: string) => {
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue
        walk(full)
      } else if (entry.isFile()) {
        try {
          const mtime = fs.statSync(full).mtimeMs
          if (mtime > bestMtime) {
            bestMtime = mtime
            bestAbs = full
          }
        } catch {
          /* ignore unreadable files */
        }
      }
    }
  }
  walk(root)
  if (bestAbs === null) return null
  return {
    path: path.relative(root, bestAbs).split(path.sep).join("/"),
    mtime: new Date(bestMtime).toISOString(),
  }
}

interface ManifestRule {
  file: string
  label: string
  frameworks?: string[]
}

const MANIFEST_RULES: ManifestRule[] = [
  { file: "package.json", label: "Node.js / npm", frameworks: ["next", "nuxt", "react", "vue", "svelte", "express", "fastify", "nest", "astro"] },
  { file: "bun.lock", label: "Bun" },
  { file: "pnpm-lock.yaml", label: "pnpm" },
  { file: "yarn.lock", label: "Yarn" },
  { file: "Cargo.toml", label: "Rust / Cargo" },
  { file: "go.mod", label: "Go modules" },
  { file: "pyproject.toml", label: "Python / Poetry", frameworks: ["django", "flask", "fastapi"] },
  { file: "requirements.txt", label: "Python / pip" },
  { file: "pom.xml", label: "Java / Maven" },
  { file: "build.gradle", label: "Java / Gradle" },
  { file: "composer.json", label: "PHP / Composer", frameworks: ["laravel", "symfony"] },
  { file: "Gemfile", label: "Ruby / Bundler", frameworks: ["rails"] },
]

const CI_RULES = ["github/workflows", "gitlab-ci.yml", "Jenkinsfile", "circleci", "azure-pipelines.yml"]
const DOCKER_RULES = ["Dockerfile", "docker-compose.yml", "docker-compose.yaml", "Containerfile"]

const I18N = {
  phaseAudit: { en: "Architecture & Audit", fr: "Architecture & Audit" },
  phaseSetup: { en: "Setup & Tooling", fr: "Configuration & Outillage" },
  phaseTests: { en: "Test Suite", fr: "Suite de tests" },
  phaseCi: { en: "CI / CD", fr: "Intégration continue" },
  phaseDocs: { en: "Documentation & Cleanup", fr: "Documentation & Nettoyage" },
}

export interface RunAuditOptions {
  lang?: AuditLanguage
}

export async function runAudit(
  root: string,
  branch: string | null,
  listFiles: FileLister,
  opts: RunAuditOptions = {},
): Promise<AuditResult> {
  const lang: AuditLanguage = opts.lang ?? "en"
  const defaultDoc = createDefaultTodo(path.basename(root), branch)
  const proposal: TodoDocument = { ...defaultDoc, metadata: { ...defaultDoc.metadata, current_focus: null } }
  const facts: AuditFact[] = []
  let id = 0
  const next = () => ++id

  let files: string[] = []
  try {
    files = [...(await Promise.resolve(listFiles(root)))]
  } catch {
    files = []
  }
  const fileNames = new Set(files.map((f) => path.basename(f).toLowerCase()))

  const hasByName = (...names: string[]) => names.some((n) => fileNames.has(n.toLowerCase()))
  const hasCircular = (...names: string[]) =>
    names.some((n) => files.some((f) => f.replace(/[\\/]/g, "").toLowerCase().includes(n.toLowerCase())))
  const existsOnFs = (rel: string) => fs.existsSync(path.join(root, rel))

  // ---- stack detection ------------------------------------------------
  const stack: string[] = []
  for (const rule of MANIFEST_RULES) {
    const present = hasByName(rule.file) || existsOnFs(rule.file)
    if (!present) continue
    stack.push(rule.label)
    facts.push({ type: "manifest", label: rule.label, detail: `detected ${rule.file}` })
    if (rule.file === "package.json") {
      try {
        const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"))
        const deps = { ...(pkg?.dependencies ?? {}), ...(pkg?.devDependencies ?? {}) }
        for (const fw of rule.frameworks ?? []) {
          if (Object.keys(deps).some((d) => d.includes(fw))) {
            stack.push(fw)
            facts.push({ type: "manifest", label: `Framework: ${fw}`, detail: "found in package.json dependencies" })
          }
        }
      } catch {
        /* unreadable manifest: skip */
      }
    }
  }

  const ciDetected = CI_RULES.some((n) => hasCircular(n.split("/")[0] ?? n) || hasByName(n) || existsOnFs(n))
  if (ciDetected || existsOnFs(".github")) {
    stack.push("GitHub Actions / CI")
    facts.push({ type: "ci", label: "CI / CD", detail: ".github or CI config found" })
  }
  const dockerDetected = DOCKER_RULES.some((n) => hasByName(n) || existsOnFs(n))
  if (dockerDetected) {
    stack.push("Docker")
    facts.push({ type: "docker", label: "Docker", detail: "Dockerfile / compose file found" })
  }

  const tsDetected = hasByName("tsconfig.json") || existsOnFs("tsconfig.json")
  if (tsDetected && !stack.includes("TypeScript")) {
    stack.push("TypeScript")
    facts.push({ type: "manifest", label: "TypeScript", detail: "tsconfig.json detected" })
  }

  // ---- structure detection --------------------------------------------
  if (existsOnFs("src") || hasByName("src")) {
    facts.push({ type: "structure", label: "src/ layout", detail: "source lives under src/" })
  }
  const testsDetected =
    hasCircular("test") || hasByName("vitest.config.ts", "jest.config.js", "pytest.ini", "Cargo.toml")
  if (testsDetected) {
    facts.push({ type: "structure", label: "Tests", detail: "test configuration or test files found" })
  }
  if (existsOnFs("docs") || hasByName("docs")) {
    facts.push({ type: "structure", label: "Documentation", detail: "docs/ directory present" })
  }

  // ---- proposed plan ---------------------------------------------------
  const t = (key: keyof typeof I18N) => I18N[key][lang]

  const phaseAudit = makePhase(1, t("phaseAudit"), "in_progress")
  const phaseSetup = makePhase(2, t("phaseSetup"), "pending")
  const phaseTests = makePhase(3, t("phaseTests"), "pending")
  const phaseCi = makePhase(4, t("phaseCi"), "pending")
  const phaseDocs = makePhase(5, t("phaseDocs"), "pending")

  const langTasks = {
    auditExplore:
      lang === "fr"
        ? "Explorer la structure du code et cartographier les modules principaux"
        : "Explore the codebase structure and map the core modules",
    auditStack:
      lang === "fr"
        ? "Documenter la stack et l'outillage dans .opencode/todo.json"
        : "Document the stack and tooling in .opencode/todo.json",
    setupDeps:
      lang === "fr"
        ? `Installer les dépendances et valider le build local (${stack.join(", ") || "stack détectée"})`
        : `Install dependencies and validate the local build (${stack.join(", ") || "detected stack"})`,
    setupEnv:
      lang === "fr"
        ? "Configurer l'environnement local (.env, scripts, workflow dev)"
        : "Configure the local environment (.env, scripts, dev workflow)",
    tests:
      lang === "fr"
        ? "Identifier et exécuter la suite de tests existante"
        : "Identify and run the existing test suite",
    testsAdd:
      lang === "fr"
        ? "Ajouter des tests pour les modules critiques"
        : "Add tests for the critical modules",
    ci:
      lang === "fr"
        ? "Configurer le pipeline CI avec la configuration détectée"
        : "Configure a CI pipeline using the detected config",
    ciCheck:
      lang === "fr"
        ? "Ajouter un job de vérification (lint, typecheck, build, tests)"
        : "Add a verification job (lint, typecheck, build, tests)",
    docs:
      lang === "fr"
        ? "Rédiger ou compléter le README et la documentation"
        : "Write or complete the README and documentation",
    cleanup:
      lang === "fr"
        ? "Nettoyer le code mort, TODO et dépendances inutilisées"
        : "Clean up dead code, TODOs and unused dependencies",
  }

  const proposals: TodoDocument = {
    ...proposal,
    plan: [phaseAudit, phaseSetup, phaseTests, phaseCi, phaseDocs],
    tasks: [
      makeTask({ text: langTasks.auditExplore, priority: "high", phase_id: 1, tags: ["audit"], status: "in_progress" }, next()),
      makeTask({ text: langTasks.auditStack, priority: "medium", phase_id: 1, tags: ["audit"] }, next()),
      makeTask({ text: langTasks.setupDeps, priority: "high", phase_id: 2, tags: ["setup"] }, next()),
      makeTask({ text: langTasks.setupEnv, priority: "medium", phase_id: 2, tags: ["setup"] }, next()),
      makeTask({ text: langTasks.tests, priority: "high", phase_id: 3, tags: ["tests"] }, next()),
      makeTask({ text: langTasks.testsAdd, priority: "medium", phase_id: 3, tags: ["tests"] }, next()),
      makeTask({ text: langTasks.ci, priority: "medium", phase_id: 4, tags: ["ci"] }, next()),
      makeTask({ text: langTasks.ciCheck, priority: "low", phase_id: 4, tags: ["ci"] }, next()),
      makeTask({ text: langTasks.docs, priority: "medium", phase_id: 5, tags: ["docs"] }, next()),
      makeTask({ text: langTasks.cleanup, priority: "low", phase_id: 5, tags: ["cleanup"] }, next()),
    ],
    history: [
      {
        ts: new Date().toISOString(),
        event: "audit",
        detail: `Stack detected: ${stack.join(", ") || "none"}. Facts: ${facts.length}`,
      },
    ],
  }

  return { project: path.basename(root), branch, facts, proposal: proposals }
}