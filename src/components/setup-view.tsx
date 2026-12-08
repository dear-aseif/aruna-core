"use client";
import { useState, type FormEvent } from "react";
import type { SetupReply } from "@/server/setup/types";
import { Button } from "./button";
import { useT } from "./i18n-provider";
import { SetupReplyView } from "./setup-reply";
/** The pre-tenant setup thread: the machine's current reply, and a box for the owner's answer. The server holds all state. */
export function SetupView({ initial }: { initial: SetupReply }) {
  const { t } = useT();
  const [reply, setReply] = useState(initial);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const finished = reply.kind === "activated" || reply.kind === "has_tenant";
  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy || !text.trim()) return;
    setBusy(true);
    setFailed(false);
    try {
      const res = await fetch("/api/setup/messages", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text }),
      });
      if (res.ok) {
        setReply(((await res.json()) as { reply: SetupReply }).reply);
        setText("");
      } else {
        setFailed(true);
      }
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }
  return (
    <main className="mx-auto flex min-h-dvh max-w-md flex-col gap-gutter p-gutter-lg" data-testid="setup-view">
      <h1 className="text-display font-semibold">{t("setup.title")}</h1>
      <p className="text-body text-ink-soft">{t("setup.intro")}</p>
      <SetupReplyView reply={reply} />
      {finished ? null : (
        <form onSubmit={submit} className="flex flex-col gap-snug" data-testid="setup-composer">
          <label htmlFor="setup-input" className="text-caption text-ink-muted">{t("setup.inputLabel")}</label>
          <input
            id="setup-input"
            value={text}
            onChange={(e) => setText(e.target.value)}
            maxLength={1000}
            autoComplete="off"
            className="w-full rounded-control border border-border-strong bg-surface p-cozy text-body text-ink"
          />
          <Button type="submit" disabled={busy || !text.trim()} className="min-h-tap">
            {busy ? t("setup.sending") : t("setup.send")}
          </Button>
          {failed ? <p role="alert" className="text-caption text-danger">{t("setup.err.generic")}</p> : null}
        </form>
      )}
    </main>
  );
}
