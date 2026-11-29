"use client";

import { useEffect, useState } from "react";
import { ThumbsDown, ThumbsUp } from "lucide-react";
import { Button, Switch, Textarea, cx } from "@/components/ui";
import { useApp } from "@/components/providers";
import { api } from "@/lib/client/api";

export interface MyFeedback { stepId: string | null; rating: number; comment: string | null; correction: string | null; lessonStatus: string | null }

/**
 * Rate a task result or an agent's step. "Needs work" opens a correction box; a correction becomes a lesson for
 * that agent, applied after approval in Memory (admins may apply it immediately). Product Master V1.1 §8.1.
 */
export function FeedbackBar({ taskId, stepId, agentName, existing, onSaved }: {
  taskId: string; stepId: string | null; agentName?: string; existing?: MyFeedback; onSaved: () => void;
}) {
  const { t, can } = useApp();
  const [rating, setRating] = useState<1 | -1 | null>((existing?.rating as 1 | -1 | undefined) ?? null);
  const [correction, setCorrection] = useState(existing?.correction ?? "");
  const [applyNow, setApplyNow] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  // Sync from saved feedback when it reloads; clear the confirmation only when switching to another step.
  useEffect(() => { setRating((existing?.rating as 1 | -1 | undefined) ?? null); setCorrection(existing?.correction ?? ""); }, [existing]);
  useEffect(() => { setMsg(null); }, [stepId]);

  const send = async (r: 1 | -1, withCorrection = false) => {
    setBusy(true); setMsg(null);
    try {
      const res = await api<{ lesson: { status: string } | null }>(`/api/tasks/${taskId}/feedback`, {
        body: { stepId, rating: r, correction: withCorrection ? correction.trim() || null : existing?.correction ?? null, applyNow: withCorrection && applyNow },
      });
      setRating(r);
      setMsg(res.lesson ? t(res.lesson.status === "active" ? "feedback.lessonActive" : "feedback.lessonProposed") : t("feedback.thanks"));
      onSaved();
    } catch (e) { setMsg((e as Error).message); }
    finally { setBusy(false); }
  };

  const lessonLocked = Boolean(existing?.lessonStatus);
  return (
    <div className="space-y-2 rounded-xl border border-border bg-surface-2/40 p-3" data-testid={stepId ? "step-feedback" : "result-feedback"}>
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-[13px] font-medium text-fg-2">{stepId ? t("feedback.stepQuestion", { agent: agentName ?? "" }) : t("feedback.resultQuestion")}</span>
        <div className="ms-auto flex gap-1.5">
          <Button size="sm" variant={rating === 1 ? "primary" : "outline"} icon={<ThumbsUp className="size-3.5" />} disabled={busy} onClick={() => send(1)} aria-pressed={rating === 1}>{t("feedback.good")}</Button>
          <Button size="sm" variant={rating === -1 ? "danger" : "outline"} icon={<ThumbsDown className="size-3.5" />} disabled={busy} onClick={() => setRating(-1)} aria-pressed={rating === -1}>{t("feedback.needsWork")}</Button>
        </div>
      </div>
      {rating === -1 && (
        <div className="space-y-2">
          {stepId && !lessonLocked && <p className="text-[12px] text-fg-3">{t("feedback.correctionHint", { agent: agentName ?? "" })}</p>}
          {lessonLocked ? (
            <p className="text-[12.5px] text-fg-2">{t(existing?.lessonStatus === "active" ? "feedback.lessonActive" : "feedback.lessonProposed")}</p>
          ) : (
            <Textarea value={correction} onChange={(e) => setCorrection(e.target.value)} rows={3} maxLength={4000} placeholder={t("feedback.correctionPlaceholder")} aria-label={t("feedback.correction")} />
          )}
          <div className="flex flex-wrap items-center gap-3">
            {stepId && can("admin") && !lessonLocked && correction.trim() && (
              <label className="flex items-center gap-2 text-[12.5px] text-fg-2"><Switch checked={applyNow} onChange={setApplyNow} label={t("feedback.applyNow")} />{t("feedback.applyNow")}</label>
            )}
            <Button size="sm" className="ms-auto" loading={busy} onClick={() => send(-1, true)}>{t("feedback.send")}</Button>
          </div>
        </div>
      )}
      {msg && <p className={cx("text-[12.5px]", msg.startsWith("feedback.") ? "" : "text-fg-2")} role="status">{msg}</p>}
    </div>
  );
}
