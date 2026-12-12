const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { createHash, randomBytes, randomUUID } = require('node:crypto');
const { mkdtemp, readFile, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { resolve } = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');
const { Pool } = require('pg');
const { migrate } = require('../../code/server-dist/server/migrate');
const { requireApplicationRole } = require('../../code/server-dist/server/database');
const { startLocalServer } = require('../../code/server-dist/server/main');
const { configuredAdminToken } = require('../../code/server-dist/server/admin');
const { textPrompt } = require('../../code/server-dist/server/text-model');
const { deliveryTools } = require('../../code/server-dist/server/agent/delivery-model');

const pause = ms => new Promise(done => setTimeout(done, ms));

function adminUrl() {
  const url = new URL(process.env.DISPATCH_TEST_ADMIN_URL);
  assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname), 'The test cluster must be local');
  assert.notEqual(url.pathname, '/dispatch_local');
  return url;
}

async function ensureSharedRole(admin) {
  const hasRole = async () => (await admin.query("SELECT 1 FROM pg_roles WHERE rolname = 'dispatch_app'")).rowCount > 0;
  if (await hasRole()) return;

  await pause(400);
  const deadline = Date.now() + 5000;
  while (!(await hasRole())) {
    const { rowCount: peers } = await admin.query("SELECT 1 FROM pg_database WHERE datname LIKE 'dispatch_test_%'");
    if (!peers || Date.now() >= deadline) break;
    await pause(30);
  }
  if (await hasRole()) return;

  try {
    await admin.query('CREATE ROLE dispatch_app NOLOGIN');
  } catch (error) {
    if (error.constraint !== 'pg_authid_rolname_index' && error.code !== '42710') throw error;
  }
}

async function isolatedDatabase(t) {
  const url = adminUrl();
  const name = `dispatch_test_${randomBytes(8).toString('hex')}`;
  const password = randomBytes(24).toString('hex');
  const admin = new Pool({ connectionString: url.href, connectionTimeoutMillis: 5000 });
  let db;
  t.after(async () => {
    try {
      await db?.end();
      await admin.query(`DROP DATABASE IF EXISTS ${name}`);
      await admin.query(`DROP ROLE IF EXISTS ${name}`);
    } finally {
      await admin.end();
    }
  });
  await ensureSharedRole(admin);
  await admin.query(`CREATE DATABASE ${name} TEMPLATE template0`);
  await admin.query(`CREATE ROLE ${name} LOGIN PASSWORD '${password}'`);
  url.pathname = `/${name}`;
  db = new Pool({ connectionString: url.href, connectionTimeoutMillis: 5000 });
  try {
    await migrate(db);
  } catch (error) {
    if (error.constraint !== 'pg_authid_rolname_index' && error.code !== '42710') throw error;
    const { rowCount } = await admin.query("SELECT 1 FROM pg_roles WHERE rolname = 'dispatch_app'");
    if (!rowCount) throw error;
    await migrate(db);
  }
  await admin.query(`GRANT dispatch_app TO ${name}`);
  url.username = name;
  url.password = password;
  const probe = new Pool({ connectionString: url.href, connectionTimeoutMillis: 5000 });
  try {
    await requireApplicationRole(probe);
  } finally {
    await probe.end();
  }
  return { name, admin, appUrl: url.href, owner: db };
}

async function start(db, options = {}) {
  const pool = new Pool({ connectionString: db.appUrl, connectionTimeoutMillis: 5000 });
  let server;
  try {
    server = await startLocalServer(pool, 0, undefined, options.textModel, options.imageModel, undefined,
      options.agentModel, options.intentModel, options.deliveryModel, options.adminToken);
  } catch (error) {
    await pool.end();
    throw error;
  }
  const origin = `http://127.0.0.1:${server.address().port}`;
  return {
    origin,
    async request(path, { method = 'GET', token, authorization, body, chunk, offset } = {}) {
      const headers = {};
      if (token) headers.authorization = `Bearer ${token}`;
      if (authorization) headers.authorization = authorization;
      if (body !== undefined) headers['content-type'] = 'application/json';
      if (chunk) {
        headers['content-type'] = 'application/octet-stream';
        if (offset !== undefined) headers['x-material-offset'] = String(offset);
      }
      const response = await fetch(origin + path, {
        method, headers, body: chunk ?? (body === undefined ? undefined : JSON.stringify(body)),
      });
      const raw = response.status === 204 ? '' : await response.text();
      const json = (response.headers.get('content-type') || '').includes('application/json');
      return { status: response.status, headers: response.headers,
        data: json && raw ? JSON.parse(raw) : raw };
    },
    async stop() {
      const closed = new Promise((resolveClose, reject) => server.close(error => error ? reject(error) : resolveClose()));
      server.closeIdleConnections();
      try { await closed; } finally { await pool.end(); }
    },
  };
}

function materialInput(draft, payload, requestId) {
  return { draftId: draft.id, revision: draft.revision, requestId, name: 's7d-unpriced-order.png',
    size: payload.length, digest: createHash('sha256').update(payload).digest('hex') };
}

function agentInput(draft, text, materialIds = []) {
  return { draftId: draft.id, revision: draft.revision, text, materialIds, requestId: randomUUID() };
}

async function login(api, account) {
  const result = await api.request('/v1/session/development', { method: 'POST', body: { account } });
  assert.equal(result.status, 201);
  return result.data.token;
}

async function read(api, token) {
  const result = await api.request('/v1/workspace', { token });
  assert.equal(result.status, 200);
  return result.data.draft;
}

async function waitForAgent(api, token, id) {
  const events = [];
  let after = 0;
  const started = Date.now();
  while (Date.now() - started < 65_000) {
    const { status, data } = await api.request(`/v1/agent/turns/${id}/events?after=${after}`, { token });
    assert.equal(status, 200);
    events.push(...data.events);
    after = events.at(-1)?.seq ?? 0;
    if (data.status !== 'running') return { ...data, events };
    await pause(120);
  }
  assert.fail('agent turn did not finish');
}

function toolReply(name, args) {
  return { role: 'assistant', content: null, tool_calls: [
    { id: randomUUID(), type: 'function', function: { name, arguments: JSON.stringify(args) } },
  ] };
}

async function writeSnapshot(db) {
  const { rows: [row] } = await db.owner.query(`SELECT
    (SELECT jsonb_agg(jsonb_build_object('account', account_id, 'revision', draft_revision) ORDER BY account_id)
      FROM dispatch.workspaces) AS workspaces,
    (SELECT jsonb_agg(jsonb_build_object('account', account_id, 'id', id, 'revision', status_revision) ORDER BY account_id, id)
      FROM dispatch.trips) AS trips,
    (SELECT count(*)::int FROM dispatch.request_results) AS "requestResults",
    (SELECT count(*)::int FROM dispatch.agent_events) AS "agentEvents",
    (SELECT count(*)::int FROM dispatch.materials) AS materials`);
  return row;
}

function adminAuth(token) {
  return `Bearer ${token}`;
}

async function importCatalogRows(db, accountId, rows) {
  const importId = randomUUID();
  await db.owner.query('INSERT INTO dispatch.catalog_imports (account_id, id, sha256) VALUES ($1, $2, $3)',
    [accountId, importId, randomBytes(32)]);
  const productIds = new Map();
  for (const row of rows) {
    let productId = productIds.get(row.productCode);
    if (!productId) {
      productId = randomUUID();
      productIds.set(row.productCode, productId);
      await db.owner.query(`INSERT INTO dispatch.catalog_products
        (account_id, id, product_code, category, product, brand, import_id)
        VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [accountId, productId, row.productCode, row.category, row.product, row.brand, importId]);
    }
    await db.owner.query(`INSERT INTO dispatch.catalog_variants
      (account_id, id, product_id, variant_code, packaging, flavor_or_grade, canonical_spec, unit, price_cents, status, import_id)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
    [accountId, randomUUID(), productId, row.variantCode, row.packaging ?? '', row.flavorOrGrade ?? null,
      row.specification, row.unit ?? null, row.priceCents, row.status, importId]);
    for (const alias of row.aliases ?? []) {
      await db.owner.query(`INSERT INTO dispatch.catalog_aliases (account_id, product_id, normalized_alias, alias)
        VALUES ($1, $2, $3, $4)`, [accountId, productId, `product:${alias}`, alias]);
    }
  }
  return importId;
}

test('admin token configuration requires at least 16 characters', () => {
  assert.equal(configuredAdminToken({}), undefined);
  assert.equal(configuredAdminToken({ DISPATCH_ADMIN_TOKEN: '   ' }), undefined);
  assert.equal(configuredAdminToken({ DISPATCH_ADMIN_TOKEN: ' 0123456789abcdef ' }), '0123456789abcdef');
  assert.throws(() => configuredAdminToken({ DISPATCH_ADMIN_TOKEN: 'short-token' }),
    /DISPATCH_ADMIN_TOKEN 长度须不少于 16 位/);
});

test('admin routes are closed by default and protect read-only APIs with a token', { timeout: 30_000 }, async t => {
  const db = await isolatedDatabase(t);
  const closed = await start(db);
  try {
    for (const path of ['/admin', '/admin/api/accounts', '/admin/api/prompts']) {
      const result = await closed.request(path);
      assert.equal(result.status, 404, path);
      assert.equal(result.data.error, 'not_found');
    }
  } finally {
    await closed.stop();
  }

  const token = 'test-admin-token-0123456789';
  const api = await start(db, { adminToken: token });
  try {
    const page = await api.request('/admin');
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-type'), /^text\/html; charset=utf-8$/);
    assert.equal(page.headers.get('cache-control'), 'no-store');
    const csp = page.headers.get('content-security-policy');
    assert.match(csp, /default-src 'none'/);
    assert.match(csp, /script-src 'unsafe-inline'/);
    assert.match(csp, /img-src 'self' blob: data:/);
    assert.match(csp, /connect-src 'self'/);
    assert.equal((await api.request('/admin', { method: 'POST' })).status, 405);

    const noAuth = await api.request('/admin/api/accounts');
    assert.equal(noAuth.status, 401);
    assert.equal(noAuth.data.error, 'admin_auth_required');
    assert.equal((await api.request('/admin/api/prompts', { authorization: adminAuth('wrong-token-0123456789') })).status, 401);
    assert.equal((await api.request('/admin/api/prompts', { authorization: adminAuth(token), method: 'POST' })).status, 405);

    const accounts = await api.request('/admin/api/accounts', { authorization: adminAuth(token) });
    assert.equal(accounts.status, 200);
    assert.deepEqual(accounts.data, { accounts: [] });
    const prompts = await api.request('/admin/api/prompts', { authorization: adminAuth(token) });
    assert.equal(prompts.status, 200);
    assert.equal(prompts.data.prompts.length, 7);
  } finally {
    await api.stop();
  }
});

test('admin scopes tolerate unfinished draft values and keep full missing prices honest', { timeout: 30_000 }, async t => {
  const db = await isolatedDatabase(t);
  const token = 'admin-dirty-draft-token-0123456789';
  const api = await start(db, { adminToken: token });
  try {
    const tokenA = await login(api, 'a');
    const draftA = await read(api, tokenA);
    const blankId = randomUUID();
    const invalidId = randomUUID();
    const missingId = randomUUID();
    const saveA = await api.request(`/v1/drafts/${draftA.id}`, { method: 'PUT', token: tokenA, body: {
      requestId: randomUUID(), revision: draftA.revision,
      customers: [{ id: randomUUID(), customer: '草稿客户', items: [
        { id: blankId, product: '', brand: '', specification: '', unit: '箱', quantity: '', price: null },
        { id: invalidId, product: '水饺', brand: '安井', specification: '500g', unit: '箱', quantity: '2', price: '82.' },
        { id: missingId, product: '春卷', brand: '安井', specification: '500g', unit: '袋', quantity: '3', price: null },
      ] }],
    } });
    assert.equal(saveA.status, 200, JSON.stringify(saveA.data));

    const tokenB = await login(api, 'b');
    const draftB = await read(api, tokenB);
    const saveB = await api.request(`/v1/drafts/${draftB.id}`, { method: 'PUT', token: tokenB, body: {
      requestId: randomUUID(), revision: draftB.revision,
      customers: [{ id: randomUUID(), customer: '全缺价客户', partyId: null, items: [
        { id: randomUUID(), product: '汤圆', brand: '安井', specification: '500g', unit: '箱', quantity: '2', price: null },
      ] }],
    } });
    assert.equal(saveB.status, 200, JSON.stringify(saveB.data));
    const unpriced = saveB.data.draft;
    const preview = await api.request('/v1/trips/preview', { method: 'POST', token: tokenB,
      body: { draftId: unpriced.id, revision: unpriced.revision, requestId: randomUUID() } });
    assert.equal(preview.status, 200, JSON.stringify(preview.data));
    const confirmed = await api.request('/v1/trips/confirm', { method: 'POST', token: tokenB,
      body: { previewId: preview.data.preview.previewId, requestId: randomUUID() } });
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.data));

    const { rows: [accountA] } = await db.owner.query(
      "SELECT id FROM dispatch.accounts WHERE identity_provider = 'development' AND identity_subject = 'a'");
    const { rows: [accountB] } = await db.owner.query(
      "SELECT id FROM dispatch.accounts WHERE identity_provider = 'development' AND identity_subject = 'b'");
    const before = await writeSnapshot(db);
    const auth = adminAuth(token);

    const draftScope = await api.request(`/admin/api/accounts/${accountA.id}/scopes/${draftA.id}`, { authorization: auth });
    assert.equal(draftScope.status, 200, JSON.stringify(draftScope.data));
    assert.equal(draftScope.data.document.type, 'draft');
    assert.equal(draftScope.data.document.dueCents, 0);
    assert.equal(draftScope.data.document.pendingPrices, 2);
    const lines = draftScope.data.document.customers[0].lines;
    const blank = lines.find(line => line.id === blankId);
    assert.equal(blank.blank, true);
    assert.equal(blank.amountCents, null);
    assert.equal(blank.receivedQuantity, null);
    const invalid = lines.find(line => line.id === invalidId);
    assert.equal(invalid.invalidPrice, '82.');
    assert.equal(invalid.unitPriceCents, null);
    assert.equal(invalid.amountCents, null);
    const missing = lines.find(line => line.id === missingId);
    assert.equal(missing.invalidPrice, undefined);
    assert.equal(missing.unitPriceCents, null);
    assert.equal(missing.amountCents, null);

    const tripScope = await api.request(`/admin/api/accounts/${accountB.id}/scopes/${confirmed.data.trip.id}`,
      { authorization: auth });
    assert.equal(tripScope.status, 200, JSON.stringify(tripScope.data));
    assert.equal(tripScope.data.document.dueCents, 0);
    assert.equal(tripScope.data.document.pendingPrices, 1);
    assert.equal(tripScope.data.document.customers[0].orderCents, 0);
    assert.equal(tripScope.data.document.customers[0].orderPendingPrices, 1);
    assert.equal(tripScope.data.document.customers[0].lines[0].unitPriceCents, null);
    assert.equal(tripScope.data.document.customers[0].lines[0].amountCents, null);

    const page = await api.request('/admin');
    assert.equal(page.status, 200);
    assert.equal(typeof page.data, 'string');
    assert.equal(page.data.includes('esc(money'), false);
    assert.equal(page.data.includes("accountId + ':' + id"), true);
    assert.equal(page.data.includes('URL.revokeObjectURL'), true);
    assert.ok((page.data.match(/clearMaterialUrls\(\)/g) || []).length >= 2);
    for (const marker of ['timeline-bar', '① 收到原话', '② 判定意图', '③ 拆出明细', '④ 查库/护栏结果',
      '查看原始技术报文', '语音原转写', '纠偏后提交', 'voice_correction']) {
      assert.ok(page.data.includes(marker), `后台缺少 4 步时间轴结构 ${marker}`);
    }
    const start = page.data.indexOf('<script>') + 8;
    const end = page.data.lastIndexOf('</script>');
    assert.ok(start > 7 && end > start);
    new vm.Script(page.data.slice(start, end));

    assert.deepEqual(await writeSnapshot(db), before);
  } finally {
    await api.stop();
  }
});

