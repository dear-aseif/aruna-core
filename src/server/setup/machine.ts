import { validatePlaybook } from "../playbook";
import { COMMON_QUESTIONS, setupPackIds, setupSource, type CatalogField, type PackSetupSource } from "./questions";
import type { SetupDraft, SetupReply, SetupState, SetupStep } from "./types";
/**
 * The deterministic question-and-answer machine (design amendment #32, S2-S5). Pure: no I/O, no model,
 * no clock. One question at a time; each answer is validated per field; a correction overwrites;
 * the draft is assembled by code and validated by the EXISTING Playbook validator.
 * Question texts are NOT here (S7): the machine speaks in question ids and reason keys.
 */
const SUMMARY = "summary";
const DONE = "done";
/** Owner input vocabulary (what the owner types), not display text. */
const FINISH_WORD = "selesai";
const APPROVAL = /^ya\s*,\s*aktifkan$/;
const CORRECTION = /^ubah\s+(.+)$/;
/** Correction targets by what the owner types after "ubah". */
const CORRECTION_TARGETS: Record<string, string> = {
  jam: "hours",
  "jam buka": "hours",
  nama: "business.name",
  "nama bisnis": "business.name",
  "zona waktu": "business.timezone",
  zona: "business.timezone",
  asisten: "assistantName",
  "nama asisten": "assistantName",
  stok: "thresholds.lowStock",
  "batas stok": "thresholds.lowStock",
};
const DAY_ORDER = ["senin", "selasa", "rabu", "kamis", "jumat", "sabtu", "minggu"] as const;
const DAY_CODE = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const;
const MAX_NUMBER = 1_000_000_000;
type Parsed = { ok: true; value: unknown } | { ok: false; reasonKey: string };
const bad = (reasonKey: string): Parsed => ({ ok: false, reasonKey });
const good = (value: unknown): Parsed => ({ ok: true, value });
const squash = (s: string) => s.trim().replace(/\s+/g, " ");
const hasControl = (s: string) => /\p{Cc}/u.test(s);
function parseText(text: string, max: number, reasonKey: string): Parsed {
  const t = squash(text);
  if (!t || [...t].length > max || hasControl(t)) return bad(reasonKey);
  return good(t);
}
function parseTimezone(text: string): Parsed {
  const t = text.trim();
  if (!t || t.length > 64) return bad("setup.invalid.timezone");
  try {
    return good(new Intl.DateTimeFormat("en", { timeZone: t }).resolvedOptions().timeZone);
  } catch {
    return bad("setup.invalid.timezone");
  }
}
function parseHours(text: string): Parsed {
  const m = /^([a-z]+)(?:\s*-\s*([a-z]+))?\s+(\d{2}:\d{2})\s*-\s*(\d{2}:\d{2})$/.exec(text.trim().toLowerCase());
  if (!m) return bad("setup.invalid.hours");
  const from = DAY_ORDER.indexOf(m[1] as (typeof DAY_ORDER)[number]);
  const to = m[2] === undefined ? from : DAY_ORDER.indexOf(m[2] as (typeof DAY_ORDER)[number]);
  const time = /^([01]\d|2[0-3]):[0-5]\d$/;
  if (from < 0 || to < from || !time.test(m[3]) || !time.test(m[4]) || m[3] >= m[4]) return bad("setup.invalid.hours");
  return good(DAY_CODE.slice(from, to + 1).map((day) => ({ day, open: m[3], close: m[4] })));
}
function parseCount(text: string, min: number, max: number, reasonKey: string): Parsed {
  const t = text.trim();
  if (!/^\d{1,10}$/.test(t)) return bad(reasonKey);
  const n = Number(t);
  return n >= min && n <= max ? good(n) : bad(reasonKey);
}
function parseMoney(text: string): Parsed {
  const t = text.trim().toLowerCase().replace(/^rp\.?\s*/, "");
  if (!/^\d+$/.test(t) && !/^\d{1,3}(\.\d{3})+$/.test(t)) return bad("setup.invalid.price");
  const n = Number(t.replace(/\./g, ""));
  return n <= MAX_NUMBER ? good(n) : bad("setup.invalid.price");
}
function parseVariant(text: string): Parsed {
  const parts = text.split(",").map(squash);
  if (parts.length !== 3 || parts.some((p) => !p || [...p].length > 60 || hasControl(p))) return bad("setup.invalid.variant");
  return good({ sku: parts[0], size: parts[1], colour: parts[2] });
}
function parseAnswer(qid: string, text: string, src: PackSetupSource | null): Parsed {
  switch (qid) {
    case "pack": {
      const id = text.trim().toLowerCase();
      return setupPackIds().includes(id) ? good(id) : bad("setup.invalid.pack");
    }
    case "business.name":
      return parseText(text, 120, "setup.invalid.name");
    case "business.timezone":
      return parseTimezone(text);
    case "hours":
      return parseHours(text);
    case "assistantName":
      return parseText(text, 60, "setup.invalid.assistantName");
    default:
  }
  if (src?.threshold && qid === src.threshold.id) return parseCount(text, 0, MAX_NUMBER, "setup.invalid.threshold");
  const field = src?.catalogFields.find((f) => f.id === qid);
  if (!field) return bad("setup.invalid.name");
  switch (field.kind) {
    case "text":
      return parseText(text, 120, "setup.invalid.name");
    case "money":
      return parseMoney(text);
    case "minutes":
      return parseCount(text, 1, 24 * 60, "setup.invalid.duration");
    case "variant":
      return parseVariant(text);
  }
}
const suffix = (fieldId: string) => fieldId.slice("catalog.".length);
function packSource(state: SetupState): PackSetupSource | null {
  return setupSource(state.answers.pack);
}
/** Ordered question ids for a registered pack (S2). Throws for a pack the flow does not describe. */
export function questionOrder(packId: string): string[] {
  const src = setupSource(packId);
  if (!src) throw new Error(`no setup questions for pack "${packId}"`);
  return [...COMMON_QUESTIONS, ...(src.threshold ? [src.threshold.id] : []), ...src.catalogFields.map((f) => f.id)];
}
export function newState(): SetupState {
  return { current: "pack", answers: {}, items: [] };
}
/** Assemble the Playbook draft from the stored answers. Code only; absent answers leave their field out so the validator names it. */
export function assemble(state: SetupState): SetupDraft {
  const a = state.answers;
  const src = packSource(state);
  const draft: SetupDraft = {};
  const business: Record<string, unknown> = {};
  if (a["business.name"] !== undefined) business.name = a["business.name"];
  if (src) business.type = src.businessType;
  if (a["business.timezone"] !== undefined) business.timezone = a["business.timezone"];
  if (Object.keys(business).length) draft.business = business;
  if (a.assistantName !== undefined) draft.assistantName = a.assistantName;
  if (a.pack !== undefined) draft.pack = a.pack;
  if (a.hours !== undefined) draft.hours = a.hours;
  if (src) {
    draft.catalog = { [src.catalogKey]: state.items.map((i) => src.entry(i)) };
    draft.thresholds = src.threshold && a[src.threshold.id] !== undefined ? { [src.threshold.key]: a[src.threshold.id] } : {};
    draft.templates = { ...src.templates };
  }
  return draft;
}
/** Which question to revisit for a validator problem path. */
export function questionForPath(src: PackSetupSource | null, path: string): string {
  if (path === "business.name") return "business.name";
  if (path === "business.timezone") return "business.timezone";
  if (path === "assistantName") return "assistantName";
  if (path === "hours" || path.startsWith("hours[")) return "hours";
  if (src?.threshold && path === `thresholds.${src.threshold.key}`) return src.threshold.id;
  if (src && path.startsWith("catalog")) {
    const last = path.split(".").pop() ?? "";
    for (const f of src.catalogFields) {
      if (f.id === `catalog.${last}`) return f.id;
      if (f.kind === "variant" && ["sku", "size", "colour"].includes(last)) return f.id;
    }
    return src.catalogFields[0].id;
  }
  return "pack";
}
function itemIndex(path: string): number | null {
  const m = /^catalog\.[A-Za-z]+\[(\d+)\]/.exec(path);
  return m ? Number(m[1]) : null;
}
/** Validate the draft; null when it passes. */
function findProblems(state: SetupState): { fields: string[]; questionId: string; path: string } | null {
  const r = validatePlaybook(assemble(state));
  if (r.ok) return null;
  const fields = [...new Set([...r.missing, ...r.invalid.map((i) => i.path || "pack")])];
  const path = fields[0] ?? "pack";
  return { fields, questionId: questionForPath(packSource(state), path), path };
}
function summaryStep(state: SetupState, approved: boolean): SetupStep {
  const next: SetupState = { ...state, current: SUMMARY };
  delete next.returnTo;
  const p = findProblems(next);
  // Right after "selesai" the problems are reported while the state stays at the summary; the next message revisits the question.
  if (p) return { state: next, reply: { kind: "problems", fields: p.fields, questionId: p.questionId } };
  return { state: next, reply: { kind: "summary", draft: assemble(next) }, ...(approved ? { approved: true as const } : {}) };
}
/** The summary was reached with a problem draft: take the owner back to the related question (S4). */
function revisit(state: SetupState): SetupStep {
  const p = findProblems(state);
  if (!p) return summaryStep(state, false);
  const src = packSource(state);
  const next: SetupState = { ...state, answers: { ...state.answers }, items: [...state.items], current: p.questionId };
  delete next.returnTo;
  const idx = itemIndex(p.path);
  if (src && idx !== null && state.items[idx]) {
    // Reopen the faulty item: all its other fields stay, only the faulty one is asked again.
    const item = state.items[idx];
    next.items.splice(idx, 1);
    for (const f of src.catalogFields) if (f.id !== p.questionId) next.answers[f.id] = item[suffix(f.id)];
    delete next.answers[p.questionId];
  } else if (!p.path.startsWith("catalog")) {
    next.returnTo = SUMMARY;
  }
  return { state: next, reply: { kind: "problems", fields: p.fields, questionId: p.questionId } };
}
const question = (questionId: string): SetupReply => ({ kind: "question", questionId });
/** After `qid` was answered in the normal flow: the next question id, or "item-complete". */
function nextAfter(state: SetupState, qid: string, src: PackSetupSource): string {
  const order = questionOrder(String(state.answers.pack));
  const fields = src.catalogFields;
  if (!fields.some((f) => f.id === qid)) return order[order.indexOf(qid) + 1];
  const open = fields.find((f) => state.answers[f.id] === undefined);
  return open ? open.id : "item-complete";
}
function completeItem(state: SetupState, fields: readonly CatalogField[]): SetupState {
  const answers = { ...state.answers };
  const item: Record<string, unknown> = {};
  for (const f of fields) {
    item[suffix(f.id)] = answers[f.id];
    delete answers[f.id];
  }
  return { ...state, answers, items: [...state.items, item] };
}
/** One pure step (S2-S5). */
export function step(state: SetupState, input: string): SetupStep {
  const text = typeof input === "string" ? input : "";
  const lower = squash(text).toLowerCase();
  if (state.current === DONE) return { state, reply: { kind: "summary", draft: assemble(state) } };
  const src = packSource(state);
  // Corrections ("ubah jam") overwrite a stored answer (S3). Not before the business type is known.
  const c = CORRECTION.exec(lower);
  if (c && state.current !== "pack") {
    const target = CORRECTION_TARGETS[c[1]];
    const known = !!target && (!target.startsWith("thresholds.") || target === src?.threshold?.id);
    if (!target || !known) return { state, reply: { kind: "invalid", questionId: state.current, reasonKey: "setup.invalid.correction" } };
    const returnTo = state.returnTo ?? (state.current === target ? undefined : state.current);
    const next: SetupState = { ...state, current: target };
    if (returnTo) next.returnTo = returnTo;
    return { state: next, reply: question(target) };
  }
  if (state.current === SUMMARY) {
    if (APPROVAL.test(lower)) {
      // Approval is only ever honoured on a draft the validator accepts (S4, S5).
      return findProblems(state) ? revisit(state) : summaryStep(state, true);
    }
    return findProblems(state) ? revisit(state) : summaryStep(state, false);
  }
  const qid = state.current;
  if (qid === "catalog.name" && src && lower === FINISH_WORD) {
    if (state.items.length === 0) return { state, reply: { kind: "invalid", questionId: qid, reasonKey: "setup.invalid.needItem" } };
    return summaryStep(state, false);
  }
  const parsed = parseAnswer(qid, text, qid === "pack" ? null : src);
  if (!parsed.ok) return { state, reply: { kind: "invalid", questionId: qid, reasonKey: parsed.reasonKey } };
  let next: SetupState = { ...state, answers: { ...state.answers, [qid]: parsed.value } };
  if (state.returnTo) {
    const back = state.returnTo;
    delete next.returnTo;
    return back === SUMMARY ? summaryStep(next, false) : { state: { ...next, current: back }, reply: question(back) };
  }
  const nextSrc = packSource(next);
  if (!nextSrc) return { state, reply: { kind: "invalid", questionId: qid, reasonKey: "setup.invalid.pack" } };
  let to = nextAfter(next, qid, nextSrc);
  if (to === "item-complete") {
    next = completeItem(next, nextSrc.catalogFields);
    to = "catalog.name";
  }
  return { state: { ...next, current: to }, reply: question(to) };
}
/** The reply that re-presents where a stored conversation stands (for resuming across sessions). Changes nothing. */
export function replyFor(state: SetupState): SetupReply {
  if (state.current === SUMMARY) return summaryStep(state, false).reply;
  if (state.current === DONE) return { kind: "summary", draft: assemble(state) };
  return question(state.current);
}
