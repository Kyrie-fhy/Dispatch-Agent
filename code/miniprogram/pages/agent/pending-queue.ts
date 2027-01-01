import type { AgentTurn, Question, RoundReceiptSummary } from '../../core/agent';
import type { AgentMemoryResponse } from '../../core/api-types';
import { normalizeMemoryText } from '../../core/memory';
import { money, quantityIssue, yuanToCents, type ItemInput } from '../../core/orders';
import type { CustomerDraft, PendingImageConflict, TripDraft } from '../../core/trips';

const labels = {
  question: '组追问', quote: '项报价待核', image: '张未识别', conflict: '处图片冲突待确认', name: '家待填店名', customer: '家待确认客户',
  duplicate: '家重名', product: '处缺货品', variant: '样待选款', measure: '样核对数量与单位',
  stock: '样已下架', amount: '处金额异常',
};
type Kind = keyof typeof labels;
type LineRef = { draftCustomerId: string; lineId: string };
export type Quote = LineRef & {
  draftId: string; revision: number; identity: string; targetUnit: string; quantity: string; originalQuantity: string;
  price: string; priceSource: ItemInput['priceSource']; product: string; key: string; applied?: boolean; manual?: boolean;
};
export type ConflictCard = ReturnType<typeof conflictCard>;
export type PendingQuestion = Question & Partial<LineRef & { conflictId: string; materialId: string }>;
type LineKind = 'product' | 'variant' | 'measure' | 'stock' | 'amount';
export type Blocker = { key: string; review?: string } & (
  | { kind: 'quote'; message: string }
  | { kind: 'image'; materialId: string; turnId: string }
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
  questions: PendingQuestion[]; conflicts: ConflictCard[]; reviewed: string[];
  failedImageCount: number; blockers: Blocker[]; blockerCount: number; blockerText: string;
  prices: (LineRef & { key: string; reviews: string[] })[]; priceCount: number; primary: PendingAction | null;
}

const text = (s: unknown) => typeof s === 'string' ? s.trim() : '';
const list = <T>(values?: readonly T[]): T[] => Array.isArray(values) ? values.filter(Boolean) : [];
const safe = Number.isSafeInteger;

