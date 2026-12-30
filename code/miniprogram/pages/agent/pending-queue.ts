import type { AgentTurn, RoundReceiptSummary } from '../../core/agent';
import type { AgentMemoryResponse } from '../../core/api-types';
import { normalizeMemoryText } from '../../core/memory';
import { money, quantityIssue, yuanToCents, type ItemInput } from '../../core/orders';
import type { TripDraft } from '../../core/trips';

const labels = {
  image: '张未识别', conflict: '处图片冲突待确认', name: '家待填店名', customer: '家待确认客户',
  duplicate: '家重名', product: '处缺货品', variant: '样待选款', measure: '样核对数量与单位',
  stock: '样已下架', amount: '处金额超限', question: '组追问',
};
type Kind = keyof typeof labels;
type LineRef = { draftCustomerId: string; lineId: string };
type LineKind = 'product' | 'variant' | 'measure' | 'stock' | 'amount';
export type Blocker = { key: string } & (
  | { kind: 'image'; materialId: string }
  | { kind: 'conflict'; conflictId: string } & LineRef
  | { kind: 'name' | 'customer' | 'duplicate'; draftCustomerId: string }
  | { kind: LineKind } & LineRef
  | { kind: 'question'; turnId: string }
);
export type PendingAction = { label: string; tab: 'pending' } & (
  | { stage: 1; action: 'openPending' }
  | { stage: 2; action: 'openPrices' }
  | { stage: 3; action: 'previewInSheet' }
);
export interface PendingQueue {
  draftId: string; revision: number;
  round: { turnId: string; imageCount: number; customerCount: number; lineCount: number } | null;
  customerCount: number; lineCount: number; knownTotalCents: number | null; knownTotalLabel: string;
  failedImageCount: number; blockers: Blocker[]; blockerCount: number; blockerText: string;
  prices: (LineRef & { key: string })[]; priceCount: number; primary: PendingAction | null;
}

const text = (s: unknown) => typeof s === 'string' ? s.trim() : '';
const list = <T>(values?: readonly T[]): T[] => Array.isArray(values) ? values.filter(Boolean) : [];
const safe = Number.isSafeInteger;

export function pendingLine(line: ItemInput) {
  const cents = yuanToCents(text(line.price));
  const priceCents = safe(cents) && cents > 0 ? cents : null;
  const quantity = text(line.quantity);
  const quantityMissing = !!quantityIssue(quantity);
  const amount = quantityMissing || priceCents === null ? null : Number(quantity) * priceCents;
  return { priceCents, quantityMissing, amountCents: safe(amount) ? amount : null };
}

function roundCounts(turn: AgentTurn, receipt?: RoundReceiptSummary): PendingQueue['round'] {
  const shops = new Map<string, number>();
  for (const row of list(receipt && receipt.items)) {
    if (!text(row.customerId) || !safe(row.added) || row.added < 0) return null;
    shops.set(row.customerId, row.added);
  }
  const lineCount = [...shops.values()].reduce((sum, n) => sum + n, 0);
  return shops.size && safe(lineCount)
    ? { turnId: turn.id, imageCount: list(turn.materialIds).length, customerCount: shops.size, lineCount } : null;
}

