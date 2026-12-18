"use client";

import { useEffect, useState } from "react";
import { useApp } from "@/components/providers";
import { recommend } from "../recommendations";
import { api } from "./api";

type Result = ReturnType<typeof recommend> & { workspaceId: string };
const neutral = recommend([], null, []);

export function useRecommendations() {
  const id = useApp().session.currentWorkspace?.workspaceId;
  const [result, setResult] = useState<Result | null>(null);
  useEffect(() => {
    if (!id) return;
    const controller = new AbortController();
    api<Result>("/api/recommendations", { signal: controller.signal })
      .then(data => {
        if (!controller.signal.aborted && data.workspaceId === id) setResult(data);
      })
      .catch(() => { if (!controller.signal.aborted) setResult(null); });
    return () => controller.abort();
  }, [id]);
  return result && result.workspaceId === id ? result : neutral;
}
