"use client";

import Link from "next/link";
import { useState } from "react";
import { Plus, Trash2 } from "lucide-react";
import { useT } from "@/components/providers";
import { Alert, Badge, Button, Card, CardHeader, ErrorState, Field, Input, Select, Skeleton, Table, Td, Th } from "@/components/ui";
import { useApi } from "@/lib/client/hooks";
import { useDate } from "../audit-table";
import { Mono, ReasonDialog, WorkspacePicker, skillsApi, type Rule, type SkillMeta } from "./shared";

const EFFECT_TONE = { allow: "success", deny: "danger", require: "accent" } as const;

/** Skill Assignments: allow (limit to), deny (block for) or require (always offer to) a workspace, agent or department. */
export function RulesPanel({ skillKey }: { skillKey?: string }) {
  const { t } = useT();
  const fmt = useDate();
  const { data, error, reload } = useApi<{ rules: Rule[] }>(skillKey ? `/api/admin/skills/${skillKey}/rules` : "/api/admin/skills/rules/all");
  const { data: lib } = useApi<{ items: SkillMeta[] }>(skillKey ? null : "/api/admin/skills?scope=global&sort=key&pageSize=100");
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState<Rule | null>(null);
  const [form, setForm] = useState({ skillKey: skillKey ?? "", workspaceId: null as string | null, workspaceName: "", targetKind: "workspace", targetKey: "", effect: "deny" });
  const [msg, setMsg] = useState<string | null>(null);
  const valid = Boolean((skillKey ?? form.skillKey) && (form.targetKind === "workspace" || /^[a-z0-9_-]{1,60}$/.test(form.targetKey)));

  if (error) return <ErrorState error={error} onRetry={reload} />;
  return (
    <Card data-testid="rules-panel">
      <CardHeader title={t("adm.sk.rules.title")} description={t("adm.sk.rules.desc")}
        actions={<Button size="sm" icon={<Plus className="size-4" />} onClick={() => { setForm((f) => ({ ...f, workspaceId: null, workspaceName: "", targetKey: "" })); setAdding(true); }}>{t("adm.sk.rules.add")}</Button>} />
      {msg && <div className="px-5 pb-3"><Alert tone="success">{msg}</Alert></div>}
      {!data ? <div className="p-5"><Skeleton className="h-20" /></div> : !data.rules.length ? <p className="px-5 pb-5 text-sm text-fg-3">{t("adm.sk.rules.empty")}</p> : (
        <Table>
          <thead><tr>
            {!skillKey && <Th>{t("adm.sk.col.skill")}</Th>}<Th>{t("adm.sk.rules.effect")}</Th><Th>{t("adm.sk.rules.target")}</Th><Th>{t("adm.sk.rules.workspace")}</Th><Th>{t("adm.sk.col.when")}</Th><Th />
          </tr></thead>
          <tbody>{data.rules.map((r) => (
            <tr key={r.id} data-testid="rule-row">
              {!skillKey && <Td><Link className="hover:text-accent hover:underline" href={`/admin-panel/skills/${r.skillKey}?section=assignments`}><Mono>{r.skillKey}</Mono></Link></Td>}
              <Td><Badge tone={EFFECT_TONE[r.effect as keyof typeof EFFECT_TONE] ?? "neutral"}>{t(`adm.sk.rules.effect.${r.effect}`)}</Badge></Td>
              <Td className="text-[12.5px]">{t(`adm.sk.rules.kind.${r.targetKind}`)}{r.targetKey && <> · <Mono>{r.targetKey}</Mono></>}</Td>
              <Td className="text-[12.5px]">{r.workspaceId ? <Mono>{r.workspaceId.slice(0, 8)}</Mono> : t("adm.sk.rules.allWorkspaces")}</Td>
              <Td className="whitespace-nowrap text-[12.5px]">{fmt(r.createdAt)}</Td>
              <Td className="text-end"><Button size="icon" variant="ghost" aria-label={t("adm.sk.rules.remove")} onClick={() => setRemoving(r)}><Trash2 className="size-4" /></Button></Td>
            </tr>
          ))}</tbody>
        </Table>
      )}

      <ReasonDialog open={adding} onClose={() => setAdding(false)} size="lg" title={t("adm.sk.rules.add")} description={t("adm.sk.rules.addDesc")}
        confirmLabel={t("adm.sk.rules.addBtn")} confirmDisabled={!valid}
        onConfirm={async (reason) => {
          await skillsApi(`/${skillKey ?? form.skillKey}/rules`, "POST", {
            workspaceId: form.workspaceId, targetKind: form.targetKind, targetKey: form.targetKind === "workspace" ? null : form.targetKey, effect: form.effect, reason,
          });
          setAdding(false); setMsg(t("adm.sk.rules.added")); await reload();
        }}>
        {!skillKey && (
          <Field label={t("adm.sk.col.skill")}>
            <Select value={form.skillKey} onChange={(e) => setForm({ ...form, skillKey: e.target.value })}>
              <option value="">{t("adm.sk.rules.pickSkill")}</option>
              {(lib?.items ?? []).map((s) => <option key={s.key} value={s.key}>{s.key} — {s.name}</option>)}
            </Select>
          </Field>
        )}
        <div className="grid gap-3 md:grid-cols-3">
          <Field label={t("adm.sk.rules.effect")}>
            <Select value={form.effect} onChange={(e) => setForm({ ...form, effect: e.target.value })}>
              {(["allow", "deny", "require"] as const).map((x) => <option key={x} value={x}>{t(`adm.sk.rules.effect.${x}`)}</option>)}
            </Select>
          </Field>
          <Field label={t("adm.sk.rules.targetKind")}>
            <Select value={form.targetKind} onChange={(e) => setForm({ ...form, targetKind: e.target.value })}>
              {(["workspace", "agent", "department"] as const).map((x) => <option key={x} value={x}>{t(`adm.sk.rules.kind.${x}`)}</option>)}
            </Select>
          </Field>
          {form.targetKind !== "workspace" && (
            <Field label={t(form.targetKind === "agent" ? "adm.sk.rules.agentSlug" : "adm.sk.rules.deptKey")} hint={t("adm.sk.rules.keyHint")}>
              <Input dir="ltr" className="font-mono" value={form.targetKey} onChange={(e) => setForm({ ...form, targetKey: e.target.value.toLowerCase() })} maxLength={60} />
            </Field>
          )}
        </div>
        <p className="text-[12.5px] text-fg-3">{t(`adm.sk.rules.explain.${form.effect}`)}</p>
        <WorkspacePicker label={t("adm.sk.rules.workspace")} value={form.workspaceId} allowNone noneLabel={t("adm.sk.rules.allWorkspaces")}
          onChange={(id, name) => setForm({ ...form, workspaceId: id, workspaceName: name ?? "" })} />
      </ReasonDialog>

      <ReasonDialog open={!!removing} onClose={() => setRemoving(null)} tone="danger" title={t("adm.sk.rules.remove")} confirmLabel={t("adm.sk.rules.remove")}
        onConfirm={async (reason) => { await skillsApi(`/rules/${removing!.id}`, "DELETE", { reason }); setRemoving(null); setMsg(t("adm.sk.rules.removed")); await reload(); }} />
    </Card>
  );
}

export function AssignmentsTab() {
  return <div data-testid="skills-assignments"><RulesPanel /></div>;
}
