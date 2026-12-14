export type ObservedPriceKind = 'customer_price' | 'manual_price' | 'unpriced';
export interface CatalogInboxPriceHint {
  customerName: string; priceText: string; kind: ObservedPriceKind; markedAt: string;
}
export interface CatalogInboxEntry {
  key: string; product: string; brand: string; specification: string; unit: string;
  hints: CatalogInboxPriceHint[]; updatedAt: string;
}
export interface CatalogInboxMarkInput {
  product: string; brand?: string; specification?: string; unit?: string;
  customerName?: string; priceText?: string; kind?: ObservedPriceKind;
}
export interface CatalogInboxPricePolicy {
  allowPrefill: boolean; prefillPrice: string; hasCustomerPrice: boolean; hasMultiplePrices: boolean;
  summaryText: string; noticeText: string;
  refHints: { label: string; priceText: string; kind: ObservedPriceKind }[];
}

const STORAGE_KEY = 'dispatch.catalog_inbox.v1';
const MAX_ENTRIES = 100;
const MAX_HINTS = 5;
const trimStr = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
const normPart = (v: unknown) => trimStr(v)
  .replace(/[！-～]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
  .replace(/\s+/g, '').replace(/[‐‑–—－]/g, '-').toLowerCase();

export function inboxKey(item: { product?: string; brand?: string; specification?: string; unit?: string }): string {
  return [item.product, item.brand, item.specification, item.unit].map(normPart).join('|');
}

function cleanHint(raw: unknown): CatalogInboxPriceHint | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  const priceText = trimStr(o.priceText);
  return {
    customerName: trimStr(o.customerName) || '未命名客户',
    priceText,
    kind: !priceText ? 'unpriced' : (o.kind === 'customer_price' ? 'customer_price' : 'manual_price'),
    markedAt: typeof o.markedAt === 'string' ? o.markedAt : '',
  };
}

function cleanEntry(raw: unknown): CatalogInboxEntry | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  const product = trimStr(o.product);
  if (!product) return null;
  const brand = trimStr(o.brand);
  const specification = trimStr(o.specification);
  const unit = trimStr(o.unit);
  const hints = Array.isArray(o.hints)
    ? o.hints.map(cleanHint).filter((h): h is CatalogInboxPriceHint => Boolean(h)).slice(0, MAX_HINTS)
    : [];
  return {
    key: inboxKey({ product, brand, specification, unit }),
    product, brand, specification, unit, hints,
    updatedAt: typeof o.updatedAt === 'string' ? o.updatedAt : '',
  };
}

function readEntries(): CatalogInboxEntry[] {
  if (typeof wx === 'undefined' || typeof wx.getStorageSync !== 'function') return [];
  try {
    const raw = wx.getStorageSync(STORAGE_KEY);
    const parsed = typeof raw === 'string' ? (raw ? JSON.parse(raw) : []) : raw;
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const out: CatalogInboxEntry[] = [];
    for (const item of parsed) {
      const cleaned = cleanEntry(item);
      if (!cleaned || seen.has(cleaned.key)) continue;
      seen.add(cleaned.key);
      out.push(cleaned);
    }
    return out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, MAX_ENTRIES);
  } catch (error) {
    void error;
    return [];
  }
}

function writeEntries(entries: CatalogInboxEntry[]): void {
  if (typeof wx === 'undefined' || typeof wx.setStorageSync !== 'function') return;
  try {
    const trimmed = [...entries].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, MAX_ENTRIES);
    wx.setStorageSync(STORAGE_KEY, JSON.stringify(trimmed));
  } catch (error) {
    void error;
  }
}

export const listCatalogInbox = (): CatalogInboxEntry[] => readEntries();

export function hasCatalogInboxItem(
  item: { product?: string; brand?: string; specification?: string; unit?: string },
  customerName?: string,
): boolean {
  const key = inboxKey(item);
  if (!key || key === '|||') return false;
  const entry = readEntries().find(e => e.key === key);
  if (!entry) return false;
  if (customerName === undefined) return true;
  const target = normPart(trimStr(customerName) || '未命名客户');
  return entry.hints.some(h => normPart(h.customerName) === target);
}

