"use client";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import type { BoardTask } from "@/server/board/service";
import { Button } from "./button";
import { FormTextArea } from "./form-field";
import { useT } from "./i18n-provider";
import { TaskCard } from "./task-card";
/**
 * Queued or Working task with no draft yet: the card offers "close with reason" (design §2.3 amendment).
 * The server decides what is closable (`task.closable`) and enforces the reason, the owner and the
 * transition; this component only collects the reason and calls the route.
 */
export function CloseTaskCard({ task, onResult }: { task: BoardTask; onResult: (taskId: string, errorCode: string | null) => void }) {
  const { t } = useT();
  const router = useRouter();
  const [refreshing, startRefresh] = useTransition();
  const [busy, setBusy] = useState(false);
  const [closing, setClosing] = useState(false);
  const [reason, setReason] = useState("");
  const disabled = busy || refreshing;
  async function close() {
    setBusy(true);
    try {
      const res = await fetch(`/api/workspace/tasks/${task.id}/close`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ reason }) });
      const code = res.ok ? null : (((await res.json().catch(() => null)) as { error?: string } | null)?.error ?? "generic");
      onResult(task.id, code);
      if (res.ok) setClosing(false);
      startRefresh(() => router.refresh());
    } catch {
      onResult(task.id, "generic");
    } finally {
      setBusy(false);
    }
  }
  return (
    <TaskCard
      task={task}
      actions={
        closing ? (
          <form
            className="flex flex-col gap-snug"
            onSubmit={(e) => {
              e.preventDefault();
              void close();
            }}
          >
            <FormTextArea id={`close-reason-${task.id}`} label={t("board.closeReason")} name="reason" rows={2} maxLength={500} required value={reason} onChange={(e) => setReason(e.target.value)} />
            <div className="flex gap-snug">
              <Button type="submit" disabled={disabled} className="min-h-tap flex-1">{t("board.closeConfirm")}</Button>
              <Button variant="outline" disabled={disabled} onClick={() => setClosing(false)} className="min-h-tap flex-1">{t("board.cancel")}</Button>
            </div>
          </form>
        ) : (
          <Button variant="outline" size="sm" disabled={disabled} onClick={() => setClosing(true)} className="min-h-tap">{t("board.close")}</Button>
        )
      }
    />
  );
}
