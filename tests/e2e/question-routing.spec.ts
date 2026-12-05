import { randomBytes, randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import { withTenant } from "../../src/server/dal";
import { closeAllPools } from "../../src/server/db";
import { BSP, BSP_DEFAULT_STOCK, seedQuestionShop, seedQuestionStudio, taskCountOf, commandCountOf, type BspSize, type QuestionTenant } from "../support/question-fixtures";
import { deferTenantCleanup } from "../support/ledger";
try {
  process.loadEnvFile(".env.local");
} catch {
  /* env may already be provided by the shell */
}
// Task 16.5 live acceptance (design §2.6 amendment #9), in the browser on a phone (Pixel 7), against the
// running app and the managed database. Synthetic tenants only: the Toko Seragam fixture adds the
// "Baju Seragam Putih LP" product (L = 27) to a copy of the seeded Playbook and inventory; the Denana
// fixture gets two bookings dated today in the Playbook timezone (Asia/Makassar, UTC+8, no DST).
// Commands go through the dev server's real gateway: the test asserts the task exists, not its model outcome.
test.describe.configure({ mode: "serial" });
test.setTimeout(180_000);
const run = randomBytes(4).toString("hex");
const TRIGGER = "cek stock baju seragam putih LP hari ini tinggal berapa bro?";
let shop: QuestionTenant;
let studio: QuestionTenant;
const MAKASSAR_OFFSET_MIN = 8 * 60;
const today = () => new Date(Date.now() + MAKASSAR_OFFSET_MIN * 60_000).toISOString().slice(0, 10);
const localInstant = (date: string, hh: number, mm: number) => new Date(Date.parse(`${date}T00:00:00Z`) + (hh * 60 + mm - MAKASSAR_OFFSET_MIN) * 60_000).toISOString();

test.beforeAll(async () => {
  test.setTimeout(300_000);
  shop = await seedQuestionShop({ tenantId: randomUUID(), run, label: "e2e-shop" });
  studio = await seedQuestionStudio({ tenantId: randomUUID(), run, label: "e2e-studio" });
  const date = today();
  await withTenant(studio.caller, async (tx) => {
    const treatment = (await tx.query<{ id: string }>("select id from treatments order by name limit 1"))[0];
    for (const [customer, from, to] of [["Contoh Pagi E2E", [9, 0], [10, 0]], ["Contoh Sore E2E", [15, 30], [16, 30]]] as const) {
      await tx.insert("bookings", { customer_name: customer, treatment_id: treatment.id, starts_at: localInstant(date, from[0], from[1]), ends_at: localInstant(date, to[0], to[1]), status: "confirmed" });
    }
  });
});
test.afterAll(async () => {
  deferTenantCleanup([shop?.id, studio?.id].filter(Boolean) as string[]);
  await closeAllPools();
});

async function signIn(page: Page, t: QuestionTenant) {
  await page.goto("/sign-in");
  await page.getByLabel("Email").fill(t.email);
  await page.getByLabel("Password").fill(t.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(/\/board$/);
}
/** Send one message in the open thread and wait until the thread shows `expected` messages. */
async function send(page: Page, body: string, expected: number) {
  await page.getByLabel("Write a message").fill(body);
  await page.getByRole("button", { name: "Send" }).click();
  await expect(page.getByTestId("chat-message")).toHaveCount(expected, { timeout: 120_000 });
  return page.getByTestId("chat-message");
}
const qty = (n: number) => new RegExp(`(?<![\\d.])${n}(?![\\d])`);
const size = (s: string) => new RegExp(`(?<![A-Za-z0-9])${s}(?![A-Za-z0-9])`);

test("Toko Seragam: the trigger sentence gets a per-size answer (L = 27) in the Maestro thread and creates no task", async ({ page }) => {
  await signIn(page, shop);
  await page.goto("/chat");
  const tasks = await taskCountOf(shop.caller);
  const commands = await commandCountOf(shop.caller);
  const messages = await send(page, TRIGGER, 2);
  await expect(messages.nth(0)).toContainText(TRIGGER);
  await expect(messages.nth(1).getByTestId("chat-sender")).toHaveText("Aruna");
  const reply = (await messages.nth(1).locator("p").nth(1).innerText()).split("\n");
  for (const s of Object.keys(BSP.skus) as BspSize[]) {
    const line = reply.filter((l) => (l.includes(BSP.skus[s]) || l.toLowerCase().includes(BSP.name.toLowerCase())) && size(s).test(l));
    expect(line, `one line for size ${s}`).toHaveLength(1);
    expect(line[0]).toMatch(qty(BSP_DEFAULT_STOCK[s]));
  }
  await expect(messages.nth(0).getByRole("link", { name: "Open task" })).toHaveCount(0);
  await expect(page.getByTestId("chat-notice")).toHaveCount(0);
  expect(await taskCountOf(shop.caller)).toBe(tasks);
  expect(await commandCountOf(shop.caller)).toBe(commands);
});

test("Toko Seragam: the trigger sentence in the Stock specialist thread is answered there too, no task", async ({ page }) => {
  await signIn(page, shop);
  await page.goto("/chat");
  await page.getByTestId("thread-tabs").getByRole("link", { name: "Stock" }).click();
  await expect(page.getByTestId("thread-tabs").getByRole("link", { name: "Stock" })).toHaveAttribute("aria-current", "page");
  const tasks = await taskCountOf(shop.caller);
  const messages = await send(page, TRIGGER, 2);
  await expect(messages.nth(1).getByTestId("chat-sender")).toHaveText("Stock");
  await expect(messages.nth(1)).toContainText(/27/);
  expect(await taskCountOf(shop.caller)).toBe(tasks);
});

test("Toko Seragam: an out-of-intent question in the Maestro thread gets the clarification and no task", async ({ page }) => {
  await signIn(page, shop);
  await page.goto("/chat");
  const before = await page.getByTestId("chat-message").count();
  const tasks = await taskCountOf(shop.caller);
  const commands = await commandCountOf(shop.caller);
  const messages = await send(page, "Kapan matahari terbit di Bima?", before + 2);
  await expect(messages.nth(before + 1)).toContainText("I did not understand that question, so I will not guess.");
  await expect(messages.nth(before).getByRole("link", { name: "Open task" })).toHaveCount(0);
  expect(await taskCountOf(shop.caller)).toBe(tasks);
  expect(await commandCountOf(shop.caller)).toBe(commands);
});

test("Toko Seragam: a real command still becomes a task, linked from the owner message", async ({ page }) => {
  await signIn(page, shop);
  await page.goto("/chat");
  const before = await page.getByTestId("chat-message").count();
  const tasks = await taskCountOf(shop.caller);
  const commands = await commandCountOf(shop.caller);
  await page.getByLabel("Write a message").fill("Tolong rapikan catatan minggu ini");
  await page.getByRole("button", { name: "Send" }).click();
  // the composer reports the command outcome (task created, or created and failed if the model is unavailable)
  await expect(page.getByTestId("chat-notice")).toContainText(/A task was created\.|its task failed/, { timeout: 150_000 });
  const owner = page.getByTestId("chat-message").filter({ hasText: "Tolong rapikan catatan minggu ini" });
  await expect(owner.getByRole("link", { name: "Open task" })).toHaveAttribute("href", /^\/board\/[0-9a-f-]{36}$/, { timeout: 30_000 });
  expect(await page.getByTestId("chat-message").count()).toBeGreaterThan(before);
  expect(await taskCountOf(shop.caller)).toBe(tasks + 1);
  expect(await commandCountOf(shop.caller)).toBe(commands + 1);
});

test("Denana: 'booking hari ini apa saja' lists today's bookings in the Maestro thread and creates no task", async ({ page }) => {
  await signIn(page, studio);
  await page.goto("/chat");
  const tasks = await taskCountOf(studio.caller);
  const commands = await commandCountOf(studio.caller);
  const messages = await send(page, "booking hari ini apa saja", 2);
  const reply = messages.nth(1);
  await expect(reply.getByTestId("chat-sender")).toHaveText("Aruna");
  const text = await reply.innerText();
  const line = (name: string) => text.split("\n").find((l) => l.includes(name));
  expect(line("Contoh Pagi E2E")).toMatch(/09[:.]00/);
  expect(line("Contoh Sore E2E")).toMatch(/15[:.]30/);
  expect(text.indexOf("Contoh Pagi E2E")).toBeLessThan(text.indexOf("Contoh Sore E2E"));
  expect(await taskCountOf(studio.caller)).toBe(tasks);
  expect(await commandCountOf(studio.caller)).toBe(commands);
});
