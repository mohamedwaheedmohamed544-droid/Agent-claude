"use client";

import Link from "next/link";
import { useState } from "react";
import { FlaskConical } from "lucide-react";
import { useT } from "@/components/providers";
import { Alert, Button, Card, CardHeader, ErrorState, Skeleton, Table, Td, Th } from "@/components/ui";
import { api } from "@/lib/client/api";
import { useApi } from "@/lib/client/hooks";
import { Mono, Pager, StageBadge, TestResultsTable, useSkillName, type SkillMeta, type TestRun } from "./shared";

/**
 * Testing Center: runs the test cases of executable skills (billed to the platform workspace). Per-version runs and
 * the test definitions are on each skill's page.
 */
export function TestingTab() {
  const { t } = useT();
  const nameOf = useSkillName();
  const [page, setPage] = useState(1);
  const { data, error, reload } = useApi<{ items: SkillMeta[]; total: number; page: number; pageSize: number }>(`/api/admin/skills?scope=global&executable=true&sort=updated&order=desc&pageSize=25&page=${page}`);
  const [running, setRunning] = useState<string | null>(null);
  const [results, setResults] = useState<Record<string, TestRun | { error: string }>>({});

  const run = async (s: SkillMeta) => {
    setRunning(s.key);
    try {
      const r = await api<TestRun>(`/api/admin/skills/${s.key}/tests`, { body: { version: s.latestVersion } });
      setResults((cur) => ({ ...cur, [s.key]: r }));
    } catch (e) { setResults((cur) => ({ ...cur, [s.key]: { error: (e as Error).message } })); } finally { setRunning(null); }
  };

  if (error) return <ErrorState error={error} onRetry={reload} />;
  return (
    <div className="space-y-4" data-testid="skills-testing">
      <Alert tone="info">{t("adm.sk.test.billingNote")}</Alert>
      <Card>
        <CardHeader title={t("adm.sk.test.title")} description={t("adm.sk.test.desc")} />
        {!data ? <div className="p-5"><Skeleton className="h-32" /></div> : !data.items.length ? <p className="px-5 pb-5 text-sm text-fg-3">{t("adm.sk.test.empty")}</p> : (
          <Table>
            <thead><tr><Th>{t("adm.sk.col.skill")}</Th><Th>{t("adm.sk.col.stage")}</Th><Th>{t("adm.sk.col.version")}</Th><Th /></tr></thead>
            <tbody>{data.items.map((s) => {
              const r = results[s.key];
              return [
                <tr key={s.key} data-testid="testing-row">
                  <Td><Link className="font-medium text-fg hover:text-accent hover:underline" href={`/admin-panel/skills/${s.key}?section=testing`}><bdi>{nameOf(s)}</bdi></Link><Mono className="block text-fg-3">{s.key}</Mono></Td>
                  <Td><StageBadge stage={s.lifecycle} /></Td>
                  <Td className="tabular-nums text-[12.5px]">v{s.latestVersion}{s.activeVersion && s.activeVersion !== s.latestVersion ? <span className="text-fg-3"> · {t("adm.sk.test.activeIs", { v: s.activeVersion })}</span> : null}</Td>
                  <Td className="text-end"><Button size="sm" variant="outline" loading={running === s.key} disabled={!!running && running !== s.key} icon={<FlaskConical className="size-4" />} onClick={() => run(s)}>{t("adm.sk.test.runLatest", { v: s.latestVersion })}</Button></Td>
                </tr>,
                r ? <tr key={`${s.key}-r`}><Td className="bg-surface-2/40" ><span className="sr-only">{s.key}</span></Td><td colSpan={3} className="border-b border-border bg-surface-2/40 px-4 py-3">{"error" in r ? <Alert tone="danger">{r.error}</Alert> : <TestResultsTable run={r} />}</td></tr> : null,
              ];
            })}</tbody>
          </Table>
        )}
      </Card>
      {data && <Pager page={data.page} pageSize={data.pageSize} total={data.total} onPage={setPage} />}
    </div>
  );
}
