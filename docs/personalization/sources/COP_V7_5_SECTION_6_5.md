<!-- Verbatim copy of COP V7.5 (handover V2, Appendix A) §6.5. Do not edit. -->
### 6.5 Migration execution policy (Production, Preview, Development, local and CI)

This is the single authority for migration authorization. Nothing here is environment-verified. D32 remains open; recommend C, with a narrowly scoped runner check, rather than relying on a build-only wrapper. The exact implementation requires separate PR-0.11 approval.

**1. Required properties:**

| # | Requirement |
|---|---|
| P-1 | Only a controlled, explicitly authorized Production Git deployment from `main`, targeting the verified Production database, may migrate Production. No manual/CLI Production fallback is authorized; any break-glass policy is a separate decision. |
| P-2 | Preview, Development, local and CI may migrate only positively identified, approved isolated databases, using isolated credentials. |
| P-3 | Preview must not migrate Production if a variable is misconfigured. Until isolation and controls are evidenced, no migration-bearing branch may be pushed (BLK-16). |
| P-4 | Missing or ambiguous Production DATABASE_URL/provenance/target must fail the build, not skip migrations or permit promotion. |
| P-5 | Verify migration success and target schema before Production promotion. If automatic promotion cannot enforce this gate, withhold migration-bearing pushes and agree a controlled release process. COP flag remains off until separately authorized. |

**2. Signals and trust boundaries:** VERCEL and VERCEL_ENV identify reported environment; VERCEL_GIT_COMMIT_REF reports Git branch (availability/trust unverified, A-29). None alone authenticates an authorized deployment. MIGRATE_ALLOW_NON_PRODUCTION is intent, not isolation. Fingerprint = SHA-256 of normalized host (lowercase, verified direct/pooler variants), port and database name; it is a target hint, not proof that a Neon endpoint/alias is isolated. Compare with positively verified Production and approved isolated targets (DP13, DP15), reject malformed, ambiguous or unverified URLs. Never log URLs or credentials. Credential isolation and ownership/DDL privileges are the primary boundary; a person with Production DDL credentials can bypass a repository script or spoof env metadata. Preview/local/CI must not receive Production DDL credentials. Verify how Vercel metadata is supplied and who can override it. No secret rotation or configuration change in this plan.

**3. D32 options (all open):**

| Option | Protection | Residual risks / acceptance |
|---|---|---|
| A — External configuration only | Isolated targets and credentials if correctly configured | Existing optional runner and manual path do not enforce P-1/P-4; insufficient by itself unless separate verified external release/credential controls enforce every property. DP6/DP7 plus equivalent evidence required; do not close BLK-16 merely by choosing A. |
| B — Repository guard (PR-0.11) | Fail-closed build and direct runner policy | Metadata can be spoofed, fingerprint alone cannot establish isolation; external evidence is still necessary. Requires DP1–DP15 as applicable. |
| C — Both (recommended) | Environment/credential separation plus code-level guard and release verification | Requires both evidence sets; no absolute guarantee against a privileged operator. |

**4. Guard decision table (proposed B/C):** evaluate common input validation first, then context rows in the listed order. `local/CI` is an explicit supported non-production context, not a catch-all for missing Vercel variables. Unclassified contexts fail. The direct runner must invoke the same policy before connecting. Use non-secret verified target identities; exact config format and provenance mechanism are PR-0.11 design decisions, not already implemented.

| # | Condition | Action |
|---|---|---|
| GD1 | Explicit local/CI/manual non-production migration, VERCEL unset | Run (0) only with verified isolated target, opt-in and isolated migration credential. Missing URL/opt-in, Production or ambiguous target, or unsupported context → fail (1). Never grant a blanket local bypass. |
| GD2 | Required target identity configuration absent/malformed, or URL malformed/ambiguous when supplied | Fail (1). No DB connection. |
| GD3 | Unknown or inconsistent execution context / VERCEL_ENV missing on Vercel | Fail (1). |
| GD4 | Production and DATABASE_URL missing | Fail (1). |
| GD5 | Production, missing/non-main commit ref, unsupported CLI, or unverified deployment authorization | Fail (1). |
| GD6 | Production target does not match verified Production identity | Fail (1). |
| GD7 | Production, verified authorized main Git deployment, correct target and credential policy | Run (0). |
| GD8 | Preview/Development points at Production, unknown or ambiguous non-production target, or violates credential isolation | Fail (1). |
| GD9 | Preview/Development build with no URL, otherwise authorized skip context | Skip (78); no migration runner. |
| GD10 | Preview/Development, positively verified isolated target and opt-in | Run (0). |
| GD11 | Preview/Development, verified isolated target without opt-in | Skip (78) for build only; explicit migration invocation fails. |

Common validation applies before GD1 can return run. No local/manual Production exception. Guard exit status is not a transferable authorization token and does not authorize direct SQL.

**5. Evidence before pushing a migration-bearing branch:** DP6 sanitized read-only Vercel evidence (target identity for each environment, credential isolation, Production Branch, Preview behavior and CLI practice); DP13/DP15 verified target identity and privileges; evidence that the DP7 controlled promotion mechanism is configured and testable (actual migration record verification occurs per deployment before promotion); for B/C, PR-0.11 merged only after DP1–DP5, DP8–DP12 and DP14 pass in isolated test environments. A must demonstrate equivalent enforcement externally. BLK-16 stays open until evidence exists; no production test or unsafe Preview deployment.

**6. Runner interaction.** Candidate: small TypeScript build orchestrator, not a shell-dependent `&&` chain. Guard 0 → run migration, require actual exit 0 → run build; 78 → skip runner and build only in permitted non-production contexts; other exit codes, signals/spawn errors, runner/build failures → fail. Guard checks also run inside `scripts/migrate.ts` before any connection, including direct invocation and `npm run db:migrate`. This is a minimal proposed expansion of PR-0.11's earlier scope; approve explicitly before implementation. Do not change per-file transactional/checksum semantics. DP12 tests real npm-compatible invocation using stub children and verifies signals/failure propagation. DP14 verifies direct runner rejection and zero connection/DDL; DP15 verifies configuration evidence. README must match approved policy. If trustworthy metadata or separate credentials cannot be established on current hosting, do not enable guarded migrations or push migration-bearing branches; agree a safe alternative first. No infrastructure purchase is authorized.

