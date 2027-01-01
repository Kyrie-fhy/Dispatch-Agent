import type { CatalogCandidateItem, CustomerHistoryPriceItem, CustomerRegularPriceItem } from '../../core/api-types';
import { money, validTextPrice, yuanToCents } from '../../core/orders';
import { agentSession } from '../../services/agent-session';
import { newId } from '../../services/ids';
import { WorkspaceError, workspaceRequest } from '../../services/workspace';
import { errorMessage } from '../order-view';

type RegularPrice = CustomerRegularPriceItem;
type PriceRow = { id: string; catalogVariantId: string | null; product: string; brand: string;
  specification: string; unit: string; priceCents: number; priceText: string; priceValue: string;
  metaLabel: string; catalogPriceText: string; warn: boolean };
type HistoryPrice = CustomerHistoryPriceItem;
type HistoryRow = { key: string; productName: string; brand: string; specification: string; unit: string;
  unitPriceCents: number; priceText: string; dateText: string; catalogVariantId: string | null };
type CatalogVariant = CatalogCandidateItem;
type CatalogRow = CatalogVariant & { label: string; metaLabel: string; priceLabel: string };
type SelectedVariant = { variantId: string; product: string; brand: string; specification: string;
  unit: string | null; label: string };

export function shortDate(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return `${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

export function priceRow(price: RegularPrice): PriceRow {
  const metaLabel = [price.brand, price.specification].filter(Boolean).join(' ');
  return {
    id: price.id, catalogVariantId: price.catalogVariantId, product: price.product, brand: price.brand,
    specification: price.specification, unit: price.unit, priceCents: price.priceCents,
    priceText: `¥${money(price.priceCents)}`, priceValue: money(price.priceCents),
    metaLabel: metaLabel ? `${metaLabel} · ${price.unit}` : price.unit,
    catalogPriceText: price.catalogPriceCents === null ? '' : `原价 ¥${money(price.catalogPriceCents)}`,
    warn: price.catalogStatus === 'discontinued',
  };
}

export function historyRow(entry: HistoryPrice): HistoryRow {
  return {
    key: entry.catalogVariantId || JSON.stringify([entry.productName, entry.brand, entry.spec, entry.unit]),
    productName: entry.productName, brand: entry.brand, specification: entry.spec, unit: entry.unit,
    unitPriceCents: entry.unitPriceCents, priceText: `¥${money(entry.unitPriceCents)}`,
    dateText: shortDate(entry.issuedAt), catalogVariantId: entry.catalogVariantId,
  };
}

function catalogRow(variant: CatalogVariant): CatalogRow {
  const name = [variant.brand, variant.product, variant.specification].filter(Boolean).join(' ');
  return {
    ...variant,
    label: name || '未命名货品',
    metaLabel: variant.unit ? `规格单位：${variant.unit}` : '该规格未标计价单位，请按库外货品定价',
    priceLabel: `挂牌价 ¥${money(variant.priceCents)}`,
  };
}

export const priceData = {
  detailPrices: [] as PriceRow[],
  detailHistory: [] as HistoryRow[],
  priceModalOpen: false,
  priceMode: 'catalog' as 'catalog' | 'external',
  editingPriceId: '',
  priceSearch: '',
  priceSearching: false,
  priceResults: [] as CatalogRow[],
  selectedVariant: null as SelectedVariant | null,
  priceProduct: '',
  priceBrand: '',
  priceSpecification: '',
  priceUnit: '',
  priceValue: '',
  priceError: '',
  priceValueFocus: false,
};

type Host = {
  data: typeof priceData & { selectedCustomer: { id: string } | null; busy: boolean };
  setData(patch: Partial<typeof priceData> & { detailError?: string }): void;
  searchRun: number;
  current(): () => boolean;
  showError(error: unknown): void;
  writePrice(action: () => Promise<unknown>, title: string, editing?: boolean): Promise<void>;
};

function editor<T>(methods: T & ThisType<T & Host>) { return methods; }

export const priceEditor = editor({
  openAddPrice(): Promise<void> | undefined {
    if (!this.data.selectedCustomer || this.data.busy) return;
    this.setData({ priceModalOpen: true, priceMode: 'catalog', editingPriceId: '', priceSearch: '',
      priceResults: [], selectedVariant: null, priceProduct: '', priceBrand: '', priceSpecification: '',
      priceUnit: '', priceValue: '', priceError: '', priceValueFocus: false });
    return this.searchCatalog('');
  },

  openEditPrice(event: WechatMiniprogram.TouchEvent): void {
    const id = String(event.currentTarget.dataset.id ?? '');
    const price = this.data.detailPrices.find(entry => entry.id === id);
    if (!price || this.data.busy) return;
    const catalogMode = Boolean(price.catalogVariantId);
    this.setData({
      priceModalOpen: true, priceMode: catalogMode ? 'catalog' : 'external', editingPriceId: price.id,
      priceSearch: '', priceResults: [], priceError: '', priceValueFocus: false,
      selectedVariant: catalogMode ? {
        variantId: price.catalogVariantId as string, product: price.product, brand: price.brand,
        specification: price.specification, unit: price.unit,
        label: [price.brand, price.product, price.specification].filter(Boolean).join(' '),
      } : null,
      priceProduct: price.product, priceBrand: price.brand, priceSpecification: price.specification,
      priceUnit: price.unit, priceValue: price.priceValue,
    });
  },

  closePriceModal(): void {
    if (this.data.busy) return;
    this.setData({ priceModalOpen: false, priceError: '', priceValueFocus: false });
  },

  switchPriceMode(event: WechatMiniprogram.TouchEvent): Promise<void> | undefined {
    const mode = event.currentTarget.dataset.mode === 'external' ? 'external' : 'catalog';
    if (this.data.busy || this.data.priceMode === mode) return;
    const sameUnit = this.data.selectedVariant?.unit === this.data.priceUnit;
    this.setData({ priceMode: mode, priceValue: sameUnit ? this.data.priceValue : '', priceError: '' });
    if (mode === 'catalog' && !this.data.priceResults.length) return this.searchCatalog(this.data.priceSearch);
  },

  inputPriceSearch(event: WechatMiniprogram.Input): Promise<void> | undefined {
    const priceSearch = event.detail.value;
    this.setData({ priceSearch, priceError: '' });
    return this.searchCatalog(priceSearch);
  },

  clearPriceSearch(): Promise<void> | undefined {
    if (this.data.busy) return;
    this.setData({ priceSearch: '', priceError: '' });
    return this.searchCatalog('');
  },

  async searchCatalog(term: string): Promise<void> {
    const token = agentSession.token;
    const current = this.current();
    if (!current()) return;
    const run = ++this.searchRun;
    this.setData({ priceSearching: true });
    try {
      const result = await workspaceRequest('GET',
        `/catalog/search?q=${encodeURIComponent(term.trim())}`, token);
      if (run !== this.searchRun || !current()) return;
      this.setData({ priceResults: (result.variants ?? []).map(catalogRow), priceSearching: false });
    } catch (error) {
      if (run !== this.searchRun || !current()) return;
      if (error instanceof WorkspaceError && ((error.status === 403 && error.code === 'account_disabled') || error.status === 401)) {
        this.setData({ priceSearching: false });
        this.showError(error);
        return;
      }
      this.setData({ priceResults: [], priceSearching: false, priceError: errorMessage(error) });
    }
  },

  selectPriceVariant(event: WechatMiniprogram.TouchEvent): void {
    const variantId = String(event.currentTarget.dataset.variant ?? '');
    const variant = this.data.priceResults.find(entry => entry.variantId === variantId);
    if (!variant || this.data.busy) return;
    this.setData({ selectedVariant: {
      variantId: variant.variantId, product: variant.product, brand: variant.brand,
      specification: variant.specification, unit: variant.unit,
      label: [variant.brand, variant.product, variant.specification].filter(Boolean).join(' '),
    }, priceValue: this.data.selectedVariant?.unit === variant.unit ? this.data.priceValue : '', priceError: '' });
  },

  inputPriceProduct(event: WechatMiniprogram.Input) {
    this.setData({ priceProduct: event.detail.value, priceError: '' });
  },

  inputPriceBrand(event: WechatMiniprogram.Input) {
    this.setData({ priceBrand: event.detail.value, priceError: '' });
  },

  inputPriceSpecification(event: WechatMiniprogram.Input) {
    this.setData({ priceSpecification: event.detail.value, priceError: '' });
  },

  inputPriceUnit(event: WechatMiniprogram.Input) {
    if (this.data.busy) return;
    const priceUnit = event.detail.value;
    this.setData({ priceUnit, priceValue: priceUnit === this.data.priceUnit ? this.data.priceValue : '', priceError: '' });
  },

  clearPriceField(event: WechatMiniprogram.TouchEvent): void {
    if (this.data.busy) return;
    const field = String(event.currentTarget.dataset.field ?? '');
    if (field !== 'priceProduct' && field !== 'priceBrand' && field !== 'priceSpecification' && field !== 'priceUnit') return;
    this.setData({ [field]: '', ...(field === 'priceUnit' ? { priceValue: '' } : {}), priceError: '' });
  },

  inputPriceValue(event: WechatMiniprogram.Input) {
    this.setData({ priceValue: event.detail.value, priceError: '' });
  },

  onPriceValueBlur(): void {
    if (this.data.priceValueFocus) this.setData({ priceValueFocus: false });
  },

  clearPriceValue(): void {
    if (this.data.busy) return;
    this.setData({ priceValue: '', priceError: '', priceValueFocus: true });
  },

  savePrice(): Promise<void> | undefined {
    const customer = this.data.selectedCustomer;
    const token = agentSession.token;
    const current = this.current();
    if (!customer || !token || this.data.busy || !current()) return;
    const value = this.data.priceValue.trim();
    if (!validTextPrice(value)) {
      this.setData({ priceError: '单价需大于 0，最多两位小数' });
      return;
    }
    const unitPriceCents = yuanToCents(value);
    if (!Number.isSafeInteger(unitPriceCents) || unitPriceCents < 1) {
      this.setData({ priceError: '单价需大于 0，最多两位小数' });
      return;
    }
    let body: Record<string, unknown>;
    if (this.data.priceMode === 'catalog') {
      const variant = this.data.selectedVariant;
      if (!variant) {
        this.setData({ priceError: '请先选一个货品库规格' });
        return;
      }
      if (!variant.unit) {
        this.setData({ priceError: '该规格未标计价单位，请按库外货品定价' });
        return;
      }
      body = { requestId: newId(), unitPriceCents, catalogVariantId: variant.variantId, expectedProduct: variant.product,
        expectedBrand: variant.brand, expectedSpecification: variant.specification, expectedUnit: variant.unit };
    } else {
      const product = this.data.priceProduct.trim();
      const unit = this.data.priceUnit.trim();
      if (!product || !unit) {
        this.setData({ priceError: '请填写品名和计价单位' });
        return;
      }
      body = { requestId: newId(), unitPriceCents, product, unit,
        brand: this.data.priceBrand.trim(), specification: this.data.priceSpecification.trim() };
    }
    return this.writePrice(() => workspaceRequest('POST', `/customers/${encodeURIComponent(customer.id)}/prices`,
      token, body), '已保存客户价格', true);
  },

  deletePrice(event: WechatMiniprogram.TouchEvent): void {
    const customer = this.data.selectedCustomer;
    const id = String(event.currentTarget.dataset.id ?? '');
    const label = String(event.currentTarget.dataset.label ?? '这条客户价格');
    if (!customer || !id || this.data.busy) return;
    const current = this.current();
    if (!current()) return;
    if (typeof wx.showModal !== 'function') { this.setData({ detailError: '确认框打开失败，请重试。' }); return; }
    wx.showModal({
      title: '删除客户价格',
      content: `删除后「${label}」不再按客户价格带出，确认删除吗？`,
      confirmText: '确认删除',
      success: ({ confirm }) => { if (confirm && current()) void this.removePrice(id); },
      fail: () => { if (current()) this.setData({ detailError: '确认框打开失败，请重试。' }); },
    });
  },

  removePrice(priceId: string): Promise<void> | undefined {
    const customer = this.data.selectedCustomer;
    const token = agentSession.token;
    if (!customer || !token || this.data.busy) return;
    const requestId = newId();
    return this.writePrice(() => workspaceRequest('DELETE',
      `/customers/${encodeURIComponent(customer.id)}/prices/${encodeURIComponent(priceId)}?requestId=${encodeURIComponent(requestId)}`,
      token), '已删除客户价格');
  },

  useHistoryPrice(event: WechatMiniprogram.TouchEvent): Promise<void> | undefined {
    const customer = this.data.selectedCustomer;
    const key = String(event.currentTarget.dataset.key ?? '');
    const entry = this.data.detailHistory.find(row => row.key === key);
    const token = agentSession.token;
    if (!customer || !entry || !token || this.data.busy) return;
    const body = entry.catalogVariantId
      ? { requestId: newId(), unitPriceCents: entry.unitPriceCents, catalogVariantId: entry.catalogVariantId,
        expectedProduct: entry.productName, expectedBrand: entry.brand, expectedSpecification: entry.specification,
        expectedUnit: entry.unit }
      : { requestId: newId(), unitPriceCents: entry.unitPriceCents, product: entry.productName,
        brand: entry.brand, specification: entry.specification, unit: entry.unit };
    return this.writePrice(() => workspaceRequest('POST', `/customers/${encodeURIComponent(customer.id)}/prices`,
      token, body), '已更新客户价格');
  },
});
