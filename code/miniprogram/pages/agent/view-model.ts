import type { AgentEvent, AgentTurn, DeliveryCardState, DeliveryProgress, DeliveryProposal, PlanStep, Question,
  RoundReceiptSummary, StepState } from '../../core/agent';
import type { DraftPriceSuggestion } from '../../core/memory';
import { lineAmount, money, nullablePrice, validTextPrice, yuanToCents } from '../../core/orders';
import type { ItemInput } from '../../core/orders';
import { textOrderQuestions } from '../../core/text-order';
import type { TripDraft } from '../../core/trips';
import { catalogHintText, lineMetaLabel, lineNameOnly, priceSourceLabel, productLabel, tripView } from '../order-view';

export type PictureView = { id: string; label: string; thumbPath: string };
export type CatalogPrice = { draftCustomerId: string; lineId: string; variantId: string; priceCents: number;
  unit: string | null; status: 'active' | 'discontinued' };
export type CatalogCandidate = { productId: string; variantId: string; product: string; brand: string; specification: string;
  unit: string | null; priceCents: number; status: 'active' | 'discontinued' };
export type CatalogCandidateView = { variantId: string; label: string; name: string; priceLabel: string; warn: boolean };
export type PriceOption = { cents: number; text: string; brand?: string; spec?: string };
export type PriceHint = { draftCustomerId: string; lineId: string; text: string; options: PriceOption[]; adoptable: boolean };
export type QuestionView = Question & { missingCustomer: boolean; key: string; longText: boolean };
export type TodoLine = { lineId: string; draftCustomerId: string; customerName: string; productName: string;
  quantity: string; unit: string };
export type TodoGroup = { key: 'missingUnit' | 'missingQuantity' | 'pendingPrice'; title: string; count: number;
  items: TodoLine[]; visible: TodoLine[]; moreCount: number; expanded: boolean; firstLineId: string };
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

// 模型不可用时才提示「我的」页应急表单；普通业务报错不引导离开对话。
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