export function buildPendingQueue(draft: TripDraft | null, confirmed: boolean, turns: readonly AgentTurn[] = [],
  memory?: AgentMemoryResponse | null): PendingQueue | null {
  if (!draft || confirmed || !text(draft.id) || !safe(draft.revision) || draft.revision < 0) return null;
  const { id: draftId, revision } = draft;
  const key = (...ids: string[]) => JSON.stringify([draftId, revision, ...ids]);
  const current = memory && memory.draftId === draftId && memory.revision === revision ? memory : undefined;
  if (current && current.confirmed) return null;
  const target = (c: LineRef) => key(c.draftCustomerId, c.lineId);
  const variants = new Set(list(current && current.catalogChoices).map(target));
  const off = new Set(list(current && current.catalogPrices).filter(c => c.status === 'discontinued').map(target));
  const blockers: Blocker[] = [];
  const prices: PendingQueue['prices'] = [];
  const failed = new Set<string>();
  let round: PendingQueue['round'] = null;
  let unnamedImages = 0;
  let question = '';
  for (const turn of list(turns)) {
    const events = list(turn.events);
    if (turn.status !== 'completed' || events.some(e => e.kind === 'undo')) continue;
    const end = events.find(e => e.kind === 'end');
    if (!end || !end.payload || !safe(end.payload.revision) || end.payload.revision > revision) continue;
    const ids = Array.isArray(turn.materialIds) ? turn.materialIds : [];
    const failures = new Set<string>();
    for (const e of events) {
      if (e.kind !== 'step' || !e.payload) continue;
      const match = /^image-(\d+)$/.exec(e.payload.id);
      const id = match && text(ids[Number(match[1])]);
      if (!id) continue;
      if (e.payload.state === 'done') failed.delete(id);
      if (e.payload.state === 'failed') {
        failed.add(id);
        failures.add(id);
      }
    }
    if (turn !== turns[turns.length - 1] || end.payload.revision !== revision) continue;
    const receipt = end.payload.roundReceipt;
    round = roundCounts(turn, receipt);
    const count = receipt && receipt.failedImageCount;
    if (count && safe(count) && count <= 9) unnamedImages = Math.max(0, count - failures.size);
    if (events.some(e => e.kind === 'questions' && e.payload && list(e.payload.questions).some(q => text(q.text)))) {
      question = turn.id;
    }
  }
  for (const materialId of failed) blockers.push({ kind: 'image', materialId, key: key('image', materialId) });
  for (let i = 0; i < unnamedImages; i++) {
    blockers.push({ kind: 'image', materialId: '', key: key('image', turns[turns.length - 1].id, String(i)) });
  }
  const failedImageCount = blockers.length;
  const names = new Set<string>();
  const conflicts = new Set<string>();
  const shops = new Set<string>();
  const lines = new Set<string>();
  let total = 0;
  for (const shop of list(draft.customers)) {
    const draftCustomerId = shop.id;
    if (!text(draftCustomerId)) return null;
    const name = normalizeMemoryText(text(shop.customer));
    for (const c of list(shop.pendingConflicts)) {
      if (!c.id || conflicts.has(c.id)) continue;
      conflicts.add(c.id);
      blockers.push({ kind: 'conflict', draftCustomerId, lineId: c.lineId, conflictId: c.id, key: key('conflict', c.id) });
    }
    const items = list(shop.items).filter(l => [l.product, l.quantity, l.price, l.brand, l.specification].some(text));
    if (!items.length && !name) continue;
    if (!shops.has(draftCustomerId)) {
      shops.add(draftCustomerId);
      const kind = !name ? 'name' : shop.partyId === undefined ? 'customer'
        : shop.partyId === null && names.has(name) ? 'duplicate' : null;
      if (kind) blockers.push({ kind, draftCustomerId, key: key(kind, draftCustomerId) });
      if (shop.partyId === null) names.add(name);
      if (!items.length) blockers.push({ kind: 'product', draftCustomerId, lineId: '', key: key('product', draftCustomerId) });
    }
    for (const line of items) {
      const lineId = line.id;
      if (!text(lineId)) return null;
      const id = key(draftCustomerId, lineId);
      if (lines.has(id)) continue;
      lines.add(id);
      const ref = { draftCustomerId, lineId };
      const add = (kind: LineKind) =>
        blockers.push({ kind, ...ref, key: key(kind, draftCustomerId, lineId) });
      if (!text(line.product)) {
        add('product');
        continue;
      }
      const { priceCents, quantityMissing, amountCents } = pendingLine(line);
      const status = line.catalogStatus;
      if (status === 'ambiguous' || variants.has(id)) add('variant');
      if (quantityMissing || !text(line.unit) || status === 'unit_mismatch' && priceCents === null) add('measure');
      if (status === 'discontinued' || off.has(id)) add('stock');
      if (priceCents === null) prices.push({ ...ref, key: key('price', draftCustomerId, lineId) });
      else if (!quantityMissing) {
        if (amountCents === null || !safe(total + amountCents)) add('amount');
        else total += amountCents;
      }
    }
  }
  // 无业务 ID 的选项保留原题，不能按文案猜测归属或重复累加已入队的问题。
  if (question && !blockers.length) blockers.push({ kind: 'question', turnId: question, key: key('question', question) });
  const order = Object.keys(labels) as Kind[];
  blockers.sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind));
  const blockerText = order.flatMap(kind => {
    const n = blockers.filter(b => b.kind === kind).length;
    return n ? [`${n} ${labels[kind]}`] : [];
  }).join(' · ');
  const blockerCount = blockers.length, priceCount = prices.length;
  const primary: PendingAction | null = blockerCount
    ? { stage: 1, action: 'openPending', tab: 'pending', label: `开始处理（${blockerCount} 项）` }
    : priceCount ? { stage: 2, action: 'openPrices', tab: 'pending', label: `填单价（${priceCount} 样）` }
    : lines.size ? { stage: 3, action: 'previewInSheet', tab: 'pending', label: '预览出单' } : null;
  return { draftId, revision, round, customerCount: shops.size, lineCount: lines.size,
    knownTotalCents: total || null, knownTotalLabel: total ? '¥' + money(total) : priceCount ? '待填价' : '待核对',
    failedImageCount, blockers, blockerCount, blockerText, prices, priceCount, primary };
}
