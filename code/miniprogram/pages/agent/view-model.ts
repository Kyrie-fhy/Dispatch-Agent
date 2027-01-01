import type { AgentEvent, AgentTurn, DeliveryCardState, DeliveryProgress, DeliveryProposal, PlanStep, Question,
  RoundReceiptSummary, StepState } from '../../core/agent';
import type { AgentMemoryResponse, CatalogCandidateItem, CatalogPriceItem } from '../../core/api-types';
import { normalizeMemoryText, type DraftPriceSuggestion } from '../../core/memory';
import { money, validTextPrice, yuanToCents } from '../../core/orders';
import type { ItemInput } from '../../core/orders';
import { buildPendingQueue, pendingLine, remainingQuestions, type PendingQuestion, type PendingQueue, type Quote } from './pending-queue';
import type { TripDraft } from '../../core/trips';
import { catalogHintText, lineMetaLabel, lineNameOnly, priceSourceLabel, productLabel, tripView } from '../order-view';

export type PictureView = { id: string; label: string; thumbPath: string };
export type CatalogPrice = CatalogPriceItem;
export type CatalogCandidate = CatalogCandidateItem;
export type CatalogCandidateView = { variantId: string; label: string; name: string; priceLabel: string; warn: boolean };
export type PriceOption = { cents: number; text: string; brand?: string; spec?: string };
export type PriceHint = { draftCustomerId: string; lineId: string; text: string; options: PriceOption[]; adoptable: boolean };
export type QuestionView = PendingQuestion & { key: string; longText: boolean };
export type StepView = PlanStep & { state: StepState; result?: string };
export type RoundReceiptRowView = {
  key: string;
  name: string;
  unnamed: boolean;
  metaText: string;
};
export type RoundReceiptView = {
  customerCount: number;
  sourceHeader: string;
  failedImageCount: number;
  items: RoundReceiptRowView[];
};


const modelUnavailableCodes = ['agent_model_unavailable', 'image_model_unavailable', 'voice_model_unavailable',
  'text_model_unavailable'];
const stepIcon: Record<StepState, string> = { pending: '○', running: '', done: '✓', needs_input: '！', failed: '✗', skipped: '–' };

export function samePriceValue(left: string | null, right: string | null): boolean {
  if (left === right) return true;
  if (left !== null && right !== null && validTextPrice(left) && validTextPrice(right)) {
    return yuanToCents(left) === yuanToCents(right);
  }
  return false;
}

export function lineEditFlags(quantity: string, unit: string, specification: string,
  originalUnit: string, originalSpecification: string, hadPrice: boolean) {
  const trimmedQty = quantity.trim();
  const minusDisabled = !/^[1-9]\d*$/.test(trimmedQty) || Number(trimmedQty) <= 1;
  const priceMayRecalculate = hadPrice
    && (unit.trim() !== originalUnit.trim() || specification.trim() !== originalSpecification.trim());
  return { minusDisabled, priceMayRecalculate };
}

export function sameName(left: string, right: string): boolean {
  return normalizeMemoryText(left) === normalizeMemoryText(right);
}

function normalizeSimilarCustomerName(value: string): string {
  return value.replace(/[,，.。()（）\s]/g, '').toLowerCase();
}

export function findSimilarDraftCustomer(draft: TripDraft, draftCustomerId: string, candidateName: string) {
  const target = normalizeSimilarCustomerName(candidateName.trim());
  if (!target) return null;
  for (const entry of draft.customers) {
    if (entry.id === draftCustomerId || !entry.customer.trim()) continue;
    const existing = normalizeSimilarCustomerName(entry.customer);
    if (!existing) continue;
    if (existing === target) return entry;
    const shorter = existing.length <= target.length ? existing : target;
    const longer = existing.length <= target.length ? target : existing;
    if (shorter.length >= 2 && longer.includes(shorter)) return entry;
  }
  return null;
}

export function customerItemsSummary(items: readonly ItemInput[]): string {
  const valid = items.filter(line => line.product || line.quantity || line.price || line.brand || line.specification);
  if (!valid.length) return '暂无货品明细';
  const names = valid.slice(0, 3).map(line =>
    `${lineNameOnly(line)}${line.quantity ? ` ${line.quantity}${line.unit || ''}` : ''}`);
  return `${names.join('、')}${valid.length > 3 ? '… ' : ' '}共 ${valid.length} 样`;
}

