import type { AgentTurn, DeliveryCardState, DeliveryProposal } from '../../core/agent';
import { money } from '../../core/orders';
import { localDay } from '../../core/settlement';
import type { TripHistoryRow } from '../../core/trips';
import { agentSession, clearAgentSession } from '../../services/agent-session';
import { WorkspaceError, workspaceRequest } from '../../services/workspace';
import { amountLabel, errorMessage, tripView } from '../order-view';
import { formalTripView, FormalView } from '../workspace/trip-view';

type HistoryTab = 'delivery' | 'picking' | 'turns';
type HistoryTurnView = {
  id: string;
  text: string;
  pictures: number;
  changes: string[];
  undone: boolean;
  questions: string[];
  previewLabel: string;
  deliverySummary: { customer: string; edits: DeliveryProposal['edits']; totalLabel: string; outcome: string } | null;
  reply: string;
};

function present(row: TripHistoryRow) {
  const date = new Date(row.issuedAt);
  const allPending = row.pendingPrices > 0 && row.pendingPrices >= row.lines && row.totalCents === 0;
  const deliveredAll = row.customers > 0 && row.delivered >= row.customers;
  return { ...row, time: localDay(date) + ' ' +
    [date.getHours(), date.getMinutes()].map(value => String(value).padStart(2, '0')).join(':'),
    total: allPending ? '待补价' : amountLabel(row.totalCents, row.pendingPrices, '送货金额'),
    allPending,
    amountDisplay: allPending ? '待补价' : '¥' + money(row.totalCents),
    pendingNote: row.pendingPrices > 0 && !allPending ? `另有 ${row.pendingPrices} 样待补价` : '',
    statusLabel: row.current ? '进行中' : (deliveredAll ? '已全部送达' : '未送完'),
    statusTone: row.current ? 'current' : (deliveredAll ? 'done' : 'pending') };
}

function syncTitle(title: string) {
  wx.setNavigationBarTitle?.({ title });
}

function proposalAmount(proposal: DeliveryProposal) {
  const pending = proposal.pendingPriceNames?.length ?? 0;
  if (!pending) return '¥' + money(proposal.totalCents);
  // 提案仅记录改动行，没有完整行数。零额时有实收 0 的证据才展示已算零元。
  if (proposal.totalCents || proposal.edits.some(edit => edit.receivedQuantity === 0)) {
    return amountLabel(proposal.totalCents, pending, '预计应收');
  }
  return `${pending} 项待补价`;
}

function historyTurnView(turn: AgentTurn): HistoryTurnView {
  const changes: string[] = [];
  const questions: string[] = [];
  let undone = false;
  let previewLabel = '';
  let proposal: DeliveryProposal | null = null;
  let applied: DeliveryCardState | null = null;
  let reply = '';
  for (const event of turn.events) {
    if (event.kind === 'change') changes.push(...event.payload.lines);
    if (event.kind === 'undo') undone = true;
    if (event.kind === 'questions') questions.push(...event.payload.questions.map(question =>
      question.customer ? `${question.customer}：${question.text}` : question.text));
    if (event.kind === 'preview') {
      const preview = event.payload.preview;
      const allPending = preview.customers.every(shop => shop.items.every(line => line.amountCents === null));
      previewLabel = '送货单预览 · ' + (allPending ? '待补价' : tripView(preview).totalLabel);
    }
    if (event.kind === 'delivery_proposal') proposal = event.payload;
    if (event.kind === 'delivery_applied') applied = event.payload.status;
    if (event.kind === 'end') reply = event.payload.text;
  }
  const outcome = applied === 'completed' ? '已确认送达' : applied === 'saved' ? '已保存修改'
    : applied === 'cancelled' ? '已取消' : '未执行';
  return {
    id: turn.id, text: turn.text, pictures: turn.materialIds.length, changes, undone, questions, previewLabel,
    deliverySummary: proposal ? { customer: proposal.customer, edits: proposal.edits,
      totalLabel: proposalAmount(proposal), outcome } : null,
    reply: changes.length && (reply === '订单本已更新。' || reply === '草稿已更新。') ? '' : reply,
  };
}

