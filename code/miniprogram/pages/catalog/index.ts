import type { CatalogItemPreviewResponse, CatalogManageItem, CatalogSummaryResponse } from '../../core/api-types';
import { money, validTextPrice, yuanToCents } from '../../core/orders';
import { agentSession, clearAgentSession } from '../../services/agent-session';
import { newId } from '../../services/ids';
import { WorkspaceError, workspaceRequest } from '../../services/workspace';
import { errorMessage } from '../order-view';

type StatusFilter = 'all' | 'active' | 'discontinued' | 'missing_unit';
type FormState = {
  variantId: string; product: string; brand: string; specification: string; unit: string;
  price: string; status: 'active' | 'discontinued'; category: string; aliasesText: string;
};
type ItemView = CatalogManageItem & { title: string; metaText: string; aliasText: string; priceText: string };

const commonUnits = ['箱', '件', '袋', '包', '盒', '个', '斤', '板'];
const formFields = [
  { field: 'product', label: '品名（必填）', placeholder: '例如 脆皮鸡排', max: 60, clearLabel: '清空品名' },
  { field: 'brand', label: '品牌（选填）', placeholder: '例如 安井、思念', max: 40, clearLabel: '清空品牌' },
  { field: 'specification', label: '规格（选填）', placeholder: '例如 10kg/箱、500g', max: 60, clearLabel: '清空规格' },
  { field: 'unit', label: '计价单位（必填）', placeholder: '例如 箱、袋、件、斤', max: 20, clearLabel: '清空单位' },
  { field: 'category', label: '分类（选填）', placeholder: '例如 调理肉类、面点', max: 40, clearLabel: '清空分类' },
];
const pageSize = 50;

const emptyForm = (): FormState => ({
  variantId: '', product: '', brand: '', specification: '', unit: '',
  price: '', status: 'active', category: '', aliasesText: '',
});

function itemView(item: CatalogManageItem): ItemView {
  const title = [item.brand, item.product].filter(Boolean).join(' ') || item.product;
  const metaText = [item.specification, item.category].filter(Boolean).join(' · ');
  const aliasText = item.aliases.slice(0, 4).join('、') + (item.aliases.length > 4 ? ` 等 ${item.aliases.length} 条` : '');
  return { ...item, title, metaText, aliasText, priceText: `¥${money(item.priceCents)}` };
}

function formatSummary(summary: CatalogSummaryResponse | null): string {
  if (!summary) return '正在同步…';
  if (!summary.variantCount) return '尚未录入货品';
  const parts = [`${summary.productCount} 种 · ${summary.variantCount} 规格`, `在售 ${summary.activeVariantCount}`];
  if (summary.discontinuedVariantCount) parts.push(`已下架 ${summary.discontinuedVariantCount}`);
  if (summary.missingUnitVariantCount) parts.push(`缺单位 ${summary.missingUnitVariantCount}`);
  return parts.join(' · ');
}

function statusTabsFor(summary: CatalogSummaryResponse | null) {
  const tabs: { key: StatusFilter; label: string }[] = [
    { key: 'all', label: '全部' },
    { key: 'active', label: summary ? `在售 (${summary.activeVariantCount})` : '在售' },
    { key: 'discontinued', label: summary ? `已下架 (${summary.discontinuedVariantCount})` : '已下架' },
  ];
  if (!summary || summary.missingUnitVariantCount > 0) {
    tabs.push({ key: 'missing_unit', label: summary ? `缺单位 (${summary.missingUnitVariantCount})` : '缺单位' });
  }
  return tabs;
}

const isAuthError = (error: unknown) =>
  error instanceof WorkspaceError && (error.status === 401 || (error.status === 403 && error.code === 'account_disabled'));

const decodeParam = (value: unknown) => {
  if (typeof value !== 'string') return '';
  try { return decodeURIComponent(value).trim(); } catch { return value.trim(); }
};

