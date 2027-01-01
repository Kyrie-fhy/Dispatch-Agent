import type {
  AliasListItem, CustomerAliasItem, CustomerSummary,
} from '../../core/api-types';
import { normalizeMemoryText, type CustomerAlias } from '../../core/memory';
import { agentSession, clearAgentSession } from '../../services/agent-session';
import { newId } from '../../services/ids';
import { WorkspaceError, workspaceRequest } from '../../services/workspace';
import { errorMessage } from '../order-view';
import { priceData, priceEditor, priceRow, historyRow, shortDate } from './prices';

type CustomerRow = CustomerSummary & { matchedAlias?: string; meta: string; deliveredText: string };

function authError(error: unknown) {
  return error instanceof WorkspaceError && (error.status === 401 || error.status === 403 && error.code === 'account_disabled');
}

function customerRow(customer: CustomerSummary): CustomerRow {
  return {
    ...customer,
    meta: `已记 ${customer.aliasCount} 条叫法 · ${customer.regularPriceCount} 项商品价格`,
    deliveredText: customer.lastDeliveredAt ? `${shortDate(customer.lastDeliveredAt)} 送过` : '',
  };
}

function initialData() {
  return {
    signedIn: false,
    busy: false,
    error: '',
    authGate: '' as '' | 'disabled',
    disabledMessage: '',
    customers: [] as CustomerRow[],
    filteredCustomers: [] as CustomerRow[],
    search: '',
    customersLoaded: false,
    listError: '', aliasError: '',
    createOpen: false,
    createName: '',
    createAliases: '',
    createError: '',
    selectedCustomer: null as { id: string; name: string } | null,
    detailAliases: [] as CustomerAliasItem[],
    ...priceData,
    detailLoaded: false,
    failedDetailId: '',
    detailError: '',
    newAlias: '',
    aliasInputError: '',
  };
}

