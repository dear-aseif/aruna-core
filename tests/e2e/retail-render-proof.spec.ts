import { randomBytes, randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import { closeAllPools } from "../../src/server/db";
import { seedTenant, type SeedTenant } from "../../src/server/seed/loader";
import { deferTenantCleanup } from "../support/ledger";
// Render proof for task 12.2: Pixel 7 screenshots of the Retail Catalog (frame 9) and Stock (frame 10)
// screens, each in EN and ID, including an edit-form state, for one synthetic seeded Retail tenant.
// Also drives the owner stock edit through the UI and checks the low-stock flag appears.
// Opt-in so normal runs leave the repo clean:  npm run proof:render:retail
try {
  process.loadEnvFile(".env.local");
} catch {
  /* env may already be provided by the shell */
}
test.skip(!process.env.RENDER_PROOF, "set RENDER_PROOF=1 (npm run proof:render:retail) to regenerate docs/render-proof/12.2");
const OUT = "docs/render-proof/12.2";
const run = randomBytes(4).toString("hex");
const shop: SeedTenant = {
  key: "toko-seragam",
  tenantId: randomUUID(),
  playbookFile: "apps/toko-seragam-retail/playbook.json",
  inventoryFile: "apps/toko-seragam-retail/inventory.json",
  ownerEmail: `retail-proof-${run}@toko-seragam.example`,
  pack: "retail",
};
let password = "";
test.beforeAll(async () => {
  test.setTimeout(120_000);
  deferTenantCleanup([shop.tenantId]);
  password = (await seedTenant(shop)).credential!.password;
});
test.afterAll(async () => {
  await closeAllPools();
});
async function toId(page: Page) {
  const toggle = page.locator("header").getByTestId("language-toggle").getByRole("button", { name: "ID" });
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-pressed", "true");
}
test("catalog and stock screens on a phone, EN then ID, with edit forms", async ({ page }) => {
  await page.goto("/sign-in");
  await page.getByLabel("Email").fill(shop.ownerEmail);
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(/\/board$/, { timeout: 30_000 });
  // Catalog, EN: list, then a variant edit form
  await page.goto("/p/catalog");
  await expect(page.getByTestId("catalog-view")).toBeVisible();
  await expect(page.getByTestId("variant-row")).toHaveCount(15);
  await page.screenshot({ path: `${OUT}/catalog-en.png`, fullPage: true });
  await page.getByRole("button", { name: "Edit variant KSD-PTH-S" }).click();
  await expect(page.getByTestId("variant-edit-form")).toBeVisible();
  await page.screenshot({ path: `${OUT}/catalog-edit-en.png`, fullPage: true });
  await page.getByRole("button", { name: "Cancel" }).click();
  // Stock, EN: threshold read from the Playbook; an edit at the threshold shows the flag
  await page.goto("/p/stock");
  await expect(page.getByTestId("stock-threshold")).toHaveText("5");
  await expect(page.getByTestId("stock-low-count")).toHaveText("7");
  const row = page.locator('[data-testid="stock-row"][data-sku="KSD-PTH-M"]');
  await expect(row).toHaveAttribute("data-low", "false");
  await page.getByRole("button", { name: "Edit stock KSD-PTH-M" }).click();
  await expect(page.getByTestId("stock-edit-form")).toBeVisible();
  await page.screenshot({ path: `${OUT}/stock-edit-en.png`, fullPage: true });
  await page.getByLabel("New quantity").fill("5");
  await page.getByRole("button", { name: "Save" }).click();
  await expect(row).toHaveAttribute("data-low", "true");
  await expect(row.getByTestId("low-stock-flag")).toBeVisible();
  await expect(row.getByTestId("stock-saved")).toContainText("8 → 5");
  await expect(page.getByTestId("stock-low-count")).toHaveText("8");
  await page.screenshot({ path: `${OUT}/stock-en.png`, fullPage: true });
  // Indonesian
  await toId(page);
  await page.goto("/p/catalog");
  await expect(page.getByTestId("catalog-view")).toBeVisible();
  await page.screenshot({ path: `${OUT}/catalog-id.png`, fullPage: true });
  await page.getByRole("button", { name: "Ubah varian KSD-PTH-S" }).click();
  await expect(page.getByTestId("variant-edit-form")).toBeVisible();
  await page.screenshot({ path: `${OUT}/catalog-edit-id.png`, fullPage: true });
  await page.getByRole("button", { name: "Batal" }).click();
  await page.goto("/p/stock");
  await expect(page.getByTestId("stock-view")).toBeVisible();
  await page.screenshot({ path: `${OUT}/stock-id.png`, fullPage: true });
  await page.getByRole("button", { name: "Ubah stok CSMP-BRU-L" }).click();
  await expect(page.getByTestId("stock-edit-form")).toBeVisible();
  await page.screenshot({ path: `${OUT}/stock-edit-id.png`, fullPage: true });
});
