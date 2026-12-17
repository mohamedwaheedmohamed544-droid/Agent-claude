// Throwaway empirical experiment for Task 2 (Phase 2F Final Completion Gate).
// Question: under PgBouncer transaction pooling, can current_database()/current_user/session_user
// differ between two ADJACENT autocommit statements on the SAME client-side connection, even though
// pg_backend_pid() may differ (proven to rotate in the prior phase)?
import { Client } from "pg";

const POOLER_URL =
  "postgres://nexus_test_runner:nxq7f3a2b1c9d4e5f6a7b8c9d0e1f2a3@127.0.0.1:6432/nexus_test";

type Signals = { db: string; cu: string; su: string; pid: number };

async function readSignals(c: Client): Promise<Signals> {
  const r = await c.query(
    "SELECT current_database() AS db, current_user AS cu, session_user AS su, pg_backend_pid() AS pid"
  );
  return r.rows[0];
}

async function injectConcurrentLoad(n: number) {
  const clients = Array.from({ length: n }, () => new Client({ connectionString: POOLER_URL }));
  await Promise.all(clients.map((c) => c.connect()));
  await Promise.all(clients.map((c) => c.query("SELECT pg_sleep(0.05), pg_backend_pid()")));
  await Promise.all(clients.map((c) => c.end()));
}

async function main() {
  let mismatches = 0;
  let pidRotations = 0;
  const trials = 200;

  for (let i = 0; i < trials; i++) {
    const c = new Client({ connectionString: POOLER_URL });
    await c.connect();

    const first = await readSignals(c);

    // Inject concurrent other-client load between the two adjacent statements to maximize
    // the chance that PgBouncer reassigns a different backend session to this client's next statement.
    await injectConcurrentLoad(8);

    const second = await readSignals(c);

    await c.end();

    if (first.pid !== second.pid) pidRotations++;
    if (first.db !== second.db || first.cu !== second.cu || first.su !== second.su) {
      mismatches++;
      console.log(
        `MISMATCH trial ${i}: first=${JSON.stringify(first)} second=${JSON.stringify(second)}`
      );
    }
  }

  console.log(`\nTrials: ${trials}`);
  console.log(`Backend PID rotations between adjacent statements: ${pidRotations}`);
  console.log(`current_database/current_user/session_user mismatches: ${mismatches}`);
}

main().then(
  () => process.exit(0),
  (e) => {
    console.error(e);
    process.exit(1);
  }
);
