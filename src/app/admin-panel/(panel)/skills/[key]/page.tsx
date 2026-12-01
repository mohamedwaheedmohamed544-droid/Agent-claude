import { Suspense } from "react";
import { notFound } from "next/navigation";
import { SkillDetailView } from "@/components/admin/skills/skill-detail-view";

export const dynamic = "force-dynamic";

export default async function Page({ params, searchParams }: { params: Promise<{ key: string }>; searchParams: Promise<{ workspace?: string }> }) {
  const { key } = await params;
  const { workspace } = await searchParams;
  if (!/^[a-z][a-z0-9_]{1,59}$/.test(key)) notFound();
  const ws = workspace && /^[0-9a-f-]{36}$/.test(workspace) ? workspace : undefined;
  return <Suspense><SkillDetailView skillKey={key} workspace={ws} /></Suspense>;
}
