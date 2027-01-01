import type {
  AliasListItem, CatalogCandidateItem, CustomerAliasItem, CustomerHistoryPriceItem, CustomerRegularPriceItem, CustomerSummary,
} from '../../core/api-types';
import { money, validTextPrice, yuanToCents } from '../../core/orders';
import { agentSession, clearAgentSession } from '../../services/agent-session';
import { newId } from '../../services/ids';
import { WorkspaceError, workspaceRequest } from '../../services/workspace';
import { errorMessage } from '../order-view';

type CustomerRow = CustomerSummary & { matchedAlias?: string; meta: string; deliveredText: string };
type AliasView = CustomerAliasItem;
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

function shortDate(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return `${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function customerRow(customer: CustomerSummary): CustomerRow {
  return {
    ...customer,
    meta: `已记 ${customer.aliasCount} 条叫法 · ${customer.regularPriceCount} 项商品价格`,
    deliveredText: customer.lastDeliveredAt ? `${shortDate(customer.lastDeliveredAt)} 送过` : '',
  };
}

function priceRow(price: RegularPrice): PriceRow {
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

function historyRow(entry: HistoryPrice): HistoryRow {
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

Page({
  data: {
    signedIn: false,
    busy: false,
    error: '',
    authGate: '' as '' | 'disabled',
    disabledMessage: '',
    customers: [] as CustomerRow[],
    filteredCustomers: [] as CustomerRow[],
    search: '',
    customersLoaded: false,
    listError: '',
    createOpen: false,
    createName: '',
    createAliases: '',
    createError: '',
    selectedCustomer: null as { id: string; name: string } | null,
    detailAliases: [] as AliasView[],
    detailPrices: [] as PriceRow[],
    detailHistory: [] as HistoryRow[],
    detailLoaded: false,
    failedDetailId: '',
    detailError: '',
    newAlias: '',
    aliasError: '',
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
  },
  aliases: [] as AliasListItem[],
  session: '',
  generation: 0,
  searchRun: 0,

  resetAccount() {
    this.generation++;
    this.searchRun++;
    this.session = agentSession.token;
    this.aliases = [];
    const disabledMessage = agentSession.disabledMessage;
    this.setData({ signedIn: false, busy: false, error: '', authGate: disabledMessage ? 'disabled' : '', disabledMessage,
      customers: [], filteredCustomers: [], customersLoaded: false, search: '', listError: '',
      selectedCustomer: null, detailAliases: [], detailPrices: [], detailHistory: [], detailLoaded: false,
      failedDetailId: '', detailError: '', createOpen: false, createName: '', createAliases: '', createError: '',
      newAlias: '', aliasError: '', priceModalOpen: false, priceResults: [], selectedVariant: null,
      priceSearch: '', priceSearching: false, priceProduct: '', priceBrand: '', priceSpecification: '',
      priceUnit: '', priceValue: '', priceError: '', editingPriceId: '', priceValueFocus: false });
  },

  onUnload() {
    this.generation++;
    this.searchRun++;
    this.aliases = [];
  },

  onShow(): Promise<void> | undefined {
    if (agentSession.token !== this.session || !agentSession.token) this.resetAccount();
    if (!agentSession.token) return;
    this.setData({ signedIn: true, authGate: '', disabledMessage: '', error: '' });
    if (!this.data.busy) return this.run(() => this.loadList());
  },

  async run(action: () => Promise<void>) {
    if (this.data.busy) return;
    const generation = this.generation;
    this.setData({ busy: true, error: '' });
    try { await action(); }
    catch (error) { if (generation === this.generation && this.session === agentSession.token) this.showError(error); }
    finally { if (generation === this.generation) this.setData({ busy: false }); }
  },

  showError(error: unknown) {
    if (error instanceof WorkspaceError && error.status === 403 && error.code === 'account_disabled') {
      const disabledMessage = error.message || '当前账号已暂停使用，请联系管理员';
      clearAgentSession(disabledMessage);
      this.resetAccount();
      if (typeof wx.switchTab === 'function') wx.switchTab({ url: '/pages/agent/index' });
      return;
    }
    if (error instanceof WorkspaceError && error.status === 401) {
      clearAgentSession();
      this.resetAccount();
      this.setData({ error: '登录已失效，请重新登录。' });
      return;
    }
    this.setData({ error: errorMessage(error) });
  },

  applyFilter(customers: CustomerRow[], search: string): CustomerRow[] {
    const term = search.trim().toLowerCase();
    if (!term) return customers;
    const matches = new Map<string, string>();
    for (const { customerId, alias } of this.aliases) {
      if (!matches.has(customerId) && alias.toLowerCase().includes(term)) matches.set(customerId, alias);
    }
    return customers.flatMap(customer => {
      const matchedAlias = matches.get(customer.id);
      if (matchedAlias) return [{ ...customer, matchedAlias }];
      return customer.name.toLowerCase().includes(term) ? [customer] : [];
    });
  },

  async loadList(): Promise<void> {
    const token = agentSession.token;
    if (!token) return;
    const generation = this.generation;
    // 叫法按客户 ID 归属，同名店不能互借叫法。普通读取失败保留上次结果。
    const [list, aliases] = await Promise.all([
      workspaceRequest('GET', '/customers', token).catch(error => ({ error })),
      workspaceRequest('GET', '/customer-aliases', token).catch(error => ({ error })),
    ]);
    if (generation !== this.generation || token !== agentSession.token) return;
    for (const result of [list, aliases]) {
      if ('error' in result && result.error instanceof WorkspaceError &&
        (result.error.status === 401 || result.error.status === 403 && result.error.code === 'account_disabled')) throw result.error;
    }
    if ('aliases' in aliases) this.aliases = aliases.aliases;
    const customers = 'customers' in list ? list.customers.map(customerRow) : this.data.customers;
    this.setData({ customers, filteredCustomers: this.applyFilter(customers, this.data.search),
      customersLoaded: 'customers' in list || this.data.customersLoaded,
      listError: 'error' in list ? errorMessage(list.error) : 'error' in aliases ? '叫法没加载出来，仍可按店名搜索' : '' });
  },

  retryLoad(): Promise<void> | undefined {
    if (!agentSession.token || this.data.busy) return;
    return this.run(() => this.loadList());
  },

  onSearchInput(event: WechatMiniprogram.Input) {
    const search = event.detail.value;
    this.setData({ search, filteredCustomers: this.applyFilter(this.data.customers, search) });
  },

  clearSearch(): void {
    if (this.data.busy) return;
    this.setData({ search: '', filteredCustomers: this.applyFilter(this.data.customers, '') });
  },

  openCreate(): void {
    if (this.data.busy) return;
    this.setData({ createOpen: true, createName: '', createAliases: '', createError: '' });
  },

  closeCreate(): void {
    if (this.data.busy) return;
    this.setData({ createOpen: false, createError: '' });
  },

  inputCreateName(event: WechatMiniprogram.Input) {
    this.setData({ createName: event.detail.value, createError: '' });
  },

  clearCreateName(): void {
    if (this.data.busy) return;
    this.setData({ createName: '', createError: '' });
  },

  inputCreateAliases(event: WechatMiniprogram.Input) {
    this.setData({ createAliases: event.detail.value, createError: '' });
  },

  splitAliases(text: string): string[] {
    const seen = new Set<string>();
    const aliases: string[] = [];
    for (const piece of text.split(/[,，\n]/)) {
      const alias = piece.trim();
      if (!alias || seen.has(alias)) continue;
      seen.add(alias);
      aliases.push(alias);
    }
    return aliases.slice(0, 20);
  },

  submitCreate(): Promise<void> | undefined {
    if (this.data.busy) return;
    const name = this.data.createName.trim();
    if (!name) {
      this.setData({ createError: '请输入正式店名' });
      return;
    }
    const aliases = this.splitAliases(this.data.createAliases);
    const token = agentSession.token;
    if (!token) return;
    return this.run(async () => {
      const generation = this.generation;
      try {
        const result = await workspaceRequest('POST', '/customers',
          token, { requestId: newId(), name, ...(aliases.length ? { aliases } : {}) });
        if (generation !== this.generation || token !== agentSession.token) return;
        this.setData({ createOpen: false, createName: '', createAliases: '', createError: '' });
        await this.loadList();
        await this.readDetail(result.customer.id);
      } catch (error) {
        if (error instanceof WorkspaceError && error.code === 'customer_already_exists') {
          await this.loadList();
          if (generation !== this.generation || token !== agentSession.token) return;
          const term = name.toLowerCase();
          const existing = this.data.customers.find(customer => customer.name.toLowerCase() === term);
          if (existing) {
            this.setData({ createOpen: false, createName: '', createAliases: '', createError: '' });
            await this.readDetail(existing.id);
            return;
          }
          this.setData({ createError: error.message || '已有同名客户，请直接打开维护' });
          return;
        }
        if (error instanceof WorkspaceError && ((error.status === 403 && error.code === 'account_disabled') || error.status === 401)) {
          throw error;
        }
        this.setData({ createError: errorMessage(error) });
      }
    });
  },

  openCustomer(event: WechatMiniprogram.TouchEvent): Promise<void> | undefined {
    const id = String(event.currentTarget.dataset.id ?? '');
    if (!id || this.data.busy) return;
    return this.run(() => this.readDetail(id));
  },

  async readDetail(id: string): Promise<void> {
    const token = agentSession.token;
    if (!token) return;
    const generation = this.generation;
    try {
      const detail = await workspaceRequest('GET', `/customers/${encodeURIComponent(id)}`, token);
      if (generation !== this.generation || token !== agentSession.token) return;
      this.setData({
        selectedCustomer: detail.customer,
        detailAliases: (detail.aliases ?? []).map(alias => ({ ...alias })),
        detailPrices: (detail.regularPrices ?? []).map(priceRow),
        detailHistory: (detail.recentHistory ?? []).map(historyRow),
        detailLoaded: true, failedDetailId: '', detailError: '', newAlias: '', aliasError: '',
      });
    } catch (error) {
      if (generation !== this.generation || token !== agentSession.token) return;
      if (error instanceof WorkspaceError && ((error.status === 403 && error.code === 'account_disabled') || error.status === 401)) {
        throw error;
      }
      this.setData({ failedDetailId: id, detailError: errorMessage(error) });
    }
  },

  backToList(): void {
    if (this.data.busy) return;
    this.setData({ selectedCustomer: null, detailLoaded: false, failedDetailId: '', detailError: '', newAlias: '', aliasError: '',
      detailAliases: [], detailPrices: [], detailHistory: [], priceModalOpen: false, priceError: '',
      priceValueFocus: false });
  },

  goAssistant(): void {
    if (typeof wx.switchTab === 'function') wx.switchTab({ url: '/pages/agent/index' });
  },

  noop(): void {
    // 阻止弹层内容点击冒泡到遮罩。
  },

  retryDetail(): Promise<void> | undefined {
    const id = this.data.failedDetailId || this.data.selectedCustomer?.id;
    if (!id || this.data.busy || !agentSession.token) return;
    return this.run(() => this.readDetail(id));
  },

  inputNewAlias(event: WechatMiniprogram.Input) {
    this.setData({ newAlias: event.detail.value, aliasError: '' });
  },

  clearNewAlias(): void {
    if (this.data.busy) return;
    this.setData({ newAlias: '', aliasError: '' });
  },

  addAlias(): Promise<void> | undefined {
    const customer = this.data.selectedCustomer;
    const alias = this.data.newAlias.trim();
    if (!customer || this.data.busy) return;
    if (!alias) {
      this.setData({ aliasError: '请先输入微信群名或常用叫法' });
      return;
    }
    return this.run(() => this.bindAlias(customer.id, alias, false));
  },

  async bindAlias(customerId: string, alias: string, allowRebind: boolean): Promise<void> {
    const token = agentSession.token;
    if (!token) return;
    try {
      await workspaceRequest('POST', `/customers/${encodeURIComponent(customerId)}/aliases`, token,
        { requestId: newId(), alias, allowRebind });
      await this.readDetail(customerId);
      await this.loadList();
      this.setData({ newAlias: '', aliasError: '' });
      if (typeof wx.showToast === 'function') wx.showToast({ title: '已添加叫法', icon: 'success' });
    } catch (error) {
      if (error instanceof WorkspaceError && error.code === 'customer_alias_conflict' && !allowRebind) {
        const confirm = await new Promise<boolean>(resolve => {
          if (typeof wx.showModal !== 'function') { resolve(false); return; }
          wx.showModal({
            title: '叫法已被占用',
            content: `「${alias}」已关联其他客户，确认换绑到当前客户吗？`,
            confirmText: '确认换绑',
            success: ({ confirm: accepted }) => resolve(Boolean(accepted)),
            fail: () => resolve(false),
          });
        });
        if (confirm && token === agentSession.token && this.data.selectedCustomer?.id === customerId) {
          await this.bindAlias(customerId, alias, true);
          return;
        }
        this.setData({ aliasError: '该叫法已关联其他客户，未换绑' });
        return;
      }
      if (error instanceof WorkspaceError && ((error.status === 403 && error.code === 'account_disabled') || error.status === 401)) {
        throw error;
      }
      this.setData({ aliasError: errorMessage(error) });
    }
  },

  unbindAlias(event: WechatMiniprogram.TouchEvent): void {
    const customer = this.data.selectedCustomer;
    const alias = String(event.currentTarget.dataset.alias ?? '');
    if (!customer || !alias || this.data.busy) return;
    const token = agentSession.token;
    if (typeof wx.showModal !== 'function') { this.setData({ aliasError: '确认框打开失败，请重试。' }); return; }
    wx.showModal({
      title: '解绑叫法',
      content: `解绑后再说「${alias}」不会自动认成${customer.name}。`,
      confirmText: '确认解绑',
      success: ({ confirm }) => { if (confirm && token === agentSession.token && this.data.selectedCustomer?.id === customer.id) void this.unbind(alias); },
      fail: () => this.setData({ aliasError: '确认框打开失败，请重试。' }),
    });
  },

  unbind(alias: string): Promise<void> | undefined {
    const customer = this.data.selectedCustomer;
    const token = agentSession.token;
    if (!customer || !token || this.data.busy) return;
    return this.run(async () => {
      await workspaceRequest('POST', '/customer-aliases/unbind', token, { requestId: newId(), alias });
      await this.readDetail(customer.id);
      await this.loadList();
      if (typeof wx.showToast === 'function') wx.showToast({ title: '已解绑叫法', icon: 'success' });
    });
  },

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
    if (!token) return;
    const run = ++this.searchRun;
    this.setData({ priceSearching: true });
    try {
      const result = await workspaceRequest('GET',
        `/catalog/search?q=${encodeURIComponent(term.trim())}`, token);
      if (run !== this.searchRun || token !== agentSession.token) return;
      this.setData({ priceResults: (result.variants ?? []).map(catalogRow), priceSearching: false });
    } catch (error) {
      if (run !== this.searchRun || token !== agentSession.token) return;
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
    if (!customer || !token || this.data.busy) return;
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
    return this.run(async () => {
      const generation = this.generation;
      try {
        await workspaceRequest('POST', `/customers/${encodeURIComponent(customer.id)}/prices`, token, body);
        if (generation !== this.generation || token !== agentSession.token) return;
        this.setData({ priceModalOpen: false, priceError: '', priceValueFocus: false });
        await this.readDetail(customer.id);
        await this.loadList();
        if (typeof wx.showToast === 'function') wx.showToast({ title: '已保存客户价格', icon: 'success' });
      } catch (error) {
        if (error instanceof WorkspaceError && ((error.status === 403 && error.code === 'account_disabled') || error.status === 401)) {
          throw error;
        }
        this.setData({ priceError: errorMessage(error) });
      }
    });
  },

  deletePrice(event: WechatMiniprogram.TouchEvent): void {
    const customer = this.data.selectedCustomer;
    const id = String(event.currentTarget.dataset.id ?? '');
    const label = String(event.currentTarget.dataset.label ?? '这条客户价格');
    if (!customer || !id || this.data.busy) return;
    if (typeof wx.showModal !== 'function') { void this.removePrice(id); return; }
    wx.showModal({
      title: '删除客户价格',
      content: `删除后「${label}」不再按客户价格带出，确认删除吗？`,
      confirmText: '确认删除',
      success: ({ confirm }) => { if (confirm) void this.removePrice(id); },
      fail: () => this.setData({ detailError: '确认框打开失败，请重试。' }),
    });
  },

  removePrice(priceId: string): Promise<void> | undefined {
    const customer = this.data.selectedCustomer;
    const token = agentSession.token;
    if (!customer || !token || this.data.busy) return;
    return this.run(async () => {
      const requestId = newId();
      await workspaceRequest('DELETE',
        `/customers/${encodeURIComponent(customer.id)}/prices/${encodeURIComponent(priceId)}?requestId=${encodeURIComponent(requestId)}`,
        token);
      await this.readDetail(customer.id);
      await this.loadList();
      if (typeof wx.showToast === 'function') wx.showToast({ title: '已删除客户价格', icon: 'success' });
    });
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
    return this.run(async () => {
      const generation = this.generation;
      try {
        await workspaceRequest('POST', `/customers/${encodeURIComponent(customer.id)}/prices`, token, body);
        if (generation !== this.generation || token !== agentSession.token) return;
        await this.readDetail(customer.id);
        await this.loadList();
        if (typeof wx.showToast === 'function') wx.showToast({ title: '已更新客户价格', icon: 'success' });
      } catch (error) {
        if (error instanceof WorkspaceError && ((error.status === 403 && error.code === 'account_disabled') || error.status === 401)) {
          throw error;
        }
        this.setData({ detailError: errorMessage(error) });
      }
    });
  },
});
