const test = require('node:test');
const assert = require('node:assert/strict');
const { emptyTrip } = require('../code/dist/core/trips');
const { materialChunkBytes } = require('../code/dist/core/materials');

const tokenA = 'a'.repeat(43);
const tokenB = 'b'.repeat(43);
const tripId = '1bc26b68-32b6-48d5-b4fc-e82bed6aaea8';

const tap = dataset => ({ currentTarget: { dataset } });
const input = (dataset, value) => ({ ...tap(dataset), detail: { value } });

function data(name, revision = 0) {
  let number = 0;
  const draft = emptyTrip(() => `row-${++number}`);
  draft.id = tripId;
  draft.revision = revision;
  Object.assign(draft.customers[0], { customer: name, partyId: null });
  Object.assign(draft.customers[0].items[0], { brand: '安井', product: '水饺', specification: '500g', quantity: '2', price: '82' });
  return { draft, parties: [], draftConfirmed: false, currentTrip: null };
}

function formal(workspace) {
  const { previewTrip, statusesFor, pickingList } = require('../code/dist/core/trips');
  const summary = previewTrip(workspace.draft);
  return { trip: { id: workspace.draft.id, origin: 's2', versions: [{ ...summary, version: 1, savedAt: '2026-11-16T00:00:00Z' }],
    statuses: statusesFor(summary.customers, 'pending'), statusRevision: 0 }, picking: pickingList(summary.customers) };
}

function setup(mvp = false) {
  require('../code/dist/services/workspace-config').deliveryMvp = mvp;
  const queue = [];
  const credentials = [];
  global.wx = {
    request: options => queue.push(options),
    login: ({ success }) => success({ code: credentials.shift() }),
    showModal: ({ success }) => success({ confirm: true }),
    getStorageSync: () => assert.fail('The S5 entry must not read the S4 dataset'),
    setStorageSync: () => assert.fail('The S5 entry must not write to the S4 dataset'),
  };
  let page;
  global.Page = config => {
    page = { ...config, data: structuredClone(config.data), setData(value) { Object.assign(this.data, value); } };
  };
  const modulePath = require.resolve('../code/dist/pages/workspace/index');
  delete require.cache[modulePath];
  delete require.cache[require.resolve('../code/dist/pages/workspace/page')];
  delete require.cache[require.resolve('../code/dist/services/voice')];
  require(modulePath);

  async function take(method, path, token, input) {
    await new Promise(resolve => setImmediate(resolve));
    const request = queue.shift();
    assert.ok(request, `Expected ${method} ${path}`);
    assert.equal(request.method, method);
    assert.equal(new URL(request.url).pathname, `/v1${path}`);
    assert.equal(request.header.Authorization, token ? `Bearer ${token}` : undefined);
    if (input !== undefined) assert.deepEqual(request.data, input);
    return {
      data: request.data, header: request.header,
      respond: (statusCode, data) => request.success({ statusCode, data }),
      timeout: () => request.fail({ errMsg: 'request:fail timeout' }),
    };
  }

  async function beginLogin(code, token) {
    credentials.push(code);
    const done = page.login();
    (await take('POST', '/session/wechat', '', { code })).respond(201, { token });
    return { done };
  }

  async function login(code, token, workspace) {
    const { done } = await beginLogin(code, token);
    (await take('GET', '/workspace', token)).respond(200, workspace);
    if (workspace.currentTrip) {
      (await take('GET', `/trips/${workspace.currentTrip.id}`, token)).respond(200, formal(workspace));
    }
    await done;
  }

  function editName(value) {
    page.editCustomer({ currentTarget: { dataset: { id: page.data.active.id } }, detail: { value } });
  }

  return { page, take, beginLogin, login, editName, assertIdle: () => assert.deepEqual(queue, []) };
}

test('S5 materials keep the original local file for resume and clear another account’s records', async () => {
  const { page, take, login, assertIdle } = setup();
  const cache = new Map();
  const files = new Map([['temp', new ArrayBuffer(materialChunkBytes + 5)]]);
  const reads = [];
  const digest = 'f'.repeat(64);
  let chosenName = '材料.mp3';
  Object.assign(global.wx, {
    env: { USER_DATA_PATH: 'wxfile://private' },
    getStorageSync(key) {
      assert.equal(key, 'dispatch-s5-material-outbox');
      return structuredClone(cache.get(key) ?? '');
    },
    setStorageSync(key, value) {
      assert.equal(key, 'dispatch-s5-material-outbox');
      cache.set(key, structuredClone(value));
    },
    chooseMessageFile: ({ success }) => success({ tempFiles: [{ path: 'temp', name: chosenName }] }),
    getFileSystemManager: () => ({
      getFileInfo: ({ filePath, success }) => success({ size: files.get(filePath).byteLength, digest }),
      copyFile: ({ srcPath, destPath, success }) => { files.set(destPath, files.get(srcPath)); success(); },
      unlink: ({ filePath }) => files.delete(filePath),
      readFile: ({ filePath, position, length, success }) => {
        reads.push(position);
        success({ data: files.get(filePath).slice(position, position + length) });
      },
    }),
  });

  const workspace = data('上传材料');
  await login('account-a-1', tokenA, workspace);
  async function enter(token, materials) {
    const done = page.selectSection(tap({ section: 'materials' }));
    (await take('GET', '/materials', token)).respond(200, { materials });
    await done;
  }
  await enter(tokenA, []);
  await page.selectMaterial(tap({}));
  assert.match(page.data.error, /请选择.*图片/);
  assert.equal(cache.has('dispatch-s5-material-outbox'), false);
  assertIdle();

  chosenName = '材料.png';
  let done = page.selectMaterial(tap({}));
  const begin = await take('POST', '/materials', tokenA);
  assert.equal(begin.data.draftId, workspace.draft.id);
  assert.equal(begin.data.digest, digest);
  const material = { ...begin.data, id: 'saved-file', received: 0, draftCurrent: true, status: 'uploading' };
  begin.respond(201, { material });
  const first = await take('PUT', '/materials/saved-file/chunks', tokenA);
  assert.equal(first.header['X-Material-Offset'], '0');
  assert.equal(first.header['Content-Type'], 'application/octet-stream');
  assert.equal(first.data.byteLength, materialChunkBytes);
  const uploaded = { ...material, received: materialChunkBytes };
  first.respond(200, { material: uploaded });
  (await take('PUT', '/materials/saved-file/chunks', tokenA)).timeout();
  await done;
  assert.equal(page.data.materialRows[0].progress, 99);
  assert.equal(page.data.materialRows[0].local, true);

  async function leave(token) {
    const done = page.logout();
    assert.deepEqual(page.data.materialRows, []);
    (await take('DELETE', '/session', token)).respond(204);
    await done;
  }
  await leave(tokenA);
  const other = data('另一个账号');
  other.draft.id = 'other-account-draft';
  await login('account-b', tokenB, other);
  await enter(tokenB, []);
  assert.deepEqual(page.data.materialRows, []);
  await enter(tokenB, [{ ...material, id: 'other-account-file', draftId: other.draft.id, status: 'ready', received: material.size }]);
  assert.equal(page.data.materialRows[0].local, false);
  assert.equal(cache.get('dispatch-s5-material-outbox').length, 1);
  await leave(tokenB);

  await login('account-a-2', tokenA, workspace);
  await enter(tokenA, [uploaded]);
  done = page.resumeMaterial(tap({ key: uploaded.requestId }));
  (await take('GET', '/materials/saved-file', tokenA)).respond(200, { material: uploaded });
  const finalChunk = await take('PUT', '/materials/saved-file/chunks', tokenA);
  assert.equal(finalChunk.header['X-Material-Offset'], String(materialChunkBytes));
  assert.equal(finalChunk.data.byteLength, 5);
  finalChunk.respond(200, { material: { ...material, received: material.size, status: 'ready' } });
  await done;
  assert.equal(page.data.materialRows[0].ready, true);
  assert.equal(page.data.materialRows[0].progress, 100);
  assert.deepEqual(cache.get('dispatch-s5-material-outbox'), []);
  assert.deepEqual(reads, [0, materialChunkBytes, materialChunkBytes]);
  assertIdle();
});

