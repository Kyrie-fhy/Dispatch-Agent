const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { emptyTrip, previewTrip, pickingList, statusesFor } = require('../code/dist/core/trips');
const { deliveryLines, deliverySummary } = require('../code/dist/core/delivery-execution');
const { deliveredBalance } = require('../code/dist/core/settlement');
const { agentSession } = require('../code/dist/services/agent-session');

const token = 'a'.repeat(43);
const tap = dataset => ({ currentTarget: { dataset } });

function order() {
  let count = 0;
  const draft = emptyTrip(() => `r-${++count}`);
  draft.revision = 1;
  Object.assign(draft.customers[0], { customer: '老王', partyId: null });
  Object.assign(draft.customers[0].items[0], { product: '水饺', quantity: '2', unit: '箱', price: '82' });
  return draft;
}

function setup(t, initialDraft, expectedCredential = () => token) {
  const requests = [];
  const navigation = [];
  const titles = [];
  let draft = initialDraft;
  let confirmed = false;
  let confirmedPreviewId = null;
  let delivery = null;
  let turns = [];
  let onRequest;
  let sequence = 0;
  let loginCount = 0;
  const card = { ...previewTrip(initialDraft, true), draftId: initialDraft.id, revision: initialDraft.revision,
    previewId: 'pre-1', choices: [null] };
  const event = (kind, payload) => ({ kind, payload, seq: ++sequence });
  const pageFor = name => {
    let page;
    global.Page = config => {
      page = { ...config, data: structuredClone(config.data), setData(newData) {
        for (const [key, value] of Object.entries(newData)) {
          if (!/[.[]/.test(key)) { this.data[key] = value; continue; }
          // 支持微信 setData 的 path 语法，如 priceDrawerRows[0].price。
          const segments = key.replace(/\[(\d+)\]/g, '.$1').split('.');
          let target = this.data;
          for (const segment of segments.slice(0, -1)) target = target[segment];
          target[segments[segments.length - 1]] = value;
        }
      } };
    };
    const resolved = require.resolve(`../code/dist/pages/${name}/index`);
    delete require.cache[resolved];
    require(resolved);
    return page;
  };
  agentSession.token = '';
  agentSession.remarkName = '';
  agentSession.disabledMessage = '';
  agentSession.unsaved = null;
  agentSession.deliveryCustomer = null;
  agentSession.deliveryTarget = null;
  const storage = new Map();
  global.wx = {
    getStorageSync: key => storage.get(key),
    setStorageSync: (key, value) => storage.set(key, structuredClone(value)),
    login: ({ success }) => success({ code: `example-login-${++loginCount}` }),
    request: request => {
      const url = new URL(request.url);
      const path = url.pathname.slice(3);
      const entry = { path, query: url.searchParams, data: request.data, method: request.method, headers: request.header,
        ok: (data, statusCode = 200) => request.success({ statusCode, data }),
        fail: () => request.fail({ errMsg: 'offline' }) };
      requests.push(entry);
      if (path === '/session/wechat') {
        if (onRequest?.(entry)) return;
        return entry.ok({ token }, 201);
      }
      assert.equal(request.header.Authorization, `Bearer ${expectedCredential(path)}`);
      if (onRequest?.(entry)) return;
      if (path === '/session') return entry.ok(null, 204);
      if (path === '/agent/card-actions') return entry.ok({ recorded: true });
      if (path === '/agent/conversation') return entry.ok({ draft: structuredClone(draft), draftConfirmed: confirmed, confirmedPreviewId, turns: structuredClone(turns), delivery: structuredClone(delivery) });
      if (path === '/materials') return entry.ok({ materials: [] });
      if (path === '/workspace') return entry.ok({ draft: structuredClone(draft), parties: [], draftConfirmed: confirmed, currentTrip: null });
      if (path === '/agent/memory') return entry.ok({ draftId: entry.query.get('draftId'), revision: draft.revision,
        confirmed, customers: [], mentions: [], prices: [] });
      if (path === '/customer-aliases') return entry.ok({ aliases: [] });
      if (path === '/customer-aliases/unbind') return entry.ok({ removed: null });
      if (path === '/catalog/summary') return entry.ok({ productCount: 0, variantCount: 0, activeVariantCount: 0,
        discontinuedVariantCount: 0, missingUnitVariantCount: 0 });
      assert.fail(`Unhandled request ${entry.method} ${path}`);
    },
    navigateTo: ({ url }) => navigation.push(url),
    switchTab: ({ url }) => navigation.push(url),
    setNavigationBarTitle: ({ title }) => titles.push(title),
  };
  const page = pageFor('agent');
  t.after(() => { page.onHide(); agentSession.token = ''; agentSession.remarkName = '';
    agentSession.disabledMessage = ''; agentSession.unsaved = null; });
  return { page, pageFor, requests, navigation, titles, event, card,
    loginCalls: () => loginCount,
    setDraft(value) { draft = value; }, setConfirmed(value, id = null) { confirmed = value; confirmedPreviewId = id; },
    setTurns(value) { turns = value; }, setDelivery(value) { delivery = value; }, handle(fn) { onRequest = fn; },
  };
}

test('A2 follows a card to the delivery sheet, returns with customer context, and resubmits only on tap', async t => {
  const draft = order();
  const { page, pageFor, navigation, requests, event, handle, setConfirmed, setDelivery, setTurns } = setup(t, draft);
  const summary = previewTrip(draft, true);
  const customer = summary.customers[0];
  const sheetPath = `/trips/${draft.id}/sheets/${customer.id}`;
  const lines = deliveryLines(customer, {}).map(line => ({ ...line, status: 'pending' }));
  const statuses = statusesFor(summary.customers, 'pending');
  const progress = { tripId: draft.id, version: 1, statusRevision: 0, shops: [
    { sheetId: customer.id, customer: customer.customer, locked: false, totalCents: 16400, pendingPrices: 0 },
  ] };
  const lineId = lines[0].id;
  const proposal = { tripId: draft.id, sheetId: customer.id, customer: customer.customer, version: 1, statusRevision: 0,
    totalCents: 8200, canComplete: true, pendingPriceNames: [], edits: [{ lineId, name: '水饺', originalQuantity: '2',
      beforeQuantity: 2, beforePrice: '82.00', receivedQuantity: 1, price: '82.00' }] };
  const turn = { id: 'delivery-turn', text: '老王水饺只收一箱', materialIds: [], revision: draft.revision, status: 'completed',
    events: [event('delivery_proposal', proposal), event('end', { status: 'completed', revision: draft.revision, text: '请核对' })] };
  setConfirmed(true);
  setDelivery(progress);
  setTurns([turn]);
  const callbacks = {};
  Object.assign(global.wx, {
    authorize({ success }) { success(); },
    getRecorderManager: () => ({
      onStart(callback) { callbacks.start = callback; }, onStop(callback) { callbacks.stop = callback; },
      onError() {}, onInterruptionBegin() {}, start() { callbacks.start(); },
      stop() { callbacks.stop({ tempFilePath: 'onsite.pcm', duration: 1000 }); },
    }),
    getFileSystemManager: () => ({ readFile: ({ success }) => success({ data: new ArrayBuffer(32000) }) }),
    arrayBufferToBase64: bytes => Buffer.from(bytes).toString('base64'),
  });
  handle(request => {
    if (request.path === '/workspace') request.ok({ draft, parties: [], draftConfirmed: true, currentTrip: { id: draft.id } });
    else if (request.path === `/trips/${draft.id}`) request.ok({ trip: { id: draft.id, statuses, versions: [{ ...summary, version: 1 }] },
      deliveryEdits: {}, picking: pickingList(summary.customers) });
    else if (request.path === sheetPath) request.ok({ sheet: { tripId: draft.id, sheetId: customer.id, customer: customer.customer,
      reviewed: false, orderCents: 16400, lines, execution: deliverySummary(lines), amounts: deliveredBalance(customer, statuses, 0) } });
    else if (request.path === '/agent/transcription') {
      assert.equal(request.headers['X-Draft-Id'], draft.id);
      assert.equal(Buffer.from(request.data.wave, 'base64').toString('ascii', 0, 4), 'RIFF');
      request.ok({ draftId: draft.id, revision: draft.revision, text: '水饺只收一箱' });
    } else if (request.path === `${sheetPath}/delivery/apply`) {
      assert.equal(request.data.turnId, turn.id);
      assert.equal(request.data.complete, true);
      assert.deepEqual(request.data.edits, [{ lineId, receivedQuantity: 1, price: '82.00' }]);
      setDelivery({ ...progress, statusRevision: 1, shops: progress.shops.map(shop => ({ ...shop, locked: true })) });
      setTurns([{ ...turn, events: [...turn.events, event('delivery_applied', { status: 'completed' })] }]);
      request.ok({});
    } else return false;
    return true;
  });
  await page.onShow();
  await page.login();
  assert.match(page.data.deliverySummary.label, /0\/1/);
  assert.equal(page.data.navTitle, '送货助手');
  assert.equal(page.data.turns[0].delivery.active, true);
  page.openDelivery(tap({ turn: turn.id }));
  assert.equal(navigation.at(-1), '/pages/trip-delivery/index');
  page.onHide();
  const deliveryPage = pageFor('trip-delivery');
  await deliveryPage.onShow();
  assert.equal(deliveryPage.data.sheet.customer, '老王');
  deliveryPage.goAssistantDelivery();
  assert.equal(navigation.at(-1), '/pages/agent/index');
  await page.onShow();
  assert.equal(page.data.text, '老王：');
  const recording = page.record();
  assert.equal(page.data.voicePhase, '录音中');
  page.stopRecording();
  await recording;
  assert.match(page.data.text, /老王：\n水饺只收一箱/);
  assert.equal(requests.some(request => request.path.endsWith('/delivery/apply') || request.path === '/agent/turns'), false);
  await page.applyDelivery(tap({ turn: turn.id, mode: 'complete' }));
  assert.match(page.data.deliverySummary.label, /1\/1/);
  assert.equal(page.data.navTitle, '送货助手');
  assert.equal(page.data.turns[0].delivery.notice, '已确认送达，应收已锁定');
  await page.applyDelivery(tap({ turn: turn.id, mode: 'complete' }));
  assert.equal(requests.filter(request => request.path.endsWith('/delivery/apply')).length, 1);
});

test('A1 chat restores original input on failed submission, then polls progress and submits a quick answer', async t => {
  const draft = order();
  const { page, requests, event, handle, setTurns } = setup(t, draft);
  await page.onShow();
  await page.login();
  assert.equal(page.data.signedIn, true);
  const plan = event('plan', { steps: [{ id: 'intent', text: '看懂你的意思' }, { id: 'edit', text: '整理进草稿' },
    { id: 'check', text: '核对缺项' }, { id: 'summary', text: '汇报' }, { id: 'preview', text: '生成预览' }] });
  const progress = event('step', { id: 'intent', state: 'done' });
  const needs = event('step', { id: 'edit', state: 'needs_input' });
  const failure = event('step', { id: 'check', state: 'failed', result: '读取失败' });
  const skip = event('step', { id: 'summary', state: 'skipped' });
  const question = event('questions', { questions: [{ customer: '老王', text: '改成还是追加？', options: ['追加 3 箱'] }] });
  const end = event('end', { text: '待确认', revision: 1, status: 'completed' });
  const first = { id: 'turn-1', text: '再要三箱', materialIds: [], revision: 1, status: 'completed', events: [plan, progress, needs, failure, skip, question, end] };
  let submits = 0;
  let polls = 0;
  handle(request => {
    if (request.path === '/agent/turns') {
      submits++;
      if (submits === 1) request.fail();
      else request.ok({ turnId: submits === 2 ? first.id : 'turn-2' }, 202);
      return true;
    }
    if (request.path === '/agent/turns/turn-1/events') {
      polls++;
      assert.equal(Number(request.query.get('after')), polls === 1 ? 0 : progress.seq);
      if (polls === 1) request.ok({ status: 'running', events: [plan, progress] });
      else {
        setTurns([first]);
        request.ok({ status: 'completed', events: [needs, failure, skip, question, end] });
      }
      return true;
    }
  });
  page.editText({ detail: { value: first.text } });
  const submission = page.send();
  assert.equal(page.data.turns[0].checklist[0].state, 'running');
  assert.equal(page.data.turns[0].checklist[0].text, '看懂你的意思');
  await submission;
  assert.equal(page.data.text, first.text);
  assert.match(page.data.error, /无法连接/);
  await page.send();
  assert.equal(page.data.text, '');
  assert.equal(page.data.polling, true);
  await page.poll();
  assert.deepEqual(page.data.turns[0].checklist.map(step => step.icon), ['✓', '○', '○', '○', '○']);
  await page.poll();
  assert.equal(page.data.polling, false);
  assert.deepEqual(page.data.turns[0].questions[0].options, ['追加 3 箱']);
  assert.deepEqual(page.data.turns[0].checklist.map(step => step.icon), ['✓', '！', '✗', '–', '○']);
  assert.equal(page.data.turns[0].checklist[2].result, '读取失败');
  await page.answer(tap({ option: '追加 3 箱', turn: first.id }));
  const sent = requests.filter(request => request.path === '/agent/turns');
  assert.equal(sent[0].data.requestId, sent[1].data.requestId);
  assert.equal(sent[2].data.text, '追加 3 箱');
  assert.deepEqual(sent[2].data.direct, { intent: 'draft', answer: '追加 3 箱', turnId: first.id });
  assert.ok(requests.some(request => request.path === '/agent/card-actions' && request.data.action === 'answer'));
});

test('A1 restores failed messages, renders revision-safe undo and only confirms through the existing trip API', async t => {
  const base = order();
  const { page, requests, navigation, card, event, handle, setDraft, setConfirmed, setDelivery, setTurns } = setup(t, base);
  const change = event('change', { lines: ['老王 水饺 数量：1箱 → 2箱'] });
  const saved = event('end', { text: '已整理', status: 'completed', revision: 1 });
  const failure = event('end', { text: '处理失败。草稿没有变化。', status: 'failed', revision: 1 });
  const edit = { id: 'edit', text: '改成两箱', status: 'completed', events: [change, saved], materialIds: [], revision: 0 };
  const failed = { id: 'failed', text: '生成送货单', status: 'failed', events: [failure], materialIds: [], revision: 1 };
  setTurns([edit, failed]);
  await page.onShow();
  await page.login();
  assert.match(page.data.turns[1].reply, /草稿没有变化/);
  page.retry(tap({ id: 'failed' }));
  assert.equal(page.data.text, failed.text);
  const undone = event('undo', { revision: 2 });
  const nextDraft = { ...base, revision: 2 };
  const previewTurn = (preview, id) => ({ id, text: '生成送货单', materialIds: [], status: 'completed', revision: preview.revision,
    events: [event('plan', { steps: [{ id: 'confirm', text: '等你确认出单' }, { id: 'issued', text: '出单完成' }] }),
      event('step', { id: 'confirm', state: 'needs_input' }), event('preview', { preview }),
      event('end', { status: 'completed', text: '请确认', revision: preview.revision, elapsedMs: 4000 })] });
  const firstPreview = { ...card, revision: 2 };
  const secondPreview = { ...card, revision: 3, previewId: 'pre-2' };
  const old = previewTurn(firstPreview, 'old');
  let retried = false;
  handle(request => {
    if (request.path === '/agent/turns/edit/undo') {
      setDraft(nextDraft);
      setTurns([{ ...edit, events: [...edit.events, undone] }]);
      request.ok({ revision: 2 });
      return true;
    }
    if (request.path === '/trips/confirm') {
      if (request.data.previewId === firstPreview.previewId) {
        setDraft({ ...base, revision: 3 });
        request.ok({ error: 'draft_changed', message: '草稿已变化，请重新预览' }, 409);
      } else {
        assert.equal(request.data.previewId, secondPreview.previewId);
        setConfirmed(true, secondPreview.previewId);
        setDelivery({ tripId: base.id, version: 1, statusRevision: 0, shops: [
          { sheetId: base.customers[0].id, customer: '老王', locked: false, totalCents: 16400, pendingPrices: 0 },
        ] });
        request.ok({ picking: [{ id: 'row', product: '水饺', quantity: 2, unit: '箱' }] });
      }
      return true;
    }
    if (request.path === '/agent/turns') {
      assert.equal(request.data.text, '生成送货单');
      assert.equal(request.data.revision, 3);
      request.ok({ turnId: 'new' }, 202);
      return true;
    }
    if (request.path === '/agent/turns/new/events') {
      const current = previewTurn(secondPreview, 'new');
      setTurns([old, current]);
      retried = true;
      request.ok({ status: 'completed', events: current.events });
      return true;
    }
  });

  await page.undo(tap({ id: 'edit' }));
  assert.equal(page.data.turns[0].undone, true);
  setTurns([old]);
  await page.onShow();
  assert.equal(page.data.turns[0].preview.totalLabel, '整趟订单金额 ¥164.00');
  assert.equal(page.data.turns[0].preview.customers[0].items[0].productLabel, '水饺');
  assert.equal(requests.filter(r => r.path === '/trips/confirm').length, 0);
  await page.confirm(tap({ id: firstPreview.previewId }));
  assert.match(page.data.error, /重新预览/);
  assert.equal(page.data.confirmed, false);
  await page.previewShortcut();
  await page.poll();
  assert.equal(retried, true);
  assert.deepEqual(requests.find(r => r.path === '/agent/turns').data.direct, { intent: 'preview' });
  assert.equal(page.data.turns.at(-1).elapsed, '用时 4 秒');
  page.setData({ text: '未发送的草稿', attachments: [{ id: 'image-1', name: '图片 1' }], voiceRetry: true });
  page.voiceFile = { draft: nextDraft, path: 'draft.pcm' };
  await page.confirm(tap({ id: secondPreview.previewId }));
  assert.equal(page.data.confirmed, true);
  assert.equal(page.data.issuedCard, true);
  assert.equal(page.data.draftSummary, null);
  assert.equal(page.data.deliverySummary.label, '本趟送货 · 0/1 家已送达');
  assert.equal(page.data.navTitle, '送货助手');
  assert.deepEqual(navigation, []);
  assert.equal(page.data.text, '');
  assert.deepEqual(page.data.attachments, []);
  assert.equal(page.data.voiceRetry, false);
  assert.equal(page.voiceFile, null);
  page.showPickingList();
  assert.equal(navigation.at(-1), '/pages/trip-picking/index');
  assert.equal(page.data.turns.at(-1).checklist[0].state, 'done');
  page.onHide();
  await page.onShow();
  assert.equal(page.data.turns.at(-1).checklist[0].state, 'done');
  assert.equal(page.data.turns.at(-1).issued, true);
  assert.ok(requests.filter(r => r.path === '/trips/confirm').every(r => r.data.requestId));
});

test('Agent composer routes image picks, starts voice from the right dock, and stays quiet after confirmation', async t => {
  const draft = order();
  const { page, requests, handle, setConfirmed } = setup(t, draft);
  const menuCalls = [];
  const picked = [];
  const recorder = {};
  Object.assign(global.wx, {
    showActionSheet: ({ itemList, success }) => {
      menuCalls.push(itemList);
      success({ tapIndex: menuCalls.length === 1 ? 0 : 1 });
    },
    chooseMessageFile: ({ fail }) => { picked.push('chat'); fail({ errMsg: 'chooseMessageFile:fail cancel' }); },
    chooseMedia: ({ fail }) => { picked.push('album'); fail({ errMsg: 'chooseMedia:fail cancel' }); },
    authorize: ({ success }) => success(),
    getRecorderManager: () => ({
      onStart(callback) { recorder.start = callback; }, onStop(callback) { recorder.stop = callback; },
      onError() {}, onInterruptionBegin() {}, start() { recorder.start(); },
      stop() { recorder.stop({ tempFilePath: 'composer.pcm', duration: 1200 }); },
    }),
    getFileSystemManager: () => ({ readFile: ({ success }) => success({ data: new ArrayBuffer(32000) }) }),
    arrayBufferToBase64: bytes => Buffer.from(bytes).toString('base64'),
  });
  handle(request => {
    if (request.path === '/agent/transcription') {
      request.ok({ draftId: draft.id, revision: draft.revision, text: '明天加两箱水饺' });
      return true;
    }
    if (request.path === '/agent/turns') {
      assert.equal(request.data.text, '生成送货单');
      assert.deepEqual(request.data.direct, { intent: 'preview' });
      request.ok({ turnId: 'preview-turn' }, 202);
      return true;
    }
  });
  await page.onShow();
  await page.login();
  assert.equal(page.data.signedIn, true);
  assert.equal(page.data.draftSummary.hasLines, true);

  await page.previewShortcut();
  assert.deepEqual(requests.find(request => request.path === '/agent/turns').data.direct, { intent: 'preview' });
  page.stopPolling();
  page.setData({ polling: false });

  page.openImageMenu();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(menuCalls[0], ['从微信聊天选图', '从手机相册选图']);
  assert.deepEqual(picked, ['chat']);
  page.openImageMenu();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(picked, ['chat', 'album']);

  const recording = page.voiceTap();
  assert.equal(page.data.voicePhase, '录音中');
  page.stopRecording();
  await recording;
  assert.equal(page.data.voicePhase, '');
  assert.match(page.data.text, /明天加两箱水饺/);

  setConfirmed(true, 'pre-1');
  const materialsBefore = requests.filter(request => request.path === '/materials').length;
  await page.onShow();
  assert.equal(page.data.confirmed, true);
  assert.equal(requests.filter(request => request.path === '/materials').length, materialsBefore);
  page.openImageMenu();
  assert.equal(menuCalls.length, 2);
  assert.deepEqual(picked, ['chat', 'album']);
});

test('A1 manual form uses the same session and detects an unsaved edit after chat updates the draft', async t => {
  const base = order();
  const { page, pageFor, navigation, requests, setDraft } = setup(t, base);
  await page.onShow();
  await page.login();
  assert.match(page.data.draftSummary.label, /当前整单 · 1 家 1 样/);
  assert.equal(page.openWorkspace, undefined);
  assert.deepEqual(navigation, [], '保留表单共享逻辑，但助手不再提供跳转');
  page.onHide();
  const form = pageFor('workspace');
  await form.onLoad({ from: 'agent' });
  assert.equal(form.data.draft.revision, base.revision);
  form.editCustomer({ ...tap({ id: base.customers[0].id }), detail: { value: '手工修改' } });
  assert.equal(form.data.dirty, true);
  form.onUnload();
  assert.ok(!requests.some(request => request.path === '/session'));
  const later = { ...base, revision: 2 };
  setDraft(later);
  await page.onShow();
  assert.equal(page.draft.revision, 2);
  const reopened = pageFor('workspace');
  await reopened.onLoad({ from: 'agent' });
  assert.equal(reopened.data.active.customer, '手工修改');
  assert.equal(reopened.data.conflict.draft.revision, 2);
  await reopened.useSavedDraft();
  assert.equal(reopened.data.active.customer, '老王');
  assert.equal(reopened.data.dirty, false);
});

test('History page is a read-only three-tab archive without mini controls', () => {
  const wxml = fs.readFileSync(require('node:path').join(__dirname, '../code/dist/pages/history/index.wxml'), 'utf8');
  assert.equal(wxml.includes('size="mini"'), false);
  for (const label of ['送货单', '取货单', '对话记录']) assert.ok(wxml.includes(label), `缺少${label}栏`);
});

test('A1 tabs share login, refresh the current trip and page through read-only history', async t => {
  const draft = order();
  const { deliveryLines, deliverySummary } = require('../code/dist/core/delivery-execution');
  const { page, pageFor, requests, navigation, handle } = setup(t, draft);
  const picking = pageFor('trip-picking');
  const delivery = pageFor('trip-delivery');
  const history = pageFor('history');
  await picking.onShow();
  assert.equal(picking.data.signedIn, false);
  picking.goAssistant();
  assert.equal(navigation.at(-1), '/pages/agent/index');
  await page.login();
  await picking.onShow();
  assert.equal(picking.data.formal, null);
  assert.equal(picking.data.signedIn, true);
  const summary = previewTrip(draft, true);
  const formal = { trip: { id: draft.id, origin: 's2', versions: [{ ...summary, version: 1, savedAt: '2026-11-19T00:00:00Z' }],
    statuses: statusesFor(summary.customers, 'pending'), statusRevision: 0 }, picking: pickingList(summary.customers),
    sheets: [{ sheetId: draft.customers[0].id, reviewed: false, deliveryCompleted: false }] };
  const current = { id: draft.id, issuedAt: '2026-11-19T00:00:00Z', customers: 1, lines: 1, totalCents: 16400,
    pendingPrices: 0, delivered: 0, current: true };
  const old = { ...current, id: 'old', current: false, pendingPrices: 1, delivered: 1 };
  let delivered = false;
  let advanced = false;
  let revision = 0;
  let edits = {};
  let turnsRequests = 0;
  const route = '/trips/' + draft.id + '/sheets/' + draft.customers[0].id;
  const latestTrip = () => ({
    ...formal, deliveryEdits: edits, sheets: formal.sheets.map(sheet => ({ ...sheet, deliveryCompleted: delivered, reviewed: delivered })),
    trip: { ...formal.trip, statusRevision: revision, statuses: statusesFor(summary.customers, delivered ? 'delivered' : 'pending') },
  });
  const details = () => {
    const customer = summary.customers[0];
    const lines = deliveryLines(customer, edits);
    const execution = deliverySummary(lines);
    return { sheet: { tripId: draft.id, sheetId: customer.id, customer: customer.customer, version: 1,
      statusRevision: revision, reviewed: delivered, deliveryCompleted: delivered, orderCents: customer.totalCents, execution,
      amounts: { due: delivered ? execution.totalCents : 0, remaining: 0, paid: 0, excess: 0 },
      lines: lines.map(item => ({ ...item, status: delivered ? 'delivered' : 'pending' })),
    } };
  };
  handle(r => {
    if (r.path === '/workspace') {
      r.ok({ draft: advanced ? { ...draft, id: 'next', revision: 0 } : draft, parties: [],
        draftConfirmed: !advanced, currentTrip: { id: draft.id } });
      return true;
    }
    if (r.path === route) { r.ok(details()); return true; }
    if (r.path === route + '/delivery/line') {
      assert.equal(r.data.receivedQuantity, '1');
      edits = { [r.data.lineId]: { receivedQuantity: 1, unitPriceCents: 8200 } };
      revision++;
      r.ok(details());
      return true;
    }
    if (r.path === route + '/delivery/complete') {
      assert.equal(r.data.statusRevision, 1);
      delivered = true;
      revision++;
      r.ok(details());
      return true;
    }
    if (r.path === '/trips/next-draft') {
      assert.equal(r.data.draftId, draft.id);
      advanced = true;
      r.ok({ draft: { ...draft, id: 'next', revision: 0 } });
      return true;
    }
    if (r.path === '/trips') { r.ok(r.query.get('before') ? { trips: [old], nextBefore: null } : { trips: [current], nextBefore: current.id }); return true; }
    if (r.path === '/trips/old/turns') {
      turnsRequests++;
      r.ok({ tripId: 'old', turns: [{ id: 'old-turn', status: 'completed', revision: 0, materialIds: [], text: '老王两箱水饺',
        events: [
          { seq: 1, kind: 'change', payload: { lines: ['老王 水饺 +2 箱'] } },
          { seq: 2, kind: 'preview', payload: { preview: { ...summary, previewId: 'old-pre', draftId: 'old', revision: 0, choices: [null] } } },
          { seq: 3, kind: 'end', payload: { status: 'completed', text: '草稿已更新。', revision: 0 } },
        ] }] });
      return true;
    }
    if (r.path === '/trips/' + draft.id || r.path === '/trips/old') {
      r.ok({ ...latestTrip(), trip: { ...latestTrip().trip, id: r.path.split('/').at(-1) } }); return true;
    }
  });
  await picking.onShow();
  assert.equal(picking.data.formal.picking[0].quantity, 2);
  await delivery.onShow();
  assert.deepEqual(delivery.data.formal.unfinished, ['老王']);
  let modal;
  wx.showModal = spec => { modal = spec; };
  await delivery.nextTrip();
  assert.match(modal.content, /还有 1 家没确认送达：老王/);
  assert.ok(modal.confirmText.length <= 4, 'wx.showModal 的确认按钮最多 4 个字符');
  modal.success({ confirm: false });
  assert.ok(!requests.some(r => r.path.endsWith('next-draft')));
  await history.onShow();
  assert.equal(history.data.trips[0].current, true);
  await history.loadMore();
  assert.equal(history.data.trips.length, 2);
  assert.match(history.data.trips[1].total, /待补价/);
  await history.openTrip(tap({ id: old.id }));
  assert.equal(history.data.formal.id, old.id);
  assert.equal(history.data.historyTab, 'delivery');
  assert.equal(history.data.selectedShop, null);
  assert.equal(history.data.selectedTime, history.data.trips[1].time);
  assert.equal(history.data.formal.deliveryRows[0].lines[0].originalQuantity, '2');
  assert.equal(history.data.formal.deliveryRows[0].lines[0].quantity, '2');
  await history.openHistoryShop(tap({ sheetId: draft.customers[0].id }));
  assert.equal(history.data.selectedShop.customer, '老王');
  history.closeHistoryShop();
  assert.equal(history.data.selectedShop, null);
  await history.switchHistoryTab(tap({ tab: 'picking' }));
  assert.equal(history.data.historyTab, 'picking');
  await history.switchHistoryTab(tap({ tab: 'turns' }));
  assert.equal(history.data.historyTab, 'turns');
  assert.equal(history.data.tripTurns.length, 1);
  assert.deepEqual(history.data.tripTurns[0].changes, ['老王 水饺 +2 箱']);
  assert.match(history.data.tripTurns[0].previewLabel, /送货单预览/);
  await history.switchHistoryTab(tap({ tab: 'delivery' }));
  await history.switchHistoryTab(tap({ tab: 'turns' }));
  assert.equal(turnsRequests, 1);
  assert.equal(history.saveFieldEdit, undefined);
  await delivery.openSheet(tap({ tripId: draft.id, sheetId: draft.customers[0].id }));
  delivery.beginFieldEdit(tap({ id: draft.customers[0].items[0].id }));
  delivery.editDeliveryField({ ...tap({ field: 'receivedQuantity' }), detail: { value: '1' } });
  await delivery.saveFieldEdit();
  assert.equal(delivery.data.sheet.lines[0].receivedQuantity, 1);
  await delivery.completeDelivery();
  assert.equal(delivery.data.sheet.balance.due, '82.00');
  await delivery.closeSheet();
  assert.deepEqual(delivery.data.formal.unfinished, []);
  wx.showModal = () => assert.fail('全部送达时直接开始下一趟');
  await delivery.nextTrip();
  assert.equal(navigation.at(-1), '/pages/agent/index');
  await picking.onShow();
  assert.equal(picking.data.formal, null);
  assert.equal(requests.filter(r => r.path === '/session/wechat').length, 1);
});

test('Delivery MVP ships four native tabs and the profile tab shares the workspace session safely', async t => {
  const draft = order();
  const { page, pageFor, navigation, handle } = setup(t, draft);
  const app = require('../code/dist/app.json');
  assert.equal(app.tabBar.custom, undefined);
  assert.deepEqual(app.tabBar.list.map(item => item.text), ['助手', '取货', '送货', '我的']);

  const profile = pageFor('profile');
  await profile.onShow();
  assert.equal(profile.data.signedIn, false);
  assert.equal(profile.data.revokeFailed, false);

  const parties = [{ id: 'party-1', name: '老王' }, { id: 'party-2', name: '老李' }];
  let revokeAttempts = 0;
  handle(request => {
    if (request.path === '/workspace') {
      request.ok({ draft: structuredClone(draft), parties: structuredClone(parties), draftConfirmed: false, currentTrip: null });
      return true;
    }
    if (request.path === '/session' && request.method === 'DELETE') {
      revokeAttempts += 1;
      if (revokeAttempts === 1) request.fail();
      else request.ok(null, 204);
      return true;
    }
    return false;
  });

  await profile.login();
  assert.equal(profile.data.signedIn, true);
  assert.ok(app.pages.includes('pages/history/index'));
  assert.ok(app.pages.includes('pages/workspace/index'));
  assert.equal(profile.data.tripMode, undefined);
  assert.equal(profile.data.partyCount, undefined);

  const picking = pageFor('trip-picking');
  await picking.onShow();
  assert.equal(picking.data.signedIn, true);

  profile.openHistory();
  profile.openHistory();
  assert.deepEqual(navigation, ['/pages/history/index']);

  await page.onShow();
  assert.equal(page.data.signedIn, true);
  wx.showModal = spec => spec.success({ confirm: true });
  profile.logout();
  await until(() => !profile.data.busy);
  assert.equal(agentSession.token, '');
  assert.equal(profile.data.signedIn, false);
  assert.equal(profile.data.revokeFailed, true);
  assert.notEqual(profile.data.error, '');

  await profile.logout();
  assert.equal(revokeAttempts, 2);
  assert.equal(profile.data.revokeFailed, false);

  await page.onShow();
  assert.equal(page.data.signedIn, false);
});

test('Agent drops the top strip and keeps the next action only on the latest linear card', async t => {
  const wxml = fs.readFileSync(require.resolve('../code/dist/pages/agent/index.wxml'), 'utf8');
  assert.equal(wxml.includes('draft-strip'), false);
  assert.equal(wxml.includes('退出登录'), false);
  assert.equal(wxml.includes('size="mini"'), false);
  assert.ok(wxml.includes('trip-pill'), '送货态保留进度胶囊');

  const draft = order();
  const { page, requests, event, handle, setTurns, setConfirmed, setDelivery, titles, card } = setup(t, draft);
  await page.onShow();
  await page.login();
  assert.equal(page.data.turns.length, 0);
  assert.equal(page.data.draftSummary.hasLines, true);
  assert.match(page.data.draftSummary.label, /当前整单 · 1 家 1 样/);
  assert.equal(page.data.draftSummary.customerCount, 1);
  assert.equal(page.data.draftSummary.lineCount, 1);
  assert.equal(page.data.draftSummary.knownTotalLabel, '¥164.00');
  assert.equal(page.data.draftSummary.hasTodo, false);
  assert.equal(page.data.draftSummary.todoText, '单价齐全，可直接出单');
  assert.equal(page.data.navTitle, '录单助手');

  const first = { id: 'turn-1', text: '水饺两箱', materialIds: [], status: 'completed', revision: draft.revision,
    events: [event('change', { lines: ['老王 水饺 数量：1箱 → 2箱'] }),
      event('end', { status: 'completed', text: '草稿已更新。', revision: draft.revision })] };
  const second = { id: 'turn-2', text: '再加一箱', materialIds: [], status: 'completed', revision: draft.revision,
    events: [event('change', { lines: ['老王 水饺 数量：2箱 → 3箱'] }),
      event('end', { status: 'completed', text: '草稿已更新。', revision: draft.revision })] };
  setTurns([first, second]);
  await page.onShow();
  assert.equal(page.data.turns[0].changes.length, 1);
  assert.equal(page.data.turns[1].changes.length, 1);
  assert.equal(page.data.draftSummary.reportTurnId, 'turn-2');
  assert.equal(page.data.undoTurnId, 'turn-2');

  const preview = { ...card, revision: draft.revision };
  const previewTurn = { id: 'preview-turn', text: '生成送货单', materialIds: [], status: 'completed', revision: draft.revision,
    events: [event('plan', { steps: [{ id: 'confirm', text: '等你确认出单' }, { id: 'issued', text: '出单完成' }] }),
      event('step', { id: 'confirm', state: 'needs_input' }),
      event('preview', { preview }),
      event('end', { status: 'completed', text: '请确认', revision: draft.revision })] };
  handle(request => {
    if (request.path === '/agent/turns') {
      assert.equal(request.data.text, '生成送货单');
      assert.deepEqual(request.data.direct, { intent: 'preview' });
      request.ok({ turnId: previewTurn.id }, 202);
      return true;
    }
    if (request.path === '/agent/turns/preview-turn/events') {
      setTurns([first, second, previewTurn]);
      request.ok({ status: 'completed', events: previewTurn.events });
      return true;
    }
    if (request.path === '/trips/confirm') {
      assert.equal(request.data.previewId, preview.previewId);
      setConfirmed(true, preview.previewId);
      setDelivery({ tripId: draft.id, version: 1, statusRevision: 0, shops: [
        { sheetId: draft.customers[0].id, customer: '老王', locked: false, totalCents: 16400, pendingPrices: 0 },
      ] });
      request.ok({ picking: [] });
      return true;
    }
  });

  await page.previewShortcut();
  page.stopPolling();
  await page.poll();
  assert.equal(page.data.turns.at(-1).preview.active, true);
  assert.equal(page.data.navTitle, '录单助手');
  await page.confirm(tap({ id: preview.previewId }));
  assert.equal(page.data.turns.at(-1).issued, true);
  assert.equal(page.data.navTitle, '送货助手');
  assert.equal(titles.at(-1), '送货助手');
  assert.match(page.data.deliverySummary.label, /0\/1/);
  assert.ok(requests.some(request => request.path === '/trips/confirm'));
});

test('Delivery MVP lists shops before opening a sheet and picking stays a flat read-only view', async t => {
  const deliveryWxml = fs.readFileSync(require.resolve('../code/dist/pages/trip-delivery/index.wxml'), 'utf8');
  assert.equal(deliveryWxml.includes('order-line'), false);
  assert.equal(deliveryWxml.includes('size="mini"'), false);
  assert.equal(deliveryWxml.includes('cover-view'), false);
  assert.equal(deliveryWxml.includes('price-tag'), false, '正式送货单不出现草稿价格来源标签');
  const deliveryDetail = deliveryWxml.slice(0, deliveryWxml.indexOf('progress-card'));
  const deliveryList = deliveryWxml.slice(deliveryWxml.indexOf('progress-card'));
  assert.equal(deliveryDetail.includes('原订'), true, '门店详情展示原订数量');
  assert.equal(deliveryList.includes('原订'), false, '门店列表不展示原订数量');
  for (const token of ['确认送达并锁账', '点我改数/价', 'stepReceivedQuantity', 'toggleFieldEdit']) {
    assert.ok(deliveryDetail.includes(token), `门店详情缺少 ${token}`);
  }
  const pickingWxml = fs.readFileSync(require.resolve('../code/dist/pages/trip-picking/index.wxml'), 'utf8');
  const pickingFragment = fs.readFileSync(require.resolve('../code/dist/pages/workspace/picking.wxml'), 'utf8');
  for (const wxml of [pickingWxml, pickingFragment]) {
    assert.equal(wxml.includes('<checkbox'), false);
    assert.equal(wxml.includes('openSheet'), false);
  }
  assert.equal(pickingWxml.includes('size="mini"'), false);
  for (const token of ['冷库取货单', 'picking-qty-box', 'picking-qty-other']) {
    assert.ok(pickingWxml.includes(token), `取货单缺少 ${token}`);
  }

  const draft = order();
  draft.customers.push({
    id: 'c-2', customer: '老李', partyId: null,
    items: [{ id: 'i-2', product: '汤圆', brand: '', specification: '', unit: '箱', quantity: '1', price: '' }],
  });
  const { page, pageFor, handle } = setup(t, draft);
  await page.onShow();
  await page.login();
  const summary = previewTrip(draft, true);
  const statuses = statusesFor(summary.customers, 'pending');
  const formal = { trip: { id: draft.id, origin: 's2', versions: [{ ...summary, version: 1, savedAt: '2026-11-20T00:00:00Z' }],
    statuses, statusRevision: 0 }, picking: pickingList(summary.customers), deliveryEdits: {}, sheets: [] };
  const sheetId = draft.customers[0].id;
  handle(request => {
    if (request.path === '/workspace') {
      request.ok({ draft, parties: [], draftConfirmed: true, currentTrip: { id: draft.id } });
      return true;
    }
    if (request.path === `/trips/${draft.id}`) { request.ok(formal); return true; }
    if (request.path === `/trips/${draft.id}/sheets/${sheetId}`) {
      const customer = summary.customers[0];
      const lines = deliveryLines(customer, {}).map(line => ({ ...line, status: 'pending' }));
      request.ok({ sheet: { tripId: draft.id, sheetId, customer: customer.customer, version: 1, statusRevision: 0,
        reviewed: false, deliveryCompleted: false, orderCents: customer.totalCents, execution: deliverySummary(lines),
        amounts: deliveredBalance(customer, statuses, 0), lines } });
      return true;
    }
    return false;
  });

  const delivery = pageFor('trip-delivery');
  await delivery.onShow();
  assert.equal(delivery.data.sheetTarget, null);
  assert.equal(delivery.data.formal.deliveredCount, 0);
  const [first, second] = delivery.data.formal.deliveryRows;
  assert.equal(first.customer, '老王');
  assert.equal(first.dueLabel, '¥164.00');
  assert.equal(first.amountTitle, '预计应收');
  assert.equal(first.lineCount, 1);
  assert.equal(second.pendingPrices, 1);
  assert.equal(second.pendingPriceOnly, true);
  assert.equal(second.dueLabel, '待补价');
  assert.notEqual(second.dueLabel, '¥0.00');

  await delivery.openSheet(tap({ tripId: draft.id, sheetId }));
  assert.ok(delivery.data.sheetTarget);
  assert.equal(delivery.data.sheet.customer, '老王');
  assert.equal(delivery.data.sheet.lines.length, 1);
  assert.equal(delivery.data.sheet.lines[0].originalQuantity, '2');
  delivery.closeSheet();
  assert.equal(delivery.data.sheetTarget, null);
});

test('Agent starts the next trip from delivery cards with a guard for unfinished shops', async t => {
  const draft = order();
  const { page, requests, event, handle, setDraft, setConfirmed, setDelivery, setTurns } = setup(t, draft);
  const turn = { id: 'turn-1', text: '老王水饺两箱', materialIds: [], revision: draft.revision, status: 'completed',
    events: [event('end', { status: 'completed', text: '已整理', revision: draft.revision })] };
  const shops = locked => [{ sheetId: draft.customers[0].id, customer: '老王', locked, totalCents: 16400, pendingPrices: 0 }];
  setConfirmed(true);
  setDelivery({ tripId: draft.id, version: 1, statusRevision: 0, shops: shops(false) });
  setTurns([turn]);
  await page.onShow();
  await page.login();
  assert.equal(page.data.deliverySummary.allDelivered, false);
  assert.equal(page.data.deliverySummary.unfinished.length, 1);

  let modal;
  global.wx.showModal = spec => { modal = spec; };
  await page.nextTrip();
  assert.match(modal.content, /还有 1 家没确认送达：老王/);
  assert.match(modal.content, /历史/);
  assert.ok(modal.confirmText.length <= 4, 'wx.showModal 的确认按钮最多 4 个字符');
  modal.success({ confirm: false });
  assert.equal(requests.some(request => request.path === '/trips/next-draft'), false);
  assert.equal(page.data.confirmed, true);

  setDelivery({ tripId: draft.id, version: 1, statusRevision: 1, shops: shops(true) });
  await page.onShow();
  assert.equal(page.data.deliverySummary.allDelivered, true);
  assert.equal(page.data.deliverySummary.unfinished.length, 0);
  assert.equal(page.data.navTitle, '送货助手');

  global.wx.showModal = () => assert.fail('全部送达时无需弹窗，直接开始下一趟');
  handle(request => {
    if (request.path !== '/trips/next-draft') return false;
    assert.equal(request.data.draftId, draft.id);
    assert.ok(request.data.requestId);
    setDraft({ ...draft, id: 'next-trip', revision: 0 });
    setConfirmed(false);
    setTurns([]);
    setDelivery(null);
    request.ok({ draft: { ...draft, id: 'next-trip', revision: 0 } });
    return true;
  });
  await page.nextTrip();
  assert.ok(requests.some(request => request.path === '/agent/card-actions' && request.data.action === 'next'));
  assert.ok(requests.some(request => request.path === '/trips/next-draft'));
  assert.equal(page.data.confirmed, false);
  assert.equal(page.data.turns.length, 0);
  assert.equal(page.data.navTitle, '录单助手');
});

test('A3-2 shows the pending customer choice card and posts the courier selection with remember', async t => {
  const draft = order();
  Object.assign(draft.customers[0], { customer: '阿强' });
  delete draft.customers[0].partyId;
  const customerId = draft.customers[0].id;
  const memory = () => ({ draftId: draft.id, revision: draft.revision, confirmed: false,
    customers: [{ id: 'p-strong', name: '强记面馆' }, { id: 'p-wang', name: '王记餐饮' }],
    mentions: [{ draftCustomerId: customerId, resolution: { status: 'candidate_only', customerId: null,
      candidates: [{ customerId: 'p-strong', canonicalName: '强记面馆' }] } }],
    prices: [] });
  const { page, event, handle, setTurns } = setup(t, draft);
  const selections = [];
  handle(request => {
    if (request.path === '/agent/memory') { request.ok(memory()); return true; }
    if (request.path === '/agent/customer-choice') {
      selections.push(request.data);
      request.ok({ revision: draft.revision + 1, remembered: null });
      return true;
    }
    return false;
  });
  await page.onShow();
  await page.login();
  assert.equal(page.data.turns.length, 0);
  assert.equal(page.data.choices.length, 1, '起始卡也要显示选店卡');

  setTurns([{ id: 'turn-pending', text: '阿强一箱汤圆', materialIds: [], revision: draft.revision, status: 'completed',
    events: [event('change', { lines: ['阿强：待选店'] }),
      event('end', { status: 'completed', text: '草稿已更新。', revision: draft.revision })] }]);
  await page.onShow();
  assert.equal(page.data.choices.length, 1);
  assert.equal(page.data.choices[0].spoken, '阿强');
  assert.equal(page.data.choices[0].remember, true);
  assert.equal(page.data.choices[0].hint, '像下面这几家');
  assert.deepEqual(page.data.choices[0].candidates, [{ id: 'p-strong', name: '强记面馆' }]);
  assert.deepEqual(page.data.memoryNames, ['强记面馆', '王记餐饮']);
  assert.equal(page.data.turns[0].showChoices, true);

  await page.chooseCustomer(tap({ customer: customerId, party: 'p-strong' }));
  const first = selections.at(-1);
  assert.equal(first.choice, 'existing');
  assert.equal(first.customerId, 'p-strong');
  assert.equal(first.remember, true);
  assert.equal(first.draftCustomerId, customerId);
  assert.equal(first.draftId, draft.id);
  assert.equal(first.revision, draft.revision);
  assert.ok(first.requestId);

  page.toggleRemember(tap({ customer: customerId }));
  assert.equal(page.data.choices[0].remember, false);
  await page.chooseCustomer(tap({ customer: customerId, party: 'p-strong' }));
  assert.equal(selections.at(-1).remember, false);

  page.toggleRemember(tap({ customer: customerId }));
  assert.equal(page.data.choices[0].remember, true);
  await page.pickCustomer({ ...tap({ customer: customerId }), detail: { value: '1' } });
  assert.equal(selections.at(-1).customerId, 'p-wang');
  assert.equal(selections.at(-1).remember, true);

  await page.newCustomer(tap({ customer: customerId }));
  assert.equal(selections.at(-1).choice, 'new');
});

test('A3-2 reports a name conflict without an error and reloads after a draft conflict', async t => {
  const draft = order();
  Object.assign(draft.customers[0], { customer: '阿强' });
  delete draft.customers[0].partyId;
  const customerId = draft.customers[0].id;
  const { page, requests, event, handle, setTurns } = setup(t, draft);
  let mode = 'name_conflict';
  handle(request => {
    if (request.path === '/agent/conversation' && mode === 'reload_failed') {
      request.fail();
      return true;
    }
    if (request.path === '/agent/memory') {
      request.ok({ draftId: draft.id, revision: draft.revision, confirmed: false,
        customers: [{ id: 'p-strong', name: '强记面馆' }], prices: [],
        mentions: [{ draftCustomerId: customerId, resolution: { status: 'candidate_only', customerId: null,
          candidates: [{ customerId: 'p-strong', canonicalName: '强记面馆' }] } }] });
      return true;
    }
    if (request.path === '/agent/customer-choice') {
      if (mode !== 'name_conflict') request.ok({ error: 'draft_changed', message: '草稿已变化，请重新选择' }, 409);
      else request.ok({ revision: draft.revision + 1, remembered: false, rememberIssue: 'name_conflict' });
      return true;
    }
    return false;
  });
  setTurns([{ id: 'turn-pending', text: '阿强一箱汤圆', materialIds: [], revision: draft.revision, status: 'completed',
    events: [event('change', { lines: ['阿强：待选店'] }),
      event('end', { status: 'completed', text: '草稿已更新。', revision: draft.revision })] }]);
  await page.onShow();
  await page.login();
  await page.chooseCustomer(tap({ customer: customerId, party: 'p-strong' }));
  assert.match(page.data.notice, /没有记住/);
  assert.equal(page.data.error, '');

  const before = requests.filter(request => request.path === '/agent/conversation').length;
  mode = 'draft_changed';
  await page.chooseCustomer(tap({ customer: customerId, party: 'p-strong' }));
  assert.ok(requests.filter(request => request.path === '/agent/conversation').length > before);
  assert.equal(page.data.error, '草稿已变化，请重新选择');

  mode = 'reload_failed';
  await page.chooseCustomer(tap({ customer: customerId, party: 'p-strong' }));
  assert.equal(page.data.error, '草稿已变化，请重新选择');
});

test('A3-2 requires an explicit merge decision after choosing a shop with similar items', async t => {
  const draft = order();
  delete draft.customers[0].partyId;
  const draftCustomerId = draft.customers[0].id;
  const { page, handle } = setup(t, draft);
  const party = { id: 'party-1', name: '王记餐饮' };
  const writes = [];
  const toasts = [];
  let tapIndex;
  global.wx.showToast = toast => toasts.push(toast);
  global.wx.showActionSheet = options => {
    assert.match(options.alertText, /同款或相似明细/);
    assert.deepEqual(options.itemList, ['追加新增明细', '同款保留原明细']);
    if (tapIndex === undefined) options.fail({ errMsg: 'showActionSheet:fail cancel' });
    else options.success({ tapIndex });
  };
  handle(request => {
    if (request.path === '/agent/memory') {
      request.ok({ draftId: draft.id, revision: draft.revision, confirmed: false, customers: [party], prices: [],
        mentions: [{ draftCustomerId, resolution: { status: 'resolved', customerId: party.id, canonicalName: party.name } }] });
      return true;
    }
    if (request.path === '/agent/customer-choice') {
      writes.push(request.data);
      if (request.data.merge) request.ok({ revision: draft.revision + 1, remembered: true });
      else request.ok({ error: 'customer_merge_review', message: '有同款或相似明细，请选择如何合并。' }, 409);
      return true;
    }
    return false;
  });
  await page.onShow();
  await page.login();
  const event = tap({ customer: draftCustomerId, party: party.id });
  assert.equal(writes.length, 0);
  await page.chooseCustomer(event);
  assert.equal(writes.length, 1);
  assert.equal(toasts.length, 0);

  for (const [index, merge] of ['append', 'keep_existing'].entries()) {
    tapIndex = index;
    await page.chooseCustomer(event);
    const [initial, decision] = writes.slice(-2);
    assert.equal(initial.merge, undefined);
    assert.equal(decision.merge, merge);
    assert.equal(decision.revision, initial.revision);
    assert.notEqual(decision.requestId, initial.requestId);
  }
  assert.equal(toasts.length, 2);
});

test('A3-2 keeps rendering the conversation when draft memory cannot be read', async t => {
  const draft = order();
  const { page, event, handle, setTurns } = setup(t, draft);
  setTurns([{ id: 'turn-1', text: '水饺两箱', materialIds: [], revision: draft.revision, status: 'completed',
    events: [event('change', { lines: ['老王 水饺 +2 箱'] }),
      event('end', { status: 'completed', text: '草稿已更新。', revision: draft.revision })] }]);
  handle(request => {
    if (request.path === '/agent/memory') { request.fail(); return true; }
    return false;
  });
  await page.onShow();
  await page.login();
  assert.equal(page.data.memoryFailed, true);
  assert.equal(page.data.turns.length, 1);
  assert.equal(page.data.turns[0].reply, '');
  assert.equal(page.data.error, '');
  assert.deepEqual(page.data.choices, []);
  await page.reload();
});

test('A3-2 offers not-him only for links still pointing at a draft customer', async t => {
  const draft = order();
  Object.assign(draft.customers[0], { customer: '王记餐饮', partyId: 'party-1' });
  const customerId = draft.customers[0].id;
  const { page, event, handle, setDraft, setTurns } = setup(t, draft);
  const link = { draftCustomerId: customerId, spoken: '老王', customerId: 'party-1', canonicalName: '王记餐饮',
    matchedBy: 'alias', merged: false };
  const turn = { id: 'turn-link', text: '老王两箱水饺', materialIds: [], revision: draft.revision, status: 'completed',
    events: [event('change', { lines: ['老王 → 王记餐饮（记住的叫法）'] }),
      event('customer_links', { links: [link,
        { ...link, draftCustomerId: 'merged-away', merged: true }] }),
      event('end', { status: 'completed', text: '草稿已更新。', revision: draft.revision })] };
  setTurns([turn]);
  let payload;
  handle(request => {
    if (request.path === '/agent/customer-choice') {
      payload = request.data;
      request.ok({ revision: draft.revision + 1, remembered: null });
      return true;
    }
    return false;
  });
  await page.onShow();
  await page.login();
  assert.equal(page.data.turns[0].links.length, 1);
  assert.equal(page.data.turns[0].links[0].label, '老王 → 王记餐饮');
  await page.notHim(tap({ turn: turn.id, customer: customerId }));
  assert.equal(payload.choice, 'unlink');
  assert.equal(payload.spoken, '老王');
  assert.equal(payload.draftCustomerId, customerId);
  assert.equal(payload.draftId, draft.id);
  assert.equal(payload.revision, draft.revision);

  const canonical = { ...draft, customers: [{ ...draft.customers[0], customer: '王记餐饮' }] };
  setDraft(canonical);
  setTurns([{ ...turn, id: 'turn-canonical', events: [event('change', { lines: ['王记餐饮：认出熟客'] }),
    event('customer_links', { links: [{ ...link, spoken: '王记餐饮', matchedBy: 'canonical' }] }),
    event('end', { status: 'completed', text: '草稿已更新。', revision: canonical.revision })] }]);
  await page.onShow();
  assert.equal(page.data.turns[0].links[0].label, '王记餐饮：已关联客户');
});

test('客户档案按店名和叫法搜索，换绑后按 ID 重新定位，解绑前必须确认', async t => {
  const { pageFor, requests, handle } = setup(t, order());
  agentSession.token = token;
  const customers = ['王记餐饮', '王记餐饮', '李记'].map((name, i) =>
    ({ name, id: 'p' + i, aliasCount: 1, regularPriceCount: 0 }));
  let aliases = [{ alias: '老王 VIP 群', customerId: 'p1', canonicalName: '王记餐饮' }];
  let fail = false;
  handle(req => {
    if (req.path === '/customers') req.ok({ customers });
    else if (req.path === '/customer-aliases') fail ? req.fail() : req.ok({ aliases });
    else if (req.path === '/customers/p2') req.ok({ customer: customers[2], aliases });
    else if (req.path === '/customer-aliases/unbind') {
      assert.equal(req.data.alias, '老王 VIP 群');
      assert.ok(req.data.requestId);
      aliases = [];
      req.ok({ removed: true });
    } else return false;
    return true;
  });
  const page = pageFor('customers');
  await page.onShow();
  const search = value => {
    page.onSearchInput({ detail: { value } });
    return page.data.filteredCustomers.map(c => c.id);
  };
  assert.deepEqual(search('王记'), ['p0', 'p1']);
  assert.deepEqual(search(' vip '), ['p1']);
  assert.deepEqual(page.data.filteredCustomers, [{ id: 'p1', name: '王记餐饮' }]);
  if (fs.existsSync(wcc)) assert.doesNotMatch(compilePageTemplate('customers')(page.data).text, /老王 VIP 群/);
  assert.equal(requests.length, 2, '搜索不重复请求');
  fail = true;
  await page.retryLoad();
  assert.match(page.data.aliasError, /叫法/);
  assert.deepEqual(search('老王'), ['p1'], '临时读取失败保留已加载的别名');
  aliases = [{ ...aliases[0], customerId: 'p2', canonicalName: '李记' }];
  fail = false;
  await page.retryLoad();
  assert.equal(page.data.aliasError, '');
  assert.deepEqual(page.data.filteredCustomers.map(c => c.id), ['p2']);
  await page.openCustomer(tap({ id: 'p2' }));
  const unbind = () => page.unbindAlias(tap({ alias: '老王 VIP 群' }));
  const calls = () => requests.filter(r => r.path === '/customer-aliases/unbind').length;
  let modal;
  wx.showModal = spec => { modal = spec; };
  unbind();
  assert.match(modal.content, /老王 VIP 群.*李记/);
  assert.ok(modal.confirmText.length <= 4);
  modal.success({ confirm: false });
  assert.equal(calls(), 0);
  unbind();
  modal.success({ confirm: true });
  await until(() => !page.data.busy);
  assert.equal(calls(), 1);
  assert.deepEqual(page.data.detailAliases, []);
  page.backToList();
  assert.deepEqual(page.data.filteredCustomers, []);
  page.clearSearch();
  assert.equal(page.data.filteredCustomers.length, 3);
});

test('A3-2 choice and alias controls avoid mini buttons and keep alias management in customer details', () => {
  const agentWxml = fs.readFileSync(require.resolve('../code/dist/pages/agent/index.wxml'), 'utf8');
  const profileWxml = fs.readFileSync(require.resolve('../code/dist/pages/profile/index.wxml'), 'utf8');
  assert.equal(agentWxml.includes('size="mini"'), false);
  assert.equal(profileWxml.includes('size="mini"'), false);
  assert.doesNotMatch(profileWxml, /记住的叫法|unbindAlias/);
  assert.match(fs.readFileSync(require.resolve('../code/dist/pages/customers/index.wxml'), 'utf8'), /bindtap="unbindAlias"/);
});

function priceMemory(draft, prices) {
  return { draftId: draft.id, revision: draft.revision, confirmed: false, customers: [], mentions: [], prices };
}

function pricedDraft() {
  const draft = order();
  Object.assign(draft.customers[0], { customer: '王记餐饮', partyId: 'party-1' });
  const base = draft.customers[0].items[0];
  draft.customers[0].items = [
    { ...base, id: 'line-a', product: '水饺', price: null },
    { ...base, id: 'line-b', product: '馄饨', price: null },
    { ...base, id: 'line-c', product: '汤圆', price: null },
  ];
  return draft;
}

test('A3-2 price hints show latest, earlier and variant prices and only tapped suggestions are adopted', async t => {
  const wxml = fs.readFileSync(require.resolve('../code/dist/pages/agent/index.wxml'), 'utf8');
  assert.ok(wxml.includes('全部沿用'));
  assert.ok(wxml.includes('沿用上次价并重新预览'));
  const draft = pricedDraft();
  const customerId = draft.customers[0].id;
  const prices = [
    { draftCustomerId: customerId, lineId: 'line-a', customerId: 'party-1', status: 'exact_match',
      unitPriceCents: 8200, issuedAt: '2026-11-18T12:00:00.000Z', previousDistinctPrice: null },
    { draftCustomerId: customerId, lineId: 'line-b', customerId: 'party-1', status: 'exact_match',
      unitPriceCents: 7800, issuedAt: '2026-11-17T12:00:00.000Z',
      previousDistinctPrice: { unitPriceCents: 8000, issuedAt: '2026-10-30T12:00:00.000Z', tripId: 't-old', sheetId: 's-old' } },
    { draftCustomerId: customerId, lineId: 'line-c', customerId: 'party-1', status: 'ambiguous_variants',
      candidates: [
        { unitPriceCents: 9000, issuedAt: '2026-11-16T12:00:00.000Z', tripId: 't-1', sheetId: 's-1', brand: '甲牌', spec: '500g' },
        { unitPriceCents: 9500, issuedAt: '2026-11-15T12:00:00.000Z', tripId: 't-2', sheetId: 's-2', brand: '乙牌', spec: '1kg' },
      ] },
  ];
  const { page, event, handle, setTurns } = setup(t, draft);
  const posts = [];
  handle(request => {
    if (request.path === '/agent/memory') { request.ok(priceMemory(draft, prices)); return true; }
    if (request.path === '/agent/price-adopt') {
      posts.push(request.data);
      request.ok({ revision: draft.revision + 1, adopted: request.data.lines.length });
      return true;
    }
    return false;
  });
  setTurns([{ id: 'turn-priced', text: '王记餐饮两箱水饺', materialIds: [], revision: draft.revision, status: 'completed',
    events: [event('change', { lines: ['王记餐饮 水饺 +2 箱'] }),
      event('end', { status: 'completed', text: '草稿已更新。', revision: draft.revision })] }]);
  await page.onShow();
  await page.login();
  assert.equal(posts.length, 0, '页面加载不得自动沿用');
  assert.equal(page.data.adoptableCount, 2);
  assert.match(page.data.priceHints['line-a'].text, /上次 ¥82\.00（11-18）/);
  assert.match(page.data.priceHints['line-b'].text, /更早 ¥80\.00（10-30）/);
  assert.equal(page.data.priceHints['line-c'].text, '上次买过几种，选一种');
  assert.equal(page.data.priceHints['line-c'].options[0].text, '甲牌 500g ¥90.00');
  assert.deepEqual(page.data.priceHints['line-a'].options, [{ cents: 8200, text: '沿用' }]);
  assert.equal(page.data.priceHints['line-b'].options[1].cents, 8000);

  await page.adoptPrice(tap({ line: 'line-a', customer: customerId, cents: 8200 }));
  assert.equal(posts.length, 1);
  assert.equal(posts[0].lines.length, 1);
  assert.equal(posts[0].lines[0].unitPriceCents, 8200);
  assert.ok(Number.isInteger(posts[0].lines[0].unitPriceCents));
  assert.equal(posts[0].lines[0].draftCustomerId, customerId);
  assert.equal(posts[0].lines[0].lineId, 'line-a');
  assert.equal(posts[0].draftId, draft.id);
  assert.equal(posts[0].revision, draft.revision);
  assert.ok(posts[0].requestId);

  await page.adoptPrice(tap({ line: 'line-b', customer: customerId, cents: 8000 }));
  assert.equal(posts.at(-1).lines[0].unitPriceCents, 8000);
  assert.equal(posts.at(-1).lines[0].variant, undefined);

  await page.adoptPrice(tap({ line: 'line-c', customer: customerId, cents: 9500, brand: '乙牌', spec: '1kg' }));
  assert.deepEqual(posts.at(-1).lines[0].variant, { brand: '乙牌', spec: '1kg' });

  await page.adoptAll();
  assert.deepEqual(posts.at(-1).lines.map(line => [line.lineId, line.unitPriceCents]),
    [['line-a', 8200], ['line-b', 7800]]);
  assert.equal(posts.at(-1).lines.some(line => line.lineId === 'line-c'), false);
});

test('A3-2 adopt-all-and-preview writes before requesting a preview and stays quiet on failure', async t => {
  const draft = pricedDraft();
  const customerId = draft.customers[0].id;
  const prices = [
    { draftCustomerId: customerId, lineId: 'line-a', customerId: 'party-1', status: 'exact_match',
      unitPriceCents: 8200, issuedAt: '2026-11-18T12:00:00.000Z', previousDistinctPrice: null },
    { draftCustomerId: customerId, lineId: 'line-b', customerId: 'party-1', status: 'exact_match',
      unitPriceCents: 7800, issuedAt: '2026-11-17T12:00:00.000Z', previousDistinctPrice: null },
  ];
  const { page, handle } = setup(t, draft);
  const toasts = [];
  const writes = [];
  const turns = [];
  let fail = false;
  let failReload = false;
  let conversations = 0;
  global.wx.showToast = spec => toasts.push(spec);
  handle(request => {
    if (request.path === '/agent/conversation') {
      conversations++;
      if (failReload) { request.fail(); return true; }
      return false;
    }
    if (request.path === '/agent/memory') { request.ok(priceMemory(draft, prices)); return true; }
    if (request.path === '/agent/price-adopt') {
      if (fail) request.ok({ error: 'price_not_suggested', message: '这个价格不在历史成交价里，请刷新后再选。' }, 409);
      else {
        writes.push(request.data);
        request.ok({ revision: draft.revision + 1, adopted: request.data.lines.length });
      }
      return true;
    }
    if (request.path === '/agent/turns') {
      turns.push(request.data);
      request.ok({ turnId: 'preview-turn' }, 202);
      return true;
    }
    return false;
  });
  await page.onShow();
  await page.login();
  await page.adoptAllAndPreview();
  assert.equal(writes.length, 1);
  assert.equal(writes[0].lines.length, 2);
  assert.equal(turns.length, 1);
  assert.equal(turns[0].text, '生成送货单');
  assert.deepEqual(turns[0].direct, { intent: 'preview' });
  assert.deepEqual(toasts, [{ title: '已填入单价', icon: 'success' }]);

  page.stopPolling();
  page.setData({ polling: false, error: '' });
  fail = true;
  const beforeConversations = conversations;
  const beforeTurns = turns.length;
  await page.adoptAllAndPreview();
  assert.equal(turns.length, beforeTurns, '写入失败不得发预览请求');
  assert.ok(conversations > beforeConversations, '冲突后应重新拉取对话');
  assert.match(page.data.error, /不在历史成交价里/);
  assert.equal(toasts.length, 1, '失败时不得提示已填入');

  failReload = true;
  await page.adoptAllAndPreview();
  assert.match(page.data.error, /不在历史成交价里/);
  assert.equal(turns.length, beforeTurns);
  assert.equal(toasts.length, 1);
});

test('A3-2 never adopts prices while loading, polling or reloading the conversation', async t => {
  const draft = pricedDraft();
  const customerId = draft.customers[0].id;
  const prices = [{ draftCustomerId: customerId, lineId: 'line-a', customerId: 'party-1', status: 'exact_match',
    unitPriceCents: 8200, issuedAt: '2026-11-18T12:00:00.000Z', previousDistinctPrice: null }];
  const { page, event, handle, setTurns } = setup(t, draft);
  let adopts = 0;
  handle(request => {
    if (request.path === '/agent/memory') { request.ok(priceMemory(draft, prices)); return true; }
    if (request.path === '/agent/price-adopt') { adopts++; request.ok({ revision: draft.revision + 1, adopted: 1 }); return true; }
    if (request.path === '/agent/turns/running-turn/events') {
      request.ok({ status: 'completed', events: [event('end', { status: 'completed', text: '好了', revision: draft.revision })] });
      return true;
    }
    return false;
  });
  setTurns([{ id: 'running-turn', text: '王记餐饮两箱水饺', materialIds: [], revision: draft.revision, status: 'running',
    events: [event('plan', { steps: [{ id: 'intent', text: '看懂你的意思' }] })] }]);
  await page.onShow();
  await page.login();
  page.stopPolling();
  assert.equal(page.data.adoptableCount, 1);
  await page.poll();
  assert.equal(adopts, 0);
  await page.reload();
  assert.equal(adopts, 0);
});

test('6.5-2 tags draft and preview lines with price source, a discontinued flag and catalog hints', async t => {
  const draft = order();
  const customer = draft.customers[0];
  const base = customer.items[0];
  Object.assign(base, { price: '82', priceSource: 'customer_history', catalogStatus: 'active', priceHint: null });
  customer.items.push({ ...base, id: 'line-catalog', product: '鸭血', quantity: '2', unit: '盒', price: '6',
    priceSource: 'catalog', catalogStatus: 'discontinued',
    priceHint: '已下架，请核实库存。 库内仅记 ¥6.00（未标箱价）' });
  customer.items.push({ ...base, id: 'line-exact', product: '汤圆', quantity: '1', unit: '箱', price: '30',
    priceSource: 'catalog', catalogStatus: 'discontinued', priceHint: '已下架，请核实库存' });
  customer.items.push({ ...base, id: 'line-spoken', product: '馄饨', quantity: '3', unit: '袋', price: '15',
    priceSource: 'spoken', catalogStatus: 'active', priceHint: null });
  customer.items.push({ ...base, id: 'line-customer', product: '牛肉', quantity: '1', unit: '箱', price: '180',
    priceSource: 'customer_price', catalogStatus: 'active', priceHint: null });
  customer.items.push({ ...base, id: 'line-manual', product: '羊肉', quantity: '1', unit: '箱', price: '90',
    priceSource: 'manual', catalogStatus: 'active', priceHint: null });
  const { page, event, setTurns } = setup(t, draft);
  const preview = { ...previewTrip(draft, true), previewId: 'pre-1', draftId: draft.id, revision: draft.revision, choices: [null] };
  setTurns([{ id: 'preview-turn', text: '生成送货单', materialIds: [], status: 'completed', revision: draft.revision,
    events: [event('preview', { preview }),
      event('end', { status: 'completed', text: '请确认', revision: draft.revision })] }]);
  await page.onShow();
  await page.login();

  const lines = page.data.draftSummary.customers[0].lines;
  assert.equal(lines[0].priceSourceLabel, '上次成交');
  assert.equal(lines[0].discontinued, false);
  assert.equal(lines[0].catalogHint, '');
  assert.equal(lines[1].priceSourceLabel, '原价');
  assert.equal(lines[1].priceSource, 'catalog');
  assert.equal(lines[1].discontinued, true);
  assert.equal(lines[1].catalogHint, '库里只有散价 ¥6，没箱价');
  assert.equal(lines[2].discontinued, true);
  assert.equal(lines[2].catalogHint, '', '黄牌已表达的下架文案不重复刷出');
  assert.equal(lines[3].priceSourceLabel, '');
  assert.equal(lines[3].discontinued, false);
  assert.equal(lines[4].priceSourceLabel, '客户价格');
  assert.equal(lines[4].priceSource, 'customer_price');
  assert.equal(lines[5].priceSourceLabel, '手改价');
  assert.equal(lines[5].priceSource, 'manual');

  const items = page.data.turns[0].preview.customers[0].items;
  assert.equal(items[0].priceSourceLabel, '上次成交');
  assert.equal(items[1].priceSourceLabel, '原价');
  assert.equal(items[1].discontinued, true);
  assert.equal(items[1].catalogHint, '库里只有散价 ¥6，没箱价');
  assert.equal(items[2].catalogHint, '');
  assert.equal(items[3].priceSourceLabel, '');
  assert.equal(items[4].priceSourceLabel, '客户价格');
  assert.equal(items[5].priceSourceLabel, '手改价');

  const wxml = fs.readFileSync(require.resolve('../code/dist/pages/agent/index.wxml'), 'utf8');
  for (const token of ['price-tag-history', 'price-tag-catalog', 'warn-tag', '已下架']) {
    assert.ok(wxml.includes(token), `缺少价格来源结构 ${token}`);
  }
  const deliveryWxml = fs.readFileSync(require.resolve('../code/dist/pages/trip-delivery/index.wxml'), 'utf8');
  assert.equal(deliveryWxml.includes('price-tag'), false, '正式送货单不展示草稿价格来源标签');
});

function catalogDraft() {
  const draft = order();
  Object.assign(draft.customers[0].items[0], { product: '鸭血', brand: '', specification: '', unit: '盒',
    quantity: '2', price: null, priceSource: null, catalogStatus: 'ambiguous', priceHint: null });
  return draft;
}

function catalogChoices() {
  return [{ draftCustomerId: '', lineId: '', status: 'ambiguous', priceHint: null, candidates: [
    { productId: 'p-duck', variantId: 'v-300', product: '鸭血', brand: '甲牌', specification: '300g', unit: '盒',
      priceCents: 700, status: 'active' },
    { productId: 'p-duck', variantId: 'v-500', product: '鸭血', brand: '乙牌', specification: '500g', unit: null,
      priceCents: 900, status: 'discontinued' },
  ] }];
}

test('6.5-2 catalog cards choose a variant or keep external with idempotent posts and conflict reloads', async t => {
  const draft = catalogDraft();
  const customer = draft.customers[0];
  const line = customer.items[0];
  const { page, requests, event, handle, setTurns } = setup(t, draft);
  const choices = () => catalogChoices().map(choice => ({ ...choice, draftCustomerId: customer.id, lineId: line.id }));
  const posts = [];
  const toasts = [];
  let conversations = 0;
  let mode = 'success';
  global.wx.showToast = spec => toasts.push(spec);
  setTurns([{ id: 'turn-catalog', text: '老王两盒鸭血', materialIds: [], revision: draft.revision, status: 'completed',
    events: [event('change', { lines: ['老王 鸭血 +2 盒'] }),
      event('end', { status: 'completed', text: '草稿已更新。', revision: draft.revision })] }]);
  handle(request => {
    if (request.path === '/agent/conversation') { conversations++; return false; }
    if (request.path === '/agent/memory') {
      request.ok({ draftId: draft.id, revision: draft.revision, confirmed: false, customers: [], mentions: [], prices: [],
        catalogChoices: choices() });
      return true;
    }
    if (request.path === '/agent/catalog-choice') {
      posts.push(request.data);
      if (mode === 'conflict') {
        request.ok({ error: 'catalog_choice_changed', message: '候选规格已更新，请刷新后重新选择' }, 409);
        return true;
      }
      if (request.data.choice === 'variant') {
        request.ok({ revision: draft.revision + 1, item: { ...line, price: '7.00', priceSource: 'catalog' },
          priceUpdates: [{ draftCustomerId: customer.id, lineId: line.id, product: '鸭血', beforePrice: null,
            beforeSource: null, price: '7.00', priceSource: 'catalog', text: '鸭血：待补价 → 库内价 ¥7.00' }] });
      } else {
        request.ok({ revision: draft.revision + 1, item: { ...line, catalogStatus: 'external', priceHint: null },
          priceUpdates: [] });
      }
      return true;
    }
    return false;
  });
  await page.onShow();
  await page.login();

  assert.equal(page.data.catalogChoices.length, 1);
  const choice = page.data.catalogChoices[0];
  assert.equal(choice.customerName, '老王');
  assert.equal(choice.lineLabel, '鸭血 2 盒');
  assert.equal(choice.hint, '库内有多款货品或规格，请选定后核对单价');
  assert.deepEqual(choice.candidates.map(candidate => candidate.label), [
    '甲牌 鸭血 300g · 盒 ¥7.00',
    '乙牌 鸭血 500g · 库内 ¥9.00（未标单位） · 已下架',
  ]);
  assert.deepEqual(choice.candidates.map(candidate => candidate.warn), [false, true]);
  const cardWxml = fs.readFileSync(require.resolve('../code/dist/pages/agent/index.wxml'), 'utf8');
  assert.ok(cardWxml.includes('都不是，按新货记'));
  assert.ok(cardWxml.includes('catalog-choices'));

  await page.chooseCatalogVariant(tap({ line: line.id, variant: 'v-300' }));
  const variantPost = posts.at(-1);
  assert.equal(variantPost.choice, 'variant');
  assert.equal(variantPost.variantId, 'v-300');
  assert.equal(variantPost.draftCustomerId, customer.id);
  assert.equal(variantPost.lineId, line.id);
  assert.equal(variantPost.draftId, draft.id);
  assert.equal(variantPost.revision, draft.revision);
  assert.ok(variantPost.requestId, '货品选款复用幂等 requestId');
  assert.match(page.data.notice, /已选定规格/);
  assert.match(page.data.notice, /鸭血：待补价 → 库内价 ¥7\.00/);
  assert.equal(toasts.length, 0, '有价格更新说明时不再重复弹成功提示');
  assert.equal(page.data.error, '');

  page.setData({ notice: '旧的选款提示' });
  await page.keepExternalCatalog(tap({ line: line.id }));
  const externalPost = posts.at(-1);
  assert.equal(externalPost.choice, 'external');
  assert.equal(externalPost.variantId, undefined);
  assert.ok(externalPost.requestId);
  assert.equal(page.data.notice, '', '发起选款前清理上一轮提示');
  assert.deepEqual(toasts, [{ title: '已按库外新货保留', icon: 'success' }]);

  mode = 'conflict';
  page.setData({ notice: '', error: '' });
  const before = conversations;
  const toastsBefore = toasts.length;
  await page.chooseCatalogVariant(tap({ line: line.id, variant: 'v-500' }));
  assert.match(page.data.error, /候选规格已更新/);
  assert.ok(conversations > before, '冲突后自动刷新对话');
  assert.equal(toasts.length, toastsBefore, '失败时不得提示已选定');
  assert.equal(page.data.notice, '');
  assert.ok(requests.some(request => request.path === '/agent/catalog-choice'));
});

test('6.5-2 reports customer-price upgrades after choosing a shop without losing the name conflict note', async t => {
  const draft = order();
  Object.assign(draft.customers[0], { customer: '阿强' });
  delete draft.customers[0].partyId;
  const draftCustomerId = draft.customers[0].id;
  const lineId = draft.customers[0].items[0].id;
  const { page, event, handle, setTurns } = setup(t, draft);
  const toasts = [];
  let mode = 'remembered';
  global.wx.showToast = spec => toasts.push(spec);
  setTurns([{ id: 'turn-choice', text: '阿强两箱水饺', materialIds: [], revision: draft.revision, status: 'completed',
    events: [event('change', { lines: ['阿强：待选店'] }),
      event('end', { status: 'completed', text: '草稿已更新。', revision: draft.revision })] }]);
  handle(request => {
    if (request.path === '/agent/memory') {
      request.ok({ draftId: draft.id, revision: draft.revision, confirmed: false,
        customers: [{ id: 'p-qiang', name: '强记面馆' }], prices: [],
        mentions: [{ draftCustomerId, resolution: { status: 'resolved', customerId: 'p-qiang', canonicalName: '强记面馆' } }] });
      return true;
    }
    if (request.path === '/agent/customer-choice') {
      const priceUpdates = [{ draftCustomerId, lineId, product: '水饺', beforePrice: '82', beforeSource: 'catalog',
        price: '80', priceSource: 'customer_history', text: '水饺：库内价 ¥82.00 → 熟客价 ¥80.00' }];
      if (mode === 'remembered') request.ok({ revision: draft.revision + 1, remembered: true, priceUpdates });
      else request.ok({ revision: draft.revision + 1, remembered: false, rememberIssue: 'name_conflict', priceUpdates });
      return true;
    }
    return false;
  });
  await page.onShow();
  await page.login();
  assert.equal(page.data.choices.length, 1);

  await page.chooseCustomer(tap({ customer: draftCustomerId, party: 'p-qiang' }));
  assert.match(page.data.notice, /按客户价格更新：水饺：库内价 ¥82\.00 → 上次成交 ¥80\.00/);
  assert.equal(page.data.error, '');
  assert.deepEqual(toasts, [{ title: '已记住叫法', icon: 'success' }]);

  page.setData({ notice: '' });
  mode = 'conflict';
  await page.chooseCustomer(tap({ customer: draftCustomerId, party: 'p-qiang' }));
  assert.match(page.data.notice, /没有记住这个叫法/);
  assert.match(page.data.notice, /按客户价格更新/);
  assert.equal(page.data.error, '');
});

test('我的每次显示只校验工作区，成功态保留三行菜单和退出', async t => {
  const { pageFor, requests } = setup(t, order());
  const profile = pageFor('profile');
  agentSession.token = token;
  agentSession.remarkName = '配送一组';
  await profile.onShow();
  await profile.onShow();
  assert.deepEqual(requests.map(r => r.path), ['/workspace', '/workspace']);
  assert.equal(profile.data.aliases, undefined);
  assert.equal(profile.data.catalogSummary, undefined);
  if (fs.existsSync(wcc)) {
    const render = compilePageTemplate('profile');
    const tree = render(profile.data);
    assert.equal(tree.text.replace(/\s/g, ''), '客户档案›货品库›历史订单›退出登录');
    for (const action of ['openCustomers', 'openCatalog', 'openHistory', 'logout']) assert.equal(tree.count(action), 1);
    const entries = tree.attr('class', 'card menu-row');
    assert.deepEqual(entries.map(n => n.attr.bindtap), ['openCustomers', 'openCatalog', 'openHistory']);
    assert.ok(entries.every(n => n.tag === 'wx-button' && !n.attr.disabled));
    const busy = render({ ...profile.data, busy: true });
    assert.equal(busy.attr('class', 'card menu-row').filter(n => n.attr.disabled).length, 3);
  }
});

test('6.5-2 catalog controls keep the native design baseline on both pages', () => {
  const agentWxml = fs.readFileSync(require.resolve('../code/dist/pages/agent/index.wxml'), 'utf8');
  const profileWxml = fs.readFileSync(require.resolve('../code/dist/pages/profile/index.wxml'), 'utf8');
  const emoji = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{26FF}\u{FE0F}]/u;
  for (const [name, wxml] of [['agent', agentWxml], ['profile', profileWxml]]) {
    assert.equal(wxml.includes('size="mini"'), false, `${name} 不得使用 mini 按钮`);
    assert.equal(emoji.test(wxml), false, `${name} 不得出现 Emoji`);
  }
  for (const token of ['都不是，按新货记', '已下架', 'price-tag-history', 'price-tag-catalog']) {
    assert.ok(agentWxml.includes(token), `缺少 ${token}`);
  }
  assert.ok(profileWxml.includes('货品库'));
});

test('6.5-5 collapses the finished checklist into one running line and one plain summary', async t => {
  const wxml = fs.readFileSync(require.resolve('../code/dist/pages/agent/index.wxml'), 'utf8');
  assert.equal(wxml.includes('wx:for="{{turn.checklist}}"'), false, '跑完后不再渲染多行步骤清单');
  assert.equal(wxml.includes('turn.checklist.length'), false, '卡片显隐不再依赖步骤清单长度');
  for (const token of ['running-bar', 'turn.runningStepText', 'turn.summaryText', 'turn-summary', 'battle-report']) {
    assert.ok(wxml.includes(token), `缺少降噪结构 ${token}`);
  }

  const draft = order();
  const { page, event, setTurns } = setup(t, draft);
  await page.onShow();
  await page.login();

  const running = { id: 'turn-running', text: '水饺两箱', materialIds: [], revision: draft.revision, status: 'running',
    events: [
      event('plan', { steps: [{ id: 'intent', text: '看懂你的意思' }, { id: 'edit', text: '整理进草稿' }] }),
      event('step', { id: 'intent', state: 'done' }),
      event('step', { id: 'edit', state: 'running' }),
    ] };
  setTurns([running]);
  await page.onShow();
  assert.equal(page.data.turns[0].runningStepText, '整理进草稿');
  assert.equal(page.data.turns[0].summaryText, '');
  assert.equal(page.data.turns[0].checklist.length, 2, '数据层保留 checklist 供既有测试使用');

  const changed = { id: 'turn-changed', text: '水饺两箱', materialIds: [], revision: draft.revision, status: 'completed',
    events: [event('change', { lines: ['老王 水饺 数量：1箱 → 2箱'] }),
      event('end', { status: 'completed', text: '草稿已更新。', revision: draft.revision })] };
  const undone = { ...changed, id: 'turn-undone', events: [...changed.events, event('undo', { revision: draft.revision + 1 })] };
  const failed = { id: 'turn-failed', text: '水饺两箱', materialIds: [], revision: draft.revision, status: 'failed',
    events: [event('end', { status: 'failed', text: '处理失败。草稿没有变化。', revision: draft.revision })] };
  const silent = { id: 'turn-silent', text: '水饺两箱', materialIds: [], revision: draft.revision, status: 'interrupted',
    events: [] };
  const preview = { ...previewTrip(draft, true), previewId: 'pre-1', draftId: draft.id, revision: draft.revision, choices: [null] };
  const previewed = { id: 'turn-preview', text: '生成送货单', materialIds: [], revision: draft.revision, status: 'completed',
    events: [event('preview', { preview }), event('end', { status: 'completed', text: '', revision: draft.revision })] };
  setTurns([changed, undone, failed, silent, previewed]);
  await page.onShow();
  assert.equal(page.data.turns[0].runningStepText, '');
  assert.equal(page.data.turns[0].summaryText, '已更新本单明细');
  assert.equal(page.data.turns[0].reply, '', '同一句结果不再重复出现在回复字段');
  assert.equal(page.data.turns[1].summaryText, '这一步已撤回');
  assert.equal(page.data.turns[2].summaryText, '处理失败。草稿没有变化。');
  assert.equal(page.data.turns[3].summaryText, '这一步没跑完，可以把原消息放回输入框重试');
  assert.equal(page.data.turns[4].summaryText, '送货单预览已准备好，核对后点确认出单');
});

test('6.5-5 splits draft and preview lines into nameOnly plus brand and specification', async t => {
  const draft = order();
  const customer = draft.customers[0];
  const base = customer.items[0];
  customer.items[0] = { ...base, product: '芝心虾球', brand: '亚渔', specification: '160g' };
  customer.items.push({ ...base, id: 'line-spec', product: '鸭血', brand: '', specification: '300g', quantity: '2' });
  const { page, event, setTurns } = setup(t, draft);
  const preview = { ...previewTrip(draft, true), previewId: 'pre-1', draftId: draft.id, revision: draft.revision, choices: [null] };
  setTurns([{ id: 'preview-turn', text: '生成送货单', materialIds: [], status: 'completed', revision: draft.revision,
    events: [event('preview', { preview }), event('end', { status: 'completed', text: '请确认', revision: draft.revision })] }]);
  await page.onShow();
  await page.login();

  const lines = page.data.draftSummary.customers[0].lines;
  assert.equal(lines[0].nameOnly, '芝心虾球');
  assert.equal(lines[0].metaLabel, '亚渔 · 160g');
  assert.equal(lines[0].product, '亚渔 芝心虾球 · 160g', '保留原有 product 字段');
  assert.equal(lines[1].nameOnly, '鸭血');
  assert.equal(lines[1].metaLabel, '300g');
  const { lineView } = require('../code/dist/pages/order-view');
  const bare = lineView({ id: 'bare', product: '', brand: '', specification: '', unit: '箱', quantity: '1',
    price: null, amountCents: null });
  assert.equal(bare.nameOnly, '未命名货品');
  assert.equal(bare.metaLabel, '');

  const items = page.data.turns[0].preview.customers[0].items;
  assert.equal(items[0].nameOnly, '芝心虾球');
  assert.equal(items[0].metaLabel, '亚渔 · 160g');
  assert.equal(items[0].productLabel, '亚渔 芝心虾球 · 160g', '预览仍保留原有 productLabel 字段');
  assert.equal(items[1].nameOnly, '鸭血');

  const wxml = fs.readFileSync(require.resolve('../code/dist/pages/agent/index.wxml'), 'utf8');
  for (const token of ['line-row', 'line-primary', 'line-name', 'line-qty', 'line-price', 'line-secondary',
    'line-meta', 'line-tags']) {
    assert.ok(wxml.includes(token), `两行排版缺少 ${token}`);
  }
});

test('6.5-5 shows a quiet voice correction hint and forwards voiceMeta only once', async t => {
  const draft = order();
  const { page, requests, handle } = setup(t, draft);
  const callbacks = {};
  Object.assign(global.wx, {
    authorize({ success }) { success(); },
    getRecorderManager: () => ({
      onStart(callback) { callbacks.start = callback; }, onStop(callback) { callbacks.stop = callback; },
      onError() {}, onInterruptionBegin() {}, start() { callbacks.start(); },
      stop() { callbacks.stop({ tempFilePath: 'corrected.pcm', duration: 1000 }); },
    }),
    getFileSystemManager: () => ({ readFile: ({ success }) => success({ data: new ArrayBuffer(32000) }) }),
    arrayBufferToBase64: bytes => Buffer.from(bytes).toString('base64'),
  });
  let transcription = { draftId: draft.id, revision: draft.revision, text: '明天加两箱水饺', rawText: '明天加两箱水蛟',
    corrections: [{ from: '水蛟', to: '水饺' }, { from: '香姑', to: '香菇' }] };
  let posts = 0;
  handle(request => {
    if (request.path === '/agent/transcription') { request.ok(transcription); return true; }
    if (request.path === '/agent/turns') {
      posts++;
      assert.equal(request.data.text, '明天加两箱水饺');
      assert.deepEqual(request.data.voiceMeta, { rawText: '明天加两箱水蛟',
        corrections: [{ from: '水蛟', to: '水饺' }, { from: '香姑', to: '香菇' }] });
      request.ok({ turnId: 'voice-turn' }, 202);
      return true;
    }
    return false;
  });
  await page.onShow();
  await page.login();

  const recording = page.record();
  page.stopRecording();
  await recording;
  assert.equal(page.data.text, '明天加两箱水饺');
  assert.equal(page.data.voiceCorrectionHint, '已自动纠正：水蛟→水饺、香姑→香菇');
  assert.deepEqual(page.voiceMeta, { rawText: '明天加两箱水蛟',
    corrections: [{ from: '水蛟', to: '水饺' }, { from: '香姑', to: '香菇' }] });

  await page.send();
  assert.equal(posts, 1);
  assert.equal(page.data.voiceCorrectionHint, '', '发送成功后隐藏纠偏提示');
  assert.equal(page.voiceMeta, null, 'voiceMeta 只随这一次发送透传');
  assert.equal(page.data.text, '');

  transcription = { draftId: draft.id, revision: draft.revision, text: '再来一箱香菇' };
  page.voiceFile = { draft, path: 'corrected.pcm' };
  await page.transcribe();
  assert.equal(page.data.voiceCorrectionHint, '');
  assert.equal(page.voiceMeta, null, '没有纠偏时不得透传 voiceMeta');

  transcription = { draftId: draft.id, revision: draft.revision, text: '明天加两箱水饺', rawText: '明天加两箱水蛟',
    corrections: [{ from: '水蛟', to: '水饺' }] };
  page.voiceFile = { draft, path: 'corrected.pcm' };
  await page.transcribe();
  assert.match(page.data.voiceCorrectionHint, /水蛟→水饺/);
  page.editText({ detail: { value: '' } });
  assert.equal(page.data.voiceCorrectionHint, '', '删空输入框后清空纠偏提示');
  assert.equal(page.voiceMeta, null);
  assert.equal(requests.some(request => request.path === '/agent/turns' && request.data.voiceMeta && posts > 1), false);
});

test('6.5-8 ships a full-width receipt card without nested scrolling or mini controls', () => {
  const wxml = fs.readFileSync(require.resolve('../code/dist/pages/agent/index.wxml'), 'utf8');
  const wxss = fs.readFileSync(require.resolve('../code/dist/pages/agent/index.wxss'), 'utf8');
  assert.equal(/<scroll-view[^>]*draft-inline-body/.test(wxml), false, '明细不再套卡片内滚动框');
  assert.equal(wxss.includes('max-height: 360rpx'), false, '明细不再限高截断');
  assert.equal(wxml.includes('draft-inline'), false, '聊天流不再塞整单巨无霸卡');
  assert.equal(wxml.includes('avatar helper'), false, '取消左侧助手大头像');
  assert.equal(wxml.includes('card-header'), false, '取消旧卡头与「助」徽章');
  assert.equal(wxml.includes('size="mini"'), false, '不得使用 mini 按钮');
  assert.equal(/\benv\(safe-area-inset-top\)/.test(wxss), false, '页面根节点不得叠加顶部安全区');
  for (const token of ['trip-pill', 'order-sheet', 'composer-dock', 'focus-card', 'copy-bubble-btn',
    '撤回', '都不是，按新货记', '发截图、语音或打字记单…']) {
    assert.ok(wxml.includes(token), `缺少方案 A 结构 ${token}`);
  }
  const emoji = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{26FF}\u{FE0F}]/u;
  assert.equal(emoji.test(wxml), false, '助手卡片必须是零 Emoji');
});

test('6.5-8 hides the duplicate change wall and spells out pending prices and discontinued lines', async t => {
  const draft = order();
  const customer = draft.customers[0];
  customer.items[0].price = null;
  const base = customer.items[0];
  customer.items.push({ ...base, id: 'line-gone', product: '鸭血', quantity: '2', unit: '盒', price: '6',
    priceSource: 'catalog', catalogStatus: 'discontinued',
    priceHint: '已下架，请核实库存。 库内仅记 ¥6.00（未标箱价）' });
  const { page, event, setTurns } = setup(t, draft);
  setTurns([{ id: 'turn-receipt', text: '老王两箱水饺、两盒鸭血', materialIds: [], revision: draft.revision, status: 'completed',
    events: [event('change', { lines: ['新增 2 行'] }),
      event('end', { status: 'completed', text: '草稿已更新。', revision: draft.revision })] }]);
  await page.onShow();
  await page.login();

  const card = page.data.turns[0];
  assert.equal(card.summaryText, '已记上 2 样货');
  assert.equal(page.data.draftSummary.reportTurnId, card.id);
  const summary = page.data.draftSummary;
  assert.equal(summary.label, '当前整单 · 1 家 2 样');
  assert.equal(summary.lineCount, 2);
  assert.equal(summary.pendingCount, 1);
  assert.equal(summary.discontinuedCount, 1);
  assert.equal(summary.alertText, '1 样待填价 · 1 样已下架，请查库存');
  const lines = summary.customers[0].lines;
  assert.equal(lines[0].price, '待填价');
  assert.equal(lines[1].catalogHint, '库里只有散价 ¥6，没箱价');
  assert.equal(lines[1].secondaryText, '库里只有散价 ¥6，没箱价');

  const { catalogHintText } = require('../code/dist/pages/order-view');
  assert.equal(catalogHintText('已下架，请核实库存。 库内仅记 ¥6.00（未标箱价）', true), '库里只有散价 ¥6，没箱价');
  assert.equal(catalogHintText('已下架，请核实库存', true), '', '已下架只用状态标签说一次');
  assert.equal(catalogHintText('库内仅记 ¥6.00（未标计价单位）', false), '库里只记 ¥6，没写单位');
  assert.equal(catalogHintText('库内仅记 袋 ¥15.00', false), '库里只有 袋 ¥15');
  assert.equal(catalogHintText('库内仅记 ¥6.50（未标箱价）', false), '库里只有散价 ¥6.50，没箱价');
  assert.equal(catalogHintText('最近一张已送达单据有多个成交价，请核对', true),
    '最近一张已送达单据有多个成交价，请核对', '其它提示原样保留');
});

test('6.5-8 expands up to eight receipt lines naturally and folds only the overflow', async t => {
  const linesOf = count => {
    const draft = order();
    const base = draft.customers[0].items[0];
    draft.customers[0].items = Array.from({ length: count }, (_, index) => ({ ...base, id: `line-${index}`,
      product: `货品${index + 1}`, quantity: '1', unit: '箱', price: '10' }));
    return draft;
  };
  const short = setup(t, linesOf(8));
  await short.page.onShow();
  await short.page.login();
  const shortSummary = short.page.data.draftSummary;
  assert.equal(shortSummary.lineCount, 8);
  assert.equal(shortSummary.customers.length, 1);
  assert.equal(shortSummary.customers[0].lines.length, 8);

  const long = setup(t, linesOf(10));
  await long.page.onShow();
  await long.page.login();
  const summary = long.page.data.draftSummary;
  assert.equal(summary.lineCount, 10);
  assert.equal(summary.customerCount, 1);
  assert.equal(summary.customers[0].lines.length, 10, '订单本展示完整明细，不再聊天内折叠');
  assert.equal(summary.customers[0].lines[9].nameOnly, '货品10');

  const wxml = fs.readFileSync(require.resolve('../code/dist/pages/agent/index.wxml'), 'utf8');
  assert.ok(wxml.includes('draftSummary.customers'));
  assert.equal(wxml.includes('previewCustomers'), false);
  assert.equal(wxml.includes('展开其余 '), false);
  assert.ok(wxml.includes('order-sheet'));
});

test('6.5-8 copies a user bubble back into the composer and asks before replacing typed text', async t => {
  const draft = order();
  const { page, event, setTurns } = setup(t, draft);
  const writes = [];
  const toasts = [];
  const modals = [];
  Object.assign(global.wx, {
    setClipboardData: spec => writes.push(spec.data),
    showToast: spec => toasts.push(spec),
    showModal: spec => modals.push(spec),
  });
  setTurns([{ id: 'turn-copy', text: '老王两箱水饺', materialIds: [], revision: draft.revision, status: 'completed',
    events: [event('end', { status: 'completed', text: '已整理', revision: draft.revision })] }]);
  await page.onShow();
  await page.login();

  page.setData({ text: '' });
  page.copyTurnText(tap({ turn: 'turn-copy' }));
  assert.equal(page.data.text, '老王两箱水饺');
  assert.equal(page.data.focusInput, true);
  assert.equal(page.data.voiceCorrectionHint, '');
  assert.deepEqual(writes, ['老王两箱水饺']);
  assert.deepEqual(toasts, [{ title: '已放回输入框，改完即可发', icon: 'none' }]);
  assert.equal(modals.length, 0, '输入框为空时直接回填不弹框');

  page.setData({ busy: true, text: '正在发送的原话' });
  page.copyTurnText(tap({ turn: 'turn-copy' }));
  assert.equal(page.data.text, '正在发送的原话', '忙碌时不得覆盖输入框');
  page.setData({ busy: false });

  page.setData({ text: '输入框里已有别的字' });
  page.copyTurnText(tap({ turn: 'turn-copy' }));
  assert.equal(modals.length, 1);
  assert.equal(modals[0].content, '输入框里已有字，要换成这条原话重新编辑吗？');
  assert.ok(modals[0].confirmText.length <= 4, 'showModal 确认按钮最多 4 个字');
  assert.equal(page.data.text, '输入框里已有别的字');
  modals[0].success({ confirm: false });
  assert.equal(page.data.text, '输入框里已有别的字', '取消后保留原字');
  assert.equal(writes.length, 1, '取消时不写剪贴板');

  page.copyTurnText(tap({ turn: 'turn-copy' }));
  modals.at(-1).success({ confirm: true });
  assert.equal(page.data.text, '老王两箱水饺');
  assert.equal(page.data.focusInput, true);
  assert.deepEqual(writes, ['老王两箱水饺', '老王两箱水饺'], '确认后覆盖回填并写入剪贴板');
});

test('6.5-10 extracts only catalog reference prices as one-tap buttons', () => {
  const { catalogReferencePrices } = require('../code/dist/pages/order-view');
  assert.deepEqual(catalogReferencePrices('库内仅记 ¥8.00（未标袋价）'), [{ value: '8', label: '用 ¥8' }]);
  assert.deepEqual(catalogReferencePrices('库内仅记 ¥6.00（未标计价单位）'), [{ value: '6', label: '用 ¥6' }]);
  assert.deepEqual(catalogReferencePrices('已下架，请核实库存。 库内仅记 袋 ¥3.50'), [{ value: '3.5', label: '用 ¥3.5' }]);
  assert.deepEqual(catalogReferencePrices('库内仅记 包 ¥10.00'), [{ value: '10', label: '用 ¥10' }]);
  assert.deepEqual(catalogReferencePrices('库内仅记 袋 ¥3.50 / 箱 ¥80.00'), [
    { value: '3.5', label: '用 ¥3.5（袋）' },
    { value: '80', label: '用 ¥80（箱）' },
  ]);
  assert.deepEqual(catalogReferencePrices('原话有多个单价，请核对'), []);
  assert.deepEqual(catalogReferencePrices('图片疑似标价 ¥49.00（未自动填入，请核对）'), []);
  assert.deepEqual(catalogReferencePrices(''), []);
  assert.deepEqual(catalogReferencePrices(null), []);
});

test('6.5-10 fills a missing customer name via the sheet entry and drops the stale prompt', async t => {
  const { page, event, handle, setDraft, setTurns } = setup(t, order());
  const draft = order();
  Object.assign(draft.customers[0], { customer: '', partyId: null });
  const customerId = draft.customers[0].id;
  setDraft(draft);
  const toasts = [];
  global.wx.showToast = spec => toasts.push(spec);
  const writes = [];
  const turn = { id: 'turn-name', text: '水饺两箱', materialIds: [], revision: draft.revision, status: 'completed',
    events: [event('questions', { questions: [{ customer: '第 1 位客户', text: '请填写客户名称', options: [] }] }),
      event('end', { text: '还差客户名', status: 'completed', revision: draft.revision })] };
  handle(request => {
    if (request.path === '/agent/memory') {
      request.ok({ draftId: draft.id, revision: draft.revision, confirmed: false,
        customers: [{ id: 'p-strong', name: '强记面馆' }], mentions: [], prices: [] });
      return true;
    }
    if (request.path === `/drafts/${draft.id}`) {
      assert.equal(request.method, 'PUT');
      writes.push(request.data);
      const updated = { ...draft, revision: draft.revision + 1, customers: request.data.customers };
      setDraft(updated);
      request.ok({ draft: updated });
      return true;
    }
    return false;
  });
  setTurns([turn]);
  await page.onShow();
  await page.login();
  assert.equal(page.data.draftSummary.unnamedCustomers.length, 1);
  assert.deepEqual(page.data.draftSummary.unnamedCustomers[0], { id: customerId, label: '第 1 位客户',
    materialIds: [], itemsSummary: '水饺 2箱 共 1 样', sourceTextExcerpt: '' });
  assert.equal(page.data.draftSummary.customers[0].unnamed, true);
  assert.equal(page.data.turns[0].questions.length, 0, '旧店名文本追问由实时待填店名卡承接');
  assert.equal(page.data.turns[0].showNameCard, true, '未命名客户由结构化待填店名卡承接');
  assert.deepEqual(page.data.memoryCustomers, [{ id: 'p-strong', name: '强记面馆' }]);

  page.openCustomerSheet(tap({ customer: customerId }));
  assert.equal(page.data.customerSheet.id, customerId);
  page.editSheetCustomerName({ detail: { value: '新发商店' } });
  assert.equal(page.data.inlineCustomerDrafts[customerId], '新发商店');
  await page.saveCustomerSheet();
  assert.equal(writes.length, 1);
  assert.equal(writes[0].revision, draft.revision);
  assert.ok(writes[0].requestId);
  assert.equal(writes[0].customers[0].customer, '新发商店');
  assert.equal(page.data.draftSummary.unnamedCustomers.length, 0);
  assert.equal(page.data.turns[0].questions.length, 0, '补好后旧追问不再显示');
  assert.equal(page.data.inlineCustomerDrafts[customerId], undefined);
  assert.deepEqual(toasts.at(-1), { title: '已保存店名', icon: 'success' });
});

test('6.5-10 pins a quick customer and saves sheet names without leaving the sheet', async t => {
  const { page, handle, setDraft } = setup(t, order());
  let current = order();
  Object.assign(current.customers[0], { customer: '', partyId: null });
  setDraft(current);
  const choices = [];
  const writes = [];
  const save = () => { setDraft(current); };
  handle(request => {
    if (request.path === '/agent/memory') {
      request.ok({ draftId: current.id, revision: current.revision, confirmed: false,
        customers: [{ id: 'p-strong', name: '强记面馆' }], mentions: [], prices: [] });
      return true;
    }
    if (request.path === '/agent/customer-choice') {
      choices.push(request.data);
      current = { ...current, revision: current.revision + 1, customers: current.customers.map(customer =>
        ({ ...customer, customer: '强记面馆', partyId: request.data.customerId })) };
      save();
      request.ok({ revision: current.revision, remembered: null });
      return true;
    }
    if (request.path === `/drafts/${current.id}`) {
      writes.push(request.data);
      current = { ...current, revision: current.revision + 1, customers: request.data.customers };
      save();
      request.ok({ draft: current });
      return true;
    }
    return false;
  });
  await page.onShow();
  await page.login();
  assert.equal(page.data.draftSummary.unnamedCustomers.length, 1);

  const customerId = current.customers[0].id;
  await page.pickQuickCustomer(tap({ customer: customerId, party: 'p-strong' }));
  assert.equal(choices.length, 1);
  assert.equal(choices[0].draftCustomerId, customerId);
  assert.equal(choices[0].choice, 'existing');
  assert.equal(choices[0].customerId, 'p-strong');
  assert.equal(choices[0].remember, false);
  assert.ok(choices[0].requestId);
  assert.equal(page.data.draftSummary.unnamedCustomers.length, 0);

  current = order();
  Object.assign(current.customers[0], { customer: '', partyId: null });
  save();
  await page.reload();
  const secondId = current.customers[0].id;
  page.openCustomerSheet(tap({ customer: secondId }));
  assert.equal(page.data.customerSheet.id, secondId);
  page.editSheetCustomerName({ detail: { value: '强记面馆' } });
  assert.equal(page.data.customerSheet.value, '强记面馆');
  await page.saveCustomerSheet();
  assert.equal(page.data.customerSheet, null);
  assert.equal(choices.at(-1).customerId, 'p-strong');
  assert.equal(choices.at(-1).remember, false);

  current = order();
  Object.assign(current.customers[0], { customer: '', partyId: null });
  save();
  await page.reload();
  const thirdId = current.customers[0].id;
  page.openCustomerSheet(tap({ customer: thirdId }));
  page.editSheetCustomerName({ detail: { value: '新发商店' } });
  await page.saveCustomerSheet();
  assert.equal(writes.length, 1);
  assert.equal(writes[0].customers[0].customer, '新发商店');
  assert.equal(page.data.customerSheet, null);
});

test('6.5-10 fills only pending prices in the drawer and keeps typed input on failure', async t => {
  const draft = order();
  const customer = draft.customers[0];
  const base = customer.items[0];
  customer.items[0] = { ...base, product: '水饺', price: '82' };
  customer.items.push({ ...base, id: 'line-ref', product: '蛋挞皮', quantity: '5', unit: '盒', price: null,
    catalogStatus: 'unit_mismatch', priceHint: '已下架，请核实库存。 库内仅记 袋 ¥3.50 / 箱 ¥80.00' });
  customer.items.push({ ...base, id: 'line-plain', product: '烧卖', quantity: '2', unit: '箱', price: null,
    catalogStatus: null, priceHint: null });
  const { page, requests, handle, setDraft } = setup(t, draft);
  const toasts = [];
  const puts = [];
  const previews = [];
  let failOnce = true;
  let current = draft;
  global.wx.showToast = spec => toasts.push(spec);
  handle(request => {
    if (request.path === `/drafts/${draft.id}`) {
      puts.push(request.data);
      if (failOnce && request.data.customers[0].items[1].price !== null) {
        failOnce = false;
        request.ok({ error: 'server_error', message: '服务暂时不可用，请重试' }, 500);
        return true;
      }
      current = { ...current, revision: current.revision + 1, customers: request.data.customers };
      setDraft(current);
      request.ok({ draft: current });
      return true;
    }
    if (request.path === '/trips/preview') {
      previews.push(request.data);
      assert.equal(request.data.draftId, current.id);
      assert.equal(request.data.revision, current.revision);
      assert.ok(request.data.requestId);
      request.ok({ preview: { ...previewTrip(current, true), previewId: 'pre-sheet', draftId: current.id,
        revision: current.revision, choices: [null] } });
      return true;
    }
    return false;
  });
  await page.onShow();
  await page.login();

  page.openPriceDrawer(tap({}));
  assert.equal(page.data.priceDrawerOpen, true);
  assert.equal(page.data.priceDrawerFocusId, '');

  assert.equal(page.data.draftSummary.queue.primary.stage, 1);
  const measure = page.data.draftSummary.pendingItems.find(item => item.lineId === 'line-ref' && item.kind === 'measure');
  assert.match(measure.reviewLabel, /确认按/);
  page.reviewPending(tap({ key: measure.key }));
  assert.equal(page.data.draftSummary.queue.primary.stage, 2);
  assert.equal(page.findDraftLine('line-ref').line.price, null, '核实原单位不套用库内价');
  page.closePriceDrawer();
  page.openPriceDrawer(tap({ line: 'line-ref' }));
  assert.equal(page.data.priceDrawerFocusId, 'pf-line-ref');
  assert.deepEqual(page.data.priceDrawerRows.map(row => row.lineId), ['line-ref', 'line-plain']);
  assert.deepEqual(page.data.priceDrawerRows[0].refButtons, [
    { value: '3.5', label: '用 ¥3.5（袋）' },
    { value: '80', label: '用 ¥80（箱）' },
  ]);
  assert.equal(page.data.priceDrawerRows[0].customerName, '老王');
  assert.equal(page.data.priceDrawerRows[0].showCustomer, false);
  assert.match(page.data.priceDrawerRows[0].metaLabel, /已下架|库里只有|库内仅记/);

  const before = requests.length;
  page.applyRefPrice(tap({ line: 'line-ref', value: '3.5' }));
  assert.equal(page.data.priceDrawerRows[0].price, '3.5');
  assert.equal(requests.length, before, '点参考价只填本地输入框，绝不自动提交');

  page.editPriceDrawerPrice({ ...tap({ line: 'line-ref' }), detail: { value: '0' } });
  await page.savePriceDrawer();
  assert.equal(puts.length, 0);
  assert.equal(page.data.priceDrawerOpen, true);
  assert.match(page.data.priceDrawerError, /蛋挞皮/);
  assert.match(page.data.priceDrawerError, /单价/);
  assert.equal(page.data.priceDrawerRows[0].price, '0', '校验失败保留已填内容');

  page.editPriceDrawerPrice({ ...tap({ line: 'line-ref' }), detail: { value: 'abc' } });
  await page.savePriceDrawer();
  assert.equal(puts.length, 0);
  assert.match(page.data.priceDrawerError, /蛋挞皮/);

  page.toggleDrawerSpec(tap({ line: 'line-ref' }));
  assert.equal(page.data.priceDrawerRows[0].showSpec, true);
  page.editPriceDrawerField({ ...tap({ line: 'line-ref', field: 'unit' }), detail: { value: '袋' } });
  page.editPriceDrawerField({ ...tap({ line: 'line-ref', field: 'specification' }), detail: { value: '1kg' } });
  assert.equal(page.data.priceDrawerRows[0].inputUnit, '袋');
  assert.equal(page.data.priceDrawerRows[0].inputSpecification, '1kg');

  page.editPriceDrawerField({ ...tap({ line: 'line-ref', field: 'unit' }), detail: { value: '' } });
  page.editPriceDrawerPrice({ ...tap({ line: 'line-ref' }), detail: { value: '8' } });
  await page.savePriceDrawer();
  assert.equal(puts.length, 0);
  assert.match(page.data.priceDrawerError, /单位不能为空/);
  page.editPriceDrawerField({ ...tap({ line: 'line-ref', field: 'unit' }), detail: { value: '袋' } });

  await page.savePriceDrawer();
  assert.equal(puts.length, 1);
  const changed = puts[0].customers[0].items[1];
  assert.deepEqual([changed.price, changed.unit, changed.specification], [null, '袋', '1kg']);
  const again = page.data.draftSummary.pendingItems.find(item => item.lineId === 'line-ref' && item.kind === 'measure');
  assert.ok(again, '新单位须重新核对');
  page.reviewPending(tap({ key: again.key }));
  page.selectPriceDrawerRow(tap({ line: 'line-ref' }));
  assert.equal(page.data.activePriceRow.rememberRegular, false);
  page.editPriceDrawerPrice({ ...tap({ line: 'line-ref' }), detail: { value: '8' } });
  page.selectPriceDrawerRow(tap({ line: 'line-plain' }));
  page.editPriceDrawerPrice({ ...tap({ line: 'line-plain' }), detail: { value: '12' } });
  assert.equal(page.data.activePriceRow.rememberRegular, false);
  assert.equal(page.data.activePriceRow.rememberRegular, false);
  await page.savePriceDrawer();
  assert.equal(puts.length, 2);
  assert.ok(puts[1].requestId);
  assert.equal(puts[1].revision, draft.revision + 1);
  assert.equal(page.data.priceDrawerOpen, true, '5xx 失败不关闭抽屉');
  assert.equal(page.data.priceDrawerRows[0].price, '8', '5xx 失败保留用户输入');
  assert.match(page.data.priceDrawerError, /服务暂时不可用/);
  assert.equal(page.data.refreshFailed, true);
  await page.reloadMemory();
  await page.savePriceDrawer();
  assert.equal(puts.length, 3);
  assert.equal(puts[2].requestId, puts[1].requestId, '同一份输入复用幂等请求号');
  assert.equal(page.data.orderSheetOpen, true, '保存后平滑留在本趟订单本');
  assert.equal(page.data.orderSheetStep, 'list');
  assert.equal(page.data.priceDrawerOpen, true, '仍停留在只看待填价页签');
  assert.deepEqual(page.data.priceDrawerRows, []);
  assert.equal(page.data.priceDrawerDirty, false);
  assert.equal(page.data.draftSummary.pendingCount, 0);
  assert.deepEqual(toasts.at(-1), { title: '已保存修改', icon: 'success' });
  const refLine = puts[2].customers[0].items.find(line => line.id === 'line-ref');
  const plainLine = puts[2].customers[0].items.find(line => line.id === 'line-plain');
  assert.deepEqual([refLine.price, refLine.unit, refLine.specification], ['8', '袋', '1kg']);
  assert.deepEqual([plainLine.price, plainLine.unit], ['12', '箱']);
  assert.equal(puts[2].customers[0].items[0].price, '82', '已定价的行保持原价');

  await page.previewInSheet();
  assert.equal(previews.length, 1);
  assert.equal(page.data.orderSheetOpen, true);
  assert.equal(page.data.orderSheetStep, 'preview');
  assert.equal(page.data.sheetPreview.total, '228.00');
  assert.equal(page.data.sheetPreview.pendingPrices, 0);
  page.backToSheetList();
  assert.equal(page.data.orderSheetStep, 'list');
  assert.equal(page.data.sheetPreview, null);

  page.openPriceDrawer();
  assert.equal(page.data.priceDrawerOpen, false);
  assert.equal(page.data.orderSheetOpen, false);
  assert.equal(toasts.at(-1).title, '当前没有待填价货品');
});

test('我的网络失败可原位重试，401 立即清会话，未登录或忙时不能进历史', async t => {
  const { pageFor, handle, navigation } = setup(t, order());
  const profile = pageFor('profile');
  let mode = 'fail';
  handle(req => {
    if (req.path !== '/workspace') return false;
    if (mode === 'fail') req.fail();
    else if (mode === 'expired') req.ok({ error: 'unauthorized' }, 401);
    else req.ok({});
    return true;
  });
  profile.openHistory();
  await profile.login();
  assert.ok(profile.data.error);
  assert.equal(profile.data.signedIn, true);
  mode = 'ok';
  const retry = profile.retryLoad();
  profile.openHistory();
  await retry;
  assert.equal(profile.data.error, '');
  mode = 'expired';
  await profile.onShow();
  assert.equal(profile.data.signedIn, false);
  assert.equal(agentSession.token, '');
  assert.match(profile.data.error, /登录已失效/);
  profile.openHistory();
  assert.deepEqual(navigation, []);
});

test('6.8-3 customer alias search clears the session when the alias load reports account_disabled', async t => {
  const draft = order();
  const { pageFor, handle } = setup(t, draft);
  const customersPage = pageFor('customers');
  agentSession.token = token;
  handle(request => {
    if (request.path === '/customers') {
      request.ok({ customers: [{ id: 'p', name: '不应显示' }] });
      return true;
    }
    if (request.path === '/customer-aliases') {
      request.ok({ error: 'account_disabled', message: '当前账号已暂停使用，请联系管理员' }, 403);
      return true;
    }
    return false;
  });
  await customersPage.onShow();
  assert.deepEqual(customersPage.data.customers, []);
  assert.deepEqual(customersPage.aliases, []);
  assert.equal(agentSession.token, '', '遇到停用必须立刻清空本机会话');
  assert.equal(customersPage.data.signedIn, false);
  assert.equal(customersPage.data.authGate, 'disabled');
  assert.equal(customersPage.data.disabledMessage, '当前账号已暂停使用，请联系管理员');
  assert.equal(agentSession.disabledMessage, '当前账号已暂停使用，请联系管理员');
  assert.equal(customersPage.data.error, '', '停用提示不应落成普通错误条');
});

test('6.5-10 keeps the new sheets native, equal-width and reachable', () => {
  const read = file => fs.readFileSync(require.resolve(`../code/dist/${file}`), 'utf8');
  const agentWxml = read('pages/agent/index.wxml');
  const agentWxss = read('pages/agent/index.wxss');
  const profileWxml = read('pages/profile/index.wxml');
  const profileWxss = read('pages/profile/index.wxss');
  const emoji = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{26FF}\u{FE0F}]/u;
  for (const [name, source] of [['agent.wxml', agentWxml], ['agent.wxss', agentWxss],
    ['profile.wxml', profileWxml], ['profile.wxss', profileWxss]]) {
    assert.equal(source.includes('size="mini"'), false, `${name} 不得使用 mini 按钮`);
    assert.equal(source.includes('cover-view'), false, `${name} 不得使用 cover-view`);
    assert.equal(emoji.test(source), false, `${name} 不得出现 Emoji`);
    assert.equal(source.includes('safe-area-inset-top'), false, `${name} 不得叠加顶部安全区`);
  }
  for (const token of ['openOrderSheet', 'savePriceDrawer', 'applyRefPrice', 'openCustomerSheet',
    'pickQuickCustomer', 'saveCustomerSheet', '改单位/规格',
    '语音连报', 'draftSummary.queue.primary.label', 'scroll-into-view="{{priceDrawerFocusId}}"',
    'id="pf-{{row.lineId}}"', '保存价格', '本趟订单本', '预览并出单', '确认出单', '保存店名',
    'drawer-price-input num', 'focus-task', 'memoryFailed']) {
    assert.ok(agentWxml.includes(token), `缺少速填抽屉结构 ${token}`);
  }
  assert.match(wxssRule(agentWxss, '.sheet-mask'), /z-index:\s*100\b/);
  assert.match(wxssRule(agentWxss, '.sheet-panel'), /env\(safe-area-inset-bottom\)/);
  assert.match(wxssRule(agentWxss, '.drawer-price-input'), /\bheight:\s*88rpx/);
  assert.match(wxssRule(agentWxss, '.card-btn-secondary'), /\bheight:\s*80rpx/);
  for (const token of ['bindtap="retryLoad"', 'retry-banner error-row', 'retry-text']) {
    assert.ok(profileWxml.includes(token), `缺少就地重试入口 ${token}`);
  }
  const app = read('app.wxss');
  assert.match(wxssRule(app, '.error-row'), /display: flex; align-items: center/);
  assert.match(wxssRule(app, '.retry-inline-btn'), /width: 148rpx; height: var\(--tap-card-btn\)/);
  assert.match(profileWxml, /class="btn-ghost retry-inline-btn" bindtap="retryLoad"/);
});

test('in-place agent actions keep current scroll position instead of jumping to bottom', async t => {
  const customerId = 'c-scroll';
  const lineId = 'l-scroll';
  let draft = {
    id: 'draft-scroll', revision: 1,
    customers: [{
      id: customerId, customer: '占位店', partyId: null,
      items: [{
        id: lineId, product: '蛋挞皮', brand: '鲁亿嘉腾', specification: '', unit: '袋', quantity: '5',
        price: null, catalogStatus: 'unit_mismatch', priceHint: '库内仅记 ¥8.00（未标袋价）',
      }],
    }],
  };
  const { page, handle, setDraft, setTurns } = setup(t, draft);
  draft = { ...draft, customers: [{ ...draft.customers[0], customer: '' }] };
  setDraft(draft);
  setTurns([{
    id: 't-scroll', text: '', materialIds: ['m-1'], revision: 1, status: 'completed',
    events: [
      { seq: 1, kind: 'change', payload: { lines: ['新增 1 行'] } },
      { seq: 2, kind: 'questions', payload: { questions: [{ customer: '第 1 位客户', text: '请填写客户名称', options: [] }] } },
      { seq: 3, kind: 'end', payload: { status: 'completed', text: '草稿已更新。', revision: 1 } },
    ],
  }]);
  handle(request => {
    if (request.path === '/agent/memory') {
      request.ok({ draftId: draft.id, revision: draft.revision, confirmed: false,
        customers: [{ id: 'p-1', name: '王记餐饮' }], mentions: [], prices: [], catalogChoices: [] });
      return true;
    }
    if (request.method === 'PUT' && request.path === `/drafts/${draft.id}`) {
      draft = { ...draft, revision: draft.revision + 1, customers: request.data.customers };
      setDraft(draft);
      request.ok({ draft });
      return true;
    }
    if (request.method === 'POST' && request.path === '/agent/turns') {
      request.ok({ turnId: 't-next' });
      return true;
    }
    return false;
  });

  await page.onShow();
  await page.login();
  assert.equal(page.data.scrollTo, 'latest', '首次进入滚动到最新位置');

  page.openCustomerSheet(tap({ customer: customerId }));
  page.editSheetCustomerName({ detail: { value: '张记火锅' } });
  await page.saveCustomerSheet();
  assert.equal(page.data.scrollTo, '', '保存客户名称后不跳到底部');

  assert.equal(page.data.draftSummary.queue.primary.stage, 1);
  page.openOrderSheet(tap({ tab: 'pending' }));
  const measure = page.data.draftSummary.pendingItems.find(item => item.lineId === lineId && item.kind === 'measure');
  assert.match(measure.reviewLabel, /确认按/);
  page.reviewPending(tap({ key: measure.key }));
  assert.equal(page.data.draftSummary.queue.primary.stage, 2);
  assert.equal(page.findDraftLine(lineId).line.price, null, '核实原单位不套用库内价');
  page.openPriceDrawer(tap({ line: lineId }));
  assert.equal(page.data.priceDrawerFocusId, `pf-${lineId}`);
  page.applyRefPrice(tap({ line: lineId, value: '8' }));
  assert.equal(page.data.priceDrawerFocusId, '', '抽屉内点参考价后解除定位锚点，避免回弹');
  await page.savePriceDrawer();
  assert.equal(page.data.scrollTo, '', '保存速填抽屉后不跳到底部');

  await page.onShow();
  assert.equal(page.data.scrollTo, '', '切回同一趟页面时保持当前位置');

  page.editText({ detail: { value: '再加一箱水饺' } });
  await page.send();
  assert.equal(page.data.scrollTo, '', '发送后收到回执不再强行二次跳底');
});

test('6.6-2 runs the Plan A loop from the trip pill through the order book to confirmation', async t => {
  const bare = order();
  bare.customers[0].items[0].price = null;
  const barePage = setup(t, bare);
  await barePage.page.onShow();
  await barePage.page.login();
  assert.equal(barePage.page.data.draftSummary.hasKnownAmount, false);
  assert.equal(barePage.page.data.draftSummary.knownTotalCents, 0);
  assert.equal(barePage.page.data.draftSummary.knownTotalLabel, '待填价', '全单缺价时诚实显示待填价，不误显 ¥0.00');
  assert.equal(barePage.page.data.draftSummary.pendingCount, 1);
  assert.equal(barePage.page.data.draftSummary.todoText, '1 样待填价');

  const draft = order();
  const base = draft.customers[0].items[0];
  draft.customers[0].items[0] = { ...base, id: 'line-known', product: '水饺', quantity: '2', unit: '箱', price: '82' };
  draft.customers[0].items.push({ ...base, id: 'line-missing', product: '烧卖', quantity: '3', unit: '箱', price: null });
  const { page, requests, handle, setDraft, setConfirmed, setDelivery } = setup(t, draft);
  const toasts = [];
  let current = draft;
  global.wx.showToast = spec => toasts.push(spec);
  handle(request => {
    if (request.path === `/drafts/${draft.id}`) {
      assert.equal(request.method, 'PUT');
      assert.ok(request.data.requestId);
      current = { ...current, revision: current.revision + 1, customers: request.data.customers };
      setDraft(current);
      request.ok({ draft: current });
      return true;
    }
    if (request.path === '/trips/preview') {
      assert.equal(request.data.draftId, current.id);
      assert.equal(request.data.revision, current.revision);
      assert.ok(request.data.requestId, '抽屉预览复用幂等 requestId');
      request.ok({ preview: { ...previewTrip(current, true), previewId: 'pre-plan-a', draftId: current.id,
        revision: current.revision, choices: [null] } });
      return true;
    }
    if (request.path === '/trips/confirm') {
      assert.equal(request.data.previewId, 'pre-plan-a');
      assert.ok(request.data.requestId, '抽屉确认复用幂等 requestId');
      setConfirmed(true, 'pre-plan-a');
      setDelivery({ tripId: draft.id, version: 1, statusRevision: 0, shops: [
        { sheetId: draft.customers[0].id, customer: '老王', locked: false, totalCents: 20000, pendingPrices: 0 },
      ] });
      request.ok({ picking: [] });
      return true;
    }
    return false;
  });
  await page.onShow();
  await page.login();
  assert.equal(page.data.draftSummary.customerCount, 1);
  assert.equal(page.data.draftSummary.lineCount, 2);
  assert.equal(page.data.draftSummary.knownTotalCents, 16400, '整数分累加，不混入缺价行');
  assert.equal(page.data.draftSummary.knownTotalLabel, '¥164.00');
  assert.equal(page.data.draftSummary.pendingCount, 1);
  assert.equal(page.data.draftSummary.hasTodo, true);

  page.setData({ scrollTo: '' });
  page.openOrderSheet(tap({ tab: 'all' }));
  assert.equal(page.data.orderSheetOpen, true);
  assert.equal(page.data.orderSheetTab, 'all');
  assert.equal(page.data.orderSheetStep, 'list');
  assert.equal(page.data.scrollTo, '', '打开订单本不跳底');

  page.openOrderSheet(tap({ tab: 'pending' }));
  assert.equal(page.data.orderSheetTab, 'pending');
  assert.equal(page.data.priceDrawerOpen, true);
  assert.deepEqual(page.data.priceDrawerRows.map(row => row.lineId), ['line-missing']);
  assert.equal(page.data.scrollTo, '');

  page.editPriceDrawerPrice({ ...tap({ line: 'line-missing' }), detail: { value: '12' } });
  assert.equal(page.data.priceDrawerDirty, true);
  await page.savePriceDrawer();
  assert.equal(page.data.orderSheetOpen, true, '保存后平滑留在订单本');
  assert.equal(page.data.orderSheetTab, 'pending');
  assert.deepEqual(page.data.priceDrawerRows, []);
  assert.equal(page.data.priceDrawerDirty, false);
  assert.equal(page.data.scrollTo, '');

  await page.previewInSheet();
  assert.equal(page.data.orderSheetStep, 'preview');
  assert.equal(page.data.orderSheetOpen, true);
  assert.equal(page.data.sheetPreview.total, '200.00');
  assert.equal(page.data.sheetPreview.pendingPrices, 0);
  assert.equal(page.data.sheetPreview.allPending, false);
  assert.equal(page.data.sheetPreview.displayTotal, '¥200.00');
  assert.equal(page.data.sheetPreview.customers[0].pendingPrices, 0);
  assert.equal(page.data.sheetPreview.customers[0].allPending, false);
  assert.equal(page.data.sheetPreview.customers[0].displayTotal, '¥200.00');
  const previewRequest = requests.find(request => request.path === '/trips/preview');
  assert.deepEqual([previewRequest.data.draftId, previewRequest.data.revision], [draft.id, 2]);

  await page.confirmSheetPreview();
  assert.equal(page.data.orderSheetOpen, false);
  assert.equal(page.data.confirmed, true);
  assert.equal(page.data.deliverySummary.pillTitle, '送货中 · 0/1 家已送');
  assert.ok(page.data.deliverySummary.pillSub.startsWith('预计应收 ¥200.00'));
  assert.deepEqual(toasts.at(-1), { title: '已出单，取货单与送货单已生成', icon: 'none' });
  assert.ok(requests.some(request => request.path === '/agent/card-actions' && request.data.action === 'confirm'));
});

test('6.6-2 blocks drawer preview until prices are saved and keeps failures inside the sheet', async t => {
  const draft = order();
  const base = draft.customers[0].items[0];
  draft.customers[0].items[0] = { ...base, id: 'line-only', product: '水饺', quantity: '2', unit: '箱', price: null };
  const { page, requests, handle, setDraft } = setup(t, draft);
  let current = draft;
  let mode = 'validation';
  handle(request => {
    if (request.path === `/drafts/${draft.id}`) {
      current = { ...current, revision: current.revision + 1, customers: request.data.customers };
      setDraft(current);
      request.ok({ draft: current });
      return true;
    }
    if (request.path === '/trips/preview') {
      assert.ok(request.data.requestId);
      if (mode === 'validation') request.ok({ error: 'invalid_draft', message: '请填写客户名称' }, 400);
      else request.ok({ error: 'draft_changed', message: '草稿已更新，请重新预览' }, 409);
      return true;
    }
    return false;
  });
  await page.onShow();
  await page.login();
  await page.onShow();
  assert.equal(page.data.scrollTo, '');

  page.openOrderSheet(tap({ tab: 'pending' }));
  assert.equal(page.data.orderSheetOpen, true);
  assert.equal(page.data.orderSheetTab, 'pending');
  assert.equal(page.data.scrollTo, '');

  page.editPriceDrawerPrice({ ...tap({ line: 'line-only' }), detail: { value: '8' } });
  assert.equal(page.data.priceDrawerDirty, true);
  await page.previewInSheet();
  assert.equal(requests.some(request => request.path === '/trips/preview'), false, '未保存时不发预览请求');
  assert.match(page.data.priceDrawerError, /保存价格/);
  assert.equal(page.data.orderSheetOpen, true);
  assert.equal(page.data.orderSheetStep, 'list');
  assert.equal(page.data.priceDrawerRows[0].price, '8', '拦截时保留已填单价');
  assert.equal(page.data.scrollTo, '');

  await page.savePriceDrawer();
  assert.equal(page.data.priceDrawerDirty, false);
  assert.equal(page.data.orderSheetOpen, true);

  await page.previewInSheet();
  assert.equal(page.data.orderSheetOpen, true, '预览校验失败不关抽屉');
  assert.equal(page.data.orderSheetStep, 'list');
  assert.equal(page.data.sheetPreview, null);
  assert.match(page.data.priceDrawerError, /请填写客户名称/);
  assert.equal(page.data.scrollTo, '');

  mode = 'changed';
  await page.previewInSheet();
  assert.equal(page.data.orderSheetOpen, true, '草稿冲突不关抽屉');
  assert.equal(page.data.orderSheetStep, 'list');
  assert.match(page.data.priceDrawerError, /草稿已更新/);
  assert.equal(page.data.scrollTo, '');
});

test('6.6-2 shows honest all-pending totals inside the order book preview', async t => {
  const pending = order();
  pending.customers[0].items[0].price = null;
  const first = setup(t, pending);
  first.handle(request => {
    if (request.path !== '/trips/preview') return false;
    request.ok({ preview: { ...previewTrip(pending, true), previewId: 'pre-all-pending', draftId: pending.id,
      revision: pending.revision, choices: [null] } });
    return true;
  });
  await first.page.onShow();
  await first.page.login();
  first.page.openOrderSheet(tap({ tab: 'all' }));
  await first.page.previewInSheet();
  assert.equal(first.page.data.orderSheetStep, 'preview');
  assert.equal(first.page.data.sheetPreview.total, '0.00', '预览接口原始金额仍是 0');
  assert.equal(first.page.data.sheetPreview.pendingPrices, 1);
  assert.equal(first.page.data.sheetPreview.allPending, true);
  assert.equal(first.page.data.sheetPreview.displayTotal, '待填价', '全单缺价不得显示 ¥0.00');
  assert.equal(first.page.data.sheetPreview.customers[0].pendingPrices, 1);
  assert.equal(first.page.data.sheetPreview.customers[0].allPending, true);
  assert.equal(first.page.data.sheetPreview.customers[0].displayTotal, '待填价');

  const mixed = order();
  const base = mixed.customers[0].items[0];
  mixed.customers[0].items[0] = { ...base, id: 'line-open', price: null };
  mixed.customers.push({ id: 'customer-paid', customer: '老李', partyId: null,
    items: [{ ...base, id: 'line-paid', product: '汤圆', quantity: '1', unit: '箱', price: '30' }] });
  const second = setup(t, mixed);
  second.handle(request => {
    if (request.path !== '/trips/preview') return false;
    request.ok({ preview: { ...previewTrip(mixed, true), previewId: 'pre-mixed', draftId: mixed.id,
      revision: mixed.revision, choices: [null] } });
    return true;
  });
  await second.page.onShow();
  await second.page.login();
  second.page.openOrderSheet(tap({ tab: 'all' }));
  await second.page.previewInSheet();
  assert.equal(second.page.data.sheetPreview.allPending, false);
  assert.equal(second.page.data.sheetPreview.displayTotal, '¥30.00');
  assert.equal(second.page.data.sheetPreview.totalTitle, '已算金额');
  assert.equal(second.page.data.sheetPreview.pendingPrices, 1);
  assert.equal(second.page.data.sheetPreview.customers[0].allPending, true);
  assert.equal(second.page.data.sheetPreview.customers[0].displayTotal, '待填价', '单店全缺价不得显示 ¥0.00');
  assert.equal(second.page.data.sheetPreview.customers[1].allPending, false);
  assert.equal(second.page.data.sheetPreview.customers[1].displayTotal, '¥30.00');
  assert.equal(second.page.data.sheetPreview.customers[1].pendingPrices, 0);

  const wxml = fs.readFileSync(require.resolve('../code/dist/pages/agent/index.wxml'), 'utf8');
  assert.equal(wxml.includes('¥{{sheetPreview.total}}'), false, '总金额不得写死 ¥ 加原始金额');
  assert.equal(wxml.includes('¥{{customer.total}}'), false, '门店小计不得写死 ¥ 加原始金额');
  assert.ok(wxml.includes('sheetPreview.displayTotal'));
  assert.ok(wxml.includes('customer.displayTotal'));
  const top = wxml.slice(wxml.indexOf('class="trip-pill"'), wxml.indexOf('class="trip-pill-main"'));
  assert.ok(top.includes('trip-pill-top'));
  assert.doesNotMatch(top, /draftSummary|openOrderSheet|订单本/);
  assert.doesNotMatch(top, /hasTodo|primary|stageText|reportAmount|待填价/);
});

test('6.6-1 ships v2.0 global visual tokens and native bar palette', async () => {
  const wxss = fs.readFileSync(require.resolve('../code/dist/app.wxss'), 'utf8');
  for (const token of [
    '--canvas: #F5F6F8', '--ink: #0F172A', '--primary: #0F6E52', '--warning: #B45309',
    '--warning-line: #FDE68A', '--danger: #C81E1E', '--radius-pill: 48rpx', '--shadow-float:',
    '.num { font-variant-numeric: tabular-nums; font-feature-settings: "tnum"; }',
    'box-shadow: var(--shadow-card);', '.btn-secondary:active { background: #E2E8F0; }',
  ]) {
    assert.ok(wxss.includes(token), `app.wxss 缺少 v2.0 令牌或工具类 ${token}`);
  }
  assert.equal(wxss.includes('#12664D'), false, 'app.wxss 仍残留旧主色 #12664D');
  assert.equal(wxss.includes('safe-area-inset-top'), false, '页面根节点严禁叠加顶部安全区');

  const app = require('../code/dist/app.json');
  assert.equal(app.tabBar.custom, undefined, '保持原生 tabBar，严禁 custom: true');
  assert.equal(app.tabBar.list.length, 4, '原生四标签');
  assert.equal(app.window.navigationBarBackgroundColor, '#FFFFFF');
  assert.equal(app.window.backgroundColor, '#F5F6F8');
  assert.equal(app.tabBar.color, '#64748B');
  assert.equal(app.tabBar.selectedColor, '#0F6E52');
  assert.equal(app.tabBar.backgroundColor, '#FFFFFF');
});

test('6.6-3 builds the cold-storage picking summary with box and bag separation', () => {
  const { formalTripView } = require('../code/dist/pages/workspace/trip-view');
  const draft = order();
  const base = draft.customers[0].items[0];
  draft.customers.push({ id: 'c-2', customer: '老李', partyId: null, items: [
    { ...base, id: 'i-shared' },
    { id: 'i-bag', product: '汤圆', brand: '甲牌', specification: '500g', unit: '袋', quantity: '3', price: '10' },
  ] });
  const summary = previewTrip(draft, true);
  const formal = { trip: { id: draft.id, origin: 's2',
    versions: [{ ...summary, version: 1, savedAt: '2026-11-24T00:00:00Z' }],
    statuses: statusesFor(summary.customers, 'pending'), statusRevision: 0 },
  picking: pickingList(summary.customers), deliveryEdits: {}, sheets: [] };
  const view = formalTripView(formal);
  assert.equal(view.pickingKindCount, 2);
  assert.equal(view.pickingTotalQty, 7);
  assert.deepEqual(view.picking, formal.picking, '既有 picking 原结构保持不变');
  assert.deepEqual(formal.picking.map(row => row.quantity), [4, 3], '同一货品跨店汇总不变');

  const box = view.pickingRows.find(row => row.unit === '箱');
  assert.deepEqual(box, { ...formal.picking.find(row => row.unit === '箱'),
    title: '水饺', specMeta: '2 家要货', isBox: true });
  const bag = view.pickingRows.find(row => row.unit === '袋');
  assert.deepEqual(bag, { ...formal.picking.find(row => row.unit === '袋'),
    title: '甲牌 汤圆', specMeta: '500g · 1 家要货', isBox: false });

  const wxml = fs.readFileSync(require.resolve('../code/dist/pages/trip-picking/index.wxml'), 'utf8');
  const wxss = fs.readFileSync(require.resolve('../code/dist/pages/trip-picking/index.wxss'), 'utf8');
  for (const token of ['冷库取货单', '{{formal.pickingKindCount}} 种 · {{formal.pickingTotalQty}} 件',
    'picking-qty-box', 'picking-qty-other']) {
    assert.ok(wxml.includes(token), `取货单缺少 ${token}`);
  }
  for (const banned of ['<checkbox', 'openSheet', 'size="mini"', 'cover-view', 'safe-area-inset-top', '¥']) {
    assert.equal(wxml.includes(banned), false, `取货单不得出现 ${banned}`);
  }
  const common = fs.readFileSync(require.resolve('../code/dist/app.wxss'), 'utf8');
  assert.match(wxssRule(common, '.picking-qty-box'), /background: var\(--primary-weak\)/);
  assert.match(wxssRule(common, '.picking-qty-other'), /background: var\(--canvas-sub\)/);
  assert.match(wxssRule(wxss, '.picking-page .picking-qty-num'), /font-size: 52rpx/);
  assert.equal(wxss.includes('@import'), false, '取货页不再引入旧 S5 样式');
  assert.equal(wxss.includes('safe-area-inset-top'), false, '页面根节点不得叠加顶部安全区');
  const emoji = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{26FF}\u{FE0F}]/u;
  assert.equal(emoji.test(wxml) || emoji.test(wxss), false, '取货页零 Emoji');
});

test('6.6-3 shows honest pending totals, progress and blocks locking an unpriced line', async t => {
  const draft = order();
  const wang = { id: draft.customers[0].id, lineId: draft.customers[0].items[0].id };
  draft.customers[0].items[0].price = null;
  draft.customers.push({ id: 'c-li', customer: '老李', partyId: null,
    items: [{ id: 'i-li', product: '汤圆', brand: '', specification: '', unit: '箱', quantity: '1', price: null }] });
  const summary = previewTrip(draft, true);
  const [wangOrder, liOrder] = summary.customers;
  const baseStatuses = statusesFor(summary.customers, 'pending');
  Object.assign(baseStatuses, Object.fromEntries(liOrder.items.map(item => [item.id, 'delivered'])));

  const { pageFor, requests, handle } = setup(t, draft);
  let edits = {};
  let revision = 0;
  let wangDone = false;
  const statuses = () => wangDone
    ? { ...baseStatuses, ...Object.fromEntries(wangOrder.items.map(item => [item.id, 'delivered'])) }
    : baseStatuses;
  const trip = () => ({
    trip: { id: draft.id, origin: 's2',
      versions: [{ ...summary, version: 1, savedAt: '2026-11-24T00:00:00Z' }],
      statuses: statuses(), statusRevision: revision },
    picking: pickingList(summary.customers), deliveryEdits: edits,
    sheets: [
      { sheetId: wang.id, reviewed: wangDone, deliveryCompleted: wangDone },
      { sheetId: 'c-li', reviewed: true, deliveryCompleted: true },
    ],
  });
  const details = () => {
    const lines = deliveryLines(wangOrder, edits).map(line => ({ ...line, status: wangDone ? 'delivered' : 'pending' }));
    const execution = deliverySummary(lines);
    return { sheet: { tripId: draft.id, sheetId: wang.id, customer: wangOrder.customer, version: 1, statusRevision: revision,
      reviewed: wangDone, deliveryCompleted: wangDone, orderCents: wangOrder.totalCents, execution,
      amounts: { due: wangDone ? execution.totalCents : 0, remaining: 0, paid: 0, excess: 0 }, lines } };
  };
  handle(request => {
    if (request.path === '/workspace') {
      request.ok({ draft, parties: [], draftConfirmed: true, currentTrip: { id: draft.id } });
      return true;
    }
    if (request.path === `/trips/${draft.id}`) { request.ok(trip()); return true; }
    if (request.path === `/trips/${draft.id}/sheets/${wang.id}`) { request.ok(details()); return true; }
    if (request.path === `/trips/${draft.id}/sheets/${wang.id}/delivery/line`) {
      edits = { ...edits, [request.data.lineId]: { receivedQuantity: Number(request.data.receivedQuantity),
        unitPriceCents: request.data.price === null ? null : Math.round(Number(request.data.price) * 100) } };
      revision += 1;
      request.ok(details());
      return true;
    }
    if (request.path === `/trips/${draft.id}/sheets/${wang.id}/delivery/complete`) {
      wangDone = true;
      revision += 1;
      request.ok(details());
      return true;
    }
    return false;
  });

  agentSession.token = token;
  const delivery = pageFor('trip-delivery');
  await delivery.onShow();
  assert.equal(delivery.data.formal.deliveryAllPending, true);
  assert.equal(delivery.data.formal.deliveryTotalTitle, '待补价');
  assert.equal(delivery.data.formal.deliveryTotalAmount, '待补价');
  assert.equal(delivery.data.formal.deliveryTotalCents, 0);
  assert.equal(delivery.data.formal.deliveryPendingCount, 2);
  assert.equal(delivery.data.formal.deliveryProgressPercent, 50);
  assert.equal(delivery.data.formal.deliveredCount, 1);
  const rows = delivery.data.formal.deliveryRows;
  assert.equal(rows[0].dueLabel, '待补价');
  assert.notEqual(rows[0].dueLabel, '¥0.00');
  assert.equal(rows[0].actionHint, '点进核对');
  assert.equal(rows[1].dueLabel, '待补价');
  assert.notEqual(rows[1].dueLabel, '¥0.00');
  assert.equal(rows[1].actionHint, '已锁账');
  const deliveryWxml = fs.readFileSync(require.resolve('../code/dist/pages/trip-delivery/index.wxml'), 'utf8');
  for (const token of ['progress-card', 'progress-fill', 'deliveryProgressPercent', 'deliveryAllPending']) {
    assert.ok(deliveryWxml.includes(token), `送货列表缺少 ${token}`);
  }

  await delivery.openSheet(tap({ tripId: draft.id, sheetId: wang.id }));
  assert.equal(delivery.data.sheet.pendingCount, 1);
  assert.equal(delivery.data.sheet.allPending, true);
  assert.equal(delivery.data.sheet.dueTitle, '预计本次应收');
  assert.equal(delivery.data.sheet.dueDisplay, '待补价');
  assert.notEqual(delivery.data.sheet.dueDisplay, '¥0.00');

  const toasts = [];
  global.wx.showToast = spec => toasts.push(spec);
  await delivery.completeDelivery();
  assert.match(delivery.data.error, /水饺/);
  assert.equal(delivery.data.fieldEdit.id, wang.lineId);
  assert.equal(delivery.data.fieldEdit.receivedQuantity, '2');
  assert.deepEqual(toasts.at(-1), { title: '请先补填缺价货品单价', icon: 'none' });
  assert.equal(requests.filter(request => request.path.endsWith('/delivery/complete')).length, 0, '缺价拦截不得发锁账请求');

  delivery.toggleFieldEdit(tap({ id: wang.lineId }));
  assert.equal(delivery.data.fieldEdit, null, '再点同一行收起编辑');
  delivery.toggleFieldEdit(tap({ id: wang.lineId }));
  assert.equal(delivery.data.fieldEdit.id, wang.lineId);

  delivery.stepReceivedQuantity(tap({ delta: 1 }));
  assert.equal(delivery.data.fieldEdit.receivedQuantity, '3');
  for (let index = 0; index < 4; index += 1) delivery.stepReceivedQuantity(tap({ delta: -1 }));
  assert.equal(delivery.data.fieldEdit.receivedQuantity, '0');
  delivery.stepReceivedQuantity(tap({ delta: -1 }));
  assert.equal(delivery.data.fieldEdit.receivedQuantity, '0', '步进下限锁定 0，不出现负数');

  delivery.editDeliveryField({ ...tap({ field: 'receivedQuantity' }), detail: { value: '0' } });
  await delivery.saveFieldEdit();
  assert.equal(edits[wang.lineId].receivedQuantity, 0);
  assert.equal(edits[wang.lineId].unitPriceCents, null);
  assert.equal(delivery.data.sheet.lines[0].receivedQuantity, 0);
  assert.equal(delivery.data.sheet.lines[0].amountLabel, '¥0.00', '实收 0 计零分');
  assert.equal(delivery.data.formal.deliveryPendingCount, 1);
  assert.equal(delivery.data.formal.deliveryAllPending, false, '一店零元、另一店待补价，不能判定整趟全缺价');
  assert.equal(delivery.data.formal.deliveryTotalTitle, '已算金额');
  assert.equal(delivery.data.formal.deliveryTotalAmount, '¥0.00');
  assert.equal(delivery.data.fieldEdit, null);

  delivery.toggleFieldEdit(tap({ id: wang.lineId }));
  delivery.editDeliveryField({ ...tap({ field: 'receivedQuantity' }), detail: { value: '1' } });
  delivery.editDeliveryField({ ...tap({ field: 'price' }), detail: { value: '82' } });
  await delivery.saveFieldEdit();
  assert.deepEqual(edits[wang.lineId], { receivedQuantity: 1, unitPriceCents: 8200 });
  assert.equal(delivery.data.sheet.lines[0].amountLabel, '¥82.00');
  assert.equal(delivery.data.sheet.pendingCount, 0);
  assert.equal(delivery.data.sheet.dueDisplay, '¥82.00');
  assert.equal(delivery.data.formal.deliveryTotalCents, 8200);
  assert.equal(delivery.data.formal.deliveryTotalTitle, '已算金额');
  assert.equal(delivery.data.formal.deliveryTotalAmount, '¥82.00');
  assert.equal(delivery.data.formal.deliveryProgressPercent, 50);
  assert.equal(delivery.data.formal.deliveryAllPending, false);

  await delivery.completeDelivery();
  assert.equal(requests.filter(request => request.path.endsWith('/delivery/complete')).length, 1);
  assert.equal(delivery.data.sheet.reviewed, true);
  assert.equal(delivery.data.sheet.dueTitle, '本次实收锁定金额');
  assert.equal(delivery.data.sheet.dueDisplay, '¥82.00');
  assert.equal(delivery.data.formal.deliveryProgressPercent, 100);
  assert.equal(delivery.data.formal.deliveredCount, 2);
  assert.equal(delivery.data.formal.deliveryTotalCents, 8200);
});

test('6.6-4 completes customer naming inside the pending drawer without closing the order book', async t => {
  const draft = order();
  const { page, requests, handle, setDraft } = setup(t, draft);
  const customer = draft.customers[0];
  Object.assign(customer, { customer: '' });
  delete customer.partyId;
  const customerId = customer.id;
  customer.items[0] = { ...customer.items[0], id: 'line-pending', product: '水饺', quantity: '2', unit: '箱', price: null };
  const puts = [];
  const previews = [];
  const toasts = [];
  let current = draft;
  global.wx.showToast = spec => toasts.push(spec);
  handle(request => {
    if (request.path === '/agent/memory') {
      request.ok({ draftId: current.id, revision: current.revision, confirmed: false,
        customers: [], mentions: [], prices: [], catalogChoices: [] });
      return true;
    }
    if (request.method === 'PUT' && request.path === `/drafts/${draft.id}`) {
      puts.push(request.data);
      current = { ...current, revision: current.revision + 1, customers: request.data.customers };
      setDraft(current);
      request.ok({ draft: current });
      return true;
    }
    if (request.path === '/trips/preview') {
      previews.push(request.data);
      request.ok({ preview: { ...previewTrip(current, true), previewId: 'pre-zero-name', draftId: current.id,
        revision: current.revision, choices: [null] } });
      return true;
    }
    return false;
  });
  await page.onShow();
  await page.login();
  assert.equal(page.data.draftSummary.unnamedCustomers.length, 1);
  assert.equal(page.data.draftSummary.pendingCount, 1);

  page.openOrderSheet(tap({ tab: 'pending' }));
  assert.equal(page.data.orderSheetOpen, true);
  assert.equal(page.data.orderSheetTab, 'pending');
  assert.deepEqual(page.data.priceDrawerRows.map(row => row.lineId), ['line-pending']);
  assert.equal(page.data.draftSummary.queue.blockerCount, 1, '待填店名阻断价格区');

  await page.previewInSheet();
  assert.equal(previews.length, 0, '未填店名时不得直接发预览请求');
  assert.equal(page.data.orderSheetOpen, true, '自动弹出补店名弹层前抽屉保持打开');
  assert.equal(page.data.customerSheet.id, customerId);
  assert.equal(page.data.customerSheet.label, '未命名客户');
  assert.equal(page.data.customerSheet.value, '');
  assert.ok(toasts.some(toast => toast.title === '先填上店名就能出单'));

  page.editSheetCustomerName({ detail: { value: '老白餐饮' } });
  await page.saveCustomerSheet();
  assert.equal(puts.length, 1);
  assert.equal(puts.at(-1).customers[0].customer, '老白餐饮');
  assert.equal(puts.at(-1).customers[0].partyId, null, '零熟客账号保存店名即按新建客户处理');
  assert.equal(page.data.customerSheet, null);
  assert.equal(page.data.orderSheetOpen, true, '保存店名后订单本仍保持打开');
  assert.equal(page.data.choices.length, 0);
  assert.equal(page.data.priceDrawerError, '');

  page.editPriceDrawerPrice({ ...tap({ line: 'line-pending' }), detail: { value: '8' } });
  await page.savePriceDrawer();
  assert.equal(puts.length, 2);
  assert.deepEqual(page.data.priceDrawerRows, []);

  await page.previewInSheet();
  assert.equal(previews.length, 1, '补好店名和价格后一次通过预览');
  assert.equal(page.data.orderSheetOpen, true);
  assert.equal(page.data.orderSheetStep, 'preview');
  assert.equal(page.data.priceDrawerError, '');
  assert.ok(requests.some(request => request.path === '/trips/preview'));
});

test('6.6-4 keeps choice and catalog cards, drawer scroll and pill todos in sync inside the order book', async t => {
  const draft = order();
  const customer = draft.customers[0];
  Object.assign(customer, { customer: '老白餐饮' });
  delete customer.partyId;
  const customerId = customer.id;
  const line = customer.items[0];
  Object.assign(line, { id: 'line-catalog', product: '鸭血', brand: '', specification: '', unit: '盒',
    quantity: '2', price: null, priceSource: null, catalogStatus: 'ambiguous', priceHint: null });
  const { page, requests, handle, setDraft } = setup(t, draft);
  const previews = [];
  const choices = [];
  const catalogs = [];
  let current = draft;
  global.wx.showToast = () => {};
  const pendingMention = () => ({ draftCustomerId: customerId, resolution: { status: 'candidate_only', customerId: null,
    candidates: [{ customerId: 'p-strong', canonicalName: '强记面馆' }] } });
  const catalogChoice = () => ({ draftCustomerId: customerId, lineId: line.id, status: 'ambiguous', priceHint: null,
    candidates: [{ productId: 'p-duck', variantId: 'v-300', product: '鸭血', brand: '甲牌', specification: '300g',
      unit: '盒', priceCents: 700, status: 'active' }] });
  handle(request => {
    if (request.path === '/agent/memory') {
      const state = current.customers[0];
      request.ok({ draftId: current.id, revision: current.revision, confirmed: false,
        customers: [{ id: 'p-strong', name: '强记面馆' }],
        mentions: state.partyId === undefined ? [pendingMention()] : [], prices: [],
        catalogChoices: state.items[0].catalogStatus === 'ambiguous' ? [catalogChoice()] : [] });
      return true;
    }
    if (request.path === '/agent/customer-choice') {
      choices.push(request.data);
      current = { ...current, revision: current.revision + 1, customers: current.customers.map(entry =>
        entry.id === customerId ? { ...entry, partyId: null } : entry) };
      setDraft(current);
      request.ok({ revision: current.revision, remembered: null });
      return true;
    }
    if (request.path === '/agent/catalog-choice') {
      catalogs.push(request.data);
      current = { ...current, revision: current.revision + 1, customers: current.customers.map(entry =>
        entry.id === customerId ? { ...entry, items: entry.items.map(item => item.id === line.id
          ? { ...item, price: '7.00', priceSource: 'catalog', catalogStatus: null } : item) } : entry) };
      setDraft(current);
      request.ok({ revision: current.revision, item: current.customers[0].items[0],
        priceUpdates: [{ draftCustomerId: customerId, lineId: line.id, product: '鸭血', beforePrice: null,
          beforeSource: null, price: '7.00', priceSource: 'catalog', text: '鸭血：待补价 → 库内价 ¥7.00' }] });
      return true;
    }
    if (request.path === '/trips/preview') {
      previews.push(request.data);
      request.ok({ preview: { ...previewTrip(current, true), previewId: 'pre-choice', draftId: current.id,
        revision: current.revision, choices: [null] } });
      return true;
    }
    return false;
  });
  await page.onShow();
  await page.login();
  assert.equal(page.data.choices.length, 1);
  assert.equal(page.data.catalogChoices.length, 1);
  assert.match(page.data.draftSummary.todoText, /待确认客户/);
  assert.match(page.data.draftSummary.todoText, /待选款/);

  page.openOrderSheet(tap({ tab: 'pending' }));
  assert.equal(page.data.orderSheetOpen, true);
  const beforeTop = page.data.orderSheetScrollTop;
  await page.previewInSheet();
  assert.equal(previews.length, 0, '待确认客户时不得发预览请求');
  assert.match(page.data.priceDrawerError, /请先在待处理确认「老白餐饮」是已有客户还是新建客户/);
  assert.notEqual(page.data.orderSheetScrollTop, beforeTop, '提示同时把订单本滚回顶部露出选店卡');
  assert.equal(page.data.orderSheetOpen, true);

  await page.newCustomer(tap({ customer: customerId }));
  assert.deepEqual(choices.map(choice => choice.choice), ['new']);
  assert.equal(page.data.orderSheetOpen, true);
  assert.equal(page.data.priceDrawerError, '');
  assert.deepEqual(page.data.priceDrawerRows.map(row => row.lineId), ['line-catalog'], '选店后待填价列表原地刷新');
  assert.equal(page.data.choices.length, 0);

  await page.chooseCatalogVariant(tap({ line: line.id, variant: 'v-300' }));
  assert.equal(catalogs.length, 1);
  assert.equal(catalogs[0].variantId, 'v-300');
  assert.equal(page.data.orderSheetOpen, true);
  assert.equal(page.data.priceDrawerError, '');
  assert.deepEqual(page.data.priceDrawerRows, [], '选款带回价格后待填价列表同步清空');
  assert.equal(page.data.catalogChoices.length, 0);

  await page.previewInSheet();
  assert.equal(previews.length, 1);
  assert.equal(page.data.orderSheetOpen, true);
  assert.equal(page.data.orderSheetStep, 'preview');
  assert.ok(requests.some(request => request.path === '/trips/preview'));

  const wxml = fs.readFileSync(require.resolve('../code/dist/pages/agent/index.wxml'), 'utf8');
  const emoji = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{26FF}\u{FE0F}]/u;
  assert.ok(wxml.includes('focus-task'));
  assert.ok(wxml.includes('scroll-top="{{orderSheetScrollTop}}"'));
  assert.ok(wxml.includes('id="pf-{{row.lineId}}"'), '待填价定位锚点保持');
  assert.equal(wxml.includes('size="mini"'), false);
  assert.equal(wxml.includes('cover-view'), false);
  assert.equal(wxml.includes('safe-area-inset-top'), false);
  assert.equal(emoji.test(wxml), false);
});

test('6.7-1 history archive ships the v2.0 read-only visual and honest trip totals', async t => {
  const read = file => fs.readFileSync(require.resolve(`../code/dist/${file}`), 'utf8');
  const wxml = read('pages/history/index.wxml');
  const wxss = read('pages/history/index.wxss');
  const emoji = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{26FF}\u{FE0F}]/u;

  assert.equal(wxss.includes('@import'), false, '历史页不再引入旧 S5 workspace 样式');
  assert.equal(wxml.includes('<include'), false, '历史页不再内联 workspace 取货模板');
  assert.equal(wxml.includes('picking.wxml'), false, '历史页彻底脱离 workspace/picking.wxml');
  for (const token of ['avatar', 'avatar mine', 'avatar helper', 'class="title"']) {
    assert.equal(wxml.includes(token), false, `历史页不得保留旧版 ${token}`);
  }
  for (const token of ['picking-qty-box', 'picking-qty-other', 'deliveryProgressPercent', 'back-pill',
    'sheet-hero-card', 'sheet-lines-card', 'status-pill', 'trip-hero-card', 'trip-card', 'turn-card',
    '当时的待确认', '只读档案']) {
    assert.ok(wxml.includes(token), `历史页缺少 v2.0 结构 ${token}`);
  }
  for (const banned of ['size="mini"', 'cover-view', 'safe-area-inset-top', '欠款', '收款',
    '<input', 'bindinput', 'saveFieldEdit', '编辑货品']) {
    assert.equal(wxml.includes(banned), false, `历史页只读红线被破坏：${banned}`);
  }
  assert.equal(emoji.test(wxml) || emoji.test(wxss), false, '历史页零 Emoji');
  const app = read('app.wxss');
  assert.match(wxssRule(app, '.history-page'), /padding: var\(--space-3\) var\(--page-x\) calc\(var\(--space-5\) \+ env\(safe-area-inset-bottom\)\)/);
  assert.match(wxssRule(app, '.trip-progress-fill'), /background: var\(--primary\)/);
  assert.match(wxssRule(wxss, '.history-tab'), /height: var\(--tap-card-btn\)/);
  assert.match(wxssRule(wxss, '.user-bubble'), /background: var\(--primary-weak\)/);
  assert.match(wxssRule(wxss, '.turn-questions'), /background: var\(--warning-weak\)/);

  const draft = order();
  const summary = previewTrip(draft, true);
  const formal = { trip: { id: 'trip-current', origin: 's2',
    versions: [{ ...summary, version: 1, savedAt: '2026-11-19T00:00:00Z' }],
    statuses: statusesFor(summary.customers, 'pending'), statusRevision: 0 },
  picking: pickingList(summary.customers), deliveryEdits: {}, sheets: [] };
  const rows = [
    { id: 'trip-current', issuedAt: '2026-11-25T10:30:00Z', customers: 2, lines: 3, totalCents: 16400,
      pendingPrices: 0, delivered: 0, current: true },
    { id: 'trip-all-pending', issuedAt: '2026-11-24T10:30:00Z', customers: 1, lines: 1, totalCents: 0,
      pendingPrices: 2, delivered: 1, current: false },
    { id: 'trip-partial', issuedAt: '2026-11-23T10:30:00Z', customers: 3, lines: 4, totalCents: 8200,
      pendingPrices: 1, delivered: 1, current: false },
    { id: 'trip-done', issuedAt: '2026-11-22T10:30:00Z', customers: 2, lines: 2, totalCents: 16400,
      pendingPrices: 0, delivered: 2, current: false },
    { id: 'trip-unfinished', issuedAt: '2026-11-21T10:30:00Z', customers: 2, lines: 2, totalCents: 16400,
      pendingPrices: 0, delivered: 1, current: false },
  ];
  const { page, pageFor, handle, titles } = setup(t, draft);
  handle(request => {
    if (request.path === '/trips') { request.ok({ trips: rows, nextBefore: null }); return true; }
    if (request.path === '/trips/trip-current') { request.ok(formal); return true; }
    if (request.path === '/trips/trip-current/turns') { request.ok({ tripId: 'trip-current', turns: [] }); return true; }
    return false;
  });
  await page.login();
  const history = pageFor('history');
  await history.onShow();
  const [current, allPending, partial, done, unfinished] = history.data.trips;

  assert.equal(current.allPending, false);
  assert.equal(current.amountDisplay, '¥164.00');
  assert.equal(current.pendingNote, '');
  assert.equal(current.statusLabel, '进行中');
  assert.equal(current.statusTone, 'current');

  assert.equal(allPending.allPending, true);
  assert.equal(allPending.amountDisplay, '待补价', '全单缺价诚实显示待补价，绝不混同为 ¥0.00');
  assert.equal(allPending.pendingNote, '');
  assert.equal(allPending.statusLabel, '已全部送达');
  assert.equal(allPending.statusTone, 'done');

  assert.equal(partial.allPending, false);
  assert.equal(partial.amountDisplay, '¥82.00');
  assert.equal(partial.pendingNote, '另有 1 样待补价');
  assert.match(partial.total, /待补价/);
  assert.equal(partial.statusLabel, '未送完');
  assert.equal(partial.statusTone, 'pending');

  assert.equal(done.statusLabel, '已全部送达');
  assert.equal(done.statusTone, 'done');
  assert.equal(unfinished.statusLabel, '未送完');
  assert.equal(unfinished.statusTone, 'pending');

  await history.openTrip(tap({ id: 'trip-current' }));
  assert.equal(history.data.formal.id, 'trip-current');
  assert.equal(titles.at(-1), '趟次档案', '切进单趟档案同步导航标题');
  await history.openHistoryShop(tap({ sheetId: draft.customers[0].id }));
  assert.equal(history.data.selectedShop.customer, '老王');
  assert.equal(titles.at(-1), '门店送货单', '只读门店详情同步导航标题');
  history.closeHistoryShop();
  assert.equal(history.data.selectedShop, null);
  assert.equal(titles.at(-1), '趟次档案', '返回单趟门店列表恢复趟次档案标题');
  history.backToList();
  assert.equal(history.data.formal, null);
  assert.equal(titles.at(-1), '历史', '返回趟次列表恢复历史标题');
  assert.equal(history.saveFieldEdit, undefined, '历史页绝不出现写操作');
});

test('我的使用分组按钮、标准触控高度和异常重试', () => {
  const read = file => fs.readFileSync(require.resolve(`../code/dist/${file}`), 'utf8');
  const wxml = read('pages/profile/index.wxml');
  const wxss = read('pages/profile/index.wxss');
  const emoji = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{26FF}\u{FE0F}]/u;

  for (const token of ['menu-row', 'retry-banner', '客户档案', '货品库', '历史订单',
    'bindtap="login"', 'bindtap="logout"', 'bindtap="retryLoad"', 'bindtap="openHistory"']) {
    assert.ok(wxml.includes(token), `我的页缺少 v2.0 结构或既有契约 ${token}`);
  }
  for (const banned of ['size="mini"', 'cover-view', 'safe-area-inset-top', '记住的叫法', '尚未导入',
    '微信账号已登录', '已同步', '本趟阶段', 'trip-status-card', 'metrics-grid', 'openWorkspace']) {
    assert.equal(wxml.includes(banned), false, `我的页不得出现 ${banned}`);
  }
  assert.equal(emoji.test(wxml) || emoji.test(wxss), false, '我的页零 Emoji');
  const app = read('app.wxss');
  const row = wxssRule(wxss, '.menu-row');
  assert.match(row, /min-height: 144rpx/);
  assert.match(row, /width: 100%/);
  assert.match(row, /font-size: 36rpx/);
  assert.match(row, /font-weight: 700/);
  assert.match(wxssRule(wxss, '.menu-row text'), /font-size: 48rpx/);
  assert.match(wxssRule(wxss, '.menu'), /gap: var\(--space-3\)/);
  assert.match(wxssRule(wxss, '.menu'), /margin-bottom: var\(--space-5\)/);
  assert.match(wxssRule(wxss, '.logout'), /font-weight: 400/);
  assert.match(wxssRule(wxss, '.menu-pressed'), /background: var\(--surface-sunken\)/);
  assert.match(wxssRule(app, '.retry-banner'), /background: var\(--danger-weak\)/);
  for (const selector of ['.retry-inline-btn', '.alias-btn']) {
    assert.match(wxssRule(app, selector), /width: 148rpx; height: var\(--tap-card-btn\)/);
  }
  assert.match(wxssRule(app, '.btn-danger-ghost'), /height: var\(--tap-min\);[^}]*var\(--hairline-strong\)/);
  assert.match(wxssRule(app, '.btn-secondary'), /height: var\(--tap-min\)/);
  assert.equal((wxml.match(/hover-class="menu-pressed"/g) || []).length, 3);
});

test('6.8-3 activation gate rebinds with a fresh wechat code and restores the remark name', async t => {
  const draft = order();
  const { page, pageFor, handle, loginCalls } = setup(t, draft);
  const sessions = [];
  handle(request => {
    if (request.path !== '/session/wechat') return false;
    sessions.push(request.data);
    if (!request.data.activationCode) {
      request.ok({ error: 'activation_required', message: '请输入管理员提供的开通码完成开通' }, 403);
    } else if (request.data.activationCode !== 'DZ-8F2K-9Q1M') {
      request.ok({ error: 'invalid_activation_code', message: '开通码无效或已被使用，请联系管理员核对' }, 403);
    } else {
      request.ok({ token, remarkName: '老张冻品' }, 201);
    }
    return true;
  });

  await page.onShow();
  await page.login();
  assert.equal(page.data.signedIn, false);
  assert.equal(page.data.authGate, 'activation', '首次进入安静切到输码界面');
  assert.equal(page.data.error, '', '不显示吓人的红色报错条');
  assert.equal(loginCalls(), 1);

  page.onActivationInput({ detail: { value: 'DZ-WRONG-CODE' } });
  await page.submitActivation();
  assert.equal(page.data.authGate, 'activation', '错码留在输码态');
  assert.equal(page.data.activationCode, 'DZ-WRONG-CODE', '错码提交后保留用户输入');
  assert.match(page.data.error, /开通码无效或已被使用/);
  assert.equal(loginCalls(), 2, '提交开通码必须重新调用 wechatCode');
  assert.notEqual(sessions[1].code, sessions[0].code, '重新取得全新微信凭证');

  page.onActivationInput({ detail: { value: ' DZ-8F2K-9Q1M ' } });
  await page.submitActivation();
  assert.equal(sessions[2].activationCode, 'DZ-8F2K-9Q1M', '开通码去掉首尾空白后提交');
  assert.notEqual(sessions[2].code, sessions[1].code, '成功绑定同样使用新凭证');
  assert.equal(loginCalls(), 3);
  assert.equal(page.data.signedIn, true);
  assert.equal(page.data.authGate, '');
  assert.equal(agentSession.token, token);
  assert.equal(agentSession.remarkName, '老张冻品');
  assert.equal(agentSession.disabledMessage, '');

  const profile = pageFor('profile');
  await profile.onShow();
  assert.equal(profile.data.signedIn, true);
  let modal;
  wx.showModal = options => { modal = options; };
  profile.logout();
  assert.equal(modal.content, '确定退出当前账号（老张冻品）吗？');
  modal.success({ confirm: false });
  assert.equal(agentSession.remarkName, '老张冻品');
  page.onHide();
});

test('6.8-3 wechat login lands on the disabled card without a scary error banner', async t => {
  const draft = order();
  const { page, handle } = setup(t, draft);
  handle(request => {
    if (request.path !== '/session/wechat') return false;
    request.ok({ error: 'account_disabled', message: '当前账号已暂停使用，请联系管理员' }, 403);
    return true;
  });

  await page.onShow();
  await page.login();
  assert.equal(page.data.signedIn, false);
  assert.equal(page.data.authGate, 'disabled');
  assert.equal(page.data.disabledMessage, '当前账号已暂停使用，请联系管理员');
  assert.equal(page.data.error, '');
  assert.equal(agentSession.token, '');
  assert.equal(agentSession.disabledMessage, '当前账号已暂停使用，请联系管理员');

  await page.onShow();
  assert.equal(page.data.authGate, 'disabled', '回到助手页仍保持停用态');

  const wxml = fs.readFileSync(require.resolve('../code/dist/pages/agent/index.wxml'), 'utf8');
  for (const token of ['当前账号已暂停使用', '{{disabledMessage ||', '重新登录',
    '管理员在后台恢复启用后，可点击下方按钮重新登录']) {
    assert.ok(wxml.includes(token), `停用卡缺少 ${token}`);
  }
});

test('6.8-3 account disabled during use clears the agent session and stops polling', async t => {
  const draft = order();
  const { page, handle } = setup(t, draft);
  await page.login();
  assert.equal(page.data.signedIn, true);

  handle(request => {
    if (request.path === '/agent/conversation') {
      request.ok({ error: 'account_disabled', message: '当前账号已暂停使用，请联系管理员' }, 403);
      return true;
    }
    return false;
  });
  await page.onShow();
  assert.equal(agentSession.token, '', '立刻清空本机会话');
  assert.equal(agentSession.remarkName, '');
  assert.equal(page.data.signedIn, false);
  assert.equal(page.data.authGate, 'disabled');
  assert.equal(page.data.polling, false, '停止轮询');
  assert.equal(page.data.draftSummary, null, '草稿视图已清空');
  assert.equal(page.data.disabledMessage, '当前账号已暂停使用，请联系管理员');
  assert.equal(agentSession.disabledMessage, '当前账号已暂停使用，请联系管理员');
});

test('6.8-3 account disabled clears the profile session and shows the restricted card', async t => {
  const draft = order();
  const { pageFor, handle } = setup(t, draft);
  const profile = pageFor('profile');
  await profile.login();
  assert.equal(profile.data.signedIn, true);

  handle(request => {
    if (request.path === '/workspace') {
      request.ok({ error: 'account_disabled', message: '当前账号已暂停使用，请联系管理员' }, 403);
      return true;
    }
    return false;
  });
  await profile.onShow();
  assert.equal(agentSession.token, '');
  assert.equal(profile.data.signedIn, false);
  assert.equal(profile.data.authGate, 'disabled');
  assert.equal(profile.data.disabledMessage, '当前账号已暂停使用，请联系管理员');
  assert.equal(profile.session, '');
  assert.equal(agentSession.remarkName, '');
  assert.equal(agentSession.unsaved, null);
  assert.equal(agentSession.disabledMessage, '当前账号已暂停使用，请联系管理员');

  const wxml = fs.readFileSync(require.resolve('../code/dist/pages/profile/index.wxml'), 'utf8');
  for (const token of ['当前账号已暂停使用', '{{disabledMessage ||', '重新登录']) {
    assert.ok(wxml.includes(token), `我的页停用卡缺少 ${token}`);
  }
});

test('6.8-3 account disabled clears the history session and sensitive rows', async t => {
  const draft = order();
  const { page, pageFor, handle } = setup(t, draft);
  await page.login();
  const history = pageFor('history');
  handle(request => {
    if (request.path === '/trips') {
      request.ok({ error: 'account_disabled', message: '当前账号已暂停使用，请联系管理员' }, 403);
      return true;
    }
    return false;
  });
  await history.onShow();
  assert.equal(agentSession.token, '', '历史页收到停用立刻清会话');
  assert.equal(history.data.signedIn, false);
  assert.deepEqual(history.data.trips, []);
  assert.equal(history.data.formal, null);
  assert.equal(history.data.error, '当前账号已暂停使用，请联系管理员');
  assert.equal(agentSession.disabledMessage, '当前账号已暂停使用，请联系管理员');
});

test('6.8-3 gate pages keep the cold-chain v2.0 high-contrast native baseline', () => {
  const read = file => fs.readFileSync(require.resolve(`../code/dist/${file}`), 'utf8');
  const pairs = [['agent', read('pages/agent/index.wxml'), read('pages/agent/index.wxss')],
    ['profile', read('pages/profile/index.wxml'), read('pages/profile/index.wxss')]];
  const emoji = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{26FF}\u{FE0F}]/u;
  for (const [name, wxml, wxss] of pairs) {
    for (const banned of ['size="mini"', 'cover-view']) {
      assert.equal(wxml.includes(banned), false, `${name} 不得出现 ${banned}`);
    }
    assert.equal(emoji.test(wxml), false, `${name} 不得出现 Emoji`);
    for (const token of ['首次使用请输入开通码', '确认开通', '返回微信登录',
      '当前账号已暂停使用', '重新登录', 'bindtap="submitActivation"', 'bindtap="cancelActivation"']) {
      assert.ok(wxml.includes(token), `${name} 缺少门禁结构 ${token}`);
    }
    assert.match(wxml, /authGate === 'disabled'[^>]*class="card gate-card gate-card-disabled"/);
    assert.doesNotMatch(wxss, /\.gate-(badge|title|card-disabled)\s*\{/);
    const app = read('app.wxss');
    assert.match(wxssRule(app, '.card.gate-card'), /display: flex; flex-direction: column/);
    assert.match(wxssRule(app, '.gate-input'), /height: var\(--action-h\)/);
    assert.match(wxssRule(app, '.gate-error'), /color: var\(--danger\)/);
    assert.match(wxssRule(app, '.gate-card .btn-ghost'), /height: var\(--tap-min\)/);
    assert.match(wxssRule(app, '.btn-primary'), /height: var\(--action-h\); background: var\(--primary\)/);
  }
});

test('UX & Motion: order sheet guards unsaved prices, voice pad explains tap flow, unlink scrolls, profile confirms logout', async t => {
  const read = file => fs.readFileSync(require.resolve(`../code/dist/${file}`), 'utf8');
  const appWxss = read('app.wxss');
  for (const token of ['--ease-out:', '--ease-spring:', '--dur-press:', '--dur-sheet:',
    'prefers-reduced-motion: reduce', '.skeleton-card']) {
    assert.ok(appWxss.includes(token), `app.wxss 缺少统一动效或骨架令牌 ${token}`);
  }
  const appWxssNoComments = appWxss.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.equal(/\*/.test(appWxssNoComments), false, 'WXSS 不支持通配符 * 选择器，会导致微信开发者工具编译报错');
  const agentWxml = read('pages/agent/index.wxml');
  for (const token of ['scroll-with-animation="{{true}}"', 'confirm-type="done"', 'composer-dock',
    'orderSheetMounted', 'customerSheetRender', 'requestCloseOrderSheet', 'aria-label="语音输入"', 'aria-label="发送"']) {
    assert.ok(agentWxml.includes(token), `助手页缺少体验/动效结构 ${token}`);
  }
  const deliveryWxml = read('pages/trip-delivery/index.wxml');
  assert.ok(deliveryWxml.includes("disabled=\"{{busy || fieldEdit.receivedQuantity === '0'}}\""), '数量为 0 时减号禁用');
  assert.ok(deliveryWxml.includes('sheet-lock-hint'), '编辑行时提示先保存这一行再锁账');

  const draft = order();
  draft.customers[0].items[0].price = null;
  draft.customers[0].partyId = 'p-wang';
  const { page, pageFor, navigation, event, handle, setTurns } = setup(t, draft);
  const linkTurn = { id: 'turn-link', text: '老王水饺2箱', materialIds: [], revision: draft.revision, status: 'completed',
    events: [event('customer_links', { links: [{ draftCustomerId: draft.customers[0].id, customerId: 'p-wang', spoken: '老王', canonicalName: '王记餐饮', merged: false }] }),
      event('end', { status: 'completed', text: '已记上', revision: draft.revision })] };
  setTurns([linkTurn]);
  handle(request => {
    if (request.path === '/agent/customer-choice') {
      draft.customers[0].partyId = undefined;
      draft.revision += 1;
      request.ok({ revision: draft.revision, remembered: null });
      return true;
    }
    return false;
  });

  await page.onShow();
  await page.login();

  // 1. Order sheet anti-loss guard when dirty + interruptible reopen
  page.openOrderSheet(tap({ tab: 'pending' }));
  assert.equal(page.data.orderSheetOpen, true);
  assert.equal(page.data.orderSheetMounted, true);
  page.editPriceDrawerPrice({ ...tap({ line: draft.customers[0].items[0].id }), detail: { value: '88' } });
  assert.equal(page.data.priceDrawerDirty, true);
  let modal = null;
  wx.showModal = spec => { modal = spec; };
  page.requestCloseOrderSheet();
  assert.ok(modal, '有未保存单价时关闭抽屉应弹二次确认');
  assert.ok(modal.confirmText.length <= 4, 'confirmText 须 ≤ 4 字');
  modal.success({ confirm: false });
  assert.equal(page.data.orderSheetOpen, true, '取消放弃后抽屉保持打开');
  assert.equal(page.data.priceDrawerRows[0].price, '88', '已填单价未丢失');
  modal.success({ confirm: true });
  assert.equal(page.data.orderSheetOpen, false, '确认放弃后抽屉关闭');
  // Interruptible reopen during exit transition & preview exit does not snap back to list
  page.openOrderSheet(tap({ tab: 'all' }));
  assert.equal(page.data.orderSheetOpen, true);
  assert.equal(page.data.orderSheetMounted, true);
  page.setData({ orderSheetStep: 'preview', sheetPreview: { id: 'p-exit', customers: [], totalCents: 0, pendingPrices: 0, allPending: false, displayTotal: '¥0.00' } });
  page.closeOrderSheet();
  assert.equal(page.data.orderSheetOpen, false);
  assert.equal(page.data.orderSheetStep, 'preview', '退场动画期间保持预览态，不闪回列表');
  assert.equal(page.confirmSheetPreview(), undefined, '退场期间阻止误点确认出单');
  page.onHide();
  assert.equal(page.data.orderSheetMounted, false);
  assert.equal(page.data.orderSheetStep, 'list');
  assert.equal(page.data.sheetPreview, null);

  // 2. Unlinking customer ("不是他") scrolls choice card into view
  await page.notHim(tap({ turn: linkTurn.id, customer: draft.customers[0].id }));
  assert.equal(page.data.scrollTo, 'latest', '点不是他后自动滚动露出选店卡');

  // 2b. Customer sheet preserves typed draft across backdrop close & reopen
  draft.customers[0].customer = '';
  page.openCustomerSheet(tap({ customer: draft.customers[0].id }));
  page.editSheetCustomerName({ detail: { value: '鲜味居砂锅' } });
  page.closeCustomerSheet();
  assert.equal(page.data.customerSheet, null);
  page.openCustomerSheet(tap({ customer: draft.customers[0].id }));
  assert.equal(page.data.customerSheet.value, '鲜味居砂锅', '补店名抽屉关闭后再打开保留未提交输入');
  page.closeCustomerSheet();

  // 2c. Retry clears stale voiceMeta and voiceCorrectionHint before replacing text
  const failedTurn = { id: 'turn-fail', text: '旧失败消息', materialIds: [], revision: draft.revision, status: 'failed', events: [] };
  page.turns.push(failedTurn);
  page.voiceMeta = { rawText: '安景鱼豆腐', corrections: [{ from: '安景', to: '安井' }] };
  page.setData({ text: '安井鱼豆腐', voiceCorrectionHint: '已自动纠正：安景→安井' });
  let retryModal = null;
  wx.showModal = spec => { retryModal = spec; };
  page.retry(tap({ id: 'turn-fail' }));
  assert.ok(retryModal, '输入框已有内容点重试先弹替换确认');
  retryModal.success({ confirm: true });
  assert.equal(page.data.text, '旧失败消息');
  assert.equal(page.voiceMeta, null, '替换重发必须清空被替换语音的 voiceMeta');
  assert.equal(page.data.voiceCorrectionHint, '', '替换重发同步清空语音纠偏提示');

  // 3. Profile history navigation + logout confirmation guard
  const profile = pageFor('profile');
  await profile.onShow();
  profile.openHistory();
  assert.equal(navigation.at(-1), '/pages/history/index');
  await profile.onShow();
  modal = null;
  wx.showModal = spec => { modal = spec; };
  profile.logout();
  assert.equal(modal.content, '确定退出当前账号吗？');
  assert.ok(modal, '真机环境下退出登录先弹确认防误碰');
  assert.ok(modal.confirmText.length <= 4, '退出确认按钮须 ≤ 4 字');
  assert.equal(profile.data.signedIn, true, '未点确认前保持登录');
  modal.success({ confirm: true });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(profile.data.signedIn, false, '确认后正常退出登录');
});

// ---- 7.1-3 首屏、多图上传与缩略图 ----

test('7.1-3 removes manual form shortcuts, personalizes the welcome and keeps the voice copy short', () => {
  const read = file => fs.readFileSync(require.resolve(`../code/dist/${file}`), 'utf8');
  const agentWxml = read('pages/agent/index.wxml');
  const agentWxss = read('pages/agent/index.wxss');
  const profileWxml = read('pages/profile/index.wxml');
  const emoji = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{26FF}\u{FE0F}]/u;

  for (const banned of ['手动填表', '手动改单', 'openWorkspaceFromSheet', 'bindtap="openWorkspace"']) {
    assert.equal(agentWxml.includes(banned), false, `助手页不得再出现 ${banned}`);
  }
  assert.doesNotMatch(profileWxml + agentWxml, /openWorkspace|应急表单|打开表单手动改订单/);
  for (const token of ['直接传截图，剩下交给我', '上传截图（最多 9 张）', '继续跟助手说', 'previewThumb',
    'thumb-strip', 'model-fallback-hint', '助手暂时没连上',
    'aria-label="语音输入"', 'aria-label="发送"']) {
    assert.ok(agentWxml.includes(token), `缺少 7.1-3 结构 ${token}`);
  }
  for (const banned of ['嗨！老白', '发微信订单截图、直接说话或打字', '直接说话报单', '批量传订单截图',
    'sample-chips', 'samplePrompts', 'fillSamplePrompt', 'startVoiceFromWelcome']) {
    assert.equal(agentWxml.includes(banned), false, `旧欢迎页元素应移除 ${banned}`);
  }
  assert.equal(agentWxml.includes('size="mini"'), false, '不得使用 mini 按钮');
  assert.equal(agentWxml.includes('cover-view'), false, '不得使用 cover-view');
  assert.equal(emoji.test(agentWxml) || emoji.test(agentWxss), false, '助手页零 Emoji');
  assert.equal(agentWxml.includes('safe-area-inset-top') || agentWxss.includes('safe-area-inset-top'), false,
    '页面根节点不得叠加顶部安全区');
  const wxssNoComments = agentWxss.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.equal(/\*/.test(wxssNoComments), false, 'WXSS 不得使用通配符 * 选择器');
});

test('7.1-3 keeps the welcome copy static, hands the order book to the composer, and starts voice from the dock', async t => {
  const draft = order();
  const { page, handle, event } = setup(t, draft);
  handle(request => {
    if (request.path === '/session/wechat') {
      request.ok({ token, remarkName: '老白' }, 201);
      return true;
    }
    if (request.path === '/agent/transcription') {
      request.ok({ draftId: draft.id, revision: draft.revision, text: '老王两箱水饺' });
      return true;
    }
  });
  await page.onShow();
  assert.equal(page.data.greetingName, undefined, '欢迎语不再依赖登录态或备注名');
  assert.equal(page.data.samplePrompts, undefined, '示例语料数据已移除');
  await page.login();
  assert.equal(page.data.greetingName, undefined, '登录后也不再动态拼欢迎语');

  page.openOrderSheet(tap({ tab: 'all' }));
  assert.equal(page.data.orderSheetOpen, true);
  page.continueWithAgent();
  assert.equal(page.data.orderSheetOpen, false, '「继续跟助手说」关闭订单本');
  assert.equal(page.data.focusInput, true, '并把焦点交回助手输入框');

  const recorder = {};
  Object.assign(global.wx, {
    authorize: ({ success }) => success(),
    getRecorderManager: () => ({
      onStart(callback) { recorder.start = callback; }, onStop(callback) { recorder.stop = callback; },
      onError() {}, onInterruptionBegin() {}, start() { recorder.start(); },
      stop() { recorder.stop({ tempFilePath: 'welcome.pcm', duration: 1200 }); },
    }),
    getFileSystemManager: () => ({ readFile: ({ success }) => success({ data: new ArrayBuffer(32000) }) }),
    arrayBufferToBase64: bytes => Buffer.from(bytes).toString('base64'),
  });
  const recording = page.voiceTap();
  assert.equal(page.data.voicePhase, '录音中', '右侧话筒按钮直接开始录音');
  page.stopRecording();
  await recording;
  assert.match(page.data.text, /老王两箱水饺/);

  agentSession.remarkName = '';
  await page.reload();
  assert.equal(page.data.greetingName, undefined, '备注为空也不改变写死的欢迎语');
  assert.ok(event);
});

test('7.1-3 only failed model turns point at the profile emergency form', async t => {
  const draft = order();
  const { page, event, setTurns } = setup(t, draft);
  await page.onShow();
  await page.login();
  const modelTurn = { id: 'turn-model', text: '来两箱水饺', materialIds: [], revision: draft.revision, status: 'failed',
    events: [event('end', { status: 'failed', text: '助手暂未开启，可以手动填写。', revision: draft.revision,
      errorCode: 'agent_model_unavailable' })] };
  setTurns([modelTurn]);
  await page.reload();
  assert.equal(page.data.turns[0].canRetry, true);
  assert.equal(page.data.turns[0].modelUnavailable, true, '模型不可用回合给出应急表单提示');

  const businessTurn = { ...modelTurn, id: 'turn-business',
    events: [event('end', { status: 'failed', text: '这一轮要处理的内容较多，可以分开再发。', revision: draft.revision,
      errorCode: 'agent_tool_limit' })] };
  setTurns([businessTurn]);
  await page.reload();
  assert.equal(page.data.turns[0].modelUnavailable, false, '普通业务报错不引导去应急表单');
});

test('7.1-3 selects up to nine images and uploads them with a bounded queue that survives one failure', async t => {
  const draft = order();
  draft.id = '1bc26b68-32b6-48d5-b4fc-e82bed6aaea8';
  const { page, handle, requests } = setup(t, draft);
  const mediaCalls = [];
  const uploadCalls = [];
  const attempts = new Map();
  let inFlight = 0;
  let peak = 0;
  const files = ['a', 'b', 'c', 'd', 'e'].map(name => ({ tempFilePath: `/tmp/${name}.jpg` }));
  let manifest = [];
  const digest = 'a'.repeat(64);
  Object.assign(global.wx, {
    env: { USER_DATA_PATH: '/tmp/miniprogram-user-data' },
    chooseMedia: ({ count, mediaType, sourceType, sizeType, success }) => {
      mediaCalls.push({ count, mediaType, sourceType, sizeType });
      success({ tempFiles: files.slice(0, Math.min(count, files.length)) });
    },
    getStorageSync: () => manifest,
    setStorageSync: (key, value) => { manifest = value; },
    getFileSystemManager: () => ({
      getFileInfo: ({ success }) => success({ size: 2048, digest }),
      copyFile: ({ success }) => success(),
      unlink: () => {},
    }),
  });
  handle(request => {
    if (request.method === 'POST' && request.path === '/materials') {
      const name = request.data.name;
      uploadCalls.push(name);
      attempts.set(name, (attempts.get(name) ?? 0) + 1);
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      const fail = name === '相册图片2.jpg' && attempts.get(name) === 1;
      setTimeout(() => {
        inFlight -= 1;
        if (fail) request.ok({ error: 'material_failed', message: '上传失败，请重试' }, 502);
        else request.ok({ material: { ...request.data, id: `mat-${name}`, received: request.data.size, status: 'ready',
          draftCurrent: true, organized: false } }, 201);
      }, 1);
      return true;
    }
  });
  await page.onShow();
  await page.login();
  assert.equal(page.data.imageLimit, 9);
  assert.equal(mediaCalls.length, 0);

  const picking = page.pickImages(true);
  await picking;
  assert.equal(mediaCalls[0].count, 9, '空闲时一次最多请求 9 张');
  assert.deepEqual(mediaCalls[0].mediaType, ['image']);
  assert.deepEqual(mediaCalls[0].sourceType, ['album']);
  await until(() => page.data.attachments.length === 4 && page.data.uploadQueue.length === 1);
  assert.equal(peak, 3, '上传按最多 3 路并发');
  assert.equal(uploadCalls.length, 5, '5 张都会各自发起上传');
  assert.deepEqual(page.data.attachments.map(item => item.thumbPath).sort(),
    ['/tmp/a.jpg', '/tmp/c.jpg', '/tmp/d.jpg', '/tmp/e.jpg'], '成功的图片保留本地缩略图路径');
  const failed = page.data.uploadQueue[0];
  assert.equal(failed.status, 'failed');
  assert.match(failed.error, /上传失败/);
  assert.equal(failed.progress >= 0, true);

  await page.retryUploadItem(tap({ local: failed.localId }));
  await until(() => page.data.uploadQueue.length === 0);
  assert.equal(page.data.attachments.length, 5, '重传成功后补齐第 5 张');
  assert.equal(attempts.get('相册图片2.jpg'), 2);

  page.setData({ attachments: Array.from({ length: 8 }, (_, index) => ({ id: `hold-${index}`, name: `图${index}` })) });
  await page.pickImages(true);
  assert.equal(mediaCalls.at(-1).count, 1, '只剩 1 个槽位时只请求 1 张');
  await until(() => page.data.attachments.length === 9);
  assert.equal(page.data.uploadQueue.length, 0);
  page.setData({ attachments: Array.from({ length: 9 }, (_, index) => ({ id: `full-${index}`, name: `图${index}` })) });
  const menuCalls = [];
  global.wx.showActionSheet = ({ itemList, success }) => { menuCalls.push(itemList); success({ tapIndex: 0 }); };
  page.openImageMenu();
  assert.equal(menuCalls.length, 0, '满 9 张后不再拉起选图菜单');
  assert.ok(requests.some(request => request.path === '/materials'));
});

test('7.1 P1 keeps multi-image selection order and blocks sending while uploading', async t => {
  const draft = order();
  draft.id = '1bc26b68-32b6-48d5-b4fc-e82bed6aaea8';
  const { page, handle } = setup(t, draft);
  const toasts = [];
  global.wx.showToast = spec => toasts.push(spec);
  let manifest = [];
  Object.assign(global.wx, {
    env: { USER_DATA_PATH: '/tmp/miniprogram-user-data' },
    chooseMedia: ({ count, success }) => success({ tempFiles: [
      { tempFilePath: '/tmp/a.jpg' }, { tempFilePath: '/tmp/b.jpg' },
    ].slice(0, count) }),
    getStorageSync: () => manifest,
    setStorageSync: (key, value) => { manifest = value; },
    getFileSystemManager: () => ({
      getFileInfo: ({ success }) => success({ size: 2048, digest: 'a'.repeat(64) }),
      copyFile: ({ success }) => success(),
      unlink: () => {},
    }),
  });
  const sent = [];
  handle(request => {
    if (request.method === 'POST' && request.path === '/materials') {
      sent.push(request.data.name);
      const slow = request.data.name === '相册图片1.jpg';
      setTimeout(() => request.ok({ material: { ...request.data, id: `mat-${request.data.name}`,
        received: request.data.size, status: 'ready', draftCurrent: true, organized: false } }, 201), slow ? 30 : 1);
      return true;
    }
    return false;
  });
  await page.onShow();
  await page.login();
  await page.pickImages(true);
  assert.equal(page.data.uploadQueue.length, 2);
  page.setData({ text: '老王两箱水饺' });
  const submitted = page.send();
  assert.equal(submitted, undefined, '上传中不得发出残缺批次');
  assert.match(toasts.at(-1).title, /2 张图正在上传/);
  await until(() => page.data.attachments.length === 2);
  assert.deepEqual(page.data.attachments.map(item => item.thumbPath), ['/tmp/a.jpg', '/tmp/b.jpg'],
    '先选的慢图完成晚也排在后选快图之前');
  assert.deepEqual(sent.sort(), ['相册图片1.jpg', '相册图片2.jpg']);
});

test('7.1-3 clamps chooseMaterials at nine and keeps cancellation quiet', async () => {
  const materials = require('../code/dist/services/materials');
  const calls = [];
  global.wx = {
    chooseMedia: ({ count, mediaType, sourceType, sizeType, success }) => {
      calls.push({ count, mediaType, sourceType, sizeType });
      success({ tempFiles: [] });
    },
    chooseMessageFile: ({ count, type, fail }) => {
      calls.push({ count, type });
      fail({ errMsg: 'chooseMessageFile:fail cancel' });
    },
  };
  assert.deepEqual(await materials.chooseMaterials(true, 20), []);
  assert.equal(calls[0].count, 9);
  assert.deepEqual(calls[0].mediaType, ['image']);
  assert.deepEqual(calls[0].sourceType, ['album']);
  assert.deepEqual(calls[0].sizeType, ['original']);
  assert.deepEqual(await materials.chooseMaterials(true, 0), []);
  assert.equal(calls[1].count, 1);
  assert.deepEqual(await materials.chooseMaterials(false, 3), []);
  assert.equal(calls[2].count, 3);
  assert.equal(calls[2].type, 'image');
});

test('7.1-3 downloads turn thumbnails for previews and clears them on logout', async t => {
  const draft = order();
  const { page, setTurns } = setup(t, draft);
  const downloads = [];
  const previews = [];
  Object.assign(global.wx, {
    downloadFile: request => {
      downloads.push(request);
      const id = /materials\/([^/]+)\/content/.exec(request.url)?.[1] ?? 'unknown';
      setTimeout(() => request.success({ statusCode: 200, tempFilePath: `/tmp/${id}.jpg` }), 1);
    },
    previewImage: spec => previews.push(spec),
  });
  const turn = { id: 'turn-pics', text: '两张订单截图', materialIds: ['m-1', 'm-2'], revision: draft.revision,
    status: 'completed', events: [{ seq: 1, kind: 'end', payload: { status: 'completed', text: '收到', revision: draft.revision } }] };
  setTurns([turn]);
  await page.onShow();
  await page.login();
  assert.equal(page.data.turns[0].materialIds.length, 2);
  assert.deepEqual(page.data.turns[0].pictureItems, [
    { id: 'm-1', label: '图 1', thumbPath: '' }, { id: 'm-2', label: '图 2', thumbPath: '' }]);
  await until(() => page.data.materialThumbs['m-1'] && page.data.materialThumbs['m-2']);
  assert.equal(page.data.turns[0].pictureItems[0].thumbPath, '/tmp/m-1.jpg');
  assert.equal(downloads.length, 2, '只为本轮缺失的两张图拉取原图');
  assert.equal(new URL(downloads[0].url).pathname.startsWith('/v1/materials/'), true);
  assert.equal(downloads[0].header.Authorization, `Bearer ${token}`);

  page.previewThumb(tap({ group: turn.id, id: 'm-1' }));
  assert.equal(previews.length, 1);
  assert.equal(previews[0].current, '/tmp/m-1.jpg');
  assert.deepEqual([...previews[0].urls].sort(), ['/tmp/m-1.jpg', '/tmp/m-2.jpg'], '同组图片可左右滑动核对');

  await page.logout();
  assert.deepEqual(page.data.materialThumbs, {}, '退出登录立即清空本页缩略图');
  const before = downloads.length;
  const { clearMaterialPreviewCache, downloadMaterialPreview } = require('../code/dist/services/materials');
  assert.equal(await downloadMaterialPreview('m-1', token), '/tmp/m-1.jpg');
  assert.equal(downloads.length, before + 1, '退出登录后模块级缩略图缓存同步清空');
  clearMaterialPreviewCache();
});

async function until(predicate) {
  for (let index = 0; index < 200; index += 1) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.fail('等待上传或缩略图完成超时');
}

// ---- 7.1-4 结构化待办与熟客价 ----

function todoDraft() {
  const draft = order();
  const customer = draft.customers[0];
  const base = { ...customer.items[0], brand: '', specification: '', priceSource: 'catalog',
    catalogStatus: 'active', priceHint: null };
  customer.items = [
    ...['开花肠', '虾丸', '鱼丸', '蟹棒'].map((product, index) => ({
      ...base, id: `line-u${index + 1}`, product, quantity: '2', unit: '箱', price: '10' })),
    { ...base, id: 'line-qty', product: '牛肉丸', quantity: '1', unit: '箱', price: '10' },
    { ...base, id: 'line-price-a', product: '鸭血', quantity: '2', unit: '盒', price: null },
    { ...base, id: 'line-price-b', product: '豆皮', quantity: '1', unit: '袋', price: null },
  ];
  return draft;
}

test('7.1-4 builds the settled pending queue and clears structural questions before prices', async t => {
  const draft = todoDraft();
  const { page, event, handle, setDraft, setTurns } = setup(t, draft);
  for (const item of draft.customers[0].items) if (item.id.startsWith('line-u')) Object.assign(item, { unit: '', price: null, priceSource: null });
  draft.customers[0].items.find(item => item.id === 'line-qty').quantity = '';
  const toasts = [];
  const puts = [];
  let current = draft;
  global.wx.showToast = spec => toasts.push(spec);
  const baseTurn = (revision, events) => ({ id: 'todo-turn', text: '老王开花肠两袋', materialIds: [],
    revision, status: 'completed', events });
  const questions = event('questions', { questions: [
    { customer: '老王', text: '开花肠是改成 2 袋，还是加上 2 袋？', options: ['改成 2 袋', '加上 2 袋'] },
    { customer: '老王', text: '开花肠：请补齐单位、有效数量（正整数）', options: [] },
  ] });
  const turn = baseTurn(draft.revision, [questions,
    event('end', { status: 'completed', text: '还有缺项', revision: draft.revision })]);
  setTurns([turn]);
  handle(request => {
    if (request.path === `/drafts/${draft.id}`) {
      puts.push(request.data);
      current = { ...current, revision: current.revision + 1, customers: request.data.customers };
      setDraft(current);
      request.ok({ draft: current });
      return true;
    }
    return false;
  });
  await page.onShow();
  await page.login();

  const q = page.data.draftSummary.queue;
  assert.equal(q.blockerCount, 6);
  assert.equal(q.priceCount, 6);
  assert.equal(q.blockerText, '1 组追问 · 5 样核对数量与单位');
  assert.equal(page.data.draftSummary.pendingTabCount, 6);
  assert.deepEqual(q.primary, { stage: 1, action: 'openPending', tab: 'pending', label: '开始核对（6 项）' });
  assert.equal(page.data.draftSummary.hasMeasure, true);
  assert.equal(page.data.draftSummary.hasMissingUnit, true);
  assert.equal(page.data.draftSummary.nextStageText, undefined);
  assert.deepEqual(page.data.draftSummary.pendingItems.map(item => item.lineId),
    ['line-u1', 'line-u2', 'line-u3', 'line-u4', 'line-qty']);
  assert.equal(page.data.turns[0].questions.length, 1, '纯字段缺项长文本由待办区承接，不再重复渲染');
  assert.deepEqual(page.data.turns[0].questions[0].options, ['改成 2 袋', '加上 2 袋']);
  assert.equal(page.data.pendingQuestions.length, 1);
  assert.equal(page.data.pendingQuestions[0].turnId, 'todo-turn');
  assert.equal(page.data.pendingQuestions[0].canAnswer, true);

  page.openOrderSheet(tap({ tab: 'pending' }));
  assert.equal(page.data.flow.task.kind, 'question');
  await page.batchSetMissingUnit(tap({ key: page.data.flow.key, unit: '袋', batch: 1 }));
  assert.equal(puts.length, 0, '不能跳过当前追问执行批量修改');
  setTurns([baseTurn(1, [event('end', { revision: 1, text: '原追问已答', status: 'completed' })])]);
  await page.reload();
  await page.batchSetMissingUnit(tap({ key: page.data.flow.key, unit: '袋', batch: 1 }));
  assert.equal(puts.length, 1);
  assert.ok(puts[0].requestId);
  assert.equal(puts[0].revision, draft.revision);
  assert.deepEqual(puts[0].customers[0].items.filter(item => item.id.startsWith('line-u'))
    .map(item => item.unit), ['袋', '袋', '袋', '袋'], '只补齐缺单位行');
  assert.equal(puts[0].customers[0].items.find(item => item.id === 'line-qty').unit, '箱');
  assert.equal(page.data.draftSummary.queue.blockerCount, 1);
  assert.equal(page.data.draftSummary.queue.primary.label, '开始核对（1 项）');
  assert.equal(page.data.draftSummary.hasMissingUnit, false);
  assert.equal(page.data.flow.task.lineId, 'line-qty');
  assert.ok(puts[0].customers[0].items.slice(0, 4).every(l => l.price === null && l.priceSource === null));

  page.openOrderSheet(tap({ tab: 'all' }));
  page.openLineEditor(tap({ line: 'line-qty' }));
  assert.equal(page.data.orderSheetOpen, true);
  assert.equal(page.data.orderSheetTab, 'all');
  assert.equal(page.data.editingLineId, 'line-qty');
  assert.equal(page.data.lineEdit.quantity, '');
  page.editLineField({ ...tap({ field: 'quantity' }), detail: { value: '3' } });
  await page.saveLineEdit();
  assert.equal(puts.length, 2);
  assert.equal(puts[1].customers[0].items.find(item => item.id === 'line-qty').quantity, '3');
  assert.equal(page.data.editingLineId, '');
  assert.equal(page.data.draftSummary.queue.blockerCount, 0);
  assert.equal(page.data.draftSummary.queue.priceCount, 6);
  assert.equal(page.data.draftSummary.pendingTabCount, 6);
  assert.deepEqual(page.data.draftSummary.queue.primary,
    { stage: 2, action: 'openPrices', tab: 'pending', label: '填单价（6 样）' });
  assert.equal(toasts.at(-1).title, '已保存这一行');
});

test('7.1-4 compares catalog and customer prices, dismisses the guide, and saves or restores regular prices', async t => {
  const draft = order();
  const customer = draft.customers[0];
  Object.assign(customer, { partyId: 'party-1' });
  Object.assign(customer.items[0], { id: 'line-dumpling', product: '水饺', quantity: '2', unit: '箱', price: '180',
    priceSource: 'customer_history', catalogStatus: 'active', catalogVariantId: 'v-dumpling', priceHint: null });
  customer.items.push({ ...customer.items[0], id: 'line-duck', product: '鸭血', quantity: '2', unit: '盒',
    price: '6', priceSource: 'catalog', catalogVariantId: 'v-duck' });
  const { page, event, handle, setDraft, setTurns } = setup(t, draft);
  const posts = [];
  const toasts = [];
  const store = {};
  let current = draft;
  let turn = { id: 'priced-turn', text: '老王两箱水饺', materialIds: [], revision: draft.revision,
    status: 'completed', events: [event('end', { status: 'completed', text: '已记上', revision: draft.revision })] };
  setTurns([turn]);
  global.wx.showToast = spec => toasts.push(spec);
  global.wx.getStorageSync = key => store[key];
  global.wx.setStorageSync = (key, value) => { store[key] = value; };
  const catalogPrices = () => [
    { draftCustomerId: customer.id, lineId: 'line-dumpling', variantId: 'v-dumpling', priceCents: 19000,
      unit: '箱', status: 'active' },
    { draftCustomerId: customer.id, lineId: 'line-duck', variantId: 'v-duck', priceCents: 600,
      unit: '盒', status: 'active' },
  ];
  handle(request => {
    if (request.path === '/agent/memory') {
      request.ok({ draftId: current.id, revision: current.revision, confirmed: false,
        customers: [{ id: 'party-1', name: '老王' }], mentions: [], prices: [], catalogChoices: [],
        catalogPrices: catalogPrices() });
      return true;
    }
    if (request.path === '/agent/customer-price') {
      posts.push(request.data);
      const source = request.data.rememberRegular ? 'customer_price'
        : request.data.forgetRegular ? 'catalog' : 'manual';
      const price = (request.data.unitPriceCents / 100).toFixed(2);
      current = { ...current, revision: current.revision + 1, customers: current.customers.map(entry => ({
        ...entry, items: entry.items.map(item => item.id === request.data.lineId
          ? { ...item, price, priceSource: source } : item) })) };
      setDraft(current);
      turn = { ...turn, revision: current.revision,
        events: [event('end', { status: 'completed', text: '已记上', revision: current.revision })] };
      setTurns([turn]);
      request.ok({ revision: current.revision, remembered: request.data.rememberRegular, priceUpdates: [] });
      return true;
    }
    return false;
  });
  await page.onShow();
  await page.login();

  const lines = page.data.draftSummary.customers[0].lines;
  assert.equal(lines[0].catalogPriceCents, 19000);
  assert.equal(lines[0].catalogPriceLabel, '原价 ¥190.00');
  assert.equal(lines[0].showStrikeOriginal, true, '熟客价与原价不同时展示划线原价');
  assert.equal(lines[0].priceTagClass, 'price-tag-history');
  assert.equal(lines[1].showStrikeOriginal, false);
  assert.equal(lines[1].priceSourceLabel, '原价');
  assert.equal(lines[1].priceTagClass, 'price-tag-catalog');
  assert.equal(page.data.showPriceGuide, true);

  page.dismissPriceGuide();
  assert.equal(page.data.showPriceGuide, false);
  assert.equal(store['dispatch-ux-71-price-guide-dismissed'], true, '轻引导关闭后持久化');

  page.openOrderSheet(tap({ tab: 'all' }));
  page.openPriceEditSheet(tap({ line: 'line-dumpling', customer: customer.id }));
  assert.equal(page.data.priceEditSheet.partyId, 'party-1');
  assert.equal(page.data.priceEditSheet.catalogPriceCents, 19000);
  assert.equal(page.data.priceEditSheet.remember, true, '7.4-3 已关联熟客改单价默认勾选记住熟客价');
  page.togglePriceModalRemember();
  assert.equal(page.data.priceEditSheet.remember, false, '允许手动取消仅本单特价');
  page.togglePriceModalRemember();
  assert.equal(page.data.priceEditSheet.remember, true);
  page.editPriceModalInput({ detail: { value: '175' } });
  await page.savePriceEditSheet();
  assert.equal(posts.length, 1);
  assert.equal(posts[0].unitPriceCents, 17500);
  assert.equal(posts[0].rememberRegular, true);
  assert.equal(posts[0].forgetRegular, false);
  assert.equal(posts[0].draftCustomerId, customer.id);
  assert.equal(posts[0].lineId, 'line-dumpling');
  assert.ok(posts[0].requestId);
  assert.equal(page.data.priceEditSheet, null);
  assert.equal(toasts.at(-1).title, '已保存并记住客户价格');

  page.openPriceEditSheet(tap({ line: 'line-dumpling' }));
  assert.equal(page.data.priceEditSheet.remember, true, '已是熟客价时允许取消勾选');
  page.restoreCatalogPriceInSheet();
  assert.equal(page.data.priceEditSheet.price, '190.00');
  assert.equal(page.data.priceEditSheet.remember, false);
  assert.equal(page.data.priceEditSheet.forgetRegular, true);
  await page.savePriceEditSheet();
  assert.equal(posts.length, 2);
  assert.equal(posts[1].unitPriceCents, 19000);
  assert.equal(posts[1].rememberRegular, false);
  assert.equal(posts[1].forgetRegular, true);
  assert.equal(toasts.at(-1).title, '已恢复库内原价');
});

test('7.1-fix-4B keeps the cautious note for a customer without a store name', async t => {
  const draft = order();
  const customer = draft.customers[0];
  Object.assign(customer, { customer: '未命名客户' });
  Object.assign(customer.items[0], { id: 'line-loose', price: '180', priceSource: 'customer_history' });
  const { page } = setup(t, draft);
  await page.onShow();
  await page.login();
  page.openPriceEditSheet(tap({ line: 'line-loose', customer: customer.id }));
  assert.equal(page.data.priceEditSheet.partyId, null);
  assert.equal(page.data.priceEditSheet.customerName, '未命名客户');
  assert.equal(page.data.priceEditSheet.remember, false);
  page.togglePriceModalCreateAndRemember();
  assert.equal(page.data.priceEditSheet.createAndRemember, false, '没有店名时不允许建档');
  const wxml = fs.readFileSync(require.resolve('../code/dist/pages/agent/index.wxml'), 'utf8');
  assert.ok(wxml.includes('先填上客户店名后，即可建档并记住客户价格'));
});

test('7.1 P0 locks the price sheet to the revision it was opened on', async t => {
  const draft = order();
  draft.revision = 2;
  const customer = draft.customers[0];
  const lineId = customer.items[0].id;
  const { page, handle, setDraft } = setup(t, draft);
  const posts = [];
  handle(request => {
    if (request.path === '/agent/customer-price') {
      posts.push(request.data);
      request.ok({ error: 'draft_changed', message: '草稿已更新，请核对最新版本后再保存' }, 409);
      return true;
    }
    return false;
  });
  await page.onShow();
  await page.login();
  page.openPriceEditSheet(tap({ line: lineId, customer: customer.id }));
  assert.equal(page.data.priceEditSheet.openedRevision, 2);
  page.editPriceModalInput({ detail: { value: '175' } });

  setDraft({ ...structuredClone(draft), revision: 3 });
  await page.reload();
  assert.equal(page.draft.revision, 3, '页面已刷新到其他设备写入的新版本');
  await page.savePriceEditSheet();
  assert.equal(posts.length, 1);
  assert.equal(posts[0].revision, 2, '保存必须仍用打开弹窗时的版本，由服务端 409 拦住覆盖');
  assert.match(page.data.priceEditSheet.error, /草稿已更新/);
});

test('7.1-4 keeps the cold-chain v2.0 baseline and removes the old long todo text wall', () => {
  const read = file => fs.readFileSync(require.resolve(`../code/dist/${file}`), 'utf8');
  const agentWxml = read('pages/agent/index.wxml');
  const agentWxss = read('pages/agent/index.wxss');
  const emoji = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{26FF}\u{FE0F}]/u;
  assert.equal(agentWxml.includes('size="mini"'), false);
  assert.equal(agentWxml.includes('cover-view'), false);
  assert.equal(emoji.test(agentWxml) || emoji.test(agentWxss), false);
  const wxssNoComments = agentWxss.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.equal(/\*/.test(wxssNoComments), false, 'WXSS 不得使用通配符 *');
  for (const token of ['draftSummary.currentItem', 'batchSetMissingUnit', 'openLineEditor', 'openPriceEditSheet',
    'price-tag-manual', '点任意单价可改价并记入客户档案，下次自动带出', '货品库挂牌原价',
    '记住为「{{priceEditSheetRender.customerName}}」的客户价格', '保存单价', '保存这一行',
    'aria-label="语音输入"', 'aria-label="发送"']) {
    assert.ok(agentWxml.includes(token), `缺少 7.1-4 结构 ${token}`);
  }
  for (const token of ['.battle-report', '.report-heading', '.price-guide', '.line-edit', '.price-edit-panel', '.price-edit-input']) {
    assert.ok(agentWxss.includes(token), `缺少 7.1-4 样式 ${token}`);
  }
  for (const banned of ['手动填表', '手动改单', '库内价']) {
    assert.equal(agentWxml.includes(banned), false, `助手页不得再出现 ${banned}`);
  }
});

// ---- 7.1-5 填价抽屉同屏语音 + 一键清空与左滑删除 ----

const settle = async (times = 8) => { for (let index = 0; index < times; index++) await new Promise(resolve => setImmediate(resolve)); };

test('7.1-5 parses a single spoken price and multi-row prices without cross-filling', () => {
  const { parseSingleSpokenPrice, parseBatchSpokenPrices } = require('../code/dist/pages/order-view');
  assert.equal(parseSingleSpokenPrice('一百八十五'), '185');
  assert.equal(parseSingleSpokenPrice('九块八'), '9.8');
  assert.equal(parseSingleSpokenPrice('12.50元'), '12.5');
  assert.equal(parseSingleSpokenPrice('两箱，每箱 120 元'), '120', '前面两箱是数量，不是单价');
  assert.equal(parseSingleSpokenPrice('两箱'), null, '只有数量时不得当成单价');
  assert.equal(parseSingleSpokenPrice('每箱一百二'), '120');
  assert.equal(parseSingleSpokenPrice('没听清'), null);
  assert.equal(parseSingleSpokenPrice('零元'), null);

  const rows = [{ lineId: 'l-meat', productName: '撒尿牛丸' }, { lineId: 'l-tofu', productName: '鱼豆腐' }];
  assert.deepEqual(parseBatchSpokenPrices('撒尿牛丸185，鱼豆腐九块八', rows),
    [{ lineId: 'l-meat', price: '185' }, { lineId: 'l-tofu', price: '9.8' }]);
  assert.deepEqual(parseBatchSpokenPrices('虾丸一百八、脆皮肠12块5', [
    { lineId: 'l-shrimp', productName: '虾丸' }, { lineId: 'l-sausage', productName: '脆皮肠' },
  ]), [{ lineId: 'l-shrimp', price: '180' }, { lineId: 'l-sausage', price: '12.5' }]);
  assert.deepEqual(parseBatchSpokenPrices('九块八', [{ lineId: 'l-only', productName: '虾丸' }]),
    [{ lineId: 'l-only', price: '9.8' }], '仅剩一行时直接报数字也归入该行');
  assert.deepEqual(parseBatchSpokenPrices('撒尿牛丸185', rows), [{ lineId: 'l-meat', price: '185' }],
    '只提到一行时不得张冠李戴');
  assert.deepEqual(parseBatchSpokenPrices('虾丸粒一百八', [
    { lineId: 'l-small', productName: '虾丸' }, { lineId: 'l-big', productName: '虾丸粒' },
  ]), [{ lineId: 'l-big', price: '180' }], '品名互相覆盖时只填更长的唯一命中行');
  assert.deepEqual(parseBatchSpokenPrices('水饺暂时没定，王店的虾丸 180 元', [
    { lineId: 'l-dumpling', productName: '水饺' },
    { lineId: 'l-a-shrimp', productName: '虾丸' },
    { lineId: 'l-b-shrimp', productName: '虾丸' },
  ]), [], '被重名歧义剔除的虾丸也必须截断水饺的取价区间');
  assert.deepEqual(parseBatchSpokenPrices('水饺还没定，鸡块 180 元，鱼豆腐 80 元', [
    { lineId: 'l-dumpling', productName: '水饺' },
    { lineId: 'l-tofu', productName: '鱼豆腐' },
  ]), [{ lineId: 'l-tofu', price: '80' }], '水饺不得跨分句抢走鸡块的 180 元');
  assert.deepEqual(parseBatchSpokenPrices('水饺还没定，每箱 180 元，鱼豆腐 80 元', [
    { lineId: 'l-dumpling', productName: '水饺' },
    { lineId: 'l-tofu', productName: '鱼豆腐' },
  ]), [{ lineId: 'l-dumpling', price: '180' }, { lineId: 'l-tofu', price: '80' }],
  '下一分句以价格引导词开头时才允许续读');
  assert.deepEqual(parseBatchSpokenPrices('今天天气不错', rows), []);
});

test('7.1-5 drawer voice fills local inputs only and still waits for save', async t => {
  const draft = order();
  const customer = draft.customers[0];
  const base = customer.items[0];
  customer.items[0] = { ...base, product: '撒尿牛丸', quantity: '2', unit: '袋', price: null };
  customer.items.push({ ...base, id: 'line-tofu', product: '鱼豆腐', quantity: '3', unit: '袋', price: null });
  const { page, requests, handle, setDraft } = setup(t, draft);
  const toasts = [];
  global.wx.showToast = spec => toasts.push(spec);
  const callbacks = {};
  Object.assign(global.wx, {
    authorize({ success }) { success(); },
    getRecorderManager: () => ({
      onStart(callback) { callbacks.start = callback; }, onStop(callback) { callbacks.stop = callback; },
      onError() {}, onInterruptionBegin() {}, start() { callbacks.start(); },
      stop() { callbacks.stop({ tempFilePath: 'prices.pcm', duration: 1200 }); },
    }),
    getFileSystemManager: () => ({ readFile: ({ success }) => success({ data: new ArrayBuffer(32000) }) }),
    arrayBufferToBase64: bytes => Buffer.from(bytes).toString('base64'),
  });
  let speech = ['九块八'];
  let current = draft;
  const puts = [];
  handle(request => {
    if (request.path === '/agent/transcription') {
      request.ok({ draftId: current.id, revision: current.revision, text: speech.shift() ?? '' });
      return true;
    }
    if (request.path === `/drafts/${draft.id}` && request.method === 'PUT') {
      puts.push(request.data);
      current = { ...current, revision: current.revision + 1, customers: request.data.customers };
      setDraft(current);
      request.ok({ draft: current });
      return true;
    }
    return false;
  });
  await page.onShow();
  await page.login();

  const wxml = fs.readFileSync(require.resolve('../code/dist/pages/agent/index.wxml'), 'utf8');
  assert.equal(wxml.includes('也可关掉窗口'), false, '旧关窗提示已移除');
  assert.ok(wxml.includes('语音连报'));

  page.openPriceDrawer(tap({}));
  const lineIds = page.data.priceDrawerRows.map(row => row.lineId);
  assert.deepEqual(lineIds, [draft.customers[0].items[0].id, 'line-tofu']);

  // 行内单麦：只回填本行输入框，不发 PUT
  page.toggleRowVoicePrice(tap({ line: lineIds[0] }));
  assert.equal(page.data.drawerVoiceTarget, 'row');
  assert.equal(page.data.drawerVoiceLineId, lineIds[0]);
  assert.equal(page.data.drawerVoicePhase, '录音中');
  page.toggleRowVoicePrice(tap({ line: lineIds[0] }));
  await settle();
  assert.equal(page.data.priceDrawerRows[0].price, '9.8');
  assert.equal(page.data.priceDrawerRows[1].price, '', '另一行保持不动');
  assert.equal(page.data.priceFlash[lineIds[0]], true, '命中行绿色闪烁高亮');
  assert.equal(page.data.priceDrawerDirty, true);
  assert.equal(page.data.drawerVoicePhase, '');
  assert.equal(puts.length, 0, '语音只回填本地输入框，绝不静默提交');
  assert.equal(requests.some(request => request.method === 'PUT' && request.path.startsWith('/drafts/')), false);
  assert.equal(toasts.at(-1).title, '已填入这一行，核对后点「保存价格」');

  // 底部连报：一次填多行，仍需点保存才提交
  speech = ['撒尿牛丸185，鱼豆腐九块八'];
  page.toggleBatchVoicePrice();
  assert.equal(page.data.drawerVoiceTarget, 'batch');
  page.toggleBatchVoicePrice();
  await settle();
  assert.equal(page.data.priceDrawerRows[0].price, '185');
  assert.equal(page.data.priceDrawerRows[1].price, '9.8');
  assert.equal(page.data.priceFlash[lineIds[0]], true);
  assert.equal(page.data.priceFlash[lineIds[1]], true);
  assert.equal(page.data.priceDrawerDirty, true);
  assert.equal(puts.length, 0, '连报后仍未提交');
  assert.equal(toasts.at(-1).title, '已填入 2 样单价，核对后点「保存价格」');
  // 未听清时提示原文并鼓励重说数字
  speech = ['今天天气不错'];
  page.toggleBatchVoicePrice();
  page.toggleBatchVoicePrice();
  await settle();
  assert.match(toasts.at(-1).title, /今天天气不错/);


  await page.savePriceDrawer();
  assert.equal(puts.length, 1, '只有点保存价格才写草稿');
  const saved = puts[0].customers[0].items;
  assert.deepEqual(saved.map(item => item.price), ['185', '9.8']);
  assert.equal(page.data.priceFlash[lineIds[0]], undefined, '保存后清掉高亮状态');


  page.onHide();
  assert.equal(page.data.drawerVoiceTarget, '');
  assert.equal(page.data.drawerVoicePhase, '');
  assert.deepEqual(page.data.priceFlash, {});
});

test('7.1 P0 ignores a stale drawer voice run after cancel and restart', async t => {
  const draft = order();
  const customer = draft.customers[0];
  const base = customer.items[0];
  customer.items[0] = { ...base, product: '水饺', quantity: '2', unit: '袋', price: null };
  customer.items.push({ ...base, id: 'line-tofu', product: '鱼豆腐', quantity: '3', unit: '袋', price: null });
  const { page, handle } = setup(t, draft);
  global.wx.showToast = () => {};
  const callbacks = {};
  Object.assign(global.wx, {
    authorize({ success }) { success(); },
    getRecorderManager: () => ({
      onStart(callback) { callbacks.start = callback; }, onStop(callback) { callbacks.stop = callback; },
      onError() {}, onInterruptionBegin() {}, start() { callbacks.start(); },
      stop() { callbacks.stop({ tempFilePath: 'voice.pcm', duration: 1200 }); },
    }),
    getFileSystemManager: () => ({ readFile: ({ success }) => success({ data: new ArrayBuffer(32000) }) }),
    arrayBufferToBase64: bytes => Buffer.from(bytes).toString('base64'),
  });
  const transcriptions = [];
  handle(request => {
    if (request.path === '/agent/transcription') {
      transcriptions.push(request);
      return true;
    }
    return false;
  });
  await page.onShow();
  await page.login();
  page.openPriceDrawer(tap({}));
  const lineIds = page.data.priceDrawerRows.map(row => row.lineId);
  page.toggleRowVoicePrice(tap({ line: lineIds[0] }));
  page.toggleRowVoicePrice(tap({ line: lineIds[0] }));
  await settle();
  assert.equal(transcriptions.length, 1, '水饺录音已发出转写并挂起');

  page.onHide();
  await page.onShow();
  page.openPriceDrawer(tap({}));
  const rows = page.data.priceDrawerRows.map(row => row.lineId);
  assert.deepEqual(rows, [lineIds[0], 'line-tofu']);
  page.toggleRowVoicePrice(tap({ line: 'line-tofu' }));
  assert.equal(page.data.drawerVoiceTarget, 'row');
  assert.equal(page.data.drawerVoiceLineId, 'line-tofu');
  assert.equal(page.data.drawerVoicePhase, '录音中');

  transcriptions[0].ok({ draftId: draft.id, revision: draft.revision, text: '九块八' });
  await settle();
  assert.equal(page.data.priceDrawerRows.find(row => row.lineId === lineIds[0]).price, '',
    '取消前的水饺转写绝不回填旧行');
  assert.equal(page.data.priceDrawerRows.find(row => row.lineId === 'line-tofu').price, '',
    '旧回调也不得给新行填价');
  assert.equal(page.data.drawerVoiceTarget, 'row', '旧 finally 不得清空新的录音状态');
  assert.equal(page.data.drawerVoiceLineId, 'line-tofu');
  assert.equal(page.data.drawerVoicePhase, '录音中');
  page.resetDrawerVoice();
});

test('7.1-5 clears the whole draft after a four-character confirmation', async t => {
  const draft = order();
  draft.customers[0].items.push({ ...draft.customers[0].items[0], id: 'line-tofu', product: '鱼豆腐',
    quantity: '3', unit: '袋', price: '9.8' });
  const fresh = { id: 'draft-fresh', revision: 0, customers: [{ id: 'draft-empty',
    customer: '', items: [{ id: 'draft-empty-line', product: '', brand: '', specification: '', unit: '箱',
      quantity: '', price: '' }] }] };
  const { page, requests, handle, setDraft, setTurns } = setup(t, draft);
  const toasts = [];
  const modals = [];
  global.wx.showToast = spec => toasts.push(spec);
  global.wx.showModal = spec => modals.push(spec);
  const clears = [];
  handle(request => {
    if (request.path === `/drafts/${draft.id}/clear`) {
      clears.push(request.data);
      setDraft(fresh);
      setTurns([]);
      request.ok({ draft: fresh });
      return true;
    }
    return false;
  });
  await page.onShow();
  await page.login();
  page.openOrderSheet(tap({ tab: 'all' }));
  assert.equal(page.data.draftSummary.hasLines, true);

  page.confirmClearDraft();
  const modal = modals.at(-1);
  assert.ok(modal, '清除本趟必须先弹二次确认');
  assert.equal(modal.title, '清除本趟全部记录');
  assert.equal(modal.content, '将清除当前 1 家门店共 2 样货品及全部对话记录，回到空白录单页，确定清除吗？');
  assert.equal(modal.confirmText, '确认清除');
  assert.ok(modal.confirmText.length <= 4, 'confirmText 严格 ≤ 4 字');
  assert.equal(clears.length, 0, '未确认前不得清空');

  modal.success({ confirm: true });
  await settle();
  assert.equal(clears.length, 1);
  assert.equal(clears[0].revision, draft.revision);
  assert.ok(clears[0].requestId, '清空请求同样带幂等号');
  assert.equal(requests.filter(request => request.path === `/drafts/${draft.id}/clear`).length, 1);
  assert.equal(page.data.orderSheetOpen, false, '清空后回到助手页重新传图录单');
  assert.equal(page.draft.id, 'draft-fresh', '清空后换发全新 draft_id');
  assert.deepEqual(page.data.turns, [], '清空后对话回到默认欢迎态');
  assert.equal(page.data.draftSummary.hasLines, false);
  assert.equal(page.data.priceDrawerDirty, false);
  assert.equal(page.data.swipedLineId, '');
  assert.equal(page.data.undoDeleteBar, null);
  assert.equal(toasts.at(-1).title, '已清除本趟记录');
});

test('7.1-5 swipes a line open, deletes without a modal and restores it within three seconds', async t => {
  const draft = order();
  const { page, requests, handle, setDraft } = setup(t, draft);
  const toasts = [];
  let modals = 0;
  global.wx.showToast = spec => toasts.push(spec);
  global.wx.showModal = () => { modals += 1; };
  let current = draft;
  const puts = [];
  handle(request => {
    if (request.path === `/drafts/${draft.id}` && request.method === 'PUT') {
      puts.push(request.data);
      current = { ...current, revision: current.revision + 1, customers: request.data.customers };
      setDraft(current);
      request.ok({ draft: current });
      return true;
    }
    return false;
  });
  await page.onShow();
  await page.login();
  page.openOrderSheet(tap({ tab: 'all' }));
  const lineId = draft.customers[0].items[0].id;
  const customerId = draft.customers[0].id;
  const touchAt = clientX => ({ currentTarget: { dataset: { line: lineId } }, touches: [{ clientX, clientY: 40 }] });

  page.onLineTouchStart(touchAt(120));
  page.onLineTouchMove(touchAt(60));
  page.onLineTouchEnd(touchAt(60));
  assert.equal(page.data.swipedLineId, lineId, '向左滑 60px 展开删除');
  page.onLineTouchStart(touchAt(60));
  page.onLineTouchMove(touchAt(120));
  page.onLineTouchEnd(touchAt(120));
  assert.equal(page.data.swipedLineId, '', '向右滑 60px 收起删除');

  page.onLineTouchStart(touchAt(120));
  page.onLineTouchMove(touchAt(60));
  page.onLineTouchEnd(touchAt(60));
  assert.equal(page.data.swipedLineId, lineId);
  await page.deleteDraftLine(tap({ customer: customerId, line: lineId }));
  assert.equal(modals, 0, '点删除不弹二次确认');
  assert.equal(puts.length, 1);
  assert.equal(puts[0].revision, draft.revision);
  assert.equal(page.data.swipedLineId, '');
  assert.ok(page.data.undoDeleteBar);
  assert.match(page.data.undoDeleteBar.text, /水饺/);
  assert.equal(puts[0].customers.length, 1, '删空后补回 1 个空客户占位');
  assert.equal(puts[0].customers[0].items.length, 1);
  assert.equal(puts[0].customers[0].items[0].product, '');
  assert.equal(page.data.draftSummary.hasLines, false);

  await page.undoDeleteLine();
  assert.equal(puts.length, 2, '撤销同样走 PUT 草稿');
  assert.equal(puts[1].revision, puts[0].revision + 1);
  assert.equal(page.data.undoDeleteBar, null);
  assert.equal(puts[1].customers[0].customer, '老王');
  assert.equal(puts[1].customers[0].items[0].id, lineId);
  assert.equal(puts[1].customers[0].items[0].product, '水饺');
  assert.equal(page.data.draftSummary.hasLines, true);
  assert.equal(toasts.at(-1).title, '已撤销删除');
});

test('7.1-5 keeps the cold-chain v2.0 baseline for drawer voice and swipe delete', () => {
  const read = file => fs.readFileSync(require.resolve(`../code/dist/${file}`), 'utf8');
  const agentWxml = read('pages/agent/index.wxml');
  const agentWxss = read('pages/agent/index.wxss');
  const emoji = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{26FF}\u{FE0F}]/u;
  assert.equal(agentWxml.includes('也可关掉窗口'), false);
  assert.equal(agentWxml.includes('size="mini"'), false);
  assert.equal(agentWxml.includes('cover-view'), false);
  assert.equal(emoji.test(agentWxml) || emoji.test(agentWxss), false);
  const wxssNoComments = agentWxss.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.equal(/\*/.test(wxssNoComments), false, 'WXSS 不得使用通配符 *');
  for (const token of ['confirmClearDraft', 'deleteDraftLine', 'undoDeleteLine', 'toggleRowVoicePrice',
    'toggleBatchVoicePrice', 'onLineTouchStart', 'onLineTouchMove', 'onLineTouchEnd', 'swipedLineId',
    '语音连报', 'drawerVoicePhase', '正在填价', '保存并下一条',
    '撤销', 'aria-label="语音输入"', 'aria-label="发送"']) {
    assert.ok(agentWxml.includes(token), `缺少 7.1-5 结构 ${token}`);
  }
  for (const token of ['.sheet-clear-btn', '.drawer-mic-btn', '.batch-voice-bar', '.swipe-row',
    '.swipe-delete', '.undo-delete-bar']) {
    assert.ok(agentWxss.includes(token), `缺少 7.1-5 样式 ${token}`);
  }
});

// ---- 7.1 终审 P0/P1 回归 ----

test('7.1 P0 saves only the fields changed inside the price drawer after another line was repriced', async t => {
  const draft = order();
  const customer = draft.customers[0];
  const base = { ...customer.items[0], brand: '', specification: '', priceSource: null, catalogStatus: null, priceHint: null };
  customer.items[0] = { ...base, id: 'line-a', product: '水饺', quantity: '2', unit: '箱', price: null };
  customer.items.push({ ...base, id: 'line-b', product: '虾丸', quantity: '1', unit: '箱', price: null });
  const { page, handle, setDraft } = setup(t, draft);
  global.wx.showToast = () => {};
  const working = structuredClone(draft);
  working.customers[0].items[1].unit = '袋';
  setDraft(working);
  let current = working;
  const puts = [];
  handle(request => {
    if (request.path === `/drafts/${draft.id}` && request.method === 'PUT') {
      puts.push(request.data);
      current = { ...current, revision: current.revision + 1,
        customers: request.data.customers.map(entry => ({ ...entry, items: entry.items.map(item =>
          item.id === 'line-b' ? { ...item, unit: '箱', price: '130.00', priceSource: 'catalog',
            catalogVariantId: 'variant-shrimp' } : item) })) };
      setDraft(current);
      request.ok({ draft: current });
      return true;
    }
    return false;
  });
  await page.onShow();
  await page.login();
  page.openPriceDrawer(tap({}));
  page.editPriceDrawerPrice({ currentTarget: { dataset: { line: 'line-a' } }, detail: { value: '88' } });
  assert.equal(page.data.priceDrawerDirty, true);
  assert.deepEqual(page.data.priceDrawerRows.map(row => [row.lineId, row.price]),
    [['line-a', '88'], ['line-b', '']]);

  page.openOrderSheet(tap({ tab: 'all' }));
  page.setData({ editingLineId: 'line-b', lineEdit: { quantity: '1', unit: '箱' } });
  await page.saveLineEdit();
  assert.equal(puts.length, 1);
  assert.deepEqual(page.data.priceDrawerRows.map(row => [row.lineId, row.price, row.inputUnit]),
    [['line-a', '88', '箱']], '已补齐定价且抽屉没改过的虾丸自然移出待填价列表，水饺手输价保留');
  assert.equal(page.data.priceDrawerDirty, true);

  page.openOrderSheet(tap({ tab: 'pending' }));
  await page.savePriceDrawer();
  assert.equal(puts.length, 2, '保存价格只提交一次');
  const savedItems = puts[1].customers[0].items;
  assert.equal(savedItems.find(item => item.id === 'line-a').price, '88');
  assert.deepEqual([savedItems.find(item => item.id === 'line-b').unit,
    savedItems.find(item => item.id === 'line-b').price], ['箱', '130.00'],
  '未在抽屉改过的虾丸必须保留全部明细里刚保存的单位和单价');
  assert.equal(page.data.priceDrawerDirty, false);
});

test('7.1 P0 keeps the undo snapshot after a failed restore and reprices auto-priced lines', async t => {
  const draft = order();
  const customer = draft.customers[0];
  const line = { ...customer.items[0], id: 'line-auto', product: '虾丸', price: '99.00',
    priceSource: 'customer_price', catalogProductId: 'product-1', catalogVariantId: 'variant-1',
    catalogStatus: 'active' };
  customer.items[0] = line;
  Object.assign(customer, { customer: '', sourceMaterialIds: ['source-first', 'source-second'] });
  const { page, handle, setDraft } = setup(t, order());
  setDraft(draft);
  const toasts = [];
  global.wx.showToast = spec => toasts.push(spec);
  let current = draft;
  let failRestore = true;
  const puts = [];
  handle(request => {
    if (request.path === `/drafts/${draft.id}` && request.method === 'PUT') {
      puts.push(request.data);
      if (request.data.repriceLineIds && failRestore) {
        failRestore = false;
        request.ok({ error: 'server_error', message: '服务暂时不可用' }, 500);
        return true;
      }
      current = { ...current, revision: current.revision + 1, customers: request.data.customers };
      setDraft(current);
      request.ok({ draft: current });
      return true;
    }
    return false;
  });
  await page.onShow();
  await page.login();
  page.openOrderSheet(tap({ tab: 'all' }));
  await page.deleteDraftLine(tap({ customer: customer.id, line: line.id }));
  assert.ok(page.data.undoDeleteBar);
  assert.equal(page.deletedLine.line.id, line.id);

  await page.undoDeleteLine();
  assert.ok(page.data.undoDeleteBar, '撤销请求失败后撤销条必须保留');
  assert.equal(page.deletedLine.line.id, line.id, '失败后快照仍可重试');
  assert.equal(puts.at(-1).customers[0].items[0].price, null, '自动配价行撤销时单价交给服务端重查');
  assert.deepEqual(puts.at(-1).repriceLineIds, [line.id]);
  assert.deepEqual(puts.at(-1).repriceVariants, { [line.id]: 'variant-1' },
    '手选规格随撤销一起交服务端核验恢复');
  assert.deepEqual(puts.at(-1).customers[0].sourceMaterialIds, customer.sourceMaterialIds);

  await page.undoDeleteLine();
  assert.equal(puts.length, 3, '允许在倒计时内重试撤销');
  assert.equal(page.data.undoDeleteBar, null);
  assert.equal(page.deletedLine, null);
  assert.equal(toasts.at(-1).title, '已撤销删除');
  assert.deepEqual(page.data.draftSummary.unnamedCustomers[0].materialIds, customer.sourceMaterialIds);
});

test('7.1 P0 keeps the undo entry when the refresh after a successful delete fails', async t => {
  const draft = order();
  const customer = draft.customers[0];
  const lineId = customer.items[0].id;
  const { page, handle, setDraft } = setup(t, draft);
  global.wx.showToast = () => {};
  let current = draft;
  let failConversation = false;
  const puts = [];
  handle(request => {
    if (request.path === '/agent/conversation' && failConversation) {
      request.fail();
      return true;
    }
    if (request.path === `/drafts/${draft.id}` && request.method === 'PUT') {
      puts.push(request.data);
      current = { ...current, revision: current.revision + 1, customers: request.data.customers };
      setDraft(current);
      request.ok({ draft: current });
      return true;
    }
    return false;
  });
  await page.onShow();
  await page.login();
  failConversation = true;
  page.openOrderSheet(tap({ tab: 'all' }));
  await page.deleteDraftLine(tap({ customer: customer.id, line: lineId }));
  assert.equal(puts.length, 1);
  assert.ok(page.data.undoDeleteBar, 'PUT 成功但刷新失败仍保留撤销条');
  assert.ok(page.deletedLine, '已删除快照不得被刷新失败清掉');
  assert.equal(page.deletedLine.line.id, lineId);
  assert.equal(page.draft.revision, puts[0].revision + 1, '本地草稿已吃下 PUT 返回的新版本');
  assert.match(page.data.error, /刷新失败|重试/);

  failConversation = false;
  await page.undoDeleteLine();
  assert.equal(puts.length, 2, '紧接着点撤销可直接用新版本提交');
  assert.equal(puts[1].revision, puts[0].revision + 1);
  assert.equal(page.data.undoDeleteBar, null);
  assert.equal(page.draft?.customers[0].items.some(item => item.id === lineId), true);
});

test('7.1 P0 keeps parallel staged material manifests when copies finish out of order', async () => {
  const materials = require('../code/dist/services/materials');
  const manifest = [];
  const draftId = '1bc26b68-32b6-48d5-b4fc-e82bed6aaea8';
  global.wx = {
    env: { USER_DATA_PATH: '/tmp/miniprogram-user-data' },
    getStorageSync: () => manifest.slice(),
    setStorageSync: (key, value) => { manifest.splice(0, manifest.length, ...value); },
    getFileSystemManager: () => ({
      copyFile: ({ srcPath, success }) => { setTimeout(success, srcPath.endsWith('#slow') ? 20 : 1); },
      unlink: () => {},
    }),
  };
  const source = (name, requestId) => ({ requestId, draftId, revision: 1, name, size: 10, digest: 'a'.repeat(64) });
  await Promise.all([
    materials.stageMaterial(source('慢图.png', 'order-1-1-slow'), '/tmp/#slow'),
    materials.stageMaterial(source('快图.png', 'order-2-2-fast'), '/tmp/#fast'),
  ]);
  assert.deepEqual(manifest.map(entry => entry.name).sort(), ['快图.png', '慢图.png'],
    '后完成的复制不得用旧清单覆盖先完成的记录');
});

test('7.1 P1 rejects a late thumbnail download after the preview cache is cleared', async () => {
  const materials = require('../code/dist/services/materials');
  materials.clearMaterialPreviewCache();
  const calls = [];
  global.wx = { downloadFile: request => calls.push(request) };
  const late = materials.downloadMaterialPreview('late-thumb', token);
  assert.equal(calls.length, 1);
  materials.clearMaterialPreviewCache();
  calls[0].success({ statusCode: 200, tempFilePath: '/tmp/late.jpg' });
  await assert.rejects(late, /已取消/);
  const fresh = materials.downloadMaterialPreview('late-thumb', token);
  assert.equal(calls.length, 2, '过期回写后下一次仍重新下载，不读取脏缓存');
  calls[1].success({ statusCode: 200, tempFilePath: '/tmp/fresh.jpg' });
  assert.equal(await fresh, '/tmp/fresh.jpg');
  materials.clearMaterialPreviewCache();
});

test('7.1 P1 stops background thumbnail downloads when the agent page is hidden', async t => {
  const draft = order();
  const { page, setTurns } = setup(t, draft);
  const downloads = [];
  global.wx.downloadFile = request => downloads.push(request);
  setTurns([{ id: 'turn-thumbs', text: '', materialIds: ['thumb-1', 'thumb-2'], revision: draft.revision,
    status: 'completed', events: [{ seq: 1, kind: 'end',
      payload: { status: 'completed', text: '', revision: draft.revision } }] }]);
  await page.onShow();
  await page.login();
  assert.equal(downloads.length, 1, '缩略图按批次逐个下载');
  page.onHide();
  downloads[0].success({ statusCode: 200, tempFilePath: '/tmp/thumb-1.jpg' });
  await settle();
  assert.equal(downloads.length, 1, '切离页面后不得继续启动下一张下载');
});

// ---- 7.1-fix-2 首页文字墙、待填价速填条与写死欢迎语 ----

test('7.1-fix-2 hides stale field prompts, collapses history questions and clamps long asks', async t => {
  const draft = order();
  const { page, event, setTurns } = setup(t, draft);
  const staleField = { customer: '老王', text: '请补齐单位、有效数量（正整数）', options: [] };
  const staleStore = { customer: '老王', text: '请选择已有客户或明确新建', options: [] };
  const staleOption = { customer: '老王', text: '这一行要改成几箱？', options: ['改成 2 箱', '加上 2 箱'] };
  const longAsk = { customer: '老王',
    text: '草稿里已有同名货品，但这次说的规格和上次不同，请说明这次要按哪一款记，避免把两种规格混在同一行导致出单金额算错；如果只是改数量，也请直接说明改成几箱。',
    options: [] };
  const oldTurn = { id: 'turn-old', text: '老王两箱水饺', materialIds: [], revision: draft.revision,
    status: 'completed', events: [event('questions', { questions: [staleField, staleStore] }),
      event('end', { status: 'completed', text: '还有缺项', revision: draft.revision })] };
  const latestTurn = { id: 'turn-latest', text: '老王两箱水饺', materialIds: [], revision: draft.revision,
    status: 'completed', events: [event('questions', { questions: [staleField, staleStore, staleOption, longAsk] }),
      event('end', { status: 'completed', text: '还有缺项', revision: draft.revision + 5 })] };
  setTurns([oldTurn, latestTurn]);
  await page.onShow();
  await page.login();

  assert.equal(page.data.turns[0].questions.length, 0, '历史回合的旧追问不再展开');
  assert.equal(page.data.turns[1].questions.length, 1, '只保留仍未解决的长文本追问');
  const question = page.data.turns[1].questions[0];
  assert.equal(question.text.includes('请补齐'), false, '补齐后旧的缺单位/数量长文本绝不回填首页');
  assert.equal(question.text.includes('请选择已有客户'), false, '选店追问由实时选门店卡承接');
  assert.match(question.key, /^turn-latest-\d+$/, '追问带稳定 key 用于单卡展开');
  assert.equal(question.longText, true, '超长追问默认标记为截断态');
  page.toggleQuestionExpand(tap({ key: question.key }));
  assert.equal(page.data.expandedQuestions[question.key], true, '点展开后恢复长文本');
  page.toggleQuestionExpand(tap({ key: question.key }));
  assert.equal(page.data.expandedQuestions[question.key], false, '再点收起回到 3 行截断');
});

test('7.1-fix-2 keeps the pending-price list free of native inputs and puts the quick bar outside scrolling', () => {
  const read = file => fs.readFileSync(require.resolve(`../code/dist/${file}`), 'utf8');
  const agentWxml = read('pages/agent/index.wxml');
  const agentWxss = read('pages/agent/index.wxss');
  const marker = agentWxml.indexOf('class="order-sheet-body drawer-body"');
  assert.ok(marker > 0, '缺少只看待填价滚动区');
  const tagStart = agentWxml.lastIndexOf('<scroll-view', marker);
  const scrollEnd = agentWxml.indexOf('</scroll-view>', marker);
  const pendingBlock = agentWxml.slice(tagStart, scrollEnd);
  assert.ok(pendingBlock.length > 0);
  assert.equal(pendingBlock.includes('<input class="drawer-price-input"'), false, '列表内零原生单价输入框');
  assert.equal(pendingBlock.includes('sheet-stage'), false, '待填价列表不再挂入场动画层');
  assert.equal(pendingBlock.includes('scroll-with-animation'), false, '待填价列表不再使用滚动动画');
  assert.equal(agentWxml.includes('class="order-sheet-body sheet-stage"'), false, '订单本列表与预览均移除 sheet-stage');
  assert.equal(agentWxml.includes('{{orderSheetOpen ? \'is-open\' : \'is-closing\'}} {{orderSheetSettled ? \'is-settled\' : \'\'}}'), true,
    '订单本动画结束后切到 settled 状态');
  const quickBar = agentWxml.indexOf('class="quick-price-bar"');
  const foot = agentWxml.indexOf('class="order-sheet-foot"');
  assert.ok(quickBar > scrollEnd, '速填条必须位于滚动区之外');
  assert.ok(quickBar < foot, '速填条固定在订单本底部按钮区上方');
  assert.ok(agentWxss.includes('.order-sheet.is-settled'));
  assert.ok(agentWxss.includes('animation: none; transform: none; will-change: auto;'));
  assert.ok(agentWxss.includes('.quick-price-bar'));
});

test('7.1-fix-2 writes only one price row per keystroke and walks through all 62 pending lines', async t => {
  const draft = order();
  const customer = draft.customers[0];
  const base = { ...customer.items[0], brand: '', specification: '', priceSource: null, catalogStatus: null, priceHint: null };
  customer.items = Array.from({ length: 62 }, (_, index) => ({
    ...base, id: `line-${index + 1}`, product: `货品${index + 1}`, quantity: '2', unit: '箱', price: null }));
  const { page, handle, setDraft } = setup(t, draft);
  global.wx.showToast = () => {};
  let current = draft;
  const puts = [];
  handle(request => {
    if (request.path === `/drafts/${draft.id}` && request.method === 'PUT') {
      puts.push(request.data);
      current = { ...current, revision: current.revision + 1, customers: request.data.customers };
      setDraft(current);
      request.ok({ draft: current });
      return true;
    }
    return false;
  });
  await page.onShow();
  await page.login();

  page.openPriceDrawer(tap({}));
  assert.equal(page.data.priceDrawerRows.length, 62);
  assert.equal(page.data.orderSheetSettled, false, '打开动画期间不叠加常驻合成层');
  page.selectPriceDrawerRow(tap({ line: 'line-1' }));
  assert.equal(page.data.activePriceLineId, 'line-1');
  assert.equal(page.data.activePriceIndex, 0);
  assert.equal(page.data.quickPriceFocus, true);
  assert.equal(page.data.priceDrawerFocusId, 'pf-line-1');

  const payloads = [];
  const originalSetData = page.setData.bind(page);
  page.setData = patch => { payloads.push(patch); originalSetData(patch); };
  page.editPriceDrawerPrice({ currentTarget: { dataset: { line: 'line-1' } }, detail: { value: '8.5' } });
  const patch = payloads.at(-1);
  assert.equal(Object.prototype.hasOwnProperty.call(patch, 'priceDrawerRows'), false,
    '单字段路径更新不得回传整组 62 行数组');
  assert.equal(patch['priceDrawerRows[0].price'], '8.5');
  assert.equal(page.data.priceDrawerRows[0].price, '8.5');
  assert.equal(page.data.activePriceInput, '8.5', '速填条输入值与行内单价同步');
  assert.equal(page.data.priceDrawerDirty, true);

  page.confirmAndNextPriceRow();
  assert.equal(page.data.activePriceLineId, 'line-2', '下一项自动切到下一条未填行');
  assert.equal(page.data.activePriceIndex, 1);
  assert.equal(page.data.activePriceInput, '');
  assert.equal(page.data.priceDrawerFocusId, 'pf-line-2');

  page.editPriceDrawerPrice({ currentTarget: { dataset: { line: 'line-2' } }, detail: { value: '0' } });
  page.confirmAndNextPriceRow();
  assert.match(page.data.priceDrawerError, /单价/);
  assert.equal(page.data.activePriceLineId, 'line-2', '非法单价停留当前行');

  await new Promise(resolve => setTimeout(resolve, 360));
  assert.equal(page.data.orderSheetSettled, true, '320ms 后彻底移除动画与合成层');

  page.editPriceDrawerPrice({ currentTarget: { dataset: { line: 'line-2' } }, detail: { value: '9.9' } });
  await page.savePriceDrawer();
  assert.equal(puts.length, 1, '速填后仍只由保存价格提交一次');
  assert.equal(puts[0].customers[0].items[0].price, '8.5');
  assert.equal(puts[0].customers[0].items[1].price, '9.9');
  assert.equal(page.data.activePriceLineId, '', '保存成功后收起速填条');

  page.closeOrderSheet();
  assert.equal(page.data.orderSheetSettled, false, '关闭时允许平滑滑出');
});

test('7.1-fix-2 hardcodes the welcome copy without runtime greeting state', () => {
  const read = file => fs.readFileSync(require.resolve(`../code/dist/${file}`), 'utf8');
  const agentWxml = read('pages/agent/index.wxml');
  const agentJs = read('pages/agent/index.js');
  assert.ok(agentWxml.includes('<text class="welcome-title">直接传截图，剩下交给我</text>'));
  assert.equal(agentWxml.includes('嗨！老白'), false, '不得保留昵称问候前缀');
  assert.equal(agentWxml.includes('发微信订单截图、直接说话或打字'), false, '不得保留旧灰字说明');
  assert.equal(agentWxml.includes('直接说话报单'), false, '不得保留重复语音次按钮');
  assert.equal(agentWxml.includes('greetingName'), false);
  assert.equal(agentJs.includes('greetingName'), false);
  assert.equal(agentJs.includes('syncGreeting'), false);
  assert.equal(agentJs.includes('老板'), false, '不再保留「老板」回退兜底');
});

test('7.1-fix-4B opens a self-service customers page from profile and covers the full maintenance loop', async t => {
  const draft = order();
  const { pageFor, navigation, handle } = setup(t, draft);
  const profile = pageFor('profile');
  await profile.onShow();
  await profile.login();
  assert.equal(profile.data.signedIn, true);
  profile.openCustomers();
  assert.equal(navigation.at(-1), '/pages/customers/index');

  const customersPage = pageFor('customers');
  const list = [
    { id: 'c1', name: '王记餐饮', aliasCount: 1, regularPriceCount: 1,
      lastDeliveredAt: '2026-11-20T12:00:00.000Z' },
    { id: 'c2', name: '李记小馆', aliasCount: 0, regularPriceCount: 0, lastDeliveredAt: null },
  ];
  const details = {
    c1: {
      customer: { id: 'c1', name: '王记餐饮' },
      aliases: [{ alias: '老王', normalizedAlias: '老王' }],
      regularPrices: [{ id: 'p1', catalogVariantId: 'v1', product: '水饺', brand: '安井',
        specification: '1kg', unit: '箱', priceCents: 17500, updatedAt: '2026-11-20T12:00:00.000Z',
        catalogPriceCents: 19000, catalogStatus: 'active' }],
      recentHistory: [{ productName: '水饺', brand: '安井', spec: '1kg', unit: '箱',
        unitPriceCents: 18000, issuedAt: '2026-11-19T12:00:00.000Z', catalogVariantId: 'v1' }],
    },
  };
  const aliasBodies = [];
  const priceBodies = [];
  const deleteIds = [];
  let created = false;
  let disabled = false;
  handle(request => {
    if (request.path === '/customers' && request.method === 'GET') {
      if (disabled) {
        request.ok({ error: 'account_disabled', message: '当前账号已暂停使用，请联系管理员' }, 403);
        return true;
      }
      request.ok({ customers: created
        ? [...list, { id: 'c3', name: '新店', aliasCount: 1, regularPriceCount: 0, lastDeliveredAt: null }]
        : list });
      return true;
    }
    if (request.path === '/customers' && request.method === 'POST') {
      created = true;
      details.c3 = { customer: { id: 'c3', name: request.data.name },
        aliases: (request.data.aliases || []).map(alias => ({ alias, normalizedAlias: alias })),
        regularPrices: [], recentHistory: [] };
      request.ok({ customer: details.c3.customer, aliases: details.c3.aliases }, 201);
      return true;
    }
    const detailMatch = /^\/customers\/(c\d)$/.exec(request.path);
    if (detailMatch && request.method === 'GET') {
      if (disabled && detailMatch[1] === 'c1') {
        request.ok({ error: 'account_disabled', message: '当前账号已暂停使用，请联系管理员' }, 403);
        return true;
      }
      request.ok(structuredClone(details[detailMatch[1]]));
      return true;
    }
    if (request.path === '/customers/c1/aliases') {
      aliasBodies.push(request.data);
      if (aliasBodies.length === 1) {
        request.ok({ error: 'customer_alias_conflict', message: '该简称已关联其他客户，请确认是否换绑' }, 409);
        return true;
      }
      details.c1.aliases.push({ alias: request.data.alias, normalizedAlias: request.data.alias });
      request.ok({ alias: { alias: request.data.alias, normalizedAlias: request.data.alias, customerId: 'c1' } });
      return true;
    }
    if (request.path === '/customer-aliases/unbind') {
      details.c1.aliases = details.c1.aliases.filter(alias => alias.alias !== request.data.alias);
      request.ok({ removed: { alias: request.data.alias } });
      return true;
    }
    if (request.path === '/customers/c1/prices' && request.method === 'POST') {
      priceBodies.push(request.data);
      details.c1.regularPrices.push({ id: `p${priceBodies.length + 1}`,
        catalogVariantId: request.data.catalogVariantId || null, product: '水饺', brand: '安井',
        specification: '1kg', unit: '箱', priceCents: request.data.unitPriceCents,
        updatedAt: '2026-11-21T12:00:00.000Z', catalogPriceCents: 19000, catalogStatus: 'active' });
      request.ok({ price: details.c1.regularPrices.at(-1) });
      return true;
    }
    if (request.path === '/customers/c1/prices/p1' && request.method === 'DELETE') {
      deleteIds.push(request.query.get('requestId'));
      details.c1.regularPrices = details.c1.regularPrices.filter(price => price.id !== 'p1');
      request.ok({ removed: true, id: 'p1' });
      return true;
    }
    if (request.path === '/catalog/search') {
      request.ok({ variants: [{ productId: 'prod1', variantId: 'v1', product: '水饺', brand: '安井',
        specification: '1kg', unit: '箱', priceCents: 19000, status: 'active' }] });
      return true;
    }
    return false;
  });

  await customersPage.onShow();
  assert.equal(customersPage.data.customersLoaded, true);
  assert.equal(customersPage.data.filteredCustomers.length, 2);
  assert.deepEqual(customersPage.data.customers[0], { id: 'c1', name: '王记餐饮' });

  customersPage.onSearchInput({ detail: { value: '王' } });
  assert.deepEqual(customersPage.data.filteredCustomers.map(customer => customer.name), ['王记餐饮']);
  customersPage.onSearchInput({ detail: { value: '没有这家' } });
  assert.equal(customersPage.data.filteredCustomers.length, 0);
  customersPage.onSearchInput({ detail: { value: '' } });

  customersPage.openCreate();
  customersPage.inputCreateName({ detail: { value: '新店' } });
  customersPage.inputCreateAliases({ detail: { value: '新店群,小新\n新店群' } });
  await customersPage.submitCreate();
  assert.equal(customersPage.data.selectedCustomer.name, '新店');
  assert.deepEqual(customersPage.data.detailAliases.map(alias => alias.alias), ['新店群', '小新']);

  customersPage.backToList();
  await customersPage.openCustomer(tap({ id: 'c1' }));
  assert.equal(customersPage.data.selectedCustomer.name, '王记餐饮');
  assert.equal(customersPage.data.detailPrices[0].priceText, '¥175.00');
  assert.equal(customersPage.data.detailPrices[0].catalogPriceText, '原价 ¥190.00');
  assert.equal(customersPage.data.detailHistory[0].priceText, '¥180.00');

  let modal;
  global.wx.showModal = spec => { modal = spec; };
  customersPage.inputNewAlias({ detail: { value: '王记' } });
  const adding = customersPage.addAlias();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(modal.confirmText, '确认换绑');
  assert.ok(modal.confirmText.length <= 4);
  modal.success({ confirm: true });
  await adding;
  assert.equal(aliasBodies.length, 2);
  assert.equal(aliasBodies[1].allowRebind, true);
  assert.ok(customersPage.data.detailAliases.some(alias => alias.alias === '王记'));

  customersPage.unbindAlias(tap({ alias: '老王' }));
  assert.equal(modal.confirmText, '确认解绑');
  modal.success({ confirm: true });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(customersPage.data.detailAliases.some(alias => alias.alias === '老王'), false);

  await customersPage.openAddPrice();
  assert.equal(customersPage.data.priceResults.length, 1);
  customersPage.selectPriceVariant(tap({ variant: 'v1' }));
  customersPage.inputPriceValue({ detail: { value: '168' } });
  await customersPage.savePrice();
  assert.equal(priceBodies.length, 1);
  assert.equal(priceBodies[0].catalogVariantId, 'v1');
  assert.equal(priceBodies[0].unitPriceCents, 16800);
  const expectedSnapshot = { expectedProduct: '水饺', expectedBrand: '安井', expectedSpecification: '1kg', expectedUnit: '箱' };
  assert.deepEqual(priceBodies[0], { requestId: priceBodies[0].requestId, catalogVariantId: 'v1',
    unitPriceCents: 16800, ...expectedSnapshot });
  await customersPage.useHistoryPrice(tap({ key: customersPage.data.detailHistory[0].key }));
  assert.deepEqual(priceBodies[1], { requestId: priceBodies[1].requestId, catalogVariantId: 'v1',
    unitPriceCents: 18000, ...expectedSnapshot });

  customersPage.deletePrice(tap({ id: 'p1', label: '水饺' }));
  assert.equal(modal.confirmText, '确认删除');
  modal.success({ confirm: true });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(deleteIds.length, 1);
  assert.ok(deleteIds[0], '删除必须带幂等 requestId');
  assert.equal(customersPage.data.detailPrices.some(price => price.id === 'p1'), false);

  const read = file => fs.readFileSync(require.resolve(`../code/dist/${file}`), 'utf8');
  const pageWxml = read('pages/customers/index.wxml');
  const pageWxss = read('pages/customers/index.wxss');
  const emoji = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{26FF}\u{FE0F}]/u;
  assert.equal(pageWxml.includes('size="mini"'), false);
  assert.equal(pageWxml.includes('cover-view'), false);
  assert.equal(emoji.test(pageWxml) || emoji.test(pageWxss), false);
  assert.equal(/\*/.test(pageWxss.replace(/\/\*[\s\S]*?\*\//g, '')), false, 'WXSS 不得使用通配符 *');
  for (const token of ['openCreate', 'submitCreate', 'addAlias', 'unbindAlias', 'openAddPrice', 'savePrice',
    'deletePrice', 'useHistoryPrice', '按店名或叫法搜索', '商品价格']) {
    assert.ok(pageWxml.includes(token) || read('pages/profile/index.wxml').includes(token), `缺少结构 ${token}`);
  }
  const app = require('../code/dist/app.json');
  assert.ok(app.pages.includes('pages/customers/index'));
  assert.deepEqual(app.tabBar.list.map(item => item.text), ['助手', '取货', '送货', '我的']);
  const profileWxml = read('pages/profile/index.wxml');
  assert.ok(profileWxml.includes('menu-row'));
  assert.ok(profileWxml.includes('bindtap="openCustomers"'));
  assert.ok(read('pages/profile/index.js').includes('/pages/customers/index'));

  disabled = true;
  await customersPage.onShow();
  assert.equal(agentSession.token, '');
  assert.equal(customersPage.data.authGate, 'disabled');
  assert.match(customersPage.data.disabledMessage, /暂停使用/);
  assert.equal(navigation.at(-1), '/pages/agent/index');
});

test('7.1-fix-4B shows the price guide for any filled row and remembers prices from the quick bar', async t => {
  const guideDraft = order();
  Object.assign(guideDraft.customers[0].items[0], { price: '88', priceSource: 'manual', catalogVariantId: null });
  const guide = setup(t, guideDraft);
  const store = {};
  global.wx.getStorageSync = key => store[key];
  global.wx.setStorageSync = (key, value) => { store[key] = value; };
  await guide.page.onShow();
  await guide.page.login();
  assert.equal(guide.page.data.showPriceGuide, true, '只要有一行已填单价就展示一次引导');
  guide.page.dismissPriceGuide();
  assert.equal(guide.page.data.showPriceGuide, false);
  assert.equal(store['dispatch-ux-71-price-guide-dismissed'], true);

  const draft = order();
  const customer = draft.customers[0];
  Object.assign(customer, { partyId: 'party-1' });
  const line = customer.items[0];
  Object.assign(line, { id: 'line-quick', price: null, priceSource: null, unit: '箱',
    catalogVariantId: 'v-quick' });
  const second = { ...line, id: 'line-second', product: '蛋挞皮', catalogVariantId: 'v-second' };
  customer.items.push(second);
  const { page, handle, setDraft } = setup(t, draft);
  const sequence = [];
  const rememberBodies = [];
  let current = draft;
  handle(request => {
    if (request.path === `/drafts/${draft.id}`) {
      sequence.push('draft');
      current = { ...current, revision: current.revision + 1, customers: request.data.customers };
      setDraft(current);
      request.ok({ draft: current });
      return true;
    }
    if (request.path === '/customers/party-1/prices') {
      sequence.push('remember');
      rememberBodies.push(request.data);
      request.ok({ price: { id: `p-${rememberBodies.length}` } });
      return true;
    }
    return false;
  });
  await page.onShow();
  await page.login();
  page.openPriceDrawer(tap({ line: 'line-quick' }));
  page.selectPriceDrawerRow(tap({ line: 'line-quick' }));
  page.editPriceDrawerPrice({ currentTarget: { dataset: { line: 'line-quick' } }, detail: { value: '75' } });
  assert.equal(page.data.activePriceRow.rememberRegular, true, '7.4-3 熟客待填价默认勾选记住熟客价');
  page.toggleQuickPriceRemember();
  assert.equal(page.data.activePriceRow.rememberRegular, false);
  page.toggleQuickPriceRemember();
  assert.equal(page.data.activePriceRow.rememberRegular, true);
  assert.equal(page.data.priceDrawerRows[0].rememberRegular, true);
  await page.savePriceDrawer();
  assert.deepEqual(sequence, ['draft', 'remember'], '先保存草稿单价，再写入熟客价');
  assert.equal(rememberBodies.length, 1);
  assert.equal(rememberBodies[0].unitPriceCents, 7500);
  assert.equal(rememberBodies[0].catalogVariantId, 'v-quick');
  assert.deepEqual(rememberBodies[0], { requestId: rememberBodies[0].requestId, catalogVariantId: 'v-quick',
    unitPriceCents: 7500, expectedProduct: line.product, expectedBrand: line.brand,
    expectedSpecification: line.specification, expectedUnit: line.unit });
});

test('7.1-fix-4B creates the customer before remembering a price from the single-line sheet', async t => {
  const draft = order();
  const customer = draft.customers[0];
  Object.assign(customer, { customer: '新店', partyId: null });
  const line = customer.items[0];
  Object.assign(line, { id: 'line-new', price: '82', priceSource: 'manual' });
  const { page, handle } = setup(t, draft);
  const sequence = [];
  const bodies = {};
  handle(request => {
    if (request.path === '/customers' && request.method === 'POST') {
      sequence.push('customers');
      bodies.customer = request.data;
      request.ok({ customer: { id: 'cust-new', name: '新店' }, aliases: [] }, 201);
      return true;
    }
    if (request.path === '/agent/customer-choice') {
      sequence.push('choice');
      bodies.choice = request.data;
      request.ok({ revision: draft.revision + 1, remembered: false, priceUpdates: [] });
      return true;
    }
    if (request.path === '/agent/customer-price') {
      sequence.push('price');
      bodies.price = request.data;
      request.ok({ revision: draft.revision + 2, remembered: true, priceUpdates: [] });
      return true;
    }
    return false;
  });
  await page.onShow();
  await page.login();
  page.openPriceEditSheet(tap({ line: 'line-new', customer: customer.id }));
  assert.equal(page.data.priceEditSheet.partyId, null);
  assert.equal(page.data.priceEditSheet.createAndRemember, false);
  page.togglePriceModalCreateAndRemember();
  assert.equal(page.data.priceEditSheet.createAndRemember, true);
  page.editPriceModalInput({ detail: { value: '70' } });
  await page.savePriceEditSheet();
  assert.deepEqual(sequence, ['customers', 'choice', 'price']);
  assert.equal(bodies.customer.name, '新店');
  assert.ok(bodies.customer.requestId);
  assert.equal(bodies.choice.revision, draft.revision, '关联熟客沿用弹窗打开时的版本');
  assert.equal(bodies.choice.customerId, 'cust-new');
  assert.equal(bodies.choice.remember, false);
  assert.equal(bodies.price.revision, draft.revision + 1, '改价使用关联后的最新版本');
  assert.equal(bodies.price.unitPriceCents, 7000);
  assert.equal(bodies.price.rememberRegular, true);
  assert.equal(page.data.priceEditSheet, null);
});

test('7.1-fix-4B remembers a delivery price without rolling back the saved sheet', async t => {
  const draft = order();
  const customer = draft.customers[0];
  Object.assign(customer, { partyId: 'party-1' });
  Object.assign(customer.items[0], { id: 'line-delivery', price: null, priceSource: null, unit: '箱' });
  const { page, pageFor, handle } = setup(t, draft);
  await page.onShow();
  await page.login();
  const delivery = pageFor('trip-delivery');
  const summary = previewTrip(draft, true);
  const shop = summary.customers[0];
  const route = `/trips/${draft.id}/sheets/${shop.id}`;
  const statuses = statusesFor(summary.customers, 'pending');
  const formal = { trip: { id: draft.id, origin: 's2', versions: [{ ...summary, version: 1,
    savedAt: '2026-11-19T00:00:00Z' }], statuses, statusRevision: 0 }, picking: [],
    sheets: [{ sheetId: shop.id, reviewed: false, deliveryCompleted: false }] };
  let currentLines = deliveryLines(shop, {}).map(line => ({ ...line, status: 'pending' }));
  currentLines[0] = { ...currentLines[0], price: null, catalogVariantId: 'v-delivery' };
  const rememberBodies = [];
  let failRemember = false;
  const toasts = [];
  global.wx.showToast = spec => toasts.push(spec);
  handle(request => {
    if (request.path === '/workspace') {
      request.ok({ draft, parties: [], draftConfirmed: true, currentTrip: { id: draft.id } });
      return true;
    }
    if (request.path === `/trips/${draft.id}`) {
      request.ok({ ...formal, deliveryEdits: {} });
      return true;
    }
    if (request.path === route) {
      request.ok({ sheet: { tripId: draft.id, sheetId: shop.id, partyId: 'party-1', customer: shop.customer,
        version: 1, statusRevision: 0, reviewed: false, deliveryCompleted: false, orderCents: shop.totalCents,
        execution: deliverySummary(currentLines), amounts: deliveredBalance(shop, statuses, 0),
        lines: currentLines } });
      return true;
    }
    if (request.path === route + '/delivery/line') {
      currentLines = currentLines.map(line => line.id === request.data.lineId
        ? { ...line, receivedQuantity: Number(request.data.receivedQuantity), price: request.data.price } : line);
      request.ok({});
      return true;
    }
    if (request.path === '/customers/party-1/prices') {
      rememberBodies.push(request.data);
      if (failRemember) {
        request.ok({ error: 'server_error', message: '服务暂时不可用，请重试' }, 500);
        return true;
      }
      request.ok({ price: { id: `p-${rememberBodies.length}` } });
      return true;
    }
    return false;
  });
  await delivery.onShow();
  await delivery.openSheet(tap({ tripId: draft.id, sheetId: shop.id }));
  delivery.beginFieldEdit(tap({ id: currentLines[0].id }));
  assert.equal(delivery.data.fieldEdit.rememberRegular, false);
  delivery.editDeliveryField({ ...tap({ field: 'price' }), detail: { value: '90' } });
  delivery.toggleDeliveryRememberPrice();
  assert.equal(delivery.data.fieldEdit.rememberRegular, true);
  await delivery.saveFieldEdit();
  assert.equal(rememberBodies.length, 1);
  assert.equal(rememberBodies[0].unitPriceCents, 9000);
  assert.equal(rememberBodies[0].catalogVariantId, 'v-delivery');
  assert.deepEqual(rememberBodies[0], { requestId: rememberBodies[0].requestId, catalogVariantId: 'v-delivery',
    unitPriceCents: 9000, expectedProduct: currentLines[0].product, expectedBrand: currentLines[0].brand,
    expectedSpecification: currentLines[0].specification, expectedUnit: currentLines[0].unit });
  assert.equal(delivery.data.sheet.lines[0].price, '90');
  assert.equal(toasts.at(-1).title, '已保存并记住熟客价');

  failRemember = true;
  delivery.beginFieldEdit(tap({ id: currentLines[0].id }));
  delivery.editDeliveryField({ ...tap({ field: 'price' }), detail: { value: '95' } });
  delivery.toggleDeliveryRememberPrice();
  await delivery.saveFieldEdit();
  assert.equal(rememberBodies.length, 2);
  assert.equal(delivery.data.sheet.lines[0].price, '95', '熟客价失败不回滚已保存的送货单');
  assert.match(delivery.data.error, /单据已保存，但熟客价未记住，可去熟客档案补记/);
  assert.equal(toasts.at(-1).title, '单据已保存，熟客价未记住');

  const read = file => fs.readFileSync(require.resolve(`../code/dist/${file}`), 'utf8');
  const wxml = read('pages/trip-delivery/index.wxml');
  const wxss = read('pages/trip-delivery/index.wxss');
  assert.ok(wxml.includes('toggleDeliveryRememberPrice'));
  assert.ok(wxml.includes('同时记住为「{{sheet.customer}}」的熟客价'));
  assert.ok(wxss.includes('.editor-remember'));
  assert.match(wxssRule(wxss, '.editor-remember'), /min-height: var\(--tap-card-btn\)/);
});

// ---- 7.1-fix-5 补店名截图溯源与撞店防呆 ----

function unnamedScreenshotDraft() {
  const draft = order();
  const customer = draft.customers[0];
  Object.assign(customer, { customer: '', sourceMaterialIds: ['m-1', 'm-2', 'm-3', 'm-4'] });
  delete customer.partyId;
  const base = { ...customer.items[0], brand: '', specification: '', price: '10' };
  customer.items = [
    { ...base, id: 'line-s1', product: '虾滑', quantity: '1', unit: '箱' },
    { ...base, id: 'line-s2', product: '鱼豆腐', quantity: '1', unit: '袋' },
    { ...base, id: 'line-s3', product: '撒尿牛丸', quantity: '1', unit: '袋' },
    { ...base, id: 'line-s4', product: '蟹棒', quantity: '2', unit: '袋' },
    { ...base, id: 'line-s5', product: '豆皮', quantity: '1', unit: '箱' },
  ];
  return draft;
}

test('7.1-fix-5 shows source screenshots and a three-item summary for unnamed customers', async t => {
  const draft = unnamedScreenshotDraft();
  const { page, setDraft } = setup(t, order());
  setDraft(draft);
  const downloads = [];
  const previews = [];
  Object.assign(global.wx, {
    downloadFile: request => {
      downloads.push(request);
      const id = /materials\/([^/]+)\/content/.exec(request.url)?.[1] ?? 'unknown';
      setTimeout(() => request.success({ statusCode: 200, tempFilePath: `/tmp/${id}.jpg` }), 1);
    },
    previewImage: spec => previews.push(spec),
  });
  await page.onShow();
  await page.login();
  const customer = draft.customers[0];
  const unnamed = page.data.draftSummary.unnamedCustomers[0];
  assert.deepEqual(unnamed.materialIds, ['m-1', 'm-2', 'm-3'], '卡片最多展示三张来源截图');
  assert.equal(unnamed.itemsSummary, '虾滑 1箱、鱼豆腐 1袋、撒尿牛丸 1袋… 共 5 样');
  await until(() => page.data.materialThumbs['m-1'] && page.data.materialThumbs['m-2']
    && page.data.materialThumbs['m-3']);
  assert.equal(downloads.length, 3, '只为卡片展示的三张来源图拉缩略图');

  page.openCustomerSheet(tap({ customer: customer.id }));
  assert.deepEqual(page.data.customerSheet.materialIds, ['m-1', 'm-2', 'm-3']);
  assert.equal(page.data.customerSheet.itemsSummary, unnamed.itemsSummary);
  page.previewThumb(tap({ group: 'unnamed', id: 'm-1' }));
  assert.equal(previews.length, 1);
  assert.equal(previews[0].current, '/tmp/m-1.jpg');
  assert.deepEqual([...previews[0].urls].sort(), ['/tmp/m-1.jpg', '/tmp/m-2.jpg', '/tmp/m-3.jpg']);

  const wxml = fs.readFileSync(require.resolve('../code/dist/pages/agent/index.wxml'), 'utf8');
  const wxss = fs.readFileSync(require.resolve('../code/dist/pages/agent/index.wxss'), 'utf8');
  assert.ok(wxml.includes('unnamed-context'));
  assert.ok(wxml.includes('data-group="unnamed"'));
  assert.ok(wxml.includes('unnamed-items-summary'));
  assert.ok(wxml.includes('点图看原单'));
  assert.ok(wxss.includes('.unnamed-context'));
  assert.ok(wxss.includes('.unnamed-thumb'));
  assert.equal(wxml.includes('size="mini"'), false);
  assert.equal(wxml.includes('cover-view'), false);
  const noComments = wxss.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.equal(/\*/.test(noComments), false, 'WXSS 不得使用通配符 * 选择器');
});

function similarShopDraft() {
  const draft = order();
  Object.assign(draft.customers[0], { customer: '金润订单，结算(4)', partyId: null });
  const base = { ...draft.customers[0].items[0], brand: '', specification: '', price: '10' };
  draft.customers.push({ id: 'draft-new-shop', customer: '', partyId: null, items: [
    { ...base, id: 'line-new-shop', product: '虾滑', quantity: '1', unit: '箱' },
  ] });
  return draft;
}

test('7.1-fix-5 asks before saving a shop name that collides with this trip', async t => {
  const draft = similarShopDraft();
  const { page, handle, setDraft } = setup(t, order());
  setDraft(draft);
  let current = draft;
  let modal = null;
  const puts = [];
  global.wx.showModal = spec => { modal = spec; };
  handle(request => {
    if (request.path === '/agent/memory') {
      request.ok({ draftId: current.id, revision: current.revision, confirmed: false,
        customers: [{ id: 'p-strong', name: '强记面馆' }], mentions: [], prices: [] });
      return true;
    }
    if (request.method === 'PUT' && request.path === `/drafts/${draft.id}`) {
      puts.push(request.data);
      current = { ...current, revision: current.revision + 1, customers: request.data.customers };
      setDraft(current);
      request.ok({ draft: current });
      return true;
    }
    return false;
  });
  await page.onShow();
  await page.login();
  assert.equal(page.data.draftSummary.unnamedCustomers.length, 1);

  page.openCustomerSheet(tap({ customer: 'draft-new-shop' }));
  page.editSheetCustomerName({ detail: { value: '金润' } });
  const cancelled = page.saveCustomerSheet();
  assert.ok(modal, '疑似撞店时必须二次确认');
  assert.equal(modal.title, '疑似已有同名门店');
  assert.match(modal.content, /金润订单，结算\(4\)/);
  assert.match(modal.content, /金润/);
  assert.ok(modal.confirmText.length <= 4);
  assert.ok(modal.cancelText.length <= 4);
  modal.success({ confirm: false });
  await cancelled;
  assert.equal(puts.length, 0, '点返回核对不写草稿');
  assert.equal(page.data.customerSheet.id, 'draft-new-shop', '取消后保留补店名弹层');
  assert.equal(page.data.customerSheet.value, '金润');

  const saved = page.saveCustomerSheet();
  assert.equal(modal.title, '疑似已有同名门店');
  modal.success({ confirm: true });
  await saved;
  assert.equal(puts.length, 1, '点确认保存才提交');
  assert.equal(puts[0].customers.find(customer => customer.id === 'draft-new-shop').customer, '金润');
  assert.equal(page.data.customerSheet, null);
});

test('7.1-fix-5 asks before pinning a quick customer whose name collides with this trip', async t => {
  const draft = similarShopDraft();
  const { page, handle, setDraft } = setup(t, order());
  setDraft(draft);
  let current = draft;
  let modal = null;
  const choices = [];
  global.wx.showModal = spec => { modal = spec; };
  handle(request => {
    if (request.path === '/agent/memory') {
      request.ok({ draftId: current.id, revision: current.revision, confirmed: false,
        customers: [{ id: 'p-jinrun', name: '金润' }, { id: 'p-strong', name: '强记面馆' }], mentions: [], prices: [] });
      return true;
    }
    if (request.path === '/agent/customer-choice') {
      choices.push(request.data);
      current = { ...current, revision: current.revision + 1, customers: current.customers.map(customer =>
        customer.id === request.data.draftCustomerId
          ? { ...customer, customer: '金润', partyId: request.data.customerId } : customer) };
      setDraft(current);
      request.ok({ revision: current.revision, remembered: null });
      return true;
    }
    return false;
  });
  await page.onShow();
  await page.login();
  assert.equal(page.data.draftSummary.unnamedCustomers.length, 1);
  assert.ok(page.data.quickCustomers.some(customer => customer.name === '金润'));

  const cancelled = page.pickQuickCustomer(tap({ customer: 'draft-new-shop', party: 'p-jinrun' }));
  assert.ok(modal, '点选撞名熟客也必须二次确认');
  assert.equal(modal.title, '疑似已有同名门店');
  assert.ok(modal.confirmText.length <= 4);
  modal.success({ confirm: false });
  await cancelled;
  assert.equal(choices.length, 0, '取消后不关联熟客');

  const picked = page.pickQuickCustomer(tap({ customer: 'draft-new-shop', party: 'p-jinrun' }));
  modal.success({ confirm: true });
  await picked;
  assert.equal(choices.length, 1);
  assert.equal(choices[0].draftCustomerId, 'draft-new-shop');
  assert.equal(choices[0].customerId, 'p-jinrun');
  assert.equal(page.data.draftSummary.unnamedCustomers.length, 0);
});

test('7.1 Round 2 P0-2 surfaces persistent image conflicts, blocks preview, and resolves via one-tap endpoint', async t => {
  const conflictId = '11111111-1111-4111-8111-111111111111';
  const draft = order();
  draft.customers[0].customer = '金润';
  draft.customers[0].items[0].product = '鱼饼';
  draft.customers[0].items[0].unit = '袋';
  draft.customers[0].items[0].quantity = '1';
  draft.customers[0].pendingConflicts = [{
    id: conflictId, lineId: draft.customers[0].items[0].id, product: '鱼饼', brand: '', specification: '',
    unit: '袋', quantity: '3', existingQuantity: '1', existingUnit: '袋',
  }];
  const { page, handle, setDraft } = setup(t, order());
  setDraft(draft);
  let current = draft;
  const resolved = [];
  handle(request => {
    if (request.path === `/drafts/${current.id}/conflicts/${conflictId}/resolve`) {
      resolved.push(request.data);
      const next = structuredClone(current);
      next.revision += 1;
      next.customers[0].items[0].quantity = '3';
      delete next.customers[0].pendingConflicts;
      current = next;
      setDraft(current);
      request.ok({ draft: current });
      return true;
    }
    return false;
  });
  await page.onShow();
  await page.login();
  assert.equal(page.data.draftSummary.pendingConflicts.length, 1);
  assert.equal(page.data.draftSummary.pendingConflicts[0].replaceLabel, '改成 3 袋');
  assert.equal(page.data.draftSummary.pendingConflicts[0].addLabel, '加上 3 袋');
  assert.match(page.data.draftSummary.todoText, /1 处图片冲突待确认/);

  page.openOrderSheet(tap({ tab: 'all' }));
  await page.previewInSheet();
  assert.equal(page.data.orderSheetStep, 'list', '存在未确认图片冲突时不得进入预览');
  assert.match(page.data.priceDrawerError, /图片数量冲突未确认/);

  await page.resolvePendingConflict(tap({ id: conflictId, action: 'replace' }));
  assert.equal(resolved.length, 1);
  assert.equal(resolved[0].action, 'replace');
  assert.equal(page.data.draftSummary.pendingConflicts.length, 0);
  assert.equal(page.data.draftSummary.customers[0].lines[0].quantity, '3');
});

// ---- 7.1-polish-1 订单本单店汇总、双栏网格与门店快跳条 ----

test('7.1-polish-1 computes per-shop totals, notes and foot subtotals for four shop shapes', async t => {
  const draft = order();
  const base = { ...draft.customers[0].items[0], brand: '', specification: '', priceSource: null,
    catalogStatus: null, priceHint: null };
  const item = (id, product, quantity, unit, price) => ({ ...base, id, product, quantity, unit, price });
  draft.customers = [
    { id: 'cust-full', customer: '全定价店', items: [
      item('f1', '水饺', '2', '箱', '82'),
      item('f2', '烧卖', '1', '箱', '30'),
      item('f3', '虾丸', '5', '盒', '8'),
      item('f4', '鱼饼', '3', '袋', '12.5'),
    ] },
    { id: 'cust-part', customer: '部分待填店', items: [
      item('p1', '牛肉', '2', '斤', '40'),
      item('p2', '羊肉', '3', '斤', '35'),
      item('p3', '鸡翅', '1', '袋', null),
    ] },
    { id: 'cust-pending', customer: '全待填店', items: [
      item('a1', '鲈鱼', '2', '条', null),
      item('a2', '黄鱼', '1', '箱', null),
    ] },
    { id: 'cust-missing', customer: '缺数量店', items: [
      item('m1', '鸭血', '2', '盒', '15'),
      item('m2', '豆腐', '', '盒', '8'),
      item('m3', '豆皮', '', '盒', '7'),
    ] },
  ];
  const { page, setDraft } = setup(t, order());
  setDraft(draft);
  await page.onShow();
  await page.login();

  const shops = page.data.draftSummary.customers;
  assert.deepEqual(shops.map(shop => shop.id), ['cust-full', 'cust-part', 'cust-pending', 'cust-missing']);

  const full = shops[0];
  assert.equal(full.anchorId, 'sc-cust-full');
  assert.equal(full.lineCount, 4);
  assert.equal(full.knownTotalCents, 27150);
  assert.equal(full.knownTotalLabel, '¥271.50');
  assert.equal(full.shortTotalLabel, '¥271.50');
  assert.equal(full.hasKnownAmount, true);
  assert.equal(full.pendingCount, 0);
  assert.equal(full.missingQtyCount, 0);
  assert.equal(full.allPending, false);
  assert.equal(full.noteText, '');
  assert.equal(full.showFootSubtotal, true);

  const part = shops[1];
  assert.equal(part.knownTotalCents, 18500);
  assert.equal(part.knownTotalLabel, '¥185.00');
  assert.equal(part.shortTotalLabel, '¥185', '已算整元金额顶部胶囊去掉 .00');
  assert.equal(part.pendingCount, 1);
  assert.equal(part.allPending, false);
  assert.equal(part.noteText, '含 1 样待填价');
  assert.equal(part.showFootSubtotal, false, '不足 4 样不显示底脚小计');

  const pending = shops[2];
  assert.equal(pending.knownTotalCents, 0);
  assert.equal(pending.knownTotalLabel, '待填价', '全店待填价诚实显示待填价，不显示 ¥0.00');
  assert.equal(pending.shortTotalLabel, '待填');
  assert.equal(pending.hasKnownAmount, false);
  assert.equal(pending.allPending, true);
  assert.equal(pending.noteText, '');
  assert.equal(pending.showFootSubtotal, false);

  const missing = shops[3];
  assert.equal(missing.knownTotalCents, 3000);
  assert.equal(missing.knownTotalLabel, '¥30.00');
  assert.equal(missing.shortTotalLabel, '¥30');
  assert.equal(missing.pendingCount, 0);
  assert.equal(missing.missingQtyCount, 2);
  assert.equal(missing.allPending, false);
  assert.equal(missing.noteText, '含 2 样缺数量未计入');
  assert.equal(missing.showFootSubtotal, false);
});

test('7.1-polish-1 aligns two decimals, adds 1A line subtotals and quiets 2A source labels', async t => {
  const draft = order();
  const customer = draft.customers[0];
  const base = { ...customer.items[0], brand: '', specification: '', priceSource: null,
    catalogStatus: null, priceHint: null };
  customer.items = [
    { ...base, id: 'line-int', product: '水饺', quantity: '2', unit: '箱', price: '22', priceSource: 'manual' },
    { ...base, id: 'line-sub', product: '虾丸', quantity: '5', unit: '盒', price: '8' },
    { ...base, id: 'line-one', product: '鱼饼', quantity: '1', unit: '袋', price: '8' },
    { ...base, id: 'line-catalog', product: '豆腐', quantity: '1', unit: '盒', price: '6', priceSource: 'catalog' },
    { ...base, id: 'line-regular', product: '牛肉', quantity: '2', unit: '斤', price: '175', priceSource: 'customer_price' },
    { ...base, id: 'line-manual', product: '羊肉', quantity: '1', unit: '斤', price: '42', priceSource: 'manual' },
  ];
  const { page, handle } = setup(t, draft);
  handle(request => {
    if (request.path === '/agent/memory') {
      request.ok({ draftId: draft.id, revision: draft.revision, confirmed: false, customers: [], mentions: [], prices: [],
        catalogChoices: [], catalogPrices: [
          { draftCustomerId: customer.id, lineId: 'line-catalog', variantId: 'v-tofu', priceCents: 600, unit: '盒', status: 'active' },
          { draftCustomerId: customer.id, lineId: 'line-regular', variantId: 'v-beef', priceCents: 19000, unit: '斤', status: 'active' },
          { draftCustomerId: customer.id, lineId: 'line-manual', variantId: 'v-lamb', priceCents: 3800, unit: '斤', status: 'active' },
        ] });
      return true;
    }
    return false;
  });
  await page.onShow();
  await page.login();

  const lines = page.data.draftSummary.customers[0].lines;
  const byId = id => lines.find(line => line.id === id);
  assert.equal(byId('line-int').price, '¥22.00', '手填整数单价补齐两位小数');
  assert.equal(byId('line-sub').price, '¥8.00');
  assert.equal(byId('line-sub').subtotalCents, 4000);
  assert.equal(byId('line-sub').subtotalLabel, '小计 ¥40.00');
  assert.equal(byId('line-one').subtotalCents, null, '数量为 1 时不重复展示行小计');
  assert.equal(byId('line-one').subtotalLabel, '');

  assert.equal(byId('line-catalog').showOriginText, true);
  assert.equal(byId('line-catalog').showSourceBadge, false);
  assert.equal(byId('line-catalog').priceSourceLabel, '原价');
  assert.equal(byId('line-regular').showSourceBadge, true);
  assert.equal(byId('line-regular').showOriginText, false);
  assert.equal(byId('line-regular').showStrikeOriginal, true);
  assert.equal(byId('line-regular').shortOriginalLabel, '原¥190.00');
  assert.equal(byId('line-regular').priceTagClass, 'price-tag-history');
  assert.equal(byId('line-manual').showSourceBadge, true);
  assert.equal(byId('line-manual').showOriginText, false);
  assert.equal(byId('line-manual').shortOriginalLabel, '原¥38.00', '手改价偏离库内原价时同样可展示划线原价');
});

test('7.1-polish-1 jumps between shops and keeps the new order-book frame in the build', async t => {
  const draft = order();
  const base = { ...draft.customers[0].items[0], brand: '', specification: '', priceSource: null,
    catalogStatus: null, priceHint: null };
  const item = (id, product, quantity, price) => ({ ...base, id, product, quantity, unit: '箱', price });
  draft.customers = [
    { id: 'shop-a', customer: '甲店', items: [item('a1', '水饺', '2', '82'), item('a2', '烧卖', '1', '30')] },
    { id: 'shop-b', customer: '乙店', items: [item('b1', '虾丸', '3', '8'), item('b2', '鱼饼', '1', '12')] },
  ];
  const { page } = setup(t, draft);
  await page.onShow();
  await page.login();
  page.openOrderSheet(tap({ tab: 'all' }));
  assert.equal(page.data.activeJumpCustomerId, '');

  page.jumpToSheetCustomer(tap({ customer: 'shop-b' }));
  assert.equal(page.data.orderSheetFocusId, 'sc-shop-b');
  assert.equal(page.data.activeJumpCustomerId, 'shop-b');
  page.jumpToSheetCustomer(tap({ customer: 'shop-b' }));
  assert.equal(page.data.orderSheetFocusId, 'sc-shop-b', '重复点同一家店仍保持锚点定位');
  assert.equal(page.data.activeJumpCustomerId, 'shop-b');

  page.jumpToSheetCustomer(tap({}));
  assert.equal(page.data.activeJumpCustomerId, 'shop-b', '空 customer 不改动定位');

  page.openOrderSheet(tap({ tab: 'pending' }));
  assert.equal(page.data.activeJumpCustomerId, '');
  page.openOrderSheet(tap({ tab: 'all' }));
  page.jumpToSheetCustomer(tap({ customer: 'shop-a' }));
  page.closeOrderSheet();
  assert.equal(page.data.activeJumpCustomerId, '');

  const read = file => fs.readFileSync(require.resolve(`../code/dist/${file}`), 'utf8');
  const wxml = read('pages/agent/index.wxml');
  const wxss = read('pages/agent/index.wxss');
  assert.ok(wxml.includes("orderSheetStep === 'list' && orderSheetTab === 'all' && draftSummary && draftSummary.customers.length >= 2"),
    '快跳条仅在全部明细且至少两家门店时渲染');
  assert.ok(wxml.includes('sheet-jump-bar'));
  assert.ok(wxml.includes('jumpToSheetCustomer'));
  assert.ok(wxml.includes('sheet-customer-foot'));
  assert.ok(wxml.includes('draft-line-grid'));
  assert.ok(wxml.includes('price-pending-pill'));
  assert.ok(wxml.includes('price-origin-plain'));
  assert.ok(wxml.includes('line-subtotal'));
  assert.ok(wxml.includes('customer.anchorId'));
  assert.ok(wxss.includes('.sheet-jump-bar'));
  assert.ok(wxss.includes('.sheet-customer-foot'));
  assert.ok(wxss.includes('.draft-line-grid'));
  assert.ok(wxss.includes('.price-pending-pill'));
  assert.ok(wxss.includes('.price-origin-plain'));
  assert.ok(wxss.includes('.line-subtotal'));
  assert.ok(wxml.includes('sheet-customer-lines'), '货品行独立容器防止与底脚小计出现双分割线');
  assert.match(wxss, /\.sheet-customer-total\.pending-price \{ color: var\(--warning\); \}/, '全店待填价保持琥珀色不被墨绿覆盖');
  assert.match(wxss, /\.sheet-customer-foot-amount\.pending-price \{ color: var\(--warning\); \}/, '底脚全店待填价保持琥珀色');
  assert.match(wxss, /\.draft-line \{[^}]*border-bottom: 1rpx solid var\(--hairline\)/, '每行都有清晰底分割线');
  assert.match(wxss, /\.swipe-delete \{[^}]*opacity: 0;/, '删除按钮默认不可见');
  assert.match(wxss, /\.swipe-delete\.is-visible \{[^}]*opacity: 1;/, '左滑后才显示删除按钮');
});

test('7.1-polish-2A centers the three buttons, adds keyboard spacing and hides the batch voice bar while quick filling', () => {
  const read = file => fs.readFileSync(require.resolve(`../code/dist/${file}`), 'utf8');
  const agentWxss = read('pages/agent/index.wxss');
  const agentWxml = read('pages/agent/index.wxml');
  const deliveryWxml = read('pages/trip-delivery/index.wxml');
  const deliveryWxss = read('pages/trip-delivery/index.wxss');
  const rule = selector => {
    const start = agentWxss.indexOf(`${selector} {`);
    assert.ok(start >= 0, `缺少样式 ${selector}`);
    const end = agentWxss.indexOf('}', start);
    return agentWxss.slice(start, end);
  };
  for (const selector of ['.price-guide-btn', '.price-edit-restore']) {
    const block = rule(selector);
    assert.match(block, /display: flex;/, `${selector} 需 flex 垂直居中`);
    assert.match(block, /align-items: center;/, `${selector} 需垂直居中`);
    assert.match(block, /justify-content: center;/, `${selector} 需水平居中`);
  }
  assert.match(rule('.quick-price-bar'), /padding: 16rpx 16rpx 22rpx;/, '速填条预留键盘呼吸区');
  assert.match(rule('.dock-input'), /padding: 16rpx 8rpx;/);

  assert.ok(agentWxml.includes("priceDrawerRows.length && !activePriceRow && flow.phase === 'prices'}}\" class=\"batch-voice-bar\""),
    '速填条收起时仅在第二步展示连报语音条');
  assert.match(agentWxml, /<input[^>]*class="drawer-price-input num quick-price-input"[^>]*cursor-spacing="32"/,
    '速填条价格输入框设置 cursor-spacing=32');
  for (const pattern of [
    /<input[^>]*class="price-edit-input num"[^>]*type="digit"[^>]*placeholder="输入单价（元）"[^>]*cursor-spacing="28"/,
    /<input[^>]*class="line-edit-input line-edit-qty-input num"[^>]*type="number"[^>]*placeholder="数量"[^>]*cursor-spacing="28"/,
    /<input[^>]*class="drawer-field-input"[^>]*value="\{\{index \? row\.inputSpecification : row\.inputUnit\}\}"[^>]*placeholder="[^"]*单位（如 箱）[^"]*"[^>]*cursor-spacing="28"/,
    /<input[^>]*class="drawer-price-input sheet-name-input"[^>]*cursor-spacing="28"/,
    /<input[^>]*class="gate-input num"[^>]*cursor-spacing="120"[^>]*value="\{\{activationCode\}\}"[^>]*maxlength="40"[^>]*placeholder="输入开通码"/,
  ]) {
    assert.match(agentWxml, pattern, `缺少键盘间距结构 ${pattern}`);
  }
  assert.ok(agentWxml.includes('cursor-spacing="28"', '订单本补充输入框设置 cursor-spacing=28'));
  assert.ok(deliveryWxml.includes('class="stepper-input num" type="number" maxlength="16" value="{{fieldEdit.receivedQuantity}}" cursor-spacing="194"'));
  assert.ok(deliveryWxml.includes('class="price-input num" type="digit" maxlength="18" value="{{fieldEdit.price}}" cursor-spacing="120"'),
    '7.1-r3-3 送货行内单价要给下方记住熟客价与收口按钮留出键盘空间');
  assert.ok(deliveryWxss.includes('.price-input-box'));
});

test('7.1-polish-2A clears the price edit input, keeps the keyboard focus, and saves on confirm', async t => {
  const draft = order();
  const lineId = draft.customers[0].items[0].id;
  const { page, handle } = setup(t, draft);
  const posts = [];
  global.wx.showToast = () => {};
  handle(request => {
    if (request.path === '/agent/customer-price') {
      posts.push(request.data);
      request.ok({ revision: draft.revision, remembered: false, priceUpdates: [] });
      return true;
    }
    return false;
  });
  await page.onShow();
  await page.login();
  page.openOrderSheet(tap({ tab: 'all' }));
  page.openPriceEditSheet(tap({ line: lineId, customer: draft.customers[0].id }));
  assert.equal(page.data.priceEditFocus, false, '进场动画稳定前不抢焦点');
  await new Promise(resolve => setTimeout(resolve, 330));
  assert.equal(page.data.priceEditFocus, true, '300ms 后自动聚焦');

  page.clearPriceEditInput();
  assert.equal(page.data.priceEditSheet.price, '');
  assert.equal(page.data.priceEditFocus, true, '一键清除后保持键盘焦点');

  page.editPriceModalInput({ detail: { value: '99' } });
  assert.equal(page.data.priceEditSheet.price, '99');
  await page.savePriceEditSheet();
  assert.equal(posts.length, 1);
  assert.equal(posts[0].unitPriceCents, 9900, '键盘确认直存');
  assert.equal(page.data.priceEditSheet, null);
  assert.equal(page.data.priceEditFocus, false);

  const wxml = fs.readFileSync(require.resolve('../code/dist/pages/agent/index.wxml'), 'utf8');
  assert.ok(wxml.includes('bindconfirm="savePriceEditSheet"'));
  assert.ok(wxml.includes('bindblur="onPriceEditBlur"'));
  assert.ok(wxml.includes('focus="{{priceEditFocus}}"'));
  assert.ok(wxml.includes('class="price-input-box price-edit-input-box"'));
  assert.ok(wxml.includes('catchtap="clearPriceEditInput"'));
});

test('7.1-polish-2A clears one quick-fill row by field path and saves when the last row is done', async t => {
  const draft = order();
  const customer = draft.customers[0];
  const base = { ...customer.items[0], brand: '', specification: '', priceSource: null, catalogStatus: null, priceHint: null };
  customer.items = [
    { ...base, id: 'line-a', product: '水饺', quantity: '2', unit: '箱', price: null },
    { ...base, id: 'line-b', product: '虾丸', quantity: '1', unit: '盒', price: null },
  ];
  const { page, handle, setDraft } = setup(t, draft);
  global.wx.showToast = () => {};
  let current = draft;
  const puts = [];
  handle(request => {
    if (request.path === `/drafts/${draft.id}` && request.method === 'PUT') {
      puts.push(request.data);
      current = { ...current, revision: current.revision + 1, customers: request.data.customers };
      setDraft(current);
      request.ok({ draft: current });
      return true;
    }
    return false;
  });
  await page.onShow();
  await page.login();
  page.openPriceDrawer(tap({}));
  page.selectPriceDrawerRow(tap({ line: 'line-a' }));
  page.editPriceDrawerPrice({ currentTarget: { dataset: { line: 'line-a' } }, detail: { value: '8.5' } });
  assert.equal(page.data.priceDrawerFilledCount, 1);
  assert.equal(page.nextUnpriced(page.data.priceDrawerRows, 1, 0), 1, '下一项应落到第二行');

  const patches = [];
  const originalSetData = page.setData.bind(page);
  page.setData = patch => { patches.push(patch); originalSetData(patch); };
  page.clearQuickPriceInput();
  const clearPatch = patches.at(-1);
  assert.equal(Object.prototype.hasOwnProperty.call(clearPatch, 'priceDrawerRows'), false,
    '一键清除只按单字段路径更新，不整组回传');
  assert.equal(clearPatch['priceDrawerRows[0].price'], '');
  assert.equal(page.data.activePriceInput, '');
  assert.equal(page.data.priceDrawerRows[0].price, '');
  assert.equal(page.data.quickPriceFocus, true, '清空后保持键盘焦点');
  assert.equal(page.data.priceDrawerFilledCount, 0);
  page.setData = originalSetData;

  page.editPriceDrawerPrice({ currentTarget: { dataset: { line: 'line-a' } }, detail: { value: '8.5' } });
  page.confirmAndNextPriceRow();
  assert.equal(page.data.activePriceLineId, 'line-b');
  page.editPriceDrawerPrice({ currentTarget: { dataset: { line: 'line-b' } }, detail: { value: '9.9' } });
  assert.equal(page.nextUnpriced(page.data.priceDrawerRows, 0, 1), -1, '已填完所有行，下一次键盘确认应保存');
  await page.confirmAndNextPriceRow();
  assert.equal(puts.length, 1, '最后一项直接触发 PUT 保存单价');
  assert.equal(puts[0].customers[0].items[0].price, '8.5');
  assert.equal(puts[0].customers[0].items[1].price, '9.9');

  const wxml = fs.readFileSync(require.resolve('../code/dist/pages/agent/index.wxml'), 'utf8');
  assert.ok(wxml.includes('catchtap="clearQuickPriceInput"'));
  assert.ok(wxml.includes('bindblur="onQuickPriceBlur"'));
  assert.ok(wxml.includes('bindtap="saveNextPrice">保存并下一条'));
  assert.ok(wxml.includes("保存已填价格（' + priceDrawerFilledCount + ' 项）"));
});

test('7.1-polish-2A clears the delivery price, promotes the delivery buttons and omits long change logs', async t => {
  const draft = order();
  const { page, pageFor, event, setTurns, setConfirmed } = setup(t, draft);
  const delivery = pageFor('trip-delivery');
  delivery.token = 'a'.repeat(43);
  delivery.setData({ sheet: { tripId: draft.id, reviewed: false, lines: [] },
    fieldEdit: { id: 'line-a', receivedQuantity: '2', price: '82.00', rememberRegular: true } });
  delivery.clearDeliveryPrice();
  assert.equal(delivery.data.fieldEdit.price, '');
  assert.equal(delivery.data.fieldEdit.rememberRegular, false, '清空单价时同步复位熟客价勾选');
  assert.equal(delivery.data.deliveryPriceFocus, true);
  delivery.onDeliveryPriceBlur();
  assert.equal(delivery.data.deliveryPriceFocus, false);

  const changes = Array.from({ length: 8 }, (_, index) => event('change', { lines: [`老王 货品${index} +1 箱`] }));
  const turn = { id: 'long-turn', text: '记了八样', materialIds: [], revision: draft.revision, status: 'completed',
    events: [...changes, event('end', { status: 'completed', text: '订单本已更新。', revision: draft.revision })] };
  setTurns([turn]);
  await page.onShow();
  await page.login();
  assert.equal(page.data.turns[0].canUndo, true);
  assert.equal(page.data.undoTurnId, 'long-turn');
  assert.equal(page.data.turns[0].changes.length, 8);

  setConfirmed(true);
  await page.onShow();
  assert.equal(page.data.undoTurnId, '', '出单后不可撤回');

  const read = file => fs.readFileSync(require.resolve(`../code/dist/${file}`), 'utf8');
  const agentWxml = read('pages/agent/index.wxml');
  const deliveryWxml = read('pages/trip-delivery/index.wxml');
  assert.ok(agentWxml.includes("deliverySummary && deliverySummary.allDelivered ? 'pill-btn-ghost' : 'pill-btn-primary'"),
    '送货中未送完时送货单为顶部主色');
  assert.ok(agentWxml.includes("deliverySummary && deliverySummary.allDelivered ? 'pill-btn-primary' : 'pill-btn-ghost'"),
    '全部送达后开始下一趟升主色');
  assert.ok(agentWxml.includes("deliverySummary && deliverySummary.allDelivered ? 'card-btn-secondary' : 'card-btn-primary'}}\" bindtap=\"openDelivery\""),
    '空对话送货引导卡未全部送达时去送货单为主色');
  assert.ok(agentWxml.includes('class="card-btn-secondary ir" bindtap="openDelivery"'), '出单回执直达送货单');
  assert.doesNotMatch(agentWxml, /整理过程明细|收起明细|turn.showChangeList/);
  assert.ok(agentWxml.includes('展开 ▾') && agentWxml.includes('收起 ▴'));
  assert.ok(agentWxml.includes('bindtap="toggleTurnChanges"'));
  assert.ok(deliveryWxml.includes('focus="{{deliveryPriceFocus}}"'));
  assert.ok(deliveryWxml.includes('bindblur="onDeliveryPriceBlur"'));
  assert.ok(deliveryWxml.includes('catchtap="clearDeliveryPrice"'));
});

test('7.1-polish-2A clears stale notice on confirm and lets temporary notices expire after four seconds', async t => {
  const draft = order();
  const { page, handle, setConfirmed } = setup(t, draft);
  global.wx.showToast = () => {};
  await page.onShow();
  await page.login();

  page.setData({ orderSheetOpen: true, sheetPreview: { id: 'pre-1' } });
  page.setTempNotice('刚选好的熟客价已更新');
  assert.equal(page.data.notice, '刚选好的熟客价已更新');
  handle(request => {
    if (request.path !== '/trips/confirm') return false;
    setConfirmed(true, 'pre-1');
    request.ok({ picking: [] });
    return true;
  });
  await page.confirmSheetPreview();
  assert.equal(page.data.notice, '', '确认出单后清空旧提示');

  page.setTempNotice('四秒后自动消失');
  assert.equal(page.data.notice, '四秒后自动消失');
  await new Promise(resolve => setTimeout(resolve, 4100));
  assert.equal(page.data.notice, '', '瞬态提示 4 秒后自动清除');
});

test('7.1-polish-2B guards button centering and digit input spacing across delivery MVP pages', () => {
  const read = file => fs.readFileSync(require.resolve(`../code/dist/${file}`), 'utf8');
  const escape = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pages = ['agent', 'customers', 'trip-delivery', 'trip-picking', 'history', 'profile', 'catalog', 'workspace'];
  const violations = [];
  for (const name of pages) {
    const wxml = read(`pages/${name}/index.wxml`).replace(/<!--[\s\S]*?-->/g, '');
    const wxss = read('app.wxss') + read(`pages/${name}/index.wxss`);
    const staticButtonClasses = new Set();
    for (const tag of wxml.match(/<button\b[^>]*>/g) ?? []) {
      const attribute = /class\s*=\s*["']([^"']*)["']/.exec(tag);
      if (!attribute) continue;
      for (const token of attribute[1].replace(/\{\{[\s\S]*?\}\}/g, ' ').trim().split(/\s+/)) {
        if (/^[A-Za-z_][\w-]*$/.test(token)) staticButtonClasses.add(token);
      }
    }
    const rules = [...wxss.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(match => ({ selector: match[1], body: match[2] }));
    for (const className of staticButtonClasses) {
      for (const rule of rules) {
        if (!new RegExp(`\\.${escape(className)}(?![\\w-])`).test(rule.selector)) continue;
        if (!/line-height:\s*1(?:\.0+)?\s*;/.test(rule.body)) continue;
        if (!/(?:^|[;{\s])height\s*:/.test(rule.body)) continue;
        if (!/display:\s*(?:inline-)?flex\s*;/.test(rule.body)) {
          violations.push(`${name}: .${className} 固定高度且 line-height:1 时必须显式 display:flex`);
        }
      }
    }
  }
  assert.deepEqual(violations, []);

  const digitFiles = ['agent/index.wxml', 'customers/index.wxml', 'catalog/index.wxml', 'trip-delivery/index.wxml', 'workspace/sheet.wxml'];
  for (const file of digitFiles) {
    const wxml = read(`pages/${file}`).replace(/<!--[\s\S]*?-->/g, '');
    for (const tag of wxml.match(/<input\b[^>]*>/g) ?? []) {
      if (/type\s*=\s*["']digit["']/.test(tag)) {
        assert.match(tag, /cursor-spacing\s*=\s*["']\d+["']/, `${file} 的 digit 输入框缺少 cursor-spacing`);
      }
    }
  }

  const customersWxml = read('pages/customers/index.wxml');
  for (const tag of customersWxml.match(/<input\b[^>]*>/g) ?? []) {
    assert.match(tag, /cursor-spacing\s*=/, '熟客档案页所有输入框都要给键盘留间距');
  }
});

test('7.1-polish-2B clears the regular price input and keeps the keyboard open', async t => {
  const { pageFor, handle } = setup(t, order());
  const page = pageFor('customers');
  agentSession.token = token;
  handle(request => {
    if (request.path !== '/customers/c1') return false;
    request.ok({ customer: { id: 'c1', name: '王记餐饮' }, aliases: [], recentHistory: [],
      regularPrices: [{ id: 'p1', catalogVariantId: 'v1', product: '水饺', brand: '安井',
        specification: '1kg', unit: '箱', priceCents: 17500, updatedAt: '2026-11-20T12:00:00.000Z',
        catalogPriceCents: 19000, catalogStatus: 'active' }] });
    return true;
  });
  page.resetAccount();
  await page.readDetail('c1');
  page.openEditPrice(tap({ id: 'p1' }));
  assert.equal(page.data.priceModalOpen, true);
  assert.equal(page.data.priceValue, '175.00');
  assert.equal(page.data.priceValueFocus, false, '打开弹窗时不主动弹出键盘');

  page.clearPriceValue();
  assert.equal(page.data.priceValue, '');
  assert.equal(page.data.priceError, '');
  assert.equal(page.data.priceValueFocus, true, '清空后保持输入焦点，数字键盘不收起');

  page.onPriceValueBlur();
  assert.equal(page.data.priceValueFocus, false);

  page.setData({ priceValue: '168', priceValueFocus: true, busy: true });
  page.clearPriceValue();
  assert.equal(page.data.priceValue, '168', '保存中不允许清空熟客单价');
  page.setData({ busy: false });
  page.closePriceModal();
  assert.equal(page.data.priceValueFocus, false);

  const read = file => fs.readFileSync(require.resolve(`../code/dist/${file}`), 'utf8');
  const appWxss = read('app.wxss');
  const pageWxml = read('pages/customers/index.wxml');
  const pageWxss = read('pages/customers/index.wxss');
  assert.ok(pageWxml.includes('catchtap="clearPriceValue"'));
  assert.ok(pageWxml.includes('bindconfirm="savePrice"'));
  assert.ok(pageWxml.includes('focus="{{priceValueFocus}}"'));
  assert.match(pageWxml, /class="btn-secondary modal-close"/);
  assert.match(appWxss, /\.btn-primary, \.btn-secondary,[^{]+\{[^}]*display: flex;[^}]*align-items: center;[^}]*justify-content: center;/);
  assert.match(wxssRule(appWxss, '.modal-close'), /width: 128rpx; height: var\(--tap-card-btn\)/);
  assert.match(appWxss, /\.input-clear-btn\s*\{[^}]*width:\s*72rpx[^}]*height:\s*72rpx/);
  assert.equal(/\.input-clear-btn\s*\{/.test(pageWxss), false, '熟客页不再局部重复定义旧 .input-clear-btn');
});

// ---- 7.1-r3-2 对话缩略图修复、横向缩略图条与常驻清除本趟 ----

function wxssRule(wxss, selector) {
  const rules = wxss.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g);
  const matches = [...rules].filter(([, group]) => group.split(',').some(item => item.trim() === selector));
  assert.ok(matches.length, '缺少样式 ' + selector);
  return matches.map(([, , body]) => body).join('\n');
}

test('气泡可整块看图，核对题和待发区仍保留缩略图与坏图恢复', () => {
  const read = file => fs.readFileSync(require.resolve(`../code/dist/${file}`), 'utf8');
  const wxss = read('pages/agent/index.wxss');
  const wxml = read('pages/agent/index.wxml');
  assert.match(wxml, /aria-label="查看本轮 .*张订单截图原图"/);
  assert.ok(wxml.includes('bindtap="previewTurnPictures"'));
  assert.doesNotMatch(wxml + wxss, /pics-grid|bubble-pics|toggleTurnPictures/);
  for (const image of ['unnamed-thumb-image', 'thumb-image']) {
    assert.ok(wxml.includes(`class="${image}"`), `缺少 ${image}`);
  }
  assert.ok(wxml.includes('binderror="onThumbError"'), '待补店名与缩略图条统一挂接坏图自愈');
});

test('7.1-r3-2 revives a failed thumbnail on manual preview and heals a broken image only once', async t => {
  const draft = order();
  const { page, setTurns } = setup(t, draft);
  const attempts = {};
  const downloads = [];
  const previews = [];
  Object.assign(global.wx, {
    downloadFile: request => {
      const id = /materials\/([^/]+)\/content/.exec(request.url)?.[1] ?? 'unknown';
      downloads.push(id);
      attempts[id] = (attempts[id] || 0) + 1;
      const attempt = attempts[id];
      setTimeout(() => {
        if (id === 'm-manual' && attempt === 1) request.fail({ errMsg: 'downloadFile:fail offline' });
        else request.success({ statusCode: 200, tempFilePath: `/tmp/${id}-${attempt}.jpg` });
      }, 1);
    },
    previewImage: spec => previews.push(spec),
  });
  const turn = { id: 'turn-r3-pics', text: '', materialIds: ['m-manual', 'm-heal'], revision: draft.revision,
    status: 'completed', events: [{ seq: 1, kind: 'end',
      payload: { status: 'completed', text: '', revision: draft.revision } }] };
  setTurns([turn]);
  await page.onShow();
  await page.login();
  await until(() => page.thumbFailures.has('m-manual') && page.data.materialThumbs['m-heal']);
  assert.equal(attempts['m-manual'], 1, '自动批量加载失败后不反复死拉');

  await page.previewThumb(tap({ group: turn.id, id: 'm-manual' }));
  assert.equal(attempts['m-manual'], 2, '用户主动点图允许清除失败标记重新下载');
  assert.equal(page.data.materialThumbs['m-manual'], '/tmp/m-manual-2.jpg');
  assert.equal(page.thumbFailures.has('m-manual'), false);
  assert.equal(previews.at(-1).current, '/tmp/m-manual-2.jpg');

  page.onThumbError({ currentTarget: { dataset: { id: 'm-heal' } } });
  await until(() => page.data.materialThumbs['m-heal'] === '/tmp/m-heal-2.jpg');
  assert.equal(attempts['m-heal'], 2, '坏路径被清掉后自动重拉一次');
  assert.equal(downloads.filter(id => id === 'm-heal').length, 2);
  page.onThumbError({ currentTarget: { dataset: { id: 'm-heal' } } });
  await settle();
  assert.equal(attempts['m-heal'], 2, '同一张图最多自愈 1 次，不进入死循环');
});

test('7.1-r3-2 keeps loaded thumbnails when the same trip switches from recording to delivery', async t => {
  const draft = order();
  const { page, setTurns, setConfirmed, setDraft } = setup(t, draft);
  Object.assign(global.wx, {
    downloadFile: request => {
      const id = /materials\/([^/]+)\/content/.exec(request.url)?.[1] ?? 'unknown';
      setTimeout(() => request.success({ statusCode: 200, tempFilePath: `/tmp/${id}.jpg` }), 1);
    },
  });
  setTurns([{ id: 'turn-keep', text: '', materialIds: ['m-keep'], revision: draft.revision,
    status: 'completed', events: [{ seq: 1, kind: 'end',
      payload: { status: 'completed', text: '', revision: draft.revision } }] }]);
  await page.onShow();
  await page.login();
  await until(() => page.data.materialThumbs['m-keep']);
  const before = { ...page.data.materialThumbs };

  setConfirmed(true);
  await page.onShow();
  assert.equal(page.data.confirmed, true);
  assert.deepEqual(page.data.materialThumbs, before, '本趟出单切送货态保留缩略图，气泡图不闪烁重下');

  setDraft({ ...emptyTrip(() => 'draft-next-trip'), revision: 0 });
  setTurns([]);
  setConfirmed(false);
  await page.onShow();
  assert.deepEqual(page.data.materialThumbs, {}, '换趟后丢弃上一趟缩略图');
});

test('7.1-r3-2 clears local-only input without a modal and keeps 清除本趟 / 开始下一趟 always reachable', async t => {
  const blank = emptyTrip(() => 'draft-blank');
  // setup 需要一张可预览的草稿造卡片；进页面前先换成空白草稿，验证真空白录单态。
  const { page, requests, handle, setTurns, setDraft } = setup(t, order());
  setDraft(blank);
  const modals = [];
  const toasts = [];
  global.wx.showModal = spec => { modals.push(spec); };
  global.wx.showToast = spec => toasts.push(spec);
  const emptyCustomers = [{ id: 'd', customer: '',
    items: [{ id: 'l', product: '', brand: '', specification: '', unit: '箱', quantity: '', price: '' }] }];
  let clearCalls = 0;
  handle(request => {
    if (!/^\/drafts\/[^/]+\/clear$/.test(request.path)) return false;
    clearCalls += 1;
    const next = { id: `draft-fresh-${clearCalls}`, revision: 0, customers: emptyCustomers };
    setDraft(next);
    setTurns([]);
    request.ok({ draft: next });
    return true;
  });
  await page.onShow();
  await page.login();
  assert.equal(page.data.canClearTrip, false, '空白录单态清除按钮置灰');
  assert.equal(page.data.draftSummary.hasLines, false);

  page.editText({ detail: { value: '老王两箱水饺' } });
  assert.equal(page.data.canClearTrip, true, '只有输入框文字也能清除本趟');
  page.confirmClearDraft();
  await settle();
  assert.equal(modals.length, 0, '仅有输入文字不弹确认框');
  assert.equal(clearCalls, 0, '纯本地文字不请求服务端清除');
  assert.equal(page.data.text, '');
  assert.equal(page.data.canClearTrip, false);
  assert.equal(toasts.at(-1).title, '已清除本趟记录');

  page.setData({ attachments: [{ id: 'm-pending', name: '待发.png', thumbPath: '/tmp/待发.jpg' }] });
  page.syncCanClearTrip();
  assert.equal(page.data.canClearTrip, true, '只有待发图也能清除本趟');
  page.confirmClearDraft();
  await settle();
  assert.equal(modals.length, 0, '待发图没有对话或货品时同样不弹确认框');
  assert.deepEqual(page.data.attachments, []);
  assert.equal(page.data.canClearTrip, false);
  assert.equal(clearCalls, 1, '已传到服务端的待发材料仍要调用服务端清除');
  assert.equal(page.draft.id, 'draft-fresh-1', '清除后换发全新 draft_id');

  // 有服务端对话记录时先二次确认，确认后才请求清除并换发新 draft_id。
  setTurns([{ id: 'turn-r3-clear', text: '老王两箱水饺', materialIds: [], revision: page.draft.revision,
    status: 'completed', events: [{ seq: 1, kind: 'end',
      payload: { status: 'completed', text: '已记下', revision: page.draft.revision } }] }]);
  await page.onShow();
  assert.equal(page.data.canClearTrip, true, '有对话记录时可清除本趟');
  page.setData({ text: '残留草稿文字',
    attachments: [{ id: 'm-left', name: '残留.png', thumbPath: '/tmp/残留.jpg' }] });
  page.confirmClearDraft();
  const modal = modals.at(-1);
  assert.ok(modal, '有服务端记录时必须二次确认');
  assert.equal(modal.title, '清除本趟全部记录');
  assert.equal(modal.content, '将清除当前全部对话记录并回到空白录单页，确定清除吗？');
  assert.equal(modal.confirmText, '确认清除');
  assert.ok(modal.confirmText.length <= 4);
  assert.equal(clearCalls, 1, '未确认前不得请求服务端清除');
  modal.success({ confirm: true });
  await settle();
  assert.equal(clearCalls, 2, '确认后请求服务端清除');
  assert.equal(requests.filter(entry => entry.path === '/drafts/draft-fresh-1/clear').length, 1);
  assert.equal(page.draft.id, 'draft-fresh-2', '清除后换发全新 draft_id');
  assert.deepEqual(page.data.turns, [], '对话清空回默认欢迎态');
  assert.equal(page.data.text, '');
  assert.deepEqual(page.data.attachments, []);
  assert.deepEqual(page.data.uploadQueue, []);
  assert.equal(page.data.canClearTrip, false);

  const wxml = fs.readFileSync(require.resolve('../code/dist/pages/agent/index.wxml'), 'utf8');
  assert.ok(wxml.includes('disabled="{{!canClearTrip || busy || polling}}"'), '常驻清除按钮在无效态置灰');
  assert.ok(wxml.includes('bindtap="confirmClearDraft">清除本趟</button>'), '录单态顶部常驻清除本趟');
  assert.ok(wxml.includes('bindtap="nextTrip">开始下一趟</button>'), '送货态顶部常驻开始下一趟');
  assert.ok(wxml.includes('bindtap="openDelivery">送货单 ›</button>'), '送货态顶部同时保留送货单入口');
  assert.ok(wxml.includes('>清除本趟</button>'), '订单本抽屉文案同步为清除本趟');
});

// ---- 7.1-r3-3 订单本红色应收金额、键盘避让与熟客档案错位修复 ----

test('7.1-r3-3 marks due totals in red, keeps pending amber and splits source tag colors', () => {
  const read = file => fs.readFileSync(require.resolve(`../code/dist/${file}`), 'utf8');
  const wxml = read('pages/agent/index.wxml').replace(/<!--[\s\S]*?-->/g, '');
  const wxss = read('pages/agent/index.wxss');

  assert.ok(wxml.includes('class="sheet-customer-due"'), '门店头部应收金额行必须存在');
  assert.ok(wxml.includes('class="sheet-customer-due-label">应收金额</text>'), '门店头部显式写出应收金额');
  assert.ok(wxml.includes('本店应收金额（{{customer.lineCount}} 样）'), '长单底部汇总改为本店应收金额');
  assert.ok(wxml.includes('class="sheet-customer-total num pending-price"'), '全店缺价仍走琥珀色待填价');
  assert.ok(wxml.includes('class="sheet-shop-due-label">应收金额</text>'), '预览页单店抬头显式写出应收金额');
  assert.ok(/class="sheet-customer-foot-amount num \{\{customer\.allPending \? 'pending-price' : ''\}\}"/.test(wxml),
    '底部汇总金额仅在缺价时使用待填价色');

  assert.match(wxssRule(wxss, '.sheet-customer-due-label'), /color:\s*var\(--danger\)/);
  assert.match(wxssRule(wxss, '.sheet-customer-due-label'), /font-size:\s*28rpx/);
  assert.match(wxssRule(wxss, '.sheet-customer-total'), /color:\s*var\(--danger\)/);
  assert.match(wxssRule(wxss, '.sheet-customer-total'), /font-size:\s*38rpx/);
  assert.match(wxssRule(wxss, '.sheet-customer-total.pending-price'), /color:\s*var\(--warning\)/);
  assert.match(wxssRule(wxss, '.sheet-customer-foot-label'), /font-size:\s*30rpx/);
  assert.match(wxssRule(wxss, '.sheet-customer-foot-amount'), /color:\s*var\(--danger\)/);
  assert.match(wxssRule(wxss, '.sheet-customer-foot-amount'), /font-size:\s*36rpx/);
  assert.match(wxssRule(wxss, '.sheet-customer-foot-amount.pending-price'), /color:\s*var\(--warning\)/);
  assert.match(wxssRule(wxss, '.sheet-shop-due-label'), /color:\s*var\(--danger\)/);
  assert.match(wxssRule(wxss, '.sheet-shop-due-label'), /font-size:\s*28rpx/);
  assert.match(wxssRule(wxss, '.sheet-shop-total'), /color:\s*var\(--danger\)/);
  assert.match(wxssRule(wxss, '.sheet-shop-total'), /font-size:\s*36rpx/);
  assert.match(wxssRule(wxss, '.sheet-shop-total.pending-price'), /color:\s*var\(--warning\)/);
  assert.ok(wxml.includes("orderSheetTab === 'all' && canClearTrip"), '仅在订单本全览允许清除本趟');
  assert.equal((wxml.match(/bindtap="confirmClearDraft"/g) || []).length, 1);
  assert.ok(wxml.indexOf('bindtap="confirmClearDraft"') > wxml.indexOf('order-sheet-mask'));

  const history = wxssRule(wxss, '.price-tag-history');
  assert.match(history, /background:\s*#EFF6FF/, '熟客价标签用浅靛蓝底');
  assert.match(history, /color:\s*#1D4ED8/, '熟客价标签用靛蓝字');
  const manual = wxssRule(wxss, '.price-tag-manual');
  assert.match(manual, /background:\s*#F5F3FF/, '手改价标签用浅紫罗兰底');
  assert.match(manual, /color:\s*#6D28D9/, '手改价标签用紫罗兰字');
  assert.match(wxssRule(wxss, '.price-origin-plain'), /color:\s*var\(--ink-3\)/, '库内默认原价保持浅灰纯字');
  assert.equal(/background/.test(wxssRule(wxss, '.price-origin-plain')), false, '库内默认原价不加底框');
});

test('7.1-r3-3 moves the remember row above the price input and dodges the keyboard', async t => {
  const read = file => fs.readFileSync(require.resolve(`../code/dist/${file}`), 'utf8');
  const wxml = read('pages/agent/index.wxml').replace(/<!--[\s\S]*?-->/g, '');
  const rememberIndex = wxml.indexOf('price-edit-remember');
  const inputBoxIndex = wxml.indexOf('price-edit-input-box');
  assert.ok(rememberIndex >= 0 && inputBoxIndex >= 0);
  assert.ok(rememberIndex < inputBoxIndex, '记住熟客价勾选行必须排在单价输入框之前，避免键盘遮挡');

  for (const handler of ['onPriceEditKeyboardHeight', 'onCustomerSheetKeyboardHeight']) {
    assert.ok(wxml.includes(`bindkeyboardheightchange="${handler}"`), `缺少 ${handler} 键盘高度监听`);
  }
  const priceInput = /<input[^>]*price-edit-input[\s\S]*?\/>/.exec(wxml)[0];
  assert.match(priceInput, /adjust-position="\{\{false\}\}"/, '改单价输入框禁止原生推页');
  assert.match(priceInput, /cursor-spacing="28"/, '改单价输入框保留兜底间距');
  const nameInput = /<input[^>]*sheet-name-input[\s\S]*?\/>/.exec(wxml)[0];
  assert.match(nameInput, /adjust-position="\{\{false\}\}"/, '补店名输入框禁止原生推页');
  assert.match(nameInput, /cursor-spacing="28"/, '补店名输入框保留兜底间距');
  assert.ok(wxml.includes(`style="{{priceEditKeyboardHeight ? 'margin-bottom: ' + priceEditKeyboardHeight + 'px;' : ''}}"`));
  assert.ok(wxml.includes(`style="{{customerSheetKeyboardHeight ? 'margin-bottom: ' + customerSheetKeyboardHeight + 'px;' : ''}}"`));
  const wxss = read('pages/agent/index.wxss');
  const keyboardPanel = wxssRule(wxss, '.sheet-panel.is-keyboard');
  assert.match(keyboardPanel, /max-height:\s*calc\(100vh - 120rpx\)/, '键盘抬起时面板限高');
  assert.match(keyboardPanel, /overflow-y:\s*auto/, '键盘抬起时面板可纵向滑动');

  const deliveryWxml = read('pages/trip-delivery/index.wxml');
  const inlinePrice = /<input[^>]*class="price-input num"[^>]*>/.exec(deliveryWxml)[0];
  assert.match(inlinePrice, /cursor-spacing="120"/, '送货行内单价输入框要给下方收口按钮留出键盘空间');

  const { page } = setup(t, order());
  agentSession.token = token;
  page.onPriceEditKeyboardHeight({ detail: { height: 268 } });
  assert.equal(page.data.priceEditKeyboardHeight, 268);
  page.onPriceEditBlur();
  assert.equal(page.data.priceEditKeyboardHeight, 0, '输入框失焦后键盘避让归零');
  page.onPriceEditKeyboardHeight({ detail: { height: 268 } });
  page.closePriceEditSheet();
  assert.equal(page.data.priceEditKeyboardHeight, 0, '关闭改单价弹窗后键盘避让归零');

  page.onCustomerSheetKeyboardHeight({ detail: { height: 320 } });
  assert.equal(page.data.customerSheetKeyboardHeight, 320);
  page.closeCustomerSheet();
  assert.equal(page.data.customerSheetKeyboardHeight, 0, '关闭补店名弹窗后键盘避让归零');
  page.onCustomerSheetKeyboardHeight({ detail: {} });
  assert.equal(page.data.customerSheetKeyboardHeight, 0, '异常事件回落到 0');
  page.onPriceEditKeyboardHeight({ detail: { height: -12 } });
  assert.equal(page.data.priceEditKeyboardHeight, 0, '负高度不写入页面');
});

test('7.1-r3-3 guards every btn-* flex:none class with an explicit width across delivery MVP pages', () => {
  const read = file => fs.readFileSync(require.resolve(`../code/dist/${file}`), 'utf8');
  const escape = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pages = ['agent', 'trip-picking', 'trip-delivery', 'history', 'profile', 'customers', 'catalog', 'workspace'];
  const violations = [];
  for (const name of pages) {
    const wxml = read(`pages/${name}/index.wxml`).replace(/<!--[\s\S]*?-->/g, '');
    const wxss = read('app.wxss') + read(`pages/${name}/index.wxss`);
    const rules = [...wxss.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(match => ({ selector: match[1], body: match[2] }));
    for (const tag of wxml.match(/<button\b[^>]*>/g) ?? []) {
      const attribute = /class\s*=\s*["']([^"']*)["']/.exec(tag);
      if (!attribute) continue;
      const tokens = attribute[1].replace(/\{\{[\s\S]*?\}\}/g, ' ').trim().split(/\s+/).filter(Boolean);
      if (!tokens.some(token => /^btn-(primary|secondary|ghost|danger-ghost)$/.test(token))) continue;
      for (const token of tokens) {
        if (!/^[A-Za-z_][\w-]*$/.test(token) || /^btn-/.test(token)) continue;
        for (const rule of rules) {
          if (!new RegExp(`\\.${escape(token)}(?![\\w-])`).test(rule.selector)) continue;
          if (!/(?:^|[;{\s])flex:\s*none(?:\s*;|\s*$)/.test(rule.body)) continue;
          if (/(?:^|[;{\s])width\s*:/.test(rule.body)) continue;
          violations.push(`${name}: .${token} 声明了 flex:none 但缺少显式 width`);
        }
      }
    }
  }
  assert.deepEqual([...new Set(violations)], []);

  const customersWxss = read('pages/customers/index.wxss');
  assert.equal(/\.head-create\b/.test(customersWxss), false, '熟客档案页已移除顶部重复新建按钮样式');
  assert.match(read('pages/customers/index.wxml'), /class="btn-primary bottom-create"/);
  assert.match(read('app.wxss'), /\.btn-primary, [^{]+\{[^}]*width:\s*100%/);
  assert.match(wxssRule(read('app.wxss'), '.bottom-action-bar'), /safe-area-inset-bottom/);
  assert.match(wxssRule(customersWxss, '.section-add'), /width:\s*232rpx/);
  assert.match(wxssRule(customersWxss, '.section-add'), /white-space:\s*nowrap/);
});

test('7.3-2 renders sourceTextExcerpt in unnamed customer card, customer modal, and undo delete', async t => {
  const draft = order();
  const baseLine = { ...draft.customers[0].items[0], brand: '', specification: '', price: '10' };
  const imgCustomerId = draft.customers[0].id;
  Object.assign(draft.customers[0], {
    customer: '',
    sourceMaterialIds: ['m-unnamed-img'],
    items: [{ ...baseLine, id: 'line-img-1', product: '虾滑', quantity: '2', unit: '箱' }],
  });
  delete draft.customers[0].partyId;
  const textCustomerId = 'cust-unnamed-text';
  const excerpt = '酸菜5件、鱼卷2袋、开花肠3袋、虾丸1箱、墨鱼丸2袋';
  draft.customers.push({
    id: textCustomerId,
    customer: '',
    sourceTextExcerpt: excerpt,
    items: [
      { ...baseLine, id: 'line-txt-1', product: '酸菜', quantity: '5', unit: '件' },
      { ...baseLine, id: 'line-txt-2', product: '鱼卷', quantity: '2', unit: '袋' },
    ],
  });

  const { page, setDraft, handle } = setup(t, order());
  let current = draft;
  setDraft(current);
  const puts = [];
  handle(request => {
    if (request.method === 'PUT' && request.path === `/drafts/${draft.id}`) {
      puts.push(request.data);
      current = { ...current, revision: current.revision + 1, customers: request.data.customers };
      setDraft(current);
      request.ok({ draft: current });
      return true;
    }
    return false;
  });

  await page.onShow();
  await page.login();
  assert.equal(page.data.draftSummary.unnamedCustomers.length, 2);
  assert.deepEqual(page.data.draftSummary.unnamedCustomers[0], {
    id: imgCustomerId, label: '第 1 位客户',
    materialIds: ['m-unnamed-img'], itemsSummary: '虾滑 2箱 共 1 样', sourceTextExcerpt: '',
  });
  assert.deepEqual(page.data.draftSummary.unnamedCustomers[1], {
    id: textCustomerId, label: '第 2 位客户',
    materialIds: [], itemsSummary: '酸菜 5件、鱼卷 2袋 共 2 样', sourceTextExcerpt: excerpt,
  });

  page.openCustomerSheet(tap({ customer: textCustomerId }));
  assert.equal(page.data.customerSheet.sourceTextExcerpt, excerpt);
  assert.equal(page.data.customerSheetRender.sourceTextExcerpt, excerpt);
  assert.deepEqual(page.data.customerSheet.materialIds, []);

  // 删除未命名纯文本客户最后一条明细并撤销，应带回 sourceTextExcerpt。
  await page.deleteDraftLine(tap({ customer: textCustomerId, line: 'line-txt-1' }));
  await page.deleteDraftLine(tap({ customer: textCustomerId, line: 'line-txt-2' }));
  assert.equal(page.data.draftSummary.unnamedCustomers.length, 1);
  await page.undoDeleteLine();
  const restored = puts.at(-1).customers.find(entry => entry.id === textCustomerId);
  assert.equal(restored.sourceTextExcerpt, excerpt);
  assert.equal(page.data.draftSummary.unnamedCustomers[1].sourceTextExcerpt, excerpt);

  const wxml = fs.readFileSync(require.resolve('../code/dist/pages/agent/index.wxml'), 'utf8');
  assert.ok(wxml.includes('bindtap="openCustomerSheet"'));
  assert.ok(wxml.includes('原文：{{customerSheetRender.sourceTextExcerpt}}'));
});

test('7.3-3 pending swipe delete preserves unsaved prices and collapses quick bar when no unfilled rows remain', async t => {
  const draft = order();
  const baseLine = { ...draft.customers[0].items[0], brand: '', specification: '', price: null, priceSource: null, catalogStatus: null, priceHint: null };
  const customerId = draft.customers[0].id;
  draft.customers[0].items = [
    { ...baseLine, id: 'p-1', product: '墨鱼丸', quantity: '2', unit: '箱' },
    { ...baseLine, id: 'p-2', product: '开花肠', quantity: '3', unit: '袋' },
    { ...baseLine, id: 'p-3', product: '误录鱼豆腐', quantity: '1', unit: '箱' },
  ];
  const { page, setDraft, handle } = setup(t, draft);
  let current = structuredClone(draft);
  setDraft(current);
  const puts = [];
  handle(request => {
    if (request.method === 'PUT' && request.path === `/drafts/${draft.id}`) {
      puts.push(request.data);
      current = { ...current, revision: current.revision + 1, customers: request.data.customers };
      setDraft(current);
      request.ok({ draft: current });
      return true;
    }
    return false;
  });

  await page.onShow();
  await page.login();
  page.openOrderSheet(tap({ tab: 'pending' }));
  assert.equal(page.data.priceDrawerRows.length, 3);

  // 先在本地填好第 1、2 行单价（未保存），再激活第 3 行进入速填条。
  page.selectPriceDrawerRow(tap({ line: 'p-1' }));
  page.editPriceDrawerPrice({ currentTarget: { dataset: { line: 'p-1' } }, detail: { value: '18.5' } });
  page.selectPriceDrawerRow(tap({ line: 'p-2' }));
  page.editPriceDrawerPrice({ currentTarget: { dataset: { line: 'p-2' } }, detail: { value: '12' } });
  page.selectPriceDrawerRow(tap({ line: 'p-3' }));
  assert.equal(page.data.activePriceLineId, 'p-3');
  assert.equal(page.data.activePriceIndex, 2);
  assert.equal(page.data.priceDrawerFilledCount, 2);
  assert.equal(page.data.priceDrawerDirty, true);

  // 左滑并删除第 3 行。
  const touchAt = clientX => ({ currentTarget: { dataset: { line: 'p-3' } }, touches: [{ clientX, clientY: 36 }] });
  page.onLineTouchStart(touchAt(140));
  page.onLineTouchMove(touchAt(70));
  page.onLineTouchEnd(touchAt(70));
  assert.equal(page.data.swipedLineId, 'p-3');

  await page.deleteDraftLine(tap({ customer: customerId, line: 'p-3' }));
  assert.equal(puts.length, 1);
  assert.deepEqual(puts[0].customers[0].items.map(item => item.id), ['p-1', 'p-2']);
  assert.equal(page.data.swipedLineId, '');
  assert.equal(page.data.priceDrawerRows.length, 2, '仍保留 2 行未保存输入，不误显全部填齐空态');
  assert.equal(page.data.priceDrawerRows[0].price, '18.5');
  assert.equal(page.data.priceDrawerRows[1].price, '12');
  assert.equal(page.data.priceDrawerFilledCount, 2);
  assert.equal(page.data.priceDrawerDirty, true);
  assert.equal(page.data.activePriceLineId, '', '无剩余未填行时平稳收起速填条');
  assert.equal(page.data.activePriceRow, null);
  assert.equal(page.data.activePriceIndex, -1);
  assert.ok(page.data.undoDeleteBar);
  assert.match(page.data.undoDeleteBar.text, /误录鱼豆腐/);
});

test('7.3-3 pending swipe delete advances cursor, wraps around, updates non-active index, and keeps showSpec open', async t => {
  const draft = order();
  const baseLine = { ...draft.customers[0].items[0], brand: '', specification: '', price: null, priceSource: null, catalogStatus: null, priceHint: null };
  const customerId = draft.customers[0].id;
  draft.customers[0].items = [
    { ...baseLine, id: 'r-1', product: '鱼卷', quantity: '2', unit: '袋' },
    { ...baseLine, id: 'r-2', product: '蟹棒', quantity: '3', unit: '袋' },
    { ...baseLine, id: 'r-3', product: '甜不辣', quantity: '4', unit: '袋' },
    { ...baseLine, id: 'r-4', product: '撒尿牛丸', quantity: '1', unit: '箱' },
  ];
  const { page, setDraft, handle } = setup(t, draft);
  let current = structuredClone(draft);
  setDraft(current);
  handle(request => {
    if (request.method === 'PUT' && request.path === `/drafts/${draft.id}`) {
      current = { ...current, revision: current.revision + 1, customers: request.data.customers };
      setDraft(current);
      request.ok({ draft: current });
      return true;
    }
    return false;
  });

  await page.onShow();
  await page.login();
  page.openOrderSheet(tap({ tab: 'pending' }));

  // 激活第 2 行，同时展开第 4 行单位/规格编辑态。
  page.selectPriceDrawerRow(tap({ line: 'r-2' }));
  page.toggleDrawerSpec(tap({ line: 'r-4' }));
  assert.equal(page.data.activePriceLineId, 'r-2');
  assert.equal(page.data.activePriceIndex, 1);
  assert.equal(page.data.priceDrawerRows[3].showSpec, true);

  // 删除当前激活的第 2 行：速填条顺延到原第 3 行（新索引 1），第 4 行 showSpec 保持展开。
  await page.deleteDraftLine(tap({ customer: customerId, line: 'r-2' }));
  assert.deepEqual(page.data.priceDrawerRows.map(row => row.lineId), ['r-1', 'r-3', 'r-4']);
  assert.equal(page.data.activePriceLineId, 'r-3');
  assert.equal(page.data.activePriceIndex, 1);
  assert.equal(page.data.activePriceRow.lineId, 'r-3');
  assert.equal(page.data.activePriceInput, '');
  assert.equal(page.data.priceDrawerFocusId, 'pf-r-3');
  assert.equal(page.data.priceDrawerRows[2].showSpec, true, '第 4 行 showSpec 展开态须保留');

  // 给当前激活行 r-3 填个本地单价并模拟失焦，再删掉前面非激活的 r-1：索引应更新为 0 且输入值一致。
  page.editPriceDrawerPrice({ currentTarget: { dataset: { line: 'r-3' } }, detail: { value: '26' } });
  page.onQuickPriceBlur();
  assert.equal(page.data.quickPriceFocus, false);
  await page.deleteDraftLine(tap({ customer: customerId, line: 'r-1' }));
  assert.deepEqual(page.data.priceDrawerRows.map(row => row.lineId), ['r-3', 'r-4']);
  assert.equal(page.data.activePriceLineId, 'r-3');
  assert.equal(page.data.activePriceIndex, 0);
  assert.equal(page.data.activePriceInput, '26');
  assert.equal(page.data.priceDrawerRows[1].showSpec, true);

  // 把 r-3 清空并激活末尾 r-4 后删掉 r-4：游标应从头绕回选中 r-3。
  page.editPriceDrawerPrice({ currentTarget: { dataset: { line: 'r-3' } }, detail: { value: '' } });
  page.selectPriceDrawerRow(tap({ line: 'r-4' }));
  assert.equal(page.data.activePriceLineId, 'r-4');
  assert.equal(page.data.activePriceIndex, 1);
  await page.deleteDraftLine(tap({ customer: customerId, line: 'r-4' }));
  assert.deepEqual(page.data.priceDrawerRows.map(row => row.lineId), ['r-3']);
  assert.equal(page.data.activePriceLineId, 'r-3');
  assert.equal(page.data.activePriceIndex, 0);
  assert.equal(page.data.activePriceRow.lineId, 'r-3');
});

test('7.3-3 collapses swipe instead of firing row actions when swiped open', async t => {
  const draft = order();
  const baseLine = { ...draft.customers[0].items[0], brand: '', specification: '', price: null, priceSource: null, catalogStatus: null,
    priceHint: '库内同款有 袋 ¥15.00，当前单位 箱 未自动带价' };
  draft.customers[0].items = [
    { ...baseLine, id: 's-1', product: '鸡米花', quantity: '2', unit: '箱' },
    { ...baseLine, id: 's-2', product: '薯条', quantity: '1', unit: '箱' },
  ];
  const { page } = setup(t, draft);
  let recorderStarted = 0;
  global.wx.getRecorderManager = () => ({
    onStart() {},
    onStop() {},
    onError() {},
    start() { recorderStarted += 1; },
    stop() {},
  });

  await page.onShow();
  await page.login();
  page.openOrderSheet(tap({ tab: 'pending' }));

  const swipeOpen = lineId => {
    const touchAt = clientX => ({ currentTarget: { dataset: { line: lineId } }, touches: [{ clientX, clientY: 20 }] });
    page.onLineTouchStart(touchAt(120));
    page.onLineTouchMove(touchAt(60));
    page.onLineTouchEnd(touchAt(60));
    assert.equal(page.data.swipedLineId, lineId);
  };

  // 左滑态点击「点击填单价」：只收起滑块，不开速填条。
  swipeOpen('s-1');
  page.selectPriceDrawerRow(tap({ line: 's-1' }));
  assert.equal(page.data.swipedLineId, '');
  assert.equal(page.data.activePriceLineId, '');
  assert.equal(page.data.activePriceRow, null);

  // 左滑态点击行内麦克风：只收起滑块，不启动录音。
  swipeOpen('s-1');
  page.toggleRowVoicePrice(tap({ line: 's-1' }));
  assert.equal(page.data.swipedLineId, '');
  assert.equal(page.data.drawerVoicePhase, '');
  assert.equal(recorderStarted, 0);

  // 左滑态点击「改单位/规格」：只收起滑块，不展开。
  swipeOpen('s-1');
  page.toggleDrawerSpec(tap({ line: 's-1' }));
  assert.equal(page.data.swipedLineId, '');
  assert.equal(page.data.priceDrawerRows[0].showSpec, false);

  // 左滑态点击参考价按钮：只收起滑块，不写入单价。
  swipeOpen('s-1');
  page.applyRefPrice(tap({ line: 's-1', value: '15' }));
  assert.equal(page.data.swipedLineId, '');
  assert.equal(page.data.priceDrawerRows[0].price, '');
  assert.equal(page.data.priceDrawerDirty, false);
});

test('7.3-3 undo delete restores pending row cleanly with 4500ms timer and no ghost dirty price', async t => {
  const draft = order();
  const baseLine = { ...draft.customers[0].items[0], brand: '', specification: '', price: null, priceSource: null, catalogStatus: null, priceHint: null };
  const customerId = draft.customers[0].id;
  draft.customers[0].items = [
    { ...baseLine, id: 'u-1', product: '骨肉相连', quantity: '2', unit: '箱' },
    { ...baseLine, id: 'u-2', product: '培根', quantity: '1', unit: '箱' },
  ];
  const { page, setDraft, handle } = setup(t, draft);
  let current = structuredClone(draft);
  setDraft(current);
  handle(request => {
    if (request.method === 'PUT' && request.path === `/drafts/${draft.id}`) {
      current = { ...current, revision: current.revision + 1, customers: request.data.customers };
      setDraft(current);
      request.ok({ draft: current });
      return true;
    }
    return false;
  });

  const delays = [];
  const origSetTimeout = global.setTimeout;
  const origClearTimeout = global.clearTimeout;
  const timers = [];
  global.setTimeout = (fn, ms, ...args) => {
    delays.push(ms);
    const id = origSetTimeout(fn, ms, ...args);
    timers.push(id);
    return id;
  };
  t.after(() => {
    for (const id of timers) origClearTimeout(id);
    global.setTimeout = origSetTimeout;
  });

  await page.onShow();
  await page.login();
  page.openOrderSheet(tap({ tab: 'pending' }));

  // 给 u-1 填临时未保存单价，再左滑删除 u-1。
  page.selectPriceDrawerRow(tap({ line: 'u-1' }));
  page.editPriceDrawerPrice({ currentTarget: { dataset: { line: 'u-1' } }, detail: { value: '33' } });
  assert.equal(page.data.priceDrawerFilledCount, 1);
  assert.equal(page.data.priceDrawerDirty, true);

  await page.deleteDraftLine(tap({ customer: customerId, line: 'u-1' }));
  assert.ok(delays.includes(4500), '撤销条自动收起计时应为 4500ms');
  assert.equal(page.data.draftSummary.pendingCount, 1);
  assert.equal(page.data.priceDrawerRows.length, 1);
  assert.equal(page.data.priceDrawerFilledCount, 0);
  assert.equal(page.data.priceDrawerDirty, false);
  assert.equal(page.data.activePriceLineId, 'u-2', '删除激活行后顺延到剩余未填行 u-2');

  // 点击撤销：u-1 恢复到只看待填价，且按服务端原值（空价）恢复，不残留幽灵脏状态。
  await page.undoDeleteLine();
  assert.equal(page.data.undoDeleteBar, null);
  assert.equal(page.data.draftSummary.pendingCount, 2);
  assert.deepEqual(page.data.priceDrawerRows.map(row => row.lineId), ['u-1', 'u-2']);
  assert.equal(page.data.priceDrawerRows[0].price, '');
  assert.equal(page.data.priceDrawerFilledCount, 0);
  assert.equal(page.data.priceDrawerDirty, false);
});

test('7.3-3 static guard verifies pending drawer swipe structure and styles', () => {
  const read = file => fs.readFileSync(require.resolve(`../code/dist/${file}`), 'utf8');
  const wxml = read('pages/agent/index.wxml');
  const wxss = read('pages/agent/index.wxss');

  const pendingStart = wxml.indexOf("orderSheetTab === 'pending'");
  assert.ok(pendingStart > 0);
  const previewStart = wxml.indexOf("orderSheetStep === 'preview'", pendingStart);
  assert.ok(previewStart > pendingStart);
  const pendingBlock = wxml.slice(pendingStart, previewStart);

  assert.ok(pendingBlock.includes('id="pf-{{row.lineId}}"'), '外层容器保留 pf-{{row.lineId}}');
  assert.ok(pendingBlock.includes('class="swipe-row drawer-swipe-row"'));
  assert.ok(pendingBlock.includes('drawer-swipe-delete'));
  assert.ok(pendingBlock.includes('catchtap="deleteDraftLine"'));
  assert.ok(pendingBlock.includes('class="swipe-content drawer-row'));
  assert.ok(pendingBlock.includes('bindtouchstart="onLineTouchStart"'));
  assert.ok(pendingBlock.includes('bindtouchmove="onLineTouchMove"'));
  assert.ok(pendingBlock.includes('bindtouchend="onLineTouchEnd"'));
  assert.ok(pendingBlock.includes('bindtap="collapseSwipe"'));
  assert.ok(wxml.includes("activePriceRow && priceDrawerRows.length ? 'is-compact' : ''"));

  const wxssNoComments = wxss.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.equal(/\*/.test(wxssNoComments), false, 'WXSS 不得使用通配符 *');
  assert.ok(wxss.includes('.drawer-swipe-row'));
  assert.ok(wxss.includes('.drawer-swipe-row > .drawer-row'));
  assert.ok(wxss.includes('.undo-delete-bar.is-compact'));
});

test('7.3-4 edits normal lines via lineEditSheet with stepper, common units, validation, and price-change feedback', async t => {
  const draft = order();
  const customer = draft.customers[0];
  customer.customer = '丽湾海景';
  customer.items = [
    { ...customer.items[0], id: 'l-reprice', product: '虾丸', brand: '北禾', specification: '500g',
      unit: '袋', quantity: '2', price: '20.00', priceSource: 'manual' },
    { ...customer.items[0], id: 'l-clear', product: '鱼卷', brand: '', specification: '1kg',
      unit: '袋', quantity: '1', price: '15.00', priceSource: 'spoken' },
  ];
  const { page, setDraft, handle } = setup(t, draft);
  let current = structuredClone(draft);
  const puts = [];
  const toasts = [];
  global.wx.showToast = spec => toasts.push(spec);
  setDraft(current);
  handle(request => {
    if (request.method === 'PUT' && request.path === `/drafts/${draft.id}`) {
      puts.push(request.data);
      const nextCustomers = request.data.customers.map(c => ({
        ...c,
        items: c.items.map(item => {
          if (item.id === 'l-reprice' && item.unit === '箱') {
            return { ...item, price: '130.00', priceSource: 'catalog' };
          }
          if (item.id === 'l-clear' && item.unit === '箱') {
            return { ...item, price: null, priceSource: null };
          }
          return item;
        }),
      }));
      current = { ...current, revision: current.revision + 1, customers: nextCustomers };
      setDraft(current);
      request.ok({ draft: current });
      return true;
    }
    return false;
  });

  await page.onShow();
  await page.login();
  page.openOrderSheet(tap({ tab: 'all' }));

  // 1. 左滑态互斥：展开左滑删除时点击左侧仅收起滑块，不弹改货品半弹层
  const touchAt = clientX => ({ currentTarget: { dataset: { line: 'l-reprice' } }, touches: [{ clientX, clientY: 20 }] });
  page.onLineTouchStart(touchAt(120));
  page.onLineTouchMove(touchAt(60));
  page.onLineTouchEnd(touchAt(60));
  assert.equal(page.data.swipedLineId, 'l-reprice');
  page.openLineEditor(tap({ line: 'l-reprice' }));
  assert.equal(page.data.swipedLineId, '');
  assert.equal(page.data.lineEditSheet, null, '左滑态点击只收起左滑不误弹编辑层');

  // 2. 点击正常行打开 lineEditSheet：默认不显示重算提示
  page.openLineEditor(tap({ line: 'l-reprice' }));
  assert.ok(page.data.lineEditSheet);
  assert.equal(page.data.lineEditSheet.lineId, 'l-reprice');
  assert.equal(page.data.lineEditSheet.customerName, '丽湾海景');
  assert.equal(page.data.lineEditSheet.productName, '虾丸');
  assert.equal(page.data.lineEditSheet.quantity, '2');
  assert.equal(page.data.lineEditSheet.unit, '袋');
  assert.equal(page.data.lineEditSheet.specification, '500g');
  assert.equal(page.data.lineEditSheet.minusDisabled, false);
  assert.equal(page.data.lineEditSheet.priceMayRecalculate, false);

  // 步进减到 1 后减号置灰不可再减
  page.stepLineQuantity(tap({ delta: -1 }));
  assert.equal(page.data.lineEditSheet.quantity, '1');
  assert.equal(page.data.lineEditSheet.minusDisabled, true);
  page.stepLineQuantity(tap({ delta: -1 }));
  assert.equal(page.data.lineEditSheet.quantity, '1', '数量下限锁定为 1');

  // 校验非法数量（0 和小数）：报错且不发请求
  page.editLineField({ ...tap({ field: 'quantity' }), detail: { value: '0' } });
  await page.saveLineEdit();
  assert.equal(puts.length, 0);
  assert.match(page.data.lineEditSheet.error, /正整数/);

  page.editLineField({ ...tap({ field: 'quantity' }), detail: { value: '1.5' } });
  await page.saveLineEdit();
  assert.equal(puts.length, 0);
  assert.match(page.data.lineEditSheet.error, /正整数/);

  // 步进加数量（输入回合法值 3 -> +1 得 4），点选常用单位「箱」、改规格「1kg」
  page.editLineField({ ...tap({ field: 'quantity' }), detail: { value: '3' } });
  page.stepLineQuantity(tap({ delta: 1 }));
  assert.equal(page.data.lineEditSheet.quantity, '4');
  assert.equal(page.data.lineEditSheet.priceMayRecalculate, false, '仅改数量不弹重算价提示');

  page.pickCommonUnit(tap({ unit: '箱' }));
  assert.equal(page.data.lineEditSheet.unit, '箱');
  assert.equal(page.data.lineEditSheet.priceMayRecalculate, true, '有价行改单位显示重算提示');
  page.editLineField({ ...tap({ field: 'specification' }), detail: { value: '1kg' } });

  await page.saveLineEdit();
  assert.equal(puts.length, 1);
  const savedItem = puts[0].customers[0].items.find(item => item.id === 'l-reprice');
  assert.deepEqual([savedItem.quantity, savedItem.unit, savedItem.specification], ['4', '箱', '1kg']);
  assert.equal(page.data.lineEditSheet, null);
  assert.equal(toasts.at(-1).title, '已保存，单价已自动更新为 ¥130.00');

  // 3. 修改单位后旧价被清空 -> 弹出「已保存，单位变更请重新填价」
  page.openLineEditor(tap({ line: 'l-clear' }));
  assert.equal(page.data.lineEditSheet.minusDisabled, true);
  page.pickCommonUnit(tap({ unit: '箱' }));
  assert.equal(page.data.lineEditSheet.priceMayRecalculate, true);
  await page.saveLineEdit();
  assert.equal(puts.length, 2);
  assert.equal(toasts.at(-1).title, '已保存，单位变更请重新填价');

  // 4. 仅修改数量（原价不变） -> 弹出「已保存这一行」
  page.openLineEditor(tap({ line: 'l-reprice' }));
  page.stepLineQuantity(tap({ delta: 1 }));
  await page.saveLineEdit();
  assert.equal(puts.length, 3);
  assert.equal(toasts.at(-1).title, '已保存这一行');

  // 5. 键盘避让高度监听与关闭清零
  page.openLineEditor(tap({ line: 'l-reprice' }));
  page.onLineEditKeyboardHeight({ detail: { height: 280 } });
  assert.equal(page.data.lineEditKeyboardHeight, 280);
  page.onLineEditKeyboardHeight({ detail: { height: -10 } });
  assert.equal(page.data.lineEditKeyboardHeight, 0);
  page.onLineEditKeyboardHeight({ detail: { height: 260 } });
  page.closeLineEditSheet();
  assert.equal(page.data.lineEditKeyboardHeight, 0);
});

test('7.3-4 preserves unsaved pending drawer prices when editing a line via lineEditSheet', async t => {
  const draft = order();
  const baseLine = { ...draft.customers[0].items[0], brand: '', specification: '', price: null, priceSource: null, catalogStatus: null, priceHint: null };
  draft.customers[0].items = [
    { ...baseLine, id: 'p-1', product: '水饺', quantity: '2', unit: '箱' },
    { ...baseLine, id: 'p-2', product: '鱼豆腐', quantity: '1', unit: '袋' },
  ];
  const { page, setDraft, handle } = setup(t, draft);
  let current = structuredClone(draft);
  global.wx.showToast = () => {};
  setDraft(current);
  handle(request => {
    if (request.method === 'PUT' && request.path === `/drafts/${draft.id}`) {
      current = { ...current, revision: current.revision + 1, customers: request.data.customers };
      setDraft(current);
      request.ok({ draft: current });
      return true;
    }
    return false;
  });

  await page.onShow();
  await page.login();
  page.openOrderSheet(tap({ tab: 'pending' }));

  // 先给第 1 行填本地未保存单价 88
  page.selectPriceDrawerRow(tap({ line: 'p-1' }));
  page.editPriceDrawerPrice({ currentTarget: { dataset: { line: 'p-1' } }, detail: { value: '88' } });
  assert.equal(page.data.priceDrawerDirty, true);

  // 通过待填价行打开同一 lineEditSheet 改第 2 行的数量、单位、规格并保存
  page.openLineEditor(tap({ line: 'p-2' }));
  assert.equal(page.data.quickPriceFocus, false, '打开改货半弹层时让出速填条焦点');
  page.stepLineQuantity(tap({ delta: 1 }));
  page.pickCommonUnit(tap({ unit: '箱' }));
  page.editLineField({ ...tap({ field: 'specification' }), detail: { value: '500g' } });
  await page.saveLineEdit();

  // 第 1 行未保存单价 88 必须保留，第 2 行同步最新数量/单位/规格
  const row1 = page.data.priceDrawerRows.find(r => r.lineId === 'p-1');
  const row2 = page.data.priceDrawerRows.find(r => r.lineId === 'p-2');
  assert.equal(row1.price, '88');
  assert.equal(row2.quantity, '2');
  assert.equal(row2.inputQuantity, '2');
  assert.equal(row2.inputUnit, '箱');
  assert.equal(row2.inputSpecification, '500g');
  assert.equal(page.data.priceDrawerDirty, true);
});

test('7.3-4 previews origin screenshots from named customer header in order sheet (H3)', async t => {
  const draft = order();
  const namedCustomer = draft.customers[0];
  namedCustomer.customer = '丽湾海景';
  namedCustomer.sourceMaterialIds = ['mat-named-1', 'mat-named-2'];
  const { page, setDraft } = setup(t, draft);
  setDraft(draft);
  const downloads = [];
  const previews = [];
  Object.assign(global.wx, {
    downloadFile: request => {
      downloads.push(request);
      const id = /materials\/([^/]+)\/content/.exec(request.url)?.[1] ?? 'unknown';
      setTimeout(() => request.success({ statusCode: 200, tempFilePath: `/tmp/${id}.jpg` }), 1);
    },
    previewImage: spec => previews.push(spec),
    showToast: () => {},
  });

  await page.onShow();
  await page.login();
  assert.deepEqual(page.data.draftSummary.customers[0].sourceMaterialIds, ['mat-named-1', 'mat-named-2']);

  // 首次点击「原图 (2)」按需拉取并打开双图预览
  await page.previewCustomerOrigin(tap({ customer: namedCustomer.id }));
  assert.equal(downloads.length, 2);
  assert.equal(previews.length, 1);
  assert.equal(previews[0].current, '/tmp/mat-named-1.jpg');
  assert.deepEqual(previews[0].urls, ['/tmp/mat-named-1.jpg', '/tmp/mat-named-2.jpg']);

  // 二次点击命中本地缓存，不再重复下载
  page.previewCustomerOrigin(tap({ customer: namedCustomer.id }));
  assert.equal(downloads.length, 2);
  assert.equal(previews.length, 2);
  assert.deepEqual(previews[1].urls, ['/tmp/mat-named-1.jpg', '/tmp/mat-named-2.jpg']);
});

test('7.3-4 static guard verifies lineEditSheet keyboard avoidance, left/right tap isolation, and origin preview', () => {
  const read = file => fs.readFileSync(require.resolve(`../code/dist/${file}`), 'utf8');
  const wxml = read('pages/agent/index.wxml').replace(/<!--[\s\S]*?-->/g, '');
  const wxss = read('pages/agent/index.wxss');

  // 左右分区点击隔离：左 bindtap="openLineEditor"，右 catchtap="openPriceEditSheet" / catchtap="openOrderSheet"
  assert.ok(wxml.includes('class="draft-line-left" data-line="{{line.id}}" bindtap="openLineEditor"'));
  assert.ok(wxml.includes('catchtap="openOrderSheet"'));
  assert.ok(wxml.includes('catchtap="openPriceEditSheet"'));

  // 门店抬头看原图按钮
  assert.ok(wxml.includes('customer.sourceMaterialIds.length'));
  assert.ok(wxml.includes('catchtap="previewCustomerOrigin"'));

  // 底部改货品信息半弹层与键盘避让
  assert.ok(wxml.includes('lineEditSheetRender'));
  assert.ok(wxml.includes('改货品信息'));
  assert.ok(wxml.includes('修改单位或规格后，保存时将重新匹配单价'));
  assert.ok(wxml.includes(`style="{{lineEditKeyboardHeight ? 'margin-bottom: ' + lineEditKeyboardHeight + 'px;' : ''}}"`));

  const qtyInput = /<input[^>]*line-edit-qty-input[\s\S]*?\/>/.exec(wxml)?.[0] ?? '';
  const unitInput = /<input[^>]*line-edit-unit-input[\s\S]*?\/>/.exec(wxml)?.[0] ?? '';
  const specInput = /<input[^>]*line-edit-spec-input[\s\S]*?\/>/.exec(wxml)?.[0] ?? '';
  for (const [label, tag] of [['数量', qtyInput], ['单位', unitInput], ['规格', specInput]]) {
    assert.ok(tag, `缺少改货弹窗 ${label} 输入框`);
    assert.match(tag, /adjust-position="\{\{false\}\}"/, `改货弹窗 ${label} 输入框缺少 adjust-position={{false}}`);
    assert.match(tag, /cursor-spacing="28"/, `改货弹窗 ${label} 输入框缺少 cursor-spacing="28"`);
    assert.match(tag, /bindkeyboardheightchange="onLineEditKeyboardHeight"/, `改货弹窗 ${label} 输入框缺少键盘高度监听`);
  }

  const wxssNoComments = wxss.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.equal(/\*/.test(wxssNoComments), false, 'WXSS 不得使用通配符 *');
  for (const token of ['.line-edit-panel', '.line-step-btn', '.unit-chips', '.unit-chip.is-active', '.customer-origin-btn']) {
    assert.ok(wxss.includes(token), `缺少 7.3-4 样式 ${token}`);
  }
});

// ---- 7.3-5 全站输入框显眼「× 清空」胶囊与高对比清除统一 ----

test('7.3-5 static guard verifies global clear styles in app.wxss, 5 wide price pills, and no duplicate page clear CSS', () => {
  const read = file => fs.readFileSync(require.resolve(`../code/dist/${file}`), 'utf8');
  const appWxss = read('app.wxss');
  const appNoComments = appWxss.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.equal(/\*/.test(appNoComments), false, 'app.wxss 不得使用通配符 *');

  assert.match(appWxss, /\.input-clear-pill\s*\{[^}]*min-height:\s*56rpx[^}]*background:\s*#E2E8F0[^}]*border:\s*1rpx solid #CBD5E1[^}]*color:\s*#1E293B/,
    'app.wxss 必须定义高对比带字 .input-clear-pill');
  assert.match(appWxss, /\.input-clear-pill:active\s*\{[^}]*background:\s*#CBD5E1[^}]*scale\(0\.96\)/);
  assert.match(appWxss, /\.input-clear-btn\s*\{[^}]*width:\s*72rpx[^}]*height:\s*72rpx/,
    'app.wxss 必须定义 72rpx 触控热区的 .input-clear-btn');
  assert.match(appWxss, /\.input-clear-icon\s*\{[^}]*width:\s*44rpx[^}]*height:\s*44rpx[^}]*background:\s*#64748B[^}]*color:\s*#FFFFFF/,
    'app.wxss 必须定义 44rpx 实心深灰圆白 × 的 .input-clear-icon');
  assert.match(appWxss, /\.input-clear-btn:active\s+\.input-clear-icon\s*\{[^}]*background:\s*#334155/);
  assert.match(appWxss, /\.input-clear-wrap\s*>\s*input\s*\{[^}]*padding-right:\s*76rpx/);

  // 5 处宽单价输入框全部升级为 .input-clear-pill 且包含「清空」文字
  const pillCases = [
    ['pages/agent/index.wxml', 'clearPriceEditInput'],
    ['pages/agent/index.wxml', 'clearQuickPriceInput'],
    ['pages/trip-delivery/index.wxml', 'clearDeliveryPrice'],
    ['pages/customers/index.wxml', 'clearPriceValue'],
    ['pages/workspace/sheet.wxml', 'clearDeliveryPrice'],
  ];
  for (const [file, handler] of pillCases) {
    const wxml = read(file).replace(/<!--[\s\S]*?-->/g, '');
    const pattern = new RegExp(`<view[^>]*class="input-clear-pill"[^>]*aria-label="清空单价"[^>]*catchtap="${handler}"[^>]*>[\\s\\S]*?清空[\\s\\S]*?</view>`);
    assert.match(wxml, pattern, `${file} 的 ${handler} 必须使用带字「× 清空」胶囊 .input-clear-pill`);
  }

  // 四页不再重复定义旧 .input-clear-btn / .input-clear-icon，且宽单价框右侧留足 156rpx
  for (const page of ['agent', 'customers', 'trip-delivery', 'workspace']) {
    const wxss = read(`pages/${page}/index.wxss`);
    assert.equal(/\.input-clear-btn\s*\{/.test(wxss), false, `${page}/index.wxss 不得残留局部 .input-clear-btn`);
    assert.equal(/\.input-clear-icon\s*\{/.test(wxss), false, `${page}/index.wxss 不得残留局部 .input-clear-icon`);
    assert.match(wxss, /padding(?:-right)?:\s*(?:0\s+)?156rpx/, `${page}/index.wxss 宽单价输入框须预留 156rpx 右内边距`);
  }

  // 全站高频输入框清除按钮绑定齐备
  const agentWxml = read('pages/agent/index.wxml');
  for (const handler of ['clearComposerText', 'clearSheetCustomerName',
    'clearLineField', 'clearPriceDrawerField', 'clearActivationCode']) {
    assert.ok(agentWxml.includes(`catchtap="${handler}"`), `agent/index.wxml 缺少清除绑定 ${handler}`);
  }
  const customersWxml = read('pages/customers/index.wxml');
  for (const handler of ['clearSearch', 'clearCreateName', 'clearNewAlias', 'clearPriceSearch', 'clearPriceField']) {
    assert.ok(customersWxml.includes(`catchtap="${handler}"`), `customers/index.wxml 缺少清除绑定 ${handler}`);
  }
  const profileWxml = read('pages/profile/index.wxml');
  assert.ok(profileWxml.includes('catchtap="clearActivationCode"'), 'profile/index.wxml 缺少开通码清除绑定');
});

test('7.3-5 agent clear handlers clear fields cleanly, keep focus, and block when busy', async t => {
  const blank = emptyTrip(() => 'draft-735-blank');
  const { page, setDraft } = setup(t, order());
  setDraft(blank);
  await page.onShow();
  await page.login();

  // 1. 底部聊天输入框 clearComposerText：清理 text / voiceMeta / voiceCorrectionHint 并更新 canClearTrip
  page.voiceMeta = { rawText: '老王三箱水饺', corrected: true };
  page.setData({ text: '老王三箱水饺', voiceCorrectionHint: '已按词表纠偏', focusInput: false });
  page.syncCanClearTrip();
  assert.equal(page.data.canClearTrip, true);

  page.setData({ busy: true });
  page.clearComposerText();
  assert.equal(page.data.text, '老王三箱水饺', 'busy 态点击清除聊天框必须拦截');
  assert.ok(page.voiceMeta, 'busy 态不清理 voiceMeta');

  page.setData({ busy: false });
  page.clearComposerText();
  assert.equal(page.data.text, '');
  assert.equal(page.voiceMeta, null);
  assert.equal(page.data.voiceCorrectionHint, '');
  assert.equal(page.data.focusInput, true);
  assert.equal(page.data.canClearTrip, false);

  // 2. 开通码输入框 clearActivationCode
  page.setData({ activationCode: 'DZ-1234-5678', error: '开通码无效', busy: true });
  page.clearActivationCode();
  assert.equal(page.data.activationCode, 'DZ-1234-5678', 'busy 态不清除开通码');
  page.setData({ busy: false });
  page.clearActivationCode();
  assert.equal(page.data.activationCode, '');
  assert.equal(page.data.error, '');

  // 3. 补店名（弹窗）、改货品弹窗、待填价单位/规格、改单价/速填条 busy 拦截
  const rich = order();
  rich.customers[0].items[0].price = null;
  rich.customers[0].items[0].unit = '箱';
  rich.customers[0].items[0].specification = '1kg';
  const customerId = rich.customers[0].id;
  const lineId = rich.customers[0].items[0].id;
  setDraft(rich);
  await page.reload();

  // 补店名弹窗：清零保持聚焦且不关弹窗
  page.openCustomerSheet(tap({ customer: customerId }));
  page.editSheetCustomerName({ detail: { value: '丽湾海景' } });
  assert.equal(page.data.customerSheet.value, '丽湾海景');
  page.setData({ busy: true });
  page.clearSheetCustomerName();
  assert.equal(page.data.customerSheet.value, '丽湾海景', 'busy 态不清除弹窗店名');
  page.setData({ busy: false });
  page.clearSheetCustomerName();
  assert.ok(page.data.customerSheet, '清空后不得误关弹窗');
  assert.equal(page.data.customerSheet.value, '');
  assert.equal(page.data.inlineCustomerDrafts[customerId], '');
  assert.equal(page.data.customerSheetFocus, true, '清空后保持店名输入框聚焦');
  page.onCustomerSheetBlur();
  assert.equal(page.data.customerSheetFocus, false);
  page.closeCustomerSheet();

  // 改货品信息弹窗：数量/单位/规格分别可一键清空，且 busy 拦截
  page.openLineEditor(tap({ line: lineId }));
  assert.equal(page.data.lineEditSheet.quantity, '2');
  assert.equal(page.data.lineEditSheet.unit, '箱');
  assert.equal(page.data.lineEditSheet.specification, '1kg');
  page.setData({ busy: true });
  page.clearLineField(tap({ field: 'unit' }));
  assert.equal(page.data.lineEditSheet.unit, '箱', 'busy 态不清除改货单位');
  page.setData({ busy: false });
  page.clearLineField(tap({ field: 'quantity' }));
  assert.equal(page.data.lineEditSheet.quantity, '');
  assert.equal(page.data.lineEditSheet.minusDisabled, true);
  page.clearLineField(tap({ field: 'unit' }));
  assert.equal(page.data.lineEditSheet.unit, '');
  page.clearLineField(tap({ field: 'specification' }));
  assert.equal(page.data.lineEditSheet.specification, '');
  assert.ok(page.data.lineEditSheet, '清空字段不得误关改货弹窗');
  page.closeLineEditSheet();

  // 待填价展开单位/规格：单字段路径清空 + busy 拦截
  page.openPriceDrawer(tap({}));
  page.selectPriceDrawerRow(tap({ line: lineId }));
  page.editPriceDrawerPrice({ ...tap({ line: lineId }), detail: { value: '30.00' } });
  page.setData({ busy: true });
  page.clearQuickPriceInput();
  assert.equal(page.data.activePriceInput, '30.00', 'busy 态不清除速填条单价');
  page.clearPriceDrawerField(tap({ line: lineId, field: 'specification' }));
  assert.equal(page.data.priceDrawerRows[0].inputSpecification, '1kg', 'busy 态不清除待填价规格');
  page.setData({ busy: false });

  const patches = [];
  const origSetData = page.setData.bind(page);
  page.setData = patch => { patches.push(patch); origSetData(patch); };
  page.clearPriceDrawerField(tap({ line: lineId, field: 'specification' }));
  page.setData = origSetData;
  const specPatch = patches.at(-1);
  assert.equal(Object.prototype.hasOwnProperty.call(specPatch, 'priceDrawerRows'), false, '单字段路径清空不整组回传');
  assert.equal(specPatch['priceDrawerRows[0].inputSpecification'], '');
  assert.equal(page.data.priceDrawerRows[0].inputSpecification, '');

  // 改单价弹窗 busy 拦截
  page.setData({ priceEditSheet: { draftCustomerId: customerId, lineId, customerName: '王记', productName: '水饺',
    quantity: '2', unit: '箱', price: '30.00', catalogPriceCents: null, catalogPriceText: '', partyId: null,
    originalPriceSource: '', remember: false, forgetRegular: false, error: '', createAndRemember: false,
    openedRevision: rich.revision }, busy: true });
  page.clearPriceEditInput();
  assert.equal(page.data.priceEditSheet.price, '30.00', 'busy 态不清除改单价弹窗');
  page.setData({ busy: false });
});

test('7.3-5 customers and profile clear handlers clear inputs and respect busy guard', async t => {
  const { pageFor, handle } = setup(t, order());
  const customers = pageFor('customers');
  const profile = pageFor('profile');
  agentSession.token = token;
  const searchQueries = [];
  customers.resetAccount();
  handle(request => {
    if (request.path === '/catalog/search') {
      searchQueries.push(request.query.get('q'));
      request.ok({ variants: [] });
      return true;
    }
    return false;
  });

  // 熟客搜索框
  customers.setData({
    customers: [{ id: 'c1', name: '王记餐饮' }, { id: 'c2', name: '丽湾海景' }],
    filteredCustomers: [{ id: 'c2', name: '丽湾海景' }],
    search: '丽湾',
    busy: true,
  });
  customers.clearSearch();
  assert.equal(customers.data.search, '丽湾', 'busy 态不清除熟客搜索');
  customers.setData({ busy: false });
  customers.clearSearch();
  assert.equal(customers.data.search, '');
  assert.equal(customers.data.filteredCustomers.length, 2, '清空搜索恢复全量熟客列表');

  // 新建熟客店名 & 新增叫法
  customers.setData({ createName: '新门店', createError: '重名', newAlias: '老王', aliasInputError: '冲突', busy: true });
  customers.clearCreateName();
  customers.clearNewAlias();
  assert.equal(customers.data.createName, '新门店');
  assert.equal(customers.data.newAlias, '老王');
  customers.setData({ busy: false });
  customers.clearCreateName();
  customers.clearNewAlias();
  assert.equal(customers.data.createName, '');
  assert.equal(customers.data.createError, '');
  assert.equal(customers.data.newAlias, '');
  assert.equal(customers.data.aliasInputError, '');

  // 货品库搜索 & 库外货品四字段
  customers.setData({
    priceSearch: '安井',
    priceProduct: '水饺',
    priceBrand: '安井',
    priceSpecification: '1kg',
    priceUnit: '袋',
    priceError: '请检查',
    busy: true,
  });
  await customers.clearPriceSearch();
  customers.clearPriceField(tap({ field: 'priceProduct' }));
  assert.equal(customers.data.priceSearch, '安井');
  assert.equal(customers.data.priceProduct, '水饺');
  assert.equal(searchQueries.length, 0);

  customers.setData({ busy: false });
  await customers.clearPriceSearch();
  assert.equal(customers.data.priceSearch, '');
  assert.deepEqual(searchQueries, ['']);
  for (const field of ['priceProduct', 'priceBrand', 'priceSpecification', 'priceUnit']) {
    customers.clearPriceField(tap({ field }));
    assert.equal(customers.data[field], '', `应清空 ${field}`);
  }
  assert.equal(customers.data.priceError, '');

  // 我的页开通码输入框
  profile.setData({ activationCode: 'DZ-9999-8888', error: '开通码无效', busy: true });
  profile.clearActivationCode();
  assert.equal(profile.data.activationCode, 'DZ-9999-8888', 'busy 态不清除我的页开通码');
  profile.setData({ busy: false });
  profile.clearActivationCode();
  assert.equal(profile.data.activationCode, '');
  assert.equal(profile.data.error, '');
});

// ---- 7.3 终审 Round-1 P0/P1 定点修补回归 ----

test('7.3-fix P0-1 clears stale unsaved drawer price and regular flag when unit or spec changes via line editor', async t => {
  const draft = order();
  draft.customers[0].partyId = 'party-1';
  const base = { ...draft.customers[0].items[0], brand: '', specification: '500g', price: null,
    priceSource: null, catalogStatus: null, priceHint: null };
  draft.customers[0].items = [
    { ...base, id: 'p-fish', product: '鱼卷', quantity: '2', unit: '袋' },
    { ...base, id: 'p-other', product: '虾丸', quantity: '1', unit: '袋' },
  ];
  const { page, handle, setDraft } = setup(t, draft);
  let current = draft;
  const puts = [];
  const pricePosts = [];
  global.wx.showToast = () => {};
  handle(request => {
    if (request.path === `/drafts/${draft.id}` && request.method === 'PUT') {
      puts.push(request.data);
      current = { ...current, revision: current.revision + 1, customers: request.data.customers };
      setDraft(current);
      request.ok({ draft: current });
      return true;
    }
    if (request.path === '/customers/party-1/prices' && request.method === 'POST') {
      pricePosts.push(request.data);
      request.ok({ price: { id: 'rp-1' } });
      return true;
    }
    return false;
  });

  await page.onShow();
  await page.login();
  page.openPriceDrawer(tap({}));
  page.selectPriceDrawerRow(tap({ line: 'p-fish' }));
  page.editPriceDrawerPrice({ ...tap({ line: 'p-fish' }), detail: { value: '20' } });
  assert.equal(page.data.activePriceRow.rememberRegular, true);
  // 同页另一行也填未保存价格 35（取消默认记住以隔离鱼卷断言），后续必须不受影响
  page.selectPriceDrawerRow(tap({ line: 'p-other' }));
  page.editPriceDrawerPrice({ ...tap({ line: 'p-other' }), detail: { value: '35' } });
  page.toggleQuickPriceRemember();
  page.selectPriceDrawerRow(tap({ line: 'p-fish' }));
  assert.equal(page.data.priceDrawerRows[0].price, '20');
  assert.equal(page.data.priceDrawerRows[0].rememberRegular, true);
  assert.equal(page.data.activePriceInput, '20');

  // 点鱼卷行的「改」把单位由 袋 改成 箱 并保存
  page.openLineEditor(tap({ line: 'p-fish' }));
  page.pickCommonUnit(tap({ unit: '箱' }));
  await page.saveLineEdit();

  // 鱼卷行本地未保存袋价与记住熟客价必须同步清空，另一行 35 完整保留
  const fishRow = page.data.priceDrawerRows.find(row => row.lineId === 'p-fish');
  const otherRow = page.data.priceDrawerRows.find(row => row.lineId === 'p-other');
  assert.equal(fishRow.unit, '箱');
  assert.equal(fishRow.price, '', 'P0-1: 单位变更后必须清空旧单位下未保存单价');
  assert.equal(fishRow.rememberRegular, false, 'P0-1: 单位变更后必须清空记住熟客价勾选');
  assert.equal(page.data.activePriceInput, '', 'P0-1: 速填条当前激活行同步清空');
  assert.equal(otherRow.price, '35', '同抽屉其余未改行未保存单价继续保留');

  // 再次点保存已填价格：只提交虾丸 ¥35，鱼卷仍保持 null 待补价且不误记熟客价
  await page.savePriceDrawer();
  const savedFish = current.customers[0].items.find(item => item.id === 'p-fish');
  const savedOther = current.customers[0].items.find(item => item.id === 'p-other');
  assert.equal(savedFish.unit, '箱');
  assert.equal(savedFish.price, null, 'P0-1: 绝不把旧袋价 ¥20 写成箱价');
  assert.equal(savedOther.price, '35');
  assert.equal(pricePosts.length, 0, 'P0-1: 绝不把旧袋价按新单位记为熟客价');
});

test('7.3-fix P0-2 preserves pending image conflicts in undo snapshot when swipe-deleting a conflicted line', async t => {
  const draft = order();
  const customerId = draft.customers[0].id;
  const lineId = draft.customers[0].items[0].id;
  draft.customers[0].sourceMaterialIds = ['11111111-1111-4111-8111-111111111111'];
  draft.customers[0].items[0].price = null;
  draft.customers[0].items[0].quantity = '2';
  draft.customers[0].items[0].unit = '袋';
  const conflict = {
    id: '22222222-2222-4222-8222-222222222222',
    lineId,
    product: '水饺',
    brand: '安井',
    specification: '500g',
    unit: '袋',
    quantity: '5',
    existingQuantity: '2',
    existingUnit: '袋',
  };
  draft.customers[0].pendingConflicts = [conflict];
  const { page, handle, setDraft } = setup(t, order());
  setDraft(draft);
  let current = draft;
  const puts = [];
  global.wx.showToast = () => {};
  handle(request => {
    if (request.path === `/drafts/${draft.id}` && request.method === 'PUT') {
      puts.push(request.data);
      const nextCustomers = request.data.customers.map(c => ({
        ...c,
        ...(c.items.some(i => i.id === lineId) && c.pendingConflicts?.length ? { pendingConflicts: c.pendingConflicts } : {}),
      }));
      current = { ...current, revision: current.revision + 1, customers: nextCustomers };
      setDraft(current);
      request.ok({ draft: current });
      return true;
    }
    return false;
  });

  await page.onShow();
  await page.login();
  page.openPriceDrawer(tap({}));
  await page.deleteDraftLine(tap({ customer: customerId, line: lineId }));
  assert.deepEqual(page.deletedLine.pendingConflicts, [conflict], '删行快照必须留存该行关联的图片冲突');

  await page.undoDeleteLine();
  const undoBody = puts.at(-1);
  const restoredCustomer = undoBody.customers.find(c => c.id === customerId);
  assert.deepEqual(restoredCustomer.pendingConflicts, [conflict], 'P0-2: 撤销删除必须带回原图片数量冲突');
  assert.equal(page.data.draftSummary.pendingConflicts.length, 1);
});

// ---- 7.3 终审 Round-2 P0/P1 定点修补回归 ----

test('7.3-fix R2-P0-1 clears stale unsaved drawer price and regular flag when unit or spec changes inline in pending drawer', async t => {
  const draft = order();
  draft.customers[0].partyId = 'party-1';
  const base = { ...draft.customers[0].items[0], brand: '', specification: '500g', price: null,
    priceSource: null, catalogStatus: null, priceHint: null };
  draft.customers[0].items = [
    { ...base, id: 'p-fish', product: '鱼卷', quantity: '2', unit: '袋' },
    { ...base, id: 'p-other', product: '虾丸', quantity: '1', unit: '袋' },
  ];
  const { page, handle, setDraft } = setup(t, draft);
  let current = draft;
  const pricePosts = [];
  global.wx.showToast = () => {};
  handle(request => {
    if (request.path === `/drafts/${draft.id}` && request.method === 'PUT') {
      current = { ...current, revision: current.revision + 1, customers: request.data.customers };
      setDraft(current);
      request.ok({ draft: current });
      return true;
    }
    if (request.path === '/customers/party-1/prices' && request.method === 'POST') {
      pricePosts.push(request.data);
      request.ok({ price: { id: 'rp-1' } });
      return true;
    }
    return false;
  });

  await page.onShow();
  await page.login();
  page.openPriceDrawer(tap({}));
  page.selectPriceDrawerRow(tap({ line: 'p-fish' }));
  page.editPriceDrawerPrice({ ...tap({ line: 'p-fish' }), detail: { value: '20' } });
  assert.equal(page.data.activePriceRow.rememberRegular, true);
  // 同页另一行填入未保存价格 35（取消默认记住以隔离鱼卷断言），后续不得受鱼卷改单位影响
  page.selectPriceDrawerRow(tap({ line: 'p-other' }));
  page.editPriceDrawerPrice({ ...tap({ line: 'p-other' }), detail: { value: '35' } });
  page.toggleQuickPriceRemember();
  page.selectPriceDrawerRow(tap({ line: 'p-fish' }));
  assert.equal(page.data.priceDrawerFilledCount, 2);
  assert.equal(page.data.activePriceInput, '20');
  assert.equal(page.data.activePriceRow.rememberRegular, true);

  // 展开鱼卷行内「改单位/规格」，先仅改数量：不得清空单价与记住熟客价
  page.toggleDrawerSpec(tap({ line: 'p-fish' }));
  page.editPriceDrawerField({ ...tap({ line: 'p-fish', field: 'quantity' }), detail: { value: '3' } });
  assert.equal(page.data.priceDrawerRows[0].price, '20', '仅改数量不得清空已填单价');
  assert.equal(page.data.priceDrawerRows[0].rememberRegular, true, '仅改数量不得清空记住熟客价');
  assert.equal(page.data.activePriceInput, '20');

  // 改为新单位「箱」：必须立即清空该行本地 price、rememberRegular 与 activePriceInput，并刷新计数
  page.editPriceDrawerField({ ...tap({ line: 'p-fish', field: 'unit' }), detail: { value: '箱' } });
  const fishRow = page.data.priceDrawerRows.find(row => row.lineId === 'p-fish');
  const otherRow = page.data.priceDrawerRows.find(row => row.lineId === 'p-other');
  assert.equal(fishRow.inputUnit, '箱');
  assert.equal(fishRow.price, '', 'R2-P0-1: 行内改单位必须清空旧袋价');
  assert.equal(fishRow.rememberRegular, false, 'R2-P0-1: 行内改单位必须清空记住熟客价勾选');
  assert.equal(page.data.activePriceInput, '', 'R2-P0-1: 速填条当前激活行同步清空');
  assert.equal(page.data.activePriceRow.price, '');
  assert.equal(page.data.activePriceRow.rememberRegular, false);
  assert.equal(page.data.priceDrawerFilledCount, 1, 'R2-P0-1: 已填价计数同步回落为 1');
  assert.equal(page.data.priceDrawerDirty, true);
  assert.equal(otherRow.price, '35', '同页其余行未保存单价必须保持不变');

  // 点击保存：只保存鱼卷单位/数量变更（price 保持 null）和虾丸 ¥35，且绝不把旧袋价记成箱熟客价
  await page.savePriceDrawer();
  const savedFish = current.customers[0].items.find(item => item.id === 'p-fish');
  const savedOther = current.customers[0].items.find(item => item.id === 'p-other');
  assert.equal(savedFish.quantity, '3');
  assert.equal(savedFish.unit, '箱');
  assert.equal(savedFish.price, null, 'R2-P0-1: 绝不把旧袋价 ¥20 当箱价落入草稿');
  assert.equal(savedOther.price, '35');
  assert.equal(pricePosts.length, 0, 'R2-P0-1: 绝不把旧袋价当箱价写入熟客价');
});

test('7.4-2 marks 件 as bulk in cold-storage picking and formats cross-tier mismatch hints with reference prices', () => {
  const { formalTripView } = require('../code/dist/pages/workspace/trip-view');
  const { catalogHintText, catalogReferencePrices } = require('../code/dist/pages/order-view');

  const draft = order();
  draft.customers[0].items = [
    { id: 'u-box', product: '虾滑', brand: '', specification: '', unit: '箱', quantity: '2', price: '180' },
    { id: 'u-jian', product: '鱼豆腐', brand: '', specification: '', unit: '件', quantity: '1', price: '88' },
    { id: 'u-bag', product: '丸子', brand: '', specification: '', unit: '袋', quantity: '3', price: '12' },
    { id: 'u-board', product: '活珠子', brand: '', specification: '30个/板', unit: '板', quantity: '2', price: '37' },
  ];
  const summary = previewTrip(draft, true);
  const formal = {
    trip: {
      id: draft.id, origin: 's2',
      versions: [{ ...summary, version: 1, savedAt: '2026-12-01T00:00:00Z' }],
      statuses: statusesFor(summary.customers, 'pending'), statusRevision: 0,
    },
    picking: pickingList(summary.customers), deliveryEdits: {}, sheets: [],
  };
  const view = formalTripView(formal);
  assert.equal(view.pickingRows.find(row => row.unit === '箱').isBox, true);
  assert.equal(view.pickingRows.find(row => row.unit === '件').isBox, true, '冷库取货单中「件」须归入整件绿色标识');
  assert.equal(view.pickingRows.find(row => row.unit === '袋').isBox, false);
  assert.equal(view.pickingRows.find(row => row.unit === '板').isBox, false);

  assert.equal(catalogHintText('原报整件「件」 · 库内仅记 袋 ¥6.00', false), '原报整件「件」，库里只有 袋 ¥6');
  assert.equal(catalogHintText('原报散件「袋」 · 库内仅记 箱 ¥88.00', false), '原报散件「袋」，库里只有 箱 ¥88');
  assert.equal(catalogHintText('已下架，请核实库存。 原报整件「件」 · 库内仅记 袋 ¥4.50', true),
    '原报整件「件」，库里只有 袋 ¥4.50');
  assert.equal(catalogHintText('原报整件「件」 · 库内仅记 袋 ¥6.00 · 图片疑似标价 ¥49（未自动填入，请核对）', false),
    '原报整件「件」，库里只有 袋 ¥6 · 图片疑似标价 ¥49（未自动填入，请核对）');

  assert.deepEqual(catalogReferencePrices('原报整件「件」 · 库内仅记 袋 ¥6.00'), [{ value: '6', label: '用 ¥6' }]);
  assert.deepEqual(catalogReferencePrices('原报整件「件」 · 库内仅记 袋 ¥6.00 / 盒 ¥8.50'), [
    { value: '6', label: '用 ¥6（袋）' },
    { value: '8.5', label: '用 ¥8.5（盒）' },
  ]);
  assert.deepEqual(catalogReferencePrices('原报整件「件」 · 库内仅记 袋 ¥6.00 · 图片疑似标价 ¥49（未自动填入，请核对）'),
    [{ value: '6', label: '用 ¥6' }]);
});

// ---- 7.4-3 熟客自动认人与熟客价全链路继承 ----

test('7.4-3 renders customer party badge and in-place link sheet, refreshes regular prices, and saves alias matches directly', async t => {
  const draft = order();
  const baseLine = { ...draft.customers[0].items[0], brand: '安井', specification: '2.5kg', unit: '箱', quantity: '1' };
  draft.customers = [
    { id: 'c-linked', customer: '老王餐饮', partyId: 'p-wang', items: [{ ...baseLine, id: 'l-wang', product: '水饺', price: '180.00', priceSource: 'customer_price' }] },
    { id: 'c-unlinked', customer: '宏伟水产', items: [{ ...baseLine, id: 'l-hw', product: '鱼豆腐', price: '190.00', priceSource: 'catalog' }] },
    { id: 'c-unnamed', customer: '', items: [{ ...baseLine, id: 'l-un', product: '虾滑', price: '160.00', priceSource: 'catalog' }] },
  ];
  let current = structuredClone(draft);
  const { page, handle, setDraft } = setup(t, order());
  setDraft(current);
  const toasts = [];
  const choicePosts = [];
  global.wx.showToast = options => toasts.push(options);
  handle(request => {
    if (request.path === '/agent/memory') {
      request.ok({
        draftId: current.id, revision: current.revision, confirmed: false,
        customers: [{ id: 'p-wang', name: '老王餐饮' }, { id: 'p-hw', name: '宏伟' }],
        aliases: [{ customerId: 'p-hw', alias: '老宏', normalizedAlias: '老宏' }],
        mentions: current.customers
          .filter(c => c.partyId === undefined && c.customer.trim())
          .map(c => ({
            draftCustomerId: c.id,
            resolution: { status: 'candidate_only', customerId: null, candidates: [{ customerId: 'p-hw', canonicalName: '宏伟' }] },
          })),
        prices: [],
      });
      return true;
    }
    if (request.path === '/agent/customer-choice') {
      choicePosts.push(request.data);
      const targetParty = request.data.customerId === 'p-hw' ? '宏伟' : '老王餐饮';
      current = {
        ...current, revision: current.revision + 1,
        customers: current.customers.map(c => c.id === request.data.draftCustomerId
          ? { ...c, customer: targetParty, partyId: request.data.customerId,
            items: c.items.map(i => ({ ...i, price: '168.00', priceSource: 'customer_price' })) }
          : c),
      };
      setDraft(current);
      request.ok({
        revision: current.revision, remembered: request.data.remember,
        priceUpdates: [{ draftCustomerId: request.data.draftCustomerId, lineId: 'l-hw', product: '鱼豆腐',
          beforePrice: '190.00', beforeSource: 'catalog', price: '168.00', priceSource: 'customer_price',
          text: '鱼豆腐：库内价 ¥190.00 → 熟客价 ¥168.00' }],
      });
      return true;
    }
    return false;
  });

  await page.onShow();
  await page.login();

  const [linkedView, unlinkedView, unnamedView] = page.data.draftSummary.customers;
  assert.equal(linkedView.linkedParty, true);
  assert.equal(linkedView.canLinkParty, false);
  assert.equal(unlinkedView.linkedParty, false);
  assert.equal(unlinkedView.canLinkParty, true);
  assert.equal(unlinkedView.hasCandidateParty, true);
  assert.equal(unnamedView.linkedParty, false);
  assert.equal(unnamedView.canLinkParty, false);

  // 点击门店抬头「待关联熟客 ›」打开就地关联弹层并选定「宏伟」
  page.openOrderSheet(tap({ tab: 'all' }));
  page.openLinkPartySheet(tap({ customer: 'c-unlinked' }));
  assert.equal(page.data.linkPartySheet.spoken, '宏伟水产');
  assert.equal(page.data.linkPartySheet.remember, true);
  assert.deepEqual(page.data.linkPartySheet.candidates, [{ id: 'p-hw', name: '宏伟' }]);
  await page.selectLinkParty(tap({ party: 'p-hw' }));
  assert.equal(choicePosts.length, 1);
  assert.equal(choicePosts[0].choice, 'existing');
  assert.equal(choicePosts[0].customerId, 'p-hw');
  assert.equal(choicePosts[0].remember, true);
  assert.equal(page.data.linkPartySheet, null);
  assert.equal(page.data.draftSummary.customers.find(c => c.id === 'c-unlinked').linkedParty, true);
  assert.match(toasts.at(-1).title, /已关联客户，更新 1 样客户价格/);

  // 补店名输入已记叫法「老宏」或带群人数后缀「老宏(3)」直接走 existing 关联并刷新熟客价
  await page.saveCustomerName('c-unnamed', '老宏(3)', () => {});
  assert.equal(choicePosts.length, 2);
  assert.equal(choicePosts[1].draftCustomerId, 'c-unnamed');
  assert.equal(choicePosts[1].choice, 'existing');
  assert.equal(choicePosts[1].customerId, 'p-hw');
  assert.equal(choicePosts[1].remember, false);
});

test('7.4-3 defaults price edit remember checkboxes to true, skips noop catalog writes, and creates party from quick-price drawer', async t => {
  const draft = order();
  draft.customers = [
    {
      id: 'c-linked', customer: '宏伟', partyId: 'p-hw',
      items: [{ id: 'l-cat', product: '水饺', brand: '', specification: '', unit: '箱', quantity: '1', price: '190.00', priceSource: 'catalog', catalogVariantId: 'v-1' }],
    },
    {
      id: 'c-named', customer: '新旺店', partyId: null,
      items: [
        { id: 'l-p1', product: '鱼豆腐', brand: '', specification: '', unit: '件', quantity: '2', price: null, priceSource: null },
        { id: 'l-p2', product: '开花肠', brand: '', specification: '', unit: '袋', quantity: '3', price: null, priceSource: null },
      ],
    },
  ];
  let current = structuredClone(draft);
  const { page, handle, setDraft } = setup(t, order());
  setDraft(current);
  const calls = [];
  const pricePosts = [];
  const toasts = [];
  global.wx.showToast = options => toasts.push(options);
  handle(request => {
    if (request.path === '/agent/memory') {
      request.ok({
        draftId: current.id, revision: current.revision, confirmed: false,
        customers: [{ id: 'p-hw', name: '宏伟' }], aliases: [], mentions: [], prices: [],
        catalogPrices: [{ draftCustomerId: 'c-linked', lineId: 'l-cat', variantId: 'v-1', priceCents: 19000, unit: '箱', status: 'active' }],
      });
      return true;
    }
    if (request.path === `/drafts/${current.id}` && request.method === 'PUT') {
      calls.push('put-draft');
      current = { ...current, revision: current.revision + 1, customers: request.data.customers };
      setDraft(current);
      request.ok({ draft: current });
      return true;
    }
    if (request.path === '/customers' && request.method === 'POST') {
      calls.push(`create:${request.data.name}`);
      request.ok({ customer: { id: 'p-new', name: request.data.name }, aliases: [] }, 201);
      return true;
    }
    if (request.path === '/agent/customer-choice') {
      calls.push(`choice:${request.data.customerId}`);
      current = {
        ...current, revision: current.revision + 1,
        customers: current.customers.map(c => c.id === request.data.draftCustomerId ? { ...c, partyId: request.data.customerId } : c),
      };
      setDraft(current);
      request.ok({ revision: current.revision, remembered: false, priceUpdates: [] });
      return true;
    }
    if (request.path === '/customers/p-new/prices' && request.method === 'POST') {
      calls.push(`price:${request.data.product}`);
      pricePosts.push(request.data);
      request.ok({ price: { id: `rp-${pricePosts.length}` } });
      return true;
    }
    return false;
  });

  await page.onShow();
  await page.login();

  // 1. 打开库内原价弹窗，未改价且未显式点击记住复选框时直接保存 -> 不污染 customer_prices
  page.openPriceEditSheet(tap({ line: 'l-cat', customer: 'c-linked' }));
  assert.equal(page.data.priceEditSheet.remember, true);
  await page.savePriceEditSheet();
  assert.deepEqual(calls, [], '库内原价未改且未点勾选时不应无意义写熟客价');
  assert.equal(page.data.priceEditSheet, null);
  assert.equal(toasts.at(-1).title, '单价未变化');

  // 未建档客户逐行主动选择后才建档，同店只关联一次。
  page.openPriceDrawer(tap({ line: 'l-p1' }));
  page.selectPriceDrawerRow(tap({ line: 'l-p1' }));
  assert.equal(page.data.activePriceRow.rememberRegular, false);
  page.toggleQuickPriceRemember();
  assert.equal(page.data.activePriceRow.rememberRegular, true);
  assert.equal(page.data.activePriceRow.partyId, null);
  page.editPriceDrawerPrice({ ...tap({ line: 'l-p1' }), detail: { value: '168' } });
  page.selectPriceDrawerRow(tap({ line: 'l-p2' }));
  assert.equal(page.data.activePriceRow.rememberRegular, false);
  page.toggleQuickPriceRemember();
  assert.equal(page.data.activePriceRow.rememberRegular, true);
  page.editPriceDrawerPrice({ ...tap({ line: 'l-p2' }), detail: { value: '22' } });
  await page.savePriceDrawer();

  assert.deepEqual(calls, ['put-draft', 'create:新旺店', 'choice:p-new', 'price:鱼豆腐', 'price:开花肠']);
  assert.deepEqual(pricePosts.map(item => [item.product, item.unit, item.unitPriceCents]), [
    ['鱼豆腐', '件', 16800],
    ['开花肠', '袋', 2200],
  ]);
  assert.equal(toasts.at(-1).title, '已保存并记住 2 项客户价格');

  const wxml = fs.readFileSync(require.resolve('../code/dist/pages/agent/index.wxml'), 'utf8');
  assert.ok(wxml.includes('openLinkPartySheet'));
  assert.ok(wxml.includes('默认记住下次自动带出；仅本单特价请取消勾选'));
  assert.ok(wxml.includes('先将「'));
});

test('7.4-4 removes user-visible draft and receipt-book jargon across courier pages', () => {
  const path = require('node:path');
  const root = path.resolve(__dirname, '..');
  const stripComments = source => source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1')
    .replace(/<!--[\s\S]*?-->/g, '');
  const courierDirs = ['agent', 'profile', 'trip-picking', 'trip-delivery', 'history', 'customers', 'workspace'];
  const allowedCompatPatterns = [
    /text === '草稿已更新。'/,
    /reply === '草稿已更新。'/,
  ];

  for (const dir of courierDirs) {
    const absDir = path.join(root, 'code/miniprogram/pages', dir);
    for (const file of fs.readdirSync(absDir)) {
      if (!file.endsWith('.wxml') && !file.endsWith('.ts')) continue;
      const content = stripComments(fs.readFileSync(path.join(absDir, file), 'utf8'));
      const lines = content.split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (!/草稿|单据本/.test(line)) continue;
        const isCompat = ((dir === 'agent' && file === 'view-model.ts') || (dir === 'history' && file === 'index.ts'))
          && allowedCompatPatterns.some(pattern => pattern.test(line));
        assert.ok(isCompat, `配送员端页面 ${dir}/${file}:${i + 1} 残留旧术语：${line.trim()}`);
      }
    }
  }

  const distAgentWxml = fs.readFileSync(require.resolve('../code/dist/pages/agent/index.wxml'), 'utf8');
  const distProfileWxml = fs.readFileSync(require.resolve('../code/dist/pages/profile/index.wxml'), 'utf8');
  for (const token of ['本趟订单本 ›', '本趟订单', '部分已入单']) {
    assert.ok(distAgentWxml.includes(token), `助手页缺少统一术语：${token}`);
  }
  assert.doesNotMatch(distProfileWxml, /打开表单手动改订单/);
  assert.equal(/单据本|草稿/.test(distAgentWxml), false, '助手页构建产物不得残留单据本/草稿');
  assert.equal(/单据本|草稿/.test(distProfileWxml), false, '「我的」页构建产物不得残留单据本/草稿');
});

test('7.4-4 collapses both legacy and new generic update replies in agent and history pages and updates courier copy', async t => {
  const baseDraft = order();
  const draft = structuredClone(baseDraft);
  draft.customers[0].pendingConflicts = [{
    id: 'cf-1', lineId: draft.customers[0].items[0].id, product: '水饺', brand: '安井', specification: '500g',
    unit: '箱', quantity: '3', existingQuantity: '2', existingUnit: '箱',
  }];
  const { page, pageFor, event, handle, setDraft, setTurns } = setup(t, baseDraft);
  const profile = pageFor('profile');
  const history = pageFor('history');
  setDraft(draft);
  const summary = previewTrip(baseDraft, true);
  const tripSummary = {
    id: 'trip-legacy', issuedAt: '2026-12-01T08:00:00.000Z', customers: 1, lines: 1,
    totalCents: summary.totalCents, pricedLines: 1, pendingPrices: 0, delivered: 1, current: false,
  };
  const formalTrip = {
    trip: { id: 'trip-legacy', versions: [{ version: 1, customers: summary.customers, totalCents: summary.totalCents,
      savedAt: '2026-12-01T08:00:00.000Z' }], statuses: { [draft.customers[0].id]: 'delivered' }, statusRevision: 1 },
    picking: [{ product: '水饺', brand: '安井', specification: '500g', unit: '箱', quantity: 2 }],
    deliveryEdits: {},
    sheets: [{ sheetId: draft.customers[0].id, reviewed: true, deliveryCompleted: true }],
  };
  handle(request => {
    if (request.path === '/workspace') {
      request.ok({ draft, parties: [], draftConfirmed: false, currentTrip: null });
      return true;
    }
    if (request.path === '/trips') {
      request.ok({ trips: [tripSummary], nextBefore: null });
      return true;
    }
    if (request.path === '/trips/trip-legacy') {
      request.ok(formalTrip);
      return true;
    }
    if (request.path === '/trips/trip-legacy/turns') {
      request.ok({
        tripId: 'trip-legacy',
        turns: [
          {
            id: 'h-legacy', status: 'completed', revision: 0, materialIds: [], text: '老王两箱水饺',
            events: [
              { seq: 1, kind: 'change', payload: { lines: ['新增 1 行'] } },
              { seq: 2, kind: 'end', payload: { status: 'completed', text: '草稿已更新。', revision: 1 } },
            ],
          },
          {
            id: 'h-new', status: 'completed', revision: 1, materialIds: [], text: '再加一箱虾滑',
            events: [
              { seq: 1, kind: 'change', payload: { lines: ['新增 1 行'] } },
              { seq: 2, kind: 'end', payload: { status: 'completed', text: '订单本已更新。', revision: 2 } },
            ],
          },
          {
            id: 'h-custom', status: 'completed', revision: 2, materialIds: [], text: '还有什么',
            events: [
              { seq: 1, kind: 'end', payload: { status: 'completed', text: '订单本没有变化。', revision: 2 } },
            ],
          },
        ],
      });
      return true;
    }
    return false;
  });

  const legacyTurn = {
    id: 'turn-legacy', text: '老王两箱水饺', materialIds: [], revision: 0, status: 'completed',
    events: [
      event('change', { lines: ['新增 1 行'] }),
      event('end', { status: 'completed', text: '草稿已更新。', revision: 1 }),
    ],
  };
  const newTurn = {
    id: 'turn-new', text: '再加一箱虾滑', materialIds: [], revision: 1, status: 'completed',
    events: [
      event('change', { lines: ['新增 1 行'] }),
      event('end', { status: 'completed', text: '订单本已更新。', revision: 2 }),
    ],
  };
  setTurns([legacyTurn, newTurn]);

  await page.onShow();
  await page.login();
  assert.equal(page.data.turns[0].reply, '', '历史「草稿已更新。」在有变更列表时仍静默折叠');
  assert.equal(page.data.turns[0].summaryText, '已记上 1 样货');
  assert.equal(page.data.turns[1].reply, '', '新文案「订单本已更新。」在有变更列表时同样静默折叠');
  assert.equal(page.data.turns[1].summaryText, '已记上 1 样货');
  assert.match(page.data.draftSummary.pendingConflicts[0].text, /订单本里已有/);
  assert.equal(page.data.draftSummary.pendingConflicts[0].text.includes('草稿'), false);

  await profile.onShow();
  assert.equal(profile.data.tripDetail, undefined);

  await history.onShow();
  await history.openTrip(tap({ id: 'trip-legacy' }));
  await history.switchHistoryTab(tap({ tab: 'turns' }));
  assert.equal(history.data.tripTurns.length, 3);
  assert.equal(history.data.tripTurns[0].reply, '', '历史页兼容折叠旧回合「草稿已更新。」');
  assert.equal(history.data.tripTurns[1].reply, '', '历史页同步折叠新回合「订单本已更新。」');
  assert.equal(history.data.tripTurns[2].reply, '订单本没有变化。', '非泛化更新摘要保留正常显示');
});

test('7.4-fix R1-P1 refuses to blindly pick first duplicate same-name party on customer_already_exists in both price edit sheet and quick drawer', async t => {
  const makeDraft = () => {
    const draft = order();
    draft.customers = [{
      id: 'c-dup', customer: '宏伟', partyId: null,
      items: [
        { id: 'l-edit', product: '水饺', brand: '', specification: '', unit: '箱', quantity: '1', price: '190.00', priceSource: 'catalog' },
        { id: 'l-pending', product: '鱼豆腐', brand: '', specification: '', unit: '件', quantity: '2', price: null, priceSource: null },
      ],
    }];
    return draft;
  };
  let current = makeDraft();
  let serverCustomers = [{ id: 'p-hw-1', name: '宏伟' }, { id: 'p-hw-2', name: ' 宏伟 ' }];
  const choiceCalls = [];
  const priceCalls = [];
  const { page, handle, setDraft } = setup(t, order());
  setDraft(current);
  handle(request => {
    if (request.path === '/agent/memory') {
      request.ok({
        draftId: current.id, revision: current.revision, confirmed: false,
        customers: [], aliases: [], mentions: [], prices: [], catalogPrices: [],
      });
      return true;
    }
    if (request.path === '/customers' && request.method === 'POST') {
      request.ok({ error: 'customer_already_exists', message: '客户名称已存在' }, 409);
      return true;
    }
    if (request.path === '/customers' && request.method === 'GET') {
      request.ok({ customers: serverCustomers });
      return true;
    }
    if (request.path === `/drafts/${current.id}` && request.method === 'PUT') {
      current = { ...current, revision: current.revision + 1, customers: request.data.customers };
      setDraft(current);
      request.ok({ draft: current });
      return true;
    }
    if (request.path === '/agent/customer-choice') {
      choiceCalls.push(request.data);
      current = {
        ...current, revision: current.revision + 1,
        customers: current.customers.map(c => c.id === request.data.draftCustomerId ? { ...c, partyId: request.data.customerId } : c),
      };
      setDraft(current);
      request.ok({ revision: current.revision, remembered: false, priceUpdates: [] });
      return true;
    }
    if (request.path === '/agent/customer-price' || /^\/customers\/[^/]+\/prices$/.test(request.path)) {
      priceCalls.push({ path: request.path, data: request.data });
      request.ok({ revision: current.revision + 1, price: { id: 'rp-1' } });
      return true;
    }
    return false;
  });

  await page.onShow();
  await page.login();

  // 1a. 存在 2 个同名熟客时，改单价弹窗绝不盲选第一条，展示手动关联提示
  page.openPriceEditSheet(tap({ line: 'l-edit', customer: 'c-dup' }));
  page.togglePriceModalCreateAndRemember();
  page.editPriceModalInput({ detail: { value: '175' } });
  await page.savePriceEditSheet();
  assert.deepEqual(choiceCalls, [], '存在多个同名熟客时改单价弹窗不得盲绑第一条');
  assert.deepEqual(priceCalls, [], '存在多个同名熟客时改单价弹窗不得写入熟客价');
  assert.match(page.data.priceEditSheet.error, /存在多个同名客户.*关联客户/);
  page.closePriceEditSheet();

  // 1b. 存在 2 个同名熟客时，待填价速填条同样不盲选第一条，保持未绑定并提示手动关联
  page.openPriceDrawer(tap({ line: 'l-pending' }));
  page.selectPriceDrawerRow(tap({ line: 'l-pending' }));
  if (!page.data.activePriceRow.rememberRegular) page.toggleQuickPriceRemember();
  page.editPriceDrawerPrice({ ...tap({ line: 'l-pending' }), detail: { value: '168' } });
  await page.savePriceDrawer();
  assert.deepEqual(choiceCalls, [], '存在多个同名熟客时速填条不得盲绑第一条');
  assert.deepEqual(priceCalls, [], '存在多个同名熟客时速填条不得写入熟客价');
  assert.equal(current.customers[0].partyId, null);
  assert.match(page.data.priceDrawerError, /存在多个同名客户.*关联客户/);

  // 2. 仅有 1 个同名熟客时，改单价弹窗与速填条均正常自动绑定
  serverCustomers = [{ id: 'p-hw-only', name: '宏伟' }];
  page.openPriceEditSheet(tap({ line: 'l-edit', customer: 'c-dup' }));
  page.togglePriceModalCreateAndRemember();
  page.editPriceModalInput({ detail: { value: '172' } });
  await page.savePriceEditSheet();
  assert.equal(choiceCalls.length, 1);
  assert.equal(choiceCalls[0].customerId, 'p-hw-only');
  assert.equal(priceCalls.length, 1);
  assert.equal(priceCalls[0].path, '/agent/customer-price');

  // 速填条在仅有 1 个同名熟客（未关联草稿）下也能正常自动绑定并记住熟客价
  current = makeDraft();
  setDraft(current);
  await page.onShow();
  page.openPriceDrawer(tap({ line: 'l-pending' }));
  page.selectPriceDrawerRow(tap({ line: 'l-pending' }));
  if (!page.data.activePriceRow.rememberRegular) page.toggleQuickPriceRemember();
  page.editPriceDrawerPrice({ ...tap({ line: 'l-pending' }), detail: { value: '166' } });
  await page.savePriceDrawer();
  assert.equal(choiceCalls.length, 2);
  assert.equal(choiceCalls[1].customerId, 'p-hw-only');
  assert.equal(priceCalls.at(-1).path, '/customers/p-hw-only/prices');
});

test('7.4-fix-1 keeps core/units zero-dependency and blocks any miniprogram page from transitively requiring core/catalog or core/pinyin', t => {
  const path = require('node:path');
  const distRoot = path.resolve(__dirname, '../code/dist');
  const pagesRoot = path.join(distRoot, 'pages');
  const collectJsFiles = dir => {
    const files = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) files.push(...collectJsFiles(full));
      else if (entry.name.endsWith('.js')) files.push(full);
    }
    return files;
  };
  const extractRequires = filePath => {
    const source = fs.readFileSync(filePath, 'utf8');
    const matches = [];
    const pattern = /\brequire\(\s*(['"])([^'"]+)\1\s*\)/g;
    let match;
    while ((match = pattern.exec(source))) matches.push(match[2]);
    return matches;
  };
  const resolveLocalModule = (fromFile, specifier) => {
    if (!specifier.startsWith('.')) return null;
    const base = path.resolve(path.dirname(fromFile), specifier);
    for (const candidate of [base, `${base}.js`, path.join(base, 'index.js')]) {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
    }
    return null;
  };
  const transitiveDeps = entryFile => {
    const visited = new Set();
    const queue = [entryFile];
    while (queue.length) {
      const current = queue.shift();
      for (const spec of extractRequires(current)) {
        const resolved = resolveLocalModule(current, spec);
        if (!resolved || visited.has(resolved)) continue;
        visited.add(resolved);
        queue.push(resolved);
      }
    }
    return visited;
  };

  // 1. core/units.js 零依赖且不调用 normalize('NFKC')
  const unitsFile = path.join(distRoot, 'core/units.js');
  assert.equal(fs.existsSync(unitsFile), true, '编译产物应包含 core/units.js');
  assert.deepEqual(extractRequires(unitsFile), [], 'core/units.js 不得有任何 require 依赖');
  assert.equal(/\.normalize\s*\(/.test(fs.readFileSync(unitsFile, 'utf8')), false, 'core/units.js 不得调用 String.prototype.normalize');
  const unitsMod = require(unitsFile);
  assert.equal(unitsMod.unitTier('箱'), 'bulk');
  assert.equal(unitsMod.unitTier(' 件 '), 'bulk');
  assert.equal(unitsMod.unitTier('袋'), 'piece');
  assert.equal(unitsMod.unitTier('盒'), 'piece');
  assert.equal(unitsMod.unitTier('板'), 'exact');
  assert.equal(unitsMod.sameUnitTier('件', '箱'), true);
  assert.equal(unitsMod.sameUnitTier('包', '袋'), true);
  assert.equal(unitsMod.sameUnitTier('ＫＧ', 'kg'), true);
  assert.equal(unitsMod.sameUnitTier('件', '袋'), false);

  // 2. 编译边界硬隔离：catalog / pinyin 已迁出小程序产物，全部页面 JS 与 app.js 禁止越界或传递引入
  const forbidden = new Set([
    path.join(distRoot, 'core/catalog.js'),
    path.join(distRoot, 'core/pinyin.js'),
  ]);
  for (const target of forbidden) {
    assert.equal(fs.existsSync(target), false,
      `纯服务端重模块不得出现在小程序构建产物中：${path.relative(distRoot, target)}`);
  }
  const distPrefix = distRoot + path.sep;
  const entries = [path.join(distRoot, 'app.js'), ...collectJsFiles(pagesRoot)];
  assert.ok(entries.length > 5, '应扫描到全部小程序页面 JS');
  for (const entry of entries) {
    const deps = transitiveDeps(entry);
    for (const dep of deps) {
      assert.equal(dep.startsWith(distPrefix), true,
        `${path.relative(distRoot, entry)} 不得越界引入小程序产物外模块：${dep}`);
    }
    for (const target of forbidden) {
      assert.equal(deps.has(target), false,
        `${path.relative(distRoot, entry)} 不得传递引入 ${path.relative(distRoot, target)}`);
    }
  }

  // 3. 取货 / 送货 / 历史三页在未出单空态下可正常注册 Page 并渲染空态数据
  const { pageFor } = setup(t, order());
  for (const name of ['trip-picking', 'trip-delivery', 'history']) {
    const tabPage = pageFor(name);
    assert.ok(tabPage && typeof tabPage.onShow === 'function', `${name} 应正常注册 Page`);
  }
});

test('纯文字单保留订单本和撤回，撤回后仍可核对本趟订单', async t => {
  const draft = order();
  const { page, event, setTurns, handle } = setup(t, draft);
  const undoCalls = [];
  const shortTurn = {
    id: 'short-turn', text: '老王 2 箱水饺', materialIds: [], revision: draft.revision, status: 'completed',
    events: [
      event('change', { lines: ['老王 水饺 +2 箱'] }),
      event('end', { status: 'completed', text: '订单本已更新。', revision: draft.revision }),
    ],
  };
  setTurns([shortTurn]);
  handle(request => {
    if (request.path === '/agent/turns/short-turn/undo') {
      undoCalls.push(request.data);
      shortTurn.events.push(event('undo', { revision: draft.revision + 1 }));
      draft.revision += 1;
      request.ok({ revision: draft.revision });
      return true;
    }
    return false;
  });

  await page.onShow();
  await page.login();

  const render = fs.existsSync(wcc) && compileAgentTemplate();
  if (render) {
    const tree = render(page.data);
    assert.equal(tree.count('undo'), 1);
    assert.match(tree.text, /本趟订单本 ›/);
    assert.doesNotMatch(tree.text, /整理过程明细/);
  }
  assert.equal(page.data.turns[0].canUndo, true);

  // 未展开明细即可打开订单本
  page.openOrderSheet(tap({ tab: 'all' }));
  assert.equal(page.data.orderSheetOpen, true);
  page.closeOrderSheet();

  await page.undo(tap({ id: 'short-turn' }));
  assert.equal(undoCalls.length, 1);
  assert.equal(page.data.turns[0].undone, true);
  assert.equal(page.data.turns[0].canUndo, false);

  assert.equal(page.data.undoTurnId, '');
  if (render) {
    const tree = render(page.data);
    assert.match(tree.text, /这一步已撤回.*本趟订单本 ›/);
    assert.equal(tree.count('undo'), 0);
  }
});

test('7.4-fix-3 renders structured roundReceipt header and per-store list with legacy fallback and undone handling', async t => {
  const draft = order();
  const { page, event, setTurns } = setup(t, draft);
  const receipt = {
    customerCount: 3,
    sourceHeader: '图 5 张',
    failedImageCount: 1,
    items: [
      { customerId: 'c-1', customer: '宏伟(福客多)572车小孤山', unnamed: false, sourceText: '图1、2', added: 24 },
      { customerId: 'c-2', customer: '3店', unnamed: false, sourceText: '图3 + 文字', added: 9 },
      { customerId: 'c-3', customer: '', unnamed: true, sourceText: '图4', added: 6 },
    ],
  };
  const structuredTurn = {
    id: 'turn-receipt', text: '', materialIds: ['m1', 'm2', 'm3', 'm4', 'm5'], revision: draft.revision, status: 'completed',
    events: [
      event('change', { lines: ['图片新增 24 行', '图片新增 9 行', '图片新增 6 行'] }),
      event('end', {
        status: 'completed',
        text: '本轮共整理 3 家（图 5 张，1 张未识别）：宏伟(福客多)572车小孤山（图1、2 · 24样）、3店（图3、文字 · 9样）、未命名客户（图4 · 6样 · 待补店名）。',
        revision: draft.revision,
        elapsedMs: 11000,
        roundReceipt: receipt,
      }),
    ],
  };
  const legacyTurn = {
    id: 'turn-legacy', text: '老王改两箱', materialIds: [], revision: draft.revision, status: 'completed',
    events: [
      event('change', { lines: ['老王 水饺 1 → 2 箱'] }),
      event('end', { status: 'completed', text: '已更新老王的水饺数量。', revision: draft.revision, elapsedMs: 2000 }),
    ],
  };
  const undoneReceiptTurn = {
    ...structuredTurn,
    id: 'turn-receipt-undone',
    events: [...structuredTurn.events, event('undo', { revision: draft.revision + 1 })],
  };
  setTurns([structuredTurn, legacyTurn, undoneReceiptTurn]);
  await page.onShow();
  await page.login();

  // 1. 结构化 roundReceipt 正确映射总览抬头、失败张数与逐店对齐信息
  const t0 = page.data.turns[0];
  assert.ok(t0.roundReceipt, '带 roundReceipt 的回合应生成结构化回执视图');
  assert.equal(t0.roundReceipt.customerCount, 3);
  assert.equal(t0.roundReceipt.sourceHeader, '图 5 张');
  assert.equal(t0.roundReceipt.failedImageCount, 1);
  assert.equal(t0.elapsed, '用时 11 秒');
  assert.deepEqual(t0.roundReceipt.items.map(({ name, unnamed, metaText }) => ({ name, unnamed, metaText })), [
    { name: '宏伟(福客多)572车小孤山', unnamed: false, metaText: '图1、2 · 24 样' },
    { name: '3店', unnamed: false, metaText: '图3 + 文字 · 9 样' },
    { name: '未命名客户', unnamed: true, metaText: '图4 · 6 样' },
  ]);

  // 2. 不带 roundReceipt 的旧/单句回合正常回退到 summaryText
  const t1 = page.data.turns[1];
  assert.equal(t1.roundReceipt, null);
  assert.equal(t1.summaryText, '已更新老王的水饺数量。');

  // 3. 已撤回的回合隐藏结构化回执并明确显示「这一步已撤回」
  const t2 = page.data.turns[2];
  assert.equal(t2.roundReceipt, null);
  assert.equal(t2.summaryText, '这一步已撤回');

  // 4. 模板与样式静态守卫
  const wxml = fs.readFileSync(require.resolve('../code/dist/pages/agent/index.wxml'), 'utf8');
  const wxss = fs.readFileSync(require.resolve('../code/dist/pages/agent/index.wxss'), 'utf8');
  const wxssNoComments = wxss.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.ok(wxml.includes('class="receipt-row"'));
  assert.ok(wxml.includes('本轮共整理 {{turn.roundReceipt.customerCount}} 家'));
  assert.ok(wxml.includes('class="muted num">{{turn.roundReceipt.sourceHeader}}'));
  assert.ok(wxml.includes('class="receipt-fail-pill num"'));
  assert.equal((wxml.match(/bindtap="toggleTurnReceipt"/g) || []).length, 1, '新旧回执共用单一分店展开入口');
  assert.ok(wxml.includes('class="receipt-unnamed-badge">待补店名</text>'));
  assert.ok(wxml.includes('class="receipt-meta num">{{shop.metaText}}</text>'));
  assert.ok(wxss.includes('.receipt-shop-name') && wxss.includes('overflow-wrap: anywhere;'));
  assert.equal(/\*/.test(wxssNoComments), false, 'WXSS 不得使用通配符 *');
});

test('G7-B prioritizes structured referencePrices over priceHint regex, keeps legacy fallback, and verifies zero-runtime api-types', async t => {
  const { catalogReferencePrices } = require('../code/dist/pages/order-view');

  // 1. 优先读取服务端结构化 referencePrices，不再依赖 priceHint 正则
  assert.deepEqual(
    catalogReferencePrices('旧文案无关内容', [{ price: '8.00' }]),
    [{ value: '8', label: '用 ¥8' }],
  );
  assert.deepEqual(
    catalogReferencePrices('库内仅记 袋 ¥99.00', [
      { price: '3.50', unit: '袋' },
      { price: '80.00', unit: '箱' },
    ]),
    [
      { value: '3.5', label: '用 ¥3.5（袋）' },
      { value: '80', label: '用 ¥80（箱）' },
    ],
  );
  // 去重并限制最多 4 项
  assert.deepEqual(
    catalogReferencePrices('', [
      { price: '3.50', unit: '袋' },
      { price: '3.5', unit: '袋' },
      { price: '8', unit: '盒' },
      { price: '12', unit: '包' },
      { price: '80', unit: '箱' },
      { price: '100', unit: '件' },
    ]),
    [
      { value: '3.5', label: '用 ¥3.5（袋）' },
      { value: '8', label: '用 ¥8（盒）' },
      { value: '12', label: '用 ¥12（包）' },
      { value: '80', label: '用 ¥80（箱）' },
    ],
  );
  // 显式空数组表示服务端确认无参考价，绝不误回退旧正则
  assert.deepEqual(catalogReferencePrices('库内仅记 袋 ¥6.00', []), []);
  // 旧草稿缺失 referencePrices 时向后兼容回退正则
  assert.deepEqual(catalogReferencePrices('原报整件「件」 · 库内仅记 袋 ¥6.00 / 盒 ¥8.50', undefined), [
    { value: '6', label: '用 ¥6（袋）' },
    { value: '8.5', label: '用 ¥8.5（盒）' },
  ]);
  assert.deepEqual(catalogReferencePrices('库内仅记 ¥8.00（未标袋价）', null), [{ value: '8', label: '用 ¥8' }]);

  // 2. 页面事件模拟：待填价抽屉同时兼容带结构化 referencePrices 与旧草稿两路行
  const draft = order();
  draft.customers = [{
    id: 'c-g7b', customer: '老王餐饮', partyId: null,
    items: [
      {
        ...draft.customers[0].items[0],
        id: 'line-structured', product: '鱼豆腐', unit: '箱', quantity: '1', price: null,
        catalogStatus: 'unit_mismatch', priceHint: '已变更展示文案',
        referencePrices: [{ price: '6.5', unit: '袋' }, { price: '12', unit: '盒' }],
      },
      {
        ...draft.customers[0].items[0],
        id: 'line-legacy', product: '香酥卷', unit: '箱', quantity: '1', price: null,
        catalogStatus: 'unit_mismatch', priceHint: '库内仅记 ¥8.00（未标箱价）',
      },
    ],
  }];
  const { page, setDraft } = setup(t, draft);
  setDraft(draft);
  await page.onShow();
  await page.login();
  page.openOrderSheet({ currentTarget: { dataset: { tab: 'pending' } } });
  const rowsById = new Map(page.data.priceDrawerRows.map(row => [row.lineId, row]));
  assert.deepEqual(rowsById.get('line-structured').refButtons, [
    { value: '6.5', label: '用 ¥6.5（袋）' },
    { value: '12', label: '用 ¥12（盒）' },
  ]);
  assert.deepEqual(rowsById.get('line-legacy').refButtons, [
    { value: '8', label: '用 ¥8' },
  ]);

  // 3. 纯类型模块 api-types.js 零业务逻辑守卫，且已编译页面不产生运行时 require
  const apiTypesPath = require.resolve('../code/dist/core/api-types.js');
  const apiTypesCompiled = fs.readFileSync(apiTypesPath, 'utf8').trim();
  assert.equal(
    apiTypesCompiled,
    '"use strict";\nObject.defineProperty(exports, "__esModule", { value: true });',
    'code/dist/core/api-types.js 必须保持纯类型零运行时代码',
  );
  const path = require('node:path');
  const pagesDir = path.resolve(__dirname, '../code/dist/pages');
  const walkJs = dir => fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? walkJs(full) : entry.name.endsWith('.js') ? [full] : [];
  });
  for (const file of walkJs(pagesDir)) {
    const js = fs.readFileSync(file, 'utf8');
    assert.equal(/require\([^)]*api-types[^)]*\)/.test(js), false, `页面编译产物不应运行时 require api-types: ${file}`);
  }
});

// ---- G8-A：5 组弹层切换/打断与 10 定时器清理行为锁定测试 ----

function installFakeTimers(t) {
  const realSetTimeout = global.setTimeout;
  const realClearTimeout = global.clearTimeout;
  let now = 0;
  let nextId = 1;
  const pending = new Map();
  global.setTimeout = (fn, delay = 0, ...args) => {
    const id = nextId++;
    const ms = Math.max(0, Number(delay) || 0);
    pending.set(id, { id, fn, args, dueAt: now + ms });
    return id;
  };
  global.clearTimeout = id => {
    pending.delete(id);
  };
  t.after(() => {
    global.setTimeout = realSetTimeout;
    global.clearTimeout = realClearTimeout;
    pending.clear();
  });
  return {
    tick(ms) {
      const target = now + ms;
      while (true) {
        let earliest = null;
        for (const entry of pending.values()) {
          if (entry.dueAt <= target && (!earliest || entry.dueAt < earliest.dueAt || (entry.dueAt === earliest.dueAt && entry.id < earliest.id))) {
            earliest = entry;
          }
        }
        if (!earliest) break;
        pending.delete(earliest.id);
        now = earliest.dueAt;
        earliest.fn(...earliest.args);
      }
      now = target;
    },
    activeCount() {
      return pending.size;
    },
  };
}

test('G8-A lock: orderSheet lifecycle timing, preview exit guard, and interruptible reopen', async t => {
  const timers = installFakeTimers(t);
  const draft = order();
  draft.customers[0].items.push({
    ...draft.customers[0].items[0],
    id: 'line-pending',
    product: '虾丸',
    price: null,
  });
  const { page } = setup(t, draft);
  await page.onShow();
  await page.login();

  // 未挂载态关闭不产生多余定时器
  page.closeOrderSheet();
  assert.equal(page.data.orderSheetMounted, false);
  assert.equal(timers.activeCount(), 0);

  // 打开 -> 320ms 后进入 settled
  page.openOrderSheet(tap({ tab: 'all' }));
  assert.equal(page.data.orderSheetMounted, true);
  assert.equal(page.data.orderSheetOpen, true);
  assert.equal(page.data.orderSheetSettled, false);
  timers.tick(319);
  assert.equal(page.data.orderSheetSettled, false);
  timers.tick(1);
  assert.equal(page.data.orderSheetSettled, true);
  assert.equal(timers.activeCount(), 0);

  // 预览态关闭：240ms 退场期内保留 preview 不闪回、拦确认出单；240ms 后卸载并重置
  page.setData({
    orderSheetStep: 'preview',
    sheetPreview: { id: 'pre-exit', customers: [], totalCents: 0, pendingPrices: 0, allPending: false, displayTotal: '¥0.00' },
  });
  page.closeOrderSheet();
  assert.equal(page.data.orderSheetOpen, false);
  assert.equal(page.data.orderSheetMounted, true);
  assert.equal(page.data.orderSheetStep, 'preview');
  assert.equal(page.data.orderSheetSettled, false);
  assert.equal(page.confirmSheetPreview(), undefined);
  timers.tick(239);
  assert.equal(page.data.orderSheetMounted, true);
  assert.equal(page.data.orderSheetStep, 'preview');
  timers.tick(1);
  assert.equal(page.data.orderSheetMounted, false);
  assert.equal(page.data.orderSheetTab, 'all');
  assert.equal(page.data.orderSheetStep, 'list');
  assert.equal(page.data.sheetPreview, null);
  assert.deepEqual(page.data.priceDrawerRows, []);
  assert.equal(timers.activeCount(), 0);

  // 退场 240ms 途中打断重开：越过原 240ms 节点不被误卸载，320ms 后正常 settled
  page.openOrderSheet(tap({ tab: 'all' }));
  timers.tick(320);
  page.closeOrderSheet();
  timers.tick(100);
  page.openOrderSheet(tap({ tab: 'pending' }));
  assert.equal(page.data.orderSheetOpen, true);
  assert.equal(page.data.orderSheetMounted, true);
  assert.equal(page.data.orderSheetTab, 'pending');
  assert.equal(page.data.orderSheetSettled, false);
  timers.tick(200);
  assert.equal(page.data.orderSheetOpen, true, '打断重开后原 240ms 退场定时器不得误卸载');
  assert.equal(page.data.orderSheetMounted, true);
  assert.equal(page.data.orderSheetTab, 'pending');
  timers.tick(120);
  assert.equal(page.data.orderSheetSettled, true);
  assert.equal(timers.activeCount(), 0);
});

test('G8-A lock: four top sheets exit transition, interruptible reopen, and priceEdit 300ms focus guard', async t => {
  const timers = installFakeTimers(t);
  const draft = order();
  draft.customers[0].partyId = undefined;
  const customerId = draft.customers[0].id;
  const lineId = draft.customers[0].items[0].id;
  const { page, handle } = setup(t, draft);
  handle(request => {
    if (request.path === '/agent/memory') {
      request.ok({
        draftId: draft.id,
        revision: draft.revision,
        confirmed: false,
        customers: [{ id: 'party-wang', name: '王记餐饮' }],
        aliases: [],
        mentions: [],
        prices: [],
        catalogPrices: [],
      });
      return true;
    }
    return false;
  });
  await page.onShow();
  await page.login();

  // 1. customerSheet：220ms 退场 + 退场中打断重开
  page.openCustomerSheet(tap({ customer: customerId }));
  assert.ok(page.data.customerSheet);
  assert.ok(page.data.customerSheetRender);
  page.onCustomerSheetKeyboardHeight({ detail: { height: 260 } });
  page.setData({ customerSheetFocus: true });
  page.closeCustomerSheet();
  assert.equal(page.data.customerSheet, null);
  assert.ok(page.data.customerSheetRender);
  assert.equal(page.data.customerSheetFocus, false);
  assert.equal(page.data.customerSheetKeyboardHeight, 0);
  timers.tick(219);
  assert.ok(page.data.customerSheetRender);
  timers.tick(1);
  assert.equal(page.data.customerSheetRender, null);
  page.openCustomerSheet(tap({ customer: customerId }));
  page.closeCustomerSheet();
  timers.tick(100);
  page.openCustomerSheet(tap({ customer: customerId }));
  timers.tick(200);
  assert.ok(page.data.customerSheet);
  assert.ok(page.data.customerSheetRender);
  page.closeCustomerSheet();
  timers.tick(220);
  assert.equal(page.data.customerSheetRender, null);

  // 2. linkPartySheet：220ms 退场 + 退场中打断重开
  page.openLinkPartySheet(tap({ customer: customerId }));
  assert.ok(page.data.linkPartySheet);
  assert.ok(page.data.linkPartySheetRender);
  page.closeLinkPartySheet();
  assert.equal(page.data.linkPartySheet, null);
  assert.ok(page.data.linkPartySheetRender);
  timers.tick(219);
  assert.ok(page.data.linkPartySheetRender);
  timers.tick(1);
  assert.equal(page.data.linkPartySheetRender, null);
  page.openLinkPartySheet(tap({ customer: customerId }));
  page.closeLinkPartySheet();
  timers.tick(100);
  page.openLinkPartySheet(tap({ customer: customerId }));
  timers.tick(200);
  assert.ok(page.data.linkPartySheet);
  assert.ok(page.data.linkPartySheetRender);
  page.closeLinkPartySheet();
  timers.tick(220);
  assert.equal(page.data.linkPartySheetRender, null);

  // 3. priceEditSheet：300ms 延迟聚焦 + 提前关闭防反弹 + 220ms 退场与打断重开
  page.openPriceEditSheet(tap({ line: lineId }));
  assert.ok(page.data.priceEditSheet);
  assert.equal(page.data.priceEditFocus, false);
  timers.tick(299);
  assert.equal(page.data.priceEditFocus, false);
  timers.tick(1);
  assert.equal(page.data.priceEditFocus, true);
  page.onPriceEditKeyboardHeight({ detail: { height: 280 } });
  page.closePriceEditSheet();
  assert.equal(page.data.priceEditSheet, null);
  assert.equal(page.data.priceEditFocus, false);
  assert.equal(page.data.priceEditKeyboardHeight, 0);
  assert.ok(page.data.priceEditSheetRender);
  timers.tick(220);
  assert.equal(page.data.priceEditSheetRender, null);
  // 300ms 前提前关闭，到期后不得把 focus 翻回 true
  page.openPriceEditSheet(tap({ line: lineId }));
  timers.tick(100);
  page.closePriceEditSheet();
  timers.tick(300);
  assert.equal(page.data.priceEditFocus, false);
  assert.equal(page.data.priceEditSheetRender, null);
  // 退场 220ms 内打断重开
  page.openPriceEditSheet(tap({ line: lineId }));
  page.closePriceEditSheet();
  timers.tick(100);
  page.openPriceEditSheet(tap({ line: lineId }));
  timers.tick(200);
  assert.ok(page.data.priceEditSheet);
  assert.ok(page.data.priceEditSheetRender);
  assert.equal(page.data.priceEditFocus, false);
  timers.tick(100);
  assert.equal(page.data.priceEditFocus, true);
  page.closePriceEditSheet();
  timers.tick(220);
  assert.equal(page.data.priceEditSheetRender, null);

  // 4. lineEditSheet：220ms 退场 + 退场中打断重开
  page.openLineEditor(tap({ line: lineId }));
  assert.ok(page.data.lineEditSheet);
  assert.equal(page.data.editingLineId, lineId);
  page.onLineEditKeyboardHeight({ detail: { height: 240 } });
  page.closeLineEditSheet();
  assert.equal(page.data.lineEditSheet, null);
  assert.equal(page.data.editingLineId, '');
  assert.equal(page.data.lineEditKeyboardHeight, 0);
  assert.equal(page.data.orderSheetFocusId, '');
  assert.ok(page.data.lineEditSheetRender);
  timers.tick(219);
  assert.ok(page.data.lineEditSheetRender);
  timers.tick(1);
  assert.equal(page.data.lineEditSheetRender, null);
  page.openLineEditor(tap({ line: lineId }));
  page.closeLineEditSheet();
  timers.tick(100);
  page.openLineEditor(tap({ line: lineId }));
  timers.tick(200);
  assert.ok(page.data.lineEditSheet);
  assert.ok(page.data.lineEditSheetRender);
  page.closeLineEditSheet();
  timers.tick(220);
  assert.equal(page.data.lineEditSheetRender, null);
  assert.equal(timers.activeCount(), 0);
});

test('G8-A lock: orderSheet stacks with lineEditSheet and customerSheet without losing drawer state', async t => {
  const timers = installFakeTimers(t);
  const draft = order();
  draft.customers[0].items.push({
    ...draft.customers[0].items[0],
    id: 'line-p2',
    product: '鸡排',
    price: null,
  });
  const lineId = draft.customers[0].items[0].id;
  const { page, setDraft } = setup(t, draft);
  draft.customers[0].customer = '';
  setDraft(draft);
  await page.onShow();
  await page.login();

  // 从全览点明细，订单本与行编辑弹层同时打开
  page.openOrderSheet(tap({ tab: 'all' }));
  page.openLineEditor(tap({ line: lineId }));
  assert.equal(page.data.orderSheetOpen, true);
  assert.equal(page.data.orderSheetMounted, true);
  assert.equal(page.data.lineEditSheet?.lineId, lineId);
  assert.equal(page.data.orderSheetFocusId, `dl-${lineId}`);
  page.closeLineEditSheet();
  timers.tick(220);
  assert.equal(page.data.lineEditSheetRender, null);
  assert.equal(page.data.orderSheetOpen, true, '关闭顶层弹层后订单本抽屉保持打开');

  // previewInSheet 遇未命名客户：在订单本上方叠开 customerSheet，关闭后仍留在订单本
  page.previewInSheet();
  assert.equal(page.data.orderSheetOpen, true);
  assert.equal(page.data.customerSheet?.id, draft.customers[0].id);
  page.closeCustomerSheet();
  timers.tick(220);
  assert.equal(page.data.customerSheetRender, null);
  assert.equal(page.data.orderSheetOpen, true);
  timers.tick(100);
  assert.equal(timers.activeCount(), 0);
});

test('G8-A lock: onHide, clear, onUnload, reload mode/trip change, and clearCurrentTrip leave zero dangling timers', async t => {
  const timers = installFakeTimers(t);
  const draft = order();
  draft.customers[0].items.push({
    ...draft.customers[0].items[0],
    id: 'line-pending',
    product: '蟹棒',
    price: null,
  });
  const customerId = draft.customers[0].id;
  const pricedLineId = draft.customers[0].items[0].id;
  const pendingLineId = 'line-pending';
  let pollHits = 0;
  const { page, handle, setConfirmed, setDraft, setTurns } = setup(t, draft);
  handle(request => {
    if (request.path === '/agent/memory') {
      request.ok({
        draftId: draft.id,
        revision: draft.revision,
        confirmed: false,
        customers: [{ id: 'party-wang', name: '王记餐饮' }],
        aliases: [],
        mentions: [],
        prices: [],
        catalogPrices: [],
      });
      return true;
    }
    if (request.path.startsWith('/agent/turns/')) {
      pollHits += 1;
      request.ok({ status: 'running', events: [] });
      return true;
    }
    return false;
  });
  await page.onShow();
  await page.login();

  // 场景 A1：onHide 立即卸载 closing 弹层并清空全部活跃定时器
  page.openOrderSheet(tap({ tab: 'pending' }));
  page.closeOrderSheet(); // orderSheet closing (240ms)
  page.openCustomerSheet(tap({ customer: customerId }));
  page.closeCustomerSheet(); // customerSheet closing (220ms)
  page.setTempNotice('临时提示'); // 挂 notice 4000ms
  setTurns([{ id: 't-run', text: '测试', materialIds: [], revision: draft.revision, status: 'running', events: [] }]);
  page.turns = [{ id: 't-run', text: '测试', materialIds: [], revision: draft.revision, status: 'running', events: [] }];
  page.setData({ polling: true });
  page.schedule(); // 挂 poll 650ms
  assert.equal(timers.activeCount(), 4, 'onHide 前应有 4 个活跃定时器（orderSheet/customerSheetClose/notice/poll）');

  page.onHide();
  assert.equal(timers.activeCount(), 0, 'onHide 必须清空全部定时器');
  assert.equal(page.data.orderSheetMounted, false, 'onHide 立即卸载退场中的 orderSheet');
  assert.equal(page.data.customerSheetRender, null, 'onHide 立即卸载退场中的 customerSheet');
  assert.equal(page.data.notice, '');
  timers.tick(10000);
  assert.equal(pollHits, 0, 'onHide 后推进时间不应再触发轮询');

  // 场景 A2：onHide 保留仍处于打开态的弹层但清 focus 与所有瞬态定时器（6 路并存）
  page.visible = true;
  page.setData({ polling: false });
  page.openOrderSheet(tap({ tab: 'pending' })); // 挂 orderSheet settle 320ms
  page.fillDrawerPrices([{ lineId: pendingLineId, price: '45' }]); // 挂 drawerHighlight 1600ms
  page.setTempNotice('打开态提示'); // 挂 notice 4000ms
  page.setData({ undoDeleteBar: { text: '已删除', lineId: pendingLineId } });
  page.armUndoDelete(); // 挂 undoDelete 4500ms
  page.openPriceEditSheet(tap({ line: pricedLineId })); // open + priceEditFocus 300ms
  page.setData({ polling: true });
  page.schedule(); // 挂 poll 650ms
  assert.equal(timers.activeCount(), 6, 'onHide 前应有 6 个合法并存定时器');

  page.onHide();
  assert.equal(timers.activeCount(), 0, 'onHide 必须清空全部 6 个活跃定时器');
  assert.equal(page.data.orderSheetOpen, true, 'onHide 保留仍处于打开态的 orderSheet');
  assert.ok(page.data.priceEditSheet, 'onHide 保留仍处于打开态的 priceEditSheet');
  assert.equal(page.data.priceEditFocus, false, 'onHide 清空 priceEditFocus');
  assert.equal(page.data.notice, '');
  assert.equal(page.data.undoDeleteBar, null);
  assert.deepEqual(page.data.priceFlash, {});
  timers.tick(10000);
  assert.equal(pollHits, 0, 'onHide 后推进时间不应再触发轮询');
  assert.equal(page.data.priceEditFocus, false, 'onHide 后推进时间不应触发延迟聚焦');

  // 场景 B：reload 发生 changedMode（录单 -> 送货）彻底清理所有弹层与非轮询定时器
  page.turns = [];
  setTurns([]);
  page.setData({ polling: false });
  page.openOrderSheet(tap({ tab: 'all' }));
  page.openPriceEditSheet(tap({ line: pricedLineId }));
  page.setTempNotice('切模式前提示');
  setConfirmed(true, 'pre-done');
  await page.reload();
  assert.equal(page.data.orderSheetOpen, false);
  assert.equal(page.data.orderSheetMounted, false);
  assert.equal(page.data.priceEditSheet, null);
  assert.equal(page.data.priceEditSheetRender, null);
  assert.equal(page.data.notice, '');
  assert.equal(timers.activeCount(), 0);
  timers.tick(10000);
  assert.equal(page.data.priceEditFocus, false);

  // 场景 C：reload 发生 !sameTrip（换趟）同样清空全部弹层与非轮询定时器
  const nextDraft = order();
  nextDraft.id = 'trip-next-g8a';
  setConfirmed(false, null);
  setDraft(nextDraft);
  await page.reload();
  page.openOrderSheet(tap({ tab: 'all' }));
  page.openCustomerSheet(tap({ customer: nextDraft.customers[0].id }));
  const thirdDraft = order();
  thirdDraft.id = 'trip-third-g8a';
  setDraft(thirdDraft);
  await page.reload();
  assert.equal(page.data.orderSheetMounted, false);
  assert.equal(page.data.customerSheet, null);
  assert.equal(page.data.customerSheetRender, null);
  assert.equal(timers.activeCount(), 0);

  // 场景 D：clear() 与 onUnload() 清空全部 5 组弹层与所有定时器
  page.openOrderSheet(tap({ tab: 'all' }));
  page.openPriceEditSheet(tap({ line: thirdDraft.customers[0].items[0].id }));
  page.setTempNotice('退出前提示');
  page.onUnload();
  assert.equal(page.data.orderSheetMounted, false);
  assert.equal(page.data.priceEditSheet, null);
  assert.equal(page.data.priceEditSheetRender, null);
  assert.equal(page.data.notice, '');
  assert.equal(timers.activeCount(), 0);
  timers.tick(10000);
  assert.equal(page.data.priceEditFocus, false);

  // 场景 E：纯本地 clearCurrentTrip 关闭所有弹层并释放全部定时器
  const emptyLocalDraft = order();
  emptyLocalDraft.id = 'trip-local-clear';
  emptyLocalDraft.customers[0].items[0].product = '';
  setDraft(emptyLocalDraft);
  await page.onShow();
  await page.login();
  page.setData({ text: '本地草稿未发送' });
  page.openOrderSheet(tap({ tab: 'all' }));
  page.openCustomerSheet(tap({ customer: emptyLocalDraft.customers[0].id }));
  page.setTempNotice('清除前提示');
  page.clearCurrentTrip();
  assert.equal(page.data.orderSheetOpen, false);
  assert.equal(page.data.customerSheet, null);
  timers.tick(4500);
  assert.equal(page.data.orderSheetMounted, false);
  assert.equal(page.data.customerSheetRender, null);
  assert.equal(timers.activeCount(), 0);
});

test('G8-A invariant: four top sheets are strictly mutually exclusive and cancel superseded timers', async t => {
  const timers = installFakeTimers(t);
  const draft = order();
  draft.customers[0].partyId = undefined;
  const customerId = draft.customers[0].id;
  const lineId = draft.customers[0].items[0].id;
  const { page, handle } = setup(t, draft);
  handle(request => {
    if (request.path === '/agent/memory') {
      request.ok({
        draftId: draft.id,
        revision: draft.revision,
        confirmed: false,
        customers: [{ id: 'party-wang', name: '王记餐饮' }],
        aliases: [],
        mentions: [],
        prices: [],
        catalogPrices: [],
      });
      return true;
    }
    return false;
  });
  await page.onShow();
  await page.login();

  const countOpenTop = () => [
    page.data.customerSheet,
    page.data.linkPartySheet,
    page.data.priceEditSheet,
    page.data.lineEditSheet,
  ].filter(Boolean).length;

  // customer -> priceEdit（同时验证键盘高度清零与互斥）
  page.openCustomerSheet(tap({ customer: customerId }));
  page.onCustomerSheetKeyboardHeight({ detail: { height: 220 } });
  assert.equal(page.overlays().snapshot().activeTop, 'customer');
  assert.equal(countOpenTop(), 1);

  page.openPriceEditSheet(tap({ line: lineId })); // 挂 300ms priceEditFocus 定时器
  assert.equal(page.overlays().snapshot().activeTop, 'priceEdit');
  assert.equal(countOpenTop(), 1);
  assert.equal(page.data.customerSheet, null);
  assert.equal(page.data.customerSheetRender, null);
  assert.equal(page.data.customerSheetKeyboardHeight, 0);
  assert.equal(page.timers().has('priceEditFocus'), true);

  // priceEdit（300ms 聚焦未到期）-> lineEdit：取消 priceEditFocus 定时器，推进时间不得反弹 focus
  timers.tick(100);
  page.openLineEditor(tap({ line: lineId }));
  assert.equal(page.overlays().snapshot().activeTop, 'lineEdit');
  assert.equal(countOpenTop(), 1);
  assert.equal(page.data.priceEditSheet, null);
  assert.equal(page.data.priceEditSheetRender, null);
  assert.equal(page.data.priceEditFocus, false);
  assert.equal(page.timers().has('priceEditFocus'), false);
  timers.tick(350);
  assert.equal(page.data.priceEditFocus, false, '被取代的 priceEditSheet 不得在 300ms 后反弹聚焦');

  // lineEdit -> linkParty：清零 editingLineId 与 lineEditSheetRender
  page.onLineEditKeyboardHeight({ detail: { height: 260 } });
  page.openLinkPartySheet(tap({ customer: customerId }));
  assert.equal(page.overlays().snapshot().activeTop, 'linkParty');
  assert.equal(countOpenTop(), 1);
  assert.equal(page.data.lineEditSheet, null);
  assert.equal(page.data.lineEditSheetRender, null);
  assert.equal(page.data.editingLineId, '');
  assert.equal(page.data.lineEditKeyboardHeight, 0);

  // closing 态的 customerSheet 被 linkPartySheet 互斥取代：立即卸载旧 Render 并取消旧 220ms 退场定时器
  page.openCustomerSheet(tap({ customer: customerId }));
  page.closeCustomerSheet();
  assert.ok(page.data.customerSheetRender);
  assert.equal(page.timers().has('customerSheetClose'), true);
  timers.tick(80);
  page.openLinkPartySheet(tap({ customer: customerId }));
  assert.equal(page.data.customerSheetRender, null);
  assert.equal(page.timers().has('customerSheetClose'), false);
  assert.equal(page.overlays().snapshot().activeTop, 'linkParty');
  timers.tick(250);
  assert.ok(page.data.linkPartySheet);
  assert.ok(page.data.linkPartySheetRender);
  assert.equal(timers.activeCount(), 0);
});

test('G8-A invariant: orderSheet open/tab-switch/close collapses attached top sheets and clears timers', async t => {
  const timers = installFakeTimers(t);
  const draft = order();
  draft.customers[0].partyId = undefined;
  draft.customers[0].items.push({
    ...draft.customers[0].items[0],
    id: 'line-pending',
    product: '蟹棒',
    price: null,
  });
  const customerId = draft.customers[0].id;
  const pricedLineId = draft.customers[0].items[0].id;
  const { page, handle } = setup(t, draft);
  handle(request => {
    if (request.path === '/agent/memory') {
      request.ok({
        draftId: draft.id,
        revision: draft.revision,
        confirmed: false,
        customers: [{ id: 'party-wang', name: '王记餐饮' }],
        aliases: [],
        mentions: [],
        prices: [],
        catalogPrices: [],
      });
      return true;
    }
    return false;
  });
  await page.onShow();
  await page.login();

  // 1. 切 Tab 收拢打开中的 priceEditSheet 并取消 300ms 聚焦定时器
  page.openOrderSheet(tap({ tab: 'all' }));
  timers.tick(320);
  page.openPriceEditSheet(tap({ line: pricedLineId }));
  assert.equal(page.timers().has('priceEditFocus'), true);
  page.openOrderSheet(tap({ tab: 'pending' }));
  assert.equal(page.data.orderSheetTab, 'pending');
  assert.equal(page.data.priceEditSheet, null);
  assert.equal(page.data.priceEditSheetRender, null);
  assert.equal(page.data.priceEditFocus, false);
  assert.equal(page.timers().has('priceEditFocus'), false);
  timers.tick(350);
  assert.equal(page.data.priceEditFocus, false);

  // 2. 关闭 orderSheet 收拢 lineEditSheet
  page.openLineEditor(tap({ line: pricedLineId }));
  assert.ok(page.data.lineEditSheet);
  page.closeOrderSheet();
  assert.equal(page.data.lineEditSheet, null);
  assert.equal(page.data.lineEditSheetRender, null);
  assert.equal(page.data.editingLineId, '');
  timers.tick(240);
  assert.equal(page.data.orderSheetMounted, false);

  // 3. 关闭 orderSheet 收拢 customerSheet，不留孤儿弹层
  page.openOrderSheet(tap({ tab: 'all' }));
  page.openCustomerSheet(tap({ customer: customerId }));
  assert.ok(page.data.customerSheet);
  page.closeOrderSheet();
  assert.equal(page.data.customerSheet, null);
  assert.equal(page.data.customerSheetRender, null);
  timers.tick(240);
  assert.equal(page.data.orderSheetMounted, false);

  // 4. 重开 orderSheet 收拢 linkPartySheet（无残留定时器）
  page.openOrderSheet(tap({ tab: 'all' }));
  page.openLinkPartySheet(tap({ customer: customerId }));
  assert.ok(page.data.linkPartySheet);
  page.openOrderSheet(tap({ tab: 'pending' }));
  assert.equal(page.data.linkPartySheet, null);
  assert.equal(page.data.linkPartySheetRender, null);
  assert.equal(page.timers().has('linkPartySheetClose'), false);
  timers.tick(320);
  assert.equal(page.data.orderSheetSettled, true);
  page.closeOrderSheet();
  timers.tick(240);

  // 5. orderSheet 关闭状态下，customerSheet 仍可独立打开与退场
  assert.equal(page.data.orderSheetMounted, false);
  page.openCustomerSheet(tap({ customer: customerId }));
  assert.ok(page.data.customerSheet);
  page.closeCustomerSheet();
  timers.tick(220);
  assert.equal(page.data.customerSheetRender, null);
  assert.equal(timers.activeCount(), 0);
});

test('G8-A invariant: per-page instance isolation and zero external dependencies in overlay-state', t => {
  const timers = installFakeTimers(t);
  const draft = order();
  const { pageFor } = setup(t, draft);
  const pageA = pageFor('agent');
  const pageB = pageFor('agent');
  t.after(() => { pageA.onHide(); pageB.onHide(); });

  assert.notEqual(pageA.timers(), pageB.timers(), '不同页面实例不得共享 TimerRegistry');
  assert.notEqual(pageA.overlays(), pageB.overlays(), '不同页面实例不得共享 OverlayController');

  let firedA = false;
  pageA.timers().set('notice', () => { firedA = true; }, 200);
  pageB.timers().clearAll();
  assert.equal(pageA.timers().has('notice'), true, '实例 B 清空定时器不得影响实例 A');
  timers.tick(200);
  assert.equal(firedA, true);

  // 静态红线：overlay-state.ts 零外部运行时依赖
  const path = require('node:path');
  const overlaySource = fs.readFileSync(
    path.resolve(__dirname, '../code/miniprogram/pages/agent/overlay-state.ts'),
    'utf8',
  );
  assert.equal(/^\s*(import|export\s+.*from)\b/m.test(overlaySource), false, 'overlay-state.ts 必须保持零外部模块依赖');
  assert.equal(/\brequire\s*\(/.test(overlaySource), false, 'overlay-state.ts 不得调用 require');
});

function createUndoableTurn(event, revision, id = 'undo-turn', lines = ['老王 水饺 +2 箱', '老王 虾丸 +1 袋']) {
  return {
    id,
    text: '老王两箱水饺一袋虾丸',
    materialIds: [],
    revision,
    status: 'completed',
    events: [
      event('change', { lines }),
      event('end', { status: 'completed', text: '订单本已更新。', revision }),
    ],
  };
}

test('Agent undo requires modal confirmation, respects terminology, and cancels with zero side effects', async t => {
  const draft = order();
  const { page, requests, event, setTurns } = setup(t, draft);
  const turn = createUndoableTurn(event, draft.revision);
  setTurns([turn]);
  const modals = [];
  const toasts = [];
  global.wx.showModal = spec => modals.push(spec);
  global.wx.showToast = spec => toasts.push(spec);

  await page.onShow();
  await page.login();
  assert.equal(page.data.turns[0].canUndo, true);
  const reqCountBefore = requests.length;

  page.undo(tap({ id: turn.id }));
  assert.equal(modals.length, 1);
  const modal = modals[0];
  assert.equal(modal.title, '撤回这一步');
  assert.equal(
    modal.content,
    '撤回后本趟订单将退回这一步之前（取消本轮 2 条改动），无法恢复，确定撤回吗？',
  );
  assert.equal(modal.content.includes('草稿'), false, '弹窗文案不得出现「草稿」');
  assert.equal(modal.content.includes('单据本'), false, '弹窗文案不得出现「单据本」');
  assert.equal(modal.confirmText, '确认撤回');
  assert.ok(modal.confirmText.length <= 4, 'confirmText 最多 4 字');
  assert.equal(modal.cancelText, '取消');
  assert.ok(modal.cancelText.length <= 4, 'cancelText 最多 4 字');
  assert.equal(modal.confirmColor, '#C81E1E');
  assert.equal(requests.length, reqCountBefore, '未确认前不得发任何请求或埋点');

  modal.success({ confirm: false });
  await settle();
  assert.equal(requests.length, reqCountBefore, '取消确认必须零副作用');
  assert.equal(requests.some(r => r.path === '/agent/card-actions' && r.data.action === 'undo'), false);
  assert.equal(requests.some(r => r.path === `/agent/turns/${turn.id}/undo`), false);
  assert.equal(page.data.turns[0].undone, false);
  assert.equal(page.data.turns[0].canUndo, true);
  assert.equal(page.data.error, '');
  assert.equal(toasts.length, 0);

  // 变更条数为 0 时走兜底文案
  page.setData({ turns: [{ ...page.data.turns[0], changes: [] }] });
  page.undo(tap({ id: turn.id }));
  assert.equal(modals.length, 2);
  assert.equal(
    modals[1].content,
    '撤回后本趟订单将退回这一步之前，无法恢复，确定撤回吗？',
  );
  modals[1].success({ confirm: false });
});

test('Agent undo executes on confirm with toast and reports error honestly on failure', async t => {
  // 1. 确认成功路径
  {
    const draft = order();
    const { page, requests, event, setTurns, setDraft, handle } = setup(t, draft);
    const turn = createUndoableTurn(event, draft.revision);
    setTurns([turn]);
    const modals = [];
    const toasts = [];
    global.wx.showModal = spec => modals.push(spec);
    global.wx.showToast = spec => toasts.push(spec);
    handle(request => {
      if (request.path === `/agent/turns/${turn.id}/undo`) {
        assert.ok(request.data.requestId, '撤回请求必须带 requestId');
        const next = { ...draft, revision: draft.revision + 1 };
        setDraft(next);
        setTurns([{ ...turn, events: [...turn.events, event('undo', { revision: next.revision })] }]);
        request.ok({ revision: next.revision });
        return true;
      }
      return false;
    });

    await page.onShow();
    await page.login();
    page.undo(tap({ id: turn.id }));
    assert.equal(modals.length, 1);
    modals[0].success({ confirm: true });
    await settle();

    assert.equal(
      requests.filter(r => r.path === '/agent/card-actions' && r.data.action === 'undo').length,
      1,
    );
    assert.equal(
      requests.filter(r => r.path === `/agent/turns/${turn.id}/undo`).length,
      1,
    );
    assert.equal(page.data.turns[0].undone, true);
    assert.equal(page.data.turns[0].canUndo, false);
    assert.equal(page.data.error, '');
    assert.equal(toasts.at(-1)?.title, '已撤回这一步');
  }

  // 2. 撤回接口失败路径：绝不误报成功
  {
    const draft = order();
    const { page, requests, event, setTurns, handle } = setup(t, draft);
    const turn = createUndoableTurn(event, draft.revision, 'undo-fail-turn');
    setTurns([turn]);
    const modals = [];
    const toasts = [];
    global.wx.showModal = spec => modals.push(spec);
    global.wx.showToast = spec => toasts.push(spec);
    handle(request => {
      if (request.path === `/agent/turns/${turn.id}/undo`) {
        request.ok({ error: 'undo_failed', message: '撤回失败，请稍后重试' }, 500);
        return true;
      }
      return false;
    });

    await page.onShow();
    await page.login();
    page.undo(tap({ id: turn.id }));
    modals[0].success({ confirm: true });
    await settle();

    assert.equal(
      requests.filter(r => r.path === `/agent/turns/${turn.id}/undo`).length,
      1,
    );
    assert.match(page.data.error, /撤回失败/);
    assert.equal(toasts.some(item => item.title === '已撤回这一步'), false, '接口失败绝不误报已撤回');
    assert.equal(page.data.turns[0].undone, false);
  }
});

test('Agent undo blocks re-entry while modal is open and prevents stale callbacks after clear from unlocking new modal', async t => {
  const draft = order();
  const { page, requests, event, setTurns } = setup(t, draft);
  const turn = createUndoableTurn(event, draft.revision);
  setTurns([turn]);
  const modals = [];
  global.wx.showModal = spec => modals.push(spec);

  await page.onShow();
  await page.login();

  // 连点防重入
  page.undo(tap({ id: turn.id }));
  page.undo(tap({ id: turn.id }));
  assert.equal(modals.length, 1, '弹窗未关闭前连点不得重复弹窗');

  // 取消后释放锁
  modals[0].success({ confirm: false });
  page.undo(tap({ id: turn.id }));
  assert.equal(modals.length, 2, '取消后锁应释放');

  // clear() 后旧弹窗延迟回调不得误清后续新弹窗的锁，也不得污染新会话报错
  const staleModal = modals[1];
  page.clear();
  await page.login();
  page.undo(tap({ id: turn.id }));
  assert.equal(modals.length, 3, 'clear 后应可正常打开新弹窗');

  const reqCountBeforeStale = requests.length;
  staleModal.success({ confirm: false });
  staleModal.fail({ errMsg: 'showModal:fail stale' });
  assert.equal(page.data.error, '', '旧弹窗延迟 fail 不得污染新会话错误');
  assert.equal(requests.length, reqCountBeforeStale);

  // 新弹窗仍在展示中，再点 undo 仍应被防重入拦截
  page.undo(tap({ id: turn.id }));
  assert.equal(modals.length, 3, '旧弹窗延迟回调不得误解锁新弹窗');

  // 关闭新弹窗后锁释放
  modals[2].success({ confirm: false });
  page.undo(tap({ id: turn.id }));
  assert.equal(modals.length, 4);
  modals[3].success({ confirm: false });
});

test('Agent undo reports modal.fail honestly without side effects and releases lock', async t => {
  const draft = order();
  const { page, requests, event, setTurns } = setup(t, draft);
  const turn = createUndoableTurn(event, draft.revision);
  setTurns([turn]);
  const modals = [];
  global.wx.showModal = spec => modals.push(spec);

  await page.onShow();
  await page.login();
  const reqCountBefore = requests.length;

  page.undo(tap({ id: turn.id }));
  assert.equal(modals.length, 1);
  modals[0].fail({ errMsg: 'showModal:fail' });
  await settle();

  assert.equal(requests.length, reqCountBefore, 'modal.fail 不得发埋点或撤回请求');
  assert.equal(page.data.error, '确认框打开失败，请重试。');

  // 锁已释放，可重试打开弹窗
  page.undo(tap({ id: turn.id }));
  assert.equal(modals.length, 2);
  modals[1].success({ confirm: false });

  // wx.showModal 同步抛错时同样诚实报错且释放锁
  page.setData({ error: '' });
  global.wx.showModal = () => { throw new Error('showModal sync failure'); };
  assert.doesNotThrow(() => page.undo(tap({ id: turn.id })));
  await settle();
  assert.equal(requests.length, reqCountBefore, '同步抛错不得发埋点或撤回请求');
  assert.equal(page.data.error, '确认框打开失败，请重试。');

  global.wx.showModal = spec => modals.push(spec);
  page.undo(tap({ id: turn.id }));
  assert.equal(modals.length, 3, '同步抛错后防重入锁必须已释放');
  modals[2].success({ confirm: false });
});

test('Agent undo blocks stale confirmation when state changes while modal is open', async t => {
  const scenarios = [
    {
      name: 'revision changed',
      mutate: page => { page.draft = { ...page.draft, revision: page.draft.revision + 1 }; },
      expectNotify: true,
    },
    {
      name: 'draftId changed',
      mutate: page => { page.draft = { ...page.draft, id: 'other-draft' }; },
      expectNotify: true,
    },
    {
      name: 'confirmed became true',
      mutate: page => { page.setData({ confirmed: true }); },
      expectNotify: true,
    },
    {
      name: 'polling became true',
      mutate: page => { page.setData({ polling: true }); },
      expectNotify: true,
    },
    {
      name: 'busy became true',
      mutate: page => { page.setData({ busy: true }); },
      expectNotify: true,
    },
    {
      name: 'turn.canUndo became false',
      mutate: page => { page.setData({ turns: [{ ...page.data.turns[0], canUndo: false }] }); },
      expectNotify: true,
    },
    {
      name: 'logged out via clear()',
      mutate: page => { page.clear(); },
      expectNotify: false,
    },
  ];

  for (const scenario of scenarios) {
    const draft = order();
    const { page, requests, event, setTurns } = setup(t, draft);
    const turn = createUndoableTurn(event, draft.revision);
    setTurns([turn]);
    const modals = [];
    const toasts = [];
    global.wx.showModal = spec => modals.push(spec);
    global.wx.showToast = spec => toasts.push(spec);

    await page.onShow();
    await page.login();
    const reqCountBefore = requests.length;

    page.undo(tap({ id: turn.id }));
    assert.equal(modals.length, 1, scenario.name);
    scenario.mutate(page);
    modals[0].success({ confirm: true });
    await settle();

    assert.equal(requests.length, reqCountBefore, `${scenario.name}: 状态变化后不得发埋点或撤回请求`);
    if (scenario.expectNotify) {
      assert.equal(toasts.at(-1)?.title, '本趟订单已更新，请重新核对', scenario.name);
    } else {
      assert.equal(toasts.length, 0, `${scenario.name}: clear 后静默中止不弹提示`);
    }
  }
});

test('Agent undo ignores non-undoable states without opening modal or sending requests', async t => {
  const draft = order();
  const { page, requests, event, setTurns } = setup(t, draft);
  const turn = createUndoableTurn(event, draft.revision);
  setTurns([turn]);
  const modals = [];
  global.wx.showModal = spec => modals.push(spec);

  await page.onShow();
  await page.login();
  const reqCountBefore = requests.length;

  // canUndo === false
  page.setData({ turns: [{ ...page.data.turns[0], canUndo: false }] });
  page.undo(tap({ id: turn.id }));
  page.setData({ turns: [{ ...page.data.turns[0], canUndo: true }] });

  // busy === true
  page.setData({ busy: true });
  page.undo(tap({ id: turn.id }));
  page.setData({ busy: false });

  // polling === true
  page.setData({ polling: true });
  page.undo(tap({ id: turn.id }));
  page.setData({ polling: false });

  // confirmed === true
  page.setData({ confirmed: true });
  page.undo(tap({ id: turn.id }));
  page.setData({ confirmed: false });

  // 不存在的 turn id
  page.undo(tap({ id: 'missing-turn' }));

  assert.equal(modals.length, 0, '非可撤回态不得弹窗');
  assert.equal(requests.length, reqCountBefore, '非可撤回态不得发任何请求或埋点');
});

test('P0: current queue routes through the order book, rejects stale taps and previews without confirming', async t => {
  const initial = order();
  const { page, setDraft, setConfirmed, handle, requests } = setup(t, initial);
  const edited = structuredClone(initial);
  const item = edited.customers[0].items[0];
  Object.assign(item, { quantity: '', unit: '', price: null });
  setDraft(edited);
  const action = () => {
    const { draftId, revision, primary } = page.data.draftSummary.queue;
    return tap({ draftId, revision, action: primary.action });
  };
  handle(req => {
    if (req.path !== '/trips/preview') return false;
    req.ok({ preview: { ...previewTrip(edited, true), previewId: 'only-preview', draftId: edited.id,
      revision: edited.revision, choices: [null] } });
    return true;
  });
  await page.onShow();
  await page.login();
  assert.equal(page.data.turns.length, 0);
  const first = action();
  await page.openOrderSheet(first);
  assert.equal(page.data.orderSheetTab, 'pending');
  assert.equal(page.data.orderSheetStep, 'list');
  assert.deepEqual(page.data.priceDrawerRows.map(r => r.lineId), [item.id]);
  page.closeOrderSheet();

  Object.assign(item, { quantity: '1', unit: '袋' });
  edited.revision++;
  await page.onShow();
  await page.openOrderSheet(first);
  assert.equal(page.data.orderSheetOpen, false);
  await page.openOrderSheet(action());
  assert.equal(page.data.draftSummary.queue.primary.stage, 2);
  assert.equal(page.data.orderSheetTab, 'pending');
  assert.equal(page.data.priceDrawerRows[0].price, '');
  page.editPriceDrawerPrice({ ...tap({ line: item.id }), detail: { value: '9.50' } });
  await page.openOrderSheet(action());
  assert.equal(page.data.priceDrawerRows[0].price, '9.50');
  assert.equal(page.data.priceDrawerDirty, true);
  page.closeOrderSheet();

  item.price = '8.25';
  edited.revision++;
  await page.onShow();
  const preview = action();
  const data = preview.currentTarget.dataset;
  for (const stale of [{ draftId: 'previous' }, { revision: edited.revision - 1 }, { action: 'openPending' }]) {
    await page.openOrderSheet(tap({ ...data, ...stale }));
  }
  assert.equal(requests.some(r => r.path === '/trips/preview'), false);
  await page.openOrderSheet(preview);
  assert.equal(page.data.orderSheetStep, 'preview');
  assert.equal(page.data.sheetPreview.id, 'only-preview');
  assert.equal(page.data.sheetPreview.displayTotal, '¥8.25');
  setConfirmed(true, 'only-preview');
  await page.onShow();
  assert.equal(page.data.draftSummary, null);
  await page.openOrderSheet(preview);
  assert.equal(page.data.orderSheetOpen, false);
  assert.equal(requests.filter(r => r.path === '/trips/preview').length, 1);
  assert.equal(requests.some(r => r.path === '/trips/confirm'), false);
});

function sixStoreDraft() {
  const counts = [5, 3, 3, 2];
  let seq = 0;
  const items = counts.map((count, shopIndex) => Array.from({ length: count }, (_, lineIndex) => ({
    id: `six-l${++seq}`, product: `货品${seq}`, brand: '', specification: '', unit: '箱', quantity: '2',
    price: shopIndex === 0 && lineIndex >= 2 ? '64' : null,
    catalogStatus: shopIndex === 0 && lineIndex < 2 ? 'ambiguous' : null,
    priceSource: null, priceHint: null,
  })));
  const customers = counts.map((count, index) => ({
    id: `six-s${index + 1}`, customer: `门店${index + 1}`,
    ...(index === 0 ? { partyId: undefined } : { partyId: null }),
    items: items[index],
  }));
  return {
    draft: { id: 'trip-six', revision: 3, customers },
    receipt: {
      customerCount: 4, sourceHeader: '图 6 张', failedImageCount: 0,
      items: customers.map((customer, index) => ({
        customerId: customer.id, customer: customer.customer, unnamed: false,
        sourceText: `图${index + 1}`, added: counts[index],
      })),
    },
  };
}

function sixMemory(request, draft) {
  return request.ok({
    draftId: draft.id, revision: draft.revision, confirmed: false,
    customers: [], mentions: [{ draftCustomerId: 'six-s1', resolution: { status: 'ambiguous',
      candidates: [{ customerId: 'p-six-a', canonicalName: '门店1东街' }, { customerId: 'p-six-b', canonicalName: '门店1河西' }] } }],
    prices: [], catalogPrices: [],
    catalogChoices: ['six-l1', 'six-l2'].map(lineId => ({
      draftCustomerId: 'six-s1', lineId, status: 'ambiguous', priceHint: '选规格',
      candidates: [{ productId: 'p-duck', variantId: `v-${lineId}`, product: '货品', brand: '甲牌',
        specification: '500g', unit: '箱', priceCents: 7000, status: 'active' }],
    })),
  });
}

test('P0-1: six-photo report keeps one primary action, opens pictures and keeps receipt details in the order book', async t => {
  const { draft, receipt } = sixStoreDraft();
  const { page, event, handle, setTurns, setDraft, setConfirmed } = setup(t, draft);
  const oldTurn = {
    id: 'turn-old', text: '上一轮', materialIds: ['old-m'], revision: 1, status: 'completed',
    events: [
      event('change', { lines: ['新增 1 样'] }),
      event('end', { status: 'completed', text: '上一轮记好了', revision: 2, roundReceipt: {
        customerCount: 1, sourceHeader: '图 1 张', failedImageCount: 1,
        items: [{ customerId: 'old-shop', customer: '旧店', unnamed: false, sourceText: '图1', added: 1 }],
      } }),
    ],
  };
  const latestTurn = {
    id: 'turn-six', text: '六张截图', materialIds: ['m1', 'm2', 'm3', 'm4', 'm5', 'm6'], revision: 0, status: 'completed',
    events: [
      event('change', { lines: ['图 1 新增 2 样', '图 2 新增 3 样', '图 3 新增 3 样', '图 4 新增 1 样', '图 5 新增 2 样', '图 6 新增 2 样'] }),
      event('end', { status: 'completed', text: '本轮整理完成', revision: draft.revision, elapsedMs: 9000, roundReceipt: receipt }),
    ],
  };
  setTurns([oldTurn, latestTurn]);
  handle(request => request.path === '/agent/memory' ? sixMemory(request, draft) : false);
  await page.onShow();
  await page.login();

  const before = page.data.draftSummary.queue;
  assert.equal(before.failedImageCount, 1, '六张新图不消除旧回合的未知漏图');
  assert.equal(before.blockerCount, 4);
  const oldImage = before.blockers[0];
  assert.deepEqual([oldImage.kind, oldImage.turnId, oldImage.materialId], ['image', oldTurn.id, '']);
  page.openOrderSheet(tap({ tab: 'pending' }));
  let modal;
  global.wx.showModal = spec => { modal = spec; };
  page.reviewPending(tap({ key: oldImage.key }));
  modal.success({ confirm: false });
  assert.equal(page.data.draftSummary.queue.failedImageCount, 1);
  page.reviewPending(tap({ key: oldImage.key }));
  modal.success({ confirm: true });
  await page.reload();
  const q = page.data.draftSummary.queue;
  assert.deepEqual(q.round, { turnId: 'turn-six', imageCount: 6, customerCount: 4, lineCount: 13 });
  assert.deepEqual([q.customerCount, q.lineCount, q.knownTotalCents, q.knownTotalLabel], [4, 13, 38400, '¥384.00']);
  assert.deepEqual(q.blockers.map(item => item.kind), ['customer', 'variant', 'variant']);
  assert.equal(q.blockerCount, 3);
  assert.equal(q.blockerText, '1 家待确认客户 · 2 样待选款');
  assert.equal(q.priceCount, 10);
  assert.deepEqual(q.primary, { stage: 1, action: 'openPending', tab: 'pending', label: '开始核对（3 项）' });
  assert.equal(q.failedImageCount, 0);
  const summary = page.data.draftSummary;
  assert.equal(summary.reportTurnId, 'turn-six');
  assert.deepEqual([page.data.turns[1].pictures, summary.customerCount, summary.lineCount], [6, 4, 13]);
  assert.equal(summary.reportAmount, '已算 ¥384.00');
  assert.equal(summary.stageText, '1 家待确认客户 · 2 样待选款');
  assert.equal(summary.nextStageText, undefined);
  assert.equal(summary.pendingTabCount, 3);
  assert.equal(page.data.turns[0].roundReceipt.failedImageCount, 1, '旧轮保留自己的回执与失败数');
  assert.equal(page.data.turns[0].id === summary.reportTurnId, false, '旧轮不得套用当前动作');
  assert.equal(page.data.turns[1].id, summary.reportTurnId);

  const wxml = fs.readFileSync(require.resolve('../code/dist/pages/agent/index.wxml'), 'utf8');
  const entries = wxml.match(/data-draft-id="\{\{draftSummary\.queue\.draftId\}\}"/g) ?? [];
  assert.equal(entries.length, 2, '战报与订单本全览共用主动作');
  const firstEntry = wxml.indexOf('data-draft-id="{{draftSummary.queue.draftId}}"');
  const secondEntry = wxml.indexOf('data-draft-id="{{draftSummary.queue.draftId}}"', firstEntry + 1);
  for (const at of [firstEntry, secondEntry]) {
    const block = wxml.slice(at, at + 260);
    assert.ok(block.includes('data-revision="{{draftSummary.queue.revision}}"'));
    assert.ok(block.includes('data-action="{{draftSummary.queue.primary.action}}"'));
    assert.ok(block.includes('bindtap="openOrderSheet"'));
  }
  const battleAt = wxml.indexOf('class="battle-report"');
  assert.ok(battleAt > 0 && battleAt < firstEntry);
  assert.ok(wxml.includes('{{turn.pictures}} 张订单截图'));
  assert.ok(wxml.includes('bindtap="previewTurnPictures"'));
  assert.ok(wxml.includes('bindtap="toggleTurnReceipt"'));
  assert.ok(wxml.includes('本轮共整理 {{turn.roundReceipt.customerCount}} 家'));
  assert.equal(page.data.expandedReceiptTurns['turn-six'], undefined);
  page.openOrderSheet(tap({ tab: 'all' }));
  page.toggleTurnReceipt(tap({ turn: 'turn-six' }));
  assert.equal(page.data.expandedReceiptTurns['turn-six'], true);
  assert.equal(page.data.reportReceipt.id, 'turn-six');
  if (fs.existsSync(wcc)) assert.match(compileAgentTemplate()(page.data).text, /分店详情（4 家）.*收起/);
  page.closeOrderSheet();

  setConfirmed(true, 'pre-x');
  await page.onShow();
  assert.deepEqual(page.data.missingPictures, {});
  assert.deepEqual(page.data.expandedReceiptTurns, {}, '切送货态重置回执展开');
  assert.deepEqual(page.data.expandedChangeTurns, {}, '切送货态重置预览展开');
  assert.equal(page.data.draftSummary, null);

  setConfirmed(false, null);
  setDraft({ id: 'trip-next', revision: 0, customers: [{ id: 'next-c', customer: '', items: [] }] });
  setTurns([]);
  await page.onShow();
  assert.deepEqual(page.data.missingPictures, {});
  assert.equal(page.data.reportReceipt, null);
  page.clear();
  assert.deepEqual(page.data.expandedReceiptTurns, {});
});

test('P0-1: failed photos stay visible, can preview/resend and survive same-trip delivery switch', async t => {
  const { draft, receipt } = sixStoreDraft();
  const failedReceipt = { ...receipt, failedImageCount: 2 };
  const { page, event, handle, setTurns, setConfirmed } = setup(t, draft);
  const oldTurn = {
    id: 'turn-six-old', text: '旧轮', materialIds: [], revision: 1, status: 'completed',
    events: [event('end', { status: 'completed', text: '旧轮回执', revision: 2, roundReceipt: {
      customerCount: 1, sourceHeader: '图 1 张', failedImageCount: 1,
      items: [{ customerId: 'old', customer: '旧店', unnamed: false, sourceText: '图1', added: 1 }],
    } })],
  };
  const latestTurn = {
    id: 'turn-six', text: '混合漏图', materialIds: ['m1', 'm2', 'm3', 'm4', 'm5', 'm6'], revision: 0, status: 'completed',
    events: [
      event('step', { id: 'image-0', state: 'done' }),
      event('step', { id: 'image-5', state: 'failed' }),
      event('change', { lines: ['图 1 新增 2 样', '图 2 新增 3 样'] }),
      event('end', { status: 'completed', text: '仍有漏图', revision: draft.revision, roundReceipt: failedReceipt }),
    ],
  };
  setTurns([oldTurn, latestTurn]);
  const downloads = [];
  const previews = [];
  Object.assign(global.wx, {
    downloadFile: request => {
      const id = /materials\/([^/]+)\/content/.exec(request.url)?.[1] ?? 'x';
      downloads.push(id);
      setTimeout(() => request.success({ statusCode: 200, tempFilePath: `/tmp/${id}.jpg` }), 1);
    },
    previewImage: spec => previews.push(spec),
  });
  handle(request => {
    if (request.path !== '/agent/memory') return false;
    request.ok({ draftId: draft.id, revision: draft.revision, confirmed: false,
      customers: [], mentions: [], prices: [], catalogChoices: [] });
    return true;
  });
  await page.onShow();
  await page.login();

  const q = page.data.draftSummary.queue;
  assert.equal(q.failedImageCount, 3, '原回合一张未知图、本回合一张已知一张未知');
  assert.deepEqual(page.data.draftSummary.pendingItems.filter(item => item.kind === 'image')
    .map(item => item.materialId), ['m6', '', '']);
  assert.equal(page.data.turns[0].roundReceipt.failedImageCount, 1, '历史回执保留自己的失败数');
  assert.equal(page.data.turns[1].roundReceipt.failedImageCount, 2);

  const wxml = fs.readFileSync(require.resolve('../code/dist/pages/agent/index.wxml'), 'utf8');
  const battle = wxml.slice(wxml.indexOf('class="battle-report"'), wxml.indexOf('id="latest"'));
  assert.ok(battle.includes('draftSummary.queue.failedImageCount > 0'));
  assert.doesNotMatch(battle, /expandedReceiptTurns|expandedChangeTurns/);
  if (fs.existsSync(wcc)) {
    const tree = compileAgentTemplate()(page.data);
    assert.match(tree.text, /3 张未识别/);
    assert.equal(tree.count('resendMissing'), 1);
    assert.equal(tree.count('reviewPending'), 2);
  }
  assert.ok(wxml.includes("item.kind === 'image' && item.materialId"));

  await until(() => page.data.materialThumbs['m6']);
  await page.previewThumb(tap({ group: '', id: 'm6' }));
  assert.equal(previews.at(-1).current, '/tmp/m6.jpg', '待办区点原图打开漏图');
  assert.equal(page.data.draftSummary.lineCount, 13, '漏图不清掉已成功行');

  page.setData({ readyImages: [{ id: 'm-ready', name: '重发.png' }],
    materialThumbs: { ...page.data.materialThumbs, 'm-ready': '/tmp/m-ready.jpg' } });
  page.attachReady(tap({ id: 'm-ready' }));
  assert.ok(page.data.attachments.some(item => item.id === 'm-ready'), '底部附上原图后留给人工发送');
  assert.deepEqual(page.data.readyImages, []);
  assert.equal(page.data.draftSummary.lineCount, 13);

  await page.previewTurnPictures(tap({ turn: 'turn-six' }));
  assert.equal(page.data.draftSummary.queue.failedImageCount, 3);
  const thumbs = { ...page.data.materialThumbs };
  setConfirmed(true, 'pre-mix');
  await page.onShow();
  assert.deepEqual(page.data.materialThumbs, thumbs, '同趟切送货保留已下载缩略图');
  assert.deepEqual(page.data.missingPictures, {});
});

test('P0-2/P0-3: one focused question area with two shared action entries', () => {
  const read = file => fs.readFileSync(require.resolve(`../code/dist/${file}`), 'utf8');
  const wxml = read('pages/agent/index.wxml');
  const wxss = read('pages/agent/index.wxss');
  const count = (source, token) => source.split(token).length - 1;
  assert.equal(count(wxml, '<template is="focus-task"'), 1, '唯一待办区只挂载一次');
  assert.equal(count(wxml, 'is="pending-conflicts"'), 1);
  assert.equal(count(wxml, 'is="customer-choices"'), 1);
  assert.equal(count(wxml, 'is="catalog-choices"'), 1);
  assert.equal(wxml.includes('todoChecklist'), false);
  assert.equal(wxml.includes('class="focus-card todo-card"'), false);
  assert.equal(wxml.includes('inline-customer'), false);
  assert.equal(wxml.includes('只看待填价'), false);
  assert.equal(wxml.includes('order-sheet-tabs'), false);
  assert.ok(wxml.includes('sheet-pending-entry'));
  assert.ok(wxss.includes('.todo-tag'));
  assert.ok(wxss.includes('.flow-progress'));
  assert.ok(wxss.includes('.unnamed-thumb'));
  assert.ok(wxss.includes('.focus-card'));
  assert.equal(wxss.includes('.todo-card'), false);
  assert.equal(wxss.includes('.inline-customer'), false);
  const conversationStart = wxml.indexOf('class="conversation"');
  const sheetStart = wxml.indexOf('order-sheet-mask');
  const chatRegion = wxml.slice(conversationStart, sheetStart);
  assert.equal(count(chatRegion, '<template is="focus-task"'), 0, '欢迎与聊天不再重复待办卡');
  assert.equal(count(chatRegion, 'data-draft-id="{{draftSummary.queue.draftId}}"'), 1, '聊天里只有当前轮战报挂主按钮');
  const pendingScroll = wxml.indexOf('orderSheetScrollTop}}" scroll-into-view="{{priceDrawerFocusId}}"');
  assert.ok(pendingScroll > sheetStart);
  assert.ok(wxml.slice(pendingScroll, pendingScroll + 700).includes('<template is="focus-task"'));
  assert.ok(wxml.includes('question:pendingQuestions[0],item:draftSummary.currentItem,conflict:draftSummary.pendingConflicts[0]'));
  assert.ok(wxml.includes('draftSummary.queue.primary.stage !== 3'), '第三步全览仅保留底部预览按钮');
  assert.ok(wxml.includes('draftSummary.queue.primary.label'));
  assert.ok(wxml.includes("draftSummary.queue.blockerCount"));
  assert.ok(wxml.includes("draftSummary.pendingCount"));
  assert.ok(wxml.includes('name="focus-task"'));
});

test('P0-3: naming, choosing, variant, conflict and unit fixes all work from the single pending area', async t => {
  const base = { brand: '', specification: '', priceSource: null, catalogStatus: null, priceHint: null };
  let current = {
    id: 'trip-pend', revision: 1,
    customers: [
      { id: 'c-name', customer: '', partyId: null, sourceMaterialIds: ['m-src'], sourceTextExcerpt: '酸菜5件、鱼卷2袋',
        items: [{ ...base, id: 'l-name', product: '酸菜', quantity: '5', unit: '件', price: '10' }] },
      { id: 'c-choice', customer: '老白餐饮', partyId: undefined,
        items: [{ ...base, id: 'l-choice', product: '水饺', quantity: '2', unit: '箱', price: '10' }] },
      { id: 'c-cat', customer: '丽湾', partyId: 'p-li',
        items: [{ ...base, id: 'l-cat', product: '鸭血', quantity: '2', unit: '盒', price: null, catalogStatus: 'ambiguous' }] },
      { id: 'c-conf', customer: '金润', partyId: 'p-jin',
        items: [{ ...base, id: 'l-conf', product: '鱼饼', quantity: '1', unit: '袋', price: '5' }],
        pendingConflicts: [{ id: 'cf-1', lineId: 'l-conf', product: '鱼饼', brand: '', specification: '',
          unit: '袋', quantity: '3', existingQuantity: '1', existingUnit: '袋' }] },
      { id: 'c-unit', customer: '称重店', partyId: 'p-unit',
        items: [{ ...base, id: 'l-unit', product: '开花肠', quantity: '2', unit: '', price: null, catalogStatus: 'unit_mismatch' }] },
    ],
  };
  const { page, requests, handle, setDraft } = setup(t, order());
  setDraft(current);
  const puts = [];
  const choicePosts = [];
  const catalogPosts = [];
  const conflictPosts = [];
  const update = next => { current = next; setDraft(current); };
  handle(request => {
    if (request.path === '/agent/memory') {
      const state = current.customers;
      const choice = state.find(customer => customer.id === 'c-choice');
      const cat = state.find(customer => customer.id === 'c-cat');
      request.ok({
        draftId: current.id, revision: current.revision, confirmed: false,
        customers: [{ id: 'p-src', name: '强记面馆' }, { id: 'p-choice', name: '老白餐饮' }],
        mentions: choice.partyId === undefined ? [{ draftCustomerId: 'c-choice', resolution: { status: 'ambiguous',
          candidates: [{ customerId: 'p-choice', canonicalName: '老白餐饮' }] } }] : [],
        prices: [], catalogPrices: [],
        catalogChoices: cat.items[0].catalogStatus === 'ambiguous' ? [{ draftCustomerId: 'c-cat', lineId: 'l-cat',
          status: 'ambiguous', priceHint: '多款可选', candidates: [{ productId: 'p-duck', variantId: 'v-l-cat',
            product: '鸭血', brand: '甲牌', specification: '300g', unit: '盒', priceCents: 700, status: 'active' }] }] : [],
      });
      return true;
    }
    if (request.method === 'PUT' && request.path === `/drafts/${current.id}`) {
      puts.push(request.data);
      const customers = request.data.customers.map(customer => ({
        ...customer,
        items: customer.items.map(item => item.id === 'l-unit' && item.unit.trim()
          ? { ...item, catalogStatus: null } : item),
      }));
      update({ ...current, revision: current.revision + 1, customers });
      request.ok({ draft: current });
      return true;
    }
    if (request.path === '/agent/customer-choice') {
      choicePosts.push(request.data);
      const next = structuredClone(current);
      next.revision += 1;
      const shop = next.customers.find(customer => customer.id === request.data.draftCustomerId);
      if (request.data.choice === 'new') shop.partyId = null;
      else { shop.partyId = request.data.customerId; shop.customer = request.data.customerId === 'p-choice' ? '老白餐饮' : shop.customer; }
      update(next);
      request.ok({ revision: current.revision, remembered: null });
      return true;
    }
    if (request.path === '/agent/catalog-choice') {
      catalogPosts.push(request.data);
      const next = structuredClone(current);
      next.revision += 1;
      const line = next.customers.flatMap(customer => customer.items).find(item => item.id === request.data.lineId);
      Object.assign(line, { price: '7.00', priceSource: 'catalog', catalogStatus: null });
      update(next);
      request.ok({ revision: current.revision, item: line,
        priceUpdates: [{ draftCustomerId: 'c-cat', lineId: line.id, product: '鸭血', beforePrice: null,
          beforeSource: null, price: '7.00', priceSource: 'catalog', text: '鸭血：待补价 → 库内价 ¥7.00' }] });
      return true;
    }
    if (request.path === `/drafts/${current.id}/conflicts/cf-1/resolve`) {
      conflictPosts.push(request.data);
      const next = structuredClone(current);
      next.revision += 1;
      const customer = next.customers.find(entry => entry.id === 'c-conf');
      customer.items[0].quantity = '3';
      delete customer.pendingConflicts;
      update(next);
      request.ok({ draft: current });
      return true;
    }
    return false;
  });
  await page.onShow();
  await page.login();

  const action = () => {
    const q = page.data.draftSummary.queue;
    return tap({ draftId: q.draftId, revision: q.revision, action: q.primary.action });
  };
  assert.equal(page.data.draftSummary.queue.blockerCount, 5);
  assert.deepEqual(page.data.draftSummary.pendingItems.map(item => item.kind), ['measure']);
  assert.equal(page.data.draftSummary.pendingItems[0].lineId, 'l-unit');
  page.openOrderSheet(action());
  assert.equal(page.data.orderSheetOpen, true);
  assert.equal(page.data.orderSheetTab, 'pending');
  assert.equal(page.data.orderSheetMounted, true);

  page.openCustomerSheet(tap({ customer: 'c-name' }));
  assert.deepEqual(page.data.customerSheet.materialIds, ['m-src']);
  assert.match(page.data.customerSheet.sourceTextExcerpt, /酸菜5件/);
  assert.equal(page.data.customerSheet.itemsSummary, '酸菜 5件 共 1 样');
  assert.ok(page.data.quickCustomers.some(customer => customer.name === '强记面馆'));
  assert.ok(page.data.memoryNames.includes('老白餐饮'));
  page.editSheetCustomerName({ detail: { value: '新发商店' } });
  await page.saveCustomerSheet();
  assert.equal(puts.length, 1);
  assert.equal(puts[0].customers.find(customer => customer.id === 'c-name').customer, '新发商店');
  assert.equal(page.data.draftSummary.unnamedCustomers.length, 0);
  assert.equal(page.data.orderSheetOpen, true, '保存店名后停留在唯一待办区');

  await page.newCustomer(tap({ customer: 'c-choice' }));
  assert.equal(choicePosts.length, 1);
  assert.equal(choicePosts[0].choice, 'new');
  assert.equal(page.data.choices.length, 0);

  await page.chooseCatalogVariant(tap({ line: 'l-cat', variant: 'v-l-cat' }));
  assert.equal(catalogPosts.length, 1);
  assert.equal(page.data.catalogChoices.length, 0);
  assert.deepEqual(page.data.priceDrawerRows.map(row => row.lineId), ['l-unit']);

  await page.resolvePendingConflict(tap({ id: 'cf-1', action: 'replace' }));
  assert.equal(conflictPosts.length, 1);
  assert.equal(page.data.draftSummary.pendingConflicts.length, 0);
  assert.equal(page.data.draftSummary.customers.find(customer => customer.id === 'c-conf').lines[0].quantity, '3');

  page.openLineEditor(tap({ line: 'l-unit' }));
  assert.equal(page.data.lineEditSheet.lineId, 'l-unit');
  page.pickCommonUnit(tap({ unit: '袋' }));
  await page.saveLineEdit();
  assert.equal(puts.length, 2);
  assert.equal(puts[1].customers.find(customer => customer.id === 'c-unit').items[0].unit, '袋');
  assert.equal(page.data.draftSummary.queue.blockerCount, 0);
  assert.equal(page.data.draftSummary.queue.priceCount, 1);
  assert.equal(page.data.draftSummary.hasMeasure, false);
  assert.deepEqual(page.data.draftSummary.pendingItems, []);
  assert.deepEqual(page.data.draftSummary.queue.primary,
    { stage: 2, action: 'openPrices', tab: 'pending', label: '填单价（1 样）' });
  assert.ok(requests.some(request => request.path === '/agent/catalog-choice'));
});

test('P0-3: empty draft with failed memory keeps a retry in the conversation', async t => {
  const blank = emptyTrip(() => 'trip-empty');
  const { page, requests, handle, setDraft } = setup(t, order());
  setDraft(blank);
  let fail = true;
  handle(request => {
    if (request.path !== '/agent/memory') return false;
    if (fail) request.fail();
    else request.ok({ draftId: blank.id, revision: blank.revision, confirmed: false,
      customers: [{ id: 'p-1', name: '强记面馆' }], mentions: [], prices: [], catalogChoices: [] });
    return true;
  });
  await page.onShow();
  await page.login();
  assert.equal(page.data.memoryFailed, true);
  assert.ok(page.data.draftSummary);
  assert.equal(page.data.draftSummary.hasLines, false);
  assert.equal(page.data.draftSummary.queue.primary, null);
  assert.equal(page.data.draftSummary.pendingTabCount, 0);

  const wxml = fs.readFileSync(require.resolve('../code/dist/pages/agent/index.wxml'), 'utf8');
  const chat = wxml.slice(wxml.indexOf('class="conversation"'), wxml.indexOf('order-sheet-mask'));
  assert.ok(chat.includes('wx:if="{{memoryFailed}}"'));
  assert.ok(chat.includes('bindtap="reloadMemory"'));
  assert.ok(wxml.indexOf('bindtap="reloadMemory"', wxml.indexOf('order-sheet-mask')) > 0);
  assert.ok(wxml.includes('!priceDrawerRows.length && !(draftSummary && draftSummary.queue.blockerCount)'));

  page.openOrderSheet(tap({ tab: 'pending' }));
  assert.equal(page.data.orderSheetOpen, true);
  assert.equal(page.data.orderSheetTab, 'pending');
  fail = false;
  await page.reloadMemory();
  assert.equal(page.data.memoryFailed, false);
  assert.equal(requests.filter(request => request.path === '/agent/memory').length, 2);
  assert.equal(page.data.error, '');
});

test('P0-3: async reload removes handled items 10 -> 8 while unmatched suggestions stay 10', async t => {
  const draft = order();
  const base = { ...draft.customers[0].items[0], brand: '', specification: '', catalogStatus: null, priceHint: null };
  draft.customers[0].items = Array.from({ length: 10 }, (_, index) => ({
    ...base, id: `p-${index + 1}`, product: `货品${index + 1}`, quantity: '2', unit: '箱', price: null }));
  let current = draft;
  const { page, requests, handle, setDraft } = setup(t, draft);
  handle(request => {
    if (request.path === '/agent/memory') {
      request.ok({ draftId: current.id, revision: current.revision, confirmed: false,
        customers: [], mentions: [],
        prices: [{ draftCustomerId: current.customers[0].id, lineId: 'missing-line', status: 'exact_match',
          unitPriceCents: 500, issuedAt: '2026-12-01T00:00:00.000Z' }],
        catalogPrices: [], catalogChoices: [] });
      return true;
    }
    return false;
  });
  await page.onShow();
  await page.login();
  assert.equal(page.data.draftSummary.queue.priceCount, 10);
  assert.equal(page.data.draftSummary.pendingTabCount, 10);
  assert.equal(page.data.adoptableCount, 1, '候选价只作参考，不自动改用草稿');
  assert.deepEqual(page.data.draftSummary.queue.primary,
    { stage: 2, action: 'openPrices', tab: 'pending', label: '填单价（10 样）' });
  const staleAction = (() => {
    const q = page.data.draftSummary.queue;
    return tap({ draftId: q.draftId, revision: q.revision, action: q.primary.action });
  })();
  await page.reload();
  assert.equal(page.data.draftSummary.queue.priceCount, 10, '未匹配未写入草稿时仍为 10 样待填价');

  const next = structuredClone(current);
  next.revision += 1;
  next.customers[0].items[0].price = '10';
  next.customers[0].items[1].price = '12';
  current = next;
  setDraft(current);
  await page.reload();
  const q = page.data.draftSummary.queue;
  assert.equal(q.priceCount, 8, '异步重载后已办价行消失');
  assert.equal(page.data.draftSummary.pendingTabCount, 8);
  assert.deepEqual(q.prices.map(row => row.lineId).slice(0, 2), ['p-3', 'p-4']);
  assert.deepEqual(q.primary, { stage: 2, action: 'openPrices', tab: 'pending', label: '填单价（8 样）' });

  const before = requests.length;
  await page.openOrderSheet(staleAction);
  assert.equal(requests.length, before, '旧版本入口点击零写入');
  assert.equal(page.data.orderSheetOpen, false);
  await page.openOrderSheet(tap({ draftId: q.draftId, revision: q.revision, action: q.primary.action }));
  assert.equal(page.data.orderSheetOpen, true);
  assert.equal(page.data.orderSheetTab, 'pending');
  assert.equal(page.data.priceDrawerRows.length, 8);

  const oldVersion = { ...tap({ draftId: q.draftId, revision: q.revision - 1, action: q.primary.action }) };
  page.editPriceDrawerPrice({ ...tap({ line: 'p-3' }), detail: { value: '9' } });
  const dirtyState = page.data.priceDrawerRows.find(row => row.lineId === 'p-3').price;
  const countBefore = requests.length;
  await page.openOrderSheet(oldVersion);
  assert.equal(requests.length, countBefore);
  assert.equal(page.data.orderSheetTab, 'pending');
  assert.equal(page.data.priceDrawerRows.find(row => row.lineId === 'p-3').price, dirtyState);
});

test('P0-2: one line short of quantity and unit shows one measure question, then price, then preview only', async t => {
  const draft = order();
  const customer = draft.customers[0];
  const line = customer.items[0];
  Object.assign(line, { quantity: '', unit: '', price: null });
  let current = draft;
  const { page, requests, handle, setDraft, setTurns } = setup(t, order());
  setDraft(draft);
  setTurns([]);
  const puts = [];
  const previews = [];
  handle(request => {
    if (request.method === 'PUT' && request.path === `/drafts/${current.id}`) {
      puts.push(request.data);
      current = { ...current, revision: current.revision + 1, customers: request.data.customers };
      setDraft(current);
      request.ok({ draft: current });
      return true;
    }
    if (request.path === '/trips/preview') {
      previews.push(request.data);
      request.ok({ preview: { ...previewTrip(current, true), previewId: 'pre-three', draftId: current.id,
        revision: current.revision, choices: [null] } });
      return true;
    }
    return false;
  });
  await page.onShow();
  await page.login();

  let q = page.data.draftSummary.queue;
  assert.deepEqual(q.blockers.map(item => item.kind), ['measure']);
  assert.equal(q.blockerCount, 1);
  assert.equal(q.blockerText, '1 样核对数量与单位');
  assert.equal(q.priceCount, 1);
  assert.equal(q.primary.label, '开始核对（1 项）');
  assert.equal(page.data.draftSummary.pendingTabCount, 1);
  assert.equal(page.data.draftSummary.hasMeasure, true);
  assert.equal(page.data.draftSummary.hasMissingUnit, true);
  assert.equal(page.data.draftSummary.nextStageText, undefined);
  assert.equal(page.data.draftSummary.pendingItems.length, 1);
  assert.equal(page.data.draftSummary.pendingItems[0].kind, 'measure');
  assert.equal(page.data.draftSummary.pendingItems[0].lineId, line.id);

  const action = () => {
    const queue = page.data.draftSummary.queue;
    return tap({ draftId: queue.draftId, revision: queue.revision, action: queue.primary.action });
  };
  page.openOrderSheet(action());
  assert.equal(page.data.orderSheetOpen, true);
  assert.equal(page.data.orderSheetTab, 'pending');
  assert.equal(page.data.activePriceRow, null, '结构题优先，不自动聚焦价格行');

  page.openLineEditor(tap({ line: line.id }));
  page.editLineField({ ...tap({ field: 'quantity' }), detail: { value: '2' } });
  page.pickCommonUnit(tap({ unit: '袋' }));
  await page.saveLineEdit();
  assert.equal(puts.length, 1);
  const saved = puts[0].customers[0].items[0];
  assert.deepEqual([saved.quantity, saved.unit], ['2', '袋']);
  q = page.data.draftSummary.queue;
  assert.equal(q.blockerCount, 0);
  assert.equal(q.priceCount, 1);
  assert.equal(page.data.draftSummary.hasMeasure, false);
  assert.equal(page.data.draftSummary.nextStageText, undefined);
  assert.equal(page.data.draftSummary.pendingTabCount, 1);
  assert.deepEqual(page.data.draftSummary.pendingItems, []);
  assert.deepEqual(q.primary, { stage: 2, action: 'openPrices', tab: 'pending', label: '填单价（1 样）' });

  page.selectPriceDrawerRow(tap({ line: line.id }));
  page.editPriceDrawerPrice({ ...tap({ line: line.id }), detail: { value: '18' } });
  await page.savePriceDrawer();
  q = page.data.draftSummary.queue;
  assert.equal(q.blockerCount, 0);
  assert.equal(q.priceCount, 0);
  assert.equal(page.data.draftSummary.pendingTabCount, 0);
  assert.deepEqual(q.primary, { stage: 3, action: 'previewInSheet', tab: 'pending', label: '预览出单' });

  page.openOrderSheet(action());
  await settle();
  assert.equal(previews.length, 1, '主按钮只请求一次预览');
  assert.deepEqual([previews[0].draftId, previews[0].revision], [current.id, current.revision]);
  assert.equal(page.data.orderSheetStep, 'preview');
  assert.equal(page.data.sheetPreview.id, 'pre-three');
  assert.equal(page.data.sheetPreview.displayTotal, '¥36.00');
  assert.equal(requests.some(request => request.path === '/trips/confirm'), false, '预览绝不自动确认');
});

test('P0-2: re-entry keeps dirty prices and undo bar while stale or wrong actions write nothing', async t => {
  const draft = order();
  const customer = draft.customers[0];
  const base = { ...customer.items[0], brand: '', specification: '', priceSource: null, catalogStatus: null, priceHint: null };
  customer.items = [
    { ...base, id: 'line-a', product: '水饺', quantity: '2', unit: '箱', price: null },
    { ...base, id: 'line-b', product: '烧卖', quantity: '1', unit: '箱', price: '5' },
  ];
  let current = draft;
  const { page, requests, handle, setDraft } = setup(t, order());
  setDraft(draft);
  const puts = [];
  handle(request => {
    if (request.method === 'PUT' && request.path === `/drafts/${current.id}`) {
      puts.push(request.data);
      current = { ...current, revision: current.revision + 1, customers: request.data.customers };
      setDraft(current);
      request.ok({ draft: current });
      return true;
    }
    return false;
  });
  await page.onShow();
  await page.login();
  const action = () => {
    const queue = page.data.draftSummary.queue;
    return tap({ draftId: queue.draftId, revision: queue.revision, action: queue.primary.action });
  };
  page.openOrderSheet(action());
  assert.equal(page.data.orderSheetTab, 'pending');
  page.editPriceDrawerPrice({ ...tap({ line: 'line-a' }), detail: { value: '9' } });
  assert.equal(page.data.priceDrawerDirty, true);

  await page.deleteDraftLine(tap({ customer: customer.id, line: 'line-b' }));
  assert.equal(page.data.undoDeleteBar.lineId, 'line-b');
  assert.equal(page.data.priceDrawerRows.find(row => row.lineId === 'line-a').price, '9');

  const countBefore = requests.length;
  const scrollBefore = page.data.orderSheetScrollTop;
  const frozen = {
    draftId: action().currentTarget.dataset.draftId,
    revision: action().currentTarget.dataset.revision,
    action: action().currentTarget.dataset.action,
  };
  await page.openOrderSheet(tap(frozen));
  assert.equal(requests.length, countBefore, '订单本内重入不触发网络写入');
  assert.equal(page.data.orderSheetOpen, true);
  assert.equal(page.data.orderSheetTab, 'pending');
  assert.equal(page.data.priceDrawerDirty, true);
  assert.equal(page.data.priceDrawerRows.find(row => row.lineId === 'line-a').price, '9');
  assert.equal(page.data.undoDeleteBar.lineId, 'line-b');
  assert.notEqual(page.data.orderSheetScrollTop, scrollBefore, '重入露出顶部');

  const wroteBefore = puts.length;
  const currentQueue = page.data.draftSummary.queue;
  for (const stale of [
    { draftId: 'previous-trip', revision: currentQueue.revision, action: currentQueue.primary.action },
    { draftId: currentQueue.draftId, revision: currentQueue.revision - 1, action: currentQueue.primary.action },
    { draftId: currentQueue.draftId, revision: currentQueue.revision, action: 'openPending' },
  ]) {
    const reqBefore = requests.length;
    await page.openOrderSheet(tap({ ...stale }));
    assert.equal(requests.length, reqBefore);
    assert.equal(puts.length, wroteBefore, '旧趟旧版本旧动作零写入');
    assert.equal(page.data.priceDrawerRows.find(row => row.lineId === 'line-a').price, '9');
    assert.equal(page.data.undoDeleteBar.lineId, 'line-b');
  }
});

test('P0-1: text changes get a report while undone, failed, running, preview and delivery turns never fake one', async t => {
  const draft = order();
  const { page, event, setTurns, handle } = setup(t, draft);
  const receipt = { customerCount: 1, sourceHeader: '图 1 张', failedImageCount: 0,
    items: [{ customerId: draft.customers[0].id, customer: '老王', unnamed: false, sourceText: '图1', added: 1 }] };
  const receiptTurn = {
    id: 'turn-receipt', text: '老王两箱水饺', materialIds: ['m1'], revision: draft.revision, status: 'completed',
    events: [event('change', { lines: ['新增 1 样'] }),
      event('end', { status: 'completed', text: '整理好了', revision: draft.revision, roundReceipt: receipt })],
  };
  setTurns([receiptTurn]);
  await page.onShow();
  await page.login();
  assert.equal(page.data.draftSummary.reportTurnId, 'turn-receipt');
  assert.deepEqual([page.data.turns[0].pictures, page.data.draftSummary.customerCount, page.data.draftSummary.lineCount], [1, 1, 1]);

  const sentence = {
    id: 'turn-sentence', text: '改成三箱', materialIds: [], revision: draft.revision, status: 'completed',
    events: [event('change', { lines: ['老王 水饺 2 → 3 箱'] }),
      event('end', { status: 'completed', text: '已更新老王的水饺数量。', revision: draft.revision })],
  };
  setTurns([sentence]);
  await page.onShow();
  assert.equal(page.data.draftSummary.reportTurnId, sentence.id);
  assert.deepEqual([page.data.turns[0].pictures, page.data.draftSummary.customerCount, page.data.draftSummary.lineCount], [0, 1, 1]);
  assert.equal(page.data.turns[0].summaryText, '已更新老王的水饺数量。');
  assert.equal(page.data.turns[0].roundReceipt, null);

  const undone = { ...receiptTurn, id: 'turn-undone',
    events: [...receiptTurn.events, event('undo', { revision: draft.revision + 1 })] };
  const failed = { id: 'turn-failed', text: '生成送货单', materialIds: [], revision: draft.revision, status: 'failed',
    events: [event('end', { status: 'failed', text: '处理失败。草稿没有变化。', revision: draft.revision })] };
  const running = { id: 'turn-running', text: '老王两箱水饺', materialIds: [], revision: draft.revision, status: 'running',
    events: [event('plan', { steps: [{ id: 'intent', text: '看懂你的意思' }] })] };
  const previewTurn = { id: 'turn-preview', text: '生成送货单', materialIds: [], revision: draft.revision, status: 'completed',
    events: [event('preview', { preview: { ...previewTrip(draft, true), previewId: 'pre-x', draftId: draft.id,
      revision: draft.revision, choices: [null] } }),
      event('end', { status: 'completed', text: '请确认', revision: draft.revision })] };
  const deliveryTurn = { id: 'turn-delivery', text: '老王只收一箱', materialIds: [], revision: draft.revision, status: 'completed',
    events: [event('delivery_proposal', { tripId: 'trip-d', sheetId: 'sheet-d', customer: '老王', version: 1,
      statusRevision: 0, totalCents: 8200, canComplete: true, pendingPriceNames: [], edits: [] }),
      event('end', { status: 'completed', text: '请核对送货卡', revision: draft.revision })] };
  for (const turn of [undone, failed, running, previewTurn, deliveryTurn]) {
    setTurns([turn]);
    await page.onShow();
    assert.equal(page.data.draftSummary.reportTurnId, '', `${turn.id} 不得伪造战报`);
    assert.equal(page.data.reportReceipt, null);
  }
  setTurns([failed]);
  await page.onShow();
  assert.equal(page.data.turns[0].canRetry, true);
  page.retry(tap({ id: 'turn-failed' }));
  assert.equal(page.data.text, '生成送货单');

  const wxml = fs.readFileSync(require.resolve('../code/dist/pages/agent/index.wxml'), 'utf8');
  assert.ok(wxml.includes('wx:if="{{confirmed}}"'));
  assert.ok(wxml.includes('pendingQuestions'));
  assert.ok(wxml.includes('question.canAnswer && question.options.length'));
  assert.equal(wxml.includes('turn.canAnswer && question.options.length'), true, '送货核对流保留原追问选项');
  assert.equal(page.data.draftSummary.reportTurnId, '');
});

test('P0-1/P0-2: structural questions coexist with original follow-ups and stale options are not actionable', async t => {
  const draft = order();
  Object.assign(draft.customers[0].items[0], { unit: '', price: '10' });
  const { page, requests, event, handle, setDraft, setTurns } = setup(t, order());
  setDraft(draft);
  const turn = {
    id: 'turn-ask', text: '老王开花肠', materialIds: [], revision: draft.revision, status: 'completed',
    events: [
      event('questions', { questions: [{ customer: '老王', text: '开花肠是改成 2 袋，还是加上 2 袋？', options: ['改成 2 袋', '加上 2 袋'] }] }),
      event('end', { status: 'completed', text: '请确认', revision: draft.revision }),
    ],
  };
  setTurns([turn]);
  await page.onShow();
  await page.login();
  assert.deepEqual(page.data.draftSummary.queue.blockers.map(item => item.kind), ['question', 'measure']);
  assert.equal(page.data.draftSummary.queue.blockerCount, 2, '独立追问先于会改变草稿版本的结构题');
  page.openOrderSheet(tap({ tab: 'pending' }));
  assert.equal(page.data.flow.task.kind, 'question');
  assert.equal(page.data.pendingQuestions.length, 1, '与原追问并存时仍保留追问与选项');
  assert.deepEqual(page.data.pendingQuestions[0].options, ['改成 2 袋', '加上 2 袋']);
  assert.equal(page.data.pendingQuestions[0].turnId, 'turn-ask');
  assert.equal(page.data.pendingQuestions[0].canAnswer, true);

  const next = { ...draft, revision: draft.revision + 1 };
  setDraft(next);
  await page.onShow();
  assert.deepEqual(page.data.draftSummary.queue.blockers.map(item => item.kind), ['question', 'measure']);
  assert.equal(page.data.pendingQuestions[0].canAnswer, false, '过期题只可人工核对');
  const before = requests.length;
  assert.equal(page.answer(tap({ option: '改成 2 袋', turn: 'turn-ask' })), undefined);
  assert.equal(requests.length, before, '过期题点击零写入');
});

test('P0-2: preview blockers switch to the pending area and keep preview explicit without confirming', async t => {
  const draft = order();
  draft.customers[0].pendingConflicts = [{
    id: 'cf-preview', lineId: draft.customers[0].items[0].id, product: '水饺', brand: '', specification: '',
    unit: '箱', quantity: '3', existingQuantity: '2', existingUnit: '箱',
  }];
  const { page, requests, handle, setDraft } = setup(t, order());
  setDraft(draft);
  let current = draft;
  const previews = [];
  handle(request => {
    if (request.path === `/drafts/${current.id}/conflicts/cf-preview/resolve`) {
      const next = structuredClone(current);
      next.revision += 1;
      next.customers[0].items[0].quantity = '3';
      delete next.customers[0].pendingConflicts;
      current = next;
      setDraft(current);
      request.ok({ draft: current });
      return true;
    }
    if (request.path === '/trips/preview') {
      previews.push(request.data);
      request.ok({ preview: { ...previewTrip(current, true), previewId: 'pre-ok', draftId: current.id,
        revision: current.revision, choices: [null] } });
      return true;
    }
    return false;
  });
  await page.onShow();
  await page.login();
  page.openOrderSheet(tap({ tab: 'all' }));
  const scrollBefore = page.data.orderSheetScrollTop;
  await page.previewInSheet();
  assert.equal(page.data.orderSheetTab, 'pending', '预览阻断先切到唯一待办区');
  assert.notEqual(page.data.orderSheetScrollTop, scrollBefore);
  assert.match(page.data.priceDrawerError, /图片数量冲突未确认/);
  assert.equal(page.data.priceDrawerError.includes('上方'), false);
  assert.equal(previews.length, 0);

  await page.resolvePendingConflict(tap({ id: 'cf-preview', action: 'replace' }));
  assert.equal(page.data.draftSummary.pendingConflicts.length, 0);
  await page.previewInSheet();
  assert.equal(previews.length, 1);
  assert.equal(page.data.orderSheetStep, 'preview');
  assert.equal(page.data.sheetPreview.id, 'pre-ok');
  assert.equal(requests.some(request => request.path === '/trips/confirm'), false);
  const source = fs.readFileSync(require.resolve('../code/dist/pages/agent/index.js'), 'utf8');
  assert.equal(source.includes('请先在上方'), false);
});

test('P0-2: preview with a missing price remains explicit for store supplement and never confirms', async t => {
  const draft = order();
  const base = { ...draft.customers[0].items[0], brand: '', specification: '', priceSource: null,
    catalogStatus: null, priceHint: null };
  draft.customers[0].items[0].price = null;
  draft.customers[0].items.push({ ...base, id: 'line-paid', product: '鸭血', quantity: '1', unit: '盒', price: '30' });
  const { page, requests, handle } = setup(t, draft);
  handle(request => {
    if (request.path !== '/trips/preview') return false;
    request.ok({ preview: { ...previewTrip(draft, true), previewId: 'pre-store', draftId: draft.id,
      revision: draft.revision, choices: [null] } });
    return true;
  });
  await page.onShow();
  await page.login();
  page.openOrderSheet(tap({ tab: 'all' }));
  await page.previewInSheet();
  assert.equal(page.data.orderSheetStep, 'preview');
  assert.equal(page.data.sheetPreview.pendingPrices, 1);
  assert.equal(page.data.sheetPreview.customers[0].pendingPrices, 1);
  assert.equal(page.data.sheetPreview.displayTotal, '¥30.00');
  assert.equal(requests.some(request => request.path === '/trips/confirm'), false);
  assert.equal(page.data.confirmed, false);
});

test('P0-3: customer sheet keeps typed name after a failed save and closes only after real success', async t => {
  const draft = order();
  Object.assign(draft.customers[0], { customer: '', partyId: undefined });
  const customerId = draft.customers[0].id;
  let current = draft;
  let fail = true;
  const puts = [];
  const { page, handle, setDraft } = setup(t, order());
  setDraft(draft);
  handle(request => {
    if (request.method !== 'PUT' || request.path !== `/drafts/${current.id}`) return false;
    puts.push(request.data);
    if (fail) {
      fail = false;
      request.ok({ error: 'server_error', message: '服务暂时不可用，请重试' }, 500);
      return true;
    }
    current = { ...current, revision: current.revision + 1, customers: request.data.customers };
    setDraft(current);
    request.ok({ draft: current });
    return true;
  });
  await page.onShow();
  await page.login();
  page.openCustomerSheet(tap({ customer: customerId }));
  page.editSheetCustomerName({ detail: { value: '新发商店' } });
  await page.saveCustomerSheet();
  assert.equal(puts.length, 1);
  assert.ok(page.data.customerSheet, '保存失败保留补店名弹层');
  assert.equal(page.data.customerSheet.value, '新发商店');
  assert.equal(page.data.inlineCustomerDrafts[customerId], '新发商店');
  assert.match(page.data.error, /服务暂时不可用/);
  assert.equal(page.data.draftSummary.unnamedCustomers.length, 1);

  await page.saveCustomerSheet();
  assert.equal(puts.length, 2);
  assert.equal(page.data.customerSheet, null);
  assert.equal(page.data.draftSummary.unnamedCustomers.length, 0);
  assert.equal(page.data.error, '');
});

test('P0-3: notHim refreshes and opens the pending choice area directly', async t => {
  const draft = order();
  Object.assign(draft.customers[0], { customer: '王记餐饮', partyId: 'p-1' });
  const customerId = draft.customers[0].id;
  let current = draft;
  const { page, event, handle, setDraft, setTurns } = setup(t, order());
  setDraft(draft);
  const turn = {
    id: 'turn-link', text: '老王两箱水饺', materialIds: [], revision: draft.revision, status: 'completed',
    events: [
      event('change', { lines: ['老王 → 王记餐饮'] }),
      event('customer_links', { links: [{ draftCustomerId: customerId, spoken: '老王', customerId: 'p-1',
        canonicalName: '王记餐饮', matchedBy: 'alias', merged: false }] }),
      event('end', { status: 'completed', text: '已记上', revision: draft.revision }),
    ],
  };
  setTurns([turn]);
  handle(request => {
    if (request.path === '/agent/memory') {
      const partyId = current.customers[0].partyId;
      request.ok({ draftId: current.id, revision: current.revision, confirmed: false,
        customers: [], prices: [], catalogPrices: [],
        mentions: partyId === undefined ? [{ draftCustomerId: customerId,
          resolution: { status: 'candidate_only', candidates: [{ customerId: 'p-2', canonicalName: '王记餐饮新店' }] } }] : [],
        catalogChoices: [] });
      return true;
    }
    if (request.path === '/agent/customer-choice') {
      assert.equal(request.data.choice, 'unlink');
      current = { ...current, revision: current.revision + 1,
        customers: current.customers.map(customer => customer.id === customerId ? { ...customer, partyId: undefined } : customer) };
      setDraft(current);
      request.ok({ revision: current.revision, remembered: null });
      return true;
    }
    return false;
  });
  await page.onShow();
  await page.login();
  assert.equal(page.data.turns[0].links.length, 1);
  await page.notHim(tap({ turn: turn.id, customer: customerId }));
  assert.equal(page.data.turns[0].links.length, 0);
  assert.equal(page.data.choices.length, 1);
  assert.equal(page.data.orderSheetOpen, true, '解绑刷新后直达选店');
  assert.equal(page.data.orderSheetTab, 'pending');
  assert.equal(page.data.scrollTo, 'latest');
});

test('P0-1/P0-2: manual edits keep source photos and refresh totals, and tab switches never preview', async t => {
  const draft = order();
  draft.revision = 1;
  const edited = structuredClone(draft);
  edited.revision = 2;
  edited.customers[0].items[0].price = '90';
  const { page, event, requests, setTurns, setDraft } = setup(t, draft);
  setTurns([{
    id: 'turn-manual', text: '老王两箱水饺', materialIds: ['m1'], revision: 0, status: 'completed',
    events: [
      event('change', { lines: ['新增 1 样'] }),
      event('end', { status: 'completed', text: '整理好了', revision: 1, roundReceipt: {
        customerCount: 1, sourceHeader: '图 1 张', failedImageCount: 0,
        items: [{ customerId: draft.customers[0].id, customer: '老王', unnamed: false, sourceText: '图1', added: 1 }],
      } }),
    ],
  }]);
  await page.onShow();
  await page.login();
  assert.deepEqual([page.data.turns[0].pictures, page.data.draftSummary.customerCount, page.data.draftSummary.lineCount], [1, 1, 1]);
  assert.equal(page.data.draftSummary.reportAmount, '已算 ¥164.00');

  setDraft(edited);
  await page.onShow();
  assert.equal(page.data.draftSummary.queue.round, null, '手改后本轮快照失效');
  assert.equal(page.data.draftSummary.reportTurnId, 'turn-manual');
  assert.deepEqual([page.data.turns[0].pictures, page.data.draftSummary.customerCount, page.data.draftSummary.lineCount], [1, 1, 1]);
  assert.equal(page.data.draftSummary.reportAmount, '已算 ¥180.00');
  assert.deepEqual(page.data.draftSummary.queue.primary,
    { stage: 3, action: 'previewInSheet', tab: 'pending', label: '预览出单' });

  page.openOrderSheet(tap({ tab: 'all' }));
  assert.equal(page.data.orderSheetTab, 'all');
  page.openOrderSheet(tap({ tab: 'pending' }));
  page.openOrderSheet(tap({ tab: 'all' }));
  assert.equal(page.data.orderSheetTab, 'all');
  assert.equal(page.data.orderSheetStep, 'list');
  assert.equal(requests.some(request => request.path === '/trips/preview'), false, '普通页签切换不触发预览');
  assert.equal(requests.some(request => request.path === '/trips/confirm'), false);
});

test('P0 #3: manual price save expires the receipt action but preserves count-only misses until a trip reset', async t => {
  const draft = order();
  const { page, event, requests, handle, setDraft, setTurns } = setup(t, draft);
  const customer = draft.customers[0], item = customer.items[0];
  const source = { id: 'old', text: '', materialIds: [], revision: 0, status: 'completed',
    events: [event('end', { revision: draft.revision, status: 'completed', text: '整理好了', roundReceipt: {
      customerCount: 1, sourceHeader: '图 2 张', failedImageCount: 1,
      items: [{ customerId: customer.id, customer: customer.customer, added: 1 }],
    } })] };
  setTurns([source]);
  handle(req => {
    if (req.path === '/agent/customer-price') {
      const edited = structuredClone(draft);
      edited.revision++;
      edited.customers[0].items[0].price = '90';
      setDraft(edited);
      req.ok({ revision: edited.revision });
    } else if (req.path === `/drafts/${draft.id}/clear`) {
      setDraft(emptyTrip(() => 'next'));
      setTurns([]);
      req.ok({});
    } else return false;
    return true;
  });
  await page.onShow();
  await page.login();
  const before = page.data.draftSummary.queue;
  page.openOrderSheet(tap({ tab: 'all' }));
  page.openPriceEditSheet(tap({ line: item.id, customer: customer.id }));
  page.editPriceModalInput({ detail: { value: '90' } });
  await page.savePriceEditSheet();
  assert.equal(requests.find(req => req.path === '/agent/customer-price').data.unitPriceCents, 9000);
  const { queue, pendingItems, reportTurnId, stageText } = page.data.draftSummary;
  assert.equal(queue.revision, before.revision + 1);
  assert.equal(queue.round, null);
  assert.equal(reportTurnId, source.id);
  assert.deepEqual([queue.failedImageCount, queue.primary.stage, queue.priceCount], [1, 1, 0]);
  assert.match(stageText, /1 张未识别/);
  assert.equal(pendingItems[0].materialId, '');
  assert.match(pendingItems[0].detail, /重传|重发/);
  await page.openOrderSheet(tap({ draftId: draft.id, revision: before.revision, action: before.primary.action }));
  assert.equal(page.data.orderSheetTab, 'all', '旧入口不可重开待办');
  await page.clearCurrentTrip();
  assert.equal(page.data.draftSummary.queue.draftId, 'next');
  assert.equal(page.data.draftSummary.queue.primary, null);
  assert.deepEqual(page.data.draftSummary.pendingItems, []);
  assert.deepEqual(page.data.pendingQuestions, []);
  assert.equal(requests.some(req => req.path.startsWith('/trips/')), false);
});

test('P0 #4: attaching the failed material and polling its successful retry opens the two missing prices', async t => {
  const draft = order();
  draft.customers[0].items[0].price = null;
  const { page, event, requests, handle, setDraft, setTurns } = setup(t, draft);
  const reminder = { customer: '', options: [], text: '第 2 张图暂未识别成功，已保留在底部缩略图，可点选后重发。' };
  const first = { id: 'photos', text: '', materialIds: ['ok', 'retry'], revision: 0, status: 'completed',
    events: [event('step', { id: 'image-0', state: 'done' }), event('step', { id: 'image-1', state: 'failed' }),
      event('questions', { questions: [reminder] }),
      event('end', { status: 'completed', revision: 1, text: '一张未识别', roundReceipt: { customerCount: 1,
        sourceHeader: '图 2 张', failedImageCount: 1, items: [{ customerId: draft.customers[0].id, added: 1 }] } })] };
  const second = { id: 'resent', text: '', materialIds: ['retry'], revision: 1, status: 'completed',
    events: [event('step', { id: 'image-0', state: 'done' }), event('questions', { questions: [reminder] }),
      event('end', { status: 'completed', text: '订单本已更新。', revision: 2 })] };
  setTurns([first]);
  let success = false;
  handle(req => {
    if (req.path === '/materials') {
      req.ok({ materials: [{ id: 'retry', draftId: draft.id, name: '第二张', status: 'ready', organized: success }] });
    } else if (req.path === '/agent/turns') req.ok({ turnId: second.id }, 202);
    else if (req.path === '/agent/turns/resent/events') {
      success = true;
      const next = structuredClone(draft);
      next.revision = 2;
      next.customers[0].items.push({ ...next.customers[0].items[0], id: 'another', product: '鱼饼' });
      setDraft(next);
      setTurns([first, second]);
      req.ok({ status: second.status, events: second.events });
    } else return false;
    return true;
  });
  await page.onShow();
  await page.login();
  await until(() => page.data.readyImages.length === 1);
  const failed = page.data.draftSummary.pendingItems[0];
  assert.equal(failed.materialId, 'retry');
  page.attachReady(tap({ id: failed.materialId }));
  await page.send();
  assert.deepEqual(requests.find(req => req.path === '/agent/turns').data.materialIds, ['retry']);
  assert.equal(page.data.draftSummary.queue.failedImageCount, 1, '提交尚未完成，不能提前销账');
  await page.poll();
  const q = page.data.draftSummary.queue;
  assert.deepEqual([q.failedImageCount, q.blockerCount, q.priceCount, q.primary.stage], [0, 0, 2, 2]);
  assert.deepEqual(page.data.turns[1].questions, []);
  assert.deepEqual(page.data.pendingQuestions, []);
  assert.deepEqual(page.data.readyImages, []);
  assert.equal(page.data.turns[0].roundReceipt.failedImageCount, 1);
  page.openOrderSheet(tap({ action: q.primary.action, draftId: q.draftId, revision: q.revision }));
  assert.equal(page.data.orderSheetTab, 'pending');
  assert.deepEqual(page.data.priceDrawerRows.map(row => row.lineId), [draft.customers[0].items[0].id, 'another']);
  assert.equal(requests.some(req => req.path.startsWith('/trips/')), false);
});

test('P0 #5: a real image conflict has one action path while a separate customer-name choice still submits', async t => {
  const draft = order();
  const { page, event, requests, handle, setDraft, setTurns } = setup(t, order());
  const shop = draft.customers[0], item = shop.items[0];
  Object.assign(item, { product: '鱼饼', quantity: '1', unit: '袋' });
  shop.pendingConflicts = [{ id: 'cf', lineId: item.id, product: item.product, brand: '', specification: '',
    existingQuantity: '1', existingUnit: '袋', quantity: '3', unit: '袋' }];
  const conflict = { customer: shop.customer, text: '「老王 · 鱼饼」订单本里已有 1 袋，新图是 3 袋，要怎么处理？',
    options: ['改成 3 袋', '加上 3 袋', '保留原明细'] };
  const choice = { customer: '', text: '请确认客户名称，是南街店还是北街店？', options: ['南街店', '北街店'] };
  setDraft(draft);
  setTurns([{ id: 'ask', status: 'completed', materialIds: ['photo'], text: '', revision: 0, events: [
    event('questions', { questions: [conflict, choice] }), event('end', { status: 'completed', revision: 1, text: '' })] }]);
  handle(req => {
    if (req.path !== '/agent/turns') return false;
    req.ok({ turnId: 'answer' }, 202);
    return true;
  });
  await page.onShow();
  await page.login();
  const { pendingConflicts, queue } = page.data.draftSummary;
  assert.deepEqual(pendingConflicts.map(c => [c.id, c.draftCustomerId, c.lineId]), [['cf', shop.id, item.id]]);
  assert.deepEqual(queue.questions, [choice]);
  assert.deepEqual(page.data.pendingQuestions.map(q => q.options), [choice.options]);
  assert.ok(!page.data.pendingQuestions[0].missingCustomer);
  assert.equal(page.answer(tap({ turn: 'ask', option: '改成 3 袋' })), undefined);
  assert.equal(requests.some(req => req.path === '/agent/turns'), false, '不允许旧按钮走模型回合');
  await page.answer(tap({ turn: 'ask', option: '南街店' }));
  assert.deepEqual(requests.find(req => req.path === '/agent/turns').data.direct,
    { intent: 'draft', turnId: 'ask', answer: '南街店' });
});

test('P0 #8: a saved empty row is visible and deleting just that ID allows preview without confirmation', async t => {
  const draft = order();
  const { page, card, requests, handle, setDraft } = setup(t, draft);
  const extra = { ...emptyTrip(() => 'blank').customers[0].items[0], price: null };
  const mixed = structuredClone(draft);
  mixed.customers[0].items.push(extra);
  setDraft(mixed);
  handle(req => {
    if (req.path === `/drafts/${draft.id}` && req.method === 'PUT') {
      const next = { ...draft, revision: 2, customers: req.data.customers };
      setDraft(next);
      req.ok({ draft: next });
    } else if (req.path === '/trips/preview') req.ok({ preview: { ...card, revision: 2 } });
    else return false;
    return true;
  });
  await page.onShow();
  await page.login();
  const { queue, pendingItems, customers } = page.data.draftSummary;
  assert.equal(queue.primary.stage, 1);
  assert.equal(customers[0].lines[1].productMissing, true);
  assert.equal(pendingItems[0].lineId, extra.id);
  page.openOrderSheet(tap({ draftId: queue.draftId, revision: queue.revision, action: queue.primary.action }));
  page.locatePendingLine(tap({ line: extra.id }));
  assert.equal(page.data.orderSheetFocusId, 'dl-blank');
  await page.deleteDraftLine(tap({ customer: pendingItems[0].draftCustomerId, line: extra.id }));
  assert.deepEqual(requests.find(req => req.method === 'PUT').data.customers, draft.customers);
  assert.equal(page.data.draftSummary.queue.primary.stage, 3);
  assert.equal(requests.some(req => req.path.startsWith('/trips/')), false);
  await page.previewInSheet();
  assert.equal(page.data.orderSheetStep, 'preview');
  assert.deepEqual(requests.filter(req => req.path.startsWith('/trips/')).map(req => req.path), ['/trips/preview']);
});

test('P0 #1: reloading a changed unit during polling clears the stale bag price and keeps other dirty rows', async t => {
  const draft = order();
  const customer = draft.customers[0];
  Object.assign(customer, { customer: '金润', partyId: 'party-jin' });
  const base = { ...customer.items[0], brand: '', specification: '', priceSource: null, catalogStatus: null, priceHint: null };
  customer.items = [
    { ...base, id: 'fish', product: '鱼饼', quantity: '2', unit: '袋', price: null },
    { ...base, id: 'other', product: '虾丸', quantity: '1', unit: '箱', price: null },
  ];
  const { page, handle, setDraft, setTurns, requests } = setup(t, draft);
  const puts = [];
  const updated = structuredClone(draft);
  updated.revision = 2;
  updated.customers[0].items[0].unit = '箱';
  const completedTurn = { id: 't-run', text: '改成两箱', materialIds: [], revision: 1, status: 'completed',
    events: [{ kind: 'change', payload: { lines: ['金润 鱼饼 2 袋 → 2 箱'] } },
      { kind: 'end', payload: { status: 'completed', text: '已改成 2 箱', revision: 2 } }] };
  let hold = false;
  let held = null;
  handle(request => {
    if (request.path === `/drafts/${draft.id}` && request.method === 'PUT') {
      puts.push(request.data);
      return true;
    }
    if (request.path === '/agent/turns/t-run/events') {
      hold = true;
      request.ok({ status: 'completed', events: completedTurn.events });
      return true;
    }
    if (request.path === '/agent/conversation' && hold) {
      held = request;
      return true;
    }
    return false;
  });
  await page.onShow();
  await page.login();
  const action = () => {
    const queue = page.data.draftSummary.queue;
    return tap({ draftId: queue.draftId, revision: queue.revision, action: queue.primary.action });
  };
  page.openOrderSheet(action());
  assert.equal(page.data.orderSheetTab, 'pending');
  page.selectPriceDrawerRow(tap({ line: 'fish' }));
  page.editPriceDrawerPrice({ ...tap({ line: 'fish' }), detail: { value: '8' } });
  page.selectPriceDrawerRow(tap({ line: 'other' }));
  page.editPriceDrawerPrice({ ...tap({ line: 'other' }), detail: { value: '5' } });
  page.selectPriceDrawerRow(tap({ line: 'fish' }));
  assert.equal(page.data.priceDrawerDirty, true);
  assert.equal(page.data.activePriceInput, '8');

  page.turns = [{ id: 't-run', text: '改成两箱', materialIds: [], revision: draft.revision, status: 'running', events: [] }];
  page.setData({ polling: true });
  const polling = page.poll();
  await until(() => held);
  assert.equal(page.data.polling, true, '轮询结束后到重载完成前仍禁止保存');
  await page.savePriceDrawer();
  assert.equal(puts.length, 0, '轮询中保存零 PUT');
  page.editPriceDrawerPrice({ ...tap({ line: 'fish' }), detail: { value: '99' } });
  assert.equal(page.data.priceDrawerRows.find(row => row.lineId === 'fish').price, '8', '轮询中不改本地价');
  setDraft(updated);
  setTurns([completedTurn]);
  held.ok({ draft: structuredClone(updated), draftConfirmed: false, confirmedPreviewId: null,
    turns: [structuredClone(completedTurn)], delivery: null });
  await polling;
  assert.equal(page.data.polling, false);
  assert.equal(requests.some(request => request.path === '/trips/preview'), false);
  const fish = page.data.priceDrawerRows.find(row => row.lineId === 'fish');
  const other = page.data.priceDrawerRows.find(row => row.lineId === 'other');
  assert.equal(fish.inputUnit, '箱');
  assert.equal(fish.price, '', '失配清空旧袋价，箱价仍空');
  assert.equal(fish.rememberRegular, false, '失配不保留熟客价勾选');
  assert.equal(other.price, '5', '未变行输入保留');
  assert.equal(page.data.activePriceLineId, '', '速填缓存清空');
  assert.equal(page.data.activePriceInput, '');
  assert.equal(page.data.priceDrawerDirty, true);
  assert.equal(puts.length, 0);
  assert.equal(requests.some(request => request.path.includes('/customers/') && request.path.endsWith('/prices')), false);
});

test('P0 #2: every structural blocker stops in-sheet preview before the request while price-only allows explicit preview', async t => {
  const scenarios = [
    { name: '漏图', make: base => ({ draft: base,
      turns: [{ id: 't-img', text: '', materialIds: ['photo-1'], revision: base.revision, status: 'completed',
        events: [{ kind: 'step', payload: { id: 'image-0', state: 'failed' } },
          { kind: 'end', payload: { status: 'completed', text: '', revision: base.revision } }] }] }) },
    { name: '选款', make: base => {
      const draft = structuredClone(base);
      Object.assign(draft.customers[0].items[0], { catalogStatus: 'ambiguous', price: null });
      return { draft, turns: [] };
    } },
    { name: '缺数缺单位', make: base => {
      const draft = structuredClone(base);
      Object.assign(draft.customers[0].items[0], { quantity: '', unit: '', price: null });
      return { draft, turns: [] };
    } },
    { name: '空行', make: base => {
      const draft = structuredClone(base);
      draft.customers[0].items.push({ id: 'blank-row', product: '', brand: '', specification: '', unit: '箱',
        quantity: '', price: null });
      return { draft, turns: [] };
    } },
    { name: '独立追问', make: base => ({ draft: base,
      turns: [{ id: 't-ask', text: '', materialIds: [], revision: base.revision, status: 'completed',
        events: [{ kind: 'questions', payload: { questions: [{ customer: '', text: '改成两箱吗？', options: ['改', '不改'] }] } },
          { kind: 'end', payload: { status: 'completed', text: '', revision: base.revision } }] }] }) },
  ];
  for (const scenario of scenarios) {
    const base = order();
    const { draft, turns } = scenario.make(base);
    const { page, requests, handle, setDraft, setTurns } = setup(t, order());
    setDraft(draft);
    setTurns(turns);
    handle(request => {
      if (request.path !== '/trips/preview') return false;
      request.ok({ preview: { ...previewTrip(draft, true), previewId: 'should-not', draftId: draft.id,
        revision: draft.revision, choices: [null] } });
      return true;
    });
    await page.onShow();
    await page.login();
    page.openOrderSheet(tap({ tab: 'all' }));
    const scrollBefore = page.data.orderSheetScrollTop;
    await page.previewInSheet();
    assert.equal(requests.some(request => request.path === '/trips/preview'), false, `${scenario.name} 不得发预览`);
    assert.equal(page.data.orderSheetTab, 'pending', `${scenario.name} 转待办`);
    assert.equal(page.data.orderSheetStep, 'list');
    assert.match(page.data.priceDrawerError, /待处理/);
    assert.notEqual(page.data.orderSheetScrollTop, scrollBefore, `${scenario.name} 定位到待办区`);
    assert.equal(requests.some(request => request.path === '/trips/confirm'), false);
  }

  const stale = order();
  const staleCtx = setup(t, stale);
  staleCtx.handle(request => {
    if (request.path !== '/trips/preview') return false;
    request.ok({ preview: { ...previewTrip(stale, true), previewId: 'stale-should-not', draftId: stale.id,
      revision: stale.revision, choices: [null] } });
    return true;
  });
  await staleCtx.page.onShow();
  await staleCtx.page.login();
  staleCtx.page.openOrderSheet(tap({ tab: 'all' }));
  staleCtx.page.draft = { ...stale, revision: stale.revision + 1 };
  await staleCtx.page.previewInSheet();
  assert.equal(staleCtx.requests.some(request => request.path === '/trips/preview'), false, '旧版本队列不得预览');
  assert.match(staleCtx.page.data.priceDrawerError, /变动/);

  const pricedOnly = order();
  pricedOnly.customers[0].items[0].price = null;
  const { page, requests, handle } = setup(t, pricedOnly);
  const previews = [];
  handle(request => {
    if (request.path !== '/trips/preview') return false;
    previews.push(request.data);
    request.ok({ preview: { ...previewTrip(pricedOnly, true), previewId: 'pre-price-only', draftId: pricedOnly.id,
      revision: pricedOnly.revision, choices: [null] } });
    return true;
  });
  await page.onShow();
  await page.login();
  page.openOrderSheet(tap({ tab: 'all' }));
  await page.previewInSheet();
  assert.equal(previews.length, 1, '仅缺单价允许手动预览');
  assert.equal(page.data.orderSheetStep, 'preview');
  assert.equal(requests.some(request => request.path === '/trips/confirm'), false, '确认仍需另点');
});

test('P0 #5: question cards have no missingCustomer filter and keep conflict actions on the shared resolver', async t => {
  const draft = order();
  const item = draft.customers[0].items[0];
  draft.customers[0].pendingConflicts = [{ id: 'cf-q', lineId: item.id, product: item.product, brand: '',
    specification: '', unit: item.unit, quantity: '3', existingQuantity: '1', existingUnit: item.unit }];
  const { page, event, requests, handle, setDraft, setTurns } = setup(t, order());
  setDraft(draft);
  setTurns([{ id: 'ask-5', text: '', materialIds: ['photo'], revision: 0, status: 'completed',
    events: [
      event('questions', { questions: [
        { customer: draft.customers[0].customer, text: '「老王 · 水饺」订单本里已有 2 箱，新图是 3 箱，要怎么处理？',
          options: ['改成 3 箱', '加上 3 箱', '保留原明细'] },
        { customer: '', text: '请确认客户名称，是南街店还是北街店？', options: ['南街店', '北街店'] },
      ] }),
      event('end', { status: 'completed', text: '', revision: draft.revision }),
    ] }]);
  handle(request => {
    if (request.path !== '/agent/turns') return false;
    request.ok({ turnId: 'answer-5' }, 202);
    return true;
  });
  await page.onShow();
  await page.login();
  assert.equal(page.data.draftSummary.pendingConflicts.length, 1);
  assert.deepEqual(page.data.pendingQuestions.map(question => question.options), [['南街店', '北街店']]);
  assert.equal(page.answer(tap({ turn: 'ask-5', option: '改成 3 箱' })), undefined);
  assert.equal(requests.some(request => request.path === '/agent/turns'), false, '旧冲突按钮不发模型回合');
  await page.answer(tap({ turn: 'ask-5', option: '南街店' }));
  assert.deepEqual(requests.find(request => request.path === '/agent/turns').data.direct,
    { intent: 'draft', turnId: 'ask-5', answer: '南街店' });

  const wxml = fs.readFileSync(require.resolve('../code/dist/pages/agent/index.wxml'), 'utf8');
  assert.equal(wxml.includes('missingCustomer'), false, '问题卡不再按缺失字段隐藏');
  assert.equal((wxml.match(/class="focus-card[^"]*"/g) || []).length >= 2, true);
  assert.ok(wxml.includes('question:pendingQuestions[0]'));
  assert.equal(wxml.includes('wx:for="{{pendingQuestions}}"'), false);
  assert.ok(wxml.includes('data-customer="{{task.draftCustomerId}}" data-line="{{task.lineId}}" bindtap="deleteDraftLine"'));
});

test('P0 #6: direct speak closes the drawer, stop transcribes into the composer, and cancel discards without sending', async t => {
  const installRecorder = (text, counters) => {
    const callbacks = {};
    Object.assign(global.wx, {
      authorize: ({ success }) => success(),
      getRecorderManager: () => ({
        onStart(callback) { callbacks.start = callback; }, onStop(callback) { callbacks.stop = callback; },
        onError() {}, onInterruptionBegin() {}, start() { callbacks.start?.(); },
        stop() { callbacks.stop?.({ tempFilePath: 'direct.pcm', duration: 1200 }); },
      }),
      getFileSystemManager: () => ({ readFile: ({ success }) => success({ data: new ArrayBuffer(32000) }) }),
      arrayBufferToBase64: bytes => Buffer.from(bytes).toString('base64'),
    });
    return callbacks;
  };
  const base = order();
  const first = setup(t, base);
  const counters1 = { transcription: 0, turns: 0 };
  installRecorder('老王两箱水饺', counters1);
  first.handle(request => {
    if (request.path === '/agent/transcription') {
      counters1.transcription += 1;
      request.ok({ draftId: base.id, revision: base.revision, text: '老王两箱水饺' });
      return true;
    }
    if (request.path === '/agent/turns') {
      counters1.turns += 1;
      request.ok({ turnId: 'should-not-send' }, 202);
      return true;
    }
    return false;
  });
  await first.page.onShow();
  await first.page.login();
  first.page.openOrderSheet(tap({ tab: 'pending' }));
  const started = first.page.startVoiceFromTodo();
  assert.equal(first.page.data.orderSheetOpen, false, '先退出订单本再露出录音条');
  assert.equal(first.page.data.voicePhase, '录音中');
  assert.equal(first.page.data.busy, true);
  first.page.stopRecording();
  await started;
  assert.equal(counters1.transcription, 1, '立即停止仍转写回填');
  assert.equal(first.page.data.text, '老王两箱水饺');
  assert.equal(first.page.data.voicePhase, '');
  assert.equal(counters1.turns, 0, '只回填输入框，不自动发送');

  const second = setup(t, order());
  const counters2 = { transcription: 0, turns: 0 };
  installRecorder('不会转写', counters2);
  second.handle(request => {
    if (request.path === '/agent/transcription') {
      counters2.transcription += 1;
      request.ok({ draftId: base.id, revision: base.revision, text: '不会转写' });
      return true;
    }
    if (request.path === '/agent/turns') {
      counters2.turns += 1;
      request.ok({ turnId: 'should-not-send' }, 202);
      return true;
    }
    return false;
  });
  await second.page.onShow();
  await second.page.login();
  second.page.openOrderSheet(tap({ tab: 'pending' }));
  const cancelled = second.page.startVoiceFromTodo();
  assert.equal(second.page.data.voicePhase, '录音中');
  assert.equal(second.page.data.busy, true);
  second.page.cancelRecording();
  await cancelled;
  assert.equal(counters2.transcription, 0, '取消不转写');
  assert.equal(counters2.turns, 0);
  assert.equal(second.page.data.text, '');
  assert.equal(second.page.data.voicePhase, '');
  assert.equal(second.page.data.busy, false);

  const wxml = fs.readFileSync(require.resolve('../code/dist/pages/agent/index.wxml'), 'utf8');
  assert.ok(wxml.includes('bindtap="cancelRecording"'));
  assert.ok(wxml.includes('bindtap="stopRecording"'));
});

test('P0 #7: continue-to-assistant confirms before discarding 9.50 and programmatic pending switch keeps undo within 4.5s', async t => {
  const draft = order();
  draft.customers[0].items[0].price = null;
  const { page, handle } = setup(t, draft);
  await page.onShow();
  await page.login();
  page.openOrderSheet(tap({ tab: 'pending' }));
  page.editPriceDrawerPrice({ ...tap({ line: draft.customers[0].items[0].id }), detail: { value: '9.50' } });
  assert.equal(page.data.priceDrawerDirty, true);
  const modals = [];
  global.wx.showModal = spec => modals.push(spec);
  page.continueWithAgent();
  assert.equal(modals.length, 1, '继续跟助手说先弹放弃确认');
  assert.ok(modals[0].confirmText.length <= 4);
  modals[0].success({ confirm: false });
  assert.equal(page.data.orderSheetOpen, true, '取消保留抽屉');
  assert.equal(page.data.priceDrawerRows[0].price, '9.50', '取消保留原价');
  assert.equal(page.data.priceDrawerDirty, true);
  assert.equal(page.data.focusInput, false, '取消不聚焦输入框');
  page.continueWithAgent();
  modals[1].fail?.();
  assert.equal(page.data.orderSheetOpen, true, '弹窗失败保留抽屉');
  assert.equal(page.data.priceDrawerRows[0].price, '9.50');
  page.continueWithAgent();
  modals[2].success({ confirm: true });
  assert.equal(page.data.orderSheetOpen, false, '确认后才关闭');
  assert.equal(page.data.focusInput, true, '确认后才聚焦输入框');

  const timers = installFakeTimers(t);
  const undoDraft = order();
  const customer = undoDraft.customers[0];
  Object.assign(customer.items[0], { id: 'line-conf', product: '鱼饼', quantity: '1', unit: '袋', price: '5' });
  customer.pendingConflicts = [{ id: 'cf-undo', lineId: 'line-conf', product: '鱼饼', brand: '', specification: '',
    unit: '袋', quantity: '3', existingQuantity: '1', existingUnit: '袋' }];
  customer.items.push({ ...customer.items[0], id: 'line-b', product: '鸭血', quantity: '1', unit: '盒', price: '6',
    pendingConflicts: undefined });
  let current = undoDraft;
  const { page: undoPage, handle: undoHandle, setDraft } = setup(t, order());
  setDraft(undoDraft);
  undoHandle(request => {
    if (request.path === `/drafts/${undoDraft.id}` && request.method === 'PUT') {
      current = { ...current, revision: current.revision + 1, customers: request.data.customers };
      setDraft(current);
      request.ok({ draft: current });
      return true;
    }
    return false;
  });
  await undoPage.onShow();
  await undoPage.login();
  undoPage.openOrderSheet(tap({ tab: 'all' }));
  timers.tick(400);
  await undoPage.deleteDraftLine(tap({ customer: customer.id, line: 'line-b' }));
  assert.equal(undoPage.data.undoDeleteBar.lineId, 'line-b');
  timers.tick(2000);
  await undoPage.previewInSheet();
  assert.equal(undoPage.data.orderSheetTab, 'pending', '因图片冲突程序转待办');
  assert.equal(undoPage.data.undoDeleteBar.lineId, 'line-b', '转页不重置删除快照');
  assert.equal(undoPage.deletedLine.line.id, 'line-b');
  timers.tick(2000);
  assert.equal(undoPage.data.undoDeleteBar.lineId, 'line-b', '原 4.5 秒窗口内仍可撤销');
  await undoPage.undoDeleteLine();
  assert.equal(undoPage.data.undoDeleteBar, null);
  assert.equal(undoPage.deletedLine, null);
  assert.ok(undoPage.draft.customers[0].items.some(item => item.id === 'line-b'), '撤销恢复被删行');

  await undoPage.deleteDraftLine(tap({ customer: customer.id, line: 'line-b' }));
  timers.tick(1000);
  await undoPage.previewInSheet();
  timers.tick(3499);
  assert.ok(undoPage.data.undoDeleteBar, '转页后仍按原删除时间计时');
  timers.tick(1);
  assert.equal(undoPage.data.undoDeleteBar, null, '第 4.5 秒按原计时清除，不因转页重启');
  await undoPage.onHide();
  page.onHide();
});

test('P0 #8: missing-product rows expose delete with customer and line IDs and only unlock preview after deletion', async t => {
  const draft = order();
  const extra = { ...emptyTrip(() => 'blank').customers[0].items[0], price: null };
  const mixed = structuredClone(draft);
  mixed.customers[0].items.push(extra);
  const { page, card, requests, handle, setDraft } = setup(t, order());
  setDraft(mixed);
  const puts = [];
  handle(request => {
    if (request.path === `/drafts/${draft.id}` && request.method === 'PUT') {
      puts.push(request.data);
      const next = { ...draft, revision: 2, customers: request.data.customers };
      setDraft(next);
      request.ok({ draft: next });
      return true;
    }
    if (request.path === '/trips/preview') {
      request.ok({ preview: { ...card, revision: 2 } });
      return true;
    }
    return false;
  });
  await page.onShow();
  await page.login();
  const { queue, pendingItems, customers } = page.data.draftSummary;
  assert.equal(queue.primary.stage, 1);
  assert.equal(customers[0].lines[1].productMissing, true);
  assert.equal(pendingItems[0].kind, 'product');
  assert.equal(pendingItems[0].lineId, extra.id);
  assert.equal(pendingItems[0].draftCustomerId, draft.customers[0].id);
  const wxml = fs.readFileSync(require.resolve('../code/dist/pages/agent/index.wxml'), 'utf8');
  assert.ok(wxml.includes('<text wx:if="{{line.productMissing}}" class="todo-tag">缺品名</text>'));
  assert.ok(wxml.includes('!line.productMissing && priceHints[line.id]'));
  assert.ok(wxml.includes('data-customer="{{task.draftCustomerId}}" data-line="{{task.lineId}}" bindtap="deleteDraftLine"'));
  assert.equal(wxml.includes('data-line="{{item.lineId}}" data-tab="all" bindtap="openOrderSheetToLine">改明细'), false);

  page.openOrderSheet(tap({ draftId: queue.draftId, revision: queue.revision, action: queue.primary.action }));
  await page.deleteDraftLine(tap({ customer: pendingItems[0].draftCustomerId, line: pendingItems[0].lineId }));
  assert.equal(puts.length, 1);
  assert.deepEqual(puts[0].customers, draft.customers, '只删除空行 ID');
  assert.equal(page.data.undoDeleteBar.lineId, extra.id, '删除复用统一撤销条');
  assert.equal(page.data.draftSummary.queue.primary.stage, 3);
  assert.equal(requests.some(request => request.path.startsWith('/trips/')), false);
  await page.previewInSheet();
  assert.equal(page.data.orderSheetStep, 'preview');
  assert.deepEqual(requests.filter(request => request.path.startsWith('/trips/')).map(request => request.path),
    ['/trips/preview']);
});

test('P0 #9: chat and order-book preview share all-pending, partial and full totals without auto-confirming', async t => {
  const full = order();
  const partial = structuredClone(full);
  partial.customers[0].items[0].price = null;
  partial.customers[0].items.push({ ...partial.customers[0].items[0], id: 'line-fish', product: '鸭血',
    quantity: '1', unit: '盒', price: '30' });
  const allPending = structuredClone(full);
  allPending.customers[0].items[0].price = null;
  const cases = [
    { name: '全缺', draft: allPending, chat: '待填价', sheetTotal: '待填价', title: '本趟待填价',
      pending: 1, customerAllPending: true },
    { name: '部分缺', draft: partial, chat: '已算金额 ¥30.00 · 含 1 项待补价', sheetTotal: '¥30.00', title: '已算金额',
      pending: 1, customerAllPending: false },
    { name: '齐价', draft: full, chat: '整趟订单金额 ¥164.00', sheetTotal: '¥164.00', title: '本趟预览总金额',
      pending: 0, customerAllPending: false },
  ];
  for (const item of cases) {
    const { page, requests, handle, setTurns } = setup(t, item.draft);
    const preview = { ...previewTrip(item.draft, true), previewId: `pre-${item.name}`, draftId: item.draft.id,
      revision: item.draft.revision, choices: [null] };
    setTurns([{ id: `turn-${item.name}`, text: '看看', materialIds: [], revision: item.draft.revision, status: 'completed',
      events: [{ kind: 'preview', payload: { preview } },
        { kind: 'end', payload: { status: 'completed', text: '请确认', revision: item.draft.revision } }] }]);
    handle(request => {
      if (request.path !== '/trips/preview') return false;
      request.ok({ preview });
      return true;
    });
    const totalText = (preview.totalCents / 100).toFixed(2);
    await page.onShow();
    await page.login();
    assert.equal(page.data.turns[0].preview.totalLabel, item.chat, `${item.name} 聊天预览金额`);
    assert.equal(page.data.turns[0].preview.total, totalText, `${item.name} 原始分不变`);
    page.openOrderSheet(tap({ tab: 'all' }));
    await page.previewInSheet();
    assert.equal(page.data.sheetPreview.displayTotal, item.sheetTotal, `${item.name} 订单本合计`);
    assert.equal(page.data.sheetPreview.totalTitle, item.title, `${item.name} 订单本标题`);
    assert.equal(page.data.sheetPreview.pendingPrices, item.pending);
    assert.equal(page.data.sheetPreview.customers[0].allPending, item.customerAllPending);
    assert.equal(page.data.sheetPreview.total, totalText, `${item.name} 订单本原始分不变`);
    assert.equal(requests.some(request => request.path === '/trips/confirm'), false, `${item.name} 不自动确认`);
  }
});

test('P1: re-entering from a pending row focuses only visible price rows and keeps ordinary todo entry on top', async t => {
  const draft = order();
  const customer = draft.customers[0];
  const base = { ...customer.items[0], brand: '', specification: '', priceSource: null, catalogStatus: null, priceHint: null };
  customer.items = [
    { ...base, id: 'm-1', product: '水饺', quantity: '1', unit: '箱', price: null },
    { ...base, id: 'm-2', product: '虾丸', quantity: '2', unit: '箱', price: null },
    { ...base, id: 'm-3', product: '烧卖', quantity: '3', unit: '箱', price: null },
  ];
  let current = draft;
  const { page, handle, setDraft } = setup(t, order());
  setDraft(draft);
  handle(request => {
    if (request.method === 'PUT' && request.path === `/drafts/${draft.id}`) {
      current = { ...current, revision: current.revision + 1, customers: request.data.customers };
      setDraft(current);
      request.ok({ draft: current });
      return true;
    }
    return false;
  });
  await page.onShow();
  await page.login();
  page.openOrderSheet(tap({ tab: 'all' }));
  assert.equal(page.data.orderSheetTab, 'all');
  const scrollBefore = page.data.orderSheetScrollTop;
  page.openOrderSheet(tap({ tab: 'pending', line: 'm-2' }));
  assert.equal(page.data.orderSheetTab, 'pending');
  assert.equal(page.data.priceDrawerFocusId, 'pf-m-2', '中间行定位实际锚点');
  assert.equal(page.data.activePriceLineId, 'm-2');
  assert.equal(page.data.orderSheetScrollTop, scrollBefore, '有效定位不滚顶');
  page.openOrderSheet(tap({ tab: 'pending', line: 'm-2' }));
  assert.equal(page.data.priceDrawerFocusId, 'pf-m-2', '重复定位保持锚点');

  const action = () => {
    const queue = page.data.draftSummary.queue;
    return tap({ draftId: queue.draftId, revision: queue.revision, action: queue.primary.action });
  };
  const scrollBeforeTop = page.data.orderSheetScrollTop;
  page.openOrderSheet(action());
  assert.equal(page.data.priceDrawerFocusId, 'pf-m-1', '进入连续填价立即定位第一条');
  assert.notEqual(page.data.orderSheetScrollTop, scrollBeforeTop, '普通待办入口滚顶');

  await page.deleteDraftLine(tap({ customer: customer.id, line: 'm-2' }));
  assert.deepEqual(page.data.priceDrawerRows.map(row => row.lineId), ['m-1', 'm-3']);
  const scrollBeforeDeleted = page.data.orderSheetScrollTop;
  page.openOrderSheet(tap({ tab: 'pending', line: 'm-2' }));
  assert.equal(page.data.priceDrawerFocusId, '', '已删除目标不残留锚点');
  assert.notEqual(page.data.orderSheetScrollTop, scrollBeforeDeleted);

  const blocked = order();
  blocked.customers[0].items[0].price = null;
  blocked.customers[0].items.push({ ...blocked.customers[0].items[0], id: 'no-unit', product: '鱼饼', unit: '' });
  const blockedCtx = setup(t, order());
  blockedCtx.setDraft(blocked);
  await blockedCtx.page.onShow();
  await blockedCtx.page.login();
  blockedCtx.page.openOrderSheet(tap({ tab: 'all' }));
  blockedCtx.page.openOrderSheet(tap({ tab: 'pending', line: blocked.customers[0].items[0].id }));
  assert.equal(blockedCtx.page.data.draftSummary.queue.blockerCount > 0, true);
  assert.equal(blockedCtx.page.data.priceDrawerFocusId, '', '结构题优先不定位价格行');
  const wxml = fs.readFileSync(require.resolve('../code/dist/pages/agent/index.wxml'), 'utf8');
  assert.ok(wxml.includes('data-tab="pending" data-line="{{line.id}}" catchtap="openOrderSheet"'));
});

test('P0 #1: price drawer controls are guarded by busy, polling, confirmed, blockers and stale queue identity', async t => {
  const draft = order();
  draft.customers[0].items[0].price = null;
  const lineId = draft.customers[0].items[0].id;
  let current = draft;
  const { page, requests, handle, setDraft } = setup(t, draft);
  const puts = [];
  handle(request => {
    if (request.method === 'PUT' && request.path === `/drafts/${draft.id}`) {
      puts.push(request.data);
      current = { ...current, revision: current.revision + 1, customers: request.data.customers };
      setDraft(current);
      request.ok({ draft: current });
      return true;
    }
    return false;
  });
  await page.onShow();
  await page.login();
  page.openOrderSheet(tap({ tab: 'pending' }));
  page.selectPriceDrawerRow(tap({ line: lineId }));
  const tryEdit = async value => {
    page.editPriceDrawerPrice({ ...tap({ line: lineId }), detail: { value } });
    page.applyRefPrice(tap({ line: lineId, value }));
    await page.savePriceDrawer();
  };
  for (const flag of [{ busy: true }, { polling: true }, { confirmed: true }]) {
    page.setData({ ...flag });
    await tryEdit('7');
    assert.equal(page.data.priceDrawerRows[0].price, '', `阻断态 ${Object.keys(flag)[0]} 不得写入`);
    assert.equal(puts.length, 0);
    page.setData({ busy: false, polling: false, confirmed: false });
  }
  page.draft = { ...page.draft, id: 'older-trip' };
  await tryEdit('8');
  assert.equal(page.data.priceDrawerRows[0].price, '', '旧趟队列不得写入');
  assert.equal(puts.length, 0);
  page.draft = { ...page.draft, id: draft.id };
  page.data.draftSummary.queue.blockers.push({ key: 'tmp', kind: 'measure', draftCustomerId: draft.customers[0].id, lineId });
  page.data.draftSummary.queue.blockerCount = 1;
  await tryEdit('9');
  assert.equal(page.data.priceDrawerRows[0].price, '', '结构阻断不得写入');
  assert.equal(puts.length, 0);

  const wxml = fs.readFileSync(require.resolve('../code/dist/pages/agent/index.wxml'), 'utf8');
  assert.ok(wxml.includes('priceDrawerRows.length && !(draftSummary && draftSummary.queue.blockerCount)'));
  assert.ok(wxml.includes('priceDrawerDirty && !(draftSummary && draftSummary.queue.blockerCount)'));
  assert.ok(wxml.includes('disabled="{{busy || polling || confirmed}}" bindtap="savePriceDrawer"'));
  assert.equal(requests.some(request => request.path === '/trips/preview'), false);
});

test('P0 #6: direct speak asks before discarding dirty drawer prices and leaves them untouched on cancel', async t => {
  const draft = order();
  draft.customers[0].items[0].price = null;
  const lineId = draft.customers[0].items[0].id;
  const { page, handle } = setup(t, draft);
  const modals = [];
  global.wx.showModal = spec => modals.push(spec);
  const callbacks = {};
  Object.assign(global.wx, {
    authorize: ({ success }) => success(),
    getRecorderManager: () => ({
      onStart(callback) { callbacks.start = callback; }, onStop(callback) { callbacks.stop = callback; },
      onError() {}, onInterruptionBegin() {}, start() { callbacks.start?.(); },
      stop() { callbacks.stop?.({ tempFilePath: 'dirty.pcm', duration: 1200 }); },
    }),
    getFileSystemManager: () => ({ readFile: ({ success }) => success({ data: new ArrayBuffer(32000) }) }),
    arrayBufferToBase64: bytes => Buffer.from(bytes).toString('base64'),
  });
  handle(request => {
    if (request.path === '/agent/transcription') {
      request.ok({ draftId: draft.id, revision: draft.revision, text: '不应转写' });
      return true;
    }
    return false;
  });
  await page.onShow();
  await page.login();
  page.openOrderSheet(tap({ tab: 'pending' }));
  page.editPriceDrawerPrice({ ...tap({ line: lineId }), detail: { value: '9.50' } });
  const cancelled = page.startVoiceFromTodo();
  assert.equal(modals.length, 1);
  modals[0].success({ confirm: false });
  await cancelled;
  assert.equal(page.data.orderSheetOpen, true, '取消后保留抽屉');
  assert.equal(page.data.priceDrawerRows[0].price, '9.50', '取消保留原价');
  assert.equal(page.data.voicePhase, '');
  const failed = page.startVoiceFromTodo();
  modals[1].fail?.();
  await failed;
  assert.equal(page.data.orderSheetOpen, true, '弹窗失败保留抽屉');
  assert.equal(page.data.priceDrawerRows[0].price, '9.50');
  const confirmed = page.startVoiceFromTodo();
  assert.equal(modals.length, 3);
  modals[2].success({ confirm: true });
  await until(() => page.data.voicePhase === '录音中');
  assert.equal(page.data.orderSheetOpen, false, '确认后才关闭抽屉录音');
  assert.equal(page.data.priceDrawerDirty, false);
  page.cancelRecording();
  await confirmed;
  assert.equal(page.data.voicePhase, '');
  page.onHide();
});

test('P0 #2 static: both order-book tabs share the single explicit preview entry', () => {
  const wxml = fs.readFileSync(require.resolve('../code/dist/pages/agent/index.wxml'), 'utf8');
  assert.equal((wxml.match(/bindtap="previewInSheet"/g) || []).length, 1);
  assert.ok(wxml.includes('保留剩余缺价，预览并出单 ›'));
  assert.ok(wxml.includes('bindtap="confirmSheetPreview">确认出单</button>'));
  assert.equal(wxml.includes('order-sheet-tabs'), false, '旧页签已移除');
  assert.ok(wxml.includes('sheet-pending-entry'));
  assert.ok(wxml.includes('focus-task'));
});

// 保存后的 GET 独立返回新版本，预览沿用真实的整数分和草稿校验。
function bookFixture(t, initial) {
  const ctx = setup(t, initial);
  let current = initial;
  ctx.handle(req => {
    if (req.method === 'PUT' && req.path === `/drafts/${current.id}`) {
      assert.equal(req.data.revision, current.revision);
      current = { ...current, revision: current.revision + 1, customers: structuredClone(req.data.customers) };
      ctx.setDraft(current);
      req.ok({ draft: current });
    } else if (req.path === '/trips/preview') {
      assert.equal(req.data.revision, current.revision);
      req.ok({ preview: { ...previewTrip(current, true), draftId: current.id, revision: current.revision,
        previewId: 'sheet-' + current.revision, choices: [null] } });
    } else if (req.path === '/trips/confirm') {
      ctx.setConfirmed(true, req.data.previewId);
      req.ok({ picking: [] });
    } else if (/^\/customers\/[^/]+\/prices$/.test(req.path)) req.ok({});
    else return false;
    return true;
  });
  return { ...ctx, current: () => current };
}

test('P0 A: a missed photo blocks preview and both confirm paths even with a server chat preview', async t => {
  const draft = order();
  const { page, event, card, requests, setTurns } = bookFixture(t, draft);
  const missed = { id: 'image', text: '', materialIds: ['one', 'two'], revision: 0, status: 'completed',
    events: [event('step', { id: 'image-0', state: 'done' }), event('step', { id: 'image-1', state: 'failed' }),
      event('end', { status: 'completed', text: '', revision: 1, roundReceipt: { failedImageCount: 1 } })] };
  setTurns([missed]);
  await page.login();
  page.editText({ detail: { value: '生成送货单' } });
  await page.send();
  assert.equal(page.data.orderSheetOpen, true);
  assert.equal(page.data.orderSheetTab, 'pending');
  await page.previewShortcut();
  await page.previewInSheet();
  assert.equal(requests.some(req => ['/agent/turns', '/trips/preview'].includes(req.path)), false);
  page.closeOrderSheet();
  // 其它终端或任意自然语言也可能产生预览回合，不能只在发送文案上拦截。
  setTurns([missed, { id: 'chat', text: '开单吧', materialIds: [], revision: 1, status: 'completed',
    events: [event('preview', { preview: card }), event('end', { revision: 1, status: 'completed', text: '请确认' })] }]);
  await page.reload();
  assert.equal(page.data.draftSummary.queue.failedImageCount, 1);
  const chat = page.data.turns.at(-1);
  assert.equal(chat.preview.active, false);
  assert.equal(chat.preview.blocked, true);
  assert.match(chat.summaryText, /待处理/);
  await page.confirm(tap({ id: card.previewId }));
  assert.equal(page.data.orderSheetTab, 'pending');
  page.setData({ orderSheetStep: 'preview', sheetPreview: { id: 'stale' } });
  await page.confirmSheetPreview();
  assert.equal(page.data.sheetPreview, null);
  assert.equal(requests.filter(req => req.path === '/trips/confirm').length, 0);
  assert.equal(page.data.confirmed, false);
});

test('P0 A: price-only drafts permit explicit preview and manual issue from either entry', async t => {
  for (const entry of ['chat', 'sheet']) {
    const draft = order();
    draft.customers[0].items[0].price = null;
    const { page, event, card, requests, setTurns } = bookFixture(t, draft);
    setTurns([{ id: 'preview', text: '生成送货单', materialIds: [], revision: 1, status: 'completed',
      events: [event('preview', { preview: card }), event('end', { status: 'completed', revision: 1 })] }]);
    await page.login();
    assert.equal(page.data.draftSummary.queue.primary.stage, 2);
    assert.equal(page.data.turns[0].preview.active, true);
    assert.equal(requests.some(req => req.path === '/trips/confirm'), false);
    if (entry === 'chat') await page.confirm(tap({ id: card.previewId }));
    else {
      page.openOrderSheet(tap({ tab: 'all' }));
      await page.previewInSheet();
      assert.equal(page.data.sheetPreview.pendingPrices, 1);
      await page.confirmSheetPreview();
    }
    assert.equal(requests.filter(req => req.path === '/trips/confirm').length, 1);
    assert.equal(page.data.confirmed, true);
  }
});

test('P0 C: an empty original quantity has one structured replace/keep card, no duplicate answer buttons', async t => {
  for (const action of ['replace', 'keep']) {
    const draft = order();
    const { page, setDraft, setTurns, event, handle, requests } = setup(t, draft);
    const shop = draft.customers[0], line = shop.items[0];
    Object.assign(line, { product: '鱼饼', quantity: '', unit: '袋', price: null });
    shop.pendingConflicts = [{ id: 'fish', product: line.product, lineId: line.id, existingQuantity: '',
      existingUnit: '袋', unit: '袋', quantity: '3', brand: '', specification: '' }];
    const independent = { customer: '老王', text: '另一箱送哪家？', options: ['南街', '北街'] };
    setTurns([{ id: 't', text: '', materialIds: ['x'], revision: 0, status: 'completed',
      events: [event('questions', { questions: [{ customer: '老王',
        text: '「老王 · 鱼饼」订单本里已有 未填数量，新图是 3 袋，要怎么处理？',
        options: ['改成 3 袋', '加上 3 袋', '保留原明细'] }, independent] }),
      event('end', { revision: 1, status: 'completed', text: '' })] }]);
    handle(req => {
      if (!req.path.endsWith('/conflicts/fish/resolve')) return false;
      assert.equal(req.data.action, action);
      shop.pendingConflicts = [];
      if (action === 'replace') line.quantity = '3';
      draft.revision++;
      setDraft(draft);
      req.ok({ draft });
      return true;
    });
    await page.login();
    page.openOrderSheet(tap({ tab: 'pending' }));
    assert.equal(page.data.draftSummary.pendingConflicts.length, 1);
    const card = page.data.draftSummary.pendingConflicts[0];
    assert.deepEqual([card.canReplace, card.replaceLabel, card.canAdd], [true, '改成 3 袋', false]);
    assert.deepEqual(page.data.pendingQuestions.map(q => q.options), [independent.options]);
    assert.equal(page.data.pendingQuestions[0].canAnswer, true);
    await page.answer(tap({ turn: 't', option: '加上 3 袋' }));
    await page.resolvePendingConflict(tap({ id: card.id, action: 'add' }));
    await page.resolvePendingConflict(tap({ id: card.id, action }));
    assert.equal(requests.some(req => req.path === '/agent/turns'), false);
    assert.equal(requests.filter(req => req.path.endsWith('/resolve')).length, 1);
    assert.equal(page.data.draftSummary.pendingConflicts.length, 0);
    assert.equal(page.findDraftLine(line.id).line.quantity, action === 'replace' ? '3' : '');
    await page.reload();
    assert.deepEqual(page.data.draftSummary.queue.questions, [independent], '处理成功后只剩独立问题');
    assert.equal(page.data.pendingQuestions[0].canAnswer, false);
  }
});

test('P0 D: dirty-price redirect retains both the delete snapshot and its original deadline', async t => {
  const timers = installFakeTimers(t);
  const draft = order(), shop = draft.customers[0], first = shop.items[0];
  shop.items.push({ ...first, id: 'other', product: '虾丸', price: '8' });
  first.price = null;
  const { page, current, requests } = bookFixture(t, draft);
  await page.login();
  page.openOrderSheet(tap({ tab: 'pending' }));
  page.selectPriceDrawerRow(tap({ line: first.id }));
  page.editPriceDrawerPrice({ ...tap({ line: first.id }), detail: { value: '9.50' } });
  page.openOrderSheet(tap({ tab: 'all' }));
  const remove = () => page.deleteDraftLine(tap({ customer: shop.id, line: 'other' }));
  await remove();
  assert.equal(current().customers[0].items.length, 1);
  const snapshot = page.deletedLine;
  timers.tick(2000);
  await page.previewInSheet();
  assert.equal(page.data.orderSheetTab, 'pending');
  assert.equal(page.data.priceDrawerRows[0].price, '9.50');
  assert.equal(page.deletedLine, snapshot);
  timers.tick(2499);
  assert.equal(page.data.undoDeleteBar.lineId, 'other');
  await page.undoDeleteLine();
  assert.equal(current().customers[0].items[1].id, 'other');
  assert.equal(current().customers[0].items[0].price, null);
  assert.equal(page.data.priceDrawerRows[0].price, '9.50');
  assert.equal(requests.some(req => req.path === '/trips/preview'), false);
  page.openOrderSheet(tap({ tab: 'all' }));
  await remove();
  timers.tick(1500);
  await page.previewInSheet();
  timers.tick(3000);
  assert.equal(page.deletedLine, null, '自动切页未延长 4500ms');
  assert.equal(page.data.undoDeleteBar, null);
});

test('P1: undo inside preview clears stale totals before a delayed conversation refresh', async t => {
  const next = order(), shop = next.customers[0];
  shop.items[0].price = '9.50';
  shop.items.push({ ...shop.items[0], id: 'other', price: '8' });
  const ctx = bookFixture(t, next);
  await ctx.page.login();
  ctx.page.openOrderSheet(tap({ tab: 'all' }));
  await ctx.page.deleteDraftLine(tap({ customer: shop.id, line: 'other' }));
  await ctx.page.previewInSheet();
  assert.equal(ctx.page.data.sheetPreview.displayTotal, '¥19.00');
  const request = wx.request;
  let resume;
  wx.request = req => {
    if (req.url.endsWith('/agent/conversation')) resume = () => request(req);
    else request(req);
  };
  const undo = ctx.page.undoDeleteLine();
  await until(() => resume);
  assert.equal(ctx.page.data.orderSheetStep, 'list');
  assert.equal(ctx.page.data.sheetPreview, null);
  resume();
  await undo;
  assert.equal(ctx.page.data.draftSummary.knownTotalCents, 3500);
  await ctx.page.confirmSheetPreview();
  assert.equal(ctx.requests.some(req => req.path === '/trips/confirm'), false);
});

test('P0 E: same line IDs retain local edits only for the same bound party or same unbound name', async t => {
  for (const [partyId, target] of [['south', '北街'], ['south', '南街'], [null, '北街']]) {
    const draft = pricedDraft(), shop = draft.customers[0];
    Object.assign(shop, { partyId, customer: '南街' });
    shop.items[0].product = '鱼饼';
    const { page, setDraft, requests, handle } = setup(t, draft);
    let current = draft;
    handle(req => {
      if (req.method !== 'PUT') return false;
      current = { ...current, revision: current.revision + 1, customers: req.data.customers };
      setDraft(current);
      req.ok({ draft: current });
      return true;
    });
    await page.login();
    page.openOrderSheet(tap({ tab: 'pending' }));
    page.selectPriceDrawerRow(tap({ line: 'line-a' }));
    if (!partyId) page.toggleQuickPriceRemember();
    page.editPriceDrawerPrice({ ...tap({ line: 'line-a' }), detail: { value: '8' } });
    assert.equal(page.data.activePriceRow.rememberRegular, true);
    page.onHide();
    current = { ...current, revision: 2 };
    setDraft(current);
    await page.onShow();
    assert.equal(page.data.priceDrawerRows[0].price, '8');
    assert.equal(page.data.priceDrawerRows[0].rememberRegular, true);
    page.onHide();
    current = { ...current, revision: 3, customers: [{ ...shop, partyId: partyId ? 'north' : null,
      customer: target }] };
    setDraft(current);
    await page.onShow();
    const row = page.data.priceDrawerRows[0];
    assert.deepEqual([row.price, row.rememberRegular, page.data.activePriceInput], ['', false, '']);
    assert.equal(page.data.priceDrawerDirty, false);
    page.openOrderSheet(tap({ tab: 'all' }));
    page.openOrderSheet(tap({ tab: 'pending', line: 'line-b' }));
    page.selectPriceDrawerRow(tap({ line: 'line-b' }));
    assert.equal(page.data.activePriceRow.rememberRegular, false);
    page.editPriceDrawerPrice({ ...tap({ line: 'line-b' }), detail: { value: '5' } });
    await page.savePriceDrawer();
    assert.deepEqual(current.customers[0].items.map(item => item.price), [null, '5', null]);
    assert.equal(requests.filter(req => req.path.endsWith('/prices') || req.path === '/customers').length, 0);
  }
});

test('P0 F: real bag-only catalog mismatch and discontinued stock can be checked, manually priced and issued', async t => {
  const draft = pricedDraft(), shop = draft.customers[0];
  shop.items.pop();
  const [fish, retired] = shop.items;
  Object.assign(fish, { product: '鱼饼', catalogStatus: 'unit_mismatch', unit: '箱', quantity: '2',
    priceHint: '原报整件「箱」 · 库内仅记 袋 ¥38.00', referencePrices: [{ price: '38', unit: '袋' }] });
  Object.assign(retired, { product: '虾丸', catalogStatus: 'discontinued', priceHint: '已下架，请核实库存' });
  const { page, pageFor, current, requests } = bookFixture(t, draft);
  const cache = new Map();
  global.wx.getStorageSync = key => cache.get(key);
  global.wx.setStorageSync = (key, value) => cache.set(key, structuredClone(value));
  await page.login();
  page.openOrderSheet(tap({ tab: 'pending' }));
  const queue = () => page.data.draftSummary.queue;
  assert.deepEqual(queue().blockers.map(b => b.kind), ['measure', 'stock']);
  page.applyRefPrice(tap({ line: fish.id, value: '38' }));
  assert.equal(page.data.priceDrawerRows[0].price, '');
  page.openLineEditor(tap({ line: fish.id }));
  assert.equal(page.data.lineEditSheet.unit, '箱');
  await page.saveLineEdit();
  assert.deepEqual(queue().blockers.map(b => b.kind), ['stock']);
  assert.equal(current().customers[0].items[0].price, null);
  const stock = page.data.draftSummary.pendingItems[0];
  assert.match(stock.reviewLabel, /核实库存/);
  page.reviewPending(tap({ key: stock.key }));
  assert.equal(queue().primary.stage, 2);
  assert.equal(queue().priceCount, 2);
  assert.deepEqual(page.data.priceDrawerRows.map(row => row.price), ['', '']);
  page.onHide();
  await page.onShow();
  assert.equal(queue().primary.stage, 2);
  const recreated = pageFor('agent');
  await recreated.onShow();
  assert.equal(recreated.data.draftSummary.queue.primary.stage, 2);
  recreated.onHide();
  for (const [line, value] of [[fish.id, '168'], [retired.id, '9.5']]) {
    page.selectPriceDrawerRow(tap({ line }));
    page.toggleQuickPriceRemember();
    page.editPriceDrawerPrice({ ...tap({ line }), detail: { value } });
  }
  await page.savePriceDrawer();
  assert.deepEqual(current().customers[0].items.map(item => [item.unit, item.price]), [['箱', '168'], ['箱', '9.5']]);
  assert.equal(queue().primary.stage, 3);
  assert.equal(queue().knownTotalCents, 35500);
  assert.equal(requests.some(req => req.path.endsWith('/prices') || req.path === '/agent/price-adopt'), false);
  await page.previewInSheet();
  assert.equal(page.data.sheetPreview.displayTotal, '¥355.00');
  await page.confirmSheetPreview();
  assert.equal(page.data.confirmed, true);
  assert.equal(requests.filter(req => req.path === '/trips/confirm').length, 1);
});

test('P0 F: a changed product or unit invalidates a review, including changing back', async t => {
  const draft = order(), line = draft.customers[0].items[0];
  Object.assign(line, { price: null, catalogStatus: 'unit_mismatch' });
  const { page, setDraft } = setup(t, draft);
  await page.login();
  page.openOrderSheet(tap({ tab: 'pending' }));
  for (const change of [{ unit: '盒' }, { unit: '箱' }, { product: '其它水饺' }]) {
    const item = page.data.draftSummary.pendingItems[0];
    assert.equal(item.kind, 'measure');
    if (change.unit !== '箱') page.reviewPending(tap({ key: item.key }));
    Object.assign(line, change);
    draft.revision++;
    setDraft(draft);
    await page.reload();
    page.reviewPending(tap({ key: item.key }));
    assert.equal(page.data.draftSummary.queue.primary.stage, 1);
    assert.equal(page.data.priceDrawerRows[0].price, '');
  }
});

test('P0 G: a terminal reload retries independently, then exposes manual recovery and keeps stale writes locked', async t => {
  const timers = installFakeTimers(t);
  for (const persistent of [false, true]) {
    const draft = pricedDraft();
    const { page, setDraft, setTurns, handle, requests, event } = setup(t, draft);
    const turn = { id: 't', text: '修改', revision: 1, status: 'running', events: [], materialIds: [] };
    const completed = { ...turn, status: 'completed', events: [event('end', { status: 'completed', revision: 2, text: '好了' })] };
    let attempts = 0, terminal = false, held;
    handle(req => {
      if (req.path === '/agent/turns/t/events') {
        terminal = true;
        setDraft({ ...draft, revision: 2 });
        setTurns([completed]);
        req.ok({ events: completed.events, status: 'completed' });
      } else if (req.path === '/agent/conversation' && terminal) {
        if (++attempts === 1 || persistent && attempts === 2) req.fail();
        else held = req;
      } else return false;
      return true;
    });
    await page.onShow();
    await page.login();
    page.openOrderSheet(tap({ tab: 'pending' }));
    page.editPriceDrawerPrice({ ...tap({ line: 'line-a' }), detail: { value: '8' } });
    setTurns([turn]);
    await page.reload();
    await page.poll();
    assert.equal(attempts, 1);
    assert.equal(page.data.polling, true);
    assert.equal(page.timers().has('poll'), true);
    await page.savePriceDrawer();
    timers.tick(650);
    await settle();
    assert.equal(attempts, 2);
    let manual;
    if (persistent) {
      assert.equal(page.data.polling, false);
      assert.equal(page.timers().has('poll'), false);
      assert.equal(page.data.refreshFailed, true);
      assert.doesNotMatch(page.data.error, /正在尝试/);
      await page.savePriceDrawer();
      manual = page.reloadMemory();
      assert.ok(page.data.busy);
    } else assert.equal(page.data.polling, true);
    assert.ok(held);
    await page.savePriceDrawer();
    assert.equal(requests.filter(req => req.method === 'PUT' || req.method === 'POST' && req.path !== '/session/wechat').length, 0);
    held.ok({ draft: { ...draft, revision: 2 }, draftConfirmed: false, turns: [completed] });
    await manual;
    await settle();
    assert.equal(page.data.polling, false);
    assert.equal(page.data.refreshFailed, false);
    assert.equal(page.data.error, '');
    assert.equal(page.data.draftSummary.queue.revision, 2);
    assert.equal(page.data.priceDrawerRows[0].price, '8');
    assert.equal(page.priceDrawerBlocked(), false);
    assert.equal(requests.filter(req => req.path.endsWith('/events')).length, 1);
    page.onHide();
  }
});

test('mixed image and text failure blocks both issue paths until the missed material succeeds', async t => {
  const draft = order();
  draft.customers[0].items[0].sourceMaterialId = 'one';
  const { page, requests, setTurns, event, card } = bookFixture(t, draft);
  const mixed = { id: 'mixed', status: 'failed', revision: 0, materialIds: ['one', 'two'], text: '再加虾丸',
    events: [event('step', { id: 'image-0', state: 'done' }),
      event('step', { id: 'image-1', state: 'failed', result: 'image_model_failed' }),
      event('change', { lines: ['老王 水饺 +2 箱'] }),
      event('step', { id: 'merge', state: 'needs_input' }),
      event('step', { id: 'edit', state: 'failed' }),
      event('end', { status: 'failed', revision: 1, errorCode: 'agent_model_failed', text: '已记下的订单内容仍在。' })] };
  const chat = { id: 'chat', status: 'completed', revision: 1, materialIds: [], text: '生成送货单',
    events: [event('preview', { preview: card }), event('end', { status: 'completed', revision: 1, text: '请确认' })] };
  setTurns([mixed]);
  await page.login();
  const queue = () => page.data.draftSummary.queue;
  assert.deepEqual([queue().lineCount, queue().failedImageCount, queue().primary.stage], [1, 1, 1]);
  assert.equal(queue().blockers[0].materialId, 'two');
  assert.equal(page.data.draftSummary.reportTurnId, 'mixed');
  if (fs.existsSync(wcc)) {
    const tree = compileAgentTemplate()(page.data);
    assert.match(tree.text, /部分已入单.*文字未处理完成.*1 张未识别/);
    assert.equal(tree.count('confirm'), 0);
  }
  assert.equal(page.data.turns[0].canUndo, true);
  await page.previewShortcut();
  await page.previewInSheet();
  assert.equal(page.data.orderSheetTab, 'pending');
  page.closeOrderSheet();
  setTurns([mixed, chat]);
  await page.reload();
  assert.equal(page.data.turns.at(-1).preview.blocked, true);
  await page.confirm(tap({ id: card.previewId }));
  assert.equal(page.data.orderSheetOpen, true);
  page.setData({ orderSheetStep: 'preview', sheetPreview: { id: card.previewId } });
  await page.confirmSheetPreview();
  assert.equal(page.data.sheetPreview, null);
  assert.deepEqual(requests.filter(r => ['/trips/confirm', '/trips/preview', '/agent/turns'].includes(r.path)), []);
  assert.equal(page.data.confirmed, false);
  setTurns([mixed, chat, { id: 'retry', text: '', revision: 1, status: 'completed', materialIds: ['two'],
    events: [event('step', { id: 'image-0', state: 'done' }), event('step', { id: 'merge', state: 'done' }),
      event('end', { revision: 1, status: 'completed', text: '已合并' })] }]);
  await page.reload();
  assert.deepEqual([queue().failedImageCount, queue().primary.stage], [0, 3]);
  await page.previewInSheet();
  assert.equal(page.data.sheetPreview.id, 'sheet-1');
});

test('drawer changes revoke only the edited review and save without a stale reference, manual or voice price', async t => {
  for (const [field, value] of [['unit', '桶'], ['specification', '2kg']]) {
    const draft = pricedDraft(), shop = draft.customers[0];
    shop.items.pop();
    const [fish, other] = shop.items, line = fish.id;
    Object.assign(fish, { product: '鱼饼', catalogStatus: 'unit_mismatch', quantity: '2', unit: '箱',
      priceHint: '原报整件「箱」 · 库内仅记 袋 ¥38.00', referencePrices: [{ price: '38', unit: '袋' }] });
    other.catalogStatus = 'discontinued';
    const { page, requests, current } = bookFixture(t, draft);
    const cache = new Map();
    wx.getStorageSync = key => cache.get(key);
    wx.setStorageSync = (key, v) => cache.set(key, structuredClone(v));
    await page.login();
    page.openOrderSheet(tap({ tab: 'pending' }));
    const queue = () => page.data.draftSummary.queue;
    const row = () => page.data.priceDrawerRows[0];
    const review = id => page.reviewPending(tap({ key: queue().blockers.find(b => b.lineId === id).key }));
    review(other.id);
    review(line);
    const [original, stock] = queue().reviewed;
    assert.equal(queue().primary.stage, 2);
    page.selectPriceDrawerRow(tap({ line }));
    assert.equal(row().refButtons[0].value, '38');
    const ref = tap({ line, value: '38' });
    page.applyRefPrice(ref);
    assert.equal(page.data.activePriceInput, '38');
    page.toggleDrawerSpec(tap({ line }));
    page.editPriceDrawerField({ ...tap({ line, field }), detail: { value } });
    for (const reload of [false, true]) {
      if (reload) await page.reload();
      assert.deepEqual(queue().reviewed, [stock]);
      assert.deepEqual(cache.get('dispatch.agent.reviews'), [stock]);
      assert.deepEqual(row().refButtons, []);
      assert.deepEqual(page.data.activePriceRow.refButtons, []);
      assert.equal(page.data.quickPriceFocus, false);
      page.applyRefPrice(ref);
      page.editPriceDrawerPrice({ ...tap({ line }), detail: { value: '38' } });
      page.toggleQuickPriceRemember();
      page.applyDrawerSpokenPrices('row', line, '38');
      page.applyDrawerSpokenPrices('batch', '', '鱼饼38');
      assert.equal(page.data.priceDrawerRows[1].price, '', '跳过核对中货品不能把报价转填给其它行');
      assert.equal(page.fillDrawerPrices([{ lineId: line, price: '38' }]), false);
      assert.deepEqual([row().price, page.data.activePriceInput, row().rememberRegular], ['', '', false]);
      assert.equal(page.data.priceDrawerDirty, true);
    }
    await page.previewInSheet();
    assert.equal(page.data.sheetPreview, null);
    await page.savePriceDrawer();
    const put = requests.find(r => r.method === 'PUT').data.customers[0].items[0];
    assert.deepEqual([put[field], put.price], [value, null]);
    assert.equal(current().customers[0].items[0].price, null);
    assert.equal(queue().primary.stage, 1);
    assert.deepEqual(queue().blockers.map(b => b.kind), ['measure']);
    assert.notEqual(queue().blockers[0].review, original);
    page.applyRefPrice(ref);
    assert.equal(row().price, '');
    await page.previewInSheet();
    assert.equal(requests.some(r => r.path === '/trips/preview' || r.path.endsWith('/prices')), false);
    review(line);
    page.selectPriceDrawerRow(tap({ line }));
    page.toggleQuickPriceRemember();
    page.editPriceDrawerPrice({ ...tap({ line }), detail: { value: '95' } });
    await page.savePriceDrawer();
    assert.equal(current().customers[0].items[0].price, '95');
    await page.previewInSheet();
    assert.equal(page.data.sheetPreview.displayTotal, '¥190.00');
  }
});

test('reload discards a stale price modal, including its closing animation and remembered customer', async t => {
  for (const change of ['rebind', 'rename', 'delete', 'customerId', 'lineId', 'product', 'brand', 'specification', 'unit', 'catalogVariantId']) {
    const draft = order(), customer = draft.customers[0], line = customer.items[0];
    Object.assign(customer, { customer: '南街', partyId: change === 'rename' ? null : 'south' });
    line.product = '鱼饼';
    const { page, setDraft, requests } = setup(t, draft);
    const toasts = [];
    wx.showToast = e => toasts.push(e.title);
    await page.login();
    page.openPriceEditSheet(tap({ line: line.id }));
    if (!customer.partyId) page.togglePriceModalCreateAndRemember();
    page.editPriceModalInput({ detail: { value: '9.50' } });
    await page.reload();
    assert.equal(page.data.priceEditSheet.price, '9.50');
    assert.equal(page.data.priceEditSheet.customerName, '南街');
    assert.equal(page.data.priceEditSheet.remember || page.data.priceEditSheet.createAndRemember, true);
    if (change === 'rebind') Object.assign(customer, { customer: '北街', partyId: 'north' });
    else if (change === 'rename') customer.customer = '北街';
    else if (change === 'delete') customer.items = [];
    else if (change === 'customerId') customer.id = 'new-customer';
    else if (change === 'lineId') line.id = 'new-line';
    else line[change] = '新值';
    setDraft({ ...draft, revision: 2 });
    await page.reload();
    assert.equal(page.data.priceEditSheet, null, change);
    assert.equal(page.data.priceEditSheetRender, null, change);
    assert.equal(page.data.priceEditFocus, false);
    assert.match(toasts.at(-1), /重新改价/);
    await page.savePriceEditSheet();
    assert.equal(requests.some(r => r.path === '/agent/customer-price' || r.path === '/agent/customer-choice'), false);
  }
});

test('adopt success immediately retires both previews before an offline reload, manual retry gets fresh cents', async t => {
  const draft = pricedDraft(), customer = draft.customers[0];
  customer.items.length = 1;
  const { page, handle, event, setTurns, card, requests, setDraft } = setup(t, draft);
  setTurns([{ id: 'chat', revision: 1, status: 'completed', materialIds: [], text: '预览',
    events: [event('preview', { preview: card }), event('end', { status: 'completed', revision: 1, text: '请确认' })] }]);
  let held, adopted = false;
  handle(req => {
    if (req.path === '/agent/memory') req.ok(priceMemory(draft, adopted ? [] : [{
      draftCustomerId: customer.id, lineId: 'line-a', customerId: customer.partyId, status: 'exact_match',
      unitPriceCents: 950, issuedAt: '2026-11-18T12:00:00.000Z', previousDistinctPrice: null }]));
    else if (req.path === '/trips/preview') req.ok({ preview: { ...previewTrip(draft, true), draftId: draft.id,
      revision: draft.revision, previewId: 'sheet-' + draft.revision, choices: [customer.partyId] } });
    else if (req.path === '/agent/price-adopt') {
      assert.equal(req.data.revision, 1);
      assert.equal(req.data.lines[0].unitPriceCents, 950);
      adopted = true;
      draft.revision++;
      customer.items[0].price = '9.50';
      setDraft(draft);
      req.ok({ revision: 2, adopted: 1 });
    } else if (req.path === '/agent/conversation' && adopted && !held) held = req;
    else return false;
    return true;
  });
  await page.login();
  assert.equal(page.data.turns[0].preview.active, true);
  page.openOrderSheet(tap({ tab: 'all' }));
  await page.previewInSheet();
  assert.equal(page.data.sheetPreview.id, 'sheet-1');
  const work = page.adoptAllAndPreviewInSheet();
  await until(() => held);
  assert.equal(page.data.orderSheetStep, 'list');
  assert.equal(page.data.sheetPreview, null);
  assert.equal(page.data.turns[0].preview, null);
  held.fail();
  await work;
  assert.equal(page.data.refreshFailed, true);
  page.render(); // 原图缩略图等异步完成也会重绘聊天卡。
  assert.equal(page.data.turns[0].preview, null);
  assert.equal(page.data.sheetPreview, null);
  await page.confirmSheetPreview();
  await page.confirm(tap({ id: card.previewId }));
  assert.equal(requests.some(r => r.path === '/trips/confirm'), false);
  assert.equal(requests.filter(r => r.path === '/trips/preview').length, 1);
  await page.reloadMemory();
  assert.equal(page.data.refreshFailed, false);
  assert.equal(page.data.draftSummary.queue.knownTotalCents, 1900);
  assert.equal(page.data.turns[0].preview.active, false);
  await page.previewInSheet();
  assert.equal(page.data.sheetPreview.id, 'sheet-2');
  assert.equal(page.data.sheetPreview.displayTotal, '¥19.00');
});

test('reverting or discarding an inline unit edit cannot silently revive the old review', async t => {
  const draft = order(), fish = draft.customers[0].items[0];
  Object.assign(fish, { product: '鱼饼', price: null, catalogStatus: 'unit_mismatch', referencePrices: [{ price: '38', unit: '袋' }] });
  const { page, requests } = bookFixture(t, draft);
  const edit = value => page.editPriceDrawerField({ ...tap({ line: fish.id, field: 'unit' }), detail: { value } });
  await page.login();
  page.openOrderSheet(tap({ tab: 'pending' }));
  for (const discard of [false, true]) {
    page.reviewPending(tap({ key: page.data.draftSummary.queue.blockers[0].key }));
    assert.equal(page.data.draftSummary.queue.primary.stage, 2);
    edit('桶');
    if (discard) page.closeOrderSheet();
    else edit('箱');
    assert.equal(page.data.draftSummary.queue.primary.stage, 1);
    assert.equal(page.data.draftSummary.queue.blockers[0].kind, 'measure');
    assert.equal(page.data.priceDrawerDirty, false);
    await page.previewShortcut();
  }
  assert.equal(requests.some(r => r.path === '/agent/turns' || r.method === 'PUT'), false);
});

test('focus: single-photo 19-line order without roundReceipt advances in place, then saves prices and confirms only on tap', async t => {
  const draft = order();
  const { page, requests, event, setTurns, current } = bookFixture(t, draft);
  const shop = draft.customers[0];
  shop.customer = '宋总';
  shop.items = Array.from({ length: 19 }, (_, i) => ({
    ...shop.items[0], id: 'row-' + i, product: ['海螺', '章鱼丸', '牛肉丸'][i] || '货品' + i,
    sourceMaterialId: 'pic1', quantity: '4', unit: '', price: null,
  }));
  const turn = { id: 'single', text: '', materialIds: ['pic1'], revision: 0, status: 'completed', events: [
    event('change', { lines: ['宋总新增 19 样'] }),
    event('questions', { questions: require('../code/dist/core/text-order').textOrderQuestions(draft)
      .map(q => ({ customer: q.name, text: q.issues.join('；'), options: [] })) }),
    event('end', { revision: 1, status: 'completed', text: '订单本已更新。' }),
  ] };
  setTurns([turn]);
  await page.login();
  const summary = page.data.draftSummary;
  assert.equal(page.data.turns[0].roundReceipt, null);
  assert.deepEqual([summary.reportTurnId, summary.customerCount, summary.lineCount, summary.stageText, summary.reportAmount],
    ['single', 1, 19, '19 样缺单位', '待填价']);
  const { draftId, revision, primary } = summary.queue;
  page.openOrderSheet(tap({ draftId, revision, action: primary.action }));
  const writes = () => requests.filter(r => r.method === 'PUT');
  for (let i = 0; i < 19; i++) {
    const f = page.data.flow;
    assert.deepEqual([f.phase, f.label, f.done, f.count, f.batch, f.photo, f.product],
      ['question', '补单位', i, 19, 19 - i, 'pic1', shop.items[i].product]);
    assert.equal(page.data.draftSummary.currentItem.key, f.key);
    assert.equal(page.data.orderSheetOpen, true);
    assert.equal(page.data.lineEditSheet, null);
    const choose = tap({ key: f.key, unit: '袋' });
    const saving = page.batchSetMissingUnit(choose);
    assert.equal(page.data.flow.done, i, '请求尚未返回不能提前跳题');
    await page.batchSetMissingUnit(choose);
    await saving;
    await page.batchSetMissingUnit(choose);
    assert.equal(writes().length, i + 1, '忙碌和过期按钮都不重复写');
    assert.equal(writes()[i].data.revision, i + 1);
    assert.equal(current().customers[0].items.filter(l => l.unit === '袋').length, i + 1);
  }
  assert.deepEqual([page.data.flow.phase, page.data.flow.done, page.data.flow.automatic], ['recount', 19, 0]);
  assert.equal(page.data.draftSummary.pendingCount, 19);
  await page.enterPrices();
  for (let i = 0; i < 19; i++) {
    assert.equal(page.data.shopProgress, '本店 ' + (i + 1) + '/19');
    assert.equal(page.data.flow.done, i);
    const id = 'row-' + i;
    assert.equal(page.data.activePriceLineId, id);
    page.editPriceDrawerPrice({ ...tap({ line: id }), detail: { value: '1.25' } });
    if (page.data.activePriceRow.rememberRegular) page.toggleQuickPriceRemember();
    await page.saveNextPrice();
    assert.equal(current().customers[0].items[i].price, '1.25');
  }
  assert.equal(writes().length, 38);
  assert.equal(requests.some(r => r.path === '/trips/confirm'), false);
  assert.equal(page.data.orderSheetStep, 'preview');
  assert.equal(page.data.sheetPreview.displayTotal, '¥95.00');
  await page.confirmSheetPreview();
  assert.equal(requests.filter(r => r.path === '/trips/confirm').length, 1);
  assert.equal(page.data.receipt, '1 家 · 19 样 · ¥95.00');
  assert.equal(page.data.flow, null);
  assert.equal(page.data.draftSummary, null);
});

test('focus: a failed inline save preserves quantity and unit, retry reloads before advancing to preview', async t => {
  const draft = order();
  const { page, setDraft, requests, handle } = setup(t, draft);
  const line = draft.customers[0].items[0];
  line.unit = '';
  line.price = null;
  let attempts = 0;
  let working = draft;
  handle(req => {
    if (req.method === 'PUT') {
      if (++attempts === 1) req.fail();
      else {
        working = { ...draft, revision: 2, customers: structuredClone(req.data.customers) };
        Object.assign(working.customers[0].items[0], { priceSource: 'customer_price', price: '10.20' });
        setDraft(working);
        req.ok({ draft: working });
      }
    } else if (req.path === '/trips/preview') {
      req.ok({ preview: { ...previewTrip(working, true), draftId: draft.id, revision: 2, previewId: 'pr', choices: [null] } });
    } else return false;
    return true;
  });
  await page.login();
  page.openOrderSheet(tap({ tab: 'pending' }));
  const key = page.data.flow.key;
  page.editFocus(tap({ key, field: 'quantity', delta: 1 }));
  await page.batchSetMissingUnit(tap({ key, unit: '桶' }));
  assert.ok(page.data.error);
  assert.deepEqual([page.data.flow.quantity, page.data.flow.unit, page.data.flow.key], ['3', '桶', key]);
  await page.batchSetMissingUnit(tap({ key }));
  assert.equal(page.data.flow.automatic, 1);
  assert.equal(page.data.flow.phase, 'recount');
  assert.equal(page.data.draftSummary.reportAmount, '已算 ¥30.60');
  await page.enterPrices();
  assert.equal(page.data.orderSheetStep, 'preview');
  assert.equal(requests.some(r => r.path === '/trips/confirm'), false);
});

test('focus stage 2: overview enters focus flow, collapse returns to overview, and old tabs stay gone', async t => {
  const draft = order();
  draft.customers[0].items[0].unit = '';
  const { page, requests, handle, setDraft } = setup(t, order());
  setDraft(draft);
  let current = draft;
  handle(req => {
    if (req.method === 'PUT' && req.path === `/drafts/${draft.id}`) {
      current = { ...current, revision: current.revision + 1, customers: structuredClone(req.data.customers) };
      setDraft(current);
      req.ok({ draft: current });
      return true;
    }
    return false;
  });
  await page.onShow();
  await page.login();
  page.openOrderSheet(tap({ tab: 'all' }));
  assert.equal(page.data.orderSheetOpen, true);
  assert.equal(page.data.orderSheetTab, 'all');
  const q = page.data.draftSummary.queue;
  assert.equal(q.primary.stage, 1);
  await page.openOrderSheet(tap({ draftId: q.draftId, revision: q.revision, action: q.primary.action }));
  assert.equal(page.data.orderSheetOpen, true);
  assert.equal(page.data.orderSheetTab, 'pending');
  assert.equal(page.data.flow.phase, 'question');
  page.requestCloseOrderSheet();
  assert.equal(page.data.orderSheetOpen, false);
  page.openOrderSheet(tap({ tab: 'all' }));
  assert.equal(page.data.orderSheetOpen, true);
  assert.equal(page.data.orderSheetTab, 'all');
  assert.equal(page.data.draftSummary.hasLines, true);
  assert.equal(requests.some(req => req.method === 'PUT'), false);
  const wxml = fs.readFileSync(require.resolve('../code/dist/pages/agent/index.wxml'), 'utf8');
  const wxss = fs.readFileSync(require.resolve('../code/dist/pages/agent/index.wxss'), 'utf8');
  assert.equal(wxml.includes('order-sheet-tabs'), false);
  assert.equal(wxml.includes('switchOrderSheetTab'), false);
  assert.equal(wxss.includes('.order-sheet-tabs'), false);
  assert.equal(wxss.includes('.seg-item'), false);
  assert.ok(wxml.includes('class="sheet-pending-entry"'), '全览保留单一主动作入口');
  assert.ok(wxml.includes('wx:if="{{memoryFailed}}"'), '无主动作空单保留重载路径');
});

test('focus stage 2: report, flow progress, measure controls and recount copy follow the six-screen spec', async t => {
  const wxml = fs.readFileSync(require.resolve('../code/dist/pages/agent/index.wxml'), 'utf8');
  const wxss = fs.readFileSync(require.resolve('../code/dist/pages/agent/index.wxss'), 'utf8');
  const count = (source, token) => source.split(token).length - 1;
  assert.equal(count(wxml, 'class="battle-report"'), 1, '只有一张当前战报');
  assert.equal(count(wxml, 'data-draft-id="{{draftSummary.queue.draftId}}"'), 2, '战报与全览各一个当前主动作');
  assert.equal(count(wxml, '<template is="focus-task"'), 1);
  assert.equal(count(wxml, 'bindtap="toggleTurnReceipt"'), 1, '新旧回执共用一个分店展开入口');
  assert.equal(count(wxml, 'class="pending-stage'), 0);
  assert.ok(wxml.includes('class="pic-summary-row"') && wxml.includes('bindtap="previewTurnPictures"'));
  const top = wxml.slice(wxml.indexOf('class="trip-pill"'), wxml.indexOf('class="conversation"'));
  assert.ok(top.includes('bindtap="openDelivery"'));
  assert.doesNotMatch(top, /draftSummary|openOrderSheet/);
  const battle = wxml.slice(wxml.indexOf('class="battle-report"'), wxml.indexOf('id="latest"'));
  assert.ok(battle.includes('draftSummary.queue.primary.label'));
  assert.ok(battle.includes('draftSummary.queue.failedImageCount > 0'));
  assert.doesNotMatch(battle, /stageText|battle-meta|reportTitle|reportAmount|整理过程明细|点看原图/);
  assert.match(battle, /report-heading[\s\S]*is="report-steps"[\s\S]*card-btn-primary[\s\S]*delta-foot/);
  assert.match(wxssRule(wxss, '.report-step'), /white-space:\s*nowrap/);
  assert.match(wxssRule(wxss, '.report-step.current'), /background:\s*var\(--primary-weak\)/);
  assert.ok(wxml.indexOf('class="flow-progress"') < wxml.indexOf('class="order-sheet-body drawer-body"'), '进度条在队列滚动区外');
  assert.ok(wxml.includes('data-delta="-1"') && wxml.includes('data-delta="1"') && wxml.includes('data-field="quantity"'));
  assert.ok(wxml.includes('wx:if="{{batch>=2}}"') && wxml.includes('data-batch="1"'));
  const custom = wxml.slice(wxml.indexOf('placeholder="其他单位"'), wxml.indexOf('确定并下一题'));
  assert.ok(custom.includes('data-key="{{key}}"') && !custom.includes('data-unit') && !custom.includes('data-batch'), '自定义单位按钮只传 key');
  assert.ok(wxml.includes('自动配出 {{flow.automatic}} 样价格') && !wxml.includes('熟客价自动配出'));
  assert.ok(wxml.includes('已确认全部归属与规格，还剩 {{draftSummary.pendingCount}} 样待填价'));
  assert.ok(wxml.includes('bindtap="enterPrices"'));
  assert.ok(wxml.includes('flow.segments') && wxml.includes('flow.done') && wxml.includes('flow.count') && wxml.includes('draftSummary.reportAmount'));
  assert.ok(wxml.includes('flow.phase === \'prices\'') && wxml.includes('class="flow-shop"') && wxml.includes('shopProgress'));
  assert.ok(wxml.includes('toggleQuickPriceRemember') && wxml.includes('applyRefPrice') && wxml.includes('clearQuickPriceInput'));
  assert.ok(wxml.includes('confirmAndNextPriceRow') && wxml.includes('bindtap="saveNextPrice"') && wxml.includes('一起保存'));
  assert.ok(wxml.includes('点一下停止'));
  assert.equal((wxml.match(/bindtap="previewInSheet"/g) || []).length, 1);
  assert.ok(wxml.includes('class="focus-card issued-receipt"') && wxml.includes('receiptPending'));
  assert.ok(wxml.includes('<text class="card-title">取货单</text><text class="amount">已生成</text>'));
  assert.ok(wxml.includes('<text class="card-title">送货单</text><text class="amount">已生成</text>'));
  assert.ok(wxml.includes('sheetPreview.id + customer.id') && wxml.includes('toggleTurnChanges'));
  assert.ok(wxml.includes('receiptAt === index') && !wxml.includes('turn.showDeliveryFooter'));
  assert.ok(wxss.includes('.flow-progress') && wxss.includes('.flow-shop') && wxss.includes('.quick-price-bar') && wxss.includes('.issued-receipt'));
  assert.equal(count(battle, 'class="card-btn-primary"'), 1);
  assert.ok(wxml.includes('<view class="flow-shop"><text>客户 {{activePriceRow.customerName}}</text><text class="num">{{shopProgress}}</text></view>'));
  assert.ok(wxml.includes('<text class="muted">¥</text>') && wxml.includes('元 / {{activePriceRow.inputUnit}}'), '单价输入带前缀与单位后缀');
  assert.ok(wxss.includes('.rc {align-items:center;text-align:center;padding:22rpx 0;border:0;box-shadow:none}'), '复盘卡无黄边');
  assert.ok(wxss.includes('.quick-price-bar {margin:0 var(--page-x);padding: 16rpx 16rpx 22rpx;border:2rpx solid var(--primary);border-radius:24rpx;overflow:hidden}'));
  assert.ok(wxss.includes('.flow-shop {display:flex;align-items:center;justify-content:space-between;margin:-16rpx -16rpx 12rpx;padding:16rpx 20rpx;background:var(--primary);border-radius:22rpx 22rpx 0 0;color:var(--on-primary);overflow-wrap:anywhere;gap:var(--space-2);font-weight:700}'));
  assert.ok(wxss.includes('.ir {flex:none;width:100%;height: 96rpx;justify-content:space-between;padding:0 24rpx}'));
  assert.doesNotMatch(wxss, /pending-stage|battle-meta/);

  const draft = order();
  const { page, event, setTurns } = setup(t, draft);
  setTurns([{ id: 'single-img', text: '', materialIds: ['pic-one'], revision: draft.revision, status: 'completed',
    events: [event('change', { lines: ['老王新增 1 样'] }), event('end', { status: 'completed', text: '已整理', revision: draft.revision })] }]);
  await page.onShow();
  await page.login();
  assert.equal(page.data.draftSummary.reportTurnId, 'single-img');
  assert.deepEqual([page.data.turns[0].pictures, page.data.draftSummary.customerCount, page.data.draftSummary.lineCount], [1, 1, 1]);
  const previews = [];
  wx.previewImage = spec => previews.push(spec);
  page.setData({ materialThumbs: { 'pic-one': '/tmp/one.jpg' } });
  await page.previewTurnPictures(tap({ turn: 'single-img' }));
  assert.deepEqual(previews, [{ current: '/tmp/one.jpg', urls: ['/tmp/one.jpg'] }]);
});

test('focus stage 2: continuous pricing keeps cross-shop flow, preview expands by shop, and issued receipt opens both lists', async t => {
  const draft = order();
  const base = draft.customers[0].items[0];
  draft.customers[0].items[0] = { ...base, id: 'p1', product: '鱼饼', quantity: '2', unit: '袋', price: null,
    priceHint: '原报整件 箱 · 库内仅记 袋 ¥38.00', referencePrices: [{ price: '38', unit: '袋' }] };
  draft.customers.push({ id: 'shop-b', customer: '老李', partyId: null,
    items: [{ ...base, id: 'p2', product: '虾丸', quantity: '1', unit: '箱', price: null }] });
  const ctx = bookFixture(t, draft);
  const toasts = [];
  wx.showToast = spec => toasts.push(spec.title);
  await ctx.page.login();
  const q0 = ctx.page.data.draftSummary.queue;
  assert.equal(q0.primary.stage, 2);
  await ctx.page.openOrderSheet(tap({ draftId: q0.draftId, revision: q0.revision, action: q0.primary.action }));
  assert.equal(ctx.page.data.orderSheetTab, 'pending');
  assert.equal(ctx.page.data.flow.phase, 'prices');
  assert.equal(ctx.page.data.activePriceRow.lineId, 'p1');
  assert.equal(ctx.page.data.activePriceRow.showSpec, false, '次要工具默认折叠');
  ctx.page.toggleDrawerSpec(tap({ line: 'p1' }));
  assert.equal(ctx.page.data.activePriceRow.showSpec, true);
  ctx.page.applyRefPrice(tap({ line: 'p1', value: '38' }));
  assert.equal(ctx.page.data.activePriceRow.price, '38');
  assert.equal(ctx.page.data.activePriceRow.rememberRegular, false);
  await ctx.page.saveNextPrice();
  assert.equal(ctx.page.data.activePriceRow.lineId, 'p2');
  assert.equal(ctx.page.data.activePriceRow.customerName, '老李');
  assert.equal(ctx.page.data.shopProgress, '本店 1/1');
  assert.ok(toasts.some(title => /下一家 · 老李/.test(title)), '跨店切换保留轻提示');
  ctx.page.editPriceDrawerPrice({ ...tap({ line: 'p2' }), detail: { value: '20' } });
  await ctx.page.saveNextPrice();
  assert.equal(ctx.page.data.orderSheetStep, 'preview');
  const customerId = ctx.page.data.sheetPreview.customers[0].id;
  const expandKey = ctx.page.data.sheetPreview.id + customerId;
  ctx.page.toggleTurnChanges(tap({ turn: expandKey }));
  assert.equal(ctx.page.data.expandedChangeTurns[expandKey], true, '预览按订单+门店键展开');
  await ctx.page.confirmSheetPreview();
  assert.equal(ctx.page.data.confirmed, true);
  assert.match(ctx.page.data.receipt, /^2 家 · 2 样 · ¥96\.00$/);
  assert.equal(ctx.page.data.receiptPending, false);
  ctx.page.showPickingList();
  assert.equal(ctx.navigation.at(-1), '/pages/trip-picking/index');
  ctx.page.openDelivery();
  assert.equal(ctx.navigation.at(-1), '/pages/trip-delivery/index');

  const pending = order();
  pending.customers[0].items[0].price = null;
  const partial = setup(t, pending);
  partial.setConfirmed(true, 'pre-existing');
  await partial.page.onShow();
  await partial.page.login();
  assert.match(partial.page.data.receipt, /待填价/);
  assert.equal(partial.page.data.receiptPending, true, '部分缺价按已确认原稿单独提示');
});

test('focus visual fixes: confirmed hides recording questions, keeps delivery follow-ups, and receipts align status right', async t => {
  const draft = order();
  const { page, event, setTurns, setConfirmed } = setup(t, draft);
  setConfirmed(true, 'pre-1');
  const recording = { id: 'rec', text: '', materialIds: [], revision: draft.revision, status: 'completed', events: [
    event('questions', { questions: [{ customer: '宋总', text: '墨鱼丸：请补齐单位', options: [] }] }),
    event('end', { status: 'completed', text: '请确认', revision: draft.revision }),
  ] };
  setTurns([recording]);
  await page.onShow();
  await page.login();
  assert.equal(page.data.confirmed, true);
  assert.equal(page.data.turns[0].canAnswer, false);
  assert.equal(page.data.turns[0].questions.length, 1, '旧录单追问数据仍在，由确认态模板隐藏');
  const wxml = fs.readFileSync(require.resolve('../code/dist/pages/agent/index.wxml'), 'utf8');
  assert.ok(wxml.includes('<block wx:if="{{confirmed}}"><block wx:for="{{turn.questions}}" wx:for-item="question" wx:key="key"><view wx:if="{{turn.canAnswer}}" class="focus-card">'));
  const follow = { id: 'follow', text: '老王只收一箱', materialIds: [], revision: draft.revision, status: 'completed', events: [
    event('plan', { steps: [{ id: 'intent', text: '理解' }, { id: 'delivery-check', text: '核对送货' }] }),
    event('questions', { questions: [{ customer: '老王', text: '现场少收怎么处理？', options: ['按实收', '补价'] }] }),
    event('end', { status: 'completed', text: '请核对', revision: draft.revision }),
  ] };
  setTurns([recording, follow]);
  await page.onShow();
  assert.equal(page.data.turns[0].canAnswer, false, '历史录单题不再显示确认徽标');
  assert.equal(page.data.turns[1].canAnswer, true, '送货现场追问在确认态仍可回答');
  assert.equal(page.data.turns[1].questions.length, 1);
  assert.ok(page.data.turns[1].questions[0].options.length);
  assert.ok(wxml.includes('<text class="card-title">取货单</text><text class="amount">已生成</text>'));
  assert.ok(wxml.includes('<text class="card-title">送货单</text><text class="amount">已生成</text>'));
});

const wcc = '/Applications/wechatwebdevtools.app/Contents/Resources/app.asar.unpacked/node_modules/wcc-exec/wcc';
function compileAgentTemplate() { return compilePageTemplate('agent'); }

function compilePageTemplate(name) {
  const source = 'code/miniprogram/pages/' + name + '/index.wxml';
  const sources = new Set();
  const path = require('node:path').posix;
  function include(file) {
    if (sources.has(file)) return;
    sources.add(file);
    for (const [, src] of fs.readFileSync(file, 'utf8').matchAll(/<(?:include|import)\s+src="([^"]+)"/g)) {
      include(path.join(path.dirname(file), src));
    }
  }
  include(source);
  const ctx = { window: {}, console };
  const compiled = require('node:child_process').execFileSync(wcc, [...sources], { encoding: 'utf8', maxBuffer: 4 << 20 });
  require('node:vm').runInNewContext(compiled, ctx);
  const render = ctx.$gwx(source);
  return data => {
    const nodes = [];
    function walk(n) {
      if (typeof n !== 'object') return String(n);
      nodes.push(n);
      return (n.children || []).map(walk).join('');
    }
    const text = walk(render(JSON.parse(JSON.stringify(data))));
    return {
      text, nodes,
      count: method => nodes.filter(n => [n.attr?.bindtap, n.attr?.catchtap].includes(method)).length,
      attr: (name, value) => nodes.filter(n => n.attr && (value === undefined ? n.attr[name] !== undefined : n.attr[name] === value)),
      srcs: () => nodes.map(n => n.attr && n.attr.src).filter(Boolean),
    };
  };
}

test('WCC: focus screens mount a single price bar only in step 2, delivery follows the receipt', { skip: !fs.existsSync(wcc) }, async t => {
  const render = compileAgentTemplate();
  const draft = order(), line = draft.customers[0].items[0];
  const { page, setTurns, event, current } = bookFixture(t, draft);
  Object.assign(line, { unit: '', price: null });
  const original = { id: 'photo', materialIds: ['p'], revision: 0, text: '', status: 'completed',
    events: [event('change', { lines: ['新增 1 行'] }), event('end', { status: 'completed', revision: 1 })] };
  setTurns([original]);
  const check = (voice, save = 0) => {
    const tree = render(page.data);
    assert.equal(tree.count('toggleBatchVoicePrice'), voice);
    assert.equal(tree.count('saveNextPrice'), save);
    assert.equal(tree.count('toggleQuickPriceRemember'), save);
    return tree;
  };
  await page.login();
  assert.match(check(0).text, /本趟订单.*开始核对（1 项）.*本趟订单本 ›/);
  page.openOrderSheet(tap({ tab: 'all' }));
  check(0);
  page.openOrderSheet(tap({ tab: 'pending' }));
  assert.equal(page.data.flow.phase, 'question');
  check(0);
  await page.batchSetMissingUnit(tap({ key: page.data.flow.key, unit: '袋' }));
  assert.equal(page.data.flow.phase, 'recount');
  assert.match(check(0).text, /还剩 1 样待填价/);
  await page.enterPrices();
  assert.match(check(1, 1).text, /不自动建档记价/);
  page.closeQuickPriceBar();
  check(1);
  await page.previewInSheet();
  assert.equal(check(0).count('confirmSheetPreview'), 1);
  page.toggleBatchVoicePrice();
  assert.equal(page.data.drawerVoicePhase, '');
  page.backToSheetList();
  page.selectPriceDrawerRow(tap({ line: line.id }));
  page.editPriceDrawerPrice({ ...tap({ line: line.id }), detail: { value: '32.50' } });
  assert.match(check(1, 1).text, /元 \/ 袋/);
  await page.saveNextPrice();
  assert.equal(check(0).count('confirmSheetPreview'), 1);
  assert.equal(previewTrip(current(), true).totalCents, 6500);
  page.backToSheetList();
  page.openOrderSheet(tap({ tab: 'all' }));
  assert.equal(check(0).count('previewInSheet'), 1);
  await page.previewInSheet();
  await page.confirmSheetPreview();
  assert.match(check(0).text, /已确认出单/);
  setTurns([original, { ...original, id: 'delivery', materialIds: [], text: '现在送哪家',
    events: [event('plan', { steps: [{ id: 'delivery-check', text: '核对送货' }] }),
      event('questions', { questions: [{ text: '送哪家门店？', customer: '', options: ['甲', '乙'] }] }),
      event('end', { revision: current().revision, status: 'completed' })] }]);
  await page.reload();
  const delivered = check(0);
  assert.match(delivered.text, /已确认出单.*现在送哪家.*送哪家门店/);
  assert.equal(delivered.count('nextTrip'), 1);
  const empty = bookFixture(t, order());
  empty.setDraft(emptyTrip(() => 'empty'));
  await empty.page.login();
  empty.page.openOrderSheet(tap({ tab: 'pending' }));
  assert.equal(render(empty.page.data).count('toggleBatchVoicePrice'), 0);
});

test('read-only, failed and preview turns retain unresolved questions with a current manual review path', async t => {
  const d = order(), { page, setTurns, event, requests, card } = bookFixture(t, d);
  const q = { text: '客户名称应为甲店还是甲店南店？', customer: '甲店', options: ['甲店', '甲店南店'] };
  const turn = (id, events, status = 'completed') => ({ id, status, text: id, revision: 1, materialIds: [],
    events: [...events, event('end', { revision: 1, status, text: '' })] });
  const history = [turn('ask', [event('questions', { questions: [q] })])];
  setTurns(history);
  await page.login();
  for (const next of [turn('查一下取货情况', []), turn('失败', [], 'failed'), turn('帮我预览一下', [event('preview', { preview: card })])]) {
    history.push(next);
    setTurns(history);
    await page.reload();
    assert.equal(page.data.draftSummary.queue.primary.stage, 1);
    assert.equal(page.data.pendingQuestions[0].canAnswer, false);
    await page.answer(tap({ turn: 'ask', option: '甲店' }));
    await page.previewShortcut();
    await page.previewInSheet();
    await page.confirm(tap({ id: card.previewId }));
    page.setData({ sheetPreview: { id: card.previewId }, orderSheetStep: 'preview' });
    await page.confirmSheetPreview();
    assert.equal(page.data.flow.task.kind, 'question');
    assert.ok(!requests.some(r => ['/agent/turns', '/trips/preview', '/trips/confirm'].includes(r.path)));
  }
  let confirm = false;
  wx.showModal = spec => spec.success({ confirm });
  const review = () => page.reviewPending(tap({ key: page.data.flow.key }));
  review();
  assert.equal(page.data.draftSummary.queue.blockerCount, 1);
  confirm = true;
  review();
  await page.reload();
  assert.equal(page.data.draftSummary.queue.primary.stage, 3);
  await page.enterPrices();
  await page.confirmSheetPreview();
  assert.equal(requests.filter(r => r.path === '/trips/confirm').length, 1);
});

test('remember choice follows untouched rows through save, reopen and batch voice, never creates an unrequested account', async t => {
  for (const partyId of ['known', null]) {
    const d = pricedDraft();
    d.customers[0].partyId = partyId;
    const { page, requests } = bookFixture(t, d);
    await page.login();
    page.openOrderSheet(tap({ tab: 'pending' }));
    for (const line of ['line-b', 'line-c', 'line-a']) {
      page.selectPriceDrawerRow(tap({ line }));
      assert.equal(page.data.activePriceRow.rememberRegular, !!partyId);
      if (partyId) page.toggleQuickPriceRemember();
    }
    page.editPriceDrawerPrice({ ...tap({ line: 'line-a' }), detail: { value: '12' } });
    await page.saveNextPrice();
    assert.equal(page.data.activePriceLineId, 'line-b');
    assert.equal(page.data.activePriceRow.rememberRegular, false);
    page.closeOrderSheet();
    page.openOrderSheet(tap({ tab: 'pending' }));
    await page.reload();
    assert.deepEqual(page.data.priceDrawerRows.map(row => row.rememberRegular), [false, false]);
    page.applyDrawerSpokenPrices('batch', '', '馄饨十五元，汤圆九元');
    assert.equal(page.data.priceDrawerFilledCount, 2);
    await page.savePriceDrawer();
    assert.equal(requests.filter(r => r.method === 'PUT').length, 2);
    assert.ok(!requests.some(r => r.path.startsWith('/customers') || r.path === '/agent/customer-choice'));
  }
});

test('deleting while editing keeps the active line across hide/show only until the original undo deadline', async t => {
  const d = pricedDraft(), { page, current } = bookFixture(t, d);
  await page.login();
  page.openOrderSheet(tap({ tab: 'pending' }));
  page.selectPriceDrawerRow(tap({ line: 'line-a' }));
  page.editPriceDrawerPrice({ ...tap({ line: 'line-a' }), detail: { value: '8.15' } });
  const remove = () => page.deleteDraftLine(tap({ customer: d.customers[0].id, line: 'line-b' }));
  await remove();
  const deadline = page.undoUntil;
  page.onHide();
  await page.onShow();
  assert.equal(page.data.activePriceLineId, 'line-a');
  assert.equal(page.data.activePriceInput, '8.15');
  assert.equal(page.data.undoDeleteBar.lineId, 'line-b');
  assert.ok(page.undoUntil <= deadline + 1);
  await page.undoDeleteLine();
  assert.equal(current().customers[0].items.length, 3);
  await remove();
  page.onHide();
  page.undoUntil = Date.now() - 1;
  await page.onShow();
  assert.equal(page.deletedLine, null);
  assert.equal(page.data.undoDeleteBar, null);
});

test('price PUT and delayed or lost responses lock both previews until authoritative reconciliation', async t => {
  for (const failure of ['GET', 'PUT', 'before-write']) {
    const d = order(), line = d.customers[0].items[0];
    line.price = null;
    const { page, requests, setDraft, setTurns, event, handle, card } = setup(t, d);
    setTurns([{ id: 'chat', text: '预览', materialIds: [], revision: 1, status: 'completed',
      events: [event('preview', { preview: card }), event('end', { revision: 1, status: 'completed' })] }]);
    await page.login();
    assert.ok(page.data.turns[0].preview.active);
    page.openOrderSheet(tap({ tab: 'pending' }));
    page.selectPriceDrawerRow(tap({ line: line.id }));
    let pause, writes = 0, failed = false;
    handle(r => {
      if (r.method === 'PUT') {
        if (failure === 'before-write' && !failed) { failed = true; r.fail(); return true; }
        setDraft({ ...d, revision: ++writes + 1, customers: r.data.customers });
        if (failure === 'PUT') r.fail();
        else r.ok({});
      } else if (r.path === '/agent/conversation' && failure === 'GET' && !failed) {
        failed = true;
        pause = r.fail;
      } else return false;
      return true;
    });
    if (failure === 'PUT') page.applyDrawerSpokenPrices('row', line.id, '八块八');
    else page.editPriceDrawerPrice({ ...tap({ line: line.id }), detail: { value: '8.8' } });
    assert.equal(page.data.turns[0].preview, null);
    page.setData({ sheetPreview: { id: 'old' } });
    const saving = page.savePriceDrawer();
    await settle();
    if (failure === 'GET') {
      assert.equal(page.data.sheetPreview, null);
      await page.confirm(tap({ id: card.previewId }));
      pause();
    }
    await saving;
    assert.equal(page.data.refreshFailed, true);
    if (failure !== 'before-write') {
      page.closeOrderSheet();
      page.openOrderSheet(tap({ tab: 'pending' }));
    }
    await page.confirm(tap({ id: card.previewId }));
    await page.confirmSheetPreview();
    await page.savePriceDrawer();
    assert.equal(requests.filter(r => r.path === '/trips/confirm').length, 0);
    assert.equal(requests.filter(r => r.method === 'PUT').length, 1);
    await page.reloadMemory();
    if (failure === 'before-write') {
      await page.savePriceDrawer();
      const puts = requests.filter(r => r.method === 'PUT');
      assert.equal(puts.length, 2);
      assert.equal(puts[0].data.requestId, puts[1].data.requestId);
    }
    assert.equal(writes, 1);
    assert.equal(page.data.draftSummary.knownTotalCents, 1760);
    assert.equal(page.data.refreshFailed, false);
  }
});

test('price voice cannot confirm while recording and ignores delayed transcripts outside their original context', async t => {
  for (const interrupt of ['preview', 'close', 'all', 'hide', 'revision', 'party', 'trip', 'turn', 'none']) {
    const d = order(), line = d.customers[0].items[0];
    line.price = null;
    const { page, requests, setDraft, setTurns, event, handle, card } = setup(t, d);
    const turn = { id: 'chat', text: '预览', materialIds: [], revision: 1, status: 'completed',
      events: [event('preview', { preview: card }), event('end', { revision: 1, status: 'completed' })] };
    setTurns([turn]);
    await page.login();
    page.openOrderSheet(tap({ tab: 'pending' }));
    page.selectPriceDrawerRow(tap({ line: line.id }));
    let reply, start, stop;
    Object.assign(wx, {
      authorize: o => o.success(),
      getRecorderManager: () => ({
        onStart(f) { start = f; }, onStop(f) { stop = f; }, onError() {}, onInterruptionBegin() {},
        start() { start(); }, stop() { stop({ tempFilePath: 'voice.pcm', duration: 1000 }); },
      }),
      getFileSystemManager: () => ({ readFile: o => o.success({ data: new ArrayBuffer(32000) }) }),
      arrayBufferToBase64: b => Buffer.from(b).toString('base64'),
    });
    handle(r => {
      if (r.path !== '/agent/transcription') return false;
      reply = () => r.ok({ draftId: d.id, revision: 1, text: '水饺32.50元' });
      return true;
    });
    page.toggleBatchVoicePrice();
    assert.equal(page.data.drawerVoicePhase, '录音中');
    await page.confirm(tap({ id: card.previewId }));
    await page.previewInSheet();
    assert.equal(page.data.orderSheetStep, 'list');
    page.setData({ busy: true });
    page.toggleBatchVoicePrice();
    page.setData({ busy: false });
    await settle();
    assert.equal(page.data.drawerVoicePhase, '正在识别');
    await page.confirm(tap({ id: card.previewId }));
    if (interrupt === 'preview') page.setData({ orderSheetStep: 'preview', sheetPreview: { id: 'stale' } });
    if (interrupt === 'close') page.closeOrderSheet();
    if (interrupt === 'all') page.openOrderSheet(tap({ tab: 'all' }));
    if (interrupt === 'hide') page.onHide();
    if (['revision', 'party', 'trip', 'turn'].includes(interrupt)) {
      const next = structuredClone(d);
      if (interrupt === 'revision') next.revision++;
      if (interrupt === 'party') next.customers[0].partyId = 'different';
      if (interrupt === 'trip') next.id = 'other';
      if (interrupt === 'turn') setTurns([turn, { ...turn, id: 'new' }]);
      setDraft(next);
      await page.reload();
    }
    await page.confirmSheetPreview();
    reply();
    await settle();
    assert.equal(page.data.priceDrawerDirty, interrupt === 'none', interrupt);
    if (interrupt === 'none') {
      assert.equal(page.data.activePriceInput, '32.5');
      assert.equal(page.data.turns[0].preview, null);
      await page.confirm(tap({ id: card.previewId }));
    }
    assert.equal(page.data.drawerVoicePhase, '');
    assert.equal(requests.filter(r => r.path === '/trips/confirm' || r.method === 'PUT').length, 0);
  }
});

test('individual quote confirmation restores 2850 cents after catalog reassessment, with no batch replay', async t => {
  const d = order(), shop = d.customers[0];
  const { page, setDraft, handle, requests } = setup(t, d);
  const plain = { ...shop.items[0], unit: '', price: null, product: '虾丸' };
  const quoted = { ...plain, id: 'quote', product: '海螺', price: '28.50', priceSource: 'spoken' };
  shop.items = [plain, { ...plain, id: 'b', product: '蟹棒' }, quoted];
  let current = d;
  handle(r => {
    if (r.method === 'PUT') {
      const customers = structuredClone(r.data.customers);
      if (r.data.revision === 1) assert.deepEqual(customers[0].items[2], quoted);
      else Object.assign(customers[0].items[2], { price: '13.80', priceSource: 'catalog' });
      current = { ...current, revision: current.revision + 1, customers };
      setDraft(current);
      r.ok({ draft: current });
    } else if (r.path === '/agent/customer-price') {
      assert.equal(r.data.revision, 3);
      assert.equal(r.data.lineId, quoted.id);
      assert.equal(r.data.unitPriceCents, 2850);
      assert.ok(!r.data.rememberRegular);
      Object.assign(current.customers[0].items[2], { price: '28.50', priceSource: 'manual' });
      current.revision++;
      setDraft(current);
      r.ok({});
    } else return false;
    return true;
  });
  await page.login();
  page.openOrderSheet(tap({ tab: 'pending' }));
  assert.equal(page.data.flow.batch, 2);
  const first = tap({ key: page.data.flow.key, unit: '袋', batch: 1 });
  await page.batchSetMissingUnit(first);
  await page.batchSetMissingUnit(first);
  await page.batchSetMissingUnit(tap({ key: page.data.flow.key, unit: '袋', batch: 1 }));
  assert.equal(requests.filter(r => r.method === 'PUT').length, 1);
  assert.equal(page.data.flow.batch, 0);
  assert.equal(page.data.flow.quote, '28.50');
  await page.batchSetMissingUnit(tap({ key: page.data.flow.key, unit: '袋' }));
  assert.equal(previewTrip(current, true).totalCents, 5700);
  assert.equal(page.data.draftSummary.knownTotalCents, 5700);
});

function interruptedQuote(t, source, fault) {
  const draft = order(), ctx = setup(t, draft);
  const shop = draft.customers[0], line = shop.items[0];
  Object.assign(line, { product: '海螺', unit: '', price: '28.50', priceSource: source });
  shop.items.push({ ...line, id: 'other', product: '虾丸', price: null, priceSource: null, unit: '袋' });
  let puts = 0, prices = 0, issued = 0, preview;
  const failOnce = cause => {
    if (fault !== cause) return false;
    fault = '';
    return true;
  };
  ctx.handle(r => {
    if (r.method === 'PUT') {
      const saved = wx.getStorageSync('dispatch.agent.quote');
      assert.equal(saved.draftId, draft.id);
      assert.equal(saved.priceSource, source);
      assert.equal(saved.price, '28.50');
      assert.equal(saved.lineId, line.id);
      assert.equal(saved.targetUnit, '袋');
      assert.equal(r.data.revision, draft.revision);
      assert.equal(r.data.customers[0].items[0].unit, '袋');
      assert.deepEqual(r.data.customers[0].items[1], shop.items[1]);
      if (failOnce('putOffline')) { r.fail(); return true; }
      puts++;
      Object.assign(line, { unit: '袋', price: '13.80', priceSource: 'catalog' });
      draft.revision++;
      if (failOnce('putLost')) r.fail();
      else r.ok({ draft: structuredClone(draft) });
    } else if (r.path === '/agent/customer-price') {
      assert.equal(r.data.draftCustomerId, shop.id);
      assert.equal(r.data.lineId, line.id);
      assert.equal(r.data.revision, draft.revision);
      assert.equal(r.data.unitPriceCents, 2850);
      assert.ok(!r.data.rememberRegular);
      if (failOnce('priceOffline') || failOnce('retry')) r.fail();
      else if (failOnce('409')) {
        shop.items[1].quantity = '5';
        draft.revision++;
        r.ok({ error: 'draft_changed', message: '草稿已变化' }, 409);
      } else if (failOnce('500')) r.ok({ error: 'unavailable', message: '服务中断' }, 500);
      else {
        prices++;
        Object.assign(line, { price: '28.50', priceSource: 'manual' });
        draft.revision++;
        if (failOnce('priceLost')) r.fail();
        else r.ok({});
      }
    } else if (r.path === '/trips/preview') {
      preview = { ...previewTrip(draft, true), draftId: draft.id, revision: draft.revision, previewId: 'final', choices: [null] };
      r.ok({ preview });
    } else if (r.path === '/trips/confirm') {
      assert.equal(r.data.previewId, preview.previewId);
      issued = preview.totalCents;
      ctx.setConfirmed(true, preview.previewId);
      r.ok({ picking: [] });
    } else return false;
    return true;
  });
  return { ...ctx, draft, shop, line, result: () => ({ puts, prices, issued }) };
}

async function startQuote(ctx) {
  const { page } = ctx;
  await page.login();
  page.openOrderSheet(tap({ tab: 'pending' }));
  const original = tap({ key: page.data.flow.key, unit: '袋' });
  await page.batchSetMissingUnit(original);
  return original;
}

async function assertIssueBlocked(page, requests, id) {
  assert.equal(page.data.draftSummary.queue.primary.stage, 1);
  await page.previewShortcut();
  await page.previewInSheet();
  await page.confirm(tap({ id }));
  page.setData({ sheetPreview: { id }, orderSheetStep: 'preview' });
  await page.confirmSheetPreview();
  assert.ok(!requests.some(r => ['/agent/turns', '/trips/preview', '/trips/confirm'].includes(r.path)));
  page.backToSheetList();
}

for (const source of ['spoken', 'manual']) for (const fault of [
  'putOffline', 'putLost', 'priceOffline', '409', '500', 'priceLost', 'retry',
]) test('quoted unit reconciles ' + source + ' after ' + fault + ' before either confirmation', async t => {
  const ctx = interruptedQuote(t, source, fault);
  const { draft, requests, pageFor, event, setTurns, result } = ctx;
  let { page } = ctx;
  const original = await startQuote(ctx);
  assert.equal(page.data.flow.task.kind, 'quote');
  assert.match(page.data.flow.task.message, /恢复 ¥28.50\/袋/);
  if (!fault.startsWith('put')) assert.equal(wx.getStorageSync('dispatch.agent.quote').revision, 2);
  await assertIssueBlocked(page, requests, 'old');
  if (fault === 'retry') {
    const before = requests.length;
    await page.batchSetMissingUnit(original);
    assert.equal(requests[before].path, '/agent/conversation');
  } else {
    page.onHide();
    page = pageFor('agent');
    t.after(() => page.onHide());
    if (ctx.line.unit) {
      const preview = { ...previewTrip(draft, true), draftId: draft.id, revision: draft.revision, previewId: 'old', choices: [null] };
      setTurns([{ id: 'chat', revision: draft.revision, text: '帮我预览一下', status: 'completed', materialIds: [],
        events: [event('preview', { preview }), event('end', { revision: draft.revision, status: 'completed' })] }]);
    }
    await page.onShow();
    if (fault !== 'priceLost') {
      await page.reload();
      if (ctx.line.unit) assert.equal(page.data.turns[0].preview.active, false);
      page.openOrderSheet(tap({ tab: 'pending' }));
      await assertIssueBlocked(page, requests, 'old');
      assert.equal(page.data.flow.task.kind, 'quote');
      const before = requests.length;
      await page.batchSetMissingUnit(tap({ key: page.data.flow.key }));
      assert.equal(requests[before].path, '/agent/conversation');
    }
  }
  assert.ok(!wx.getStorageSync('dispatch.agent.quote'));
  assert.equal(page.data.draftSummary.queue.blockerCount, 0);
  assert.equal(page.data.draftSummary.knownTotalCents, 5700);
  if (fault === '409') assert.equal(ctx.shop.items[1].quantity, '5');
  if (!page.data.orderSheetOpen) page.openOrderSheet(tap({ tab: 'all' }));
  await page.previewInSheet();
  await page.confirmSheetPreview();
  assert.deepEqual(result(), { puts: 1, prices: 1, issued: 5700 });
  assert.equal(requests.filter(r => r.path === '/trips/confirm').length, 1);
  assert.equal(requests.filter(r => r.path.startsWith('/customers')).length, 0);
});

test('quote retry requires explicit review after reassignment, product changes or a new human price', async t => {
  const render = fs.existsSync(wcc) && compileAgentTemplate();
  for (const source of ['manual', 'spoken']) for (const change of [
    ({ shop }) => { shop.partyId = '北店'; }, ({ shop }) => { shop.customer = '北店'; },
    ({ line }) => { line.brand = '新品牌'; }, ({ line }) => { line.specification = '500g'; },
    ({ line }) => { line.product = '虾饼'; }, ({ line }) => { line.unit = '箱'; },
    ({ line }) => Object.assign(line, { price: '45.50', priceSource: 'manual' }),
    ({ line }) => Object.assign(line, { price: '45.50', priceSource: 'spoken' }),
    ({ shop }) => { shop.items.shift(); },
  ]) {
    const ctx = interruptedQuote(t, source, 'priceOffline'), { page, requests, draft } = ctx;
    await startQuote(ctx);
    if (render) assert.match(render(page.data).text, /恢复 ¥28.50\/袋/);
    change(ctx); draft.revision++;
    let confirm = false;
    wx.showModal = spec => spec.success({ confirm });
    const retry = () => page.batchSetMissingUnit(tap({ key: page.data.flow.key }));
    await retry();
    await page.reload();
    assert.equal(page.data.flow.task.kind, 'quote');
    if (render) assert.match(render(page.data).text, /重新核对报价/);
    await assertIssueBlocked(page, requests, 'old');
    confirm = true;
    await retry();
    assert.equal(page.quote, null);
    assert.equal(requests.filter(r => r.path === '/agent/customer-price').length, 1);
    assert.equal(ctx.result().prices, 0);
  }
});

test('quote fence cannot start without durable storage and never follows a confirmed or replaced trip', async t => {
  for (const state of ['storage', 'confirmed', 'replaced']) {
    const ctx = interruptedQuote(t, 'spoken', 'priceOffline');
    if (state === 'storage') wx.setStorageSync = () => { throw Error('storage full'); };
    await startQuote(ctx);
    if (state === 'storage') {
      assert.equal(ctx.requests.filter(r => r.method === 'PUT').length, 0);
      assert.equal(ctx.page.data.flow.task.kind, 'measure');
    } else {
      if (state === 'confirmed') ctx.setConfirmed(true, 'issued');
      else ctx.setDraft({ ...order(), id: 'next' });
      await ctx.page.reload();
      assert.equal(ctx.page.quote, null);
      assert.ok(!wx.getStorageSync('dispatch.agent.quote'));
    }
  }
});

test('a third-turn new line reopens the same customer question at all four entry points after review and restart', async t => {
  const draft = order(), { page, pageFor, requests, event, setTurns } = bookFixture(t, draft);
  const shop = draft.customers[0];
  shop.customer = '甲店';
  shop.items[0].product = '豆皮';
  const q = { text: '客户名称应为甲店还是甲店南店？', customer: '甲店', options: ['甲店', '甲店南店'] };
  const ask = () => event('questions', { questions: [{ ...q }] });
  const turn = (id, text, ...events) => ({ id, text, materialIds: [], status: 'completed', revision: draft.revision,
    events: [...events, event('end', { revision: draft.revision, status: 'completed' })] });
  const turns = [turn('first', '甲店豆皮2箱', ask()), turn('read', '查一下取货情况')];
  setTurns(turns);
  wx.showModal = spec => spec.success({ confirm: true });
  await page.login();
  page.openOrderSheet(tap({ tab: 'pending' }));
  const old = tap({ key: page.data.flow.key });
  page.reviewPending(old);
  assert.equal(page.data.draftSummary.queue.blockerCount, 0);
  page.onHide();
  draft.revision++;
  shop.items.push({ ...shop.items[0], id: 'shrimp', product: '虾丸', unit: '袋' });
  turns.push(turn('third', '甲店虾丸2袋，这次也可能是甲店南店。', event('change', { lines: ['新增虾丸'] }), ask()));
  const next = pageFor('agent');
  t.after(() => next.onHide());
  await next.onShow();
  await next.reload();
  assert.equal(next.data.pendingQuestions.length, 1);
  assert.equal(next.data.pendingQuestions[0].turnId, 'third');
  assert.equal(next.data.pendingQuestions[0].canAnswer, true);
  assert.equal(next.data.draftSummary.queue.blockers[0].turnId, 'third');
  await next.answer(tap({ turn: 'first', option: '甲店' }));
  next.reviewPending(old);
  next.openOrderSheet(tap({ action: 'openPending', tab: 'pending' }));
  await assertIssueBlocked(next, requests, 'old');
  const preview = { ...previewTrip(draft, true), draftId: draft.id, revision: draft.revision, previewId: 'chat', choices: [null] };
  turns.push(turn('preview', '帮我预览一下', event('preview', { preview })));
  await next.reload();
  next.openOrderSheet(tap({ tab: 'all' }));
  assert.equal(next.data.turns.at(-1).preview.active, false);
  await next.answer(tap({ turn: 'third', option: '甲店' }));
  await assertIssueBlocked(next, requests, 'chat');
  assert.equal(next.data.flow.task.turnId, 'third');
  next.reviewPending(tap({ key: next.data.flow.key }));
  await next.reload();
  assert.equal(next.data.draftSummary.queue.primary.stage, 3);
  await next.previewInSheet();
  await next.confirmSheetPreview();
  assert.equal(requests.filter(r => r.path === '/trips/confirm').length, 1);
});

test('empty state A: frameless upload, hidden empty top bar, image-left mic-right composer, and WCC render tree', { skip: !fs.existsSync(wcc) }, async t => {
  const wxml = fs.readFileSync(require.resolve('../code/dist/pages/agent/index.wxml'), 'utf8');
  const wxss = fs.readFileSync(require.resolve('../code/dist/pages/agent/index.wxss'), 'utf8');
  assert.ok(wxml.includes('<text class="welcome-title">直接传截图，剩下交给我</text>'));
  assert.equal(wxml.includes('嗨！老白'), false, '不保留按昵称拼接的问候前缀');
  assert.equal(wxml.includes('发微信订单截图、直接说话或打字，自动匹配货品库原价并整理出单。'), false, '删除标题下灰字说明');
  assert.equal(wxml.includes('直接说话报单'), false, '删除欢迎卡次按钮');
  assert.equal(wxml.includes('批量传订单截图'), false, '主按钮使用新文案');
  assert.ok(wxml.includes('上传截图（最多 9 张）'));
  for (const banned of ['sample-chips', 'sample-chip', 'samplePrompts', 'fillSamplePrompt', 'startVoiceFromWelcome',
    'toggleInputMode', 'voice-wrap', 'voice-pad', 'keyboard.svg']) {
    assert.equal(wxml.includes(banned), false, `欢迎页/输入栏旧结构应移除 ${banned}`);
  }
  for (const banned of ['.sample-chip', '.sample-chips', '.voice-wrap', '.voice-pad', '.voice-icon', '.welcome-head']) {
    assert.equal(wxss.includes(banned), false, `旧欢迎页/语音样式应移除 ${banned}`);
  }
  assert.ok(wxml.includes('wx:if="{{confirmed && deliverySummary}}"'));
  assert.ok(wxml.includes('wx:if="{{memoryFailed}}"'));
  assert.ok(wxml.includes('aria-label="上传订单图片"') && wxml.includes('aria-label="语音输入"') && wxml.includes('aria-label="发送"'));
  assert.ok(wxml.includes('aria-label="停止录音"') && wxml.includes('bindtap="stopRecording"'));
  assert.ok(wxss.includes('.welcome-card') && wxss.includes('.welcome-title') && wxss.includes('font-size:42rpx'));
  const stage = wxssRule(wxss, '.welcome-stage');
  assert.ok(stage.includes('height:calc(100% - var(--chat-tail))'), '空态扣除滚动锚点高度，避免出现多余滚动条');
  assert.match(stage, /min-height:\s*330rpx/, '保留徽标、标题、间距和按钮的完整高度');
  assert.match(wxssRule(wxss, '.welcome-stage::before'), /flex:\s*1.25 1 /, '键盘压缩视口时上方留白先收缩');
  assert.match(stage, /align-items:\s*center/);
  assert.doesNotMatch(stage, /background|box-shadow|border|100vh/);
  assert.match(wxssRule(wxss, '.welcome-stage .welcome-title'), /font-size:\s*38rpx.*white-space:\s*nowrap/);
  assert.match(wxssRule(wxss, '.welcome-stage .welcome-upload'), /width:\s*420rpx.*height:\s*92rpx.*border-radius:\s*999rpx/);
  assert.ok(wxss.includes('.send-button.voice') && wxss.includes('.send-button.ready') && wxss.includes('.send-button.recording'));

  const render = compileAgentTemplate();
  const blank = emptyTrip(() => 'empty-v4');
  const { page, setDraft } = setup(t, order());
  setDraft(blank);
  await page.login();
  assert.equal(page.data.draftSummary.hasLines, false);
  assert.equal(page.data.turns.length, 0);
  let tree = render(page.data);
  assert.match(tree.text, /直接传截图，剩下交给我/);
  assert.match(tree.text, /上传截图（最多 9 张）/);
  const stageCount = t => t.attr('class', 'welcome-stage').length;
  const upload = t => t.attr('class', 'btn-primary welcome-upload')[0];
  assert.equal(stageCount(tree), 1);
  assert.equal(tree.attr('class', 'welcome-mark').length, 1);
  assert.equal(tree.nodes.some(n => n.attr?.class?.split(' ').includes('welcome-card')), false);
  assert.equal(upload(tree).attr.bindtap, 'openImageMenu');
  assert.equal(upload(tree).attr.disabled, false);
  for (const guard of [{ busy: true }, { polling: true }, { refreshFailed: true }, { draftsAvailable: false }]) {
    assert.equal(upload(render({ ...page.data, ...guard })).attr.disabled, true);
  }
  for (const outside of [{ turns: [{ id: 'query', text: '查询' }] }, { confirmed: true },
    { receipt: 'issued' }, { uploadQueue: [{ id: 'upload' }] }, { draftSummary: { hasTodo: true } }]) {
    assert.equal(stageCount(render({ ...page.data, ...outside })), 0, JSON.stringify(outside));
  }
  assert.equal(tree.text.includes('本趟还没记货'), false, '正常空状态完全不渲染顶栏');
  assert.equal(tree.text.includes('订单本 ›'), false, '正常空状态不渲染订单本入口');
  assert.equal(tree.text.includes('直接说话报单'), false);
  assert.equal(tree.text.includes('发微信订单截图'), false);
  assert.equal(tree.text.includes('把缺单位的全按袋'), false);
  assert.equal(tree.nodes.filter(n => n.attr?.class === 'dock-btn').length, 1, '输入栏左侧只留图片按钮');
  assert.ok(tree.srcs().includes('/pages/agent/icons/image.svg'));
  assert.equal(tree.srcs().includes('/pages/agent/icons/keyboard.svg'), false);
  const emptyDock = tree.attr('ariaLabel', '语音输入');
  assert.equal(emptyDock.length, 1, '无字时右侧圆形按钮为话筒');
  assert.equal(emptyDock[0].attr.bindtap, 'voiceTap');
  assert.equal(tree.srcs().includes('/pages/agent/icons/send.svg'), false);

  page.setData({ text: '老王家两箱水饺' });
  tree = render(page.data);
  assert.equal(stageCount(tree), 1);
  assert.equal(tree.attr('ariaLabel', '语音输入').length, 0);
  const sendDock = tree.attr('ariaLabel', '发送');
  assert.equal(sendDock.length, 1, '有字时右侧圆形按钮切为发送');
  assert.equal(sendDock[0].attr.bindtap, 'send');
  assert.ok(tree.srcs().includes('/pages/agent/icons/send.svg'));

  page.setData({ text: '', attachments: [{ id: 'pending-image', name: '订单截图' }] });
  tree = render(page.data);
  assert.equal(stageCount(tree), 0);
  assert.ok(tree.srcs().includes('/pages/agent/icons/send.svg'), '有待发图时同样显示发送箭头');
  page.setData({ attachments: [], voicePhase: '录音中', busy: true });
  tree = render(page.data);
  const stopDock = tree.attr('ariaLabel', '停止录音');
  assert.equal(stopDock.length, 1, '录音中右侧按钮给出停止反馈');
  assert.equal(stopDock[0].attr.bindtap, 'stopRecording');
  assert.equal(stopDock[0].attr.disabled, undefined, '录音中 busy 不得禁用停止按钮');
  assert.ok(tree.srcs().includes('/pages/agent/icons/stop.svg'));
  page.setData({ voicePhase: '正在转写', busy: true });
  tree = render(page.data);
  const transcribingDock = tree.attr('ariaLabel', '正在转写');
  assert.equal(transcribingDock.length, 1, '识别中右侧按钮保持清晰状态反馈');
  assert.equal(transcribingDock[0].attr.bindtap, 'voiceTap');
  assert.equal(transcribingDock[0].attr.disabled, undefined);
  assert.match(tree.text, /正在转写/);

  const withLines = order();
  const live = setup(t, withLines);
  await live.page.login();
  tree = render(live.page.data);
  assert.doesNotMatch(tree.text, /1 家 · 1 样/);
  assert.equal(stageCount(tree), 0);
  assert.match(tree.text, /预览出单/);
  assert.match(tree.text, /订单本 ›/);
  assert.equal(tree.nodes.filter(n => n.attr?.class === 'dock-btn').length, 1);
  assert.ok(tree.srcs().includes('/pages/agent/icons/mic.svg'));

  const failed = setup(t, order());
  failed.setDraft(emptyTrip(() => 'empty-v4-error'));
  failed.handle(request => {
    if (request.path === '/agent/memory') { request.fail(); return true; }
    return false;
  });
  await failed.page.login();
  assert.equal(failed.page.data.memoryFailed, true);
  tree = render(failed.page.data);
  assert.match(tree.text, /客户和价格没加载出来/);
  assert.equal(tree.count('reloadMemory'), 1);
  assert.equal(tree.count('openOrderSheet'), 0);
});

test('历史保留已读记录，按失败的分页或对话原位重试，区分真实零元与待补价', async t => {
  const draft = order();
  draft.customers[0].items[0].price = null;
  const summary = previewTrip(draft, true);
  const row = { id: 'trip-a', issuedAt: '2026-12-31T00:00:00Z', customers: 1, lines: 1,
    totalCents: 0, pendingPrices: 1, delivered: 0, current: false };
  const { page, pageFor, handle, titles } = setup(t, draft);
  const more = [];
  let turns = 0;
  handle(request => {
    if (request.path === '/trips') {
      const before = request.query.get('before');
      if (!before) request.ok({ trips: [row], nextBefore: 'cursor' });
      else if (more.push(before) === 1) request.fail();
      else request.ok({ trips: [{ ...row, id: 'trip-b', pendingPrices: 0 },
        { ...row, id: 'trip-c', lines: 2 }], nextBefore: null });
      return true;
    }
    if (request.path === '/trips/trip-a') {
      request.ok({ trip: { id: row.id, versions: [{ ...summary, version: 1, savedAt: row.issuedAt }],
        statuses: statusesFor(summary.customers, 'pending') }, picking: pickingList(summary.customers) });
      return true;
    }
    if (request.path === '/trips/trip-a/turns') {
      if (++turns === 1) request.fail();
      else request.ok({ turns: [[0, ['水饺']], [125, ['水饺']], [0, []],
        [0, ['水饺'], [{ receivedQuantity: 0 }]]].map(([totalCents, pendingPriceNames, edits = []], i) => ({
        id: 't' + i, text: '本趟订单', materialIds: [], events: [
          { kind: 'preview', payload: { preview: summary } },
          { kind: 'delivery_proposal', payload: { customer: '老王', edits, totalCents, pendingPriceNames } },
        ],
      })) });
      return true;
    }
    return false;
  });
  await page.login();
  const history = pageFor('history');
  await history.onShow();
  await history.loadMore();
  assert.ok(history.data.error);
  assert.deepEqual(history.data.trips.map(trip => trip.total), ['待补价']);
  await history.retryHistory();
  assert.deepEqual(more, ['cursor', 'cursor']);
  assert.equal(history.data.error, '');
  assert.deepEqual(history.data.trips.map(trip => trip.amountDisplay), ['待补价', '¥0.00', '¥0.00']);
  assert.equal(history.data.trips[1].pendingNote, '');
  assert.equal(history.data.trips[2].allPending, false);
  assert.equal(history.data.trips[2].pendingNote, '另有 1 样待补价');
  assert.match(history.data.trips[2].total, /已算金额 ¥0\.00.*1 项待补价/);
  await history.openTrip(tap({ id: row.id }));
  history.openHistoryShop(tap({ sheetId: draft.customers[0].id }));
  history.switchHistoryTab(tap({ tab: 'picking' }));
  assert.equal(titles.at(-1), '趟次档案');
  history.switchHistoryTab(tap({ tab: 'delivery' }));
  assert.equal(titles.at(-1), '门店送货单');
  await history.switchHistoryTab(tap({ tab: 'turns' }));
  assert.ok(history.data.error);
  assert.equal(history.data.formal.id, row.id);
  await history.retryHistory();
  assert.equal(turns, 2);
  const [pending, partial, zero, mixedZero] = history.data.tripTurns;
  assert.equal(pending.previewLabel, '送货单预览 · 待补价');
  assert.equal(pending.deliverySummary.totalLabel, '1 项待补价');
  assert.match(partial.deliverySummary.totalLabel, /已算金额 ¥1.25.*1 项待补价/);
  assert.equal(zero.deliverySummary.totalLabel, '¥0.00');
  assert.match(mixedZero.deliverySummary.totalLabel, /已算金额 ¥0\.00.*1 项待补价/);
  await history.retryHistory();
  assert.equal(turns, 2, '恢复后不得重复读取');
});

test('四页受限卡共用危险色和标题，送货提示、历史占位与助手填价预览遵循 DESIGN.md', () => {
  const read = file => fs.readFileSync(require.resolve('../code/dist/' + file), 'utf8');
  const common = read('app.wxss');
  assert.match(wxssRule(common, '.gate-badge'), /background: var\(--danger-weak\); color: var\(--danger\)/);
  assert.match(wxssRule(common, '.gate-title'), /font-size: 38rpx/);
  for (const name of ['agent', 'profile', 'customers', 'catalog']) {
    const wxml = read('pages/' + name + '/index.wxml');
    assert.match(wxml, /authGate === 'disabled'[^>]*class="card gate-card gate-card-disabled"/);
    const gate = wxml.slice(wxml.indexOf('gate-card-disabled')).split('</button>')[0];
    assert.match(gate, /<button class="btn-primary"/);
    assert.match(gate, /gate-badge">账号受限[\s\S]*gate-title">当前账号已暂停使用/);
    assert.match(gate, ['agent', 'profile'].includes(name) ? /重新登录/ : /bindtap="goAssistant"/);
    assert.doesNotMatch(read('pages/' + name + '/index.wxss'), /\.gate-(badge|title)\s*\{/);
  }
  const history = read('pages/history/index.wxml');
  assert.doesNotMatch(history, /稍等一下|马上就好/);
  assert.match(history, /busy && !trips.length[^>]+skeleton-card[\s\S]*wx:elif="\{\{!trips.length && !error\}\}"/);
  assert.match(history, /bindtap="retryHistory"/);
  assert.match(wxssRule(common, '.shop-hint'), /font-size: 26rpx/);
  assert.match(wxssRule(read('pages/trip-delivery/index.wxss'), '.sheet-line-action'), /font-size: 26rpx/);
  const agent = read('pages/agent/index.wxss');
  assert.match(wxssRule(agent, '.quick-price-bar .focus-head'), /align-items:center/);
  assert.doesNotMatch(wxssRule(agent, '.sheet-shop-due-label'), /display:\s*none/);
  assert.match(wxssRule(agent, '.sheet-shop-amount'), /flex-wrap:wrap/);
  assert.match(wxssRule(agent, '.sheet-shop-head .sheet-shop-name'), /overflow-wrap:\s*anywhere/);
});

test('客户列表首次读取详情失败后保留列表、显示错误，重试同一家且成功后清除失败目标', async t => {
  const { pageFor, handle } = setup(t, order());
  agentSession.token = token;
  const customers = [{ id: 'first', name: '王记' }, { id: 'second', name: '李记' }];
  const paths = [];
  handle(req => {
    paths.push(req.path);
    if (req.path === '/customers') req.ok({ customers });
    else if (req.path === '/customers/second' && paths.filter(path => path === '/customers/second').length === 1) req.fail();
    else if (req.path === '/customers/second') req.ok({ customer: customers[1] });
    else return false;
    return true;
  });
  const page = pageFor('customers');
  await page.onShow();
  await page.openCustomer(tap({ id: 'second' }));
  assert.equal(page.data.selectedCustomer, null);
  assert.equal(page.data.failedDetailId, 'second');
  assert.ok(page.data.detailError);
  assert.equal(page.data.filteredCustomers.length, 2);
  const render = fs.existsSync(wcc) && compilePageTemplate('customers');
  if (render) {
    const tree = render(page.data);
    assert.ok(tree.text.includes(page.data.detailError));
    assert.equal(tree.count('retryDetail'), 1);
    assert.equal(tree.count('openCustomer'), 2);
  }
  const retry = page.retryDetail();
  await page.retryDetail();
  await retry;
  assert.equal(page.data.selectedCustomer.id, 'second');
  assert.equal(page.data.failedDetailId, '');
  assert.equal(page.data.detailError, '');
  page.backToList();
  await page.retryDetail();
  if (render) assert.equal(render(page.data).count('retryDetail'), 0);
  assert.deepEqual(paths, ['/customers', '/customer-aliases', '/customers/second', '/customers/second']);
});

test('熟客价列表、改价框和原样保存回读在安全整数范围逐分一致', async t => {
  const { pageFor, handle } = setup(t, order());
  agentSession.token = token;
  const customer = { id: 'c1', name: '王记' };
  const posts = [];
  let stored;
  handle(req => {
    if (req.path === '/customers') req.ok({ customers: [customer] });
    else if (req.path === '/customers/c1') req.ok({ customer, regularPrices: [
      { id: 'p1', product: '鱼丸', brand: '', specification: '', unit: '袋', priceCents: stored, catalogPriceCents: null },
    ] });
    else if (req.method === 'POST' && req.path === '/customers/c1/prices') {
      stored = req.data.unitPriceCents;
      posts.push(stored);
      req.ok({});
    } else return false;
    return true;
  });
  const page = pageFor('customers');
  const cases = [[29, '0.29'], [1234, '12.34'], [9007199254740990, '90071992547409.90'],
    [9007199254740985, '90071992547409.85'], [Number.MAX_SAFE_INTEGER, '90071992547409.91']];
  await page.onShow();
  for (const [cents, expected] of cases) {
    stored = cents;
    await page.openCustomer(tap({ id: 'c1' }));
    const [row] = page.data.detailPrices;
    assert.equal(row.priceText, '¥' + expected);
    page.openEditPrice(tap({ id: row.id }));
    assert.equal(page.data.priceValue, expected);
    await page.savePrice();
    assert.equal(page.data.priceModalOpen, false);
    assert.equal(page.data.detailPrices[0].priceCents, cents);
    assert.equal(page.data.detailPrices[0].priceValue, expected);
    page.backToList();
  }
  assert.deepEqual(posts, cases.map(([cents]) => cents));
});

test('WCC 审核入库的参考价按钮绑定原始单位，换单位或缺少单位时不渲染', { skip: !fs.existsSync(wcc) }, t => {
  const { pageFor } = setup(t, order());
  const { toggleCatalogInboxItem } = require('../code/dist/services/catalog-inbox');
  const render = compilePageTemplate('catalog');
  const page = pageFor('catalog');
  page.setData({ signedIn: true });
  for (const [kind, unit] of [['manual_price', '袋'], ['customer_price', '袋'], ['manual_price', '']]) {
    const { entry } = toggleCatalogInboxItem({ product: kind, unit, priceText: '6.50', kind });
    page.refreshInbox();
    page.reviewInboxItem(tap({ key: entry.key }));
    const tree = render(page.data);
    if (!unit) {
      assert.equal(tree.count('applyInboxRefPrice'), 0);
      assert.match(tree.text, /原单未标计价单位/);
      continue;
    }
    assert.match(tree.text, /(?:填入|参考) ¥6\.50 \/ 袋/);
    const [button] = tree.attr('bindtap', 'applyInboxRefPrice');
    const event = tap({ price: button.attr['data-price'], version: button.attr['data-version'] });
    page.applyInboxRefPrice(event);
    assert.equal(page.data.form.price, '6.50');
    page.onFormInput({ ...tap({ field: 'specification' }), detail: { value: '1kg' } });
    assert.equal(render(page.data).count('applyInboxRefPrice'), 1);
    page.pickFormValue(tap({ field: 'unit', value: '箱' }));
    const mismatch = render(page.data);
    assert.equal(mismatch.count('applyInboxRefPrice'), 0);
    assert.match(mismatch.text, /原单按「袋」计价，当前单位不一致/);
    page.applyInboxRefPrice(event);
    assert.equal(page.data.form.price, '');
    page.clearFormField(tap({ field: 'unit' }));
    assert.equal(render(page.data).count('applyInboxRefPrice'), 0);
    page.pickFormValue(tap({ field: 'unit', value: '袋' }));
    assert.equal(render(page.data).count('applyInboxRefPrice'), 1);
    page.applyInboxRefPrice(event);
    assert.equal(page.data.form.price, '');
    page.closeModal();
  }
});

test('WCC 手动表单动态输入类型、等宽数字和清空控件仅按配送 MVP 模板渲染', { skip: !fs.existsSync(wcc) }, t => {
  const draft = order();
  const { pageFor } = setup(t, draft);
  const page = pageFor('workspace');
  page.setData({ signedIn: true });
  page.showDraft(draft);
  const render = compilePageTemplate('workspace');
  const mvp = render(page.data);
  const fields = mvp.attr('bindinput', 'editItem').map(node => node.attr);
  assert.deepEqual(Object.fromEntries(fields.map(field => [field['data-field'], field.type])), {
    product: 'text', brand: 'text', specification: 'text', unit: 'text', quantity: 'number', price: 'digit',
  });
  for (const field of fields) {
    assert.equal(field['data-id'], draft.customers[0].items[0].id);
    assert.equal(Number(field.cursorSpacing), 120);
    if (field.type !== 'text') assert.match(field.class, /\bnum\b/);
  }
  const clears = mvp.attr('catchtap', 'clearManualField').map(node => node.attr);
  assert.equal(clears.find(a => a['data-field'] === 'price').class, 'input-clear-pill');
  assert.equal(clears.find(a => a['data-field'] === 'quantity').class, 'input-clear-btn');
  assert.equal(mvp.attr('size', 'mini').length, 0);
  const s5 = render({ ...page.data, deliveryMvp: false });
  assert.equal(s5.attr('bindinput', 'editItem').length, 6);
  assert.equal(s5.count('selectSection'), 4);
  assert.equal(s5.count('clearManualField'), 0);
});

test('截图气泡冷缓存九图乱序回包按上传顺序预览，首图失败可逐张重试，不混入别轮和待发区', async t => {
  const { page, setTurns, event } = setup(t, order());
  const ids = Array.from({ length: 9 }, (_, i) => 'cold-' + i);
  const turn = { id: 'nine', materialIds: ids, text: '图文混合', status: 'completed', revision: 0,
    events: [event('step', { id: 'image-1', state: 'failed' }), event('end', { revision: 1 })] };
  setTurns([turn, { ...turn, id: 'other', materialIds: ['foreign'], events: [] }]);
  const downloads = [], previews = [];
  wx.downloadFile = req => downloads.push({ ...req, id: req.url.split('/').at(-2) });
  wx.previewImage = spec => previews.push(spec);
  await page.login();
  page.setData({ attachments: [{ id: 'staged', thumbPath: '/staged' }], materialThumbs: { foreign: '/other' } });
  const open = id => page.previewTurnPictures(tap({ turn: 'nine', id }));
  const done = req => req.success({ statusCode: 200, tempFilePath: '/' + req.id });
  const first = open();
  const again = open();
  assert.deepEqual(downloads.map(d => d.id), ids, '同轮连点只发一组下载');
  for (const req of [...downloads].reverse()) {
    if (req.id === ids[0] || req.id === ids[6]) req.fail();
    else done(req);
  }
  await Promise.all([first, again]);
  const expected = ids.map(id => '/' + id);
  assert.deepEqual(previews, [{ current: expected[1], urls: expected.filter((_, i) => i !== 0 && i !== 6) }]);
  assert.deepEqual(page.data.missingPictures.nine.map(x => x.number), [1, 7]);
  if (fs.existsSync(wcc)) {
    const tree = compileAgentTemplate()(page.data);
    assert.match(tree.text, /第 1 张原图加载失败.*第 7 张原图加载失败/);
    assert.equal(tree.count('previewTurnPictures'), 4, '两个气泡、两个单张重试');
    assert.equal(tree.count('copyTurnText'), 2);
    assert.equal(tree.count('resendMissing'), 1);
  }
  await open('foreign');
  assert.equal(downloads.length, 9);
  for (const i of [6, 0]) {
    const retry = open(ids[i]);
    assert.equal(downloads.at(-1).id, ids[i]);
    done(downloads.at(-1));
    await retry;
    assert.equal(previews.at(-1).current, expected[i]);
  }
  await open();
  assert.deepEqual(previews.at(-1), { current: expected[0], urls: expected });
  assert.equal(downloads.length, 11);
  assert.deepEqual(page.data.missingPictures.nine, []);
  assert.equal(page.data.draftSummary.queue.failedImageCount, 1, '下载恢复不能消除识别漏图');
  assert.equal(page.data.draftSummary.queue.blockers[0].materialId, ids[1]);
  assert.equal(page.data.attachments[0].id, 'staged');
});

test('原图全部失败保留每张重试，换趟、清空、离开、退出和换账号均拦截迟到预览', async t => {
  for (const action of ['trip', 'clear', 'hide', 'logout', 'account']) {
    const { page, event, handle, setDraft, setTurns } = setup(t, order());
    const id = 'late-' + action;
    const next = emptyTrip(() => 'next-' + action);
    setTurns([{ id: 'turn', text: '', materialIds: [id], status: 'completed', revision: 0,
      events: [event('end', { revision: 1 })] }]);
    const downloads = [], previews = [];
    wx.downloadFile = req => downloads.push(req);
    wx.previewImage = spec => previews.push(spec);
    await page.login();
    const open = () => page.previewTurnPictures(tap({ turn: 'turn' }));
    const failed = open();
    downloads[0].fail();
    await failed;
    assert.deepEqual(previews, []);
    assert.deepEqual(page.data.missingPictures.turn, [{ id, number: 1 }]);
    const retry = open();
    assert.equal(downloads.length, 2);
    if (action === 'trip') {
      setDraft(next);
      setTurns([]);
      await page.reload();
    } else if (action === 'clear') {
      handle(req => {
        if (!req.path.endsWith('/clear')) return false;
        setDraft(next);
        setTurns([]);
        req.ok({ draft: next });
        return true;
      });
      await page.clearCurrentTrip();
    } else if (action === 'hide') page.onHide();
    else if (action === 'logout') await page.logout();
    else agentSession.token = 'b'.repeat(43);
    downloads[1].success({ statusCode: 200, tempFilePath: '/late' });
    await retry;
    assert.equal(previews.length, 0, action);
    if (action !== 'hide') assert.equal(page.data.materialThumbs[id], undefined, action);
    page.onHide();
  }
});

// 复现运行时的终态事件顺序，编辑出错后仍会结束所有未执行的计划步骤。
function failedEditTurn(event, materialIds, text) {
  const images = materialIds.map((_, i) => 'image-' + i);
  const steps = ['intent', 'read', ...images, ...(images.length ? ['merge'] : []), 'edit', 'check', 'summary'];
  const step = (id, state) => event('step', { id, state });
  const events = [event('plan', { steps: steps.map(id => ({ id, text: id })) }),
    step('intent', 'running'), step('intent', 'done'), step('read', 'running'), step('read', 'done')];
  if (images.length) {
    events.push(...images.map(id => step(id, 'running')), step('image-0', 'done'));
    if (images.length === 2) events.push(step('image-1', 'failed'));
    events.push(step('merge', 'running'), event('change', { lines: ['已保存水饺'] }),
      step('merge', images.length === 2 ? 'needs_input' : 'done'));
  }
  events.push(step('edit', 'running'), step('edit', 'failed'), step('check', 'skipped'), step('summary', 'skipped'),
    event('end', { status: 'failed', revision: images.length ? 1 : 0, text: '文字整理失败。' }));
  return { id: 'failed-edit', status: 'failed', text, materialIds, revision: 0, events };
}

test('R2 真实编辑失败终态含跳过检查和汇报，合图、带漏图、纯文字均只回填文字且不发送', async t => {
  const render = fs.existsSync(wcc) && compileAgentTemplate();
  for (const ids of [['ok'], ['ok', 'miss'], []]) {
    const { page, setDraft, setTurns, event, requests } = setup(t, order());
    if (!ids.length) setDraft(emptyTrip(() => 'empty'));
    const turn = failedEditTurn(event, ids, '另加豆花两盒');
    setTurns([turn]);
    await page.login();
    assert.equal(page.data.turns[0].canRetry, true);
    assert.equal(page.data.turns[0].textOnly, !!ids.length);
    if (render) {
      const tree = render(page.data);
      assert.equal(tree.count('retry'), 1);
      assert.match(tree.text, ids.length ? /把未处理的文字放回输入框/ : /把原消息放回输入框/);
      assert.equal(tree.count('resendMissing'), Number(ids.length === 2));
    }
    page.retry(tap({ id: turn.id }));
    assert.equal(page.data.text, turn.text);
    assert.deepEqual(page.data.attachments, []);
    assert.equal(requests.some(r => r.path === '/agent/turns'), false);
    if (ids.length === 2) {
      assert.equal(page.data.draftSummary.queue.failedImageCount, 1);
      if (render) assert.equal(render(page.data).count('resendMissing'), 1);
    }
  }
});

test('战报只重发仍被阻断的一张图，保留待发消息，混合失败只放回未处理文字', async t => {
  const { page, setTurns, event, handle, requests } = setup(t, order());
  const turn = failedEditTurn(event, ['ok', 'miss'], '再加虾丸');
  setTurns([turn]);
  handle(req => {
    if (req.path !== '/agent/turns') return false;
    req.ok({ turnId: 'resent' }, 202);
    return true;
  });
  await page.login();
  page.retry(tap({ id: turn.id }));
  assert.equal(page.data.text, turn.text);
  assert.deepEqual(page.data.attachments, []);
  page.setData({ attachments: [{ id: 'local', name: '待发送' }] });
  page.voiceMeta = { rawText: turn.text, corrections: [] };
  const key = page.data.draftSummary.missingOrders[0].key;
  await page.resendMissing(tap({ key: key + 'stale' }));
  assert.equal(requests.some(r => r.path === '/agent/turns'), false);
  const sending = page.resendMissing(tap({ key }));
  await page.resendMissing(tap({ key }));
  await sending;
  const sent = requests.filter(r => r.path === '/agent/turns');
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].data.materialIds, ['miss']);
  assert.equal(sent[0].data.text, '');
  assert.equal(sent[0].data.voiceMeta, undefined);
  assert.equal(page.data.text, turn.text);
  assert.equal(page.data.attachments[0].id, 'local');
  assert.equal(page.data.draftSummary.queue.failedImageCount, 1);
});

function assertReportSteps(tree, stage, deferredPrice = false) {
  const rows = tree.nodes.filter(node => node.attr?.class?.startsWith('report-step '));
  assert.equal(rows.length, 3);
  const names = ['核对明细', '填单价', '确认出单'];
  for (const [index, row] of rows.entries()) {
    const n = index + 1;
    assert.ok([row, ...row.children].every(node => !node.attr.bindtap && !node.attr.catchtap));
    if (deferredPrice && n === 2) {
      assert.equal(row.attr.class, 'report-step deferred');
      assert.deepEqual(Array.from(row.children, child => child.children.join('')), ['2', '填单价', '待补价']);
      continue;
    }
    const state = n < stage ? 'done' : n === stage ? 'current' : 'queued';
    assert.equal(row.attr.class, 'report-step ' + state);
    assert.deepEqual(Array.from(row.children, child => child.children.join('')),
      [n < stage ? '✓' : String(n), names[index], n < stage ? '已完成' : n === stage ? '待进行' : '排队中']);
  }
}

for (const [scenario, prices, total] of [
  ['全缺价', [null, null], '待填价'],
  ['部分缺价', ['82', null], '已算金额 ¥164.00 · 含 1 项待补价'],
  ['齐价', ['82'], '整趟订单金额 ¥164.00'],
]) {
  test('WCC ' + scenario + '聊天预览只高亮确认出单，继续修改和版本失效后恢复草稿步骤', { skip: !fs.existsSync(wcc) }, async t => {
    const draft = order(), shop = draft.customers[0];
    shop.items = prices.map((price, i) => ({ ...shop.items[0], id: 'line-' + i, product: i ? '虾丸' : '水饺', price }));
    const { page, event, handle, requests, setTurns, setDraft, card } = setup(t, draft);
    const render = compileAgentTemplate();
    const missingCount = prices.filter(price => price === null).length;
    const turn = { id: 'chat-preview', text: '生成送货单', materialIds: [], revision: draft.revision, status: 'completed',
      events: [event('preview', { preview: card }), event('step', { id: 'confirm', state: 'needs_input' }),
        event('end', { status: 'completed', revision: draft.revision })] };
    handle(req => {
      if (req.path === '/agent/turns') {
        assert.equal(req.data.text, turn.text);
        req.ok({ turnId: turn.id }, 202);
      } else if (req.path === '/agent/turns/chat-preview/events') {
        setTurns([turn]);
        req.ok({ status: turn.status, events: turn.events });
      } else if (req.path === '/agent/card-actions' && req.data.action === 'edit') {
        assert.equal(req.data.turnId, turn.id);
        setTurns([{ ...turn, events: [...turn.events, event('step', { id: 'confirm', state: 'skipped' })] }]);
        req.ok({ recorded: true });
      } else return false;
      return true;
    });
    const checkDraft = () => {
      const tree = render(page.data);
      assert.equal(page.data.activePreview, false);
      assertReportSteps(tree, missingCount ? 2 : 3);
      assert.equal(tree.count('confirm'), 0);
      assert.deepEqual(tree.attr('data-action').map(n => n.attr['data-action']), [missingCount ? 'openPrices' : 'previewInSheet']);
    };
    await page.onShow();
    await page.login();
    checkDraft();
    page.editText({ detail: { value: turn.text } });
    await page.send();
    page.stopPolling();
    await page.poll();
    assert.equal(page.blockPreview(), false);
    assert.equal(page.data.activePreview, true);
    assert.equal(page.data.draftSummary.queue.priceCount, missingCount);
    assert.equal(page.data.turns.at(-1).preview.totalLabel, total);
    const active = render(page.data);
    assertReportSteps(active, 3, missingCount > 0);
    assert.equal(active.count('confirm'), 1);
    assert.equal(active.attr('bindtap', 'confirm')[0].attr.disabled, false);
    assert.equal(active.attr('data-action').length, 0);
    const edit = active.attr('bindtap', 'continueEditing')[0];
    await page.continueEditing(tap({ turn: edit.attr['data-turn'] }));
    checkDraft();
    setTurns([turn]);
    await page.reload();
    assert.equal(page.data.activePreview, true);
    setDraft({ ...draft, revision: draft.revision + 1 });
    await page.reload();
    checkDraft();
    await page.confirm(tap({ id: card.previewId }));
    assert.equal(requests.some(req => req.path === '/trips/confirm'), false);
  });
}

test('WCC 战报三步只显示短名称和状态，纯回执、无回合、齐价、预览和失败仍能进入订单本', { skip: !fs.existsSync(wcc) }, async t => {
  const render = compileAgentTemplate();
  const draft = order();
  const { page, event, setTurns, card } = setup(t, draft);
  const receipt = { customerCount: 1, sourceHeader: '图 1 张', failedImageCount: 0,
    items: [{ customerId: draft.customers[0].id, customer: '老王', added: 1 }] };
  const turn = { id: 'receipt-only', text: '', materialIds: ['m1'], status: 'completed', revision: 0,
    events: [event('end', { status: 'completed', revision: 1, roundReceipt: receipt })] };
  const preview = { ...turn, id: 'preview', materialIds: [], text: '生成送货单',
    events: [event('preview', { preview: card }), event('end', { revision: 1 })] };
  const failed = { ...turn, id: 'error', materialIds: [], text: '加一份', revision: 1, status: 'failed',
    events: [event('end', { status: 'failed', errorCode: 'agent_model_unavailable', revision: 1 })] };
  await page.login();
  for (const turns of [[], [turn], [turn, preview], [turn, failed], [failed]]) {
    setTurns(turns);
    await page.reload();
    const tree = render(page.data);
    assert.equal(tree.attr('class', 'trip-pill-wrap').length, 0);
    assertReportSteps(tree, 3);
    assert.doesNotMatch(tree.text, /已读|整理过程|点看原图|应急表单|分店详情|处理后重算|再统一填单价/);
    assert.equal(tree.attr('data-tab', 'all').filter(n => n.attr.bindtap === 'openOrderSheet').length, 1);
    assert.match(tree.text, /本趟订单本 ›/);
    assert.equal(tree.count('undo'), 0, '无可撤回改动不能伪造撤回');
    if (turns.includes(preview)) {
      assert.equal(tree.count('confirm'), 1);
      assert.equal(tree.attr('data-action').length, 0);
    } else {
      const actions = tree.attr('data-action');
      assert.equal(actions.length, 1);
      assert.equal(actions[0].attr['data-draft-id'], draft.id);
      assert.equal(actions[0].attr['data-revision'], draft.revision);
      assert.equal(actions[0].attr['data-action'], 'previewInSheet');
      assert.match(tree.text, /预览出单/);
    }
    if (turns.includes(failed)) {
      assert.equal(tree.count('retry'), 1);
      assert.match(tree.text, /助手暂时没连上/);
    }
    page.openOrderSheet(tap({ tab: 'all' }));
    assert.equal(page.data.orderSheetTab, 'all');
    assert.equal(page.data.orderSheetOpen, true);
    page.closeOrderSheet();
    page.overlays().settleClosingOnHide();
  }
  setTurns([turn]);
  draft.customers[0].customer = '';
  draft.customers[0].items[0].price = null;
  await page.reload();
  const first = render(page.data);
  assertReportSteps(first, 1);
  assert.match(first.text, /补店名/);
  assert.doesNotMatch(first.text, /填单价（|预览出单|待填店名|核对数量与单位/);
  assert.deepEqual(first.attr('data-action').map(n => n.attr['data-action']), ['openPending']);
  draft.customers[0].customer = '老王';
  await page.reload();
  const second = render(page.data);
  assertReportSteps(second, 2);
  assert.match(second.text, /填单价（1 样）/);
  assert.doesNotMatch(second.text, /补店名|预览出单/);
  assert.deepEqual(second.attr('data-action').map(n => n.attr['data-action']), ['openPrices']);
});

test('WCC 漏图优先于齐价和旧预览，确认后退出战报，空单不挂流程', { skip: !fs.existsSync(wcc) }, async t => {
  const render = compileAgentTemplate();
  const draft = order();
  const { page, setDraft, setConfirmed, setTurns, event, card, requests } = setup(t, draft);
  const photo = { id: 'photos', text: '', materialIds: ['ok', 'missing'], status: 'completed', revision: 0,
    events: [event('step', { id: 'image-0', state: 'done' }), event('step', { id: 'image-1', state: 'failed' }),
      event('change', { lines: ['新增 1 行'] }), event('step', { id: 'merge', state: 'needs_input' }),
      event('end', { status: 'completed', revision: 1 })] };
  const preview = { id: 'preview', text: '预览', materialIds: [], status: 'completed', revision: 1,
    events: [event('preview', { preview: card }), event('end', { status: 'completed', revision: 1 })] };
  setTurns([photo, preview]);
  await page.login();
  const blocked = render(page.data);
  assertReportSteps(blocked, 1);
  assert.equal(page.data.activePreview, false);
  assert.equal(blocked.attr('class', 'report-step deferred').length, 0);
  assert.equal(blocked.count('resendMissing'), 1);
  assert.equal(blocked.count('previewTurnPictures'), 1);
  assert.match(blocked.text, /1 张未识别/);
  assert.equal(blocked.count('confirm'), 0);
  assert.deepEqual(blocked.attr('data-action').map(n => n.attr['data-action']), ['openPending']);
  await page.openOrderSheet(tap({ draftId: draft.id, revision: draft.revision, action: 'previewInSheet' }));
  await page.confirm(tap({ id: card.previewId }));
  assert.ok(!requests.some(r => r.path === '/trips/confirm' || r.path === '/trips/preview'));
  const completed = render({ ...page.data, confirmed: true });
  assertReportSteps(completed, 4);
  assert.equal(completed.attr('data-action').length, 0);
  setTurns([preview]);
  setConfirmed(true, card.previewId);
  await page.reload();
  const issued = render(page.data);
  assert.match(issued.text, /已确认出单/);
  assert.doesNotMatch(issued.text, /待进行|排队中/);
  assert.equal(issued.attr('class', 'battle-report').length, 0);
  setConfirmed(false);
  setDraft(emptyTrip(() => 'empty'));
  setTurns([]);
  await page.reload();
  const empty = render(page.data);
  assert.match(empty.text, /直接传截图，剩下交给我/);
  assert.equal(empty.attr('class', 'report-status').length, 0);
});

test('WCC 记忆失败后有单和残余候选均保留对话区重试，恢复后移除错误条', { skip: !fs.existsSync(wcc) }, async t => {
  const draft = order();
  delete draft.customers[0].partyId;
  const { page, handle } = setup(t, draft);
  const render = compileAgentTemplate();
  let fail = false;
  handle(req => {
    if (req.path !== '/agent/memory') return false;
    if (fail) req.fail();
    else req.ok({ draftId: draft.id, revision: draft.revision, customers: [], prices: [], mentions: [{
      draftCustomerId: draft.customers[0].id, resolution: { status: 'resolved', customerId: 'store', canonicalName: '王记' },
    }] });
    return true;
  });
  await page.login();
  fail = true;
  await page.reload();
  assert.equal(page.data.choices.length, 1);
  const tree = render(page.data);
  assert.equal(tree.count('reloadMemory'), 1);
  assert.equal(tree.attr('class', 'trip-pill-wrap').length, 0);
  assert.match(tree.text, /本趟订单本 ›.*客户和价格没加载出来.*重试/);
  fail = false;
  await page.reloadMemory();
  assert.equal(render(page.data).count('reloadMemory'), 0);
  assert.equal(page.data.draftSummary.lineCount, 1);
});

test('历史二级页跳转防连点和失败可重试，无前页可回我的，卸载后不写详情、对话或标题', async t => {
  const { pageFor, handle, titles, navigation } = setup(t, order());
  agentSession.token = token;
  const profile = pageFor('profile');
  const visits = [];
  wx.navigateTo = spec => visits.push(spec);
  await profile.onShow();
  profile.openHistory();
  profile.openHistory();
  assert.deepEqual(visits.map(spec => spec.url), ['/pages/history/index']);
  visits[0].fail();
  profile.openHistory();
  assert.equal(visits.length, 2);
  const previous = global.getCurrentPages;
  t.after(() => { if (previous) global.getCurrentPages = previous; else delete global.getCurrentPages; });
  global.getCurrentPages = () => [{}];
  let held;
  const row = { id: 'old', issuedAt: '2026-12-31T00:00:00Z', customers: 1, delivered: 0,
    lines: 1, pendingPrices: 0, totalCents: 16400, current: false };
  handle(req => {
    if (req.path === '/trips') {
      assert.equal(req.query.get('limit'), '20');
      req.ok({ trips: [row] });
    } else held = req;
    return true;
  });
  for (const what of ['detail', 'turns', 'unauthorized']) {
    const history = pageFor('history');
    history.onLoad();
    await history.onShow();
    assert.ok(history.data.standalone);
    history.goProfile();
    assert.equal(navigation.at(-1), '/pages/profile/index');
    history.setData({ formal: { id: row.id, deliveryRows: [] } });
    const pending = what === 'turns' ? history.switchHistoryTab(tap({ tab: 'turns' })) : history.loadTrip(row.id);
    const generation = history.generation;
    history.onUnload();
    assert.equal(history.generation, generation + 1);
    const snapshot = structuredClone(history.data);
    const titleCount = titles.length;
    if (what === 'unauthorized') held.ok({ error: 'account_disabled' }, 403);
    else held.ok({ turns: [{ id: 'late' }] });
    await pending;
    assert.deepEqual(history.data, snapshot, what);
    assert.equal(titles.length, titleCount);
    assert.equal(agentSession.token, token);
  }
});

test('历史对话 401 清空三栏和页面会话，叫法 401 同样不能留下之前的客户数据', async t => {
  const { pageFor, handle, titles } = setup(t, order());
  agentSession.token = token;
  handle(req => {
    if (req.path === '/trips') req.ok({ trips: [] });
    else if (req.path === '/customers') req.ok({ customers: [{ id: 'c', name: '王记' }] });
    else req.ok({ error: 'expired' }, 401);
    return true;
  });
  const history = pageFor('history');
  await history.onShow();
  history.setData({ formal: { id: 'old' }, trips: [{ id: 'old' }], selectedShop: { id: 'old' }, tripTurns: [{ id: 'old' }] });
  await history.switchHistoryTab(tap({ tab: 'turns' }));
  assert.deepEqual([history.data.trips, history.data.tripTurns, history.data.formal, history.data.selectedShop], [[], [], null, null]);
  assert.equal(history.data.turnsLoading, false);
  assert.equal(history.data.signedIn, false);
  assert.equal(titles.at(-1), '历史');
  assert.equal(agentSession.token, '');
  agentSession.token = token;
  const customers = pageFor('customers');
  await customers.onShow();
  assert.deepEqual(customers.data.customers, []);
  assert.equal(customers.data.signedIn, false);
  assert.equal(agentSession.token, '');
});

test('R1 助手跨页换号首帧清空，A 迟到的读取和同 ID 热图不能进入 B，B 断网可重试', async t => {
  const render = fs.existsSync(wcc) && compileAgentTemplate();
  for (const status of [200, 401, 403]) {
    const draft = order();
    draft.customers[0].customer = '甲店私有';
    draft.customers[0].items[0].price = '519.42';
    let credential = token;
    const b = 'b'.repeat(43);
    const { page, pageFor, handle, requests, event, setTurns, setDraft, card } = setup(t, draft, () => credential);
    const previews = [], downloads = [], modals = [];
    wx.showModal = spec => modals.push(spec);
    wx.previewImage = spec => previews.push(spec);
    wx.downloadFile = spec => downloads.push(spec);
    const picture = { id: 'img', text: '甲单私有', materialIds: ['same'], status: 'completed', revision: 0,
      events: [event('change', { lines: ['甲单私有'] }), event('end', { revision: 1 })] };
    setTurns([picture, { ...picture, id: 'previous', materialIds: [], text: '生成送货单',
      events: [event('preview', { preview: card }), event('end', { revision: 1 })] }]);
    await page.onShow();
    await page.login();
    assert.equal(page.data.activePreview, true);
    downloads[0].success({ statusCode: 200, tempFilePath: '/private-A' });
    const open = () => page.previewTurnPictures(tap({ turn: 'img' }));
    await open();
    assert.equal(previews.pop().current, '/private-A');
    page.openOrderSheet(tap({ tab: 'all' }));
    page.setData({ text: '甲待发', attachments: [{ id: 'x', thumbPath: '/private-A' }], uploadLabel: '甲图', voiceRetry: true });
    page.voiceFile = { draft, path: '/private-A' };
    let old, next;
    handle(req => {
      if (req.path === '/session/wechat') req.ok({ token: b, remarkName: '乙' });
      else if (req.path === '/agent/conversation') {
        if (credential === token) old = req;
        else next = req;
      } else return false;
      return true;
    });
    const oldRead = page.reloadMemory();
    const oldDownload = page.ensureThumb('downloading');
    assert.ok(old && page.data.busy);
    page.onHide();
    const profile = pageFor('profile');
    await profile.onShow();
    profile.logout();
    modals.pop().success({ confirm: true });
    await until(() => !profile.data.busy);
    assert.equal(agentSession.token, '');
    assert.equal(page.draft, null);
    credential = b;
    await profile.login();
    const count = requests.length;
    await open();
    assert.equal(previews.length, 0);
    const reading = page.onShow();
    assert.ok(next && page.data.busy, 'B 不得等待 A 完成');
    const clean = () => {
      assert.equal(agentSession.token, b);
      assert.equal(page.draft, null);
      assert.equal(page.memory, null);
      assert.equal(page.voiceFile, null);
      assert.deepEqual(page.turns, []);
      assert.deepEqual(page.data.materialThumbs, {});
      assert.equal(page.data.orderSheetMounted, false);
      assert.doesNotMatch(JSON.stringify(page.data), /甲店私有|甲单私有|甲待发|甲图|private-A|1038\.84/);
      if (render) {
        const tree = render(page.data);
        assert.equal(tree.count('previewTurnPictures') + tree.count('confirm') + tree.count('resendMissing'), 0);
        assert.doesNotMatch(tree.text, /甲店私有|甲单私有|1038\.84/);
      }
    };
    clean();
    if (status === 200) old.ok({ draft, turns: [picture], draftConfirmed: false });
    else old.ok({ error: status === 401 ? 'expired' : 'account_disabled', message: '甲店私有' }, status);
    downloads[1].success({ statusCode: 200, tempFilePath: '/private-A-late' });
    await Promise.all([oldRead, oldDownload]);
    clean();
    assert.equal(page.data.busy, true);
    next.fail();
    await reading;
    clean();
    assert.equal(page.data.refreshFailed, true);
    await page.confirm(tap({ id: card.previewId }));
    await page.resendMissing(tap({ key: 'old' }));
    await open();
    page.previewThumb(tap({ group: 'input', local: '/private-A' }));
    assert.equal(requests.length, count + 1);
    assert.equal(previews.length, 0);
    assert.equal(downloads.length, 2);
    const fresh = order();
    fresh.customers[0].customer = '乙店';
    setDraft(fresh);
    setTurns([{ ...picture, text: '乙单', events: [event('end', { revision: 1 })] }]);
    handle(undefined);
    await page.reloadMemory();
    assert.equal(page.data.turns[0].text, '乙单');
    assert.equal(page.data.refreshFailed, false);
    assert.equal(downloads.length, 3);
    assert.equal(downloads[2].header.Authorization, 'Bearer ' + b);
    downloads[2].success({ statusCode: 200, tempFilePath: '/own-B' });
    await open();
    assert.deepEqual(previews.pop().urls, ['/own-B']);
    handle(req => { if (req.path !== '/agent/conversation') return false; req.fail(); return true; });
    await page.onShow();
    assert.equal(page.data.turns[0].text, '乙单');
    assert.equal(page.data.materialThumbs.same, '/own-B');
    assert.equal(page.data.refreshFailed, true);
    handle(undefined);
    await page.reloadMemory();
    assert.equal(page.data.refreshFailed, false);
    page.onHide();
  }
});

test('R1 未回到助手前全局会话变更，拒绝热缓存、复制回调、重发和确认', async t => {
  const { page, requests, setTurns, event, card } = setup(t, order());
  setTurns([{ id: 'a', revision: 0, text: '仅甲可见', materialIds: ['hot'], status: 'completed',
    events: [event('preview', { preview: card }), event('end', { revision: 1 })] }]);
  await page.login();
  let modal;
  wx.showModal = spec => { modal = spec; };
  wx.previewImage = () => assert.fail('旧图片被预览');
  page.setData({ text: '待发送', materialThumbs: { hot: '/user-A' } });
  page.copyTurnText(tap({ turn: 'a' }));
  page.onHide();
  agentSession.token = 'b'.repeat(43);
  const before = requests.length;
  modal.success({ confirm: true });
  assert.equal(page.data.text, '待发送');
  assert.equal(await page.ensureThumb('hot'), undefined);
  await page.previewTurnPictures(tap({ turn: 'a' }));
  await page.previewThumb(tap({ group: 'a', id: 'hot' }));
  await page.confirm(tap({ id: card.previewId }));
  await page.submit('重试', ['hot']);
  assert.equal(requests.length, before);
  page.clear();
  assert.equal(agentSession.token, 'b'.repeat(43));
});

test('R1 旧会话撤销失败后助手重登，当前退出仍确认，旧会话可以独立重试', async t => {
  const b = 'b'.repeat(43);
  for (const retryFirst of [true, false]) {
    let credential = token, expectedDelete = token;
    const { page, pageFor, handle } = setup(t, order(), path => path === '/session' ? expectedDelete : credential);
    const profile = pageFor('profile');
    const modals = [], deletes = [];
    wx.showModal = spec => modals.push(spec);
    handle(req => {
      if (req.path === '/session/wechat') req.ok({ token: credential, remarkName: credential === token ? '老账号' : '配送二组' });
      else if (req.path === '/session') {
        deletes.push(req.headers.Authorization);
        if (deletes.length === 1) req.fail();
        else req.ok(null, 204);
      } else return false;
      return true;
    });
    await profile.login();
    profile.logout();
    modals.pop().success({ confirm: true });
    await until(() => !profile.data.busy);
    assert.equal(profile.data.revokeFailed, true);
    credential = b;
    await page.onShow();
    await page.login();
    page.onHide();
    await profile.onShow();
    if (fs.existsSync(wcc)) assert.equal(compilePageTemplate('profile')(profile.data).count('retryLogout'), 1);
    profile.logout();
    assert.match(modals.at(-1).content, /配送二组/);
    modals.pop().success({ confirm: false });
    assert.equal(agentSession.token, b);
    assert.equal(deletes.length, 1);
    if (retryFirst) {
      await profile.retryLogout();
      assert.equal(agentSession.token, b);
      assert.equal(profile.data.signedIn, true);
    }
    profile.logout();
    assert.match(modals.at(-1).content, /配送二组/);
    expectedDelete = b;
    modals.pop().success({ confirm: true });
    await until(() => !profile.data.busy);
    assert.equal(agentSession.token, '');
    if (!retryFirst) {
      assert.equal(profile.data.revokeFailed, true);
      expectedDelete = token;
      await profile.retryLogout();
    }
    assert.equal(profile.data.revokeFailed, false);
    assert.deepEqual(deletes, (retryFirst ? [token, token, b] : [token, b, token]).map(x => 'Bearer ' + x));
  }
});

test('R2 上次退出撤销失败，助手重登后账号受限，恢复登录和重试旧退出互相独立', async t => {
  let credential = token, disabled = false;
  const { page, pageFor, handle, loginCalls, requests } = setup(t, order(), path => path === '/session' ? token : credential);
  const profile = pageFor('profile');
  const render = fs.existsSync(wcc) && compilePageTemplate('profile');
  let deletes = 0;
  wx.showModal = spec => spec.success({ confirm: true });
  handle(req => {
    if (req.path === '/session/wechat') req.ok({ token: credential, remarkName: credential === token ? '甲组' : '乙组' });
    else if (req.path === '/session') {
      assert.equal(req.method, 'DELETE');
      if (++deletes === 1) req.fail();
      else req.ok(null, 204);
    } else if (req.path === '/workspace' && disabled) req.ok({ error: 'account_disabled' }, 403);
    else return false;
    return true;
  });
  await profile.login();
  profile.logout();
  await until(() => !profile.data.busy);
  assert.deepEqual(profile.pendingRevocations, [token]);
  credential = 'b'.repeat(43);
  await page.onShow();
  await page.login();
  page.onHide();
  disabled = true;
  await profile.onShow();
  assert.equal(profile.data.authGate, 'disabled');
  assert.equal(agentSession.token, '');
  assert.equal(agentSession.remarkName, '');
  assert.deepEqual(profile.pendingRevocations, [token]);
  if (render) {
    const card = render(profile.data);
    assert.equal(card.count('login'), 1);
    assert.equal(card.count('retryLogout'), 1);
    assert.match(card.text, /重新登录/);
    assert.doesNotMatch(card.text, /甲组|乙组/);
  }
  disabled = false;
  credential = 'c'.repeat(43);
  await Promise.all([profile.login(), profile.login()]);
  assert.equal(loginCalls(), 3);
  assert.equal(requests.filter(r => r.path === '/session/wechat').length, 3);
  assert.equal(profile.data.signedIn, true);
  assert.equal(profile.data.authGate, '');
  assert.equal(profile.data.revokeFailed, true);
  assert.deepEqual(profile.pendingRevocations, [token]);
  assert.equal(deletes, 1);
  await profile.retryLogout();
  assert.equal(deletes, 2);
  assert.equal(profile.data.revokeFailed, false);
  assert.deepEqual(profile.pendingRevocations, []);
  assert.equal(agentSession.token, credential);
  assert.equal(agentSession.remarkName, '乙组');
  assert.equal(profile.data.signedIn, true);
});

function customerFixture(t) {
  let credential = token;
  const ctx = setup(t, order(), () => credential);
  const page = ctx.pageFor('customers');
  const customers = ['东  门 ＶＩＰ', '东  门 ＶＩＰ', '新店'].map((name, i) =>
    ({ id: 'c' + i, name, aliasCount: 0, regularPriceCount: 0 }));
  const dialogs = [], toasts = [];
  const state = { customers, aliases: [{ customerId: 'c0', alias: '张  三 ＶＩＰ', normalizedAlias: '张 三 vip' },
    { customerId: 'c1', alias: '北群', normalizedAlias: '北群' }] };
  wx.showModal = spec => dialogs.push(spec);
  wx.showToast = spec => toasts.push(spec);
  agentSession.token = token;
  ctx.handle(req => {
    if (state.hold?.(req)) return true;
    if (req.path === '/customers') {
      if (state.listDown) req.fail();
      else req.ok({ customers: state.customers.map(c => ({ ...c, aliasCount: state.aliases.filter(a => a.customerId === c.id).length })) });
    } else if (req.path === '/customer-aliases') {
      if (state.aliasDown) req.fail();
      else req.ok({ aliases: structuredClone(state.aliases) });
    } else if (req.path === '/customers/c2') {
      req.ok({ customer: customers[2], aliases: state.aliases.filter(a => a.customerId === 'c2') });
    } else if (req.path === '/session/wechat') req.ok({ token: credential });
    else return false;
    return true;
  });
  return { ...ctx, page, state, dialogs, toasts,
    switchToB() { credential = 'b'.repeat(43); },
    search(value) {
      page.onSearchInput({ detail: { value } });
      return page.data.filteredCustomers.map(c => c.id);
    },
    async open() {
      await page.onShow();
      await page.openCustomer(tap({ id: 'c2' }));
      page.inputNewAlias({ detail: { value: '仅甲可见的群名' } });
    },
  };
}

test('R2 客户列表只显示名称和箭头，叫法仅参与筛选，详情保留原文与商品价格', async t => {
  const { page, state, search, requests } = customerFixture(t);
  const render = fs.existsSync(wcc) && compilePageTemplate('customers');
  const longName = '西街' + 'A'.repeat(55) + '分店';
  state.customers = ['望江小馆', longName].map((name, i) => ({ name, id: 'c' + i,
    regularPriceCount: 7, lastDeliveredAt: '2026-12-30T12:00:00Z' }));
  state.aliases = [{ customerId: 'c0', alias: '江边店' }];
  state.hold = req => {
    if (req.path !== '/customers/c0') return false;
    req.ok({ customer: state.customers[0], aliases: state.aliases, regularPrices: [{ id: 'p', product: '水饺',
      unit: '袋', priceCents: 1750, catalogPriceCents: null }] });
    return true;
  };
  await page.onShow();
  const check = names => {
    assert.deepEqual(page.data.filteredCustomers, names.map((name, i) => ({ id: 'c' + i, name })));
    if (!render) return;
    const tree = render(page.data);
    assert.equal(tree.count('openCreate'), 1);
    assert.match(tree.text, /2 家客户/);
    assert.doesNotMatch(tree.text, /江边店|已记|条叫法|商品价格|12-30|送过/);
    const rows = tree.attr('bindtap', 'openCustomer');
    assert.deepEqual(rows.map(row => row.attr['data-id']), names.map((_, i) => 'c' + i));
    assert.deepEqual(rows.map(row => row.children.map(child => child.children.join('')).join('')), names.map(name => name + '›'));
  };
  check(['望江小馆', longName]);
  assert.deepEqual(search('江边'), ['c0']);
  check(['望江小馆']);
  assert.equal(requests.length, 2);
  await page.openCustomer(tap({ id: 'c0' }));
  assert.equal(page.data.detailAliases[0].alias, '江边店');
  assert.equal(page.data.detailPrices[0].priceCents, 1750);
  if (render) {
    const tree = render(page.data);
    assert.match(tree.text, /江边店/);
    assert.equal(tree.count('unbindAlias'), 1);
    assert.equal(tree.count('openEditPrice'), 1);
  }
  page.backToList();
  check(['望江小馆']);
  page.clearSearch();
  check(['望江小馆', longName]);
});

test('R2 客户改价在关闭、保存、换客户和重进原客户时清掉搜索，旧成功或失败均不覆盖新查询', async t => {
  const render = fs.existsSync(wcc) && compilePageTemplate('customers');
  const variant = id => ({ variantId: id, product: id, specification: '1kg', brand: '安井', unit: '箱', priceCents: 19000 });
  for (const action of ['关闭', '保存', '换客户', '原客户']) {
    for (const fail of [false, true]) for (const oldFirst of [false, true]) {
      const { page, state, open, requests } = customerFixture(t);
      const pending = new Map();
      state.hold = req => {
        const customer = state.customers.find(c => req.path === '/customers/' + c.id);
        if (customer) req.ok({ customer, regularPrices: [{ ...variant(customer.id), id: 'price', catalogVariantId: customer.id,
          catalogPriceCents: 20000, catalogStatus: 'active' }] });
        else if (req.path === '/catalog/search') {
          const term = req.query.get('q');
          if (term) pending.set(term, req);
          else req.ok({ variants: [variant('默认货品')] });
        } else if (req.path === '/customers/c2/prices') req.ok({});
        else return false;
        return true;
      };
      const clean = () => {
        assert.equal(page.data.priceSearch, '', action);
        assert.equal(page.data.priceSearching, false, action);
        assert.deepEqual(page.data.priceResults, [], action);
        assert.equal(page.data.priceError, '', action);
        if (render) assert.doesNotMatch(render(page.data).text, /正在查货品库|旧查询|默认货品/);
      };
      await open();
      await page.openAddPrice();
      page.selectPriceVariant(tap({ variant: '默认货品' }));
      const old = page.inputPriceSearch({ detail: { value: '旧查询' } });
      assert.equal(page.data.priceSearching, true);
      if (action === '保存') {
        page.inputPriceValue({ detail: { value: '168' } });
        await page.savePrice();
      } else {
        await page.savePrice();
        assert.ok(page.data.priceError);
        if (action === '关闭') page.closePriceModal();
        else page.backToList();
      }
      assert.equal(page.data.priceModalOpen, false);
      clean();
      const target = action === '换客户' ? 'c1' : 'c2';
      if (!page.data.selectedCustomer) await page.openCustomer(tap({ id: target }));
      page.openEditPrice(tap({ id: 'price' }));
      assert.equal(page.data.priceModalOpen, true);
      assert.equal(page.data.selectedVariant.variantId, target);
      clean();
      const finishOld = async () => {
        const snapshot = structuredClone(page.data);
        if (fail) pending.get('旧查询').fail();
        else pending.get('旧查询').ok({ variants: [variant('旧查询')] });
        await old;
        assert.deepEqual(page.data, snapshot, action);
      };
      if (oldFirst) await finishOld();
      const fresh = page.inputPriceSearch({ detail: { value: '新查询' } });
      pending.get('新查询').ok({ variants: [variant('新查询')] });
      await fresh;
      if (!oldFirst) await finishOld();
      assert.equal(page.data.priceSearching, false);
      assert.equal(page.data.priceError, '');
      assert.deepEqual(page.data.priceResults.map(v => v.variantId), ['新查询']);
      assert.equal(page.data.selectedVariant.variantId, target);
      assert.equal(requests.filter(req => req.method === 'POST').length, Number(action === '保存'));
    }
  }
});

test('R1 客户添加叫法挂起后原生返回，同账号与切号均丢弃 409、成功、断网、401、403 及迟到确认', async t => {
  for (const change of [false, true]) for (const status of [409, 200, 0, 401, 403, 'modal']) {
    const { page, pageFor, open, switchToB, state, requests, dialogs, toasts } = customerFixture(t);
    const profile = pageFor('profile');
    await profile.onShow();
    profile.openCustomers();
    await open();
    let pending;
    state.hold = req => {
      if (req.path !== '/customers/c2/aliases') return false;
      pending = req;
      return true;
    };
    const sending = page.addAlias();
    assert.equal(pending.data.allowRebind, false);
    let modal;
    if (status === 'modal') {
      pending.ok({ error: 'customer_alias_conflict' }, 409);
      await until(() => dialogs.length === 1);
      modal = dialogs.pop();
      assert.match(modal.content, /仅甲可见/);
    }
    page.onUnload();
    let writes = 0;
    page.setData = () => { writes++; };
    await profile.onShow();
    if (change) {
      profile.logout();
      dialogs.pop().success({ confirm: true });
      await until(() => !profile.data.busy);
      switchToB();
      await profile.login();
    }
    const before = requests.length;
    if (modal) modal.success({ confirm: true });
    else if (!status) pending.fail();
    else if (status === 200) pending.ok({ alias: { customerId: 'c2', alias: '仅甲可见的群名' } });
    else pending.ok({ error: status === 409 ? 'customer_alias_conflict' : status === 401 ? 'expired' : 'account_disabled' }, status);
    await settle(2);
    assert.equal(dialogs.length, 0);
    await sending;
    assert.deepEqual([writes, requests.length - before, toasts.length], [0, 0, 0], String(status));
    assert.equal(agentSession.token, change ? 'b'.repeat(43) : token);
    assert.equal(profile.data.signedIn, true);
  }
});

test('R1 客户解绑、删价确认、写入后续读取和建档冲突不能在卸载后继续执行', async t => {
  for (const mode of ['unbind-modal', 'price-modal', 'unbind', 'delete', 'save', 'detail', 'list', 'create']) {
    const { page, state, requests, dialogs, toasts, open } = customerFixture(t);
    await open();
    let held, task;
    if (mode === 'create') {
      page.backToList();
      page.openCreate();
      page.inputCreateName({ detail: { value: '新店' } });
    }
    state.hold = req => {
      if (['detail', 'list'].includes(mode) && req.path === '/customers/c2/aliases') {
        req.ok({ alias: { customerId: 'c2', alias: '西群' } });
      } else if (mode === 'list' && req.path === '/customers/c2') req.ok({ customer: state.customers[2] });
      else if (req.path === '/customer-aliases') return false;
      else held = req;
      return true;
    };
    if (mode === 'unbind-modal') page.unbindAlias(tap({ alias: '南群' }));
    else if (mode === 'price-modal') page.deletePrice(tap({ id: 'old' }));
    else if (mode === 'create') task = page.submitCreate();
    else if (mode === 'unbind') task = page.unbind('南群');
    else if (mode === 'delete') task = page.removePrice('old');
    else if (mode === 'save') {
      page.setData({ priceMode: 'external', priceProduct: '虾丸', priceUnit: '袋', priceValue: '10.20' });
      task = page.savePrice();
    } else task = page.addAlias();
    if (task) await until(() => !!held);
    const count = requests.length;
    page.onUnload();
    let writes = 0;
    page.setData = () => { writes++; };
    if (!task) dialogs.pop().success({ confirm: true });
    else if (mode === 'create') held.ok({ error: 'customer_already_exists' }, 409);
    else if (mode === 'save') held.fail();
    else held.ok({});
    await task;
    await settle(1);
    assert.deepEqual([writes, requests.length - count, dialogs.length, toasts.length], [0, 0, 0, 0], mode);
  }
});

test('R1 叫法搜索归一内部空格和全角，新增、换绑、解绑成功后叫法读取失败也不回退归属', async t => {
  const { page, state, dialogs, open, search, requests } = customerFixture(t);
  await open();
  page.backToList();
  assert.deepEqual(search(' 东 门 vip '), ['c0', 'c1']);
  assert.deepEqual(search('张 三   vip'), ['c0']);
  assert.equal(page.aliases.find(a => a.customerId === 'c0').alias, '张  三 ＶＩＰ');
  assert.deepEqual(page.data.filteredCustomers, [{ id: 'c0', name: '东  门 ＶＩＰ' }]);
  assert.deepEqual(search('　  '), ['c0', 'c1', 'c2']);
  assert.deepEqual(search('无结果'), []);
  assert.deepEqual(search('张　三 VIP'), ['c0']);
  const alias = { customerId: 'c2', alias: '张 三 VIP', normalizedAlias: '张 三 vip' };
  for (const action of ['rebind', 'unbind', 'new']) {
    await page.openCustomer(tap({ id: 'c2' }));
    state.aliasDown = true;
    state.hold = req => {
      if (req.path === '/customers/c2/aliases') {
        if (action === 'rebind' && !req.data.allowRebind) req.ok({ error: 'customer_alias_conflict' }, 409);
        else {
          assert.equal(req.data.allowRebind, action === 'rebind');
          state.aliases = [alias, state.aliases.find(a => a.customerId === 'c1')];
          req.ok({ alias });
        }
      } else if (req.path === '/customer-aliases/unbind') {
        state.aliases = state.aliases.filter(a => a.customerId !== 'c2');
        req.ok({ removed: alias });
      } else return false;
      return true;
    };
    if (action === 'unbind') {
      page.unbindAlias(tap({ alias: alias.alias }));
      assert.equal(dialogs.at(-1).title, '解绑叫法');
      dialogs.pop().success({ confirm: true });
      await until(() => !page.data.busy);
    } else {
      page.inputNewAlias({ detail: { value: '张 三 ＶＩＰ' } });
      const adding = page.addAlias();
      if (action === 'rebind') {
        await until(() => dialogs.length === 1);
        assert.equal(dialogs.at(-1).title, '叫法已被占用');
        dialogs.pop().success({ confirm: true });
      }
      await adding;
    }
    assert.equal(page.data.listError, '');
    assert.match(page.data.aliasError, /叫法/);
    page.backToList();
    const expected = action === 'unbind' ? [] : ['c2'];
    assert.deepEqual(page.data.filteredCustomers.map(c => c.id), expected);
    assert.deepEqual(search('北群'), ['c1'], '仍可信的映射不丢失');
    assert.deepEqual(search('张  三 vip'), expected);
    const count = requests.length;
    await page.retryAliases();
    assert.deepEqual(search('张 三 vip'), expected);
    state.aliasDown = false;
    await page.retryAliases();
    assert.deepEqual(requests.slice(count).map(r => r.path), ['/customer-aliases', '/customer-aliases']);
    assert.deepEqual(search('张 三 vip'), expected);
    assert.equal(page.data.aliasError, '');
  }
});

test('R1 客户与叫法独立重试，辅助告警不遮首建和无匹配反馈', async t => {
  const render = fs.existsSync(wcc) && compilePageTemplate('customers');
  for (const [empty, listDown, aliasDown] of [[true, false, true], [false, false, true], [false, true, false], [false, true, true]]) {
    const { page, state, search, requests } = customerFixture(t);
    if (empty) state.customers = [];
    Object.assign(state, { listDown, aliasDown });
    await page.onShow();
    assert.equal(page.data.customersLoaded, !listDown);
    assert.equal(!!page.data.listError, listDown);
    assert.equal(!!page.data.aliasError, aliasDown);
    if (render) {
      const tree = render(page.data);
      assert.equal(tree.count('retryLoad'), Number(listDown));
      assert.equal(tree.count('retryAliases'), Number(aliasDown));
      assert.equal(tree.count('openCreate'), Number(!listDown));
      if (empty) assert.match(tree.text, /新建第一位客户/);
    }
    if (empty) {
      page.openCreate();
      assert.equal(page.data.createOpen, true);
      page.closeCreate();
    }
    if (listDown) {
      state.listDown = false;
      await page.retryLoad();
      assert.deepEqual(requests.slice(2).map(r => r.path), ['/customers']);
      assert.equal(!!page.data.aliasError, aliasDown);
    }
    if (!empty) {
      assert.deepEqual(search('新店'), ['c2']);
      assert.deepEqual(search('找不到'), []);
      if (render) assert.match(render(page.data).text, /没有匹配「找不到」/);
    }
    if (aliasDown) {
      const count = requests.length;
      state.aliasDown = false;
      await page.retryAliases();
      assert.deepEqual(requests.slice(count).map(r => r.path), ['/customer-aliases']);
      assert.equal(page.data.aliasError, '');
      if (!empty) assert.deepEqual(search('北群'), ['c1']);
    }
  }
});

test('R1 仅编辑明确失败且无文字写入证据的混合回合允许回填，检查失败和不确定状态先核对订单本', async t => {
  const render = fs.existsSync(wcc) && compileAgentTemplate();
  const { page, setDraft, setTurns, event, requests } = setup(t, order());
  await page.login();
  const step = (id, state) => event('step', { id, state });
  const change = () => event('change', { lines: ['新增 1 行'] });
  const text = '另加豆花两盒';
  for (const [note, input, events, revision, canRetry, missing = true] of [
    ['编辑失败', text, [step('edit', 'failed'), step('check', 'skipped'), step('summary', 'skipped')], 1, true],
    ['检查待执行', text, [step('edit', 'failed'), step('check', 'pending')], 1, true],
    ['无漏图编辑后检查失败', text, [change(), step('edit', 'done'), step('check', 'failed')], 2, false, false],
    ['编辑后检查失败', text, [change(), step('edit', 'done'), step('check', 'failed')], 2, false],
    ['编辑完成检查跳过', text, [step('edit', 'done'), step('check', 'skipped')], 1, false],
    ...['running', 'done', 'failed', 'needs_input'].map(state =>
      ['已进入检查' + state, text, [step('edit', 'failed'), step('check', state)], 1, false]),
    ['纯图检查失败', '', [step('check', 'failed')], 1, false],
    ['编辑状态未知', text, [], 1, false],
    ['编辑中已落单', text, [change(), step('edit', 'failed')], 2, false],
    ['缺少写入事件', text, [step('edit', 'failed')], 2, false],
  ]) {
    setDraft({ ...order(), revision });
    setTurns([{ id: note, text: input, revision: 0, status: 'failed', materialIds: missing ? ['yes', 'miss'] : ['yes'],
      events: [step('image-0', 'done'), ...(missing ? [step('image-1', 'failed')] : []),
        change(), step('merge', missing ? 'needs_input' : 'done'),
        ...events, event('end', { status: 'failed', revision, text: note })] }]);
    await page.reload();
    const dialogs = [];
    wx.showModal = spec => dialogs.push(spec);
    const ready = [{ id: 'waiting', name: '新图片' }];
    page.setData({ text: '新待发', attachments: ready });
    assert.equal(page.data.turns[0].canRetry, canRetry, note);
    if (render) {
      const tree = render(page.data);
      assert.equal(tree.count('retry'), Number(canRetry), note);
      assert.equal(tree.count('resendMissing'), Number(missing));
      if (!canRetry) {
        assert.ok(tree.text.includes(note));
        assert.match(tree.text, /请先核对本趟订单本/);
        assert.doesNotMatch(tree.text, /放回输入框|文字未处理完成/);
      }
    }
    const count = requests.length;
    const retry = () => page.retry(tap({ id: note }));
    retry();
    assert.equal(dialogs.length, Number(canRetry));
    if (canRetry) dialogs.pop().success({ confirm: false });
    assert.equal(page.data.text, '新待发');
    assert.deepEqual(page.data.attachments, ready);
    assert.equal(requests.length, count);
    if (canRetry) {
      retry();
      dialogs.pop().success({ confirm: true });
      assert.equal(page.data.text, text);
      assert.deepEqual(page.data.attachments, []);
      assert.equal(requests.filter(r => r.path === '/agent/turns').length, 0);
    }
  }
});

test('R1 原图并发重试正序与逆序都按完成结果消除失败项，仅最后点击打开原图，换趟取消', async t => {
  for (const sequence of ['forward', 'reverse', 'fail', 'switch']) {
    const { page, setTurns, setDraft, event } = setup(t, order());
    const ids = ['a', 'b', 'c'].map(id => id + sequence);
    const downloads = [], previews = [];
    wx.downloadFile = spec => downloads.push(spec);
    wx.previewImage = spec => previews.push(spec);
    setTurns([{ id: 'pic', status: 'completed', text: '', revision: 0, materialIds: ids,
      events: [event('end', { revision: 1 })] }]);
    await page.login();
    const open = id => page.previewTurnPictures(tap({ turn: 'pic', id }));
    const all = open();
    assert.equal(downloads.length, 3);
    const done = (n, path) => downloads[n].success({ statusCode: 200, tempFilePath: path });
    done(2, '/c');
    downloads[0].fail();
    downloads[1].fail();
    await all;
    assert.deepEqual(page.data.missingPictures.pic.map(m => m.id), ids.slice(0, 2));
    assert.deepEqual(previews.pop().urls, ['/c']);
    const a = open(ids[0]), b = open(ids[1]);
    assert.equal(downloads.length, 5);
    if (sequence === 'switch') {
      setDraft(emptyTrip(() => 'new-trip'));
      setTurns([]);
      await page.reload();
    }
    if (sequence === 'reverse') {
      done(4, '/b');
      await b;
      assert.deepEqual(page.data.missingPictures.pic.map(m => m.id), [ids[0]]);
      done(3, '/a');
      await a;
    } else {
      done(3, '/a');
      await a;
      assert.equal(previews.length, 0);
      if (sequence !== 'switch') assert.deepEqual(page.data.missingPictures.pic.map(m => m.id), [ids[1]]);
      if (sequence === 'fail') downloads[4].fail();
      else done(4, '/b');
      await b;
    }
    if (sequence === 'switch') {
      assert.deepEqual(page.data.missingPictures, {});
      assert.deepEqual(page.data.materialThumbs, {});
      assert.equal(previews.length, 0);
    } else if (sequence === 'fail') {
      assert.deepEqual(page.data.missingPictures.pic, [{ id: ids[1], number: 2 }]);
      assert.equal(previews.length, 0);
    } else {
      assert.deepEqual(page.data.missingPictures.pic, []);
      assert.deepEqual(previews, [{ current: '/b', urls: sequence === 'forward' ? ['/a', '/b', '/c'] : ['/b', '/c'] }]);
      await open();
      assert.deepEqual(previews.at(-1).urls, ['/a', '/b', '/c']);
      assert.equal(downloads.length, 5);
    }
  }
});

test('R1 改价输入或清空后取消，战报恢复预览入口，旧预览在断网及重新渲染后仍不可提交', async t => {
  const render = fs.existsSync(wcc) && compileAgentTemplate();
  for (const edit of ['input', 'clear']) {
    const draft = order();
    const { page, setTurns, event, card, requests, handle } = setup(t, draft);
    setTurns([{ id: 'prior', revision: 1, materialIds: [], text: '生成送货单', status: 'completed',
      events: [event('preview', { preview: card }), event('end', { revision: 1, text: '核对后点确认出单' })] }]);
    await page.login();
    assert.equal(page.data.activePreview, true);
    page.openOrderSheet(tap({ tab: 'all' }));
    page.openPriceEditSheet(tap({ line: draft.customers[0].items[0].id }));
    if (edit === 'input') page.editPriceModalInput({ detail: { value: '98' } });
    else page.clearPriceEditInput();
    assert.equal(page.data.activePreview, false);
    page.closePriceEditSheet();
    page.closeOrderSheet();
    page.overlays().settleClosingOnHide();
    const check = () => {
      assert.equal(page.data.activePreview, false);
      assert.equal(page.data.turns[0].preview, null);
      assert.equal(page.data.draftSummary.queue.primary.action, 'previewInSheet');
      if (render) {
        const tree = render(page.data);
        assert.equal(tree.count('confirm'), 0);
        assert.equal(tree.attr('data-action', 'previewInSheet').length, 1);
        assert.doesNotMatch(tree.text, /核对后点确认出单/);
        assert.match(tree.text, /预览出单/);
      }
    };
    check();
    page.render();
    check();
    await page.confirm(tap({ id: card.previewId }));
    handle(req => {
      if (req.path !== '/agent/conversation') return false;
      req.fail();
      return true;
    });
    await page.reloadMemory();
    assert.equal(page.data.refreshFailed, true);
    const preview = () => page.openOrderSheet(tap({ action: 'previewInSheet', draftId: draft.id, revision: draft.revision }));
    await preview();
    await page.confirm(tap({ id: card.previewId }));
    assert.equal(requests.filter(req => req.path === '/trips/preview').length, 0);
    handle(req => {
      if (req.path !== '/trips/preview') return false;
      req.ok({ preview: { ...card, previewId: 'fresh' } });
      return true;
    });
    await page.reloadMemory();
    check();
    await preview();
    assert.equal(page.data.sheetPreview.id, 'fresh');
    await page.confirm(tap({ id: card.previewId }));
    assert.equal(requests.filter(req => req.path === '/trips/confirm').length, 0);
  }
});

test('R1 退出弹窗确认时必须仍属原会话，不能用过期确认退出新账号', async t => {
  const { pageFor, requests } = setup(t, order(), () => agentSession.token);
  const profile = pageFor('profile');
  await profile.login();
  let modal;
  wx.showModal = spec => { modal = spec; };
  profile.logout();
  agentSession.token = 'b'.repeat(43);
  agentSession.remarkName = '乙组';
  await profile.onShow();
  modal.success({ confirm: true });
  assert.equal(profile.data.signedIn, true);
  assert.equal(agentSession.remarkName, '乙组');
  assert.equal(requests.filter(r => r.method === 'DELETE').length, 0);
  assert.equal(profile.pendingRevocations.length, 0);
});

test('R1 客户操作在同一页面切换目标或变更会话后，迟到换绑与删价确认均失效', async t => {
  for (const change of ['target', 'session']) {
    const { page, open, state, dialogs, requests, toasts } = customerFixture(t);
    await open();
    state.hold = req => {
      if (req.path !== '/customers/c2/aliases') return false;
      req.ok({ error: 'customer_alias_conflict' }, 409);
      return true;
    };
    page.deletePrice(tap({ id: 'price' }));
    const adding = page.addAlias();
    await until(() => dialogs.length === 2);
    const count = requests.length;
    if (change === 'target') page.setData({ selectedCustomer: { id: 'c1', name: '乙' } });
    else agentSession.token = 'b'.repeat(43);
    let writes = 0;
    page.setData = () => { writes++; };
    for (const spec of dialogs) spec.success({ confirm: true });
    await adding;
    assert.deepEqual([requests.length - count, writes, toasts.length], [0, 0, 0]);
  }
});
