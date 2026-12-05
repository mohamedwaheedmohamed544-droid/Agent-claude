/**
 * Child process for tests/workforce-lock-pooler.test.ts: takes the workforce lock in a separate OS process (as a second
 * server instance would) and reports when it held it. Only advisory locks; no table is read or written.
 *   tsx tests/workforce-lock-child.ts <workspaceId> <holdMs>
 */
import { withWorkforceLock } from "@/lib/agents/workforce-lock";

const [workspaceId, holdMs] = process.argv.slice(2);
const requested = Date.now();
withWorkforceLock(workspaceId, async () => {
  const start = Date.now();
  await new Promise((r) => setTimeout(r, Number(holdMs)));
  return { start, end: Date.now() };
}).then(
  (r) => { console.log(JSON.stringify({ ok: true, requested, ...r })); process.exit(0); },
  (e) => { console.log(JSON.stringify({ ok: false, requested, failedAt: Date.now(), code: e.code ?? e.message })); process.exit(0); },
);
