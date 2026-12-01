"use client";

import Link from "next/link";
import { useMemo } from "react";
import { useT } from "@/components/providers";
import { Alert, Badge, Card, CardHeader, ErrorState, Skeleton, Table, Td, Th } from "@/components/ui";
import { useApi } from "@/lib/client/hooks";
import { useDate } from "../audit-table";
import { ImportsTable, type FactoryState } from "./factory-tab";
import { Mono, StageBadge, VerdictBadge, type Rule, type SkillMeta } from "./shared";

interface RegistryTools { tools: Array<{ name: string; riskLevel: number; enabled: boolean }> }
interface Pending { pending: Array<{ key: string; name: string; version: number; stage: string; createdAt: string }> }

const CLASSES = ["public", "internal", "confidential", "restricted"] as const;

/**
 * Security & Permissions: screening outcomes of the factory (rejected or flagged imports and generations), versions
 * waiting for a human decision, the tools skills require (with their risk level) and data classifications.
 */
export function SecurityTab() {
  const { t } = useT();
  const fmt = useDate();
  const factory = useApi<FactoryState>("/api/admin/skills/factory");
  const lib = useApi<{ items: SkillMeta[]; total: number }>("/api/admin/skills?scope=global&sort=key&pageSize=100");
  const overview = useApi<Pending>("/api/admin/skills?view=overview");
  const registry = useApi<RegistryTools>("/api/admin/registry");
  const rules = useApi<{ rules: Rule[] }>("/api/admin/skills/rules/all");

  const tools = useMemo(() => {
    const m = new Map<string, string[]>();
    for (const s of lib.data?.items ?? []) for (const tool of s.requiredTools) m.set(tool, [...(m.get(tool) ?? []), s.key]);
    const risk = new Map((registry.data?.tools ?? []).map((x) => [x.name, x]));
    return [...m.entries()].map(([name, skills]) => ({ name, skills, risk: risk.get(name)?.riskLevel ?? null, enabled: risk.get(name)?.enabled ?? null }))
      .sort((a, b) => (b.risk ?? 0) - (a.risk ?? 0) || b.skills.length - a.skills.length);
  }, [lib.data, registry.data]);
  const classes = useMemo(() => {
    const c: Record<string, number> = {};
    for (const s of lib.data?.items ?? []) c[s.classification] = (c[s.classification] ?? 0) + 1;
    return c;
  }, [lib.data]);

  const err = factory.error ?? lib.error ?? overview.error;
  if (err) return <ErrorState error={err} onRetry={() => { void factory.reload(); void lib.reload(); void overview.reload(); }} />;
  const flaggedGenerations = (factory.data?.generations ?? []).filter((g) => g.status !== "drafted" || g.verdict === "review" || g.verdict === "reject");
  const review = (overview.data?.pending ?? []).filter((p) => p.stage === "review");
  const restrictive = (rules.data?.rules ?? []).filter((r) => r.effect === "deny").length;

  return (
    <div className="space-y-6" data-testid="skills-security">
      <Alert tone="info">{t("adm.sk.sec.intro")}</Alert>

      <Card>
        <CardHeader title={t("adm.sk.sec.awaiting")} description={t("adm.sk.sec.awaitingDesc")} />
        {!overview.data ? <div className="p-5"><Skeleton className="h-16" /></div> : !review.length ? <p className="px-5 pb-5 text-sm text-fg-3">{t("adm.sk.ov.queueEmpty")}</p> : (
          <Table>
            <thead><tr><Th>{t("adm.sk.col.skill")}</Th><Th>{t("adm.sk.col.version")}</Th><Th>{t("adm.sk.col.stage")}</Th><Th>{t("adm.sk.col.since")}</Th></tr></thead>
            <tbody>{review.map((p) => (
              <tr key={`${p.key}-${p.version}`}>
                <Td><Link className="font-medium text-fg hover:text-accent hover:underline" href={`/admin-panel/skills/${p.key}?section=governance`}><bdi>{p.name}</bdi></Link><Mono className="block text-fg-3">{p.key}</Mono></Td>
                <Td className="tabular-nums">v{p.version}</Td><Td><StageBadge stage={p.stage} /></Td><Td className="whitespace-nowrap text-[12.5px]">{fmt(p.createdAt)}</Td>
              </tr>
            ))}</tbody>
          </Table>
        )}
      </Card>

      <div className="grid gap-6 xl:grid-cols-2">
        <Card>
          <CardHeader title={t("adm.sk.sec.flaggedImports")} description={t("adm.sk.sec.flaggedImportsDesc")} />
          {!factory.data ? <div className="p-5"><Skeleton className="h-16" /></div> : <ImportsTable rows={factory.data.imports} onlyFlagged />}
        </Card>
        <Card>
          <CardHeader title={t("adm.sk.sec.flaggedGenerations")} />
          {!factory.data ? <div className="p-5"><Skeleton className="h-16" /></div> : !flaggedGenerations.length ? <p className="px-5 pb-5 text-sm text-fg-3">{t("adm.sk.fac.none")}</p> : (
            <Table>
              <thead><tr><Th>{t("adm.sk.col.when")}</Th><Th>{t("adm.sk.fac.brief")}</Th><Th>{t("adm.sk.col.status")}</Th><Th>{t("adm.sk.report.screening")}</Th></tr></thead>
              <tbody>{flaggedGenerations.map((g) => (
                <tr key={g.id}>
                  <Td className="whitespace-nowrap text-[12.5px]">{fmt(g.createdAt)}</Td>
                  <Td className="max-w-[18rem]"><span className="line-clamp-2 text-[12.5px]">{g.brief}</span></Td>
                  <Td><Badge tone={g.status === "drafted" ? "success" : "danger"}>{t(`adm.sk.intake.${g.status}`)}</Badge></Td>
                  <Td><VerdictBadge verdict={g.verdict} /></Td>
                </tr>
              ))}</tbody>
            </Table>
          )}
        </Card>
      </div>

      <div className="grid gap-6 xl:grid-cols-2">
        <Card>
          <CardHeader title={t("adm.sk.sec.tools")} description={t("adm.sk.sec.toolsDesc")} actions={<Link href="/admin-panel/registry" className="text-sm font-medium text-accent hover:underline">{t("adm.nav.registry")}</Link>} />
          {!lib.data ? <div className="p-5"><Skeleton className="h-16" /></div> : !tools.length ? <p className="px-5 pb-5 text-sm text-fg-3">{t("adm.sk.sec.noTools")}</p> : (
            <Table>
              <thead><tr><Th>{t("adm.reg.tool")}</Th><Th>{t("adm.reg.risk")}</Th><Th>{t("adm.sk.sec.usedBy")}</Th></tr></thead>
              <tbody>{tools.map((x) => (
                <tr key={x.name}>
                  <Td><Mono>{x.name}</Mono>{x.enabled === false && <Badge tone="danger" className="ms-2">{t("adm.sk.disabled")}</Badge>}</Td>
                  <Td>{x.risk === null ? "—" : <Badge tone={x.risk >= 4 ? "danger" : x.risk === 3 ? "warning" : "neutral"}>{x.risk}</Badge>}</Td>
                  <Td><span className="flex flex-wrap gap-1">{x.skills.map((k) => <Link key={k} href={`/admin-panel/skills/${k}`}><Badge><bdi className="font-mono">{k}</bdi></Badge></Link>)}</span></Td>
                </tr>
              ))}</tbody>
            </Table>
          )}
        </Card>
        <Card>
          <CardHeader title={t("adm.sk.sec.classes")} description={t("adm.sk.sec.classesDesc")} />
          <dl className="grid grid-cols-2 gap-4 px-5 pb-4 text-sm">
            {CLASSES.map((c) => (
              <div key={c}><dt className="text-fg-3">{t(`adm.sk.class.${c}`)}</dt><dd className="text-lg font-semibold tabular-nums text-fg">{classes[c] ?? 0}</dd></div>
            ))}
          </dl>
          <p className="border-t border-border px-5 py-3 text-[12.5px] text-fg-3">
            {t("adm.sk.sec.rulesLine", { n: rules.data?.rules.length ?? 0, deny: restrictive })} <Link className="font-medium text-accent hover:underline" href="/admin-panel/skills?tab=assignments">{t("adm.sk.tab.assignments")}</Link>
          </p>
          {lib.data && lib.data.total > lib.data.items.length && <p className="px-5 pb-3 text-[12px] text-fg-3">{t("adm.sk.sec.sampled", { n: lib.data.items.length, total: lib.data.total })}</p>}
        </Card>
      </div>
    </div>
  );
}
