/**
 * Build orchestrator (COP V7.5 §6.5 point 6, PR-0.11). Replaces the shell chain `MIGRATE_OPTIONAL=1 tsx migrate && next
 * build`:
 *   guard 0  → run the migration runner, require its actual exit 0 → run the build
 *   guard 78 → skip the runner and build only, and only in a non-production context
 *   anything else (other exit codes, signals, spawn errors, runner or build failure) → fail
 * The runner (scripts/migrate.ts) evaluates the same guard again before it connects.
 */
import { spawn } from "node:child_process";

export interface Step { cmd: string; args: string[] }
export interface Commands { guard: Step; runner: Step; build: Step }
export type StepResult = { code: number | null; signal: NodeJS.Signals | null; error?: string };

const TSX = "node_modules/.bin/tsx";
export const REAL: Commands = {
  guard: { cmd: TSX, args: ["scripts/migration-guard.ts", "--build"] },
  runner: { cmd: TSX, args: ["scripts/migrate.ts"] },
  build: { cmd: process.execPath, args: ["node_modules/next/dist/bin/next", "build", "--webpack"] },
};

export function runStep(s: Step, env: NodeJS.ProcessEnv): Promise<StepResult> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (r: StepResult) => { if (!settled) { settled = true; resolve(r); } };
    let child;
    try {
      child = spawn(s.cmd, s.args, { stdio: "inherit", env });
    } catch (e) {
      done({ code: null, signal: null, error: (e as Error).message });
      return;
    }
    child.on("error", (e) => done({ code: null, signal: null, error: e.message }));
    child.on("exit", (code, signal) => done({ code, signal }));
  });
}

export interface Outcome { exitCode: 0 | 1; steps: string[]; reason: string }

export async function orchestrate(cmds: Commands, env: NodeJS.ProcessEnv, run = runStep): Promise<Outcome> {
  const steps: string[] = [];
  const bad = (r: StepResult) => r.error ?? (r.signal ? `signal ${r.signal}` : `exit ${r.code}`);

  steps.push("guard");
  const g = await run(cmds.guard, env);
  let migrate: boolean;
  if (!g.error && !g.signal && g.code === 0) migrate = true;
  else if (!g.error && !g.signal && g.code === 78) {
    // Defense in depth: a skip is never acceptable for Production, whatever the guard returned.
    if (env.VERCEL_ENV === "production" || (!env.VERCEL && env.MIGRATION_CONTEXT !== "local" && env.MIGRATION_CONTEXT !== "ci")) {
      return { exitCode: 1, steps, reason: "guard skip is not permitted in this context" };
    }
    migrate = false;
  } else return { exitCode: 1, steps, reason: `guard failed (${bad(g)})` };

  if (migrate) {
    steps.push("runner");
    const r = await run(cmds.runner, env);
    if (r.error || r.signal || r.code !== 0) return { exitCode: 1, steps, reason: `migration runner failed (${bad(r)})` };
  }
  steps.push("build");
  const b = await run(cmds.build, env);
  if (b.error || b.signal || b.code !== 0) return { exitCode: 1, steps, reason: `build failed (${bad(b)})` };
  return { exitCode: 0, steps, reason: migrate ? "migrated and built" : "built without migration (guard skip)" };
}

if (process.argv[1]?.endsWith("vercel-build.ts")) {
  orchestrate(REAL, process.env).then((o) => {
    (o.exitCode ? console.error : console.log)(`[vercel-build] ${o.reason} (steps: ${o.steps.join(" → ")})`);
    process.exit(o.exitCode);
  }, (e) => { console.error(`[vercel-build] ${(e as Error).message}`); process.exit(1); });
}