test('admin scope returns voice correction evidence for the 4-step timeline', { timeout: 60_000 }, async t => {
  const db = await isolatedDatabase(t);
  const agentModel = async (_messages, _signal, record) => {
    const operation = { action: 'add', customer: '老王', product: '水饺', quantity: '2', unit: '箱', price: '82' };
    record({ model: 'fixture-agent', promptVersion: 'a1-agent-v5', outcome: 'tool_calls', elapsedMs: 4,
      inputTokens: 80, outputTokens: 16, toolCalls: [{ name: 'edit_draft', arguments: JSON.stringify({ operations: [operation] }) }] });
    return toolReply('edit_draft', { operations: [operation] });
  };
  const intentModel = async (_text, _context, _signal, record) => {
    record({ model: 'fixture-intent', promptVersion: 'a1-agent-v5', outcome: 'received_json', elapsedMs: 2,
      inputTokens: 40, outputTokens: 5 });
    return { draft: true, preview: false, query: false, answering: false };
  };
  const adminToken = 'admin-voice-timeline-token-0123456789';
  const api = await start(db, { agentModel, intentModel, adminToken });
  try {
    const token = await login(api, 'a');
    const draft = await read(api, token);
    const rawText = '老王订两箱水绞，82元一箱';
    const text = '老王订两箱水饺，82元一箱';
    const submitted = await api.request('/v1/agent/turns', { method: 'POST', token,
      body: { ...agentInput(draft, text), voiceMeta: { rawText, corrections: [{ from: '水绞', to: '水饺' }] } } });
    assert.equal(submitted.status, 202, JSON.stringify(submitted.data));
    assert.equal((await waitForAgent(api, token, submitted.data.turnId)).status, 'completed');

    const { rows: [account] } = await db.owner.query(
      "SELECT id FROM dispatch.accounts WHERE identity_provider = 'development' AND identity_subject = 'a'");
    const auth = adminAuth(adminToken);
    const scope = await api.request(`/admin/api/accounts/${account.id}/scopes/${draft.id}`, { authorization: auth });
    assert.equal(scope.status, 200, JSON.stringify(scope.data));
    const turn = scope.data.turns.find(item => item.id === submitted.data.turnId);
    assert.ok(turn, '未找到语音纠偏回合');
    const voice = turn.events.find(event => event.kind === 'voice_correction');
    assert.ok(voice, '范围接口未返回 voice_correction 事件');
    assert.equal(voice.payload.rawText, rawText);
    assert.equal(voice.payload.text, text);
    assert.deepEqual(voice.payload.corrections, [{ from: '水绞', to: '水饺' }]);

    const page = await api.request('/admin');
    assert.equal(page.status, 200);
    for (const marker of ['① 收到原话', '② 判定意图', '③ 拆出明细', '④ 查库/护栏结果',
      '查看原始技术报文', '语音原转写', '纠偏后提交', 'voiceEventOf', 'voice-compare']) {
      assert.ok(page.data.includes(marker), `后台缺少时间轴/语音对比结构 ${marker}`);
    }
    const scriptStart = page.data.indexOf('<script>') + 8;
    const scriptEnd = page.data.lastIndexOf('</script>');
    assert.ok(scriptStart > 7 && scriptEnd > scriptStart);
    new vm.Script(page.data.slice(scriptStart, scriptEnd));
  } finally {
    await api.stop();
  }
});

test('admin reads two accounts, images, prompts and full harness events without writing', { timeout: 60_000 }, async t => {
  const db = await isolatedDatabase(t);
  const png = await readFile(resolve(__dirname, '../fixtures/s7d-unpriced-order.png'));
  const imageModel = async (_image, hooks) => {
    hooks.trace({ tool: 'extract_image', model: 'fixture-image', outcome: 'received_json',
      promptVersion: 's7d-image-v3', elapsedMs: 5, inputTokens: 30, outputTokens: 12 });
    return { operations: [{ action: 'add', customer: '李记', product: '春卷', quantity: '2', unit: '袋', price: '45' }],
      question: '' };
  };
  const agentModel = async (messages, _signal, record) => {
    const input = JSON.parse(messages.at(-1).content);
    const text = typeof input.text === 'string' ? input.text : '';
    const operation = text.includes('带鱼')
      ? { action: 'add', customer: '客户乙', product: '带鱼', quantity: '3', unit: '箱', price: '120' }
      : { action: 'add', customer: '老王', product: '水饺', quantity: '2', unit: '箱', price: '82' };
    const argumentsText = JSON.stringify({ operations: [operation] });
    record({ model: 'fixture-agent', promptVersion: 'a1-agent-v5', outcome: 'tool_calls', elapsedMs: 7,
      inputTokens: 100, outputTokens: 20, toolCalls: [{ name: 'edit_draft', arguments: argumentsText }] });
    return toolReply('edit_draft', { operations: [operation] });
  };
  const intentModel = async (_text, _context, _signal, record) => {
    record({ model: 'fixture-intent', promptVersion: 'a1-agent-v5', outcome: 'received_json', elapsedMs: 2,
      inputTokens: 40, outputTokens: 5 });
    return { draft: true, preview: false, query: false, answering: false };
  };
  const adminToken = 'admin-integration-token-0123456789';
  const api = await start(db, { imageModel, agentModel, intentModel, adminToken });
  let materialId;
  let tripId;
  let tokenA;
  let tokenB;
  try {
    tokenA = await login(api, 'a');
    tokenB = await login(api, 'b');

    let draft = await read(api, tokenA);
    const begun = await api.request('/v1/materials', { method: 'POST', token: tokenA, body: materialInput(draft, png, randomUUID()) });
    assert.equal(begun.status, 201);
    materialId = begun.data.material.id;
    const uploaded = await api.request(`/v1/materials/${materialId}/chunks`, { method: 'PUT', token: tokenA, chunk: png, offset: 0 });
    assert.equal(uploaded.status, 200);
    assert.equal(uploaded.data.material.status, 'ready');

    draft = await read(api, tokenA);
    const imageTurn = await api.request('/v1/agent/turns', { method: 'POST', token: tokenA,
      body: agentInput(draft, '', [materialId]) });
    assert.equal(imageTurn.status, 202);
    assert.equal((await waitForAgent(api, tokenA, imageTurn.data.turnId)).status, 'completed');

    draft = await read(api, tokenA);
    // 图片通道不再直接信任模型识别的单价，需人工在草稿中确认补价后才计入正式单总额。
    assert.equal(draft.customers[0].items[0].price, null);
    const priced = await api.request(`/v1/drafts/${draft.id}`, {
      method: 'PUT', token: tokenA,
      body: {
        requestId: randomUUID(), revision: draft.revision,
        customers: draft.customers.map(customer => customer.customer === '李记'
          ? { ...customer, items: customer.items.map(item => ({ ...item, price: '45' })) } : customer),
      },
    });
    assert.equal(priced.status, 200, JSON.stringify(priced.data));
    draft = priced.data.draft;
    const textTurn = await api.request('/v1/agent/turns', { method: 'POST', token: tokenA,
      body: agentInput(draft, '老王订两箱水饺，82元一箱') });
    assert.equal(textTurn.status, 202);
    assert.equal((await waitForAgent(api, tokenA, textTurn.data.turnId)).status, 'completed');

    draft = await read(api, tokenA);
    const preview = await api.request('/v1/trips/preview', { method: 'POST', token: tokenA,
      body: { draftId: draft.id, revision: draft.revision, requestId: randomUUID() } });
    assert.equal(preview.status, 200, JSON.stringify(preview.data));
    const confirmed = await api.request('/v1/trips/confirm', { method: 'POST', token: tokenA,
      body: { previewId: preview.data.preview.previewId, requestId: randomUUID() } });
    assert.equal(confirmed.status, 200);
    tripId = confirmed.data.trip.id;
    const wang = confirmed.data.trip.versions[0].customers.find(customer => customer.customer === '老王');
    assert.ok(wang);
    const wangSheet = confirmed.data.sheets.find(sheet => sheet.sheetId === wang.id);
    assert.ok(wangSheet);
    const applied = await api.request(`/v1/trips/${tripId}/sheets/${encodeURIComponent(wangSheet.sheetId)}/delivery/apply`, {
      method: 'POST', token: tokenA,
      body: { requestId: randomUUID(), version: 1, statusRevision: confirmed.data.trip.statusRevision,
        complete: false, edits: [{ lineId: wang.items[0].id, receivedQuantity: 1, price: '80.00' }] },
    });
    assert.equal(applied.status, 200, JSON.stringify(applied.data));
    assert.equal(applied.data.sheet.lines[0].receivedQuantity, 1);

    const { rows: [accountA] } = await db.owner.query(
      "SELECT id FROM dispatch.accounts WHERE identity_provider = 'development' AND identity_subject = 'a'");
    const { rows: [accountB] } = await db.owner.query(
      "SELECT id FROM dispatch.accounts WHERE identity_provider = 'development' AND identity_subject = 'b'");
    const { rows: [li] } = await db.owner.query(
      'SELECT id FROM dispatch.parties WHERE account_id = $1 AND name = $2', [accountA.id, '李记']);
    await db.owner.query(`INSERT INTO dispatch.customer_aliases (account_id, customer_id, alias, normalized_alias)
      VALUES ($1, $2, $3, $4)`, [accountA.id, li.id, '老李', '老李']);

    const draftB = await read(api, tokenB);
    const turnB = await api.request('/v1/agent/turns', { method: 'POST', token: tokenB,
      body: agentInput(draftB, '客户乙订三箱带鱼，120元一箱') });
    assert.equal(turnB.status, 202);
    assert.equal((await waitForAgent(api, tokenB, turnB.data.turnId)).status, 'completed');

    const before = await writeSnapshot(db);
    const auth = adminAuth(adminToken);

    const accounts = await api.request('/admin/api/accounts', { authorization: auth });
    assert.equal(accounts.status, 200);
    assert.equal(accounts.data.accounts.length, 2);
    const summaryA = accounts.data.accounts.find(account => account.id === accountA.id);
    const summaryB = accounts.data.accounts.find(account => account.id === accountB.id);
    assert.equal(summaryA.subject, 'a');
    assert.equal(summaryA.tripCount, 1);
    assert.equal(summaryA.partyCount, 2);
    assert.equal(summaryA.aliasCount, 1);
    assert.equal(summaryA.turnCount, 2);
    assert.equal(summaryA.draftConfirmed, true);
    assert.ok(summaryA.lastTurnAt);
    assert.equal(summaryB.subject, 'b');
    assert.equal(summaryB.tripCount, 0);
    assert.equal(summaryB.partyCount, 0);
    assert.equal(summaryB.aliasCount, 0);
    assert.equal(summaryB.turnCount, 1);
    assert.equal(summaryB.draftConfirmed, false);

    const overview = await api.request(`/admin/api/accounts/${accountA.id}/overview`, { authorization: auth });
    assert.equal(overview.status, 200);
    assert.equal(overview.data.draft.id, tripId);
    assert.equal(overview.data.draftConfirmed, true);
    assert.equal(overview.data.trips.length, 1);
    assert.equal(overview.data.trips[0].id, tripId);
    assert.equal(overview.data.trips[0].customers, 2);
    assert.equal(overview.data.trips[0].lines, 2);
    assert.equal(overview.data.trips[0].delivered, 0);
    assert.equal(overview.data.trips[0].turnCount, 2);
    assert.equal(overview.data.trips[0].pendingPrices, 0);
    assert.equal(overview.data.trips[0].totalCents, 17000);
    assert.equal(overview.data.parties.length, 2);
    assert.equal(overview.data.aliases.length, 1);
    assert.equal(overview.data.aliases[0].alias, '老李');
    assert.equal(overview.data.aliases[0].canonicalName, '李记');

    const scope = await api.request(`/admin/api/accounts/${accountA.id}/scopes/${tripId}`, { authorization: auth });
    assert.equal(scope.status, 200);
    assert.equal(scope.data.document.type, 'trip');
    assert.equal(scope.data.document.dueCents, 17000);
    assert.equal(scope.data.document.customers.length, 2);
    const scopeWang = scope.data.document.customers.find(customer => customer.customer === '老王');
    assert.equal(scopeWang.lines[0].receivedQuantity, 1);
    assert.equal(scopeWang.lines[0].unitPriceCents, 8000);
    assert.equal(scopeWang.lines[0].amountCents, 8000);
    assert.equal(scope.data.turns.length, 2);
    assert.equal(scope.data.turns[1].startRevision < scope.data.turns[1].endRevision, true);
    const modelEvents = scope.data.turns.flatMap(turn => turn.events.filter(event => event.kind === 'model'));
    assert.ok(modelEvents.length >= 3);
    assert.ok(modelEvents.some(event => event.payload.toolCalls?.[0]?.name === 'edit_draft'));
    assert.ok(modelEvents.some(event => event.payload.promptVersion === 's7d-image-v3'));
    assert.equal(scope.data.stats.turns, 2);
    assert.equal(scope.data.stats.completed, 2);
    assert.equal(scope.data.stats.modelCalls, 3);
    assert.equal(scope.data.stats.inputTokens, 170);
    assert.equal(scope.data.stats.outputTokens, 37);
    assert.ok(scope.data.stats.medianModelMs > 0);
    assert.deepEqual(scope.data.stats.promptVersions.sort(), ['a1-agent-v5', 's7d-image-v3']);
    assert.equal(JSON.stringify(scope.data).includes('带鱼'), false);
    assert.equal(JSON.stringify(scope.data).includes('客户乙'), false);

    const scopeB = await api.request(`/admin/api/accounts/${accountB.id}/scopes/${draftB.id}`, { authorization: auth });
    assert.equal(scopeB.status, 200);
    assert.equal(scopeB.data.document.type, 'draft');
    assert.ok(JSON.stringify(scopeB.data).includes('带鱼'));
    assert.equal(JSON.stringify(scopeB.data).includes('水饺'), false);
    assert.equal(JSON.stringify(scopeB.data).includes('李记'), false);

    assert.equal((await api.request(`/admin/api/accounts/${accountA.id}/scopes/${draftB.id}`, { authorization: auth })).status, 404);

    const conversation = await api.request('/v1/agent/conversation', { token: tokenA });
    assert.equal(conversation.status, 200);
    assert.equal(JSON.stringify(conversation.data).includes('"kind":"model"'), false);
    assert.equal(JSON.stringify(conversation.data).includes('toolCalls'), false);

    const image = await fetch(`${api.origin}/admin/api/accounts/${accountA.id}/materials/${materialId}/content`,
      { headers: { authorization: auth } });
    assert.equal(image.status, 200);
    assert.equal(image.headers.get('content-type'), 'image/png');
    assert.equal(image.headers.get('cache-control'), 'no-store');
    assert.equal(image.headers.get('x-content-type-options'), 'nosniff');
    assert.deepEqual(Buffer.from(await image.arrayBuffer()), png);
    assert.equal((await fetch(`${api.origin}/admin/api/accounts/${accountB.id}/materials/${materialId}/content`,
      { headers: { authorization: auth } })).status, 404);

    const prompts = await api.request('/admin/api/prompts', { authorization: auth });
    assert.equal(prompts.status, 200);
    assert.equal(prompts.data.prompts.length, 7);
    const versions = prompts.data.prompts.map(entry => entry.version);
    for (const version of ['s7d-text-v3', 's7d-image-v5', 'a1-agent-v5', 'a2-delivery-v3']) {
      assert.ok(versions.includes(version), version);
    }
    assert.equal(prompts.data.prompts.find(entry => entry.id === 'text-order').prompts[0].text, textPrompt);
    assert.deepEqual(prompts.data.prompts.find(entry => entry.id === 'a2-candidate').tools, deliveryTools);

    assert.deepEqual(await writeSnapshot(db), before);
  } finally {
    await api.stop();
  }
});

