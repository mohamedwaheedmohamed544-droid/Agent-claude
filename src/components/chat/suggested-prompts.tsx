"use client";

import { BarChart3, FileSearch, Search, Users } from "lucide-react";
import { useApp } from "@/components/providers";
import { cx } from "@/components/ui";

import { useRecommendations } from "@/lib/client/use-recommendations";

const icons: Record<string, typeof Search> = {
  leads: Users, meeting: Users, hiring: Users, support: Users,
  research: Search, compare: Search, kpi: BarChart3, finance: BarChart3,
};

export function useSuggestedPrompts() {
  return useRecommendations().prompts.map(id => ({ id, icon: icons[id] ?? FileSearch }));
}

export function SuggestedPrompts({ onPick, className }: { onPick: (text: string) => void; className?: string }) {
  const { t } = useApp();
  const prompts = useSuggestedPrompts();
  return (
    <ul className={cx("grid gap-2.5 sm:grid-cols-2", className)}>
      {prompts.map((p) => {
        const Icon = p.icon;
        const text = t(`chat.prompt.${p.id}.text`);
        return (
          <li key={p.id}>
            <button type="button" onClick={() => onPick(text)}
              className="group flex h-full w-full flex-col gap-2 rounded-xl border border-border bg-surface p-3.5 text-start shadow-card transition-colors hover:border-accent/50 hover:bg-accent-soft/40">
              <span className="flex items-center gap-2">
                <span className="grid size-7 place-items-center rounded-lg bg-surface-2 text-fg-2 group-hover:bg-accent-soft group-hover:text-accent-text"><Icon className="size-4" /></span>
                <span className="text-[13.5px] font-semibold text-fg">{t(`chat.prompt.${p.id}.title`)}</span>
              </span>
              <span className="line-clamp-2 text-[12.5px] leading-relaxed text-fg-3">{text}</span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}
