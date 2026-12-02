"use client";

import { useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { Landmark, Plus, Trash2 } from "lucide-react";
import { Alert, Badge, Button, Card, CardHeader, Dialog, EmptyState, ErrorState, Field, Input, LoadingBlock, PageHeader, Select, Table, Td, Th } from "@/components/ui";
import { formatTokens } from "@/components/tasks/utils";
import { useApp } from "@/components/providers";
import { api } from "@/lib/client/api";
import { useApi } from "@/lib/client/hooks";

type OrgRole = "owner" | "admin" | "member";
interface OrgSummary { id: string; name: string; role: OrgRole; workspaces: number }
interface Overview {
  role: OrgRole;
  organization: { id: string; name: string; createdAt: string };
  workspaces: Array<{ id: string; name: string; owner: string | null; members: number; agents: number; tasks30d: number; monthTokens: number; monthlyTokenLimit: number }>;
  members: Array<{ userId: string; name: string; email: string; role: OrgRole; joinedAt: string }>;
  totals: { workspaces: number; agents: number; tasks30d: number; monthTokens: number };
}
type Notice = { tone: "success" | "danger"; text: string } | null;
const tokens = (v: number) => formatTokens(v);

/**
 * Organization accounts (Product Master V1.1 §5): one organization owns several workspaces. Owners and admins manage
 * members and workspaces and see usage across them; workspace content stays inside each workspace.
 */
export function OrganizationsView() {
  const { t, session, refreshSession } = useApp();
  const router = useRouter();
  const list = useApi<{ organizations: OrgSummary[] }>("/api/organizations");
  const [selected, setSelected] = useState<string | null>(null);
  const orgs = useMemo(() => list.data?.organizations ?? [], [list.data]);
  useEffect(() => { if (!selected && orgs.length) setSelected(orgs[0].id); }, [orgs, selected]);
  const ov = useApi<Overview>(selected ? `/api/organizations/${selected}` : null);
  const [notice, setNotice] = useState<Notice>(null);
  const [dialog, setDialog] = useState<null | "org" | "workspace" | "attach" | "member" | "rename" | "leave" | "delete">(null);
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<OrgRole>("member");
  const [attachId, setAttachId] = useState("");
  const [busy, setBusy] = useState(false);

  const manage = ov.data?.role === "owner" || ov.data?.role === "admin";
  const isOwner = ov.data?.role === "owner";
  const attachable = session.workspaces.filter((w) => w.role === "owner" && !ov.data?.workspaces.some((x) => x.id === w.workspaceId));

  const run = async (fn: () => Promise<unknown>, ok: string) => {
    setBusy(true);
    try {
      await fn();
      setNotice({ tone: "success", text: ok });
      setDialog(null); setName(""); setEmail(""); setAttachId("");
      await Promise.all([list.reload(), ov.reload(), refreshSession()]);
    } catch (e) {
      setNotice({ tone: "danger", text: (e as Error).message });
    } finally { setBusy(false); }
  };

  const createOrg = () => run(async () => {
    const r = await api<{ organization: { id: string } }>("/api/organizations", { body: { name } });
    setSelected(r.organization.id);
  }, t("org.notice.created"));
  const leave = () => run(async () => {
    await api(`/api/organizations/${selected}/leave`, { body: {} });
    setSelected(null);
  }, t("org.notice.left"));
  const removeOrg = () => run(async () => {
    await api(`/api/organizations/${selected}`, { method: "DELETE" });
    setSelected(null);
  }, t("org.notice.deleted"));
  const rename = () => run(() => api(`/api/organizations/${selected}`, { method: "PATCH", body: { name } }), t("org.notice.renamed"));
  const createWs = () => run(() => api(`/api/organizations/${selected}/workspaces`, { body: { name } }), t("org.notice.workspaceCreated"));
  const attach = () => run(() => api(`/api/organizations/${selected}/workspaces`, { body: { workspaceId: attachId } }), t("org.notice.attached"));
  const detach = (id: string) => run(() => api(`/api/organizations/${selected}/workspaces`, { method: "DELETE", body: { workspaceId: id } }), t("org.notice.detached"));
  const addMember = () => run(() => api(`/api/organizations/${selected}/members`, { body: { email, role } }), t("org.notice.memberAdded"));
  const setMember = (userId: string, change: { role?: OrgRole; remove?: boolean }) =>
    run(() => api(`/api/organizations/${selected}/members`, { method: "PATCH", body: { userId, ...change } }), t("org.notice.memberUpdated"));
  const openWs = async (id: string) => {
    await api("/api/workspaces", { method: "PUT", body: { workspaceId: id } });
    await refreshSession();
    router.push("/");
    router.refresh();
  };

  return (
    <>
      <PageHeader icon={<Landmark className="size-5" />} title={t("org.title")} description={t("org.subtitle")}
        actions={<Button icon={<Plus className="size-4" />} onClick={() => { setName(""); setDialog("org"); }}>{t("org.create")}</Button>} />
      {notice && <div className="mb-4"><Alert tone={notice.tone}>{notice.text}</Alert></div>}

      {list.error && !list.data ? <ErrorState error={list.error} onRetry={list.reload} /> : !list.data ? <LoadingBlock rows={3} /> : !orgs.length ? (
        <Card><EmptyState icon={<Landmark className="size-5" />} title={t("org.empty")} description={t("org.emptyDesc")}
          action={<Button onClick={() => { setName(""); setDialog("org"); }}>{t("org.create")}</Button>} /></Card>
      ) : (
        <div className="space-y-6">
          {orgs.length > 1 && (
            <Field label={t("org.select")}>
              <Select value={selected ?? ""} onChange={(e) => setSelected(e.target.value)} className="max-w-sm">
                {orgs.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
              </Select>
            </Field>
          )}
          {ov.error && !ov.data ? <ErrorState error={ov.error} onRetry={ov.reload} /> : !ov.data ? <LoadingBlock rows={4} /> : (
            <>
              <div className="flex flex-wrap items-center gap-3">
                <h2 className="text-lg font-semibold tracking-tight text-fg">{ov.data.organization.name}</h2>
                <Badge tone="neutral">{t(`org.role.${ov.data.role}`)}</Badge>
                {manage && <Button size="sm" variant="ghost" onClick={() => { setName(ov.data!.organization.name); setDialog("rename"); }}>{t("org.rename")}</Button>}
                <div className="ms-auto flex flex-wrap gap-2">
                  <Button size="sm" variant="ghost" disabled={busy} onClick={() => setDialog("leave")}>{t("org.leave")}</Button>
                  {isOwner && <Button size="sm" variant="outline" className="border-danger/40 text-danger hover:bg-danger-soft" disabled={busy} onClick={() => setDialog("delete")}>{t("org.delete")}</Button>}
                </div>
              </div>
              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                {([["workspaces", ov.data.totals.workspaces], ["agents", ov.data.totals.agents], ["tasks30d", ov.data.totals.tasks30d], ["spend", tokens(ov.data.totals.monthTokens)]] as const).map(([k, v]) => (
                  <Card key={k} className="px-4 py-3">
                    <p className="text-[12px] text-fg-3">{t(`org.stat.${k}`)}</p>
                    <p className="mt-1 text-xl font-semibold tabular-nums text-fg" dir="ltr">{v}</p>
                  </Card>
                ))}
              </div>

              <Card className="min-w-0">
                <CardHeader title={t("org.workspaces")} description={t("org.workspacesDesc")}
                  actions={manage && (
                    <div className="flex flex-wrap gap-2">
                      {attachable.length > 0 && <Button size="sm" variant="outline" onClick={() => { setAttachId(attachable[0].workspaceId); setDialog("attach"); }}>{t("org.attach")}</Button>}
                      <Button size="sm" icon={<Plus className="size-3.5" />} onClick={() => { setName(""); setDialog("workspace"); }}>{t("org.newWorkspace")}</Button>
                    </div>
                  )} />
                {!ov.data.workspaces.length ? <EmptyState title={t("org.noWorkspaces")} /> : (
                  <Table>
                    <thead><tr>
                      <Th>{t("org.col.workspace")}</Th><Th>{t("org.col.owner")}</Th><Th className="text-end">{t("org.col.members")}</Th>
                      <Th className="text-end">{t("org.col.agents")}</Th><Th className="text-end">{t("org.col.tasks")}</Th><Th className="text-end">{t("org.col.spend")}</Th><Th />
                    </tr></thead>
                    <tbody>
                      {ov.data.workspaces.map((w) => (
                        <tr key={w.id}>
                          <Td className="font-medium text-fg">{w.name}</Td>
                          <Td>{w.owner ?? "—"}</Td>
                          <Td className="text-end tabular-nums">{w.members}</Td>
                          <Td className="text-end tabular-nums">{w.agents}</Td>
                          <Td className="text-end tabular-nums">{w.tasks30d}</Td>
                          <Td className="text-end tabular-nums"><span dir="ltr" title={w.monthTokens.toLocaleString("en")}>{tokens(w.monthTokens)}{w.monthlyTokenLimit ? ` / ${tokens(w.monthlyTokenLimit)}` : ""}</span></Td>
                          <Td className="whitespace-nowrap text-end">
                            {(manage || session.workspaces.some((m) => m.workspaceId === w.id)) && <Button size="sm" variant="ghost" onClick={() => openWs(w.id)}>{t("org.open")}</Button>}
                            {isOwner && <Button size="sm" variant="ghost" className="text-danger" onClick={() => detach(w.id)} disabled={busy}>{t("org.detach")}</Button>}
                          </Td>
                        </tr>
                      ))}
                    </tbody>
                  </Table>
                )}
                <p className="px-5 py-3 text-[12px] text-fg-3">{t("org.accessNote")}</p>
              </Card>

              <Card className="min-w-0">
                <CardHeader title={t("org.members")} description={t("org.membersDesc")}
                  actions={manage && <Button size="sm" icon={<Plus className="size-3.5" />} onClick={() => { setEmail(""); setRole("member"); setDialog("member"); }}>{t("org.addMember")}</Button>} />
                <Table>
                  <thead><tr><Th>{t("org.col.name")}</Th><Th>{t("org.col.email")}</Th><Th>{t("org.col.role")}</Th><Th /></tr></thead>
                  <tbody>
                    {ov.data.members.map((m) => {
                      const self = m.userId === session.user.id;
                      const canEdit = manage && !self && (isOwner || m.role !== "owner");
                      return (
                        <tr key={m.userId}>
                          <Td className="font-medium text-fg">{m.name}{self && <Badge tone="neutral" className="ms-2">{t("org.you")}</Badge>}</Td>
                          <Td><span dir="ltr">{m.email}</span></Td>
                          <Td>
                            {canEdit ? (
                              <Select value={m.role} onChange={(e) => setMember(m.userId, { role: e.target.value as OrgRole })} disabled={busy} aria-label={t("org.col.role")} className="w-32">
                                {(isOwner ? ["owner", "admin", "member"] : ["admin", "member"]).map((r) => <option key={r} value={r}>{t(`org.role.${r}`)}</option>)}
                              </Select>
                            ) : t(`org.role.${m.role}`)}
                          </Td>
                          <Td className="text-end">
                            {canEdit && <Button size="sm" variant="ghost" className="text-danger" icon={<Trash2 className="size-3.5" />} onClick={() => setMember(m.userId, { remove: true })} disabled={busy} aria-label={t("org.remove")} />}
                          </Td>
                        </tr>
                      );
                    })}
                  </tbody>
                </Table>
                <p className="px-5 py-3 text-[12px] text-fg-3">{t("org.rolesNote")}</p>
              </Card>
            </>
          )}
        </div>
      )}

      <Dialog open={dialog === "org" || dialog === "workspace" || dialog === "rename"} onClose={() => setDialog(null)} size="sm"
        title={dialog === "org" ? t("org.create") : dialog === "rename" ? t("org.rename") : t("org.newWorkspace")}
        footer={<><Button variant="ghost" onClick={() => setDialog(null)}>{t("action.cancel")}</Button><Button loading={busy} disabled={!name.trim()} onClick={dialog === "org" ? createOrg : dialog === "rename" ? rename : createWs}>{dialog === "rename" ? t("action.save") : t("action.create")}</Button></>}>
        <Field label={dialog === "workspace" ? t("auth.workspaceName") : t("org.name")}>
          <Input value={name} onChange={(e) => setName(e.target.value)} maxLength={120} autoFocus />
        </Field>
      </Dialog>

      <Dialog open={dialog === "leave" || dialog === "delete"} onClose={() => setDialog(null)} size="sm" title={dialog === "delete" ? t("org.delete") : t("org.leave")}
        footer={<><Button variant="ghost" onClick={() => setDialog(null)}>{t("action.cancel")}</Button>
          <Button variant="danger" loading={busy} disabled={dialog === "delete" && Boolean(ov.data?.workspaces.length)} onClick={dialog === "delete" ? removeOrg : leave}>{dialog === "delete" ? t("org.delete") : t("org.leave")}</Button></>}>
        <p className="text-[13.5px] text-fg-2">
          {dialog === "delete"
            ? (ov.data?.workspaces.length ? t("org.deleteBlocked", { n: ov.data.workspaces.length }) : t("org.deleteBody"))
            : t("org.leaveBody")}
        </p>
      </Dialog>

      <Dialog open={dialog === "attach"} onClose={() => setDialog(null)} size="sm" title={t("org.attach")}
        footer={<><Button variant="ghost" onClick={() => setDialog(null)}>{t("action.cancel")}</Button><Button loading={busy} disabled={!attachId} onClick={attach}>{t("org.attachConfirm")}</Button></>}>
        <div className="space-y-3">
          <Field label={t("org.col.workspace")}>
            <Select value={attachId} onChange={(e) => setAttachId(e.target.value)}>
              {attachable.map((w) => <option key={w.workspaceId} value={w.workspaceId}>{w.workspaceName}</option>)}
            </Select>
          </Field>
          <Alert tone="warning">{t("org.attachWarning")}</Alert>
        </div>
      </Dialog>

      <Dialog open={dialog === "member"} onClose={() => setDialog(null)} size="sm" title={t("org.addMember")}
        footer={<><Button variant="ghost" onClick={() => setDialog(null)}>{t("action.cancel")}</Button><Button loading={busy} disabled={!email.trim()} onClick={addMember}>{t("org.add")}</Button></>}>
        <div className="space-y-3">
          <Field label={t("org.col.email")} hint={t("org.addMemberHint")}>
            <Input type="email" value={email} onChange={(e) => setEmail(e.target.value)} dir="ltr" autoFocus />
          </Field>
          <Field label={t("org.col.role")} hint={t(`org.roleHint.${role}`)}>
            <Select value={role} onChange={(e) => setRole(e.target.value as OrgRole)}>
              {(isOwner ? ["member", "admin", "owner"] : ["member", "admin"]).map((r) => <option key={r} value={r}>{t(`org.role.${r}`)}</option>)}
            </Select>
          </Field>
        </div>
      </Dialog>
    </>
  );
}
