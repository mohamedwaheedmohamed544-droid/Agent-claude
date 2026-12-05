// Probe: session-level vs transaction-level advisory locks through PgBouncer in transaction mode.
import pg from "pg";
const { Pool } = pg;
const url = process.argv[2];
const key = "workforce:probe-" + Date.now();
(async () => {
  const pa = new Pool({ connectionString: url, max: 2 }), pb = new Pool({ connectionString: url, max: 2 });
  // --- session lock (current design)
  const a = await pa.connect();
  await a.query("SELECT pg_advisory_lock(hashtext($1))", [key]);
  const bs = [];
  for (let i = 0; i < 5; i++) { const b = await pb.connect(); const r = await b.query("SELECT pg_try_advisory_lock(hashtext($1)) AS ok, pg_backend_pid() AS pid", [key]); bs.push(r.rows[0]); if (r.rows[0].ok) await b.query("SELECT pg_advisory_unlock(hashtext($1))", [key]); b.release(); }
  const apid = (await a.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
  const un = (await a.query("SELECT pg_advisory_unlock(hashtext($1)) AS released", [key])).rows[0].released;
  a.release();
  const leaked = (await pa.query("SELECT count(*)::int AS n FROM pg_locks WHERE locktype='advisory' AND objid = (hashtext($1)::bigint & 4294967295)::oid", [key])).rows[0].n;
  console.log(JSON.stringify({ mode: "session", otherClientAcquiredWhileHeld: bs.filter((x) => x.ok).length, attempts: bs.length, unlockReturned: un, leakedLocksAfterUnlock: leaked, holderPidChanged: bs.some(x=>x.pid===apid) }));
  await pa.query("SELECT pg_advisory_unlock_all()").catch(()=>{});
  // --- transaction lock (proposed)
  const key2 = key + "-x";
  const c = await pa.connect();
  await c.query("BEGIN"); await c.query("SELECT pg_advisory_xact_lock(hashtext($1))", [key2]);
  const tries = [];
  for (let i = 0; i < 5; i++) { const d = await pb.connect(); await d.query("BEGIN"); tries.push((await d.query("SELECT pg_try_advisory_xact_lock(hashtext($1)) AS ok", [key2])).rows[0].ok); await d.query("COMMIT"); d.release(); }
  await c.query("COMMIT"); c.release();
  const d = await pb.connect(); await d.query("BEGIN"); const after = (await d.query("SELECT pg_try_advisory_xact_lock(hashtext($1)) AS ok", [key2])).rows[0].ok; await d.query("COMMIT"); d.release();
  console.log(JSON.stringify({ mode: "transaction", otherClientAcquiredWhileHeld: tries.filter(Boolean).length, attempts: tries.length, acquiredAfterCommit: after }));
  await pa.end(); await pb.end();
})().catch((e) => { console.error(e.message); process.exit(1); });