test('S5 reselects the original photo and resumes from the server offset without local cache', async () => {
  const { page, take, login, assertIdle } = setup();
  const workspace = data('重选原图');
  const image = new Uint8Array(2 * materialChunkBytes + 5);
  image.set([1, 2, 3, 4, 5], 2 * materialChunkBytes);
  const material = {
    id: 'saved-photo', requestId: 'order-1-2-photo', draftId: workspace.draft.id, revision: workspace.draft.revision,
    name: '相册图片.jpg', size: image.byteLength, digest: 'a'.repeat(64),
    received: materialChunkBytes, draftCurrent: true, status: 'uploading',
  };
  let selectedDigest = 'b'.repeat(64);
  let manifest = '';
  let stagedPath;
  Object.assign(global.wx, {
    env: { USER_DATA_PATH: 'wxfile://clean' },
    getStorageSync: () => manifest,
    setStorageSync: (key, entries) => { manifest = entries; },
    chooseMedia: ({ sizeType, success }) => {
      assert.deepEqual(sizeType, ['original']);
      success({ tempFiles: [{ tempFilePath: 'temp.jpg' }] });
    },
    getFileSystemManager: () => ({
      getFileInfo: ({ filePath, digestAlgorithm, success }) => {
        assert.equal(filePath, 'temp.jpg');
        assert.equal(digestAlgorithm, 'sha256');
        success({ size: image.byteLength, digest: selectedDigest });
      },
      copyFile: ({ destPath, success }) => { stagedPath = destPath; success(); },
      readFile: ({ filePath, position, length, success }) => {
        assert.ok(stagedPath);
        assert.equal(filePath, stagedPath);
        success({ data: image.slice(position, position + length).buffer });
      },
      unlink: ({ filePath }) => { assert.equal(filePath, stagedPath); stagedPath = undefined; },
    }),
  });

  await login('same-account-on-clean-client', tokenA, workspace);
  let done = page.selectSection(tap({ section: 'materials' }));
  (await take('GET', '/materials', tokenA)).respond(200, { materials: [material] });
  await done;
  assert.equal(page.data.materialRows[0].local, false);

  const reselect = tap({ key: material.requestId, album: 'yes' });
  await page.selectMaterial(reselect);
  assert.match(page.data.error, /与原材料不匹配/);
  assert.equal(manifest, '');
  assert.equal(stagedPath, undefined);
  assertIdle();

  selectedDigest = material.digest;
  done = page.selectMaterial(reselect);
  (await take('GET', '/materials/saved-photo', tokenA)).respond(200, {
    material: { ...material, received: 2 * materialChunkBytes },
  });
  const last = await take('PUT', '/materials/saved-photo/chunks', tokenA);
  assert.equal(last.header['X-Material-Offset'], String(2 * materialChunkBytes));
  assert.deepEqual([...new Uint8Array(last.data)], [1, 2, 3, 4, 5]);
  last.respond(200, { material: { ...material, received: image.byteLength, status: 'ready' } });
  await done;
  assert.equal(page.data.materialRows[0].label, '已上传');
  assert.equal(page.data.materialRows[0].progress, 100);
  assert.deepEqual(manifest, []);
  assert.equal(stagedPath, undefined);
  assertIdle();
});

