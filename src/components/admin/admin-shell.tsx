"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect } from "react";
import { ArrowLeft, Boxes, Building2, HeartPulse, KeyRound, LayoutDashboard, ScrollText, ShieldAlert, Users } from "lucide-react";
import { useApp } from "@/components/providers";
import { Alert, Badge, Button, cx } from "@/components/ui";
import { hasPlatformPermission, type PlatformPermission, type PlatformRole } from "@/lib/platform/roles";

const NAV: Array<{ href: string; key: string; icon: typeof LayoutDashboard; permission: PlatformPermission }> = [
  { href: "/admin", key: "adm.nav.overview", icon: LayoutDashboard, permission: "platform.overview.view" },
  { href: "/admin/customers", key: "adm.nav.customers", icon: Building2, permission: "platform.customers.view" },
  { href: "/admin/health", key: "adm.nav.health", icon: HeartPulse, permission: "platform.health.view" },
  { href: "/admin/registry", key: "adm.nav.registry", icon: Boxes, permission: "platform.registry.view" },
  { href: "/admin/audit", key: "adm.nav.audit", icon: ScrollText, permission: "platform.audit.view" },
  { href: "/admin/roles", key: "adm.nav.roles", icon: Users, permission: "platform.roles.manage" },
  { href: "/admin/security", key: "adm.nav.security", icon: KeyRound, permission: "platform.encryption.view" },
];

/**
 * Layout of the platform console: visibly separate from the customer workspace (dark sidebar, "Platform console" title,
 * role badge). The menu only lists pages the role allows; every page and API route still checks on the server.
 */
export function AdminShell({ role, mfaRequired, children }: { role: PlatformRole; mfaRequired: boolean; children: React.ReactNode }) {
  const { t } = useApp();
  const pathname = usePathname();
  const items = NAV.filter((i) => hasPlatformPermission(role, i.permission));
  const current = [...items].sort((a, b) => b.href.length - a.href.length).find((i) => pathname === i.href || pathname.startsWith(`${i.href}/`));
  useEffect(() => { document.title = `${current ? t(current.key) : t("adm.title")} · ${t("adm.title")}`; }, [current, t]);

  return (
    <div className="flex min-h-dvh flex-col lg:flex-row">
      <aside className="shrink-0 bg-[#0d0c1d] text-white lg:w-[240px]">
        <div className="lg:sticky lg:top-0 lg:max-h-dvh lg:overflow-y-auto">
        <div className="flex items-center justify-between gap-2 px-4 py-4 lg:block">
          <div className="flex items-center gap-2.5">
            <span className="grid size-8 place-items-center rounded-xl bg-gradient-to-br from-amber-500 to-rose-500"><ShieldAlert className="size-4" aria-hidden /></span>
            <span className="text-[15px] font-semibold tracking-tight">{t("adm.title")}</span>
          </div>
          <div className="lg:mt-3"><Badge tone="warning">{t(`adm.role.${role}`)}</Badge></div>
        </div>
        {!mfaRequired && (
          <nav aria-label={t("adm.title")} className="flex gap-1 overflow-x-auto px-3 pb-3 lg:flex-col lg:pb-0">
            {items.map((it) => {
              const active = current?.href === it.href;
              const Icon = it.icon;
              return (
                <Link key={it.href} href={it.href} aria-current={active ? "page" : undefined}
                  className={cx("flex shrink-0 items-center gap-2.5 rounded-lg px-2.5 py-2 text-[13.5px] font-medium",
                    active ? "bg-white/15 text-white" : "text-white/70 hover:bg-white/10 hover:text-white")}>
                  <Icon className="size-4" aria-hidden />{t(it.key)}
                </Link>
              );
            })}
          </nav>
        )}
        <div className="px-3 pb-3 lg:pb-0 lg:pt-6">
          <Link href="/" className="flex items-center gap-2 rounded-lg px-2.5 py-2 text-[13px] text-white/60 hover:bg-white/10 hover:text-white">
            <ArrowLeft className="size-4 rtl:rotate-180" aria-hidden />{t("adm.backToWorkspace")}
          </Link>
        </div>
        </div>
      </aside>
      <main className="min-w-0 flex-1">
        <div className="mx-auto w-full max-w-6xl px-4 py-6 sm:px-6 lg:px-8 lg:py-8">
          {mfaRequired ? <MfaRequired /> : children}
        </div>
      </main>
    </div>
  );
}

function MfaRequired() {
  const { t } = useApp();
  return (
    <div className="mx-auto max-w-xl py-10">
      <Alert tone="warning" title={t("adm.mfa.title")} action={<Link href="/settings"><Button size="sm">{t("adm.mfa.cta")}</Button></Link>}>
        {t("adm.mfa.body")}
      </Alert>
    </div>
  );
}

export function NoAccess() {
  const { t } = useApp();
  return <div className="mx-auto max-w-xl py-10"><Alert tone="danger" title={t("adm.noAccess.title")}>{t("adm.noAccess.body")}</Alert></div>;
}
