"use client";

import { use } from "react";
import { Page } from "@/components/page";
import { SkillStudio } from "@/components/skills/skill-studio";

export default function SkillPage({ params }: { params: Promise<{ key: string }> }) {
  const { key } = use(params);
  return <Page wide><SkillStudio skillKey={key} /></Page>;
}
