"use client";

import { useState, useEffect } from "react";
import { useApp } from "@/components/providers";
import { api } from "@/lib/client/api";
import { useApi } from "@/lib/client/hooks";
import { Card, Button } from "@/components/ui";

interface Access {
  workspaceId: string;
  resource?: string;
  clients: { id: string; name: string; connected: boolean }[];
}

export function AssistantAccess() {
  const { session, locale } = useApp();
  const ws = session.currentWorkspace;
  const ar = locale === "ar";
  const [request, setRequest] = useState("");
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const { data, reload, error } = useApi<Access>(ws ? "/api/assistant-access?workspace=" + ws.workspaceId : null);
  useEffect(() => { setRequest(window.location.search); }, []);
  const p = new URLSearchParams(request);
  if (!ws) return null;
  if (error) return <p role="alert">{ar ? "تعذر تحميل الربط" : "Assistant connections unavailable"}</p>;
  if (!data?.resource || data.workspaceId !== ws.workspaceId) return null;
  const workspaceId = ws.workspaceId;
  const target = data.clients.find(c => c.id === p.get("client_id"));
  const requested = (p.get("scope") ?? "tasks:read").split(" ");
  async function submit(action: string, clientId: string) {
    setFailed(false); setBusy(true);
    try {
      const r = await api<{ redirect?: string }>("/api/assistant-access", { body: { workspaceId, action, clientId, request } });
      if (r.redirect) window.location.assign(r.redirect);
      else await reload();
    } catch { setFailed(true); } finally { setBusy(false); }
  }
  return <Card className="mb-6 space-y-3 p-5">
    <h2 className="font-semibold">{ar ? "ربط المساعدات" : "Assistant connections"} · {ws.workspaceName}</h2>
    <p>{ar ? "أضف هذا العنوان في إعدادات المساعد ثم وافق هنا. ينتهي الربط بعد ساعة." : "Add this URL in your assistant and approve here. Access expires after one hour."}</p>
    <code dir="ltr" className="break-all">{data.resource}</code>
    {data.clients.map(c => <div key={c.id} className="flex items-center justify-between">
      <span>{c.name} · {c.connected ? (ar ? "متصل" : "Connected") : (ar ? "غير متصل" : "Disconnected")}</span>
      {c.connected && <Button disabled={busy} onClick={() => submit("revoke", c.id)}>{ar ? "قطع الاتصال" : "Disconnect"}</Button>}
    </div>)}
    {target && p.has("response_type") && <div className="space-y-2 border-t pt-3">
      <strong>{target.name} · {ws.workspaceName}</strong>
      <p>{ar ? "قراءة معرّفات المهام وحالتها" : "Read workspace task IDs and status"}</p>
      {requested.includes("results:read") && <p>{ar ? "قراءة نتائج المهام المكتملة وروابط الملفات" : "Read completed task results and file links"}</p>}
      {requested.includes("tasks:draft") && <p>{ar ? "إنشاء مسودات دون تنفيذ" : "Create drafts without running them"}</p>}
      <Button disabled={busy} onClick={() => submit("allow", target.id)}>{ar ? "السماح" : "Allow"}</Button>
      <Button disabled={busy} onClick={() => submit("deny", target.id)}>{ar ? "رفض" : "Deny"}</Button>
    </div>}
    {failed && <p role="alert">{ar ? "تعذر إتمام الطلب" : "Could not complete this request"}</p>}
  </Card>;
}