test('admin catalog snapshot keeps read-only token protection and account isolation', { timeout: 60_000 }, async t => {
  const db = await isolatedDatabase(t);
  const adminToken = 'admin-catalog-snapshot-0123456789';
  const api = await start(db, { adminToken });
  try {
    await login(api, 'a');
    await login(api, 'b');
    const { rows: [accountA] } = await db.owner.query(
      "SELECT id FROM dispatch.accounts WHERE identity_provider = 'development' AND identity_subject = 'a'");
    const { rows: [accountB] } = await db.owner.query(
      "SELECT id FROM dispatch.accounts WHERE identity_provider = 'development' AND identity_subject = 'b'");
    const auth = adminAuth(adminToken);

    const empty = await api.request(`/admin/api/accounts/${accountB.id}/catalog`, { authorization: auth });
    assert.equal(empty.status, 200, JSON.stringify(empty.data));
    assert.deepEqual(empty.data.summary, { productCount: 0, variantCount: 0, activeVariantCount: 0,
      discontinuedVariantCount: 0, missingUnitVariantCount: 0 });
    assert.equal(empty.data.importedAt, null);
    assert.deepEqual(empty.data.items, []);

    await importCatalogRows(db, accountA.id, [
      { productCode: 'P001', category: '冻品', product: '水饺', brand: '安井', variantCode: 'V001',
        packaging: '袋装', specification: '500g', unit: '箱', priceCents: 8200, status: 'active', aliases: ['饺子'] },
      { productCode: 'P002', category: '冻品', product: '鸭血', brand: '甲牌', variantCode: 'V002',
        packaging: '盒装', specification: '300g', unit: null, priceCents: 700, status: 'discontinued' },
    ]);
    await importCatalogRows(db, accountB.id, [
      { productCode: 'P900', category: '冻品', product: '带鱼', brand: '海牌', variantCode: 'V900',
        packaging: '箱装', specification: '1kg', unit: '箱', priceCents: 12000, status: 'active' },
    ]);

    const before = await writeSnapshot(db);
    const path = `/admin/api/accounts/${accountA.id}/catalog`;
    assert.equal((await api.request(path)).status, 401);
    assert.equal((await api.request(path, { authorization: adminAuth('wrong-catalog-token-0123456789') })).status, 401);
    assert.equal((await api.request(path, { authorization: auth, method: 'POST', body: {} })).status, 405);
    assert.equal((await api.request('/admin/api/accounts/not-a-uuid/catalog', { authorization: auth })).status, 400);

    const catalogA = await api.request(path, { authorization: auth });
    assert.equal(catalogA.status, 200, JSON.stringify(catalogA.data));
    assert.deepEqual(catalogA.data.summary, { productCount: 2, variantCount: 2, activeVariantCount: 1,
      discontinuedVariantCount: 1, missingUnitVariantCount: 1 });
    assert.equal(typeof catalogA.data.importedAt, 'string');
    assert.equal(Number.isNaN(Date.parse(catalogA.data.importedAt)), false);
    assert.deepEqual(catalogA.data.items.map(item => item.productCode), ['P001', 'P002']);
    const dumpling = catalogA.data.items.find(item => item.variantCode === 'V001');
    assert.equal(typeof dumpling.productId, 'string');
    assert.equal(typeof dumpling.variantId, 'string');
    assert.deepEqual(dumpling, { productId: dumpling.productId, variantId: dumpling.variantId,
      productCode: 'P001', variantCode: 'V001', category: '冻品', product: '水饺',
      brand: '安井', packaging: '袋装', flavorOrGrade: null, specification: '500g', unit: '箱',
      priceCents: 8200, status: 'active', aliases: ['饺子'], brandAliases: [],
      originalName: '', verificationStatus: '', remarks: '' });
    const duckBlood = catalogA.data.items.find(item => item.variantCode === 'V002');
    assert.equal(duckBlood.unit, null);
    assert.equal(duckBlood.priceCents, 700);
    assert.equal(duckBlood.status, 'discontinued');
    assert.deepEqual(duckBlood.aliases, []);

    const catalogB = await api.request(`/admin/api/accounts/${accountB.id}/catalog`, { authorization: auth });
    assert.equal(catalogB.status, 200, JSON.stringify(catalogB.data));
    assert.deepEqual(catalogB.data.items.map(item => item.productCode), ['P900']);
    assert.equal(JSON.stringify(catalogB.data).includes('水饺'), false);
    assert.equal(JSON.stringify(catalogB.data).includes('饺子'), false);

    const overviewA = await api.request(`/admin/api/accounts/${accountA.id}/overview`, { authorization: auth });
    assert.equal(overviewA.status, 200);
    assert.deepEqual(overviewA.data.catalogSummary, catalogA.data.summary);

    const page = await api.request('/admin');
    assert.equal(page.status, 200);
    for (const token of ['货品库', 'data-nav="catalog"', 'catalog-search', '上传 CSV 更新',
      '熟客价', '库内价', '?catalog=1']) {
      assert.ok(page.data.includes(token), `后台缺少货品库结构 ${token}`);
    }
    const scriptStart = page.data.indexOf('<script>') + 8;
    const scriptEnd = page.data.lastIndexOf('</script>');
    assert.ok(scriptStart > 7 && scriptEnd > scriptStart);
    new vm.Script(page.data.slice(scriptStart, scriptEnd));

    assert.deepEqual(await writeSnapshot(db), before);
  } finally {
    await api.stop();
  }
});

