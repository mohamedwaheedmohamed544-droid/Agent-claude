"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { Pencil, Plus, Trash2 } from "lucide-react";
import { useT } from "@/components/providers";
import { Alert, Badge, Button, Card, CardHeader, ErrorState, Field, Input, Select, Skeleton, Switch, Table, Td, Textarea, Th } from "@/components/ui";
import { DomainOptions, EnabledBadge, Mono, ReasonDialog, flattenDomains, skillsApi, useDomains, type DomainNode } from "./shared";

interface DomainDraft { key: string; name: string; nameAr: string; description: string; parentKey: string; sort: string; enabled: boolean }
const EMPTY: DomainDraft = { key: "", name: "", nameAr: "", description: "", parentKey: "", sort: "0", enabled: true };

/** Domains & Categories: the taxonomy tree skills are filed under (create, rename, move, enable/disable, delete). */
export function DomainsTab() {
  const { t, locale } = useT();
  const { data, error, reload } = useDomains();
  const [editing, setEditing] = useState<{ mode: "create" | "edit"; node?: DomainNode } | null>(null);
  const [draft, setDraft] = useState<DomainDraft>(EMPTY);
  const [deleting, setDeleting] = useState<DomainNode | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  useEffect(() => {
    if (!editing) return;
    const n = editing.node;
    setDraft(n ? { key: n.key, name: n.name, nameAr: n.nameAr, description: n.description ?? "", parentKey: n.parentKey ?? "", sort: String(n.sort), enabled: n.enabled } : EMPTY);
  }, [editing]);

  if (error) return <ErrorState error={error} onRetry={reload} />;
  const rows = data ? flattenDomains(data.domains) : [];
  const set = <K extends keyof DomainDraft>(k: K, v: DomainDraft[K]) => setDraft((d) => ({ ...d, [k]: v }));
  const valid = draft.name.trim() && draft.nameAr.trim() && (editing?.mode === "edit" || /^[a-z][a-z0-9_]{1,59}$/.test(draft.key));

  return (
    <div className="space-y-4" data-testid="skills-domains">
      {msg && <Alert tone="success">{msg}</Alert>}
      <Card>
        <CardHeader title={t("adm.sk.dom.title")} description={t("adm.sk.dom.desc")}
          actions={<Button icon={<Plus className="size-4" />} onClick={() => setEditing({ mode: "create" })}>{t("adm.sk.dom.new")}</Button>} />
        {!data ? <div className="p-5"><Skeleton className="h-40" /></div> : (
          <Table>
            <thead><tr><Th>{t("adm.sk.dom.name")}</Th><Th>{t("adm.sk.dom.key")}</Th><Th>{t("adm.sk.dom.skills")}</Th><Th>{t("adm.sk.col.status")}</Th><Th /></tr></thead>
            <tbody>{rows.map((d) => (
              <tr key={d.key} data-testid="domain-row" data-key={d.key}>
                <Td>
                  <span className="flex items-center gap-2" style={{ paddingInlineStart: `${d.depth * 1.25}rem` }}>
                    {d.depth > 0 && <span className="text-fg-3" aria-hidden>↳</span>}
                    <span>
                      <span className="block font-medium text-fg">{locale === "ar" ? d.nameAr : d.name}</span>
                      <span className="block text-[12px] text-fg-3" lang={locale === "ar" ? "en" : "ar"}>{locale === "ar" ? d.name : d.nameAr}</span>
                    </span>
                  </span>
                </Td>
                <Td><Mono>{d.key}</Mono>{d.builtin && <Badge className="ms-2">{t("adm.sk.builtin")}</Badge>}</Td>
                <Td className="tabular-nums">{d.skillCount > 0 ? <Link className="hover:text-accent hover:underline" href={`/admin-panel/skills?tab=library`}>{d.skillCount}</Link> : 0}</Td>
                <Td><EnabledBadge enabled={d.enabled} /></Td>
                <Td className="whitespace-nowrap text-end">
                  <Button size="icon" variant="ghost" aria-label={t("adm.sk.dom.editNamed", { name: d.name })} onClick={() => setEditing({ mode: "edit", node: d })}><Pencil className="size-4" /></Button>
                  {!d.builtin && <Button size="icon" variant="ghost" aria-label={t("adm.sk.dom.deleteNamed", { name: d.name })} onClick={() => setDeleting(d)}><Trash2 className="size-4" /></Button>}
                </Td>
              </tr>
            ))}</tbody>
          </Table>
        )}
      </Card>

      <ReasonDialog open={!!editing} onClose={() => setEditing(null)} size="lg" confirmDisabled={!valid}
        title={editing?.mode === "edit" ? t("adm.sk.dom.editTitle", { name: editing.node?.name ?? "" }) : t("adm.sk.dom.newTitle")}
        confirmLabel={editing?.mode === "edit" ? t("adm.sk.save") : t("adm.sk.dom.create")}
        onConfirm={async (reason) => {
          const body = { name: draft.name.trim(), nameAr: draft.nameAr.trim(), description: draft.description, parentKey: draft.parentKey || null, sort: Number(draft.sort) || 0, reason };
          if (editing?.mode === "edit") await skillsApi(`/domains/${editing.node!.key}`, "PATCH", { ...body, enabled: draft.enabled });
          else await skillsApi("/domains", "POST", { key: draft.key, ...body });
          setMsg(editing?.mode === "edit" ? t("adm.sk.dom.saved") : t("adm.sk.dom.created", { key: draft.key }));
          setEditing(null); await reload();
        }}>
        <div className="grid gap-3 md:grid-cols-2">
          {editing?.mode === "create" && (
            <div className="md:col-span-2">
              <Field label={t("adm.sk.dom.key")} hint={t("adm.sk.form.keyHint")}><Input dir="ltr" className="font-mono" value={draft.key} onChange={(e) => set("key", e.target.value.toLowerCase())} maxLength={60} /></Field>
            </div>
          )}
          <Field label={t("adm.sk.dom.nameEn")}><Input value={draft.name} onChange={(e) => set("name", e.target.value)} maxLength={120} /></Field>
          <Field label={t("adm.sk.dom.nameAr")}><Input dir="rtl" lang="ar" value={draft.nameAr} onChange={(e) => set("nameAr", e.target.value)} maxLength={120} /></Field>
          <Field label={t("adm.sk.dom.parent")}>
            <Select value={draft.parentKey} onChange={(e) => set("parentKey", e.target.value)}>
              <option value="">{t("adm.sk.dom.topLevel")}</option>
              {data && <DomainOptions nodes={data.domains} />}
            </Select>
          </Field>
          <Field label={t("adm.sk.dom.sort")}><Input type="number" min={0} max={10000} value={draft.sort} onChange={(e) => set("sort", e.target.value)} /></Field>
          <div className="md:col-span-2"><Field label={t("adm.sk.dom.description")}><Textarea rows={2} value={draft.description} onChange={(e) => set("description", e.target.value)} maxLength={1000} /></Field></div>
          {editing?.mode === "edit" && (
            <div className="flex items-center justify-between gap-3 md:col-span-2">
              <span className="text-[13px] text-fg-2">{t("adm.sk.dom.enabledLabel")}</span>
              <Switch checked={draft.enabled} onChange={(v) => set("enabled", v)} label={t("adm.sk.dom.enabledLabel")} />
            </div>
          )}
        </div>
      </ReasonDialog>

      <ReasonDialog open={!!deleting} onClose={() => setDeleting(null)} tone="danger" title={t("adm.sk.dom.deleteTitle", { name: deleting?.name ?? "" })}
        description={t("adm.sk.dom.deleteBody")} confirmLabel={t("adm.sk.delete")}
        onConfirm={async (reason) => { await skillsApi(`/domains/${deleting!.key}`, "DELETE", { reason }); setDeleting(null); setMsg(t("adm.sk.dom.deleted")); await reload(); }} />
    </div>
  );
}
