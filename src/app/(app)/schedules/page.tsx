"use client";

import { Suspense } from "react";
import { Page } from "@/components/page";
import { LoadingBlock } from "@/components/ui";
import { SchedulesView } from "@/components/schedules/schedules-view";

export default function SchedulesPage() {
  return <Page><Suspense fallback={<LoadingBlock rows={3} />}><SchedulesView /></Suspense></Page>;
}