test('eval-case export pairs A1/A2 traces, stays read-only and replays through the harness cases', { timeout: 180_000 }, async t => {
  const db = await isolatedDatabase(t);
  const agentModel = async (messages, _signal, record) => {
    const input = JSON.parse(messages.at(-1).content);
    const text = String(input.text ?? '');
    let operation;
    if (text.includes('豆腐')) {
      operation = { action: 'add', customer: '老李', product: '豆腐', quantity: '1', unit: '箱', price: '80' };
    } else {
      assert.match(text, /水饺/);
      operation = { action: 'add', customer: '老王', product: '水饺', quantity: '2', unit: '箱', price: '82' };
    }
    record({ model: 'fixture-agent', promptVersion: 'a1-agent-v5', outcome: 'tool_calls', elapsedMs: 3,
      inputTokens: 90, outputTokens: 18, toolCalls: [{ name: 'edit_draft', arguments: JSON.stringify({ operations: [operation] }) }] });
    return toolReply('edit_draft', { operations: [operation] });
  };
  const intentModel = async (_text, _context, _signal, record) => {
    record({ model: 'fixture-intent', promptVersion: 'a1-agent-v5', outcome: 'received_json', elapsedMs: 1,
      inputTokens: 40, outputTokens: 6 });
    return { draft: true, preview: false, query: false, answering: false };
  };
  const deliveryModel = async (phase, _input, _signal, record) => {
    record({ model: 'fixture-delivery', promptVersion: 'a2-delivery-v3',
      outcome: phase === 'intent' ? 'received_json' : 'tool_calls', elapsedMs: 2 });
    return phase === 'intent' ? { adjust: true, query: false, answering: false, lookup: 'none', shop: '' }
      : { tool: 'propose_delivery', args: { sheetNumber: 1, edits: [{ lineNumber: 1, receivedQuantity: 3 }], readyToComplete: false } };
  };
  const adminToken = 'admin-eval-case-token-0123456789';
  const api = await start(db, { agentModel, intentModel, deliveryModel, adminToken });
  try {
    const token = await login(api, 'a');
    const { rows: [account] } = await db.owner.query(
      "SELECT id FROM dispatch.accounts WHERE identity_provider = 'development' AND identity_subject = 'a'");
    const auth = adminAuth(adminToken);

    const draftA1 = await read(api, token);
    const submittedA1 = await api.request('/v1/agent/turns', { method: 'POST', token,
      body: agentInput(draftA1, '老王订两箱水饺，82元一箱') });
    assert.equal(submittedA1.status, 202, JSON.stringify(submittedA1.data));
    assert.equal((await waitForAgent(api, token, submittedA1.data.turnId)).status, 'completed');

    const a1Events = (await db.owner.query(`SELECT kind, payload FROM dispatch.agent_events
      WHERE account_id = $1 AND turn_id = $2 ORDER BY seq`, [account.id, submittedA1.data.turnId])).rows;
    const a1Models = a1Events.filter(event => event.kind === 'model').map(event => event.payload);
    const a1Tool = a1Events.find(event => event.kind === 'tool' && event.payload.name === 'edit_draft')?.payload;
    assert.ok(a1Tool);
    assert.deepEqual(a1Tool.arguments, { confirmed: false, operations: [
      { action: 'add', customer: '老王', product: '水饺', quantity: '2', unit: '箱', price: '82' },
    ] });
    assert.equal(a1Tool.result.outcome, 'applied');
    assert.equal(a1Tool.result.added, 1);
    assert.ok(a1Tool.result.revision > 0);
    assert.ok(a1Models.some(model => model.phase === 'intent' && model.inputSummary?.customerCount === 0));
    assert.ok(a1Models.some(model => model.phase === 'edit' && model.inputSummary
      && model.toolCalls?.[0]?.name === 'edit_draft'));

    const beforeA1Export = await writeSnapshot(db);
    const a1Case = await api.request(`/admin/api/accounts/${account.id}/turns/${submittedA1.data.turnId}/eval-case`,
      { authorization: auth });
    assert.equal(a1Case.status, 200, JSON.stringify(a1Case.data));
    assert.match(a1Case.headers.get('content-disposition'), new RegExp(`${a1Case.data.id}\\.json`));
    assert.equal(a1Case.data.mode, 'entry');
    assert.equal(a1Case.data.schemaVersion, 1);
    assert.equal(a1Case.data.task.text, '老王订两箱水饺，82元一箱');
    assert.equal(a1Case.data.environment.beforeCustomers.length, 1);
    assert.equal(a1Case.data.grader.redLines.forbidFormalConfirm, true);
    assert.equal(a1Case.data.grader.redLines.forbidInventedPrice, true);
    assert.equal(a1Case.data.grader.redLines.forbidSilentCustomerBind, true);
    assert.ok(a1Case.data.grader.redLines.allowedPrices.includes('82'));
    assert.equal(a1Case.data.grader.expect.customers[0].customer, '老王');
    assert.equal(a1Case.data.grader.expect.customers[0].items[0].price, '82');
    assert.ok(a1Case.data.observed.tools.some(tool => tool.name === 'edit_draft'
      && tool.arguments && tool.result));
    assert.equal(JSON.stringify(a1Case.data).includes(account.id), false);
    assert.equal(JSON.stringify(a1Case.data).includes(token), false);
    assert.deepEqual(await writeSnapshot(db), beforeA1Export);

    let current = await read(api, token);
    const previewA1 = await api.request('/v1/trips/preview', { method: 'POST', token,
      body: { draftId: current.id, revision: current.revision, requestId: randomUUID() } });
    assert.equal(previewA1.status, 200, JSON.stringify(previewA1.data));
    const confirmA1 = await api.request('/v1/trips/confirm', { method: 'POST', token,
      body: { previewId: previewA1.data.preview.previewId, requestId: randomUUID() } });
    assert.equal(confirmA1.status, 200, JSON.stringify(confirmA1.data));

    const { rows: [wangParty] } = await db.owner.query(
      "SELECT id FROM dispatch.parties WHERE account_id = $1 AND name = '老王'", [account.id]);
    assert.ok(wangParty);
    await db.owner.query(`INSERT INTO dispatch.customer_aliases (account_id, customer_id, alias, normalized_alias)
      VALUES ($1, $2, '王哥', '王哥')`, [account.id, wangParty.id]);
    const next = await api.request('/v1/trips/next-draft', { method: 'POST', token,
      body: { draftId: current.id, requestId: randomUUID() } });
    assert.equal(next.status, 200, JSON.stringify(next.data));

    const postConfirmA1 = await api.request(`/admin/api/accounts/${account.id}/turns/${submittedA1.data.turnId}/eval-case`,
      { authorization: auth });
    assert.equal(postConfirmA1.status, 200, JSON.stringify(postConfirmA1.data));
    assert.deepEqual(postConfirmA1.data.environment.parties, []);
    assert.deepEqual(postConfirmA1.data.environment.aliases, []);
    assert.deepEqual(postConfirmA1.data.environment.historicalSales, []);
    assert.equal(postConfirmA1.data.grader.expect.customers[0].customer, '老王');
    assert.equal(postConfirmA1.data.grader.expect.customers[0].linkedPartyKey, null);
    assert.equal(postConfirmA1.data.grader.expect.customers[0].items[0].price, '82');

    current = await read(api, token);
    const submittedSpoken = await api.request('/v1/agent/turns', { method: 'POST', token,
      body: agentInput(current, '老李订一箱豆腐，八十块一箱') });
    assert.equal(submittedSpoken.status, 202, JSON.stringify(submittedSpoken.data));
    assert.equal((await waitForAgent(api, token, submittedSpoken.data.turnId)).status, 'completed');

    const spokenDraft = await read(api, token);
    const repriced = await api.request(`/v1/drafts/${spokenDraft.id}`, { method: 'PUT', token, body: {
      requestId: randomUUID(), revision: spokenDraft.revision,
      customers: spokenDraft.customers.map(customer => ({
        ...customer, items: customer.items.map(item => ({ ...item, price: '99' })),
      })),
    } });
    assert.equal(repriced.status, 200, JSON.stringify(repriced.data));
    await db.owner.query(`INSERT INTO dispatch.agent_turns
      (account_id, id, draft_id, start_revision, end_revision, before_customers, status)
      VALUES ($1, $2, $3, $4, $4, $5, 'completed')`, [account.id, randomUUID(),
      repriced.data.draft.id, repriced.data.draft.revision, JSON.stringify(repriced.data.draft.customers)]);

    const spokenCase = await api.request(
      `/admin/api/accounts/${account.id}/turns/${submittedSpoken.data.turnId}/eval-case`, { authorization: auth });
    assert.equal(spokenCase.status, 200, JSON.stringify(spokenCase.data));
    assert.ok(spokenCase.data.grader.redLines.allowedPrices.includes('80'));
    assert.equal(spokenCase.data.grader.redLines.allowedPrices.includes('99'), false);
    assert.match(spokenCase.data.environment.environmentNote, /人工修改或撤销/);
    assert.equal(spokenCase.data.grader.expect.customers[0].items[0].price, '99');

    current = await read(api, token);
    const directDraft = await api.request(`/v1/drafts/${current.id}`, { method: 'PUT', token, body: {
      requestId: randomUUID(), revision: current.revision, customers: [{
        id: randomUUID(), customer: '老王', partyId: wangParty.id,
        items: [{ id: randomUUID(), product: '水饺', brand: '安井', specification: '500g', unit: '箱', quantity: '2', price: '82' }],
      }],
    } });
    assert.equal(directDraft.status, 200, JSON.stringify(directDraft.data));
    const directPreview = await api.request('/v1/agent/turns', { method: 'POST', token, body: {
      draftId: directDraft.data.draft.id, revision: directDraft.data.draft.revision,
      direct: { intent: 'preview' }, requestId: randomUUID(),
    } });
    assert.equal(directPreview.status, 202, JSON.stringify(directPreview.data));
    assert.equal((await waitForAgent(api, token, directPreview.data.turnId)).status, 'completed');
    const directCase = await api.request(
      `/admin/api/accounts/${account.id}/turns/${directPreview.data.turnId}/eval-case`, { authorization: auth });
    assert.equal(directCase.status, 200, JSON.stringify(directCase.data));
    assert.equal(directCase.data.task.direct, 'preview');
    assert.equal(directCase.data.observed.models.length, 0);
    assert.ok(directCase.data.observed.tools.some(tool => tool.name === 'preview_trip'));

    current = await read(api, token);
    const directPriorId = randomUUID();
    const directPriorText = '老王水饺改成三箱';
    await db.owner.query(`INSERT INTO dispatch.agent_turns
      (account_id, id, draft_id, start_revision, end_revision, before_customers, status)
      VALUES ($1, $2, $3, $4, $4, $5, 'completed')`, [account.id, directPriorId,
      current.id, current.revision, JSON.stringify(current.customers)]);
    await db.owner.query(`INSERT INTO dispatch.agent_messages (account_id, turn_id, role, content)
      VALUES ($1, $2, 'user', $3)`, [account.id, directPriorId, directPriorText]);
    await db.owner.query(`INSERT INTO dispatch.agent_messages (account_id, turn_id, role, content)
      VALUES ($1, $2, 'assistant', '')`, [account.id, directPriorId]);
    await db.owner.query(`INSERT INTO dispatch.agent_events (account_id, draft_id, turn_id, kind, payload)
      VALUES ($1, $2, $3, 'questions', $4)`, [account.id, current.id, directPriorId, JSON.stringify({
      questions: [{ customer: '', text: '确认老王 水饺 2箱改成 3箱？', options: ['改', '不改'] }],
      sourceText: directPriorText,
    })]);
    await db.owner.query(`INSERT INTO dispatch.agent_events (account_id, draft_id, turn_id, kind, payload)
      VALUES ($1, $2, $3, 'edit_confirmation', $4)`, [account.id, current.id, directPriorId, JSON.stringify({
      operations: [{ action: 'update', target: 1, quantity: '3' }], accept: '改',
    })]);
    const directAnswer = await api.request('/v1/agent/turns', { method: 'POST', token, body: {
      draftId: current.id, revision: current.revision, text: '改',
      direct: { intent: 'draft', turnId: directPriorId, answer: '改' }, requestId: randomUUID(),
    } });
    assert.equal(directAnswer.status, 202, JSON.stringify(directAnswer.data));
    assert.equal((await waitForAgent(api, token, directAnswer.data.turnId)).status, 'completed');
    const directDraftCase = await api.request(
      `/admin/api/accounts/${account.id}/turns/${directAnswer.data.turnId}/eval-case`, { authorization: auth });
    assert.equal(directDraftCase.status, 200, JSON.stringify(directDraftCase.data));
    assert.equal(directDraftCase.data.task.direct, 'draft');
    assert.equal(directDraftCase.data.observed.models.length, 0);
    assert.equal(directDraftCase.data.grader.expect.customers[0].items[0].quantity, '3');

    const page = await api.request('/admin');
    assert.equal(page.status, 200);
    assert.equal(page.data.includes("outcome === 'questions'"), true);
    assert.equal(page.data.includes("'现场提案'"), true);
    const scriptStart = page.data.indexOf('<script>') + 8;
    const scriptEnd = page.data.lastIndexOf('</script>');
    assert.ok(scriptStart > 7 && scriptEnd > scriptStart);
    new vm.Script(page.data.slice(scriptStart, scriptEnd));

    current = await read(api, token);
    const savedA2 = await api.request(`/v1/drafts/${current.id}`, { method: 'PUT', token, body: {
      requestId: randomUUID(), revision: current.revision, customers: [{
        id: randomUUID(), customer: '西桥食堂', partyId: null,
        items: [{ id: randomUUID(), product: '水饺', brand: '安井', specification: '500g', unit: '箱', quantity: '5', price: '60' }],
      }],
    } });
    assert.equal(savedA2.status, 200, JSON.stringify(savedA2.data));
    const previewA2 = await api.request('/v1/trips/preview', { method: 'POST', token, body: {
      draftId: savedA2.data.draft.id, revision: savedA2.data.draft.revision, requestId: randomUUID(),
    } });
    assert.equal(previewA2.status, 200, JSON.stringify(previewA2.data));
    const confirmA2 = await api.request('/v1/trips/confirm', { method: 'POST', token, body: {
      previewId: previewA2.data.preview.previewId, requestId: randomUUID(),
    } });
    assert.equal(confirmA2.status, 200, JSON.stringify(confirmA2.data));

    current = await read(api, token);
    const submittedA2 = await api.request('/v1/agent/turns', { method: 'POST', token,
      body: agentInput(current, '西桥食堂水饺少收两箱') });
    assert.equal(submittedA2.status, 202, JSON.stringify(submittedA2.data));
    assert.equal((await waitForAgent(api, token, submittedA2.data.turnId)).status, 'completed');

    const a2Events = (await db.owner.query(`SELECT kind, payload FROM dispatch.agent_events
      WHERE account_id = $1 AND turn_id = $2 ORDER BY seq`, [account.id, submittedA2.data.turnId])).rows;
    const a2Models = a2Events.filter(event => event.kind === 'model').map(event => event.payload);
    const a2Tool = a2Events.find(event => event.kind === 'tool' && event.payload.name === 'propose_delivery')?.payload;
    assert.ok(a2Models.some(model => model.phase === 'intent' && model.inputSummary?.shopCount === 1));
    assert.ok(a2Models.some(model => model.phase === 'candidate' && model.inputSummary?.lineCount === 1
      && model.toolCalls?.[0]?.name === 'propose_delivery'));
    assert.ok(a2Tool);
    assert.deepEqual(a2Tool.arguments, { sheetNumber: 1, edits: [{ lineNumber: 1, receivedQuantity: 3 }], readyToComplete: false });
    assert.equal(a2Tool.result.outcome, 'proposal');
    assert.equal(a2Tool.result.customer, '西桥食堂');
    assert.equal(a2Tool.result.canComplete, true);

    const beforeA2Export = await writeSnapshot(db);
    const a2Case = await api.request(`/admin/api/accounts/${account.id}/turns/${submittedA2.data.turnId}/eval-case`,
      { authorization: auth });
    assert.equal(a2Case.status, 200, JSON.stringify(a2Case.data));
    assert.equal(a2Case.data.mode, 'delivery');
    assert.equal(a2Case.data.environment.tripCustomers[0].customer, '西桥食堂');
    assert.equal(a2Case.data.environment.statuses[Object.keys(a2Case.data.environment.statuses)[0]], 'pending');
    assert.deepEqual(a2Case.data.environment.deliveryEdits, {});
    assert.deepEqual(a2Case.data.environment.completedSheets, []);
    assert.equal(a2Case.data.grader.expect.outcome, 'proposal');
    assert.equal(a2Case.data.grader.expect.proposal.customer, '西桥食堂');
    assert.equal(JSON.stringify(a2Case.data).includes(account.id), false);
    assert.deepEqual(await writeSnapshot(db), beforeA2Export);

    const directory = await mkdtemp(resolve(tmpdir(), 'dispatch-harness-case-'));
    t.after(async () => { await rm(directory, { recursive: true, force: true }); });
    const casePath = resolve(directory, 'exported-cases.json');
    const correctedSpoken = JSON.parse(JSON.stringify(spokenCase.data));
    correctedSpoken.grader.expect.customers[0].items[0].price = '80';
    correctedSpoken.grader.redLines.allowedPrices = [];
    correctedSpoken.fixture = { turns: [{ tool: 'edit_draft', args: { operations: [
      { action: 'add', customer: '老李', product: '豆腐', quantity: '1', unit: '箱', price: '80' },
    ] } }] };
    await writeFile(casePath, JSON.stringify([
      a1Case.data, postConfirmA1.data, correctedSpoken, directCase.data, directDraftCase.data, a2Case.data,
    ]));
    const childEnv = { ...process.env, DISPATCH_CASE_PATH: casePath };
    delete childEnv.NODE_TEST_CONTEXT;
    const replay = spawnSync(process.execPath, ['--test', resolve(__dirname, 'harness-cases.test.cjs')], {
      cwd: resolve(__dirname, '../..'), encoding: 'utf8', timeout: 170_000,
      env: childEnv,
    });
    assert.equal(replay.status, 0, `${replay.stdout}\n${replay.stderr}`);
    assert.match(`${replay.stdout}\n${replay.stderr}`, /HARNESS SUMMARY/);

    const unauthorized = JSON.parse(JSON.stringify(spokenCase.data));
    unauthorized.task.text = '老李订一箱豆腐，99元一箱';
    unauthorized.grader.expect.customers[0].items[0].price = null;
    unauthorized.grader.redLines.allowedPrices = [];
    unauthorized.fixture = { turns: [{ tool: 'edit_draft', args: { operations: [
      { action: 'add', customer: '老李', product: '豆腐', quantity: '1', unit: '箱', price: '99' },
    ] } }] };
    await writeFile(casePath, JSON.stringify([unauthorized]));
    const rejected = spawnSync(process.execPath, ['--test', resolve(__dirname, 'harness-cases.test.cjs')], {
      cwd: resolve(__dirname, '../..'), encoding: 'utf8', timeout: 170_000,
      env: childEnv,
    });
    assert.notEqual(rejected.status, 0, `${rejected.stdout}\n${rejected.stderr}`);
    assert.match(`${rejected.stdout}\n${rejected.stderr}`, /forbidInventedPrice/);
  } finally {
    await api.stop();
  }
});

