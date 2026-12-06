<!-- Verbatim copy of COP V7.5 (handover V2, Appendix A) §12. Do not edit. -->
## 12. PR readiness matrix

For every PR: **Tests executed = No. Implementation verified = No.**

| PR | Design complete | Repository evidence | Product decisions resolved | Environment prerequisites verified | Tests specified | Remaining blockers | Verdict |
|---|---|---|---|---|---|---|---|
| **PR-0.11** (migration guard; only if P1-D32 = B or C) | Proposed (§6.5), exact shared runner/provenance mechanism needs scope approval | Existing runner verified | **No:** P1-D32 | **No:** A-29, DP6/DP13/DP15 | Yes (DP1–DP15) | BLK-17; UR10 | **NEEDS CLARIFICATION** |
| **1.1** | Yes | Yes | **No:** P1-D24, P1-D16, D2, D2a, D10 | n/a (pure code) | Yes | BLK-3, BLK-11 | **NEEDS CLARIFICATION** |
| **1.2** | Yes | Yes | **No:** P1-D32 (pushing); P1-D3 | **No:** BLK-16 (pushing); BLK-8, BLK-15 (merge); BLK-13 (deploy) | Yes | BLK-16, BLK-17, BLK-8, BLK-15, BLK-13 | **BLOCKED** (the branch may not be pushed) |
| **1.3** | Yes | Partly | **No:** P1-D5, D33, D35 | **No:** BLK-8 | Yes | BLK-8 | **BLOCKED** |
| **1.3b** | Yes | Partly (EV17 shows sequential jobs) | **No:** P1-D33, D35 | **No:** BLK-9 (a ≥ 110 s window), BLK-8 | Yes | BLK-9, BLK-8 | **BLOCKED** |
| **1.4a** | Yes | Shared files re-diffed at the pre-execution review | n/a | BLK-12 | Yes | upstream PRs | **NEEDS CLARIFICATION** (after 1.3) |
| **1.4b** | Yes | Same as 1.4a | n/a | BLK-12 | Yes | upstream PRs | **NEEDS CLARIFICATION** (after 1.4a) |
| **1.5** | Yes | Yes (EV18) | **No:** P1-D6, D24, D16, D8, D9, D20, D34 | **No:** BLK-16 (pushing; adds 047), BLK-8 (tests) | Yes (AZ39–AZ51 and others) | BLK-3, BLK-16, BLK-8 | **NEEDS CLARIFICATION**, and **BLOCKED** from being pushed |

- **No PR is READY.** All pending §11 decisions applicable to each PR are gates, even if a readiness row lists only the principal blockers. In particular D17/D22/D26/D28 for 1.1; D25 for 1.2; D14/D18/D19/D23/D27/D28/D31/D33/D35 for refresh paths; D29 for hooks; D15/D30/D34 for Facts routes and rollback. D32, BLK-16 and release evidence block all migration-bearing pushes.
- **A planning correction does not authorize implementation.** Every PR still needs its own scope approval.

---

## 13. Consistency audit
