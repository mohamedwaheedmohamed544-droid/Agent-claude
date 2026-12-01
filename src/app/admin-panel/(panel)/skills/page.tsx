import { Suspense } from "react";
import { SkillsCenter } from "@/components/admin/skills/skills-center";

export const dynamic = "force-dynamic";

export default function Page() {
  return <Suspense><SkillsCenter /></Suspense>;
}