test('S5 customer sheet retains write identity on timeout and requires a new preview after a concurrent change', async () => {
  const { page, take, login, assertIdle } = setup();
  const workspace = data('客户甲', 1);
  const total = formal(workspace);
  const customer = total.trip.versions[0].customers[0];
  const sheetId = customer.id;
  const route = `/trips/${tripId}/sheets/${sheetId}`;
  const due = { due: 16400, paid: 0, remaining: 16400, excess: 0 };
  const zero = { due: 0, paid: 0, remaining: 0, excess: 0 };
  const sheet = {
    tripId, sheetId, customer: customer.customer, version: 1, statusRevision: 0, reviewed: false,
    orderCents: 16400, amounts: zero, lines: customer.items.map(item => ({ ...item, status: 'pending' })),
  };
  const ledger = { debts: [], receipts: [], remainingCents: 0, otherRemainingCents: 0 };
  const delivered = { ...sheet, statusRevision: 1, amounts: due, lines: sheet.lines.map(line => ({ ...line, status: 'delivered' })) };
  const reviewed = { ...delivered, reviewed: true };
  async function reads(details, includeTrip = true) {
    (await take('GET', route, tokenA)).respond(200, { sheet: details });
    (await take('GET', route + '/ledger', tokenA)).respond(200, { ledger });
    if (includeTrip) (await take('GET', `/trips/${tripId}`, tokenA)).respond(200, total);
  }

  await login('delivery-code', tokenA, { ...workspace, draftConfirmed: true, currentTrip: { id: tripId } });
  page.selectSection(tap({ section: 'delivery' }));
  let done = page.openSheet(tap({ tripId, sheetId }));
  await reads(sheet, false);
  await done;
  assert.equal(page.data.sheet.pending.length, 1);
  assert.equal(page.data.sheet.balance.due, '0.00');

  done = page.markDelivery(tap({ id: sheet.lines[0].id, status: 'delivered' }));
  const lost = await take('POST', route + '/delivery', tokenA);
  assert.equal(lost.data.lineId, sheet.lines[0].id);
  lost.timeout();
  await done;
  page.closeSheet();
  assert.equal(page.data.sheetTarget.sheetId, sheetId);
  assert.equal(page.data.sheetRetry, true);
  done = page.retrySheetWrite();
  (await take('POST', route + '/delivery', tokenA, lost.data)).respond(200, { sheet: delivered });
  await reads(delivered);
  await done;
  assert.equal(page.data.sheet.balance.due, '164.00');

  page.beginSheetAction(tap({ action: 'review' }));
  done = page.confirmReview();
  const review = await take('POST', route + '/review', tokenA);
  assert.equal(review.data.statusRevision, 1);
  review.respond(200, { sheet: reviewed });
  await reads(reviewed);
  await done;

  done = page.markDelivery(tap({ id: sheet.lines[0].id, status: 'pending' }));
  (await take('POST', route + '/delivery/preview', tokenA)).respond(200, {
    preview: { previewId: 'delivery-preview', before: due, after: zero },
  });
  await done;
  assert.deepEqual(page.data.changePreview.rows[0], { label: '应收', before: '164.00', after: '0.00' });
  assert.equal(page.data.sheet.reviewed, true);
  done = page.confirmSheetPreview();
  (await take('POST', route + '/delivery/confirm', tokenA)).respond(409,
    { error: 'delivery_changed', message: '配送状态已变化' });
  await done;
  assert.equal(page.data.changePreview, null);
  assert.equal(page.data.sheetNeedsRefresh, true);
  assert.match(page.data.error, /已变化/);
  done = page.closeSheet();
  (await take('GET', `/trips/${tripId}`, tokenA)).respond(200, {
    ...total, trip: { ...total.trip, statuses: { [sheet.lines[0].id]: 'delivered' } },
  });
  await done;
  assert.equal(page.data.sheetTarget, null);
  assert.equal(page.data.formal.statuses[sheet.lines[0].id], '已送达');
  assertIdle();
});

test('S5 page saves, previews and confirms by server, retries lost writes, restores same account', async () => {
  const { page, take, login, editName, assertIdle } = setup();
  const workspace = data('原记录');
  await login('fresh-code-1', tokenA, workspace);
  editName('A 的账本');
  let done = page.saveDraft();
  const lostSave = await take('PUT', `/drafts/${tripId}`, tokenA);
  const saved = data('A 的账本', 1);
  lostSave.timeout();
  await done;
  assert.equal(page.data.dirty, true);
  assert.match(page.data.error, /无法连接/);
  assert.equal(page.data.active.customer, 'A 的账本');

  done = page.saveDraft();
  const retriedSave = await take('PUT', `/drafts/${tripId}`, tokenA);
  assert.deepEqual(retriedSave.data, lostSave.data);
  retriedSave.respond(200, { draft: saved.draft });
  await done;
  assert.equal(page.data.dirty, false);
  assert.equal(page.data.draft.revision, 1);

  const result = formal(saved);
  done = page.showPreview();
  const request = await take('POST', '/trips/preview', tokenA);
  assert.equal(request.data.revision, 1);
  request.respond(200, { preview: { ...result.trip.versions[0], previewId: 'preview-a', choices: [null] } });
  await done;
  assert.equal(page.data.formal, null);
  assert.equal(page.data.preview.total, '164.00');

  done = page.confirmTrip();
  const firstConfirm = await take('POST', '/trips/confirm', tokenA);
  firstConfirm.timeout();
  await done;
  assert.equal(page.data.draftConfirmed, false);
  done = page.confirmTrip();
  (await take('POST', '/trips/confirm', tokenA, firstConfirm.data)).respond(200, result);
  await done;
  assert.equal(page.data.draftConfirmed, true);
  assert.equal(page.data.formal.total, '164.00');
  page.selectSection({ currentTarget: { dataset: { section: 'picking' } } });
  assert.equal(page.data.formal.picking[0].quantity, 2);

  done = page.logout();
  assert.equal(page.data.draft, null);
  assert.equal(page.data.formal, null);
  (await take('DELETE', '/session', tokenA)).respond(204);
  await done;
  await login('fresh-code-2', tokenB, { ...saved, draftConfirmed: true, currentTrip: { id: tripId, version: 1, totalCents: 16400 } });
  assert.equal(page.data.draft.id, tripId);
  assert.equal(page.data.draft.revision, 1);
  assert.equal(page.data.formal.customers[0].customer, 'A 的账本');
  assertIdle();
});

