import { randomBytes, randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import { closeAllPools } from "../../src/server/db";
import { seedTenant, type SeedTenant } from "../../src/server/seed/loader";
import { deferTenantCleanup } from "../support/ledger";
// Render proof for task 13.2: Pixel 7 screenshots of the Services Bookings screen (frame 11, with the
// "simulate request" form state) and the public intake page, each in EN and ID, for one synthetic seeded
// Services tenant. Also drives the simulate form and the public form through the browser.
// Opt-in so normal runs leave the repo clean:  npm run proof:render:services
try {
  process.loadEnvFile(".env.local");
} catch {
  /* env may already be provided by the shell */
}
test.skip(!process.env.RENDER_PROOF, "set RENDER_PROOF=1 (npm run proof:render:services) to regenerate docs/render-proof/13.2");
const OUT = "docs/render-proof/13.2";
const run = randomBytes(4).toString("hex");
const slug = `proof-${run}`;
const studio: SeedTenant = {
  key: "denana",
  tenantId: randomUUID(),
  playbookFile: "apps/denana-services/playbook.json",
  ownerEmail: `services-proof-${run}@denana.example`,
  pack: "services",
  slug,
};
let password = "";
test.beforeAll(async () => {
  test.setTimeout(120_000);
  deferTenantCleanup([studio.tenantId]);
  password = (await seedTenant(studio)).credential!.password;
});
test.afterAll(async () => {
  await closeAllPools();
});
async function toId(page: Page) {
  const toggle = page.locator("header").getByTestId("language-toggle").getByRole("button", { name: "ID" });
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-pressed", "true");
}
test("bookings screen and public intake page on a phone, EN then ID, with the simulate form", async ({ page }) => {
  await page.goto("/sign-in");
  await page.getByLabel("Email").fill(studio.ownerEmail);
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(/\/board$/, { timeout: 30_000 });
  // Bookings, EN: empty lists, then the simulate form, then a simulated request in the pending list
  await page.goto("/p/bookings");
  await expect(page.getByTestId("bookings-view")).toBeVisible();
  await expect(page.getByTestId("bookings-today-empty")).toBeVisible();
  await expect(page.getByTestId("bookings-pending-empty")).toBeVisible();
  await page.screenshot({ path: `${OUT}/bookings-en.png`, fullPage: true });
  await page.getByTestId("simulate-open").click();
  await expect(page.getByTestId("simulate-form")).toBeVisible();
  await page.screenshot({ path: `${OUT}/bookings-simulate-en.png`, fullPage: true });
  await page.getByLabel("Your name").fill("Contoh Pelanggan");
  await page.getByLabel("Treatment").selectOption("Facial Dasar");
  await page.getByLabel("Preferred date and time").fill("2031-03-04T10:30");
  await page.getByLabel("Note (optional)").fill("Kulit sensitif");
  await page.getByRole("button", { name: "Create request" }).click();
  await expect(page.getByTestId("simulate-sent")).toBeVisible();
  await expect(page.getByTestId("pending-request")).toHaveCount(1);
  await page.screenshot({ path: `${OUT}/bookings-simulated-en.png`, fullPage: true });
  // Public intake, EN (no sign-in needed; the same browser is fine, the page reads nothing from the session)
  await page.goto(`/intake/${slug}`);
  await expect(page.getByTestId("intake-page")).toBeVisible();
  await expect(page.getByTestId("intake-treatment")).toHaveCount(5);
  await page.screenshot({ path: `${OUT}/intake-en.png`, fullPage: true });
  await page.getByLabel("Your name").fill("Contoh Pengunjung");
  await page.getByLabel("Treatment").selectOption("Facial Jerawat");
  await page.getByLabel("Preferred date and time").fill("2031-03-05T13:00");
  await page.getByRole("button", { name: "Send request" }).click();
  await expect(page.getByTestId("intake-sent")).toBeVisible();
  await page.screenshot({ path: `${OUT}/intake-sent-en.png`, fullPage: true });
  // Indonesian: the public page follows the tenant's language setting
  await page.goto("/p/bookings");
  await toId(page);
  await page.goto("/p/bookings");
  await expect(page.getByTestId("pending-request")).toHaveCount(2);
  await page.screenshot({ path: `${OUT}/bookings-id.png`, fullPage: true });
  await page.getByTestId("simulate-open").click();
  await expect(page.getByTestId("simulate-form")).toBeVisible();
  await page.screenshot({ path: `${OUT}/bookings-simulate-id.png`, fullPage: true });
  await page.goto(`/intake/${slug}`);
  await expect(page.getByRole("heading", { name: "Minta reservasi" })).toBeVisible();
  await page.screenshot({ path: `${OUT}/intake-id.png`, fullPage: true });
  await page.getByLabel("Nama Anda").fill("Contoh Pengunjung");
  await page.getByLabel("Perawatan").selectOption("Facial Dasar");
  await page.getByLabel("Tanggal dan jam yang diinginkan").fill("2031-03-06T09:30");
  await page.getByRole("button", { name: "Kirim permintaan" }).click();
  await expect(page.getByTestId("intake-sent")).toBeVisible();
  await page.screenshot({ path: `${OUT}/intake-sent-id.png`, fullPage: true });
});
test("an unknown slug is a plain 404 page", async ({ page }) => {
  const res = await page.goto(`/intake/nope-${run}`);
  expect(res?.status()).toBe(404);
});
