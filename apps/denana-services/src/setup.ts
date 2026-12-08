import type { PackSetupFragment } from "@/server/packs/registry";
/**
 * Services Pack setup fragment (design amendment #32, S2, S7; task 18.3). The catalog item is a treatment:
 * name, price, duration. Question and label texts are the `setup.q.<id>` / `setup.label.<id>` strings.
 * The booking confirmation template is filled by code and never asked.
 */
export const servicesSetup: PackSetupFragment = {
  catalogKey: "treatments",
  catalogFields: [
    { id: "catalog.name", kind: "text" },
    { id: "catalog.price", kind: "money" },
    { id: "catalog.durationMinutes", kind: "minutes" },
  ],
  entry: (i) => ({ name: i.name, price: i.price, durationMinutes: i.durationMinutes }),
  templates: {
    bookingConfirmation: "Halo {customer}, booking {treatment} pada {slot} sudah dikonfirmasi. Terima kasih.",
  },
};