test('S5 ignores an old formal-trip response after logout and login as a different account', async () => {
  const { page, take, beginLogin, login, assertIdle } = setup();
  const a = data('账号 A');
  const { done: oldLogin } = await beginLogin('account-a', tokenA);
  (await take('GET', '/workspace', tokenA)).respond(200, { ...a, currentTrip: { id: tripId, version: 1, totalCents: 16400 } });
  const delayed = await take('GET', `/trips/${tripId}`, tokenA);
  const logout = page.logout();
  assert.equal(page.data.signedIn, false);
  assert.equal(page.data.draft, null);
  (await take('DELETE', '/session', tokenA)).respond(204);
  await logout;

  const b = data('账号 B');
  b.draft.id = 'c842c494-dcc2-4c41-8d6b-ef7a4864a5c4';
  await login('account-b', tokenB, b);
  delayed.respond(200, formal(a));
  await oldLogin;
  assert.equal(page.data.draft.id, b.draft.id);
  assert.equal(page.data.active.customer, '账号 B');
  assert.equal(page.data.formal, null);
  assert.equal(page.data.error, '');
  assert.doesNotMatch(JSON.stringify(page.data), /账号 A/);
  assertIdle();
});

test('S5 preserves the local edit and reads the server revision before retrying a conflicting save', async () => {
  const { page, take, login, editName, assertIdle } = setup();
  await login('account-a', tokenA, data('原版本'));
  editName('本机编辑');
  const firstSave = page.saveDraft();
  const old = await take('PUT', `/drafts/${tripId}`, tokenA);
  old.respond(409, { error: 'draft_changed', message: '草稿已更新' });
  (await take('GET', '/workspace', tokenA)).respond(200, data('另一部手机修改', 1));
  await firstSave;
  assert.equal(page.data.active.customer, '本机编辑');
  assert.equal(page.data.conflict.draft.customers[0].customer, '另一部手机修改');
  assert.equal(page.data.dirty, true);
  const confirmed = page.keepLocalDraft();
  const retry = await take('PUT', `/drafts/${tripId}`, tokenA);
  assert.notEqual(retry.data.requestId, old.data.requestId);
  assert.equal(retry.data.revision, 1);
  assert.equal(retry.data.customers[0].customer, '本机编辑');
  retry.respond(200, { draft: data('本机编辑', 2).draft });
  await confirmed;
  assert.equal(page.data.draft.revision, 2);
  assert.equal(page.data.conflict, null);
  assert.equal(page.data.dirty, false);
  assertIdle();
});

test('S5 keeps the screen clear if logout fails and retries with the retired token', async () => {
  const { page, take, login, assertIdle } = setup();
  await login('account-a', tokenA, data('账号 A'));
  const first = page.logout();
  (await take('DELETE', '/session', tokenA)).timeout();
  await first;
  assert.equal(page.data.revokeFailed, true);
  assert.equal(page.data.signedIn, false);
  assert.doesNotMatch(JSON.stringify(page.data), /账号 A/);
  const retry = page.retryLogout();
  (await take('DELETE', '/session', tokenA)).respond(401, { message: '请重新登录' });
  await retry;
  assert.equal(page.data.revokeFailed, false);
  assertIdle();
});

test('S6 workspace keeps failed text for retry and confirms only after draft review', async () => {
  const { page, take, login, assertIdle } = setup(true);
  const start = data('');
  start.draft.customers[0].items[0].price = '';
  await login('s6-code', tokenA, start);
  const text = '老王要两箱安井水饺500g';
  page.editOrderText(input({}, text));
  const failed = page.organizeText();
  const first = await take('POST', '/text-orders', tokenA);
  assert.equal(page.data.organizingText, true);
  assert.equal(first.data.text, text);
  first.respond(502, { message: '文字整理暂未完成' });
  await failed;
  assert.equal(page.data.orderText, text);
  assert.match(page.data.error, /未完成/);
  assert.deepEqual(page.data.draft, start.draft);

  const missing = data('老王', 1);
  missing.draft.customers[0].items[0].price = '';
  const retry = page.organizeText();
  (await take('POST', '/text-orders', tokenA, first.data)).respond(200, { draft: missing.draft });
  await retry;
  assert.equal(page.data.orderText, '');
  assert.deepEqual(page.data.textQuestions, []);
  assert.equal(page.data.form[0].pendingPrice, true);
  assert.equal(page.data.formal, null);

  const filled = data('老王', 2);
  page.editOrderText(input({}, '单价82元一箱'));
  const supplement = page.organizeText();
  const fill = await take('POST', '/text-orders', tokenA);
  assert.equal(fill.data.revision, 1);
  fill.respond(200, { draft: filled.draft });
  await supplement;
  assert.deepEqual(page.data.textQuestions, []);
  assert.equal(page.data.formal, null);

  const formalResult = formal(filled);
  const ready = page.showPreview();
  const request = await take('POST', '/trips/preview', tokenA);
  request.respond(200, { preview: { ...formalResult.trip.versions[0], previewId: 's6-preview', choices: [null] } });
  await ready;
  assert.equal(page.data.preview.total, '164.00');
  assert.equal(page.data.formal, null);

  const confirm = page.confirmTrip();
  (await take('POST', '/trips/confirm', tokenA)).respond(200, formalResult);
  await confirm;
  page.selectSection(tap({ section: 'picking' }));
  assert.equal(page.data.formal.picking[0].quantity, 2);
  page.selectSection(tap({ section: 'delivery' }));
  const stop = page.openSheet(tap({ tripId, sheetId: filled.draft.customers[0].id }));
  const sheet = await take('GET', `/trips/${tripId}/sheets/${filled.draft.customers[0].id}`, tokenA);
  sheet.respond(200, { sheet: { customer: '老王', orderCents: 16400, amounts: { due: 0, paid: 0, remaining: 0, excess: 0 },
    lines: [], tripId, sheetId: filled.draft.customers[0].id } });
  await stop;
  assert.equal(page.data.sheet.balance.due, '0.00');
  assertIdle();
});