Page({
  data: { standalone: false, signedIn: false, busy: false, error: '', trips: [] as ReturnType<typeof present>[], nextBefore: '',
    formal: null as FormalView | null, onTripTab: false, selectedTime: '', historyTab: 'delivery' as HistoryTab,
    selectedShopId: '', selectedShop: null as FormalView['deliveryRows'][number] | null,
    tripTurns: [] as HistoryTurnView[], turnsLoadedId: '', turnsLoading: false },
  generation: 0,
  token: '',
  retryRead: null as (() => Promise<void>) | null,

  onLoad() {
    this.setData({ standalone: typeof getCurrentPages === 'function' && getCurrentPages().length === 1 });
  },

  onUnload() {
    this.generation++;
    this.token = '';
    this.retryRead = null;
  },

  resetSession(token: string, error = '') {
    this.generation++;
    this.retryRead = null;
    this.token = token;
    this.setData({ signedIn: !!token, trips: [], nextBefore: '', formal: null, error, busy: false, turnsLoading: false,
      selectedTime: '', historyTab: 'delivery', selectedShopId: '', selectedShop: null, tripTurns: [], turnsLoadedId: '' });
    syncTitle('历史');
  },

  goProfile() { wx.switchTab({ url: '/pages/profile/index' }); },

  onShow(): Promise<void> | undefined {
    const token = agentSession.token;
    if (token !== this.token || !token) this.resetSession(token, agentSession.disabledMessage);
    if (!token) return;
    const id = this.data.formal?.id;
    return id ? this.loadTrip(id) : this.loadList();
  },

  goAssistant(): void { wx.switchTab({ url: '/pages/agent/index' }); },

  retryHistory() {
    if (this.data.error && !this.data.busy && this.token === agentSession.token) return this.retryRead?.();
  },

  async run(action: (current: () => boolean, token: string) => Promise<void>, retry: () => Promise<void>) {
    const token = agentSession.token;
    if (!token || this.token !== token || this.data.busy) return;
    const generation = this.generation;
    const current = () => token === agentSession.token && generation === this.generation;
    this.retryRead = null;
    this.setData({ busy: true, error: '' });
    try { await action(current, token); }
    catch (error) {
      if (!current()) return;
      if (error instanceof WorkspaceError && error.status === 401) {
        clearAgentSession();
        this.resetSession('', '登录已失效，请重新登录。');
      } else if (error instanceof WorkspaceError && error.status === 403 && error.code === 'account_disabled') {
        const disabledMessage = error.message || '当前账号已暂停使用，请联系管理员';
        clearAgentSession(disabledMessage);
        this.resetSession('', disabledMessage);
      } else {
        this.retryRead = retry;
        this.setData({ error: errorMessage(error) });
      }
    } finally { if (current()) this.setData({ busy: false }); }
  },

  loadList(before = ''): Promise<void> {
    return this.run(async (current, token) => {
      const page = await workspaceRequest('GET', `/trips?limit=20${before ? `&before=${before}` : ''}`, token);
      if (!current()) return;
      this.setData({ trips: [...(before ? this.data.trips : []), ...page.trips.map(present)], nextBefore: page.nextBefore ?? '' });
      syncTitle('历史');
    }, () => this.loadList(before));
  },

  loadMore() { if (this.data.nextBefore) return this.loadList(this.data.nextBefore); },

  openTrip(event: WechatMiniprogram.TouchEvent) {
    if (this.data.busy) return;
    const id = String(event.currentTarget.dataset.id ?? '');
    const trip = this.data.trips.find(item => item.id === id);
    if (!trip) return;
    this.setData({ selectedTime: trip.time, formal: null, historyTab: 'delivery', selectedShopId: '',
      selectedShop: null, tripTurns: [], turnsLoadedId: '', error: '' });
    return this.loadTrip(id);
  },

  async loadTrip(id: string): Promise<void> {
    const generation = this.generation;
    await this.run(async (current, token) => {
      const result = await workspaceRequest('GET', `/trips/${id}`, token);
      if (!current()) return;
      const formal = formalTripView(result);
      const selectedShop = formal.deliveryRows.find(row => row.id === this.data.selectedShopId) ?? null;
      this.setData({ formal, selectedShopId: selectedShop?.id ?? '', selectedShop });
    }, () => this.loadTrip(id));
    if (generation !== this.generation || this.token !== agentSession.token || this.data.error || this.data.formal?.id !== id) return;
    syncTitle(this.data.historyTab === 'delivery' && this.data.selectedShop ? '门店送货单' : '趟次档案');
    if (this.data.historyTab === 'turns') await this.loadTurns(id);
  },

  switchHistoryTab(event: WechatMiniprogram.TouchEvent) {
    const tab = String(event.currentTarget.dataset.tab ?? '') as HistoryTab;
    if (tab !== 'delivery' && tab !== 'picking' && tab !== 'turns') return;
    this.setData({ historyTab: tab });
    syncTitle(tab === 'delivery' && this.data.selectedShop ? '门店送货单' : '趟次档案');
    const id = this.data.formal?.id;
    if (tab === 'turns' && id && this.data.turnsLoadedId !== id) return this.loadTurns(id);
  },

  async loadTurns(tripId: string): Promise<void> {
    if (this.data.busy) return;
    const generation = this.generation;
    this.setData({ turnsLoading: true });
    try {
      await this.run(async (current, token) => {
        const result = await workspaceRequest('GET', `/trips/${tripId}/turns`, token);
        if (!current()) return;
        this.setData({ tripTurns: result.turns.map(historyTurnView), turnsLoadedId: tripId });
      }, () => this.loadTurns(tripId));
    } finally {
      if (generation === this.generation && this.token === agentSession.token) this.setData({ turnsLoading: false });
    }
  },

  openHistoryShop(event: WechatMiniprogram.TouchEvent) {
    const sheetId = String(event.currentTarget.dataset.sheetId ?? '');
    const shop = this.data.formal?.deliveryRows.find(row => row.id === sheetId);
    if (shop) {
      this.setData({ selectedShopId: sheetId, selectedShop: shop });
      syncTitle('门店送货单');
    }
  },

  closeHistoryShop() {
    this.setData({ selectedShopId: '', selectedShop: null });
    if (this.data.formal) syncTitle('趟次档案');
  },

  backToList() {
    if (this.data.busy) return;
    this.retryRead = null;
    this.setData({ formal: null, selectedTime: '', historyTab: 'delivery', selectedShopId: '',
      selectedShop: null, tripTurns: [], turnsLoadedId: '', error: '' });
    syncTitle('历史');
  },
});
