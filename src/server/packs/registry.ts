import type { ZodType, ZodRawShape } from "zod";

/**
 * Pack registration point (design §2.8). A pack registers its Playbook schema fragment here;
 * the core knows nothing pack-specific. Later task groups (12, 13) extend `PackDefinition`
 * with the pack's entities, checks, routines and briefing section.
 */
export interface PackSchemaFragment {
  /** The pack's catalog shape (strict object): the core only requires that a catalog exists. */
  catalog: ZodType;
  /** Pack-specific threshold keys, merged into the core thresholds (strict). */
  thresholds: ZodRawShape;
  /** Pack-specific message templates (strict: templates of another pack are refused). */
  templates: ZodRawShape;
}

/** A workspace screen the pack contributes to the navigation shell (design §2.12). Content arrives in later tasks. */
export interface PackScreen {
  /** URL-safe slug, unique within the pack. */
  id: string;
  label: string;
}
/** Result of parsing one owner answer: a value, or the string key of the reason it was refused. */
export type SetupParse = { ok: true; value: unknown } | { ok: false; reasonKey: string };
/**
 * Standard answer kinds the core knows how to read tolerantly: free text, whole rupiah, minutes, a count.
 * `custom` means the pack supplies its own `parse`.
 */
export type SetupFieldKind = "text" | "money" | "minutes" | "count" | "custom";
/**
 * One field the setup flow asks for. Its question text is the strings-table key `setup.q.<id>` and its
 * correction labels (what the owner may type after "ubah"/"change") are `setup.label.<id>`, in EN and ID.
 */
export interface SetupField {
  /** Question id. Catalog fields are `catalog.<name>`. */
  id: string;
  kind: SetupFieldKind;
  /** Required for kind `custom`. */
  parse?: (text: string) => SetupParse;
  /** Leaf names of Playbook validator paths that belong to this field (default: the id's last segment). */
  paths?: readonly string[];
}
/**
 * The pack's setup fragment (design amendment #32, S7): what the setup flow asks for and how the answers
 * become Playbook entries. Additive and optional on registration; a pack without it is not offered.
 */
export interface PackSetupFragment {
  /** Pack threshold asked after the assistant name, if any: the field (kind `count`) and the Playbook key. */
  threshold?: { field: SetupField; key: string };
  /** The catalog item's fields, in the order they are asked. The first one is the item name. */
  catalogFields: readonly SetupField[];
  /** Key of the catalog list in the Playbook (`catalog.<key>`). */
  catalogKey: string;
  /** Turn one collected item (field suffix to value) into the Playbook catalog entry. */
  entry: (item: Record<string, unknown>) => Record<string, unknown>;
  /** Templates the pack's Playbook requires, filled by code and never asked. */
  templates: Record<string, string>;
}
export interface PackDefinition {
  id: string;
  label: string;
  /** Screens shown in the shell between Briefings and Settings, in order. */
  screens: readonly PackScreen[];
  fragment: PackSchemaFragment;
  /** Setup fragment for the tenant-born-from-chat flow (task 18.3). Optional: existing registrations are unchanged. */
  setup?: PackSetupFragment;
}

const packs = new Map<string, PackDefinition>();

export function registerPack(def: PackDefinition): void {
  if (packs.has(def.id)) throw new Error(`pack already registered: ${def.id}`);
  packs.set(def.id, def);
}

export function getPack(id: unknown): PackDefinition | null {
  return typeof id === "string" ? (packs.get(id) ?? null) : null;
}

export function listPackIds(): string[] {
  return [...packs.keys()].sort();
}
/** The setup fragment of a registered pack, or null (only registered packs can be picked, S9). */
export function getSetupFragment(id: unknown): PackSetupFragment | null {
  return getPack(id)?.setup ?? null;
}
/** The packs the setup flow offers: registered AND carrying a setup fragment. */
export function listSetupPackIds(): string[] {
  return listPackIds().filter((id) => packs.get(id)?.setup);
}