test('S7c retries an image and fills its missing price with typed context and editable voice', async () => {
  const { page, take, login, assertIdle } = setup(true);
  const callbacks = {};
  Object.assign(wx, {
    getStorageSync: () => [],
    authorize: ({ success }) => success(),
    arrayBufferToBase64: bytes => Buffer.from(bytes).toString('base64'),
    getRecorderManager: () => ({
      onStart: listener => { callbacks.start = listener; },
      onStop: listener => { callbacks.stop = listener; },
      onError() {},
      onInterruptionBegin() {},
      start: () => callbacks.start(),
      stop: () => callbacks.stop({ tempFilePath: 'supplement.pcm', duration: 1000 }),
    }),
    getFileSystemManager: () => ({ readFile: ({ success }) => success({ data: new ArrayBuffer(32000) }) }),
  });
  const start = data('', 2);
  await login('s7-code', tokenA, start);
  const photo = { id: 'photo', requestId: 'upload', draftId: tripId, revision: 0, name: '订单.png',
    digest: 'a'.repeat(64), size: 60, received: 60, status: 'ready', draftCurrent: false, organized: false };
  const materials = [
    photo, { ...photo, id: 'previous-trip', requestId: 'old-upload', draftId: 'old-draft' },
    { ...photo, id: 'organized', requestId: 'done-upload', organized: true },
  ];
  const enter = page.selectSection(tap({ section: 'materials' }));
  (await take('GET', '/materials', tokenA)).respond(200, { materials });
  await enter;
  assert.deepEqual(page.data.materialRows.map(row => row.canOrganize), [true, false, false]);
  const event = tap({ id: photo.id });
  const failed = page.organizeImage(event);
  const request = await take('POST', '/image-orders', tokenA);
  assert.equal(request.data.revision, 2);
  assert.equal(request.data.materialId, photo.id);
  request.timeout();
  await failed;
  assert.equal(page.data.section, 'materials');
  assert.equal(page.data.materialRows[0].canOrganize, true);
  assert.deepEqual(page.data.draft, start.draft);

  const after = data('老王', 3).draft;
  after.customers[0].items[0].price = '';
  const retry = page.organizeImage(event);
  (await take('POST', '/image-orders', tokenA, request.data)).respond(200, { draft: after });
  await retry;
  assert.equal(page.data.section, 'draft');
  assert.deepEqual(page.data.textQuestions, []);
  assert.equal(page.data.form[0].pendingPrice, true);
  assert.deepEqual(page.data.draft, after);

  page.editOrderText(input({}, '老王的安井水饺'));
  const record = page.recordOrderVoice();
  page.stopOrderVoice();
  const voice = await take('POST', `/drafts/${tripId}/transcription`, tokenA);
  assert.equal(voice.header['X-Draft-Revision'], '3');
  voice.respond(200, { draftId: tripId, revision: 3, text: '每箱八十元' });
  await record;
  assert.equal(page.data.orderText, '老王的安井水饺\n每箱八十元');
  assert.deepEqual(page.data.draft, after);
  page.editOrderText(input({}, '老王的安井水饺\n每箱八十二元'));
  const supplement = page.organizeText();
  const submit = await take('POST', '/text-orders', tokenA);
  assert.equal(submit.data.revision, 3);
  assert.equal(submit.data.text, '老王的安井水饺\n每箱八十二元');
  submit.respond(200, { draft: data('老王', 4).draft });
  await supplement;
  assert.deepEqual(page.data.textQuestions, []);
  assert.equal(page.data.orderText, '');
  assert.equal(page.data.formal, null);
  assertIdle();
});

test('S7c refreshes stale material requests and clears inputs when a second session starts the next trip', async () => {
  const { page, take, login, assertIdle } = setup(true);
  wx.getStorageSync = () => [];
  const start = data('老王', 1);
  const newer = data('老王', 2);
  newer.draft.customers[0].items[0].quantity = '3';
  await login('s7c-code', tokenA, start);
  const supplement = '老王的安井水饺，每箱82元';
  page.editOrderText(input({}, supplement));
  const delayed = page.organizeText();
  (await take('POST', '/text-orders', tokenA)).respond(409, { error: 'draft_changed' });
  (await take('GET', '/workspace', tokenA)).respond(200, newer);
  await delayed;
  assert.equal(page.data.draft.customers[0].items[0].quantity, '3');
  assert.equal(page.data.orderText, supplement);
  assert.match(page.data.error, /核对最新明细后重试/);
  assertIdle();

  const photo = { id: 'photo', requestId: 'upload', draftId: tripId, revision: 1, name: '订单.png',
    digest: 'a'.repeat(64), size: 60, received: 60, status: 'ready', draftCurrent: false, organized: false };
  const enter = page.selectSection(tap({ section: 'materials' }));
  (await take('GET', '/materials', tokenA)).respond(200, { materials: [photo] });
  await enter;
  const image = page.organizeImage(tap({ id: photo.id }));
  (await take('POST', '/image-orders', tokenA)).respond(404, { error: 'draft_not_found' });
  const next = data('');
  next.draft.id = '1bc26b68-32b6-48d5-b4fc-e82bed6aaea9';
  next.currentTrip = { id: tripId, version: 1, totalCents: 24600 };
  (await take('GET', '/workspace', tokenA)).respond(200, next);
  (await take('GET', `/trips/${tripId}`, tokenA)).respond(200, formal(newer));
  (await take('GET', '/materials', tokenA)).respond(200, { materials: [photo] });
  await image;
  assert.deepEqual(page.data.draft, next.draft);
  assert.equal(page.data.orderText, '');
  assert.equal(page.data.materialRows[0].canOrganize, false);
  assert.match(page.data.error, /已切换到新一趟/);
  assertIdle();
});