// 只用于展示判断，规则与 core/memory 的 normalizeMemoryText 保持一致。
export function sameName(left: string, right: string): boolean {
  const clean = (value: string) => value.replace(/[！-～]/g, character => String.fromCharCode(character.charCodeAt(0) - 0xfee0))
    .trim().replace(/\s+/g, ' ').toLowerCase();
  return clean(left) === clean(right);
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

// 缺项追问已由「本轮待处理清单卡」「待填店名卡」「选门店卡」承接时，旧文本黄卡一律不再刷出。
function fieldQuestionCovered(question: Question, draft: TripDraft | null): boolean {
  if (!draft || question.options.length > 0) return false;
  const text = question.text;
  if (text.includes('请补齐') && /单位|数量/.test(text) && !/货品|品牌|规格/.test(text)) return true;
  if (text.includes('请填写客户名称') || text.includes('客户名称')) return true;
  if (text.includes('请选择已有客户或明确新建') || text.includes('是哪家熟客？')) return true;
  return false;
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

export function view(turn: AgentTurn, revision: number, confirmed: boolean, last: boolean, latestPreview: boolean, confirmedPreviewId: string,
  delivery: DeliveryProgress | null, draft: TripDraft | null, thumbs: Record<string, string>) {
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
      // 服务端在结束事件里带上 errorCode，但旧客户端类型没声明，按未知字段安全读取。
      const code = (event.payload as unknown as { errorCode?: unknown }).errorCode;
      endCode = typeof code === 'string' ? code : '';
    }
    if (event.kind === 'change') changes.push(...event.payload.lines);
    if (event.kind === 'undo') undone = true;
    if (event.kind === 'questions') questions = event.payload.questions;
    if (event.kind === 'delivery_proposal') proposal = event.payload;
    if (event.kind === 'delivery_applied') deliveryState = event.payload.status;
    if (event.kind === 'customer_links') for (const link of event.payload.links) {
      if (link.merged) continue;
      const customer = draft?.customers.find(entry => entry.id === link.draftCustomerId);
      if (!customer || customer.partyId !== link.customerId) continue;
      links.push({ draftCustomerId: link.draftCustomerId, spoken: link.spoken,
        label: sameName(link.spoken, link.canonicalName) ? `${link.canonicalName}：认出熟客`
          : `${link.spoken} → ${link.canonicalName}` });
    }
  }
  if (!(last && !confirmed && !undone && turn.status === 'completed')) links = [];
  const hasUnnamedCustomer = Boolean(draft && draft.customers.some(customer => !customer.customer.trim()));
  questions = questions.filter(question => !fieldQuestionCovered(question, draft));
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
  // 只有最后一轮展开追问；历史回合全部收敛，最新一轮里过期的带选项确认卡也不再占屏。
  const questionViews: QuestionView[] = !last ? [] : questions.map((question, index) => ({
    ...question,
    missingCustomer: question.text.includes('客户名称'),
    key: `${turn.id}-${index}`,
    longText: question.text.length > 72 || question.text.includes('\n'),
  })).filter(question => !question.options.length || canAnswer);
  const canUndo = Boolean(!confirmed && !undone && !!changes.length && end?.revision === revision && turn.status !== 'running');
  const showNameCard = Boolean(canAnswer && !confirmed && hasUnnamedCustomer);
  const allDelivered = Boolean(delivery && delivery.shops.length > 0 && delivery.shops.every(shop => shop.locked));
  const showDeliveryFooter = Boolean(last && confirmed && turn.status === 'completed' && !deliveryActive);
  const runningStepText = turn.status === 'running'
    ? checklist.find(item => item.state === 'running')?.text
      || checklist.find(item => item.state !== 'done' && item.state !== 'skipped')?.text
      || '正在整理…'
    : '';
  const endText = (end?.text ?? '').trim();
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
  const showChangeList = Boolean(changes.length) && turn.status !== 'running';
  // 7.4-fix-2：整理过程明细默认一律收起（无论是否已出单或条数多少），按需点击展开。
  const collapsibleChanges = Boolean(changes.length > 0);
  const roundReceipt = !undone && turn.status !== 'running' ? roundReceiptView(end?.roundReceipt) : null;
  const materialIds = turn.materialIds ?? [];
  const pictureItems: PictureView[] = materialIds.map((id, index) =>
    ({ id, label: `图 ${index + 1}`, thumbPath: thumbs[id] ?? '' }));
  const modelUnavailable = turn.status === 'failed' && modelUnavailableCodes.includes(endCode);
  return { id: turn.id, text: turn.text, pictures: materialIds.length, materialIds, pictureItems, modelUnavailable,
    checklist, questions: questionViews, changes, undone, issued, links, showChoices,
    status: turn.status, runningStepText, summaryText, roundReceipt, showChangeList, collapsibleChanges,
    reply: changes.length && isGenericUpdateReply(end?.text ?? '') ? '' : end?.text ?? '',
    elapsed: end?.elapsedMs === undefined ? '' : `用时 ${Math.max(1, Math.round(end.elapsedMs / 1000))} 秒`,
    canAnswer, showNameCard, showDeliveryFooter, allDelivered,
    canRetry: last && (turn.status === 'failed' || turn.status === 'interrupted'),
    canUndo,
    preview: preview ? { ...tripView(preview), id: preview.previewId,
      active: !skipped && latestPreview && !confirmed && turn.status === 'completed' } : null,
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

export function draftSummary(draft: TripDraft, pending: number, choiceCount = 0, catalogChoiceCount = 0,
  catalogPrices: CatalogPrice[] = [], memoryCustomerCount = 0, candidateCustomerIds: ReadonlySet<string> = new Set()) {
  type SummaryLine = { id: string; product: string; nameOnly: string; metaLabel: string; quantity: string; unit: string;
    price: string; pending: boolean; priceSource: string; priceSourceLabel: string; discontinued: boolean;
    priceHint: string; catalogHint: string; secondaryText: string;
    catalogPriceCents: number | null; catalogPriceLabel: string; shortOriginalLabel: string; showStrikeOriginal: boolean;
    priceTagClass: string; showSourceBadge: boolean; showOriginText: boolean;
    subtotalCents: number | null; subtotalLabel: string;
    partyId: string | null; draftCustomerId: string; customerName: string;
    unitMissing: boolean; quantityMissing: boolean };
  type SummaryCustomer = { id: string; name: string; unnamed: boolean; lines: SummaryLine[];
    linkedParty: boolean; canLinkParty: boolean; hasCandidateParty: boolean;
    sourceMaterialIds: string[];
    anchorId: string; lineCount: number; knownTotalCents: number; hasKnownAmount: boolean;
    pendingCount: number; missingQtyCount: number; allPending: boolean;
    knownTotalLabel: string; shortTotalLabel: string; noteText: string; showFootSubtotal: boolean };
  const catalogByLine = new Map(catalogPrices.map(price => [price.lineId, price]));
  const customers: SummaryCustomer[] = draft.customers.map(customer => {
    const lines: SummaryLine[] = customer.items
      .filter(line => line.product || line.quantity || line.price || line.brand || line.specification)
      .map(line => {
        const metaLabel = lineMetaLabel(line);
        const discontinued = line.catalogStatus === 'discontinued';
        const catalogHint = catalogHintText(line.priceHint, discontinued);
        const price = nullablePrice(line.price);
        const priceCents = price === null ? NaN : yuanToCents(price);
        const source = line.priceSource ?? '';
        const sourceLabel = priceSourceLabel(line.priceSource);
        const catalog = catalogByLine.get(line.id);
        const catalogPriceCents = catalog ? catalog.priceCents : null;
        const showStrikeOriginal = catalogPriceCents !== null && price !== null && validTextPrice(price)
          && priceCents !== catalogPriceCents
          && ['customer_price', 'customer_history', 'manual'].includes(source);
        const priceTagClass = source === 'customer_price' || source === 'customer_history' ? 'price-tag-history'
          : source === 'catalog' ? 'price-tag-catalog' : source === 'manual' ? 'price-tag-manual' : '';
        const quantityText = line.quantity.trim();
        const quantityMissing = !/^[1-9]\d*$/.test(quantityText);
        const subtotalCents = price !== null && validTextPrice(price) && !quantityMissing && Number(quantityText) > 1
          ? lineAmount(Number(quantityText), priceCents) : null;
        return { id: line.id, product: productLabel(line) || '未命名货品', nameOnly: lineNameOnly(line),
          metaLabel, quantity: line.quantity, unit: line.unit,
          price: price === null ? '待填价' : validTextPrice(price) ? '¥' + money(priceCents) : '¥' + price,
          pending: price === null,
          priceSource: source, priceSourceLabel: sourceLabel,
          discontinued, priceHint: line.priceHint ?? '', catalogHint,
          catalogPriceCents, catalogPriceLabel: catalogPriceCents === null ? '' : `原价 ¥${money(catalogPriceCents)}`,
          shortOriginalLabel: catalogPriceCents === null ? '' : `原¥${money(catalogPriceCents)}`,
          showStrikeOriginal, priceTagClass,
          showSourceBadge: Boolean(sourceLabel) && source !== 'catalog',
          showOriginText: source === 'catalog',
          subtotalCents, subtotalLabel: subtotalCents === null ? '' : `小计 ¥${money(subtotalCents)}`,
          partyId: typeof customer.partyId === 'string' ? customer.partyId : null,
          draftCustomerId: customer.id, customerName: customer.customer.trim() || '未命名客户',
          unitMissing: !line.unit.trim(), quantityMissing,
          secondaryText: [metaLabel, catalogHint].filter(Boolean).join(' · ') };
      });
    let customerKnownCents = 0;
    for (const line of customer.items) {
      if (!(line.product || line.quantity || line.price || line.brand || line.specification)) continue;
      const price = nullablePrice(line.price);
      const quantity = line.quantity.trim();
      if (price === null || !validTextPrice(price) || !/^[1-9]\d*$/.test(quantity)) continue;
      customerKnownCents += lineAmount(Number(quantity), yuanToCents(price)) ?? 0;
    }
    const pendingCount = lines.filter(line => line.pending).length;
    const missingQtyCount = lines.filter(line => line.quantityMissing).length;
    const allPending = customerKnownCents === 0 && pendingCount > 0;
    const noteText = allPending
      ? (missingQtyCount ? `含 ${missingQtyCount} 样缺数量未计入` : '')
      : [pendingCount ? `含 ${pendingCount} 样待填价` : '',
        missingQtyCount ? `含 ${missingQtyCount} 样缺数量未计入` : ''].filter(Boolean).join(' · ');
    const unnamed = !customer.customer.trim();
    const linkedParty = typeof customer.partyId === 'string';
    const canLinkParty = !unnamed && !linkedParty && memoryCustomerCount > 0;
    const hasCandidateParty = !unnamed && !linkedParty && candidateCustomerIds.has(customer.id);
    return {
      id: customer.id, name: customer.customer || '未命名客户', unnamed, lines,
      linkedParty, canLinkParty, hasCandidateParty,
      sourceMaterialIds: customer.sourceMaterialIds ? [...customer.sourceMaterialIds] : [],
      anchorId: `sc-${customer.id}`, lineCount: lines.length,
      knownTotalCents: customerKnownCents, hasKnownAmount: customerKnownCents > 0,
      pendingCount, missingQtyCount, allPending,
      knownTotalLabel: customerKnownCents > 0 ? '¥' + money(customerKnownCents)
        : (pendingCount > 0 ? '待填价' : '¥0.00'),
      shortTotalLabel: customerKnownCents > 0 ? '¥' + money(customerKnownCents).replace(/\.00$/, '')
        : (pendingCount > 0 ? '待填' : '¥0'),
      noteText, showFootSubtotal: lines.length >= 4,
    };
  }).filter(customer => customer.lines.length);
  const lines = customers.reduce((sum, customer) => sum + customer.lines.length, 0);
  const issues = pending || (lines ? textOrderQuestions(draft).reduce((sum, customer) => sum + customer.issues.length, 0) : 0);
  const pendingCount = customers.reduce((sum, customer) => sum + customer.lines.filter(line => line.pending).length, 0);
  const discontinuedCount = customers.reduce((sum, customer) => sum + customer.lines.filter(line => line.discontinued).length, 0);
  let knownTotalCents = 0;
  for (const customer of draft.customers) for (const line of customer.items) {
    if (!(line.product || line.quantity || line.price || line.brand || line.specification)) continue;
    const price = nullablePrice(line.price);
    const quantity = line.quantity.trim();
    if (price === null || !validTextPrice(price) || !/^[1-9]\d*$/.test(quantity)) continue;
    knownTotalCents += lineAmount(Number(quantity), yuanToCents(price)) ?? 0;
  }
  const hasKnownAmount = knownTotalCents > 0;
  const knownTotalLabel = hasKnownAmount ? '¥' + money(knownTotalCents)
    : (pendingCount > 0 ? '待填价' : '¥0.00');
  const alertText = [pendingCount ? `${pendingCount} 样待填价` : '',
    discontinuedCount ? `${discontinuedCount} 样已下架，请查库存` : ''].filter(Boolean).join(' · ');
  const unnamedCustomers = draft.customers.flatMap((customer, index) => customer.customer.trim()
    ? [] : [{ id: customer.id, label: `第 ${index + 1} 位客户`,
      materialIds: (customer.sourceMaterialIds ?? []).slice(0, 3),
      itemsSummary: customerItemsSummary(customer.items),
      sourceTextExcerpt: customer.sourceTextExcerpt ?? '' }]);
  const unnamedLineCounts: Record<string, number> = {};
  for (const customer of draft.customers) {
    unnamedLineCounts[customer.id] = customer.items.filter(line =>
      line.product || line.quantity || line.price || line.brand || line.specification).length;
  }
  const pendingConflicts = draft.customers.flatMap(customer => (customer.pendingConflicts ?? []).map(conflict => {
    const line = customer.items.find(item => item.id === conflict.lineId);
    const customerName = customer.customer.trim() || '未命名客户';
    const label = [conflict.brand, conflict.product, conflict.specification].filter(Boolean).join(' ') || conflict.product;
    const existingQty = line?.quantity || conflict.existingQuantity;
    const existingUnit = line?.unit || conflict.existingUnit || conflict.unit;
    const incomingUnit = conflict.unit || existingUnit;
    const existingDesc = existingQty ? `${existingQty}${existingUnit ? ` ${existingUnit}` : ''}` : '未填数量';
    const incomingDesc = conflict.quantity ? `${conflict.quantity}${incomingUnit ? ` ${incomingUnit}` : ''}` : '未填数量';
    const validQty = /^[1-9]\d*$/.test(conflict.quantity) && Boolean(incomingUnit);
    const canReplace = validQty && conflict.quantity !== existingQty;
    const canAdd = validQty && /^[1-9]\d*$/.test(existingQty);
    return {
      id: conflict.id, customerName, label,
      text: `「${customerName} · ${label}」订单本里已有 ${existingDesc}，新图是 ${incomingDesc}，要怎么处理？`,
      canReplace, canAdd,
      replaceLabel: canReplace ? `改成 ${conflict.quantity} ${incomingUnit}` : '',
      addLabel: canAdd ? `加上 ${conflict.quantity} ${incomingUnit}` : '',
    };
  }));
  const unnamedCount = customers.filter(customer => customer.unnamed).length;
  const todoParts = [pendingConflicts.length ? `${pendingConflicts.length} 处图片冲突待确认` : '',
    unnamedCount ? `${unnamedCount} 家待填店名` : '',
    choiceCount ? `${choiceCount} 家待确认客户` : '',
    catalogChoiceCount ? `${catalogChoiceCount} 样待选款` : '',
    pendingCount ? `${pendingCount} 样待填价` : '',
    discontinuedCount ? `${discontinuedCount} 样已下架` : ''].filter(Boolean);
  const hasTodo = todoParts.length > 0;
  return { customers, hasLines: lines > 0, customerCount: customers.length, lineCount: lines,
    unnamedCount, pendingCount, discontinuedCount, knownTotalCents, knownTotalLabel, hasKnownAmount,
    todoParts, hasTodo, todoText: hasTodo ? todoParts.join(' · ') : '单价齐全，可直接出单',
    alertText, unnamedCustomers, unnamedLineCounts, pendingConflicts,
    label: `当前整单 · ${customers.length} 家 ${lines} 样${issues ? `，${issues} 处待确认` : ''}` };
}

export function buildTodoChecklist(draft: TripDraft, expanded: Set<string> = new Set()): TodoGroup[] {
  const buckets: Record<TodoGroup['key'], TodoLine[]> = { missingUnit: [], missingQuantity: [], pendingPrice: [] };
  const titles: Record<TodoGroup['key'], string> = {
    missingUnit: '缺计价单位', missingQuantity: '缺有效数量', pendingPrice: '待填单价' };
  for (const customer of draft.customers) for (const line of customer.items) {
    if (!line.product.trim()) continue;
    const row: TodoLine = { lineId: line.id, draftCustomerId: customer.id,
      customerName: customer.customer.trim() || '未命名客户', productName: lineNameOnly(line),
      quantity: line.quantity, unit: line.unit };
    if (!line.unit.trim()) buckets.missingUnit.push(row);
    if (!/^[1-9]\d*$/.test(line.quantity.trim())) buckets.missingQuantity.push(row);
    if (nullablePrice(line.price) === null) buckets.pendingPrice.push(row);
  }
  return (Object.keys(titles) as TodoGroup['key'][]).flatMap(key => {
    const items = buckets[key];
    if (!items.length) return [];
    const open = expanded.has(key);
    return [{ key, title: titles[key], count: items.length, items,
      visible: open ? items : items.slice(0, 3), moreCount: Math.max(0, items.length - 3),
      expanded: open, firstLineId: items[0].lineId }];
  });
}
