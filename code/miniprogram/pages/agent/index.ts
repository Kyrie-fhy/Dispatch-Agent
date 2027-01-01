import { retryState } from './retry';
import { bindAssistant, unbindAssistant } from './session';
import type { AgentTurn, DeliveryProgress, DirectIntent } from '../../core/agent';
import type {
  AgentMemoryResponse, AgentTurnStartResponse, CatalogChoiceResponse,
  CustomerChoiceResponse, DraftResponse, TripPreviewResponse, WechatSessionResponse,
} from '../../core/api-types';
import { resolveCustomerMention, type CustomerAlias } from '../../core/memory';
import { money, nullablePrice, validTextPrice, yuanToCents } from '../../core/orders';
import type { ItemInput } from '../../core/orders';
import { materialImagePattern, Material, MaterialSource } from '../../core/materials';
import { textOrderLimit } from '../../core/text-order';
import type { PendingImageConflict, TripDraft } from '../../core/trips';
import { emptyCustomer, mergePendingConflicts } from '../../core/trips';
import { agentSession, clearAgentSession } from '../../services/agent-session';
import { hasCatalogInboxItem, toggleCatalogInboxItem, type ObservedPriceKind } from '../../services/catalog-inbox';
import { newId } from '../../services/ids';
import { chooseMaterial, chooseMaterials, clearMaterialPreviewCache, downloadMaterialPreview, forgetStaged,
  materialInfo, sameMaterial, stagedMaterials, stageMaterial, transferMaterial } from '../../services/materials';
import { readVoiceFile, startVoiceRecording, transcribeVoice, VoiceFileError, VoicePermissionError } from '../../services/voice';
import { revokeSession, wechatCode, WorkspaceError, workspaceRequest } from '../../services/workspace';
import { errorMessage, catalogHintText, catalogReferencePrices, lineMetaLabel, lineNameOnly, parseBatchSpokenPrices,
  parseSingleSpokenPrice } from '../order-view';
import { agentTripView as tripView, catalogCandidateView, customerItemsSummary, deliverySummaryView, draftSummary,
  findSimilarDraftCustomer, lineEditFlags, previewTotals, priceHintView, sameName, samePriceValue, view,
  type CatalogCandidateView, type CatalogPrice, type PriceHint, type QuestionView } from './view-model';
import { nextFocus, measureEdit, withUnit, shopPosition, issuedReceipt, type Focus } from './focus-flow';
import { buildPendingQueue, type Quote } from './pending-queue';
import { createOverlayController, createTimerRegistry, DRAWER_HIGHLIGHT_MS, NON_POLL_TIMER_KEYS,
  POLL_INTERVAL_MS, TEMP_NOTICE_MS, UNDO_DELETE_MS,
  type AgentOverlayController, type TimerRegistry } from './overlay-state';

type Attachment = { id: string; name: string; thumbPath?: string; order?: number };
type UploadQueueItem = { localId: string; name: string; localPath: string; progress: number;
  status: 'uploading' | 'failed'; error?: string; source?: MaterialSource; materialId?: string; order: number };
type VoiceFile = { draft: TripDraft; path: string };
type AgentMemory = AgentMemoryResponse;
type ChoiceView = { draftCustomerId: string; spoken: string; remember: boolean;
  candidates: { id: string; name: string }[]; hint: string };
type CatalogChoiceView = { draftCustomerId: string; lineId: string; customerName: string; lineLabel: string; hint: string;
  candidates: CatalogCandidateView[] };
type CatalogChoiceResult = CatalogChoiceResponse;
type CustomerMerge = 'append' | 'keep_existing';
type ChoiceResult = CustomerChoiceResponse;
type ChoicePayload = { draftCustomerId: string; choice: 'existing'; customerId: string; remember: boolean; merge?: CustomerMerge }
  | { draftCustomerId: string; choice: 'new' }
  | { draftCustomerId: string; choice: 'unlink'; spoken: string };
type PriceAdoptLine = { draftCustomerId: string; lineId: string; unitPriceCents: number;
  variant?: { brand: string; spec: string } };
type PriceDrawerRow = { lineId: string; draftCustomerId: string; customerName: string; showCustomer: boolean; identity: string;
  productName: string; quantity: string; unit: string; price: string; metaLabel: string; discontinued: boolean;
  refButtons: { value: string; label: string }[]; showSpec: boolean;
  // 改单位或规格时，记录已撤销的旧核对键。空数组也须先空价保存，null 表示未改。
  recheck?: string[] | null;
  inputQuantity: string; inputUnit: string; inputSpecification: string;
  originalQuantity: string; originalUnit: string; originalSpecification: string;
  partyId: string | null; catalogVariantId: string | null; product: string; brand: string; rememberRegular: boolean;
  canSaveToCatalog: boolean; catalogMarked: boolean };
type LineEdit = { quantity: string; unit: string; specification?: string };
type LineEditSheet = { draftCustomerId: string; lineId: string; customerName: string; productName: string;
  quantity: string; unit: string; specification: string;
  originalQuantity: string; originalUnit: string; originalSpecification: string;
  review?: string; hadPrice: boolean; originalPrice: string | null;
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
  openedRevision: number; identity: string;
  canSaveToCatalog: boolean; catalogMarked: boolean; rawProduct: string; brand: string; specification: string };
type LinkPartySheet = { draftCustomerId: string; spoken: string; candidates: { id: string; name: string }[];
  quickList: { id: string; name: string }[]; remember: boolean; hasMoreCustomers: boolean };
type SheetPreviewCustomer = ReturnType<typeof tripView>['customers'][number] & {
  pendingPrices: number; allPending: boolean; displayTotal: string };
