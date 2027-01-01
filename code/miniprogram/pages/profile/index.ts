import type { WechatSessionResponse } from '../../core/api-types';
import { agentSession, clearAgentSession } from '../../services/agent-session';
import { revokeSession, wechatCode, WorkspaceError, workspaceRequest } from '../../services/workspace';
import { errorMessage } from '../order-view';

Page({
  data: {
    signedIn: false,
    busy: false,
    error: '',
    authGate: '' as '' | 'activation' | 'disabled',
    activationCode: '',
    disabledMessage: '',
    revokeFailed: false,
  },
  navigating: false,
  session: '',
  generation: 0,
  retiredToken: '',

  onShow(): Promise<void> | undefined {
    this.navigating = false;
    if (this.session !== agentSession.token || !agentSession.token) this.clear();
    if (!agentSession.token) {
      const disabledMessage = agentSession.disabledMessage;
      this.setData({ authGate: disabledMessage ? 'disabled' : '', disabledMessage });
      return;
    }
    this.session = agentSession.token;
    this.setData({ signedIn: true, authGate: '', activationCode: '', disabledMessage: '' });
    if (!this.data.busy) return this.run(() => this.reload());
  },

  clear(error = '') {
    this.generation += 1;
    this.session = '';
    this.setData({ signedIn: false, busy: false, error, authGate: '', activationCode: '', disabledMessage: '',
      revokeFailed: !!this.retiredToken });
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
      clearAgentSession(disabledMessage);
      this.clear();
      this.setData({ authGate: 'disabled', disabledMessage });
      return;
    }
    if (error instanceof WorkspaceError && error.status === 401) {
      clearAgentSession();
      this.clear('登录已失效，请重新登录。');
      return;
    }
    this.setData({ error: errorMessage(error) });
  },

  retryLoad(): Promise<void> | undefined {
    if (!agentSession.token || this.data.busy) return;
    return this.run(() => this.reload());
  },

  async reload(): Promise<void> {
    const token = agentSession.token;
    if (!token) return;
    try { await workspaceRequest('GET', '/workspace', token); }
    catch (error) { if (token === agentSession.token) throw error; }
  },

  login(): Promise<void> | undefined {
    if (agentSession.token || this.retiredToken) return;
    return this.run(async () => {
      const generation = this.generation;
      const code = await wechatCode();
      let result: WechatSessionResponse;
      try {
        result = await workspaceRequest('POST', '/session/wechat', '', { code });
      } catch (error) {
        if (error instanceof WorkspaceError && error.status === 403 && error.code === 'activation_required') {
          this.setData({ authGate: 'activation', activationCode: '', disabledMessage: '', error: '' });
          return;
        }
        if (error instanceof WorkspaceError && error.status === 403 && error.code === 'account_disabled') {
          const disabledMessage = error.message || '当前账号已暂停使用，请联系管理员';
          clearAgentSession(disabledMessage);
          this.clear();
          this.setData({ authGate: 'disabled', disabledMessage });
          return;
        }
        throw error;
      }
      const { token } = result;
      if (!/^[A-Za-z0-9_-]{43}$/.test(token)) throw new Error('服务未返回有效的登录凭证，请重试');
      if (generation !== this.generation) { void revokeSession(token).catch(() => {}); return; }
      this.session = token;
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

  submitActivation(): Promise<void> | undefined {
    if (agentSession.token || this.retiredToken) return;
    const activationCode = this.data.activationCode.trim();
    if (!activationCode) {
      this.setData({ error: '请输入开通码' });
      return;
    }
    return this.run(async () => {
      const generation = this.generation;
      // 微信登录 code 一次性有效，提交开通码前必须重新取得新凭证。
      const code = await wechatCode();
      let result: WechatSessionResponse;
      try {
        result = await workspaceRequest('POST', '/session/wechat', '',
          { code, activationCode });
      } catch (error) {
        if (error instanceof WorkspaceError && error.status === 403 && error.code === 'activation_required') {
          this.setData({ authGate: 'activation', error: error.message || '请输入管理员提供的开通码完成开通' });
          return;
        }
        if (error instanceof WorkspaceError && error.status === 403 &&
            (error.code === 'invalid_activation_code' || error.code === 'activation_rate_limited')) {
          this.setData({ authGate: 'activation', error: error.message || '开通码无效或已被使用，请联系管理员核对' });
          return;
        }
        if (error instanceof WorkspaceError && error.status === 403 && error.code === 'account_disabled') {
          const disabledMessage = error.message || '当前账号已暂停使用，请联系管理员';
          clearAgentSession(disabledMessage);
          this.clear();
          this.setData({ authGate: 'disabled', disabledMessage });
          return;
        }
        throw error;
      }
      const { token } = result;
      if (!/^[A-Za-z0-9_-]{43}$/.test(token)) throw new Error('服务未返回有效的登录凭证，请重试');
      if (generation !== this.generation) { void revokeSession(token).catch(() => {}); return; }
      this.session = token;
      agentSession.token = token;
      agentSession.remarkName = result.remarkName ?? '';
      agentSession.disabledMessage = '';
      this.setData({ signedIn: true, authGate: '', activationCode: '', disabledMessage: '', error: '' });
      await this.reload();
    });
  },

  cancelActivation(): void {
    if (this.data.busy) return;
    this.setData({ authGate: '', activationCode: '', disabledMessage: '', error: '' });
  },

  logout(): Promise<void> | undefined {
    if (this.data.busy) return;
    if (this.data.signedIn && !this.data.revokeFailed && typeof wx.showModal === 'function') {
      const token = agentSession.token;
      const name = agentSession.remarkName.trim();
      wx.showModal({
        title: '退出登录',
        content: name ? `确定退出当前账号（${name}）吗？` : '确定退出当前账号吗？',
        confirmText: '确认退出',
        success: ({ confirm }) => { if (confirm && token === agentSession.token) void this.performLogout(); },
        fail: () => this.setData({ error: '确认框打开失败，请重试。' }),
      });
      return;
    }
    return this.performLogout();
  },

  performLogout(): Promise<void> | undefined {
    if (this.data.busy) return;
    this.retiredToken = agentSession.token || this.retiredToken;
    clearAgentSession();
    this.clear();
    return this.run(async () => {
      const generation = this.generation;
      try { await revokeSession(this.retiredToken); }
      catch { throw new Error('本机已退出登录，但服务端会话撤销失败，请点击「重试退出」再试一次。'); }
      if (generation !== this.generation) return;
      this.retiredToken = '';
      this.setData({ revokeFailed: false });
    });
  },

  openPage(url: string) {
    if (this.navigating || this.data.busy || !this.data.signedIn || !this.session || this.session !== agentSession.token) return;
    this.navigating = true;
    wx.navigateTo({ url, fail: () => {
      this.navigating = false;
      wx.showToast?.({ title: '页面没打开，请重试', icon: 'none' });
    } });
  },

  openCustomers() { this.openPage('/pages/customers/index'); },
  openCatalog() { this.openPage('/pages/catalog/index'); },
  openHistory() { this.openPage('/pages/history/index'); },
});
