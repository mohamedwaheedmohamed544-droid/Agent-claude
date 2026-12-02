"use client";

import Link from "next/link";
import { useState } from "react";
import { Search } from "lucide-react";
import { useT } from "@/components/providers";
import { Alert, Badge, Card, CardHeader, ErrorState, Input, Skeleton, Table, Td, Th } from "@/components/ui";
import { useApi } from "@/lib/client/hooks";
import { EnabledBadge, Mono, StageBadge } from "./shared";

interface Graph {
  nodes: Array<{ key: string; name: string; lifecycle: string; enabled: boolean; dependsOn: string[]; usedBy: string[] }>;
  edges: Array<{ from: string; to: string; state: string }>;
  problems: Array<{ from: string; to: string; state: string }>;
}

function edgeTone(state: string): "success" | "danger" | "warning" {
  return state === "ok" ? "success" : state === "missing" ? "danger" : "warning";
}
function useEdgeLabel() {
  const { t } = useT();
  return (state: string) => {
    if (state === "ok" || state === "missing" || state === "disabled") return t(`adm.sk.dep.state.${state}`);
    const m = state.match(/^not_active \((\w+)\)$/);
    return m ? t("adm.sk.dep.state.notActive", { stage: t(`adm.sk.stage.${m[1]}`) }) : state;
  };
}

/** Dependency Management: the prerequisite graph of the global library and the links that are broken. */
export function DependenciesTab() {
  const { t } = useT();
  const label = useEdgeLabel();
  const { data, error, reload } = useApi<Graph>("/api/admin/skills/dependencies");
  const [q, setQ] = useState("");
  if (error) return <ErrorState error={error} onRetry={reload} />;
  if (!data) return <Skeleton className="h-64" />;
  const state = new Map(data.edges.map((e) => [`${e.from}>${e.to}`, e.state]));
  const nodes = data.nodes.filter((n) => (n.dependsOn.length || n.usedBy.length) && (!q || n.key.includes(q.toLowerCase()) || n.name.toLowerCase().includes(q.toLowerCase())));

  return (
    <div className="space-y-4" data-testid="skills-dependencies">
      {data.problems.length > 0 ? (
        <Alert tone="warning" title={t("adm.sk.dep.problems", { n: data.problems.length })}>
          <ul className="mt-1 space-y-1">
            {data.problems.map((p, i) => (
              <li key={i} className="flex flex-wrap items-center gap-1.5">
                <Link className="hover:underline" href={`/admin-panel/skills/${p.from}`}><Mono>{p.from}</Mono></Link> → <Mono>{p.to}</Mono>
                <Badge tone={edgeTone(p.state)}>{label(p.state)}</Badge>
              </li>
            ))}
          </ul>
        </Alert>
      ) : <Alert tone="success">{t("adm.sk.dep.healthy", { n: data.edges.length })}</Alert>}
      <Card>
        <CardHeader title={t("adm.sk.dep.title")} description={t("adm.sk.dep.desc")} actions={
          <div className="relative">
            <Search className="pointer-events-none absolute start-3 top-1/2 size-4 -translate-y-1/2 text-fg-3" aria-hidden />
            <Input className="ps-9" aria-label={t("adm.sk.lib.search")} placeholder={t("adm.sk.lib.search")} value={q} onChange={(e) => setQ(e.target.value)} />
          </div>} />
        {!nodes.length ? <p className="px-5 pb-5 text-sm text-fg-3">{t("adm.sk.dep.empty")}</p> : (
          <Table>
            <thead><tr><Th>{t("adm.sk.col.skill")}</Th><Th>{t("adm.sk.col.stage")}</Th><Th>{t("adm.sk.dep.dependsOn")}</Th><Th>{t("adm.sk.dep.usedBy")}</Th></tr></thead>
            <tbody>{nodes.map((n) => (
              <tr key={n.key} data-testid="dependency-row">
                <Td><Link className="font-medium text-fg hover:text-accent hover:underline" href={`/admin-panel/skills/${n.key}`}><bdi>{n.name}</bdi></Link><Mono className="block text-fg-3">{n.key}</Mono></Td>
                <Td><span className="flex flex-wrap gap-1.5"><StageBadge stage={n.lifecycle} />{!n.enabled && <EnabledBadge enabled={false} />}</span></Td>
                <Td>{n.dependsOn.length ? <span className="flex flex-wrap gap-1.5">{n.dependsOn.map((d) => {
                  const s = state.get(`${n.key}>${d}`) ?? "ok";
                  return <span key={d} title={label(s)}><Badge tone={edgeTone(s)}><bdi className="font-mono">{d}</bdi></Badge></span>;
                })}</span> : "—"}</Td>
                <Td>{n.usedBy.length ? <span className="flex flex-wrap gap-1.5">{n.usedBy.map((d) => <Link key={d} href={`/admin-panel/skills/${d}`}><Badge><bdi className="font-mono">{d}</bdi></Badge></Link>)}</span> : "—"}</Td>
              </tr>
            ))}</tbody>
          </Table>
        )}
      </Card>
    </div>
  );
}
