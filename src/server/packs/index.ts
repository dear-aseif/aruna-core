import { listExportEntities, registerExportEntity } from "../exports/registry";
import { retailExportEntities, retailPack } from "../../../apps/toko-seragam-retail/src/pack";
import { getPack, registerPack } from "./registry";
import { servicesPack } from "./services/fragment";

// The single composition point where the built-in packs register. Idempotent.
for (const def of [retailPack, servicesPack]) {
  if (!getPack(def.id)) registerPack(def);
}
// A pack's tables join the owner data export (design §2.9, task 10.3). The export covers every
// registered entity whichever pack is active, so this registers once at load.
for (const e of retailExportEntities) {
  if (!listExportEntities().some((x) => x.name === e.name)) registerExportEntity(e);
}

export { getPack, listPackIds, registerPack, type PackDefinition, type PackScreen, type PackSchemaFragment } from "./registry";