export function toggleCatalogInboxItem(input: CatalogInboxMarkInput) {
  const entries = readEntries();
  const product = trimStr(input.product);
  if (!product) return { marked: false, entry: null as CatalogInboxEntry | null, total: entries.length };
  const brand = trimStr(input.brand);
  const specification = trimStr(input.specification);
  const unit = trimStr(input.unit);
  const customerName = trimStr(input.customerName) || '未命名客户';
  const priceText = trimStr(input.priceText);
  const kind: ObservedPriceKind = !priceText ? 'unpriced' : (input.kind === 'customer_price' ? 'customer_price' : 'manual_price');
  const now = new Date().toISOString();
  const key = inboxKey({ product, brand, specification, unit });
  const idx = entries.findIndex(e => e.key === key);
  const cKey = normPart(customerName);

  if (idx >= 0) {
    const existing = entries[idx];
    const hIdx = existing.hints.findIndex(h => normPart(h.customerName) === cKey);
    const others = entries.filter((_, i) => i !== idx);
    if (hIdx >= 0) {
      const rest = existing.hints.filter((_, i) => i !== hIdx);
      const next = rest.length ? [{ ...existing, hints: rest, updatedAt: now }, ...others] : others;
      writeEntries(next);
      return { marked: false, entry: rest.length ? next[0] : null, total: next.length };
    }
    const updated: CatalogInboxEntry = {
      ...existing, hints: [{ customerName, priceText, kind, markedAt: now }, ...existing.hints].slice(0, MAX_HINTS), updatedAt: now,
    };
    const next = [updated, ...others];
    writeEntries(next);
    return { marked: true, entry: updated, total: next.length };
  }

  const created: CatalogInboxEntry = {
    key, product, brand, specification, unit,
    hints: [{ customerName, priceText, kind, markedAt: now }], updatedAt: now,
  };
  const next = [created, ...entries].slice(0, MAX_ENTRIES);
  writeEntries(next);
  return { marked: true, entry: created, total: next.length };
}

export function removeCatalogInboxItem(key: string): CatalogInboxEntry[] {
  const next = readEntries().filter(entry => entry.key !== key);
  writeEntries(next);
  return next;
}

export function classifyInboxPricePolicy(entry: CatalogInboxEntry): CatalogInboxPricePolicy {
  const priced = entry.hints.filter(h => Boolean(h.priceText));
  const hasCustomerPrice = priced.some(h => h.kind === 'customer_price');
  const hasMultiplePrices = new Set(priced.map(h => h.priceText)).size > 1;
  const tag = (h: CatalogInboxPriceHint) => (h.kind === 'customer_price' ? '（熟客价）' : '');
  let summaryText = '来自订单本标记';
  if (entry.hints.length === 1) {
    const h = entry.hints[0];
    summaryText = h.priceText ? `来自「${h.customerName}」· 填价 ¥${h.priceText}${tag(h)}` : `来自「${h.customerName}」· 当时未填价`;
  } else if (entry.hints.length > 1) {
    summaryText = entry.hints.map(h => (h.priceText ? `${h.customerName} ¥${h.priceText}${tag(h)}` : `${h.customerName} 未填价`)).join(' · ');
  }
  const noticeText = hasCustomerPrice
    ? (priced.length === 1
      ? `订单中「${priced[0].customerName}」的 ¥${priced[0].priceText} 为熟客价，请手填面向所有客户的标准挂牌价`
      : '订单线索含熟客价，请手填面向所有客户的标准挂牌价（勿直接沿用熟客低价）')
    : hasMultiplePrices ? '多家门店填价不一致，请核对后手填面向所有客户的标准挂牌价'
      : !priced.length ? '订单中暂未填价，请手填面向所有客户的标准挂牌价'
        : `订单「${priced[0].customerName}」本单填价 ¥${priced[0].priceText}，请核对是否为标准挂牌价`;
  const refHints = priced.length === 1
    ? [{ label: priced[0].kind === 'customer_price' ? `参考 ¥${priced[0].priceText}` : `填入 ¥${priced[0].priceText}`, priceText: priced[0].priceText, kind: priced[0].kind }]
    : priced.map(h => ({ label: `${h.customerName} ¥${h.priceText}${tag(h)}`, priceText: h.priceText, kind: h.kind }));
  return { allowPrefill: false, prefillPrice: '', hasCustomerPrice, hasMultiplePrices, summaryText, noticeText, refHints };
}
