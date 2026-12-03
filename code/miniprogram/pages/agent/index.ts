import type { AgentEvent, AgentStatus, AgentTurn, DeliveryCardState, DeliveryProgress, DeliveryProposal, DirectIntent, PlanStep, Question, RoundReceiptSummary, StepState } from '../../core/agent';
import { resolveCustomerMention, type CustomerAlias, type CustomerMention, type DraftPriceSuggestion } from '../../core/memory';
import { lineAmount, money, nullablePrice, validTextPrice, yuanToCents } from '../../core/orders';
import type { ItemInput } from '../../core/orders';
import { materialImagePattern, Material, MaterialSource } from '../../core/materials';
import { textOrderLimit, textOrderQuestions } from '../../core/text-order';
import type { PendingImageConflict, TripDraft, TripPreview } from '../../core/trips';
import { emptyCustomer, mergePendingConflicts } from '../../core/trips';
import { agentSession, clearAgentSession } from '../../services/agent-session';
import { newId } from '../../services/ids';
import { chooseMaterial, chooseMaterials, clearMaterialPreviewCache, downloadMaterialPreview, forgetStaged,
  materialInfo, sameMaterial, stagedMaterials, stageMaterial, transferMaterial } from '../../services/materials';
import { readVoiceFile, startVoiceRecording, transcribeVoice, VoiceFileError, VoicePermissionError } from '../../services/voice';
import { revokeSession, wechatCode, WorkspaceError, workspaceRequest } from '../../services/workspace';
import { errorMessage, catalogHintText, catalogReferencePrices, lineMetaLabel, lineNameOnly, parseBatchSpokenPrices,
  parseSingleSpokenPrice, priceSourceLabel, productLabel, tripView } from '../order-view';

type Conversation = { draft: TripDraft; draftConfirmed: boolean; confirmedPreviewId?: string | null; turns: AgentTurn[]; delivery?: DeliveryProgress | null };
type PollResult = { status: AgentStatus; events: AgentEvent[] };
type Attachment = { id: string; name: string; thumbPath?: string; order?: number };
type UploadQueueItem = { localId: string; name: string; localPath: string; progress: number;
  status: 'uploading' | 'failed'; error?: string; source?: MaterialSource; materialId?: string; order: number };
type PictureView = { id: string; label: string; thumbPath: string };
type VoiceFile = { draft: TripDraft; path: string };
type CatalogPrice = { draftCustomerId: string; lineId: string; variantId: string; priceCents: number;
  unit: string | null; status: 'active' | 'discontinued' };
type AgentMemory = { draftId: string; revision: number; confirmed: boolean; customers: { id: string; name: string }[];
  aliases?: CustomerAlias[];
  mentions: { draftCustomerId: string; resolution: CustomerMention }[]; prices: DraftPriceSuggestion[];
  catalogChoices?: CatalogChoice[]; catalogPrices?: CatalogPrice[] };
type ChoiceView = { draftCustomerId: string; spoken: string; remember: boolean;
  candidates: { id: string; name: string }[]; hint: string };
type CatalogCandidate = { productId: string; variantId: string; product: string; brand: string; specification: string;
  unit: string | null; priceCents: number; status: 'active' | 'discontinued' };
type CatalogChoice = { draftCustomerId: string; lineId: string; status: 'ambiguous'; priceHint: string | null;
  candidates: CatalogCandidate[] };
type CatalogCandidateView = { variantId: string; label: string; name: string; priceLabel: string; warn: boolean };
type CatalogChoiceView = { draftCustomerId: string; lineId: string; customerName: string; lineLabel: string; hint: string;
  candidates: CatalogCandidateView[] };
type PriceUpdate = { draftCustomerId: string; lineId: string; product: string; beforePrice: string | null;
  beforeSource: string | null; price: string | null; priceSource: string | null; text: string };
type CatalogChoiceResult = { revision: number; item: ItemInput; priceUpdates: PriceUpdate[] };
type CustomerMerge = 'append' | 'keep_existing';
type ChoiceResult = { revision: number; remembered: boolean | null; rememberIssue?: string; priceUpdates?: PriceUpdate[] };
type ChoicePayload = { draftCustomerId: string; choice: 'existing'; customerId: string; remember: boolean; merge?: CustomerMerge }
  | { draftCustomerId: string; choice: 'new' }
  | { draftCustomerId: string; choice: 'unlink'; spoken: string };
type PriceOption = { cents: number; text: string; brand?: string; spec?: string };
type PriceHint = { draftCustomerId: string; lineId: string; text: string; options: PriceOption[]; adoptable: boolean };
type PriceAdoptLine = { draftCustomerId: string; lineId: string; unitPriceCents: number;
  variant?: { brand: string; spec: string } };
type QuestionView = Question & { missingCustomer: boolean; key: string; longText: boolean };
type PriceDrawerRow = { lineId: string; draftCustomerId: string; customerName: string; showCustomer: boolean;
  productName: string; quantity: string; unit: string; price: string; metaLabel: string; discontinued: boolean;
  refButtons: { value: string; label: string }[]; showSpec: boolean;
  inputQuantity: string; inputUnit: string; inputSpecification: string;
  originalQuantity: string; originalUnit: string; originalSpecification: string;
  partyId: string | null; catalogVariantId: string | null; product: string; brand: string; rememberRegular: boolean };
type TodoLine = { lineId: string; draftCustomerId: string; customerName: string; productName: string;
  quantity: string; unit: string };
type TodoGroup = { key: 'missingUnit' | 'missingQuantity' | 'pendingPrice'; title: string; count: number;
  items: TodoLine[]; visible: TodoLine[]; moreCount: number; expanded: boolean; firstLineId: string };
type LineEdit = { quantity: string; unit: string; specification?: string };
type LineEditSheet = { draftCustomerId: string; lineId: string; customerName: string; productName: string;
  quantity: string; unit: string; specification: string;
  originalQuantity: string; originalUnit: string; originalSpecification: string;
  hadPrice: boolean; originalPrice: string | null;
  priceMayRecalculate: boolean; minusDisabled: boolean; error: string };
type UndoDeleteBar = { text: string; lineId: string };
type DeletedLine = { draftCustomerId: string; customer: string; partyId: string | null;
  lineIndex: number; line: ItemInput; sourceMaterialIds?: string[]; sourceTextExcerpt?: string;
  pendingConflicts?: PendingImageConflict[] };
type DrawerVoiceTarget = '' | 'row' | 'batch';
type DrawerVoicePhase = '' | '准备录音' | '录音中' | '正在识别';
type PriceEditSheet = { draftCustomerId: string; lineId: string; customerName: string; productName: string;
  quantity: string; unit: string; price: string; originalPrice: string; catalogPriceCents: number | null; catalogPriceText: string;
  partyId: string | null; originalPriceSource: string; remember: boolean; forgetRegular: boolean; error: string;
  createAndRemember: boolean; rememberTouched: boolean;
  openedRevision: number };
type LinkPartySheet = { draftCustomerId: string; spoken: string; candidates: { id: string; name: string }[];
  quickList: { id: string; name: string }[]; remember: boolean; hasMoreCustomers: boolean };
type SheetPreviewCustomer = ReturnType<typeof tripView>['customers'][number] & {
  pendingPrices: number; allPending: boolean; displayTotal: string };
type SheetPreview = Omit<ReturnType<typeof tripView>, 'customers'> & {
  id: string; pendingPrices: number; allPending: boolean; displayTotal: string;
  customers: SheetPreviewCustomer[] };
type CustomerSheet = { id: string; label: string; value: string; materialIds: string[]; itemsSummary: string;
  sourceTextExcerpt: string };
const draftConflicts = ['draft_changed', 'draft_confirmed', 'draft_not_found', 'preview_not_found', 'material_draft_changed'];
const choiceConflicts = ['draft_changed', 'draft_confirmed', 'draft_not_found', 'agent_busy', 'customer_already_linked',
  'customer_not_linked', 'draft_customer_not_found'];
const priceConflicts = ['draft_changed', 'draft_confirmed', 'draft_not_found', 'agent_busy',
  'price_suggestion_changed', 'price_not_suggested'];
const catalogConflicts = ['draft_changed', 'draft_confirmed', 'draft_not_found', 'agent_busy',
  'catalog_choice_changed', 'draft_line_not_found'];
const imageLimit = 9;
const uploadConcurrency = 3;
// 模型不可用时才提示「我的」页应急表单；普通业务报错不引导离开对话。
const modelUnavailableCodes = ['agent_model_unavailable', 'image_model_unavailable', 'voice_model_unavailable',
  'text_model_unavailable'];
const samplePrompts = ['“把缺单位的全按袋”', '“老王的虾丸改成180”', '“看看还差什么没填”'];
const commonUnits = ['箱', '袋', '件', '盒', '包', '斤'];
const priceGuideStorageKey = 'dispatch-ux-71-price-guide-dismissed';
const priceSheetConflicts = ['draft_changed', 'draft_confirmed', 'draft_not_found', 'agent_busy',
  'customer_not_linked', 'draft_line_not_found'];

function samePriceValue(left: string | null, right: string | null): boolean {
  if (left === right) return true;
  if (left !== null && right !== null && validTextPrice(left) && validTextPrice(right)) {
    return yuanToCents(left) === yuanToCents(right);
  }
  return false;
}

function lineEditFlags(quantity: string, unit: string, specification: string,
  originalUnit: string, originalSpecification: string, hadPrice: boolean) {
  const trimmedQty = quantity.trim();
  const minusDisabled = !/^[1-9]\d*$/.test(trimmedQty) || Number(trimmedQty) <= 1;
  const priceMayRecalculate = hadPrice
    && (unit.trim() !== originalUnit.trim() || specification.trim() !== originalSpecification.trim());
  return { minusDisabled, priceMayRecalculate };
}

// 只用于展示判断，规则与 core/memory 的 normalizeMemoryText 保持一致。
function sameName(left: string, right: string): boolean {
  const clean = (value: string) => value.replace(/[！-～]/g, character => String.fromCharCode(character.charCodeAt(0) - 0xfee0))
    .trim().replace(/\s+/g, ' ').toLowerCase();
  return clean(left) === clean(right);
}

const AMBIGUOUS_SAME_NAME_MESSAGE = '存在多个同名熟客，请先在门店抬头点「关联熟客」手动指定';

async function resolveOrCreatePartyId(
  directory: { customers: { id: string; name: string }[]; aliases: CustomerAlias[] },
  customerName: string,
  token: string,
): Promise<string> {
  const resolved = resolveCustomerMention(directory, customerName);
  if (resolved.status === 'resolved') return resolved.customerId;
  try {
    const created = await workspaceRequest<{ customer: { id: string; name: string } }>('POST', '/customers',
      token, { requestId: newId(), name: customerName });
    return created.customer.id;
  } catch (error) {
    if (!(error instanceof WorkspaceError) || error.code !== 'customer_already_exists') throw error;
    const list = await workspaceRequest<{ customers: { id: string; name: string }[] }>('GET', '/customers', token);
    const matches = list.customers.filter(customer => sameName(customer.name, customerName));
    if (matches.length === 1) return matches[0].id;
    if (matches.length > 1) throw new Error(AMBIGUOUS_SAME_NAME_MESSAGE);
    throw error;
  }
}

function normalizeSimilarCustomerName(value: string): string {
  return value.replace(/[,，.。()（）\s]/g, '').toLowerCase();
}