test('S7b handles permission, interruption and retry before submitting editable voice text', async () => {
  const { page, take, login, assertIdle } = setup(true);
  const start = data('老王', 2);
  const callbacks = {};
  const audio = Uint8Array.from([253, 255, 17, 0, 7, 0]).buffer;
  let allowed = false;
  let stopCount = 0;
  Object.assign(wx, {
    authorize({ scope, success, fail }) {
      assert.equal(scope, 'scope.record');
      if (allowed) success();
      else fail();
    },
    openSetting({ success }) {
      allowed = true;
      success({ authSetting: { 'scope.record': true } });
    },
    arrayBufferToBase64: bytes => Buffer.from(bytes).toString('base64'),
    getRecorderManager: () => ({
      onStart: listener => { callbacks.start = listener; },
      onStop: listener => { callbacks.stop = listener; },
      onError: listener => { callbacks.error = listener; },
      onInterruptionBegin: listener => { callbacks.interrupt = listener; },
      start(options) {
        assert.equal(options.format, 'PCM');
        assert.equal(options.numberOfChannels, 1);
        assert.equal(options.sampleRate, 16000);
        callbacks.start();
      },
      stop() {
        stopCount += 1;
        callbacks.stop({ tempFilePath: 'voice.pcm', duration: 1000 });
      },
    }),
    getFileSystemManager: () => ({
      readFile: ({ filePath, success }) => {
        assert.equal(filePath, 'voice.pcm');
        success({ data: audio });
      },
    }),
  });
  await login('s7b-code', tokenA, start);
  page.editOrderText(input({}, '老王的订单'));
  await page.recordOrderVoice();
  assert.equal(page.data.voicePermission, true);
  assert.match(page.data.error, /麦克风/);
  page.openVoiceSettings();
  assert.equal(page.data.voicePermission, false);

  const interrupted = page.recordOrderVoice();
  assert.equal(page.data.voicePhase, 'recording');
  callbacks.interrupt();
  await interrupted;
  assert.equal(stopCount, 1);
  assert.match(page.data.error, /已中断/);
  assertIdle();

  const failed = page.recordOrderVoice();
  page.stopOrderVoice();
  const first = await take('POST', `/drafts/${tripId}/transcription`, tokenA);
  const wave = Buffer.from(first.data.wave, 'base64');
  assert.equal(wave.toString('ascii', 0, 4), 'RIFF');
  assert.equal(wave.readUInt32LE(4), wave.length - 8);
  assert.equal(wave.toString('ascii', 8, 16), 'WAVEfmt ');
  assert.equal(wave.readUInt32LE(16), 16);
  assert.equal(wave.readUInt16LE(20), 1);
  assert.equal(wave.readUInt16LE(22), 1);
  assert.equal(wave.readUInt32LE(24), 16000);
  assert.equal(wave.readUInt16LE(34), 16);
  assert.equal(wave.toString('ascii', 36, 40), 'data');
  assert.equal(wave.readUInt32LE(40), audio.byteLength);
  assert.deepEqual(wave.subarray(44), Buffer.from(audio));
  assert.equal(first.header['Content-Type'], 'application/json');
  assert.equal(first.header['X-Draft-Revision'], '2');
  first.respond(502, { message: '语音转写暂未完成' });
  await failed;
  assert.equal(page.data.voiceRetry, true);
  assert.equal(page.data.orderText, '老王的订单');

  const retry = page.retryOrderVoice();
  (await take('POST', `/drafts/${tripId}/transcription`, tokenA, first.data))
    .respond(200, { draftId: tripId, revision: 2, text: '两箱安井水饺，每箱八十元' });
  await retry;
  assert.equal(page.data.voiceRetry, false);
  assert.equal(page.data.orderText, '老王的订单\n两箱安井水饺，每箱八十元');
  assert.deepEqual(page.data.draft, start.draft);
  assertIdle();
  page.editOrderText(input({}, '老王两箱安井水饺，每箱八十二元'));
  const organized = page.organizeText();
  const text = await take('POST', '/text-orders', tokenA);
  assert.equal(text.data.text, '老王两箱安井水饺，每箱八十二元');
  text.respond(200, { draft: data('老王', 3).draft });
  await organized;
  assert.equal(page.data.formal, null);

  const localItem = page.data.active.items[0];
  page.editItem(input({ id: localItem.id, field: 'quantity' }, '7'));
  const conflict = page.recordOrderVoice();
  page.stopOrderVoice();
  (await take('POST', `/drafts/${tripId}/transcription`, tokenA)).respond(409, { error: 'draft_changed' });
  const newer = data('老王', 4);
  newer.draft.customers[0].items[0].quantity = '3';
  (await take('GET', '/workspace', tokenA)).respond(200, newer);
  await conflict;
  assert.equal(page.data.active.items[0].quantity, '7');
  assert.equal(page.data.dirty, true);
  assert.equal(page.data.voiceRetry, false);
  assert.deepEqual(page.data.conflict, newer);
  await page.useSavedDraft();
  assert.equal(page.data.active.items[0].quantity, '3');

  const hidden = page.recordOrderVoice();
  page.onHide();
  await hidden;
  assert.match(page.data.error, /已中断/);
  const late = page.recordOrderVoice();
  page.stopOrderVoice();
  const request = await take('POST', `/drafts/${tripId}/transcription`, tokenA);
  const logout = page.logout();
  (await take('DELETE', '/session', tokenA)).respond(204);
  await logout;
  await login('next-login', tokenB, data('新账号'));
  request.respond(200, { draftId: tripId, revision: 4, text: '旧账号录音' });
  await late;
  assert.equal(page.data.orderText, '');
  assert.equal(page.data.voiceRetry, false);
  assertIdle();
});