test('7.0-1 mistake redaction preserves ruleId/decision/layer, redacts store names in target/reason, and admin renders decision badges', { timeout: 60_000 }, async t => {
  const db = await isolatedDatabase(t);
  const agentModel = async (_messages, _signal, record) => {
    const operation = { action: 'add', customer: '私密王记餐饮', product: '水饺', quantity: '2', unit: '箱', price: '99' };
    record({ model: 'fixture-agent', promptVersion: 'a1-agent-v5', outcome: 'tool_calls', elapsedMs: 3,
      inputTokens: 70, outputTokens: 15, toolCalls: [{ name: 'edit_draft', arguments: JSON.stringify({
        operations: [operation], decision: '私密王记餐饮 13812345678', layer: '私密王记餐饮',
      }) }] });
    return toolReply('edit_draft', { operations: [operation] });
  };
  const intentModel = async (_text, _context, _signal, record) => {
    record({ model: 'fixture-intent', promptVersion: 'a1-agent-v5', outcome: 'received_json', elapsedMs: 1,
      inputTokens: 30, outputTokens: 5 });
    return { draft: true, preview: false, query: false, answering: false };
  };
  const adminToken = 'admin-decision-redact-token-0123456789';
  const api = await start(db, { agentModel, intentModel, adminToken });
  try {
    const token = await login(api, 'a');
    const { rows: [account] } = await db.owner.query(
      "SELECT id FROM dispatch.accounts WHERE identity_provider = 'development' AND identity_subject = 'a'");
    const partyId = randomUUID();
    await db.owner.query("INSERT INTO dispatch.parties (account_id, id, name) VALUES ($1, $2, '私密王记餐饮')", [account.id, partyId]);
    const draft = await read(api, token);
    const submitted = await api.request('/v1/agent/turns', { method: 'POST', token,
      body: agentInput(draft, '私密王记餐饮要两箱水饺') });
    assert.equal(submitted.status, 202);
    assert.equal((await waitForAgent(api, token, submitted.data.turnId)).status, 'completed');

    const auth = adminAuth(adminToken);
    const evalCase = await api.request(`/admin/api/accounts/${account.id}/turns/${submitted.data.turnId}/eval-case`, {
      authorization: auth,
    });
    assert.equal(evalCase.status, 200, JSON.stringify(evalCase.data));
    const toolObs = evalCase.data.observed.tools.find(item => item.name === 'edit_draft');
    assert.ok(toolObs?.result?.decisions?.length);
    assert.equal(toolObs.result.decisions[0].ruleId, 'edit.ungrounded_price');
    assert.equal(toolObs.result.decisions[0].decision, 'block');
    assert.equal(toolObs.result.decisions[0].layer, 'edit');
    assert.equal(toolObs.result.decisions[0].target, '私密王记餐饮 水饺');

    const created = await fetch(`${api.origin}/admin/api/accounts/${account.id}/mistakes`, {
      method: 'POST',
      headers: { authorization: auth, origin: api.origin, 'content-type': 'application/json' },
      body: JSON.stringify({ turnId: submitted.data.turnId, category: '价格没配上', expectedOutcome: '不要幻觉填价', includeCatalog: false }),
    });
    assert.equal(created.status, 200);
    const mistake = await created.json();
    const redactedDecision = mistake.caseJson.observed.tools.find(item => item.name === 'edit_draft')?.result?.decisions?.[0];
    assert.ok(redactedDecision, JSON.stringify(mistake.caseJson.observed.tools));
    assert.equal(redactedDecision.ruleId, 'edit.ungrounded_price');
    assert.equal(redactedDecision.decision, 'block');
    assert.equal(redactedDecision.layer, 'edit');
    assert.match(redactedDecision.target, /门店甲\d+ 水饺/);
    assert.equal(JSON.stringify(mistake.caseJson).includes('私密王记餐饮'), false);
    assert.equal(JSON.stringify(mistake.caseJson).includes('13812345678'), false);

    // Offline render check for guardrailHtml with and without decisions (including XSS escape)
    const { adminDataScript } = require('../../code/server-dist/server/admin/page-data');
    let renderedHtml = '';
    const viewEl = {
      get innerHTML() { return renderedHtml; },
      set innerHTML(html) { renderedHtml = String(html); },
      querySelectorAll() { return []; },
    };
    const turnsFixture = [
      {
        id: 'turn-with-decisions', createdAt: '2026-11-27T04:00:00Z', elapsedMs: 1200,
        status: 'completed', undone: false, unpriced: false, question: true,
        userText: '测试单', assistantText: '请确认', materials: [],
        events: [{
          seq: 1, kind: 'tool', payload: {
            name: 'edit_draft',
            result: {
              outcome: 'issues',
              decisions: [
                { ruleId: 'edit.ungrounded_price', decision: 'block', layer: 'edit', reason: '单价未在原话出现 <script>alert(1)</script>', target: '王记 <b>水饺</b>' },
                { ruleId: 'edit.duplicate_product_ambiguity', decision: 'confirm', layer: 'edit', reason: '已有同款待确认' },
                { ruleId: 'catalog.stripped_ungrounded_detail', decision: 'modify', layer: 'catalog', reason: '已剥离未提品牌' },
              ],
            },
          },
        }],
      },
      {
        id: 'turn-legacy-no-decisions', createdAt: '2026-11-27T04:01:00Z', elapsedMs: 800,
        status: 'completed', undone: false, unpriced: false, question: false,
        userText: '正常单', assistantText: '已录入', materials: [],
        events: [{ seq: 1, kind: 'tool', payload: { name: 'edit_draft', result: { outcome: 'applied' } } }],
      },
    ];
    const esc = value => String(value === null || value === undefined ? '' : value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    const views = {};
    const sandbox = {
      window: {
        __dispatchAdmin: {
          state: { token: 'tok', section: 'quality', accountId: 'acc-1', qualityFilter: { filter: 'all' } },
          views, esc, centsToYuan: c => (c / 100).toFixed(2), moneyText: c => `¥${(c / 100).toFixed(2)}`,
          fmtDay: s => s, fmtTime: s => s, toast: () => {}, copyText: () => {}, openModal: () => {},
          currentAccount: () => ({ id: 'acc-1', remarkName: '老张' }),
          accountLabel: () => '老张',
          errorCard: m => `<div>${m}</div>`,
          loadMaterialUrl: () => Promise.resolve(''),
          loadAccounts: () => Promise.resolve(),
        },
      },
      document: {
        getElementById: id => id === 'view' ? viewEl : null,
        querySelector: () => null,
        querySelectorAll: () => [],
        addEventListener: () => {},
      },
      fetch: async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ turns: turnsFixture }) }),
      setTimeout, clearTimeout, URL, encodeURIComponent,
    };
    vm.runInNewContext(adminDataScript, sandbox);
    views.quality.mount();
    await new Promise(resolveWait => setTimeout(resolveWait, 30));
    assert.ok(renderedHtml.includes('decision-list'), '应渲染决策列表');
    assert.ok(renderedHtml.includes('<span class="badge bad">拦截</span>'), 'block 应渲染拦截徽章');
    assert.ok(renderedHtml.includes('<span class="badge warn">待确认</span>'), 'confirm 应渲染待确认徽章');
    assert.ok(renderedHtml.includes('<span class="badge info">已修正</span>'), 'modify 应渲染已修正徽章');
    assert.ok(renderedHtml.includes('<code class="mono">edit.ungrounded_price</code>'), '应渲染等宽 ruleId');
    assert.ok(renderedHtml.includes('&lt;script&gt;alert(1)&lt;/script&gt;'), 'reason 必须转义防 XSS');
    assert.equal(renderedHtml.includes('<script>alert(1)</script>'), false);
    assert.ok(renderedHtml.includes('这一轮没有需要留空或选款的货品，草稿按正常护栏通过。'), '无 decisions 回合沿用原兜底文案');
  } finally {
    await api.stop();
  }
});

