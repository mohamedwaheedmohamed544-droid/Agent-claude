"use client";

import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { Sparkles } from "lucide-react";
import { useT } from "@/components/providers";
import { PageHeader, Tabs } from "@/components/ui";
import { OverviewTab } from "./overview-tab";
import { LibraryTab } from "./library-tab";
import { DomainsTab } from "./domains-tab";
import { FactoryTab } from "./factory-tab";
import { AssignmentsTab } from "./assignments-tab";
import { DependenciesTab } from "./dependencies-tab";
import { TestingTab } from "./testing-tab";
import { AnalyticsTab } from "./analytics-tab";
import { IntelligenceTab } from "./intelligence-tab";
import { SecurityTab } from "./security-tab";
import { ConfigTab } from "./config-tab";

export const SKILL_TABS = ["overview", "library", "domains", "factory", "assignments", "dependencies", "testing", "analytics", "intelligence", "security", "configuration"] as const;
export type SkillTab = (typeof SKILL_TABS)[number];

/** NEXUS SKILLS INTELLIGENCE CENTER — the owner's view of the global skills library (admin panel only). */
export function SkillsCenter() {
  const { t } = useT();
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const raw = params.get("tab");
  const tab: SkillTab = (SKILL_TABS as readonly string[]).includes(raw ?? "") ? (raw as SkillTab) : "overview";
  const go = (next: SkillTab, extra?: Record<string, string>) => {
    const qs = new URLSearchParams({ tab: next, ...(extra ?? {}) });
    router.replace(`${pathname}?${qs}`, { scroll: false });
  };

  return (
    <div className="space-y-6" data-testid="skills-center">
      <PageHeader title={t("adm.sk.title")} description={t("adm.sk.desc")} icon={<Sparkles className="size-5" aria-hidden />} />
      <Tabs value={tab} onChange={(v) => go(v)} items={SKILL_TABS.map((v) => ({ value: v, label: t(`adm.sk.tab.${v}`) }))} />
      <div role="tabpanel" aria-label={t(`adm.sk.tab.${tab}`)}>
        {tab === "overview" && <OverviewTab onNavigate={go} />}
        {tab === "library" && <LibraryTab />}
        {tab === "domains" && <DomainsTab />}
        {tab === "factory" && <FactoryTab onNavigate={go} />}
        {tab === "assignments" && <AssignmentsTab />}
        {tab === "dependencies" && <DependenciesTab />}
        {tab === "testing" && <TestingTab />}
        {tab === "analytics" && <AnalyticsTab />}
        {tab === "intelligence" && <IntelligenceTab />}
        {tab === "security" && <SecurityTab />}
        {tab === "configuration" && <ConfigTab />}
      </div>
    </div>
  );
}
