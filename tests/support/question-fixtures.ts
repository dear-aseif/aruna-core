import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { signInWithPassword } from "@/server/auth";
import { withTenant, type Caller } from "@/server/dal";
import { seedTenant } from "@/server/seed/loader";
import { loadChat, sendChatMessage, type GatewayFactory } from "@/server/chat";
import { trackTenant } from "./ledger";

/**
 * Fixtures for the 16.2 question tests (design §2.6 amendment #9). Synthetic data only.
 *
 * The seeded Toko Seragam catalog has no long-sleeve white "baju" product, so the shop fixture adds one
 * ("Baju Seragam Putih LP", four sizes, size L = 27 by default) to a copy of the real Playbook and
 * inventory, written to a temp folder and loaded through the real seed loader (catalog loader, stock
 * service, Playbook activation). Prices are Playbook facts, so the product is in the Playbook too.
 */
export const BSP = {
  name: "Baju Seragam Putih LP",
  skus: { S: "BSP-LP-S", M: "BSP-LP-M", L: "BSP-LP-L", XL: "BSP-LP-XL" },
  prices: { S: 90000, M: 95000, L: 100000, XL: 105000 },
} as const;
export type BspSize = keyof typeof BSP.skus;
export const BSP_DEFAULT_STOCK: Record<BspSize, number> = { S: 12, M: 8, L: 27, XL: 3 };

export interface QuestionTenant {
  id: string;
  token: string;
  caller: Caller;
  /** The owner's synthetic sign-in, for browser tests (task 16.5). Never written to a file. */
  email: string;
  password: string;
}

const sys = (tenantId: string, run: string): Caller => ({ tenantId, actor: "system", actorId: `question-fixture-${run}` });
const owner = (tenantId: string, run: string): Caller => ({ tenantId, actor: "owner", actorId: `question-reader-${run}` });

/** A Retail tenant with the seeded catalog and inventory plus the BSP product at the given stock. */
export async function seedQuestionShop(input: { tenantId: string; run: string; label: string; bspStock?: Partial<Record<BspSize, number>> }): Promise<QuestionTenant> {
  trackTenant(input.tenantId);
  const stock = { ...BSP_DEFAULT_STOCK, ...input.bspStock };
  const playbook = JSON.parse(readFileSync("apps/toko-seragam-retail/playbook.json", "utf8"));
  playbook.catalog.products.push({
    name: BSP.name,
    variants: (Object.keys(BSP.skus) as BspSize[]).map((size) => ({ sku: BSP.skus[size], size, colour: "Putih", price: BSP.prices[size] })),
  });
  const inventory = JSON.parse(readFileSync("apps/toko-seragam-retail/inventory.json", "utf8"));
  for (const size of Object.keys(BSP.skus) as BspSize[]) inventory.stock[BSP.skus[size]] = stock[size];
  const root = mkdtempSync(path.join(tmpdir(), `aruna-q-${input.label}-`));
  mkdirSync(root, { recursive: true });
  writeFileSync(path.join(root, "playbook.json"), JSON.stringify(playbook));
  writeFileSync(path.join(root, "inventory.json"), JSON.stringify(inventory));
  const email = `q-${input.label}-${input.run}@toko-seragam.example`;
  const seeded = await seedTenant(
    { key: "toko-seragam", tenantId: input.tenantId, playbookFile: "playbook.json", inventoryFile: "inventory.json", ownerEmail: email, pack: "retail" },
    { root },
  );
  const token = (await signInWithPassword(email, seeded.credential!.password))!.sessionToken;
  return { id: input.tenantId, token, caller: owner(input.tenantId, input.run), email, password: seeded.credential!.password };
}

/** A Services tenant (Denana Playbook, treatments loaded). */
export async function seedQuestionStudio(input: { tenantId: string; run: string; label: string }): Promise<QuestionTenant> {
  trackTenant(input.tenantId);
  const email = `q-${input.label}-${input.run}@denana.example`;
  const seeded = await seedTenant({
    key: "denana",
    tenantId: input.tenantId,
    playbookFile: "apps/denana-services/playbook.json",
    ownerEmail: email,
    pack: "services",
    slug: `q-${input.label}-${input.run}`,
  });
  const token = (await signInWithPassword(email, seeded.credential!.password))!.sessionToken;
  return { id: input.tenantId, token, caller: owner(input.tenantId, input.run), email, password: seeded.credential!.password };
}

export const systemCaller = sys;

/** The id of the tenant's thread for an agent ("maestro", "stock", "booking"). */
export async function threadIdFor(token: string, agent: string): Promise<string> {
  const chat = await loadChat(token);
  const t = chat.threads.find((x) => x.agent === agent);
  if (!t) throw new Error(`no thread for agent ${agent}`);
  return t.id;
}

/** Send one owner message in the tenant's thread for `agent`, then read that thread back. */
export async function ask(t: QuestionTenant, agent: string, body: string, gatewayFor: GatewayFactory) {
  const threadId = await threadIdFor(t.token, agent);
  const result = await sendChatMessage(t.token, { threadId, body }, gatewayFor);
  const messages = (await loadChat(t.token, threadId)).messages;
  return { result, threadId, messages, asked: messages.at(-2)!, reply: messages.at(-1)! };
}

export const taskCountOf = (caller: Caller) => withTenant(caller, async (tx) => Number((await tx.maybeOne<{ n: string }>("select count(*) n from tasks"))!.n));
export const commandCountOf = (caller: Caller) =>
  withTenant(caller, async (tx) => Number((await tx.maybeOne<{ n: string }>("select count(*) n from audit_log where type = 'command.received'"))!.n));
