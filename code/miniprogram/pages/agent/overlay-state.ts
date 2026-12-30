export const ORDER_SHEET_SETTLE_MS = 320;
export const ORDER_SHEET_CLOSE_MS = 240;
export const TOP_SHEET_CLOSE_MS = 220;
export const PRICE_EDIT_FOCUS_MS = 300;
export const TEMP_NOTICE_MS = 4000;
export const DRAWER_HIGHLIGHT_MS = 1600;
export const UNDO_DELETE_MS = 4500;
export const POLL_INTERVAL_MS = 650;

export type AgentTimerKey =
  | 'poll'
  | 'orderSheet'
  | 'customerSheetClose'
  | 'linkPartySheetClose'
  | 'priceEditSheetClose'
  | 'priceEditFocus'
  | 'lineEditSheetClose'
  | 'notice'
  | 'drawerHighlight'
  | 'undoDelete';

export const OVERLAY_TIMER_KEYS: readonly AgentTimerKey[] = [
  'orderSheet',
  'customerSheetClose',
  'linkPartySheetClose',
  'priceEditSheetClose',
  'priceEditFocus',
  'lineEditSheetClose',
];

export const NON_POLL_TIMER_KEYS: readonly AgentTimerKey[] = [
  ...OVERLAY_TIMER_KEYS,
  'notice',
  'drawerHighlight',
  'undoDelete',
];

export interface TimerRegistry {
  set(key: AgentTimerKey, fn: () => void, ms: number): void;
  clear(key: AgentTimerKey): void;
  clearGroup(keys: readonly AgentTimerKey[]): void;
  clearAll(): void;
  has(key: AgentTimerKey): boolean;
  activeKeys(): AgentTimerKey[];
}

export function createTimerRegistry(): TimerRegistry {
  const handles = new Map<AgentTimerKey, ReturnType<typeof setTimeout>>();

  const clear = (key: AgentTimerKey): void => {
    const handle = handles.get(key);
    if (handle !== undefined) {
      clearTimeout(handle);
      handles.delete(key);
    }
  };

  return {
    set(key, fn, ms) {
      clear(key);
      const handle = setTimeout(() => {
        if (handles.get(key) === handle) handles.delete(key);
        fn();
      }, ms);
      handles.set(key, handle);
    },
    clear,
    clearGroup(keys) {
      for (const key of keys) clear(key);
    },
    clearAll() {
      for (const handle of handles.values()) clearTimeout(handle);
      handles.clear();
    },
    has(key) {
      return handles.has(key);
    },
    activeKeys() {
      return [...handles.keys()];
    },
  };
}

export type TopOverlayKey = 'customer' | 'linkParty' | 'priceEdit' | 'lineEdit';
export type OrderSheetPhase = 'closed' | 'opening' | 'open' | 'closing';
export type TopSheetPhase = 'closed' | 'open' | 'closing';

const TOP_OVERLAY_KEYS: readonly TopOverlayKey[] = ['customer', 'linkParty', 'priceEdit', 'lineEdit'];

const TOP_CLOSE_TIMER: Record<TopOverlayKey, AgentTimerKey> = {
  customer: 'customerSheetClose',
  linkParty: 'linkPartySheetClose',
  priceEdit: 'priceEditSheetClose',
  lineEdit: 'lineEditSheetClose',
};

const TOP_FIELD_MAP: Record<TopOverlayKey, { sheet: string; render: string }> = {
  customer: { sheet: 'customerSheet', render: 'customerSheetRender' },
  linkParty: { sheet: 'linkPartySheet', render: 'linkPartySheetRender' },
  priceEdit: { sheet: 'priceEditSheet', render: 'priceEditSheetRender' },
  lineEdit: { sheet: 'lineEditSheet', render: 'lineEditSheetRender' },
};

export interface OverlayDataView {
  orderSheetOpen: boolean;
  orderSheetMounted: boolean;
  customerSheet: unknown | null;
  customerSheetRender: unknown | null;
  linkPartySheet: unknown | null;
  linkPartySheetRender: unknown | null;
  priceEditSheet: unknown | null;
  priceEditSheetRender: unknown | null;
  priceEditFocus: boolean;
  lineEditSheet: unknown | null;
  lineEditSheetRender: unknown | null;
}

export interface OverlayHost {
  getOverlayData(): OverlayDataView;
  applyPatch(patch: Record<string, unknown>): void;
}

export interface OverlaySnapshot {
  orderPhase: OrderSheetPhase;
  activeTop: TopOverlayKey | null;
  topPhases: Record<TopOverlayKey, TopSheetPhase>;
}

export interface AgentOverlayController {
  openOrderSheet(patch: Record<string, unknown>): void;
  switchOrderSheetTab(patch: Record<string, unknown>): void;
  closeOrderSheet(patchWhenMounted: Record<string, unknown>, patchWhenUnmounted: Record<string, unknown>): void;
  openTop(key: TopOverlayKey, sheet: unknown, extraPatch?: Record<string, unknown>): void;
  closeTop(key: TopOverlayKey, immediate?: boolean): void;
  settleClosingOnHide(): void;
  resetImmediatePatch(): Record<string, unknown>;
  snapshot(): OverlaySnapshot;
}