Page({
  data: initialData(),
  aliases: [] as AliasListItem[],
  session: '',
  generation: 0,
  unloaded: false,
  searchRun: 0,

  resetAccount() {
    this.generation++;
    this.searchRun++;
    this.session = agentSession.token;
    this.aliases = [];
    const disabledMessage = agentSession.disabledMessage;
    this.setData({ ...initialData(), authGate: disabledMessage ? 'disabled' : '', disabledMessage });
  },

  onUnload() {
    this.unloaded = true;
    this.generation++;
    this.searchRun++;
    this.aliases = [];
  },

  onShow(): Promise<void> | undefined {
    if (this.unloaded) return;
    if (agentSession.token !== this.session || !agentSession.token) this.resetAccount();
    if (!agentSession.token) return;
    this.setData({ signedIn: true, authGate: '', disabledMessage: '', error: '' });
    if (!this.data.busy) return this.run(() => this.loadList());
  },

  // 读写链和原生确认回调共用发起时的归属，不能在等待后重新借用当前账号。
  current(checkTarget = true) {
    const { generation, session } = this;
    const id = this.data.selectedCustomer?.id;
    return () => !!session && !this.unloaded && generation === this.generation && session === agentSession.token &&
      (!checkTarget || id === this.data.selectedCustomer?.id);
  },

  async run(action: () => Promise<void>) {
    const current = this.current(!!this.data.selectedCustomer);
    if (this.data.busy || !current()) return;
    this.setData({ busy: true, error: '' });
    try { await action(); }
    catch (error) { if (current()) this.showError(error); }
    finally { if (current()) this.setData({ busy: false }); }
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
    const term = normalizeMemoryText(search);
    if (!term) return customers;
    const matches = new Map<string, string>();
    for (const { customerId, alias } of this.aliases) {
      if (!matches.has(customerId) && normalizeMemoryText(alias).includes(term)) matches.set(customerId, alias);
    }
    return customers.flatMap(customer => {
      const matchedAlias = matches.get(customer.id);
      if (matchedAlias) return [{ ...customer, matchedAlias }];
      return normalizeMemoryText(customer.name).includes(term) ? [customer] : [];
    });
  },

  async loadList(only?: 'customers' | 'aliases'): Promise<void> {
    const current = this.current();
    if (!current()) return;
    const [list, aliases] = await Promise.all([
      only === 'aliases' ? null : workspaceRequest('GET', '/customers', this.session).catch(error => ({ error })),
      only === 'customers' ? null : workspaceRequest('GET', '/customer-aliases', this.session).catch(error => ({ error })),
    ]);
    if (!current()) return;
    for (const result of [list, aliases]) {
      if (result && 'error' in result && authError(result.error)) throw result.error;
    }
    if (aliases && 'aliases' in aliases) this.aliases = aliases.aliases;
    const customers = list && 'customers' in list ? list.customers.map(customerRow) : this.data.customers;
    this.setData({ customers, filteredCustomers: this.applyFilter(customers, this.data.search),
      customersLoaded: this.data.customersLoaded || !!list && 'customers' in list,
      listError: !list ? this.data.listError : 'error' in list ? errorMessage(list.error) : '',
      aliasError: !aliases ? this.data.aliasError : 'error' in aliases ? '叫法没加载出来' : '' });
  },

  retryLoad() {
    return this.run(() => this.loadList(this.data.listError ? 'customers' : undefined));
  },

  retryAliases() {
    return this.run(() => this.loadList('aliases'));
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
    const current = this.current();
    if (this.data.busy || !current()) return;
    const name = this.data.createName.trim();
    if (!name) {
      this.setData({ createError: '请输入正式店名' });
      return;
    }
    const aliases = this.splitAliases(this.data.createAliases);
    return this.run(async () => {
      try {
        const result = await workspaceRequest('POST', '/customers',
          this.session, { requestId: newId(), name, ...(aliases.length ? { aliases } : {}) });
        if (!current()) return;
        for (const item of result.aliases || []) this.updateAlias(item.alias, item, result.customer.name);
        this.setData({ createOpen: false, createName: '', createAliases: '', createError: '' });
        await this.loadList();
        if (current()) await this.readDetail(result.customer.id);
      } catch (error) {
        if (!current()) return;
        if (error instanceof WorkspaceError && error.code === 'customer_already_exists') {
          await this.loadList();
          if (!current()) return;
          const term = normalizeMemoryText(name);
          const existing = this.data.customers.find(customer => normalizeMemoryText(customer.name) === term);
          if (existing) {
            this.setData({ createOpen: false, createName: '', createAliases: '', createError: '' });
            await this.readDetail(existing.id);
            return;
          }
          this.setData({ createError: error.message || '已有同名客户，请直接打开维护' });
          return;
        }
        if (authError(error)) {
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
    const current = this.current();
    if (!current() || this.data.selectedCustomer && this.data.selectedCustomer.id !== id) return;
    try {
      const detail = await workspaceRequest('GET', `/customers/${encodeURIComponent(id)}`, this.session);
      if (!current()) return;
      if (detail.customer.id !== id) throw new Error('客户资料有变动，请重试');
      this.setData({
        selectedCustomer: detail.customer,
        detailAliases: (detail.aliases ?? []).map(alias => ({ ...alias })),
        detailPrices: (detail.regularPrices ?? []).map(priceRow),
        detailHistory: (detail.recentHistory ?? []).map(historyRow),
        detailLoaded: true, failedDetailId: '', detailError: '', newAlias: '', aliasInputError: '',
      });
    } catch (error) {
      if (!current()) return;
      if (authError(error)) {
        throw error;
      }
      this.setData({ failedDetailId: id, detailError: errorMessage(error) });
    }
  },

  backToList(): void {
    if (this.data.busy) return;
    this.generation++;
    this.searchRun++;
    this.setData({ selectedCustomer: null, detailLoaded: false, failedDetailId: '', detailError: '', newAlias: '', aliasInputError: '',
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
    this.setData({ newAlias: event.detail.value, aliasInputError: '' });
  },

  clearNewAlias(): void {
    if (this.data.busy) return;
    this.setData({ newAlias: '', aliasInputError: '' });
  },

  addAlias(): Promise<void> | undefined {
    const customer = this.data.selectedCustomer;
    const alias = this.data.newAlias.trim();
    const current = this.current();
    if (!customer || this.data.busy || !current()) return;
    if (!alias) {
      this.setData({ aliasInputError: '请先输入微信群名或常用叫法' });
      return;
    }
    return this.run(() => this.bindAlias(customer.id, alias, false));
  },

  updateAlias(raw: string, item?: CustomerAlias, name?: string) {
    const key = normalizeMemoryText(raw);
    this.aliases = this.aliases.filter(a => normalizeMemoryText(a.alias) !== key);
    if (item) this.aliases.push({ ...item, canonicalName: name || this.data.selectedCustomer?.name || '' });
    this.setData({ filteredCustomers: this.applyFilter(this.data.customers, this.data.search) });
  },

  async refreshCustomer(current: () => boolean, title: string) {
    if (!current() || !this.data.selectedCustomer) return;
    await this.readDetail(this.data.selectedCustomer.id);
    if (!current()) return;
    await this.loadList();
    if (current()) wx.showToast?.({ title, icon: 'success' });
  },

  async bindAlias(customerId: string, alias: string, allowRebind: boolean): Promise<void> {
    const current = this.current();
    if (!current() || customerId !== this.data.selectedCustomer?.id) return;
    try {
      const result: { alias: CustomerAlias } = await workspaceRequest('POST',
        `/customers/${encodeURIComponent(customerId)}/aliases`, this.session, { requestId: newId(), alias, allowRebind });
      if (!current()) return;
      const item = result.alias || { customerId, alias, normalizedAlias: normalizeMemoryText(alias) };
      this.updateAlias(item.alias, item);
      this.setData({ newAlias: '', aliasInputError: '' });
      await this.refreshCustomer(current, '已添加叫法');
    } catch (error) {
      if (!current()) return;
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
        if (!current()) return;
        if (confirm) {
          await this.bindAlias(customerId, alias, true);
          return;
        }
        this.setData({ aliasInputError: '该叫法已关联其他客户，未换绑' });
        return;
      }
      if (authError(error)) {
        throw error;
      }
      this.setData({ aliasInputError: errorMessage(error) });
    }
  },

  unbindAlias(event: WechatMiniprogram.TouchEvent): void {
    const customer = this.data.selectedCustomer;
    const alias = String(event.currentTarget.dataset.alias ?? '');
    if (!customer || !alias || this.data.busy) return;
    const current = this.current();
    if (!current()) return;
    if (typeof wx.showModal !== 'function') { this.setData({ aliasInputError: '确认框打开失败，请重试。' }); return; }
    wx.showModal({
      title: '解绑叫法',
      content: `解绑后再说「${alias}」不会自动认成${customer.name}。`,
      confirmText: '确认解绑',
      success: ({ confirm }) => { if (confirm && current()) void this.unbind(alias); },
      fail: () => { if (current()) this.setData({ aliasInputError: '确认框打开失败，请重试。' }); },
    });
  },

  unbind(alias: string): Promise<void> | undefined {
    const customer = this.data.selectedCustomer;
    if (!customer || this.data.busy) return;
    return this.run(async () => {
      const current = this.current();
      try {
        const result: { removed: CustomerAlias | null } = await workspaceRequest('POST',
          '/customer-aliases/unbind', this.session, { requestId: newId(), alias });
        if (!current()) return;
        this.updateAlias(result.removed?.alias || alias);
        await this.refreshCustomer(current, '已解绑叫法');
      } catch (error) {
        if (current()) throw error;
      }
    });
  },

  writePrice(action: () => Promise<unknown>, title: string, editing = false) {
    return this.run(async () => {
      const current = this.current();
      try {
        await action();
        if (!current()) return;
        if (editing) this.setData({ priceModalOpen: false, priceError: '', priceValueFocus: false });
        await this.refreshCustomer(current, title);
      } catch (error) {
        if (!current()) return;
        if (authError(error)) throw error;
        this.setData(editing ? { priceError: errorMessage(error) } : { detailError: errorMessage(error) });
      }
    });
  },

  ...priceEditor,
});
