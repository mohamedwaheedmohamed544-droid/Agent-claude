"use client";

import { use } from "react";
import { Page } from "@/components/page";
import { WorkflowEditor } from "@/components/workflows/workflow-editor";

export default function WorkflowPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  return <Page wide><WorkflowEditor id={id} /></Page>;
}
