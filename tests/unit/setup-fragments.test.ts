import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { STRINGS, type StringKey } from "@/i18n/strings";
import { getSetupFragment, listPackIds, listSetupPackIds } from "@/server/packs";
import { validatePlaybook } from "@/server/playbook";
import { assembleDraft, newSetupState, setupQuestionOrder, setupStep, type SetupState } from "@/server/setup";
import { servicesPack } from "../../apps/denana-services/src/pack";
import { retailPack } from "../../apps/toko-seragam-retail/src/pack";
// Task 18.3: the pack setup fragments (design amendment #32 S7), the generalised "ubah <field>" corrections,
// and the flexible answers at flow level. Pure (no database, no model). Synthetic data only.
const SERVICES_PROFILE = ["services", "Studio Contoh", "Asia/Makassar", "senin-sabtu 09:00-17:00", "Sari"];
const RETAIL_PROFILE = ["retail", "Toko Contoh", "Asia/Makassar", "senin-sabtu 08:00-16:00", "Aruna", "5"];
function drive(answers: readonly string[], from: SetupState = newSetupState()) {
  let state = from;
  const replies = [];
  for (const a of answers) {
    const s = setupStep(state, a);
    state = s.state;
    replies.push(s.reply);
  }
  return { state, replies };
}
const key = (prefix: string, id: string) => `${prefix}.${id}` as StringKey;
const fieldIds = (pack: string) => setupQuestionOrder(pack).filter((q) => q !== "pack");
describe("setup fragments on pack registration (S7)", () => {
  it("both packs carry a fragment; the pack definitions' other fields are unchanged", () => {
    expect(listSetupPackIds()).toEqual(["retail", "services"]);
    expect(listPackIds()).toEqual(["retail", "services"]);
    expect(servicesPack.setup).toBeUndefined();
    expect(retailPack.setup).toBeUndefined();
    expect(getSetupFragment("services")?.catalogKey).toBe("treatments");
    expect(getSetupFragment("retail")?.catalogKey).toBe("products");
    expect(getSetupFragment("mining")).toBeNull();
  });
  it("catalog item schema: Services name, price, duration; Retail name, variant/SKU, price", () => {
    expect(getSetupFragment("services")!.catalogFields.map((f) => f.id)).toEqual(["catalog.name", "catalog.price", "catalog.durationMinutes"]);
    expect(getSetupFragment("retail")!.catalogFields.map((f) => f.id)).toEqual(["catalog.name", "catalog.variant", "catalog.price"]);
    expect(getSetupFragment("retail")!.threshold?.field.id).toBe("thresholds.lowStock");
    expect(getSetupFragment("services")!.threshold).toBeUndefined();
  });
  it("the old question source is gone", () => {
    expect(existsSync("src/server/setup/questions.ts")).toBe(false);
  });
  it.each(["services", "retail"])("%s: every asked field has a question and correction labels, in EN and ID", (pack) => {
    for (const id of ["pack", ...fieldIds(pack)]) {
      for (const lang of ["en", "id"] as const) {
        expect(STRINGS[lang][key("setup.q", id)], `${lang} setup.q.${id}`).toMatch(/\S/);
        if (id !== "pack") expect(STRINGS[lang][key("setup.label", id)], `${lang} setup.label.${id}`).toMatch(/\S/);
      }
    }
  });
  it.each(["services", "retail"])("%s: no correction label names two fields", (pack) => {
    const seen = new Map<string, string>();
    for (const id of fieldIds(pack)) {
      for (const lang of ["en", "id"] as const) {
        for (const label of STRINGS[lang][key("setup.label", id)].split("|")) {
          const l = label.trim().toLowerCase();
          expect(seen.get(l) ?? id, `label "${l}"`).toBe(id);
          seen.set(l, id);
        }
      }
    }
  });
  it("business.type is filled by code from the pack id; templates are filled by code and never asked", () => {
    for (const [pack, profile, tpl] of [
      ["services", SERVICES_PROFILE, "bookingConfirmation"],
      ["retail", RETAIL_PROFILE, "supplierFollowUp"],
    ] as const) {
      expect(setupQuestionOrder(pack).join(" ")).not.toMatch(/type|template|bookingConfirmation|supplierFollowUp/i);
      const { state } = drive(profile);
      const draft = assembleDraft(state) as { business: { type: string }; templates: Record<string, string> };
      expect(draft.business.type).toBe(pack);
      expect(Object.keys(draft.templates)).toEqual([tpl]);
    }
  });
});
describe("corrections work for every declared field, in ID and EN (S3, scope A)", () => {
  // [pack, profile answers, field id, a label in each language, a valid new answer]
  const COMMON: [string, string, string, string][] = [
    ["business.name", "ubah nama", "change business name", "Studio Baru"],
    ["business.timezone", "ubah zona waktu", "change time zone", "Asia/Jakarta"],
    ["hours", "ubah jam", "change hours", "selasa-kamis 10-2"],
    ["assistantName", "ubah asisten", "change assistant", "Dewi"],
  ];
  it.each(COMMON.flatMap(([id, idPhrase, enPhrase, answer]) => [[id, idPhrase, answer], [id, enPhrase, answer]]))("Services %s via '%s'", (id, phrase, answer) => {
    const { state } = drive([...SERVICES_PROFILE, "Facial Dasar"]);
    expect(state.current).toBe("catalog.price");
    const ask = setupStep(state, phrase);
    expect(ask.reply).toEqual({ kind: "question", questionId: id });
    const done = setupStep(ask.state, answer);
    expect(done.reply).toEqual({ kind: "question", questionId: "catalog.price" }); // back where the owner was
    expect(done.state.answers[id]).not.toEqual(state.answers[id]);
  });
  it.each([["ubah stok"], ["change stock"], ["Ubah Batas Stok"], ["  change   low stock "]])("Retail threshold via '%s'", (phrase) => {
    const { state } = drive([...RETAIL_PROFILE, "Kemeja Putih"]);
    const ask = setupStep(state, phrase);
    expect(ask.reply).toEqual({ kind: "question", questionId: "thresholds.lowStock" });
    const done = setupStep(ask.state, "9");
    expect(done.reply).toEqual({ kind: "question", questionId: "catalog.variant" });
    expect(done.state.answers["thresholds.lowStock"]).toBe(9);
  });
  it("a Services-only flow refuses the Retail threshold label (pack-blind: only declared fields)", () => {
    const { state } = drive([...SERVICES_PROFILE, "Facial Dasar"]);
    expect(setupStep(state, "ubah stok").reply).toMatchObject({ kind: "invalid", reasonKey: "setup.invalid.correction" });
  });
  it.each([["ubah harga"], ["change price"]])("Services: '%s' changes the price of the item being entered", (phrase) => {
    const { state } = drive([...SERVICES_PROFILE, "Facial Dasar", "150000"]);
    const ask = setupStep(state, phrase);
    expect(ask.reply).toEqual({ kind: "question", questionId: "catalog.price" });
    const done = setupStep(ask.state, "175rb");
    expect(done.reply).toEqual({ kind: "question", questionId: "catalog.durationMinutes" });
    expect(done.state.answers["catalog.price"]).toBe(175000);
  });
  it.each([["ubah nama item"], ["change item name"], ["ubah nama layanan"]])("Services: '%s' changes the name of the item being entered", (phrase) => {
    const { state } = drive([...SERVICES_PROFILE, "Facial Dasr", "150000"]);
    const done = setupStep(setupStep(state, phrase).state, "Facial Dasar");
    expect(done.reply).toEqual({ kind: "question", questionId: "catalog.durationMinutes" });
    expect(done.state.answers["catalog.name"]).toBe("Facial Dasar");
  });
  it("a field not yet answered in the item being entered cannot be corrected: the current question is repeated", () => {
    const { state } = drive([...SERVICES_PROFILE, "Facial Dasar"]);
    const s = setupStep(state, "ubah durasi");
    expect(s.reply).toMatchObject({ kind: "invalid", questionId: "catalog.price", reasonKey: "setup.invalid.correction" });
    expect(s.state).toEqual(state);
  });
  it.each([["ubah durasi"], ["change duration"]])("Services: with no item in progress '%s' changes the most recent item", (phrase) => {
    const { state } = drive([...SERVICES_PROFILE, "Facial Dasar", "150000", "60"]);
    expect(state.current).toBe("catalog.name");
    const ask = setupStep(state, phrase);
    expect(ask.reply).toEqual({ kind: "question", questionId: "catalog.durationMinutes" });
    const done = setupStep(ask.state, "1 jam 30");
    expect(done.reply).toMatchObject({ kind: "invalid" }); // outside the clear set: asked again
    const ok = setupStep(done.state, "90");
    expect(ok.reply).toEqual({ kind: "question", questionId: "catalog.name" });
    expect(ok.state.items).toEqual([{ name: "Facial Dasar", price: 150000, durationMinutes: 90 }]);
    expect(ok.state.answers["catalog.price"]).toBeUndefined(); // nothing left over for the next item
  });
  it("Retail: the variant and the price are corrected the same way, also from the summary", () => {
    const { state } = drive([...RETAIL_PROFILE, "Kemeja Putih", "KP-S, S, Putih", "65000", "cukup"]);
    expect(state.current).toBe("summary");
    const ask = setupStep(state, "ubah ukuran");
    expect(ask.reply).toEqual({ kind: "question", questionId: "catalog.variant" });
    const done = setupStep(ask.state, "KP-M, M, Putih");
    expect(done.reply.kind).toBe("summary");
    const r = validatePlaybook(assembleDraft(done.state));
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.playbook.catalog).toMatchObject({ products: [{ name: "Kemeja Putih", variants: [{ sku: "KP-M", size: "M", colour: "Putih", price: 65000 }] }] });
    const price = setupStep(setupStep(done.state, "change price").state, "70rb");
    expect(price.reply.kind).toBe("summary");
    expect(price.state.items).toHaveLength(1);
  });
  it("an unknown label is refused with a hint and nothing changes", () => {
    const { state } = drive(SERVICES_PROFILE);
    for (const phrase of ["ubah", "ubah sesuatu", "change the weather", "ubah ukuran"]) {
      const s = setupStep(state, phrase);
      expect(s.reply).toMatchObject({ kind: "invalid", questionId: "catalog.name", reasonKey: "setup.invalid.correction" });
      expect(s.state).toEqual(state);
    }
  });
});
describe("tolerant answers at flow level (scope C)", () => {
  it("Services end to end with the ways an owner types", () => {
    const { state, replies } = drive([...SERVICES_PROFILE.slice(0, 3), "senin s/d sabtu 9-5", "Sari", "Facial Dasar", "Rp150.000", "1 jam", "Totok", "100rb", "45 menit", "cukup"]);
    expect(replies[replies.length - 1].kind).toBe("summary");
    const r = validatePlaybook(assembleDraft(state));
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.playbook.hours[0]).toEqual({ day: "mon", open: "09:00", close: "17:00" });
      expect(r.playbook.catalog).toMatchObject({ treatments: [{ price: 150000, durationMinutes: 60 }, { price: 100000, durationMinutes: 45 }] });
    }
  });
  it.each(["selesai", "cukup", "sudah", "done", " SELESAI "])("'%s' closes the catalog", (word) => {
    const { replies } = drive([...SERVICES_PROFILE, "Facial Dasar", "150000", "60", word]);
    expect(replies[replies.length - 1].kind).toBe("summary");
  });
  it("an answer outside the clear set repeats the question and changes nothing", () => {
    const { state } = drive([...SERVICES_PROFILE, "Facial Dasar"]);
    for (const bad of ["seratus", "mungkin", "Rp"]) {
      const s = setupStep(state, bad);
      expect(s.reply).toMatchObject({ kind: "invalid", questionId: "catalog.price" });
      expect(s.state).toEqual(state);
    }
    const h = drive(SERVICES_PROFILE.slice(0, 3)).state;
    for (const bad of ["9-5", "senin-sabtu", "setiap hari 9-5"]) expect(setupStep(h, bad).reply).toMatchObject({ kind: "invalid", questionId: "hours" });
  });
  it("'ok deh' does not approve; 'yes' does", () => {
    const { state } = drive([...SERVICES_PROFILE, "Facial Dasar", "150000", "60", "selesai"]);
    expect(setupStep(state, "ok deh").approved).toBeUndefined();
    expect(setupStep(state, "yes").approved).toBe(true);
  });
  it("activation message tells the owner, in EN and ID, to sign in again", () => {
    expect(STRINGS.en["setup.activated.body"]).toMatch(/sign in again/i);
    expect(STRINGS.id["setup.activated.body"]).toMatch(/masuk lagi/i);
  });
});