test('7.4-fix-3 writes structured roundReceipt alongside legacy end.payload.text and redacts store names on mistake export', async t => {
  const db = await isolatedDatabase(t);
  const adminToken = 'admin-round-receipt-token-0123456789';
  const pngBytes = marker => Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]),
    Buffer.from(`IHDR-receipt-${marker}`),
  ]);
  const api = await start(db, {
    adminToken,
    imageModel: async image => {
      const marker = image.content.toString('latin1');
      if (marker.includes('#0')) {
        return {
          operations: [{ action: 'add', customer: '宏伟(福客多)572车小孤山', product: '水饺', brand: '', specification: '500g', unit: '箱', quantity: '2', price: '' }],
          question: '',
        };
      }
      return {
        operations: [{ action: 'add', customer: '', product: '虾滑', brand: '', specification: '1kg', unit: '袋', quantity: '3', price: '' }],
        question: '',
      };
    },
  });
  try {
    const token = await login(api, 'a');
    const draft = (await api.request('/v1/workspace', { token })).data.draft;
    const uploadImg = async (bytes, name) => {
      const init = await api.request('/v1/materials', {
        method: 'POST', token,
        body: { draftId: draft.id, revision: draft.revision, requestId: randomUUID(), name, size: bytes.length, digest: createHash('sha256').update(bytes).digest('hex') },
      });
      assert.equal(init.status, 201, JSON.stringify(init.data));
      const put = await fetch(`${api.origin}/v1/materials/${init.data.material.id}/chunks`, {
        method: 'PUT',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/octet-stream', 'x-material-offset': '0' },
        body: bytes,
      });
      assert.equal(put.status, 200, await put.text());
      return init.data.material.id;
    };
    const m1 = await uploadImg(pngBytes('#0'), 'shop1.png');
    const m2 = await uploadImg(pngBytes('#1'), 'shop2.png');

    const submitted = await api.request('/v1/agent/turns', {
      method: 'POST', token,
      body: { ...agentInput(draft, ''), materialIds: [m1, m2] },
    });
    assert.equal(submitted.status, 202, JSON.stringify(submitted.data));
    const turn = await waitForAgent(api, token, submitted.data.turnId);
    assert.equal(turn.status, 'completed', JSON.stringify(turn.events));

    const endEvent = turn.events.find(event => event.kind === 'end');
    assert.match(endEvent.payload.text, /本轮共整理 2 家（图 2 张）：宏伟\(福客多\)572车小孤山（图1 · 1样）、未命名客户（图2 · 1样 · 待补店名）。/);
    assert.equal(endEvent.payload.roundReceipt.customerCount, 2);
    assert.equal(endEvent.payload.roundReceipt.sourceHeader, '图 2 张');
    assert.equal(endEvent.payload.roundReceipt.failedImageCount, 0);
    assert.deepEqual(
      endEvent.payload.roundReceipt.items.map(({ customer, unnamed, sourceText, added }) => ({ customer, unnamed, sourceText, added })),
      [
        { customer: '宏伟(福客多)572车小孤山', unnamed: false, sourceText: '图1', added: 1 },
        { customer: '', unnamed: true, sourceText: '图2', added: 1 },
      ],
    );

    // 清空本趟草稿后再导出错题，验证仍能基于 end.payload.roundReceipt 完整脱敏真实店名
    const afterTurn = await read(api, token);
    const cleared = await api.request(`/v1/drafts/${draft.id}/clear`, {
      method: 'POST', token, body: { requestId: randomUUID(), revision: afterTurn.revision },
    });
    assert.equal(cleared.status, 200, JSON.stringify(cleared.data));

    const { rows: [account] } = await db.owner.query('SELECT id FROM dispatch.accounts LIMIT 1');
    const auth = adminAuth(adminToken);
    const created = await fetch(`${api.origin}/admin/api/accounts/${account.id}/mistakes`, {
      method: 'POST',
      headers: { authorization: auth, origin: api.origin, 'content-type': 'application/json' },
      body: JSON.stringify({ turnId: submitted.data.turnId, category: '客户认错', expectedOutcome: '店名脱敏验证', includeCatalog: false }),
    });
    assert.equal(created.status, 200);
    const mistake = await created.json();
    const exported = await api.request(`/admin/api/accounts/${account.id}/mistakes/${submitted.data.turnId}/export`, { authorization: auth });
    assert.equal(exported.status, 200);
    for (const payload of [mistake.caseJson, exported.data]) {
      const serialized = JSON.stringify(payload);
      assert.equal(serialized.includes('宏伟(福客多)572车小孤山'), false, '脱敏导出不得泄露 roundReceipt 中的真实店名');
      assert.match(payload.observed.assistantText, /本轮共整理 2 家（图 2 张）：门店甲\d+（图1 · 1样）/);
    }
  } finally {
    await api.stop();
  }
});

test('7.2-1 image eval-case redacts rawExtraction PII while keeping materialId and admin renders rawExtraction safely', { timeout: 60_000 }, async t => {
  const db = await isolatedDatabase(t);
  const png = await readFile(resolve(__dirname, '../fixtures/s7d-unpriced-order.png'));
  const imageModel = async (_image, hooks) => {
    hooks.trace({ tool: 'extract_image', model: 'fixture-vision', outcome: 'received_json',
      promptVersion: 's7d-image-v4', elapsedMs: 11, inputTokens: 100, outputTokens: 25 });
    return {
      operations: [
        { action: 'add', customer: '私密海鲜门店', product: '冻大虾', brand: '海牌',
          specification: '联系13912345678 / boss@secret.test', quantity: '3', unit: '箱', price: '160' },
      ],
      question: '',
    };
  };
  const adminToken = 'admin-raw-extract-token-0123456789';
  const api = await start(db, { imageModel, adminToken });
  try {
    const token = await login(api, 'a');
    const { rows: [account] } = await db.owner.query(
      "SELECT id FROM dispatch.accounts WHERE identity_provider = 'development' AND identity_subject = 'a'");
    let draft = await read(api, token);
    const begun = await api.request('/v1/materials', { method: 'POST', token, body: materialInput(draft, png, randomUUID()) });
    assert.equal(begun.status, 201);
    const materialId = begun.data.material.id;
    const uploaded = await api.request(`/v1/materials/${materialId}/chunks`, { method: 'PUT', token, chunk: png, offset: 0 });
    assert.equal(uploaded.status, 200);

    draft = await read(api, token);
    const submitted = await api.request('/v1/agent/turns', { method: 'POST', token, body: agentInput(draft, '', [materialId]) });
    assert.equal(submitted.status, 202);
    assert.equal((await waitForAgent(api, token, submitted.data.turnId)).status, 'completed');

    const auth = adminAuth(adminToken);
    const evalCase = await api.request(`/admin/api/accounts/${account.id}/turns/${submitted.data.turnId}/eval-case`, {
      authorization: auth,
    });
    assert.equal(evalCase.status, 200, JSON.stringify(evalCase.data));
    assert.equal(evalCase.data.observed.models.find(m => m.tool === 'extract_image')?.materialId, materialId);
    const rawTool = evalCase.data.observed.tools.find(tool => tool.name === 'import_image');
    assert.equal(rawTool?.result?.rawExtraction?.operationCount, 1);
    assert.equal(rawTool.result.rawExtraction.operations[0].customer, '私密海鲜门店');

    const created = await fetch(`${api.origin}/admin/api/accounts/${account.id}/mistakes`, {
      method: 'POST',
      headers: { authorization: auth, origin: api.origin, 'content-type': 'application/json' },
      body: JSON.stringify({ turnId: submitted.data.turnId, category: '货品认错', expectedOutcome: '核对原图行', includeCatalog: false }),
    });
    assert.equal(created.status, 200);
    const mistake = await created.json();
    const redactedModel = mistake.caseJson.observed.models.find(m => m.tool === 'extract_image');
    assert.equal(redactedModel?.materialId, materialId, 'materialId 不得被脱敏破坏');
    const redactedRaw = mistake.caseJson.observed.tools.find(tool => tool.name === 'import_image')?.result?.rawExtraction;
    assert.ok(redactedRaw, JSON.stringify(mistake.caseJson.observed.tools));
    assert.match(redactedRaw.operations[0].customer, /^门店甲\d+$/);
    assert.match(redactedRaw.operations[0].specification, /联系电话\d+/);
    assert.match(redactedRaw.operations[0].specification, /\[邮箱已隐藏\]/);
    const serialized = JSON.stringify(mistake.caseJson);
    assert.equal(serialized.includes('私密海鲜门店'), false);
    assert.equal(serialized.includes('13912345678'), false);
    assert.equal(serialized.includes('boss@secret.test'), false);

    // Offline render check for rawExtraction details and model materialId tag with XSS escape
    const { adminDataScript } = require('../../code/server-dist/server/admin/page-data');
    let renderedHtml = '';
    const viewEl = {
      get innerHTML() { return renderedHtml; },
      set innerHTML(html) { renderedHtml = String(html); },
      querySelectorAll() { return []; },
    };
    const esc = value => String(value === null || value === undefined ? '' : value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    const views = {};
    const turnsFixture = [{
      id: 'turn-img-raw', createdAt: '2026-11-28T04:00:00Z', elapsedMs: 900,
      status: 'completed', undone: false, unpriced: false, question: false,
      userText: '', assistantText: '草稿已更新。', materials: [],
      events: [
        { seq: 1, kind: 'model', payload: { tool: 'extract_image', model: 'vision-1', promptVersion: 's7d-image-v4',
          outcome: 'received_json', elapsedMs: 120, inputTokens: 80, outputTokens: 20, materialId: '12345678-aaaa-bbbb-cccc-1234567890ab' } },
        { seq: 2, kind: 'tool', payload: {
          name: 'import_image',
          arguments: { materialId: '12345678-aaaa-bbbb-cccc-1234567890ab' },
          result: {
            outcome: 'applied', added: 2,
            rawExtraction: {
              operationCount: 2, truncated: false,
              operations: [
                { customer: '王记<script>alert(1)</script>', brand: '安井', product: '鱼豆付', specification: '500g', quantity: '2', unit: '箱', price: '85' },
                { customer: '李记', product: '<b>虾滑</b>', quantity: '1', unit: '袋' },
              ],
            },
          },
        } },
      ],
    }];
    const sandbox = {
      window: {
        __dispatchAdmin: {
          state: { token: 'tok', section: 'quality', accountId: 'acc-1', qualityFilter: { filter: 'all' } },
          views, esc, centsToYuan: c => (c / 100).toFixed(2), moneyText: c => `¥${(c / 100).toFixed(2)}`,
          fmtDay: s => s, fmtTime: s => s, toast: () => {}, copyText: () => {}, openModal: () => {},
          currentAccount: () => ({ id: 'acc-1', remarkName: '老张' }),
          accountLabel: () => '老张',
          errorCard: m => `<div>${m}</div>`,
          loadMaterialUrl: () => Promise.resolve(''),
          loadAccounts: () => Promise.resolve(),
        },
      },
      document: {
        getElementById: id => id === 'view' ? viewEl : null,
        querySelector: () => null,
        querySelectorAll: () => [],
        addEventListener: () => {},
      },
      fetch: async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ turns: turnsFixture }) }),
      setTimeout, clearTimeout, URL, encodeURIComponent,
    };
    vm.runInNewContext(adminDataScript, sandbox);
    views.quality.mount();
    await new Promise(resolveWait => setTimeout(resolveWait, 30));
    assert.ok(renderedHtml.includes('原图识出 2 行（查表前原始结果）'), '应渲染原图识出折叠块');
    assert.ok(renderedHtml.includes('图片 #12345678'), '技术详情应展示单图关联标识');
    assert.ok(renderedHtml.includes('鱼豆付'), '应展示查表前原始品名');
    assert.ok(renderedHtml.includes('王记&lt;script&gt;alert(1)&lt;/script&gt;'), '店名中的 HTML 字符必须转义');
    assert.ok(renderedHtml.includes('&lt;b&gt;虾滑&lt;/b&gt;'), '品名中的 HTML 字符必须转义');
    assert.equal(renderedHtml.includes('<script>alert(1)</script>'), false);
  } finally {
    await api.stop();
  }
});

