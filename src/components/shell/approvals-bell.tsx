"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { Bell, BellRing, Check, ShieldCheck, X } from "lucide-react";
import { api } from "@/lib/client/api";
import { useApp } from "@/components/providers";
import { Button, RiskBadge, cx } from "@/components/ui";
import type { Approval } from "@/components/tasks/types";

/**
 * Header bell for pending approvals: decide in place (approve / reject the exact action shown, bound by its
 * params hash), a toast when a new request arrives, and optional browser notifications while Nexus is open.
 */
export function ApprovalsBell({ approvals, reload }: { approvals: Approval[]; reload: () => Promise<void> | void }) {
  const { t, can, session } = useApp();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [toast, setToast] = useState<Approval | null>(null);
  const [perm, setPerm] = useState<NotificationPermission | "unsupported">("unsupported");
  const seen = useRef<Set<string> | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  const canDecide = (a: Approval) => can("admin") || (can("member") && a.taskCreatedBy === session.user.id);

  useEffect(() => { setPerm(typeof Notification === "undefined" ? "unsupported" : Notification.permission); }, []);

  // Announce requests that appeared since the last poll (not the ones already pending on first load).
  useEffect(() => {
    const ids = new Set(approvals.map((a) => a.id));
    if (seen.current) {
      const fresh = approvals.filter((a) => !seen.current!.has(a.id));
      if (fresh.length) {
        setToast(fresh[0]);
        if (typeof Notification !== "undefined" && Notification.permission === "granted" && document.hidden) {
          const n = new Notification(t("bell.newTitle"), { body: fresh[0].summary, tag: fresh[0].id });
          n.onclick = () => { window.focus(); window.location.href = "/approvals"; };
        }
      }
    }
    seen.current = ids;
  }, [approvals, t]);

  useEffect(() => { if (!toast) return; const h = setTimeout(() => setToast(null), 12_000); return () => clearTimeout(h); }, [toast]);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => { if (!ref.current?.contains(e.target as Node)) setOpen(false); };
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, [open]);

  const decide = async (a: Approval, decision: "approve" | "reject") => {
    setBusy(a.id); setError(null);
    try {
      await api(`/api/approvals/${a.id}`, { body: { decision, paramsHash: a.paramsHash } });
      if (toast?.id === a.id) setToast(null);
      await reload();
    } catch (e) { setError((e as Error).message); } finally { setBusy(null); }
  };

  const n = approvals.length;
  const item = (a: Approval, compact = false) => (
    <div key={a.id} className="space-y-2" data-bell-approval={a.toolName}>
      <div className="flex items-start justify-between gap-2">
        <p className="text-[13px] text-fg" dir="auto">{a.summary}</p>
        <RiskBadge level={a.riskLevel} />
      </div>
      {!compact && a.taskTitle && <p className="truncate text-[11.5px] text-fg-3" dir="auto">{a.taskTitle}</p>}
      {a.toolName === "ask_human" || a.toolName === "human_review" ? (
        <Link href="/approvals" onClick={() => setOpen(false)} className="inline-flex"><Button size="sm" variant="secondary">{a.toolName === "ask_human" ? t("bell.answer") : t("bell.review")}</Button></Link>
      ) : canDecide(a) ? (
        <div className="flex gap-2">
          <Button size="sm" variant="success" loading={busy === a.id} icon={<Check className="size-3.5" />} onClick={() => decide(a, "approve")}>{t("bell.approve")}</Button>
          <Button size="sm" variant="outline" disabled={busy === a.id} icon={<X className="size-3.5" />} onClick={() => decide(a, "reject")}>{t("bell.reject")}</Button>
          <Link href={a.taskId ? `/tasks/${a.taskId}` : "/approvals"} className="ms-auto self-center text-[12px] text-accent hover:underline" onClick={() => setOpen(false)}>{t("bell.details")}</Link>
        </div>
      ) : <p className="text-[11.5px] text-fg-3">{t("bell.ownerOnly")}</p>}
    </div>
  );

  return (
    <div className="relative" ref={ref}>
      <button onClick={() => setOpen(!open)} aria-label={t("bell.label", { n })} aria-expanded={open}
        className={cx("relative grid size-9 place-items-center rounded-lg hover:bg-surface-2", n ? "text-warning" : "text-fg-2")}>
        {n ? <BellRing className="size-4" /> : <Bell className="size-4" />}
        {n > 0 && <span className="absolute -top-0.5 -end-0.5 min-w-4 rounded-full bg-warning px-1 text-[10px] font-semibold leading-4 text-white tabular-nums">{n}</span>}
      </button>

      {open && (
        <div role="dialog" aria-label={t("bell.title")} className="absolute end-0 top-11 z-40 w-[22rem] max-w-[calc(100vw-1.5rem)] rounded-2xl border border-border bg-surface p-3 shadow-pop">
          <div className="mb-2 flex items-center justify-between px-1">
            <p className="flex items-center gap-1.5 text-[13.5px] font-semibold text-fg"><ShieldCheck className="size-4 text-accent" />{t("bell.title")}</p>
            <Link href="/approvals" className="text-[12px] text-accent hover:underline" onClick={() => setOpen(false)}>{t("bell.all")}</Link>
          </div>
          {error && <p className="mb-2 rounded-lg bg-danger-soft px-2 py-1.5 text-[12px] text-danger">{error}</p>}
          {n === 0 ? <p className="px-1 py-4 text-center text-[13px] text-fg-3">{t("bell.empty")}</p> : (
            <div className="max-h-[60vh] space-y-3 overflow-y-auto">{approvals.slice(0, 8).map((a) => <div key={a.id} className="rounded-xl border border-border p-3">{item(a)}</div>)}</div>
          )}
          {perm === "default" && (
            <button className="mt-3 w-full rounded-lg bg-surface-2 px-3 py-2 text-[12.5px] text-fg-2 hover:bg-surface-3"
              onClick={async () => setPerm(await Notification.requestPermission())}>{t("bell.enableDesktop")}</button>
          )}
        </div>
      )}

      {toast && !open && (
        <div role="status" className="fixed bottom-4 end-4 z-50 w-[22rem] max-w-[calc(100vw-2rem)] rounded-2xl border border-warning/40 bg-surface p-4 shadow-pop" data-testid="approval-toast">
          <div className="mb-2 flex items-center justify-between">
            <p className="flex items-center gap-1.5 text-[13.5px] font-semibold text-fg"><BellRing className="size-4 text-warning" />{t("bell.newTitle")}</p>
            <button aria-label={t("bell.dismiss")} onClick={() => setToast(null)} className="text-fg-3 hover:text-fg"><X className="size-4" /></button>
          </div>
          {item(toast, true)}
        </div>
      )}
    </div>
  );
}
