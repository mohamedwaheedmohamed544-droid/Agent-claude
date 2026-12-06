"use client";

import { BarChart3, CalendarCheck, FileSearch, FileText, FolderKanban, Headphones, Mail, Megaphone, Search, UserPlus, Users, type LucideIcon } from "lucide-react";
import { useApp, useT } from "@/components/providers";
import { AgentAvatar, cx } from "@/components/ui";
import { useEffect } from "react";
import { useApi } from "@/lib/client/hooks";
import { WORKFORCE_CHANGED } from "@/lib/client/api";
import { selectPrompts, type PromptDef } from "@/lib/capabilities/prompts";
import type { ActiveCapabilities } from "@/lib/capabilities/workspace";

const ICONS: Record<string, LucideIcon> = {
  research: Search, kpi: BarChart3, rfp: FileSearch, leads: Users, people: UserPlus, support: Headphones,
  content: Megaphone, project: FolderKanban, meeting: CalendarCheck, review: FileSearch, watch: Search, summary: FileText, email: Mail, plan: CalendarCheck,
};

export interface ResolvedPrompt extends PromptDef { icon: LucideIcon; agents: Array<{ slug: string; name: string }> }

/**
 * Prompts for THIS workspace: chosen from the capabilities of its active agents (src/lib/capabilities/prompts.ts),
 * showing the agents that would do the work. Until the capabilities load, nothing is shown (no flash of
 * unrelated prompts); if they cannot be loaded, only neutral prompts are shown.
 */
export function useSuggestedPrompts(): ResolvedPrompt[] | null {
  const { locale } = useT();
  const { session } = useApp();
  const ws = session?.currentWorkspace?.workspaceId ?? null;
  // Keyed by workspace: switching workspace changes the path, so the previous workspace's data is never reused.
  const { data: raw, error, reload } = useApi<ActiveCapabilities>(ws ? `/api/workspace/capabilities?ws=${encodeURIComponent(ws)}` : null, { intervalMs: 120_000 });
  useEffect(() => {
    // Refresh after agent or onboarding changes made in this tab, and when the tab regains focus (changes elsewhere).
    const onChange = () => { void reload(); };
    window.addEventListener(WORKFORCE_CHANGED, onChange);
    window.addEventListener("focus", onChange);
    return () => { window.removeEventListener(WORKFORCE_CHANGED, onChange); window.removeEventListener("focus", onChange); };
  }, [reload]);
  const data = raw && raw.workspaceId === ws ? raw : null; // never show another workspace's response
  if (!ws || (!data && !error)) return null;
  const prompts = selectPrompts(data ? data.capabilities : null);
  return prompts.map((p) => ({
    ...p, icon: ICONS[p.id] ?? FileText,
    agents: (p.capabilities.length ? (data?.agents ?? []).filter((a) => a.capabilities.some((c) => p.capabilities.includes(c))) : [])
      .slice(0, 3).map((a) => ({ slug: a.slug, name: locale === "ar" ? a.nameAr || a.name : a.name || a.nameAr })),
  }));
}

export function SuggestedPrompts({ onPick, className }: { onPick: (text: string) => void; className?: string }) {
  const { t } = useApp();
  const prompts = useSuggestedPrompts();
  if (!prompts) return null;
  return (
    <ul className={cx("grid gap-2.5 sm:grid-cols-2", className)} data-suggested-prompts>
      {prompts.map((p) => {
        const Icon = p.icon;
        const text = t(`chat.prompt.${p.id}.text`);
        return (
          <li key={p.id} data-prompt={p.id}>
            <button type="button" onClick={() => onPick(text)}
              className="group flex h-full w-full flex-col gap-2 rounded-xl border border-border bg-surface p-3.5 text-start shadow-card transition-colors hover:border-accent/50 hover:bg-accent-soft/40">
              <span className="flex items-center gap-2">
                <span className="grid size-7 place-items-center rounded-lg bg-surface-2 text-fg-2 group-hover:bg-accent-soft group-hover:text-accent-text"><Icon className="size-4" /></span>
                <span className="text-[13.5px] font-semibold text-fg">{t(`chat.prompt.${p.id}.title`)}</span>
              </span>
              <span className="line-clamp-2 text-[12.5px] leading-relaxed text-fg-3">{text}</span>
              {p.agents.length > 0 && (
                <span className="mt-auto flex items-center gap-1" aria-label={p.agents.map((a) => a.name).join(", ")}>
                  {p.agents.map((a) => <AgentAvatar key={a.slug} slug={a.slug} size="sm" className="size-5!" />)}
                </span>
              )}
            </button>
          </li>
        );
      })}
    </ul>
  );
}
