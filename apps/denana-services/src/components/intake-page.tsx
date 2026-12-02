"use client";
import { I18nProvider, useT } from "@/components/i18n-provider";
import type { IntakePageData } from "../intake";
import { formatPrice } from "./format";
import { BookingRequestForm } from "./booking-request-form";
function IntakeBody({ data, slug }: { data: IntakePageData; slug: string }) {
  const { t } = useT();
  return (
    <main data-testid="intake-page" className="mx-auto flex max-w-md flex-col gap-gutter p-gutter-lg">
      <header className="flex flex-col gap-tight">
        <p data-testid="intake-business" className="text-caption text-ink-muted">{data.businessName}</p>
        <h1 className="text-title font-semibold">{t("intake.title")}</h1>
        <p className="text-body text-ink-muted">{t("intake.intro")}</p>
      </header>
      <section className="flex flex-col gap-snug">
        <h2 className="text-body font-semibold text-ink">{t("intake.treatments")}</h2>
        <ul className="flex flex-col gap-snug">
          {data.treatments.map((x) => (
            <li key={x.name} data-testid="intake-treatment" className="flex items-start justify-between gap-snug rounded-control border border-border bg-surface p-cozy">
              <span className="flex flex-col gap-tight">
                <span className="text-body font-semibold text-ink">{x.name}</span>
                <span className="text-caption text-ink-muted">{x.durationMinutes} {t("intake.minutes")}</span>
              </span>
              <span className="text-body text-ink">{formatPrice(x.price)}</span>
            </li>
          ))}
        </ul>
      </section>
      <BookingRequestForm
        idPrefix="intake"
        endpoint={`/api/intake/${encodeURIComponent(slug)}`}
        treatments={data.treatments.map((x) => x.name)}
        submitKey="intake.submit"
        sentKey="intake.sent"
      />
    </main>
  );
}
/** The public booking page: the business name, its treatments, and the request form. Renders in the tenant's language. */
export function IntakePage({ data, slug }: { data: IntakePageData; slug: string }) {
  return (
    <I18nProvider language={data.language}>
      <IntakeBody data={data} slug={slug} />
    </I18nProvider>
  );
}
