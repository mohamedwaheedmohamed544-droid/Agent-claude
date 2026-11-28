"use client";

import { use, useEffect, useState } from "react";
import Link from "next/link";
import { Users } from "lucide-react";
import { api } from "@/lib/client/api";
import { useT } from "@/components/providers";
import { Alert, Button, Card, LoadingBlock } from "@/components/ui";

type Invite = { workspaceName: string; email: string; role: string; invitedBy: string | null; status: "pending" | "accepted" | "revoked" | "expired" };

export default function InvitePage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = use(params);
  const { t } = useT();
  const [invite, setInvite] = useState<Invite | null>(null);
  const [me, setMe] = useState<{ email: string } | null | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api<Invite>(`/api/invitations/${token}`).then(setInvite).catch((e) => setError((e as Error).message));
    api<{ user: { email: string } }>("/api/auth/me").then((r) => setMe(r.user)).catch(() => setMe(null));
  }, [token]);

  const accept = async () => {
    setBusy(true); setError(null);
    try { await api(`/api/invitations/${token}/accept`, { body: {} }); window.location.href = "/"; }
    catch (e) { setError((e as Error).message); setBusy(false); }
  };
  const signOut = async () => { await api("/api/auth/logout", { body: {} }); window.location.reload(); };

  return (
    <div className="grid min-h-dvh place-items-center bg-bg px-4 py-10">
      <Card className="w-full max-w-md p-6">
        <div className="mb-4 grid size-11 place-items-center rounded-2xl bg-accent-soft text-accent"><Users className="size-5" /></div>
        {!invite && !error ? <LoadingBlock rows={2} /> : !invite ? <Alert tone="danger">{error}</Alert> : (
          <>
            <h1 className="text-[20px] font-semibold text-fg">{t("inv.title", { workspace: invite.workspaceName })}</h1>
            <p className="mt-1 text-[13.5px] text-fg-2">
              {invite.invitedBy ? t("inv.by", { name: invite.invitedBy }) : null} {t("inv.as", { role: t(`settings.role.${invite.role}`) })}
            </p>
            <p className="mt-1 text-[12.5px] text-fg-3" dir="ltr">{invite.email}</p>
            <div className="mt-5 space-y-3">
              {invite.status !== "pending" ? <Alert tone="warning">{t(`inv.status.${invite.status}`)}</Alert>
                : me === undefined ? <LoadingBlock rows={1} />
                : me && me.email.toLowerCase() === invite.email ? (
                  <Button size="lg" className="w-full justify-center" loading={busy} onClick={accept}>{t("inv.accept")}</Button>
                ) : me ? (
                  <Alert tone="warning" action={<Button size="sm" variant="outline" onClick={signOut}>{t("inv.signOut")}</Button>}>{t("inv.otherAccount", { email: me.email })}</Alert>
                ) : (
                  <div className="flex flex-col gap-2">
                    <Link href={`/signup?invite=${token}`}><Button size="lg" className="w-full justify-center">{t("inv.create")}</Button></Link>
                    <Link href={`/login?next=${encodeURIComponent(`/invite/${token}`)}`}><Button size="lg" variant="outline" className="w-full justify-center">{t("inv.signIn")}</Button></Link>
                  </div>
                )}
              {error && <Alert tone="danger">{error}</Alert>}
            </div>
          </>
        )}
      </Card>
    </div>
  );
}
