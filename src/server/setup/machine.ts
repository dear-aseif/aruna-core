import { STRINGS, type StringKey } from "../../i18n/strings";
import { getSetupFragment, listSetupPackIds, type PackSetupFragment, type SetupField, type SetupParse } from "../packs";
import { validatePlaybook } from "../playbook";
import { isApproval, isFinishWord, MAX_NUMBER, normalize, parseCount, parseHours, parseMinutes, parseMoney, parseText, parseTimezone } from "./parsers";
import type { SetupDraft, SetupReply, SetupState, SetupStep } from "./types";
/**
 * The deterministic question-and-answer machine (design amendment #32, S2-S5). Pure: no I/O, no model,
 * no clock. One question at a time; each answer is validated per field; a correction overwrites;
 * the draft is assembled by code and validated by the EXISTING Playbook validator.
 * The machine is pack-blind: what a pack asks comes from its setup fragment (task 18.3). Question texts are
 * NOT here (S7): the machine speaks in question ids and reason keys; the texts are the strings table.
 */
const SUMMARY = "summary";
const DONE = "done";
/** Owner input vocabulary: the correction verbs, as in "ubah jam" or "change hours". */
const CORRECTION = /^(?:ubah|change)(?:\s+(.+))?$/;
/** The questions every pack shares, in order (design S2: business profile, hours, assistant name). */
const COMMON_QUESTIONS = ["pack", "business.name", "business.timezone", "hours", "assistantName"] as const;
/** The common fields an owner may correct (the business type is fixed once chosen). */
const COMMON_FIELDS = COMMON_QUESTIONS.slice(1);
type Parsed = SetupParse;
const bad = (reasonKey: string): Parsed => ({ ok: false, reasonKey });
const good = (value: unknown): Parsed => ({ ok: true, value });
function parseField(field: SetupField, text: string): Parsed {
  switch (field.kind) {
    case "text":
      return parseText(text, 120, "setup.invalid.name");
    case "money":
      return parseMoney(text);
    case "minutes":
      return parseMinutes(text);
    case "count":
      return parseCount(text, 0, MAX_NUMBER, "setup.invalid.threshold");
    case "custom":
      return field.parse ? field.parse(text) : bad("setup.invalid.name");
  }
}
function parseAnswer(qid: string, text: string, src: PackSetupFragment | null): Parsed {
  switch (qid) {
    case "pack": {
      const id = normalize(text);
      return listSetupPackIds().includes(id) ? good(id) : bad("setup.invalid.pack");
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
  const field = fieldsOf(src).find((f) => f.id === qid);
  return field ? parseField(field, text) : bad("setup.invalid.name");
}
/** Every pack-declared field, in the order it is asked: the threshold, then the catalog item's fields. */
function fieldsOf(src: PackSetupFragment | null): SetupField[] {
  return src ? [...(src.threshold ? [src.threshold.field] : []), ...src.catalogFields] : [];
}
/** Labels an owner may type after "ubah"/"change" for a field, in both languages (strings `setup.label.<id>`, separated by "|"). */
function labelsOf(fieldId: string): string[] {
  const key = `setup.label.${fieldId}` as StringKey;
  return [STRINGS.en[key], STRINGS.id[key]].flatMap((v) => (v ? v.split("|").map(normalize) : []));
}
/** The field a correction phrase names, among the fields this pack's flow declares; null when none matches. */
function correctionTarget(src: PackSetupFragment | null, phrase: string): string | null {
  const ids = [...COMMON_FIELDS, ...fieldsOf(src).map((f) => f.id)];
  return ids.find((id) => labelsOf(id).includes(phrase)) ?? null;
}
const suffix = (fieldId: string) => fieldId.slice("catalog.".length);
function packSource(state: SetupState): PackSetupFragment | null {
  return getSetupFragment(state.answers.pack);
}
/** Ordered question ids for a registered pack (S2). Throws for a pack the flow does not describe. */
export function questionOrder(packId: string): string[] {
  const src = getSetupFragment(packId);
  if (!src) throw new Error(`no setup fragment for pack "${packId}"`);
  return [...COMMON_QUESTIONS, ...fieldsOf(src).map((f) => f.id)];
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
  // The business type is filled by code from the pack id, never asked.
  if (src) business.type = a.pack;
  if (a["business.timezone"] !== undefined) business.timezone = a["business.timezone"];
  if (Object.keys(business).length) draft.business = business;
  if (a.assistantName !== undefined) draft.assistantName = a.assistantName;
  if (a.pack !== undefined) draft.pack = a.pack;
  if (a.hours !== undefined) draft.hours = a.hours;
  if (src) {
    draft.catalog = { [src.catalogKey]: state.items.map((i) => src.entry(i)) };
    draft.thresholds = src.threshold && a[src.threshold.field.id] !== undefined ? { [src.threshold.key]: a[src.threshold.field.id] } : {};
    draft.templates = { ...src.templates };
  }
  return draft;
}
/** Which question to revisit for a validator problem path. */
export function questionForPath(src: PackSetupFragment | null, path: string): string {
  if (path === "business.name") return "business.name";
  if (path === "business.timezone") return "business.timezone";
  if (path === "assistantName") return "assistantName";
  if (path === "hours" || path.startsWith("hours[")) return "hours";
  if (src?.threshold && path === `thresholds.${src.threshold.key}`) return src.threshold.field.id;
  if (src && path.startsWith("catalog")) {
    const last = path.split(".").pop() ?? "";
    for (const f of src.catalogFields) if ((f.paths ?? [suffix(f.id)]).includes(last)) return f.id;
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
  // Right after the closing word the problems are reported while the state stays at the summary; the next message revisits the question.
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
    reopenItem(next, src, idx, p.questionId);
  } else if (!p.path.startsWith("catalog")) {
    next.returnTo = SUMMARY;
  }
  return { state: next, reply: { kind: "problems", fields: p.fields, questionId: p.questionId } };
}
/** Move item `idx` back into the answers, leaving `exceptId` unanswered. Mutates `state` (a private copy). */
function reopenItem(state: SetupState, src: PackSetupFragment, idx: number, exceptId: string): void {
  const item = state.items[idx];
  state.items.splice(idx, 1);
  for (const f of src.catalogFields) if (f.id !== exceptId) state.answers[f.id] = item[suffix(f.id)];
  delete state.answers[exceptId];
}
const question = (questionId: string): SetupReply => ({ kind: "question", questionId });
const answeredFields = (state: SetupState, src: PackSetupFragment) => src.catalogFields.filter((f) => state.answers[f.id] !== undefined);
/** After `qid` was answered in the normal flow: the next question id, or "item-complete". */
function nextAfter(state: SetupState, qid: string, src: PackSetupFragment): string {
  const order = questionOrder(String(state.answers.pack));
  const fields = src.catalogFields;
  if (!fields.some((f) => f.id === qid)) return order[order.indexOf(qid) + 1];
  const open = fields.find((f) => state.answers[f.id] === undefined);
  return open ? open.id : "item-complete";
}
function completeItem(state: SetupState, fields: readonly SetupField[]): SetupState {
  const answers = { ...state.answers };
  const item: Record<string, unknown> = {};
  for (const f of fields) {
    item[suffix(f.id)] = answers[f.id];
    delete answers[f.id];
  }
  return { ...state, answers, items: [...state.items, item] };
}
/**
 * "ubah <field>" for a field the pack declares (S3). A catalog field applies to the item being entered when
 * it has already been answered there; with no item in progress it applies to the most recent item.
 */
function correct(state: SetupState, src: PackSetupFragment | null, phrase: string): SetupStep {
  const invalid: SetupStep = { state, reply: { kind: "invalid", questionId: state.current, reasonKey: "setup.invalid.correction" } };
  const target = correctionTarget(src, phrase);
  if (!target) return invalid;
  const next: SetupState = { ...state, answers: { ...state.answers }, items: [...state.items], current: target };
  const returnTo = state.returnTo ?? (state.current === target ? undefined : state.current);
  if (src?.catalogFields.some((f) => f.id === target)) {
    if (answeredFields(state, src).length > 0) {
      // An item is in progress: only a field already answered in it, or the question being asked, can be changed.
      if (state.answers[target] === undefined && state.current !== target) return invalid;
    } else {
      if (state.items.length === 0) return invalid;
      reopenItem(next, src, state.items.length - 1, target);
    }
  }
  if (returnTo) next.returnTo = returnTo;
  else delete next.returnTo;
  return { state: next, reply: question(target) };
}
/** One pure step (S2-S5). */
export function step(state: SetupState, input: string): SetupStep {
  const text = typeof input === "string" ? input : "";
  const lower = normalize(text);
  if (state.current === DONE) return { state, reply: { kind: "summary", draft: assemble(state) } };
  const src = packSource(state);
  // Corrections ("ubah jam", "change hours") overwrite a stored answer (S3). Not before the business type is known.
  const c = CORRECTION.exec(lower);
  if (c && state.current !== "pack") return correct(state, src, c[1] ?? "");
  if (state.current === SUMMARY) {
    if (isApproval(text)) {
      // Approval is only ever honoured on a draft the validator accepts (S4, S5).
      return findProblems(state) ? revisit(state) : summaryStep(state, true);
    }
    return findProblems(state) ? revisit(state) : summaryStep(state, false);
  }
  const qid = state.current;
  if (src && qid === src.catalogFields[0].id && isFinishWord(text)) {
    if (state.items.length === 0) return { state, reply: { kind: "invalid", questionId: qid, reasonKey: "setup.invalid.needItem" } };
    return summaryStep(state, false);
  }
  const parsed = parseAnswer(qid, text, qid === "pack" ? null : src);
  if (!parsed.ok) return { state, reply: { kind: "invalid", questionId: qid, reasonKey: parsed.reasonKey } };
  let next: SetupState = { ...state, answers: { ...state.answers, [qid]: parsed.value } };
  const nextSrc = packSource(next);
  if (!nextSrc) return { state, reply: { kind: "invalid", questionId: qid, reasonKey: "setup.invalid.pack" } };
  if (state.returnTo) {
    const back = state.returnTo;
    delete next.returnTo;
    // A reopened catalog item whose last open field was just answered goes back into the list.
    if (answeredFields(next, nextSrc).length === nextSrc.catalogFields.length) next = completeItem(next, nextSrc.catalogFields);
    const open = nextSrc.catalogFields.find((f) => next.answers[f.id] === undefined && answeredFields(next, nextSrc).length > 0);
    if (open && back === SUMMARY) return { state: { ...next, current: open.id, returnTo: SUMMARY }, reply: question(open.id) };
    return back === SUMMARY ? summaryStep(next, false) : { state: { ...next, current: back }, reply: question(back) };
  }
  let to = nextAfter(next, qid, nextSrc);
  if (to === "item-complete") {
    next = completeItem(next, nextSrc.catalogFields);
    to = nextSrc.catalogFields[0].id;
  }
  return { state: { ...next, current: to }, reply: question(to) };
}
/** The reply that re-presents where a stored conversation stands (for resuming across sessions). Changes nothing. */
export function replyFor(state: SetupState): SetupReply {
  if (state.current === SUMMARY) return summaryStep(state, false).reply;
  if (state.current === DONE) return { kind: "summary", draft: assemble(state) };
  return question(state.current);
}
