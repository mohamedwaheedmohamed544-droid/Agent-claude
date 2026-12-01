"use client";

import { useT } from "@/components/providers";
import { Alert } from "@/components/ui";
import { AdminAuthFrame } from "./admin-login";

/**
 * Shown at /admin-panel while the panel's settings are incomplete. Every listed problem keeps the panel closed, so
 * naming it tells a visitor nothing they could use; it tells the owner exactly what to fix in Vercel.
 */
export function AdminNotConfigured({ problem }: { problem: "no_credentials" | "weak_password" | "no_encryption_key" }) {
  const { t } = useT();
  return (
    <AdminAuthFrame title={t("adm.setup.title")} description={t("adm.setup.desc")}>
      <div className="space-y-4" data-testid="admin-not-configured">
        <Alert tone="warning">{t(`adm.setup.${problem}`)}</Alert>
        <ol className="list-decimal space-y-1.5 ps-5 text-[13px] text-fg-2">
          <li>{t("adm.setup.step1")}</li>
          <li>{t("adm.setup.step2")}</li>
          <li>{t("adm.setup.step3")}</li>
        </ol>
      </div>
    </AdminAuthFrame>
  );
}
