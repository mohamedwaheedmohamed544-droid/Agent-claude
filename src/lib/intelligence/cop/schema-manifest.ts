/**
 * COP_SCHEMA_MANIFEST structure (§6.3). PR-1.1 ships the structure only; it grows with each migration PR
 * (1.2: 045; 1.3: 045 and 046; 1.5: 045–047). copSchemaReady() and its cache are PR-1.2/1.3.
 */
export interface ManifestColumn { name: string; dataType: string; notNull: boolean }
export interface ManifestTable { name: string; columns: ManifestColumn[] }
export interface ManifestConstraint { table: string; name: string; kind: "p" | "c" | "f" | "u"; onDeleteCascade?: boolean }
export interface ManifestIndex { table: string; name: string }
export interface ManifestSequence { name: string; dataType: "bigint"; increment: 1; cacheSize: 1; cycle: false }
export interface ManifestMigration {
  /** e.g. "045_cop_profiles.sql" */
  name: string;
  /** Expected sha256 of the file, equal to schema_migrations.checksum (test MG8). */
  sha256: string;
  tables: ManifestTable[];
  constraints: ManifestConstraint[];
  indexes: ManifestIndex[];
  sequences: ManifestSequence[];
}
export type CopSchemaManifest = readonly ManifestMigration[];

/** Empty in PR-1.1: COP has no tables yet, so COP is never "ready" and no COP path runs. */
export const COP_SCHEMA_MANIFEST: CopSchemaManifest = [];

/** SQLSTATEs that invalidate a positive readiness cache (§6.3 point 4). */
export const SCHEMA_ERROR_SQLSTATES: ReadonlySet<string> = new Set(["42P01", "42703", "42704", "42P10"]);
