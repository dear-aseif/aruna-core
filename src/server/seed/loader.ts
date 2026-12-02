import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { withTenant, type Caller } from "../dal";
import { hashPassword } from "../auth/password";
import { activatePlaybook, validatePlaybook } from "../playbook";
import { loadRetailCatalog, type CatalogLoadResult } from "../../../apps/toko-seragam-retail/src/catalog-loader";
import { loadPurchasing, parsePurchasing, type PurchasingLoadResult } from "../../../apps/toko-seragam-retail/src/purchasing-loader";
import { loadInitialStock, parseInventory, type InventoryLoadResult } from "../../../apps/toko-seragam-retail/src/inventory-loader";
import { loadTreatments, type TreatmentsLoadResult } from "../../../apps/denana-services/src/treatments-loader";
import type { ServicesCatalog } from "../../../apps/denana-services/src/pack";
import type { RetailCatalog } from "../../../apps/toko-seragam-retail/src/pack";
import { parseHistorySpec, seedHistory, type HistoryResult } from "./history";

/**
 * Seed loader (task 2.5). Creates or converges the two proof tenants from the Playbook files named below (each in its application folder: Toko Seragam since task 12.1, Denana since task 13.1).
 * Tenant ids are deterministic constants, so a re-run updates the same two tenants in place
 * and touches no other tenant. Synthetic data only (C4); credentials are never stored in a file.
 */

export interface SeedTenant {
  key: "denana" | "toko-seragam";
  /** Deterministic tenant id: the only handle the loader (and its proof query) uses. */
  tenantId: string;
  /** Playbook file, relative to the repository root. */
  playbookFile: string;
  ownerEmail: string;
  /** Pack the Playbook must activate. */
  pack: "services" | "retail";
  /** Public intake slug (task 13.2, founder decision D): a tenant column; only tenants with a public page have one. Denana: "denana". */
  slug?: string;
  /** Retail only (task 12.2): separate inventory file with the initial stock, relative to the repository root. Applied through the stock service. */
  inventoryFile?: string;
  /** Retail only (task 14.4): separate purchasing file with suppliers and open ('ordered') purchase orders, relative to the repository root. */
  purchasingFile?: string;
  /** Task 14.2: the pack's history templates (task and briefing history for past business days), relative to the repository root, in the application folder. */
  historyFile?: string;
}

export const SEED_TENANTS: readonly SeedTenant[] = [
  {
    key: "denana",
    tenantId: "5eed0000-0000-4000-8000-00000000d3a1",
    playbookFile: "apps/denana-services/playbook.json",
    ownerEmail: "owner@denana.example",
    pack: "services",
    slug: "denana",
    historyFile: "apps/denana-services/history.json",
  },
  {
    key: "toko-seragam",
    tenantId: "5eed0000-0000-4000-8000-00000000a5e2",
    playbookFile: "apps/toko-seragam-retail/playbook.json",
    inventoryFile: "apps/toko-seragam-retail/inventory.json",
    purchasingFile: "apps/toko-seragam-retail/purchasing.json",
    historyFile: "apps/toko-seragam-retail/history.json",
    ownerEmail: "owner@toko-seragam.example",
    pack: "retail",
  },
];

export const SEED_ACTOR_ID = "seed-loader";

export interface SeedResult {
  key: SeedTenant["key"];
  tenantId: string;
  tenantCreated: boolean;
  profile: "created" | "password-reset" | "unchanged";
  playbook: "activated" | "unchanged";
  version: number;
  /** Retail only: what the catalog loader inserted (task 12.1). Idempotent: a re-run inserts nothing. */
  catalog?: CatalogLoadResult;
  /** Retail only (task 12.2): initial stock applied through the stock service. A re-run applies nothing and keeps owner edits. */
  inventory?: InventoryLoadResult;
  /** Retail only (task 14.4): suppliers and open purchase orders. A re-run inserts nothing. */
  purchasing?: PurchasingLoadResult;
  /** Services only (task 13.1): what the treatments loader inserted. Idempotent: a re-run inserts nothing. */
  treatments?: TreatmentsLoadResult;
  /** Task 14.2: seed history (tasks and briefings for past business days). Present only when the run asked for history. Idempotent: a re-run on the same day inserts nothing. */
  history?: HistoryResult;
  /** Plaintext, present only when a password was just set. Print once; never persist. */
  credential?: { email: string; password: string };
}

/** The repository root: the base for the Playbook file paths above. */
export function repoRoot(): string {
  return process.cwd();
}

export async function readPlaybookFile(file: string, root = repoRoot()): Promise<unknown> {
  return JSON.parse(await readFile(path.join(root, file), "utf8"));
}

/** Key-order-independent serialization, for comparing a file to the jsonb copy in the database. */
export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v);
}

function newPassword(): string {
  return randomBytes(18).toString("base64url");
}