test('delivery MVP shows unpriced totals and edits existing lines with a retry before locking', async () => {
  const { previewTrip, statusesFor, pickingList } = require('../code/dist/core/trips');
  const { deliveryLines, deliverySummary } = require('../code/dist/core/delivery-execution');
  const { page, take, login, assertIdle } = setup(true);
  const workspace = data('王记');
  const customer = workspace.draft.customers[0];
  const first = customer.items[0];
  Object.assign(first, { quantity: '5', brand: '', specification: '', price: null });
  customer.items.push({ ...first, id: 'wont-receive', product: '馄饨', quantity: '1' },
    { ...first, id: 'priced', product: '包子', quantity: '2', price: '1.23' });
  const summary = previewTrip(workspace.draft, true);
  const [issued] = summary.customers;
  const result = { trip: { id: tripId, origin: 's2', versions: [{ ...summary, version: 1, savedAt: '2026-11-18T00:00:00Z' }],
    statuses: statusesFor(summary.customers, 'pending'), statusRevision: 0 },
  picking: pickingList(summary.customers) };
  await login('flexible-code', tokenA, workspace);
  assert.equal(page.data.form[0].pendingPrice, true);
  const showing = page.showPreview();
  (await take('POST', '/trips/preview', tokenA)).respond(200, { preview: { ...summary, previewId: 'test-preview', choices: [null] } });
  await showing;
  assert.match(page.data.preview.totalLabel, /已算金额 ¥2.46.*含 2 项待补价/);
  assert.equal(page.data.preview.customers[0].items[0].priceLabel, '待补价');
  assert.equal(page.data.preview.customers[0].items[0].amountLabel, '待补价');
  assert.equal(page.data.preview.customers[0].items[0].productLabel, '水饺');
  const confirming = page.confirmTrip();
  (await take('POST', '/trips/confirm', tokenA)).respond(200, result);
  await confirming;
  const route = `/trips/${tripId}/sheets/${customer.id}`;
  const sheet = (edits, statusRevision, reviewed = false) => {
    const lines = deliveryLines(issued, edits);
    const execution = deliverySummary(lines);
    const due = reviewed ? execution.totalCents : 0;
    return { sheet: { tripId, sheetId: customer.id, customer: customer.customer, reviewed, deliveryCompleted: reviewed,
      version: 1, statusRevision, orderCents: issued.totalCents, execution,
      amounts: { due, remaining: due, paid: 0, excess: 0 },
      lines: lines.map(line => ({ ...line, status: reviewed && line.receivedQuantity > 0 ? 'delivered' : 'pending' })) } };
  };
  page.selectSection(tap({ section: 'delivery' }));
  const opening = page.openSheet(tap({ tripId, sheetId: customer.id }));
  (await take('GET', route, tokenA)).respond(200, sheet({}, 0));
  await opening;
  const blocked = page.completeDelivery();
  (await take('POST', route + '/delivery/complete', tokenA)).respond(409, {
    error: 'delivery_price_required', message: '请先补填单价：水饺、馄饨',
  });
  await blocked;
  assert.match(page.data.error, /水饺、馄饨/);
  assert.equal(page.data.sheetNeedsRefresh, false);

  page.beginFieldEdit(tap({ id: first.id }));
  page.editDeliveryField(input({ field: 'price' }, '12.34'));
  page.toggleDeliveryRememberPrice();
  assert.equal(page.data.fieldEdit.rememberRegular, true);
  page.clearDeliveryPrice();
  assert.equal(page.data.fieldEdit.price, '');
  assert.equal(page.data.deliveryPriceFocus, true, '清空后保持输入焦点');
  assert.equal(page.data.fieldEdit.rememberRegular, false, '清空单价同时取消记住熟客价');
  page.onDeliveryPriceBlur();
  assert.equal(page.data.deliveryPriceFocus, false);

  page.editDeliveryField(input({ field: 'receivedQuantity' }, '3'));
  page.editDeliveryField(input({ field: 'price' }, '12.34'));
  const saving = page.saveFieldEdit();
  const submitted = await take('POST', route + '/delivery/line', tokenA);
  assert.equal(submitted.data.receivedQuantity, '3');
  submitted.timeout();
  await saving;
  assert.equal(page.data.sheetRetry, true);
  const edits = { [first.id]: { receivedQuantity: 3, unitPriceCents: 1234 } };
  const retry = page.retrySheetWrite();
  (await take('POST', route + '/delivery/line', tokenA, submitted.data)).respond(200, sheet(edits, 1));
  (await take('GET', route, tokenA)).respond(200, sheet(edits, 1));
  (await take('GET', `/trips/${tripId}`, tokenA)).respond(200, { ...result, deliveryEdits: edits });
  await retry;
  assert.equal(page.data.sheet.lines[0].originalQuantity, '5');
  assert.equal(page.data.sheet.lines[0].receivedQuantity, 3);
  assert.match(page.data.sheet.executionLabel, /¥39.48.*含 1 项待补价/);
  assert.deepEqual(page.data.formal.picking, result.picking);

  page.beginFieldEdit(tap({ id: 'wont-receive' }));
  page.editDeliveryField(input({ field: 'receivedQuantity' }, '0'));
  const rejectLine = page.saveFieldEdit();
  const saveZero = await take('POST', route + '/delivery/line', tokenA);
  assert.equal(saveZero.data.price, null);
  edits['wont-receive'] = { receivedQuantity: 0, unitPriceCents: null };
  saveZero.respond(200, sheet(edits, 2));
  (await take('GET', route, tokenA)).respond(200, sheet(edits, 2));
  (await take('GET', `/trips/${tripId}`, tokenA)).respond(200, { ...result, deliveryEdits: edits });
  await rejectLine;
  assert.equal(page.data.sheet.lines[1].amountLabel, '¥0.00');
  const completing = page.completeDelivery();
  const lock = await take('POST', route + '/delivery/complete', tokenA);
  assert.equal(lock.data.statusRevision, 2);
  lock.respond(200, sheet(edits, 3, true));
  (await take('GET', route, tokenA)).respond(200, sheet(edits, 3, true));
  (await take('GET', `/trips/${tripId}`, tokenA)).respond(200, { ...result, deliveryEdits: edits });
  await completing;
  assert.equal(page.data.sheet.balance.due, '39.48');
  assert.equal(page.data.sheet.deliveryCompleted, true);
  page.beginFieldEdit(tap({ id: first.id }));
  assert.equal(page.data.fieldEdit, null);

  const sheetWxml = require('node:fs').readFileSync(require.resolve('../code/dist/pages/workspace/sheet.wxml'), 'utf8');
  assert.ok(sheetWxml.includes('catchtap="clearDeliveryPrice"'));
  assert.ok(sheetWxml.includes('cursor-spacing="28"'));
  assert.ok(sheetWxml.includes('focus="{{deliveryPriceFocus}}"'));
  assert.ok(sheetWxml.includes('bindconfirm="saveFieldEdit"'));
  assertIdle();
});

