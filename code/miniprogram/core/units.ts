export type UnitTier = 'bulk' | 'piece' | 'exact';

export const bulkUnits = new Set(['箱', '件']);
export const pieceUnits = new Set(['袋', '包', '盒', '个']);

function normalizeUnitKey(value: string | null | undefined): string {
  return (value ?? '')
    .replace(/[！-～]/g, character => String.fromCharCode(character.charCodeAt(0) - 0xfee0))
    .replace(/\s+/g, '')
    .replace(/[‐‑–—－]/g, '-')
    .toLowerCase();
}

export function unitTier(unit: string | null | undefined): UnitTier {
  const key = normalizeUnitKey(unit);
  if (bulkUnits.has(key)) return 'bulk';
  if (pieceUnits.has(key)) return 'piece';
  return 'exact';
}

export function sameUnitTier(left: string | null | undefined, right: string | null | undefined): boolean {
  const a = normalizeUnitKey(left);
  const b = normalizeUnitKey(right);
  if (!a || !b) return false;
  if (a === b) return true;
  const tier = unitTier(a);
  return tier !== 'exact' && tier === unitTier(b);
}