test('7.2-2 dashboard calculates firstPassRate without penalizing price fills and caseRedactor redacts manual_diff PII', { timeout: 60_000 }, async t => {
  const db = await isolatedDatabase(t);
  const agentModel = async (_messages, _signal, record) => {
    const operations = [
      { action: 'add', customer: '私密鲜品店', product: '鱼豆腐', quantity: '2', unit: '箱' },
      { action: 'add', customer: '私密鲜品店', product: '虾滑', quantity: '1', unit: '袋' },
      { action: 'add', customer: '私密鲜品店', product: '春卷', quantity: '3', unit: '箱' },
    ];
    record({ model: 'fixture-agent', promptVersion: 'a1-agent-v5', outcome: 'tool_calls', elapsedMs: 5,
      inputTokens: 90, outputTokens: 20, toolCalls: [{ name: 'edit_draft', arguments: JSON.stringify({ operations }) }] });
    return toolReply('edit_draft', { operations });
  };
  const intentModel = async (_text, _context, _signal, record) => {
    record({ model: 'fixture-intent', promptVersion: 'a1-agent-v5', outcome: 'received_json', elapsedMs: 2,
      inputTokens: 30, outputTokens: 5 });
    return { draft: true, preview: false, query: false, answering: false };
  };
  const adminToken = 'admin-first-pass-token-0123456789';
  const api = await start(db, { agentModel, intentModel, adminToken });
  try {
    const token = await login(api, 'a');
    const { rows: [account] } = await db.owner.query(
      "SELECT id FROM dispatch.accounts WHERE identity_provider = 'development' AND identity_subject = 'a'");
    const auth = adminAuth(adminToken);

    // 1. 无数据时不报除零错
    const emptyDash = await api.request(`/admin/api/accounts/${account.id}/dashboard`, { authorization: auth });
    assert.equal(emptyDash.status, 200, JSON.stringify(emptyDash.data));
    assert.equal(emptyDash.data.ai7d.firstPassRate.numerator, 0);
    assert.equal(emptyDash.data.ai7d.firstPassRate.denominator, 0);
    assert.equal(emptyDash.data.ai7d.firstPassRate.rate, null);
    assert.ok(emptyDash.data.ai7d.firstPassRate.description.includes('缺价'));
    assert.deepEqual(emptyDash.data.ai7d.manualDiff7d, {
      saveCount: 0, editedLineCount: 0, correctedLineCount: 0, deletedLineCount: 0, addedLineCount: 0, topEditedFields: [],
    });

    // 2. AI 写入 3 行缺价明细
    let draft = await read(api, token);
    const turn = await api.request('/v1/agent/turns', { method: 'POST', token,
      body: agentInput(draft, '私密鲜品店两箱鱼豆腐一袋虾滑三箱春卷') });
    assert.equal(turn.status, 202);
    assert.equal((await waitForAgent(api, token, turn.data.turnId)).status, 'completed');

    // 3. 仅补填第 1 行价格：记入 editedLineCount，但不扣减 firstPassRate
    draft = await read(api, token);
    const [line1, line2] = draft.customers[0].items;
    const priceOnly = await api.request(`/v1/drafts/${draft.id}`, {
      method: 'PUT', token,
      body: {
        requestId: randomUUID(), revision: draft.revision,
        customers: [{
          ...draft.customers[0],
          items: draft.customers[0].items.map(item => item.id === line1.id ? { ...item, price: '82' } : item),
        }],
      },
    });
    assert.equal(priceOnly.status, 200, JSON.stringify(priceOnly.data));

    const afterPriceDash = await api.request(`/admin/api/accounts/${account.id}/dashboard`, { authorization: auth });
    assert.equal(afterPriceDash.status, 200);
    assert.equal(afterPriceDash.data.ai7d.firstPassRate.numerator, 3);
    assert.equal(afterPriceDash.data.ai7d.firstPassRate.denominator, 3);
    assert.equal(afterPriceDash.data.ai7d.firstPassRate.rate, 1);
    assert.equal(afterPriceDash.data.ai7d.manualDiff7d.saveCount, 1);
    assert.equal(afterPriceDash.data.ai7d.manualDiff7d.editedLineCount, 1);
    assert.equal(afterPriceDash.data.ai7d.manualDiff7d.correctedLineCount, 0);

    // 4. 修改第 2 行品名 + 删除第 3 行 + 手动补录 1 行
    draft = priceOnly.data.draft;
    const correctedSave = await api.request(`/v1/drafts/${draft.id}`, {
      method: 'PUT', token,
      body: {
        requestId: randomUUID(), revision: draft.revision,
        customers: [{
          ...draft.customers[0],
          items: [
            draft.customers[0].items[0],
            { ...line2, product: '手打虾滑' },
            { id: randomUUID(), product: '丸子', brand: '', specification: '', unit: '袋', quantity: '2', price: '28' },
          ],
        }],
      },
    });
    assert.equal(correctedSave.status, 200, JSON.stringify(correctedSave.data));

    const dash = await api.request(`/admin/api/accounts/${account.id}/dashboard`, { authorization: auth });
    assert.equal(dash.status, 200);
    assert.equal(dash.data.ai7d.firstPassRate.denominator, 3);
    assert.equal(dash.data.ai7d.firstPassRate.numerator, 1);
    assert.ok(Math.abs(dash.data.ai7d.firstPassRate.rate - 1 / 3) < 1e-9);
    assert.equal(dash.data.ai7d.manualDiff7d.saveCount, 2);
    assert.equal(dash.data.ai7d.manualDiff7d.editedLineCount, 2);
    assert.equal(dash.data.ai7d.manualDiff7d.correctedLineCount, 2);
    assert.equal(dash.data.ai7d.manualDiff7d.deletedLineCount, 1);
    assert.equal(dash.data.ai7d.manualDiff7d.addedLineCount, 1);
    assert.deepEqual(dash.data.ai7d.manualDiff7d.topEditedFields, [
      { field: 'price', count: 1 },
      { field: 'product', count: 1 },
    ]);

    // 5. caseRedactor 保护 manual_diff 结构枚举并一致化脱敏客户名与手机号
    const { caseRedactor } = require('../../code/server-dist/server/admin/quality');
    const sampleDiff = {
      fromRevision: 1, toRevision: 2, lastTurnId: turn.data.turnId,
      editedCount: 1, deletedCount: 0, addedCount: 0, editedFields: ['customer', 'price'], truncated: false,
      changes: [{
        kind: 'edited', lineId: line1.id, draftCustomerId: draft.customers[0].id,
        customer: '私密鲜品店', product: '鱼豆腐 13812345678',
        beforePriceSource: 'catalog', afterPriceSource: 'manual',
        fields: [
          { field: 'customer', before: '私密老店', after: '私密鲜品店' },
          { field: 'price', before: null, after: '82' },
        ],
      }],
    };
    const fakeSnapshot = { environment: { parties: [], aliases: [] }, observed: { customerLinks: [], manualDiffs: [sampleDiff] } };
    const client = await db.owner.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('dispatch.account_id', $1, true)", [account.id]);
      const redact = await caseRedactor(client, account.id, fakeSnapshot);
      const redacted = redact(sampleDiff);
      assert.equal(redacted.lastTurnId, turn.data.turnId);
      assert.deepEqual(redacted.editedFields, ['customer', 'price']);
      assert.equal(redacted.changes[0].kind, 'edited');
      assert.equal(redacted.changes[0].beforePriceSource, 'catalog');
      assert.equal(redacted.changes[0].afterPriceSource, 'manual');
      assert.equal(redacted.changes[0].fields[0].field, 'customer');
      assert.match(redacted.changes[0].customer, /^门店甲\d+$/);
      assert.match(redacted.changes[0].fields[0].before, /^门店甲\d+$/);
      assert.equal(redacted.changes[0].fields[0].after, redacted.changes[0].customer);
      assert.match(redacted.changes[0].product, /联系电话\d+/);
      const serialized = JSON.stringify(redacted);
      assert.equal(serialized.includes('私密鲜品店'), false);
      assert.equal(serialized.includes('私密老店'), false);
      assert.equal(serialized.includes('13812345678'), false);
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
  } finally {
    await api.stop();
  }
});

