"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useState } from "react";
import { BarChart3, Boxes, Building2, CreditCard, Globe, HeartPulse, KeyRound, LayoutDashboard, LogOut, ScrollText, ShieldAlert, Sparkles } from "lucide-react";
import { useT } from "@/components/providers";
import { cx } from "@/components/ui";
import { api } from "@/lib/client/api";

const NAV: Array<{ href: string; key: string; icon: typeof LayoutDashboard }> = [
  { href: "/admin-panel", key: "adm.nav.overview", icon: LayoutDashboard },
  { href: "/admin-panel/customers", key: "adm.nav.customers", icon: Building2 },
  { href: "/admin-panel/billing", key: "adm.nav.billing", icon: CreditCard },
  { href: "/admin-panel/usage", key: "adm.nav.usage", icon: BarChart3 },
  { href: "/admin-panel/health", key: "adm.nav.health", icon: HeartPulse },
  { href: "/admin-panel/registry", key: "adm.nav.registry", icon: Boxes },
  { href: "/admin-panel/skills", key: "adm.nav.skills", icon: Sparkles },
  { href: "/admin-panel/audit", key: "adm.nav.audit", icon: ScrollText },
  { href: "/admin-panel/security", key: "adm.nav.security", icon: KeyRound },
];

/** Switches the panel language (same cookie as the platform) and reloads. */
export function LanguageToggle({ className }: { className?: string }) {
  const { t, locale } = useT();
  const toggle = () => {
    document.cookie = `nexus_locale=${locale === "ar" ? "en" : "ar"}; path=/; max-age=31536000; samesite=lax`;
    window.location.reload();
  };
  return (
    <button type="button" onClick={toggle} className={cx("flex items-center gap-2 rounded-lg px-2.5 py-2 text-[13px]", className)}>
      <Globe className="size-4" aria-hidden />{t("adm.lang")}
    </button>
  );
}

export async function adminSignOut() {
  await api("/api/admin/auth/session", { method: "DELETE" }).catch(() => {});
  window.location.assign("/admin-panel/login");
}

/** Layout of the owner-only admin panel (/admin-panel, its own sign-in). */
export function AdminShell({ children }: { children: React.ReactNode }) {
  const { t } = useT();
  const pathname = usePathname();
  const [leaving, setLeaving] = useState(false);
  const current = [...NAV].sort((a, b) => b.href.length - a.href.length).find((i) => pathname === i.href || pathname.startsWith(`${i.href}/`));
  useEffect(() => { document.title = `${current ? t(current.key) : t("adm.title")} · ${t("adm.title")}`; }, [current, t]);

  return (
    <div className="flex min-h-dvh flex-col lg:flex-row">
      <aside className="shrink-0 bg-[#0d0c1d] text-white lg:w-[240px]">
        <div className="lg:sticky lg:top-0 lg:max-h-dvh lg:overflow-y-auto">
          <div className="flex items-center gap-2.5 px-4 py-4">
            <span className="grid size-8 place-items-center rounded-xl bg-gradient-to-br from-amber-500 to-rose-500"><ShieldAlert className="size-4" aria-hidden /></span>
            <span className="text-[15px] font-semibold tracking-tight">{t("adm.title")}</span>
          </div>
          <nav aria-label={t("adm.title")} className="flex gap-1 overflow-x-auto px-3 pb-3 lg:flex-col lg:pb-0">
            {NAV.map((it) => {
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
          <div className="flex gap-1 px-3 pb-3 lg:flex-col lg:pb-4 lg:pt-6">
            <LanguageToggle className="text-white/60 hover:bg-white/10 hover:text-white" />
            <button type="button" disabled={leaving} onClick={() => { setLeaving(true); void adminSignOut(); }}
              className="flex items-center gap-2 rounded-lg px-2.5 py-2 text-[13px] text-white/60 hover:bg-white/10 hover:text-white">
              <LogOut className="size-4 rtl:rotate-180" aria-hidden />{t("adm.signOut")}
            </button>
          </div>
        </div>
      </aside>
      <main className="min-w-0 flex-1">
        <div className="mx-auto w-full max-w-6xl px-4 py-6 sm:px-6 lg:px-8 lg:py-8">{children}</div>
      </main>
    </div>
  );
}
