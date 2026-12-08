"use client";
import type { StringKey } from "@/i18n/strings";
import type { SetupDraft, SetupReply } from "@/server/setup/types";
import { ButtonLink } from "./button-link";
import { useT } from "./i18n-provider";
type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => v !== null && typeof v === "object" && !Array.isArray(v);
/** One catalog entry as plain facts: its scalar fields, then its variants' scalar fields. The server sent them; nothing is computed here. */
function entryText(entry: Obj): string {
  const scalars = (o: Obj) => Object.entries(o).filter(([, v]) => typeof v === "string" || typeof v === "number").map(([k, v]) => `${k}: ${String(v)}`);
  const variants = Array.isArray(entry.variants) ? entry.variants.filter(isObj).map((v) => scalars(v).join(", ")) : [];
  return [...scalars(entry), ...variants.map((v) => `(${v})`)].join(" ");
}
function DraftSummary({ draft }: { draft: SetupDraft }) {
  const { t } = useT();
  const business = isObj(draft.business) ? draft.business : {};
  const hours = Array.isArray(draft.hours) ? draft.hours.filter(isObj) : [];
  const catalog = isObj(draft.catalog) ? Object.values(draft.catalog).flatMap((l) => (Array.isArray(l) ? l.filter(isObj) : [])) : [];
  const rows: [StringKey, string][] = [
    ["setup.summary.business", String(business.name ?? "")],
    ["setup.summary.pack", String(draft.pack ?? "")],
    ["setup.summary.timezone", String(business.timezone ?? "")],
    ["setup.summary.assistant", String(draft.assistantName ?? "")],
  ];
  return (
    <section data-testid="setup-summary" className="flex flex-col gap-snug">
      <h2 className="text-title font-semibold">{t("setup.summary.title")}</h2>
      <dl className="flex flex-col gap-tight text-body">
        {rows.map(([k, v]) => (
          <div key={k} className="flex gap-snug">
            <dt className="text-ink-muted">{t(k)}</dt>
            <dd>{v}</dd>
          </div>
        ))}
      </dl>
      <h3 className="text-body font-semibold">{t("setup.summary.hours")}</h3>
      <ul className="text-body">
        {hours.map((h) => (
          <li key={String(h.day)}>{`${String(h.day)} ${String(h.open)}-${String(h.close)}`}</li>
        ))}
      </ul>
      <h3 className="text-body font-semibold">{t("setup.summary.catalog")}</h3>
      <ul className="text-body">
        {catalog.map((e, i) => (
          <li key={i}>{entryText(e)}</li>
        ))}
      </ul>
      <p className="text-body text-ink-soft">{t("setup.summary.approve")}</p>
    </section>
  );
}
/** Renders one reply of the setup machine. Question and reason texts come from the strings table by key. */
export function SetupReplyView({ reply }: { reply: SetupReply }) {
  const { t } = useT();
  const ask = (id: string) => <p data-testid="setup-question" className="text-body">{t(`setup.q.${id}` as StringKey)}</p>;
  switch (reply.kind) {
    case "question":
      return ask(reply.questionId);
    case "invalid":
      return (
        <div className="flex flex-col gap-snug">
          <p role="alert" className="text-body text-danger">{t(reply.reasonKey as StringKey)}</p>
          {ask(reply.questionId)}
        </div>
      );
    case "problems":
      return (
        <div className="flex flex-col gap-snug">
          <p role="alert" className="text-body text-danger">{t("setup.problems.title")}</p>
          <ul className="text-body">
            {reply.fields.map((f) => (
              <li key={f}>{f}</li>
            ))}
          </ul>
          {ask(reply.questionId)}
        </div>
      );
    case "summary":
      return <DraftSummary draft={reply.draft} />;
    case "activated":
    case "has_tenant":
      return (
        <div className="flex flex-col gap-snug" data-testid="setup-done">
          {reply.kind === "activated" ? (
            <>
              <h2 className="text-title font-semibold">{t("setup.activated.title")}</h2>
              <p className="text-body">{t("setup.activated.body")}</p>
            </>
          ) : (
            <p className="text-body">{t("setup.hasTenant.body")}</p>
          )}
          <ButtonLink href="/sign-in">{t("setup.signInAgain")}</ButtonLink>
        </div>
      );
  }
}
