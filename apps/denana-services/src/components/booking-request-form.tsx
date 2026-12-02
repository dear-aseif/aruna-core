"use client";
import { useState, type FormEvent } from "react";
import { Button } from "@/components/button";
import { FormField, FormSelect, FormTextArea } from "@/components/form-field";
import { useT } from "@/components/i18n-provider";
import type { StringKey } from "@/i18n/strings";
import { BOOKING_REQUEST_LIMITS } from "../booking-limits";
/**
 * The booking-request form, shared by the public intake page and the workspace "simulate request"
 * action. It sends the four whitelisted fields (name, treatment, date/time, note) to `endpoint` and
 * renders the outcome. No business rule lives here: the server validates and creates the task.
 */
const ERROR_KEYS: Record<string, StringKey> = {
  invalid_input: "intake.err.invalid",
  rate_limited: "intake.err.rateLimited",
  too_large: "intake.err.tooLarge",
  not_found: "intake.err.unavailable",
};
export function BookingRequestForm(props: {
  idPrefix: string;
  endpoint: string;
  treatments: readonly string[];
  submitKey: StringKey;
  sentKey: StringKey;
  onSent?: (response: unknown) => void;
  onCancel?: () => void;
}) {
  const { t } = useT();
  const [state, setState] = useState<"idle" | "sending" | "sent">("idle");
  const [error, setError] = useState<StringKey | null>(null);
  const [values, setValues] = useState({ customerName: "", treatment: "", requestedAt: "", note: "" });
  const set = (k: keyof typeof values) => (e: { target: { value: string } }) => setValues((v) => ({ ...v, [k]: e.target.value }));
  async function submit(e: FormEvent) {
    e.preventDefault();
    setState("sending");
    setError(null);
    try {
      const res = await fetch(props.endpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...values, note: values.note.trim() ? values.note : undefined }),
      });
      if (!res.ok) {
        const code = ((await res.json().catch(() => null)) as { error?: string } | null)?.error ?? "";
        setError(ERROR_KEYS[code] ?? "intake.err.generic");
        setState("idle");
        return;
      }
      const data: unknown = await res.json().catch(() => null);
      setState("sent");
      props.onSent?.(data);
    } catch {
      setError("intake.err.generic");
      setState("idle");
    }
  }
  if (state === "sent")
    return (
      <div role="status" data-testid={`${props.idPrefix}-sent`} className="flex flex-col gap-snug rounded-control border border-border-strong bg-surface-muted p-cozy">
        <p className="text-body text-ink">{t(props.sentKey)}</p>
        <Button variant="outline" className="min-h-tap" onClick={() => { setValues({ customerName: "", treatment: "", requestedAt: "", note: "" }); setState("idle"); }}>
          {t("intake.another")}
        </Button>
      </div>
    );
  return (
    <form onSubmit={submit} data-testid={`${props.idPrefix}-form`} className="flex flex-col gap-cozy">
      <FormField id={`${props.idPrefix}-name`} label={t("intake.field.name")} value={values.customerName} onChange={set("customerName")} required maxLength={BOOKING_REQUEST_LIMITS.customerName} autoComplete="name" />
      <FormSelect id={`${props.idPrefix}-treatment`} label={t("intake.field.treatment")} value={values.treatment} onChange={set("treatment")} required>
        <option value="">{t("intake.field.choose")}</option>
        {props.treatments.map((name) => <option key={name} value={name}>{name}</option>)}
      </FormSelect>
      <FormField id={`${props.idPrefix}-when`} label={t("intake.field.when")} type="datetime-local" value={values.requestedAt} onChange={set("requestedAt")} required />
      <p className="text-caption text-ink-muted">{t("intake.timeHint")}</p>
      <FormTextArea id={`${props.idPrefix}-note`} label={t("intake.field.note")} rows={3} value={values.note} onChange={set("note")} maxLength={BOOKING_REQUEST_LIMITS.note} />
      {error ? <p role="alert" data-testid={`${props.idPrefix}-error`} className="text-caption text-danger">{t(error)}</p> : null}
      <div className="flex gap-snug">
        <Button type="submit" disabled={state === "sending"} className="min-h-tap flex-1">{state === "sending" ? t("intake.sending") : t(props.submitKey)}</Button>
        {props.onCancel ? <Button variant="outline" disabled={state === "sending"} onClick={props.onCancel} className="min-h-tap flex-1">{t("bookings.cancel")}</Button> : null}
      </div>
    </form>
  );
}