function findSimilarDraftCustomer(draft: TripDraft, draftCustomerId: string, candidateName: string) {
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

function customerItemsSummary(items: readonly ItemInput[]): string {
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

function catalogCandidateView(candidate: CatalogCandidate): CatalogCandidateView {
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

function priceHintView(suggestion: DraftPriceSuggestion): PriceHint | null {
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

const stepIcon: Record<StepState, string> = { pending: '○', running: '', done: '✓', needs_input: '！', failed: '✗', skipped: '–' };
type StepView = PlanStep & { state: StepState; result?: string };

type RoundReceiptRowView = {
  key: string;
  name: string;
  unnamed: boolean;
  metaText: string;
};
type RoundReceiptView = {
  customerCount: number;
  sourceHeader: string;
  failedImageCount: number;
  items: RoundReceiptRowView[];
};

function roundReceiptView(raw: unknown): RoundReceiptView | null {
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

function view(turn: AgentTurn, revision: number, confirmed: boolean, last: boolean, latestPreview: boolean, confirmedPreviewId: string,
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

function deliverySummaryView(progress: DeliveryProgress) {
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

function draftSummary(draft: TripDraft, pending: number, choiceCount = 0, catalogChoiceCount = 0,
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

function buildTodoChecklist(draft: TripDraft, expanded: Set<string> = new Set()): TodoGroup[] {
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

function applyNavTitle(title: string) {
  if (typeof wx.setNavigationBarTitle === 'function') wx.setNavigationBarTitle({ title });
}

Page({
  data: {
    signedIn: false, busy: false, polling: false, confirmed: false, error: '', text: '', textOrderLimit,
    samplePrompts,
    authGate: '' as '' | 'activation' | 'disabled', activationCode: '', disabledMessage: '',
    turns: [] as ReturnType<typeof view>[], attachments: [] as Attachment[], uploadQueue: [] as UploadQueueItem[],
    materialThumbs: {} as Record<string, string>, pendingMaterial: '', uploadLabel: '',
    draftsAvailable: false, scrollTo: '', voicePhase: '', voiceRetry: false, inputMode: 'text' as 'text' | 'voice',
    readyImages: [] as Attachment[], uploadRows: [] as (MaterialSource & { id?: string; local: boolean })[],
    draftSummary: null as ReturnType<typeof draftSummary> | null, issuedCard: false, revokeFailed: false,
    deliverySummary: null as ReturnType<typeof deliverySummaryView> | null, navTitle: '录单助手', focusInput: false, imageLimit,
    voiceCorrectionHint: '', canClearTrip: false,
    choices: [] as ChoiceView[], memoryNames: [] as string[], rememberOff: {} as Record<string, boolean>,
    memoryFailed: false, notice: '', priceHints: {} as Record<string, PriceHint>, adoptableCount: 0,
    catalogChoices: [] as CatalogChoiceView[],
    memoryCustomers: [] as { id: string; name: string }[], quickCustomers: [] as { id: string; name: string }[],
    priceDrawerOpen: false, priceDrawerRows: [] as PriceDrawerRow[], priceDrawerError: '', priceDrawerFocusId: '',
    orderSheetOpen: false, orderSheetMounted: false, orderSheetTab: 'all' as 'all' | 'pending', orderSheetStep: 'list' as 'list' | 'preview',
    orderSheetScrollTop: 0, orderSheetFocusId: '', orderSheetSettled: false, activeJumpCustomerId: '',
    activePriceLineId: '', activePriceRow: null as PriceDrawerRow | null, activePriceIndex: -1,
    activePriceInput: '', quickPriceFocus: false,
    priceDrawerFilledCount: 0, quickPriceActionLabel: '下一项',
    expandedQuestions: {} as Record<string, boolean>,
    expandedChangeTurns: {} as Record<string, boolean>,
    sheetPreview: null as SheetPreview | null,
    priceDrawerDirty: false,
    drawerVoiceTarget: '' as DrawerVoiceTarget, drawerVoiceLineId: '', drawerVoicePhase: '' as DrawerVoicePhase,
    priceFlash: {} as Record<string, boolean>,
    swipedLineId: '', undoDeleteBar: null as UndoDeleteBar | null,
    todoChecklist: [] as TodoGroup[], todoTotalCount: 0, todoTurnId: '',
    priceGuideDismissed: false, showPriceGuide: false,
    commonUnits,
    editingLineId: '', lineEdit: { quantity: '', unit: '', specification: '' } as LineEdit, lineEditError: '',
    lineEditSheet: null as LineEditSheet | null, lineEditSheetRender: null as LineEditSheet | null,
    lineEditKeyboardHeight: 0,
    priceEditSheet: null as PriceEditSheet | null, priceEditSheetRender: null as PriceEditSheet | null,
    priceEditFocus: false, priceEditKeyboardHeight: 0,
    customerSheet: null as CustomerSheet | null, customerSheetRender: null as CustomerSheet | null,
    customerSheetFocus: false, customerSheetKeyboardHeight: 0,
    linkPartySheet: null as LinkPartySheet | null, linkPartySheetRender: null as LinkPartySheet | null,
    inlineCustomerDrafts: {} as Record<string, string>,
  },
  draft: null as TripDraft | null,
  turns: [] as AgentTurn[],
  generation: 0,
  drawerVoiceRunId: 0,
  imageOrder: 0,
  visible: false,
  timer: null as ReturnType<typeof setTimeout> | null,
  orderSheetTimer: null as ReturnType<typeof setTimeout> | null,
  customerSheetTimer: null as ReturnType<typeof setTimeout> | null,
  linkPartySheetTimer: null as ReturnType<typeof setTimeout> | null,
  priceSheetTimer: null as ReturnType<typeof setTimeout> | null,
  priceEditFocusTimer: null as ReturnType<typeof setTimeout> | null,
  lineEditSheetTimer: null as ReturnType<typeof setTimeout> | null,
  noticeTimer: null as ReturnType<typeof setTimeout> | null,
  lastChoiceResult: null as ChoiceResult | null,
  drawerVoiceCapture: null as ReturnType<typeof startVoiceRecording> | null,
  drawerHighlightTimer: null as ReturnType<typeof setTimeout> | null,
  undoDeleteTimer: null as ReturnType<typeof setTimeout> | null,
  lineTouch: null as { lineId: string; x: number; y: number } | null,
  deletedLine: null as DeletedLine | null,
  confirmedPreviewId: '',
  delivery: null as DeliveryProgress | null,
  memory: null as AgentMemory | null,
  pending: new Map<string, string>(),
  voiceCapture: null as ReturnType<typeof startVoiceRecording> | null,
  voiceFile: null as VoiceFile | null,
  voiceMeta: null as { rawText: string; corrections: { from: string; to: string }[] } | null,
  discardVoice: false,
  pauseUpload: false,
  retiredToken: '',
  uploadSequence: 0,
  activeUploads: new Set<string>(),
  thumbPromises: new Map<string, Promise<string | undefined>>(),
  thumbFailures: new Set<string>(),
  thumbErrorRetried: new Set<string>(),
  thumbLoading: false,

  onShow(): Promise<void> | undefined {
    this.visible = true;
    if (!agentSession.token) {
      // 其他标签页收到停用提示后切回助手页，也要保留同一个停用态。
      const disabledMessage = agentSession.disabledMessage;
      if (this.data.signedIn) this.clear();
      if (disabledMessage) {
        agentSession.disabledMessage = disabledMessage;
        this.setData({ authGate: 'disabled', disabledMessage, activationCode: '', error: '' });
      }
      return;
    }
    this.setData({ signedIn: true, authGate: '', activationCode: '', disabledMessage: '' });
    const priceGuideDismissed = this.readPriceGuideDismissed();
    if (priceGuideDismissed !== this.data.priceGuideDismissed) this.setData({ priceGuideDismissed });
    if (!this.data.busy) return this.run(() => this.reload());
  },

  noop() {},

  clearSheetTimers() {
    if (this.orderSheetTimer !== null) clearTimeout(this.orderSheetTimer);
    if (this.customerSheetTimer !== null) clearTimeout(this.customerSheetTimer);
    if (this.linkPartySheetTimer !== null) clearTimeout(this.linkPartySheetTimer);
    if (this.priceSheetTimer !== null) clearTimeout(this.priceSheetTimer);
    if (this.priceEditFocusTimer !== null) clearTimeout(this.priceEditFocusTimer);
    if (this.lineEditSheetTimer !== null) clearTimeout(this.lineEditSheetTimer);
    if (this.noticeTimer !== null) clearTimeout(this.noticeTimer);
    this.orderSheetTimer = null;
    this.customerSheetTimer = null;
    this.linkPartySheetTimer = null;
    this.priceSheetTimer = null;
    this.priceEditFocusTimer = null;
    this.lineEditSheetTimer = null;
    this.noticeTimer = null;
  },

  setTempNotice(text: string) {
    if (this.noticeTimer !== null) clearTimeout(this.noticeTimer);
    this.setData({ notice: text });
    this.noticeTimer = setTimeout(() => {
      this.noticeTimer = null;
      if (this.data.notice === text) this.setData({ notice: '' });
    }, 4000);
  },

  clearTempNotice() {
    if (this.noticeTimer !== null) clearTimeout(this.noticeTimer);
    this.noticeTimer = null;
    if (this.data.notice) this.setData({ notice: '' });
  },

  resetDrawerVoice() {
    this.drawerVoiceRunId += 1;
    const capture = this.drawerVoiceCapture;
    this.drawerVoiceCapture = null;
    if (capture) capture.cancel();
    if (this.drawerHighlightTimer !== null) clearTimeout(this.drawerHighlightTimer);
    this.drawerHighlightTimer = null;
    if (this.data.drawerVoiceTarget || this.data.drawerVoicePhase || this.data.drawerVoiceLineId ||
      Object.keys(this.data.priceFlash).length) {
      this.setData({ drawerVoiceTarget: '', drawerVoiceLineId: '', drawerVoicePhase: '', priceFlash: {} });
    }
  },

  resetUndoDelete() {
    if (this.undoDeleteTimer !== null) clearTimeout(this.undoDeleteTimer);
    this.undoDeleteTimer = null;
    this.deletedLine = null;
    if (this.data.undoDeleteBar) this.setData({ undoDeleteBar: null });
  },

  quickPriceResetPatch() {
    return { activePriceLineId: '', activePriceRow: null as PriceDrawerRow | null, activePriceIndex: -1,
      activePriceInput: '', quickPriceFocus: false };
  },

  countFilledDrawerRows(rows: PriceDrawerRow[]): number {
    return rows.filter(row => row.price.trim() !== '').length;
  },

  hasOtherUnfilledRow(rows: PriceDrawerRow[], currentIndex: number): boolean {
    return rows.some((row, index) => index !== currentIndex && row.price.trim() === '');
  },

  quickPriceActionLabelFor(rows: PriceDrawerRow[], index: number, dirty: boolean): string {
    if (index < 0) return '下一项';
    if (this.hasOtherUnfilledRow(rows, index)) return '下一项';
    const price = rows[index]?.price.trim() ?? '';
    return price || dirty ? '完成并保存' : '完成';
  },

  resetQuickPriceBar() {
    if (!this.data.activePriceLineId && !this.data.activePriceRow && !this.data.quickPriceFocus) return;
    this.setData(this.quickPriceResetPatch());
  },

  closeQuickPriceBar() {
    this.resetQuickPriceBar();
  },

  onHide() {
    this.visible = false;
    this.stopPolling();
    this.clearTempNotice();
    this.clearSheetTimers();
    this.resetDrawerVoice();
    this.resetUndoDelete();
    this.resetQuickPriceBar();
    this.lineTouch = null;
    if (this.data.swipedLineId) this.setData({ swipedLineId: '' });
    if (!this.data.orderSheetOpen && this.data.orderSheetMounted) {
      this.setData({ orderSheetMounted: false, orderSheetTab: 'all', orderSheetStep: 'list', sheetPreview: null,
        priceDrawerRows: [], orderSheetSettled: false });
    }
    if (!this.data.customerSheet && this.data.customerSheetRender) this.setData({ customerSheetRender: null });
    if (!this.data.linkPartySheet && this.data.linkPartySheetRender) this.setData({ linkPartySheetRender: null });
    if (!this.data.priceEditSheet && this.data.priceEditSheetRender) this.setData({ priceEditSheetRender: null });
    if (!this.data.lineEditSheet && this.data.lineEditSheetRender) this.setData({ lineEditSheetRender: null });
    if (this.data.priceEditFocus) this.setData({ priceEditFocus: false });
    this.voiceCapture?.cancel();
    this.pauseUpload = true;
  },

  onUnload() {
    this.onHide();
    const token = agentSession.token;
    this.clear();
    for (const session of [token, this.retiredToken]) if (session) void revokeSession(session).catch(() => {});
  },

  clear() {
    this.generation++;
    this.stopPolling();
    this.clearSheetTimers();
    this.resetDrawerVoice();
    this.resetUndoDelete();
    this.lineTouch = null;
    clearAgentSession();
    clearMaterialPreviewCache();
    this.activeUploads.clear();
    this.thumbPromises.clear();
    this.thumbFailures.clear();
    this.thumbErrorRetried.clear();
    this.thumbLoading = false;
    this.draft = null;
    this.turns = [];
    this.pending.clear();
    this.voiceFile = null;
    this.voiceMeta = null;
    this.confirmedPreviewId = '';
    this.delivery = null;
    this.memory = null;
    this.setData({ signedIn: false, busy: false, polling: false, confirmed: false, draftsAvailable: false,
      error: '', text: '', turns: [], attachments: [], uploadQueue: [], materialThumbs: {},
      readyImages: [], uploadRows: [], pendingMaterial: '', canClearTrip: false,
      authGate: '', activationCode: '', disabledMessage: '',
      scrollTo: '', draftSummary: null, deliverySummary: null, navTitle: '录单助手', focusInput: false,
      issuedCard: false, voiceRetry: false, inputMode: 'text', revokeFailed: !!this.retiredToken,
      voiceCorrectionHint: '', choices: [], memoryNames: [], rememberOff: {}, memoryFailed: false, notice: '', priceHints: {}, adoptableCount: 0,
      catalogChoices: [], memoryCustomers: [], quickCustomers: [], priceDrawerOpen: false, priceDrawerRows: [],
      priceDrawerError: '', priceDrawerFocusId: '', orderSheetOpen: false, orderSheetMounted: false, orderSheetTab: 'all', orderSheetStep: 'list',
      orderSheetScrollTop: 0, orderSheetFocusId: '', orderSheetSettled: false, activeJumpCustomerId: '',
      activePriceLineId: '', activePriceRow: null, activePriceIndex: -1, activePriceInput: '', quickPriceFocus: false,
      priceDrawerFilledCount: 0, quickPriceActionLabel: '下一项',
      expandedQuestions: {}, expandedChangeTurns: {},
      sheetPreview: null, priceDrawerDirty: false, customerSheet: null, customerSheetRender: null,
      linkPartySheet: null, linkPartySheetRender: null, inlineCustomerDrafts: {},
      drawerVoiceTarget: '', drawerVoiceLineId: '', drawerVoicePhase: '', priceFlash: {},
      swipedLineId: '', undoDeleteBar: null,
      todoChecklist: [], todoTotalCount: 0, todoTurnId: '',
      editingLineId: '', lineEdit: { quantity: '', unit: '', specification: '' }, lineEditError: '',
      lineEditSheet: null, lineEditSheetRender: null, lineEditKeyboardHeight: 0,
      priceEditSheet: null, priceEditSheetRender: null, priceEditFocus: false,
      priceEditKeyboardHeight: 0, customerSheetFocus: false, customerSheetKeyboardHeight: 0 });
    applyNavTitle('录单助手');
  },

  async run(action: () => Promise<void>) {
    if (this.data.busy) return;
    const generation = this.generation;
    this.setData({ busy: true, error: '' });
    try { await action(); }
    catch (error) { if (generation === this.generation) this.showError(error); }
    finally { if (generation === this.generation) this.setData({ busy: false }); }
  },

  showError(error: unknown) {
    if (error instanceof WorkspaceError && error.status === 403 && error.code === 'account_disabled') {
      const disabledMessage = error.message || '当前账号已暂停使用，请联系管理员';
      this.clear();
      agentSession.disabledMessage = disabledMessage;
      this.setData({ authGate: 'disabled', disabledMessage, activationCode: '', error: '' });
      return;
    }
    if (error instanceof WorkspaceError && error.status === 401) {
      this.clear();
      this.setData({ error: '登录已失效，请重新登录。' });
    } else this.setData({ error: errorMessage(error) });
  },

  login() {
    if (agentSession.token || this.retiredToken) return;
    return this.run(async () => {
      const generation = this.generation;
      const code = await wechatCode();
      let result: { token: string; remarkName?: string };
      try {
        result = await workspaceRequest<{ token: string; remarkName?: string }>('POST', '/session/wechat', '', { code });
      } catch (error) {
        if (error instanceof WorkspaceError && error.status === 403 && error.code === 'activation_required') {
          // 首次开通不当成报错，安静切到输码界面。
          this.setData({ authGate: 'activation', activationCode: '', disabledMessage: '', error: '' });
          return;
        }
        if (error instanceof WorkspaceError && error.status === 403 && error.code === 'account_disabled') {
          const disabledMessage = error.message || '当前账号已暂停使用，请联系管理员';
          this.clear();
          agentSession.disabledMessage = disabledMessage;
          this.setData({ authGate: 'disabled', disabledMessage, activationCode: '', error: '' });
          return;
        }
        throw error;
      }
      const { token } = result;
      if (!/^[A-Za-z0-9_-]{43}$/.test(token)) throw new Error('服务未返回有效的登录凭证，请重试');
      if (generation !== this.generation) { void revokeSession(token).catch(() => {}); return; }
      agentSession.token = token;
      agentSession.remarkName = result.remarkName ?? '';
      agentSession.disabledMessage = '';
      this.setData({ signedIn: true, authGate: '', activationCode: '', disabledMessage: '', error: '' });
      await this.reload();
    });
  },

  onActivationInput(event: WechatMiniprogram.Input) {
    this.setData({ activationCode: event.detail.value, error: '' });
  },

  clearActivationCode(): void {
    if (this.data.busy) return;
    this.setData({ activationCode: '', error: '' });
  },

  submitActivation() {
    if (agentSession.token || this.retiredToken) return;
    const activationCode = this.data.activationCode.trim();
    if (!activationCode) {
      this.setData({ error: '请输入开通码' });
      return;
    }
    return this.run(async () => {
      const generation = this.generation;
      // wx.login 的 code 只能用一次，输码后重新取一枚全新凭证再提交。
      const code = await wechatCode();
      let result: { token: string; remarkName?: string };
      try {
        result = await workspaceRequest<{ token: string; remarkName?: string }>('POST', '/session/wechat', '',
          { code, activationCode });
      } catch (error) {
        if (error instanceof WorkspaceError && error.status === 403 && error.code === 'activation_required') {
          this.setData({ authGate: 'activation', error: error.message || '请输入管理员提供的开通码完成开通' });
          return;
        }
        if (error instanceof WorkspaceError && error.status === 403 &&
            (error.code === 'invalid_activation_code' || error.code === 'activation_rate_limited')) {
          // 留在输码态，保留已填内容，只换一条清楚的错因。
          this.setData({ authGate: 'activation', error: error.message || '开通码无效或已被使用，请联系管理员核对' });
          return;
        }
        if (error instanceof WorkspaceError && error.status === 403 && error.code === 'account_disabled') {
          const disabledMessage = error.message || '当前账号已暂停使用，请联系管理员';
          this.clear();
          agentSession.disabledMessage = disabledMessage;
          this.setData({ authGate: 'disabled', disabledMessage, activationCode: '', error: '' });
          return;
        }
        throw error;
      }
      const { token } = result;
      if (!/^[A-Za-z0-9_-]{43}$/.test(token)) throw new Error('服务未返回有效的登录凭证，请重试');
      if (generation !== this.generation) { void revokeSession(token).catch(() => {}); return; }
      agentSession.token = token;
      agentSession.remarkName = result.remarkName ?? '';
      agentSession.disabledMessage = '';
      this.setData({ signedIn: true, authGate: '', activationCode: '', disabledMessage: '', error: '' });
      await this.reload();
    });
  },

  cancelActivation() {
    if (this.data.busy) return;
    this.setData({ authGate: '', activationCode: '', disabledMessage: '', error: '' });
  },

  logout() {
    if (this.data.busy) return;
    this.retiredToken = agentSession.token || this.retiredToken;
    this.clear();
    return this.run(async () => {
      await revokeSession(this.retiredToken);
      this.retiredToken = '';
      this.setData({ revokeFailed: false });
    });
  },

  async reload(scrollToLatest?: boolean): Promise<void> {
    const token = agentSession.token;
    if (!token) return;
    const generation = this.generation;
    const { draft, draftConfirmed, confirmedPreviewId, turns, delivery } = await workspaceRequest<Conversation>('GET', '/agent/conversation', token);
    if (generation !== this.generation || token !== agentSession.token) return;
    const hadDraft = Boolean(this.draft);
    const sameTrip = !this.draft || this.draft.id === draft.id;
    const changedMode = this.data.confirmed !== draftConfirmed;
    this.draft = draft;
    this.turns = turns;
    this.confirmedPreviewId = confirmedPreviewId ?? '';
    this.delivery = delivery ?? null;
    const active = this.turns.find(turn => turn.status === 'running');
    const target = agentSession.deliveryCustomer;
    agentSession.deliveryCustomer = null;
    const prefill = draftConfirmed && target?.tripId === draft.id && !this.data.text.trim();
    if (changedMode || !sameTrip) {
      this.voiceFile = null;
      this.voiceMeta = null;
      this.clearSheetTimers();
      this.resetDrawerVoice();
      this.resetUndoDelete();
      this.lineTouch = null;
      this.clearTempNotice();
      // 换趟才丢弃缩略图；本趟录单确认出单只是切送货态，保留原图避免气泡图闪烁重下。
      if (!sameTrip) {
        this.thumbFailures.clear();
        this.thumbErrorRetried.clear();
      }
    }
    this.setData({ confirmed: draftConfirmed, draftsAvailable: true, polling: !!active,
      ...(changedMode || !sameTrip ? { text: '', attachments: [], uploadQueue: [],
        materialThumbs: sameTrip && changedMode ? this.data.materialThumbs : {},
        readyImages: [], uploadRows: [],
        pendingMaterial: '', voiceRetry: false, inputMode: 'text', voiceCorrectionHint: '',
        orderSheetOpen: false, orderSheetMounted: false, orderSheetTab: 'all', orderSheetStep: 'list', sheetPreview: null,
        orderSheetScrollTop: 0, orderSheetFocusId: '', orderSheetSettled: false, activeJumpCustomerId: '', customerSheet: null, customerSheetRender: null,
        linkPartySheet: null, linkPartySheetRender: null,
        customerSheetFocus: false, customerSheetKeyboardHeight: 0,
        activePriceLineId: '', activePriceRow: null, activePriceIndex: -1, activePriceInput: '', quickPriceFocus: false,
        priceDrawerFilledCount: 0, quickPriceActionLabel: '下一项',
        expandedQuestions: {}, expandedChangeTurns: {},
        editingLineId: '', lineEdit: { quantity: '', unit: '', specification: '' }, lineEditError: '',
        lineEditSheet: null, lineEditSheetRender: null, lineEditKeyboardHeight: 0,
        priceEditSheet: null, priceEditSheetRender: null, priceEditFocus: false, priceEditKeyboardHeight: 0,
        priceDrawerOpen: false, priceDrawerRows: [], priceDrawerDirty: false, priceDrawerError: '', priceDrawerFocusId: '' } : {}),
      ...(prefill ? { text: `${target.name}：`, focusInput: !active, inputMode: 'text' } : { focusInput: false }) });
    await this.loadMemory(draft, draftConfirmed, generation, token);
    if (generation !== this.generation || token !== agentSession.token) return;
    this.render(scrollToLatest ?? (!hadDraft || !sameTrip || changedMode));
    if (active) this.schedule();
    if (!draftConfirmed) void this.syncMaterials(draft, generation);
  },

  async loadMemory(draft: TripDraft, confirmed: boolean, generation: number, token: string) {
    if (confirmed) {
      this.memory = null;
      this.setData({ memoryFailed: false });
      return;
    }
    try {
      const memory = await workspaceRequest<AgentMemory>('GET', `/agent/memory?draftId=${draft.id}`, token);
      if (generation !== this.generation || token !== agentSession.token || this.draft?.id !== draft.id) return;
      this.memory = memory;
      this.setData({ memoryFailed: false });
    } catch {
      if (generation !== this.generation || token !== agentSession.token) return;
      this.setData({ memoryFailed: true });
    }
  },

  render(scrollToLatest = false) {
    const revision = this.draft?.revision ?? -1;
    const preview = [...this.turns].reverse().find(turn => turn.events.some(event => event.kind === 'preview') &&
      !turn.events.some(event => event.kind === 'step' && event.payload.id === 'confirm' && event.payload.state === 'skipped'));
    const choices: ChoiceView[] = [];
    const memory = this.draft && this.memory && this.memory.draftId === this.draft.id &&
      this.memory.revision === this.draft.revision && !this.data.confirmed ? this.memory : null;
    if (memory && this.draft) for (const item of memory.mentions) {
      const customer = this.draft.customers.find(entry => entry.id === item.draftCustomerId);
      if (!customer || customer.partyId !== undefined || !customer.customer.trim()) continue;
      const resolution = item.resolution;
      choices.push({ draftCustomerId: item.draftCustomerId, spoken: customer.customer,
        remember: !this.data.rememberOff[item.draftCustomerId],
        candidates: resolution.status === 'resolved'
          ? [{ id: resolution.customerId, name: resolution.canonicalName }]
          : resolution.status === 'ambiguous' || resolution.status === 'candidate_only'
            ? resolution.candidates.map(candidate => ({ id: candidate.customerId, name: candidate.canonicalName })) : [],
        hint: resolution.status === 'resolved' ? '是不是这家？'
          : resolution.status === 'ambiguous' ? '有几家同名，请选一家'
            : resolution.status === 'candidate_only' ? '像下面这几家' : '熟客里没有这个叫法' });
    }
    const memoryNames = memory ? memory.customers.map(customer => customer.name) : [];
    const memoryCustomers = memory ? memory.customers.map(customer => ({ id: customer.id, name: customer.name })) : [];
    const quickCustomers = memoryCustomers.slice(0, 8);
    const catalogChoices: CatalogChoiceView[] = [];
    if (memory && this.draft) for (const choice of memory.catalogChoices ?? []) {
      const customer = this.draft.customers.find(entry => entry.id === choice.draftCustomerId);
      const line = customer?.items.find(entry => entry.id === choice.lineId);
      if (!customer || !line) continue;
      catalogChoices.push({ draftCustomerId: choice.draftCustomerId, lineId: choice.lineId,
        customerName: customer.customer || '未命名客户',
        lineLabel: [line.product || '未命名货品', line.quantity, line.unit].filter(Boolean).join(' '),
        hint: choice.priceHint || '库内有多款货品或规格，请选定后核对单价',
        candidates: choice.candidates.map(catalogCandidateView) });
    }
    const priceHints: Record<string, PriceHint> = {};
    let adoptableCount = 0;
    if (memory) for (const suggestion of memory.prices) {
      const hint = priceHintView(suggestion);
      if (!hint) continue;
      priceHints[hint.lineId] = hint;
      if (hint.adoptable) adoptableCount += 1;
    }
    const turns = this.turns.map((turn, index) => view(turn, revision, this.data.confirmed,
      index === this.turns.length - 1, preview?.id === turn.id, this.confirmedPreviewId, this.delivery, this.draft,
      this.data.materialThumbs));
    const recent = turns[turns.length - 1];
    const deliverySummary = this.delivery ? deliverySummaryView(this.delivery) : null;
    const candidateCustomerIds = new Set(choices.filter(choice => choice.candidates.length > 0)
      .map(choice => choice.draftCustomerId));
    const draftInfo = !this.data.confirmed && this.draft
      ? draftSummary(this.draft, recent?.canAnswer ? recent.questions.length : 0, choices.length, catalogChoices.length,
        memory?.catalogPrices ?? [], memoryCustomers.length, candidateCustomerIds) : null;
    const expandedTodo = new Set(this.data.todoChecklist.filter(group => group.expanded)
      .map(group => group.key));
    const todoChecklist = !this.data.confirmed && this.draft
      ? buildTodoChecklist(this.draft, expandedTodo) : [];
    const todoTotalCount = todoChecklist.reduce((sum, group) => sum + group.count, 0);
    const todoTurnId = recent && recent.status !== 'running' && todoChecklist.length ? recent.id : '';
    const showPriceGuide = !this.data.priceGuideDismissed && Boolean(draftInfo &&
      draftInfo.customers.some(customer => customer.lines.some(line => !line.pending)));
    const navTitle = !this.data.signedIn || !this.data.confirmed ? '录单助手' : '送货助手';
    this.setData({ turns, scrollTo: '', issuedCard: turns.some(turn => turn.issued),
      deliverySummary, draftSummary: draftInfo, navTitle, choices, memoryNames, priceHints, adoptableCount,
      catalogChoices, memoryCustomers, quickCustomers,
      todoChecklist, todoTotalCount, todoTurnId, showPriceGuide, canClearTrip: this.canClearTripNow(draftInfo) });
    if (scrollToLatest) this.setData({ scrollTo: 'latest' });
    applyNavTitle(navTitle);
    this.loadThumbs();
  },

  stopPolling() {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  },

  schedule() {
    this.stopPolling();
    if (this.visible && this.data.polling) this.timer = setTimeout(() => { void this.poll(); }, 650);
  },

  async poll(): Promise<void> {
    const turn = this.turns.find(item => item.status === 'running');
    const token = agentSession.token;
    if (!turn || !token || !this.visible) return;
    const generation = this.generation;
    try {
      const after = turn.events[turn.events.length - 1]?.seq ?? 0;
      const result = await workspaceRequest<PollResult>('GET', `/agent/turns/${turn.id}/events?after=${after}`, token);
      if (generation !== this.generation || token !== agentSession.token || this.turns.find(item => item.id === turn.id) !== turn) return;
      turn.events.push(...result.events);
      if (this.data.confirmed && result.status !== 'running') {
        await this.reload();
        this.setData({ error: '' });
        return;
      }
      turn.status = result.status;
      this.setData({ polling: result.status === 'running', error: '' });
      this.render();
      if (result.status === 'running') this.schedule();
      else await this.reload();
    } catch (error) {
      if (generation !== this.generation) return;
      this.showError(error);
      if (agentSession.token) {
        this.setData({ error: `${errorMessage(error)}。正在尝试恢复进度。` });
        this.schedule();
      }
    }
  },

  editText(event: WechatMiniprogram.TextareaInput) {
    const text = event.detail.value;
    if (!text.trim()) {
      this.voiceMeta = null;
      this.setData({ text, voiceCorrectionHint: '' });
    } else this.setData({ text });
    this.syncCanClearTrip();
  },

  clearComposerText(): void {
    if (this.data.busy) return;
    this.voiceMeta = null;
    this.setData({ text: '', voiceCorrectionHint: '', focusInput: true });
    this.syncCanClearTrip();
  },

  request<T>(path: string, input: object) {
    const key = JSON.stringify([path, input]);
    let requestId = this.pending.get(key);
    if (!requestId) {
      requestId = newId();
      this.pending.set(key, requestId);
    }
    return workspaceRequest<T>('POST', path, agentSession.token, { ...input, requestId }).then(result => {
      this.pending.delete(key);
      return result;
    }, error => {
      if (error instanceof WorkspaceError && error.status < 500) this.pending.delete(key);
      throw error;
    });
  },

  putRequest<T>(path: string, input: object) {
    const key = JSON.stringify(['PUT', path, input]);
    let requestId = this.pending.get(key);
    if (!requestId) {
      requestId = newId();
      this.pending.set(key, requestId);
    }
    return workspaceRequest<T>('PUT', path, agentSession.token, { ...input, requestId }).then(result => {
      this.pending.delete(key);
      return result;
    }, error => {
      if (error instanceof WorkspaceError && error.status < 500) this.pending.delete(key);
      throw error;
    });
  },

  notify(text: string) {
    if (typeof wx.showToast === 'function') wx.showToast({ title: text, icon: 'none' });
  },

  readPriceGuideDismissed(): boolean {
    try {
      return typeof wx.getStorageSync === 'function' && Boolean(wx.getStorageSync(priceGuideStorageKey));
    } catch { return false; }
  },

  dismissPriceGuide() {
    try {
      if (typeof wx.setStorageSync === 'function') wx.setStorageSync(priceGuideStorageKey, true);
    } catch { /* 本地存储不可用不影响关闭引导 */ }
    this.setData({ priceGuideDismissed: true, showPriceGuide: false });
  },

  card(action: string) {
    if (!this.draft || !agentSession.token) return;
    const { id: draftId, revision } = this.draft;
    void workspaceRequest('POST', '/agent/card-actions', agentSession.token, { action, requestId: newId(), draftId, revision }).catch(() => {});
  },

  send(): Promise<void> | undefined {
    const text = this.data.text.trim();
    const uploading = this.data.uploadQueue.filter(item => item.status === 'uploading').length;
    if (uploading) {
      this.notify(`还有 ${uploading} 张图正在上传，请稍等传完再发`);
      return;
    }
    if (this.data.confirmed && this.delivery?.shops.some(shop => text === `${shop.customer}：`)) return;
    return this.submit(text, this.data.confirmed ? [] : this.data.attachments.map(item => item.id));
  },

  openDelivery(event?: WechatMiniprogram.TouchEvent) {
    const card = this.data.turns.find(turn => turn.id === event?.currentTarget.dataset.turn)?.delivery;
    agentSession.deliveryTarget = card ? { tripId: card.tripId, sheetId: card.sheetId } : null;
    wx.switchTab({ url: '/pages/trip-delivery/index' });
  },

  applyDelivery(event: WechatMiniprogram.TouchEvent) {
    const { turn: turnId, mode } = event.currentTarget.dataset;
    const card = this.data.turns.find(turn => turn.id === turnId)?.delivery;
    if (!card?.active || this.data.polling || !this.draft) return;
    const complete = mode === 'complete';
    if (mode !== 'cancel' && (complete ? !card.canComplete : !card.edits.length)) return;
    return this.run(async () => {
      try {
        if (mode === 'cancel') await this.request('/agent/card-actions', { action: 'delivery-cancel', turnId,
          draftId: this.draft!.id, revision: this.draft!.revision });
        else await this.request(`/trips/${card.tripId}/sheets/${encodeURIComponent(card.sheetId)}/delivery/apply`, {
          turnId, version: card.version, statusRevision: card.statusRevision, complete,
          edits: card.edits.map(({ lineId, receivedQuantity, price }) => ({ lineId, receivedQuantity, price })),
        });
        await this.reload();
      } catch (error) {
        if (error instanceof WorkspaceError && ['delivery_changed', 'delivery_completed', 'draft_not_found'].includes(error.code)) {
          await this.reload();
          throw new Error('单据已更新，请以最新送货单为准。');
        }
        throw error;
      }
    });
  },

  previewShortcut(): Promise<void> | undefined {
    return this.submit('生成送货单', [], { intent: 'preview' });
  },

  copyTurnText(event: WechatMiniprogram.TouchEvent): void {
    const id = String(event.currentTarget.dataset.turn ?? '');
    const text = (this.data.turns.find(turn => turn.id === id)?.text ?? '').trim();
    if (!text || this.data.busy) return;
    const apply = () => {
      this.voiceMeta = null;
      this.setData({ text, inputMode: 'text', focusInput: true, voiceCorrectionHint: '' });
      if (typeof wx.setClipboardData === 'function') wx.setClipboardData({ data: text, fail: () => {} });
      if (typeof wx.showToast === 'function') wx.showToast({ title: '已放回输入框，改完即可发', icon: 'none' });
    };
    const current = this.data.text.trim();
    if (current && current !== text && typeof wx.showModal === 'function') {
      wx.showModal({
        title: '替换输入框内容',
        content: '输入框里已有字，要换成这条原话重新编辑吗？',
        confirmText: '替换原话',
        success: ({ confirm }) => { if (confirm) apply(); },
        fail: () => {},
      });
      return;
    }
    apply();
  },

  submit(text: string, materialIds: string[], direct?: DirectIntent): Promise<void> | undefined {
    const draft = this.draft;
    if (!draft || !agentSession.token || this.data.busy || this.data.polling || (!text && !materialIds.length)) return;
    const local: AgentTurn = { id: 'sending', text, materialIds, revision: draft.revision, events: [], status: 'running' };
    this.turns.push(local);
    this.render(true);
    return this.run(async () => {
      const generation = this.generation;
      const token = agentSession.token;
      try {
        const { turnId } = await this.request<{ turnId: string }>('/agent/turns',
          { draftId: draft.id, revision: draft.revision, text, materialIds,
            ...(direct ? { direct } : {}), ...(!direct && this.voiceMeta ? { voiceMeta: this.voiceMeta } : {}) });
        if (generation !== this.generation || token !== agentSession.token) return;
        this.turns = this.turns.filter(turn => turn !== local);
        if (!this.turns.some(turn => turn.id === turnId)) this.turns.push({ ...local, id: turnId });
        if (!direct) this.voiceMeta = null;
        this.setData({ ...(!direct ? { text: '', attachments: [], readyImages: [], voiceCorrectionHint: '' } : {}), polling: true });
        this.render();
        this.schedule();
      } catch (error) {
        if (generation === this.generation && token === agentSession.token) {
          this.turns = this.turns.filter(turn => turn !== local);
          this.render();
          if (error instanceof WorkspaceError && draftConflicts.includes(error.code)) await this.reload();
        }
        throw error;
      }
    });
  },

  answer(event: WechatMiniprogram.TouchEvent): Promise<void> | undefined {
    const { option, turn } = event.currentTarget.dataset;
    const parent = this.data.turns.find(item => item.id === turn && item.canAnswer);
    if (!parent || typeof option !== 'string' || !parent.questions.some(question => question.options.includes(option))) return;
    this.card('answer');
    return this.submit(option, [], { intent: 'draft', turnId: parent.id, answer: option });
  },

  chooseCustomer(event: WechatMiniprogram.TouchEvent): Promise<void> | undefined {
    const draftCustomerId = String(event.currentTarget.dataset.customer ?? '');
    const customerId = String(event.currentTarget.dataset.party ?? '');
    const choice = this.data.choices.find(item => item.draftCustomerId === draftCustomerId);
    if (!choice || !customerId) return;
    return this.choose({ draftCustomerId, choice: 'existing', customerId, remember: choice.remember });
  },

  pickCustomer(event: WechatMiniprogram.PickerChange): Promise<void> | undefined {
    const draftCustomerId = String(event.currentTarget.dataset.customer ?? '');
    const choice = this.data.choices.find(item => item.draftCustomerId === draftCustomerId);
    const customer = this.memory?.customers[Number(event.detail.value)];
    if (!choice || !customer) return;
    return this.choose({ draftCustomerId, choice: 'existing', customerId: customer.id, remember: choice.remember });
  },

  newCustomer(event: WechatMiniprogram.TouchEvent): Promise<void> | undefined {
    const draftCustomerId = String(event.currentTarget.dataset.customer ?? '');
    if (!this.data.choices.some(item => item.draftCustomerId === draftCustomerId)) return;
    return this.choose({ draftCustomerId, choice: 'new' });
  },

  notHim(event: WechatMiniprogram.TouchEvent): Promise<void> | undefined {
    const { turn: turnId, customer } = event.currentTarget.dataset;
    const link = this.data.turns.find(turn => turn.id === turnId)?.links.find(item => item.draftCustomerId === customer);
    if (!link) return;
    return this.choose({ draftCustomerId: link.draftCustomerId, choice: 'unlink', spoken: link.spoken });
  },

  toggleRemember(event: WechatMiniprogram.TouchEvent) {
    const draftCustomerId = String(event.currentTarget.dataset.customer ?? '');
    if (!draftCustomerId) return;
    this.setData({ rememberOff: { ...this.data.rememberOff, [draftCustomerId]: !this.data.rememberOff[draftCustomerId] } });
    this.render();
  },

  reloadMemory(): Promise<void> | undefined {
    return this.run(() => this.reload());
  },

  async reloadAfterConflict(error: unknown, codes: string[]) {
    if (!(error instanceof WorkspaceError) || !codes.includes(error.code)) return;
    try {
      await this.reload();
    } catch (refreshError) {
      if (refreshError instanceof WorkspaceError && refreshError.status === 401) throw refreshError;
    }
  },

  async saveCustomerChoice(draft: TripDraft, payload: ChoicePayload): Promise<ChoiceResult | undefined> {
    const generation = this.generation;
    const send = (choice: ChoicePayload) => this.request<ChoiceResult>(
      '/agent/customer-choice', { draftId: draft.id, revision: draft.revision, ...choice });
    try {
      return await send(payload);
    } catch (error) {
      if (!(error instanceof WorkspaceError) || error.code !== 'customer_merge_review' ||
        payload.choice !== 'existing' || payload.merge || typeof wx.showActionSheet !== 'function') throw error;
      const merge = await new Promise<CustomerMerge | undefined>((resolve, reject) => wx.showActionSheet({
        alertText: error.message,
        itemList: ['追加新增明细', '同款保留原明细'],
        success: ({ tapIndex }) => resolve(tapIndex === 0 ? 'append' : tapIndex === 1 ? 'keep_existing' : undefined),
        fail: ({ errMsg }) => {
          if (errMsg.includes('cancel')) resolve(undefined);
          else reject(error);
        },
      }));
      if (merge && generation === this.generation) return send({ ...payload, merge });
      return undefined;
    }
  },

  choose(payload: ChoicePayload): Promise<void> | undefined {
    const draft = this.draft;
    if (!draft || this.data.busy || this.data.polling) return;
    const spoken = this.data.choices.find(item => item.draftCustomerId === payload.draftCustomerId)?.spoken
      ?? draft.customers.find(entry => entry.id === payload.draftCustomerId)?.customer.trim() ?? '';
    this.lastChoiceResult = null;
    this.clearTempNotice();
    return this.run(async () => {
      try {
        const result = await this.saveCustomerChoice(draft, payload);
        if (!result) return;
        this.lastChoiceResult = result;
        await this.reload(payload.choice === 'unlink' && !this.data.orderSheetOpen);
        this.syncPriceDrawerRows();
        if (result.remembered === true) {
          if (typeof wx.showToast === 'function') wx.showToast({ title: '已记住叫法', icon: 'success' });
        }
        const notices: string[] = [];
        if (result.remembered === false && result.rememberIssue === 'name_conflict') {
          notices.push(`已选好店。${spoken ? `「${spoken}」` : '这个叫法'}和另一家的正式店名一样，没有记住这个叫法。`);
        }
        const updates = (result.priceUpdates ?? []).map(update => update.text).filter(Boolean);
        if (updates.length) notices.push(`按熟客价更新：${updates.join('；')}`);
        if (notices.length) this.setTempNotice(notices.join(' '));
      } catch (error) {
        await this.reloadAfterConflict(error, choiceConflicts);
        throw error;
      }
    });
  },

  openLinkPartySheet(event: WechatMiniprogram.TouchEvent): void {
    if (this.data.confirmed || this.data.busy || this.data.polling) return;
    this.collapseSwipe();
    const id = String(event.currentTarget.dataset.customer ?? '');
    const customer = this.draft?.customers.find(entry => entry.id === id);
    if (!customer || typeof customer.partyId === 'string' || !customer.customer.trim()) return;
    const allCustomers = this.data.memoryCustomers;
    if (!allCustomers.length) return;
    const choice = this.data.choices.find(entry => entry.draftCustomerId === id);
    const candidates = choice ? choice.candidates : [];
    const candidateIds = new Set(candidates.map(entry => entry.id));
    const quickList = allCustomers.filter(entry => !candidateIds.has(entry.id)).slice(0, 8);
    const sheet: LinkPartySheet = {
      draftCustomerId: id,
      spoken: customer.customer.trim(),
      candidates,
      quickList,
      remember: !this.data.rememberOff[id],
      hasMoreCustomers: allCustomers.length > candidates.length + quickList.length,
    };
    if (this.linkPartySheetTimer !== null) {
      clearTimeout(this.linkPartySheetTimer);
      this.linkPartySheetTimer = null;
    }
    this.setData({ error: '', linkPartySheet: sheet, linkPartySheetRender: sheet });
  },

  closeLinkPartySheet(): void {
    if (this.linkPartySheetTimer !== null) clearTimeout(this.linkPartySheetTimer);
    this.setData({ linkPartySheet: null });
    if (!this.data.linkPartySheetRender) return;
    this.linkPartySheetTimer = setTimeout(() => {
      this.linkPartySheetTimer = null;
      if (!this.data.linkPartySheet) this.setData({ linkPartySheetRender: null });
    }, 220);
  },

  toggleLinkPartyRemember(): void {
    const sheet = this.data.linkPartySheet;
    if (!sheet) return;
    const updated = { ...sheet, remember: !sheet.remember };
    this.setData({ linkPartySheet: updated, linkPartySheetRender: updated });
  },

  selectLinkParty(event: WechatMiniprogram.TouchEvent): Promise<void> | undefined {
    const sheet = this.data.linkPartySheet;
    const customerId = String(event.currentTarget.dataset.party ?? '');
    if (!sheet || !customerId) return;
    return this.applyLinkParty(sheet.draftCustomerId, customerId, sheet.remember);
  },

  pickLinkPartyFromAll(event: WechatMiniprogram.PickerChange): Promise<void> | undefined {
    const sheet = this.data.linkPartySheet;
    const customer = this.memory?.customers[Number(event.detail.value)];
    if (!sheet || !customer) return;
    return this.applyLinkParty(sheet.draftCustomerId, customer.id, sheet.remember);
  },

  async applyLinkParty(draftCustomerId: string, customerId: string, remember: boolean): Promise<void> {
    await this.choose({ draftCustomerId, choice: 'existing', customerId, remember });
    if (this.data.error || !this.lastChoiceResult) return;
    const result = this.lastChoiceResult;
    this.closeLinkPartySheet();
    const updates = (result.priceUpdates ?? []).map(update => update.text).filter(Boolean);
    if (updates.length) {
      this.notify(`已关联熟客，更新 ${updates.length} 样熟客价`);
    } else if (result.remembered !== true) {
      this.notify('已关联熟客');
    }
  },

  showCustomerSheet(sheet: CustomerSheet): void {
    if (this.customerSheetTimer !== null) {
      clearTimeout(this.customerSheetTimer);
      this.customerSheetTimer = null;
    }
    this.setData({ error: '', customerSheet: sheet, customerSheetRender: sheet, customerSheetFocus: false });
  },

  openCustomerSheet(event: WechatMiniprogram.TouchEvent): void {
    if (this.data.confirmed || this.data.busy || this.data.polling) return;
    const id = String(event.currentTarget.dataset.customer ?? '');
    const customer = this.draft?.customers.find(entry => entry.id === id);
    if (!customer) return;
    this.showCustomerSheet({ id, label: customer.customer.trim() || '未命名客户',
      value: this.data.inlineCustomerDrafts[id] ?? customer.customer,
      materialIds: (customer.sourceMaterialIds ?? []).slice(0, 3),
      itemsSummary: customerItemsSummary(customer.items),
      sourceTextExcerpt: customer.sourceTextExcerpt ?? '' });
  },

  closeCustomerSheet(): void {
    if (this.customerSheetTimer !== null) clearTimeout(this.customerSheetTimer);
    this.setData({ customerSheet: null, customerSheetFocus: false, customerSheetKeyboardHeight: 0 });
    if (!this.data.customerSheetRender) return;
    this.customerSheetTimer = setTimeout(() => {
      this.customerSheetTimer = null;
      if (!this.data.customerSheet) this.setData({ customerSheetRender: null });
    }, 220);
  },

  editInlineCustomerName(event: WechatMiniprogram.Input) {
    const id = String(event.currentTarget.dataset.customer ?? '');
    if (!id) return;
    this.setData({ inlineCustomerDrafts: { ...this.data.inlineCustomerDrafts, [id]: event.detail.value } });
  },

  clearInlineCustomerName(event: WechatMiniprogram.TouchEvent): void {
    if (this.data.busy || this.data.polling) return;
    const id = String(event.currentTarget.dataset.customer ?? '');
    if (!id) return;
    this.setData({ inlineCustomerDrafts: { ...this.data.inlineCustomerDrafts, [id]: '' } });
  },

  editSheetCustomerName(event: WechatMiniprogram.Input) {
    if (!this.data.customerSheet) return;
    const value = event.detail.value;
    const updated = { ...this.data.customerSheet, value };
    this.setData({ customerSheet: updated, customerSheetRender: updated,
      inlineCustomerDrafts: { ...this.data.inlineCustomerDrafts, [updated.id]: value } });
  },

  clearSheetCustomerName(): void {
    if (this.data.busy || this.data.polling || !this.data.customerSheet) return;
    const updated = { ...this.data.customerSheet, value: '' };
    this.setData({
      customerSheet: updated,
      customerSheetRender: updated,
      inlineCustomerDrafts: { ...this.data.inlineCustomerDrafts, [updated.id]: '' },
      customerSheetFocus: true,
      error: '',
    });
  },

  onCustomerSheetBlur(): void {
    if (this.data.customerSheetFocus || this.data.customerSheetKeyboardHeight) {
      this.setData({ customerSheetFocus: false, customerSheetKeyboardHeight: 0 });
    }
  },

  saveInlineCustomerName(event: WechatMiniprogram.TouchEvent): Promise<void> | undefined {
    const id = String(event.currentTarget.dataset.customer ?? '');
    if (!id) return;
    return this.saveCustomerName(id, this.data.inlineCustomerDrafts[id] ?? '', () => {
      const rest = { ...this.data.inlineCustomerDrafts };
      delete rest[id];
      this.setData({ inlineCustomerDrafts: rest });
    });
  },

  saveCustomerSheet(): Promise<void> | undefined {
    const sheet = this.data.customerSheet;
    if (!sheet) return;
    return this.saveCustomerName(sheet.id, sheet.value, () => {
      const rest = { ...this.data.inlineCustomerDrafts };
      delete rest[sheet.id];
      this.setData({ inlineCustomerDrafts: rest });
      this.closeCustomerSheet();
    });
  },

  memoryCatalogPrice(lineId: string): CatalogPrice | null {
    const draft = this.draft;
    const memory = this.memory;
    if (!draft || !memory || memory.draftId !== draft.id || memory.revision !== draft.revision) return null;
    return memory.catalogPrices?.find(price => price.lineId === lineId) ?? null;
  },

  openPriceEditSheet(event: WechatMiniprogram.TouchEvent): void {
    const lineId = String(event.currentTarget.dataset.line ?? '');
    if (!lineId || !this.draft || this.data.confirmed || this.data.busy || this.data.polling) return;
    const found = this.findDraftLine(lineId);
    if (!found) return;
    const { customer, line } = found;
    const catalog = this.memoryCatalogPrice(lineId);
    const source = line.priceSource ?? '';
    const customerName = customer.customer.trim() || '未命名客户';
    const partyId = typeof customer.partyId === 'string' ? customer.partyId : null;
    const originalPrice = nullablePrice(line.price) ?? '';
    const sheet: PriceEditSheet = {
      draftCustomerId: customer.id, lineId, customerName,
      productName: lineNameOnly(line), quantity: line.quantity, unit: line.unit,
      price: originalPrice, originalPrice,
      catalogPriceCents: catalog ? catalog.priceCents : null,
      catalogPriceText: catalog ? `¥${money(catalog.priceCents)}` : '',
      partyId,
      originalPriceSource: source, remember: Boolean(partyId), forgetRegular: false, error: '',
      createAndRemember: !partyId && customerName !== '未命名客户',
      rememberTouched: false,
      openedRevision: this.draft.revision,
    };
    if (this.priceSheetTimer !== null) {
      clearTimeout(this.priceSheetTimer);
      this.priceSheetTimer = null;
    }
    if (this.priceEditFocusTimer !== null) {
      clearTimeout(this.priceEditFocusTimer);
      this.priceEditFocusTimer = null;
    }
    this.lineTouch = null;
    this.setData({ priceEditSheet: sheet, priceEditSheetRender: sheet, priceEditFocus: false,
      ...(this.data.swipedLineId ? { swipedLineId: '' } : {}) });
    // 7.1-polish-2A 6E：等 300ms 进场动画稳定后再聚焦，避免原生输入框被动画顶飞。
    this.priceEditFocusTimer = setTimeout(() => {
      this.priceEditFocusTimer = null;
      if (this.data.priceEditSheet) this.setData({ priceEditFocus: true });
    }, 300);
  },

  closePriceEditSheet(): void {
    if (this.priceSheetTimer !== null) clearTimeout(this.priceSheetTimer);
    if (this.priceEditFocusTimer !== null) clearTimeout(this.priceEditFocusTimer);
    this.priceEditFocusTimer = null;
    this.setData({ priceEditSheet: null, priceEditFocus: false, priceEditKeyboardHeight: 0 });
    if (!this.data.priceEditSheetRender) return;
    this.priceSheetTimer = setTimeout(() => {
      this.priceSheetTimer = null;
      if (!this.data.priceEditSheet) this.setData({ priceEditSheetRender: null });
    }, 220);
  },

  editPriceModalInput(event: WechatMiniprogram.Input) {
    const sheet = this.data.priceEditSheet;
    if (!sheet) return;
    this.setData({ priceEditSheet: { ...sheet, price: event.detail.value, error: '' } });
  },

  clearPriceEditInput() {
    const sheet = this.data.priceEditSheet;
    if (this.data.busy || !sheet) return;
    this.setData({ priceEditSheet: { ...sheet, price: '', error: '' }, priceEditFocus: true });
  },

  onPriceEditBlur() {
    this.setData({ priceEditFocus: false, priceEditKeyboardHeight: 0 });
  },

  onPriceEditKeyboardHeight(event: { detail?: { height?: number } }) {
    const height = Math.max(0, Math.round(Number(event.detail?.height ?? 0)));
    if (this.data.priceEditKeyboardHeight !== height) this.setData({ priceEditKeyboardHeight: height });
  },

  onCustomerSheetKeyboardHeight(event: { detail?: { height?: number } }) {
    const height = Math.max(0, Math.round(Number(event.detail?.height ?? 0)));
    if (this.data.customerSheetKeyboardHeight !== height) this.setData({ customerSheetKeyboardHeight: height });
  },

  togglePriceModalRemember() {
    const sheet = this.data.priceEditSheet;
    if (!sheet || !sheet.partyId) return;
    this.setData({ priceEditSheet: { ...sheet, remember: !sheet.remember, forgetRegular: false, rememberTouched: true, error: '' } });
  },

  togglePriceModalCreateAndRemember() {
    const sheet = this.data.priceEditSheet;
    if (!sheet || sheet.partyId || sheet.customerName === '未命名客户') return;
    this.setData({ priceEditSheet: { ...sheet, createAndRemember: !sheet.createAndRemember, rememberTouched: true, error: '' } });
  },

  restoreCatalogPriceInSheet() {
    const sheet = this.data.priceEditSheet;
    if (!sheet || sheet.catalogPriceCents === null) return;
    this.setData({ priceEditSheet: { ...sheet, price: money(sheet.catalogPriceCents), remember: false,
      createAndRemember: false, forgetRegular: sheet.originalPriceSource === 'customer_price', rememberTouched: true, error: '' } });
  },

  savePriceEditSheet(): Promise<void> | undefined {
    const sheet = this.data.priceEditSheet;
    const draft = this.draft;
    if (!sheet || !draft || this.data.busy) return;
    const price = sheet.price.trim();
    if (!validTextPrice(price)) {
      this.setData({ priceEditSheet: { ...sheet, error: '单价需大于 0，最多两位小数' } });
      return;
    }
    const unitPriceCents = yuanToCents(price);
    if (!Number.isSafeInteger(unitPriceCents) || unitPriceCents < 1) {
      this.setData({ priceEditSheet: { ...sheet, error: '单价需大于 0，最多两位小数' } });
      return;
    }
    // 原本就是库内原价且未改价、也未显式点选记住复选框时，不把原价无意义写入熟客价。
    if (sheet.originalPriceSource === 'catalog' && samePriceValue(price, sheet.originalPrice)
      && !sheet.rememberTouched && !sheet.forgetRegular) {
      this.closePriceEditSheet();
      this.notify('单价未变化');
      return;
    }
    const createAndRemember = !sheet.partyId && sheet.createAndRemember && sheet.customerName !== '未命名客户';
    const rememberRegular = sheet.remember && Boolean(sheet.partyId);
    const forgetRegular = sheet.forgetRegular;
    const restored = forgetRegular && sheet.catalogPriceCents !== null && unitPriceCents === sheet.catalogPriceCents;
    const token = agentSession.token;
    if (!token) return;
    this.setData({ priceEditSheet: { ...sheet, error: '' } });
    return this.run(async () => {
      try {
        if (createAndRemember) {
          const customerId = await resolveOrCreatePartyId(
            { customers: this.memory?.customers ?? [], aliases: this.memory?.aliases ?? [] },
            sheet.customerName,
            token,
          );
          const choice = await this.request<ChoiceResult>('/agent/customer-choice', {
            draftId: draft.id, revision: sheet.openedRevision, draftCustomerId: sheet.draftCustomerId,
            choice: 'existing', customerId, remember: false });
          await this.request('/agent/customer-price', { draftId: draft.id, revision: choice.revision,
            draftCustomerId: sheet.draftCustomerId, lineId: sheet.lineId, unitPriceCents,
            rememberRegular: true, forgetRegular: false });
          this.closePriceEditSheet();
          await this.reload();
          this.syncPriceDrawerRows();
          this.notify('已保存并记住熟客价');
          return;
        }
        await this.request('/agent/customer-price', { draftId: draft.id, revision: sheet.openedRevision,
          draftCustomerId: sheet.draftCustomerId, lineId: sheet.lineId, unitPriceCents, rememberRegular, forgetRegular });
        this.closePriceEditSheet();
        await this.reload();
        this.syncPriceDrawerRows();
        this.notify(restored ? '已恢复库内原价' : rememberRegular ? '已保存并记住熟客价' : '已更新单价');
      } catch (error) {
        if (error instanceof WorkspaceError && (error.status === 401 || (error.status === 403 && error.code === 'account_disabled'))) throw error;
        if (createAndRemember) {
          try { await this.reload(); } catch { /* 刷新失败时保留原草稿，仅如实报错。 */ }
        }
        await this.reloadAfterConflict(error, priceSheetConflicts);
        if (this.data.priceEditSheet) {
          this.setData({ priceEditSheet: { ...this.data.priceEditSheet, error: errorMessage(error) } });
        } else this.setData({ error: errorMessage(error) });
      }
    });
  },

  confirmSimilarCustomer(draftCustomerId: string, targetName: string): Promise<boolean> {
    const draft = this.draft;
    const trimmed = targetName.trim();
    if (!draft || !trimmed) return Promise.resolve(true);
    const similar = findSimilarDraftCustomer(draft, draftCustomerId, trimmed);
    if (!similar || typeof wx.showModal !== 'function') return Promise.resolve(true);
    return new Promise(resolve => {
      wx.showModal({
        title: '疑似已有同名门店',
        content: `本趟已有「${similar.customer.trim()}」，确定这单也要记成「${trimmed}」吗？`,
        confirmText: '确认保存',
        cancelText: '返回核对',
        success: result => resolve(result.confirm === true),
        fail: () => resolve(false),
      });
    });
  },

  async pickQuickCustomer(event: WechatMiniprogram.TouchEvent): Promise<void> {
    const draftCustomerId = String(event.currentTarget.dataset.customer ?? '');
    const customerId = String(event.currentTarget.dataset.party ?? '');
    if (!draftCustomerId || !customerId) return;
    const name = this.memory?.customers.find(customer => customer.id === customerId)?.name
      ?? this.data.quickCustomers.find(customer => customer.id === customerId)?.name ?? '';
    if (!(await this.confirmSimilarCustomer(draftCustomerId, name))) return;
    return this.associateCustomer(draftCustomerId, customerId);
  },

  async pickCustomerForUnnamed(event: WechatMiniprogram.PickerChange): Promise<void> {
    const draftCustomerId = String(event.currentTarget.dataset.customer ?? '');
    const customer = this.memory?.customers[Number(event.detail.value)];
    if (!draftCustomerId || !customer) return;
    if (!(await this.confirmSimilarCustomer(draftCustomerId, customer.name))) return;
    return this.associateCustomer(draftCustomerId, customer.id);
  },

  async associateCustomer(draftCustomerId: string, customerId: string): Promise<void> {
    await this.choose({ draftCustomerId, choice: 'existing', customerId, remember: false });
    if (this.data.error) return;
    const rest = { ...this.data.inlineCustomerDrafts };
    delete rest[draftCustomerId];
    this.closeCustomerSheet();
    this.setData({ inlineCustomerDrafts: rest });
  },

  async saveCustomerName(draftCustomerId: string, raw: string, onSaved: () => void): Promise<void> {
    const trimmed = (raw ?? '').trim();
    if (!trimmed) {
      this.setTempNotice('请先输入客户名称');
      this.notify('请先输入客户名称');
      return;
    }
    const draft = this.draft;
    if (!draft || !agentSession.token || this.data.busy) return;
    if (!(await this.confirmSimilarCustomer(draftCustomerId, trimmed))) return;
    const currentCustomer = draft.customers.find(entry => entry.id === draftCustomerId);
    const resolved = resolveCustomerMention(
      { customers: this.memory?.customers ?? [], aliases: this.memory?.aliases ?? [] },
      trimmed,
    );
    if (typeof currentCustomer?.partyId !== 'string' && resolved.status === 'resolved') {
      await this.choose({ draftCustomerId, choice: 'existing', customerId: resolved.customerId, remember: false });
      if (this.data.error) return;
      onSaved();
      if (typeof wx.showToast === 'function') wx.showToast({ title: '已保存店名', icon: 'success' });
      return;
    }
    await this.run(async () => {
      try {
        const zeroCustomers = Boolean(this.memory && this.memory.customers.length === 0);
        const customers = draft.customers.map(customer => customer.id === draftCustomerId
          ? { ...customer, customer: trimmed, ...(zeroCustomers ? { partyId: null } : {}) } : customer);
        await this.putRequest(`/drafts/${draft.id}`, { revision: draft.revision, customers });
        onSaved();
        await this.reload();
        this.syncPriceDrawerRows();
        if (this.data.choices.length > 0) this.scrollOrderSheetTop();
        if (typeof wx.showToast === 'function') wx.showToast({ title: '已保存店名', icon: 'success' });
      } catch (error) {
        await this.reloadAfterConflict(error, draftConflicts);
        throw error;
      }
    });
  },

  priceRow(customer: TripDraft['customers'][number], line: ItemInput): PriceDrawerRow {
    const discontinued = line.catalogStatus === 'discontinued';
    const customerName = customer.customer.trim() || '未命名客户';
    const partyId = typeof customer.partyId === 'string' ? customer.partyId : null;
    const canRemember = Boolean(partyId) || customerName !== '未命名客户';
    return { lineId: line.id, draftCustomerId: customer.id,
      customerName, showCustomer: false,
      productName: lineNameOnly(line), quantity: line.quantity, unit: line.unit,
      price: nullablePrice(line.price) ?? '',
      metaLabel: [lineMetaLabel(line), catalogHintText(line.priceHint, discontinued)].filter(Boolean).join(' · '),
      discontinued, refButtons: catalogReferencePrices(line.priceHint),
      showSpec: false, inputQuantity: line.quantity, inputUnit: line.unit, inputSpecification: line.specification,
      originalQuantity: line.quantity, originalUnit: line.unit, originalSpecification: line.specification,
      partyId,
      catalogVariantId: line.catalogVariantId ?? null, product: line.product, brand: line.brand,
      rememberRegular: canRemember };
  },

  buildPriceRows(): PriceDrawerRow[] {
    const draft = this.draft;
    if (!draft) return [];
    const rows: PriceDrawerRow[] = draft.customers.flatMap(customer => customer.items
      .filter(line => Boolean(line.product.trim()) && nullablePrice(line.price) === null)
      .map(line => this.priceRow(customer, line)));
    const customerCount = new Set(rows.map(row => row.draftCustomerId)).size;
    return rows.map(row => ({ ...row, showCustomer: customerCount > 1 }));
  },

  priceDrawerRowEdited(row: PriceDrawerRow): boolean {
    return row.price.trim() !== ''
      || row.inputQuantity.trim() !== row.originalQuantity.trim()
      || row.inputUnit.trim() !== row.originalUnit.trim()
      || row.inputSpecification.trim() !== row.originalSpecification.trim();
  },

  mergePriceDrawerRow(fresh: PriceDrawerRow, previous: PriceDrawerRow): PriceDrawerRow {
    // 只回放用户在抽屉里真正改过的字段与展开态，其余一律采用最新草稿值，避免旧快照覆盖刚保存的行。
    const priceEdited = previous.price.trim() !== '';
    const qtyEdited = previous.inputQuantity.trim() !== previous.originalQuantity.trim();
    const unitEdited = previous.inputUnit.trim() !== previous.originalUnit.trim();
    const specEdited = previous.inputSpecification.trim() !== previous.originalSpecification.trim();
    const newlyNamed = previous.customerName === '未命名客户' && fresh.customerName !== '未命名客户';
    const preserved = { rememberRegular: newlyNamed ? fresh.rememberRegular : previous.rememberRegular, showSpec: previous.showSpec };
    if (!priceEdited && !qtyEdited && !unitEdited && !specEdited) return { ...fresh, ...preserved };
    return { ...fresh,
      price: priceEdited ? previous.price : fresh.price,
      inputQuantity: qtyEdited ? previous.inputQuantity : fresh.inputQuantity,
      inputUnit: unitEdited ? previous.inputUnit : fresh.inputUnit,
      inputSpecification: specEdited ? previous.inputSpecification : fresh.inputSpecification,
      ...preserved };
  },

  syncPriceDrawerRows(options?: { fallbackActiveIndex?: number }): void {
    if (!this.data.orderSheetOpen) return;
    const previous = new Map(this.data.priceDrawerRows.map(row => [row.lineId, row]));
    const rows = this.buildPriceRows().map(row => {
      const old = previous.get(row.lineId);
      return old ? this.mergePriceDrawerRow(row, old) : row;
    });
    const present = new Set(rows.map(row => row.lineId));
    for (const old of this.data.priceDrawerRows) {
      if (present.has(old.lineId) || !this.priceDrawerRowEdited(old)) continue;
      // 这一行已被别处补齐定价，但抽屉里还有用户手改的内容；保留这一行，避免静默丢掉输入。
      const found = this.findDraftLine(old.lineId);
      if (!found) continue;
      rows.push(this.mergePriceDrawerRow(this.priceRow(found.customer, found.line), old));
      present.add(old.lineId);
    }
    const customerCount = new Set(rows.map(row => row.draftCustomerId)).size;
    const priceDrawerRows = rows.map(row => ({ ...row, showCustomer: customerCount > 1 }));
    let activeIndex = priceDrawerRows.findIndex(row => row.lineId === this.data.activePriceLineId);
    let activePatch: Record<string, unknown>;
    if (activeIndex >= 0) {
      activePatch = {
        activePriceRow: priceDrawerRows[activeIndex],
        activePriceIndex: activeIndex,
        activePriceInput: priceDrawerRows[activeIndex].price,
      };
    } else if (this.data.orderSheetTab === 'pending' && typeof options?.fallbackActiveIndex === 'number'
      && options.fallbackActiveIndex >= 0) {
      const start = Math.min(options.fallbackActiveIndex, priceDrawerRows.length);
      let nextIndex = -1;
      for (let cursor = start; cursor < priceDrawerRows.length; cursor += 1) {
        if (!priceDrawerRows[cursor].price.trim()) { nextIndex = cursor; break; }
      }
      if (nextIndex < 0) {
        for (let cursor = 0; cursor < start; cursor += 1) {
          if (!priceDrawerRows[cursor].price.trim()) { nextIndex = cursor; break; }
        }
      }
      if (nextIndex >= 0) {
        activeIndex = nextIndex;
        const next = priceDrawerRows[nextIndex];
        activePatch = {
          activePriceLineId: next.lineId,
          activePriceRow: next,
          activePriceIndex: nextIndex,
          activePriceInput: next.price,
          quickPriceFocus: true,
          priceDrawerFocusId: `pf-${next.lineId}`,
        };
      } else {
        activePatch = this.quickPriceResetPatch();
      }
    } else {
      activePatch = this.quickPriceResetPatch();
    }
    const priceDrawerDirty = Boolean(this.priceDrawerCustomers(priceDrawerRows));
    this.setData({ priceDrawerRows, priceDrawerDirty, priceDrawerError: '',
      priceDrawerFilledCount: this.countFilledDrawerRows(priceDrawerRows),
      quickPriceActionLabel: this.quickPriceActionLabelFor(priceDrawerRows, activeIndex, priceDrawerDirty),
      ...activePatch });
  },

  scrollOrderSheetTop(): void {
    this.setData({ orderSheetScrollTop: this.data.orderSheetScrollTop === 0 ? 1 : 0 });
  },

  // 「只看待填价」改成列表纯展示、底部单一连续速填条，避免 62 个原生输入框与滚动层打架。
  selectPriceDrawerRow(event: WechatMiniprogram.TouchEvent): void {
    if (this.data.swipedLineId) {
      this.collapseSwipe();
      return;
    }
    const lineId = String(event.currentTarget.dataset.line ?? '');
    const index = this.data.priceDrawerRows.findIndex(row => row.lineId === lineId);
    if (index < 0) return;
    const rows = this.data.priceDrawerRows;
    const row = rows[index];
    this.setData({ activePriceLineId: lineId, activePriceRow: row, activePriceIndex: index,
      activePriceInput: row.price, quickPriceFocus: true, priceDrawerError: '',
      priceDrawerFilledCount: this.countFilledDrawerRows(rows),
      quickPriceActionLabel: this.quickPriceActionLabelFor(rows, index, this.data.priceDrawerDirty),
      priceDrawerFocusId: `pf-${lineId}` });
  },

  onQuickPriceBlur(): void {
    if (this.data.quickPriceFocus) this.setData({ quickPriceFocus: false });
  },

  clearQuickPriceInput(): void {
    if (this.data.busy) return;
    const lineId = this.data.activePriceLineId;
    const index = this.data.priceDrawerRows.findIndex(row => row.lineId === lineId);
    if (index < 0) return;
    const rows = this.data.priceDrawerRows.map((row, cursor) => cursor === index ? { ...row, price: '' } : row);
    const priceDrawerDirty = Boolean(this.priceDrawerCustomers(rows));
    // 只按单字段路径清空当前行，绝不整组回传 priceDrawerRows。
    this.setData({
      [`priceDrawerRows[${index}].price`]: '',
      activePriceInput: '',
      activePriceRow: this.data.activePriceRow && this.data.activePriceRow.lineId === lineId
        ? { ...this.data.activePriceRow, price: '' } : this.data.activePriceRow,
      priceDrawerDirty,
      priceDrawerFilledCount: this.countFilledDrawerRows(rows),
      quickPriceActionLabel: this.quickPriceActionLabelFor(rows, index, priceDrawerDirty),
      priceDrawerError: '',
      quickPriceFocus: true,
    });
  },

  confirmAndNextPriceRow(): Promise<void> | undefined {
    const rows = this.data.priceDrawerRows;
    const currentLineId = this.data.activePriceLineId;
    const index = rows.findIndex(row => row.lineId === currentLineId);
    if (index < 0) {
      this.closeQuickPriceBar();
      return;
    }
    const current = rows[index];
    const price = current.price.trim();
    if (price && !validTextPrice(price)) {
      this.setData({ priceDrawerError: `${current.productName}：单价需大于 0，最多两位小数` });
      return;
    }
    let nextIndex = -1;
    for (let cursor = index + 1; cursor < rows.length; cursor += 1) {
      if (!rows[cursor].price.trim()) { nextIndex = cursor; break; }
    }
    if (nextIndex < 0) {
      for (let cursor = 0; cursor < index; cursor += 1) {
        if (!rows[cursor].price.trim()) { nextIndex = cursor; break; }
      }
    }
    if (nextIndex < 0) {
      // 7.1-polish-2A 6F：最后一项填完直接收口保存，避免填完忘保存。
      if (this.priceDrawerCustomers()) return this.savePriceDrawer();
      this.closeQuickPriceBar();
      return;
    }
    const next = rows[nextIndex];
    this.setData({ activePriceLineId: next.lineId, activePriceRow: next, activePriceIndex: nextIndex,
      activePriceInput: next.price, quickPriceFocus: true, priceDrawerError: '',
      priceDrawerFilledCount: this.countFilledDrawerRows(rows),
      quickPriceActionLabel: this.quickPriceActionLabelFor(rows, nextIndex, this.data.priceDrawerDirty),
      priceDrawerFocusId: `pf-${next.lineId}` });
  },

  toggleQuestionExpand(event: WechatMiniprogram.TouchEvent): void {
    const key = String(event.currentTarget.dataset.key ?? '');
    if (!key) return;
    const expandedQuestions = { ...this.data.expandedQuestions, [key]: !this.data.expandedQuestions[key] };
    this.setData({ expandedQuestions });
  },

  toggleTurnChanges(event: WechatMiniprogram.TouchEvent): void {
    const turnId = String(event.currentTarget.dataset.turn ?? '');
    if (!turnId) return;
    this.setData({ expandedChangeTurns: { ...this.data.expandedChangeTurns,
      [turnId]: !this.data.expandedChangeTurns[turnId] } });
  },

  findDraftLine(lineId: string) {
    for (const customer of this.draft?.customers ?? []) {
      const line = customer.items.find(item => item.id === lineId);
      if (line) return { customer, line };
    }
    return null;
  },

  toggleTodoGroup(event: WechatMiniprogram.TouchEvent) {
    const key = String(event.currentTarget.dataset.key ?? '');
    if (!this.draft || !key) return;
    const expanded = new Set<string>(this.data.todoChecklist.filter(group => group.expanded).map(group => group.key));
    if (expanded.has(key)) expanded.delete(key);
    else expanded.add(key);
    const todoChecklist = buildTodoChecklist(this.draft, expanded);
    this.setData({ todoChecklist, todoTotalCount: todoChecklist.reduce((sum, group) => sum + group.count, 0) });
  },

  batchSetMissingUnit(event: WechatMiniprogram.TouchEvent): Promise<void> | undefined {
    const unit = String(event.currentTarget.dataset.unit ?? '').trim();
    const draft = this.draft;
    if (!unit || !draft || this.data.confirmed || this.data.busy || this.data.polling) return;
    const missing = draft.customers.flatMap(customer => customer.items)
      .filter(line => line.product.trim() && !line.unit.trim()).length;
    if (!missing) {
      this.notify('没有缺单位的货品');
      return;
    }
    return this.run(async () => {
      const customers = draft.customers.map(customer => ({ ...customer, items: customer.items.map(item =>
        item.product.trim() && !item.unit.trim() ? { ...item, unit } : item) }));
      try {
        await this.putRequest(`/drafts/${draft.id}`, { revision: draft.revision, customers });
        await this.reload();
        this.syncPriceDrawerRows();
        this.notify(`已将 ${missing} 样按「${unit}」补齐`);
      } catch (error) {
        await this.reloadAfterConflict(error, draftConflicts);
        throw error;
      }
    });
  },

  showLineEditSheet(customer: TripDraft['customers'][number], line: ItemInput, focusLine = false): void {
    if (this.lineEditSheetTimer !== null) {
      clearTimeout(this.lineEditSheetTimer);
      this.lineEditSheetTimer = null;
    }
    const originalPrice = nullablePrice(line.price);
    const hadPrice = originalPrice !== null;
    const flags = lineEditFlags(line.quantity, line.unit, line.specification, line.unit, line.specification, hadPrice);
    const sheet: LineEditSheet = {
      draftCustomerId: customer.id,
      lineId: line.id,
      customerName: customer.customer.trim() || '未命名客户',
      productName: lineNameOnly(line),
      quantity: line.quantity,
      unit: line.unit,
      specification: line.specification,
      originalQuantity: line.quantity,
      originalUnit: line.unit,
      originalSpecification: line.specification,
      hadPrice,
      originalPrice,
      ...flags,
      error: '',
    };
    this.lineTouch = null;
    this.setData({
      editingLineId: line.id,
      lineEdit: { quantity: line.quantity, unit: line.unit, specification: line.specification },
      lineEditError: '',
      lineEditSheet: sheet,
      lineEditSheetRender: sheet,
      lineEditKeyboardHeight: 0,
      ...(focusLine ? { orderSheetFocusId: `dl-${line.id}` } : {}),
      ...(this.data.quickPriceFocus ? { quickPriceFocus: false } : {}),
      ...(this.data.swipedLineId ? { swipedLineId: '' } : {}),
    });
  },

  closeLineEditSheet(): void {
    if (this.lineEditSheetTimer !== null) clearTimeout(this.lineEditSheetTimer);
    this.lineEditSheetTimer = null;
    this.setData({
      editingLineId: '',
      lineEdit: { quantity: '', unit: '', specification: '' },
      lineEditError: '',
      orderSheetFocusId: '',
      lineEditSheet: null,
      lineEditKeyboardHeight: 0,
    });
    if (!this.data.lineEditSheetRender) return;
    this.lineEditSheetTimer = setTimeout(() => {
      this.lineEditSheetTimer = null;
      if (!this.data.lineEditSheet) this.setData({ lineEditSheetRender: null });
    }, 220);
  },

  onLineEditKeyboardHeight(event: { detail?: { height?: number } }): void {
    const height = Math.max(0, Math.round(Number(event.detail?.height ?? 0)));
    if (this.data.lineEditKeyboardHeight !== height) this.setData({ lineEditKeyboardHeight: height });
  },

  openOrderSheetToLine(event: WechatMiniprogram.TouchEvent): Promise<void> | undefined {
    const lineId = String(event.currentTarget.dataset.line ?? '');
    const tab = event.currentTarget.dataset.tab === 'pending' ? 'pending' : 'all';
    if (!lineId || !this.draft || this.data.confirmed || this.data.busy || this.data.polling) return;
    if (tab === 'pending') {
      this.openPriceDrawer({ currentTarget: { dataset: { line: lineId } } } as unknown as WechatMiniprogram.TouchEvent);
      return;
    }
    const found = this.findDraftLine(lineId);
    if (!found) return;
    this.openOrderSheet({ currentTarget: { dataset: { tab: 'all' } } } as unknown as WechatMiniprogram.TouchEvent);
    this.showLineEditSheet(found.customer, found.line, true);
  },

  openLineEditor(event: WechatMiniprogram.TouchEvent) {
    if (this.data.swipedLineId) {
      this.collapseSwipe();
      return;
    }
    const lineId = String(event.currentTarget.dataset.line ?? '');
    const found = lineId ? this.findDraftLine(lineId) : null;
    if (!found || this.data.confirmed || this.data.busy || this.data.polling) return;
    this.showLineEditSheet(found.customer, found.line, this.data.orderSheetTab === 'all');
  },

  updateLineEditValues(patch: Partial<Pick<LineEditSheet, 'quantity' | 'unit' | 'specification'>>): void {
    const current = this.data.lineEdit;
    const nextEdit: LineEdit = {
      quantity: patch.quantity ?? current.quantity,
      unit: patch.unit ?? current.unit,
      specification: patch.specification ?? current.specification ?? '',
    };
    const sheet = this.data.lineEditSheet;
    if (!sheet) {
      this.setData({ lineEdit: nextEdit, lineEditError: '' });
      return;
    }
    const quantity = patch.quantity ?? sheet.quantity;
    const unit = patch.unit ?? sheet.unit;
    const specification = patch.specification ?? sheet.specification;
    const flags = lineEditFlags(quantity, unit, specification, sheet.originalUnit, sheet.originalSpecification, sheet.hadPrice);
    const updated: LineEditSheet = { ...sheet, quantity, unit, specification, ...flags, error: '' };
    this.setData({ lineEdit: nextEdit, lineEditError: '', lineEditSheet: updated, lineEditSheetRender: updated });
  },

  editLineField(event: WechatMiniprogram.Input) {
    const field = String(event.currentTarget.dataset.field ?? '');
    if (field !== 'quantity' && field !== 'unit' && field !== 'specification') return;
    this.updateLineEditValues({ [field]: String(event.detail.value ?? '') });
  },

  clearLineField(event: WechatMiniprogram.TouchEvent): void {
    if (this.data.busy || !this.data.lineEditSheet) return;
    const field = String(event.currentTarget.dataset.field ?? '');
    if (field !== 'quantity' && field !== 'unit' && field !== 'specification') return;
    this.updateLineEditValues({ [field]: '' });
  },

  stepLineQuantity(event: WechatMiniprogram.TouchEvent) {
    const sheet = this.data.lineEditSheet;
    const delta = Number(event.currentTarget.dataset.delta);
    if (!sheet || this.data.busy || (delta !== 1 && delta !== -1)) return;
    const raw = sheet.quantity.trim();
    const valid = /^[1-9]\d*$/.test(raw) && Number.isSafeInteger(Number(raw));
    if (delta === -1) {
      if (!valid || Number(raw) <= 1) return;
      this.updateLineEditValues({ quantity: String(Number(raw) - 1) });
      return;
    }
    const next = valid ? Number(raw) + 1 : 1;
    if (!Number.isSafeInteger(next)) return;
    this.updateLineEditValues({ quantity: String(next) });
  },

  pickCommonUnit(event: WechatMiniprogram.TouchEvent) {
    const unit = String(event.currentTarget.dataset.unit ?? '').trim();
    if (!unit || !this.data.lineEditSheet || this.data.busy) return;
    this.updateLineEditValues({ unit });
  },

  cancelLineEdit() {
    if (this.data.busy) return;
    this.closeLineEditSheet();
  },

  setLineEditError(message: string) {
    const sheet = this.data.lineEditSheet;
    if (sheet) {
      const updated = { ...sheet, error: message };
      this.setData({ lineEditError: message, lineEditSheet: updated, lineEditSheetRender: updated });
    } else {
      this.setData({ lineEditError: message });
    }
  },

  saveLineEdit(): Promise<void> | undefined {
    const draft = this.draft;
    const sheet = this.data.lineEditSheet;
    const lineId = sheet?.lineId || this.data.editingLineId;
    if (!draft || !lineId || this.data.busy) return;
    const found = this.findDraftLine(lineId);
    if (!found) return;
    const quantity = (sheet ? sheet.quantity : this.data.lineEdit.quantity).trim();
    const unit = (sheet ? sheet.unit : this.data.lineEdit.unit).trim();
    const specification = (sheet ? sheet.specification : (this.data.lineEdit.specification ?? found.line.specification)).trim();
    if (!/^[1-9]\d*$/.test(quantity) || !Number.isSafeInteger(Number(quantity))) {
      this.setLineEditError('数量需为正整数');
      return;
    }
    if (found.line.unit.trim() && !unit) {
      this.setLineEditError('单位不能为空');
      return;
    }
    const beforePrice = nullablePrice(found.line.price);
    const unitOrSpecChanged = unit !== found.line.unit || specification !== found.line.specification;
    return this.run(async () => {
      const customers = draft.customers.map(customer => ({ ...customer, items: customer.items.map(item =>
        item.id === lineId ? { ...item, quantity, unit, specification } : item) }));
      try {
        await this.putRequest(`/drafts/${draft.id}`, { revision: draft.revision, customers });
        await this.reload();
        if (this.data.orderSheetOpen && this.data.priceDrawerRows.some(row => row.lineId === lineId)) {
          // 该行刚通过半弹层提交了新的数量/单位/规格：重置本地规格草稿；若单位或规格已变更，一并清掉旧单位下未保存的单价与熟客价勾选。
          const cleaned = this.data.priceDrawerRows.map(row => row.lineId === lineId
            ? { ...row, inputQuantity: row.originalQuantity, inputUnit: row.originalUnit,
              inputSpecification: row.originalSpecification,
              ...(unitOrSpecChanged ? { price: '', rememberRegular: false } : {}) } : row);
          this.setData({
            priceDrawerRows: cleaned,
            ...(unitOrSpecChanged && this.data.activePriceLineId === lineId ? { activePriceInput: '' } : {}),
          });
        }
        this.closeLineEditSheet();
        this.syncPriceDrawerRows();
        const afterLine = this.findDraftLine(lineId)?.line;
        const afterPrice = afterLine ? nullablePrice(afterLine.price) : null;
        if (afterPrice !== null && !samePriceValue(beforePrice, afterPrice)) {
          const priceLabel = validTextPrice(afterPrice) ? money(yuanToCents(afterPrice)) : afterPrice;
          this.notify(`已保存，单价已自动更新为 ¥${priceLabel}`);
        } else if (beforePrice !== null && afterPrice === null) {
          this.notify('已保存，单位变更请重新填价');
        } else {
          this.notify('已保存这一行');
        }
      } catch (error) {
        await this.reloadAfterConflict(error, draftConflicts);
        this.setLineEditError(errorMessage(error));
      }
    });
  },

  armOrderSheetSettled(): void {
    if (this.orderSheetTimer !== null) clearTimeout(this.orderSheetTimer);
    this.orderSheetTimer = setTimeout(() => {
      this.orderSheetTimer = null;
      if (this.data.orderSheetOpen) this.setData({ orderSheetSettled: true });
    }, 320);
  },

  openOrderSheet(event?: WechatMiniprogram.TouchEvent): void {
    if (!this.draft || this.data.confirmed || this.data.busy || this.data.polling) return;
    if (this.orderSheetTimer !== null) {
      clearTimeout(this.orderSheetTimer);
      this.orderSheetTimer = null;
    }
    const tab = event?.currentTarget?.dataset?.tab === 'pending' ? 'pending' : 'all';
    const lineId = String(event?.currentTarget?.dataset?.line ?? '');
    const keepDirty = Boolean(this.data.orderSheetOpen && this.data.priceDrawerDirty);
    const rows = keepDirty ? this.data.priceDrawerRows : this.buildPriceRows();
    this.resetDrawerVoice();
    this.resetUndoDelete();
    this.closeLinkPartySheet();
    this.lineTouch = null;
    this.setData({ error: '', orderSheetMounted: true, orderSheetOpen: true, orderSheetTab: tab, orderSheetStep: 'list', sheetPreview: null,
      priceDrawerOpen: tab === 'pending', priceDrawerRows: rows, priceDrawerDirty: keepDirty, priceDrawerError: '',
      priceDrawerFilledCount: this.countFilledDrawerRows(rows), quickPriceActionLabel: '下一项',
      editingLineId: '', lineEdit: { quantity: '', unit: '', specification: '' }, lineEditError: '', orderSheetFocusId: '', swipedLineId: '',
      lineEditSheet: null, lineEditSheetRender: null, lineEditKeyboardHeight: 0,
      orderSheetSettled: false, activeJumpCustomerId: '',
      priceDrawerFocusId: tab === 'pending' && lineId && rows.some(row => row.lineId === lineId) ? `pf-${lineId}` : '',
      ...this.quickPriceResetPatch() });
    this.armOrderSheetSettled();
  },

  openPriceDrawer(event?: WechatMiniprogram.TouchEvent): void {
    if (!this.draft || this.data.confirmed || this.data.busy || this.data.polling) return;
    const rows = this.buildPriceRows();
    if (!rows.length) {
      this.closeOrderSheet();
      this.notify('当前没有待填价货品');
      return;
    }
    if (this.orderSheetTimer !== null) {
      clearTimeout(this.orderSheetTimer);
      this.orderSheetTimer = null;
    }
    const lineId = String(event?.currentTarget.dataset.line ?? '');
    this.resetDrawerVoice();
    this.resetUndoDelete();
    this.closeLinkPartySheet();
    this.lineTouch = null;
    this.setData({ error: '', orderSheetMounted: true, orderSheetOpen: true, orderSheetTab: 'pending', orderSheetStep: 'list', sheetPreview: null,
      priceDrawerOpen: true, priceDrawerRows: rows, priceDrawerDirty: false, priceDrawerError: '',
      priceDrawerFilledCount: this.countFilledDrawerRows(rows), quickPriceActionLabel: '下一项',
      editingLineId: '', lineEdit: { quantity: '', unit: '', specification: '' }, lineEditError: '', orderSheetFocusId: '', swipedLineId: '',
      lineEditSheet: null, lineEditSheetRender: null, lineEditKeyboardHeight: 0,
      orderSheetSettled: false,
      priceDrawerFocusId: lineId && rows.some(row => row.lineId === lineId) ? `pf-${lineId}` : '',
      ...this.quickPriceResetPatch() });
    this.armOrderSheetSettled();
  },

  switchOrderSheetTab(event: WechatMiniprogram.TouchEvent): void {
    const tab = event.currentTarget.dataset.tab === 'pending' ? 'pending' : 'all';
    if (tab === this.data.orderSheetTab && this.data.orderSheetStep === 'list') return;
    this.resetDrawerVoice();
    this.resetUndoDelete();
    this.resetQuickPriceBar();
    this.lineTouch = null;
    const priceDrawerRows = tab === 'pending'
      ? (this.data.priceDrawerDirty ? this.data.priceDrawerRows : this.buildPriceRows())
      : this.data.priceDrawerRows;
    this.setData({ orderSheetTab: tab, orderSheetStep: 'list', sheetPreview: null, priceDrawerOpen: tab === 'pending',
      priceDrawerRows, priceDrawerError: '', priceDrawerFocusId: '', swipedLineId: '',
      priceDrawerFilledCount: this.countFilledDrawerRows(priceDrawerRows), quickPriceActionLabel: '下一项',
      editingLineId: '', lineEdit: { quantity: '', unit: '', specification: '' }, lineEditError: '', orderSheetFocusId: '', activeJumpCustomerId: '',
      lineEditSheet: null, lineEditSheetRender: null, lineEditKeyboardHeight: 0 });
  },

  onOrderSheetMaskTap(): void {
    if (this.data.busy) return;
    this.requestCloseOrderSheet();
  },

  jumpToSheetCustomer(event: WechatMiniprogram.TouchEvent): void {
    const customerId = String(event.currentTarget.dataset.customer ?? '');
    if (!customerId) return;
    const focus = `sc-${customerId}`;
    const repeat = this.data.orderSheetFocusId === focus;
    this.setData({ orderSheetFocusId: repeat ? '' : focus, activeJumpCustomerId: customerId });
    if (repeat) this.setData({ orderSheetFocusId: focus });
  },

  requestCloseOrderSheet(): void {
    if (this.data.busy) return;
    if (this.data.priceDrawerDirty && typeof wx.showModal === 'function') {
      wx.showModal({
        title: '放弃未保存单价',
        content: '刚填的单价还没保存，直接关闭会丢失，确定放弃吗？',
        confirmText: '放弃修改',
        success: ({ confirm }) => { if (confirm) this.closeOrderSheet(); },
        fail: () => {},
      });
      return;
    }
    this.closeOrderSheet();
  },

  closeOrderSheet(): void {
    if (this.orderSheetTimer !== null) clearTimeout(this.orderSheetTimer);
    if (this.lineEditSheetTimer !== null) {
      clearTimeout(this.lineEditSheetTimer);
      this.lineEditSheetTimer = null;
    }
    this.resetDrawerVoice();
    this.resetUndoDelete();
    this.closeLinkPartySheet();
    this.lineTouch = null;
    if (!this.data.orderSheetMounted) {
      this.setData({ orderSheetOpen: false, orderSheetTab: 'all', orderSheetStep: 'list', sheetPreview: null,
        priceDrawerOpen: false, priceDrawerRows: [], priceDrawerDirty: false, priceDrawerError: '', priceDrawerFocusId: '',
        priceDrawerFilledCount: 0, quickPriceActionLabel: '下一项',
        orderSheetSettled: false, swipedLineId: '', editingLineId: '', lineEdit: { quantity: '', unit: '', specification: '' },
        lineEditError: '', lineEditSheet: null, lineEditSheetRender: null, lineEditKeyboardHeight: 0,
        orderSheetFocusId: '', activeJumpCustomerId: '', ...this.quickPriceResetPatch() });
      return;
    }
    this.setData({ orderSheetOpen: false, priceDrawerOpen: false, priceDrawerDirty: false, priceDrawerError: '', priceDrawerFocusId: '',
      priceDrawerFilledCount: 0, quickPriceActionLabel: '下一项',
      orderSheetSettled: false, swipedLineId: '', editingLineId: '', lineEdit: { quantity: '', unit: '', specification: '' },
      lineEditError: '', lineEditSheet: null, lineEditSheetRender: null, lineEditKeyboardHeight: 0,
      orderSheetFocusId: '', activeJumpCustomerId: '', ...this.quickPriceResetPatch() });
    this.orderSheetTimer = setTimeout(() => {
      this.orderSheetTimer = null;
      if (!this.data.orderSheetOpen) {
        this.setData({ orderSheetMounted: false, orderSheetTab: 'all', orderSheetStep: 'list', sheetPreview: null,
          priceDrawerRows: [], orderSheetSettled: false });
      }
    }, 240);
  },

  closePriceDrawer(): void {
    this.closeOrderSheet();
  },

  continueWithAgent(): void {
    this.closeOrderSheet();
    if (this.data.confirmed) return;
    this.setData({ inputMode: 'text', focusInput: !this.data.busy, voiceCorrectionHint: '' });
  },

  // ---- 7.1-5 单据本一键清空与左滑免确认删除 / 7.1-r3-2 常驻清除本趟 ----

  canClearTripNow(summary?: ReturnType<typeof draftSummary> | null): boolean {
    const current = summary === undefined ? this.data.draftSummary : summary;
    return Boolean(!this.data.confirmed && (current?.hasLines || this.turns.length ||
      this.data.attachments.length || this.data.uploadQueue.length || this.data.readyImages.length ||
      this.data.uploadRows.length || this.data.text.trim()));
  },

  syncCanClearTrip() {
    const canClearTrip = this.canClearTripNow();
    if (canClearTrip !== this.data.canClearTrip) this.setData({ canClearTrip });
  },

  confirmClearDraft(): void {
    const draft = this.draft;
    if (!draft || this.data.confirmed || this.data.busy || this.data.polling || !this.canClearTripNow()) return;
    const summary = this.data.draftSummary;
    // 仅输入框文字、待发图或上传队列时没有服务端记录，直接清零不打扰用户。
    const hasServerRecord = Boolean(summary?.hasLines || this.turns.length);
    if (!hasServerRecord || typeof wx.showModal !== 'function') {
      void this.clearCurrentTrip();
      return;
    }
    wx.showModal({
      title: '清除本趟全部记录',
      content: summary?.hasLines
        ? `将清除当前 ${summary.customerCount} 家门店共 ${summary.lineCount} 样货品及全部对话记录，回到空白录单页，确定清除吗？`
        : '将清除当前全部对话记录并回到空白录单页，确定清除吗？',
      confirmText: '确认清除',
      success: ({ confirm }) => { if (confirm) void this.clearCurrentTrip(); },
      fail: () => {},
    });
  },

  clearCurrentTrip(): Promise<void> | undefined {
    const draft = this.draft;
    if (!draft || this.data.confirmed || this.data.busy || this.data.polling) return;
    const summary = this.data.draftSummary;
    const hasServerRecord = Boolean(summary?.hasLines || this.turns.length);
    const hadServerMaterials = hasServerRecord || this.data.attachments.length > 0 || this.data.readyImages.length > 0 ||
      this.data.uploadRows.some(row => !row.local) ||
      (summary?.unnamedCustomers ?? []).some(customer => customer.materialIds.length > 0);
    // 清空前先推进本趟代次，正在进行的上传、轮询与缩略图回写都不再落回页面。
    this.generation += 1;
    this.pauseUpload = true;
    this.activeUploads.clear();
    this.discardVoice = true;
    this.voiceCapture?.cancel();
    this.voiceFile = null;
    this.voiceMeta = null;
    const staged = (() => {
      try { return typeof wx.getStorageSync === 'function' ? stagedMaterials().filter(item => item.draftId === draft.id) : []; }
      catch { return []; }
    })();
    if (staged.length) {
      try { forgetStaged(staged); } catch { /* 本机暂存清理失败不影响清除 */ }
    }
    this.closeOrderSheet();
    this.closeCustomerSheet();
    this.closeLinkPartySheet();
    this.closePriceEditSheet();
    this.closeLineEditSheet();
    this.thumbFailures.clear();
    this.thumbErrorRetried.clear();
    this.setData({ text: '', attachments: [], uploadQueue: [], readyImages: [], uploadRows: [],
      materialThumbs: {}, pendingMaterial: '', uploadLabel: '', voiceCorrectionHint: '', error: '', notice: '',
      canClearTrip: false, focusInput: false, voicePhase: '', voiceRetry: false });
    if (!hasServerRecord && !hadServerMaterials) {
      // 纯本地草稿：从未提交过服务器，本页清零即可回到默认欢迎态。
      this.render();
      this.notify('已清除本趟记录');
      return;
    }
    return this.run(async () => {
      try {
        await this.request(`/drafts/${draft.id}/clear`, { revision: draft.revision });
        await this.reload(true);
        this.notify('已清除本趟记录');
      } catch (error) {
        await this.reloadAfterConflict(error, draftConflicts);
        throw error;
      }
    });
  },

  collapseSwipe() {
    this.lineTouch = null;
    if (this.data.swipedLineId) this.setData({ swipedLineId: '' });
  },

  onLineTouchStart(event: WechatMiniprogram.TouchEvent) {
    const touch = event.touches?.[0];
    const lineId = String(event.currentTarget.dataset.line ?? '');
    if (!touch || !lineId) return;
    if (this.data.swipedLineId && this.data.swipedLineId !== lineId) this.setData({ swipedLineId: '' });
    this.lineTouch = { lineId, x: touch.clientX, y: touch.clientY };
  },

  onLineTouchMove(event: WechatMiniprogram.TouchEvent) {
    const start = this.lineTouch;
    const touch = event.touches?.[0];
    if (!start || !touch) return;
    const dx = touch.clientX - start.x;
    const dy = touch.clientY - start.y;
    // 只有横向位移明显大于纵向、且超过 28px 才判定为左滑删手势，避免影响上下滚动。
    if (Math.abs(dx) < 28 || Math.abs(dx) <= Math.abs(dy)) return;
    const swipedLineId = dx <= -28 ? start.lineId : '';
    if (this.data.swipedLineId !== swipedLineId) this.setData({ swipedLineId });
  },

  onLineTouchEnd() {
    this.lineTouch = null;
  },

  deleteDraftLine(event: WechatMiniprogram.TouchEvent): Promise<void> | undefined {
    const lineId = String(event.currentTarget.dataset.line ?? '');
    const customerId = String(event.currentTarget.dataset.customer ?? '');
    const draft = this.draft;
    if (!lineId || !draft || this.data.busy || this.data.polling) return;
    const customer = draft.customers.find(entry => entry.id === customerId && entry.items.some(item => item.id === lineId))
      ?? draft.customers.find(entry => entry.items.some(item => item.id === lineId));
    if (!customer) return;
    const lineIndex = customer.items.findIndex(item => item.id === lineId);
    const line = customer.items[lineIndex];
    if (!line) return;
    const wasActive = this.data.activePriceLineId === lineId;
    const prevActiveIndex = this.data.activePriceIndex;
    const syncOptions = this.data.orderSheetTab === 'pending' && wasActive
      ? { fallbackActiveIndex: prevActiveIndex } : undefined;
    this.resetUndoDelete();
    const lineConflicts = (customer.pendingConflicts ?? [])
      .filter(conflict => conflict.lineId === lineId)
      .map(conflict => ({ ...conflict }));
    this.deletedLine = { draftCustomerId: customer.id, customer: customer.customer,
      partyId: customer.partyId ?? null, lineIndex, line: { ...line },
      sourceMaterialIds: customer.sourceMaterialIds?.slice(),
      ...(customer.sourceTextExcerpt ? { sourceTextExcerpt: customer.sourceTextExcerpt } : {}),
      ...(lineConflicts.length ? { pendingConflicts: lineConflicts } : {}) };
    const customers = draft.customers
      .map(entry => entry.id === customer.id
        ? { ...entry, items: entry.items.filter(item => item.id !== lineId) }
        : entry)
      .filter(entry => entry.items.length > 0);
    if (!customers.length) customers.push(emptyCustomer(newId));
    return this.run(async () => {
      let saved: { draft: TripDraft };
      try {
        saved = await this.putRequest<{ draft: TripDraft }>(`/drafts/${draft.id}`, { revision: draft.revision, customers });
      } catch (error) {
        this.deletedLine = null;
        await this.reloadAfterConflict(error, draftConflicts);
        throw error;
      }
      // 删除已成功：先吃下服务端新草稿与版本号，撤销即使随后刷新失败也能用新版本重放。
      if (saved?.draft) this.draft = saved.draft;
      this.setData({ swipedLineId: '',
        undoDeleteBar: { text: `已删除「${lineNameOnly(line)}」`, lineId } });
      this.armUndoDelete();
      this.render();
      try {
        await this.reload();
        this.syncPriceDrawerRows(syncOptions);
      } catch (error) {
        if (saved?.draft) this.syncPriceDrawerRows(syncOptions);
        // 刷新失败不得回滚已删除结果；保留撤销条，由外层统一提示重试。
        throw error;
      }
    });
  },

  armUndoDelete() {
    if (this.undoDeleteTimer !== null) clearTimeout(this.undoDeleteTimer);
    this.undoDeleteTimer = setTimeout(() => {
      this.undoDeleteTimer = null;
      this.deletedLine = null;
      if (this.data.undoDeleteBar) this.setData({ undoDeleteBar: null });
    }, 4500);
  },

  undoDeleteLine(): Promise<void> | undefined {
    const snapshot = this.deletedLine;
    const draft = this.draft;
    if (!snapshot || !draft || this.data.busy || this.data.polling) return;
    if (this.undoDeleteTimer !== null) clearTimeout(this.undoDeleteTimer);
    this.undoDeleteTimer = null;
    this.setData({ swipedLineId: '' });
    const isPlaceholder = (item: ItemInput) => !item.product.trim() && !item.brand.trim() &&
      !item.specification.trim() && !item.quantity.trim() && !(item.price ?? '').trim();
    const autoPriced = snapshot.line.priceSource === 'catalog' || snapshot.line.priceSource === 'customer_price'
      || (snapshot.line.priceSource === 'customer_history' && Boolean(snapshot.line.catalogVariantId));
    const restoredLine = autoPriced ? { ...snapshot.line, price: null, priceSource: null } : { ...snapshot.line };
    return this.run(async () => {
      try {
        let customers = draft.customers.map(entry => {
          if (entry.id !== snapshot.draftCustomerId) return entry;
          const at = Math.min(snapshot.lineIndex, entry.items.length);
          const pendingConflicts = mergePendingConflicts(entry.pendingConflicts, snapshot.pendingConflicts);
          return { ...entry, items: [...entry.items.slice(0, at), { ...restoredLine }, ...entry.items.slice(at)],
            ...(pendingConflicts?.length ? { pendingConflicts } : {}) };
        });
        if (!customers.some(entry => entry.id === snapshot.draftCustomerId)) {
          // 门店已被删行带走时重建该门店，并移除自动补出的空占位客户。
          const kept = customers.filter(entry => entry.customer.trim() || entry.items.some(item => !isPlaceholder(item)));
          customers = [...kept, { id: snapshot.draftCustomerId, customer: snapshot.customer,
            partyId: snapshot.partyId, items: [{ ...restoredLine }],
            ...(snapshot.sourceMaterialIds?.length ? { sourceMaterialIds: snapshot.sourceMaterialIds } : {}),
            ...(snapshot.sourceTextExcerpt ? { sourceTextExcerpt: snapshot.sourceTextExcerpt } : {}),
            ...(snapshot.pendingConflicts?.length ? { pendingConflicts: snapshot.pendingConflicts } : {}) }];
        }
        await this.putRequest(`/drafts/${draft.id}`, { revision: draft.revision, customers,
          ...(autoPriced ? { repriceLineIds: [snapshot.line.id],
            ...(snapshot.line.catalogVariantId ? { repriceVariants: { [snapshot.line.id]: snapshot.line.catalogVariantId } } : {}) } : {}) });
        this.deletedLine = null;
        this.setData({ undoDeleteBar: null });
        await this.reload();
        this.syncPriceDrawerRows();
        this.notify('已撤销删除');
      } catch (error) {
        // 断网或 5xx 时保留快照和撤销条，重新计时让配送员可以再试一次。
        if (this.deletedLine === snapshot && agentSession.token && this.draft) {
          this.setData({ undoDeleteBar: { text: `已删除「${lineNameOnly(snapshot.line)}」`, lineId: snapshot.line.id } });
          this.armUndoDelete();
        }
        await this.reloadAfterConflict(error, draftConflicts);
        throw error;
      }
    });
  },

  editPriceDrawerPrice(event: WechatMiniprogram.Input) {
    const lineId = String(event.currentTarget.dataset.line ?? this.data.activePriceLineId ?? '');
    const index = this.data.priceDrawerRows.findIndex(row => row.lineId === lineId);
    if (index < 0) return;
    const value = String(event.detail.value ?? '');
    // 只按微信原生单字段路径写一行，绝不再把整组 62 行数组塞回 setData。
    const nextRows = this.data.priceDrawerRows.map((row, cursor) => cursor === index ? { ...row, price: value } : row);
    const priceDrawerDirty = Boolean(this.priceDrawerCustomers(nextRows));
    const activeIndex = nextRows.findIndex(row => row.lineId === this.data.activePriceLineId);
    const patch: Record<string, unknown> = {
      [`priceDrawerRows[${index}].price`]: value,
      priceDrawerFocusId: '',
      priceDrawerError: '',
      priceDrawerDirty,
      priceDrawerFilledCount: this.countFilledDrawerRows(nextRows),
      quickPriceActionLabel: this.quickPriceActionLabelFor(nextRows, activeIndex, priceDrawerDirty),
    };
    if (this.data.activePriceLineId === lineId) patch.activePriceInput = value;
    if (this.data.activePriceRow && this.data.activePriceRow.lineId === lineId) {
      patch.activePriceRow = { ...this.data.activePriceRow, price: value };
    }
    this.setData(patch);
  },

  toggleQuickPriceRemember() {
    const row = this.data.activePriceRow;
    if (!row || (!row.partyId && row.customerName === '未命名客户')) return;
    const index = this.data.priceDrawerRows.findIndex(entry => entry.lineId === row.lineId);
    if (index < 0) return;
    const rememberRegular = !row.rememberRegular;
    this.setData({ [`priceDrawerRows[${index}].rememberRegular`]: rememberRegular,
      'activePriceRow.rememberRegular': rememberRegular });
  },

  applyRefPrice(event: WechatMiniprogram.TouchEvent) {
    if (this.data.swipedLineId) {
      this.collapseSwipe();
      return;
    }
    const lineId = String(event.currentTarget.dataset.line ?? '');
    const value = String(event.currentTarget.dataset.value ?? '');
    if (!value) return;
    const index = this.data.priceDrawerRows.findIndex(row => row.lineId === lineId);
    if (index < 0) return;
    const nextRows = this.data.priceDrawerRows.map((row, cursor) => cursor === index ? { ...row, price: value } : row);
    const priceDrawerDirty = Boolean(this.priceDrawerCustomers(nextRows));
    const activeIndex = nextRows.findIndex(row => row.lineId === this.data.activePriceLineId);
    const patch: Record<string, unknown> = {
      [`priceDrawerRows[${index}].price`]: value,
      priceDrawerFocusId: '',
      priceDrawerError: '',
      priceDrawerDirty,
      priceDrawerFilledCount: this.countFilledDrawerRows(nextRows),
      quickPriceActionLabel: this.quickPriceActionLabelFor(nextRows, activeIndex, priceDrawerDirty),
    };
    if (this.data.activePriceLineId === lineId) patch.activePriceInput = value;
    if (this.data.activePriceRow && this.data.activePriceRow.lineId === lineId) {
      patch.activePriceRow = { ...this.data.activePriceRow, price: value };
    }
    this.setData(patch);
  },

  toggleDrawerSpec(event: WechatMiniprogram.TouchEvent) {
    if (this.data.swipedLineId) {
      this.collapseSwipe();
      return;
    }
    const lineId = String(event.currentTarget.dataset.line ?? '');
    const index = this.data.priceDrawerRows.findIndex(row => row.lineId === lineId);
    if (index < 0) return;
    // 任意时刻列表内最多只展开一行的单位/规格编辑，避免原生输入框堆叠。
    const open = !this.data.priceDrawerRows[index].showSpec;
    const patch: Record<string, unknown> = { priceDrawerFocusId: '' };
    this.data.priceDrawerRows.forEach((row, cursor) => {
      const showSpec = cursor === index ? open : false;
      if (row.showSpec !== showSpec) patch[`priceDrawerRows[${cursor}].showSpec`] = showSpec;
    });
    if (this.data.activePriceRow && this.data.activePriceRow.lineId === lineId) {
      patch.activePriceRow = { ...this.data.activePriceRow, showSpec: open };
    }
    this.setData(patch);
  },

  editPriceDrawerField(event: WechatMiniprogram.Input) {
    const lineId = String(event.currentTarget.dataset.line ?? '');
    const field = String(event.currentTarget.dataset.field ?? '');
    if (field !== 'quantity' && field !== 'unit' && field !== 'specification') return;
    this.setPriceDrawerFieldValue(lineId, field, String(event.detail.value ?? ''));
  },

  clearPriceDrawerField(event: WechatMiniprogram.TouchEvent): void {
    if (this.data.busy) return;
    const lineId = String(event.currentTarget.dataset.line ?? '');
    const field = String(event.currentTarget.dataset.field ?? '');
    if (field !== 'quantity' && field !== 'unit' && field !== 'specification') return;
    this.setPriceDrawerFieldValue(lineId, field, '');
  },

  setPriceDrawerFieldValue(lineId: string, field: 'quantity' | 'unit' | 'specification', value: string): void {
    const index = this.data.priceDrawerRows.findIndex(row => row.lineId === lineId);
    if (index < 0) return;
    const current = this.data.priceDrawerRows[index];
    const key = field === 'quantity' ? 'inputQuantity' : field === 'unit' ? 'inputUnit' : 'inputSpecification';
    const unitOrSpecChanged = (field === 'unit' || field === 'specification') && value.trim() !== current[key].trim();
    const isActiveLine = this.data.activePriceLineId === lineId;
    const resetStalePrice = unitOrSpecChanged
      && (current.price !== '' || current.rememberRegular || (isActiveLine && this.data.activePriceInput !== ''));
    const nextRows = this.data.priceDrawerRows.map((row, cursor) => cursor === index
      ? { ...row, [key]: value, ...(resetStalePrice ? { price: '', rememberRegular: false } : {}) }
      : row);
    const priceDrawerDirty = Boolean(this.priceDrawerCustomers(nextRows));
    const activeIndex = nextRows.findIndex(row => row.lineId === this.data.activePriceLineId);
    const patch: Record<string, unknown> = {
      [`priceDrawerRows[${index}].${key}`]: value,
      priceDrawerFocusId: '',
      priceDrawerError: '',
      priceDrawerDirty,
      priceDrawerFilledCount: this.countFilledDrawerRows(nextRows),
      quickPriceActionLabel: this.quickPriceActionLabelFor(nextRows, activeIndex, priceDrawerDirty),
    };
    if (resetStalePrice) {
      patch[`priceDrawerRows[${index}].price`] = '';
      patch[`priceDrawerRows[${index}].rememberRegular`] = false;
      if (isActiveLine) patch.activePriceInput = '';
    }
    if (this.data.activePriceRow && this.data.activePriceRow.lineId === lineId) {
      patch.activePriceRow = {
        ...this.data.activePriceRow,
        [key]: value,
        ...(resetStalePrice ? { price: '', rememberRegular: false } : {}),
      };
    }
    this.setData(patch);
  },

  // 同屏语音：单行直报数字与底部连报都只回填本地输入框，是否提交仍由「保存价格」决定。
  toggleRowVoicePrice(event: WechatMiniprogram.TouchEvent) {
    const lineId = String(event.currentTarget.dataset.line ?? '');
    if (!lineId || !this.draft || this.data.busy || this.data.polling) return;
    if (this.data.drawerVoicePhase) {
      this.collapseSwipe();
      this.stopDrawerVoice();
      return;
    }
    if (this.data.swipedLineId) {
      this.collapseSwipe();
      return;
    }
    void this.recordDrawerVoice('row', lineId);
  },

  toggleBatchVoicePrice() {
    if (!this.draft || this.data.busy || this.data.polling) return;
    if (this.data.drawerVoicePhase) {
      this.stopDrawerVoice();
      return;
    }
    void this.recordDrawerVoice('batch');
  },

  stopDrawerVoice() {
    if (this.data.drawerVoicePhase === '准备录音') {
      this.resetDrawerVoice();
      return;
    }
    if (this.data.drawerVoicePhase !== '录音中' || !this.drawerVoiceCapture) return;
    this.setData({ drawerVoicePhase: '正在识别' });
    this.drawerVoiceCapture.stop();
  },

  async recordDrawerVoice(target: 'row' | 'batch', lineId = '') {
    const draft = this.draft;
    if (!draft || this.data.drawerVoicePhase) return;
    this.resetDrawerVoice();
    const runId = ++this.drawerVoiceRunId;
    const generation = this.generation;
    const current = () => runId === this.drawerVoiceRunId && generation === this.generation;
    this.setData({ drawerVoiceTarget: target, drawerVoiceLineId: target === 'row' ? lineId : '',
      drawerVoicePhase: '准备录音', priceDrawerError: '' });
    try {
      const capture = startVoiceRecording(() => {
        if (current() && this.data.drawerVoiceTarget === target) this.setData({ drawerVoicePhase: '录音中' });
      });
      this.drawerVoiceCapture = capture;
      const path = await capture.done;
      if (!current()) return;
      this.setData({ drawerVoicePhase: '正在识别' });
      const bytes = await readVoiceFile(path);
      if (!current()) return;
      const result = await transcribeVoice(draft, bytes, agentSession.token, true);
      if (!current()) return;
      if (result.draftId !== this.draft?.id || result.revision !== this.draft.revision) {
        this.notify('本趟订单有变动，请重新说一次单价');
        return;
      }
      this.applyDrawerSpokenPrices(target, lineId, result.text || '');
    } catch (error) {
      if (!current()) return;
      if (error instanceof VoicePermissionError || error instanceof VoiceFileError ||
        (error instanceof WorkspaceError && error.status < 500)) this.notify(error.message);
      else this.notify('语音没听清，请重新说一次单价');
    } finally {
      if (current()) {
        this.drawerVoiceCapture = null;
        this.setData({ drawerVoiceTarget: '', drawerVoiceLineId: '', drawerVoicePhase: '' });
      }
    }
  },

  applyDrawerSpokenPrices(target: 'row' | 'batch', lineId: string, text: string) {
    const spoken = text.trim();
    if (target === 'row') {
      const price = parseSingleSpokenPrice(spoken);
      if (!price) {
        this.notify(`没听清单价${spoken ? `：${spoken}` : ''}，请再报一次数字`);
        return;
      }
      if (!this.fillDrawerPrices([{ lineId, price }])) return;
      this.notify('已填入这一行，核对后点「保存价格」');
      return;
    }
    const fills = parseBatchSpokenPrices(spoken,
      this.data.priceDrawerRows.map(row => ({ lineId: row.lineId, productName: row.productName })));
    if (!fills.length || !this.fillDrawerPrices(fills)) {
      this.notify(`没听清单价${spoken ? `：${spoken}` : ''}，可点单行麦克风直报数字`);
      return;
    }
    this.notify(`已填入 ${fills.length} 样单价，核对后点「保存价格」`);
  },

  fillDrawerPrices(fills: { lineId: string; price: string }[]): boolean {
    const values = new Map(fills.map(fill => [fill.lineId, fill.price]));
    const priceFlash: Record<string, boolean> = { ...this.data.priceFlash };
    let filled = 0;
    const priceDrawerRows = this.data.priceDrawerRows.map(row => {
      const price = values.get(row.lineId);
      if (price === undefined) return row;
      filled += 1;
      priceFlash[row.lineId] = true;
      return { ...row, price };
    });
    if (!filled) return false;
    if (this.drawerHighlightTimer !== null) clearTimeout(this.drawerHighlightTimer);
    const activeIndex = priceDrawerRows.findIndex(row => row.lineId === this.data.activePriceLineId);
    const activePatch = activeIndex >= 0
      ? { activePriceRow: priceDrawerRows[activeIndex], activePriceIndex: activeIndex,
        activePriceInput: priceDrawerRows[activeIndex].price }
      : {};
    const priceDrawerDirty = Boolean(this.priceDrawerCustomers(priceDrawerRows));
    this.setData({ priceDrawerFocusId: '', priceDrawerRows, priceFlash, priceDrawerDirty,
      priceDrawerFilledCount: this.countFilledDrawerRows(priceDrawerRows),
      quickPriceActionLabel: this.quickPriceActionLabelFor(priceDrawerRows, activeIndex, priceDrawerDirty),
      ...activePatch });
    this.drawerHighlightTimer = setTimeout(() => {
      this.drawerHighlightTimer = null;
      if (Object.keys(this.data.priceFlash).length) this.setData({ priceFlash: {} });
    }, 1600);
    return true;
  },

  validatePriceDrawer(rows: PriceDrawerRow[]): string {
    for (const row of rows) {
      const price = row.price.trim();
      if (price && !validTextPrice(price)) return `${row.productName}：单价需大于 0，最多两位小数`;
      if (row.inputQuantity.trim() !== row.originalQuantity.trim()) {
        const qty = row.inputQuantity.trim();
        if (!/^[1-9]\d*$/.test(qty) || !Number.isSafeInteger(Number(qty))) {
          return `${row.productName}：数量需为正整数`;
        }
      }
      if (row.inputUnit.trim() !== row.originalUnit.trim() && !row.inputUnit.trim()) {
        return `${row.productName}：单位不能为空`;
      }
    }
    return '';
  },

  priceDrawerCustomers(rows?: PriceDrawerRow[]): TripDraft['customers'] | null {
    const draft = this.draft;
    if (!draft) return null;
    const byLine = new Map((rows ?? this.data.priceDrawerRows).map(row => [row.lineId, row]));
    let changed = false;
    const customers = draft.customers.map(customer => ({ ...customer, items: customer.items.map(item => {
      const row = byLine.get(item.id);
      if (!row) return item;
      const priceEdited = row.price.trim() !== '';
      const qtyEdited = row.inputQuantity.trim() !== row.originalQuantity.trim();
      const unitEdited = row.inputUnit.trim() !== row.originalUnit.trim();
      const specEdited = row.inputSpecification.trim() !== row.originalSpecification.trim();
      // 没在抽屉里动过的字段保留最新草稿值；只改单价不能把别处刚保存的单位和规格清空。
      const price = priceEdited ? row.price.trim() || null : nullablePrice(item.price);
      const quantity = qtyEdited ? row.inputQuantity.trim() : item.quantity;
      const unit = unitEdited ? row.inputUnit.trim() : item.unit;
      const specification = specEdited ? row.inputSpecification.trim() : item.specification;
      if (price !== nullablePrice(item.price) || quantity !== item.quantity || unit !== item.unit || specification !== item.specification) {
        changed = true;
      }
      return { ...item, price, quantity, unit, specification };
    }) }));
    return changed ? customers : null;
  },

  savePriceDrawer(): Promise<void> | undefined {
    const draft = this.draft;
    if (!draft || this.data.busy) return;
    const invalid = this.validatePriceDrawer(this.data.priceDrawerRows);
    if (invalid) {
      this.setData({ priceDrawerError: invalid });
      return;
    }
    const customers = this.priceDrawerCustomers();
    if (!customers) {
      this.setData({ priceDrawerDirty: false, priceDrawerError: '' });
      this.notify('还没有改动');
      return;
    }
    const rememberRows = this.data.priceDrawerRows.filter(row => row.rememberRegular
      && (Boolean(row.partyId) || row.customerName !== '未命名客户')
      && row.inputUnit.trim() && nullablePrice(row.price) !== null && validTextPrice(row.price.trim())
      && (row.catalogVariantId || row.product.trim()));
    this.setData({ priceDrawerError: '' });
    return this.run(async () => {
      try {
        await this.putRequest(`/drafts/${draft.id}`, { revision: draft.revision, customers });
        await this.reload();
        if (this.drawerHighlightTimer !== null) clearTimeout(this.drawerHighlightTimer);
        this.drawerHighlightTimer = null;
        const nextRows = this.buildPriceRows();
        this.setData({ priceDrawerRows: nextRows, priceDrawerDirty: false, priceDrawerError: '',
          priceDrawerFilledCount: this.countFilledDrawerRows(nextRows), quickPriceActionLabel: '下一项',
          priceDrawerFocusId: '', priceFlash: {}, ...this.quickPriceResetPatch() });
        let remembered = 0;
        let failed = 0;
        const resolvedParties = new Map<string, string>();
        const failedCustomers = new Set<string>();
        let linkedAny = false;
        const ensurePartyId = async (row: PriceDrawerRow): Promise<string | null> => {
          if (row.partyId) return row.partyId;
          const cached = resolvedParties.get(row.draftCustomerId);
          if (cached) return cached;
          if (failedCustomers.has(row.draftCustomerId)) return null;
          const currentDraft = this.draft;
          const currentCustomer = currentDraft?.customers.find(entry => entry.id === row.draftCustomerId);
          if (typeof currentCustomer?.partyId === 'string') {
            resolvedParties.set(row.draftCustomerId, currentCustomer.partyId);
            return currentCustomer.partyId;
          }
          const token = agentSession.token;
          if (!token) return null;
          const customerId = await resolveOrCreatePartyId(
            { customers: this.memory?.customers ?? [], aliases: this.memory?.aliases ?? [] },
            row.customerName,
            token,
          );
          if (currentDraft && currentCustomer && typeof currentCustomer.partyId !== 'string') {
            await this.request<ChoiceResult>('/agent/customer-choice', {
              draftId: currentDraft.id, revision: currentDraft.revision, draftCustomerId: row.draftCustomerId,
              choice: 'existing', customerId, remember: false,
            });
            await this.reload();
            linkedAny = true;
          }
          resolvedParties.set(row.draftCustomerId, customerId);
          return customerId;
        };
        let ambiguousMessage = '';
        for (const row of rememberRows) {
          let partyId: string | null = null;
          try {
            partyId = await ensurePartyId(row);
          } catch (error) {
            if (error instanceof WorkspaceError && (error.status === 401 || (error.status === 403 && error.code === 'account_disabled'))) throw error;
            if (errorMessage(error) === AMBIGUOUS_SAME_NAME_MESSAGE) ambiguousMessage = AMBIGUOUS_SAME_NAME_MESSAGE;
            failedCustomers.add(row.draftCustomerId);
            failed += 1;
            continue;
          }
          if (!partyId) {
            failed += 1;
            continue;
          }
          const unchanged = row.inputUnit.trim() === row.originalUnit.trim()
            && row.inputSpecification.trim() === row.originalSpecification.trim();
          const body: Record<string, unknown> = { requestId: newId(), unitPriceCents: yuanToCents(row.price.trim()) };
          if (row.catalogVariantId && unchanged) {
            Object.assign(body, { catalogVariantId: row.catalogVariantId, expectedProduct: row.product,
              expectedBrand: row.brand, expectedSpecification: row.originalSpecification, expectedUnit: row.originalUnit });
          } else {
            body.product = row.product;
            body.brand = row.brand;
            body.specification = row.inputSpecification.trim();
            body.unit = row.inputUnit.trim();
          }
          try {
            await workspaceRequest('POST', `/customers/${encodeURIComponent(partyId)}/prices`,
              agentSession.token, body);
            remembered += 1;
          } catch (error) {
            if (error instanceof WorkspaceError && (error.status === 401 || (error.status === 403 && error.code === 'account_disabled'))) throw error;
            failed += 1;
          }
        }
        if (linkedAny) {
          const syncedRows = this.buildPriceRows();
          this.setData({ priceDrawerRows: syncedRows,
            priceDrawerFilledCount: this.countFilledDrawerRows(syncedRows),
            quickPriceActionLabel: '下一项' });
        }
        if (failed > 0) {
          this.setData({ priceDrawerError: ambiguousMessage
            ? `单价已保存到本单，但有 ${failed} 项熟客价未记住：${ambiguousMessage}`
            : `单价已保存到本单，但有 ${failed} 项熟客价记住失败` });
          this.notify(`熟客价有 ${failed} 项没记住`);
        } else if (remembered > 0) {
          if (typeof wx.showToast === 'function') wx.showToast({ title: `已保存并记住 ${remembered} 项熟客价`, icon: 'success' });
        } else if (typeof wx.showToast === 'function') wx.showToast({ title: '已保存修改', icon: 'success' });
      } catch (error) {
        if (error instanceof WorkspaceError && error.code === 'draft_confirmed') {
          this.closeOrderSheet();
          await this.reloadAfterConflict(error, draftConflicts);
          return;
        }
        if (error instanceof WorkspaceError && error.code === 'draft_changed') {
          await this.reloadAfterConflict(error, draftConflicts);
          this.setData({ priceDrawerError: '本趟订单有变动，请核对后再保存' });
          return;
        }
        this.setData({ priceDrawerError: errorMessage(error) });
      }
    });
  },

  resolvePendingConflict(event: WechatMiniprogram.TouchEvent): Promise<void> | undefined {
    const draft = this.draft;
    const { id, action } = event.currentTarget.dataset as { id?: string; action?: 'replace' | 'add' | 'keep' };
    if (!draft || !id || !action || this.data.confirmed || this.data.busy || this.data.polling) return;
    return this.run(async () => {
      try {
        await this.request<{ draft: TripDraft }>(`/drafts/${draft.id}/conflicts/${id}/resolve`, {
          revision: draft.revision, action,
        });
        await this.reload();
        this.syncPriceDrawerRows();
        this.setData({ priceDrawerError: '', error: '' });
        this.notify(action === 'keep' ? '已保留原明细' : '已更新数量');
      } catch (error) {
        if (error instanceof WorkspaceError && (error.status === 401 || (error.status === 403 && error.code === 'account_disabled'))) throw error;
        await this.reloadAfterConflict(error, [...draftConflicts, 'conflict_not_found']);
        this.setData({ priceDrawerError: errorMessage(error), error: errorMessage(error) });
      }
    });
  },

  previewInSheet(): Promise<void> | undefined {
    const draft = this.draft;
    if (!draft || this.data.confirmed || this.data.busy || this.data.polling) return;
    if (this.priceDrawerCustomers()) {
      const invalid = this.validatePriceDrawer(this.data.priceDrawerRows);
      this.setData({ priceDrawerError: invalid ? `${invalid}；请先点「保存价格」后再预览` : '请先点「保存价格」后再预览' });
      return;
    }
    const pendingConflicts = this.data.draftSummary?.pendingConflicts ?? [];
    if (pendingConflicts.length > 0) {
      this.scrollOrderSheetTop();
      this.setData({ priceDrawerError: `还有 ${pendingConflicts.length} 处图片数量冲突未确认，请先在上方处理` });
      return;
    }
    const unnamed = this.data.draftSummary?.unnamedCustomers ?? [];
    if (unnamed.length > 0) {
      const first = unnamed[0];
      const customer = draft.customers.find(entry => entry.id === first.id);
      this.setData({ priceDrawerError: '' });
      this.showCustomerSheet({ id: first.id, label: '未命名客户',
        value: this.data.inlineCustomerDrafts[first.id] ?? customer?.customer ?? '',
        materialIds: first.materialIds, itemsSummary: first.itemsSummary,
        sourceTextExcerpt: first.sourceTextExcerpt });
      this.notify('先填上店名就能出单');
      return;
    }
    if (this.data.choices.length > 0) {
      this.scrollOrderSheetTop();
      this.setData({ priceDrawerError:
        `请先在上方确认「${this.data.choices[0].spoken}」是已有熟客还是新建客户` });
      return;
    }
    return this.run(async () => {
      try {
        const { preview } = await this.request<{ preview: TripPreview }>('/trips/preview',
          { draftId: draft.id, revision: draft.revision });
        const view = tripView(preview);
        const customers = view.customers.map(customer => {
          const customerPending = customer.items.filter(line => line.amountCents === null).length;
          const allPending = customer.totalCents === 0 && customerPending > 0;
          return { ...customer, pendingPrices: customerPending, allPending,
            displayTotal: allPending ? '待补价' : '¥' + money(customer.totalCents) };
        });
        const pendingPrices = customers.reduce((sum, customer) => sum + customer.pendingPrices, 0);
        const allPending = preview.totalCents === 0 && pendingPrices > 0;
        this.setData({ orderSheetStep: 'preview', priceDrawerError: '',
          sheetPreview: { ...view, customers, id: preview.previewId, pendingPrices, allPending,
            displayTotal: allPending ? '待补价' : '¥' + money(preview.totalCents) } });
      } catch (error) {
        if (error instanceof WorkspaceError && error.status === 401) throw error;
        if (error instanceof WorkspaceError && draftConflicts.includes(error.code)) {
          await this.reloadAfterConflict(error, draftConflicts);
          if (this.data.confirmed) {
            this.closeOrderSheet();
            return;
          }
          this.setData({ orderSheetStep: 'list', sheetPreview: null, priceDrawerError: errorMessage(error) });
          return;
        }
        this.setData({ orderSheetStep: 'list', sheetPreview: null, priceDrawerError: errorMessage(error) });
      }
    });
  },

  backToSheetList(): void {
    this.setData({ orderSheetStep: 'list', sheetPreview: null, priceDrawerError: '' });
  },

  async adoptAllAndPreviewInSheet(): Promise<void> {
    const done = await this.adopt(this.adoptableLines());
    if (done) await this.previewInSheet();
  },

  confirmSheetPreview(): Promise<void> | undefined {
    const preview = this.data.sheetPreview;
    if (!this.data.orderSheetOpen || !preview || this.data.busy || this.data.polling) return;
    this.card('confirm');
    return this.run(async () => {
      try {
        await this.request('/trips/confirm', { previewId: preview.id });
        this.closeOrderSheet();
        await this.reload();
        this.clearTempNotice();
        this.notify('已出单，取货单与送货单已生成');
      } catch (error) {
        if (error instanceof WorkspaceError && error.status === 401) throw error;
        if (error instanceof WorkspaceError && draftConflicts.includes(error.code)) {
          await this.reloadAfterConflict(error, draftConflicts);
          if (this.data.confirmed) {
            this.closeOrderSheet();
            return;
          }
          this.setData({ orderSheetStep: 'list', sheetPreview: null, priceDrawerError: errorMessage(error) });
          return;
        }
        this.setData({ priceDrawerError: errorMessage(error) });
      }
    });
  },

  chooseCatalogVariant(event: WechatMiniprogram.TouchEvent): Promise<void> | undefined {
    const lineId = String(event.currentTarget.dataset.line ?? '');
    const variantId = String(event.currentTarget.dataset.variant ?? '');
    if (!variantId) return;
    return this.catalogChoice(lineId, { choice: 'variant', variantId });
  },

  keepExternalCatalog(event: WechatMiniprogram.TouchEvent): Promise<void> | undefined {
    return this.catalogChoice(String(event.currentTarget.dataset.line ?? ''), { choice: 'external' });
  },

  catalogChoice(lineId: string, selection: { choice: 'variant'; variantId: string } | { choice: 'external' }):
  Promise<void> | undefined {
    const draft = this.draft;
    const choice = this.data.catalogChoices.find(item => item.lineId === lineId);
    if (!draft || !choice || this.data.busy || this.data.polling) return;
    this.clearTempNotice();
    return this.run(async () => {
      try {
        const result = await this.request<CatalogChoiceResult>('/agent/catalog-choice',
          { draftId: draft.id, revision: draft.revision, draftCustomerId: choice.draftCustomerId, lineId, ...selection });
        await this.reload();
        this.syncPriceDrawerRows();
        const updates = (result.priceUpdates ?? []).map(update => update.text).filter(Boolean);
        if (updates.length) this.setTempNotice(`已选定规格：${updates.join('；')}`);
        else if (typeof wx.showToast === 'function') wx.showToast({
          title: selection.choice === 'external' ? '已按库外新货保留' : '已选定规格', icon: 'success' });
      } catch (error) {
        await this.reloadAfterConflict(error, catalogConflicts);
        throw error;
      }
    });
  },

  adoptPrice(event: WechatMiniprogram.TouchEvent): Promise<boolean> | undefined {
    const { line, customer, cents, brand, spec } = event.currentTarget.dataset;
    const hint = this.data.priceHints[String(line ?? '')];
    const amount = Number(cents);
    if (!hint || hint.draftCustomerId !== customer) return;
    const option = hint.options.find(item => item.cents === amount);
    if (!option) return;
    const variant = option.brand === undefined && option.spec === undefined ? undefined
      : { brand: String(brand ?? ''), spec: String(spec ?? '') };
    return this.adopt([{ draftCustomerId: hint.draftCustomerId, lineId: hint.lineId, unitPriceCents: amount,
      ...(variant ? { variant } : {}) }]);
  },

  adoptableLines(): PriceAdoptLine[] {
    return Object.values(this.data.priceHints).filter(hint => hint.adoptable && hint.options.length)
      .map(hint => ({ draftCustomerId: hint.draftCustomerId, lineId: hint.lineId,
        unitPriceCents: hint.options[0].cents }));
  },

  adoptAll(): Promise<boolean> | undefined {
    return this.adopt(this.adoptableLines());
  },

  async adoptAllAndPreview() {
    const done = await this.adopt(this.adoptableLines());
    if (done) await this.previewShortcut();
  },

  async adopt(lines: PriceAdoptLine[]): Promise<boolean> {
    const draft = this.draft;
    if (!draft || this.data.busy || this.data.polling || !lines.length) return false;
    let done = false;
    await this.run(async () => {
      try {
        await this.request('/agent/price-adopt', { draftId: draft.id, revision: draft.revision, lines });
        await this.reload();
        this.syncPriceDrawerRows();
        if (typeof wx.showToast === 'function') wx.showToast({ title: '已填入单价', icon: 'success' });
        done = true;
      } catch (error) {
        await this.reloadAfterConflict(error, priceConflicts);
        throw error;
      }
    });
    return done;
  },

  retry(event: WechatMiniprogram.TouchEvent) {
    const turn = this.turns.find(item => item.id === event.currentTarget.dataset.id);
    if (!turn || this.data.busy || this.data.polling) return;
    const apply = () => {
      this.card('retry');
      this.voiceMeta = null;
      this.setData({ text: turn.text, inputMode: 'text', focusInput: true, voiceCorrectionHint: '',
        attachments: turn.materialIds.map((id, index) => ({ id, name: `图片 ${index + 1}`,
          thumbPath: this.data.materialThumbs[id] })) });
      this.loadThumbs();
    };
    if (this.data.text.trim() || this.data.attachments.length) {
      if (typeof wx.showModal === 'function') {
        wx.showModal({
          title: '替换输入框内容',
          content: '输入框里已有内容，要换成这条未发成功的消息吗？',
          confirmText: '替换重发',
          success: ({ confirm }) => { if (confirm) apply(); },
          fail: () => {},
        });
      } else {
        this.notify('输入框已有内容，请先发送或清空');
      }
      return;
    }
    apply();
  },

  undo(event: WechatMiniprogram.TouchEvent) {
    if (this.data.polling) return;
    const id = String(event.currentTarget.dataset.id ?? '');
    this.card('undo');
    return this.run(async () => {
      try { await this.request(`/agent/turns/${id}/undo`, {}); }
      finally { await this.reload(); }
    });
  },

  confirm(event: WechatMiniprogram.TouchEvent) {
    const previewId = String(event.currentTarget.dataset.id ?? '');
    const turn = this.data.turns.find(turn => turn.preview?.id === previewId && turn.preview.active);
    if (this.data.polling || !turn) return;
    this.card('confirm');
    return this.run(async () => {
      try {
        await this.request('/trips/confirm', { previewId });
        await this.reload();
        this.clearTempNotice();
      } catch (error) {
        if (error instanceof WorkspaceError && draftConflicts.includes(error.code)) {
          await this.reload();
          if (!this.data.confirmed) this.setData({ text: this.data.text || '生成送货单' });
        }
        throw error;
      }
    });
  },

  continueEditing(event: WechatMiniprogram.TouchEvent) {
    const draft = this.draft;
    if (!draft || this.data.polling || !this.data.turns.some(turn => turn.id === event.currentTarget.dataset.turn && turn.preview?.active)) return;
    return this.run(async () => {
      await this.request('/agent/card-actions', { action: 'edit', draftId: draft.id, revision: draft.revision,
        turnId: event.currentTarget.dataset.turn });
      await this.reload();
    });
  },

  openWorkspace() {
    if (this.data.busy || !agentSession.token) return;
    this.card('workspace');
    wx.navigateTo({ url: '/pages/workspace/index?from=agent' });
  },

  showPickingList() {
    this.card('picking');
    wx.switchTab({ url: '/pages/trip-picking/index' });
  },

  nextTrip(): Promise<void> | undefined {
    const draft = this.draft;
    if (!draft || !this.data.confirmed || !agentSession.token || this.data.busy || this.data.polling) return;
    const unfinished = this.data.deliverySummary?.unfinished ?? [];
    if (unfinished.length && typeof wx.showModal === 'function') {
      const token = agentSession.token;
      const draftId = draft.id;
      wx.showModal({
        title: '开始下一趟',
        content: `还有 ${unfinished.length} 家没确认送达：${unfinished.join('、')}。原单仍可在「历史」查看，确定开始下一趟吗？`,
        confirmText: '开始新趟',
        success: ({ confirm }) => {
          if (confirm && token === agentSession.token && this.draft?.id === draftId) void this.startNextTrip(draftId);
        },
        fail: () => this.setData({ error: '确认框打开失败，请重试。' }),
      });
      return;
    }
    return this.startNextTrip(draft.id);
  },

  startNextTrip(draftId: string): Promise<void> | undefined {
    this.card('next');
    return this.run(async () => {
      try {
        await this.request('/trips/next-draft', { draftId });
        await this.reload();
        this.clearTempNotice();
      } catch (error) {
        if (error instanceof WorkspaceError && ['draft_open', 'draft_changed', 'draft_not_found'].includes(error.code)) {
          await this.reload();
        }
        throw error;
      }
    });
  },

  openImageMenu(): void {
    const draft = this.draft;
    if (!draft || this.data.confirmed || this.data.busy || this.data.polling || !this.data.draftsAvailable ||
      this.data.attachments.length + this.data.uploadQueue.length >= imageLimit) return;
    wx.showActionSheet({
      itemList: ['从微信聊天选图', '从手机相册选图'],
      success: ({ tapIndex }) => {
        if (tapIndex === 0) void this.pickImages(false);
        else if (tapIndex === 1) void this.pickImages(true);
      },
      fail: () => {},
    });
  },

  chooseImage(event: WechatMiniprogram.TouchEvent) {
    const { album, key } = event.currentTarget.dataset;
    return this.pickAndUpload(album === 'yes', key);
  },

  pickAndUpload(album: boolean, key?: string): Promise<void> | undefined {
    const draft = this.draft;
    if (!draft || this.data.confirmed || this.data.busy || this.data.polling || !this.data.draftsAvailable ||
      this.data.attachments.length + this.data.uploadQueue.length >= imageLimit) return;
    return this.run(async () => {
      const linked = this.data.uploadRows.find(row => row.requestId === key);
      const file = await chooseMaterial(album);
      if (!file) return;
      if (!materialImagePattern.test(file.name)) throw new Error('请选择 JPG、PNG、WebP 或 HEIC 图片。');
      const info = await materialInfo(file.path);
      if (linked && (info.digest !== linked.digest || info.size !== linked.size)) throw new Error('请选择同一张原图续传。');
      const source = linked ?? { ...info, requestId: newId(), draftId: draft.id, revision: draft.revision, name: file.name };
      await stageMaterial(source, file.path);
      await this.upload(source, linked?.id);
    });
  },

  pickImages(album: boolean): Promise<void> | undefined {
    const draft = this.draft;
    if (!draft || this.data.confirmed || this.data.busy || this.data.polling || !this.data.draftsAvailable) return;
    const remaining = imageLimit - this.data.attachments.length - this.data.uploadQueue.length;
    if (remaining <= 0) {
      this.notify(`一次最多 ${imageLimit} 张`);
      return;
    }
    return this.run(async () => {
      const files = await chooseMaterials(album, remaining);
      if (!files.length) return;
      const images = files.filter(file => materialImagePattern.test(file.name)).slice(0, remaining);
      if (!images.length) throw new Error('请选择 JPG、PNG、WebP 或 HEIC 图片。');
      if (images.length < files.length) this.notify('已跳过不支持的文件');
      const items: UploadQueueItem[] = images.map((file, index) => ({
        localId: `upload-${Date.now()}-${this.uploadSequence++}-${index}`,
        name: file.name, localPath: file.path, progress: 0, status: 'uploading' as const,
        order: ++this.imageOrder,
      }));
      this.setData({ uploadQueue: [...this.data.uploadQueue, ...items].slice(0, imageLimit) });
      this.syncCanClearTrip();
      void this.drainUploads();
    });
  },

  async drainUploads(): Promise<void> {
    const pending = this.data.uploadQueue.filter(item => item.status === 'uploading' && !this.activeUploads.has(item.localId));
    if (!pending.length) return;
    for (const item of pending) this.activeUploads.add(item.localId);
    let cursor = 0;
    const worker = async (): Promise<void> => {
      while (cursor < pending.length) {
        const item = pending[cursor];
        cursor += 1;
        await this.uploadQueueItem(item.localId);
      }
    };
    await Promise.all(Array.from({ length: Math.min(uploadConcurrency, pending.length) }, () => worker()));
  },

  async uploadQueueItem(localId: string): Promise<void> {
    const item = this.data.uploadQueue.find(entry => entry.localId === localId);
    const draft = this.draft;
    const token = agentSession.token;
    if (!item || item.status !== 'uploading' || !draft || !token) return;
    const generation = this.generation;
    this.updateQueueItem(localId, { progress: 0, error: '' });
    try {
      const info = item.source ? { size: item.source.size, digest: item.source.digest } : await materialInfo(item.localPath);
      const source = item.source ?? { ...info, requestId: newId(), draftId: draft.id, revision: draft.revision, name: item.name };
      this.updateQueueItem(localId, { source });
      await stageMaterial(source, item.localPath);
      if (generation !== this.generation || token !== agentSession.token) return;
      const material = await transferMaterial(source, token, progress => {
        if (generation !== this.generation) return;
        const percent = progress.size > 0 ? Math.min(100, Math.floor(100 * progress.received / progress.size)) : 0;
        this.updateQueueItem(localId, { progress: percent, ...(progress.id ? { materialId: progress.id } : {}) });
      }, () => generation === this.generation && token === agentSession.token, item.materialId);
      if (!material) return;
      if (!this.data.uploadQueue.some(entry => entry.localId === localId)) {
        try { forgetStaged([material]); } catch { /* 本机清理失败不影响结果 */ }
        return;
      }
      try { forgetStaged([material]); } catch { /* 本机清理失败不影响上传结果 */ }
      this.setData({ materialThumbs: { ...this.data.materialThumbs, [material.id]: item.localPath } });
      this.removeQueueItem(localId);
      this.attach({ id: material.id, name: material.name, thumbPath: item.localPath, order: item.order });
    } catch (error) {
      if (generation !== this.generation) return;
      this.updateQueueItem(localId, { status: 'failed', error: errorMessage(error) });
    } finally {
      this.activeUploads.delete(localId);
    }
  },

  updateQueueItem(localId: string, patch: Partial<UploadQueueItem>) {
    if (!this.data.uploadQueue.some(entry => entry.localId === localId)) return;
    this.setData({ uploadQueue: this.data.uploadQueue.map(entry =>
      entry.localId === localId ? { ...entry, ...patch } : entry) });
    this.syncCanClearTrip();
  },

  removeQueueItem(localId: string) {
    this.setData({ uploadQueue: this.data.uploadQueue.filter(entry => entry.localId !== localId) });
    this.syncCanClearTrip();
  },

  retryUploadItem(event: WechatMiniprogram.TouchEvent) {
    const localId = String(event.currentTarget.dataset.local ?? '');
    const item = this.data.uploadQueue.find(entry => entry.localId === localId);
    if (!item || item.status !== 'failed' || this.data.busy) return;
    this.updateQueueItem(localId, { status: 'uploading', progress: 0, error: '' });
    return this.uploadQueueItem(localId);
  },

  removeUploadItem(event: WechatMiniprogram.TouchEvent) {
    if (this.data.busy) return;
    const localId = String(event.currentTarget.dataset.local ?? '');
    const item = this.data.uploadQueue.find(entry => entry.localId === localId);
    if (!item) return;
    this.removeQueueItem(localId);
    if (item.source && typeof wx.getStorageSync === 'function') {
      try { forgetStaged([item.source]); } catch { /* 清理失败不影响移除 */ }
    }
  },

  async ensureThumb(id: string, force = false): Promise<string | undefined> {
    const cached = id ? this.data.materialThumbs[id] : '';
    if (cached) return cached;
    // 用户主动点图或坏图自愈时允许清掉失败标记再拉一次；正常批量加载仍受失败标记保护。
    if (force && id) this.thumbFailures.delete(id);
    const existing = this.thumbPromises.get(id);
    if (existing) return existing;
    const token = agentSession.token;
    if (!id || !token || this.thumbFailures.has(id)) return undefined;
    const generation = this.generation;
    const task = downloadMaterialPreview(id, token).then(path => {
      if (generation !== this.generation || token !== agentSession.token) return undefined;
      this.setData({ materialThumbs: { ...this.data.materialThumbs, [id]: path },
        attachments: this.data.attachments.map(item => item.id === id && !item.thumbPath ? { ...item, thumbPath: path } : item) });
      this.render();
      return path;
    }).catch(() => {
      // 已切页或退出的旧下载失败不污染下一次会话的重试记录。
      if (generation === this.generation && token === agentSession.token) this.thumbFailures.add(id);
      return undefined;
    }).finally(() => {
      this.thumbPromises.delete(id);
    });
    this.thumbPromises.set(id, task);
    return task;
  },

  onThumbError(event: WechatMiniprogram.CustomEvent): void {
    const id = String(event.currentTarget.dataset.id ?? '');
    if (!id) return;
    // 同一张图只自动自愈一次：坏图不进入无限重拉循环，用户仍可点图手动再试。
    if (this.thumbErrorRetried.has(id)) return;
    this.thumbErrorRetried.add(id);
    this.thumbFailures.delete(id);
    const thumbs = { ...this.data.materialThumbs };
    delete thumbs[id];
    this.setData({ materialThumbs: thumbs,
      attachments: this.data.attachments.map(item => item.id === id ? { ...item, thumbPath: '' } : item) });
    // 坏路径可能已被服务层缓存，清掉缓存再重拉一次，否则会拿回同一个坏文件。
    clearMaterialPreviewCache();
    const inflight = [...this.thumbPromises.keys()].filter(key => key !== id);
    void this.ensureThumb(id, true).finally(() => {
      for (const key of inflight) this.thumbFailures.delete(key);
      if (this.visible) this.loadThumbs();
    });
    this.render();
  },

  loadThumbs(): void {
    const token = agentSession.token;
    if (!token || !this.visible || this.thumbLoading) return;
    const ids: string[] = [];
    const collect = (id: string) => {
      if (!id || this.data.materialThumbs[id] || this.thumbFailures.has(id) || ids.includes(id)) return;
      ids.push(id);
    };
    for (const turn of this.turns) for (const id of turn.materialIds ?? []) collect(id);
    for (const image of this.data.readyImages) collect(image.id);
    for (const item of this.data.attachments) if (!item.thumbPath) collect(item.id);
    for (const unnamed of this.data.draftSummary?.unnamedCustomers ?? []) for (const id of unnamed.materialIds) collect(id);
    for (const id of this.data.customerSheetRender?.materialIds ?? []) collect(id);
    const batch = ids.slice(0, 3);
    if (!batch.length) return;
    const generation = this.generation;
    this.thumbLoading = true;
    void (async () => {
      for (const id of batch) {
        // 切离助手页立即停止后台批量下载，回来时再由 onShow/reload 续跑。
        if (!this.visible || generation !== this.generation || token !== agentSession.token) break;
        await this.ensureThumb(id);
      }
      this.thumbLoading = false;
      if (this.visible && generation === this.generation && token === agentSession.token) this.loadThumbs();
    })();
  },

  groupPaths(group: string): string[] {
    const paths: string[] = [];
    if (group === 'input') {
      for (const item of this.data.attachments) if (item.thumbPath) paths.push(item.thumbPath);
      for (const item of this.data.uploadQueue) if (item.localPath) paths.push(item.localPath);
    } else if (group === 'ready') {
      for (const item of this.data.readyImages) {
        const path = this.data.materialThumbs[item.id];
        if (path) paths.push(path);
      }
    } else if (group === 'unnamed') {
      for (const unnamed of this.data.draftSummary?.unnamedCustomers ?? []) for (const id of unnamed.materialIds) {
        const path = this.data.materialThumbs[id];
        if (path) paths.push(path);
      }
      for (const id of this.data.customerSheetRender?.materialIds ?? []) {
        const path = this.data.materialThumbs[id];
        if (path) paths.push(path);
      }
    } else if (group) {
      const turn = this.data.turns.find(entry => entry.id === group);
      for (const picture of turn?.pictureItems ?? []) if (picture.thumbPath) paths.push(picture.thumbPath);
    }
    return [...new Set(paths)];
  },

  openPreview(current: string, paths: string[]) {
    if (!current || typeof wx.previewImage !== 'function') return;
    const urls = paths.includes(current) ? paths : [current, ...paths];
    wx.previewImage({ current, urls });
  },

  previewCustomerOrigin(event: WechatMiniprogram.TouchEvent): Promise<void> | undefined {
    this.collapseSwipe();
    const customerId = String(event.currentTarget.dataset.customer ?? '');
    if (!customerId) return;
    const customer = this.data.draftSummary?.customers.find(entry => entry.id === customerId)
      ?? this.draft?.customers.find(entry => entry.id === customerId);
    const ids = [...new Set((customer?.sourceMaterialIds ?? []).filter(Boolean))];
    if (!ids.length) return;
    const cachedPaths = ids.map(id => this.data.materialThumbs[id]).filter(Boolean);
    if (cachedPaths.length === ids.length) {
      this.openPreview(cachedPaths[0], cachedPaths);
      return;
    }
    return this.run(async () => {
      const paths: string[] = [];
      for (const id of ids) {
        const path = this.data.materialThumbs[id] || await this.ensureThumb(id, true);
        if (path) paths.push(path);
      }
      if (!paths.length) {
        this.notify('原图加载失败，请稍后重试');
        return;
      }
      const unique = [...new Set(paths)];
      this.openPreview(unique[0], unique);
    });
  },

  previewThumb(event: WechatMiniprogram.TouchEvent): Promise<void> | undefined {
    const { group, id, local } = event.currentTarget.dataset;
    const key = String(group ?? '');
    const materialId = String(id ?? '');
    const known = String(local ?? '') || (materialId ? this.data.materialThumbs[materialId] ?? '' : '');
    if (known) {
      this.openPreview(known, this.groupPaths(key));
      return;
    }
    if (!materialId) {
      this.notify('图片还没加载好，请稍后再点');
      return;
    }
    return this.run(async () => {
      const path = await this.ensureThumb(materialId, true);
      if (!path) {
        this.notify('图片加载失败，请稍后重试');
        return;
      }
      this.openPreview(path, this.groupPaths(key));
    });
  },

  async upload(source: MaterialSource, id?: string) {
    this.pauseUpload = false;
    this.setData({ pendingMaterial: source.name, uploadLabel: '正在上传' });
    try {
      const material = await transferMaterial(source, agentSession.token, progress => {
        this.setData({ uploadLabel: `上传 ${Math.floor(100 * progress.received / progress.size)}%` });
      }, () => !this.pauseUpload && !!agentSession.token, id);
      if (material) {
        forgetStaged([material]);
        this.setData({ uploadRows: this.data.uploadRows.filter(row => row.requestId !== material.requestId) });
        this.attach(material);
      }
    } finally { this.setData({ pendingMaterial: '', uploadLabel: '' }); }
  },

  images() {
    const draft = this.draft;
    if (!draft || this.data.polling) return;
    const generation = this.generation;
    return this.run(() => this.syncMaterials(draft, generation));
  },

  async syncMaterials(draft: TripDraft, generation: number) {
    let local: MaterialSource[] = [];
    try {
      if (typeof wx.getStorageSync === 'function') local = stagedMaterials().filter(item => item.draftId === draft.id);
    } catch { local = []; }
    let materials: Material[];
    try {
      const result = await workspaceRequest<{ materials: Material[] }>('GET', '/materials', agentSession.token);
      materials = result.materials;
    } catch { return; }
    const currentDraft = this.draft;
    if (generation !== this.generation || !agentSession.token || !currentDraft || currentDraft.id !== draft.id) return;
    const current = materials.filter(item => item.draftId === currentDraft.id);
    const remote = current.filter(item => item.status === 'uploading').map(item =>
      ({ ...item, local: local.some(source => sameMaterial(source, item)) }));
    this.setData({ readyImages: current.filter(item => item.status === 'ready' && !item.organized &&
      !this.data.attachments.some(attached => attached.id === item.id)),
      uploadRows: [...remote, ...local.filter(item => item.revision === currentDraft.revision &&
        !current.some(material => material.requestId === item.requestId)).map(item => ({ ...item, local: true }))] });
    this.syncCanClearTrip();
    this.loadThumbs();
  },

  resumeImage(event: WechatMiniprogram.TouchEvent) {
    const source = this.data.uploadRows.find(row => row.requestId === event.currentTarget.dataset.key);
    if (this.data.confirmed || this.data.polling || !source?.local ||
      this.data.attachments.length + this.data.uploadQueue.length >= imageLimit) return;
    return this.run(() => this.upload(source, source.id));
  },

  attach(image: Attachment) {
    if (this.data.attachments.some(item => item.id === image.id) || this.data.attachments.length >= imageLimit) return;
    const attachment: Attachment = { id: image.id, name: image.name, thumbPath: image.thumbPath,
      ...(image.order === undefined ? {} : { order: image.order }) };
    const attachments = [...this.data.attachments];
    // 同批选图按原始选图序号插入，先选的大图慢传完也不排到后选图片后面。
    const at = attachment.order === undefined ? attachments.length
      : attachments.findIndex(entry => entry.order !== undefined && entry.order > attachment.order!);
    attachments.splice(at < 0 ? attachments.length : at, 0, attachment);
    this.setData({ attachments,
      readyImages: this.data.readyImages.filter(item => item.id !== image.id) });
    if (!image.thumbPath) void this.ensureThumb(image.id);
    this.syncCanClearTrip();
  },

  attachReady(event: WechatMiniprogram.TouchEvent) {
    if (this.data.busy || this.data.polling || this.data.confirmed) return;
    const image = this.data.readyImages.find(item => item.id === event.currentTarget.dataset.id);
    if (image) this.attach({ id: image.id, name: image.name, thumbPath: this.data.materialThumbs[image.id] });
  },

  removeImage(event: WechatMiniprogram.TouchEvent) {
    if (this.data.busy) return;
    this.setData({ attachments: this.data.attachments.filter(item => item.id !== event.currentTarget.dataset.id) });
    this.syncCanClearTrip();
  },

  toggleInputMode() {
    if (this.data.voicePhase === '录音中') {
      this.discardVoice = true;
      this.voiceCapture?.cancel();
    }
    const inputMode = this.data.inputMode === 'text' ? 'voice' : 'text';
    this.voiceMeta = null;
    this.setData({ inputMode, voiceCorrectionHint: '',
      ...(inputMode === 'text' ? { focusInput: !this.data.busy } : { focusInput: false }) });
  },

  voiceTap() {
    if (this.data.voicePhase === '录音中') this.stopRecording();
    else this.record();
  },

  startVoiceFromWelcome(): Promise<void> | undefined {
    if (this.data.busy || this.data.polling || this.data.confirmed || !this.data.draftsAvailable) return;
    if (this.data.voicePhase === '录音中') return;
    this.voiceMeta = null;
    this.setData({ inputMode: 'voice', focusInput: false, voiceCorrectionHint: '' });
    return this.record();
  },

  startVoiceFromTodo(): Promise<void> | undefined {
    if (this.data.busy || this.data.polling || this.data.confirmed || !this.data.draftsAvailable) return;
    if (this.data.voicePhase === '录音中') return;
    this.voiceMeta = null;
    this.setData({ inputMode: 'voice', focusInput: false, voiceCorrectionHint: '' });
    return this.record();
  },

  fillSamplePrompt(event: WechatMiniprogram.TouchEvent) {
    if (this.data.busy || this.data.confirmed) return;
    const sample = String(event.currentTarget.dataset.sample ?? '').replace(/[“”"]/g, '').trim();
    if (!sample) return;
    this.voiceMeta = null;
    this.setData({ text: sample, inputMode: 'text', focusInput: true, voiceCorrectionHint: '' });
  },

  record() {
    const draft = this.draft;
    if (!draft || this.data.polling) return;
    return this.run(async () => {
      this.setData({ voicePhase: '准备录音', voiceRetry: false });
      try {
        this.voiceCapture = startVoiceRecording(() => this.setData({ voicePhase: '录音中' }));
        const path = await this.voiceCapture.done.catch(error => {
          if (!this.discardVoice) throw error;
          return '';
        });
        if (!path) return;
        this.voiceFile = { draft, path };
        await this.transcribe();
      } finally { this.voiceCapture = null; this.discardVoice = false; this.setData({ voicePhase: '' }); }
    });
  },

  stopRecording() {
    if (this.data.voicePhase !== '录音中') return;
    this.setData({ voicePhase: '结束录音' });
    this.voiceCapture?.stop();
  },

  retryVoice() {
    if (!this.data.polling && this.voiceFile) return this.run(() => this.transcribe());
  },

  async transcribe() {
    const file = this.voiceFile;
    if (!file) return;
    this.voiceMeta = null;
    this.setData({ voicePhase: '正在转写', voiceRetry: false, voiceCorrectionHint: '' });
    try {
      const bytes = await readVoiceFile(file.path);
      const result = await transcribeVoice(file.draft, bytes, agentSession.token, true);
      if (result.draftId !== this.draft?.id || result.revision !== this.draft.revision) throw new Error('本趟订单有变动，请重新录音。');
      const text = [this.data.text.trim(), result.text.trim()].filter(Boolean).join('\n');
      if (!result.text.trim()) throw new Error('语音转写没有返回文字，请重试。');
      if (text.length > textOrderLimit) throw new Error('转写后文字太长，请缩短输入框内容再重试。');
      const corrections = Array.isArray(result.corrections)
        ? result.corrections.filter(item => item && item.from && item.to) : [];
      if (corrections.length) {
        this.voiceMeta = { rawText: result.rawText || result.text, corrections };
        this.setData({ text, inputMode: 'text',
          voiceCorrectionHint: `已自动纠正：${corrections.map(item => `${item.from}→${item.to}`).join('、')}` });
      } else {
        this.voiceMeta = null;
        this.setData({ text, inputMode: 'text', voiceCorrectionHint: '' });
      }
      this.voiceFile = null;
    } catch (error) {
      if (error instanceof VoiceFileError || (error instanceof WorkspaceError && error.status < 500)) this.voiceFile = null;
      this.setData({ voiceRetry: !!this.voiceFile });
      throw error;
    } finally { this.setData({ voicePhase: '' }); }
  },
});