export function pendingLine(line: ItemInput) {
  const cents = yuanToCents(text(line.price));
  const priceCents = safe(cents) && cents > 0 ? cents : null;
  const quantity = line.quantity;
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

function conflictCard(shop: CustomerDraft, c: PendingImageConflict) {
  const line = list(shop.items).find(l => l.id === c.lineId);
  const customerName = text(shop.customer) || '未填写客户';
  const label = [c.brand, c.product, c.specification].filter(Boolean).join(' ');
  const qty = line ? line.quantity : c.existingQuantity;
  const unit = line && line.unit || c.existingUnit || c.unit;
  const incoming = c.unit || unit;
  const desc = (n: string, u: string) => n ? [n, u].filter(Boolean).join(' ') : '未填数量';
  const valid = /^[1-9]\d*$/.test(c.quantity) && !!incoming;
  const canReplace = valid && c.quantity !== qty, canAdd = valid && /^[1-9]\d*$/.test(qty);
  const next = desc(c.quantity, incoming);
  return { id: c.id, resolved: [] as string[], draftCustomerId: shop.id, lineId: c.lineId, customerName, label,
    text: `「${customerName} · ${label}」订单本里已有 ${desc(qty, unit)}，新图` +
      (valid ? `是 ${next}，要怎么处理？` : `信息不完整或有差异（${next}），请核对后直接修改或保留原明细。`),
    canReplace, canAdd, replaceLabel: canReplace ? '改成 ' + next : '', addLabel: canAdd ? '加上 ' + next : '' };
}

// 旧载荷没有冲突 ID，须同时核对整句和原操作。多冲突选项带同一前缀。
function sameConflict(q: PendingQuestion, c: ConflictCard) {
  if (q.draftCustomerId && q.draftCustomerId !== c.draftCustomerId || q.lineId && q.lineId !== c.lineId) return false;
  if (q.conflictId) return q.conflictId === c.id;
  if (!(q.draftCustomerId && q.lineId) && (q.text !== c.text || q.customer !== c.customerName)) return false;
  const keep = /^保留(?:「(.+)」)?原明细$/.exec(q.options[q.options.length - 1]);
  if (!keep) return false;
  const prefix = keep[1] ? keep[1] + ' ' : '';
  // 原数量为空时旧服务端仍列出“加上”，结构卡只允许改成或保留。
  const add = !c.canAdd && c.canReplace && q.options.length === 3 ? c.replaceLabel.replace('改成', '加上') : c.addLabel;
  const actions = [c.replaceLabel, add].filter(Boolean);
  return q.options.length === actions.length + 1 && actions.every((a, i) => q.options[i] === prefix + a);
}

export function remainingQuestions(raw: readonly PendingQuestion[], conflicts: readonly ConflictCard[],
  blockers?: readonly Blocker[]) {
  return raw.filter(q => {
    if (!q || !text(q.text) || !Array.isArray(q.options)) return false;
    if (q.conflictId || q.options.length) return !conflicts.some(c => sameConflict(q, c));
    // 只折叠完整的系统必填提示。过期回合无可操作的 blockers，不复活旧提示。
    return !q.text.split('；').every(part => {
      const kind = part === '请填写客户名称' ? 'name'
        : ['请选择已有客户或明确新建', '是哪家熟客？请在下方选店，或新建客户。'].includes(part) ? 'customer'
        : /^(?:.+：)?请补齐(?:货品|单位|有效数量（正整数）)(?:、(?:单位|有效数量（正整数）))*$/.test(part)
          ? part.includes('请补齐货品') ? 'product' : 'measure' : '';
      return kind && (!blockers || blockers.some(b => b.kind === kind &&
        (!q.draftCustomerId || q.draftCustomerId === b.draftCustomerId) &&
        (!q.lineId || 'lineId' in b && q.lineId === b.lineId)));
    });
  });
}

function pendingHistory(turns: readonly AgentTurn[], revision: number, draftId: string, reviews: readonly string[]) {
  const failed = new Map<string, string>();
  const retries = new Map<string, Set<string>>();
  const last = turns && turns[turns.length - 1];
  let round: PendingQueue['round'] = null;
  const unnamed = new Map<string, number>();
  const raw = new Map<string, { q: PendingQuestion; turnId: string; active: boolean; review: string }>();
  let carry = new Map<string, string>();
  for (const turn of list(turns)) {
    // 只有上一轮仍在携带的未决问题可延续，断开后同文也属新题。
    const previous = carry;
    carry = new Map();
    const events = list(turn.events);
    if (turn.status === 'running' || events.some(e => e.kind === 'undo')) continue;
    const end = events.find(e => e.kind === 'end');
    if (!end || !end.payload || !safe(end.payload.revision) || end.payload.revision > revision) continue;
    const ids = Array.isArray(turn.materialIds) ? turn.materialIds : [];
    // 图先入单，文字可能随后失败。仅识别完成、未合并就中断的重试不能抵消旧漏图。
    const merged = turn.status === 'completed' || events.some(e => e.kind === 'step' && e.payload &&
      e.payload.id === 'merge' && (e.payload.state === 'done' || e.payload.state === 'needs_input'));
    const failures = new Map<number, string>();
    let asks: PendingQuestion[] = [];
    for (const e of events) {
      if (e.kind === 'questions' && e.payload) asks = list(e.payload.questions);
      if (e.kind !== 'step' || !e.payload) continue;
      const match = /^image-(\d+)$/.exec(e.payload.id);
      if (!match) continue;
      const index = Number(match[1]), id = text(ids[index]);
      if (!id) continue;
      if (e.payload.state === 'done' && merged) {
        failed.delete(id);
        failures.delete(index);
      } else if (e.payload.state === 'failed') {
        failed.set(id, turn.id);
        failures.set(index, id);
      }
    }
    if (turn.status !== 'completed') continue;
    const { roundReceipt: receipt } = end.payload, count = receipt && receipt.failedImageCount;
    // 未知图只认来源回合。另一批成功或已知材料重发都不能抵消它。
    if (count && safe(count) && count <= 9 && count > failures.size) {
      unnamed.set(turn.id, count - failures.size);
      // 缺少步骤的旧回执只关联同轮同数量的系统提醒，不由序号推测材料。
      for (const q of asks) {
        const m = /^第 ([1-9](?:、[1-9])*) 张图暂未识别成功，已保留在底部缩略图，可点选后重发。$/.exec(q.text);
        if (m && m[1].split('、').length === count) retries.set(q.text, new Set(failures.values()));
      }
    }
    // runtime 会逐轮原样携带重发提醒。只从真实失败步骤取得材料 ID。
    if (failures.size) {
      const indexes = [...failures.keys()].sort().map(i => i + 1);
      retries.set(`第 ${indexes.join('、')} 张图暂未识别成功，已保留在底部缩略图，可点选后重发。`, new Set(failures.values()));
    }
    for (const prompt of retries.keys()) {
      if (!asks.some(q => !q.customer && q.text === prompt && Array.isArray(q.options) && !q.options.length)) retries.delete(prompt);
    }
    const active = turn === last && end.payload.revision === revision;
    if (active) round = roundCounts(turn, receipt);
    // 只消解真正答题的唯一匹配选项。只读查询、预览和无关改动不算回答。
    if (events.some(e => e.kind === 'plan' && e.payload && Array.isArray(e.payload.steps) && e.payload.steps.some(s => s.id === 'edit' && s.text === '按你的回答改订单'))) {
      const matches = [...previous.values()].filter(k => raw.get(k)!.q.options.includes(turn.text));
      if (matches.length === 1) raw.delete(matches[0]);
    }
    for (const q of asks) {
      if (!text(q.text) || !Array.isArray(q.options)) continue;
      const ids = retries.get(q.text);
      if (ids && !q.customer && !q.lineId && !q.draftCustomerId && !q.conflictId && !q.options.length &&
        (!q.materialId || ids.has(q.materialId))) continue;
      const id = JSON.stringify([q.draftCustomerId, q.lineId, q.materialId, q.conflictId, q.customer, q.text, q.options]);
      const prior = raw.get(previous.get(id) || '');
      const turnId = prior && !reviews.includes(prior.review) ? prior.turnId : turn.id;
      const instance = JSON.stringify([turnId, id]);
      // 同一题连续携带的末轮也纳入核对凭据，防止回放历史时提前消解上一轮。
      const review = JSON.stringify([draftId, 'question', turnId, id, ...(turnId === turn.id ? [] : [turn.id])]);
      carry.set(id, instance);
      raw.set(instance, { q, turnId, active, review });
    }
  }
  return { raw, round, failed, unnamed };
}

export function buildPendingQueue(draft: TripDraft | null, confirmed: boolean, turns: readonly AgentTurn[] = [],
  memory?: AgentMemoryResponse | null, reviews: readonly string[] = [], editing: readonly string[] = [], quote?: Quote | null): PendingQueue | null {
  if (!draft || confirmed || !text(draft.id) || !safe(draft.revision) || draft.revision < 0) return null;
  const { id: draftId, revision } = draft;
  const key = (...ids: string[]) => JSON.stringify([draftId, revision, ...ids]);
  const current = memory && memory.draftId === draftId && memory.revision === revision ? memory : undefined;
  if (current && current.confirmed) return null;
  const target = (c: LineRef) => key(c.draftCustomerId, c.lineId);
  const variants = new Set(list(current && current.catalogChoices).map(target));
  const off = new Set(list(current && current.catalogPrices).filter(c => c.status === 'discontinued').map(target));
  const blockers: Blocker[] = [], prices: PendingQueue['prices'] = [];
  const { raw, round, failed, unnamed } = pendingHistory(turns, revision, draftId, reviews);
  for (const [materialId, turnId] of failed) blockers.push({ kind: 'image', materialId, turnId, key: key('image', materialId) });
  const reviewed: string[] = [];
  function reviewable(blocker: Blocker, ...identity: unknown[]) {
    const review = JSON.stringify([draftId, blocker.kind, ...identity]);
    // 抽屉正修改的旧单位不再算已核实，也不重复弹题拦住本次空价保存。
    if (editing.includes(review)) return;
    if (reviews.includes(review)) reviewed.push(review);
    else blockers.push({ ...blocker, review });
  }
  for (const [turnId, count] of unnamed) for (let i = 0; i < count; i++) {
    reviewable({ kind: 'image', materialId: '', turnId, key: key('image', turnId, String(i)) }, turnId, i);
  }
  const failedImageCount = blockers.length;
  if (quote) blockers.push({ kind: 'quote', key: quote.key,
    message: quote.manual ? '信息已变，重新核对报价' : `${quote.product} · 恢复 ¥${quote.price}/${quote.targetUnit}` });
  const names = new Set<string>(), shops = new Set<string>(), lines = new Set<string>();
  const cards = new Map<string, ConflictCard>();
  let total = 0;
  const customers = list(draft.customers);
  const empty = customers.every(c => !text(c.customer) && !list(c.pendingConflicts).length &&
    list(c.items).every(l => (!text(l.unit) || l.unit === '箱') && ![l.product, l.quantity, l.price, l.brand, l.specification].some(text)));
  for (const shop of empty ? [] : customers) {
    const draftCustomerId = shop.id;
    if (!text(draftCustomerId)) return null;
    const name = normalizeMemoryText(text(shop.customer));
    for (const c of list(shop.pendingConflicts)) {
      if (!c.id || cards.has(c.id)) continue;
      cards.set(c.id, conflictCard(shop, c));
      blockers.push({ kind: 'conflict', draftCustomerId, lineId: c.lineId, conflictId: c.id, key: key('conflict', c.id) });
    }
    const items = list(shop.items);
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
      const before = reviewed.length;
      if (status === 'ambiguous' || variants.has(id)) add('variant');
      const reviewLine = (kind: 'measure' | 'stock') => reviewable({ kind, ...ref, key: key(kind, draftCustomerId, lineId) },
        draftCustomerId, shop.partyId, shop.partyId ? null : shop.customer, lineId, line.catalogProductId, line.catalogVariantId,
        line.product, line.brand, line.specification, line.quantity, line.unit);
      if (quantityMissing || !text(line.unit)) {
        if (!quote || quote.lineId !== lineId || quote.draftCustomerId !== draftCustomerId) add('measure');
      }
      else if (status === 'unit_mismatch' && priceCents === null) reviewLine('measure');
      if (status === 'discontinued' || off.has(id)) reviewLine('stock');
      if (priceCents === null && line.price != null && (typeof line.price !== 'string' || text(line.price))) add('amount');
      else if (priceCents === null) prices.push({ ...ref, key: key('price', draftCustomerId, lineId), reviews: reviewed.slice(before) });
      else if (!quantityMissing) {
        if (amountCents === null || !safe(total + amountCents)) add('amount');
        else total += amountCents;
      }
    }
  }
  const conflicts = [...cards.values()];
  const questions: PendingQuestion[] = [];
  for (const [id, { q, turnId, active, review }] of raw) {
    // 留下精确关联，只有冲突处理成功后才记入核对结果。不能按店名消除独立追问。
    const conflict = conflicts.find(c => sameConflict(q, c));
    if (conflict) {
      conflict.resolved.push(review);
      continue;
    }
    if (!remainingQuestions([q], [], active ? blockers : undefined).length) continue;
    const task = { kind: 'question' as const, turnId, key: key('question', id) };
    if (reviews.includes(review)) { reviewed.push(review); continue; }
    blockers.push(active && q.options.length ? task : { ...task, review });
    questions.push(q);
  }
  const order = Object.keys(labels) as Kind[];
  blockers.sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind));
  const blockerText = order.flatMap(kind => {
    const n = blockers.filter(b => b.kind === kind).length;
    return n ? [`${n} ${labels[kind]}`] : [];
  }).join(' · ');
  const blockerCount = blockers.length, priceCount = prices.length;
  const primary: PendingAction | null = blockerCount
    ? { stage: 1, action: 'openPending', tab: 'pending', label: blockerCount === 1 && blockers[0].kind === 'name'
      ? '补店名' : `开始核对（${blockerCount} 项）` }
    : priceCount ? { stage: 2, action: 'openPrices', tab: 'pending', label: `填单价（${priceCount} 样）` }
    : lines.size ? { stage: 3, action: 'previewInSheet', tab: 'pending', label: '预览出单' } : null;
  return { draftId, revision, round, customerCount: shops.size, lineCount: lines.size,
    knownTotalCents: total || null, knownTotalLabel: total ? '¥' + money(total) : priceCount ? '待填价' : '待核对',
    failedImageCount, blockers, blockerCount, blockerText, prices, priceCount, primary, conflicts, questions, reviewed };
}