export async function seedTenant(t: SeedTenant, opts: { resetPasswords?: boolean; root?: string; history?: boolean; now?: Date } = {}): Promise<SeedResult> {
  const doc = await readPlaybookFile(t.playbookFile, opts.root);
  const checked = validatePlaybook(doc);
  if (!checked.ok) {
    throw new Error(`${t.playbookFile} is not a valid Playbook: missing [${checked.missing}] invalid [${checked.invalid.map((i) => i.path)}]`);
  }
  if (checked.playbook.pack !== t.pack) throw new Error(`${t.playbookFile}: expected pack ${t.pack}, got ${checked.playbook.pack}`);
  const pb = checked.playbook;
  const caller: Caller = { tenantId: t.tenantId, actor: "system", actorId: SEED_ACTOR_ID };

  // Step 1: tenant row (created inactive; activation sets the profile fields and status) and owner profile.
  // Provisioning is an operator action, so it runs under the service role; RLS still binds it to this tenant.
  let password: string | undefined;
  const step1 = await withTenant(
    caller,
    async (tx) => {
      const inserted = await tx.query(
        "insert into tenants (id, name, type, timezone, slug) values ($1, $2, $3, $4, $5) on conflict (id) do nothing returning id",
        [t.tenantId, pb.business.name, pb.business.type, pb.business.timezone, t.slug ?? null],
      );
      // An existing tenant that has no slug yet gets one; an existing slug is never overwritten.
      if (t.slug) await tx.query("update tenants set slug = $2 where id = $1 and slug is null", [t.tenantId, t.slug]);
      const existing = await tx.maybeOne<{ user_id: string }>("select user_id from profiles where role = 'owner'");
      let profile: SeedResult["profile"] = "unchanged";
      if (!existing) {
        password = newPassword();
        await tx.insert("profiles", { email: t.ownerEmail, password_hash: await hashPassword(password), role: "owner" });
        profile = "created";
        await tx.audit("seed.owner_profile_created", { email: t.ownerEmail });
      } else if (opts.resetPasswords) {
        password = newPassword();
        await tx.query("update profiles set password_hash = $2, email = $3, updated_at = now() where user_id = $1", [
          existing.user_id,
          await hashPassword(password),
          t.ownerEmail,
        ]);
        profile = "password-reset";
        await tx.audit("seed.owner_password_reset", { email: t.ownerEmail });
      }
      return { tenantCreated: inserted.length > 0, profile };
    },
    "service",
  );

  // Step 2: activate through the Playbook service, unless the active version already equals the file.
  const current = await withTenant(
    caller,
    (tx) => tx.maybeOne<{ version: number; config: unknown }>("select version, config from playbooks where active"),
    "service",
  );
  let playbook: SeedResult["playbook"] = "unchanged";
  let version = current?.version ?? 0;
  if (!current || canonicalJson(current.config) !== canonicalJson(pb)) {
    const r = await activatePlaybook(caller, doc);
    if (!r.ok) throw new Error(`activation refused for ${t.key}`);
    playbook = "activated";
    version = r.version;
  }

  // Step 3 (Retail, task 12.1): load the Playbook catalog into products/variants. Seeds only what is
  // missing (design amendment #22), so a re-run inserts nothing and never overwrites owner edits.
  const catalog =
    t.pack === "retail" ? await withTenant(caller, (tx) => loadRetailCatalog(tx, pb.catalog as RetailCatalog), "service") : undefined;

  // Step 4 (Retail, task 12.2): initial stock from the separate inventory file, through the stock service.
  const inventory =
    t.pack === "retail" && t.inventoryFile
      ? await withTenant(caller, async (tx) => loadInitialStock(tx, parseInventory(await readPlaybookFile(t.inventoryFile!, opts.root))), "service")
      : undefined;
  // Step 4b (Retail, task 14.4): suppliers and open purchase orders, insert-if-missing (stock must exist first: lines reference variants).
  const purchasing =
    t.pack === "retail" && t.purchasingFile
      ? await withTenant(caller, async (tx) => loadPurchasing(tx, parsePurchasing(await readPlaybookFile(t.purchasingFile!, opts.root))), "service")
      : undefined;
  // Step 3b (Services, task 13.1): load the Playbook treatments, insert-if-missing.
  const treatments =
    t.pack === "services" ? await withTenant(caller, (tx) => loadTreatments(tx, pb.catalog as ServicesCatalog), "service") : undefined;
  // Step 5 (task 14.2, founder decision B): history for past business days, through the service paths. Opt-in
  // (db:seed asks for it) so tests that only need the tenants do not write history.
  const history = opts.history && t.historyFile
    ? await seedHistory(t.tenantId, t.key, parseHistorySpec(await readPlaybookFile(t.historyFile!, opts.root)), { now: opts.now })
    : undefined;
  return {
    key: t.key,
    tenantId: t.tenantId,
    tenantCreated: step1.tenantCreated,
    profile: step1.profile,
    playbook,
    version,
    catalog,
    inventory,
    purchasing,
    treatments,
    history,
    credential: password ? { email: t.ownerEmail, password } : undefined,
  };
}
