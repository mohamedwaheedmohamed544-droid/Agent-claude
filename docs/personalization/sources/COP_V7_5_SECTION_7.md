<!-- Verbatim copy of COP V7.5 (handover V2, Appendix A) §7. Do not edit. -->
## 7. PR breakdown and dependency graph

| PR | Scope (authoritative) | Migration | Hard dependencies |
|---|---|---|---|
| 1.1 | Types and origins; §1 and §2 rules; `buildCop` (accepts an optional `facts` input, empty until 1.5); `hashCop`; `diffCop`; `classifyTuple` and `copTupleClassSql` (§4.1a); `COP_VERSION_HISTORY`; strict zod schemas, `FIELD_REGISTRY` and the generic fail-closed `projectCop` (§5.6); Facts value schemas (§3.5, pure); `PUBLIC_PATH_MAP`, `INTERNAL_ONLY` and `CLASS_POLICY` (§5.6, §5.7); the kind mapping from `AccessContext` (pure); `isUserConfirmed` (§2); `isReadableByRunning` and the P_inputs/P_build contracts (§4.1b); the status function (§5.3a); the `COP_SCHEMA_MANIFEST` structure (§6.3); `docs/COP.md` | — | Option B baseline (§10) |
| 1.2 | Store: the insert and conditional-update primitives used by §4.3, prune to 100, `getLatestCop`, `listCopVersions`, the export entry, and the §6.3 readiness guard with the 045 manifest | 045 | 1.1 |
| 1.3 | Fingerprint v1 (§4.2); collector; the §4.3 refresh transaction with the latest-row `FOR UPDATE` guard; `classifyError` and the retry loop (§4.4); the §4.4a fallback; `getCop` fast path (§4.5); SQ and request coverage (§4.6.2); inline queue statements S1/S2 (attempt-first, covering cleanup, §4.6.5); the §6.3 guard with the 045–046 manifest; the single refresh entry point and the S2 sequence fallback (§4.6.2, §4.6.11); the attempt protocol (§4.4b); NEWER outcome handling (§4.1b); the COP read rate limit (§4.8); `backfill-cop.ts`; flag gating (§13.4) | 046 | 1.2 |
| 1.3b | `cop_reconcile` cron job: S0 claim with lease and abandon limit, fenced S3/S3b/S4 completion (T6b), a budgeted one-row-at-a-time loop (§4.6), and the drift sweep (§4.7). One line in `cron/tick`. | — | 1.3 |
| 1.4a | Hooks (attempt-first, §4.5): onboarding saved or skipped, invitation accepted (both call sites), member role change or removal | — | 1.3 |
| 1.4b | Hooks (attempt-first): organization attach and detach, integration connect and disconnect (OAuth and API key), department create and delete | — | 1.4a |
| 1.5 | Facts (§3.1–§3.4) with validation and the 047 CHECKs (§3.5); attribution (§3.3); fingerprint v2 / `cop-2` (§4.2); the manifest guard (§6.3); the `copRoute` wrapper with `resolveCopAccess` and the route-level authorization (§5.7); COP routes using `projectCop`; `refreshStatus` (§5.3); the §6.3 guard with the 045–047 manifest; the rate limit on COP routes (§4.8); response isolation (§5.6.4) | 047 | 1.3, 1.3b |

`projectCop` and the field registry are in 1.1 because they are pure. That lets the full permission tests (PM1–PM7) land with the model, before any route exists.

```
            1.1 ──► 1.2 ──► 1.3 ──┬──► 1.3b ──┐
                                  │           ├──► 1.5
                                  └──► 1.4a ──┴─(soft)
                                         │
                                         └──► 1.4b
```

**Notes:**
- **(soft):** 1.5 does not need 1.4a, but if 1.4a is already merged, its hooks are covered by the 1.5 tests.
- **Merge order:** 1.1, 1.2, 1.3, then 1.3b, 1.4a, 1.4b in any order respecting the arrows, then 1.5.
- **Conditional PR-0.11** (only if P1-D32 = B or C): the migration environment guard, build orchestrator, minimal direct-runner preconnection check and deployment documentation (§6.5), subject to separate scope approval. It must merge **before** PR-1.2. Nothing else in the graph changes.
- **Removed:** PR-1.6.
- **Branches:** `personalization/pr-1.x-<slug>`, each from `main`. I never merge.

---

## 8. Test matrix