function emptyLineEdit() {
  return { quantity: '', unit: '', specification: '' };
}

function topClearPatch(key: TopOverlayKey, includeRender: boolean): Record<string, unknown> {
  if (key === 'customer') {
    return {
      customerSheet: null,
      customerSheetFocus: false,
      customerSheetKeyboardHeight: 0,
      ...(includeRender ? { customerSheetRender: null } : {}),
    };
  }
  if (key === 'linkParty') {
    return {
      linkPartySheet: null,
      ...(includeRender ? { linkPartySheetRender: null } : {}),
    };
  }
  if (key === 'priceEdit') {
    return {
      priceEditSheet: null,
      priceEditFocus: false,
      priceEditKeyboardHeight: 0,
      ...(includeRender ? { priceEditSheetRender: null } : {}),
    };
  }
  return {
    editingLineId: '',
    lineEdit: emptyLineEdit(),
    lineEditError: '',
    orderSheetFocusId: '',
    lineEditSheet: null,
    lineEditKeyboardHeight: 0,
    ...(includeRender ? { lineEditSheetRender: null } : {}),
  };
}

function topOpenDefaults(key: TopOverlayKey): Record<string, unknown> {
  if (key === 'customer') return { customerSheetFocus: false, customerSheetKeyboardHeight: 0 };
  if (key === 'priceEdit') return { priceEditFocus: false, priceEditKeyboardHeight: 0 };
  if (key === 'lineEdit') return { lineEditKeyboardHeight: 0 };
  return {};
}

