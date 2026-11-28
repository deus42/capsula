import type { DB, Look, LookVariant, Need, SlotKey, Slots } from '../server/schema.ts';
import { tooClose } from './look-memory.ts';

const CORE: SlotKey[] = ['top', 'layer', 'bottom', 'shoes'];
export const changedCoreSlots = (a: Pick<Look, 'slots'>, b: Pick<Look, 'slots'>) => CORE.filter((slot) => {
  const key = (look: Pick<Look, 'slots'>) => look.slots[slot].map((r) => `${r.kind}:${r.id}`).sort().join('|');
  return key(a) !== key(b);
});

export function sameVariant(db: DB, a: Look, b: Look) {
  return a.capsuleId === b.capsuleId && tooClose(db, a.slots, b.slots);
}

/** A look from before 28.11 may still name the look it was a variant of; only the migration reads it. */
type LegacyLook = Look & { variantOf?: string };

/**
 * The migration's grouping (28.11): a legacy explicit family first, then each look compared with a group's
 * representative, so similarity cannot chain across a capsule. Since then every look in db.looks is distinct.
 */
export function groupLookVariations(db: DB, looks: LegacyLook[]) {
  type Group = { primary: LegacyLook; variants: LegacyLook[] };
  const byId = new Map(looks.map((look) => [look.id, look]));
  const explicit = new Map<string, Group>();
  const parents = new Map<string, Group>();
  for (const look of looks) {
    const parent = look.variantOf && byId.get(look.variantOf);
    if (parent && parent.capsuleId === look.capsuleId) {
      const group = explicit.get(parent.id) ?? { primary: parent, variants: [] };
      explicit.set(parent.id, group);
      parents.set(look.id, group);
    }
  }
  const groups = [...explicit.values()];
  for (const look of looks) {
    if (explicit.has(look.id)) continue;
    const group = parents.get(look.id) ?? groups.find((g) => sameVariant(db, g.primary, look));
    if (group) group.variants.push(look);
    else groups.push({ primary: look, variants: [] });
  }
  return groups;
}

type VariantDb = Pick<DB, 'variants'>;

/** A look's variants, in the order they were made. */
export const variantsOf = (db: VariantDb, lookId: string) => (db.variants ?? []).filter((v) => v.lookId === lookId);
export const findVariant = (db: VariantDb, id: string | undefined) => (id ? (db.variants ?? []).find((v) => v.id === id) : undefined);
/** A variant by its own id, the id it had as a separate look before the migration, or any other id it was known by. */
export const findVariantByAnyId = (db: VariantDb, id: string) =>
  (db.variants ?? []).find((v) => v.id === id || v.legacyLookId === id || Boolean(v.legacyIds?.includes(id)));

/**
 * A variant as the site shows it: its look's place, rating and score with the variant's own composition, name and
 * pictures. `variantId` tells every picture, wear and job helper which composition it is.
 */
export type LookView = Look & { variantId?: string };

export function variantView(look: Look, v: LookVariant): LookView {
  const { advice: _shared, note: _note, keptVersion: _kept, ...rest } = look;
  return {
    ...rest,
    rev: v.rev,
    name: v.name,
    ...(v.note ? { note: v.note } : {}),
    slots: v.slots,
    version: v.version,
    versions: v.versions,
    ...(v.keptVersion !== undefined ? { keptVersion: v.keptVersion } : {}),
    variantId: v.id,
  };
}

/** The look itself and each of its variants. */
export const lookCompositions = (db: VariantDb, look: Look): LookView[] => [look, ...variantsOf(db, look.id).map((v) => variantView(look, v))];

/** Every composition's slots of a look: its own and its variants'. */
export const compositionSlots = (db: VariantDb, look: Pick<Look, 'id' | 'slots'>): Slots[] => [look.slots, ...variantsOf(db, look.id).map((v) => v.slots)];

/**
 * A changed composition: a look by its id, a variant as { lookId, variantId }. Plain ids keep every caller that
 * only knows looks working as before.
 */
export type TargetIn = string | { lookId: string; variantId?: string };
export const targetKey = (t: TargetIn) => (typeof t === 'string' ? `${t}|` : `${t.lookId}|${t.variantId ?? ''}`);
export const rowKey = (row: { lookId?: string; variantId?: string }) => `${row.lookId ?? ''}|${row.variantId ?? ''}`;
export const targetOf = (look: Pick<Look, 'id'>, variant?: Pick<LookVariant, 'id'>): TargetIn => (variant ? { lookId: look.id, variantId: variant.id } : look.id);
export const targetLookId = (t: TargetIn) => (typeof t === 'string' ? t : t.lookId);
export function uniqueTargets(list: TargetIn[]): TargetIn[] {
  const seen = new Set<string>();
  return list.filter((t) => (seen.has(targetKey(t)) ? false : (seen.add(targetKey(t)), true)));
}

export interface Composition {
  look: Look;
  variant?: LookVariant;
  /** What changes: the variant when there is one, else the look. */
  comp: Look | LookVariant;
}

/** Every look and every variant, a look before its variants. */
export function allCompositions(db: Pick<DB, 'looks' | 'variants'>): Composition[] {
  const byLook = new Map<string, LookVariant[]>();
  for (const v of db.variants ?? []) byLook.set(v.lookId, [...(byLook.get(v.lookId) ?? []), v]);
  return db.looks.flatMap((look) => [{ look, comp: look }, ...(byLook.get(look.id) ?? []).map((variant) => ({ look, variant, comp: variant }))]);
}

export const sameVariantId = (a: string | undefined, b: string | undefined) => (a ?? undefined) === (b ?? undefined);

/**
 * The looks a cover or purchase changed: those whose own composition it changed and those with a changed variant,
 * each once, in the order of the database.
 */
export function coveredLooks(db: Pick<DB, 'looks' | 'variants'>, need: Pick<Need, 'coveredLookIds' | 'coveredVariantIds'>): Look[] {
  const ids = new Set(need.coveredLookIds ?? []);
  for (const id of need.coveredVariantIds ?? []) {
    const variant = findVariant(db, id);
    if (variant) ids.add(variant.lookId);
  }
  return db.looks.filter((l) => ids.has(l.id));
}

/**
 * Where a saved link should go instead (undefined: it is right as it is). A variant that moved under another look,
 * became a look of its own or was promoted, and a look that is now a variant, all keep their old links working.
 */
export function compositionRedirect(db: Pick<DB, 'looks' | 'variants'>, id: string, variantId?: string | null): string | undefined {
  const href = (lookId: string, vid?: string) => (vid ? `/looks/${lookId}?v=${vid}` : `/looks/${lookId}`);
  const formerly = (key: string) => db.looks.find((l) => l.legacyIds?.includes(key));
  const look = db.looks.find((l) => l.id === id);
  if (!look) {
    const variant = findVariantByAnyId(db, id);
    if (variant) return href(variant.lookId, variant.id);
    const now = formerly(id);
    return now ? href(now.id) : undefined;
  }
  if (!variantId || variantsOf(db, look.id).some((v) => v.id === variantId)) return undefined;
  const variant = findVariantByAnyId(db, variantId);
  if (variant) return href(variant.lookId, variant.id);
  const detached = db.looks.find((l) => l.id === variantId) ?? formerly(variantId);
  return href(detached ? detached.id : look.id);
}
