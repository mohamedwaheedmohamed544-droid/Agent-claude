# Customer Operating Profile (COP) — contract

The authority is COP V7.5 (handover V2, Appendix A). This file documents what the code implements, and the few places
where the implementation had to choose a concrete form the specification leaves open.

## Status

- **PR-1.1 (this code):** pure model, no database tables, no routes, no prompt use.
- **Decisions applied:**
  - approved P1-D2, D2a, D10, D16, D17, D21, D22, D24 (option C), D26, D28;
  - P1-D6 Deny.
- **Nothing calls COP yet.** `COP_SCHEMA_MANIFEST` is empty, so COP is never "ready". The routes (`copRoute`), the refresh and the Facts API arrive in PR-1.2 to 1.5.
- **COP data does not reach AI prompts in Phase 1** (handover §7.2). CTX-D1 approves that only once every prerequisite is met.

## Modules (`src/lib/intelligence/cop/`)

| File | Owns | Spec |
|---|---|---|
| `types.ts` | Origins, confidence by origin, classes, access kinds | §2, §5.2, §5.7.2 |
| `provenance.ts` | `isUserConfirmed` (the only confirmation test) | §2, P1-D26 |
| `versions.ts` | `COP_*_VERSION`, `RUNNING`, `COP_VERSION_HISTORY`, `classifyTuple`, `copTupleClassSql`, release contract | §4.1, §4.1a, P1-D17 |
| `compat.ts` | `isReadableByRunning` (P_read), `decideRead` (§4.1b table), servability | §4.1b, P1-D21, P1-D28 |
| `facts-schema.ts` | Facts allow-list (six proposed keys, P1-D8 open) and strict value schemas with normalization | §3.5 |
| `schema.ts` | `CopProfileSchema` (stored), `CopResponseSchema`, `CopVersionsResponseSchema` | §5.6.1 |
| `fields.ts` | Path grammar, `defineRegistry`, `FIELD_REGISTRY`, `PUBLIC_PATH_MAP`, `INTERNAL_ONLY`, schema walker | §5.6, P1-D22 |
| `access.ts` | `CLASS_POLICY` (option C), `WRITE_POLICY` (D6 Deny), kinds from `getMembership()`, permission sets | §5.7, P1-D10 |
| `project.ts` | `projectCop`, `assertSerialized` (fail closed, HTTP 500 `cop_projection_error`) | §5.6.3 |
| `build.ts` | `buildCop`, P_inputs (`inputsWithinContract`), P_build, `computeNeedsConfirmation` | §1, §2, §3.5, §4.1b |
| `hash.ts` | `hashCop` (content only), `diffCop` | §4.1 |
| `status.ts` | `copStatus`: `refreshStatus` precedence and `conditions` | §5.3a, P1-D16 |
| `response.ts` | `buildAdminResponse`: copies only the `PUBLIC_PATH_MAP` sources | §5.6.1 |
| `schema-manifest.ts` | `COP_SCHEMA_MANIFEST` structure (empty) and the schema-error SQLSTATEs | §6.3 |

## Builder rules (§1, §2)

- **`workspaceContext`:**
  - It comes only from a current confirmed Fact; otherwise it is `unspecified` with origin `default`.
  - ONB-2's workspace type (`individual`/`team`/`organization`) is an onboarding answer, so it is **not** used.
  - Neither are size, member count, the organization link or the sign-up method.
- **Default-equal rule:**
  - `country = SA` is `unverified`; so is a stored time zone equal to `Asia/Riyadh`.
  - With no stored time zone, the value is `null` with origin `default`.
- **Quick sign-up answers that are required are `provided`:** industry, language, focus areas (help areas), email provider (`systems`), and size when given. An individual without a size gets `null` (`default`), never an invented size.
- **`inferred` at 0.6:**
  - tasks (derived from help areas);
  - functions, whenever any function was derived from a help area;
  - the calendar entry copied from the email provider. It carries `origin: "inferred"` on its element; the email entry carries `"provided"`.
- **`default`:** offerings, target customers, priorities, sensitive data (the quick sign-up does not ask).
- **`system` at 1.0:** connected integrations, departments, member count, organization link, completeness. Completeness is the share of customer-describable attributes that hold data.
- **Facts:**
  - A current confirmed, valid Fact overrides an attribute with origin `confirmed` and confidence 1.0.
  - A stored value that is no longer valid is treated as absent and reported (`onInvalidFact`); the attribute is added to `needsConfirmation`.
  - In strict (fallback) builds the same input makes P_inputs false (503).

## Implementation choices within the specification

1. **Facts element shape.**
   - Each element of `facts[]` carries its value in a field **named after its key** (`facts[].country`, `facts[].industry.key`, `facts[].industry.detail`, `facts[].organizationSize`, …) instead of one `value` field.
   - Reason: §5.6.3 requires one class per leaf, while Fact values have different classes: `organizationSize` is B, `industry.detail` is BT, the others are A. A single `facts[].value` leaf could not be classed.
   - The array form and the actor paths (`facts[].changedBy.id`) are as in §5.4 and §5.6.2.
2. **Diffs** have the profile's shape: `versions[].diff.before.<attr>.<field>` and `…after…`. Every diff leaf therefore has the class of the profile leaf it shows, and diffs are filtered by class (§5.3 notes). The versions route itself requires class F (§5.7.5 rule e).
3. **Class assignments not spelled out leaf by leaf in §5.3:**
   - `needsConfirmation[]` is E (provenance metadata).
   - `meta.persisted`, `meta.stale` and `meta.compatibility` are F (version metadata).
   - `facts[].key` is A (it names a value the kind may already see).
4. **Computed sources.** Besides the four named in §5.6.1, `PUBLIC_PATH_MAP` uses the computed values `conditions`, `persisted`, `stale`, `compatibility` and `actorName`. All of them are read-path results; none is stored.
5. **A `null` for a nullable object** (e.g. `profile.industry.value` with no answers) is emitted only if the kind may see at least one leaf beneath it.
6. **`compat.ts`** holds P_read and the §4.1b decision. They sit apart from `versions.ts` so that the version constants do not import the schemas (no import cycle). P_inputs and P_build are in `build.ts` until the collector lands in PR-1.3.

## Tests (PR-1.1)

`tests/cop/`, 190 tests:

| Group | IDs | Note |
|---|---|---|
| Registry and projection | PM1–PM7, PM9–PM16 | PM8 is PR-1.5 |
| Version compatibility | VC7, VC10 | VC10 evaluates the SQL form on the local test database, read-only, for all 4,096 pairs |
| Authorization (pure policy) | AZ1–AZ6c, AZ9, AZ22 (classes), AZ24, AZ32 (pure), AZ38 | — |
| Provenance semantics | G1–G3 | — |
| Readability function | NR1–NR5, NR11–NR15 | — |
| Status semantics | §5.3a worked examples | — |
| Builder rules | §1, §2, §3.5 | — |
