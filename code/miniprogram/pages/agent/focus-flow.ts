import { money, quantityIssue } from '../../core/orders';
import type { TripDraft } from '../../core/trips';
import { pendingLine, type PendingQueue } from './pending-queue';

type Ref = { draftCustomerId: string; lineId: string };
type Baseline = {
  draftId: string;
  seen: string[];
  missing: string[];
  beforeCents: number | null;
  prices: Ref[];
  automatic: number;
  phase: 'question' | 'recount' | 'prices' | 'ready';
  key: string;
  name: string;
  quantity: string;
  unit: string;
};

const ref = (shop: string, line: string) => JSON.stringify([shop, line]);
const missingUnit = (line: { product: string; unit: string; price: string | null }) =>
  (line.product || '').trim() && !(line.unit || '').trim() && !(line.price || '').trim();

// 只按最新队列推进，不按点击次数推进。题号跨 revision 稳定，写入仍用带版本的完整 key。
export function nextFocus(draft: TripDraft, queue: PendingQueue, previous: Baseline | null, enter = false) {
  if (queue.draftId !== draft.id || queue.revision !== draft.revision || !queue.primary) return null;
  const { draftId, blockers, blockerCount, priceCount, knownTotalCents } = queue;
  const old = previous && previous.draftId === draftId ? previous : null;
  const first = blockers.length ? blockers[0] : null;
  const starting = first && (!old || old.phase !== 'question');
  const missing = old && !starting ? old.missing : queue.prices.map(p => ref(p.draftCustomerId, p.lineId));
  const beforeCents = old && !starting ? old.beforeCents : knownTotalCents;
  const seen = [...new Set([...(old && !starting ? old.seen : []),
    ...blockers.map(b => JSON.stringify([...JSON.parse(b.key).slice(2), !!b.review]))])];
  const recount = !first && old && (old.phase === 'question' || old.phase === 'recount');
  const phase: Baseline['phase'] = first ? 'question' : recount && !enter ? 'recount' : priceCount ? 'prices' : 'ready';
  const id = first && 'draftCustomerId' in first ? first.draftCustomerId : '';
  const lineId = first && 'lineId' in first ? first.lineId : '';
  const shop = draft.customers.find(c => c.id === id);
  const line = shop && shop.items.find(l => l.id === lineId);
  const unit = line && line.unit || '';
  const key = first ? first.key : '';
  const keep = old && key && key === old.key;
  const batch = shop && line && first && first.kind === 'measure' && missingUnit(line)
    ? shop.items.filter(missingUnit).length : 0;
  const prices = old && old.phase === 'prices' && !first ? old.prices.filter(p => {
    const c = draft.customers.find(c => c.id === p.draftCustomerId);
    return c && c.items.some(l => l.id === p.lineId);
  }) : [];
  if (!first) for (const p of queue.prices) {
    if (!prices.some(v => v.lineId === p.lineId && v.draftCustomerId === p.draftCustomerId))
      prices.push({ draftCustomerId: p.draftCustomerId, lineId: p.lineId });
  }
  // 删除、合店或手填不能算自动配价。只认原缺价行和真实价格来源。
  const automatic = recount ? draft.customers.reduce((n, c) => n + c.items.filter(l =>
    missing.includes(ref(c.id, l.id)) && ['catalog', 'customer_price', 'customer_history'].includes(l.priceSource || '')
    && !queue.prices.some(p => p.lineId === l.id && p.draftCustomerId === c.id)).length, 0)
    : old && !first ? old.automatic : 0;
  const count = phase === 'question' || phase === 'recount' ? seen.length : prices.length;
  const done = count - (first ? blockerCount : phase === 'recount' ? 0 : priceCount);
  const label = first && ({ name: '填店名', customer: '选门店', variant: '选规格', conflict: '图片冲突',
    quote: '核报价', question: '核对原话', image: '核对漏图', stock: '核库存', product: '缺货品', amount: '核金额',
    duplicate: '核店名', measure: !unit.trim() ? '补单位' : first.review ? '核单位' : '补数量' })[first.kind];
  return { draftId, task: first, label: label || '', key, phase, seen, missing, beforeCents, automatic, prices, count, done,
    segments: Array.from({ length: count }, (_, i) => i <= done),
    afterCents: knownTotalCents,
    customer: shop ? shop.customer : '', product: line ? line.product : '', batch, quote: !unit.trim() && line && typeof line.price === 'string' ? line.price.trim() : '',
    name: keep ? old.name : '', quantity: keep ? old.quantity : line && line.quantity || '', unit: keep ? old.unit : unit,
    photo: first && first.kind === 'image' ? first.materialId :
      line && line.sourceMaterialId || shop && shop.sourceMaterialIds && shop.sourceMaterialIds[0] || '' };
}

export type Focus = NonNullable<ReturnType<typeof nextFocus>>;

export function shopPosition(flow: Focus | null, row: Ref) {
  const items = flow ? flow.prices.filter(p => p.draftCustomerId === row.draftCustomerId) : [];
  const index = items.findIndex(p => p.lineId === row.lineId);
  return index < 0 ? '' : '本店 ' + (index + 1) + '/' + items.length;
}

export function measureEdit(draft: TripDraft, queue: PendingQueue, flow: Focus, key: string, unit: string, batch: boolean) {
  const b = queue.blockers[0];
  if (!b || b.kind !== 'measure' || b.review || key !== flow.key || key !== b.key ||
    queue.draftId !== draft.id || queue.revision !== draft.revision) return;
  const quantity = flow.quantity.trim();
  unit = unit.trim();
  if (!unit || quantityIssue(quantity) || batch && (flow.batch < 2 || !['袋', '箱'].includes(unit))) return;
  return withUnit(draft, b, quantity, unit, batch);
}

export function withUnit(draft: TripDraft, b: Ref, quantity: string, unit: string, batch = false) {
  return draft.customers.map(c => c.id !== b.draftCustomerId ? c : { ...c, items: c.items.map(l => {
    const current = l.id === b.lineId;
    if (batch ? !missingUnit(l) : !current) return l;
    return { ...l, unit, quantity: current ? quantity : l.quantity, ...(!(l.unit || '').trim() || unit === l.unit ? {} : { price: null, priceSource: null }) };
  }) });
}

// 确认后的回执只读出单时的原稿，不从送货调整后的应收金额倒推，也不构造录单队列。
export function issuedReceipt(draft: TripDraft) {
  const lines = draft.customers.flatMap(c => c.items);
  const amounts = lines.map(line => pendingLine(line).amountCents);
  const total = amounts.reduce<number>((n, value) => n + (value || 0), 0);
  const pending = amounts.filter(value => value === null).length;
  const amount = total ? '¥' + money(total) + (pending ? ` · ${pending} 样待填价` : '') : '待填价';
  return `${draft.customers.length} 家 · ${lines.length} 样 · ${amount}`;
}