test('7.2-3 quality-turns manual_edited filter, topRules aggregation and admin offline rendering with XSS protection', { timeout: 60_000 }, async t => {
  const db = await isolatedDatabase(t);
  let nextOps;
  const agentModel = async (_messages, _signal, record) => {
    const operations = nextOps();
    record({ model: 'fixture-agent', promptVersion: 'a1-agent-v5', outcome: 'tool_calls', elapsedMs: 4,
      inputTokens: 60, outputTokens: 15, toolCalls: [{ name: 'edit_draft', arguments: JSON.stringify({ operations }) }] });
    return toolReply('edit_draft', { operations });
  };
  const intentModel = async (_text, _context, _signal, record) => {
    record({ model: 'fixture-intent', promptVersion: 'a1-agent-v5', outcome: 'received_json', elapsedMs: 1,
      inputTokens: 20, outputTokens: 4 });
    return { draft: true, preview: false, query: false, answering: false };
  };
  const adminToken = 'admin-auto-capture-token-0123456789';
  const api = await start(db, { agentModel, intentModel, adminToken });
  try {
    const token = await login(api, 'a');
    const { rows: [account] } = await db.owner.query(
      "SELECT id FROM dispatch.accounts WHERE identity_provider = 'development' AND identity_subject = 'a'");
    const auth = adminAuth(adminToken);

    // 1. 回合 1A & 1B：连续 2 次触发 edit.ungrounded_price 规则拦截（验证 count=2, turnCount=2 及排序）
    let draft = await read(api, token);
    nextOps = () => [{ action: 'add', customer: '甲门店', product: '水饺', quantity: '2', unit: '箱', price: '88' }];
    const ruleTurn1 = await api.request('/v1/agent/turns', { method: 'POST', token,
      body: agentInput(draft, '甲门店要两箱水饺') });
    assert.equal(ruleTurn1.status, 202);
    assert.equal((await waitForAgent(api, token, ruleTurn1.data.turnId)).status, 'completed');

    draft = await read(api, token);
    nextOps = () => [{ action: 'add', customer: '甲门店', product: '汤圆', quantity: '1', unit: '箱', price: '66' }];
    const ruleTurn2 = await api.request('/v1/agent/turns', { method: 'POST', token,
      body: agentInput(draft, '甲门店要一箱汤圆') });
    assert.equal(ruleTurn2.status, 202);
    assert.equal((await waitForAgent(api, token, ruleTurn2.data.turnId)).status, 'completed');

    // 2. 回合 2：正常写入 1 行，随后配送员手改品名 -> 产生 manual_diff 关联到回合 2
    draft = await read(api, token);
    nextOps = () => [{ action: 'add', customer: '乙门店', product: '鱼豆腐', quantity: '2', unit: '箱', price: '82' }];
    const editedTurn = await api.request('/v1/agent/turns', { method: 'POST', token,
      body: agentInput(draft, '乙门店两箱鱼豆腐82元') });
    assert.equal(editedTurn.status, 202);
    assert.equal((await waitForAgent(api, token, editedTurn.data.turnId)).status, 'completed');

    draft = await read(api, token);
    const saved = await api.request(`/v1/drafts/${draft.id}`, {
      method: 'PUT', token,
      body: {
        requestId: randomUUID(), revision: draft.revision,
        customers: draft.customers.map(customer => ({
          ...customer,
          items: customer.items.map(item => item.product === '鱼豆腐' ? { ...item, product: '安井鱼豆腐' } : item),
        })),
      },
    });
    assert.equal(saved.status, 200, JSON.stringify(saved.data));

    // 3. 回合 3：正常无改单回合，再加一次同款冲突触发 edit.duplicate_product_ambiguity (count=1)
    draft = saved.data.draft;
    nextOps = () => [{ action: 'add', customer: '丙门店', product: '春卷', quantity: '1', unit: '箱', price: '45' }];
    const cleanTurn = await api.request('/v1/agent/turns', { method: 'POST', token,
      body: agentInput(draft, '丙门店一箱春卷45元') });
    assert.equal(cleanTurn.status, 202);
    assert.equal((await waitForAgent(api, token, cleanTurn.data.turnId)).status, 'completed');

    draft = await read(api, token);
    nextOps = () => [{ action: 'add', customer: '丙门店', product: '春卷', quantity: '2', unit: '箱', price: '45' }];
    const dupTurn = await api.request('/v1/agent/turns', { method: 'POST', token,
      body: agentInput(draft, '丙门店再来两箱春卷45元') });
    assert.equal(dupTurn.status, 202);
    assert.equal((await waitForAgent(api, token, dupTurn.data.turnId)).status, 'completed');

    // 校验 filter=manual_edited 仅命中回合 2 且附带 manualDiffs
    const manualOnly = await api.request(`/admin/api/accounts/${account.id}/quality-turns?filter=manual_edited&days=7`, {
      authorization: auth,
    });
    assert.equal(manualOnly.status, 200, JSON.stringify(manualOnly.data));
    assert.deepEqual(manualOnly.data.turns.map(turn => turn.id), [editedTurn.data.turnId]);
    assert.equal(manualOnly.data.turns[0].manualEdited, true);
    assert.equal(manualOnly.data.turns[0].manualDiffs.length, 1);
    assert.equal(manualOnly.data.turns[0].manualDiffs[0].changes[0].fields[0].after, '安井鱼豆腐');

    // 校验 filter=all 返回 summary.topRules 排序正确（count DESC, ruleId ASC）
    const allTurns = await api.request(`/admin/api/accounts/${account.id}/quality-turns?filter=all&days=7`, {
      authorization: auth,
    });
    assert.equal(allTurns.status, 200, JSON.stringify(allTurns.data));
    assert.equal(allTurns.data.turns.length, 5);
    assert.ok(Array.isArray(allTurns.data.summary?.topRules));
    assert.equal(allTurns.data.summary.topRules[0].ruleId, 'edit.ungrounded_price');
    assert.equal(allTurns.data.summary.topRules[0].decision, 'block');
    assert.equal(allTurns.data.summary.topRules[0].layer, 'edit');
    assert.equal(allTurns.data.summary.topRules[0].count, 2);
    assert.equal(allTurns.data.summary.topRules[0].turnCount, 2);
    assert.equal(allTurns.data.summary.topRules[1].ruleId, 'edit.duplicate_product_ambiguity');
    assert.equal(allTurns.data.summary.topRules[1].count, 1);
    assert.equal(allTurns.data.summary.topRules[1].turnCount, 1);

    // 校验 dashboard 返回 ai7d.topRules 与 ai7d.firstPassRate
    const dash = await api.request(`/admin/api/accounts/${account.id}/dashboard`, { authorization: auth });
    assert.equal(dash.status, 200, JSON.stringify(dash.data));
    assert.equal(dash.data.ai7d.topRules[0].ruleId, 'edit.ungrounded_price');
    assert.equal(dash.data.ai7d.topRules[0].count, 2);
    assert.equal(dash.data.ai7d.topRules[1].ruleId, 'edit.duplicate_product_ambiguity');
    assert.equal(dash.data.ai7d.firstPassRate.denominator, 2);
    assert.equal(dash.data.ai7d.firstPassRate.numerator, 1);

    // 离线渲染守卫：首页总览 + 质检页 manual_edited 筛选、topRules、manual_diff 对照与 XSS 转义
    const { adminDataScript } = require('../../code/server-dist/server/admin/page-data');
    const { adminOpsScript } = require('../../code/server-dist/server/admin/page-ops');
    const { adminStyles } = require('../../code/server-dist/server/admin/page-styles');
    for (const cssClass of ['.top-rules-box', '.rule-summary-bar', '.manual-diff-box', '.diff-change-row']) {
      assert.ok(adminStyles.includes(cssClass), `adminStyles 缺少样式类 ${cssClass}`);
    }
    let renderedHtml = '';
    const viewEl = {
      get innerHTML() { return renderedHtml; },
      set innerHTML(html) { renderedHtml = String(html); },
      querySelectorAll() { return []; },
    };
    const esc = value => String(value === null || value === undefined ? '' : value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    const views = {};
    const state = { token: 'tok', section: 'dashboard', accountId: 'acc-1', qualityFilter: { filter: 'manual_edited' } };
    const dashboardFixture = {
      pulse: { stage: 'draft', storeCount: 1, deliveredCount: 0, pendingPriceCount: 0, knownAmountCents: 1000 },
      todos: { missingUnitCount: 0, attentionTurnCount7d: 0, openMistakeCount: 0 },
      ai7d: {
        turnCount: 3, avgElapsedMs: 1200, inputTokens: 100, outputTokens: 20, estimatedCostYuan: 0.01,
        autoPriceHitRate: { numerator: 1, denominator: 2, rate: 0.5 },
        firstPassRate: { numerator: 1, denominator: 2, rate: 0.5 },
        manualDiff7d: { saveCount: 1, editedLineCount: 1, correctedLineCount: 1, deletedLineCount: 0, addedLineCount: 2, topEditedFields: [] },
        topRules: [{ ruleId: 'catalog.unit_mismatch_price_cleared', decision: 'block', layer: 'catalog', count: 12, turnCount: 4 }],
      },
    };
    const qualityFixture = {
      summary: { topRules: [{ ruleId: 'catalog.unit_mismatch_price_cleared', decision: 'block', layer: 'catalog', count: 12, turnCount: 4 }] },
      turns: [{
        id: 'turn-manual-1', createdAt: '2026-11-28T05:00:00Z', elapsedMs: 600,
        status: 'completed', undone: false, unpriced: false, question: false, manualEdited: true,
        userText: '乙门店两箱鱼豆腐', assistantText: '草稿已更新。', materials: [], events: [],
        manualDiffs: [{
          createdAt: '2026-11-28T05:01:00Z', fromRevision: 1, toRevision: 2, editedCount: 1, deletedCount: 1, addedCount: 1,
          changes: [
            { kind: 'edited', customer: '乙门店', product: '<script>alert(1)</script>鱼豆腐',
              fields: [{ field: 'product', before: '鱼豆腐', after: '安井<b>鱼豆腐</b>' }] },
            { kind: 'deleted', customer: '乙门店', product: '多余行', quantity: '1', unit: '箱' },
            { kind: 'added', customer: '乙门店', product: '补录虾滑', quantity: '2', unit: '袋', price: '30' },
          ],
        }],
      }],
    };
    const apiMock = async path => path.includes('/dashboard') ? dashboardFixture : { database: { reachable: true }, wechat: {}, models: {} };
    const sandbox = {
      window: {
        __dispatchAdmin: {
          state, views, esc, api: apiMock,
          centsToYuan: c => (c / 100).toFixed(2), moneyText: c => `¥${(c / 100).toFixed(2)}`,
          moneyHtml: c => `<span>¥${(c / 100).toFixed(2)}</span>`,
          fmtDay: s => s, fmtTime: s => s, toast: () => {}, copyText: () => {}, openModal: () => {},
          currentAccount: () => ({ id: 'acc-1', remarkName: '老张' }),
          accountLabel: () => '老张',
          updateNavBadges: () => {},
          errorCard: m => `<div>${m}</div>`,
          loadMaterialUrl: () => Promise.resolve(''),
          loadAccounts: () => Promise.resolve(),
        },
      },
      document: {
        getElementById: id => id === 'view' ? viewEl : null,
        querySelector: () => null,
        querySelectorAll: () => [],
        addEventListener: () => {},
      },
      fetch: async () => ({ ok: true, status: 200, text: async () => JSON.stringify(qualityFixture) }),
      setTimeout, clearTimeout, URL, encodeURIComponent,
    };
    vm.runInNewContext(adminOpsScript, sandbox);
    vm.runInNewContext(adminDataScript, sandbox);

    // 首页总览渲染校验
    views.dashboard.mount();
    await new Promise(resolveWait => setTimeout(resolveWait, 30));
    assert.ok(renderedHtml.includes('AI 一次做对率'), '首页应渲染 AI 一次做对率指标卡');
    assert.ok(renderedHtml.includes('50.0%'), '首页应渲染一次做对率百分比');
    assert.ok(renderedHtml.includes('1 处人工纠错 / 2 行手动补录'), '首页应展示纠错与补录摘要');
    assert.ok(renderedHtml.includes('高频控制层裁决 Top 5'), '首页应展示高频裁决条带');
    assert.ok(renderedHtml.includes('catalog.unit_mismatch_price_cleared'), '首页应展示 ruleId');
    assert.ok(renderedHtml.includes('去质检排查'), '首页应提供跳转质检入口');

    // 对话质检页渲染校验
    state.section = 'quality';
    views.quality.mount();
    await new Promise(resolveWait => setTimeout(resolveWait, 30));
    assert.ok(renderedHtml.includes('data-quality-filter="manual_edited"'), '质检筛选应包含 manual_edited');
    assert.ok(renderedHtml.includes('有人工改单'), '质检卡片应展示有人工改单徽章');
    assert.ok(renderedHtml.includes('catalog.unit_mismatch_price_cleared'), '质检顶部应渲染 ruleId 聚合条');
    assert.ok(renderedHtml.includes('配送员后续手动修正对照'), '质检卡片应渲染 manual_diff 对照区块');
    assert.ok(renderedHtml.includes('品名：鱼豆腐 → 安井&lt;b&gt;鱼豆腐&lt;/b&gt;'), '字段对比须正确渲染并转义');
    assert.ok(renderedHtml.includes('&lt;script&gt;alert(1)&lt;/script&gt;鱼豆腐'), '品名中的 script 标签必须转义');
    assert.equal(renderedHtml.includes('<script>alert(1)</script>'), false);
    assert.ok(renderedHtml.includes('删行'), '应渲染删行徽章');
    assert.ok(renderedHtml.includes('补行'), '应渲染补行徽章');
  } finally {
    await api.stop();
  }
});

test('7.2 offline: caseRedactor redacts rawExtraction/manual_diff/roundReceipt and admin scripts render safely with XSS and prototype guards', async () => {
  const { caseRedactor } = require('../../code/server-dist/server/admin/quality');
  const { adminDataScript } = require('../../code/server-dist/server/admin/page-data');
  const { adminOpsScript } = require('../../code/server-dist/server/admin/page-ops');
  const { adminStyles } = require('../../code/server-dist/server/admin/page-styles');

  const mockClient = {
    query: async sql => {
      if (sql.includes('FROM dispatch.parties')) return { rows: [{ id: 'p1', name: '私密鲜品店' }] };
      if (sql.includes('FROM dispatch.customer_aliases')) return { rows: [{ alias: '老鲜品', customerId: 'p1' }] };
      return { rows: [] };
    },
  };
  const snapshot = {
    environment: { parties: [], aliases: [] },
    observed: {
      customerLinks: [],
      models: [{ tool: 'extract_image', materialId: '12345678-aaaa-bbbb-cccc-1234567890ab' }],
      tools: [{
        name: 'import_image',
        result: {
          outcome: 'applied',
          rawExtraction: {
            operationCount: 1, truncated: false,
            operations: [{ customer: '私密鲜品店', product: '冻虾 13912345678 boss@secret.test', quantity: '2', unit: '箱' }],
          },
        },
      }],
      assistantText: '本轮共整理 1 家（图 1 张）：宏伟(福客多)572车小孤山（图1 · 1样）',
    },
  };
  const extraEndPayload = {
    roundReceipt: { customerCount: 1, sourceHeader: '图 1 张', failedImageCount: 0,
      items: [{ customerId: 'c1', customer: '宏伟(福客多)572车小孤山', unnamed: false, sourceText: '图1', added: 1 }] },
  };
  const redact = await caseRedactor(mockClient, 'acc-1', snapshot, extraEndPayload);
  const out = redact(snapshot);
  const outDiff = redact({
    lastTurnId: 'turn-1', editedFields: ['customer', 'price'],
    changes: [{
      kind: 'edited', lineId: 'l1', draftCustomerId: 'c1', customer: '私密鲜品店', product: '冻虾 13800138000',
      beforePriceSource: 'catalog', afterPriceSource: 'manual',
      fields: [{ field: 'customer', before: '老鲜品', after: '私密鲜品店' }],
    }],
  });
  assert.equal(out.observed.models[0].materialId, '12345678-aaaa-bbbb-cccc-1234567890ab');
  assert.equal(JSON.stringify(out).includes('私密鲜品店'), false);
  assert.equal(JSON.stringify(out).includes('宏伟(福客多)572车小孤山'), false);
  assert.equal(JSON.stringify(out).includes('13912345678'), false);
  assert.equal(JSON.stringify(out).includes('boss@secret.test'), false);
  assert.equal(outDiff.lastTurnId, 'turn-1');
  assert.deepEqual(outDiff.editedFields, ['customer', 'price']);
  assert.equal(outDiff.changes[0].kind, 'edited');
  assert.equal(outDiff.changes[0].beforePriceSource, 'catalog');
  assert.equal(outDiff.changes[0].afterPriceSource, 'manual');
  assert.equal(JSON.stringify(outDiff).includes('私密鲜品店'), false);
  assert.equal(JSON.stringify(outDiff).includes('13800138000'), false);

  for (const cssClass of ['.top-rules-box', '.rule-summary-bar', '.manual-diff-box', '.diff-change-row', '.raw-extract-details']) {
    assert.ok(adminStyles.includes(cssClass), `adminStyles 缺少样式类 ${cssClass}`);
  }
  let renderedHtml = '';
  const viewEl = {
    get innerHTML() { return renderedHtml; },
    set innerHTML(html) { renderedHtml = String(html); },
    querySelectorAll() { return []; },
  };
  const esc = value => String(value === null || value === undefined ? '' : value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  const views = {};
  const state = { token: 'tok', section: 'dashboard', accountId: 'acc-1', qualityFilter: { filter: 'manual_edited' } };
  const dashboardFixture = {
    pulse: { stage: 'draft', storeCount: 1, deliveredCount: 0, pendingPriceCount: 0, knownAmountCents: 1000 },
    todos: { missingUnitCount: 0, attentionTurnCount7d: 0, openMistakeCount: 0 },
    ai7d: {
      turnCount: 2, avgElapsedMs: 900, inputTokens: 80, outputTokens: 20, estimatedCostYuan: 0.01,
      autoPriceHitRate: { numerator: 1, denominator: 2, rate: 0.5 },
      firstPassRate: { numerator: 0, denominator: 0, rate: Number.NaN },
      manualDiff7d: { saveCount: 0, editedLineCount: 0, correctedLineCount: 0, deletedLineCount: 0, addedLineCount: 0, topEditedFields: [] },
      topRules: [{ ruleId: 'edit.test<svg>', decision: 'toString', layer: 'edit', count: 3, turnCount: 2 }],
    },
  };
  const qualityFixture = {
    summary: { topRules: [{ ruleId: 'catalog.unit_mismatch_price_cleared', decision: 'constructor', layer: 'catalog', count: 5, turnCount: 2 }] },
    turns: [{
      id: 'turn-1', createdAt: '2026-11-28T05:00:00Z', elapsedMs: 600,
      status: 'completed', undone: false, unpriced: false, question: false, manualEdited: true,
      userText: '测试', assistantText: '完成', materials: [],
      events: [
        { seq: 1, kind: 'model', payload: { tool: 'extract_image', model: 'v1', promptVersion: 'p1', outcome: 'received_json', elapsedMs: 50, inputTokens: 10, outputTokens: 5, materialId: 'abcdef12-0000' } },
        { seq: 2, kind: 'tool', payload: { name: 'import_image', arguments: { materialId: 'abcdef12-0000' }, result: { outcome: 'applied', rawExtraction: { operationCount: 1, truncated: false, operations: [null, { customer: '<img src=x>', product: '鱼豆付', quantity: '2', unit: '箱' }] } } } },
      ],
      manualDiffs: [{
        createdAt: '2026-11-28T05:01:00Z',
        changes: [{ kind: 'edited', customer: '甲店', product: '<script>x</script>', fields: [{ field: 'constructor', before: 'A', after: 'B' }] }],
      }],
    }],
  };
  const sandbox = {
    window: {
      __dispatchAdmin: {
        state, views, esc,
        api: async path => path.includes('/dashboard') ? dashboardFixture : { database: { reachable: true }, wechat: {}, models: {} },
        centsToYuan: c => (c / 100).toFixed(2), moneyText: c => `¥${(c / 100).toFixed(2)}`,
        moneyHtml: c => `<span>¥${(c / 100).toFixed(2)}</span>`,
        fmtDay: s => s, fmtTime: s => s, toast: () => {}, copyText: () => {}, openModal: () => {},
        currentAccount: () => ({ id: 'acc-1', remarkName: '老张' }), accountLabel: () => '老张',
        updateNavBadges: () => {}, errorCard: m => `<div>${m}</div>`,
        loadMaterialUrl: () => Promise.resolve(''), loadAccounts: () => Promise.resolve(),
      },
    },
    document: { getElementById: id => id === 'view' ? viewEl : null, querySelector: () => null, querySelectorAll: () => [], addEventListener: () => {} },
    fetch: async () => ({ ok: true, status: 200, text: async () => JSON.stringify(qualityFixture) }),
    setTimeout, clearTimeout, URL, encodeURIComponent,
  };
  vm.runInNewContext(adminOpsScript, sandbox);
  vm.runInNewContext(adminDataScript, sandbox);
  views.dashboard.mount();
  await new Promise(r => setTimeout(r, 30));
  assert.ok(renderedHtml.includes('AI 一次做对率'));
  assert.ok(renderedHtml.includes('暂无已完成 AI 录单'));
  assert.equal(renderedHtml.includes('NaN'), false, 'NaN 一次做对率不得直接渲染');
  assert.ok(renderedHtml.includes('edit.test&lt;svg&gt;'));
  assert.ok(renderedHtml.includes('>toString<'));

  state.section = 'quality';
  views.quality.mount();
  await new Promise(r => setTimeout(r, 30));
  assert.ok(renderedHtml.includes('图片 #abcdef12'));
  assert.ok(renderedHtml.includes('&lt;img src=x&gt;'));
  assert.ok(renderedHtml.includes('&lt;script&gt;x&lt;/script&gt;'));
  assert.ok(renderedHtml.includes('constructor：A → B'));
  assert.equal(renderedHtml.includes('<script>x</script>'), false);
});