test('手动改订单只在配送 MVP 清空明确选中的字段，计价单位变更时清掉旧价', async () => {
  for (const mvp of [true, false]) {
    const { page, login, assertIdle } = setup(mvp);
    const workspace = data('王记');
    const { id, unit } = workspace.draft.customers[0].items[0];
    await login('manual-form', tokenA, workspace);
    const line = () => page.data.active.items[0];
    page.setData({ busy: true });
    page.clearManualField(tap({ id, field: 'price' }));
    assert.equal(line().price, '82');
    assert.equal(page.data.dirty, false);
    page.setData({ busy: false });
    page.editItem(input({ id, field: 'unit' }, unit));
    assert.equal(line().price, '82', '同单位不应清价');
    page.editItem(input({ id, field: 'unit' }, '袋'));
    assert.equal(line().price, mvp ? '' : '82');
    assert.equal(page.data.form[0].pendingPrice, mvp);
    page.editItem(input({ id, field: 'price' }, '6.5'));
    page.clearManualField(tap({ id, field: 'unit' }));
    assert.equal(line().price, mvp ? '' : '6.5');
    assert.equal(line().unit, mvp ? '' : '袋');
    assert.equal(line().quantity, '2');
    page.clearManualField(tap({ id: page.data.active.id, field: 'customer' }));
    assert.equal(page.data.active.customer, mvp ? '' : '王记');
    assertIdle();
  }
});

test('手动表单全缺价只显示待补价，预览中清除键不能修改草稿', async () => {
  const { previewTrip } = require('../code/dist/core/trips');
  const { page, take, login, assertIdle } = setup(true);
  const workspace = data('王记');
  const line = workspace.draft.customers[0].items[0];
  line.price = null;
  await login('unpriced', tokenA, workspace);
  const showing = page.showPreview();
  const preview = { ...previewTrip(workspace.draft, true), previewId: 'unpriced', choices: [null] };
  (await take('POST', '/trips/preview', tokenA)).respond(200, { preview });
  await showing;
  assert.equal(page.data.preview.totalLabel, '待补价');
  assert.equal(page.data.preview.customers[0].totalLabel, '待补价');
  assert.equal(page.data.preview.customers[0].pendingPrices, 1);
  assert.equal(page.data.preview.customers[0].allPending, true);
  page.clearManualField(tap({ id: line.id, field: 'quantity' }));
  assert.equal(page.data.active.items[0].quantity, '2');
  assert.equal(page.data.dirty, false);
  assertIdle();
});

test('配送 MVP 使用全局按钮、等宽数字、独立清空热区和令牌描边，S5 保留旧模板', () => {
  const read = file => require('node:fs').readFileSync(require.resolve('../code/dist/pages/workspace/' + file), 'utf8');
  const form = read('index.wxml');
  assert.match(form, /wx:elif="\{\{!deliveryMvp\}\}" class="session-actions"/);
  assert.match(form, /wx:else is="edit-lines"/);
  assert.match(form, /deliveryMvp \? 'btn-primary' : 'primary'[^>]+bindtap="confirmTrip"/);
  assert.match(form, /deliveryMvp \? 'btn-secondary' : ''[^>]+bindtap="backToEdit"/);
  assert.match(form, /field-input [^>]*field.type !== 'text' \? 'num'/);
  assert.match(form, /class="subtotal num"/);
  assert.match(form, /catchtap="clearManualField"\s+class="[^"]*input-clear-pill[^"]*input-clear-btn/);
  assert.doesNotMatch(read('voice.wxml'), /size="mini"|class="primary"/);
  const styles = read('index.wxss');
  assert.match(styles, /\.order-text \{[^}]*var\(--hairline-strong\)[^}]*var\(--radius-sm\)/);
  assert.match(styles, /\.price-input-box > input \{[^}]*padding: 0 156rpx/);
});

test('送货与历史共享视图按实收明细区分全缺价、零元且部分缺价、真实零元', () => {
  const { previewTrip, statusesFor, pickingList } = require('../code/dist/core/trips');
  const { deliveryLines, deliverySummary } = require('../code/dist/core/delivery-execution');
  const { formalTripView } = require('../code/dist/pages/workspace/trip-view');
  const { sheetView } = require('../code/dist/pages/workspace/sheet-view');
  const { draft } = data('王记');
  const items = draft.customers[0].items;
  items[0].price = null;
  items.push({ ...items[0], id: 'other', product: '包子' });
  const summary = previewTrip(draft, true);
  const [shop] = summary.customers;
  const trip = { id: tripId, versions: [{ ...summary, version: 1 }], statuses: statusesFor(summary.customers, 'pending') };
  const deliveryEdits = {};
  for (const missing of [2, 1, 0]) {
    if (missing < 2) deliveryEdits[items[missing].id] = { receivedQuantity: 0, unitPriceCents: null };
    const lines = deliveryLines(shop, deliveryEdits);
    const sheet = sheetView({ lines, execution: deliverySummary(lines), reviewed: false, orderCents: 0,
      amounts: { due: 0, paid: 0, remaining: 0, excess: 0 } });
    const formal = formalTripView({ trip, deliveryEdits, picking: pickingList(summary.customers) });
    const [row] = formal.deliveryRows;
    for (const flag of [sheet.allPending, row.pendingPriceOnly, formal.deliveryAllPending]) assert.equal(flag, missing === 2);
    for (const count of [sheet.pendingCount, row.pendingPrices, formal.deliveryPendingCount]) assert.equal(count, missing);
    for (const amount of [sheet.dueDisplay, row.dueLabel, formal.deliveryTotalAmount]) {
      assert.equal(amount, missing === 2 ? '待补价' : '¥0.00');
    }
    for (const label of [sheet.executionLabel, row.totalLabel]) {
      assert.equal(label, ['预计应收 ¥0.00', '已算金额 ¥0.00 · 含 1 项待补价', '待补价'][missing]);
    }
    if (missing === 1) {
      assert.equal(sheet.dueTitle, '已算金额');
      assert.equal(row.amountTitle, '已算金额');
      assert.equal(formal.deliveryTotalTitle, '已算金额');
      assert.deepEqual(sheet.lines.map(line => line.amountLabel), ['待补价', '¥0.00']);
    }
  }
});