const baseState = (error = '') => ({
  signedIn: false, busy: false, loadingMore: false, error,
  authGate: '' as '' | 'disabled', disabledMessage: '',
  loaded: false, listError: '', catalogRevision: 0, summaryText: '正在同步…',
  categories: [] as string[], statusTabs: statusTabsFor(null), statusFilter: 'all' as StatusFilter,
  search: '', total: 0, hasMore: false, items: [] as ItemView[],
  modalOpen: false, modalStep: 'form' as 'form' | 'preview', modalTitle: '新增货品',
  modalError: '', quickToggle: false, form: emptyForm(),
  preview: null as CatalogItemPreviewResponse | null, warningAcked: false,
});

Page({
  data: { ...baseState(), commonUnits, formFields },
  generation: 0,
  pendingPrefill: null as Partial<FormState> | null,
  pendingPayload: null as Record<string, unknown> | null,
  confirmRequestId: '',

  onLoad(options?: Record<string, string | undefined>) {
    if (options?.mode === 'create') {
      this.pendingPrefill = {
        product: decodeParam(options.product), brand: decodeParam(options.brand),
        specification: decodeParam(options.spec), unit: decodeParam(options.unit), price: decodeParam(options.price),
      };
    }
  },

  onShow(): Promise<void> | undefined {
    if (!agentSession.token) {
      const disabledMessage = agentSession.disabledMessage;
      this.clear();
      this.setData({ authGate: disabledMessage ? 'disabled' : '', disabledMessage });
      return;
    }
    this.setData({ signedIn: true, authGate: '', disabledMessage: '' });
    if (!this.data.busy) return this.run(() => this.loadList(false));
  },

  clear(error = '') {
    this.generation += 1;
    this.pendingPayload = null;
    this.confirmRequestId = '';
    this.setData(baseState(error));
  },

  run(action: () => Promise<void>): Promise<void> {
    if (this.data.busy) return Promise.resolve();
    const generation = this.generation;
    this.setData({ busy: true, error: '' });
    return Promise.resolve().then(action).catch((error: unknown) => {
      if (generation === this.generation) this.handleError(error);
    }).finally(() => {
      if (generation === this.generation) this.setData({ busy: false });
    });
  },

  handleError(error: unknown) {
    if (error instanceof WorkspaceError && error.status === 403 && error.code === 'account_disabled') {
      const disabledMessage = error.message || '当前账号已暂停使用，请联系管理员';
      clearAgentSession(disabledMessage);
      this.clear();
      this.setData({ authGate: 'disabled', disabledMessage });
      return;
    }
    if (error instanceof WorkspaceError && error.status === 401) {
      clearAgentSession();
      this.clear('登录已失效，请回助手页重新登录。');
      return;
    }
    this.setData({ error: errorMessage(error) });
  },

  loadList(append: boolean): Promise<void> {
    const token = agentSession.token;
    if (!token) return Promise.resolve();
    const generation = this.generation;
    const query = [
      `status=${encodeURIComponent(this.data.statusFilter)}`, `limit=${pageSize}`,
      `offset=${append ? this.data.items.length : 0}`,
      ...(this.data.search.trim() ? [`q=${encodeURIComponent(this.data.search.trim())}`] : []),
    ].join('&');
    return workspaceRequest('GET', `/catalog/items?${query}`, token).then(result => {
      if (generation !== this.generation || token !== agentSession.token) return;
      const mapped = result.items.map(itemView);
      this.setData({
        loaded: true, listError: '', catalogRevision: result.catalogRevision,
        summaryText: formatSummary(result.summary), statusTabs: statusTabsFor(result.summary),
        categories: result.categories, total: result.total, hasMore: result.hasMore,
        items: append ? [...this.data.items, ...mapped] : mapped,
      });
      if (this.pendingPrefill && !this.data.modalOpen) {
        const prefill = this.pendingPrefill;
        this.pendingPrefill = null;
        this.openModalForm({ ...emptyForm(), ...prefill }, '新增货品');
      }
    }, (error: unknown) => {
      if (generation !== this.generation) return;
      if (isAuthError(error)) throw error;
      this.setData({ listError: errorMessage(error) });
    });
  },

  retryLoad() { if (agentSession.token && !this.data.busy) return this.run(() => this.loadList(false)); },

  loadMore() {
    if (!agentSession.token || this.data.busy || this.data.loadingMore || !this.data.hasMore) return;
    const generation = this.generation;
    this.setData({ loadingMore: true, error: '' });
    return this.loadList(true)
      .catch((error: unknown) => { if (generation === this.generation) this.handleError(error); })
      .finally(() => { if (generation === this.generation) this.setData({ loadingMore: false }); });
  },

  onSearchInput(event: WechatMiniprogram.Input) { this.setData({ search: event.detail.value }); },
  clearSearch() { if (!this.data.busy) { this.setData({ search: '' }); return this.run(() => this.loadList(false)); } },
  runSearch() { if (!this.data.busy && agentSession.token) return this.run(() => this.loadList(false)); },

  setStatusFilter(event: WechatMiniprogram.TouchEvent) {
    const next = String(event.currentTarget.dataset.status ?? 'all') as StatusFilter;
    if (this.data.busy || next === this.data.statusFilter) return;
    this.setData({ statusFilter: next });
    return this.run(() => this.loadList(false));
  },

  openModalForm(form: FormState, title: string) {
    this.pendingPayload = null;
    this.confirmRequestId = '';
    this.setData({
      modalOpen: true, modalStep: 'form', modalTitle: title, modalError: '',
      quickToggle: false, form, preview: null, warningAcked: false,
    });
  },

  openCreate() { if (!this.data.busy) this.openModalForm(emptyForm(), '新增货品'); },

  openEdit(event: WechatMiniprogram.TouchEvent) {
    if (this.data.busy) return;
    const target = this.data.items.find(item => item.variantId === String(event.currentTarget.dataset.id ?? ''));
    if (!target) return;
    this.openModalForm({
      variantId: target.variantId, product: target.product, brand: target.brand,
      specification: target.specification, unit: target.unit ?? '', price: money(target.priceCents),
      status: target.status, category: target.category, aliasesText: target.aliases.join('、'),
    }, '编辑货品');
  },

  toggleStatusPreview(event: WechatMiniprogram.TouchEvent) {
    if (this.data.busy || !agentSession.token) return;
    const target = this.data.items.find(item => item.variantId === String(event.currentTarget.dataset.id ?? ''));
    if (!target) return;
    const nextStatus = target.status === 'active' ? 'discontinued' : 'active';
    return this.requestPreview(
      { variantId: target.variantId, expectedRevision: this.data.catalogRevision, status: nextStatus },
      nextStatus === 'discontinued' ? '确认下架货品' : '确认重新上架', true,
    );
  },

  closeModal() {
    if (this.data.busy) return;
    this.pendingPayload = null;
    this.confirmRequestId = '';
    this.setData({ modalOpen: false, modalError: '', preview: null, warningAcked: false });
  },

  backToForm() {
    if (this.data.busy) return;
    if (this.data.quickToggle) { this.closeModal(); return; }
    this.pendingPayload = null;
    this.confirmRequestId = '';
    this.setData({ modalStep: 'form', modalError: '', preview: null, warningAcked: false,
      modalTitle: this.data.form.variantId ? '编辑货品' : '新增货品' });
  },

  onFormInput(event: WechatMiniprogram.Input) {
    const field = String(event.currentTarget.dataset.field ?? '') as keyof FormState;
    if (field) this.setData({ form: { ...this.data.form, [field]: event.detail.value }, modalError: '' });
  },

  clearFormField(event: WechatMiniprogram.TouchEvent) {
    const field = String(event.currentTarget.dataset.field ?? '') as keyof FormState;
    if (!this.data.busy && field) this.setData({ form: { ...this.data.form, [field]: '' }, modalError: '' });
  },

  pickFormValue(event: WechatMiniprogram.TouchEvent) {
    const field = String(event.currentTarget.dataset.field ?? '') as keyof FormState;
    const value = String(event.currentTarget.dataset.value ?? '');
    if (!this.data.busy && field) this.setData({ form: { ...this.data.form, [field]: value }, modalError: '' });
  },

  toggleWarningAck() { if (!this.data.busy) this.setData({ warningAcked: !this.data.warningAcked, modalError: '' }); },

  submitPreview() {
    if (this.data.busy || !agentSession.token) return;
    const { form } = this.data;
    const product = form.product.trim();
    const unit = form.unit.trim();
    const priceText = form.price.trim();
    if (!product) { this.setData({ modalError: '请填写品名' }); return; }
    if (!unit) { this.setData({ modalError: '请填写计价单位（如 箱、袋、件）' }); return; }
    const priceCents = validTextPrice(priceText) ? yuanToCents(priceText) : NaN;
    if (!Number.isSafeInteger(priceCents) || priceCents <= 0) {
      this.setData({ modalError: '挂牌价需大于 0，最多两位小数' });
      return;
    }
    const payload: Record<string, unknown> = {
      ...(form.variantId ? { variantId: form.variantId } : {}),
      expectedRevision: this.data.catalogRevision,
      product, brand: form.brand.trim(), specification: form.specification.trim(),
      unit, priceCents, status: form.status, category: form.category.trim(),
      aliases: form.aliasesText.split(/[,\n，、;；]+/).map(part => part.trim()).filter(Boolean),
    };
    return this.requestPreview(payload, form.variantId ? '确认保存修改' : '确认新增货品', false);
  },

  requestPreview(payload: Record<string, unknown>, title: string, quickToggle: boolean) {
    const token = agentSession.token;
    if (!token) return;
    return this.run(() => workspaceRequest('POST', '/catalog/items/preview', token, payload).then(preview => {
      this.pendingPayload = payload;
      this.confirmRequestId = newId();
      this.setData({
        modalOpen: true, modalStep: 'preview', modalTitle: title, modalError: '',
        quickToggle, preview, warningAcked: false,
      });
    }, (error: unknown) => {
      if (isAuthError(error)) throw error;
      const refresh = error instanceof WorkspaceError && error.status === 409 ? this.loadList(false) : Promise.resolve();
      return refresh.then(() => { this.setData({ modalError: errorMessage(error) }); });
    }));
  },

  submitConfirm() {
    const token = agentSession.token;
    const { preview, warningAcked } = this.data;
    const payload = this.pendingPayload;
    if (this.data.busy || !token || !preview || !payload) return;
    if (!preview.changes.length) { this.setData({ modalError: '未修改任何字段，无需保存' }); return; }
    if (preview.warnings.length > 0 && !warningAcked) { this.setData({ modalError: '请先勾选确认以上风险提醒' }); return; }
    const requestId = this.confirmRequestId || newId();
    this.confirmRequestId = requestId;
    return this.run(() => workspaceRequest('POST', '/catalog/items/confirm', token, {
      ...payload, previewToken: preview.previewToken, requestId,
    }).then(() => {
      this.pendingPayload = null;
      this.confirmRequestId = '';
      this.setData({ modalOpen: false, modalError: '', preview: null, warningAcked: false });
      return this.loadList(false).then(() => { wx.showToast?.({ title: '已保存到货品库', icon: 'success' }); });
    }, (error: unknown) => {
      if (isAuthError(error)) throw error;
      if (error instanceof WorkspaceError && error.status === 409) {
        this.confirmRequestId = '';
        return this.loadList(false).then(() => { this.setData({ modalError: errorMessage(error) }); });
      }
      this.setData({ modalError: errorMessage(error) });
    }));
  },

  goAssistant() { wx.switchTab({ url: '/pages/agent/index' }); },
  noop() {},
});