type SheetPreview = Omit<ReturnType<typeof tripView>, 'customers'> & {
  id: string; pendingPrices: number; allPending: boolean; displayTotal: string; totalTitle: string;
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
const commonUnits = ['箱', '袋', '包', '盒', '件', '斤'];
const previewCommand = '生成送货单';
const quoteKey = 'dispatch.agent.quote';
const reviewKey = 'dispatch.agent.reviews';
const priceGuideStorageKey = 'dispatch-ux-71-price-guide-dismissed';
const priceSheetConflicts = ['draft_changed', 'draft_confirmed', 'draft_not_found', 'agent_busy',
  'customer_not_linked', 'draft_line_not_found'];

const AMBIGUOUS_SAME_NAME_MESSAGE = '存在多个同名客户，请先在门店抬头点「关联客户」手动指定';

function priceUpdates(updates?: { text: string; priceSource: ItemInput['priceSource'] }[]) {
  return (updates || []).map(update => update.text?.replace(/熟客价(?= ¥)/g,
    update.priceSource === 'customer_history' ? '上次成交' : '客户价格')).filter(Boolean);
}

function keyboardHeight(detail?: { height?: number }) {
  return Math.max(0, Math.round(detail && detail.height || 0));
}

function priceIdentity(customer: TripDraft['customers'][number], line: ItemInput, quote = false) {
  return JSON.stringify([customer.id, customer.partyId, customer.partyId ? null : customer.customer.trim(),
    line.id, line.product, line.brand, line.specification, quote ? null : [line.catalogProductId, line.catalogVariantId, line.unit]]);
}

// 改单位时服务端可能重新匹配目录。只能对同店同货补写，人工改价或身份变化必须重新核对。
function quoteStep(draft: TripDraft, q: Quote) {
  const shop = draft.customers.find(c => c.id === q.draftCustomerId);
  const line = shop && shop.items.find(l => l.id === q.lineId);
  if (q.manual || !shop || !line || priceIdentity(shop, line, true) !== q.identity || draft.revision < q.revision) return 'manual';
  const same = samePriceValue(line.price, q.price);
  if (!q.applied && !(line.unit || '').trim() && same && line.priceSource === q.priceSource && line.quantity === q.originalQuantity) return 'unit';
  if (line.unit !== q.targetUnit || line.quantity !== q.quantity) return 'manual';
  if (same) return 'done';
  return !line.price || ['catalog', 'customer_price', 'customer_history'].includes(line.priceSource || '') ? 'price' : 'manual';
}

async function resolveOrCreatePartyId(
  directory: { customers: { id: string; name: string }[]; aliases: CustomerAlias[] },
  customerName: string,
  token: string,
): Promise<string> {
  const resolved = resolveCustomerMention(directory, customerName);
  if (resolved.status === 'resolved') return resolved.customerId;
  try {
    const created = await workspaceRequest('POST', '/customers',
      token, { requestId: newId(), name: customerName });
    return created.customer.id;
  } catch (error) {
    if (token !== agentSession.token || !(error instanceof WorkspaceError) || error.code !== 'customer_already_exists') throw error;
    const list = await workspaceRequest('GET', '/customers', token);
    const matches = list.customers.filter(customer => sameName(customer.name, customerName));
    if (matches.length === 1) return matches[0].id;
    if (matches.length > 1) throw new Error(AMBIGUOUS_SAME_NAME_MESSAGE);
    throw error;
  }
}

function dataText(event: WechatMiniprogram.BaseEvent, key: string) {
  return String(event.currentTarget.dataset[key] ?? '');
}

function isDisabled(error: unknown): error is WorkspaceError {
  return error instanceof WorkspaceError && error.status === 403 && error.code === 'account_disabled';
}

function isSessionError(error: unknown): boolean {
  return error instanceof WorkspaceError && (error.status === 401 || isDisabled(error));
}

function applyNavTitle(title: string) {
  if (typeof wx.setNavigationBarTitle === 'function') wx.setNavigationBarTitle({ title });
}

function initialData() {
  return {
    signedIn: false, busy: false, polling: false, refreshFailed: false, confirmed: false, error: '', text: '', textOrderLimit,
    authGate: '' as '' | 'activation' | 'disabled', activationCode: '', disabledMessage: '',
    turns: [] as ReturnType<typeof view>[], attachments: [] as Attachment[], uploadQueue: [] as UploadQueueItem[],
    materialThumbs: {} as Record<string, string>, pendingMaterial: '', uploadLabel: '',
    draftsAvailable: false, scrollTo: '', voicePhase: '', voiceRetry: false,
    readyImages: [] as Attachment[], uploadRows: [] as (MaterialSource & { id?: string; local: boolean })[],
    flow: null as Focus | null, shopProgress: '', receipt: '', receiptPending: false, receiptAt: -1,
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
    priceDrawerFilledCount: 0,
    expandedQuestions: {} as Record<string, boolean>,
    expandedChangeTurns: {} as Record<string, boolean>,
    missingPictures: {} as Record<string, { id: string; number: number }[]>,
    reportReceipt: null as Pick<ReturnType<typeof view>, 'id' | 'roundReceipt'> | null,
    activePreview: false, undoTurnId: '',
    expandedReceiptTurns: {} as Record<string, boolean>,
    pendingQuestions: [] as (QuestionView & { turnId: string; canAnswer: boolean })[],
    sheetPreview: null as SheetPreview | null,
    priceDrawerDirty: false,
    drawerVoiceTarget: '' as DrawerVoiceTarget, drawerVoiceLineId: '', drawerVoicePhase: '' as DrawerVoicePhase,
    priceFlash: {} as Record<string, boolean>,
    swipedLineId: '', undoDeleteBar: null as UndoDeleteBar | null,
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
  };
}

Page({
  data: initialData(),
  session: '',
  retiredPreviewId: '',
  draft: null as TripDraft | null,
  turns: [] as AgentTurn[],
  pendingPriceSync: false,
  reviews: [] as string[],
  quote: null as Quote | null,
  generation: 0,
  drawerVoiceRunId: 0,
  imageOrder: 0,
  visible: false,
  timerRegistry: null as TimerRegistry | null,
  overlayController: null as AgentOverlayController | null,
  lastChoiceResult: null as ChoiceResult | null,
  drawerVoiceCapture: null as ReturnType<typeof startVoiceRecording> | null,
  lineTouch: null as { lineId: string; x: number; y: number } | null,
  undoUntil: 0,
  priceChoices: new Map<string, boolean>(),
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
  pictureRequest: 0,
  undoConfirming: false,
  undoConfirmSeq: 0,

  owns(generation?: number) {
    return (generation === undefined || generation === this.generation) && this.session === agentSession.token;
  },

  onShow(): Promise<void> | undefined {
    bindAssistant(this);
    this.visible = true;
    if (!this.owns()) {
      this.resetPage();
      this.session = agentSession.token;
    }
    if (this.deletedLine) this.armUndoDelete(this.undoUntil - Date.now());
    if (!agentSession.token) {

      const disabledMessage = agentSession.disabledMessage;
      if (this.data.signedIn) this.resetPage();
      if (disabledMessage) {
        agentSession.disabledMessage = disabledMessage;
        this.setData({ authGate: 'disabled', disabledMessage, activationCode: '', error: '' });
      }
      return;
    }
    this.setData({ signedIn: true, authGate: '', activationCode: '', disabledMessage: '' });
    const priceGuideDismissed = this.readPriceGuideDismissed();
    if (priceGuideDismissed !== this.data.priceGuideDismissed) this.setData({ priceGuideDismissed });
    if (!this.data.busy) return this.reloadMemory();
  },

  noop() {},

  timers(): TimerRegistry {
    if (!this.timerRegistry) this.timerRegistry = createTimerRegistry();
    return this.timerRegistry;
  },

  overlays(): AgentOverlayController {
    if (!this.overlayController) {
      this.overlayController = createOverlayController({
        getOverlayData: () => this.data,
        applyPatch: patch => this.setData(patch),
      }, this.timers());
    }
    return this.overlayController;
  },

  setTempNotice(text: string) {
    this.setData({ notice: text });
    this.timers().set('notice', () => {
      if (this.data.notice === text) this.setData({ notice: '' });
    }, TEMP_NOTICE_MS);
  },

  clearTempNotice() {
    this.timers().clear('notice');
    if (this.data.notice) this.setData({ notice: '' });
  },

  resetDrawerVoice() {
    this.drawerVoiceRunId += 1;
    const capture = this.drawerVoiceCapture;
    this.drawerVoiceCapture = null;
    if (capture) capture.cancel();
    this.timers().clear('drawerHighlight');
    if (this.data.drawerVoiceTarget || this.data.drawerVoicePhase || this.data.drawerVoiceLineId ||
      Object.keys(this.data.priceFlash).length) {
      this.setData({ drawerVoiceTarget: '', drawerVoiceLineId: '', drawerVoicePhase: '', priceFlash: {} });
    }
  },

  resetUndoDelete() {
    this.timers().clear('undoDelete');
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

  locked(): boolean {
    return !this.owns() || this.data.busy || this.data.polling || this.data.refreshFailed;
  },

  pendingQueue() {
    const summary = this.data.draftSummary;
    return summary && summary.queue;
  },

  priceDrawerBlocked(): boolean {
    const draft = this.draft;
    const queue = this.pendingQueue();
    return Boolean(!draft || this.locked() || this.data.confirmed || !queue ||
      queue.draftId !== draft.id || queue.revision !== draft.revision || queue.blockerCount > 0);
  },

  nextUnpriced(rows: PriceDrawerRow[], start: number, skip = -1): number {
    for (let n = 0; n < rows.length; n++) {
      const i = (start + n) % rows.length;
      if (i !== skip && !rows[i].recheck && !rows[i].price.trim()) return i;
    }
    return -1;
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
    this.pictureRequest++;
    this.timers().clearAll();
    this.clearTempNotice();
    this.resetDrawerVoice();
    if (!this.deletedLine) this.resetUndoDelete();
    this.setData({ quickPriceFocus: false });
    this.lineTouch = null;
    if (this.data.swipedLineId) this.setData({ swipedLineId: '' });
    this.overlays().settleClosingOnHide();
    this.voiceCapture?.cancel();
    this.pauseUpload = true;
  },

  onUnload() {
    this.onHide();
    unbindAssistant(this);
    const token = this.session;
    this.clear();
    for (const session of [token, this.retiredToken]) if (session && session !== agentSession.token) void revokeSession(session).catch(() => {});
  },

  clear() {
    if (this.owns()) clearAgentSession();
    this.resetPage();
  },

  // 退出和换号都会销毁本页上下文。这里只处理页面，不能清掉其他入口刚建立的会话。
  resetPage() {
    this.generation++;
    this.session = '';
    this.timers().clearAll();
    this.overlayController = null;
    this.drawerVoiceRunId++;
    this.drawerVoiceCapture?.cancel();
    this.drawerVoiceCapture = null;
    this.voiceCapture?.cancel();
    this.voiceCapture = null;
    this.discardVoice = false;
    this.deletedLine = null;
    this.undoUntil = 0;
    this.lastChoiceResult = null;
    this.pendingPriceSync = false;
    this.retiredPreviewId = '';
    this.pauseUpload = true;
    this.priceChoices.clear();
    this.lineTouch = null;
    this.activeUploads.clear();
    this.resetPictures();
    this.undoConfirming = false;
    this.undoConfirmSeq += 1;
    this.draft = null;
    this.turns = [];
    this.reviews = [];
    this.quote = null;
    this.pending.clear();
    this.voiceFile = null;
    this.voiceMeta = null;
    this.confirmedPreviewId = '';
    this.delivery = null;
    this.memory = null;
    this.setData({ ...initialData(), revokeFailed: !!this.retiredToken });
    if (this.visible) applyNavTitle('录单助手');
  },

  async run(action: (alive: () => boolean) => Promise<void>) {
    if (!this.owns() || this.data.busy) return;
    const generation = this.generation;
    this.setData({ busy: true, error: '' });
    try { await action(() => this.owns(generation)); }
    catch (error) { if (this.owns(generation)) this.showError(error); }
    finally { if (this.owns(generation)) this.setData({ busy: false }); }
  },

  enterDisabled(error: WorkspaceError) {
    const disabledMessage = error.message || '当前账号已暂停使用，请联系管理员';
    this.clear();
    agentSession.disabledMessage = disabledMessage;
    this.setData({ authGate: 'disabled', disabledMessage, activationCode: '', error: '' });
  },

  showError(error: unknown) {
    if (isDisabled(error)) {
      this.enterDisabled(error);
      return;
    }
    if (error instanceof WorkspaceError && error.status === 401) {
      this.clear();
      this.setData({ error: '登录已失效，请重新登录。' });
    } else this.setData({ error: errorMessage(error) });
  },

  login() {
    return this.authenticate(false);
  },

  onActivationInput(event: WechatMiniprogram.Input) {
    this.setData({ activationCode: event.detail.value, error: '' });
  },

  clearActivationCode(): void {
    if (this.data.busy) return;
    this.setData({ activationCode: '', error: '' });
  },

  submitActivation() {
    return this.authenticate(true);
  },

  authenticate(activate: boolean) {
    bindAssistant(this);
    if (!this.owns()) this.resetPage();
    if (agentSession.token || this.retiredToken) return;
    const activationCode = this.data.activationCode.trim();
    if (activate && !activationCode) {
      this.setData({ error: '请输入开通码' });
      return;
    }
    return this.run(async () => {
      const generation = this.generation;
      const code = await wechatCode();
      if (!this.owns(generation)) return;
      let result: WechatSessionResponse;
      try {
        result = await workspaceRequest('POST', '/session/wechat', '',
          activate ? { code, activationCode } : { code });
      } catch (error) {
        if (!this.owns(generation)) return;
        if (error instanceof WorkspaceError && error.status === 403 && error.code === 'activation_required') {
          this.setData({ authGate: 'activation', disabledMessage: '', activationCode: activate ? activationCode : '',
            error: activate ? error.message || '请输入管理员提供的开通码完成开通' : '' });
          return;
        }
        if (error instanceof WorkspaceError && error.status === 403 &&
            (error.code === 'invalid_activation_code' || error.code === 'activation_rate_limited')) {

          this.setData({ authGate: 'activation', error: error.message || '开通码无效或已被使用，请联系管理员核对' });
          return;
        }
        if (isDisabled(error)) {
          this.enterDisabled(error);
          return;
        }
        throw error;
      }
      const { token } = result;
      if (!/^[A-Za-z0-9_-]{43}$/.test(token)) throw new Error('服务未返回有效的登录凭证，请重试');
      if (!this.owns(generation)) {
        if (token !== agentSession.token) void revokeSession(token).catch(() => {});
        return;
      }
      this.session = token;
      agentSession.token = token;
      agentSession.remarkName = result.remarkName || '';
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
    if (!this.owns() || this.data.busy) return;
    this.retiredToken = agentSession.token || this.retiredToken;
    this.clear();
    return this.run(async () => {
      const generation = this.generation;
      await revokeSession(this.retiredToken);
      if (!this.owns(generation)) return;
      this.retiredToken = '';
      this.setData({ revokeFailed: false });
    });
  },

  async reload(scrollToLatest?: boolean, refreshing = false): Promise<void> {
    const token = this.session;
    if (!token || !this.owns()) return;
    const generation = this.generation;
    const result = await workspaceRequest('GET', '/agent/conversation', token).catch(error => {
      if (!this.owns(generation)) return;
      if (refreshing || !this.draft || this.pendingPriceSync) this.setData({ refreshFailed: true });
      throw error;
    });
    if (!result) return;
    const { draft, draftConfirmed, confirmedPreviewId, turns, delivery } = result;
    if (generation !== this.generation || token !== agentSession.token) return;
    const hadDraft = Boolean(this.draft);
    if (!hadDraft) {
      try {
        const reviews = wx.getStorageSync(reviewKey);
        this.reviews = Array.isArray(reviews) ? reviews : [];
      } catch { this.reviews = []; }
    }
    if (this.data.sheetPreview && (!this.draft || this.draft.revision !== draft.revision)) this.backToSheetList();
    const sameTrip = !this.draft || this.draft.id === draft.id;
    const changedMode = this.data.confirmed !== draftConfirmed;
    const q: Quote | null = this.quote || (wx.getStorageSync && wx.getStorageSync(quoteKey));
    if (q && q.draftId) {
      const step = draftConfirmed || q.draftId !== draft.id ? 'done' : quoteStep(draft, q);
      if (step === 'done') this.storeQuote(null);
      else if (step === 'manual' && !q.manual) this.storeQuote({ ...q, manual: true });
      else this.quote = q;
    }
    this.draft = draft;
    const sheet = this.data.priceEditSheet;
    if (sheet && sameTrip && !changedMode) {
      const found = this.findDraftLine(sheet.lineId);
      if (!found || priceIdentity(found.customer, found.line) !== sheet.identity) {
        this.overlays().closeTop('priceEdit', true);
        this.notify('门店或货品已变，请重新改价');
      }
    }
    this.turns = turns;
    this.pendingPriceSync = false;
    this.confirmedPreviewId = confirmedPreviewId || '';
    this.delivery = delivery || null;
    const active = this.turns.find(turn => turn.status === 'running');
    const keepPolling = this.data.polling || !!active;
    const target = agentSession.deliveryCustomer;
    agentSession.deliveryCustomer = null;
    const prefill = draftConfirmed && target?.tripId === draft.id && !this.data.text.trim();
    if (changedMode || !sameTrip) {
      this.priceChoices.clear();
      this.voiceFile = null;
      this.voiceMeta = null;
      this.timers().clearGroup(NON_POLL_TIMER_KEYS);
      this.resetDrawerVoice();
      this.resetUndoDelete();
      this.lineTouch = null;
      this.clearTempNotice();

      if (!sameTrip) { this.retiredPreviewId = ''; this.resetPictures(); }
    }
    this.setData({ confirmed: draftConfirmed, draftsAvailable: true, polling: keepPolling,
      ...(changedMode || !sameTrip ? { flow: null, text: '', attachments: [], uploadQueue: [],
        materialThumbs: sameTrip && changedMode ? this.data.materialThumbs : {},
        readyImages: [], uploadRows: [],
        pendingMaterial: '', voiceRetry: false, voiceCorrectionHint: '',
        ...this.overlays().resetImmediatePatch(),
        ...this.quickPriceResetPatch(),
        expandedQuestions: {}, expandedChangeTurns: {}, missingPictures: {}, reportReceipt: null, activePreview: false, undoTurnId: '', expandedReceiptTurns: {} } : {}),
      ...(prefill ? { text: `${target.name}：`, focusInput: !active } : { focusInput: false }) });
    await this.loadMemory(draft, draftConfirmed, generation, token);
    if (generation !== this.generation || token !== agentSession.token) return;
    this.render(scrollToLatest ?? (!hadDraft || !sameTrip || changedMode || this.data.memoryFailed));
    this.syncPriceDrawerRows();
    this.setData({ polling: !!active, refreshFailed: false, error: '' });
    this.schedule();
    if (!draftConfirmed) void this.syncMaterials(draft, generation);
  },

  async loadMemory(draft: TripDraft, confirmed: boolean, generation: number, token: string) {
    if (confirmed) {
      this.memory = null;
      this.setData({ memoryFailed: false });
      return;
    }
    try {
      const memory = await workspaceRequest('GET', `/agent/memory?draftId=${draft.id}`, token);
      if (generation !== this.generation || token !== agentSession.token || !this.draft || this.draft.id !== draft.id) return;
      this.memory = memory;
      this.setData({ memoryFailed: false });
    } catch (error) {
      if (generation !== this.generation || token !== agentSession.token || this.draft?.id !== draft.id) return;
      if (isSessionError(error)) throw error;
      this.setData({ memoryFailed: true });
    }
  },

  render(scrollToLatest = false) {
    const revision = this.draft ? this.draft.revision : -1;
    const preview = [...this.turns].reverse().find(turn => turn.events.some(event => event.kind === 'preview') &&
      !turn.events.some(event => event.kind === 'step' && event.payload.id === 'confirm' && event.payload.state === 'skipped'));
    const choices: ChoiceView[] = [];
    const memory = this.draft && this.memory && this.memory.draftId === this.draft.id &&
      this.memory.revision === this.draft.revision && !this.data.confirmed ? this.memory : null;
    if (memory && this.draft) for (const item of memory.mentions || []) {
      if (choices.some(c => c.draftCustomerId === item.draftCustomerId)) continue;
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
            : resolution.status === 'candidate_only' ? '像下面这几家' : '客户档案里没有这个叫法' });
    }
    const memoryCustomers = (memory && memory.customers || []).map(({ id, name }) => ({ id, name }));
    const memoryNames = memoryCustomers.map(customer => customer.name);
    const quickCustomers = memoryCustomers.slice(0, 8);
    const catalogChoices: CatalogChoiceView[] = [];
    if (memory && this.draft) for (const choice of memory.catalogChoices || []) {
      if (catalogChoices.some(c => c.draftCustomerId === choice.draftCustomerId && c.lineId === choice.lineId)) continue;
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
    if (memory) for (const suggestion of memory.prices || []) {
      const hint = priceHintView(suggestion);
      if (!hint) continue;
      priceHints[hint.lineId] = hint;
      if (hint.adoptable) adoptableCount += 1;
    }
    const deliverySummary = this.delivery ? deliverySummaryView(this.delivery) : null;
    const candidateCustomerIds = new Set(choices.filter(choice => choice.candidates.length > 0)
      .map(choice => choice.draftCustomerId));
    const editing = this.data.orderSheetOpen ? this.data.priceDrawerRows.flatMap(row => row.recheck || []) : [];
    const draftInfo = !this.data.confirmed && this.draft
      ? draftSummary(this.draft, this.turns, memory, candidateCustomerIds, this.reviews, editing, this.quote) : null;
    if (this.data.sheetPreview && draftInfo && draftInfo.queue.blockerCount) this.backToSheetList();
    const reviewed = draftInfo ? draftInfo.queue.reviewed : [];
    if (reviewed.length !== this.reviews.length) this.storeReviews(reviewed);
    const turns = this.turns.map((turn, index) => view(turn, revision, this.data.confirmed,
      index === this.turns.length - 1, !!preview && preview.id === turn.id, this.confirmedPreviewId, this.delivery, this.draft,
      this.data.materialThumbs, draftInfo?.queue));
    for (const turn of turns) {
      if (turn.preview?.active && (this.pendingPriceSync || this.data.priceDrawerDirty || this.data.priceEditSheet ||
        turn.preview.id === this.retiredPreviewId)) {
        if (this.data.priceEditSheet) this.retiredPreviewId = turn.preview.id;
        turn.preview = null;
        turn.summaryText = turn.reply = '请重新预览后确认出单';
      }
    }
    const lastTurn = turns[turns.length - 1];
    const pendingQuestions = (draftInfo ? draftInfo.queue.questions : []).map((q, i) => {
      const task = draftInfo!.queue.blockers[i];
      const canAnswer = !task.review && lastTurn.canAnswer;
      return { ...q, key: task.key, longText: false, turnId: canAnswer ? lastTurn.id : '', canAnswer };
    });
    const showPriceGuide = !this.data.priceGuideDismissed && Boolean(draftInfo &&
      draftInfo.customers.some(customer => customer.lines.some(line => !line.pending && !line.productMissing)));
    const navTitle = !this.data.signedIn || !this.data.confirmed ? '录单助手' : '送货助手';
    const flow = this.draft && draftInfo && (this.data.flow || this.data.orderSheetOpen && this.data.orderSheetTab === 'pending')
      ? this.turns.some(t => t.status === 'running') ? this.data.flow : nextFocus(this.draft, draftInfo.queue, this.data.flow)
      : null;
    const receipt = this.data.confirmed && this.confirmedPreviewId && this.draft ? issuedReceipt(this.draft) : '';
    const receiptPending = receipt.includes('待填价');
    const receiptAt = turns.findIndex(t => t.delivery || t.checklist.some(s => s.id.startsWith('delivery-')));
    const record = turns.find(turn => turn.id === draftInfo?.reportTurnId);
    const reportReceipt = record?.roundReceipt ? { id: record.id, roundReceipt: record.roundReceipt } : null;
    const undoTurnId = [...turns].reverse().find(turn => turn.canUndo)?.id || '';
    const activePreview = turns.some(turn => turn.preview?.active);
    this.setData({ flow, receipt, receiptPending, receiptAt, turns, reportReceipt, undoTurnId, activePreview, scrollTo: '', issuedCard: turns.some(turn => turn.issued),
      deliverySummary, draftSummary: draftInfo, navTitle, choices, memoryNames, priceHints, adoptableCount,
      catalogChoices, memoryCustomers, quickCustomers, pendingQuestions,
      showPriceGuide, canClearTrip: this.canClearTripNow(draftInfo) });
    if (scrollToLatest) this.setData({ scrollTo: 'latest' });
    applyNavTitle(navTitle);
    this.loadThumbs();
  },

  storeReviews(reviews: string[]) {
    this.reviews = reviews;
    try { wx.setStorageSync(reviewKey, reviews); } catch { /* 本次会话仍保留人工核对结果。 */ }
  },

  reviewPending(event: WechatMiniprogram.TouchEvent) {
    const key = dataText(event, 'key');
    const queue = this.pendingQueue();
    const item = queue && queue.blockers.find(b => b.key === key);
    if (this.locked() || !item || !item.review || !queue || !this.draft || queue.revision !== this.draft.revision ||
      queue.draftId !== this.draft.id) return;
    const apply = () => {
      if (this.locked() || queue !== this.pendingQueue() || !item.review) return;
      this.storeReviews([...this.reviews, item.review]);
      this.render();
      this.scrollOrderSheetTop();
    };
    if (item.kind === 'question') wx.showModal({ title: '已核对并修正本趟订单？', content: queue.questions[0].text,
      confirmText: '已核对', success: result => { if (result.confirm) apply(); } });
    else if (item.kind === 'image') wx.showModal({ title: '已核对这张漏图？', content: '请确认已重传或补录全部明细。本次只解除一张漏图提醒。',
      confirmText: '已核对', success: result => { if (result.confirm) apply(); } });
    else apply();
  },

  stopPolling() {
    this.timers().clear('poll');
  },

  schedule(refresh = false) {
    this.stopPolling();
    if (this.visible && this.data.polling) {
      this.timers().set('poll', () => { void this.poll(refresh); }, POLL_INTERVAL_MS);
    }
  },

  async poll(refresh = false): Promise<void> {
    const token = agentSession.token;
    if (!this.owns() || !token || !this.visible) return;
    const generation = this.generation;
    this.stopPolling();
    let terminal = refresh;
    try {
      const turn = this.turns.find(item => item.status === 'running');
      if (refresh || !turn) {
        if (!this.data.polling) return;
        refresh = true;
        return await this.reload();
      }
      const after = turn.events[turn.events.length - 1]?.seq ?? 0;
      const result = await workspaceRequest('GET', `/agent/turns/${turn.id}/events?after=${after}`, token);
      if (generation !== this.generation || token !== agentSession.token || !this.turns.includes(turn)) return;
      turn.events.push(...result.events);
      turn.status = result.status;
      terminal = result.status !== 'running';
      this.setData({ polling: true, error: '' });
      if (!terminal || !this.data.confirmed && !this.data.flow) this.render();
      if (terminal) await this.reload();
      else this.schedule();
    } catch (error) {
      if (generation !== this.generation || token !== agentSession.token) return;
      this.showError(error);
      if (!agentSession.token) return;
      // 终态后没有 running 回合。独立重拉一次，仍失败则保留写保护，交给用户重试。
      if (refresh) {
        this.stopPolling();
        this.setData({ polling: false, refreshFailed: true });
      } else {
        this.setData({ error: `${errorMessage(error)}。正在尝试恢复进度。` });
        this.schedule(terminal);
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

  request<T>(path: string, input: object, method: 'POST' | 'PUT' = 'POST') {
    const generation = this.generation;
    if (!this.owns() || !this.session) throw new Error('账号已切换');
    const key = JSON.stringify([method, path, input]);
    let requestId = this.pending.get(key);
    if (!requestId) {
      requestId = newId();
      this.pending.set(key, requestId);
    }
    return workspaceRequest<T>(method, path, this.session, { ...input, requestId }).then(result => {
      if (!this.owns(generation)) throw new Error('账号已切换');
      this.pending.delete(key);
      return result;
    }, error => {
      if (!this.owns(generation)) throw new Error('账号已切换');
      if (error instanceof WorkspaceError && error.status < 500) this.pending.delete(key);
      throw error;
    });
  },

  putRequest<T>(path: string, input: object) {
    return this.request<T>(path, input, 'PUT');
  },

  directory() {
    const m = this.memory;
    return { customers: m && m.customers || [], aliases: m && m.aliases || [] };
  },

  notify(text: string, icon: 'none' | 'success' = 'none') {
    if (typeof wx.showToast === 'function') wx.showToast({ title: text, icon });
  },

  readPriceGuideDismissed(): boolean {
    try {
      return typeof wx.getStorageSync === 'function' && Boolean(wx.getStorageSync(priceGuideStorageKey));
    } catch { return false; }
  },

  dismissPriceGuide() {
    try {
      if (typeof wx.setStorageSync === 'function') wx.setStorageSync(priceGuideStorageKey, true);
    } catch { /* 缓存不可写时只关闭本次提示。 */ }
    this.setData({ priceGuideDismissed: true, showPriceGuide: false });
  },

  card(action: string) {
    if (!this.owns() || !this.draft || !agentSession.token) return;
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
    if (this.data.confirmed && this.delivery && this.delivery.shops.some(shop => text === `${shop.customer}：`)) return;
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
    if (!card || !card.active || this.locked() || !this.draft) return;
    const complete = mode === 'complete';
    if (mode !== 'cancel' && (complete ? !card.canComplete : !card.edits.length)) return;
    return this.run(async alive => {
      try {
        if (mode === 'cancel') await this.request('/agent/card-actions', { action: 'delivery-cancel', turnId,
          draftId: this.draft!.id, revision: this.draft!.revision });
        else await this.request(`/trips/${card.tripId}/sheets/${encodeURIComponent(card.sheetId)}/delivery/apply`, {
          turnId, version: card.version, statusRevision: card.statusRevision, complete,
          edits: card.edits.map(({ lineId, receivedQuantity, price }) => ({ lineId, receivedQuantity, price })),
        });
        await this.reload();
      } catch (error) {
        if (!alive()) return;
        if (error instanceof WorkspaceError && ['delivery_changed', 'delivery_completed', 'draft_not_found'].includes(error.code)) {
          await this.reload();
          throw new Error('单据已更新，请以最新送货单为准。');
        }
        throw error;
      }
    });
  },

  previewShortcut(): Promise<void> | undefined {
    return this.submit(previewCommand, [], { intent: 'preview' });
  },

  copyTurnText(event: WechatMiniprogram.TouchEvent): void {
    const id = dataText(event, 'turn');
    const source = this.data.turns.find(turn => turn.id === id);
    const text = (source && source.text || '').trim();
    if (!this.owns() || !text || this.data.busy) return;
    const generation = this.generation;
    const apply = () => {
      if (!this.owns(generation) || !this.data.turns.includes(source!)) return;
      this.voiceMeta = null;
      this.setData({ text, focusInput: true, voiceCorrectionHint: '' });
      if (typeof wx.setClipboardData === 'function') wx.setClipboardData({ data: text, fail: () => {} });
      this.notify('已放回输入框，改完即可发');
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

  submit(text: string, materialIds: string[], direct?: DirectIntent, resend = false): Promise<void> | undefined {
    const draft = this.draft;
    if (!draft || !agentSession.token || this.locked() || (!text && !materialIds.length)) return;
    if (!this.data.confirmed && !materialIds.length && (direct?.intent === 'preview' || !direct && text === previewCommand)
      && this.blockPreview()) return;
    const local: AgentTurn = { id: 'sending', text, materialIds, revision: draft.revision, events: [], status: 'running' };
    this.turns.push(local);
    this.render(true);
    return this.run(async () => {
      const generation = this.generation;
      const token = agentSession.token;
      try {
        const { turnId } = await this.request<AgentTurnStartResponse>('/agent/turns',
          { draftId: draft.id, revision: draft.revision, text, materialIds,
            ...(direct ? { direct } : {}), ...(!direct && !resend && this.voiceMeta ? { voiceMeta: this.voiceMeta } : {}) });
        if (generation !== this.generation || token !== agentSession.token) return;
        this.turns = this.turns.filter(turn => turn !== local);
        if (!this.turns.some(turn => turn.id === turnId)) this.turns.push({ ...local, id: turnId });
        if (!direct && !resend) this.voiceMeta = null;
        this.setData({ ...(!direct && !resend ? { text: '', attachments: [], readyImages: [], voiceCorrectionHint: '' } : {}),
          polling: true });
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
    const draftCustomerId = dataText(event, 'customer');
    const customerId = dataText(event, 'party');
    const choice = this.data.choices.find(item => item.draftCustomerId === draftCustomerId);
    if (!choice || !customerId) return;
    return this.choose({ draftCustomerId, choice: 'existing', customerId, remember: choice.remember });
  },

  pickCustomer(event: WechatMiniprogram.PickerChange): Promise<void> | undefined {
    const draftCustomerId = dataText(event, 'customer');
    const choice = this.data.choices.find(item => item.draftCustomerId === draftCustomerId);
    const customer = this.memory && this.memory.customers[Number(event.detail.value)];
    if (!choice || !customer) return;
    return this.choose({ draftCustomerId, choice: 'existing', customerId: customer.id, remember: choice.remember });
  },

  newCustomer(event: WechatMiniprogram.TouchEvent): Promise<void> | undefined {
    const draftCustomerId = dataText(event, 'customer');
    if (!this.data.choices.some(item => item.draftCustomerId === draftCustomerId)) return;
    return this.choose({ draftCustomerId, choice: 'new' });
  },

  async notHim(event: WechatMiniprogram.TouchEvent): Promise<void> {
    const generation = this.generation;
    const { turn: turnId, customer } = event.currentTarget.dataset;
    const link = this.data.turns.find(turn => turn.id === turnId)?.links.find(item => item.draftCustomerId === customer);
    if (!link) return;
    await this.choose({ draftCustomerId: link.draftCustomerId, choice: 'unlink', spoken: link.spoken });
    if (!this.owns(generation)) return;
    if (this.data.error || this.data.confirmed || this.data.polling || !this.data.choices.length) return;
    if (!this.data.orderSheetOpen || this.data.orderSheetTab !== 'pending') {
      this.openOrderSheet({ currentTarget: { dataset: { tab: 'pending' } } } as unknown as WechatMiniprogram.TouchEvent);
    }
  },

  toggleRemember(event: WechatMiniprogram.TouchEvent) {
    const draftCustomerId = dataText(event, 'customer');
    if (!draftCustomerId) return;
    this.setData({ rememberOff: { ...this.data.rememberOff, [draftCustomerId]: !this.data.rememberOff[draftCustomerId] } });
    this.render();
  },

  reloadMemory(): Promise<void> | undefined {
    return this.run(async () => {
      if (this.data.polling) await this.poll(true);
      else await this.reload(undefined, true);
    });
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
      if (merge && this.owns(generation)) return send({ ...payload, merge });
      return undefined;
    }
  },

  choose(payload: ChoicePayload): Promise<void> | undefined {
    const draft = this.draft;
    if (!draft || this.locked()) return;
    const choice = this.data.choices.find(item => item.draftCustomerId === payload.draftCustomerId);
    const shop = draft.customers.find(entry => entry.id === payload.draftCustomerId);
    const spoken = choice ? choice.spoken : shop ? shop.customer.trim() : '';
    this.lastChoiceResult = null;
    this.clearTempNotice();
    return this.run(async alive => {
      try {
        const result = await this.saveCustomerChoice(draft, payload);
        if (!result || !alive()) return;
        this.lastChoiceResult = result;
        await this.reload(payload.choice === 'unlink' && !this.data.orderSheetOpen);
        if (!alive()) return;
        if (result.remembered === true) {
          this.notify('已记住叫法', 'success');
        }
        const notices: string[] = [];
        if (result.remembered === false && result.rememberIssue === 'name_conflict') {
          notices.push(`已选好店。${spoken ? `「${spoken}」` : '这个叫法'}和另一家的正式店名一样，没有记住这个叫法。`);
        }
        const updates = priceUpdates(result.priceUpdates);
        if (updates.length) notices.push(`按客户价格更新：${updates.join('；')}`);
        if (notices.length) this.setTempNotice(notices.join(' '));
      } catch (error) {
        await this.reloadAfterConflict(error, choiceConflicts);
        throw error;
      }
    });
  },

  openLinkPartySheet(event: WechatMiniprogram.TouchEvent): void {
    if (this.data.confirmed || this.locked()) return;
    this.collapseSwipe();
    const id = dataText(event, 'customer');
    const customer = this.draft && this.draft.customers.find(entry => entry.id === id);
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
    this.overlays().openTop('linkParty', sheet, { error: '' });
  },

  closeLinkPartySheet(): void {
    this.overlays().closeTop('linkParty');
  },

  toggleLinkPartyRemember(): void {
    const sheet = this.data.linkPartySheet;
    if (!sheet) return;
    const updated = { ...sheet, remember: !sheet.remember };
    this.setData({ linkPartySheet: updated, linkPartySheetRender: updated });
  },

  selectLinkParty(event: WechatMiniprogram.TouchEvent): Promise<void> | undefined {
    const sheet = this.data.linkPartySheet;
    const customerId = dataText(event, 'party');
    if (!sheet || !customerId) return;
    return this.applyLinkParty(sheet.draftCustomerId, customerId, sheet.remember);
  },

  pickLinkPartyFromAll(event: WechatMiniprogram.PickerChange): Promise<void> | undefined {
    const sheet = this.data.linkPartySheet;
    const customer = this.memory && this.memory.customers[Number(event.detail.value)];
    if (!sheet || !customer) return;
    return this.applyLinkParty(sheet.draftCustomerId, customer.id, sheet.remember);
  },

  async applyLinkParty(draftCustomerId: string, customerId: string, remember: boolean): Promise<void> {
    const generation = this.generation;
    await this.choose({ draftCustomerId, choice: 'existing', customerId, remember });
    if (!this.owns(generation)) return;
    if (this.data.error || !this.lastChoiceResult) return;
    const result = this.lastChoiceResult;
    this.closeLinkPartySheet();
    const updates = priceUpdates(result.priceUpdates);
    if (updates.length) {
      this.notify(`已关联客户，更新 ${updates.length} 样客户价格`);
    } else if (result.remembered !== true) {
      this.notify('已关联客户');
    }
  },

  showCustomerSheet(sheet: CustomerSheet): void {
    this.overlays().openTop('customer', sheet, { error: '' });
  },

  openCustomerSheet(event: WechatMiniprogram.TouchEvent): void {
    if (this.data.confirmed || this.locked()) return;
    const id = dataText(event, 'customer');
    const customer = this.draft && this.draft.customers.find(entry => entry.id === id);
    if (!customer) return;
    this.showCustomerSheet({ id, label: customer.customer.trim() || '未命名客户',
      value: this.data.inlineCustomerDrafts[id] ?? customer.customer,
      materialIds: (customer.sourceMaterialIds || []).slice(0, 3),
      itemsSummary: customerItemsSummary(customer.items),
      sourceTextExcerpt: customer.sourceTextExcerpt || '' });
  },

  closeCustomerSheet(): void {
    this.overlays().closeTop('customer');
  },

  editSheetCustomerName(event: WechatMiniprogram.Input) {
    if (!this.data.customerSheet) return;
    const value = event.detail.value;
    const updated = { ...this.data.customerSheet, value };
    this.setData({ customerSheet: updated, customerSheetRender: updated,
      inlineCustomerDrafts: { ...this.data.inlineCustomerDrafts, [updated.id]: value } });
  },

  clearSheetCustomerName(): void {
    if (this.locked() || !this.data.customerSheet) return;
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
    return (memory.catalogPrices || []).find(price => price.lineId === lineId) || null;
  },

  openPriceEditSheet(event: WechatMiniprogram.TouchEvent): void {
    const lineId = dataText(event, 'line');
    if (!lineId || !this.draft || this.data.confirmed || this.locked()) return;
    const found = this.findDraftLine(lineId);
    if (!found) return;
    const { customer, line } = found;
    const catalog = this.memoryCatalogPrice(lineId);
    const source = line.priceSource || '';
    const customerName = customer.customer.trim() || '未命名客户';
    const partyId = typeof customer.partyId === 'string' ? customer.partyId : null;
    const originalPrice = nullablePrice(line.price) || '';
    const sheet: PriceEditSheet = {
      draftCustomerId: customer.id, lineId, customerName,
      productName: lineNameOnly(line), quantity: line.quantity, unit: line.unit,
      price: originalPrice, originalPrice,
      catalogPriceCents: catalog ? catalog.priceCents : null,
      catalogPriceText: catalog ? `¥${money(catalog.priceCents)}` : '',
      partyId,
      originalPriceSource: source, remember: Boolean(partyId), forgetRegular: false, error: '',
      createAndRemember: false,
      rememberTouched: false,
      openedRevision: this.draft.revision, identity: priceIdentity(customer, line),
      canSaveToCatalog: !catalog && !line.catalogVariantId && Boolean(line.product.trim()),
      catalogMarked: !catalog && !line.catalogVariantId && Boolean(line.product.trim())
        ? hasCatalogInboxItem({ product: line.product, brand: line.brand, specification: line.specification, unit: line.unit }, customerName)
        : false,
      rawProduct: line.product,
      brand: line.brand,
      specification: line.specification,
    };
    this.lineTouch = null;
    this.overlays().openTop('priceEdit', sheet, {
      ...(this.data.swipedLineId ? { swipedLineId: '' } : {}),
    });
  },

  closePriceEditSheet(): void {
    this.overlays().closeTop('priceEdit');
  },

  editPriceModalInput(event: WechatMiniprogram.Input) {
    const sheet = this.data.priceEditSheet;
    if (!sheet) return;
    this.retirePreview();
    this.setData({ priceEditSheet: { ...sheet, price: event.detail.value, error: '' } });
  },

  clearPriceEditInput() {
    const sheet = this.data.priceEditSheet;
    if (this.data.busy || !sheet) return;
    this.retirePreview();
    this.setData({ priceEditSheet: { ...sheet, price: '', error: '' }, priceEditFocus: true });
  },

  onPriceEditBlur() {
    this.setData({ priceEditFocus: false, priceEditKeyboardHeight: 0 });
  },

  onPriceEditKeyboardHeight(event: { detail?: { height?: number } }) {
    const height = keyboardHeight(event.detail);
    if (this.data.priceEditKeyboardHeight !== height) this.setData({ priceEditKeyboardHeight: height });
  },

  onCustomerSheetKeyboardHeight(event: { detail?: { height?: number } }) {
    const height = keyboardHeight(event.detail);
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

  savePriceSheetToCatalog() {
    const sheet = this.data.priceEditSheet;
    if (!sheet || !sheet.canSaveToCatalog || this.data.busy) return;
    const priceText = (sheet.price || sheet.originalPrice || '').trim();
    const kind: ObservedPriceKind = !priceText ? 'unpriced'
      : (sheet.remember || sheet.createAndRemember || sheet.originalPriceSource === 'customer_price' ? 'customer_price' : 'manual_price');
    const result = toggleCatalogInboxItem({
      product: sheet.rawProduct, brand: sheet.brand, specification: sheet.specification,
      unit: sheet.unit, customerName: sheet.customerName, priceText, kind,
    });
    const updated = { ...sheet, catalogMarked: result.marked };
    const patch: Record<string, unknown> = { priceEditSheet: updated, priceEditSheetRender: updated };
    const rowIndex = this.data.priceDrawerRows.findIndex(r => r.lineId === sheet.lineId);
    if (rowIndex >= 0) patch[`priceDrawerRows[${rowIndex}].catalogMarked`] = result.marked;
    this.setData(patch);
    this.notify(result.marked ? '已标为待入货品库' : '已取消待入库标记');
  },

  saveDrawerRowToCatalog(event: WechatMiniprogram.TouchEvent) {
    const lineId = dataText(event, 'line');
    const index = this.data.priceDrawerRows.findIndex(entry => entry.lineId === lineId);
    const row = index >= 0 ? this.data.priceDrawerRows[index] : null;
    if (!row || !row.canSaveToCatalog || this.data.busy) return;
    const priceText = row.price.trim();
    const kind: ObservedPriceKind = !priceText ? 'unpriced' : (row.rememberRegular ? 'customer_price' : 'manual_price');
    const result = toggleCatalogInboxItem({
      product: row.product, brand: row.brand, specification: row.inputSpecification,
      unit: row.inputUnit || row.unit, customerName: row.customerName, priceText, kind,
    });
    this.setData({ [`priceDrawerRows[${index}].catalogMarked`]: result.marked });
    this.notify(result.marked ? '已标为待入货品库' : '已取消待入库标记');
  },

  savePriceEditSheet(): Promise<void> | undefined {
    const sheet = this.data.priceEditSheet;
    const draft = this.draft;
    if (!sheet || !draft || this.locked()) return;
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
    return this.run(async alive => {
      try {
        if (createAndRemember) {
          const customerId = await resolveOrCreatePartyId(
            this.directory(),
            sheet.customerName,
            token,
          );
          if (!alive()) return;
          const choice = await this.request<ChoiceResult>('/agent/customer-choice', {
            draftId: draft.id, revision: sheet.openedRevision, draftCustomerId: sheet.draftCustomerId,
            choice: 'existing', customerId, remember: false });
          await this.request('/agent/customer-price', { draftId: draft.id, revision: choice.revision,
            draftCustomerId: sheet.draftCustomerId, lineId: sheet.lineId, unitPriceCents,
            rememberRegular: true, forgetRegular: false });
          this.closePriceEditSheet();
          await this.reload();
          if (!alive()) return;
          this.notify('已保存并记住客户价格');
          return;
        }
        await this.request('/agent/customer-price', { draftId: draft.id, revision: sheet.openedRevision,
          draftCustomerId: sheet.draftCustomerId, lineId: sheet.lineId, unitPriceCents, rememberRegular, forgetRegular });
        this.closePriceEditSheet();
        await this.reload();
        if (!alive()) return;
        this.notify(restored ? '已恢复库内原价' : rememberRegular ? '已保存并记住客户价格' : '已更新单价');
      } catch (error) {
        if (!alive()) return;
        if (isSessionError(error)) throw error;
        if (createAndRemember) {
          try { await this.reload(); } catch { /* 仍向用户报告原保存错误。 */ }
        }
        await this.reloadAfterConflict(error, priceSheetConflicts);
        if (!alive()) return;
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
        success: result => resolve(result.confirm === true && draft === this.draft && this.owns()),
        fail: () => resolve(false),
      });
    });
  },

  async pickQuickCustomer(event: WechatMiniprogram.TouchEvent): Promise<void> {
    const draftCustomerId = dataText(event, 'customer');
    const customerId = dataText(event, 'party');
    if (!draftCustomerId || !customerId) return;
    const customer = this.directory().customers.find(c => c.id === customerId)
      || this.data.quickCustomers.find(c => c.id === customerId);
    if (!(await this.confirmSimilarCustomer(draftCustomerId, customer ? customer.name : ''))) return;
    return this.associateCustomer(draftCustomerId, customerId);
  },

  async pickCustomerForUnnamed(event: WechatMiniprogram.PickerChange): Promise<void> {
    const draftCustomerId = dataText(event, 'customer');
    const customer = this.memory && this.memory.customers[Number(event.detail.value)];
    if (!draftCustomerId || !customer) return;
    if (!(await this.confirmSimilarCustomer(draftCustomerId, customer.name))) return;
    return this.associateCustomer(draftCustomerId, customer.id);
  },

  async associateCustomer(draftCustomerId: string, customerId: string): Promise<void> {
    const generation = this.generation;
    await this.choose({ draftCustomerId, choice: 'existing', customerId, remember: false });
    if (!this.owns(generation)) return;
    if (this.data.error) return;
    const rest = { ...this.data.inlineCustomerDrafts };
    delete rest[draftCustomerId];
    this.closeCustomerSheet();
    this.setData({ inlineCustomerDrafts: rest });
  },

  async saveCustomerName(draftCustomerId: string, raw: string, onSaved: () => void): Promise<void> {
    const generation = this.generation;
    const trimmed = (raw || '').trim();
    if (!trimmed) {
      this.setTempNotice('请先输入客户名称');
      this.notify('请先输入客户名称');
      return;
    }
    const draft = this.draft;
    if (!draft || !agentSession.token || this.locked()) return;
    if (!(await this.confirmSimilarCustomer(draftCustomerId, trimmed))) return;
    if (!this.owns(generation)) return;
    const currentCustomer = draft.customers.find(entry => entry.id === draftCustomerId);
    const resolved = resolveCustomerMention(
      this.directory(),
      trimmed,
    );
    if ((!currentCustomer || typeof currentCustomer.partyId !== 'string') && resolved.status === 'resolved') {
      await this.choose({ draftCustomerId, choice: 'existing', customerId: resolved.customerId, remember: false });
      if (!this.owns(generation)) return;
      if (this.data.error) return;
      onSaved();
      this.notify('已保存店名', 'success');
      return;
    }
    await this.run(async alive => {
      try {
        const zeroCustomers = Boolean(this.memory && this.memory.customers.length === 0);
        const customers = draft.customers.map(customer => customer.id === draftCustomerId
          ? { ...customer, customer: trimmed, ...(zeroCustomers ? { partyId: null } : {}) } : customer);
        await this.putRequest(`/drafts/${draft.id}`, { revision: draft.revision, customers });
        onSaved();
        await this.reload();
        if (!alive()) return;
        if (this.data.choices.length > 0) this.scrollOrderSheetTop();
        this.notify('已保存店名', 'success');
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
    const identity = priceIdentity(customer, line);
    return { lineId: line.id, draftCustomerId: customer.id, identity,
      customerName, showCustomer: false,
      productName: lineNameOnly(line), quantity: line.quantity, unit: line.unit,
      price: typeof line.price === 'string' && validTextPrice(line.price.trim()) ? line.price.trim() : '',
      metaLabel: [lineMetaLabel(line), catalogHintText(line.priceHint, discontinued)].filter(Boolean).join(' · '),
      discontinued, refButtons: catalogReferencePrices(line.priceHint, line.referencePrices),
      showSpec: false, inputQuantity: line.quantity, inputUnit: line.unit, inputSpecification: line.specification,
      originalQuantity: line.quantity, originalUnit: line.unit, originalSpecification: line.specification,
      partyId,
      catalogVariantId: line.catalogVariantId ?? null, product: line.product, brand: line.brand,
      rememberRegular: this.priceChoices.get(identity) ?? !!partyId,
      canSaveToCatalog: !line.catalogVariantId && Boolean(line.product.trim()),
      catalogMarked: !line.catalogVariantId && Boolean(line.product.trim())
        ? hasCatalogInboxItem({ product: line.product, brand: line.brand, specification: line.specification, unit: line.unit }, customerName)
        : false };
  },

  buildPriceRows(): PriceDrawerRow[] {
    const draft = this.draft;
    if (!draft || this.data.confirmed) return [];
    const cached = this.pendingQueue();
    const queue = cached && cached.draftId === draft.id && cached.revision === draft.revision
      ? cached : buildPendingQueue(draft, false, this.turns, this.memory);
    if (!queue) return [];
    const pending = new Set(queue.prices.map(p => JSON.stringify([p.draftCustomerId, p.lineId])));
    const rows: PriceDrawerRow[] = draft.customers.flatMap(customer => customer.items
      .filter(line => pending.delete(JSON.stringify([customer.id, line.id])))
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
    const { price, inputQuantity, inputUnit, inputSpecification, rememberRegular, showSpec } = previous;
    const merged = { ...fresh, rememberRegular, showSpec, price: price.trim() ? price : fresh.price,
      inputQuantity: inputQuantity.trim() !== previous.originalQuantity.trim() ? inputQuantity : fresh.inputQuantity,
      inputUnit: inputUnit.trim() !== previous.originalUnit.trim() ? inputUnit : fresh.inputUnit,
      inputSpecification: inputSpecification.trim() !== previous.originalSpecification.trim() ? inputSpecification : fresh.inputSpecification };
    if (previous.recheck) return { ...merged, recheck: previous.recheck, refButtons: [], price: '' };
    return merged.canSaveToCatalog
      ? { ...merged, catalogMarked: hasCatalogInboxItem({
        product: merged.product, brand: merged.brand,
        specification: merged.inputSpecification, unit: merged.inputUnit || merged.unit,
      }, merged.customerName) }
      : merged;
  },

  clearDirtyPriceDrawerRow(fresh: PriceDrawerRow, previous: PriceDrawerRow): PriceDrawerRow {
    this.priceChoices.delete(previous.identity);
    this.priceChoices.set(fresh.identity, false);
    return { ...fresh, rememberRegular: false, showSpec: previous.showSpec };
  },

  syncPriceDrawerRows(options?: { fallbackActiveIndex: number }): void {
    if (!this.data.orderSheetOpen) return;
    const previous = new Map(this.data.priceDrawerRows.map(row => [row.lineId, row]));
    const mismatched = new Set<string>();
    const rows = this.buildPriceRows().map(row => {
      const old = previous.get(row.lineId);
      if (!old) return row;
      if (row.identity !== old.identity) {
        mismatched.add(row.lineId);
        return this.clearDirtyPriceDrawerRow(row, old);
      }
      return this.mergePriceDrawerRow(row, old);
    });
    const present = new Set(rows.map(row => row.lineId));
    for (const old of this.data.priceDrawerRows) {
      if (present.has(old.lineId) || !this.priceDrawerRowEdited(old)) continue;
      const found = this.findDraftLine(old.lineId);
      if (!found) continue;
      const fresh = this.priceRow(found.customer, found.line);
      if (fresh.identity !== old.identity) {
        mismatched.add(old.lineId);
        continue;
      }
      if (samePriceValue(old.price, fresh.price) && old.inputQuantity === fresh.inputQuantity) continue;
      rows.push(this.mergePriceDrawerRow(fresh, old));
      present.add(old.lineId);
    }
    const customerCount = new Set(rows.map(row => row.draftCustomerId)).size;
    const priceDrawerRows = rows.map(row => ({ ...row, showCustomer: customerCount > 1 }));
    const activeMismatch = mismatched.has(this.data.activePriceLineId);
    let activeIndex = activeMismatch ? -1 : priceDrawerRows.findIndex(row => row.lineId === this.data.activePriceLineId);
    const refocus = !activeMismatch && activeIndex < 0 && this.data.orderSheetTab === 'pending' &&
      options && options.fallbackActiveIndex >= 0;
    if (refocus) activeIndex = this.nextUnpriced(priceDrawerRows, options.fallbackActiveIndex);
    const active = priceDrawerRows[activeIndex];
    const activePatch = !active ? this.quickPriceResetPatch() : {
      shopProgress: shopPosition(this.data.flow, active), activePriceRow: active, activePriceIndex: activeIndex, activePriceInput: active.price,
      ...(refocus ? { activePriceLineId: active.lineId, quickPriceFocus: true, priceDrawerFocusId: `pf-${active.lineId}` } : {}),
    };
    const priceDrawerDirty = Boolean(this.priceDrawerCustomers(priceDrawerRows));
    const priceFlash = Object.fromEntries(Object.entries(this.data.priceFlash).filter(([lineId]) => !mismatched.has(lineId)));
    this.setData({ priceDrawerRows, priceDrawerDirty, priceDrawerError: '',
      priceDrawerFilledCount: this.countFilledDrawerRows(priceDrawerRows),
      ...(Object.keys(priceFlash).length !== Object.keys(this.data.priceFlash).length ? { priceFlash } : {}),
      ...activePatch });
  },

  scrollOrderSheetTop(): void {
    this.setData({ orderSheetScrollTop: this.data.orderSheetScrollTop === 0 ? 1 : 0 });
  },

  selectPriceDrawerRow(event: WechatMiniprogram.TouchEvent): void {
    if (this.data.swipedLineId) {
      this.collapseSwipe();
      return;
    }
    if (this.priceDrawerBlocked()) return;
    const lineId = dataText(event, 'line');
    const index = this.data.priceDrawerRows.findIndex(row => row.lineId === lineId);
    if (index < 0) return;
    this.activatePrice(index);
  },

  activatePrice(index: number) {
    const rows = this.data.priceDrawerRows;
    const row = rows[index];
    if (!row || row.recheck) return;
    this.setData({ shopProgress: shopPosition(this.data.flow, row), activePriceLineId: row.lineId, activePriceRow: row, activePriceIndex: index,
      activePriceInput: row.price, quickPriceFocus: true, priceDrawerError: '',
      priceDrawerFilledCount: this.countFilledDrawerRows(rows),
      priceDrawerFocusId: `pf-${row.lineId}` });
  },

  onQuickPriceBlur(): void {
    if (this.data.quickPriceFocus) this.setData({ quickPriceFocus: false });
  },

  clearQuickPriceInput(): void {
    this.patchDrawerRow(this.data.activePriceLineId, 'price', '', true);
  },

  confirmAndNextPriceRow(): Promise<void> | undefined {
    if (this.priceDrawerBlocked()) return;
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
    const nextIndex = this.nextUnpriced(rows, index + 1, index);
    if (nextIndex < 0) {
      if (this.priceDrawerCustomers()) return this.savePriceDrawer();
      this.closeQuickPriceBar();
      return;
    }
    this.activatePrice(nextIndex);
  },

  toggleExpanded(field: 'expandedQuestions' | 'expandedChangeTurns' | 'expandedReceiptTurns',
    key: string): void {
    const entries = this.data[field];
    if (key) this.setData({ [field]: { ...entries, [key]: !entries[key] } });
  },

  toggleQuestionExpand(event: WechatMiniprogram.TouchEvent): void {
    this.toggleExpanded('expandedQuestions', dataText(event, 'key'));
  },

  toggleTurnChanges(event: WechatMiniprogram.TouchEvent): void {
    this.toggleExpanded('expandedChangeTurns', dataText(event, 'turn'));
  },

  resendMissing(event: WechatMiniprogram.TouchEvent) {
    const key = dataText(event, 'key');
    const queue = this.pendingQueue();
    if (!this.draft || this.data.confirmed || this.locked() ||
      queue?.draftId !== this.draft.id || queue.revision !== this.draft.revision) return;
    const task = queue.blockers.find(item => item.key === key);
    if (task?.kind === 'image' && task.materialId) return this.submit('', [task.materialId], undefined, true);
  },

  toggleTurnReceipt(event: WechatMiniprogram.TouchEvent): void {
    this.toggleExpanded('expandedReceiptTurns', dataText(event, 'turn'));
  },

  findDraftLine(lineId: string) {
    for (const customer of this.draft ? this.draft.customers : []) {
      const line = customer.items.find(item => item.id === lineId);
      if (line) return { customer, line };
    }
    return null;
  },

  editFocus(event: WechatMiniprogram.Input | WechatMiniprogram.TouchEvent) {
    const { flow } = this.data;
    if (!flow || this.locked() || flow.key !== dataText(event, 'key')) return;
    const field = dataText(event, 'field');
    const delta = Number(dataText(event, 'delta'));
    const value = delta ? String(Math.max(1, (Number(flow.quantity) || 0) + delta)) : (event as WechatMiniprogram.Input).detail.value;
    if (['quantity', 'unit', 'name'].includes(field)) this.setData({ ['flow.' + field]: value, error: '' });
  },

  saveFocus(event: WechatMiniprogram.TouchEvent) {
    const { flow } = this.data;
    if (!flow || !flow.task || flow.key !== dataText(event, 'key') || this.locked() ||
      !this.data.orderSheetOpen || this.data.orderSheetTab !== 'pending' ||
      this.pendingQueue()?.blockers[0]?.key !== flow.key) return;
    const task = flow.task;
    if (task.kind === 'image' && task.materialId) return this.resendMissing(event);
    if (task.kind === 'name' || task.kind === 'duplicate') return this.saveCustomerName(task.draftCustomerId, flow.name, () => {});
  },

  storeQuote(q: Quote | null) {
    // 落盘失败就不发第一写，不能让页面重开后丢失原报价。
    wx.setStorageSync(quoteKey, q || '');
    this.quote = q;
  },

  batchSetMissingUnit(event: WechatMiniprogram.TouchEvent): Promise<void> | undefined {
    const { flow, draftSummary } = this.data;
    const draft = this.draft;
    if (!draft || !flow || !draftSummary || this.locked() || this.data.confirmed ||
      !this.data.orderSheetOpen || this.data.orderSheetTab !== 'pending' || flow.key !== dataText(event, 'key')) return;
    const retry = this.quote;
    const requested = dataText(event, 'unit').trim();
    let customers: TripDraft['customers'] | undefined;
    let quote: Quote | null = null;
    if (retry) {
      if (retry.key !== flow.key || requested && requested !== retry.targetUnit) return;
    } else {
      if (!flow.task || flow.task.kind !== 'measure' || flow.task.review) return;
      const { draftCustomerId, lineId } = flow.task;
      const unit = requested || flow.unit.trim();
      if (unit !== flow.unit) this.setData({ 'flow.unit': unit });
      customers = measureEdit(draft, draftSummary.queue, flow, flow.key, unit, !!dataText(event, 'batch'));
      if (!customers) {
        this.setData({ error: '请填写正整数数量和单位' });
        return;
      }
      if (validTextPrice(flow.quote)) {
        const customer = draft.customers.find(c => c.id === draftCustomerId)!;
        const line = customer.items.find(l => l.id === lineId)!;
        quote = { draftId: draft.id, revision: draft.revision, draftCustomerId, lineId, key: flow.key,
          identity: priceIdentity(customer, line, true), product: line.product, targetUnit: unit,
          quantity: flow.quantity.trim(), originalQuantity: line.quantity, price: flow.quote, priceSource: line.priceSource };
      }
    }
    return this.run(async alive => {
      try {
        if (retry) {
          await this.reload();
          if (!alive()) return;
          quote = this.quote;
          if (!quote || this.data.polling || !this.draft || quote.key !== retry.key) return;
          if (quote.manual) {
            const current = this.draft;
            const found = this.findDraftLine(quote.lineId);
            const status = found ? `${found.customer.customer} · ${found.line.product} ${found.line.price || '待填价'}/${found.line.unit || '待定'}` : '原行已删除';
            wx.showModal({ title: '报价需重新核对', content: `${quote.product} 原报 ¥${quote.price}/${quote.targetUnit}。现为${status}，已核对并以当前订单为准？`,
              confirmText: '已核对', success: r => {
                if (r.confirm && this.draft === current && this.quote === quote) {
                  this.storeQuote(null);
                  this.render();
                }
              } });
            return;
          }
          if (quoteStep(this.draft, quote) === 'unit') customers = withUnit(this.draft, quote, quote.quantity, quote.targetUnit);
        } else if (quote) this.storeQuote(quote);
        let saved = this.draft!;
        if (customers) {
          saved = (await this.putRequest<DraftResponse>(`/drafts/${saved.id}`, { revision: saved.revision, customers })).draft;
          if (quote && this.quote === quote) {
            quote = { ...quote, revision: saved.revision, applied: true };
            this.storeQuote(quote);
          }
        }
        if (quote && this.quote === quote && quoteStep(saved, quote) === 'price') {
          await this.request('/agent/customer-price', { draftId: saved.id, revision: saved.revision,
            draftCustomerId: quote.draftCustomerId, lineId: quote.lineId, unitPriceCents: yuanToCents(quote.price) });
        }
        await this.reload();
        if (!alive()) return;
        this.scrollOrderSheetTop();
      } catch (error) {
        if (!alive()) return;
        if (this.quote) this.render();
        await this.reloadAfterConflict(error, draftConflicts);
        throw error;
      }
    });
  },

  enterPrices() {
    const { flow, draftSummary } = this.data;
    if (!draftSummary || !this.draft || !this.data.orderSheetOpen || this.priceDrawerBlocked()) return;
    this.setData({ flow: nextFocus(this.draft, draftSummary.queue, flow, true) });
    if (!draftSummary.pendingCount) return this.previewInSheet();
    this.activatePrice(0);
  },

  async saveNextPrice() {
    const generation = this.generation;
    const { activePriceIndex, activePriceRow } = this.data;
    if (this.data.drawerVoicePhase || this.priceDrawerBlocked() || !activePriceRow || !activePriceRow.price.trim() ||
      !this.data.orderSheetOpen || this.data.orderSheetTab !== 'pending' || this.data.orderSheetStep !== 'list') return;
    await this.savePriceDrawer();
    if (!this.owns(generation)) return;
    if (this.priceDrawerBlocked() || !this.data.orderSheetOpen || this.data.priceDrawerDirty || this.data.priceDrawerError) return;
    const rows = this.data.priceDrawerRows;
    if (!rows.length) return this.previewInSheet();
    const next = activePriceIndex < rows.length ? activePriceIndex : 0;
    this.activatePrice(next);
    if (activePriceRow.draftCustomerId !== rows[next].draftCustomerId) this.notify('下一家 · ' + rows[next].customerName);
  },

  showLineEditSheet(customer: TripDraft['customers'][number], line: ItemInput, focusLine = false): void {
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
      review: this.pendingQueue()?.blockers.find(b => b.kind === 'measure' && b.lineId === line.id)?.review,
      hadPrice,
      originalPrice,
      ...flags,
      error: '',
    };
    this.lineTouch = null;
    this.overlays().openTop('lineEdit', sheet, {
      editingLineId: line.id,
      lineEdit: { quantity: line.quantity, unit: line.unit, specification: line.specification },
      lineEditError: '',
      ...(focusLine ? { orderSheetFocusId: `dl-${line.id}` } : {}),
      ...(this.data.quickPriceFocus ? { quickPriceFocus: false } : {}),
      ...(this.data.swipedLineId ? { swipedLineId: '' } : {}),
    });
  },

  closeLineEditSheet(): void {
    this.overlays().closeTop('lineEdit');
  },

  onLineEditKeyboardHeight(event: { detail?: { height?: number } }): void {
    const height = keyboardHeight(event.detail);
    if (this.data.lineEditKeyboardHeight !== height) this.setData({ lineEditKeyboardHeight: height });
  },

  openLineEditor(event: WechatMiniprogram.TouchEvent) {
    if (this.data.swipedLineId) {
      this.collapseSwipe();
      return;
    }
    const lineId = dataText(event, 'line');
    const found = lineId ? this.findDraftLine(lineId) : null;
    if (!found || this.data.confirmed || this.locked()) return;
    this.showLineEditSheet(found.customer, found.line, this.data.orderSheetTab === 'all');
  },

  updateLineEditValues(patch: Partial<Pick<LineEditSheet, 'quantity' | 'unit' | 'specification'>>): void {
    const nextEdit: LineEdit = { specification: '', ...this.data.lineEdit, ...patch };
    const sheet = this.data.lineEditSheet;
    if (!sheet) {
      this.setData({ lineEdit: nextEdit, lineEditError: '' });
      return;
    }
    const { quantity, unit, specification } = { ...sheet, ...patch };
    const flags = lineEditFlags(quantity, unit, specification, sheet.originalUnit, sheet.originalSpecification, sheet.hadPrice);
    const updated: LineEditSheet = { ...sheet, quantity, unit, specification, ...flags, error: '' };
    this.setData({ lineEdit: nextEdit, lineEditError: '', lineEditSheet: updated, lineEditSheetRender: updated });
  },

  editLineField(event: WechatMiniprogram.Input) {
    const field = dataText(event, 'field');
    if (field !== 'quantity' && field !== 'unit' && field !== 'specification') return;
    this.updateLineEditValues({ [field]: String(event.detail.value ?? '') });
  },

  clearLineField(event: WechatMiniprogram.TouchEvent): void {
    if (this.data.busy || !this.data.lineEditSheet) return;
    const field = dataText(event, 'field');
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
    const unit = dataText(event, 'unit').trim();
    if (!unit || !this.data.lineEditSheet || this.data.busy) return;
    this.updateLineEditValues({ unit });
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
    const lineId = sheet && sheet.lineId || this.data.editingLineId;
    if (!draft || !lineId || this.locked()) return;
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
    return this.run(async alive => {
      const customers = draft.customers.map(customer => ({ ...customer, items: customer.items.map(item =>
        item.id === lineId ? { ...item, quantity, unit, specification } : item) }));
      try {
        await this.putRequest(`/drafts/${draft.id}`, { revision: draft.revision, customers });
        if (sheet && sheet.review && !unitOrSpecChanged && quantity === sheet.originalQuantity) {
          this.storeReviews([...this.reviews, sheet.review]);
        }
        await this.reload();
        if (!alive()) return;
        if (this.data.orderSheetOpen && this.data.priceDrawerRows.some(row => row.lineId === lineId)) {
          const cleaned = this.data.priceDrawerRows.map(row => row.lineId === lineId && !row.recheck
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
        if (!alive()) return;
        this.setLineEditError(errorMessage(error));
      }
    });
  },

  sheetPatch(tab: 'all' | 'pending', rows: PriceDrawerRow[], keepDirty: boolean,
    focusId = '', customerId = '', priceFocus = ''): Record<string, unknown> {
    return {
      flow: this.draft && this.data.draftSummary && tab === 'pending'
        ? nextFocus(this.draft, this.data.draftSummary.queue, this.data.flow) : this.data.flow,
      orderSheetTab: tab, orderSheetStep: 'list', sheetPreview: null, priceDrawerOpen: tab === 'pending',
      priceDrawerRows: rows, priceDrawerDirty: keepDirty, priceDrawerError: '',
      priceDrawerFilledCount: this.countFilledDrawerRows(rows),
      priceDrawerFocusId: priceFocus, swipedLineId: '',
      editingLineId: '', lineEdit: { quantity: '', unit: '', specification: '' }, lineEditError: '',
      orderSheetFocusId: focusId, activeJumpCustomerId: customerId, ...this.quickPriceResetPatch(),
    };
  },

  openOrderSheet(event?: WechatMiniprogram.TouchEvent, pricesOnly = false): Promise<void> | undefined {
    if (!this.draft || this.data.confirmed || this.locked()) return;
    const data = event?.currentTarget?.dataset || {};
    const queue = this.pendingQueue();
    const primary = data.action && queue ? queue.primary : null;
    if (data.action && (!queue || !primary || data.action !== primary.action || data.draftId !== this.draft.id ||
      data.revision !== this.draft.revision || queue.revision !== data.revision || queue.draftId !== data.draftId)) return;
    const tab = primary ? primary.tab : pricesOnly || data.tab === 'pending' ? 'pending' : 'all';
    const lineId = String(data.line || '');
    const keepDirty = Boolean(this.data.orderSheetOpen && this.data.priceDrawerDirty);
    const rows = this.data.orderSheetOpen ? this.data.priceDrawerRows : this.buildPriceRows();
    if (pricesOnly && !rows.length) {
      this.closeOrderSheet();
      this.notify('当前没有待填价货品');
      return;
    }
    const index = tab === 'pending' && lineId && !queue?.blockerCount ? rows.findIndex(r => r.lineId === lineId) : -1;
    const focusId = index < 0 ? '' : 'pf-' + lineId;
    this.resetDrawerVoice();
    this.lineTouch = null;
    if (this.data.orderSheetOpen) {
      this.applySheetReentry(tab, rows, keepDirty);
      if (focusId) this.setData({ priceDrawerFocusId: focusId });
      else if (tab === 'pending') this.scrollOrderSheetTop();
    } else {
      this.resetUndoDelete();
      this.overlays().openOrderSheet({ ...this.sheetPatch(tab, rows, keepDirty, '', '', focusId), error: '' });
    }
    if (primary && primary.stage > 1) return this.enterPrices();
    if (index >= 0 && this.data.flow && this.data.flow.phase === 'prices') this.activatePrice(index);
  },

  openPriceDrawer(event?: WechatMiniprogram.TouchEvent): void {
    this.openOrderSheet(event, true);
  },

  applySheetReentry(tab: 'all' | 'pending', rows: PriceDrawerRow[], keepDirty: boolean,
    focusId = '', customerId = ''): void {
    this.overlays().switchOrderSheetTab(this.sheetPatch(tab, rows, keepDirty, focusId, customerId));
  },

  openBookAt(tab: 'all' | 'pending', customerId: string, focusId: string): void {
    const keepDirty = Boolean(this.data.orderSheetOpen && this.data.priceDrawerDirty);
    const rows = this.data.orderSheetOpen ? this.data.priceDrawerRows : this.buildPriceRows();
    this.resetDrawerVoice();
    this.lineTouch = null;
    if (this.data.orderSheetOpen) {
      this.applySheetReentry(tab, rows, keepDirty, focusId, customerId);
      return;
    }
    this.openOrderSheet({ currentTarget: { dataset: { tab } } } as unknown as WechatMiniprogram.TouchEvent);
    this.setData({ orderSheetFocusId: focusId, activeJumpCustomerId: customerId });
  },

  locatePendingLine(event: WechatMiniprogram.TouchEvent): void {
    const lineId = dataText(event, 'line');
    const found = lineId ? this.findDraftLine(lineId) : null;
    if (!found || this.data.confirmed || this.locked()) return;
    this.openBookAt('all', found.customer.id, `dl-${lineId}`);
  },

  focusPendingTab(): void {
    if (!this.data.orderSheetOpen) return;
    const { priceDrawerDirty: keepDirty, priceDrawerRows: rows } = this.data;
    this.lineTouch = null;
    if (this.data.orderSheetTab !== 'pending' || this.data.orderSheetStep !== 'list') {
      this.applySheetReentry('pending', rows, keepDirty);
    }
    this.scrollOrderSheetTop();
  },

  onOrderSheetMaskTap(): void {
    if (this.data.busy) return;
    this.requestCloseOrderSheet();
  },

  jumpToSheetCustomer(event: WechatMiniprogram.TouchEvent): void {
    const customerId = dataText(event, 'customer');
    if (!customerId) return;
    const focus = `sc-${customerId}`;
    const repeat = this.data.orderSheetFocusId === focus;
    this.setData({ orderSheetFocusId: repeat ? '' : focus, activeJumpCustomerId: customerId });
    if (repeat) this.setData({ orderSheetFocusId: focus });
  },

  confirmDiscardPrices(onConfirm: () => void, onCancel: () => void = () => {}): void {
    if (!this.data.priceDrawerDirty) {
      onConfirm();
      return;
    }
    if (typeof wx.showModal !== 'function') {
      onCancel();
      return;
    }
    const generation = this.generation;
    try {
      wx.showModal({
        title: '放弃未保存单价',
        content: '刚填的单价还没保存，直接关闭会丢失，确定放弃吗？',
        confirmText: '放弃修改',
        success: ({ confirm }) => { if (confirm && this.owns(generation)) onConfirm(); else onCancel(); },
        fail: () => onCancel(),
      });
    } catch { onCancel(); }
  },

  requestCloseOrderSheet(): void {
    if (this.data.busy) return;
    this.confirmDiscardPrices(() => this.closeOrderSheet());
  },

  closeOrderSheet(): void {
    const recheck = this.data.priceDrawerRows.some(row => row.recheck);
    this.resetDrawerVoice();
    this.resetUndoDelete();
    this.lineTouch = null;
    const commonPatch = {
      priceDrawerOpen: false, priceDrawerDirty: false, priceDrawerError: '', priceDrawerFocusId: '',
      priceDrawerFilledCount: 0,
      swipedLineId: '', editingLineId: '', lineEdit: { quantity: '', unit: '', specification: '' },
      lineEditError: '', orderSheetFocusId: '', activeJumpCustomerId: '',
      ...this.quickPriceResetPatch(),
    };
    this.overlays().closeOrderSheet(commonPatch, { ...commonPatch, priceDrawerRows: [] });
    if (recheck) this.render();
  },

  closePriceDrawer(): void {
    this.closeOrderSheet();
  },

  continueWithAgent(): void {
    if (this.data.busy) return;
    this.confirmDiscardPrices(() => {
      this.closeOrderSheet();
      if (this.data.confirmed) return;
      this.setData({ focusInput: !this.data.busy, voiceCorrectionHint: '' });
    });
  },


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
    if (!draft || this.data.confirmed || this.locked() || !this.canClearTripNow()) return;
    const summary = this.data.draftSummary;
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
      success: ({ confirm }) => { if (confirm && this.draft === draft) void this.clearCurrentTrip(); },
      fail: () => {},
    });
  },

  clearCurrentTrip(): Promise<void> | undefined {
    const draft = this.draft;
    if (!draft || this.data.confirmed || this.locked()) return;
    const summary = this.data.draftSummary;
    const hasServerRecord = Boolean(summary?.hasLines || this.turns.length);
    const hadServerMaterials = hasServerRecord || this.data.attachments.length > 0 || this.data.readyImages.length > 0 ||
      this.data.uploadRows.some(row => !row.local) ||
      (summary ? summary.unnamedCustomers : []).some(customer => customer.materialIds.length > 0);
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
      try { forgetStaged(staged); } catch { /* 本地清理失败不阻止清除服务端草稿。 */ }
    }
    this.clearTempNotice();
    this.closeOrderSheet();
    this.resetPictures();
    this.setData({ text: '', attachments: [], uploadQueue: [], readyImages: [], uploadRows: [],
      materialThumbs: {}, pendingMaterial: '', uploadLabel: '', voiceCorrectionHint: '', error: '', notice: '',
      canClearTrip: false, focusInput: false, voicePhase: '', voiceRetry: false,
      expandedQuestions: {}, expandedChangeTurns: {}, missingPictures: {}, reportReceipt: null, activePreview: false, undoTurnId: '', expandedReceiptTurns: {} });
    if (!hasServerRecord && !hadServerMaterials) {
      this.render();
      this.notify('已清除本趟记录');
      return;
    }
    return this.run(async alive => {
      try {
        await this.request(`/drafts/${draft.id}/clear`, { revision: draft.revision });
        await this.reload(true);
        if (!alive()) return;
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
    const lineId = dataText(event, 'line');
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
    if (Math.abs(dx) < 28 || Math.abs(dx) <= Math.abs(dy)) return;
    const swipedLineId = dx <= -28 ? start.lineId : '';
    if (this.data.swipedLineId !== swipedLineId) this.setData({ swipedLineId });
  },

  onLineTouchEnd() {
    this.lineTouch = null;
  },

  deleteDraftLine(event: WechatMiniprogram.TouchEvent): Promise<void> | undefined {
    const lineId = dataText(event, 'line');
    const customerId = dataText(event, 'customer');
    const draft = this.draft;
    if (!lineId || !draft || this.locked()) return;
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
    const lineConflicts = (customer.pendingConflicts || [])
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
    return this.run(async alive => {
      let saved: DraftResponse;
      try {
        saved = await this.putRequest<DraftResponse>(`/drafts/${draft.id}`, { revision: draft.revision, customers });
      } catch (error) {
        if (!alive()) return;
        this.deletedLine = null;
        await this.reloadAfterConflict(error, draftConflicts);
        throw error;
      }
      if (saved && saved.draft) this.draft = saved.draft;
      this.setData({ swipedLineId: '',
        undoDeleteBar: { text: `已删除「${lineNameOnly(line)}」`, lineId } });
      this.armUndoDelete();
      this.render();
      try {
        await this.reload();
        if (!alive()) return;
        this.syncPriceDrawerRows(syncOptions);
      } catch (error) {
        if (!alive()) return;
        if (saved && saved.draft) this.syncPriceDrawerRows(syncOptions);
        throw error;
      }
    });
  },

  armUndoDelete(ms = UNDO_DELETE_MS) {
    if (ms <= 0) return this.resetUndoDelete();
    this.undoUntil = Date.now() + ms;
    this.timers().set('undoDelete', () => this.resetUndoDelete(), ms);
  },

  undoDeleteLine(): Promise<void> | undefined {
    const snapshot = this.deletedLine;
    const draft = this.draft;
    if (!snapshot || !draft || this.locked()) return;
    this.timers().clear('undoDelete');
    this.setData({ swipedLineId: '' });
    const isPlaceholder = (item: ItemInput) => !item.product.trim() && !item.brand.trim() &&
      !item.specification.trim() && !item.quantity.trim() && !(item.price ?? '').trim();
    const autoPriced = snapshot.line.priceSource === 'catalog' || snapshot.line.priceSource === 'customer_price'
      || (snapshot.line.priceSource === 'customer_history' && Boolean(snapshot.line.catalogVariantId));
    const restoredLine = autoPriced ? { ...snapshot.line, price: null, priceSource: null } : { ...snapshot.line };
    return this.run(async alive => {
      try {
        let customers = draft.customers.map(entry => {
          if (entry.id !== snapshot.draftCustomerId) return entry;
          const at = Math.min(snapshot.lineIndex, entry.items.length);
          const pendingConflicts = mergePendingConflicts(entry.pendingConflicts, snapshot.pendingConflicts);
          return { ...entry, items: [...entry.items.slice(0, at), { ...restoredLine }, ...entry.items.slice(at)],
            ...(pendingConflicts?.length ? { pendingConflicts } : {}) };
        });
        if (!customers.some(entry => entry.id === snapshot.draftCustomerId)) {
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
        if (this.data.sheetPreview) this.backToSheetList();
        this.setData({ undoDeleteBar: null });
        await this.reload();
        if (!alive()) return;
        this.notify('已撤销删除');
      } catch (error) {
        if (!alive()) return;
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
    this.patchDrawerRow(dataText(event, 'line') || this.data.activePriceLineId, 'price', String(event.detail.value ?? ''));
  },

  retirePreview() {
    if (this.data.sheetPreview) this.backToSheetList();
    const i = this.data.turns.findIndex(t => t.preview?.active);
    if (i < 0) return;
    this.retiredPreviewId = this.data.turns[i].preview!.id;
    const hint = '请重新预览后确认出单';
    this.setData({ activePreview: false, [`turns[${i}].preview`]: null,
      [`turns[${i}].summaryText`]: hint, [`turns[${i}].reply`]: hint });
  },

  patchDrawerRow(lineId: string, key: 'price' | 'inputUnit' | 'inputQuantity' | 'inputSpecification', value: string, focus = false) {
    if (this.priceDrawerBlocked()) return;
    const rows = this.data.priceDrawerRows.slice();
    const index = rows.findIndex(row => row.lineId === lineId);
    if (index < 0) return;
    const row = rows[index];
    if (key === 'price' && row.recheck) return;
    const reset = (key === 'inputUnit' || key === 'inputSpecification') && value.trim() !== row[key].trim();
    const changes: Partial<PriceDrawerRow> = { [key]: value };
    if (reset) {
      const edited = { ...row, ...changes };
      const changed = edited.inputUnit.trim() !== row.originalUnit.trim() ||
        edited.inputSpecification.trim() !== row.originalSpecification.trim();
      const info = this.data.draftSummary;
      const item = info && info.queue.prices.find(p => p.lineId === lineId && p.draftCustomerId === row.draftCustomerId);
      changes.recheck = changed ? row.recheck || (item && item.reviews) || [] : null;
      changes.price = '';
      changes.rememberRegular = false;
      this.priceChoices.set(row.identity, false);
      changes.refButtons = [];
    }
    rows[index] = { ...row, ...changes };
    const dirty = Boolean(this.priceDrawerCustomers(rows));
    if (dirty) this.retirePreview();
    if (this.data.drawerVoicePhase) this.resetDrawerVoice();
    const active = rows.findIndex(entry => entry.lineId === this.data.activePriceLineId);
    const patch: Record<string, unknown> = { priceDrawerFocusId: '', priceDrawerError: '', priceDrawerDirty: dirty,
      priceDrawerFilledCount: this.countFilledDrawerRows(rows) };
    for (const [name, field] of Object.entries(changes)) patch[`priceDrawerRows[${index}].${name}`] = field;
    if (focus) patch.quickPriceFocus = true;
    if (index === active) {
      patch.activePriceRow = rows[index];
      patch.activePriceInput = rows[index].price;
      if (reset) patch.quickPriceFocus = false;
    }
    const reviewChanged = reset && !!row.recheck !== !!changes.recheck && (row.recheck || changes.recheck || []).length;
    this.setData(patch);
    if (reviewChanged) {
      this.render();
      if (!changes.recheck) this.syncPriceDrawerRows();
    }
  },

  toggleQuickPriceRemember() {
    if (this.priceDrawerBlocked()) return;
    const row = this.data.activePriceRow;
    if (!row || row.recheck || (!row.partyId && row.customerName === '未命名客户')) return;
    const index = this.data.priceDrawerRows.findIndex(entry => entry.lineId === row.lineId);
    if (index < 0) return;
    const rememberRegular = !row.rememberRegular;
    this.priceChoices.set(row.identity, rememberRegular);
    this.setData({ [`priceDrawerRows[${index}].rememberRegular`]: rememberRegular,
      'activePriceRow.rememberRegular': rememberRegular });
  },

  applyRefPrice(event: WechatMiniprogram.TouchEvent) {
    if (this.data.swipedLineId) {
      this.collapseSwipe();
      return;
    }
    const value = dataText(event, 'value'), line = dataText(event, 'line');
    const row = this.data.priceDrawerRows.find(r => r.lineId === line);
    if (row && row.refButtons.some(b => b.value === value)) this.patchDrawerRow(line, 'price', value);
  },

  toggleDrawerSpec(event: WechatMiniprogram.TouchEvent) {
    if (this.data.swipedLineId) {
      this.collapseSwipe();
      return;
    }
    if (this.priceDrawerBlocked()) return;
    const lineId = dataText(event, 'line');
    const index = this.data.priceDrawerRows.findIndex(row => row.lineId === lineId);
    if (index < 0) return;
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
    const lineId = dataText(event, 'line');
    const field = dataText(event, 'field');
    if (field !== 'quantity' && field !== 'unit' && field !== 'specification') return;
    this.setPriceDrawerFieldValue(lineId, field, String(event.detail.value ?? ''));
  },

  clearPriceDrawerField(event: WechatMiniprogram.TouchEvent): void {
    if (this.data.busy) return;
    const lineId = dataText(event, 'line');
    const field = dataText(event, 'field');
    if (field !== 'quantity' && field !== 'unit' && field !== 'specification') return;
    this.setPriceDrawerFieldValue(lineId, field, '');
  },

  setPriceDrawerFieldValue(lineId: string, field: 'quantity' | 'unit' | 'specification', value: string): void {
    const key = field === 'quantity' ? 'inputQuantity' : field === 'unit' ? 'inputUnit' : 'inputSpecification';
    this.patchDrawerRow(lineId, key, value);
  },

  toggleRowVoicePrice(event: WechatMiniprogram.TouchEvent) {
    const lineId = dataText(event, 'line');
    if (!lineId || !this.draft) return;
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
    if (!this.draft) return;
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

  canRecordPrice(lineId = '') {
    const d = this.data;
    return d.orderSheetOpen && d.orderSheetTab === 'pending' && d.orderSheetStep === 'list' &&
      d.flow && d.flow.phase === 'prices' && d.priceDrawerRows.some(r => !r.recheck && (!lineId || r.lineId === lineId));
  },

  async recordDrawerVoice(target: 'row' | 'batch', lineId = '') {
    const draft = this.draft;
    if (!draft || this.data.drawerVoicePhase || !this.canRecordPrice(lineId) || this.priceDrawerBlocked()) return;
    this.resetDrawerVoice();
    const runId = ++this.drawerVoiceRunId;
    const generation = this.generation;
    const token = agentSession.token;
    const turn = () => this.turns.length && this.turns[this.turns.length - 1].id;
    const origin = turn();
    const rows = this.data.priceDrawerRows.map(r => r.identity);
    const current = () => runId === this.drawerVoiceRunId && generation === this.generation &&
      token === agentSession.token && this.draft && draft.id === this.draft.id && draft.revision === this.draft.revision &&
      origin === turn() && this.canRecordPrice(lineId) && rows.length === this.data.priceDrawerRows.length &&
      rows.every((id, i) => id === this.data.priceDrawerRows[i].identity);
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
      if (result.draftId !== draft.id || result.revision !== draft.revision) {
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
      if (runId === this.drawerVoiceRunId) {
        this.drawerVoiceCapture = null;
        this.setData({ drawerVoiceTarget: '', drawerVoiceLineId: '', drawerVoicePhase: '' });
      }
    }
  },

  applyDrawerSpokenPrices(target: 'row' | 'batch', lineId: string, text: string) {
    if (!this.canRecordPrice(lineId) || this.priceDrawerBlocked()) {
      this.notify('本趟订单有变动，请核对后再填价');
      return;
    }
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
    const rows = this.data.priceDrawerRows;
    const fills = parseBatchSpokenPrices(spoken, rows)
      .filter(fill => !rows.some(row => row.recheck && row.lineId === fill.lineId));
    if (!fills.length || !this.fillDrawerPrices(fills)) {
      this.notify(`没听清单价${spoken ? `：${spoken}` : ''}，可点单行麦克风直报数字`);
      return;
    }
    this.notify(`已填入 ${fills.length} 样单价，核对后点「保存价格」`);
  },

  fillDrawerPrices(fills: { lineId: string; price: string }[]): boolean {
    if (!this.canRecordPrice() || this.priceDrawerBlocked()) return false;
    const values = new Map(fills.map(fill => [fill.lineId, fill.price]));
    const priceFlash: Record<string, boolean> = { ...this.data.priceFlash };
    let filled = 0;
    const priceDrawerRows = this.data.priceDrawerRows.map(row => {
      const price = values.get(row.lineId);
      if (price === undefined || row.recheck) return row;
      filled += 1;
      priceFlash[row.lineId] = true;
      return { ...row, price };
    });
    if (!filled) return false;
    this.retirePreview();
    const activeIndex = priceDrawerRows.findIndex(row => row.lineId === this.data.activePriceLineId);
    const activePatch = activeIndex >= 0
      ? { activePriceRow: priceDrawerRows[activeIndex], activePriceIndex: activeIndex,
        activePriceInput: priceDrawerRows[activeIndex].price }
      : {};
    const priceDrawerDirty = Boolean(this.priceDrawerCustomers(priceDrawerRows));
    this.setData({ priceDrawerFocusId: '', priceDrawerRows, priceFlash, priceDrawerDirty,
      priceDrawerFilledCount: this.countFilledDrawerRows(priceDrawerRows),
      ...activePatch });
    this.timers().set('drawerHighlight', () => {
      if (Object.keys(this.data.priceFlash).length) this.setData({ priceFlash: {} });
    }, DRAWER_HIGHLIGHT_MS);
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
    const byLine = new Map((rows || this.data.priceDrawerRows).map(row => [row.lineId, row]));
    let changed = false;
    const customers = draft.customers.map(customer => ({ ...customer, items: customer.items.map(item => {
      const row = byLine.get(item.id);
      if (!row) return item;
      const priceEdited = row.price.trim() !== '';
      const qtyEdited = row.inputQuantity.trim() !== row.originalQuantity.trim();
      const unitEdited = row.inputUnit.trim() !== row.originalUnit.trim();
      const specEdited = row.inputSpecification.trim() !== row.originalSpecification.trim();
      const price = unitEdited || specEdited ? null : priceEdited ? row.price.trim() : nullablePrice(item.price);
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
    if (!draft || this.priceDrawerBlocked() || this.data.drawerVoicePhase) return;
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
    const rememberRows = this.data.priceDrawerRows.filter(row => !row.recheck && row.rememberRegular
      && (Boolean(row.partyId) || row.customerName !== '未命名客户')
      && row.inputUnit.trim() && nullablePrice(row.price) !== null && validTextPrice(row.price.trim())
      && (row.catalogVariantId || row.product.trim()));
    this.setData({ priceDrawerError: '' });
    return this.run(async alive => {
      this.retirePreview();
      this.pendingPriceSync = true;
      let written = false;
      try {
        await this.putRequest(`/drafts/${draft.id}`, { revision: draft.revision, customers });
        written = true;
        await this.reload();
        if (!alive()) return;
        this.timers().clear('drawerHighlight');
        const nextRows = this.buildPriceRows();
        this.setData({ priceDrawerRows: nextRows, priceDrawerDirty: false, priceDrawerError: '',
          priceDrawerFilledCount: this.countFilledDrawerRows(nextRows),
          priceDrawerFocusId: '', priceFlash: {}, ...this.quickPriceResetPatch() });
        let remembered = 0;
        let failed = 0;
        const resolvedParties = new Map<string, string>();
        const failedCustomers = new Set<string>();
        const ensurePartyId = async (row: PriceDrawerRow): Promise<string | null> => {
          const currentDraft = this.draft;
          const currentCustomer = currentDraft && currentDraft.customers.find(entry => entry.id === row.draftCustomerId);
          if (!currentCustomer || !currentDraft || currentDraft.id !== draft.id || failedCustomers.has(row.draftCustomerId)) return null;
          const expected = row.partyId || resolvedParties.get(row.draftCustomerId);
          if (expected) return currentCustomer.partyId === expected ? expected : null;
          if (currentCustomer.partyId || currentCustomer.customer.trim() !== row.customerName) return null;
          const token = agentSession.token;
          if (!token) return null;
          const customerId = await resolveOrCreatePartyId(
            this.directory(),
            row.customerName,
            token,
          );
          if (!alive()) return null;
          await this.request<ChoiceResult>('/agent/customer-choice', {
            draftId: currentDraft.id, revision: currentDraft.revision, draftCustomerId: row.draftCustomerId,
            choice: 'existing', customerId, remember: false,
          });
          await this.reload();
          if (!alive() || !this.draft || !this.draft.customers.some(c => c.id === row.draftCustomerId && c.partyId === customerId)) return null;
          resolvedParties.set(row.draftCustomerId, customerId);
          return customerId;
        };
        let ambiguousMessage = '';
        for (const row of rememberRows) {
          let partyId: string | null = null;
          try {
            partyId = await ensurePartyId(row);
            if (!alive()) return;
          } catch (error) {
            if (!alive()) return;
            if (isSessionError(error)) throw error;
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
            if (!alive()) return;
            remembered += 1;
          } catch (error) {
            if (!alive()) return;
            if (isSessionError(error)) throw error;
            failed += 1;
          }
        }
        if (failed > 0) {
          this.setData({ priceDrawerError: ambiguousMessage
            ? `单价已保存到本单，但有 ${failed} 项客户价格未记住：${ambiguousMessage}`
            : `单价已保存到本单，但有 ${failed} 项客户价格记住失败` });
          this.notify(`客户价格有 ${failed} 项没记住`);
        } else if (remembered > 0) {
          this.notify(`已保存并记住 ${remembered} 项客户价格`, 'success');
        } else this.notify('已保存修改', 'success');
      } catch (error) {
        if (!alive()) return;
        if (written || !(error instanceof WorkspaceError) || error.status >= 500) this.setData({ refreshFailed: true });
        else this.pendingPriceSync = false;
        if (error instanceof WorkspaceError && error.code === 'draft_confirmed') {
          this.closeOrderSheet();
          await this.reloadAfterConflict(error, draftConflicts);
          return;
        }
        if (error instanceof WorkspaceError && error.code === 'draft_changed') {
          await this.reloadAfterConflict(error, draftConflicts);
          if (!alive()) return;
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
    if (!draft || !id || !action || this.data.confirmed || this.locked()) return;
    const card = this.data.draftSummary?.pendingConflicts.find(c => c.id === id);
    if (!card || action === 'add' && !card.canAdd || action === 'replace' && !card.canReplace) return;
    return this.run(async alive => {
      try {
        await this.request<DraftResponse>(`/drafts/${draft.id}/conflicts/${id}/resolve`, {
          revision: draft.revision, action,
        });
        if (card.resolved.length) this.storeReviews([...this.reviews, ...card.resolved]);
        await this.reload();
        if (!alive()) return;
        this.setData({ priceDrawerError: '', error: '' });
        this.notify(action === 'keep' ? '已保留原明细' : '已更新数量');
      } catch (error) {
        if (!alive()) return;
        if (isSessionError(error)) throw error;
        await this.reloadAfterConflict(error, [...draftConflicts, 'conflict_not_found']);
        this.setData({ priceDrawerError: errorMessage(error), error: errorMessage(error) });
      }
    });
  },

  blockPreview(): boolean {
    if (this.data.drawerVoicePhase || this.data.voicePhase || this.data.priceDrawerDirty ||
      this.data.priceEditSheet || this.pendingPriceSync) return true;
    if (!this.priceDrawerBlocked() && !(this.data.orderSheetOpen && this.data.priceDrawerRows.some(row => row.recheck))) return false;
    if (!this.locked() && !this.data.confirmed) {
      if (this.data.orderSheetOpen) this.focusPendingTab();
      else this.openBookAt('pending', '', '');
    }
    return true;
  },

  previewInSheet(): Promise<void> | undefined {
    const draft = this.draft;
    if (!draft || this.data.confirmed || this.locked() || this.data.drawerVoicePhase) return;
    const queue = this.pendingQueue();
    if (!queue || queue.draftId !== draft.id || queue.revision !== draft.revision) {
      this.setData({ priceDrawerError: '本趟订单有变动，请核对后再预览' });
      return;
    }
    if (this.priceDrawerCustomers()) {
      const invalid = this.validatePriceDrawer(this.data.priceDrawerRows);
      this.focusPendingTab();
      this.setData({ priceDrawerError: invalid ? `${invalid}；请先点「保存价格」后再预览` : '请先点「保存价格」后再预览' });
      return;
    }
    const pendingConflicts = queue.conflicts;
    if (pendingConflicts.length > 0) {
      this.focusPendingTab();
      this.setData({ priceDrawerError: `还有 ${pendingConflicts.length} 处图片数量冲突未确认，请先在待处理中处理` });
      return;
    }
    const unnamed = this.data.draftSummary!.unnamedCustomers;
    if (unnamed.length > 0) {
      const first = unnamed[0];
      const customer = draft.customers.find(entry => entry.id === first.id);
      this.focusPendingTab();
      this.setData({ priceDrawerError: '' });
      this.showCustomerSheet({ id: first.id, label: '未命名客户',
        value: this.data.inlineCustomerDrafts[first.id] ?? customer?.customer ?? '',
        materialIds: first.materialIds, itemsSummary: first.itemsSummary,
        sourceTextExcerpt: first.sourceTextExcerpt });
      this.notify('先填上店名就能出单');
      return;
    }
    if (this.data.choices.length > 0) {
      this.focusPendingTab();
      this.setData({ priceDrawerError:
        `请先在待处理确认「${this.data.choices[0].spoken}」是已有客户还是新建客户` });
      return;
    }
    if (queue.blockerCount > 0) {
      this.focusPendingTab();
      this.setData({ priceDrawerError:
        `还有 ${queue.blockerCount} 项待处理（${queue.blockerText}），请先在待处理中处理` });
      return;
    }
    return this.run(async alive => {
      try {
        const { preview } = await this.request<TripPreviewResponse>('/trips/preview',
          { draftId: draft.id, revision: draft.revision });
        const view = tripView(preview);
        const totals = previewTotals(view.customers, preview.totalCents);
        this.setData({ orderSheetStep: 'preview', priceDrawerError: '',
          sheetPreview: { ...view, ...totals, id: preview.previewId } });
      } catch (error) {
        if (!alive()) return;
        if (error instanceof WorkspaceError && error.status === 401) throw error;
        if (error instanceof WorkspaceError && draftConflicts.includes(error.code)) {
          await this.reloadAfterConflict(error, draftConflicts);
          if (!alive()) return;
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
    const generation = this.generation;
    const done = await this.adopt(this.adoptableLines());
    if (!this.owns(generation)) return;
    if (done) await this.previewInSheet();
  },

  confirmSheetPreview(): Promise<void> | undefined {
    const preview = this.data.sheetPreview;
    if (!this.data.orderSheetOpen || !preview || this.blockPreview()) return;
    this.card('confirm');
    return this.run(async alive => {
      try {
        await this.request('/trips/confirm', { previewId: preview.id });
        this.closeOrderSheet();
        await this.reload();
        if (!alive()) return;
        this.clearTempNotice();
        this.notify('已出单，取货单与送货单已生成');
      } catch (error) {
        if (!alive()) return;
        if (error instanceof WorkspaceError && error.status === 401) throw error;
        if (error instanceof WorkspaceError && draftConflicts.includes(error.code)) {
          await this.reloadAfterConflict(error, draftConflicts);
          if (!alive()) return;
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
    const lineId = dataText(event, 'line');
    const variantId = dataText(event, 'variant');
    if (!variantId) return;
    return this.catalogChoice(lineId, { choice: 'variant', variantId });
  },

  keepExternalCatalog(event: WechatMiniprogram.TouchEvent): Promise<void> | undefined {
    return this.catalogChoice(dataText(event, 'line'), { choice: 'external' });
  },

  catalogChoice(lineId: string, selection: { choice: 'variant'; variantId: string } | { choice: 'external' }):
  Promise<void> | undefined {
    const draft = this.draft;
    const choice = this.data.catalogChoices.find(item => item.lineId === lineId);
    if (!draft || !choice || this.locked()) return;
    this.clearTempNotice();
    return this.run(async alive => {
      try {
        const result = await this.request<CatalogChoiceResult>('/agent/catalog-choice',
          { draftId: draft.id, revision: draft.revision, draftCustomerId: choice.draftCustomerId, lineId, ...selection });
        await this.reload();
        if (!alive()) return;
        const updates = priceUpdates(result.priceUpdates);
        if (updates.length) this.setTempNotice(`已选定规格：${updates.join('；')}`);
        else if (typeof wx.showToast === 'function') wx.showToast({
          title: selection.choice === 'external' ? '已按库外新货保留' : '已选定规格', icon: 'success' });
      } catch (error) {
        await this.reloadAfterConflict(error, catalogConflicts);
        if (!alive()) return;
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
    const generation = this.generation;
    const done = await this.adopt(this.adoptableLines());
    if (!this.owns(generation)) return;
    if (done) await this.previewShortcut();
  },

  async adopt(lines: PriceAdoptLine[]): Promise<boolean> {
    const draft = this.draft;
    if (!draft || this.locked() || !lines.length) return false;
    let done = false;
    await this.run(async alive => {
      try {
        await this.request('/agent/price-adopt', { draftId: draft.id, revision: draft.revision, lines });
        this.retirePreview();
        this.pendingPriceSync = true;
        try { await this.reload(); }
        catch (error) { if (alive()) this.setData({ refreshFailed: true }); throw error; }
        if (!alive()) return;
        this.notify('已填入单价', 'success');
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
    if (!turn || this.locked() || this.turns[this.turns.length - 1] !== turn) return;
    const { canRetry, textOnly } = retryState(turn);
    if (!canRetry) return;
    const generation = this.generation;
    const apply = () => {
      if (!this.owns(generation) || this.locked() || this.turns[this.turns.length - 1] !== turn) return;
      this.card('retry');
      this.voiceMeta = null;
      this.setData({ text: turn.text, focusInput: true, voiceCorrectionHint: '',
        // 已合并的图片不能随失败文字整批重发，漏图走独立入口。
        attachments: textOnly ? [] : turn.materialIds.map((id, index) => ({ id, name: `图片 ${index + 1}`,
          thumbPath: this.data.materialThumbs[id] })) });
      this.loadThumbs();
    };
    if (this.data.text.trim() || this.data.attachments.length || this.data.uploadQueue.length) {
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

  undo(event: WechatMiniprogram.TouchEvent): Promise<void> | undefined {
    const id = dataText(event, 'id');
    const draft = this.draft;
    const turn = this.data.turns.find(item => item.id === id);
    if (!id || !turn?.canUndo || !draft || !agentSession.token ||
      this.data.confirmed || this.locked() || this.undoConfirming) return;
    if (typeof wx.showModal !== 'function') return this.performUndo(id);
    const seq = ++this.undoConfirmSeq;
    this.undoConfirming = true;
    const generation = this.generation;
    const token = agentSession.token;
    const draftId = draft.id;
    const revision = draft.revision;
    const count = turn.changes.length;
    const onOpenFailed = () => {
      const current = seq === this.undoConfirmSeq;
      if (current) this.undoConfirming = false;
      if (!current || generation !== this.generation || token !== agentSession.token) return;
      this.setData({ error: '确认框打开失败，请重试。' });
    };
    try {
      wx.showModal({
        title: '撤回这一步',
        content: count > 0
          ? `撤回后本趟订单将退回这一步之前（取消本轮 ${count} 条改动），无法恢复，确定撤回吗？`
          : '撤回后本趟订单将退回这一步之前，无法恢复，确定撤回吗？',
        confirmText: '确认撤回',
        cancelText: '取消',
        confirmColor: '#C81E1E',
        success: ({ confirm }) => {
          const current = seq === this.undoConfirmSeq;
          if (current) this.undoConfirming = false;
          if (!confirm || !current || generation !== this.generation || token !== agentSession.token) return;
          if (this.data.confirmed || this.locked() ||
            this.draft?.id !== draftId || this.draft.revision !== revision ||
            !this.data.turns.some(item => item.id === id && item.canUndo)) {
            this.notify('本趟订单已更新，请重新核对');
            return;
          }
          void this.performUndo(id);
        },
        fail: onOpenFailed,
      });
    } catch {
      onOpenFailed();
    }
    return;
  },

  performUndo(id: string): Promise<void> | undefined {
    if (!id || !this.draft || !agentSession.token || this.data.confirmed || this.locked() ||
      !this.data.turns.some(item => item.id === id && item.canUndo)) return;
    this.card('undo');
    return this.run(async alive => {
      const generation = this.generation;
      const token = agentSession.token;
      let succeeded = false;
      try {
        await this.request(`/agent/turns/${id}/undo`, {});
        succeeded = true;
      } finally {
        if (alive()) await this.reload();
      }
      if (succeeded && generation === this.generation && token === agentSession.token) {
        this.notify('已撤回这一步');
      }
    });
  },

  confirm(event: WechatMiniprogram.TouchEvent) {
    const previewId = dataText(event, 'id');
    const turn = this.data.turns.find(turn => turn.preview?.id === previewId && turn.preview.active);
    if (this.blockPreview() || !turn) return;
    this.card('confirm');
    return this.run(async alive => {
      try {
        await this.request('/trips/confirm', { previewId });
        await this.reload();
        if (!alive()) return;
        this.clearTempNotice();
      } catch (error) {
        if (error instanceof WorkspaceError && draftConflicts.includes(error.code)) {
          await this.reload();
          if (!alive()) return;
          if (!this.data.confirmed) this.setData({ text: this.data.text || previewCommand });
        }
        throw error;
      }
    });
  },

  continueEditing(event: WechatMiniprogram.TouchEvent) {
    const draft = this.draft;
    if (!draft || this.locked() || !this.data.turns.some(turn => turn.id === event.currentTarget.dataset.turn && turn.preview?.active)) return;
    return this.run(async alive => {
      await this.request('/agent/card-actions', { action: 'edit', draftId: draft.id, revision: draft.revision,
        turnId: event.currentTarget.dataset.turn });
      await this.reload();
      if (!alive()) return;
    });
  },

  showPickingList() {
    this.card('picking');
    wx.switchTab({ url: '/pages/trip-picking/index' });
  },

  nextTrip(): Promise<void> | undefined {
    const draft = this.draft;
    if (!draft || !this.data.confirmed || !agentSession.token || this.locked()) return;
    const unfinished = this.data.deliverySummary ? this.data.deliverySummary.unfinished : [];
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
    return this.run(async alive => {
      try {
        await this.request('/trips/next-draft', { draftId });
        await this.reload();
        if (!alive()) return;
        this.clearTempNotice();
      } catch (error) {
        if (error instanceof WorkspaceError && ['draft_open', 'draft_changed', 'draft_not_found'].includes(error.code)) {
          await this.reload();
          if (!alive()) return;
        }
        throw error;
      }
    });
  },

  openImageMenu(): void {
    const draft = this.draft;
    if (!draft || this.data.confirmed || this.locked() || !this.data.draftsAvailable ||
      this.data.attachments.length + this.data.uploadQueue.length >= imageLimit) return;
    wx.showActionSheet({
      itemList: ['从微信聊天选图', '从手机相册选图'],
      success: ({ tapIndex }) => {
        if (this.draft !== draft) return;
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
    if (!draft || this.data.confirmed || this.locked() || !this.data.draftsAvailable ||
      this.data.attachments.length + this.data.uploadQueue.length >= imageLimit) return;
    return this.run(async () => {
      const generation = this.generation;
      const linked = this.data.uploadRows.find(row => row.requestId === key);
      const file = await chooseMaterial(album);
      if (!file || !this.owns(generation)) return;
      if (!materialImagePattern.test(file.name)) throw new Error('请选择 JPG、PNG、WebP 或 HEIC 图片。');
      const info = await materialInfo(file.path);
      if (!this.owns(generation)) return;
      if (linked && (info.digest !== linked.digest || info.size !== linked.size)) throw new Error('请选择同一张原图续传。');
      const source = linked ?? { ...info, requestId: newId(), draftId: draft.id, revision: draft.revision, name: file.name };
      await stageMaterial(source, file.path);
      if (this.owns(generation)) await this.upload(source, linked?.id);
    });
  },

  pickImages(album: boolean): Promise<void> | undefined {
    const draft = this.draft;
    if (!draft || this.data.confirmed || this.locked() || !this.data.draftsAvailable) return;
    const remaining = imageLimit - this.data.attachments.length - this.data.uploadQueue.length;
    if (remaining <= 0) {
      this.notify(`一次最多 ${imageLimit} 张`);
      return;
    }
    return this.run(async () => {
      const generation = this.generation;
      const files = await chooseMaterials(album, remaining);
      if (!this.owns(generation) || !files.length) return;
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
    if (!this.owns() || !item || item.status !== 'uploading' || !draft || !token) return;
    const generation = this.generation;
    this.updateQueueItem(localId, { progress: 0, error: '' });
    try {
      const info = item.source ? { size: item.source.size, digest: item.source.digest } : await materialInfo(item.localPath);
      if (!this.owns(generation)) return;
      const source = item.source ?? { ...info, requestId: newId(), draftId: draft.id, revision: draft.revision, name: item.name };
      this.updateQueueItem(localId, { source });
      await stageMaterial(source, item.localPath);
      if (generation !== this.generation || token !== agentSession.token) return;
      const material = await transferMaterial(source, token, progress => {
        if (!this.owns(generation)) return;
        const percent = progress.size > 0 ? Math.min(100, Math.floor(100 * progress.received / progress.size)) : 0;
        this.updateQueueItem(localId, { progress: percent, ...(progress.id ? { materialId: progress.id } : {}) });
      }, () => generation === this.generation && token === agentSession.token, item.materialId);
      if (!material || !this.owns(generation)) return;
      try { forgetStaged([material]); } catch { /* 上传已完成，缓存清理失败不重复上传。 */ }
      if (!this.data.uploadQueue.some(entry => entry.localId === localId)) return;
      this.setData({ materialThumbs: { ...this.data.materialThumbs, [material.id]: item.localPath } });
      this.removeQueueItem(localId);
      this.attach({ id: material.id, name: material.name, thumbPath: item.localPath, order: item.order });
    } catch (error) {
      if (!this.owns(generation)) return;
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
    const localId = dataText(event, 'local');
    const item = this.data.uploadQueue.find(entry => entry.localId === localId);
    if (!item || item.status !== 'failed' || this.data.busy) return;
    this.updateQueueItem(localId, { status: 'uploading', progress: 0, error: '' });
    return this.uploadQueueItem(localId);
  },

  removeUploadItem(event: WechatMiniprogram.TouchEvent) {
    if (this.data.busy) return;
    const localId = dataText(event, 'local');
    const item = this.data.uploadQueue.find(entry => entry.localId === localId);
    if (!item) return;
    this.removeQueueItem(localId);
    if (item.source && typeof wx.getStorageSync === 'function') {
      try { forgetStaged([item.source]); } catch { /* 已移出队列，忽略暂存清理失败。 */ }
    }
  },

  resetPictures() {
    this.pictureRequest++;
    clearMaterialPreviewCache();
    this.thumbPromises = new Map();
    this.thumbFailures.clear();
    this.thumbErrorRetried.clear();
    this.thumbLoading = false;
  },

  async previewTurnPictures(event: WechatMiniprogram.TouchEvent) {
    const turnId = dataText(event, 'turn');
    const retry = dataText(event, 'id');
    const ids = this.turns.find(turn => turn.id === turnId)?.materialIds;
    const token = agentSession.token;
    if (!this.owns() || !token || !ids?.length || retry && !ids.includes(retry)) return;
    const downloads = this.thumbPromises;
    const request = ++this.pictureRequest;
    // 原生预览一次接收整组 URL。只补本轮缺图，单张重试不重下其他失败图片。
    await Promise.all((retry ? [retry] : ids).map(id => this.ensureThumb(id, true)));
    if (downloads !== this.thumbPromises || token !== agentSession.token ||
      !this.turns.some(turn => turn.id === turnId && turn.materialIds.length === ids.length &&
        ids.every((id, i) => id === turn.materialIds[i]))) return;
    const paths = ids.map(id => this.data.materialThumbs[id]);
    const missing = ids.flatMap((id, i) => paths[i] ? [] : [{ id, number: i + 1 }]);
    this.setData({ missingPictures: { ...this.data.missingPictures, [turnId]: missing } });
    if (request !== this.pictureRequest) return;
    const urls = paths.filter((path): path is string => !!path);
    const current = retry ? paths[ids.indexOf(retry)] : urls[0];
    if (current) this.openPreview(current, urls);
    else this.notify('原图加载失败，请重试');
  },

  async ensureThumb(id: string, force = false): Promise<string | undefined> {
    if (!this.owns() || !this.session) return;
    const cached = id ? this.data.materialThumbs[id] : '';
    if (cached) return cached;
    if (force && id) this.thumbFailures.delete(id);
    const existing = this.thumbPromises.get(id);
    if (existing) return existing;
    const token = agentSession.token;
    if (!id || !token || this.thumbFailures.has(id)) return undefined;
    const generation = this.generation;
    const downloads = this.thumbPromises;
    const task = downloadMaterialPreview(id, token).then(path => {
      if (downloads !== this.thumbPromises || generation !== this.generation || token !== agentSession.token) return undefined;
      this.setData({ materialThumbs: { ...this.data.materialThumbs, [id]: path },
        attachments: this.data.attachments.map(item => item.id === id && !item.thumbPath ? { ...item, thumbPath: path } : item) });
      this.render();
      return path;
    }).catch(() => {
      if (downloads === this.thumbPromises && generation === this.generation && token === agentSession.token) this.thumbFailures.add(id);
      return undefined;
    }).finally(() => {
      downloads.delete(id);
    });
    this.thumbPromises.set(id, task);
    return task;
  },

  onThumbError(event: WechatMiniprogram.CustomEvent): void {
    const id = dataText(event, 'id');
    if (!id) return;
    if (this.thumbErrorRetried.has(id)) return;
    this.thumbErrorRetried.add(id);
    this.thumbFailures.delete(id);
    const thumbs = { ...this.data.materialThumbs };
    delete thumbs[id];
    this.setData({ materialThumbs: thumbs,
      attachments: this.data.attachments.map(item => item.id === id ? { ...item, thumbPath: '' } : item) });
    clearMaterialPreviewCache();
    const downloads = this.thumbPromises;
    const inflight = [...downloads.keys()].filter(key => key !== id);
    void this.ensureThumb(id, true).finally(() => {
      if (downloads !== this.thumbPromises) return;
      for (const key of inflight) this.thumbFailures.delete(key);
      if (this.visible) this.loadThumbs();
    });
    this.render();
  },

  loadThumbs(): void {
    const token = agentSession.token;
    if (!this.owns() || !token || !this.visible || this.thumbLoading) return;
    const ids: string[] = [];
    const collect = (id: string) => {
      if (!id || this.data.materialThumbs[id] || this.thumbFailures.has(id) || ids.includes(id)) return;
      ids.push(id);
    };
    for (const turn of this.turns) for (const id of turn.materialIds || []) collect(id);
    for (const image of this.data.readyImages) collect(image.id);
    for (const item of this.data.attachments) if (!item.thumbPath) collect(item.id);
    for (const id of this.unnamedImages()) collect(id);
    const batch = ids.slice(0, 3);
    if (!batch.length) return;
    const generation = this.generation;
    const downloads = this.thumbPromises;
    this.thumbLoading = true;
    void (async () => {
      for (const id of batch) {
        if (downloads !== this.thumbPromises || !this.visible || generation !== this.generation || token !== agentSession.token) break;
        await this.ensureThumb(id);
      }
      if (downloads !== this.thumbPromises) return;
      this.thumbLoading = false;
      if (this.visible && generation === this.generation && token === agentSession.token) this.loadThumbs();
    })();
  },

  unnamedImages() {
    const { draftSummary, customerSheetRender } = this.data;
    return (draftSummary ? draftSummary.unnamedCustomers.flatMap(c => c.materialIds) : [])
      .concat(customerSheetRender ? customerSheetRender.materialIds : []);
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
      for (const id of this.unnamedImages()) {
        const path = this.data.materialThumbs[id];
        if (path) paths.push(path);
      }
    } else if (group) {
      const turn = this.data.turns.find(entry => entry.id === group);
      for (const picture of turn && turn.pictureItems || []) if (picture.thumbPath) paths.push(picture.thumbPath);
    }
    return [...new Set(paths)];
  },

  openPreview(current: string, paths: string[]) {
    if (!this.owns() || !this.session || !current || typeof wx.previewImage !== 'function') return;
    const urls = paths.includes(current) ? paths : [current, ...paths];
    wx.previewImage({ current, urls });
  },

  previewCustomerOrigin(event: WechatMiniprogram.TouchEvent): Promise<void> | undefined {
    if (!this.owns() || !this.session) return;
    const request = this.pictureRequest;
    this.collapseSwipe();
    const customerId = dataText(event, 'customer');
    if (!customerId) return;
    const customer = this.data.draftSummary?.customers.find(entry => entry.id === customerId)
      ?? this.draft?.customers.find(entry => entry.id === customerId);
    const ids = [...new Set((customer && customer.sourceMaterialIds || []).filter(Boolean))];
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
        if (request !== this.pictureRequest || !this.owns()) return;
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
    if (!this.owns() || !this.session) return;
    const request = this.pictureRequest;
    const { group, id, local } = event.currentTarget.dataset;
    const key = String(group ?? '');
    const materialId = String(id ?? '');
    if (local && !this.groupPaths(key).includes(String(local))) return;
    const known = String(local ?? '') || (materialId ? this.data.materialThumbs[materialId] || '' : '');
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
      if (request !== this.pictureRequest || !this.owns()) return;
      if (!path) {
        this.notify('图片加载失败，请稍后重试');
        return;
      }
      this.openPreview(path, this.groupPaths(key));
    });
  },

  async upload(source: MaterialSource, id?: string) {
    const generation = this.generation;
    this.pauseUpload = false;
    this.setData({ pendingMaterial: source.name, uploadLabel: '正在上传' });
    try {
      const material = await transferMaterial(source, agentSession.token, progress => {
        if (this.owns(generation)) this.setData({ uploadLabel: `上传 ${Math.floor(100 * progress.received / progress.size)}%` });
      }, () => !this.pauseUpload && this.owns(generation) && !!this.session, id);
      if (material && this.owns(generation)) {
        forgetStaged([material]);
        this.setData({ uploadRows: this.data.uploadRows.filter(row => row.requestId !== material.requestId) });
        this.attach(material);
      }
    } finally { if (this.owns(generation)) this.setData({ pendingMaterial: '', uploadLabel: '' }); }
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
      const result = await workspaceRequest('GET', '/materials', agentSession.token);
      materials = result.materials;
    } catch { return; }
    const currentDraft = this.draft;
    if (!this.owns(generation) || !agentSession.token || !currentDraft || currentDraft.id !== draft.id) return;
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
    const at = attachment.order === undefined ? attachments.length
      : attachments.findIndex(entry => entry.order !== undefined && entry.order > attachment.order!);
    attachments.splice(at < 0 ? attachments.length : at, 0, attachment);
    this.setData({ attachments,
      readyImages: this.data.readyImages.filter(item => item.id !== image.id) });
    if (!image.thumbPath) void this.ensureThumb(image.id);
    this.syncCanClearTrip();
  },

  attachReady(event: WechatMiniprogram.TouchEvent) {
    if (this.locked() || this.data.confirmed) return;
    const image = this.data.readyImages.find(item => item.id === event.currentTarget.dataset.id);
    if (image) this.attach({ id: image.id, name: image.name, thumbPath: this.data.materialThumbs[image.id] });
  },

  removeImage(event: WechatMiniprogram.TouchEvent) {
    if (this.data.busy) return;
    this.setData({ attachments: this.data.attachments.filter(item => item.id !== event.currentTarget.dataset.id) });
    this.syncCanClearTrip();
  },

  voiceTap() {
    if (this.data.voicePhase === '录音中') { this.stopRecording(); return; }
    if (this.data.voicePhase === '准备录音') { this.cancelRecording(); return; }
    if (this.data.voicePhase) return;
    return this.record();
  },

  startVoiceFromTodo(): Promise<void> | undefined {
    if (this.locked() || this.data.confirmed || !this.data.draftsAvailable) return;
    if (this.data.voicePhase === '录音中') return;
    if (this.data.orderSheetOpen && this.data.priceDrawerDirty) {
      return new Promise<void>(resolve => {
        this.confirmDiscardPrices(() => {
          const started = this.beginVoiceFromTodo();
          if (started) void started.then(resolve, resolve); else resolve();
        }, () => resolve());
      });
    }
    return this.beginVoiceFromTodo();
  },

  beginVoiceFromTodo(): Promise<void> | undefined {
    if (this.data.orderSheetOpen) this.closeOrderSheet();
    this.voiceMeta = null;
    this.setData({ focusInput: false, voiceCorrectionHint: '' });
    return this.record();
  },

  cancelRecording() {
    if (!this.voiceCapture) return;
    this.discardVoice = true;
    this.voiceCapture.cancel();
  },

  record() {
    const draft = this.draft;
    if (!draft || this.data.polling) return;
    return this.run(async () => {
      const generation = this.generation;
      this.setData({ voicePhase: '准备录音', voiceRetry: false });
      try {
        this.voiceCapture = startVoiceRecording(() => { if (this.owns(generation)) this.setData({ voicePhase: '录音中' }); });
        const path = await this.voiceCapture.done.catch(error => {
          if (!this.discardVoice) throw error;
          return '';
        });
        if (!path || !this.owns(generation)) return;
        this.voiceFile = { draft, path };
        await this.transcribe();
      } finally {
        if (this.owns(generation)) { this.voiceCapture = null; this.discardVoice = false; this.setData({ voicePhase: '' }); }
      }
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
    const generation = this.generation;
    const file = this.voiceFile;
    if (!file) return;
    this.voiceMeta = null;
    this.setData({ voicePhase: '正在转写', voiceRetry: false, voiceCorrectionHint: '' });
    try {
      const bytes = await readVoiceFile(file.path);
      if (!this.owns(generation)) return;
      const result = await transcribeVoice(file.draft, bytes, this.session, true);
      if (!this.owns(generation)) return;
      if (result.draftId !== this.draft?.id || result.revision !== this.draft.revision) throw new Error('本趟订单有变动，请重新录音。');
      const text = [this.data.text.trim(), result.text.trim()].filter(Boolean).join('\n');
      if (!result.text.trim()) throw new Error('语音转写没有返回文字，请重试。');
      if (text.length > textOrderLimit) throw new Error('转写后文字太长，请缩短输入框内容再重试。');
      const corrections = Array.isArray(result.corrections)
        ? result.corrections.filter(item => item && item.from && item.to) : [];
      if (corrections.length) {
        this.voiceMeta = { rawText: result.rawText || result.text, corrections };
        this.setData({ text,
          voiceCorrectionHint: `已自动纠正：${corrections.map(item => `${item.from}→${item.to}`).join('、')}` });
      } else {
        this.voiceMeta = null;
        this.setData({ text, voiceCorrectionHint: '' });
      }
      this.voiceFile = null;
    } catch (error) {
      if (!this.owns(generation)) return;
      if (error instanceof VoiceFileError || (error instanceof WorkspaceError && error.status < 500)) this.voiceFile = null;
      this.setData({ voiceRetry: !!this.voiceFile });
      throw error;
    } finally { if (this.owns(generation)) this.setData({ voicePhase: '' }); }
  },
});
