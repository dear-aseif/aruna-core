"use client";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { Button } from "@/components/button";
import { ButtonLink } from "@/components/button-link";
import { useT } from "@/components/i18n-provider";
import { StatusBadge } from "@/components/status-badge";
import type { BookingsModel } from "../owner";
import { BookingRequestForm } from "./booking-request-form";
/**
 * Frame 11, Bookings: today's confirmed bookings, the pending requests, and the "simulate request"
 * action (a form that creates the same task as the public intake page). Renders what the server sent.
 */
export function BookingsView({ model }: { model: BookingsModel }) {
  const { t, nav } = useT();
  const router = useRouter();
  const [simulating, setSimulating] = useState(false);
  return (
    <section className="flex flex-col gap-gutter" data-testid="bookings-view">
      <h1 className="text-title font-semibold">{nav({ id: "services:bookings", label: "bookings" })}</h1>
      <p className="text-body text-ink-muted">{t("bookings.intro")}</p>
      <div className="flex flex-col gap-snug">
        <h2 className="text-body font-semibold text-ink">{t("bookings.today")}</h2>
        {model.confirmedToday.length === 0 ? (
          <p data-testid="bookings-today-empty" className="rounded-control border border-border p-cozy text-body text-ink-muted">{t("bookings.todayEmpty")}</p>
        ) : (
          <ul className="flex flex-col gap-snug">
            {model.confirmedToday.map((b) => (
              <li key={b.id} data-testid="confirmed-booking" className="flex flex-col gap-tight rounded-control border border-border bg-surface p-cozy">
                <span className="text-body font-semibold text-ink">{b.customerName}</span>
                <span className="text-caption text-ink-muted">{b.treatment}</span>
                <span className="text-caption text-ink-soft">{b.startsAt} - {b.endsAt}</span>
              </li>
            ))}
          </ul>
        )}
      </div>
      <div className="flex flex-col gap-snug">
        <h2 className="text-body font-semibold text-ink">{t("bookings.pending")}</h2>
        {model.pending.length === 0 ? (
          <p data-testid="bookings-pending-empty" className="rounded-control border border-border p-cozy text-body text-ink-muted">{t("bookings.pendingEmpty")}</p>
        ) : (
          <ul className="flex flex-col gap-snug">
            {model.pending.map((r) => (
              <li key={r.taskId} data-testid="pending-request" className="flex flex-col gap-snug rounded-control border border-border bg-surface p-cozy">
                <div className="flex items-start justify-between gap-snug">
                  <span className="text-body font-semibold text-ink">{r.customerName}</span>
                  <StatusBadge status={r.status} />
                </div>
                <span className="text-caption text-ink-muted">{r.treatment}</span>
                <span className="text-caption text-ink-soft">{t("bookings.requestedFor")}: {r.requestedAt}</span>
                <ButtonLink href={`/board/${r.taskId}`} size="sm" className="min-h-tap">{t("task.detail.open")}</ButtonLink>
              </li>
            ))}
          </ul>
        )}
      </div>
      {simulating ? (
        <div data-testid="simulate-panel" className="flex flex-col gap-snug rounded-control border border-border-strong bg-surface-muted p-cozy">
          <h2 className="text-body font-semibold text-ink">{t("bookings.simulate.title")}</h2>
          <p className="text-caption text-ink-muted">{t("bookings.simulate.intro")}</p>
          {model.treatments.length === 0 ? (
            <p role="status" className="text-body text-ink-muted">{t("bookings.simulate.noTreatments")}</p>
          ) : (
            <BookingRequestForm
              idPrefix="simulate"
              endpoint="/api/workspace/services/simulate"
              treatments={model.treatments.map((x) => x.name)}
              submitKey="bookings.simulate.submit"
              sentKey="bookings.simulate.sent"
              onSent={() => router.refresh()}
              onCancel={() => setSimulating(false)}
            />
          )}
        </div>
      ) : (
        <Button data-testid="simulate-open" onClick={() => setSimulating(true)} className="min-h-tap">{t("bookings.simulate.open")}</Button>
      )}
    </section>
  );
}