export function createOverlayController(host: OverlayHost, timers: TimerRegistry): AgentOverlayController {
  let orderPhase: OrderSheetPhase = 'closed';
  const topPhases: Record<TopOverlayKey, TopSheetPhase> = {
    customer: 'closed',
    linkParty: 'closed',
    priceEdit: 'closed',
    lineEdit: 'closed',
  };

  const clearTopTimers = (key: TopOverlayKey): void => {
    timers.clear(TOP_CLOSE_TIMER[key]);
    if (key === 'priceEdit') timers.clear('priceEditFocus');
  };

  const isTopPresentInData = (data: OverlayDataView, key: TopOverlayKey): boolean => {
    if (key === 'customer') return Boolean(data.customerSheet || data.customerSheetRender);
    if (key === 'linkParty') return Boolean(data.linkPartySheet || data.linkPartySheetRender);
    if (key === 'priceEdit') return Boolean(data.priceEditSheet || data.priceEditSheetRender || data.priceEditFocus);
    return Boolean(data.lineEditSheet || data.lineEditSheetRender);
  };

  const isTopSheetOpenInData = (data: OverlayDataView, key: TopOverlayKey): boolean => {
    if (key === 'customer') return Boolean(data.customerSheet);
    if (key === 'linkParty') return Boolean(data.linkPartySheet);
    if (key === 'priceEdit') return Boolean(data.priceEditSheet);
    return Boolean(data.lineEditSheet);
  };

  const isTopRenderPresentInData = (data: OverlayDataView, key: TopOverlayKey): boolean => {
    if (key === 'customer') return Boolean(data.customerSheetRender);
    if (key === 'linkParty') return Boolean(data.linkPartySheetRender);
    if (key === 'priceEdit') return Boolean(data.priceEditSheetRender);
    return Boolean(data.lineEditSheetRender);
  };

  const collapseTopImmediatePatch = (exclude?: TopOverlayKey): Record<string, unknown> => {
    const data = host.getOverlayData();
    const patch: Record<string, unknown> = {};
    for (const key of TOP_OVERLAY_KEYS) {
      if (key === exclude) continue;
      clearTopTimers(key);
      if (topPhases[key] !== 'closed' || isTopPresentInData(data, key)) {
        Object.assign(patch, topClearPatch(key, true));
      }
      topPhases[key] = 'closed';
    }
    return patch;
  };

  return {
    openOrderSheet(patch) {
      timers.clear('orderSheet');
      const collapsed = collapseTopImmediatePatch();
      orderPhase = 'opening';
      host.applyPatch({
        ...collapsed,
        orderSheetMounted: true,
        orderSheetOpen: true,
        orderSheetSettled: false,
        ...patch,
      });
      timers.set('orderSheet', () => {
        if (orderPhase === 'opening' && host.getOverlayData().orderSheetOpen) {
          orderPhase = 'open';
          host.applyPatch({ orderSheetSettled: true });
        }
      }, ORDER_SHEET_SETTLE_MS);
    },

    switchOrderSheetTab(patch) {
      const collapsed = collapseTopImmediatePatch();
      host.applyPatch({
        ...collapsed,
        ...patch,
      });
    },

    closeOrderSheet(patchWhenMounted, patchWhenUnmounted) {
      timers.clear('orderSheet');
      const collapsed = collapseTopImmediatePatch();
      if (!host.getOverlayData().orderSheetMounted) {
        orderPhase = 'closed';
        host.applyPatch({
          ...collapsed,
          orderSheetOpen: false,
          orderSheetMounted: false,
          orderSheetTab: 'all',
          orderSheetStep: 'list',
          sheetPreview: null,
          orderSheetSettled: false,
          ...patchWhenUnmounted,
        });
        return;
      }
      orderPhase = 'closing';
      host.applyPatch({
        ...collapsed,
        orderSheetOpen: false,
        orderSheetSettled: false,
        ...patchWhenMounted,
      });
      timers.set('orderSheet', () => {
        if (orderPhase === 'closing' && !host.getOverlayData().orderSheetOpen) {
          orderPhase = 'closed';
          host.applyPatch({
            orderSheetMounted: false,
            orderSheetTab: 'all',
            orderSheetStep: 'list',
            sheetPreview: null,
            priceDrawerRows: [],
            orderSheetSettled: false,
          });
        }
      }, ORDER_SHEET_CLOSE_MS);
    },

    openTop(key, sheet, extraPatch) {
      clearTopTimers(key);
      const collapsed = collapseTopImmediatePatch(key);
      const fields = TOP_FIELD_MAP[key];
      topPhases[key] = 'open';
      host.applyPatch({
        ...collapsed,
        ...topOpenDefaults(key),
        [fields.sheet]: sheet,
        [fields.render]: sheet,
        ...(extraPatch ?? {}),
      });
      if (key === 'priceEdit') {
        // 等 300ms 进场动画稳定后再聚焦，避免原生输入框被动画顶飞。
        timers.set('priceEditFocus', () => {
          if (topPhases.priceEdit === 'open' && host.getOverlayData().priceEditSheet) {
            host.applyPatch({ priceEditFocus: true });
          }
        }, PRICE_EDIT_FOCUS_MS);
      }
    },

    closeTop(key, immediate = false) {
      clearTopTimers(key);
      const hasRender = isTopRenderPresentInData(host.getOverlayData(), key);
      host.applyPatch(topClearPatch(key, immediate));
      if (immediate || !hasRender) {
        topPhases[key] = 'closed';
        return;
      }
      topPhases[key] = 'closing';
      const fields = TOP_FIELD_MAP[key];
      timers.set(TOP_CLOSE_TIMER[key], () => {
        if (topPhases[key] === 'closing' && !isTopSheetOpenInData(host.getOverlayData(), key)) {
          topPhases[key] = 'closed';
          host.applyPatch({ [fields.render]: null });
        }
      }, TOP_SHEET_CLOSE_MS);
    },

    settleClosingOnHide() {
      timers.clearGroup(OVERLAY_TIMER_KEYS);
      const data = host.getOverlayData();
      const patch: Record<string, unknown> = {};
      if (!data.orderSheetOpen && data.orderSheetMounted) {
        orderPhase = 'closed';
        Object.assign(patch, {
          orderSheetMounted: false,
          orderSheetTab: 'all',
          orderSheetStep: 'list',
          sheetPreview: null,
          priceDrawerRows: [],
          orderSheetSettled: false,
        });
      }
      for (const key of TOP_OVERLAY_KEYS) {
        if (!isTopSheetOpenInData(data, key) && isTopRenderPresentInData(data, key)) {
          topPhases[key] = 'closed';
          patch[TOP_FIELD_MAP[key].render] = null;
        }
      }
      if (data.priceEditFocus) patch.priceEditFocus = false;
      if (Object.keys(patch).length) host.applyPatch(patch);
    },

    resetImmediatePatch() {
      timers.clearGroup(OVERLAY_TIMER_KEYS);
      orderPhase = 'closed';
      const patch: Record<string, unknown> = {
        orderSheetOpen: false,
        orderSheetMounted: false,
        orderSheetTab: 'all',
        orderSheetStep: 'list',
        sheetPreview: null,
        orderSheetScrollTop: 0,
        orderSheetFocusId: '',
        orderSheetSettled: false,
        activeJumpCustomerId: '',
        priceDrawerOpen: false,
        priceDrawerRows: [],
        priceDrawerDirty: false,
        priceDrawerError: '',
        priceDrawerFocusId: '',
        priceDrawerFilledCount: 0,
        quickPriceActionLabel: '下一项',
      };
      for (const key of TOP_OVERLAY_KEYS) {
        topPhases[key] = 'closed';
        Object.assign(patch, topClearPatch(key, true));
      }
      return patch;
    },

    snapshot() {
      const activeTop = TOP_OVERLAY_KEYS.find(key => topPhases[key] === 'open') ?? null;
      return {
        orderPhase,
        activeTop,
        topPhases: { ...topPhases },
      };
    },
  };
}