function shortDate(issuedAt: string): string {
  const date = new Date(issuedAt);
  if (Number.isNaN(date.getTime())) return '';
  return `${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

export function catalogCandidateView(candidate: CatalogCandidate): CatalogCandidateView {
  const name = [candidate.brand, candidate.product, candidate.specification].filter(Boolean).join(' ');
  const price = money(candidate.priceCents);
  const priced = candidate.unit ? `· ${candidate.unit} ¥${price}` : `· 库内 ¥${price}（未标单位）`;
  return { variantId: candidate.variantId, warn: candidate.status === 'discontinued',
    name: name || '未命名货品',
    priceLabel: candidate.unit ? `¥${price}/${candidate.unit}` : `库内 ¥${price}`,
    label: `${name} ${priced}${candidate.status === 'discontinued' ? ' · 已下架' : ''}` };
}

export function priceHintView(suggestion: DraftPriceSuggestion): PriceHint | null {
  const base = { draftCustomerId: suggestion.draftCustomerId, lineId: suggestion.lineId };
  if (suggestion.status === 'exact_match' || suggestion.status === 'unique_variant_match') {
    const variant = suggestion.status === 'unique_variant_match'
      ? [suggestion.brand, suggestion.spec].filter(Boolean).join(' ') : '';
    const options: PriceOption[] = [{ cents: suggestion.unitPriceCents, text: '沿用' }];
    let text = `上次${variant ? ` ${variant}` : ''} ¥${money(suggestion.unitPriceCents)}（${shortDate(suggestion.issuedAt)}）`;
    if (suggestion.previousDistinctPrice) {
      const earlier = suggestion.previousDistinctPrice;
      text += ` · 更早 ¥${money(earlier.unitPriceCents)}（${shortDate(earlier.issuedAt)}）`;
      options.push({ cents: earlier.unitPriceCents, text: `用 ¥${money(earlier.unitPriceCents)}` });
    }
    return { ...base, text, options, adoptable: true };
  }
  if (suggestion.status === 'ambiguous_variants') {
    return { ...base, text: '上次买过几种，选一种', adoptable: false,
      options: suggestion.candidates.map(candidate => ({
        cents: candidate.unitPriceCents,
        text: `${[candidate.brand, candidate.spec].filter(Boolean).join(' ') || '未写规格'} ¥${money(candidate.unitPriceCents)}`,
        brand: candidate.brand, spec: candidate.spec,
      })) };
  }
  return null;
}

export function roundReceiptView(raw: unknown): RoundReceiptView | null {
  if (!raw || typeof raw !== 'object') return null;
  const data = raw as Partial<RoundReceiptSummary>;
  if (typeof data.customerCount !== 'number' || !Number.isFinite(data.customerCount) || data.customerCount <= 0) return null;
  if (typeof data.sourceHeader !== 'string' || !Array.isArray(data.items) || !data.items.length) return null;
  const items: RoundReceiptRowView[] = [];
  for (let index = 0; index < data.items.length; index += 1) {
    const entry = data.items[index];
    if (!entry || typeof entry !== 'object') continue;
    const customer = typeof entry.customer === 'string' ? entry.customer.trim() : '';
    const unnamed = Boolean(entry.unnamed || !customer);
    const sourceText = typeof entry.sourceText === 'string' ? entry.sourceText.trim() : '';
    const added = typeof entry.added === 'number' && Number.isFinite(entry.added) ? entry.added : 0;
    const metaText = [sourceText, added > 0 ? `${added} 样` : ''].filter(Boolean).join(' · ');
    items.push({
      key: `${typeof entry.customerId === 'string' && entry.customerId ? entry.customerId : 'shop'}-${index}`,
      name: unnamed ? '未命名客户' : customer,
      unnamed,
      metaText,
    });
  }
  if (!items.length) return null;
  const failedImageCount = typeof data.failedImageCount === 'number' && Number.isFinite(data.failedImageCount) && data.failedImageCount > 0
    ? data.failedImageCount : 0;
  return {
    customerCount: data.customerCount,
    sourceHeader: data.sourceHeader.trim(),
    failedImageCount,
    items,
  };
}

function sourceName(source: ItemInput['priceSource']) {
  return source === 'customer_price' ? '客户价格' : source === 'customer_history' ? '上次成交' : priceSourceLabel(source);
}

export function agentTripView(preview: Parameters<typeof tripView>[0]) {
  const result = tripView(preview);
  for (const shop of result.customers) for (const line of shop.items) line.priceSourceLabel = sourceName(line.priceSource);
  return result;
}

export function previewTotals<T extends { totalCents: number; items: readonly { amountCents: number | null }[] }>(
  customers: readonly T[], totalCents: number,
) {
  const sum = (list: readonly T[], total: number) => {
    const pendingPrices = list.reduce((n, customer) =>
      n + customer.items.filter(line => line.amountCents === null).length, 0);
    const allPending = pendingPrices > 0 && pendingPrices === list.reduce((n, customer) => n + customer.items.length, 0);
    const amount = `¥${money(total)}`;
    return {
      pendingPrices, allPending, displayTotal: allPending ? '待填价' : amount,
      totalTitle: allPending ? '本趟待填价' : pendingPrices ? '已算金额' : '本趟预览总金额',
      totalLabel: allPending ? '待填价'
        : pendingPrices ? `已算金额 ${amount} · 含 ${pendingPrices} 项待补价` : `整趟订单金额 ${amount}`,
    };
  };
  return { ...sum(customers, totalCents),
    customers: customers.map(customer => ({ ...customer, ...sum([customer], customer.totalCents) })) };
}

export function view(turn: AgentTurn, revision: number, confirmed: boolean, last: boolean, latestPreview: boolean, confirmedPreviewId: string,
  delivery: DeliveryProgress | null, draft: TripDraft | null, thumbs: Record<string, string>, queue?: PendingQueue) {
  let plan: PlanStep[] = [];
  const progress = new Map<string, StepView>();
  const changes: string[] = [];
  let undone = false;
  let end: Extract<AgentEvent, { kind: 'end' }>['payload'] | undefined;
  let endCode = '';
  let preview: Extract<AgentEvent, { kind: 'preview' }>['payload']['preview'] | undefined;
  let questions: Question[] = [];
  let proposal: DeliveryProposal | undefined;
  let deliveryState: DeliveryCardState | undefined;
  let links: { draftCustomerId: string; spoken: string; label: string }[] = [];
  for (const event of turn.events) {
    if (event.kind === 'plan') plan = event.payload.steps;
    if (event.kind === 'step') {
      const previous = progress.get(event.payload.id);
      progress.set(event.payload.id, { text: previous?.text ?? '', ...event.payload });
    }
    if (event.kind === 'progress') {
      const { step, text, done } = event.payload;
      progress.set(String(step), { id: String(step), text, state: done ? 'done' : 'running' });
    }
    if (event.kind === 'preview') preview = event.payload.preview;
    if (event.kind === 'end') {
      end = event.payload;
      const code = (event.payload as unknown as { errorCode?: unknown }).errorCode;
      endCode = typeof code === 'string' ? code : '';
    }
    if (event.kind === 'change') changes.push(...event.payload.lines);
    if (event.kind === 'undo') undone = true;
    if (last && event.kind === 'questions' && event.payload && Array.isArray(event.payload.questions)) {
      questions = event.payload.questions.filter(q => q && typeof q.text === 'string' && Array.isArray(q.options));
    }
    if (event.kind === 'delivery_proposal') proposal = event.payload;
    if (event.kind === 'delivery_applied') deliveryState = event.payload.status;
    if (event.kind === 'customer_links') for (const link of event.payload.links) {
      if (link.merged) continue;
      const customer = draft?.customers.find(entry => entry.id === link.draftCustomerId);
      if (!customer || customer.partyId !== link.customerId) continue;
      links.push({ draftCustomerId: link.draftCustomerId, spoken: link.spoken,
        label: sameName(link.spoken, link.canonicalName) ? `${link.canonicalName}：已关联客户`
          : `${link.spoken} → ${link.canonicalName}` });
    }
  }
  if (!(last && !confirmed && !undone && turn.status === 'completed')) links = [];
  const hasUnnamedCustomer = Boolean(draft && draft.customers.some(customer => !(customer.customer || '').trim()));
  const showChoices = Boolean(last && !confirmed && turn.status === 'completed');
  const issued = Boolean(latestPreview && confirmed && preview && preview.previewId === confirmedPreviewId);
  const skipped = Boolean(preview && !issued &&
    (progress.get('confirm')?.state === 'skipped' || preview.revision !== revision || confirmed));
  if (issued || skipped) {
    progress.set('confirm', { id: 'confirm', text: '', state: issued ? 'done' : 'skipped',
      result: issued ? '已确认' : '修改完成后请重新生成预览。' });
    progress.set('issued', { id: 'issued', text: '', state: issued ? 'done' : 'skipped' });
  }
  if (!plan.length) plan = progress.size ? [...progress.values()] : turn.status === 'running' ?
    [{ id: 'intent', text: '看懂你的意思' }] : [];
  const shop = delivery?.shops.find(item => item.sheetId === proposal?.sheetId);
  const stale = !!proposal && !deliveryState && (!shop || shop.locked || delivery?.tripId !== proposal.tripId ||
    delivery.version !== proposal.version || delivery.statusRevision !== proposal.statusRevision);
  const checklist = plan.map(item => {
    const stored = progress.get(item.id);
    const state = stale && ['delivery-confirm', 'delivery-updated'].includes(item.id) ? 'skipped' : stored?.state ?? (turn.status === 'running' ? (!progress.size && item.id === 'intent' && !turn.events.length ? 'running' : 'pending')
      : turn.status === 'completed' && !skipped ? 'pending' : 'skipped');
    return { ...item, state, icon: stepIcon[state], result: stored?.result ?? '' };
  });
  const deliveryActive = Boolean(proposal && !stale && !deliveryState && turn.status === 'completed');
  const canAnswer = Boolean(last && (!confirmed || plan.some(step => step.id === 'delivery-check')) && !undone &&
    turn.status === 'completed' && end?.revision === revision);
  if (last && !confirmed) questions = canAnswer && queue ? questions.filter(q => queue.questions.includes(q)) : remainingQuestions(questions, []);
  const questionViews: QuestionView[] = questions.map((question, index) => ({
    ...question,
    key: `${turn.id}-${index}`,
    longText: question.text.length > 72 || question.text.includes('\n'),
  })).filter(question => !question.options.length || canAnswer);
  const canUndo = Boolean(!confirmed && !undone && !!changes.length && end?.revision === revision && turn.status !== 'running');
  const showNameCard = Boolean(canAnswer && !confirmed && hasUnnamedCustomer);
  const runningStepText = turn.status === 'running'
    ? checklist.find(item => item.state === 'running')?.text
      || checklist.find(item => item.state !== 'done' && item.state !== 'skipped')?.text
      || '正在整理…'
    : '';
  const reply = end && typeof end.text === 'string' ? end.text : '';
  const endText = reply.trim();
  const isGenericUpdateReply = (text: string) => text === '订单本已更新。' || text === '草稿已更新。';
  let summaryText = '';
  const addedCount = changes.reduce((sum, line) => {
    const match = /^新增 (\d+) 行$/.exec(line);
    return match ? sum + Number(match[1]) : sum;
  }, 0);
  if (turn.status !== 'running') {
    if (undone) summaryText = '这一步已撤回';
    else if (endText && !(isGenericUpdateReply(endText) && changes.length)) summaryText = endText;
    else if (changes.length) summaryText = addedCount > 0 ? `已记上 ${addedCount} 样货` : '已更新本单明细';
    else if (preview) summaryText = '送货单预览已准备好，核对后点确认出单';
    else if (proposal) summaryText = '已整理门店送货核对卡';
    else if (turn.status === 'failed' || turn.status === 'interrupted') summaryText = '这一步没跑完，可以把原消息放回输入框重试';
  }
  const blocked = !!preview && !skipped && latestPreview && !confirmed && (!queue || !!queue.blockerCount);
  if (blocked) summaryText = '还有待处理事项，请先核对再出单';
  const partial = turn.status === 'failed' && !!end && end.revision > turn.revision &&
    ['done', 'needs_input'].includes(progress.get('merge')?.state || '');
  const roundReceipt = !undone && turn.status !== 'running' ? roundReceiptView(end?.roundReceipt) : null;
  const materialIds = Array.isArray(turn.materialIds) ? turn.materialIds : [];
  const pictureItems: PictureView[] = materialIds.map((id, index) =>
    ({ id, label: `图 ${index + 1}`, thumbPath: thumbs[id] || '' }));
  const modelUnavailable = turn.status === 'failed' && modelUnavailableCodes.includes(endCode);
  return { id: turn.id, text: turn.text, pictures: materialIds.length, materialIds, pictureItems, modelUnavailable,
    checklist, questions: questionViews, changes, undone, issued, links, showChoices,
    status: turn.status, runningStepText, summaryText, roundReceipt, partial,
    reply: changes.length && isGenericUpdateReply(reply) ? '' : reply,
    elapsed: end?.elapsedMs === undefined ? '' : `用时 ${Math.max(1, Math.round(end.elapsedMs / 1000))} 秒`,
    canAnswer, showNameCard,
    canRetry: last && (turn.status === 'failed' || turn.status === 'interrupted'),
    canUndo,
    preview: preview ? { ...agentTripView(preview), id: preview.previewId,
      totalLabel: previewTotals(preview.customers, preview.totalCents).totalLabel,
      blocked, active: !blocked && !skipped && latestPreview && !confirmed && turn.status === 'completed' } : null,
    delivery: proposal ? { ...proposal, totalLabel: `¥${money(proposal.totalCents)}`, pendingLabel: proposal.pendingPriceNames.join('、'),
      active: deliveryActive, stale, notice: deliveryState === 'saved' ? '已保存修改' :
        deliveryState === 'completed' ? '已确认送达，应收已锁定' : deliveryState === 'cancelled' ? '已取消' : '' } : null,
  };
}

export function deliverySummaryView(progress: DeliveryProgress) {
  const unfinished = progress.shops.filter(shop => !shop.locked).map(shop => shop.customer);
  const totalCount = progress.shops.length;
  const deliveredCount = totalCount - unfinished.length;
  const allDelivered = totalCount > 0 && unfinished.length === 0;
  const knownTotalCents = progress.shops.reduce((sum, shop) => sum + shop.totalCents, 0);
  const pendingPricesTotal = progress.shops.reduce((sum, shop) => sum + shop.pendingPrices, 0);
  return { label: `本趟送货 · ${deliveredCount}/${totalCount} 家已送达`,
    unfinished, allDelivered, deliveredCount, totalCount, knownTotalCents, pendingPricesTotal,
    pillTitle: allDelivered ? '本趟已全部送达' : `送货中 · ${deliveredCount}/${totalCount} 家已送`,
    pillSub: knownTotalCents === 0 && pendingPricesTotal > 0 ? `待补价（${pendingPricesTotal} 项）`
      : `预计应收 ¥${money(knownTotalCents)}${pendingPricesTotal ? ` · ${pendingPricesTotal} 项待补价` : ''}`,
    shops: progress.shops.map(shop => ({ ...shop, description: `${shop.locked ? '已锁定应收' : '预计应收'} ¥${money(shop.totalCents)}` +
      (shop.pendingPrices ? ` · ${shop.pendingPrices} 项待补价` : '') })) };
}

// 单图和纯文字通常没有 roundReceipt。只借用有效录单回合的位置，金额和动作始终取当前草稿。
function latestRecord(turns: readonly AgentTurn[], revision: number) {
  return [...turns].reverse().find(turn => {
    if (!turn || !Array.isArray(turn.events)) return false;
    const events = turn.events;
    if (events.some(e => e.kind === 'undo' || e.kind === 'preview' ||
      e.kind === 'delivery_proposal' || e.kind === 'delivery_applied')) return false;
    const end = events.find(e => e.kind === 'end')?.payload;
    if (turn.status !== 'completed' && !(turn.status === 'failed' && end && end.revision > turn.revision &&
      events.some(e => e.kind === 'step' && e.payload.id === 'merge' && ['done', 'needs_input'].includes(e.payload.state)))) return false;
    return end && Number.isSafeInteger(end.revision) && end.revision <= revision && (roundReceiptView(end.roundReceipt) ||
      events.some(e => e.kind === 'change' && Array.isArray(e.payload.lines) && e.payload.lines.length));
  });
}

export function draftSummary(draft: TripDraft, turns: readonly AgentTurn[], memory: AgentMemoryResponse | null,
  candidateCustomerIds: ReadonlySet<string>, reviews?: readonly string[], editing?: readonly string[], quote?: Quote | null) {
  const queue = buildPendingQueue(draft, false, turns, memory, reviews, editing, quote);
  if (!queue || !Array.isArray(draft.customers) ||
    draft.customers.some(c => !c || !Array.isArray(c.items) || c.items.some(line => !line))) return null;
  const { customerCount, lineCount, priceCount: pendingCount, knownTotalLabel, blockerText } = queue;
  type SummaryLine = { id: string; product: string; nameOnly: string; metaLabel: string; quantity: string; unit: string;
    price: string; pending: boolean; priceSource: string; priceSourceLabel: string; discontinued: boolean;
    priceHint: string; catalogHint: string; secondaryText: string;
    catalogPriceCents: number | null; catalogPriceLabel: string; shortOriginalLabel: string; showStrikeOriginal: boolean;
    priceTagClass: string; showSourceBadge: boolean; showOriginText: boolean;
    subtotalCents: number | null; subtotalLabel: string;
    partyId: string | null; draftCustomerId: string; customerName: string;
    productMissing: boolean; unitMissing: boolean; quantityMissing: boolean };
  type SummaryCustomer = { id: string; name: string; unnamed: boolean; lines: SummaryLine[];
    linkedParty: boolean; canLinkParty: boolean; hasCandidateParty: boolean;
    sourceMaterialIds: string[];
    anchorId: string; lineCount: number; knownTotalCents: number; hasKnownAmount: boolean;
    pendingCount: number; missingQtyCount: number; allPending: boolean;
    knownTotalLabel: string; shortTotalLabel: string; noteText: string; showFootSubtotal: boolean };
  const catalogByLine = new Map((memory && memory.catalogPrices || []).map(price => [price.lineId, price]));
  const customers: SummaryCustomer[] = (customerCount ? draft.customers : []).map(customer => {
    let customerKnownCents = 0;
    const name = (customer.customer || '').trim();
    const lines: SummaryLine[] = customer.items.map(line => {
      const productMissing = !(line.product || '').trim();
      const metaLabel = lineMetaLabel(line);
      const catalog = catalogByLine.get(line.id);
      const discontinued = line.catalogStatus === 'discontinued' || catalog?.status === 'discontinued';
      const catalogHint = catalogHintText(line.priceHint, discontinued);
      const { priceCents, quantityMissing, amountCents } = pendingLine(line);
      if (!productMissing && amountCents !== null && Number.isSafeInteger(customerKnownCents + amountCents)) customerKnownCents += amountCents;
      const source = line.priceSource || '';
      const sourceLabel = sourceName(line.priceSource);
      const catalogPriceCents = catalog ? catalog.priceCents : null;
      const showStrikeOriginal = catalogPriceCents !== null && priceCents !== null
        && priceCents !== catalogPriceCents
        && ['customer_price', 'customer_history', 'manual'].includes(source);
      const priceTagClass = source === 'customer_price' || source === 'customer_history' ? 'price-tag-history'
        : source === 'catalog' ? 'price-tag-catalog' : source === 'manual' ? 'price-tag-manual' : '';
      const subtotalCents = !productMissing && Number(line.quantity) > 1 ? amountCents : null;
      return { id: line.id, product: productLabel(line) || '未命名货品', nameOnly: lineNameOnly(line),
        metaLabel, quantity: line.quantity, unit: line.unit,
        price: priceCents !== null ? '¥' + money(priceCents) : productMissing ? '缺品名' : '待填价',
        productMissing, pending: !productMissing && priceCents === null,
        priceSource: source, priceSourceLabel: sourceLabel,
        discontinued, priceHint: line.priceHint || '', catalogHint,
        catalogPriceCents, catalogPriceLabel: catalogPriceCents === null ? '' : `原价 ¥${money(catalogPriceCents)}`,
        shortOriginalLabel: catalogPriceCents === null ? '' : `原¥${money(catalogPriceCents)}`,
        showStrikeOriginal, priceTagClass,
        showSourceBadge: Boolean(sourceLabel) && source !== 'catalog',
        showOriginText: source === 'catalog',
        subtotalCents, subtotalLabel: subtotalCents === null ? '' : `小计 ¥${money(subtotalCents)}`,
        partyId: typeof customer.partyId === 'string' ? customer.partyId : null,
        draftCustomerId: customer.id, customerName: name || '未命名客户',
        unitMissing: !productMissing && !(line.unit || '').trim(), quantityMissing: !productMissing && quantityMissing,
        secondaryText: [metaLabel, catalogHint].filter(Boolean).join(' · ') };
    });
    const pendingCount = lines.filter(line => line.pending).length;
    const missingQtyCount = lines.filter(line => line.quantityMissing).length;
    const allPending = customerKnownCents === 0 && pendingCount > 0;
    const noteText = allPending
      ? (missingQtyCount ? `含 ${missingQtyCount} 样缺数量未计入` : '')
      : [pendingCount ? `含 ${pendingCount} 样待填价` : '',
        missingQtyCount ? `含 ${missingQtyCount} 样缺数量未计入` : ''].filter(Boolean).join(' · ');
    const unnamed = !name;
    const linkedParty = typeof customer.partyId === 'string';
    const canLinkParty = !unnamed && !linkedParty && !!(memory && memory.customers && memory.customers.length);
    const hasCandidateParty = !unnamed && !linkedParty && candidateCustomerIds.has(customer.id);
    return {
      id: customer.id, name: name || '未命名客户', unnamed, lines,
      linkedParty, canLinkParty, hasCandidateParty,
      sourceMaterialIds: customer.sourceMaterialIds ? [...customer.sourceMaterialIds] : [],
      anchorId: `sc-${customer.id}`, lineCount: lines.length,
      knownTotalCents: customerKnownCents, hasKnownAmount: customerKnownCents > 0,
      pendingCount, missingQtyCount, allPending,
      knownTotalLabel: customerKnownCents > 0 ? '¥' + money(customerKnownCents)
        : pendingCount ? '待填价' : '待核对',
      shortTotalLabel: customerKnownCents > 0 ? '¥' + money(customerKnownCents).replace(/\.00$/, '')
        : pendingCount ? '待填' : '待核对',
      noteText, showFootSubtotal: lines.length >= 4,
    };
  }).filter(customer => customer.lines.length);
  const discontinuedCount = customers.reduce((sum, customer) => sum + customer.lines.filter(line => line.discontinued).length, 0);
  const knownTotalCents = queue.knownTotalCents || 0;
  const hasKnownAmount = knownTotalCents > 0;
  const alertText = [pendingCount ? `${pendingCount} 样待填价` : '',
    discontinuedCount ? `${discontinuedCount} 样已下架，请查库存` : ''].filter(Boolean).join(' · ');
  const unnamedLineCounts = Object.fromEntries(customers.map(customer => [customer.id, customer.lineCount]));
  const unnamedCustomers = draft.customers.flatMap((customer, index) => (customer.customer || '').trim() || !unnamedLineCounts[customer.id]
    ? [] : [{ id: customer.id, label: `第 ${index + 1} 位客户`,
      materialIds: (customer.sourceMaterialIds || []).slice(0, 3),
      itemsSummary: customerItemsSummary(customer.items),
      sourceTextExcerpt: customer.sourceTextExcerpt || '' }]);
  const hasTodo = !!(blockerText || pendingCount);
  const record = queue.primary && latestRecord(turns, draft.revision);
  const reportId = record ? record.id : '';
  const reportAmount = hasKnownAmount ? `已算 ${knownTotalLabel}` : knownTotalLabel;
  const onlyUnits = queue.blockerCount && queue.blockers.every(b => b.kind === 'measure') &&
    customers.reduce((n, c) => n + c.lines.filter(l => l.unitMissing && !l.quantityMissing).length, 0) === queue.blockerCount;
  const stageText = onlyUnits ? `${queue.blockerCount} 样缺单位` : blockerText || (pendingCount ? `${pendingCount} 样待填价` : lineCount ? '单价齐全，可直接出单' : '');
  const missingOrders = queue.blockers.flatMap(task => {
    if (task.kind !== 'image') return [];
    const round = turns.findIndex(turn => turn.id === task.turnId);
    const picture = task.materialId ? turns[round]?.materialIds.indexOf(task.materialId) : -1;
    const label = `第 ${round + 1} 轮` + (picture >= 0 ? ` · 第 ${picture + 1} 张` : ' · 请逐张核对');
    return [{ key: task.key, materialId: task.materialId, label }];
  });
  const mentionIds = new Set((memory && memory.mentions || []).map(item => item.draftCustomerId));
  const catalogCovered = new Set((memory && memory.catalogChoices || []).map(item => `${item.draftCustomerId}:${item.lineId}`));
  const names = new Map(draft.customers.map(c => [c.id, (c.customer || '').trim()]));
  const products = new Map<string, SummaryLine>(customers.flatMap(c => c.lines.map(l => [`${c.id}:${l.id}`, l] as const)));
  const hints = { variant: '候选未加载', measure: '核对数量与单位', stock: '已下架，核库存',
    amount: '核对数量与单价', product: '缺品名' };
  const pendingItems = queue.blockers.flatMap(blocker => {
    const kind = blocker.kind;
    if (kind === 'conflict' || kind === 'name' || kind === 'question' || kind === 'quote') return [];
    const draftCustomerId = 'draftCustomerId' in blocker ? blocker.draftCustomerId : '';
    const lineId = 'lineId' in blocker ? blocker.lineId : '';
    const materialId = kind === 'image' ? blocker.materialId : '';
    if (kind === 'customer' && mentionIds.has(draftCustomerId)) return [];
    const ref = `${draftCustomerId}:${lineId}`;
    if (kind === 'variant' && catalogCovered.has(ref)) return [];
    const customer = names.get(draftCustomerId) || '未命名客户';
    const line = products.get(ref);
    const product = line ? line.product : '';
    const reviewLabel = !blocker.review ? '' : kind === 'stock' ? '已核实库存'
      : kind === 'image' ? '已核对并补录' : '确认按' + line?.unit + '计价';
    const detail = kind === 'image' ? (materialId ? '请核对原图，再单独重发' : `第 ${turns.findIndex(t => t.id === blocker.turnId) + 1} 轮，请重传或核对补录`)
      : kind === 'customer' ? '选店信息未加载'
      : kind === 'duplicate' ? '改店名、关联客户或回助手补充'
      : kind === 'measure' && reviewLabel ? `${customer} · 库内单位不符，核对后手填价`
      : lineId ? `${customer} · ${hints[kind]}` : '回到助手补充或移除空店';
    const title = kind === 'image' ? '图片未识别'
      : kind === 'customer' ? `「${customer}」待确认`
      : kind === 'variant' ? `${product}待选款`
      : kind === 'duplicate' ? `${customer} · 重名` : line && reviewLabel ? `${product} · ${line.quantity} ${line.unit}` : product || `${customer} 无货品`;
    return [{ key: blocker.key, reviewLabel, kind, draftCustomerId, lineId, materialId, title, detail }];
  });
  const hasMeasure = queue.blockers.some(b => b.kind === 'measure');
  const hasMissingUnit = customers.some(c => c.lines.some(l => l.unitMissing));
  const pendingTabCount = queue.blockerCount || queue.priceCount;
  return { queue, customers, hasLines: lineCount > 0, customerCount, lineCount,
    unnamedCount: unnamedCustomers.length, pendingCount, discontinuedCount, knownTotalCents, knownTotalLabel, hasKnownAmount,
    hasTodo, todoText: stageText,
    alertText, unnamedCustomers, unnamedLineCounts, pendingConflicts: queue.conflicts,
    reportTurnId: reportId, reportAmount, stageText, missingOrders, partial: record?.status === 'failed',
    currentItem: pendingItems.find(i => i.key === queue.blockers[0]?.key) || null,
    pendingItems, pendingTabCount, hasMeasure, hasMissingUnit,
    label: `当前整单 · ${customerCount} 家 ${lineCount} 样` };
}
