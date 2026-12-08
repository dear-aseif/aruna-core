import { listExportEntities, registerExportEntity } from "../exports/registry";
import { retailExportEntities, retailPack } from "../../../apps/toko-seragam-retail/src/pack";
import { servicesExportEntities, servicesPack } from "../../../apps/denana-services/src/pack";
import { registerBookingSpecialist } from "../../../apps/denana-services/src/booking-agent";
import { registerBookingApproval } from "../../../apps/denana-services/src/booking-approval";
import { registerServicesBriefingSection } from "../../../apps/denana-services/src/briefing-section";
import { registerBookingDraft } from "../../../apps/denana-services/src/booking-draft";
import { lowStockStep } from "../../../apps/toko-seragam-retail/src/stock-routine";
import { registerRetailBriefingSection } from "../../../apps/toko-seragam-retail/src/briefing-section";
import { registerRetailFollowUp } from "../../../apps/toko-seragam-retail/src/followup";
import { registerRetailQuestionIntents } from "../../../apps/toko-seragam-retail/src/questions";
import { registerServicesQuestionIntents } from "../../../apps/denana-services/src/questions";
import { registerRoutineStep, stepsForPack } from "../routines/registry";
import { retailSetup } from "../../../apps/toko-seragam-retail/src/setup";
import { servicesSetup } from "../../../apps/denana-services/src/setup";
import { getPack, registerPack } from "./registry";

// The single composition point where the built-in packs register. Idempotent.
// Each pack's setup fragment (task 18.3) joins its registration here; the pack definitions themselves are unchanged.
for (const def of [{ ...retailPack, setup: retailSetup }, { ...servicesPack, setup: servicesSetup }]) {
  if (!getPack(def.id)) registerPack(def);
}
// A pack's tables join the owner data export (design §2.9, task 10.3). The export covers every
// registered entity whichever pack is active, so this registers once at load.
for (const e of [...retailExportEntities, ...servicesExportEntities]) {
  if (!listExportEntities().some((x) => x.name === e.name)) registerExportEntity(e);
}
// A pack's routine steps run inside the shared routine (task 10.1 engine, task 12.3).
if (!stepsForPack(lowStockStep.pack).some((s) => s.id === lowStockStep.id)) registerRoutineStep(lowStockStep);

// The Retail supplier follow-up flow (task 12.4): Checker rules, approval handler, Stock specialist and executor.
registerRetailFollowUp();
// The Services Booking specialist identity (task 13.1); its executor, flows and briefing section joined in 13.2-13.5.
registerBookingSpecialist();
// The Booking confirmation draft: gated action type, Checker rules (incl. the overlap rule) and executor (task 13.3).
registerBookingDraft();

// The Booking approval outcomes: confirm / reject create the booking row inside the approval transaction (task 13.4).
registerBookingApproval();
// The Retail briefing section (task 12.6): current stock flags, for Retail tenants only.
registerRetailBriefingSection();
// The Services briefing section (task 13.5): today's confirmed bookings and open booking requests, for Services tenants only.
registerServicesBriefingSection();
// Pack question intents (task 16.3 registry; 16.4 intents): Retail stock and price questions, Services bookings today.
registerRetailQuestionIntents();
registerServicesQuestionIntents();
export { getPack, getSetupFragment, listPackIds, listSetupPackIds, registerPack, type PackDefinition, type PackScreen, type PackSchemaFragment, type PackSetupFragment, type SetupField, type SetupParse } from "./registry";
