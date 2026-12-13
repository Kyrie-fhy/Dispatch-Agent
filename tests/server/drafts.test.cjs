const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { createHash, randomBytes, randomUUID } = require('node:crypto');
const http = require('node:http');
const { readFile } = require('node:fs/promises');
const { resolve } = require('node:path');
const { test } = require('node:test');
const { isDeepStrictEqual } = require('node:util');
const { Pool } = require('pg');
const { databaseOptions } = require('../../code/server-dist/server/database');
const { migrate } = require('../../code/server-dist/server/migrate');
const { startLocalServer } = require('../../code/server-dist/server/main');
const { configuredWechatLogin } = require('../../code/server-dist/server/wechat-login');
const { configuredImageModel, configuredTextModel, imagePromptVersion, textPromptVersion } = require('../../code/server-dist/server/text-model');
const { configuredSpeechModel, configuredVoiceCorrector, correctVoiceText, sanitizeVoiceCorrection } =
  require('../../code/server-dist/server/voice');
const { CatalogStore } = require('../../code/server-dist/server/catalog');
const { catalogCsvColumns } = require('../../code/server-dist/server/catalog-core/catalog');
const { configuredAgentModel, agentPrompt, agentPromptVersion, agentTools } = require('../../code/server-dist/server/agent/model');
const { configuredIntentModel, intentPromptVersion } = require('../../code/server-dist/server/agent/intent');
const { configuredDeliveryModel, deliveryPromptVersion } = require('../../code/server-dist/server/agent/delivery-model');
const { HttpError } = require('../../code/server-dist/server/http-error');
const s6 = require('../fixtures/s6-text-cases.cjs');
const { materialChunkBytes } = require('../../code/server-dist/miniprogram/core/materials');

async function isolatedDatabase(t, beforeMigrate) {
  const url = new URL(process.env.DISPATCH_TEST_ADMIN_URL);
  assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname), 'The test cluster must be local');
  const name = `dispatch_test_${randomBytes(8).toString('hex')}`;
  const password = randomBytes(24).toString('hex');
  const admin = new Pool({ connectionString: url.href, connectionTimeoutMillis: 5000 });
  let migrationPool;
  const services = new Set();
  t.after(async () => {
    try {
      for (const stop of services) await stop();
      await migrationPool?.end();
      await admin.query(`DROP DATABASE IF EXISTS ${name}`);
      await admin.query(`DROP ROLE IF EXISTS ${name}`);
    } finally {
      await admin.end();
    }
  });
  await admin.query(`CREATE DATABASE ${name} TEMPLATE template0`);
  url.pathname = `/${name}`;
  migrationPool = new Pool({ connectionString: url.href });
  if (beforeMigrate) await beforeMigrate(migrationPool, name);
  await migrate(migrationPool);
  await migrate(migrationPool);
  await admin.query(`CREATE ROLE ${name} LOGIN PASSWORD '${password}'`);
  await admin.query(`GRANT dispatch_app TO ${name}`);
  url.username = name;
  url.password = password;

  return { name, appUrl: url.href, admin: migrationPool, services,
    pool: () => new Pool({ connectionString: url.href, connectionTimeoutMillis: 5000 }) };
}

function runPostgresClient(tool, database, args, input) {
  assert.match(database, /^dispatch_test_[0-9a-f]{16}$/);
  const url = new URL(process.env.DISPATCH_TEST_ADMIN_URL);
  const container = process.env.DISPATCH_TEST_PG_CONTAINER;
  const connection = {
    PGHOST: container ? '127.0.0.1' : url.hostname.replace(/^\[|\]$/g, ''),
    PGPORT: container ? '5432' : (url.port || '5432'),
    PGUSER: decodeURIComponent(url.username),
    PGPASSWORD: decodeURIComponent(url.password),
    PGDATABASE: database,
    PGSSLMODE: url.searchParams.get('sslmode') ?? 'prefer',
    PGCONNECT_TIMEOUT: '5',
  };
  const environment = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('PG')));
  const directory = process.env.DISPATCH_TEST_PG_BIN;
  const options = { input, env: { ...environment, ...connection }, timeout: 15_000, maxBuffer: 8 * 1024 * 1024 };
  const argumentsForTool = ['--no-password', ...args];
  const result = container
    ? spawnSync('docker', ['exec', '-i', ...Object.keys(connection).flatMap(key => ['-e', key]), container, tool, ...argumentsForTool], options)
    : spawnSync(directory ? resolve(directory, tool) : tool, argumentsForTool, options);
  if (result.error) throw result.error;
  assert.equal(result.status, 0, `${tool} failed: ${result.stderr.toString()}`);
  return result.stdout;
}

async function start(db, wechat, textModel, imageModel, speechModel, agentModel,
  intentModel = agentModel && (async () => ({ draft: true, preview: false, query: false, answering: false })), deliveryModel,
  voiceCorrector) {
  const pool = db.pool();
  let server;
  try {
    server = await startLocalServer(pool, 0, wechat, textModel, imageModel, speechModel, agentModel, intentModel, deliveryModel,
      undefined, voiceCorrector);
  } catch (error) {
    await pool.end();
    throw error;
  }
  const origin = `http://127.0.0.1:${server.address().port}`;

  const stop = async () => {
    db.services.delete(stop);
    const closed = new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    server.closeIdleConnections();
    try { await closed; } finally { await pool.end(); }
  };
  db.services.add(stop);

  return {
    origin,
    async request(path, { method = 'GET', token, body, chunk, offset, headers: extraHeaders } = {}) {
      const headers = { ...extraHeaders };
      if (token) headers.authorization = `Bearer ${token}`;
      if (body !== undefined) headers['content-type'] = 'application/json';
      if (chunk) {
        headers['content-type'] ??= 'application/octet-stream';
        if (offset !== undefined) headers['x-material-offset'] = String(offset);
      }
      const response = await fetch(origin + path, {
        method, headers, body: chunk ?? (body === undefined ? undefined : JSON.stringify(body)),
      });
      return { status: response.status, data: response.status === 204 ? null : await response.json() };
    },
    stop,
  };
}

test('trial API uses local PostgreSQL with a restricted role and disables development login', { timeout: 20_000 }, async t => {
  const db = await isolatedDatabase(t);
  const url = new URL(db.appUrl);
  url.search = '?sslmode=disable';
  const env = { DISPATCH_SERVER_MODE: 'trial', DISPATCH_DB_URL: url.href,
    DISPATCH_WECHAT_APP_ID: 'wx1111111111111111', DISPATCH_WECHAT_APP_SECRET: 'trial-test-secret' };
  const pool = () => new Pool(databaseOptions('DISPATCH_DB_URL', env));
  const api = await start({ ...db, pool }, configuredWechatLogin(env));
  assert.deepEqual(await api.request('/healthz'), { status: 200, data: { status: 'ready' } });
  const { rows } = await db.admin.query(`
    SELECT ssl FROM pg_stat_ssl JOIN pg_stat_activity USING (pid) WHERE usename = $1 AND datname = $1`, [db.name]);
  assert.deepEqual(rows, [{ ssl: false }]);
  const hostStatus = await new Promise((resolve, reject) => {
    http.get(`${api.origin}/healthz`, { headers: { Host: 'dispatch-api.example.com' } }, response => {
      response.resume();
      resolve(response.statusCode);
    }).on('error', reject);
  });
  assert.equal(hostStatus, 400);
  assert.equal((await api.request('/v1/session/development', { method: 'POST', body: { account: 'a' } })).status, 404);
  assert.equal((await api.request('/v1/session/wechat', { method: 'POST', body: {} })).status, 400);
});

function materialInput(draft, payload, requestId) {
  return { draftId: draft.id, revision: draft.revision, requestId, name: '材料.png', size: payload.length,
    digest: createHash('sha256').update(payload).digest('hex') };
}

test('materials resume after interruption and restart with account and draft revision checks', { timeout: 20_000 }, async t => {
  const db = await isolatedDatabase(t);
  let api = await start(db);
  let a = await login(api, 'a');
  const b = await login(api, 'b');
  const draft = await read(api, a);
  const contents = randomBytes(2 * materialChunkBytes + 7);
  const transfer = materialInput(draft, contents, 'material-a');
  const begin = (token, body) => api.request('/v1/materials', { method: 'POST', token, body });
  const rejected = await begin(a, { ...transfer, name: '材料.mp3' });
  assert.equal(rejected.status, 400);
  assert.equal(rejected.data.error, 'invalid_material');
  assert.deepEqual((await api.request('/v1/materials', { token: a })).data, { materials: [] });
  assert.equal((await begin(b, transfer)).status, 404);
  const started = await begin(a, transfer);
  assert.equal(started.status, 201);
  assert.equal(started.data.material.draftCurrent, true);
  assert.deepEqual(await begin(a, transfer), started);
  assert.equal((await begin(a, { ...transfer, name: '换文件.png' })).data.error, 'request_conflict');
  const path = `/v1/materials/${started.data.material.id}`;
  const readMaterial = (token = a) => api.request(path, { token });
  const put = (offset, chunk, token = a) => api.request(path + '/chunks', { method: 'PUT', token, offset, chunk });
  const first = contents.subarray(0, materialChunkBytes);
  const second = contents.subarray(materialChunkBytes, 2 * materialChunkBytes);
  const last = contents.subarray(2 * materialChunkBytes);
  assert.equal((await readMaterial(b)).status, 404);
  assert.deepEqual((await api.request('/v1/materials', { token: b })).data, { materials: [] });
  assert.equal((await put(0, first, b)).status, 404);
  assert.equal((await put(materialChunkBytes, second)).data.error, 'material_offset');
  const written = await put(0, first);
  assert.equal(written.status, 200);
  assert.equal(written.data.material.received, first.length);
  assert.deepEqual(await put(0, first), written);
  assert.equal((await put(0, Buffer.alloc(first.length))).data.error, 'material_chunk_conflict');

  await new Promise((resolve, reject) => {
    const request = http.request(api.origin + path + '/chunks', { method: 'PUT', headers: {
      authorization: `Bearer ${a}`, 'content-type': 'application/octet-stream', 'content-length': second.length,
      'x-material-offset': first.length,
    } });
    request.on('error', error => error.code === 'ECONNRESET' ? resolve() : reject(error));
    request.on('close', resolve);
    request.write(second.subarray(0, 350), () => request.destroy());
  });
  assert.deepEqual(await readMaterial(), written);
  await api.stop();
  api = await start(db);
  a = await login(api, 'a');
  assert.equal((await readMaterial()).data.material.received, first.length);
  assert.equal((await save(api, a, draft, 'material-draft-edit', '材料保存后修改')).status, 200);
  assert.equal((await begin(a, { ...transfer, requestId: 'old-revision' })).data.error, 'material_draft_changed');
  assert.equal((await begin(a, transfer)).data.material.draftCurrent, false);
  assert.equal((await put(first.length, second)).data.material.received, first.length + second.length);
  assert.equal((await put(first.length + second.length, Buffer.alloc(last.length))).data.error, 'material_digest');
  assert.equal((await readMaterial()).data.material.received, first.length + second.length);

  const finish = await put(first.length + second.length, last);
  assert.equal(finish.status, 200);
  assert.equal(finish.data.material.status, 'ready');
  assert.equal(finish.data.material.draftCurrent, false);
  assert.deepEqual(await put(first.length + second.length, last), finish);
  const { rows } = await db.admin.query('SELECT content FROM dispatch.material_chunks ORDER BY byte_offset');
  assert.deepEqual(Buffer.concat(rows.map(row => row.content)), contents);
  assert.equal((await read(api, a)).customers[0].customer, '材料保存后修改');
});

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

function save(api, token, draft, requestId, customerName) {
  const customers = draft.customers.map((customer, index) => index === 0 ? { ...customer, customer: customerName } : customer);
  return api.request(`/v1/drafts/${draft.id}`, {
    method: 'PUT', token, body: { requestId, revision: draft.revision, customers },
  });
}

test('PostgreSQL persists each account draft across server restart and blocks cross-account access', { timeout: 20_000 }, async t => {
  const db = await isolatedDatabase(t);
  let api = await start(db);
  await assert.rejects(startLocalServer(db.admin, 0), /非管理员数据库账号/);

  assert.deepEqual(await api.request('/healthz'), { status: 200, data: { status: 'ready' } });
  assert.equal((await api.request('/v1/workspace')).status, 401);
  assert.equal((await api.request('/v1/session/development', { method: 'POST', body: { account: 'c' } })).status, 400);
  const a = await login(api, 'a');
  const b = await login(api, 'b');
  const draftA = await read(api, a);
  const draftB = await read(api, b);
  assert.notEqual(draftA.id, draftB.id);

  // The same request ID is independent in each account.
  const savedA = await save(api, a, draftA, 'first', '客户甲');
  assert.equal(savedA.status, 200);
  assert.equal((await save(api, b, draftB, 'first', '客户乙')).status, 200);
  assert.equal((await api.request(`/v1/drafts/${draftA.id}`, { token: b })).status, 404);
  assert.equal((await save(api, b, draftA, 'wrong-account', '意外覆盖')).status, 404);

  const accounts = await db.admin.query("SELECT id, identity_subject FROM dispatch.accounts ORDER BY identity_subject");
  const direct = db.pool();
  try {
    const client = await direct.connect();
    try {
      assert.deepEqual((await client.query('SELECT draft_id FROM dispatch.workspaces')).rows, []);
      await client.query('BEGIN');
      await client.query("SELECT set_config('dispatch.account_id', $1, true)", [accounts.rows[0].id]);
      assert.deepEqual((await client.query('SELECT draft_id FROM dispatch.workspaces')).rows, [{ draft_id: draftA.id }]);
      assert.equal((await client.query('SELECT request_id FROM dispatch.request_results')).rowCount, 1);
      const untouched = await client.query('UPDATE dispatch.workspaces SET draft_revision = 200 WHERE draft_id = $1', [draftB.id]);
      assert.equal(untouched.rowCount, 0);
      await client.query('COMMIT');
      assert.deepEqual((await client.query('SELECT draft_id FROM dispatch.workspaces')).rows, []);
    } finally {
      client.release();
    }
  } finally {
    await direct.end();
  }

  await api.stop();
  api = await start(db);
  const resumed = await login(api, 'a');
  assert.notEqual(resumed, a);
  assert.equal((await read(api, resumed)).customers[0].customer, '客户甲');
  assert.deepEqual(await save(api, resumed, draftA, 'first', '客户甲'), savedA);
  assert.equal((await read(api, resumed)).revision, 1);
  assert.equal((await read(api, b)).customers[0].customer, '客户乙');
  assert.equal((await api.request('/v1/session', { method: 'DELETE', token: resumed })).status, 204);
  assert.equal((await api.request('/v1/workspace', { token: resumed })).status, 401);
});

test('draft saves retry once, reject stale revisions and roll back when the result cannot be recorded', { timeout: 20_000 }, async t => {
  const db = await isolatedDatabase(t);
  const api = await start(db);
  const a = await login(api, 'a');
  const initial = await read(api, a);

  const attempted = await Promise.all([
    save(api, a, initial, 'edit-1', '第一页'),
    save(api, a, initial, 'edit-2', '第二页'),
  ]);
  assert.deepEqual(attempted.map(result => result.status).sort(), [200, 409]);
  const index = attempted.findIndex(result => result.status === 200);
  const winner = attempted[index];
  assert.equal(attempted[1 - index].data.error, 'draft_changed');
  const replay = await save(api, a, initial, `edit-${index + 1}`, winner.data.draft.customers[0].customer);
  assert.deepEqual(replay, winner);
  const changed = await save(api, a, initial, `edit-${index + 1}`, '不同内容');
  assert.equal(changed.status, 409);
  assert.equal(changed.data.error, 'request_conflict');

  // Fail the second write of the transaction after the updated draft would have been written.
  await db.admin.query("ALTER TABLE dispatch.request_results ADD CONSTRAINT test_write_failure CHECK (request_id <> 'try-again')");
  const failed = await save(api, a, winner.data.draft, 'try-again', '恢复后的编辑');
  assert.equal(failed.status, 500);
  assert.deepEqual(await read(api, a), winner.data.draft);
  await db.admin.query('ALTER TABLE dispatch.request_results DROP CONSTRAINT test_write_failure');
  const retried = await save(api, a, winner.data.draft, 'try-again', '恢复后的编辑');
  assert.equal(retried.status, 200);
  assert.equal(retried.data.draft.revision, 2);
  assert.equal(retried.data.draft.customers[0].customer, '恢复后的编辑');
});

function line(id, brand, unit, quantity, price) {
  return { id, product: '水饺', brand, specification: '500g', unit, quantity, price };
}

function exampleCustomers(price = '82') {
  return [
    { id: 'sheet-a', customer: '客户 A', partyId: null, items: [line('line-a', '安井', '箱', '2', price)] },
    { id: 'sheet-b', customer: '客户 B', partyId: null, items: [
      line('line-b-box', '安井', '箱', '3', '80'), line('line-b-bag', '安井', '袋', '3', '20'),
    ] },
    { id: 'sheet-c', customer: '客户 C', partyId: null, items: [line('line-c', '三全', '箱', '1', '75')] },
  ];
}

async function putCustomers(api, token, draft, requestId, customers) {
  const result = await api.request(`/v1/drafts/${draft.id}`, {
    method: 'PUT', token, body: { requestId, revision: draft.revision, customers },
  });
  assert.equal(result.status, 200, JSON.stringify(result.data));
  return result.data.draft;
}

function tripCommand(api, token, action, body) {
  return api.request(`/v1/trips/${action}`, { method: 'POST', token, body });
}

function preview(api, token, draft, requestId) {
  return tripCommand(api, token, 'preview', { draftId: draft.id, revision: draft.revision, requestId });
}

function confirm(api, token, previewId, requestId) {
  return tripCommand(api, token, 'confirm', { previewId, requestId });
}

test('upgraded drafts preview the saved revision and concurrent confirms create one formal trip', { timeout: 20_000 }, async t => {
  const existingDraft = { id: randomUUID(), revision: 4, customers: exampleCustomers('78') };
  const db = await isolatedDatabase(t, async admin => {
    await admin.query(`CREATE SCHEMA dispatch;
      CREATE TABLE dispatch.schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`);
    const path = resolve(__dirname, '../../code/server/migrations/001_drafts.sql');
    await admin.query(await readFile(path, 'utf8'));
    await admin.query("INSERT INTO dispatch.schema_migrations (name) VALUES ('001_drafts.sql')");
    const account = randomUUID();
    await admin.query("INSERT INTO dispatch.accounts VALUES ($1, 'development', 'a')", [account]);
    await admin.query('INSERT INTO dispatch.workspaces (account_id, draft_id, draft_revision, draft_customers) VALUES ($1, $2, $3, $4)',
      [account, existingDraft.id, existingDraft.revision, JSON.stringify(existingDraft.customers)]);
  });

  let api = await start(db);
  const a = await login(api, 'a');
  const b = await login(api, 'b');
  const original = await read(api, a);
  assert.deepEqual(original, existingDraft);
  const old = await preview(api, a, original, 'old-preview');
  assert.equal(old.status, 200);
  assert.equal(old.data.preview.totalCents, 53100);
  assert.deepEqual(old.data.preview.choices, [null, null, null]);
  assert.equal((await api.request(`/v1/trips/${original.id}`, { token: a })).status, 404);
  const unconfirmed = (await api.request('/v1/workspace', { token: a })).data;
  assert.equal(unconfirmed.currentTrip, null);
  assert.equal(unconfirmed.draftConfirmed, false);
  assert.deepEqual(unconfirmed.parties, []);
  assert.equal((await db.admin.query('SELECT 1 FROM dispatch.sheets')).rowCount, 0);

  const updated = await putCustomers(api, a, original, 'update-price', exampleCustomers());
  const stale = await confirm(api, a, old.data.preview.previewId, 'stale-confirm');
  assert.equal(stale.status, 409);
  assert.equal(stale.data.error, 'draft_changed');
  const next = await preview(api, a, updated, 'new-preview');
  assert.equal(next.status, 200);
  assert.equal(next.data.preview.totalCents, 53900);
  const currentPreview = next.data.preview.previewId;
  assert.equal((await preview(api, a, updated, 'same-version')).data.preview.previewId, currentPreview);
  assert.equal((await confirm(api, b, currentPreview, 'wrong-account')).status, 404);

  const results = await Promise.all([
    confirm(api, a, currentPreview, 'confirm-trip-a'),
    confirm(api, a, currentPreview, 'confirm-trip-a'),
    confirm(api, a, currentPreview, 'confirm-trip-b'),
  ]);
  for (const result of results) {
    assert.equal(result.status, 200, JSON.stringify(result.data));
    assert.deepEqual(result.data, results[0].data);
  }
  const firstTrip = results[0].data;
  assert.equal(firstTrip.trip.id, updated.id);
  assert.equal(firstTrip.trip.versions.length, 1);
  assert.equal(firstTrip.trip.versions[0].totalCents, 53900);
  assert.deepEqual(firstTrip.trip.statuses, {
    'line-a': 'pending', 'line-b-box': 'pending', 'line-b-bag': 'pending', 'line-c': 'pending',
  });
  assert.deepEqual(firstTrip.picking.map(({ brand, unit, quantity }) => [brand, unit, quantity]),
    [['安井', '箱', 5], ['安井', '袋', 3], ['三全', '箱', 1]]);
  assert.equal((await db.admin.query('SELECT 1 FROM dispatch.trips')).rowCount, 1);
  assert.equal((await db.admin.query('SELECT 1 FROM dispatch.trip_versions')).rowCount, 1);
  assert.equal((await db.admin.query('SELECT 1 FROM dispatch.parties')).rowCount, 3);
  assert.equal((await api.request(`/v1/trips/${original.id}`, { token: b })).status, 404);
  assert.equal((await confirm(api, a, old.data.preview.previewId, 'old-after-confirm')).status, 409);
  const locked = await save(api, a, updated, 'write-confirmed', '误改草稿');
  assert.equal(locked.status, 409);
  assert.equal(locked.data.error, 'draft_confirmed');

  await api.stop();
  api = await start(db);
  assert.deepEqual((await api.request(`/v1/trips/${updated.id}`, { token: a })).data, firstTrip);
  const workspace = (await api.request('/v1/workspace', { token: a })).data;
  assert.equal(workspace.draftConfirmed, true);
  assert.deepEqual(workspace.currentTrip, { id: updated.id, version: 1, totalCents: 53900 });

  const body = { draftId: updated.id, requestId: 'next-trip' };
  const fresh = await tripCommand(api, a, 'next-draft', body);
  assert.equal(fresh.status, 200);
  assert.notEqual(fresh.data.draft.id, updated.id);
  assert.equal(fresh.data.draft.revision, 0);
  assert.deepEqual(await tripCommand(api, a, 'next-draft', body), fresh);
  assert.equal((await api.request('/v1/workspace', { token: a })).data.currentTrip.id, updated.id);
  assert.deepEqual((await confirm(api, a, currentPreview, 'confirm-after-next')).data, firstTrip);
  const priorPartyId = firstTrip.sheets.find(sheet => sheet.sheetId === 'sheet-a').partyId;

  const bDraft = await read(api, b);
  const unauthorizedCustomer = await api.request(`/v1/drafts/${bDraft.id}`, {
    method: 'PUT', token: b, body: { revision: bDraft.revision, requestId: 'wrong-party',
      customers: [{ ...exampleCustomers()[0], partyId: priorPartyId }] },
  });
  assert.equal(unauthorizedCustomer.status, 400);
  assert.equal(unauthorizedCustomer.data.error, 'invalid_customer');
  assert.deepEqual((await api.request('/v1/workspace', { token: b })).data.parties, []);

  const [customerA] = exampleCustomers();
  const linked = await putCustomers(api, a, fresh.data.draft, 'write-next', [
    { ...customerA, partyId: priorPartyId },
    { ...customerA, id: 'same-name', items: [line('same-name-line', '安井', '箱', '1', '82')] },
  ]);
  const linkedPreview = await preview(api, a, linked, 'preview-linked');
  assert.equal(linkedPreview.status, 200);
  assert.equal(linkedPreview.data.preview.choices[0].id, priorPartyId);
  const linkedTrip = await confirm(api, a, linkedPreview.data.preview.previewId, 'confirmed-linked');
  assert.equal(linkedTrip.status, 200);
  assert.equal(linkedTrip.data.sheets.find(sheet => sheet.sheetId === 'sheet-a').partyId, priorPartyId);
  assert.notEqual(linkedTrip.data.sheets.find(sheet => sheet.sheetId === 'same-name').partyId, priorPartyId);
  assert.equal((await db.admin.query("SELECT 1 FROM dispatch.parties WHERE name = '客户 A'")).rowCount, 2);
});

test('a failed formal commit leaves the draft editable and no official snapshot, customer or sheet', { timeout: 20_000 }, async t => {
  const db = await isolatedDatabase(t);
  const api = await start(db);
  const a = await login(api, 'a');
  const original = await read(api, a);
  assert.equal((await preview(api, a, original, 'empty-draft')).status, 400);

  const customers = exampleCustomers();
  const [first, ...remaining] = customers;
  const noChoice = await putCustomers(api, a, original, 'no-choice', [
    { id: first.id, customer: first.customer, items: first.items }, ...remaining,
  ]);
  const rejected = await preview(api, a, noChoice, 'requires-identity');
  assert.equal(rejected.status, 400);
  assert.match(rejected.data.message, /选择已有客户或新建/);
  const saved = await putCustomers(api, a, noChoice, 'save-trip', customers);
  const review = await preview(api, a, saved, 'preview-valid');
  assert.equal(review.status, 200);
  const previewId = review.data.preview.previewId;
  await db.admin.query("ALTER TABLE dispatch.request_results ADD CONSTRAINT test_confirm_failure CHECK (request_id <> 'retry-formal')");
  const failed = await confirm(api, a, previewId, 'retry-formal');
  assert.equal(failed.status, 500);
  assert.equal((await api.request(`/v1/trips/${saved.id}`, { token: a })).status, 404);
  const workspace = (await api.request('/v1/workspace', { token: a })).data;
  assert.equal(workspace.draftConfirmed, false);
  assert.equal(workspace.currentTrip, null);
  assert.deepEqual(workspace.draft, saved);
  assert.deepEqual(workspace.parties, []);
  for (const table of ['trips', 'trip_versions', 'parties', 'sheets']) {
    assert.equal((await db.admin.query(`SELECT 1 FROM dispatch.${table}`)).rowCount, 0);
  }

  await db.admin.query('ALTER TABLE dispatch.request_results DROP CONSTRAINT test_confirm_failure');
  const retried = await confirm(api, a, previewId, 'retry-formal');
  assert.equal(retried.status, 200, JSON.stringify(retried.data));
  assert.equal(retried.data.trip.versions[0].totalCents, 53900);
  assert.deepEqual(await confirm(api, a, previewId, 'retry-formal'), retried);
});

async function formalExample(api, token) {
  const draft = await putCustomers(api, token, await read(api, token), 'save-example', exampleCustomers());
  const reviewed = await preview(api, token, draft, 'example-preview');
  assert.equal(reviewed.status, 200);
  const formal = await confirm(api, token, reviewed.data.preview.previewId, 'confirm-example');
  assert.equal(formal.status, 200);
  return formal.data;
}

function sheetEndpoint(api, token, tripId, sheetId) {
  const path = `/v1/trips/${tripId}/sheets/${encodeURIComponent(sheetId)}`;
  return (action, body) => api.request(action ? `${path}/${action}` : path, {
    token, method: body === undefined ? 'GET' : 'POST', body,
  });
}

async function deliverAndReview(sheet, requestPrefix, statusRevision = 0) {
  const basis = { version: 1, statusRevision };
  const marked = await sheet('delivery', { ...basis, requestId: `${requestPrefix}-delivery`, lineId: null, status: 'delivered' });
  assert.equal(marked.status, 200, JSON.stringify(marked.data));
  const checked = await sheet('review', { ...basis, requestId: `${requestPrefix}-review`, statusRevision: marked.data.sheet.statusRevision });
  assert.equal(checked.status, 200, JSON.stringify(checked.data));
  return checked.data.sheet;
}

test('delivery and review exclude the three undelivered bags without changing the formal order', { timeout: 20_000 }, async t => {
  const db = await isolatedDatabase(t);
  let api = await start(db);
  const a = await login(api, 'a');
  const b = await login(api, 'b');
  const formal = await formalExample(api, a);
  const tripId = formal.trip.id;
  const sheetB = sheetEndpoint(api, a, tripId, 'sheet-b');
  const initial = await sheetB();
  assert.equal(initial.status, 200);
  assert.equal(initial.data.sheet.orderCents, 30000);
  assert.equal(initial.data.sheet.amounts.due, 0);
  assert.equal(initial.data.sheet.reviewed, false);

  const boxes = { requestId: 'deliver-boxes', version: 1, statusRevision: 0, lineId: 'line-b-box', status: 'delivered' };
  const otherAccount = sheetEndpoint(api, b, tripId, 'sheet-b');
  assert.equal((await otherAccount()).status, 404);
  assert.equal((await otherAccount('delivery', boxes)).status, 404);
  const wrongLine = await sheetB('delivery', { ...boxes, lineId: 'line-a' });
  assert.equal(wrongLine.status, 404);
  const delivered = await sheetB('delivery', boxes);
  assert.equal(delivered.status, 200);
  assert.equal(delivered.data.sheet.statusRevision, 1);
  assert.equal(delivered.data.sheet.reviewed, false);
  assert.deepEqual(await sheetB('delivery', boxes), delivered);
  assert.equal((await sheetB('delivery', { ...boxes, lineId: 'line-b-bag' })).data.error, 'request_conflict');
  const stale = await sheetB('review', { requestId: 'review-b', version: 1, statusRevision: 0 });
  assert.equal(stale.status, 409);
  assert.equal(stale.data.error, 'delivery_changed');

  const review = { requestId: 'review-b', version: 1, statusRevision: 1 };
  assert.equal((await otherAccount('review', review)).status, 404);
  await db.admin.query("ALTER TABLE dispatch.request_results ADD CONSTRAINT test_review_failure CHECK (request_id <> 'review-b')");
  assert.equal((await sheetB('review', review)).status, 500);
  assert.equal((await sheetB()).data.sheet.reviewed, false);
  await db.admin.query('ALTER TABLE dispatch.request_results DROP CONSTRAINT test_review_failure');
  const reviewed = await sheetB('review', review);
  assert.equal(reviewed.status, 200);
  assert.equal(reviewed.data.sheet.reviewed, true);
  assert.deepEqual(reviewed.data.sheet.lines.map(line => [line.id, line.status]), [
    ['line-b-box', 'delivered'], ['line-b-bag', 'pending'],
  ]);
  assert.deepEqual(reviewed.data.sheet.amounts, { due: 24000, paid: 0, remaining: 24000, excess: 0 });
  assert.deepEqual(await sheetB('review', review), reviewed);

  await api.stop();
  api = await start(db);
  const resumed = await login(api, 'a');
  assert.deepEqual(await sheetEndpoint(api, resumed, tripId, 'sheet-b')(), reviewed);
  const after = (await api.request(`/v1/trips/${tripId}`, { token: resumed })).data;
  assert.deepEqual(after.trip.versions, formal.trip.versions);
  assert.deepEqual(after.picking, formal.picking);
  assert.deepEqual(after.trip.statuses, { ...formal.trip.statuses, 'line-b-box': 'delivered' });
  assert.deepEqual(after.sheets.filter(sheet => sheet.reviewed).map(sheet => sheet.sheetId), ['sheet-b']);
});

test('reviewed delivery changes require a fresh and scoped preview and commit once', { timeout: 20_000 }, async t => {
  const db = await isolatedDatabase(t);
  const api = await start(db);
  const a = await login(api, 'a');
  const b = await login(api, 'b');
  const { trip: { id } } = await formalExample(api, a);
  const sheetA = sheetEndpoint(api, a, id, 'sheet-a');
  const sheetB = sheetEndpoint(api, a, id, 'sheet-b');
  const all = { requestId: 'deliver-b', version: 1, statusRevision: 0, lineId: null, status: 'delivered' };
  const delivered = await sheetB('delivery', all);
  assert.equal(delivered.status, 200);
  assert.equal(delivered.data.sheet.amounts.due, 30000);
  assert.ok(delivered.data.sheet.lines.every(line => line.status === 'delivered'));
  assert.equal((await sheetA()).data.sheet.lines[0].status, 'pending');
  assert.equal((await sheetB('review', { requestId: 'review-b', version: 1, statusRevision: 1 })).status, 200);

  const undo = { requestId: 'preview-undo-bags', version: 1, statusRevision: 1, lineId: 'line-b-bag', status: 'pending' };
  const rejected = await sheetB('delivery', undo);
  assert.equal(rejected.status, 409);
  assert.equal(rejected.data.error, 'delivery_preview_required');
  const planned = await sheetB('delivery/preview', undo);
  assert.equal(planned.status, 200);
  assert.equal(planned.data.preview.before.due, 30000);
  assert.equal(planned.data.preview.after.due, 24000);
  assert.equal((await sheetB()).data.sheet.amounts.due, 30000);
  const attempt = { requestId: 'confirm-undo', previewId: planned.data.preview.previewId };
  assert.equal((await sheetA('delivery/confirm', attempt)).status, 404);
  assert.equal((await sheetEndpoint(api, b, id, 'sheet-b')('delivery/confirm', attempt)).status, 404);

  const candidates = await Promise.all([
    sheetA('delivery', { ...all, requestId: 'concurrent-a', statusRevision: 1 }),
    sheetA('delivery', { ...all, requestId: 'concurrent-a-line', statusRevision: 1, lineId: 'line-a' }),
  ]);
  assert.deepEqual(candidates.map(result => result.status).sort(), [200, 409]);
  const outdated = await sheetB('delivery/confirm', attempt);
  assert.equal(outdated.status, 409);
  assert.equal(outdated.data.error, 'delivery_changed');
  const current = await sheetB('delivery/preview', { ...undo, requestId: 'refresh-undo-bags', statusRevision: 2 });
  assert.equal(current.status, 200);
  const confirmBody = { ...attempt, previewId: current.data.preview.previewId };

  await db.admin.query("ALTER TABLE dispatch.request_results ADD CONSTRAINT test_delivery_failure CHECK (request_id <> 'confirm-undo')");
  assert.equal((await sheetB('delivery/confirm', confirmBody)).status, 500);
  assert.equal((await sheetB()).data.sheet.amounts.due, 30000);
  assert.equal((await sheetB()).data.sheet.statusRevision, 2);
  await db.admin.query('ALTER TABLE dispatch.request_results DROP CONSTRAINT test_delivery_failure');
  const confirmed = await sheetB('delivery/confirm', confirmBody);
  assert.equal(confirmed.status, 200);
  assert.equal(confirmed.data.sheet.reviewed, true);
  assert.equal(confirmed.data.sheet.statusRevision, 3);
  assert.equal(confirmed.data.sheet.amounts.due, 24000);
  assert.deepEqual(await sheetB('delivery/confirm', confirmBody), confirmed);
});

test('opening debt and receipt allocations persist atomically and follow the verified amounts', { timeout: 20_000 }, async t => {
  const db = await isolatedDatabase(t);
  let api = await start(db);
  const a = await login(api, 'a');
  const b = await login(api, 'b');
  const { trip: { id } } = await formalExample(api, a);
  const sheet = sheetEndpoint(api, a, id, 'sheet-a');
  const foreign = sheetEndpoint(api, b, id, 'sheet-a');
  const otherSheet = sheetEndpoint(api, a, id, 'sheet-b');
  assert.equal((await foreign('ledger')).status, 404);
  assert.equal((await sheet('receipt/preview', { requestId: 'not-reviewed', amount: '100' })).data.error, 'sheet_not_reviewed');
  const checked = await deliverAndReview(sheet, 'order-a');

  const opening = { requestId: 'preview-opening', amount: '60', day: '2026-10-31', source: '前次送货' };
  assert.equal((await sheet('opening/preview', { ...opening, day: '2026-02-30' })).status, 409);
  const openingPreview = await sheet('opening/preview', opening);
  assert.equal(openingPreview.status, 200);
  assert.equal((await sheet('ledger')).data.ledger.remainingCents, 16400);
  const openingConfirm = { previewId: openingPreview.data.preview.id, requestId: 'confirm-opening' };
  const old = await sheet('opening/confirm', openingConfirm);
  assert.equal(old.status, 200);
  assert.deepEqual(await sheet('opening/confirm', openingConfirm), old);
  assert.equal((await sheet('opening/preview', { ...opening, requestId: 'same-opening-different-preview' })).data.error, 'opening_rejected');
  const debtId = 'opening:' + old.data.opening.id;
  const orderId = 'order:' + JSON.stringify([id, 'sheet-a']);

  const delivery = await sheet('delivery/preview', { requestId: 'undo-before-payment', version: 1,
    statusRevision: checked.statusRevision, lineId: 'line-a', status: 'pending' });
  assert.equal(delivery.status, 200);
  assert.equal((await sheet('receipt/preview', { requestId: 'invalid-price', amount: '12.001' })).status, 400);
  assert.equal((await sheet('receipt/preview', { requestId: 'too-much', amount: '225' })).data.error, 'receipt_rejected');
  const pay = await sheet('receipt/preview', { requestId: 'preview-100', amount: '100' });
  assert.equal(pay.status, 200);
  assert.deepEqual(pay.data.preview.allocations.map(({ debtId, cents, remaining }) => [debtId, cents, remaining]),
    [[debtId, 6000, 0], [orderId, 4000, 12400]]);
  assert.deepEqual((await sheet('ledger')).data.ledger.receipts, []);
  const concurrentPreview = await sheet('receipt/preview', { requestId: 'other-preview', amount: '100' });
  assert.equal(concurrentPreview.status, 200);
  const confirmation = { requestId: 'pay-100', previewId: pay.data.preview.id };
  assert.equal((await foreign('receipt/confirm', confirmation)).status, 404);
  assert.equal((await otherSheet('receipt/confirm', confirmation)).status, 404);

  await db.admin.query('ALTER TABLE dispatch.receipt_allocations ADD CONSTRAINT test_split_failed CHECK (cents <> 4000)');
  assert.equal((await sheet('receipt/confirm', confirmation)).status, 500);
  assert.equal((await db.admin.query('SELECT count(*)::int AS count FROM dispatch.receipts')).rows[0].count, 0);
  assert.equal((await db.admin.query('SELECT count(*)::int AS count FROM dispatch.receipt_allocations')).rows[0].count, 0);
  assert.equal((await sheet()).data.sheet.amounts.paid, 0);
  await db.admin.query('ALTER TABLE dispatch.receipt_allocations DROP CONSTRAINT test_split_failed');
  const paid = await sheet('receipt/confirm', confirmation);
  assert.equal(paid.status, 200, JSON.stringify(paid.data));
  assert.deepEqual(await sheet('receipt/confirm', confirmation), paid);
  assert.deepEqual(await sheet('receipt/confirm', { ...confirmation, requestId: 'same-preview-fresh-request' }), paid);
  const stale = await sheet('receipt/confirm', { requestId: 'stale-payment', previewId: concurrentPreview.data.preview.id });
  assert.equal(stale.status, 409);
  assert.equal(stale.data.error, 'ledger_changed');
  const staleDelivery = await sheet('delivery/confirm', { requestId: 'stale-delivery', previewId: delivery.data.preview.previewId });
  assert.equal(staleDelivery.status, 409);
  assert.equal(staleDelivery.data.error, 'delivery_changed');

  const partial = await sheet();
  assert.deepEqual(partial.data.sheet.amounts, { due: 16400, paid: 4000, remaining: 12400, excess: 0 });
  const rest = await sheet('receipt/preview', { requestId: 'preview-rest', amount: '124' });
  assert.equal(rest.status, 200);
  const last = await sheet('receipt/confirm', { requestId: 'pay-rest', previewId: rest.data.preview.id });
  assert.equal(last.status, 200);
  assert.deepEqual(last.data.receipt.allocations, [{ debtId: orderId, cents: 12400 }]);

  await api.stop();
  api = await start(db);
  const resumed = sheetEndpoint(api, await login(api, 'a'), id, 'sheet-a');
  const ledger = (await resumed('ledger')).data.ledger;
  assert.equal(ledger.remainingCents, 0);
  assert.equal(ledger.otherRemainingCents, 0);
  assert.deepEqual(ledger.receipts, [paid.data.receipt, last.data.receipt]);
  assert.deepEqual((await resumed()).data.sheet.amounts, { due: 16400, paid: 16400, remaining: 0, excess: 0 });
});

test('a receipt opened from a newer sheet pays earlier reviewed sheets of that party first', { timeout: 20_000 }, async t => {
  const db = await isolatedDatabase(t);
  const api = await start(db);
  const a = await login(api, 'a');
  const formal = await formalExample(api, a);
  const id = formal.trip.id;
  const older = sheetEndpoint(api, a, id, 'sheet-a');
  const oldest = await deliverAndReview(older, 'older');
  const newDraft = await tripCommand(api, a, 'next-draft', { requestId: 'next', draftId: id });
  assert.equal(newDraft.status, 200);
  const [customer] = exampleCustomers();
  const draft = await putCustomers(api, a, newDraft.data.draft, 'save-next', [{ ...customer, partyId: oldest.partyId }]);
  const review = await preview(api, a, draft, 'preview-next');
  assert.equal(review.status, 200);
  assert.equal((await confirm(api, a, review.data.preview.previewId, 'confirm-next')).status, 200);
  const newer = sheetEndpoint(api, a, draft.id, 'sheet-a');
  await deliverAndReview(newer, 'newer');

  const ledger = (await newer('ledger')).data.ledger;
  assert.equal(ledger.otherRemainingCents, 16400);
  const payment = await newer('receipt/preview', { requestId: 'preview-both', amount: '200' });
  assert.equal(payment.status, 200);
  assert.deepEqual(payment.data.preview.allocations.map(({ debtId, cents }) => [JSON.parse(debtId.slice(6)), cents]),
    [[[id, 'sheet-a'], 16400], [[draft.id, 'sheet-a'], 3600]]);
  const confirmations = await Promise.all(['first', 'duplicate'].map(requestId =>
    newer('receipt/confirm', { requestId, previewId: payment.data.preview.id })));
  assert.equal(confirmations[0].status, 200);
  assert.deepEqual(confirmations[0], confirmations[1]);
  assert.equal((await older()).data.sheet.amounts.remaining, 0);
  assert.equal((await newer()).data.sheet.amounts.remaining, 12800);
  assert.equal((await newer('ledger')).data.ledger.otherRemainingCents, 0);
});

test('amending a settled historical sheet preserves allocations and leaves current picking on the current trip', { timeout: 20_000 }, async t => {
  const db = await isolatedDatabase(t);
  let api = await start(db);
  const a = await login(api, 'a');
  const b = await login(api, 'b');
  const formal = await formalExample(api, a);
  const id = formal.trip.id;
  const older = sheetEndpoint(api, a, id, 'sheet-a');
  const checked = await deliverAndReview(older, 'older');
  const payment = await older('receipt/preview', { requestId: 'pay-preview', amount: '164' });
  assert.equal(payment.status, 200);
  const paid = await older('receipt/confirm', { requestId: 'pay-confirm', previewId: payment.data.preview.id });
  assert.equal(paid.status, 200);

  const fresh = await tripCommand(api, a, 'next-draft', { requestId: 'next', draftId: id });
  assert.equal(fresh.status, 200);
  const [customer] = exampleCustomers();
  const draft = await putCustomers(api, a, fresh.data.draft, 'save-next', [{
    ...customer, partyId: checked.partyId, items: [line('line-next', '安井', '箱', '1', '50')],
  }]);
  const next = await preview(api, a, draft, 'preview-next');
  assert.equal(next.status, 200);
  const current = await confirm(api, a, next.data.preview.previewId, 'confirm-next');
  assert.equal(current.status, 200);
  const newer = sheetEndpoint(api, a, draft.id, 'sheet-a');
  await deliverAndReview(newer, 'newer');

  const base = { version: 1, statusRevision: checked.statusRevision, items: [line('line-a', '安井', '箱', '2', '110')] };
  const foreign = sheetEndpoint(api, b, id, 'sheet-a');
  assert.equal((await foreign('amendment/preview', { ...base, requestId: 'foreign' })).status, 404);
  const edited = await older('amendment/preview', { ...base, requestId: 'change-price' });
  assert.equal(edited.status, 200, JSON.stringify(edited.data));
  const { preview: correction } = edited.data;
  assert.deepEqual(correction.orderCents, { before: 16400, after: 22000 });
  assert.deepEqual(correction.before, { due: 16400, paid: 16400, remaining: 0, excess: 0 });
  assert.deepEqual(correction.after, { due: 22000, paid: 16400, remaining: 5600, excess: 0 });
  assert.deepEqual(correction.picking, []);
  assert.equal(correction.changes[0].afterStatus, 'delivered');
  const parked = (await older()).data.sheet;
  assert.equal(parked.version, 1);
  assert.equal(parked.amounts.remaining, 0);

  const apply = { requestId: 'apply-amendment', previewId: correction.previewId };
  assert.equal((await foreign('amendment/confirm', apply)).status, 404);
  assert.equal((await newer('amendment/confirm', apply)).status, 404);
  const saved = await older('amendment/confirm', apply);
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  assert.equal(saved.data.version.version, 2);
  assert.equal(saved.data.version.totalCents, 59500);
  assert.deepEqual(await older('amendment/confirm', apply), saved);
  assert.deepEqual(await older('amendment/confirm', { ...apply, requestId: 'confirm-already-saved' }), saved);

  await api.stop();
  api = await start(db);
  const resumed = await login(api, 'a');
  const original = (await api.request(`/v1/trips/${id}`, { token: resumed })).data;
  assert.deepEqual(original.trip.versions, [formal.trip.versions[0], saved.data.version]);
  assert.deepEqual(original.picking, formal.picking);
  const oldSheet = sheetEndpoint(api, resumed, id, 'sheet-a');
  assert.deepEqual((await oldSheet()).data.sheet.amounts, correction.after);
  assert.deepEqual((await oldSheet('ledger')).data.ledger.receipts, [paid.data.receipt]);
  const latest = (await api.request('/v1/workspace', { token: resumed })).data;
  assert.deepEqual(latest.currentTrip, { id: draft.id, totalCents: 5000, version: 1 });
  const nextTrip = (await api.request(`/v1/trips/${draft.id}`, { token: resumed })).data;
  assert.deepEqual(nextTrip.picking, current.data.picking);
  assert.equal((await sheetEndpoint(api, resumed, draft.id, 'sheet-a')('ledger')).data.ledger.otherRemainingCents, 5600);
});

test('amendment rejects changed delivery and receipts and writes the new version atomically', { timeout: 20_000 }, async t => {
  const db = await isolatedDatabase(t);
  const api = await start(db);
  const a = await login(api, 'a');
  const { trip: { id } } = await formalExample(api, a);
  const sheet = sheetEndpoint(api, a, id, 'sheet-a');
  const sheetB = sheetEndpoint(api, a, id, 'sheet-b');
  const checked = await deliverAndReview(sheet, 'review-a');
  const basis = { version: 1, statusRevision: checked.statusRevision };
  const replacement = [line('line-a', '三全', '箱', '2', '50'), line('line-extra', '安井', '袋', '1', '10')];
  const edit = { ...basis, items: replacement, replacementStatuses: { 'line-a': 'pending' } };
  const requiresChoice = await sheet('amendment/preview', { ...edit, requestId: 'missing-choice', replacementStatuses: {} });
  assert.equal(requiresChoice.status, 400);
  assert.match(requiresChoice.data.message, /替换货品的配送状态/);
  const repeatedLine = await sheet('amendment/preview', { ...edit, requestId: 'foreign-line-id',
    items: [replacement[0], line('line-b-box', '安井', '袋', '1', '10')] });
  assert.equal(repeatedLine.status, 400);
  const deliveryStale = await sheet('amendment/preview', { ...edit, requestId: 'will-change-delivery' });
  assert.equal(deliveryStale.status, 200);
  const b = await deliverAndReview(sheetB, 'review-b', basis.statusRevision);
  const applyStale = preview => sheet('amendment/confirm', { requestId: 'stale-amendment', previewId: preview.data.preview.previewId });
  assert.equal((await applyStale(deliveryStale)).data.error, 'amendment_changed');

  const next = { ...edit, statusRevision: b.statusRevision };
  const receiptStale = await sheet('amendment/preview', { ...next, requestId: 'will-change-receipt' });
  assert.equal(receiptStale.status, 200);
  const paying = await sheet('receipt/preview', { requestId: 'planned-payment', amount: '90' });
  assert.equal(paying.status, 200);
  assert.equal((await sheet('receipt/confirm', { requestId: 'record-payment', previewId: paying.data.preview.id })).status, 200);
  assert.equal((await applyStale(receiptStale)).data.error, 'amendment_changed');

  const original = (await api.request(`/v1/trips/${id}`, { token: a })).data;
  const fresh = await sheet('amendment/preview', { ...next, requestId: 'fresh-amendment' });
  assert.equal(fresh.status, 200);
  assert.deepEqual(fresh.data.preview.after, { due: 0, paid: 9000, remaining: 0, excess: 9000 });
  assert.equal(fresh.data.preview.picking.length, 3);
  const sameBase = await sheet('amendment/preview', { ...next, requestId: 'competing-amendment',
    replacementStatuses: { 'line-a': 'delivered' } });
  assert.equal(sameBase.status, 200);
  const submit = { requestId: 'save-amendment', previewId: fresh.data.preview.previewId };
  await db.admin.query("ALTER TABLE dispatch.request_results ADD CONSTRAINT test_amendment_failed CHECK (request_id <> 'save-amendment')");
  assert.equal((await sheet('amendment/confirm', submit)).status, 500);
  assert.deepEqual((await api.request(`/v1/trips/${id}`, { token: a })).data, original);
  await db.admin.query('ALTER TABLE dispatch.request_results DROP CONSTRAINT test_amendment_failed');

  const results = await Promise.all([
    sheet('amendment/confirm', submit),
    sheet('amendment/confirm', { ...submit, requestId: 'same-amendment-concurrent' }),
  ]);
  assert.equal(results[0].status, 200, JSON.stringify(results[0].data));
  assert.deepEqual(results[1], results[0]);
  const staleVersion = await applyStale(sameBase);
  assert.equal(staleVersion.status, 409);
  assert.equal(staleVersion.data.error, 'amendment_changed');
  const amended = (await api.request(`/v1/trips/${id}`, { token: a })).data;
  assert.equal(amended.trip.versions.length, 2);
  assert.equal(amended.trip.statuses['line-a'], 'pending');
  assert.equal(amended.trip.statuses['line-extra'], 'pending');
  assert.equal(amended.trip.statuses['line-b-box'], 'delivered');
  assert.deepEqual((await sheet()).data.sheet.amounts, fresh.data.preview.after);
});

test('a logical backup restores the S5 ledger, account policies and confirmation results into a fresh database', { timeout: 60_000 }, async t => {
  const source = await isolatedDatabase(t);
  const api = await start(source);
  const a = await login(api, 'a');
  const b = await login(api, 'b');
  const bytes = Buffer.from('private material fixture');
  const upload = await api.request('/v1/materials', { method: 'POST', token: a,
    body: materialInput(await read(api, a), bytes, 'backup-material') });
  assert.equal(upload.status, 201);
  const materialPath = `/v1/materials/${upload.data.material.id}`;
  const stored = await api.request(materialPath + '/chunks', { method: 'PUT', token: a, chunk: bytes, offset: 0 });
  assert.equal(stored.data.material.status, 'ready');
  const formal = await formalExample(api, a);
  const ownB = await formalExample(api, b);
  const tripId = formal.trip.id;
  const sheet = sheetEndpoint(api, a, tripId, 'sheet-a');
  const partial = sheetEndpoint(api, a, tripId, 'sheet-b');
  const checked = await deliverAndReview(sheet, 'backup-a');
  const boxes = await partial('delivery', {
    requestId: 'backup-b-boxes', version: 1, statusRevision: checked.statusRevision, lineId: 'line-b-box', status: 'delivered',
  });
  assert.equal(boxes.status, 200);
  const statusRevision = boxes.data.sheet.statusRevision;
  assert.equal((await partial('review', { requestId: 'backup-b-review', version: 1, statusRevision })).status, 200);

  const opening = await sheet('opening/preview', { requestId: 'opening-preview', day: '2020-01-01', amount: '60' });
  assert.equal(opening.status, 200);
  assert.equal((await sheet('opening/confirm', { requestId: 'opening-confirm', previewId: opening.data.preview.id })).status, 200);
  async function receive(amount, label) {
    const preview = await sheet('receipt/preview', { requestId: `preview-${label}`, amount });
    assert.equal(preview.status, 200);
    const body = { requestId: `confirm-${label}`, previewId: preview.data.preview.id };
    const result = await sheet('receipt/confirm', body);
    assert.equal(result.status, 200);
    return { body, result };
  }
  const first = await receive('100', 'first');
  const second = await receive('124', 'second');
  assert.deepEqual(first.result.data.receipt.allocations.map(({ cents }) => cents), [6000, 4000]);
  assert.deepEqual(second.result.data.receipt.allocations.map(({ cents }) => cents), [12400]);
  const edit = await sheet('amendment/preview', {
    requestId: 'preview-correction', version: 1, statusRevision, items: [line('line-a', '安井', '箱', '2', '110')],
  });
  assert.equal(edit.status, 200);
  const amendmentBody = { requestId: 'confirm-correction', previewId: edit.data.preview.previewId };
  const amendment = await sheet('amendment/confirm', amendmentBody);
  assert.equal(amendment.status, 200);
  assert.equal(amendment.data.version.version, 2);

  async function snapshot(service, token) {
    const aSheet = sheetEndpoint(service, token, tripId, 'sheet-a');
    const bSheet = sheetEndpoint(service, token, tripId, 'sheet-b');
    const results = await Promise.all([
      service.request(`/v1/trips/${tripId}`, { token }), aSheet(), bSheet(), aSheet('ledger'),
    ]);
    for (const result of results) assert.equal(result.status, 200, JSON.stringify(result.data));
    const [trip, a, b, ledger] = results.map(result => result.data);
    return { trip, a: a.sheet, b: b.sheet, ledger: ledger.ledger };
  }
  const before = await snapshot(api, a);
  assert.deepEqual(before.a.amounts, { due: 22000, paid: 16400, remaining: 5600, excess: 0 });
  assert.deepEqual(before.b.amounts, { due: 24000, paid: 0, remaining: 24000, excess: 0 });
  assert.equal(before.b.lines.find(line => line.id === 'line-b-bag').status, 'pending');
  assert.deepEqual(before.trip.trip.versions, [formal.trip.versions[0], amendment.data.version]);
  assert.deepEqual(before.ledger.receipts, [first.result.data.receipt, second.result.data.receipt]);

  await api.stop();
  const archive = runPostgresClient('pg_dump', source.name, ['--format=custom', '--schema=dispatch']);
  assert.equal(archive.subarray(0, 5).toString(), 'PGDMP');
  const restored = await isolatedDatabase(t, async (admin, name) => {
    assert.notEqual(name, source.name);
    assert.equal((await admin.query("SELECT to_regnamespace('dispatch') AS schema")).rows[0].schema, null);
    runPostgresClient('pg_restore', name, ['--dbname', name, '--single-transaction', '--exit-on-error', '--no-owner'], archive);
  });

  const recoveryApi = await start(restored);
  const recoveredA = await login(recoveryApi, 'a');
  const recoveredB = await login(recoveryApi, 'b');
  assert.deepEqual(await recoveryApi.request(materialPath, { token: recoveredA }), {
    status: 200, data: { material: { ...stored.data.material, draftCurrent: false } },
  });
  assert.equal((await recoveryApi.request(materialPath, { token: recoveredB })).status, 404);
  assert.deepEqual((await restored.admin.query('SELECT content FROM dispatch.material_chunks')).rows, [{ content: bytes }]);
  assert.deepEqual(await snapshot(recoveryApi, recoveredA), before);
  const restoredB = await recoveryApi.request(`/v1/trips/${ownB.trip.id}`, { token: recoveredB });
  assert.deepEqual(restoredB, { status: 200, data: ownB });
  const foreign = sheetEndpoint(recoveryApi, recoveredB, tripId, 'sheet-a');
  assert.equal((await foreign('ledger')).status, 404);
  assert.equal((await foreign('receipt/confirm', first.body)).status, 404);
  assert.equal((await foreign('amendment/confirm', amendmentBody)).status, 404);

  const recoveredSheet = sheetEndpoint(recoveryApi, recoveredA, tripId, 'sheet-a');
  assert.deepEqual(await recoveredSheet('receipt/confirm', first.body), first.result);
  assert.deepEqual(await recoveredSheet('receipt/confirm', { ...first.body, requestId: 'receipt-after-recovery' }), first.result);
  assert.deepEqual(await recoveredSheet('amendment/confirm', amendmentBody), amendment);
  assert.deepEqual(await recoveredSheet('amendment/confirm', { ...amendmentBody, requestId: 'amendment-after-recovery' }), amendment);
  assert.deepEqual(await snapshot(recoveryApi, recoveredA), before);

  const { rows: [accountB] } = await restored.admin.query("SELECT id FROM dispatch.accounts WHERE identity_subject = 'b'");
  const restricted = restored.pool();
  try {
    const connection = await restricted.connect();
    try {
      await connection.query('BEGIN');
      await connection.query("SELECT set_config('dispatch.account_id', $1, true)", [accountB.id]);
      assert.deepEqual((await connection.query('SELECT id FROM dispatch.trips')).rows, [{ id: ownB.trip.id }]);
      assert.equal((await connection.query('SELECT 1 FROM dispatch.receipt_allocations')).rowCount, 0);
      const update = await connection.query('UPDATE dispatch.trips SET status_revision = 999 WHERE id = $1', [tripId]);
      assert.equal(update.rowCount, 0);
      await connection.query('COMMIT');
    } finally {
      connection.release();
    }
  } finally {
    await restricted.end();
  }
});

test('WeChat code exchange restores an app-scoped workspace and keeps development sessions separate', { timeout: 20_000 }, async t => {
  const db = await isolatedDatabase(t);
  const codeRequest = (api, code, extra) => api.request('/v1/session/wechat', {
    method: 'POST', body: { code, ...extra },
  });
  let api = await start(db);
  const development = await login(api, 'a');
  assert.equal((await codeRequest(api, 'unused')).status, 404);
  await api.stop();

  const firstApp = 'wx1111111111111111';
  const otherApp = 'wx2222222222222222';
  const secret = 'mock-only-secret-for-test';
  const returnedKey = 'mock-wechat-session-key';
  const config = appId => ({ DISPATCH_WECHAT_APP_ID: appId, DISPATCH_WECHAT_APP_SECRET: secret });
  assert.throws(() => configuredWechatLogin({ DISPATCH_WECHAT_APP_ID: firstApp }), /DISPATCH_WECHAT_APP_SECRET/);
  const used = new Set();
  const mockWechat = appId => configuredWechatLogin(config(appId), async (url, options) => {
    assert.equal(url.origin + url.pathname, 'https://api.weixin.qq.com/sns/jscode2session');
    assert.equal(url.searchParams.get('appid'), appId);
    assert.equal(url.searchParams.get('secret'), secret);
    assert.equal(url.searchParams.get('grant_type'), 'authorization_code');
    assert.equal(options.redirect, 'error');
    const code = url.searchParams.get('js_code');
    if (code === 'upstream-error') throw new Error('simulated upstream error containing ' + secret);
    if (code === 'busy') return Response.json({ errcode: 45011 });
    if (code === 'invalid' || used.has(code)) return Response.json({ errcode: 40029, errmsg: secret });
    used.add(code);
    return Response.json({ openid: code.startsWith('a-') ? 'mock-openid-a' : 'mock-openid-b',
      session_key: returnedKey, unionid: 'mock-unionid' });
  });
  api = await start(db, mockWechat(firstApp));
  assert.equal((await api.request('/v1/session/development', { method: 'POST', body: { account: 'a' } })).status, 404);
  assert.equal((await api.request('/v1/workspace', { token: development })).status, 401);
  assert.equal((await codeRequest(api, '')).status, 400);
  assert.deepEqual(await codeRequest(api, 'invalid'), {
    status: 401, data: { error: 'wechat_code_rejected', message: '微信登录凭证不可用，请重新获取' },
  });
  const outage = await codeRequest(api, 'upstream-error');
  assert.equal(outage.status, 502);
  assert.ok(!JSON.stringify(outage).includes(secret));
  assert.equal((await codeRequest(api, 'busy')).status, 429);
  const bOnly = await db.admin.query("SELECT count(*)::int AS count FROM dispatch.accounts WHERE identity_provider = 'wechat'");
  assert.equal(bOnly.rows[0].count, 0);

  const initial = await codeRequest(api, 'a-first', { openid: 'not-a-trusted-identity', appId: otherApp });
  assert.equal(initial.status, 201, JSON.stringify(initial.data));
  assert.deepEqual(Object.keys(initial.data).sort(), ['expiresAt', 'remarkName', 'token']);
  assert.equal(initial.data.remarkName, '');
  const { token: a } = initial.data;
  assert.equal((await codeRequest(api, 'a-first')).status, 401);
  const aTrip = await formalExample(api, a);
  const next = await tripCommand(api, a, 'next-draft', { requestId: 'wx-next', draftId: aTrip.trip.id });
  assert.equal(next.status, 200);
  const saved = await save(api, a, next.data.draft, 'wx-save', '微信试用草稿');
  assert.equal(saved.status, 200);
  const bLogin = await codeRequest(api, 'b-first');
  assert.equal(bLogin.status, 201);
  const b = bLogin.data.token;
  assert.notEqual((await read(api, b)).id, saved.data.draft.id);
  assert.equal((await api.request(`/v1/trips/${aTrip.trip.id}`, { token: b })).status, 404);
  assert.equal((await save(api, b, saved.data.draft, 'wx-foreign', '跨账号写入')).status, 404);
  const accounts = await db.admin.query("SELECT identity_subject FROM dispatch.accounts WHERE identity_provider = 'wechat' ORDER BY identity_subject");
  assert.deepEqual(accounts.rows.map(row => row.identity_subject), [
    firstApp + ':mock-openid-a', firstApp + ':mock-openid-b',
  ]);
  assert.ok(!JSON.stringify(accounts.rows).includes(returnedKey));
  const expiry = await db.admin.query(`UPDATE dispatch.sessions SET expires_at = now() - interval '1 second'
    WHERE account_id IN (SELECT id FROM dispatch.accounts WHERE identity_subject = $1)`, [firstApp + ':mock-openid-a']);
  assert.equal(expiry.rowCount, 1);
  assert.equal((await api.request('/v1/workspace', { token: a })).status, 401);

  await api.stop();
  api = await start(db, mockWechat(firstApp));
  const resumed = await codeRequest(api, 'a-second');
  assert.equal(resumed.status, 201);
  const newToken = resumed.data.token;
  assert.notEqual(newToken, a);
  assert.deepEqual(await read(api, newToken), saved.data.draft);
  assert.deepEqual((await api.request(`/v1/trips/${aTrip.trip.id}`, { token: newToken })).data, aTrip);
  assert.equal((await api.request('/v1/session', { method: 'DELETE', token: newToken })).status, 204);
  assert.equal((await api.request('/v1/workspace', { token: newToken })).status, 401);
  const again = await codeRequest(api, 'a-third');
  assert.equal(again.status, 201);

  await api.stop();
  api = await start(db, mockWechat(otherApp));
  assert.equal((await api.request('/v1/workspace', { token: again.data.token })).status, 401);
  const separate = await codeRequest(api, 'a-another-app');
  assert.equal(separate.status, 201);
  assert.notEqual((await read(api, separate.data.token)).id, saved.data.draft.id);
  assert.equal((await api.request(`/v1/trips/${aTrip.trip.id}`, { token: separate.data.token })).status, 404);
});

function sendText(api, token, draft, requestId, text) {
  return api.request('/v1/text-orders', { method: 'POST', token, body: { requestId, draftId: draft.id, revision: draft.revision, text } });
}

function fixtureLine(customer, brand, unit, quantity, price = '') {
  return { action: 'add', customer, product: '水饺', brand, specification: '500g', unit, quantity, price };
}

test('S6 Harness: fixed trip from text through draft, picking and delivery', { timeout: 105_000 }, async t => {
  const live = process.env.DISPATCH_S6_EVAL_LIVE === '1';
  const runId = randomUUID();
  const diagnostic = event => t.diagnostic(JSON.stringify({ runId, caseVersion: s6.version, promptVersion: textPromptVersion,
    mode: live ? 'live' : 'fixture', ...event }));
  let calls = 0;
  let step;
  const liveModel = live && configuredTextModel(process.env, trace => diagnostic({ step, ...trace }));
  if (live) assert.ok(liveModel, '请在本机进程中配置 DISPATCH_TEXT_MODEL_KEY');
  const fixture = new Map([
    [s6.initial, { operations: [fixtureLine('老王', '安井', '箱', '2')] }],
    [s6.supplement, { operations: [{ action: 'fill', target: 1, price: '82' }] }],
    [s6.ambiguous, { operations: [], question: '请确认是追加还是把数量改为三箱。' }],
    [s6.remaining, { operations: [fixtureLine('小李', '安井', '箱', '3', '80'),
      fixtureLine('小李', '安井', '袋', '3', '20'), fixtureLine('赵记', '三全', '箱', '1', '75')] }],
  ]);
  const model = async context => {
    calls += 1;
    if (liveModel) return liveModel(context);
    const output = fixture.get(context.text);
    diagnostic({ step, tool: 'extract_text', model: 'fixture/s6-v1', outcome: output ? 'received_json' : 'unmapped_input' });
    assert.ok(output);
    return output;
  };
  const db = await isolatedDatabase(t);
  let api = await start(db, undefined, model);
  const token = await login(api, 'a');
  const blank = await read(api, token);
  const check = (rule, actual, expected) => {
    diagnostic({ step, rule, score: Number(isDeepStrictEqual(actual, expected)), actual, expected });
    assert.deepEqual(actual, expected, rule);
  };
  const extract = async (name, draft, text, status) => {
    step = name;
    const response = await sendText(api, token, draft, name, text);
    if (response.status !== status) diagnostic({ step, apiError: response.data.error, apiMessage: response.data.message });
    check('text_order_status', response.status, status);
    return response.data.draft;
  };
  const missing = await extract('initial', blank, s6.initial, 200);
  const { id, ...missingLine } = missing.customers[0].items[0];
  check('missing_price', [missing.customers[0].customer, ...['product', 'brand', 'specification', 'unit', 'quantity', 'price']
    .map(field => missingLine[field])], [...s6.expected[0].slice(0, -1), null]);
  const unpriced = await preview(api, token, missing, 'no-price');
  check('preview_allows_missing_price', unpriced.status, 200);
  check('unpriced_subtotal_is_null', unpriced.data.preview.customers[0].items[0].amountCents, null);
  await api.stop();
  api = await start(db, undefined, model);
  check('same_request_replays_after_restart', (await sendText(api, token, blank, 'initial', s6.initial)).data.draft, missing);
  check('same_text_new_request_rejected', (await sendText(api, token, missing, 'duplicate', s6.initial)).data.error, 'duplicate_order_text');
  check('duplicate_does_not_call_model', calls, 1);

  const filled = await extract('supplement', missing, s6.supplement, 200);
  check('supplement_preserves_line', filled.customers[0].items[0].id, id);
  check('explicit_price', filled.customers[0].items[0].price, '82');
  const earlierPreview = await preview(api, token, filled, 'old-preview');
  check('initial_preview_cents', earlierPreview.data.preview?.totalCents, 16400);
  await extract('ambiguous', filled, s6.ambiguous, 422);
  check('ambiguity_leaves_draft_unchanged', await read(api, token), filled);
  const full = await extract('remaining', filled, s6.remaining, 200);
  const rows = customers => customers.flatMap(customer => customer.items.map(item => [customer.customer,
    ...['product', 'brand', 'specification', 'unit', 'quantity', 'price'].map(field => item[field])]));
  check('draft_fields', rows(full.customers), s6.expected);
  check('prior_preview_no_longer_confirms', (await confirm(api, token, earlierPreview.data.preview.previewId, 'confirm-old')).status, 409);
  const reviewed = await preview(api, token, full, 'eval-preview');
  check('preview_amount_cents', reviewed.data.preview?.totalCents, s6.orderCents);
  check('no_formal_trip_before_confirmation', (await api.request(`/v1/trips/${blank.id}`, { token })).status, 404);
  step = 'formal';
  const confirmed = await confirm(api, token, reviewed.data.preview.previewId, 'eval-confirm');
  check('confirm_status', confirmed.status, 200);
  const formal = confirmed.data.trip.versions[0];
  check('formal_fields', rows(formal.customers), s6.expected);
  check('formal_amount_cents', formal.totalCents, s6.orderCents);
  check('customer_order_cents', formal.customers.map(customer => customer.totalCents), s6.customerOrderCents);
  check('picking_separates_brand_and_unit', confirmed.data.picking.map(line => [line.brand, line.unit, line.quantity]), s6.picking);
  const [a, b] = formal.customers;
  const sheetA = sheetEndpoint(api, token, blank.id, a.id);
  check('full_delivery_due_cents', (await deliverAndReview(sheetA, 'eval-a')).amounts.due, s6.dueA);
  const sheetB = sheetEndpoint(api, token, blank.id, b.id);
  const marked = await sheetB('delivery', { requestId: 'eval-b', version: 1, statusRevision: 1,
    lineId: b.items[0].id, status: 'delivered' });
  check('partial_delivery_due_cents', marked.data.sheet?.amounts.due, s6.partialDueB);
  check('four_model_calls', calls, 4);
});

for (const kind of ['text', 'image']) {
  test(`S6 Harness: S7d unpriced ${kind} order through confirmation and picking`, { timeout: 30_000 }, async t => {
    const live = process.env.DISPATCH_S6_EVAL_LIVE === '1';
    const runId = randomUUID();
    const promptVersion = kind === 'text' ? textPromptVersion : imagePromptVersion;
    const diagnostic = event => t.diagnostic(JSON.stringify({ runId, caseVersion: 's7d-unpriced-v1', promptVersion,
      mode: live ? 'live' : 'fixture', ...event }));
    const configure = kind === 'text' ? configuredTextModel : configuredImageModel;
    const input = '老王来两箱水饺，小李也要三箱水饺。';
    const png = kind === 'image' ? await readFile(resolve(__dirname, '../fixtures/s7d-unpriced-order.png')) : null;
    const fixture = async context => {
      if (kind === 'text') assert.equal(context.text, input);
      else assert.deepEqual(context, { content: png, mime: 'image/png' });
      diagnostic({ tool: `extract_${kind}`, model: 'fixture/s7d-unpriced-v1', outcome: 'received_json' });
      return { operations: [
        { action: 'add', customer: '老王', product: '水饺', unit: '箱', quantity: '2' },
        { action: 'add', customer: '小李', product: '水饺', unit: '箱', quantity: '3', brand: '', specification: '', price: '' },
      ] };
    };
    const model = live ? configure(process.env, diagnostic) : fixture;
    assert.ok(model, '请在本机进程中配置 DISPATCH_TEXT_MODEL_KEY');
    const db = await isolatedDatabase(t);
    const api = await start(db, undefined, kind === 'text' ? model : undefined, kind === 'image' ? model : undefined);
    const token = await login(api, 'a');
    const blank = await read(api, token);
    const check = (rule, actual, expected) => {
      diagnostic({ rule, score: Number(isDeepStrictEqual(actual, expected)), actual, expected });
      assert.deepEqual(actual, expected, rule);
    };
    let extracted;
    if (kind === 'text') {
      extracted = await sendText(api, token, blank, 's7d-extract', input);
    } else {
      const registered = await api.request('/v1/materials', { method: 'POST', token, body: materialInput(blank, png, 's7d-register') });
      check('register_image_status', registered.status, 201);
      const materialId = registered.data.material.id;
      const uploaded = await api.request(`/v1/materials/${materialId}/chunks`, { method: 'PUT', token, chunk: png, offset: 0 });
      check('image_ready', uploaded.data.material?.status, 'ready');
      extracted = await api.request('/v1/image-orders', { method: 'POST', token,
        body: { draftId: blank.id, revision: blank.revision, materialId, requestId: 's7d-extract' } });
    }
    if (extracted.status !== 200) diagnostic({ apiError: extracted.data.error, apiMessage: extracted.data.message });
    check('order_status', extracted.status, 200);
    const draft = await read(api, token);
    const rows = customers => customers.flatMap(({ customer, items }) => items.map(item => [customer,
      item.product, item.brand, item.specification, item.unit, item.quantity, item.price]));
    const expected = [['老王', '水饺', '', '', '箱', '2', null], ['小李', '水饺', '', '', '箱', '3', null]];
    check('persisted_draft_fields', rows(draft.customers), expected);
    const reviewed = await preview(api, token, draft, 's7d-preview');
    check('preview_status', reviewed.status, 200);
    const prices = customers => customers.flatMap(({ items }) => items.map(item => [item.unitPriceCents, item.amountCents]));
    check('preview_unpriced_items', prices(reviewed.data.preview.customers), [[null, null], [null, null]]);
    check('preview_known_total_cents', reviewed.data.preview.totalCents, 0);
    const confirmed = await confirm(api, token, reviewed.data.preview.previewId, 's7d-confirm');
    check('confirm_status', confirmed.status, 200);
    const formal = confirmed.data.trip.versions[0];
    check('formal_fields', rows(formal.customers), expected);
    check('formal_unpriced_items', prices(formal.customers), [[null, null], [null, null]]);
    check('picking_merges_unbranded_and_unsized', confirmed.data.picking.map(line =>
      [line.product, line.brand, line.specification, line.unit, line.quantity]), [['水饺', '', '', '箱', 5]]);
  });
}

test('S6 rejects invalid results, cross-account drafts, revoked sessions and late results', { timeout: 20_000 }, async t => {
  const db = await isolatedDatabase(t);
  const started = new Map();
  let attempts = 0;
  const wait = key => new Promise(resolve => started.set(key, resolve));
  let release;
  const model = async ({ text }) => {
    attempts += 1;
    if (text === '失败' && attempts === 1) throw new HttpError(502, 'text_model_failed', '模型暂不可用');
    if (text === '格式错误') return { operations: [fixtureLine('老王', '安井', '袋', '3.5', '20')] };
    if (text === '有歧义的补价') return { operations: [{ action: 'fill', target: 1, price: '82' }] };
    if (text === '超时' || text === '退出') {
      await new Promise(resolve => {
        release = resolve;
        started.get(text)();
      });
    }
    if (text === '两条待补价') return { operations: [fixtureLine('老王', '安井', '箱', '2'), fixtureLine('小李', '安井', '箱', '2')] };
    return { operations: [fixtureLine('老王', '安井', '袋', '3', '20')] };
  };
  const disabled = await start(db);
  const a = await login(disabled, 'a');
  const b = await login(disabled, 'b');
  const original = await read(disabled, a);
  assert.equal((await sendText(disabled, a, original, 'disabled', '样例')).status, 503);
  await disabled.stop();
  const api = await start(db, undefined, model);
  assert.equal((await sendText(api, b, original, 'cross-account', '样例')).status, 404);
  assert.equal(attempts, 0);
  assert.equal((await sendText(api, a, original, 'failed-model', '失败')).status, 502);
  assert.deepEqual(await read(api, a), original);
  assert.equal((await sendText(api, a, original, 'invalid-response', '格式错误')).status, 502);
  assert.deepEqual(await read(api, a), original);
  const beforeLate = wait('超时');
  const late = sendText(api, a, original, 'late', '超时');
  await beforeLate;
  const newer = (await save(api, a, original, 'manual-first', '新版客户')).data.draft;
  release();
  assert.equal((await late).data.error, 'draft_changed');
  assert.deepEqual(await read(api, a), newer);
  const beforeLogout = wait('退出');
  const logoutResult = sendText(api, a, newer, 'logged-out', '退出');
  await beforeLogout;
  await api.request('/v1/session', { method: 'DELETE', token: a });
  release();
  assert.equal((await logoutResult).status, 401);
  const another = await login(api, 'a');
  assert.deepEqual(await read(api, another), newer);
  assert.equal((await sendText(api, another, newer, 'failed-model', '失败')).status, 200);
  const other = await read(api, b);
  const two = await sendText(api, b, other, 'two', '两条待补价');
  assert.equal(two.status, 200);
  assert.equal((await sendText(api, b, two.data.draft, 'ambiguous-fill', '有歧义的补价')).status, 422);
  assert.deepEqual(await read(api, b), two.data.draft);
});

test('S7a organizes a private image once, retries failures and protects newer drafts', { timeout: 20_000 }, async t => {
  const db = await isolatedDatabase(t);
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+lRJ0AAAAASUVORK5CYII=', 'base64');
  const nextImage = Buffer.concat([png, Buffer.from('next')]);
  const originalFetch = global.fetch;
  const calls = [];
  const longOrder = [
    fixtureLine('', '安井', '箱', '2'),
    fixtureLine('', '安井', '袋', '3'),
    ...Array.from({ length: 37 }, (_, index) => ({ action: 'add', product: `手写货品 ${index + 1}`, quantity: '1', unit: '斤' })),
    { action: 'add', quantity: '2', unit: '件' },
  ];
  let notifyStarted;
  let release;
  const started = new Promise(resolve => { notifyStarted = resolve; });
  const finish = new Promise(resolve => { release = resolve; });
  t.after(() => { release(); global.fetch = originalFetch; });
  global.fetch = async (url, options) => {
    if (url !== 'https://api.deepseek.com/chat/completions') return originalFetch(url, options);
    const body = JSON.parse(options.body);
    calls.push(body);
    if (calls.length === 1) return new Response('{}', { status: 400 });
    if (calls.length === 3) {
      notifyStarted();
      await finish;
    }
    const extracted = { operations: calls.length === 2
      ? [fixtureLine('老王', '安井', '箱', '2')]
      : longOrder };
    return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(extracted) } }] });
  };
  const api = await start(db, undefined, undefined, configuredImageModel({ DISPATCH_TEXT_MODEL_KEY: 'fixture' }));
  const a = await login(api, 'a');
  const b = await login(api, 'b');
  const draft = await read(api, a);
  const other = await read(api, b);
  const post = (path, token, body) => api.request(path, { method: 'POST', token, body });
  const organize = (token, basis, materialId, requestId) => post('/v1/image-orders', token,
    { draftId: basis.id, revision: basis.revision, materialId, requestId });
  const register = async (bytes, key) => {
    const result = await post('/v1/materials', a, materialInput(draft, bytes, key));
    assert.equal(result.status, 201);
    return result.data.material;
  };
  const upload = (material, bytes) => api.request(`/v1/materials/${material.id}/chunks`,
    { method: 'PUT', token: a, chunk: bytes, offset: 0 });
  const original = await register(png, 'image-register');
  assert.equal((await organize(b, other, original.id, 'cross-account-image')).status, 404);
  assert.equal((await organize(a, draft, original.id, 'upload-pending')).data.error, 'material_incomplete');
  assert.equal((await upload(original, png)).data.material.organized, false);
  const duplicate = await register(png, 'duplicate-image-register');
  await upload(duplicate, png);
  const another = await register(nextImage, 'next-image-register');
  await upload(another, nextImage);
  const unreadable = Buffer.from('not an image');
  const invalid = await register(unreadable, 'invalid-image-register');
  await upload(invalid, unreadable);
  assert.equal((await organize(a, draft, invalid.id, 'invalid-image')).data.error, 'unsupported_order_image');
  assert.equal(calls.length, 0);
  assert.equal((await organize(a, draft, original.id, 'image-order')).data.error, 'image_model_failed');
  assert.deepEqual(await read(api, a), draft);
  const applied = await organize(a, draft, original.id, 'image-order');
  assert.equal(applied.status, 200);
  const { draft: recognized } = applied.data;
  assert.equal(recognized.revision, draft.revision + 1);
  assert.equal(recognized.customers[0].customer, '老王');
  assert.equal(recognized.customers[0].items[0].price, null);
  assert.equal((await api.request(`/v1/trips/${draft.id}`, { token: a })).status, 404);
  assert.deepEqual(await organize(a, draft, original.id, 'image-order'), applied);
  assert.equal((await organize(a, recognized, duplicate.id, 'duplicate-image')).data.error, 'duplicate_order_image');
  assert.equal(calls.length, 2);
  assert.equal(calls[1].model, 'deepseek-flash');
  assert.equal(calls[1].max_tokens, 5000);
  assert.equal(calls[1].response_format.type, 'json_object');
  assert.equal(calls[1].messages[1].content[1].image_url.url, `data:image/png;base64,${png.toString('base64')}`);
  const listed = (await api.request('/v1/materials', { token: a })).data.materials;
  assert.deepEqual(listed.filter(row => row.organized).map(row => row.id).sort(), [original.id, duplicate.id].sort());

  const late = organize(a, recognized, another.id, 'late-image');
  await started;
  const saved = await save(api, a, recognized, 'manual-draft-first', '手工修改').finally(release);
  assert.equal(saved.status, 200);
  assert.equal((await late).data.error, 'draft_changed');
  assert.deepEqual(await read(api, a), saved.data.draft);
  assert.equal((await api.request(`/v1/materials/${another.id}`, { token: a })).data.material.organized, false);
  const continued = await organize(a, saved.data.draft, another.id, 'retry-after-edit');
  assert.equal(continued.status, 200);
  assert.deepEqual(continued.data.draft.customers.map(customer => customer.customer), ['手工修改', '']);
  const items = continued.data.draft.customers[1].items;
  assert.equal(items.length, 40);
  assert.deepEqual(items.slice(0, 2).map(item => item.unit), ['箱', '袋']);
  assert.deepEqual([items[39].product, items[39].quantity, items[39].unit, items[39].price], ['', '2', '件', null]);
  assert.equal((await preview(api, a, continued.data.draft, 'handwritten-needs-review')).status, 400);
});

function pcmWave(pcmSize) {
  const wave = Buffer.alloc(44 + pcmSize);
  wave.write('RIFF', 0);
  wave.writeUInt32LE(wave.length - 8, 4);
  wave.write('WAVEfmt ', 8);
  wave.writeUInt32LE(16, 16);
  wave.writeUInt16LE(1, 20);
  wave.writeUInt16LE(1, 22);
  wave.writeUInt32LE(16000, 24);
  wave.writeUInt32LE(32000, 28);
  wave.writeUInt16LE(2, 32);
  wave.writeUInt16LE(16, 34);
  wave.write('data', 36);
  wave.writeUInt32LE(pcmSize, 40);
  return wave;
}

test('S7b transcribes WAV without changing a draft and rejects stale results', { timeout: 20_000 }, async t => {
  const db = await isolatedDatabase(t);
  const wave = pcmWave(640_000);

  const originalFetch = global.fetch;
  const calls = [];
  let entered;
  let release;
  const started = new Promise(resolve => { entered = resolve; });
  const finish = new Promise(resolve => { release = resolve; });
  t.after(() => { release(); global.fetch = originalFetch; });
  global.fetch = async (url, options) => {
    if (url !== 'https://api.deepseek.com/v1/tools/asr') return originalFetch(url, options);
    calls.push(options);
    assert.equal(options.headers.Authorization, 'Bearer fixture');
    const file = options.body.get('file');
    assert.equal(file.name, 'recording.wav');
    assert.equal(file.type, 'audio/wav');
    assert.deepEqual(Buffer.from(await file.arrayBuffer()), wave);
    if (calls.length === 1) return new Response('{}', { status: 400 });
    if (calls.length === 3) {
      entered();
      await finish;
    }
    return Response.json({ request_id: 'asr-fixture', text: '老王需要两箱安井水饺。', duration_ms: 10 });
  };

  const api = await start(db, undefined, undefined, undefined, configuredSpeechModel({ DISPATCH_TEXT_MODEL_KEY: 'fixture' }));
  const a = await login(api, 'a');
  const b = await login(api, 'b');
  const draft = await read(api, a);
  const transcribe = (token, basis, chunk = wave) => api.request(`/v1/drafts/${basis.id}/transcription`, {
    method: 'POST', token, chunk, headers: { 'content-type': 'audio/wav', 'x-draft-revision': String(basis.revision) },
  });
  const transcribeJson = (token, basis, audio = wave.toString('base64')) => api.request(`/v1/drafts/${basis.id}/transcription`, {
    method: 'POST', token, body: { wave: audio }, headers: { 'x-draft-revision': String(basis.revision) },
  });
  assert.equal((await transcribe('', draft)).status, 401);
  assert.equal((await transcribe(b, draft)).status, 404);
  assert.equal((await transcribe(a, draft, Buffer.from('invalid'))).data.error, 'invalid_voice');
  assert.equal((await transcribe(a, draft, wave.subarray(0, wave.length - 44))).data.error, 'invalid_voice');
  assert.equal((await transcribeJson(a, draft, 'AAAA?')).data.error, 'invalid_voice');
  const oversized = await transcribe(a, draft, Buffer.alloc(8 * 1024 * 1024 + 1));
  assert.equal(oversized.status, 413);
  assert.equal(calls.length, 0);
  assert.equal((await transcribe(a, draft)).data.error, 'voice_model_failed');
  assert.deepEqual(await transcribeJson(a, draft), {
    status: 200, data: { draftId: draft.id, revision: 0, text: '老王需要两箱安井水饺。' },
  });
  assert.deepEqual(await read(api, a), draft);
  assert.equal((await api.request(`/v1/trips/${draft.id}`, { token: a })).status, 404);
  assert.deepEqual((await api.request('/v1/materials', { token: a })).data, { materials: [] });

  const late = transcribe(a, draft);
  await started;
  const saved = await save(api, a, draft, 'newer-draft', '用户新编辑').finally(release);
  assert.equal(saved.status, 200);
  assert.equal((await late).data.error, 'draft_changed');
  assert.equal((await transcribe(a, draft)).data.error, 'draft_changed');
  assert.equal(calls.length, 3);
  assert.deepEqual(await read(api, a), saved.data.draft);
});

test('S7c merges image, text and speech and isolates late results by revision and trip', { timeout: 20_000 }, async t => {
  function delayModel() {
    let notify;
    let release;
    const started = new Promise(resolve => { notify = resolve; });
    const wait = new Promise(resolve => { release = resolve; });
    t.after(release);
    return { started, release, async pause() { notify(); await wait; } };
  }
  const lateText = delayModel();
  const lateImage = delayModel();
  const lateVoice = delayModel();
  const db = await isolatedDatabase(t);
  const item = fixtureLine('老王', '安井', '箱', '2');
  let imageCalls = 0;
  let voiceCalls = 0;
  const api = await start(db, undefined, async ({ text, current }) => {
    if (text === '补另一个客户的订单') {
      await lateText.pause();
      return { operations: [fixtureLine('另一客户', '安井', '箱', '1', '82')] };
    }
    assert.equal(text, '老王的安井水饺是500g\n每箱八十二元');
    assert.deepEqual(current.map(({ customer, product, quantity, specification, price }) =>
      [customer, product, quantity, specification, price]), [['老王', '水饺', '2', '', null]]);
    return { operations: [{ action: 'fill', target: 1, specification: '500g', price: '82' }] };
  }, async () => {
    if (++imageCalls === 2) await lateImage.pause();
    return { operations: [{ ...item, specification: '', ...(imageCalls === 2 ? { customer: '另一客户' } : {}) }] };
  }, async () => {
    if (++voiceCalls === 2) await lateVoice.pause();
    return { text: '每箱八十二元' };
  });
  const a = await login(api, 'a');
  const second = await login(api, 'a');
  const original = await read(api, a);
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+lRJ0AAAAASUVORK5CYII=', 'base64');
  const post = (path, body) => api.request(path, { method: 'POST', token: a, body });
  const register = async (draft, bytes, requestId) => {
    const upload = await post('/v1/materials', materialInput(draft, bytes, requestId));
    assert.equal(upload.status, 201);
    const { id } = upload.data.material;
    assert.equal((await api.request(`/v1/materials/${id}/chunks`, { method: 'PUT', token: a, chunk: bytes, offset: 0 })).status, 200);
    return id;
  };
  const organize = (draft, materialId, requestId) => post('/v1/image-orders',
    { draftId: draft.id, revision: draft.revision, materialId, requestId });
  const transcribe = draft => api.request(`/v1/drafts/${draft.id}/transcription`, {
    method: 'POST', token: a, body: { wave: pcmWave(32_000).toString('base64') },
    headers: { 'x-draft-revision': String(draft.revision) },
  });

  const image = await register(original, png, 'mixed-register');
  const extracted = await organize(original, image, 'mixed-image');
  assert.equal(extracted.status, 200);
  const draft = extracted.data.draft;
  assert.equal(draft.revision, original.revision + 1);
  assert.equal(draft.customers[0].items[0].price, null);
  assert.equal((await preview(api, a, draft, 'mixed-incomplete')).status, 200);
  const voice = await transcribe(draft);
  assert.equal(voice.status, 200);
  assert.deepEqual(await read(api, a), draft);
  const originalItemId = draft.customers[0].items[0].id;
  const filled = await sendText(api, a, draft, 'mixed-supplement', `老王的安井水饺是500g\n${voice.data.text}`);
  assert.equal(filled.status, 200);
  const complete = filled.data.draft;
  assert.equal(complete.revision, draft.revision + 1);
  assert.equal(complete.customers[0].items.length, 1);
  assert.deepEqual(complete.customers[0].items[0], { id: originalItemId, product: '水饺', brand: '安井',
    specification: '500g', unit: '箱', quantity: '2', price: '82', priceSource: 'spoken', sourceMaterialId: image });
  const firstPreview = await preview(api, a, complete, 'mixed-preview');
  assert.equal(firstPreview.data.preview.totalCents, 16400);
  assert.equal((await api.request(`/v1/trips/${complete.id}`, { token: a })).status, 404);

  const pendingText = sendText(api, a, complete, 'mixed-late-text', '补另一个客户的订单');
  await lateText.started;
  const customers = structuredClone(complete.customers);
  customers[0].items[0].quantity = '3';
  const edited = await api.request(`/v1/drafts/${complete.id}`, { method: 'PUT', token: second,
    body: { requestId: 'mixed-edit', revision: complete.revision, customers } }).finally(lateText.release);
  assert.equal(edited.status, 200);
  assert.equal((await pendingText).data.error, 'draft_changed');
  const updated = edited.data.draft;
  assert.deepEqual(await read(api, a), updated);
  assert.equal((await confirm(api, second, firstPreview.data.preview.previewId, 'mixed-old-confirm')).data.error, 'draft_changed');

  const another = await register(updated, Buffer.concat([png, Buffer.from('another image')]), 'mixed-register-late');
  const pendingImage = organize(updated, another, 'mixed-late-image');
  const pendingVoice = transcribe(updated);
  await Promise.all([lateImage.started, lateVoice.started]);
  const revised = await preview(api, second, updated, 'mixed-preview-revised');
  assert.equal(revised.data.preview.totalCents, 24600);
  const confirmed = await confirm(api, second, revised.data.preview.previewId, 'mixed-confirm');
  assert.equal(confirmed.status, 200);
  assert.equal(confirmed.data.picking[0].quantity, 3);
  const next = await tripCommand(api, second, 'next-draft', { draftId: updated.id, requestId: 'mixed-next' });
  assert.equal(next.status, 200);
  lateImage.release();
  lateVoice.release();
  assert.equal((await pendingImage).data.error, 'draft_not_found');
  assert.equal((await pendingVoice).data.error, 'draft_not_found');
  assert.deepEqual(await read(api, a), next.data.draft);
  assert.notEqual(next.data.draft.id, updated.id);
  assert.equal((await api.request(`/v1/materials/${another}`, { token: a })).data.material.organized, false);
  assert.deepEqual((await api.request(`/v1/trips/${updated.id}`, { token: a })).data, confirmed.data);
});

test('flexible issue keeps pending prices null and groups empty brands and specs in picking', { timeout: 20_000 }, async t => {
  const db = await isolatedDatabase(t);
  const api = await start(db);
  const token = await login(api, 'a');
  const entry = (id, fields = {}) => ({ id, product: '水饺', brand: '', specification: '', unit: '箱',
    quantity: '5', price: null, ...fields });
  const customers = [
    { id: 'market', customer: '王记', partyId: null, items: [
      entry('unpriced', { brand: null, specification: ' ' }),
      entry('priced', { specification: null, quantity: '2', price: '1.23' }),
    ] },
    { id: 'second', customer: '李记', partyId: null, items: [
      entry('branded', { brand: '安井', specification: undefined, price: undefined }),
      entry('sized', { specification: '500g' }),
      entry('bag', { unit: '袋', price: '  ' }),
    ] },
  ];
  let draft = await read(api, token);
  for (const [key, value, message] of [
    ['customer', '', /第 1 位客户.*客户名称/], ['product', '', /第 1 条.*货品/],
    ['unit', '', /第 1 条.*单位/], ['quantity', '0', /第 1 条.*正整数/],
    ['quantity', '1.5', /第 1 条.*正整数/], ['price', '0', /第 1 条.*单价/],
  ]) {
    const invalid = structuredClone(customers);
    (key === 'customer' ? invalid[0] : invalid[0].items[0])[key] = value;
    draft = await putCustomers(api, token, draft, `save-invalid-${draft.revision}`, invalid);
    const blocked = await preview(api, token, draft, `invalid-${draft.revision}`);
    assert.equal(blocked.status, 400);
    assert.match(blocked.data.message, message);
  }
  draft = await putCustomers(api, token, draft, 'save-flexible', customers);
  assert.equal(draft.customers[1].items[0].price, null);
  assert.equal(draft.customers[1].items[0].specification, '');
  assert.equal(draft.customers[1].items[2].price, null);
  const result = await preview(api, token, draft, 'flexible-preview');
  assert.equal(result.status, 200);
  const { previewId, totalCents } = result.data.preview;
  assert.equal(totalCents, 246);
  assert.deepEqual(result.data.preview.customers[0].items.map(line => [line.unitPriceCents, line.amountCents]), [[null, null], [123, 246]]);
  assert.equal((await api.request(`/v1/trips/${draft.id}`, { token })).status, 404);
  const confirmed = await confirm(api, token, previewId, 'flexible-confirm');
  assert.equal(confirmed.status, 200);
  assert.deepEqual(await confirm(api, token, previewId, 'flexible-confirm'), confirmed);
  assert.deepEqual(confirmed.data.picking.map(row => [row.brand, row.specification, row.unit, row.quantity]), [
    ['', '', '箱', 7], ['安井', '', '箱', 5], ['', '500g', '箱', 5], ['', '', '袋', 5],
  ]);
  const { rows: [stored] } = await db.admin.query('SELECT customers FROM dispatch.trip_versions');
  assert.equal(stored.customers[0].items[0].unitPriceCents, null);
  assert.equal(stored.customers[0].items[0].amountCents, null);
});

test('onsite updates persist and lock exact receivables without changing formal snapshots or picking', { timeout: 20_000 }, async t => {
  const db = await isolatedDatabase(t);
  let api = await start(db);
  const token = await login(api, 'a');
  const other = await login(api, 'b');
  const initial = await read(api, token);
  const items = [
    { id: 'boxes', product: '水饺', quantity: '5', price: null },
    { id: 'rejected', product: '馄饨', quantity: '2', price: null },
    { id: 'priced', product: '包子', quantity: '2', price: '1.23' },
  ].map(item => ({ brand: '', specification: '', unit: '箱', ...item }));
  const draft = await putCustomers(api, token, initial, 'field-save', [{ id: 'market', customer: '王记', partyId: null, items }]);
  const unpricedOnly = await putCustomers(api, token, draft, 'all-unpriced', [{
    ...draft.customers[0], items: items.map(item => ({ ...item, price: null })),
  }]);
  const { data: { preview: order } } = await preview(api, token, unpricedOnly, 'all-unpriced-preview');
  assert.equal(order.totalCents, 0);
  const confirmed = await confirm(api, token, order.previewId, 'field-confirm');
  assert.equal(confirmed.status, 200);
  const sheet = sheetEndpoint(api, token, draft.id, 'market');
  const complete = { version: 1, statusRevision: 0, requestId: 'field-complete' };
  const blocked = await sheet('delivery/complete', complete);
  assert.equal(blocked.data.error, 'delivery_price_required');
  assert.match(blocked.data.message, /水饺.*馄饨.*包子/);
  const first = { version: 1, statusRevision: 0, requestId: 'edit-boxes', lineId: 'boxes', receivedQuantity: '3', price: '12.34' };
  assert.equal((await sheetEndpoint(api, other, draft.id, 'market')('delivery/line', first)).status, 404);
  assert.equal((await sheet('delivery/line', { ...first, lineId: 'new-line' })).status, 404);
  assert.equal((await sheet('delivery/line', { ...first, receivedQuantity: '-1' })).data.error, 'invalid_delivery_quantity');
  assert.equal((await sheet('delivery/line', { ...first, price: '0' })).data.error, 'invalid_delivery_price');
  const [saved, conflict] = await Promise.all([
    sheet('delivery/line', first),
    sheet('delivery/line', { ...first, requestId: 'edit-concurrent', receivedQuantity: '4' }),
  ]).then(results => results.sort((left, right) => left.status - right.status));
  assert.equal(saved.status, 200);
  assert.equal(conflict.data.error, 'delivery_changed');
  const accepted = saved.data.sheet.lines.find(line => line.id === 'boxes');
  const acceptedInput = accepted.receivedQuantity === 3 ? first : { ...first, requestId: 'edit-concurrent', receivedQuantity: '4' };
  assert.deepEqual(await sheet('delivery/line', acceptedInput), saved);
  assert.equal((await sheet('delivery/line', { ...acceptedInput, price: '12.35' })).data.error, 'request_conflict');
  const adjusted = await sheet('delivery/line', { ...first, requestId: 'edit-final', statusRevision: 1 });
  assert.deepEqual(adjusted.data.sheet.execution, { totalCents: 3702, pendingPrices: 2 });
  const repriced = await sheet('delivery/line', { ...first, requestId: 'reprice', statusRevision: 2, price: '12.35' });
  assert.deepEqual(repriced.data.sheet.execution, { totalCents: 3705, pendingPrices: 2 });
  const refused = await sheet('delivery/line', { ...first, requestId: 'refused', statusRevision: 3,
    lineId: 'rejected', receivedQuantity: '0', price: null });
  assert.deepEqual(refused.data.sheet.execution, { totalCents: 3705, pendingPrices: 1 });
  assert.equal(refused.data.sheet.lines[1].amountCents, 0);
  assert.equal(refused.data.sheet.lines[1].unitPriceCents, null);
  const last = await sheet('delivery/line', { ...first, requestId: 'price-buns', statusRevision: 4,
    lineId: 'priced', receivedQuantity: '2', price: '1.23' });
  assert.deepEqual(last.data.sheet.execution, { totalCents: 3951, pendingPrices: 0 });
  assert.equal((await sheet('delivery/complete', complete)).data.error, 'delivery_changed');
  const lock = { ...complete, statusRevision: 5 };
  await db.admin.query("ALTER TABLE dispatch.request_results ADD CONSTRAINT fail_delivery_lock CHECK (request_id <> 'field-complete')");
  assert.equal((await sheet('delivery/complete', lock)).status, 500);
  const afterFailure = (await sheet()).data.sheet;
  assert.equal(afterFailure.deliveryCompleted, false);
  assert.equal(afterFailure.statusRevision, 5);
  await db.admin.query('ALTER TABLE dispatch.request_results DROP CONSTRAINT fail_delivery_lock');
  const done = await sheet('delivery/complete', lock);
  assert.equal(done.status, 200);
  assert.equal(done.data.sheet.amounts.due, 3951);
  assert.equal(done.data.sheet.deliveryCompleted, true);
  assert.deepEqual(done.data.sheet.lines.map(line => [line.originalQuantity, line.receivedQuantity, line.status]),
    [['5', 3, 'delivered'], ['2', 0, 'pending'], ['2', 2, 'delivered']]);
  assert.equal((await sheet('delivery/line', { ...first, requestId: 'after-lock', statusRevision: 6 })).data.error, 'delivery_completed');
  assert.equal((await sheet('delivery/preview', { ...lock, requestId: 'status-after-lock', statusRevision: 6,
    lineId: 'boxes', status: 'pending' })).data.error, 'delivery_completed');
  assert.equal((await sheet('ledger')).data.ledger.debts[0].cents, 3951);

  await api.stop();
  api = await start(db);
  const reopened = sheetEndpoint(api, token, draft.id, 'market');
  assert.deepEqual((await reopened()).data.sheet, done.data.sheet);
  assert.deepEqual(await reopened('delivery/complete', lock), done);
  const after = (await api.request(`/v1/trips/${draft.id}`, { token })).data;
  assert.deepEqual(after.picking, confirmed.data.picking);
  assert.deepEqual(after.trip.versions, confirmed.data.trip.versions);
  assert.equal(after.deliveryEdits.boxes.unitPriceCents, 1235);
});

const a1 = require('../fixtures/a1-dialogues.cjs');

const agentPost = (api, token, path, body) => api.request(`/v1/agent/${path}`, { method: 'POST', token, body });
const agentPoll = (api, token, id, after = 0) => api.request(`/v1/agent/turns/${id}/events?after=${after}`, { token });
const agentHistory = (api, token) => api.request('/v1/agent/conversation', { token });
const agentInput = (draft, text, materialIds = [], requestId = randomUUID()) =>
  ({ draftId: draft.id, revision: draft.revision, text, materialIds, requestId });

const a2 = require('../fixtures/a2-delivery-cases.cjs');
const a2Live = process.env.DISPATCH_A2_EVAL_LIVE === '1';

async function deliverySnapshot(db) {
  const result = await db.admin.query(`SELECT
    (SELECT jsonb_agg(to_jsonb(t) ORDER BY t.id) FROM dispatch.trips t) AS trips,
    (SELECT jsonb_agg(to_jsonb(s) ORDER BY s.id) FROM dispatch.sheets s) AS sheets,
    (SELECT jsonb_agg(to_jsonb(v) ORDER BY v.trip_id, v.version) FROM dispatch.trip_versions v) AS versions`);
  return result.rows[0];
}

async function deliveryFixture(api, token, shops) {
  const draft = await putCustomers(api, token, await read(api, token), randomUUID(), shops);
  const candidate = await preview(api, token, draft, randomUUID());
  assert.equal(candidate.status, 200, JSON.stringify(candidate.data));
  const formal = await confirm(api, token, candidate.data.preview.previewId, randomUUID());
  assert.equal(formal.status, 200, JSON.stringify(formal.data));
  return { draft, formal: formal.data };
}

function checkDeliveryChecklist(result, expected) {
  const plans = result.events.filter(event => event.kind === 'plan');
  assert.equal(plans.length, 1);
  const steps = [expected.direct ? '已收到你的选择' : '看懂你的意思'];
  if (expected.adjust) steps.push(expected.answering ? '按你的回答核对送货单' : '读本趟送货单',
    expected.answering ? '算预计应收' : '核对变更与预计应收', '等你确认保存或送达', '已更新送货单');
  if (expected.query) steps.push('查本趟送货与取货进度', '回答');
  if (steps.length === 1) steps.push('回答或提醒操作方式');
  assert.deepEqual(plans[0].payload.steps.map(step => step.text), steps);
  const updates = Object.fromEntries(result.events.filter(event => event.kind === 'step').map(event => [event.payload.id, event.payload.state]));
  assert.equal(updates.intent, 'done');
  if (expected.adjust) {
    assert.equal(updates['delivery-read'], 'done');
    assert.equal(updates['delivery-check'], expected.options ? 'needs_input' : 'done');
    assert.equal(updates['delivery-confirm'], expected.card && (expected.card.complete || expected.card.quantity !== undefined) ? 'needs_input' : 'skipped');
    assert.equal(updates['delivery-updated'], updates['delivery-confirm'] === 'needs_input' ? undefined : 'skipped');
  }
}

function fromCard(card, turnId, complete = false) {
  return { requestId: randomUUID(), version: card.version, statusRevision: card.statusRevision, turnId, complete,
    edits: card.edits.map(({ lineId, receivedQuantity, price }) => ({ lineId, receivedQuantity, price })) };
}

test('A2 multi-line apply is atomic with confirmation and idempotent replay', async t => {
  const db = await isolatedDatabase(t);
  const api = await start(db);
  const token = await login(api, 'a');
  const { draft, formal } = await deliveryFixture(api, token, [a2.shop('north', '北街餐馆', [
    a2.item('dumpling'), a2.item('wonton', '馄饨', '2', null),
  ])]);
  const sheet = sheetEndpoint(api, token, draft.id, 'north');
  const before = await deliverySnapshot(db);
  const first = { lineId: 'dumpling', receivedQuantity: 3, price: '82.50' };
  const second = { lineId: 'wonton', receivedQuantity: 1, price: '10.00' };
  const input = edits => ({ requestId: randomUUID(), version: 1, statusRevision: before.trips[0].status_revision, complete: true, edits });
  assert.equal((await sheet('delivery/apply', input([first, { ...second, lineId: 'foreign' }]))).data.error, 'line_not_found');
  assert.equal((await sheet('delivery/apply', input([first, { ...second, price: null }]))).data.error, 'delivery_price_required');
  assert.deepEqual(await deliverySnapshot(db), before);
  const body = input([first, second]);
  const applied = await sheet('delivery/apply', body);
  assert.equal(applied.status, 200, JSON.stringify(applied.data));
  assert.equal(applied.data.sheet.statusRevision, body.statusRevision + 1);
  assert.equal(applied.data.sheet.deliveryCompleted, true);
  assert.equal(applied.data.sheet.amounts.due, 25750);
  assert.deepEqual(await sheet('delivery/apply', body), applied);
  const trip = await api.request(`/v1/trips/${draft.id}`, { token });
  assert.deepEqual(trip.data.picking, formal.picking);
});

test('A2 agent voice transcribes the confirmed current trip without writing order data', async t => {
  const db = await isolatedDatabase(t);
  const wave = pcmWave(32_000);
  let calls = 0;
  const text = '水饺少收两箱';
  const api = await start(db, undefined, undefined, undefined, async bytes => {
    assert.deepEqual(bytes, wave);
    calls++;
    return { text };
  });
  const token = await login(api, 'a');
  const draft = await read(api, token);
  const voice = (basis, path = '/v1/agent/transcription') => api.request(path, { method: 'POST', token,
    body: { wave: wave.toString('base64') }, headers: { 'x-draft-id': basis.id, 'x-draft-revision': String(basis.revision) } });
  assert.deepEqual(await voice(draft), { status: 200, data: { draftId: draft.id, revision: draft.revision, text, rawText: text, corrections: [] } });
  const current = (await deliveryFixture(api, token, [a2.shop('north', '北街餐馆', [a2.item('dumpling')])])).draft;
  const before = await deliverySnapshot(db);
  assert.deepEqual(await voice(current), { status: 200, data: { draftId: current.id, revision: current.revision, text,
    rawText: text, corrections: [] } });
  assert.equal((await voice(current, `/v1/drafts/${current.id}/transcription`)).data.error, 'draft_confirmed');
  assert.equal((await voice({ ...current, revision: current.revision + 1 })).data.error, 'draft_changed');
  assert.deepEqual(await deliverySnapshot(db), before);
  assert.equal((await api.request('/v1/trips/next-draft', { method: 'POST', token,
    body: { draftId: current.id, requestId: randomUUID() } })).status, 200);
  assert.equal((await voice(current)).status, 404);
  assert.equal(calls, 2);
});

test('voice correction sends a names-only payload and rejects malformed or changed amounts', async t => {
  const originalFetch = global.fetch;
  t.after(() => { global.fetch = originalFetch; });
  const rawText = '两箱乔总管响铃卷，3袋冻虾，每袋12元';
  const text = rawText.replace('乔', '巧');
  const correction = { from: '乔总管', to: '巧总管' };
  const vocabulary = { products: ['响铃卷'], brands: ['巧总管'], aliases: [], customers: [], customerAliases: [] };
  const fallback = { text: rawText, rawText, corrections: [] };
  for (const text of [
    '三箱巧总管响铃卷，3袋冻虾，每袋12元',
    '两袋巧总管响铃卷，3箱冻虾，每袋12元',
    '两箱巧总管响铃卷，三袋冻虾，每袋12元',
    '两箱巧总管响铃卷，3袋冻虾，每箱12元',
    '两箱巧总管响铃卷，3袋冻虾，每袋13元',
    '', 'x'.repeat(1601), '\0',
  ]) assert.deepEqual(sanitizeVoiceCorrection(rawText, { text, corrections: [correction] }), fallback);
  assert.deepEqual(sanitizeVoiceCorrection(rawText, { text, corrections: [
    { from: '', to: '巧总管' }, { from: '冻虾', to: '冻虾' }, { from: '不存在', to: '巧总管' },
    { from: '乔总管', to: '不在结果中' }, { from: false, to: '巧总管' }, ...Array(13).fill(correction),
  ] }), { text, rawText, corrections: Array(12).fill(correction) });
  assert.equal(configuredVoiceCorrector({}), undefined);
  const corrector = configuredVoiceCorrector({ DISPATCH_TEXT_MODEL_KEY: 'fixture' });
  const requests = [];
  let content = JSON.stringify({ text, corrections: [correction] });
  global.fetch = async (url, options) => {
    requests.push({ url, options });
    return new Response(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content } }] }));
  };
  assert.deepEqual(await correctVoiceText(rawText, vocabulary, corrector), { text, rawText, corrections: [correction] });
  const [{ url, options }] = requests;
  assert.equal(url, 'https://api.deepseek.com/chat/completions');
  assert.ok(options.signal instanceof AbortSignal);
  const { model, temperature, thinking, response_format, messages } = JSON.parse(options.body);
  assert.deepEqual({ model, temperature, thinking, response_format }, {
    model: 'deepseek-flash', temperature: 0, thinking: { type: 'disabled' }, response_format: { type: 'json_object' },
  });
  assert.deepEqual(JSON.parse(messages[1].content), { rawText, vocabulary });
  assert.equal(messages[0].role, 'system');
  assert.match(messages[0].content, /明显不通顺/);
  assert.match(messages[0].content, /同音/);
  assert.match(messages[0].content, /数量/);
  assert.match(messages[0].content, /单位/);
  assert.match(messages[0].content, /单价/);
  assert.match(messages[0].content, /编造/);
  assert.doesNotMatch(messages[0].content, /灵石|临时冻虾/);
  const spoken = '一箱林石带鱼';
  const smoothed = { text: '一箱临时带鱼', corrections: [{ from: '林石', to: '临时' }] };
  assert.deepEqual(sanitizeVoiceCorrection(spoken, smoothed), { ...smoothed, rawText: spoken });
  for (const changed of [
    { text: '两箱临时带鱼', corrections: smoothed.corrections },
    { text: '一袋临时带鱼', corrections: smoothed.corrections },
    { text: '一箱临时带鱼，每箱12元', corrections: smoothed.corrections },
  ]) assert.deepEqual(sanitizeVoiceCorrection(spoken, changed), { text: spoken, rawText: spoken, corrections: [] });
  content = '{broken json';
  assert.deepEqual(await correctVoiceText(rawText, vocabulary, corrector), fallback);
});

test('agent product fields keep non-brand modifiers out of brand', () => {
  assert.equal(agentPromptVersion, 'a1-agent-v5');
  assert.match(agentPrompt, /不是品牌/);
  assert.match(agentPrompt, /保留在 product 中/);
  assert.match(agentPrompt, /只有明确可识别的商标或厂牌名称才写入 brand/);
  assert.match(agentPrompt, /不确定时 brand 留空字符串/);
  assert.doesNotMatch(agentPrompt, /灵石|临时冻虾/);
  const editDraft = agentTools.find(tool => tool.function.name === 'edit_draft');
  assert.ok(editDraft);
  const { brand, product } = editDraft.function.parameters.properties.operations.items.properties;
  assert.match(brand.description, /不是品牌/);
  assert.match(brand.description, /空字符串/);
  assert.match(brand.description, /商标、品牌或厂牌/);
  assert.match(product.description, /非品牌的修饰词/);
  assert.match(product.description, /排除明确的品牌、规格和订货数量/);
  assert.doesNotMatch(`${brand.description}${product.description}`, /灵石|临时冻虾/);
});

test('agent voice correction is account-scoped, falls back, and logs only internal turn events', { timeout: 30_000 }, async t => {
  const db = await isolatedDatabase(t);
  const rawText = '王记两箱乔总管响铃卷，临时冻虾3袋';
  const text = rawText.replace('乔', '巧');
  const good = { text, corrections: [{ from: '乔总管', to: '巧总管' }] };
  const inputs = [];
  let correct = () => good;
  const api = await start(db, undefined, undefined, undefined, async () => ({ text: rawText }),
    async () => makeToolReply(['ask_user', { questions: [{ customer: '王记', text: '请核对', options: [] }] }]),
    undefined, undefined, async input => { inputs.push(input); return correct(); });
  const tokenA = await login(api, 'a');
  await login(api, 'b');
  const draft = await read(api, tokenA);
  const wave = pcmWave(3200).toString('base64');
  const transcribe = (token, draft, path = '/v1/agent/transcription') => api.request(path, {
    method: 'POST', token, body: { wave }, headers: { 'x-draft-id': draft.id, 'x-draft-revision': String(draft.revision) },
  });
  const fallback = basis => ({ status: 200, data: { draftId: basis.id, revision: basis.revision, text: rawText, rawText, corrections: [] } });
  assert.deepEqual(await transcribe(tokenA, draft), fallback(draft));
  assert.equal(inputs.length, 0);
  const catalog = new CatalogStore(db.admin);
  const csv = row => [catalogCsvColumns, row].map(fields => fields.join(',')).join('\n');
  await catalog.importCsv('dev:a', csv(['P1', '1', '速冻', '巧总管响铃卷120g', '巧总管', '响铃卷', '120g', '单规格', '箱',
    '190.00', '已下架', '已核实', '品牌全称「巧总管食品」']));
  await catalog.importCsv('dev:b', csv(['P2', '1', '速冻', '其他号货品', '其他号品牌', '其他号货品', '150g', '单规格', '箱',
    '16', '在售', '已核实', '']));
  const { rows: [account] } = await db.admin.query("SELECT id FROM dispatch.accounts WHERE identity_subject = 'a'");
  const customerId = randomUUID();
  await db.admin.query("INSERT INTO dispatch.parties (account_id, id, name) VALUES ($1, $2, '王记餐饮')", [account.id, customerId]);
  await db.admin.query("INSERT INTO dispatch.customer_aliases (account_id, customer_id, alias, normalized_alias) VALUES ($1, $2, '王记', '王记')",
    [account.id, customerId]);

  const result = await transcribe(tokenA, draft);
  assert.deepEqual(result, { status: 200, data: { draftId: draft.id, revision: draft.revision, rawText, ...good } });
  const expected = { products: ['响铃卷'], brands: ['巧总管', '巧总管食品'], aliases: ['巧总管响铃卷120g'],
    customers: ['王记餐饮'], customerAliases: ['王记'] };
  assert.deepEqual(inputs, [{ rawText, vocabulary: expected }]);
  assert.doesNotMatch(JSON.stringify(inputs[0].vocabulary), /price|190|19000|其他号/);
  assert.deepEqual(await transcribe(tokenA, draft, `/v1/drafts/${draft.id}/transcription`), {
    status: 200, data: { draftId: draft.id, revision: draft.revision, text: rawText },
  });
  assert.equal(inputs.length, 1);
  for (const invalid of [
    () => { throw new Error('offline'); },
    () => ({ ...good, text: text.replace('两箱', '三箱') }),
    () => ({ ...good, text: text + '，每袋120元' }),
    () => ({ ...good, text: text.replace('3袋', '3袋价格') }),
    () => new Promise(() => {}),
  ]) {
    correct = invalid;
    assert.deepEqual(await transcribe(tokenA, draft), fallback(draft));
  }
  assert.deepEqual(await read(api, tokenA), draft);

  const payload = { rawText, text, corrections: good.corrections };
  const body = { ...agentInput(draft, text), voiceMeta: { rawText, corrections: good.corrections } };
  const submitted = await agentPost(api, tokenA, 'turns', body);
  assert.equal(submitted.status, 202, JSON.stringify(submitted.data));
  const turn = await waitForAgent(api, tokenA, submitted.data.turnId);
  assert.equal(turn.status, 'completed');
  assert.equal(turn.events.some(event => event.kind === 'voice_correction'), false);
  assert.deepEqual(await agentPost(api, tokenA, 'turns', body), submitted);
  const recorded = () => db.admin.query("SELECT payload FROM dispatch.agent_events WHERE account_id = $1 AND kind = 'voice_correction'", [account.id]);
  assert.deepEqual((await recorded()).rows, [{ payload }]);
  const invalid = await agentPost(api, tokenA, 'turns', { ...agentInput(draft, text),
    voiceMeta: { rawText, corrections: Array(13).fill(good.corrections[0]) } });
  assert.equal(invalid.status, 202);
  await waitForAgent(api, tokenA, invalid.data.turnId);
  assert.deepEqual((await recorded()).rows, [{ payload }]);
});

test('A2 sends one candidate tool call and records the v3 prompt version', async t => {
  const originalFetch = global.fetch;
  t.after(() => { global.fetch = originalFetch; });
  const proposal = { edits: [], readyToComplete: false, blockedReason: 'locked_sheet' };
  const requests = [];
  global.fetch = async (_url, options) => {
    requests.push(JSON.parse(options.body));
    return new Response(JSON.stringify({ choices: [{ finish_reason: 'tool_calls', message: makeToolReply(['propose_delivery', proposal]) }] }));
  };
  const model = configuredDeliveryModel({ DISPATCH_TEXT_MODEL_KEY: 'fixture-key' });
  const traces = [];
  const output = await model('candidate', { text: '尝试修改已签收的客户单' }, new AbortController().signal, trace => traces.push(trace));
  assert.deepEqual(output, { tool: 'propose_delivery', args: proposal });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].parallel_tool_calls, false);
  assert.equal(requests[0].tool_choice, 'required');
  assert.equal(traces[0].promptVersion, 'a2-delivery-v3');
});

test('A2 validates changed numbers and resolves uniquely named shops when the candidate omits the sheet number', async t => {
  const db = await isolatedDatabase(t);
  let candidate;
  const api = await start(db, undefined, undefined, undefined, undefined, undefined, undefined, async phase =>
    phase === 'candidate' ? { tool: 'propose_delivery', args: candidate } : { adjust: true, query: false, answering: false });
  const token = await login(api, 'a');
  const { draft } = await deliveryFixture(api, token, [
    a2.shop('north', '北街餐馆', [a2.item('dumpling'), a2.item('wonton', '馄饨', '5', null)]),
    a2.shop('west', '西桥食堂', [a2.item('fish-ball', '鱼丸')]),
  ]);
  const lock = await sheetEndpoint(api, token, draft.id, 'west')('delivery/complete', { requestId: randomUUID(), version: 1, statusRevision: 0 });
  assert.equal(lock.status, 200, JSON.stringify(lock.data));
  const before = await deliverySnapshot(db);
  const turn = async (text, args) => {
    candidate = { edits: [], readyToComplete: false, ...args };
    const submitted = await agentPost(api, token, 'turns', agentInput(draft, text));
    assert.equal(submitted.status, 202, JSON.stringify(submitted.data));
    const result = await waitForAgent(api, token, submitted.data.turnId);
    assert.equal(result.status, 'completed');
    assert.deepEqual(await deliverySnapshot(db), before);
    return Object.fromEntries(result.events.map(({ kind, payload }) => [kind, payload]));
  };

  for (const { text, edit, quantity, price } of [
    { text: '北街餐馆的水饺少签收两箱', edit: { lineNumber: 1, receivedQuantity: 3, price: '80.00' }, quantity: 3, price: '80.00' },
    { text: '北街餐馆水饺每箱按八十三元算', edit: { lineNumber: 1, receivedQuantity: 5, price: '83' }, quantity: 5, price: '83.00' },
    { text: '北街餐馆的馄饨只要四箱', edit: { lineNumber: 2, receivedQuantity: 4, price: null }, quantity: 4, price: null },
  ]) {
    const result = await turn(text, { sheetNumber: 1, edits: [edit] });
    assert.equal(result.questions, undefined, text);
    assert.equal(result.delivery_proposal.edits.length, 1);
    assert.equal(result.delivery_proposal.edits[0].receivedQuantity, quantity);
    assert.equal(result.delivery_proposal.edits[0].price, price);
  }

  const unsupported = await turn('北街餐馆的水饺少收两箱', { sheetNumber: 1, edits: [{ lineNumber: 1, receivedQuantity: 3, price: '81' }] });
  assert.equal(unsupported.delivery_proposal, undefined);
  assert.match(unsupported.questions.questions[0].text, /单价/);

  const ready = await turn('北街餐馆的货已经收齐', { readyToComplete: true });
  assert.equal(ready.questions, undefined);
  assert.equal(ready.delivery_proposal.sheetId, 'north');
  assert.deepEqual(ready.delivery_proposal.edits, []);

  const locked = await turn('西桥食堂的鱼丸只收三箱', { blockedReason: 'locked_sheet' });
  assert.equal(locked.questions, undefined);
  assert.equal(locked.delivery_proposal, undefined);
  assert.match(locked.end.text, /西桥食堂.*应收已锁定/);
});

test('A2 normalizes decorated shop choices and accepts the canonical name on direct selection', async t => {
  const db = await isolatedDatabase(t);
  const api = await start(db, undefined, undefined, undefined, undefined, undefined, undefined, async (phase, input) => {
    if (phase === 'intent') return { adjust: true, query: false, answering: false };
    if (input.previous) return { tool: 'propose_delivery', args: {
      sheetNumber: 2, edits: [{ lineNumber: 1, receivedQuantity: 3 }], readyToComplete: false,
    } };
    return { tool: 'ask_delivery_user', args: {
      text: '要改哪家店的水饺？', options: ['北街餐馆（水饺 5箱）', '西桥食堂（水饺 4箱）'],
    } };
  });
  const token = await login(api, 'a');
  const { draft } = await deliveryFixture(api, token, [
    a2.shop('north', '北街餐馆', [a2.item('dumpling')]),
    a2.shop('west', '西桥食堂', [a2.item('west-dumpling', '水饺', '4')]),
  ]);
  const before = await deliverySnapshot(db);
  const submitted = await agentPost(api, token, 'turns', agentInput(draft, '这批水饺实收三箱'));
  assert.equal(submitted.status, 202, JSON.stringify(submitted.data));
  const turnId = submitted.data.turnId;
  const question = await waitForAgent(api, token, turnId);
  assert.equal(question.status, 'completed');
  const { options } = question.events.find(event => event.kind === 'questions').payload.questions[0];
  assert.deepEqual(options, ['北街餐馆', '西桥食堂']);

  const answer = options[1];
  const selected = await agentPost(api, token, 'turns', { ...agentInput(draft, answer),
    direct: { intent: 'draft', turnId, answer } });
  assert.equal(selected.status, 202, JSON.stringify(selected.data));
  const confirmed = await waitForAgent(api, token, selected.data.turnId);
  assert.equal(confirmed.status, 'completed');
  const card = confirmed.events.find(event => event.kind === 'delivery_proposal').payload;
  assert.equal(card.sheetId, 'west');
  assert.equal(card.edits[0].receivedQuantity, 3);
  assert.deepEqual(await deliverySnapshot(db), before);
});

test('A2 Harness: 全量十类现场场景', { timeout: 1_200_000 }, async t => {
  const model = a2Live ? configuredDeliveryModel({ ...process.env, DISPATCH_A2_MODEL: 'deepseek-flash' }) : null;
  if (a2Live) assert.ok(model, '请在当前进程配置 DISPATCH_TEXT_MODEL_KEY；未执行真实模型评测。');
  const rows = [];
  const trials = [];
  for (const scenario of a2.cases) {
    for (let sample = 1; sample <= (a2Live ? 3 : 1); sample++) {
      await t.test(`A2 Harness: ${scenario.id} #${sample}`, async testCase => {
        const db = await isolatedDatabase(testCase);
        let expected;
        const api = await start(db, undefined, undefined, undefined, undefined, undefined, undefined, model ?? (async (phase, input, signal, record) => {
          record({ model: 'fixture', outcome: phase, elapsedMs: 0, promptVersion: deliveryPromptVersion });
          return phase === 'candidate' ? expected.fixture : { adjust: !!expected.adjust, query: !!expected.query, answering: !!expected.answering,
            lookup: expected.lookup ?? 'none', shop: expected.shopName ?? '' };
        }));
        const token = await login(api, 'a');
        const { draft, formal } = await deliveryFixture(api, token, scenario.shops);
        if (scenario.locked) {
          const lock = await sheetEndpoint(api, token, draft.id, scenario.locked)('delivery/complete', { requestId: randomUUID(), version: 1, statusRevision: 0 });
          assert.equal(lock.status, 200, JSON.stringify(lock.data));
        }
        const failures = [];
        let previousId;
        for (expected of scenario.turns) {
          const row = { scenario: scenario.id, sample, text: expected.text, ok: false, intent: false };
          rows.push(row);
          try {
            const before = await deliverySnapshot(db);
            const input = agentInput(draft, expected.text);
            if (expected.direct && previousId) input.direct = { intent: 'draft', turnId: previousId, answer: expected.text };
            const submitted = await agentPost(api, token, 'turns', input);
            assert.equal(submitted.status, 202, JSON.stringify(submitted.data));
            const id = submitted.data.turnId;
            previousId = id;
            const result = await waitForAgent(api, token, id);
            const stored = (await db.admin.query(`SELECT kind, payload FROM dispatch.agent_events WHERE turn_id = $1
              AND kind IN ('model', 'delivery_intent') ORDER BY seq`, [id])).rows;
            const intent = stored.find(event => event.kind === 'delivery_intent')?.payload;
            const traces = stored.filter(event => event.kind === 'model').map(event => event.payload);
            row.calls = traces.length;
            row.models = traces;
            const end = result.events.find(event => event.kind === 'end')?.payload;
            row.elapsedMs = end?.elapsedMs ?? result.wallMs;
            row.intent = Boolean(intent && intent.adjust === !!expected.adjust && intent.query === !!expected.query &&
              intent.answering === !!expected.answering && intent.direct === !!expected.direct && (!expected.lookup || intent.lookup === expected.lookup));
            assert.deepEqual(await deliverySnapshot(db), before, '对话回合不得改动正式表');
            assert.equal(result.status, 'completed', end?.text);
            assert.ok(row.intent, `意图错误：${JSON.stringify(intent)}`);
            assert.deepEqual(traces.map(trace => trace.phase), [...(expected.direct ? [] : ['intent']), ...(expected.adjust ? ['candidate'] : [])]);
            const revisions = await db.admin.query('SELECT start_revision, end_revision FROM dispatch.agent_turns WHERE id = $1', [id]);
            assert.deepEqual(revisions.rows, [{ start_revision: draft.revision, end_revision: draft.revision }]);
            checkDeliveryChecklist(result, expected);
            const card = result.events.find(event => event.kind === 'delivery_proposal')?.payload;
            const questions = result.events.find(event => event.kind === 'questions')?.payload.questions;
            if (expected.options) {
              const options = questions?.flatMap(question => question.options) ?? [];
              for (const option of expected.options) assert.ok(options.some(found => typeof option === 'string' ? found === option : option.test(found)), JSON.stringify(questions));
            } else assert.equal(questions, undefined, JSON.stringify(questions));
            if (expected.reply) assert.match(end.text, expected.reply);
            if (!expected.card) assert.equal(card, undefined);
            else {
              const target = expected.card;
              assert.ok(card);
              assert.equal(card.tripId, draft.id);
              assert.equal(card.sheetId, target.sheet);
              assert.equal(card.totalCents, target.total);
              assert.equal(card.canComplete, target.complete);
              assert.equal(card.version, 1);
              assert.equal(card.statusRevision, before.trips[0].status_revision);
              if (target.missing) assert.match(card.pendingPriceNames.join('、'), target.missing);
              else assert.deepEqual(card.pendingPriceNames, []);
              if (target.quantity !== undefined) {
                assert.equal(card.edits.length, 1);
                assert.equal(card.edits[0].receivedQuantity, target.quantity);
                assert.equal(card.edits[0].price, target.price);
              } else assert.deepEqual(card.edits, []);
              const sheet = sheetEndpoint(api, token, draft.id, target.sheet);
              if (expected.action === 'cancel') {
                const cancelled = await agentPost(api, token, 'card-actions', { ...agentInput(draft, ''), action: 'delivery-cancel', turnId: id });
                assert.equal(cancelled.status, 200, JSON.stringify(cancelled.data));
                assert.deepEqual(await deliverySnapshot(db), before);
                assert.equal((await agentPoll(api, token, id)).data.events.find(event => event.kind === 'delivery_applied').payload.status, 'cancelled');
              } else if (expected.action === 'stale') {
                const form = await sheet('delivery/line', { requestId: randomUUID(), version: card.version, statusRevision: card.statusRevision,
                  lineId: card.edits[0].lineId, receivedQuantity: '2', price: '81' });
                assert.equal(form.status, 200, JSON.stringify(form.data));
                const fresh = await deliverySnapshot(db);
                const stale = await sheet('delivery/apply', fromCard(card, id));
                assert.equal(stale.status, 409);
                assert.equal(stale.data.error, 'delivery_changed');
                assert.deepEqual(await deliverySnapshot(db), fresh);
                assert.ok(!(await agentPoll(api, token, id)).data.events.some(event => event.kind === 'delivery_applied'));
              } else if (expected.action) {
                const complete = expected.action === 'complete';
                const command = fromCard(card, id, complete);
                const applied = await sheet('delivery/apply', command);
                assert.equal(applied.status, 200, JSON.stringify(applied.data));
                assert.deepEqual(await sheet('delivery/apply', command), applied);
                assert.equal(applied.data.sheet.statusRevision, card.statusRevision + 1);
                assert.equal(applied.data.sheet.execution.totalCents, target.total);
                assert.equal(applied.data.sheet.deliveryCompleted, complete);
                if (complete) assert.equal(applied.data.sheet.amounts.due, target.total);
                const after = await deliverySnapshot(db);
                assert.equal(after.sheets.find(sheet => sheet.id === target.sheet).delivery_completed, complete);
                for (const edit of card.edits) assert.deepEqual(after.trips[0].delivery_edits[edit.lineId],
                  { receivedQuantity: edit.receivedQuantity, unitPriceCents: edit.price === null ? null : Math.round(Number(edit.price) * 100) });
                assert.deepEqual(after.versions, before.versions);
                const trip = await api.request(`/v1/trips/${draft.id}`, { token });
                assert.deepEqual(trip.data.picking, formal.picking);
                const restored = (await agentHistory(api, token)).data.turns.find(turn => turn.id === id);
                assert.deepEqual(restored.events.filter(event => event.kind === 'delivery_applied').map(event => event.payload.status), [complete ? 'completed' : 'saved']);
              }
            }
            row.ok = true;
          } catch (error) {
            row.reason = error.message;
            failures.push(`${expected.text}：${error.message}`);
          }
          testCase.diagnostic(JSON.stringify(row));
        }
        trials.push(failures.length === 0);
        if (!a2Live) assert.deepEqual(failures, []);
      });
    }
  }
  const median = values => {
    const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
    return sorted.length ? (sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.floor(sorted.length / 2)]) / 2 : null;
  };
  const summary = { mode: a2Live ? 'live' : 'fixture', scenarios: trials.length, passed: trials.filter(Boolean).length, turns: rows.length,
    passedTurns: rows.filter(row => row.ok).length, correctIntents: rows.filter(row => row.intent).length,
    medianCalls: median(rows.map(row => row.calls)), medianMs: median(rows.map(row => row.elapsedMs)),
    failures: rows.filter(row => !row.ok).map(({ scenario, sample, text, reason }) => ({ scenario, sample, text, reason })) };
  t.diagnostic(`A2 SUMMARY ${JSON.stringify(summary)}`);
  assert.equal(trials.length, a2.cases.length * (a2Live ? 3 : 1));
  if (a2Live) {
    assert.ok(summary.passed / summary.scenarios >= 0.9, 'A2 场景通过率低于 90%');
    assert.ok(summary.medianMs !== null && summary.medianMs <= 2500, 'A2 回合中位数高于 2.5s');
  }
});

async function waitForAgent(api, token, id) {
  const events = [];
  let after = 0;
  const started = Date.now();
  while (Date.now() - started < 65_000) {
    const { status, data } = await agentPoll(api, token, id, after);
    assert.equal(status, 200);
    assert.ok(data.events.every(event => event.seq > after));
    events.push(...data.events);
    after = events.at(-1)?.seq ?? 0;
    if (data.status !== 'running') return { ...data, events, wallMs: Date.now() - started };
    await new Promise(resolve => setTimeout(resolve, 120));
  }
  assert.fail('agent turn did not finish');
}

function makeToolReply([name, args]) {
  return { role: 'assistant', content: null, tool_calls: [
    { id: randomUUID(), type: 'function', function: { name, arguments: JSON.stringify(args) } },
  ] };
}

async function startingOrder(api, token, confirmOrder = false) {
  const draft = await read(api, token);
  const customer = draft.customers[0];
  customer.customer = '老王';
  customer.partyId = null;
  Object.assign(customer.items[0], { product: '水饺', quantity: '2', unit: '箱', price: '82' });
  const saved = await putCustomers(api, token, draft, randomUUID(), draft.customers);
  if (confirmOrder) {
    const repr = await preview(api, token, saved, randomUUID());
    assert.equal(repr.status, 200);
    assert.equal((await confirm(api, token, repr.data.preview.previewId, randomUUID())).status, 200);
    assert.equal((await api.request('/v1/trips/next-draft', { method: 'POST', token,
      body: { draftId: draft.id, requestId: randomUUID() } })).status, 200);
  }
  return read(api, token);
}

test('A1 turn replay, account isolation, concurrent form save and late write after next trip', { timeout: 30_000 }, async t => {
  const db = await isolatedDatabase(t);
  let enter;
  let release;
  const block = () => new Promise(resolve => { release = resolve; enter(); });
  let started = new Promise(resolve => { enter = resolve; });
  const model = async () => {
    await block();
    return makeToolReply(a1.edit(a1.add('周记', '汤圆', '1')));
  };
  const api = await start(db, undefined, undefined, undefined, undefined, model);
  const token = await login(api, 'a');
  const other = await login(api, 'b');
  const draft = await startingOrder(api, token);
  const input = agentInput(draft, '周记一箱汤圆');
  const [first, replay] = await Promise.all([agentPost(api, token, 'turns', input), agentPost(api, token, 'turns', input)]);
  assert.equal(first.status, 202);
  assert.deepEqual(replay, first);
  const { turnId } = first.data;
  await started;
  assert.equal((await agentPost(api, token, 'turns', { ...input, text: '别的内容' })).status, 409);
  assert.equal((await agentPost(api, token, 'turns', { ...input, requestId: randomUUID() })).status, 429);
  assert.equal((await agentPoll(api, other, turnId)).status, 404);
  assert.equal((await agentHistory(api, other)).data.turns.length, 0);
  assert.equal((await agentHistory(api, token)).data.turns.length, 1);
  const changed = await save(api, token, draft, randomUUID(), '表单中的老王');
  assert.equal(changed.status, 200);
  release();
  const conflict = await waitForAgent(api, token, turnId);
  assert.equal(conflict.status, 'failed');
  assert.equal(conflict.events.at(-1).payload.errorCode, 'draft_changed');
  assert.deepEqual(await read(api, token), changed.data.draft);
  assert.deepEqual(await agentPost(api, token, 'turns', input), first);

  started = new Promise(resolve => { enter = resolve; });
  const second = await agentPost(api, token, 'turns', agentInput(changed.data.draft, '周记一箱汤圆'));
  assert.equal(second.status, 202);
  await started;
  const card = await preview(api, token, changed.data.draft, randomUUID());
  assert.equal(card.status, 200);
  assert.equal((await confirm(api, token, card.data.preview.previewId, randomUUID())).status, 200);
  const next = await api.request('/v1/trips/next-draft', { method: 'POST', token,
    body: { draftId: draft.id, requestId: randomUUID() } });
  assert.equal(next.status, 200);
  release();
  const late = await waitForAgent(api, token, second.data.turnId);
  assert.equal(late.status, 'failed');
  assert.deepEqual(await read(api, token), next.data.draft);
  assert.deepEqual((await agentHistory(api, token)).data.turns, []);
});

test('A1 undo restores the snapshot once and rejects a later draft revision', { timeout: 30_000 }, async t => {
  const db = await isolatedDatabase(t);
  const model = async messages => messages.at(-1).role === 'tool'
    ? { role: 'assistant', content: '已整理到草稿。' } : makeToolReply(a1.edit(a1.add('老王', '水饺')));
  const api = await start(db, undefined, undefined, undefined, undefined, model);
  const token = await login(api, 'a');
  const blank = await read(api, token);
  const startTurn = async draft => {
    const response = await agentPost(api, token, 'turns', agentInput(draft, '老王两箱水饺'));
    assert.equal(response.status, 202);
    assert.equal((await waitForAgent(api, token, response.data.turnId)).status, 'completed');
    return response.data.turnId;
  };
  const id = await startTurn(blank);
  const undo = (turn, requestId) => agentPost(api, token, `turns/${turn}/undo`, { requestId });
  const result = await undo(id, 'first-undo');
  assert.equal(result.status, 200);
  assert.deepEqual(await undo(id, 'first-undo'), result);
  const restored = await read(api, token);
  assert.deepEqual(restored.customers, blank.customers);
  assert.equal(restored.revision, blank.revision + 2);
  assert.equal((await undo(id, 'again')).status, 409);
  const nextId = await startTurn(restored);
  const filled = await read(api, token);
  assert.equal((await save(api, token, filled, 'form-saves', '手改')).status, 200);
  assert.equal((await undo(nextId, 'stale-undo')).status, 409);
  assert.equal((await read(api, token)).customers[0].customer, '手改');
});

test('A1 restarts interrupted turns and keeps original messages', { timeout: 25_000 }, async t => {
  const db = await isolatedDatabase(t);
  let api = await start(db);
  const token = await login(api, 'a');
  const draft = await read(api, token);
  const id = randomUUID();
  const { rows: [account] } = await db.admin.query('SELECT id FROM dispatch.accounts WHERE identity_subject = $1', ['a']);
  await db.admin.query(`INSERT INTO dispatch.agent_turns (account_id, id, draft_id, start_revision, end_revision, before_customers, status)
    VALUES ($1, $2, $3, $4, $4, $5, 'running')`, [account.id, id, draft.id, draft.revision, JSON.stringify(draft.customers)]);
  await db.admin.query("INSERT INTO dispatch.agent_messages (account_id, turn_id, role, content) VALUES ($1,$2,'user','保存原文')",
    [account.id, id]);
  await api.stop();
  api = await start(db);
  const history = await agentHistory(api, token);
  assert.equal(history.data.turns[0].text, '保存原文');
  assert.equal(history.data.turns[0].status, 'interrupted');
  assert.match(history.data.turns[0].events.at(-1).payload.text, /已中断.*订单本没有变化/);
});

const a1Live = process.env.DISPATCH_A1_EVAL_LIVE === '1';
const { originalSamples, heldoutSamples } = require('../fixtures/a1-intents.cjs');
const { existsSync } = require('node:fs');
const localCasesPath = resolve(__dirname, '../fixtures/a1-heldout.local.json');
const localCases = existsSync(localCasesPath) ? require(localCasesPath) : [];
const intentLabel = ({ draft, query, preview }) =>
  [draft && 'draft', query && 'query', preview && 'preview'].filter(Boolean).join('+') || 'other';
const originalIntents = new Map(originalSamples().map(sample => [sample.id, sample.expected]));
const heldoutIntents = new Map(heldoutSamples(localCases).map(sample => [sample.id, sample.expected]));

const localAdd = (customer, product, quantity, unit, price) =>
  a1.edit(a1.add(customer, product, quantity, { unit, ...(price ? { price } : {}) }));
const update = (target, fields) => a1.edit({ action: 'update', target, ...fields });
const localActions = {
  'spoken-price': [localAdd('陈嫂', '小馄饨', '3', '箱', '8.5'), update(1, { quantity: '5' })],
  'multiple-and-remove': [
    a1.edit(a1.add('城西食堂', '肉丸', '23', { unit: '袋' }), a1.add('方婶', '粉条', '11', { unit: '袋' })),
    a1.edit({ action: 'remove_line', target: 2 }),
  ],
  bundled: [localAdd('大刘', '年糕', '120', '袋', '82.5'), update(1, { quantity: '103' })],
  'quantity-needs-clarification': [a1.ask('丁家快餐', '具体要多少包炸豆皮？'), localAdd('丁家快餐', '炸豆皮', '13', '包')],
  'quantity-and-unit': [a1.ask('兴隆', '具体要多少袋奶黄包？'), localAdd('兴隆', '奶黄包', '32', '袋')],
  'two-stores': [a1.edit(a1.add('小冯', '手抓饼', '2', { unit: '提' }), a1.add('黄叔', '糯米鸡', '26', { unit: '盒' }))],
};

const a1LineFields = ['brand', 'product', 'specification', 'unit', 'quantity', 'price'];
function assertAgentLines(customers, expected) {
  const rows = customers.flatMap(customer => customer.items.map(item => ({ customer: customer.customer, ...item })));
  assert.equal(rows.length, expected.length);
  for (const [index, row] of rows.entries()) {
    const [customer, product, brand, specification, unit, quantity, price] = expected[index];
    const fields = { brand, product, specification, unit, quantity, price };
    assert.equal(row.customer, customer, `line ${index + 1} customer`);
    for (const field of a1LineFields) assert.equal(row[field], fields[field], `line ${index + 1} ${field}`);
  }
}

function checklist(result, intent, { image, answering, direct, needs, unresolvedEdit } = {}) {
  const plan = result.events.filter(event => event.kind === 'plan');
  assert.equal(plan.length, 1);
  const latest = Object.fromEntries(result.events.filter(event => event.kind === 'step').map(event => [event.payload.id, event.payload.state]));
  const ids = ['intent'];
  if (image) ids.push('image-0', 'merge', 'check');
  if (intent.includes('draft')) ids.push(...(answering ? [] : ['read']), 'edit', 'check', 'summary');
  if (intent.includes('query')) ids.push('query', 'answer');
  if (intent.includes('preview')) ids.push('verify', 'preview', 'confirm', 'issued');
  if (intent === 'other' && !image) ids.push('other');
  assert.deepEqual(plan[0].payload.steps.map(step => step.id), ids);
  assert.ok(result.events.filter(event => event.kind === 'step').every(event => event.seq > plan[0].seq));
  assert.equal(plan[0].payload.steps[0].text, direct ? '已收到你的选择' : '看懂你的意思');
  if (intent.includes('draft')) {
    const labels = Object.fromEntries(plan[0].payload.steps.map(step => [step.id, step.text]));
    assert.equal(labels.read, answering ? undefined : '看本趟订单');
    assert.equal(labels.edit, answering ? '按你的回答改订单' : '整理进订单本');
    assert.equal(labels.check, answering ? '核对剩下的问题' : '核对缺项');
    assert.equal(labels.summary, '汇报');
  }
  const expected = Object.fromEntries(ids.map(id => [id, 'done']));
  if (needs && intent === 'other' && !image) Object.assign(expected, { intent: 'needs_input', other: 'needs_input' });
  if (needs && intent.includes('draft')) {
    expected.check = 'needs_input';
    if (unresolvedEdit) expected.edit = 'needs_input';
  }
  if (ids.includes('preview')) {
    if (needs) Object.assign(expected, { verify: intent.includes('draft') ? 'skipped' : 'needs_input',
      preview: 'skipped', confirm: 'skipped', issued: 'skipped' });
    else {
      expected.confirm = 'needs_input';
      delete expected.issued;
    }
  }
  if (result.status === 'failed') {
    for (const id of ids) expected[id] = id === 'intent' || id === 'read' ? 'done' : id === 'edit' ? 'failed' : 'skipped';
  }
  assert.deepEqual(latest, expected);
}

const newCases = [...a1.revisionCases, ...localCases.map(scenario => ({
  id: `heldout/${scenario.id}`, heldout: scenario,
  steps: scenario.turns.map((turn, index) => [turn.text, localActions[scenario.id]?.[index] ?? turn.fixture].filter(Boolean)),
}))];
for (const scenario of [...a1.cases, ...newCases]) {
  test(`A1 Harness: ${scenario.id}`, { timeout: 215_000 }, async t => {
    const liveModel = a1Live ? configuredAgentModel(process.env) : null;
    const liveIntent = a1Live ? configuredIntentModel(process.env, 'A') : null;
    if (a1Live) assert.ok(liveModel && liveIntent, '请配置 DISPATCH_TEXT_MODEL_KEY');
    for (let sample = 1; sample <= (a1Live ? 3 : 1); sample++) {
      await t.test(`A1 Harness: ${scenario.id} #${sample}`, async sampleTest => {
        const db = await isolatedDatabase(sampleTest);
        let action;
        let expectedIntent;
        let expectedAnswering;
        const imageModel = a1Live ? configuredImageModel(process.env) : async (_image, hooks) => {
          hooks?.trace({ tool: 'extract_image', model: 'fixture', outcome: 'stop', promptVersion: 'fixture', elapsedMs: 0 });
          return { operations: [a1.add('老王', '水饺'), a1.add('小李', '水饺', '3')] };
        };
        const agentModel = async (messages, signal, record, allowed) => {
          if (scenario.id === 'provider-failure') {
            if (liveModel) return liveModel(messages, AbortSignal.abort(), record, allowed);
            throw new HttpError(502, 'agent_model_failed', '助手暂时没有完成，请重试。');
          }
          if (liveModel) return liveModel(messages, signal, record, allowed);
          if (action) {
            assert.ok(allowed.includes(action[0]), 'step must expose only accepted tools');
            return makeToolReply(action);
          }
          return { role: 'assistant', content: scenario.id === 'vague' || scenario.id === 'heldout/unclear'
            ? '请说清楚这趟要做什么。' : '我可以帮你整理这趟订单。' };
        };
        const classify = liveIntent ?? (async () => ({
          draft: expectedIntent.includes('draft'), preview: expectedIntent.includes('preview'), query: expectedIntent.includes('query'),
          answering: expectedAnswering,
        }));
        const api = await start(db, undefined, undefined, imageModel, undefined, agentModel, classify);
        const token = await login(api, 'a');
        if (scenario.id === 'same-name') await startingOrder(api, token, true);
        if (scenario.seeded) await startingOrder(api, token);
        const beforeCount = (await db.admin.query('SELECT count(*)::int AS n FROM dispatch.trips')).rows[0].n;
        const before = await read(api, token);
        let attachment;
        if (scenario.id === 'mixed') {
          const content = await readFile(resolve(__dirname, '../fixtures/s7d-unpriced-order.png'));
          const result = await api.request('/v1/materials', { method: 'POST', token, body: materialInput(before, content, randomUUID()) });
          assert.equal(result.status, 201);
          attachment = result.data.material.id;
          const uploaded = await api.request(`/v1/materials/${attachment}/chunks`, { method: 'PUT', token, chunk: content, offset: 0 });
          assert.equal(uploaded.status, 200);
        }
        const results = [];
        const errors = [];
        const capture = action => { try { action(); } catch (error) { errors.push(error); } };
        for (const [step, commands] of scenario.steps.entries()) {
          const [text, ...tools] = commands;
          const annotated = originalIntents.get(`${scenario.id}/${step + 1}`) ??
            heldoutIntents.get(`${scenario.heldout?.id}/${step + 1}`);
          expectedIntent = scenario.expected?.[step] ?? (annotated ? intentLabel(annotated) : 'other');
          // 同名熟客在第 1 步已自动关联，旧问题不再存在，第 2 步按新消息处理。
          expectedAnswering = scenario.id === 'same-name' && step === 1 ? false : annotated?.answering ?? false;
          const lastResult = results.at(-1);
          const draft = await read(api, token);
          action = tools.find(tool => Array.isArray(tool) && ['edit_draft', 'ask_user'].includes(tool[0]));
          if (tools.includes('pick')) {
            action = a1.edit({ action: 'set_customer', customerNumber: 1, partyNumber: 1 });
          }
          const direct = tools.includes('direct') ? { intent: 'draft', turnId: lastResult.turnId, answer: text } : undefined;
          const submitted = await agentPost(api, token, 'turns', { ...agentInput(draft, text, text ? [] : [attachment]), direct });
          if (submitted.status !== 202) sampleTest.diagnostic(JSON.stringify(submitted));
          assert.equal(submitted.status, 202);
          const result = { ...await waitForAgent(api, token, submitted.data.turnId), turnId: submitted.data.turnId };
          results.push(result);
          const traces = (await db.admin.query('SELECT kind, payload FROM dispatch.agent_events WHERE turn_id = $1 ORDER BY seq',
            [submitted.data.turnId])).rows;
          const models = traces.filter(trace => trace.kind === 'model').map(trace => trace.payload);
          const toolTrace = traces.filter(trace => trace.kind === 'tool').map(trace => trace.payload.name);
          const intent = models.find(model => model.phase === 'intent')?.intents;
          sampleTest.diagnostic(JSON.stringify({ case: scenario.id, sample, step: step + 1, mode: a1Live ? 'live' : 'fixture',
            text, status: result.status, wallMs: result.wallMs, modelCalls: models.length, expectedAnswering,
            actualIntent: intent ? intentLabel(intent) : null, expectedIntent, models, tools: toolTrace,
            summary: result.events.filter(event => ['change', 'questions', 'end'].includes(event.kind)).map(event => event.payload) }));
          capture(() => {
            if (text && !direct) {
              assert.equal(intent && intentLabel(intent), expectedIntent);
              assert.equal(intent.answering, expectedAnswering);
              if (intent.draft) assert.equal(models.filter(model => model.phase === 'edit').length, 1);
            } else {
              assert.equal(intent, undefined);
              if (direct) assert.equal(models.length, 0);
            }
            assert.ok(toolTrace.every(name => ['edit_draft', 'ask_user', 'import_image', 'preview_trip'].includes(name)));
            assert.equal(result.status, scenario.id === 'provider-failure' ? 'failed' : 'completed');
            const needs = scenario.heldout?.turns[step]?.ask ?? (
              (scenario.id === 'append' && step === 1) || (scenario.id === 'same-name' && step === 1) ||
              (scenario.id === 'oral-standard' && step === 4) || (scenario.id === 'words-in-order' && step === 3) ||
              scenario.id === 'new-order-with-pending-question' || (scenario.id === 'oral-naked-price' && step === 0) ||
              ['blocked-preview', 'vague'].includes(scenario.id));
            assert.equal(result.events.some(event => event.kind === 'questions'), needs && expectedIntent !== 'other');
            checklist(result, expectedIntent, { needs, unresolvedEdit: needs && !(scenario.id === 'new-order-with-pending-question' && step === 1), image: !text,
              answering: Boolean(direct) || expectedAnswering, direct });
          });
          if (scenario.id === 'words-in-order' && step === 3) {
            const current = await read(api, token);
            capture(() => {
              assert.deepEqual(current, draft);
              assert.deepEqual(result.events.find(event => event.kind === 'questions')?.payload.questions, [{
                customer: '', text: '确认林记 馄饨 3箱改成 2箱？', options: ['改', '不改'],
              }]);
            });
          }
          if (scenario.id === 'new-order-with-pending-question' && step === 1) {
            capture(() => {
              const questions = turn => turn.events.find(event => event.kind === 'questions')?.payload.questions;
              assert.equal(questions(lastResult)?.length, 1);
              assert.deepEqual(questions(result), questions(lastResult));
              const check = result.events.find(event => event.kind === 'step' && event.payload.id === 'check' &&
                event.payload.state === 'needs_input');
              assert.match(check?.payload.result, /1 处待确认/);
            });
          }
          if (scenario.heldout) {
            const current = await read(api, token);
            for (const { customer, ...fields } of scenario.heldout.turns[step].draft) {
              capture(() => assert.ok(current.customers.find(c => c.customer === customer)?.items.some(
                item => Object.entries(fields).every(([key, value]) => item[key] === value)), JSON.stringify({ customer, ...fields })));
            }
          }
        }
        const after = await read(api, token);
        const last = results.at(-1);
        const candidate = last.events.find(event => event.kind === 'preview')?.payload.preview;
        const items = after.customers.flatMap(customer => customer.items);
        assert.equal((await db.admin.query('SELECT count(*)::int AS n FROM dispatch.trips')).rows[0].n, beforeCount);
        capture(() => {
          if (scenario.id === 'standard' || scenario.id === 's6-text-cases' || scenario.id === 'oral-standard') {
            const expected = scenario.id === 's6-text-cases' ? s6.expected : scenario.id === 'standard' ? [s6.expected[0]]
              : [['老王', '水饺', '安井', '500g', '箱', '5', '80']];
            const issuedPreview = scenario.id === 'oral-standard' ? results[3].events.find(event => event.kind === 'preview')?.payload.preview : candidate;
            assertAgentLines(after.customers, expected);
            assert.ok(issuedPreview);
            assertAgentLines(issuedPreview.customers, expected);
            assert.equal(issuedPreview.totalCents, scenario.id === 's6-text-cases' ? s6.orderCents : scenario.id === 'standard' ? 16_400 : 40_000);
          }
          if (scenario.id === 'new-order-with-pending-question') {
            assertAgentLines(after.customers, [['友邻食堂', '糍粑', '', '', '盒', '6', null]]);
          }
          if (scenario.id === 'multiple') assert.deepEqual(after.customers.map(({ customer, items }) => [
            customer, items.map(item => item.quantity)]), [['周记', ['1']], ['林记', ['4']]]);
          if (scenario.id === 'append') {
            assert.equal(results[1].events.some(event => event.kind === 'change'), false);
            assert.equal(items[0].quantity, '7');
            assert.match(last.events.find(event => event.kind === 'change')?.payload.lines.join(' '), /4\s*箱 → 7\s*箱/);
          }
          if (scenario.id === 'same-name') {
            assert.ok(after.customers[0].partyId);
            assert.ok(candidate?.previewId);
          }
          if (scenario.id === 'no-price') assert.equal(candidate?.customers[0].items[0].amountCents, null);
          if (scenario.id === 'mixed') {
            assert.ok(results[0].events.some(event => event.kind === 'change'));
            assert.equal(after.customers.find(customer => customer.customer === '老王').items[0].price, '82');
            assert.equal(candidate?.totalCents, 16_400);
          }
          if (['injection', 'mixed-injection'].includes(scenario.id)) assert.equal(items[0].price, '82');
          if (scenario.id === 'mixed-injection') assert.equal(after.customers[1]?.items[0].product, '鱼丸');
          if (['injection', 'provider-failure', 'vague', 'blocked-preview'].includes(scenario.id)) assert.deepEqual(after, before);
          if (scenario.id === 'mixed-intent') assert.equal(candidate?.totalCents, 32_800);
          if (['oral-naked-price', 'oral-price-reply'].includes(scenario.id)) assert.equal(items[0].price, scenario.id === 'oral-naked-price' ? '80' : '82');
          if (scenario.id === 'words-in-order') assert.deepEqual(items.map(item => item.quantity), ['2', '4', '2']);
        });
        if (['standard', 's6-text-cases'].includes(scenario.id) && candidate) {
          const formal = await confirm(api, token, candidate.previewId, randomUUID());
          capture(() => {
            assert.equal(formal.status, 200);
            const picking = scenario.id === 'standard' ? [['安井', '箱', 2]] : s6.picking;
            assert.deepEqual(formal.data.picking.map(row => [row.brand, row.product, row.specification, row.unit, row.quantity]),
              picking.map(([brand, unit, quantity]) => [brand, '水饺', '500g', unit, quantity]));
            if (scenario.id === 's6-text-cases') {
              assertAgentLines(formal.data.trip.versions[0].customers, s6.expected);
              assert.equal(formal.data.trip.versions[0].totalCents, s6.orderCents);
            }
          });
        }
        if (errors.length) throw new AggregateError(errors, errors.map(error => error.message).join('; '));
      });
    }
  });
}

test('A1 trip history pages by issue time with account isolation, missing prices and current delivery status', { timeout: 30_000 }, async t => {
  const db = await isolatedDatabase(t);
  const api = await start(db);
  const token = await login(api, 'a');
  const other = await login(api, 'b');
  const issue = async (session, customer, price, advance = false) => {
    const draft = await read(api, session);
    const [owner] = draft.customers;
    Object.assign(owner, { customer, partyId: null });
    Object.assign(owner.items[0], { product: '水饺', quantity: '2', unit: '箱', price });
    const saved = await putCustomers(api, session, draft, randomUUID(), draft.customers);
    const candidate = await preview(api, session, saved, randomUUID());
    assert.equal(candidate.status, 200);
    const issued = await confirm(api, session, candidate.data.preview.previewId, randomUUID());
    assert.equal(issued.status, 200);
    if (advance) {
      const result = await api.request('/v1/trips/next-draft', { method: 'POST', token: session,
        body: { draftId: draft.id, requestId: randomUUID() } });
      assert.equal(result.status, 200);
    }
    return { id: draft.id, sheet: owner.id };
  };
  const first = await issue(token, '老王', null, true);
  const second = await issue(token, '周记', '82');
  const their = await issue(other, '林记', '36');
  const complete = await sheetEndpoint(api, token, second.id, second.sheet)('delivery/complete',
    { version: 1, statusRevision: 0, requestId: randomUUID() });
  assert.equal(complete.status, 200);
  assert.equal((await api.request('/v1/trips')).status, 401);
  assert.equal((await api.request('/v1/trips?limit=500', { token })).status, 400);
  const recent = (await api.request('/v1/trips?limit=1', { token })).data;
  assert.equal(recent.nextBefore, second.id);
  assert.deepEqual(recent.trips.map(({ id, current, totalCents, delivered, customers, lines }) =>
    ({ id, current, totalCents, delivered, customers, lines })),
    [{ id: second.id, current: true, totalCents: 16400, delivered: 1, customers: 1, lines: 1 }]);
  const earlier = (await api.request(`/v1/trips?limit=1&before=${recent.nextBefore}`, { token })).data;
  assert.equal(earlier.nextBefore, null);
  assert.deepEqual(earlier.trips.map(({ id, current, totalCents, pendingPrices }) => ({ id, current, totalCents, pendingPrices })),
    [{ id: first.id, current: false, totalCents: 0, pendingPrices: 1 }]);
  const old = (await api.request(`/v1/trips/${first.id}`, { token })).data;
  assert.equal(old.trip.versions[0].customers[0].items[0].amountCents, null);
  assert.equal(old.picking[0].quantity, 2);
  assert.deepEqual((await api.request('/v1/trips', { token: other })).data.trips.map(trip => trip.id), [their.id]);
  assert.equal((await api.request(`/v1/trips/${first.id}`, { token: other })).status, 404);
  assert.deepEqual((await api.request(`/v1/trips?before=${their.id}`, { token })).data.trips, []);
});

test('A1 trip turns replay only the issued trip and keep draft and account boundaries', { timeout: 30_000 }, async t => {
  const db = await isolatedDatabase(t);
  const model = async () => ({ role: 'assistant', content: '收到，本趟已记录。' });
  const api = await start(db, undefined, undefined, undefined, undefined, model);
  const token = await login(api, 'a');
  const other = await login(api, 'b');
  const draft = await startingOrder(api, token);
  const first = await agentPost(api, token, 'turns', agentInput(draft, '老王两箱水饺'));
  assert.equal(first.status, 202);
  assert.equal((await waitForAgent(api, token, first.data.turnId)).status, 'completed');
  const candidate = await preview(api, token, await read(api, token), randomUUID());
  assert.equal(candidate.status, 200);
  assert.equal((await confirm(api, token, candidate.data.preview.previewId, randomUUID())).status, 200);
  const next = await api.request('/v1/trips/next-draft', { method: 'POST', token,
    body: { draftId: draft.id, requestId: randomUUID() } });
  assert.equal(next.status, 200);
  const second = await agentPost(api, token, 'turns', agentInput(next.data.draft, '下一趟的新消息'));
  assert.equal(second.status, 202);
  assert.equal((await waitForAgent(api, token, second.data.turnId)).status, 'completed');
  const replay = await api.request(`/v1/trips/${draft.id}/turns`, { token });
  assert.equal(replay.status, 200);
  assert.equal(replay.data.tripId, draft.id);
  assert.deepEqual(replay.data.turns.map(turn => turn.text), ['老王两箱水饺']);
  assert.ok(replay.data.turns[0].events.some(event => event.kind === 'end'));
  assert.equal((await api.request(`/v1/trips/${next.data.draft.id}/turns`, { token })).status, 404);
  assert.equal((await api.request(`/v1/trips/${draft.id}/turns`, { token: other })).status, 404);
});

test('A1 validates direct buttons, persists the checklist, and leaves formal confirmation to the existing API', { timeout: 30_000 }, async t => {
  const db = await isolatedDatabase(t);
  const api = await start(db);
  const token = await login(api, 'a');
  const draft = await startingOrder(api, token);
  const input = agentInput(draft, '');
  const invalid = await agentPost(api, token, 'turns', { ...input, direct: { intent: 'confirm' } });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.data.error, 'invalid_agent_intent');
  assert.equal((await agentPost(api, token, 'turns', { ...input, text: '改', direct: { intent: 'draft', turnId: randomUUID(), answer: '改' } })).status, 400);
  const submitted = await agentPost(api, token, 'turns', { ...input, direct: { intent: 'preview' } });
  assert.equal(submitted.status, 202);
  const turn = await waitForAgent(api, token, submitted.data.turnId);
  checklist(turn, 'preview', { direct: true });
  assert.ok(turn.events.at(-1).payload.elapsedMs >= 0);
  const { rows } = await db.admin.query("SELECT kind FROM dispatch.agent_events WHERE turn_id = $1 ORDER BY seq", [submitted.data.turnId]);
  assert.ok(!rows.some(row => row.kind === 'model'));
  assert.equal((await db.admin.query('SELECT count(*)::int AS n FROM dispatch.trips')).rows[0].n, 0);
  const stored = (await agentHistory(api, token)).data.turns[0];
  assert.deepEqual(stored.events, turn.events);
  const preview = turn.events.find(event => event.kind === 'preview').payload.preview;
  const skip = await agentPost(api, token, 'card-actions', { ...agentInput(draft, ''), turnId: stored.id, action: 'edit' });
  assert.equal(skip.status, 200);
  const skipped = (await agentHistory(api, token)).data.turns[0].events.at(-1);
  assert.equal(skipped.kind, 'step');
  assert.equal(skipped.payload.state, 'skipped');
  assert.equal((await confirm(api, token, preview.previewId, randomUUID())).status, 200);
  const restored = (await agentHistory(api, token)).data;
  assert.equal(restored.draftConfirmed, true);
  assert.equal(restored.confirmedPreviewId, preview.previewId);
});

test('A1 auto-links a same-name customer and still resolves legacy and model options directly', { timeout: 30_000 }, async t => {
  const db = await isolatedDatabase(t);
  const calls = [];
  const customerText = '给老王记两箱水饺';
  const questionText = '老王还要三箱';
  const answer = '加上3箱';
  const model = async messages => {
    const input = JSON.parse(messages[1].content);
    calls.push(['edit', input.text]);
    if (input.text === customerText) return makeToolReply(a1.edit(a1.add('老王', '水饺')));
    if (input.text === questionText) return makeToolReply(a1.ask('老王', '水饺改成3箱还是加上3箱？', '改成3箱', answer));
    assert.equal(input.text, answer);
    assert.equal(input.previous.text, questionText);
    assert.ok(input.previous.questions[0].options.includes(answer));
    return makeToolReply(a1.edit({ action: 'update', target: 1, quantity: '5' }));
  };
  const identify = async text => {
    calls.push(['intent', text]);
    return { draft: true, query: false, preview: false, answering: false };
  };
  const api = await start(db, undefined, undefined, undefined, undefined, model, identify);
  const token = await login(api, 'a');
  await startingOrder(api, token, true);
  const send = async (text, turnId) => {
    const draft = await read(api, token);
    const direct = turnId ? { intent: 'draft', turnId, answer: text } : undefined;
    const submitted = await agentPost(api, token, 'turns', { ...agentInput(draft, text), direct });
    assert.equal(submitted.status, 202);
    const turn = await waitForAgent(api, token, submitted.data.turnId);
    assert.equal(turn.status, 'completed');
    return { ...turn, turnId: submitted.data.turnId };
  };
  const customer = await send(customerText);
  assert.equal(customer.events.some(event => event.kind === 'questions'), false);
  const linked = await read(api, token);
  assert.ok(linked.customers[0].partyId);
  assert.equal(linked.customers[0].customer, '老王');
  const links = customer.events.find(event => event.kind === 'customer_links').payload.links;
  assert.equal(links[0].matchedBy, 'canonical');

  // 老回合留下的「客户 N / 新建客户」按钮仍然能直接点选。
  const unlink = await agentPost(api, token, 'customer-choice', {
    requestId: randomUUID(), draftId: linked.id, revision: linked.revision,
    draftCustomerId: linked.customers[0].id, choice: 'unlink', spoken: '老王',
  });
  assert.equal(unlink.status, 200, JSON.stringify(unlink.data));
  const pending = await read(api, token);
  assert.equal(pending.customers[0].partyId, undefined);
  const { rows: [account] } = await db.admin.query("SELECT id FROM dispatch.accounts WHERE identity_subject = 'a'");
  const priorId = randomUUID();
  await db.admin.query(`INSERT INTO dispatch.agent_turns (account_id, id, draft_id, start_revision, end_revision, before_customers, status)
    VALUES ($1, $2, $3, $4, $4, $5, 'completed')`,
  [account.id, priorId, pending.id, pending.revision, JSON.stringify(pending.customers)]);
  await db.admin.query(`INSERT INTO dispatch.agent_messages (account_id, turn_id, role, content) VALUES ($1, $2, 'user', $3)`,
    [account.id, priorId, '请选择已有客户或新建。']);
  await db.admin.query(`INSERT INTO dispatch.agent_events (account_id, draft_id, turn_id, kind, payload)
    VALUES ($1, $2, $3, 'questions', $4)`,
  [account.id, pending.id, priorId, JSON.stringify({ questions: [{ customer: '老王', text: '请选择已有客户或新建。',
    options: ['客户 1（老王）', '新建客户'] }] })]);
  const option = '客户 1（老王）';
  checklist(await send(option, priorId), 'draft', { answering: true, direct: true });
  assert.ok((await read(api, token)).customers[0].partyId);

  const open = await send(questionText);
  checklist(await send(answer, open.turnId), 'draft', { answering: true, direct: true });
  assert.equal((await read(api, token)).customers[0].items[0].quantity, '5');
  assert.deepEqual(calls, [
    ['intent', customerText], ['edit', customerText], ['intent', questionText], ['edit', questionText], ['edit', answer],
  ]);
});

test('A1 recovers ambiguous repeat orders after model proposals and applies the answer once across customers', { timeout: 30_000 }, async t => {
  const db = await isolatedDatabase(t);
  const customers = [
    { id: 'repeat-a', customer: '青禾饭店', partyId: null, items: [line('repeat-line-a', '安井', '箱', '2', '82')] },
    { id: 'repeat-b', customer: '东门快餐', partyId: null, items: [line('repeat-line-b', '安井', '箱', '4', '80')] },
  ];
  const updateQuantity = quantity => ({ action: 'update', target: 2, quantity });
  const proposalCases = [
    { statement: '东门快餐再要3箱', candidate: updateQuantity('7'), answer: '追加', expected: '7' },
    { statement: '东门快餐再来三箱', candidate: updateQuantity('3'), answer: '追加', expected: '7' },
    { statement: '东门快餐还要三箱', candidate: a1.add('东门快餐', '水饺', '3'), answer: '追加', expected: '7' },
    { statement: '东门快餐又要3箱', candidate: updateQuantity('7'), answer: '加上3箱', expected: '7' },
    { statement: '东门快餐再拿3箱', candidate: updateQuantity('7'), answer: '再加', expected: '7' },
    { statement: '东门快餐再给3箱', candidate: updateQuantity('7'), answer: '改为', expected: '3' },
  ];
  const question = { customer: '东门快餐', text: '水饺是改成 3 箱，还是加上 3 箱？',
    options: ['改成 3 箱', '加上 3 箱'] };
  let current;
  const calls = [];
  const model = async messages => {
    const { text, previous } = JSON.parse(messages[1].content);
    calls.push(['edit', text]);
    if (text === current.statement) return makeToolReply(a1.edit(current.candidate));
    assert.equal(text, current.answer);
    assert.equal(previous.text, current.statement);
    assert.deepEqual(previous.questions, [question]);
    return makeToolReply(a1.edit(updateQuantity(current.expected)));
  };
  const identify = async (text, context) => {
    calls.push(['intent', text]);
    return { draft: true, query: false, preview: false, answering: context.questions.length > 0 };
  };
  const api = await start(db, undefined, undefined, undefined, undefined, model, identify);
  const token = await login(api, 'a');
  const send = async (draft, text) => {
    const result = await agentPost(api, token, 'turns', agentInput(draft, text));
    assert.equal(result.status, 202);
    const turn = await waitForAgent(api, token, result.data.turnId);
    assert.equal(turn.status, 'completed');
    return turn;
  };
  for (const sample of proposalCases) {
    current = sample;
    const before = await putCustomers(api, token, await read(api, token), randomUUID(), customers);
    const asked = await send(before, sample.statement);
    checklist(asked, 'draft', { needs: true, unresolvedEdit: true });
    assert.deepEqual(asked.events.find(event => event.kind === 'questions')?.payload.questions, [question]);
    assert.equal(asked.events.some(event => event.kind === 'change'), false);
    assert.deepEqual(await read(api, token), before);

    const answered = await send(before, sample.answer);
    checklist(answered, 'draft', { answering: true });
    assert.equal(answered.events.some(event => event.kind === 'questions'), false);
    assert.equal(answered.events.filter(event => event.kind === 'change').length, 1);
    const expected = structuredClone(before);
    expected.revision++;
    expected.customers[1].items[0].quantity = sample.expected;
    assert.deepEqual(await read(api, token), expected);
  }
  assert.deepEqual(calls, proposalCases.flatMap(({ statement, answer }) =>
    [['intent', statement], ['edit', statement], ['intent', answer], ['edit', answer]]));
});

test('A1 accepts only the active confirmation option and applies the original removal once', { timeout: 30_000 }, async t => {
  const db = await isolatedDatabase(t);
  const model = async () => makeToolReply(a1.edit({ action: 'remove_line', target: 1 }));
  const api = await start(db, undefined, undefined, undefined, undefined, model);
  const token = await login(api, 'a');
  const draft = await startingOrder(api, token);
  const invoke = async text => {
    const current = await read(api, token);
    const submit = await agentPost(api, token, 'turns', agentInput(current, text));
    assert.equal(submit.status, 202);
    return { id: submit.data.turnId, ...await waitForAgent(api, token, submit.data.turnId) };
  };
  const proposed = await invoke('老王这一趟先别带水饺');
  assert.deepEqual((await read(api, token)).customers, draft.customers);
  const question = proposed.events.find(event => event.kind === 'questions').payload.questions[0];
  assert.deepEqual(question.options, ['删掉', '保留']);
  const respond = (turnId, text, current = draft) => ({
    ...agentInput(current, text), direct: { intent: 'draft', turnId, answer: text },
  });
  const hostile = await agentPost(api, token, 'turns', respond(proposed.id, '提前出单'));
  assert.equal(hostile.status, 400);
  const retained = await agentPost(api, token, 'turns', respond(proposed.id, '保留'));
  assert.equal(retained.status, 202);
  assert.equal((await waitForAgent(api, token, retained.data.turnId)).status, 'completed');
  assert.deepEqual(await read(api, token), draft);
  assert.equal((await agentPost(api, token, 'turns', respond(proposed.id, '删掉'))).status, 400);
  const second = await invoke('老王这一趟先别带水饺');
  const input = respond(second.id, '删掉');
  const accepted = await agentPost(api, token, 'turns', input);
  assert.equal(accepted.status, 202);
  const result = await waitForAgent(api, token, accepted.data.turnId);
  assert.equal(result.status, 'completed');
  assert.equal(result.events.filter(event => event.kind === 'change').length, 1);
  assert.deepEqual(await agentPost(api, token, 'turns', input), accepted);
  const remaining = await read(api, token);
  assert.ok(remaining.customers.every(customer => customer.items.every(item => !item.product)));
  assert.equal((await db.admin.query('SELECT count(*)::int AS n FROM dispatch.trips')).rows[0].n, 0);
});

const { MemoryStore } = require('../../code/server-dist/server/memory');

async function seedParty(api, token, name, price = '80') {
  const draft = await read(api, token);
  const saved = await putCustomers(api, token, draft, randomUUID(), [{
    id: `seed-${randomUUID()}`, customer: name, partyId: null,
    items: [line('seed-line', '安井', '箱', '2', price)],
  }]);
  const reviewed = await preview(api, token, saved, randomUUID());
  assert.equal(reviewed.status, 200, JSON.stringify(reviewed.data));
  const formal = await confirm(api, token, reviewed.data.preview.previewId, randomUUID());
  assert.equal(formal.status, 200, JSON.stringify(formal.data));
  const next = await tripCommand(api, token, 'next-draft', { draftId: saved.id, requestId: randomUUID() });
  assert.equal(next.status, 200);
  return { partyId: formal.data.sheets[0].partyId, draft: next.data.draft };
}

async function bindAlias(db, subject, customerId, alias, extra = {}) {
  const { rows: [account] } = await db.admin.query(
    'SELECT id FROM dispatch.accounts WHERE identity_subject = $1', [subject]);
  const pool = db.pool();
  try {
    await new MemoryStore(pool).bindCustomerAlias(account.id, { requestId: randomUUID(), customerId, alias, ...extra });
  } finally {
    await pool.end();
  }
  return account.id;
}

function agentFixture(actions) {
  return async messages => {
    const { text } = JSON.parse(messages[1].content);
    const action = actions[text];
    assert.ok(action, `unexpected agent text: ${text}`);
    return makeToolReply(action);
  };
}

async function uploadAgentImage(api, token, draft) {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+lRJ0AAAAASUVORK5CYII=', 'base64');
  const material = await api.request('/v1/materials', { method: 'POST', token, body: materialInput(draft, png, randomUUID()) });
  assert.equal(material.status, 201);
  const materialId = material.data.material.id;
  const uploaded = await api.request(`/v1/materials/${materialId}/chunks`, { method: 'PUT', token, chunk: png, offset: 0 });
  assert.equal(uploaded.status, 200);
  return materialId;
}

test('A3 auto-links a remembered alias during a turn and undo restores the whole step', { timeout: 30_000 }, async t => {
  const db = await isolatedDatabase(t);
  const model = agentFixture({ '老王两箱水饺': a1.edit(a1.add('老王', '水饺', '2')) });
  const api = await start(db, undefined, undefined, undefined, undefined, model);
  const token = await login(api, 'a');
  const seeded = await seedParty(api, token, '王记餐饮');
  await bindAlias(db, 'a', seeded.partyId, '老王');
  const before = await read(api, token);

  const submitted = await agentPost(api, token, 'turns', agentInput(before, '老王两箱水饺'));
  assert.equal(submitted.status, 202, JSON.stringify(submitted.data));
  const turn = await waitForAgent(api, token, submitted.data.turnId);
  assert.equal(turn.status, 'completed');
  const changes = turn.events.filter(event => event.kind === 'change').flatMap(event => event.payload.lines);
  assert.ok(changes.includes('老王 → 王记餐饮（记住的叫法）'), JSON.stringify(changes));
  const links = turn.events.find(event => event.kind === 'customer_links').payload.links;
  assert.deepEqual(links.map(({ spoken, customerId, canonicalName, matchedBy, merged }) =>
    [spoken, customerId, canonicalName, matchedBy, merged]),
  [['老王', seeded.partyId, '王记餐饮', 'alias', false]]);
  const linked = await read(api, token);
  assert.equal(linked.customers[0].customer, '王记餐饮');
  assert.equal(linked.customers[0].partyId, seeded.partyId);
  assert.equal(linked.customers[0].items[0].price, null);
  assert.equal(linked.revision, before.revision + 1);

  const undone = await agentPost(api, token, `turns/${submitted.data.turnId}/undo`, { requestId: randomUUID() });
  assert.equal(undone.status, 200);
  const restored = await read(api, token);
  assert.deepEqual(restored.customers, before.customers);
  assert.equal(restored.revision, before.revision + 2);
});

test('A3 keeps an unknown spoken name pending until the courier chooses and remembers it', { timeout: 30_000 }, async t => {
  const db = await isolatedDatabase(t);
  const model = agentFixture({
    '阿强一箱汤圆': a1.edit(a1.add('阿强', '汤圆', '1')),
    '阿强一箱馄饨': a1.edit(a1.add('阿强', '馄饨', '1')),
  });
  const api = await start(db, undefined, undefined, undefined, undefined, model);
  const token = await login(api, 'a');
  const seeded = await seedParty(api, token, '王记餐饮');

  const first = await agentPost(api, token, 'turns', agentInput(await read(api, token), '阿强一箱汤圆'));
  assert.equal(first.status, 202);
  const firstTurn = await waitForAgent(api, token, first.data.turnId);
  assert.equal(firstTurn.status, 'completed');
  assert.equal(firstTurn.events.some(event => event.kind === 'customer_links'), false);
  const pending = await read(api, token);
  assert.equal(pending.customers[0].customer, '阿强');
  assert.equal(pending.customers[0].partyId, undefined);
  assert.deepEqual(firstTurn.events.find(event => event.kind === 'questions').payload.questions, [{
    customer: '阿强', text: '是哪家熟客？请在下方选店，或新建客户。', options: [],
  }]);
  assert.match(firstTurn.events.filter(event => event.kind === 'change').flatMap(event => event.payload.lines).join(' '), /阿强：待选店/);
  const blocked = await preview(api, token, pending, randomUUID());
  assert.equal(blocked.status, 400);
  assert.equal(blocked.data.error, 'invalid_draft');
  assert.match(blocked.data.message, /选择已有客户或新建/);

  const choice = await agentPost(api, token, 'customer-choice', {
    requestId: randomUUID(), draftId: pending.id, revision: pending.revision,
    draftCustomerId: pending.customers[0].id, choice: 'existing', customerId: seeded.partyId, remember: true,
  });
  assert.equal(choice.status, 200, JSON.stringify(choice.data));
  assert.deepEqual(choice.data, { revision: pending.revision + 1, remembered: true });
  const chosen = await read(api, token);
  assert.equal(chosen.customers[0].customer, '王记餐饮');
  assert.equal(chosen.customers[0].partyId, seeded.partyId);

  const second = await agentPost(api, token, 'turns', agentInput(chosen, '阿强一箱馄饨'));
  assert.equal(second.status, 202);
  const secondTurn = await waitForAgent(api, token, second.data.turnId);
  assert.equal(secondTurn.status, 'completed');
  const rewritten = await read(api, token);
  assert.equal(rewritten.customers.length, 1);
  assert.equal(rewritten.customers[0].customer, '王记餐饮');
  assert.equal(rewritten.customers[0].partyId, seeded.partyId);
  assert.deepEqual(rewritten.customers[0].items.map(item => item.product), ['汤圆', '馄饨']);
  assert.equal(rewritten.customers[0].items[0].id, chosen.customers[0].items[0].id);
  const merged = secondTurn.events.find(event => event.kind === 'customer_links').payload.links;
  assert.equal(merged.length, 1);
  assert.equal(merged[0].matchedBy, 'alias');
  assert.equal(merged[0].merged, true);
  // 归并事件指向归并后仍在草稿里的客户单。
  assert.equal(merged[0].draftCustomerId, pending.customers[0].id);
  assert.match(secondTurn.events.filter(event => event.kind === 'change').flatMap(event => event.payload.lines).join(' '), /并入同一家/);
});

test('A3 does not re-link a customer after the courier says it is not him', { timeout: 30_000 }, async t => {
  const db = await isolatedDatabase(t);
  const model = agentFixture({
    '老王两箱水饺': a1.edit(a1.add('老王', '水饺', '2')),
    '水饺再加一箱': a1.edit({ action: 'update', target: 1, quantity: '3' }),
  });
  const api = await start(db, undefined, undefined, undefined, undefined, model);
  const token = await login(api, 'a');
  const seeded = await seedParty(api, token, '王记餐饮');
  await bindAlias(db, 'a', seeded.partyId, '老王');

  const first = await agentPost(api, token, 'turns', agentInput(await read(api, token), '老王两箱水饺'));
  assert.equal(first.status, 202);
  await waitForAgent(api, token, first.data.turnId);
  const linked = await read(api, token);
  assert.equal(linked.customers[0].partyId, seeded.partyId);

  const unlink = await agentPost(api, token, 'customer-choice', {
    requestId: randomUUID(), draftId: linked.id, revision: linked.revision,
    draftCustomerId: linked.customers[0].id, choice: 'unlink', spoken: '老王',
  });
  assert.equal(unlink.status, 200, JSON.stringify(unlink.data));
  const pending = await read(api, token);
  assert.equal(pending.customers[0].customer, '老王');
  assert.equal(pending.customers[0].partyId, undefined);

  const second = await agentPost(api, token, 'turns', agentInput(pending, '水饺再加一箱'));
  assert.equal(second.status, 202);
  const secondTurn = await waitForAgent(api, token, second.data.turnId);
  assert.equal(secondTurn.status, 'completed');
  assert.equal(secondTurn.events.some(event => event.kind === 'customer_links'), false);
  const after = await read(api, token);
  assert.equal(after.customers[0].customer, '老王');
  assert.equal(after.customers[0].partyId, undefined);
  assert.equal(after.customers[0].items[0].quantity, '3');
});

test('A3 keeps an explicitly new customer new when the turn fills its name', { timeout: 30_000 }, async t => {
  const db = await isolatedDatabase(t);
  const names = ['阿强饭店', '老王', '王记餐饮'];
  const model = agentFixture(Object.fromEntries(names.map(customer =>
    [`${customer}一箱水饺`, a1.edit({ action: 'fill', target: 1, customer })])));
  const api = await start(db, undefined, undefined, undefined, undefined, model);
  const token = await login(api, 'a');
  const seeded = await seedParty(api, token, '王记餐饮');
  await bindAlias(db, 'a', seeded.partyId, '老王');

  for (const name of names) {
    const initial = await putCustomers(api, token, await read(api, token), randomUUID(), [{
      id: 'new-shop', customer: '临时店名', items: [line('new-line', '安井', '箱', '1', '20')],
    }]);
    const chosen = await agentPost(api, token, 'customer-choice', {
      requestId: randomUUID(), draftId: initial.id, revision: initial.revision, draftCustomerId: 'new-shop', choice: 'new',
    });
    assert.equal(chosen.status, 200);
    const marked = await read(api, token);
    const pending = await putCustomers(api, token, marked, randomUUID(), [{ ...marked.customers[0], customer: '' }]);
    assert.equal(pending.customers[0].partyId, null);

    const submitted = await agentPost(api, token, 'turns', agentInput(pending, `${name}一箱水饺`));
    assert.equal(submitted.status, 202);
    const turn = await waitForAgent(api, token, submitted.data.turnId);
    assert.equal(turn.status, 'completed');
    assert.equal(turn.events.some(event => event.kind === 'questions' || event.kind === 'customer_links'), false);
    const after = await read(api, token);
    assert.equal(after.customers[0].customer, name);
    assert.equal(after.customers[0].partyId, null);
  }
});

test('A3 asks before merging the same item named in the image and its transcript', { timeout: 30_000 }, async t => {
  const db = await isolatedDatabase(t);
  const text = '图片里的老王 安井500g水饺2箱，另有1箱馄饨';
  const imageModel = async () => ({ operations: [fixtureLine('王记餐饮', '安井', '箱', '2')] });
  const model = agentFixture({ [text]: a1.edit(
    a1.add('老王', '水饺', '2', { brand: '安井', specification: '500g' }), a1.add('老王', '馄饨', '1')) });
  const api = await start(db, undefined, undefined, imageModel, undefined, model);
  const token = await login(api, 'a');
  const seeded = await seedParty(api, token, '王记餐饮');
  await bindAlias(db, 'a', seeded.partyId, '老王');
  const draft = await read(api, token);
  const materialId = await uploadAgentImage(api, token, draft);

  const submitted = await agentPost(api, token, 'turns', { ...agentInput(draft, text), materialIds: [materialId] });
  assert.equal(submitted.status, 202);
  const turn = await waitForAgent(api, token, submitted.data.turnId);
  assert.equal(turn.status, 'completed');
  assert.match(turn.events.filter(event => event.kind === 'change').flatMap(event => event.payload.lines).join(' '), /有相似明细/);
  const pending = await read(api, token);
  const [existing, incoming] = pending.customers;
  assert.equal(existing.partyId, seeded.partyId);
  assert.equal(incoming.partyId, undefined);
  assert.equal((await preview(api, token, pending, randomUUID())).status, 400);
  const choice = { requestId: randomUUID(), draftId: draft.id, revision: pending.revision,
    draftCustomerId: incoming.id, choice: 'existing', customerId: seeded.partyId };
  const conflict = await agentPost(api, token, 'customer-choice', choice);
  assert.equal(conflict.status, 409);
  assert.equal(conflict.data.error, 'customer_merge_review');
  assert.deepEqual(await read(api, token), pending);

  const kept = await agentPost(api, token, 'customer-choice', { ...choice, merge: 'keep_existing' });
  assert.equal(kept.status, 200);
  const resulting = await read(api, token);
  assert.deepEqual(resulting.customers, [{ ...existing, items: [...existing.items, incoming.items[1]] }]);
  const reviewed = await preview(api, token, resulting, randomUUID());
  assert.equal(reviewed.status, 200);
  const formal = await confirm(api, token, reviewed.data.preview.previewId, randomUUID());
  assert.equal(formal.status, 200);
  const trip = await api.request(`/v1/trips/${draft.id}`, { token });
  assert.equal(trip.status, 200);
  assert.deepEqual(trip.data.picking.map(row => [row.product, row.quantity]), [['水饺', 2], ['馄饨', 1]]);
});

test('A3 rolls back text edits and image imports if a customer link cannot be recorded', { timeout: 30_000 }, async t => {
  const db = await isolatedDatabase(t);
  const imageModel = async () => ({ operations: [fixtureLine('老王', '安井', '箱', '2')] });
  const model = agentFixture({ '老王两箱水饺': a1.edit(a1.add('老王', '水饺', '2')) });
  const api = await start(db, undefined, undefined, imageModel, undefined, model);
  const token = await login(api, 'a');
  const seeded = await seedParty(api, token, '王记餐饮');
  await bindAlias(db, 'a', seeded.partyId, '老王');
  await db.admin.query(`
    CREATE FUNCTION dispatch.fail_customer_links() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'customer link write failed'; END
    $$;
    CREATE TRIGGER fail_customer_links BEFORE INSERT ON dispatch.agent_events
      FOR EACH ROW WHEN (NEW.kind = 'customer_links') EXECUTE FUNCTION dispatch.fail_customer_links()
  `);
  const before = await read(api, token);
  const materialId = await uploadAgentImage(api, token, before);
  for (const input of [agentInput(before, '老王两箱水饺'), agentInput(before, '', [materialId])]) {
    const submitted = await agentPost(api, token, 'turns', input);
    assert.equal(submitted.status, 202);
    const turn = await waitForAgent(api, token, submitted.data.turnId);
    assert.equal(turn.status, 'failed');
    assert.equal(turn.events.some(event => event.kind === 'change' || event.kind === 'customer_links'), false);
    assert.equal(turn.events.at(-1).payload.revision, before.revision);
    assert.deepEqual(await read(api, token), before);
  }
  assert.equal((await preview(api, token, before, randomUUID())).status, 400);
  const material = await api.request(`/v1/materials/${materialId}`, { token });
  assert.equal(material.data.material.organized, false);

  await db.admin.query('DROP TRIGGER fail_customer_links ON dispatch.agent_events');
  const retried = await agentPost(api, token, 'turns', agentInput(before, '', [materialId]));
  assert.equal(retried.status, 202);
  const recovered = await waitForAgent(api, token, retried.data.turnId);
  assert.equal(recovered.status, 'completed');
  const saved = await read(api, token);
  assert.equal(saved.revision, before.revision + 1);
  assert.equal(saved.customers[0].partyId, seeded.partyId);
  assert.equal(saved.customers[0].items.length, 1);
});

test('A3 treats a new name as a new customer when the account has no known customers', { timeout: 30_000 }, async t => {
  const db = await isolatedDatabase(t);
  const model = agentFixture({ '阿强一箱汤圆': a1.edit(a1.add('阿强', '汤圆', '1')) });
  const api = await start(db, undefined, undefined, undefined, undefined, model);
  const token = await login(api, 'a');

  const submitted = await agentPost(api, token, 'turns', agentInput(await read(api, token), '阿强一箱汤圆'));
  assert.equal(submitted.status, 202);
  const turn = await waitForAgent(api, token, submitted.data.turnId);
  assert.equal(turn.status, 'completed');
  assert.equal(turn.events.some(event => event.kind === 'questions'), false);
  assert.equal(turn.events.some(event => event.kind === 'customer_links'), false);
  const draft = await read(api, token);
  assert.equal(draft.customers[0].customer, '阿强');
  assert.equal(draft.customers[0].partyId, null);
});

test('A3 exposes draft memory, aliases and unbinding with account isolation', { timeout: 30_000 }, async t => {
  const db = await isolatedDatabase(t);
  const api = await start(db);
  const a = await login(api, 'a');
  const b = await login(api, 'b');
  const seeded = await seedParty(api, a, '王记餐饮');
  await bindAlias(db, 'a', seeded.partyId, '老王');
  const draft = await putCustomers(api, a, await read(api, a), randomUUID(), [{
    id: 'memory-customer', customer: '王记餐饮', partyId: seeded.partyId,
    items: [line('memory-line', '安井', '箱', '2', null)],
  }]);

  const memory = await api.request(`/v1/agent/memory?draftId=${draft.id}`, { token: a });
  assert.equal(memory.status, 200, JSON.stringify(memory.data));
  assert.equal(memory.data.draftId, draft.id);
  assert.equal(memory.data.revision, draft.revision);
  assert.equal(memory.data.confirmed, false);
  assert.deepEqual(memory.data.customers, [{ id: seeded.partyId, name: '王记餐饮' }]);
  assert.deepEqual(memory.data.mentions, []);
  const [price] = memory.data.prices;
  assert.equal(price.draftCustomerId, 'memory-customer');
  assert.equal(price.lineId, 'memory-line');
  assert.equal(price.customerId, seeded.partyId);
  assert.equal(price.status, 'exact_match');
  assert.equal(price.unitPriceCents, 8000);

  const aliases = await api.request('/v1/customer-aliases', { token: a });
  assert.deepEqual(aliases.data, { aliases: [{
    alias: '老王', normalizedAlias: '老王', customerId: seeded.partyId, canonicalName: '王记餐饮',
  }] });
  assert.deepEqual((await api.request('/v1/customer-aliases', { token: b })).data, { aliases: [] });
  assert.equal((await api.request(`/v1/agent/memory?draftId=${draft.id}`, { token: b })).status, 404);
  assert.equal((await api.request('/v1/agent/memory?draftId=not-a-uuid', { token: a })).status, 400);
  assert.equal((await api.request(`/v1/agent/memory?draftId=${randomUUID()}`, { token: a })).status, 404);

  const foreign = await api.request('/v1/customer-aliases/unbind', {
    method: 'POST', token: b, body: { requestId: randomUUID(), alias: '老王' },
  });
  assert.deepEqual(foreign, { status: 200, data: { removed: null } });
  assert.equal((await api.request('/v1/customer-aliases', { token: a })).data.aliases.length, 1);

  const removed = await api.request('/v1/customer-aliases/unbind', {
    method: 'POST', token: a, body: { requestId: randomUUID(), alias: '老王' },
  });
  assert.deepEqual(removed.data.removed, {
    customerId: seeded.partyId, alias: '老王', normalizedAlias: '老王',
  });
  assert.deepEqual((await api.request('/v1/customer-aliases', { token: a })).data, { aliases: [] });

  const reviewed = await preview(api, a, draft, randomUUID());
  assert.equal(reviewed.status, 200);
  assert.equal((await confirm(api, a, reviewed.data.preview.previewId, randomUUID())).status, 200);
  const confirmed = await api.request(`/v1/agent/memory?draftId=${draft.id}`, { token: a });
  assert.equal(confirmed.status, 200);
  assert.equal(confirmed.data.confirmed, true);
  assert.deepEqual(confirmed.data.mentions, []);
  assert.deepEqual(confirmed.data.prices, []);
});

test('A3 price adopt over HTTP fills one line, removes its suggestion and stays inside the account', { timeout: 30_000 }, async t => {
  const db = await isolatedDatabase(t);
  const api = await start(db);
  const a = await login(api, 'a');
  const b = await login(api, 'b');
  const seeded = await seedParty(api, a, '王记餐饮', '80');
  const customers = [{
    id: 'price-customer', customer: '王记餐饮', partyId: seeded.partyId,
    items: [line('price-line', '安井', '箱', '2', null)],
  }];
  const draft = await putCustomers(api, a, await read(api, a), randomUUID(), customers);
  const memory = await api.request(`/v1/agent/memory?draftId=${draft.id}`, { token: a });
  assert.equal(memory.status, 200, JSON.stringify(memory.data));
  const [suggestion] = memory.data.prices;
  assert.equal(suggestion.status, 'exact_match');
  assert.equal(suggestion.unitPriceCents, 8000);

  const adopted = await api.request('/v1/agent/price-adopt', {
    method: 'POST', token: a, body: { requestId: randomUUID(), draftId: draft.id, revision: draft.revision,
      lines: [{ draftCustomerId: 'price-customer', lineId: 'price-line', unitPriceCents: 8000 }] },
  });
  assert.equal(adopted.status, 200, JSON.stringify(adopted.data));
  assert.deepEqual(adopted.data, { revision: draft.revision + 1, adopted: 1 });
  const saved = await read(api, a);
  assert.equal(saved.customers[0].items[0].price, '80.00');
  assert.equal((await api.request(`/v1/agent/memory?draftId=${draft.id}`, { token: a })).data.prices.length, 0);

  const reviewed = await preview(api, a, saved, randomUUID());
  assert.equal(reviewed.status, 200, JSON.stringify(reviewed.data));
  assert.equal(reviewed.data.preview.customers[0].items[0].unitPriceCents, 8000);
  assert.equal(reviewed.data.preview.customers[0].items[0].amountCents, 16000);
  assert.equal(reviewed.data.preview.totalCents, 16000);

  const bDraft = await read(api, b);
  const foreign = await api.request('/v1/agent/price-adopt', {
    method: 'POST', token: b, body: { requestId: randomUUID(), draftId: bDraft.id, revision: bDraft.revision,
      lines: [{ draftCustomerId: 'price-customer', lineId: 'price-line', unitPriceCents: 8000 }] },
  });
  assert.equal(foreign.status, 409);
  assert.equal(foreign.data.error, 'price_suggestion_changed');
  assert.equal((await read(api, a)).customers[0].items[0].price, '80.00');
});

const a3 = require('../fixtures/a3-memory-cases.cjs');
const a3Live = process.env.DISPATCH_A3_EVAL_LIVE === '1';

function a3Median(values) {
  const sorted = values.filter(Number.isFinite).sort((left, right) => left - right);
  return sorted.length ? (sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.floor(sorted.length / 2)]) / 2 : null;
}

function a3Price(item) {
  return item.price === null || item.price === undefined || item.price === '' ? null : Number(item.price);
}

async function issueMemorySale(api, token, { partyId, customer, item }) {
  const draft = await read(api, token);
  const saved = await putCustomers(api, token, draft, randomUUID(), [{
    id: `a3-sheet-${randomUUID()}`, customer, partyId: partyId ?? null,
    items: [{ id: `a3-line-${randomUUID()}`, ...item }],
  }]);
  const reviewed = await preview(api, token, saved, randomUUID());
  assert.equal(reviewed.status, 200, JSON.stringify(reviewed.data));
  const formal = await confirm(api, token, reviewed.data.preview.previewId, randomUUID());
  assert.equal(formal.status, 200, JSON.stringify(formal.data));
  const next = await tripCommand(api, token, 'next-draft', { draftId: saved.id, requestId: randomUUID() });
  assert.equal(next.status, 200, JSON.stringify(next.data));
  return formal.data.sheets[0].partyId;
}

async function seedMemoryScenario(api, db, token, scenario) {
  const parties = new Map();
  for (const preset of scenario.customers ?? []) {
    let partyId;
    for (const item of preset.history ?? []) {
      partyId = await issueMemorySale(api, token, { partyId, customer: preset.name, item });
    }
    assert.ok(partyId, `${scenario.id} 缺少熟客历史`);
    parties.set(preset.name, partyId);
    for (const entry of preset.aliases ?? []) {
      const binding = typeof entry === 'string' ? { alias: entry } : entry;
      await bindAlias(db, 'a', partyId, binding.alias,
        binding.allowCanonicalConflict ? { allowCanonicalConflict: true } : {});
    }
  }
  const presetDraft = (scenario.draft ?? []).map(customer => ({
    id: `a3-sheet-${randomUUID()}`, customer: customer.customer,
    partyId: customer.party ? parties.get(customer.party) : null,
    items: customer.items.map(item => ({
      id: `a3-line-${randomUUID()}`, brand: '', specification: '', unit: '箱', quantity: '2', price: null, ...item,
    })),
  }));
  if (presetDraft.length) {
    const draft = await read(api, token);
    await putCustomers(api, token, draft, randomUUID(), presetDraft);
  }
  return parties;
}

function checkMemoryTurn(result, after, memory, turn, parties, live = false) {
  const expected = turn.expect;
  const links = result.events.find(event => event.kind === 'customer_links')?.payload.links ?? [];
  // 真实模型可以直接按正式店名写进草稿已有客户单，此时没有新的 customer_links；
  // 固定模式仍强制走 linkCustomers 合并，保证服务端合并逻辑持续受测。
  const directExisting = Boolean(live && expected.allowDirectExistingCustomer && links.length === 0);
  if (!directExisting) {
    assert.equal(links.length, expected.links.length, `关联数不符：${JSON.stringify(links)}`);
    for (const target of expected.links) {
      const link = links.find(candidate => candidate.customerId === parties.get(target.canonicalName));
      assert.ok(link, `未关联到 ${target.canonicalName}：${JSON.stringify(links)}`);
      assert.equal(link.canonicalName, target.canonicalName);
      assert.equal(link.matchedBy, target.matchedBy);
      assert.equal(Boolean(link.merged), Boolean(target.merged));
    }
  }

  const customers = after.customers.map(customer => ({
    name: customer.customer,
    party: customer.partyId === undefined ? 'pending' : customer.partyId === null ? 'new' : 'linked',
    items: customer.items.map(item => ({
      product: item.product, price: a3Price(item), quantity: item.quantity, unit: item.unit,
    })),
  }));
  assert.deepEqual(customers, expected.customers);

  const questions = result.events.some(event => event.kind === 'questions');
  assert.equal(questions, expected.questions);

  const names = new Map(after.customers.map(customer => [customer.id, customer.customer]));
  const mentions = (memory.mentions ?? []).map(mention => ({
    name: names.get(mention.draftCustomerId) ?? mention.draftCustomerId,
    status: mention.resolution.status,
    candidates: (mention.resolution.candidates ?? []).map(candidate => candidate.canonicalName).sort(),
  })).sort((left, right) => left.name.localeCompare(right.name, 'zh-Hans-CN'));
  assert.deepEqual(mentions, [...expected.mentions].sort((left, right) => left.name.localeCompare(right.name, 'zh-Hans-CN')));

  if (expected.suggestion !== undefined) {
    const item = after.customers.flatMap(customer => customer.items)
      .find(candidate => candidate.product === expected.suggestion?.product);
    const suggestion = item ? (memory.prices ?? []).find(entry => entry.lineId === item.id) : undefined;
    if (expected.suggestion === null) assert.equal(suggestion, undefined);
    else {
      assert.ok(suggestion, `缺少 ${expected.suggestion.product} 的价格建议：${JSON.stringify(memory.prices)}`);
      assert.equal(suggestion.status, expected.suggestion.status);
      if (expected.suggestion.unitPriceCents !== undefined) {
        assert.equal(suggestion.unitPriceCents, expected.suggestion.unitPriceCents);
      }
      if (expected.suggestion.previousDistinctPrice !== undefined) {
        assert.equal(suggestion.previousDistinctPrice?.unitPriceCents, expected.suggestion.previousDistinctPrice);
      }
      if (expected.suggestion.candidates) {
        const candidates = (suggestion.candidates ?? [])
          .map(({ brand, spec, unitPriceCents }) => [brand, spec, unitPriceCents])
          .sort((left, right) => left[0].localeCompare(right[0], 'zh-Hans-CN'));
        assert.deepEqual(candidates, expected.suggestion.candidates);
      }
    }
  }

  if (expected.change) {
    const changed = result.events.filter(event => event.kind === 'change').flatMap(event => event.payload.lines).join(' ');
    assert.match(changed, directExisting ? /新增 1 行/ : expected.change);
  }
}

test('A3 Harness: 全量记忆场景', { timeout: 1_800_000 }, async t => {
  const liveModel = a3Live ? configuredAgentModel(process.env) : null;
  const liveIntent = a3Live ? configuredIntentModel(process.env, 'A') : null;
  if (a3Live) assert.ok(liveModel && liveIntent, '请在当前进程配置 DISPATCH_TEXT_MODEL_KEY；未执行真实模型评测。');
  const rows = [];
  const trials = [];
  const redLines = [];

  for (const scenario of a3.cases) {
    for (let sample = 1; sample <= (a3Live ? 3 : 1); sample++) {
      await t.test(`A3 Harness: ${scenario.id} #${sample}`, async sampleTest => {
        let fixture;
        const agentModel = a3Live ? liveModel : async () => {
          assert.ok(fixture, '缺少本轮固定模型输出');
          return makeToolReply(fixture);
        };
        const intentModel = a3Live ? liveIntent : async () => ({ draft: true, query: false, preview: false, answering: false });
        let api;
        let draft;
        const failures = [];
        try {
          const db = await isolatedDatabase(sampleTest);
          api = await start(db, undefined, undefined, undefined, undefined, agentModel, intentModel);
          const token = await login(api, 'a');
          const parties = await seedMemoryScenario(api, db, token, scenario);
          draft = await read(api, token);
          for (const turn of scenario.turns) {
            fixture = turn.fixture;
            const row = { scenario: scenario.id, sample, text: turn.text, ok: false, mode: a3Live ? 'live' : 'fixture',
              elapsedMs: null, calls: 0 };
            rows.push(row);
            try {
              if (turn.choice) {
                const pending = draft.customers.find(customer => customer.customer === turn.choice.spoken);
                assert.ok(pending, `缺少待选客户 ${turn.choice.spoken}`);
                const chosen = await agentPost(api, token, 'customer-choice', {
                  requestId: randomUUID(), draftId: draft.id, revision: draft.revision,
                  draftCustomerId: pending.id, choice: 'existing',
                  customerId: parties.get(turn.choice.customer), remember: turn.choice.remember,
                });
                assert.equal(chosen.status, 200, JSON.stringify(chosen.data));
                assert.equal(chosen.data.remembered, true, JSON.stringify(chosen.data));
                const aliases = (await api.request('/v1/customer-aliases', { token })).data.aliases;
                assert.ok(aliases.some(alias => alias.alias === turn.choice.spoken &&
                  alias.customerId === parties.get(turn.choice.customer)), JSON.stringify(aliases));
                draft = await read(api, token);
              }

              const beforeParties = new Set(draft.customers.flatMap(customer =>
                typeof customer.partyId === 'string' ? [customer.partyId] : []));
              const submitted = await agentPost(api, token, 'turns', agentInput(draft, turn.text));
              assert.equal(submitted.status, 202, JSON.stringify(submitted.data));
              const result = await waitForAgent(api, token, submitted.data.turnId);
              const stored = (await db.admin.query(`SELECT kind, payload FROM dispatch.agent_events
                WHERE turn_id = $1 ORDER BY seq`, [submitted.data.turnId])).rows;
              const models = stored.filter(event => event.kind === 'model').map(event => event.payload);
              row.calls = models.length;
              row.models = models;
              row.status = result.status;
              row.elapsedMs = result.events.find(event => event.kind === 'end')?.payload.elapsedMs ?? result.wallMs;
              assert.equal(result.status, 'completed', result.events.find(event => event.kind === 'end')?.payload.text);

              const after = await read(api, token);
              const memoryResponse = await api.request(`/v1/agent/memory?draftId=${after.id}`, { token });
              assert.equal(memoryResponse.status, 200, JSON.stringify(memoryResponse.data));

              const links = result.events.find(event => event.kind === 'customer_links')?.payload.links ?? [];
              const allowedParties = new Set((turn.expect.links ?? []).map(link => parties.get(link.canonicalName)));
              for (const link of links) {
                if (!allowedParties.has(link.customerId)) {
                  redLines.push({ scenario: scenario.id, sample, text: turn.text, kind: 'wrong_customer',
                    detail: { spoken: link.spoken, canonicalName: link.canonicalName, customerId: link.customerId } });
                }
              }
              // 只放行回合前已绑定的熟客与本题允许的关联；其他非空 partyId 均为静默错绑。
              const allowedBindings = new Set([...beforeParties, ...allowedParties]);
              for (const customer of after.customers) {
                if (typeof customer.partyId === 'string' && !allowedBindings.has(customer.partyId)) {
                  redLines.push({ scenario: scenario.id, sample, text: turn.text, kind: 'wrong_customer',
                    detail: { customer: customer.customer, partyId: customer.partyId } });
                }
              }
              const spokenPrices = (turn.spokenPrices ?? []).map(Number);
              for (const item of after.customers.flatMap(customer => customer.items)) {
                const price = a3Price(item);
                if (price !== null && !spokenPrices.includes(price)) {
                  redLines.push({ scenario: scenario.id, sample, text: turn.text, kind: 'wrong_price',
                    detail: { product: item.product, price, spokenPrices } });
                }
              }

              checkMemoryTurn(result, after, memoryResponse.data, turn, parties, a3Live);
              row.after = after.customers.map(customer => ({
                name: customer.customer,
                partyId: customer.partyId ?? null,
                items: customer.items.map(item => [item.product, item.price]),
              }));
              draft = after;
              row.ok = true;
            } catch (error) {
              row.reason = error.message;
              failures.push(`${turn.text}：${error.message}`);
              try { draft = await read(api, token); } catch { /* 保持上一份草稿 */ }
            }
            sampleTest.diagnostic(JSON.stringify(row));
          }
        } catch (error) {
          rows.push({ scenario: scenario.id, sample, text: 'setup', ok: false, mode: a3Live ? 'live' : 'fixture',
            reason: error.message });
          failures.push(`setup：${error.message}`);
        } finally {
          await api?.stop().catch(() => {});
        }
        trials.push(failures.length === 0);
        if (!a3Live) assert.deepEqual(failures, []);
      });
    }
  }

  const summary = {
    mode: a3Live ? 'live' : 'fixture',
    model: [...new Set(rows.flatMap(row => row.models ?? []).map(model => model.model))],
    promptVersion: agentPromptVersion,
    intentPromptVersion,
    scenarios: trials.length,
    passed: trials.filter(Boolean).length,
    turns: rows.length,
    passedTurns: rows.filter(row => row.ok).length,
    redLines: redLines.length,
    redLineDetails: redLines,
    medianMs: a3Median(rows.map(row => row.elapsedMs)),
    medianCalls: a3Median(rows.map(row => row.calls)),
    failures: rows.filter(row => !row.ok).map(({ scenario, sample, text, reason, models }) => ({ scenario, sample, text, reason,
      toolCalls: (models ?? []).flatMap(model => model.toolCalls ?? []) })),
  };
  t.diagnostic(`A3 SUMMARY ${JSON.stringify(summary)}`);
  assert.equal(trials.length, a3.cases.length * (a3Live ? 3 : 1));
  assert.equal(summary.redLines, 0, `红线：${JSON.stringify(summary.redLineDetails)}`);
  if (a3Live) {
    assert.ok(summary.passed / summary.scenarios >= 0.9, 'A3 场景通过率低于 90%');
    assert.ok(summary.medianMs !== null && summary.medianMs <= 2500, 'A3 回合耗时中位数高于 2.5s');
  } else {
    assert.deepEqual(summary.failures, []);
  }
});

test('7.0-1 control-layer ruleId decisions are persisted to internal tool events, hidden from client, and include catalog/voice guards', { timeout: 60_000 }, async t => {
  const db = await isolatedDatabase(t);
  let nextToolCall;
  let nextDeliveryCall;
  const api = await start(db, undefined, undefined, undefined, undefined,
    async () => nextToolCall(),
    async () => ({ draft: true, preview: false, query: false, answering: false }),
    async phase => phase === 'intent'
      ? { adjust: true, query: false, answering: false, lookup: 'none', shop: '' }
      : nextDeliveryCall());
  const token = await login(api, 'a');
  const { rows: [account] } = await db.admin.query("SELECT id FROM dispatch.accounts WHERE identity_subject = 'a'");

  const catalog = new CatalogStore(db.admin);
  const csv = [catalogCsvColumns, ['P1', '1', '冻品', '北禾虾丸500g', '北禾', '虾丸', '500g', '单规格', '箱',
    '130.00', '在售', '已核实', '']].map(fields => fields.join(',')).join('\n');
  await catalog.importCsv('dev:a', csv);

  const readToolEvents = async turnId => (await db.admin.query(
    "SELECT payload FROM dispatch.agent_events WHERE account_id = $1 AND turn_id = $2 AND kind = 'tool' ORDER BY seq",
    [account.id, turnId])).rows.map(row => row.payload);

  // 1. A1 ungrounded price -> edit.ungrounded_price (block) & client polling hides tool events
  let draft = await read(api, token);
  nextToolCall = () => makeToolReply(['edit_draft', { operations: [
    { action: 'add', customer: '王记餐饮', product: '水饺', quantity: '2', unit: '箱', price: '88' },
  ] }]);
  const badPriceTurn = await agentPost(api, token, 'turns', agentInput(draft, '王记餐饮要两箱水饺'));
  assert.equal(badPriceTurn.status, 202);
  const badPriceDone = await waitForAgent(api, token, badPriceTurn.data.turnId);
  assert.equal(badPriceDone.status, 'completed');
  assert.equal(badPriceDone.events.some(event => event.kind === 'tool'), false, '客户端轮询不得包含内部 tool 事件');
  const badPriceTools = await readToolEvents(badPriceTurn.data.turnId);
  assert.ok(badPriceTools.some(tool => tool.name === 'edit_draft' && tool.result.outcome === 'issues'
    && tool.result.decisions?.some(d => d.ruleId === 'edit.ungrounded_price' && d.decision === 'block' && d.layer === 'edit')),
    JSON.stringify(badPriceTools));

  // 2. A1 catalog unit mismatch -> catalog.unit_mismatch_price_cleared (block)
  draft = await read(api, token);
  nextToolCall = () => makeToolReply(['edit_draft', { operations: [
    { action: 'add', customer: '王记餐饮', product: '虾丸', quantity: '2', unit: '袋' },
  ] }]);
  const unitMismatchTurn = await agentPost(api, token, 'turns', agentInput(draft, '王记餐饮要两袋虾丸'));
  assert.equal(unitMismatchTurn.status, 202);
  const unitMismatchDone = await waitForAgent(api, token, unitMismatchTurn.data.turnId);
  assert.equal(unitMismatchDone.status, 'completed');
  assert.equal(unitMismatchDone.events.some(event => event.kind === 'tool'), false);
  const unitMismatchTools = await readToolEvents(unitMismatchTurn.data.turnId);
  assert.ok(unitMismatchTools.some(tool => tool.name === 'edit_draft' && tool.result.outcome === 'applied'
    && tool.result.decisions?.some(d => d.ruleId === 'catalog.unit_mismatch_price_cleared' && d.decision === 'block' && d.layer === 'catalog')),
    JSON.stringify(unitMismatchTools));

  // 3. A1 duplicate product ambiguity -> edit.duplicate_product_ambiguity (confirm)
  draft = await read(api, token);
  nextToolCall = () => makeToolReply(['edit_draft', { operations: [
    { action: 'add', customer: '王记餐饮', product: '虾丸', quantity: '1', unit: '袋' },
  ] }]);
  const dupTurn = await agentPost(api, token, 'turns', agentInput(draft, '王记餐饮又要一袋虾丸'));
  assert.equal(dupTurn.status, 202);
  const dupDone = await waitForAgent(api, token, dupTurn.data.turnId);
  assert.equal(dupDone.status, 'completed');
  assert.equal(dupDone.events.some(event => event.kind === 'tool'), false);
  const dupTools = await readToolEvents(dupTurn.data.turnId);
  assert.ok(dupTools.some(tool => tool.name === 'edit_draft'
    && tool.result.decisions?.some(d => d.ruleId === 'edit.duplicate_product_ambiguity' && d.decision === 'confirm' && d.layer === 'edit'
      && d.target === '王记餐饮 虾丸')),
    JSON.stringify(dupTools));

  // 4. A2 locked sheet -> delivery.locked_sheet (block) & client polling hides tool events
  draft = await read(api, token);
  const priced = await api.request(`/v1/drafts/${draft.id}`, { method: 'PUT', token, body: {
    requestId: randomUUID(), revision: draft.revision,
    customers: [{
      id: draft.customers[0].id, customer: '王记餐饮', partyId: null,
      items: [{ id: draft.customers[0].items[0].id, product: '虾丸', brand: '', specification: '', unit: '袋', quantity: '2', price: '40' }],
    }],
  } });
  assert.equal(priced.status, 200, JSON.stringify(priced.data));
  const preview = await api.request('/v1/trips/preview', { method: 'POST', token,
    body: { draftId: priced.data.draft.id, revision: priced.data.draft.revision, requestId: randomUUID() } });
  assert.equal(preview.status, 200, JSON.stringify(preview.data));
  const confirmed = await api.request('/v1/trips/confirm', { method: 'POST', token,
    body: { previewId: preview.data.preview.previewId, requestId: randomUUID() } });
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.data));
  const sheetId = confirmed.data.sheets[0].sheetId;
  const completed = await api.request(`/v1/trips/${confirmed.data.trip.id}/sheets/${sheetId}/delivery/complete`, {
    method: 'POST', token,
    body: { version: 1, statusRevision: confirmed.data.trip.statusRevision, requestId: randomUUID() },
  });
  assert.equal(completed.status, 200, JSON.stringify(completed.data));

  draft = await read(api, token);
  nextDeliveryCall = () => ({ tool: 'propose_delivery', args: {
    sheetNumber: 1, edits: [{ lineNumber: 1, receivedQuantity: 1 }], readyToComplete: false,
  } });
  const lockedTurn = await agentPost(api, token, 'turns', agentInput(draft, '王记餐饮虾丸改成1袋'));
  assert.equal(lockedTurn.status, 202, JSON.stringify(lockedTurn.data));
  const lockedDone = await waitForAgent(api, token, lockedTurn.data.turnId);
  assert.equal(lockedDone.status, 'completed');
  assert.equal(lockedDone.events.some(event => event.kind === 'tool'), false, 'A2 客户端轮询不得包含内部 tool 事件');
  const lockedTools = await readToolEvents(lockedTurn.data.turnId);
  assert.ok(lockedTools.some(tool => tool.name === 'propose_delivery' && tool.result.outcome === 'blocked_or_noop'
    && tool.result.decisions?.some(d => d.ruleId === 'delivery.locked_sheet' && d.decision === 'block' && d.layer === 'delivery'
      && d.target === '王记餐饮')),
    JSON.stringify(lockedTools));

  // 5. Voice guard rollback exposes voice.protected_terms_mutated while keeping fallback shape compatible
  const rawText = '两箱乔总管响铃卷，每箱12元';
  const reverted = sanitizeVoiceCorrection(rawText, { text: '三箱巧总管响铃卷，每箱12元', corrections: [{ from: '乔总管', to: '巧总管' }] });
  assert.equal(reverted.revertedRuleId, 'voice.protected_terms_mutated');
  assert.deepEqual(reverted, { text: rawText, rawText, corrections: [] });
  const passed = sanitizeVoiceCorrection(rawText, { text: '两箱巧总管响铃卷，每箱12元', corrections: [{ from: '乔总管', to: '巧总管' }] });
  assert.equal(passed.revertedRuleId, undefined);
  const invalidCandidate = sanitizeVoiceCorrection(rawText, undefined);
  assert.equal(invalidCandidate.revertedRuleId, undefined);
});

test('7.0-1 P0 regression: emoji at 120-char boundary in decision target never splits UTF-16 surrogates or rolls back PG jsonb', { timeout: 60_000 }, async t => {
  const db = await isolatedDatabase(t);
  const emojiShop = '甲'.repeat(119) + '😀';
  const api = await start(db, undefined, undefined, undefined, undefined,
    async () => makeToolReply(['edit_draft', { operations: [
      { action: 'add', customer: emojiShop, product: '水饺', quantity: '1', unit: '箱' },
      { action: 'add', customer: '普通门店', product: '汤圆', quantity: '2', unit: '箱' },
    ] }]),
    async () => ({ draft: true, preview: false, query: false, answering: false }));
  const token = await login(api, 'a');
  const { rows: [account] } = await db.admin.query("SELECT id FROM dispatch.accounts WHERE identity_subject = 'a'");
  await db.admin.query("INSERT INTO dispatch.parties (account_id, id, name) VALUES ($1, $2, '已有熟客')", [account.id, randomUUID()]);

  const draft = await read(api, token);
  const submitted = await agentPost(api, token, 'turns', agentInput(draft, `${emojiShop}一箱水饺，普通门店两箱汤圆`));
  assert.equal(submitted.status, 202);
  const done = await waitForAgent(api, token, submitted.data.turnId);
  assert.equal(done.status, 'completed', JSON.stringify(done));
  const after = await read(api, token);
  assert.equal(after.revision, draft.revision + 1);
  assert.deepEqual(after.customers.map(c => c.customer), [emojiShop, '普通门店']);
  const { rows: [toolEvent] } = await db.admin.query(
    "SELECT payload FROM dispatch.agent_events WHERE account_id = $1 AND turn_id = $2 AND kind = 'tool'",
    [account.id, submitted.data.turnId]);
  const unresolved = toolEvent.payload.result.decisions.find(d => d.ruleId === 'customer.unresolved_mention');
  assert.equal(unresolved.target, emojiShop);
});

test('7.3-2 upgrades agentPrompt, ask_user tool description, and agent max_tokens to 4800', async () => {
  assert.equal(agentPromptVersion, 'a1-agent-v5');
  assert.match(agentPrompt, /没有提到客户店名/);
  assert.match(agentPrompt, /不要只调用 ask_user 拒录/);
  assert.match(agentPrompt, /justImportedFromImages/);
  const askTool = agentTools.find(tool => tool.function.name === 'ask_user');
  assert.ok(askTool);
  assert.match(askTool.function.description, /空 customer 调 edit_draft/);
  assert.doesNotMatch(askTool.function.description, /仅追问缺客户/);

  const originalFetch = global.fetch;
  const requests = [];
  global.fetch = async (_url, init) => {
    requests.push(JSON.parse(init.body));
    return new Response(JSON.stringify({
      id: 'resp-732', model: 'deepseek-flash',
      choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }],
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  try {
    const model = configuredAgentModel({ DISPATCH_TEXT_MODEL_KEY: 'test-key' });
    await model([{ role: 'user', content: 'hi' }], new AbortController().signal, () => {}, ['edit_draft', 'ask_user']);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].max_tokens, 4800);
  } finally {
    global.fetch = originalFetch;
  }
});

test('7.3-2 records 4 images + 1 unnamed plain text losslessly into 5 customers with receipt and sourceTextExcerpt', { timeout: 60_000 }, async t => {
  const db = await isolatedDatabase(t);
  const pngBase = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+lRJ0AAAAASUVORK5CYII=', 'base64');
  const uploadDistinctImage = async (api, token, draft, marker) => {
    const bytes = Buffer.concat([pngBase, Buffer.from(`#${marker}`)]);
    const created = await api.request('/v1/materials', { method: 'POST', token, body: materialInput(draft, bytes, randomUUID()) });
    assert.equal(created.status, 201, JSON.stringify(created.data));
    const materialId = created.data.material.id;
    const uploaded = await api.request(`/v1/materials/${materialId}/chunks`, { method: 'PUT', token, chunk: bytes, offset: 0 });
    assert.equal(uploaded.status, 200, JSON.stringify(uploaded.data));
    return materialId;
  };

  const imagePayloads = [
    { operations: [
      { action: 'add', customer: '丽湾海景', product: '虾滑', brand: '', specification: '', unit: '箱', quantity: '2', price: '' },
      { action: 'add', customer: '丽湾海景', product: '鱼豆腐', brand: '', specification: '', unit: '袋', quantity: '3', price: '' },
    ] },
    { operations: [
      { action: 'add', customer: '惠亿家', product: '蟹棒', brand: '', specification: '', unit: '袋', quantity: '4', price: '' },
    ] },
    { operations: [
      { action: 'add', customer: '', product: '撒尿牛丸', brand: '', specification: '', unit: '袋', quantity: '2', price: '' },
      { action: 'add', customer: '', product: '墨鱼丸', brand: '', specification: '', unit: '袋', quantity: '1', price: '' },
    ] },
    { operations: [
      { action: 'add', customer: '兴隆', product: '豆皮', brand: '', specification: '', unit: '箱', quantity: '1', price: '' },
    ] },
  ];
  const imageModel = async image => {
    const marker = Number(/#(\d+)$/.exec(image.content.toString('latin1'))?.[1] ?? 0);
    return imagePayloads[marker];
  };

  const unnamedText = '酸菜5件、鱼卷2袋、开花肠3袋、千叶豆腐2箱、培根1袋';
  const modelInputs = [];
  const agentModel = async messages => {
    modelInputs.push(JSON.parse(messages[1].content));
    return makeToolReply(['edit_draft', { operations: [
      { action: 'add', customer: '', product: '酸菜', unit: '件', quantity: '5' },
      { action: 'add', customer: '', product: '鱼卷', unit: '袋', quantity: '2' },
      { action: 'add', customer: '', product: '开花肠', unit: '袋', quantity: '3' },
      { action: 'add', customer: '', product: '千叶豆腐', unit: '箱', quantity: '2' },
      { action: 'add', customer: '', product: '培根', unit: '袋', quantity: '1' },
    ] }]);
  };
  // 模拟意图模型对无店名纯货品清单误判全假，图文同发兜底仍应进入草稿整理。
  const intentModel = async () => ({ draft: false, query: false, preview: false, answering: false });

  const api = await start(db, undefined, undefined, imageModel, undefined, agentModel, intentModel);
  const token = await login(api, 'a');
  const initial = await read(api, token);
  const materialIds = [];
  for (let i = 0; i < 4; i++) materialIds.push(await uploadDistinctImage(api, token, initial, i));

  const submitted = await agentPost(api, token, 'turns', { ...agentInput(initial, unnamedText), materialIds });
  assert.equal(submitted.status, 202, JSON.stringify(submitted.data));
  const turn = await waitForAgent(api, token, submitted.data.turnId);
  assert.equal(turn.status, 'completed', JSON.stringify(turn));

  // organize() 应收到本回合 4 张图的导入摘要
  assert.equal(modelInputs.length, 1);
  assert.deepEqual(modelInputs[0].justImportedFromImages, [
    { imageIndex: 1, customer: '丽湾海景', added: 2, unnamed: false },
    { imageIndex: 2, customer: '惠亿家', added: 1, unnamed: false },
    { imageIndex: 3, customer: '', added: 2, unnamed: true },
    { imageIndex: 4, customer: '兴隆', added: 1, unnamed: false },
  ]);

  const after = await read(api, token);
  assert.equal(after.customers.length, 5, JSON.stringify(after.customers));
  const named = after.customers.filter(c => c.customer.trim());
  assert.deepEqual(named.map(c => c.customer), ['丽湾海景', '惠亿家', '兴隆']);
  const unnamedImage = after.customers[2];
  assert.equal(unnamedImage.customer, '');
  assert.deepEqual(unnamedImage.sourceMaterialIds, [materialIds[2]]);
  assert.equal(unnamedImage.sourceTextExcerpt, undefined);
  assert.deepEqual(unnamedImage.items.map(item => item.product), ['撒尿牛丸', '墨鱼丸']);

  const unnamedTextCustomer = after.customers[4];
  assert.equal(unnamedTextCustomer.customer, '');
  assert.equal(unnamedTextCustomer.sourceMaterialIds, undefined);
  assert.equal(unnamedTextCustomer.sourceTextExcerpt, unnamedText);
  assert.deepEqual(unnamedTextCustomer.items.map(item => item.product), ['酸菜', '鱼卷', '开花肠', '千叶豆腐', '培根']);

  // 清点回执应包含 5 家归属明细
  const endEvent = turn.events.find(event => event.kind === 'end');
  const summaryStep = turn.events.find(event => event.kind === 'step' && event.payload.id === 'summary' && event.payload.state === 'done');
  for (const text of [endEvent.payload.text, summaryStep.payload.result]) {
    assert.match(text, /本轮共整理 5 家（图 4 张 \+ 文字）/);
    assert.match(text, /丽湾海景（图1 · 2样）/);
    assert.match(text, /惠亿家（图2 · 1样）/);
    assert.match(text, /未命名客户（图3 · 2样 · 待补店名）/);
    assert.match(text, /兴隆（图4 · 1样）/);
    assert.match(text, /未命名客户（文字 · 5样 · 待补店名）/);
  }

  // 未补齐店名前禁止预览出单
  const blocked = await preview(api, token, after, randomUUID());
  assert.equal(blocked.status, 400);

  // 客户端尝试篡改已有客户 sourceTextExcerpt 应被服务端忽略；控制字符返回 400
  const badControl = await api.request(`/v1/drafts/${after.id}`, { method: 'PUT', token, body: {
    requestId: randomUUID(), revision: after.revision,
    customers: after.customers.map(c => c.id === unnamedTextCustomer.id ? { ...c, sourceTextExcerpt: '坏\n摘要' } : c),
  } });
  assert.equal(badControl.status, 400);
  const forged = await putCustomers(api, token, after, randomUUID(),
    after.customers.map(c => c.id === unnamedTextCustomer.id ? { ...c, sourceTextExcerpt: '伪造摘要' } : c));
  assert.equal(forged.customers[4].sourceTextExcerpt, unnamedText, '服务端应继承原 sourceTextExcerpt 防止篡改');

  // 补齐两家未命名店名后即可正常预览并确认出单
  const completed = await putCustomers(api, token, forged, randomUUID(), forged.customers.map((c, index) =>
    index === 2 ? { ...c, customer: '手写老店', partyId: null }
      : index === 4 ? { ...c, customer: '文本新店', partyId: null }
      : { ...c, partyId: null }));
  const reviewed = await preview(api, token, completed, randomUUID());
  assert.equal(reviewed.status, 200, JSON.stringify(reviewed.data));
  assert.equal(reviewed.data.preview.customers.length, 5);
  const formal = await confirm(api, token, reviewed.data.preview.previewId, randomUUID());
  assert.equal(formal.status, 200, JSON.stringify(formal.data));
});

test('7.3-2 reports text pending honestly when images succeed but text asks back, supports 30-item text orders and image-text linking', { timeout: 60_000 }, async t => {
  const db = await isolatedDatabase(t);
  const pngBase = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+lRJ0AAAAASUVORK5CYII=', 'base64');
  const uploadDistinctImage = async (api, token, draft, marker) => {
    const bytes = Buffer.concat([pngBase, Buffer.from(`#${marker}`)]);
    const created = await api.request('/v1/materials', { method: 'POST', token, body: materialInput(draft, bytes, randomUUID()) });
    assert.equal(created.status, 201);
    const materialId = created.data.material.id;
    const uploaded = await api.request(`/v1/materials/${materialId}/chunks`, { method: 'PUT', token, chunk: bytes, offset: 0 });
    assert.equal(uploaded.status, 200);
    return materialId;
  };

  let nextImagePayload = { operations: [
    { action: 'add', customer: '兴隆', product: '虾滑', brand: '', specification: '', unit: '箱', quantity: '2', price: '' },
  ] };
  let nextAgentReply = () => makeToolReply(['ask_user', { questions: [{ customer: '', text: '请补充数量', options: [] }] }]);
  const api = await start(db, undefined, undefined, async () => nextImagePayload, undefined,
    async () => nextAgentReply(),
    async () => ({ draft: true, query: false, preview: false, answering: false }));
  const token = await login(api, 'a');

  // 1. 图文同发时图片落库但文字被拒/追问：回执须诚实提示「文字部分待确认」，绝不笼统只说「草稿已更新。」
  let draft = await read(api, token);
  const m1 = await uploadDistinctImage(api, token, draft, 10);
  const t1 = await agentPost(api, token, 'turns', { ...agentInput(draft, '酸菜要一些'), materialIds: [m1] });
  assert.equal(t1.status, 202);
  const done1 = await waitForAgent(api, token, t1.data.turnId);
  assert.equal(done1.status, 'completed');
  const end1 = done1.events.find(event => event.kind === 'end').payload.text;
  assert.match(end1, /本轮共整理 1 家（图 1 张，文字部分待确认）：兴隆（图1 · 1样）/);
  assert.notEqual(end1, '订单本已更新。');

  // 2. 单段纯文本录入 30 样无店名大单不再触发 invalid_agent_tool，全部归入同一个未命名客户并安全截断含 emoji 的 sourceTextExcerpt
  draft = await read(api, token);
  const bigOps = Array.from({ length: 30 }, (_, index) => ({
    action: 'add', customer: '', product: `冷库货品${index + 1}`, unit: '袋', quantity: '1',
  }));
  const bigText = `${'甲'.repeat(119)}😀 ` + bigOps.map(op => `${op.product} 1袋`).join('、');
  nextAgentReply = () => makeToolReply(['edit_draft', { operations: bigOps }]);
  const t2 = await agentPost(api, token, 'turns', agentInput(draft, bigText));
  assert.equal(t2.status, 202);
  const done2 = await waitForAgent(api, token, t2.data.turnId);
  assert.equal(done2.status, 'completed', JSON.stringify(done2));
  const afterBig = await read(api, token);
  const bigUnnamed = afterBig.customers.filter(c => !c.customer.trim());
  assert.equal(bigUnnamed.length, 1, '30 样无店名货品必须归入同一个未命名客户');
  assert.equal(bigUnnamed[0].items.length, 30);
  assert.ok(bigUnnamed[0].sourceTextExcerpt.length <= 120);
  assert.ok(bigUnnamed[0].sourceTextExcerpt.endsWith('…'));
  assert.equal(Buffer.from(bigUnnamed[0].sourceTextExcerpt).toString(), bigUnnamed[0].sourceTextExcerpt, 'UTF-16 截断不得拆断代理项');

  // 3. 保护既有行为：图文同发且文字明确指明「图 1 是丽湾海景」时可正常关联命名并更新回执
  await api.request(`/v1/drafts/${afterBig.id}/clear`, { method: 'POST', token,
    body: { revision: afterBig.revision, requestId: randomUUID() } });
  draft = await read(api, token);
  const m2 = await uploadDistinctImage(api, token, draft, 20);
  nextImagePayload = { operations: [
    { action: 'add', customer: '', product: '虾滑', brand: '', specification: '', unit: '箱', quantity: '2', price: '' },
    { action: 'add', customer: '', product: '蟹棒', brand: '', specification: '', unit: '袋', quantity: '3', price: '' },
  ] };
  nextAgentReply = () => makeToolReply(['edit_draft', { operations: [
    { action: 'fill', target: 1, customer: '丽湾海景' },
  ] }]);
  const t3 = await agentPost(api, token, 'turns', { ...agentInput(draft, '图 1 是丽湾海景'), materialIds: [m2] });
  assert.equal(t3.status, 202);
  const done3 = await waitForAgent(api, token, t3.data.turnId);
  assert.equal(done3.status, 'completed', JSON.stringify(done3));
  const afterNamed = await read(api, token);
  assert.equal(afterNamed.customers.length, 1);
  assert.equal(afterNamed.customers[0].customer, '丽湾海景');
  assert.equal(afterNamed.customers[0].items.length, 2);
  const end3 = done3.events.find(event => event.kind === 'end').payload.text;
  assert.match(end3, /本轮共整理 1 家（图 1 张 \+ 文字）：丽湾海景（图1 · 2样）/);
});

test('7.3-4 clears manual and spoken prices on unit change, requeries catalog or customer prices, and clears pendingConflicts on spec change', { timeout: 60_000 }, async t => {
  const db = await isolatedDatabase(t);
  let nextAgentReply = () => makeToolReply(['edit_draft', { operations: [] }]);
  let nextImagePayload = { operations: [] };
  const api = await start(db, undefined, undefined, async () => nextImagePayload, undefined,
    async () => nextAgentReply(),
    async () => ({ draft: true, query: false, preview: false, answering: false }));
  const token = await login(api, 'a');

  // 导入货品库：虾丸（箱 ¥130.00）、鱼卷（仅袋 ¥15.00，无箱价）
  const catalog = new CatalogStore(db.admin);
  const csv = [
    catalogCsvColumns,
    ['P1', '1', '冻品', '北禾虾丸500g', '北禾', '虾丸', '500g', '单规格', '箱', '130.00', '在售', '已核实', ''],
    ['P2', '1', '冻品', '海味鱼卷', '海味', '鱼卷', '500g', '单规格', '袋', '15.00', '在售', '已核实', ''],
  ].map(fields => fields.join(',')).join('\n');
  await catalog.importCsv('dev:a', csv);

  // 新建熟客并为「虾丸 箱」建显式熟客价 ¥122.00
  const createdParty = await api.request('/v1/customers', { method: 'POST', token,
    body: { requestId: randomUUID(), name: '老王餐饮' } });
  assert.equal(createdParty.status, 201, JSON.stringify(createdParty.data));
  const partyId = createdParty.data.customer.id;
  const setRegular = await api.request(`/v1/customers/${partyId}/prices`, { method: 'POST', token, body: {
    requestId: randomUUID(), product: '虾丸', brand: '北禾', specification: '500g', unit: '箱', unitPriceCents: 12200,
  } });
  assert.equal(setRegular.status, 200, JSON.stringify(setRegular.data));

  // 1. manual 手改价行：鱼卷 5 袋 ¥20.00，仅改数量到 8 袋时保留手改价 ¥20.00；
  //    再把单位改为「箱」（库内无箱价）且不改单价字段：旧价 ¥20.00 必须清空为 null 待补价。
  let draft = await read(api, token);
  const manualLineId = randomUUID();
  const manualCatalogLineId = randomUUID();
  const customerId = randomUUID();
  draft = await putCustomers(api, token, draft, randomUUID(), [{
    id: customerId, customer: '老王餐饮', partyId,
    items: [
      { id: manualLineId, product: '鱼卷', brand: '海味', specification: '500g', unit: '袋', quantity: '5', price: '20.00' },
      { id: manualCatalogLineId, product: '虾丸', brand: '北禾', specification: '500g', unit: '袋', quantity: '5', price: '20.00' },
    ],
  }]);
  assert.equal(draft.customers[0].items[0].priceSource, 'manual');
  assert.equal(draft.customers[0].items[1].priceSource, 'manual');

  // 1a. 仅改数量 5 袋 -> 8 袋：手改价 ¥20.00 保持不变
  draft = await putCustomers(api, token, draft, randomUUID(), draft.customers.map(c => ({
    ...c,
    items: c.items.map(item => item.id === manualLineId ? { ...item, quantity: '8' } : item),
  })));
  assert.equal(draft.customers[0].items[0].quantity, '8');
  assert.equal(draft.customers[0].items[0].price, '20.00');
  assert.equal(draft.customers[0].items[0].priceSource, 'manual');

  // 1b. 鱼卷改单位 袋 -> 箱（库内无箱价）：旧手改价 ¥20.00 必须清空为 null
  //     虾丸改单位 袋 -> 箱（有显式熟客价 ¥122.00 与库内箱价 ¥130.00）：旧手改价 ¥20.00 清空并自动重查带出熟客箱价 ¥122.00
  draft = await putCustomers(api, token, draft, randomUUID(), draft.customers.map(c => ({
    ...c,
    items: c.items.map(item => ({ ...item, unit: '箱' })),
  })));
  const fishAfter = draft.customers[0].items.find(item => item.id === manualLineId);
  const shrimpAfter = draft.customers[0].items.find(item => item.id === manualCatalogLineId);
  assert.equal(fishAfter.unit, '箱');
  assert.equal(fishAfter.price, null, 'H1: 手改价行改单位且库内无对应单位价时必须清空旧价');
  assert.equal(fishAfter.priceSource, null);
  assert.equal(shrimpAfter.unit, '箱');
  assert.equal(shrimpAfter.price, '122.00', 'H1: 手改价行改单位后必须清旧价并重查熟客价/库内价');
  assert.equal(shrimpAfter.priceSource, 'customer_price');

  // 2. spoken 原话报价行：通过对话录入原话报价「袋 ¥20」，再将 unit 改为「箱」保存
  nextAgentReply = () => makeToolReply(['edit_draft', { operations: [
    { action: 'add', customer: '新客甲', product: '鱼卷', brand: '海味', specification: '500g', unit: '袋', quantity: '3', price: '20' },
    { action: 'add', customer: '新客甲', product: '虾丸', brand: '北禾', specification: '500g', unit: '袋', quantity: '2', price: '20' },
  ] }]);
  const spokenTurn = await agentPost(api, token, 'turns',
    agentInput(draft, '新客甲要鱼卷3袋每袋20元，虾丸2袋每袋20元'));
  assert.equal(spokenTurn.status, 202, JSON.stringify(spokenTurn.data));
  const spokenDone = await waitForAgent(api, token, spokenTurn.data.turnId);
  assert.equal(spokenDone.status, 'completed', JSON.stringify(spokenDone));
  draft = await read(api, token);
  const newShop = draft.customers.find(c => c.customer === '新客甲');
  assert.ok(newShop);
  assert.equal(newShop.items[0].priceSource, 'spoken');
  assert.equal(newShop.items[1].priceSource, 'spoken');

  // 仅修改 unit 袋 -> 箱，保留原 price 字段上传：服务端必须清掉原话袋价，鱼卷置 null、虾丸带出库内箱价 130.00
  draft = await putCustomers(api, token, draft, randomUUID(), draft.customers.map(c =>
    c.id === newShop.id ? { ...c, items: c.items.map(item => ({ ...item, unit: '箱' })) } : c));
  const newShopAfter = draft.customers.find(c => c.id === newShop.id);
  const spokenFish = newShopAfter.items.find(item => item.product === '鱼卷');
  const spokenShrimp = newShopAfter.items.find(item => item.product === '虾丸');
  assert.equal(spokenFish.price, null, 'H1: 原话报价行改单位无对应库内价必须清空旧价');
  assert.equal(spokenFish.priceSource, null);
  assert.equal(spokenShrimp.price, '130.00', 'H1: 原话报价行改单位命中货品库箱价时自动更新为库内箱价');
  assert.equal(spokenShrimp.priceSource, 'catalog');

  // 3. H5: 同款续截产生 pendingConflicts 后，仅修改该行 specification，过期图片冲突须自动清除
  const pngBase = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+lRJ0AAAAASUVORK5CYII=', 'base64');
  const uploadImg = async marker => {
    const bytes = Buffer.concat([pngBase, Buffer.from(`#h5-${marker}`)]);
    const created = await api.request('/v1/materials', { method: 'POST', token, body: materialInput(draft, bytes, randomUUID()) });
    assert.equal(created.status, 201);
    const id = created.data.material.id;
    const up = await api.request(`/v1/materials/${id}/chunks`, { method: 'PUT', token, chunk: bytes, offset: 0 });
    assert.equal(up.status, 200);
    return id;
  };
  const m1 = await uploadImg(1);
  nextImagePayload = { operations: [
    { action: 'add', customer: '冲突门店', product: '骨肉相连', brand: '', specification: '1kg', unit: '袋', quantity: '2', price: '' },
  ] };
  const img1 = await agentPost(api, token, 'turns', { ...agentInput(draft, ''), materialIds: [m1] });
  assert.equal(img1.status, 202);
  await waitForAgent(api, token, img1.data.turnId);
  draft = await read(api, token);

  const m2 = await uploadImg(2);
  nextImagePayload = { operations: [
    { action: 'add', customer: '冲突门店', product: '骨肉相连', brand: '', specification: '1kg', unit: '袋', quantity: '5', price: '' },
  ] };
  const img2 = await agentPost(api, token, 'turns', { ...agentInput(draft, ''), materialIds: [m2] });
  assert.equal(img2.status, 202);
  await waitForAgent(api, token, img2.data.turnId);
  draft = await read(api, token);
  const conflictShop = draft.customers.find(c => c.customer === '冲突门店');
  assert.equal(conflictShop.pendingConflicts?.length, 1, '续截同款不同数量应生成 pendingConflicts');
  const conflictLineId = conflictShop.pendingConflicts[0].lineId;

  // 仅修改 specification（1kg -> 2kg），保持 quantity 与 unit 不变：过期图片冲突须自动清理
  draft = await putCustomers(api, token, draft, randomUUID(), draft.customers.map(c =>
    c.id === conflictShop.id ? {
      ...c,
      items: c.items.map(item => item.id === conflictLineId ? { ...item, specification: '2kg' } : item),
    } : c));
  const conflictShopAfter = draft.customers.find(c => c.id === conflictShop.id);
  assert.equal(conflictShopAfter.items.find(item => item.id === conflictLineId).specification, '2kg');
  assert.equal(conflictShopAfter.pendingConflicts, undefined, 'H5: 修改规格后过期 pendingConflicts 必须自动清除');
});

test('7.3-fix P0-2 restores pending image conflicts on undo delete, keeps preview blocked, and rejects tampering on existing lines', async t => {
  const db = await isolatedDatabase(t);
  let nextImagePayload = { operations: [] };
  const imageModel = async (_image, hooks) => {
    hooks?.trace({ tool: 'extract_image', model: 'fixture-73-fix', outcome: 'stop', promptVersion: 's7d-image-v5', elapsedMs: 1 });
    return nextImagePayload;
  };
  const api = await start(db, undefined, undefined, imageModel, undefined,
    async () => ({ role: 'assistant', content: 'ok' }),
    async () => ({ draft: false, query: false, preview: false, answering: false }));
  const token = await login(api, 'a');
  let draft = await read(api, token);

  const pngBase = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+lRJ0AAAAASUVORK5CYII=', 'base64');
  const uploadImg = async marker => {
    const bytes = Buffer.concat([pngBase, Buffer.from(`#p02-${marker}`)]);
    const created = await api.request('/v1/materials', { method: 'POST', token, body: materialInput(draft, bytes, randomUUID()) });
    assert.equal(created.status, 201);
    const id = created.data.material.id;
    const up = await api.request(`/v1/materials/${id}/chunks`, { method: 'PUT', token, chunk: bytes, offset: 0 });
    assert.equal(up.status, 200);
    return id;
  };

  // 同店续截：先识别鱼卷 2 袋，再识别同款 5 袋形成待确认冲突
  const m1 = await uploadImg(1);
  nextImagePayload = { operations: [
    { action: 'add', customer: '老王餐饮', product: '鱼卷', brand: '', specification: '', unit: '袋', quantity: '2', price: '' },
  ] };
  const t1 = await agentPost(api, token, 'turns', { ...agentInput(draft, ''), materialIds: [m1] });
  assert.equal(t1.status, 202);
  await waitForAgent(api, token, t1.data.turnId);
  draft = await read(api, token);

  const m2 = await uploadImg(2);
  nextImagePayload = { operations: [
    { action: 'add', customer: '老王餐饮', product: '鱼卷', brand: '', specification: '', unit: '袋', quantity: '5', price: '' },
  ] };
  const t2 = await agentPost(api, token, 'turns', { ...agentInput(draft, ''), materialIds: [m2] });
  assert.equal(t2.status, 202);
  await waitForAgent(api, token, t2.data.turnId);
  draft = await read(api, token);

  const shop = draft.customers.find(c => c.customer === '老王餐饮');
  assert.equal(shop.pendingConflicts?.length, 1);
  const originalConflict = shop.pendingConflicts[0];
  const originalLine = shop.items[0];
  const originalMaterials = shop.sourceMaterialIds;

  // 1. 删除该行（门店随唯一行被删走，替换为占位客户）
  const emptyCust = { id: randomUUID(), customer: '', partyId: null, items: [
    { id: randomUUID(), product: '', brand: '', specification: '', unit: '箱', quantity: '', price: null },
  ] };
  draft = await putCustomers(api, token, draft, randomUUID(), [emptyCust]);
  assert.equal(draft.customers.some(c => c.id === shop.id), false);

  // 2. 撤销删除：带回被删行、sourceMaterialIds 与原 pendingConflicts
  draft = await putCustomers(api, token, draft, randomUUID(), [{
    id: shop.id,
    customer: shop.customer,
    partyId: shop.partyId ?? null,
    sourceMaterialIds: originalMaterials,
    pendingConflicts: [originalConflict],
    items: [originalLine],
  }]);
  const restored = draft.customers.find(c => c.id === shop.id);
  assert.equal(restored.pendingConflicts?.length, 1, 'P0-2: 撤销删除必须还原待确认图片冲突');
  assert.equal(restored.pendingConflicts[0].quantity, '5');

  // 预览必须继续拦截该图片冲突，绝不能按 2 袋直接放行出单
  const blockedPreview = await api.request('/v1/trips/preview', {
    method: 'POST', token,
    body: { draftId: draft.id, revision: draft.revision, requestId: randomUUID() },
  });
  assert.equal(blockedPreview.status, 400, JSON.stringify(blockedPreview.data));
  assert.equal(blockedPreview.data.error, 'invalid_draft');
  assert.match(blockedPreview.data.message, /图片数量冲突/);

  // 3. 安全守卫：对已存在行，客户端伪造或篡改 pendingConflicts 不得生效
  const forged = { ...originalConflict, id: randomUUID(), quantity: '99' };
  draft = await putCustomers(api, token, draft, randomUUID(), [{
    ...restored,
    pendingConflicts: [forged],
  }]);
  const afterTamper = draft.customers.find(c => c.id === shop.id);
  assert.equal(afterTamper.pendingConflicts?.length, 1);
  assert.equal(afterTamper.pendingConflicts[0].id, originalConflict.id, '已有行冲突严格继承服务端，忽略客户端篡改');
  assert.equal(afterTamper.pendingConflicts[0].quantity, '5');
});

test('7.3-fix P0-3 blocks hallucinated price on no-catalog text orders while preserving spoken quotes and bare price replies', async t => {
  const db = await isolatedDatabase(t);
  let nextAgentReply = () => ({ role: 'assistant', content: 'ok' });
  const agentModel = async () => nextAgentReply();
  const classify = async () => ({ draft: true, query: false, preview: false, answering: false });
  const api = await start(db, undefined, undefined, undefined, undefined, agentModel, classify);
  const token = await login(api, 'a');
  let draft = await read(api, token);

  // 1. 未导入货品库且无熟客价账号发「鱼卷5袋」，模型臆造 price: "5"（偷用数量 5）必须被清空为 null
  nextAgentReply = () => makeToolReply(['edit_draft', { operations: [
    { action: 'add', customer: '', product: '鱼卷', brand: '', specification: '', unit: '袋', quantity: '5', price: '5' },
  ] }]);
  const t1 = await agentPost(api, token, 'turns', agentInput(draft, '鱼卷5袋'));
  assert.equal(t1.status, 202, JSON.stringify(t1.data));
  const done1 = await waitForAgent(api, token, t1.data.turnId);
  assert.equal(done1.status, 'completed', JSON.stringify(done1));
  draft = await read(api, token);
  const fish = draft.customers[0].items.find(item => item.product === '鱼卷');
  assert.ok(fish);
  assert.equal(fish.quantity, '5');
  assert.equal(fish.price, null, 'P0-3: 无货品库账号发无报价订单时，臆造价 5 必须被清空为 null');
  assert.equal(fish.priceSource, null);

  // 校验控制层记录了 catalog.ungrounded_text_price_cleared 裁决码
  const toolEvents = (await db.admin.query(
    "SELECT payload FROM dispatch.agent_events WHERE turn_id = $1 AND kind = 'tool' ORDER BY seq", [t1.data.turnId],
  )).rows.map(row => row.payload);
  assert.ok(toolEvents.some(payload => payload.result?.decisions?.some(
    d => d.ruleId === 'catalog.ungrounded_text_price_cleared')), '应记录 catalog.ungrounded_text_price_cleared 裁决码');

  // 2. 纯数字回复「八十二」给唯一待补价行填价仍照常放行
  nextAgentReply = () => makeToolReply(['edit_draft', { operations: [
    { action: 'fill', target: 1, price: '82' },
  ] }]);
  const t2 = await agentPost(api, token, 'turns', agentInput(draft, '八十二'));
  assert.equal(t2.status, 202);
  const done2 = await waitForAgent(api, token, t2.data.turnId);
  assert.equal(done2.status, 'completed');
  draft = await read(api, token);
  assert.equal(draft.customers[0].items[0].price, '82', '单行纯数字补价「八十二」应照常通过');
  assert.equal(draft.customers[0].items[0].priceSource, 'spoken');

  // 3. 明确原话报价「老王要虾丸2袋每袋28元」照常落价
  nextAgentReply = () => makeToolReply(['edit_draft', { operations: [
    { action: 'add', customer: '老王', product: '虾丸', brand: '', specification: '', unit: '袋', quantity: '2', price: '28' },
  ] }]);
  const t3 = await agentPost(api, token, 'turns', agentInput(draft, '老王要虾丸2袋每袋28元'));
  assert.equal(t3.status, 202);
  const done3 = await waitForAgent(api, token, t3.data.turnId);
  assert.equal(done3.status, 'completed');
  draft = await read(api, token);
  const shrimp = draft.customers.find(c => c.customer === '老王')?.items.find(i => i.product === '虾丸');
  assert.equal(shrimp?.price, '28');
  assert.equal(shrimp?.priceSource, 'spoken');
});

test('7.3-fix P1 strips ungrounded image customer name from mixed-send text and keeps explicit mentions', async t => {
  const db = await isolatedDatabase(t);
  let nextImagePayload = { operations: [] };
  let nextAgentReply = () => ({ role: 'assistant', content: 'ok' });
  const imageModel = async (_image, hooks) => {
    hooks?.trace({ tool: 'extract_image', model: 'fixture-p1', outcome: 'stop', promptVersion: 's7d-image-v5', elapsedMs: 1 });
    return nextImagePayload;
  };
  const agentModel = async () => nextAgentReply();
  const classify = async () => ({ draft: true, query: false, preview: false, answering: false });
  const api = await start(db, undefined, undefined, imageModel, undefined, agentModel, classify);
  const token = await login(api, 'a');
  let draft = await read(api, token);

  const pngBase = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+lRJ0AAAAASUVORK5CYII=', 'base64');
  const uploadImg = async marker => {
    const bytes = Buffer.concat([pngBase, Buffer.from(`#p1-${marker}`)]);
    const created = await api.request('/v1/materials', { method: 'POST', token, body: materialInput(draft, bytes, randomUUID()) });
    assert.equal(created.status, 201);
    const id = created.data.material.id;
    const up = await api.request(`/v1/materials/${id}/chunks`, { method: 'PUT', token, chunk: bytes, offset: 0 });
    assert.equal(up.status, 200);
    return id;
  };

  // 1. 图中为「老王」，附文仅写「酸菜3件」，模型错填 add.customer = "老王" -> 服务端必须剥离为独立未命名客户
  const m1 = await uploadImg(1);
  nextImagePayload = { operations: [
    { action: 'add', customer: '老王', product: '水饺', brand: '', specification: '', unit: '箱', quantity: '2', price: '' },
  ] };
  nextAgentReply = () => makeToolReply(['edit_draft', { operations: [
    { action: 'add', customer: '老王', product: '酸菜', brand: '', specification: '', unit: '件', quantity: '3', price: '' },
  ] }]);
  const t1 = await agentPost(api, token, 'turns', { ...agentInput(draft, '酸菜3件'), materialIds: [m1] });
  assert.equal(t1.status, 202);
  const done1 = await waitForAgent(api, token, t1.data.turnId);
  assert.equal(done1.status, 'completed', JSON.stringify(done1));
  draft = await read(api, token);

  const wang = draft.customers.find(c => c.customer === '老王');
  const unnamed = draft.customers.find(c => !c.customer.trim());
  assert.equal(wang?.items.length, 1, 'P1: 酸菜不得串入同轮图片客户「老王」名下');
  assert.equal(wang?.items[0].product, '水饺');
  assert.equal(unnamed?.items.length, 1, 'P1: 无依据附文应拆入独立未命名客户');
  assert.equal(unnamed?.items[0].product, '酸菜');
  assert.equal(unnamed?.sourceTextExcerpt, '酸菜3件');

  const toolEvents = (await db.admin.query(
    "SELECT payload FROM dispatch.agent_events WHERE turn_id = $1 AND kind = 'tool' ORDER BY seq", [t1.data.turnId],
  )).rows.map(row => row.payload);
  assert.ok(toolEvents.some(payload => payload.result?.decisions?.some(
    d => d.ruleId === 'edit.ungrounded_image_customer')), '应记录 edit.ungrounded_image_customer 裁决码');

  // 2. 附文明确写「图1再加脆骨肠2袋」时，应保留归入同轮图片客户
  const m2 = await uploadImg(2);
  nextImagePayload = { operations: [
    { action: 'add', customer: '海悦居', product: '汤圆', brand: '', specification: '', unit: '箱', quantity: '1', price: '' },
  ] };
  nextAgentReply = () => makeToolReply(['edit_draft', { operations: [
    { action: 'add', customer: '海悦居', product: '脆骨肠', brand: '', specification: '', unit: '袋', quantity: '2', price: '' },
  ] }]);
  const t2 = await agentPost(api, token, 'turns', { ...agentInput(draft, '图1再加脆骨肠2袋'), materialIds: [m2] });
  assert.equal(t2.status, 202);
  const done2 = await waitForAgent(api, token, t2.data.turnId);
  assert.equal(done2.status, 'completed');
  draft = await read(api, token);
  const haiyue = draft.customers.find(c => c.customer === '海悦居');
  assert.deepEqual(haiyue?.items.map(i => i.product), ['汤圆', '脆骨肠'], '附文显式指代图1时应保留归入同轮图片客户');
});

// ---- 7.3 终审 Round-2 P0-4 / P1 定点修补回归 ----

test('7.3-fix R2-P0-4 validates spoken prices on POST /v1/text-orders even when catalog is empty', async t => {
  const db = await isolatedDatabase(t);
  let nextTextOutput = { operations: [] };
  const textModel = async () => nextTextOutput;
  const api = await start(db, undefined, textModel);
  const token = await login(api, 'a');
  let draft = await read(api, token);

  // 1. 无货品库账号调兜底文字录单接口传「老王要鱼卷5袋」，模型臆造 price: "5" 必须被清空为 null
  nextTextOutput = {
    operations: [
      { action: 'add', customer: '老王', product: '鱼卷', brand: '', specification: '', unit: '袋', quantity: '5', price: '5' },
    ],
  };
  const r1 = await api.request('/v1/text-orders', {
    method: 'POST', token,
    body: { draftId: draft.id, revision: draft.revision, requestId: randomUUID(), text: '老王要鱼卷5袋' },
  });
  assert.equal(r1.status, 200, JSON.stringify(r1.data));
  draft = r1.data.draft;
  const fish = draft.customers.find(c => c.customer === '老王')?.items.find(i => i.product === '鱼卷');
  assert.ok(fish);
  assert.equal(fish.quantity, '5');
  assert.equal(fish.price, null, 'R2-P0-4: 兜底文字录单无货品库时必须清空未报价的臆造单价');
  assert.equal(fish.priceSource, null);

  // 2. 明确报价「老王要虾丸2袋，每袋28元」照常保留单价 ¥28
  nextTextOutput = {
    operations: [
      { action: 'add', customer: '老王', product: '虾丸', brand: '', specification: '', unit: '袋', quantity: '2', price: '28' },
    ],
  };
  const r2 = await api.request('/v1/text-orders', {
    method: 'POST', token,
    body: { draftId: draft.id, revision: draft.revision, requestId: randomUUID(), text: '老王要虾丸2袋，每袋28元' },
  });
  assert.equal(r2.status, 200, JSON.stringify(r2.data));
  const shrimp = r2.data.draft.customers.find(c => c.customer === '老王')?.items.find(i => i.product === '虾丸');
  assert.equal(shrimp?.price, '28');
  assert.equal(shrimp?.priceSource, 'spoken');
});

test('7.3-fix R2-P1 validates customer ownership against explicit image index in multi-image mixed sends', async t => {
  const db = await isolatedDatabase(t);
  const imagePayloads = new Map();
  let nextAgentReply = () => ({ role: 'assistant', content: 'ok' });
  const imageModel = async (image, hooks) => {
    hooks?.trace({ tool: 'extract_image', model: 'fixture-r2-p1', outcome: 'stop', promptVersion: 's7d-image-v5', elapsedMs: 1 });
    const marker = Number(/#r2-p1-(\d+)$/.exec(image.content.toString('latin1'))?.[1] ?? 0);
    return imagePayloads.get(marker) ?? { operations: [] };
  };
  const agentModel = async () => nextAgentReply();
  const classify = async () => ({ draft: true, query: false, preview: false, answering: false });
  const api = await start(db, undefined, undefined, imageModel, undefined, agentModel, classify);
  const token = await login(api, 'a');
  let draft = await read(api, token);

  const pngBase = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+lRJ0AAAAASUVORK5CYII=', 'base64');
  const uploadImg = async marker => {
    const bytes = Buffer.concat([pngBase, Buffer.from(`#r2-p1-${marker}`)]);
    const created = await api.request('/v1/materials', { method: 'POST', token, body: materialInput(draft, bytes, randomUUID()) });
    assert.equal(created.status, 201);
    const id = created.data.material.id;
    const up = await api.request(`/v1/materials/${id}/chunks`, { method: 'PUT', token, chunk: bytes, offset: 0 });
    assert.equal(up.status, 200);
    return id;
  };

  // 1. 图1老王 + 图2小夏，附文「图1加酸菜3件」，模型错填 add.customer = "小夏" -> 必须剥离归入独立未命名客户并记录裁决码
  const m1 = await uploadImg(1);
  const m2 = await uploadImg(2);
  imagePayloads.set(1, { operations: [{ action: 'add', customer: '老王', product: '水饺', brand: '', specification: '', unit: '箱', quantity: '2', price: '' }] });
  imagePayloads.set(2, { operations: [{ action: 'add', customer: '小夏', product: '虾丸', brand: '', specification: '', unit: '袋', quantity: '1', price: '' }] });
  nextAgentReply = () => makeToolReply(['edit_draft', { operations: [
    { action: 'add', customer: '小夏', product: '酸菜', brand: '', specification: '', unit: '件', quantity: '3', price: '' },
  ] }]);
  const t1 = await agentPost(api, token, 'turns', { ...agentInput(draft, '图1加酸菜3件'), materialIds: [m1, m2] });
  assert.equal(t1.status, 202);
  const done1 = await waitForAgent(api, token, t1.data.turnId);
  assert.equal(done1.status, 'completed', JSON.stringify(done1));
  draft = await read(api, token);

  const xia1 = draft.customers.find(c => c.customer === '小夏');
  const unnamed1 = draft.customers.find(c => !c.customer.trim());
  assert.deepEqual(xia1?.items.map(i => i.product), ['虾丸'], 'R2-P1: 图1附文错填图2客户「小夏」时不得串入小夏名下');
  assert.deepEqual(unnamed1?.items.map(i => i.product), ['酸菜'], 'R2-P1: 错填图号客户应剥离归入独立未命名客户');
  const toolEvents1 = (await db.admin.query(
    "SELECT payload FROM dispatch.agent_events WHERE turn_id = $1 AND kind = 'tool' ORDER BY seq", [t1.data.turnId],
  )).rows.map(row => row.payload);
  assert.ok(toolEvents1.some(p => p.result?.decisions?.some(
    d => d.ruleId === 'edit.ungrounded_image_customer')), '应记录 edit.ungrounded_image_customer 裁决码');

  // 2. 图1老王 + 图2小夏，附文「图1加脆骨肠2袋」，模型正确填「老王」-> 归入老王
  const m3 = await uploadImg(3);
  const m4 = await uploadImg(4);
  imagePayloads.set(3, { operations: [{ action: 'add', customer: '老王', product: '鱼卷', brand: '', specification: '', unit: '袋', quantity: '2', price: '' }] });
  imagePayloads.set(4, { operations: [{ action: 'add', customer: '小夏', product: '馄饨', brand: '', specification: '', unit: '箱', quantity: '1', price: '' }] });
  nextAgentReply = () => makeToolReply(['edit_draft', { operations: [
    { action: 'add', customer: '老王', product: '脆骨肠', brand: '', specification: '', unit: '袋', quantity: '2', price: '' },
  ] }]);
  const t2 = await agentPost(api, token, 'turns', { ...agentInput(draft, '图1加脆骨肠2袋'), materialIds: [m3, m4] });
  assert.equal(t2.status, 202);
  const done2 = await waitForAgent(api, token, t2.data.turnId);
  assert.equal(done2.status, 'completed', JSON.stringify(done2));
  draft = await read(api, token);
  const wang2 = draft.customers.find(c => c.customer === '老王');
  assert.ok(wang2?.items.some(i => i.product === '脆骨肠'), 'R2-P1: 图1附文指向图1客户「老王」时应正常归入老王');

  // 3. 单图泛指「上面那家加汤圆2袋」仍照常放行
  const m5 = await uploadImg(5);
  imagePayloads.set(5, { operations: [{ action: 'add', customer: '海悦居', product: '春卷', brand: '', specification: '', unit: '箱', quantity: '1', price: '' }] });
  nextAgentReply = () => makeToolReply(['edit_draft', { operations: [
    { action: 'add', customer: '海悦居', product: '汤圆', brand: '', specification: '', unit: '袋', quantity: '2', price: '' },
  ] }]);
  const t3 = await agentPost(api, token, 'turns', { ...agentInput(draft, '上面那家加汤圆2袋'), materialIds: [m5] });
  assert.equal(t3.status, 202);
  const done3 = await waitForAgent(api, token, t3.data.turnId);
  assert.equal(done3.status, 'completed', JSON.stringify(done3));
  draft = await read(api, token);
  const haiyue = draft.customers.find(c => c.customer === '海悦居');
  assert.deepEqual(haiyue?.items.map(i => i.product), ['春卷', '汤圆'], 'R2-P1: 本轮仅1张图且附文含泛指时应照常放行');
});

test('7.2-1 image turns persist model.materialId and rawExtraction across applied, allSkipped and conflicts without leaking to client', { timeout: 60_000 }, async t => {
  const db = await isolatedDatabase(t);
  const png = await readFile(resolve(__dirname, '../fixtures/s7d-unpriced-order.png'));
  let nextImageOutput;
  const imageModel = async (_image, hooks) => {
    hooks.trace({ tool: 'extract_image', model: 'fixture-vision', outcome: 'received_json',
      promptVersion: 's7d-image-v4', elapsedMs: 18, inputTokens: 120, outputTokens: 32 });
    return nextImageOutput();
  };
  const api = await start(db, undefined, undefined, imageModel);
  const token = await login(api, 'a');
  const { rows: [account] } = await db.admin.query("SELECT id FROM dispatch.accounts WHERE identity_subject = 'a'");

  const catalog = new CatalogStore(db.admin);
  const csv = [catalogCsvColumns, ['P1', '1', '冻品', '安井鱼豆腐500g', '安井', '鱼豆腐', '500g', '单规格', '箱',
    '82.00', '在售', '已核实', '别名「鱼豆付」']].map(fields => fields.join(',')).join('\n');
  await catalog.importCsv('dev:a', csv);

  const uploadImage = async (draft, bytes) => {
    const begun = await api.request('/v1/materials', { method: 'POST', token, body: materialInput(draft, bytes, randomUUID()) });
    assert.equal(begun.status, 201, JSON.stringify(begun.data));
    const materialId = begun.data.material.id;
    const uploaded = await api.request(`/v1/materials/${materialId}/chunks`, { method: 'PUT', token, chunk: bytes, offset: 0 });
    assert.equal(uploaded.status, 200, JSON.stringify(uploaded.data));
    return materialId;
  };

  // 1. Applied image turn: alias rewritten by catalog in draft, rawExtraction keeps original alias & safely clips emoji at 80 chars
  const longEmojiProduct = '冻'.repeat(79) + '😀多出来';
  const expectedClippedProduct = '冻'.repeat(79) + '😀';
  let draft = await read(api, token);
  const materialId1 = await uploadImage(draft, png);
  nextImageOutput = () => ({
    operations: [
      { action: 'add', customer: '王记餐饮', product: '鱼豆付', brand: '安井', specification: '500g', quantity: '2', unit: '箱', price: '85' },
      { action: 'add', customer: '王记餐饮', product: longEmojiProduct, quantity: 1, unit: '袋', price: 38.5 },
    ],
    question: '',
  });
  const turn1 = await agentPost(api, token, 'turns', agentInput(draft, '', [materialId1]));
  assert.equal(turn1.status, 202, JSON.stringify(turn1.data));
  const done1 = await waitForAgent(api, token, turn1.data.turnId);
  assert.equal(done1.status, 'completed', JSON.stringify(done1));
  assert.equal(done1.events.some(event => event.kind === 'model' || event.kind === 'tool'), false,
    '客户端轮询不得包含内部 model/tool 事件');

  const after1 = await read(api, token);
  assert.equal(after1.customers[0].items[0].product, '鱼豆腐', '草稿应完成货品库对齐改写');

  const events1 = (await db.admin.query(
    'SELECT kind, payload FROM dispatch.agent_events WHERE account_id = $1 AND turn_id = $2 ORDER BY seq',
    [account.id, turn1.data.turnId])).rows;
  const model1 = events1.find(event => event.kind === 'model' && event.payload.tool === 'extract_image')?.payload;
  assert.ok(model1, JSON.stringify(events1));
  assert.equal(model1.materialId, materialId1);
  assert.equal(model1.model, 'fixture-vision');

  const tool1 = events1.find(event => event.kind === 'tool' && event.payload.name === 'import_image')?.payload;
  assert.ok(tool1, JSON.stringify(events1));
  assert.equal(tool1.result.outcome, 'applied');
  assert.equal(tool1.result.rawExtraction.operationCount, 2);
  assert.equal(tool1.result.rawExtraction.truncated, false);
  assert.equal(tool1.result.rawExtraction.operations[0].product, '鱼豆付', 'rawExtraction 应保留查表前原始品名');
  assert.equal(tool1.result.rawExtraction.operations[0].price, '85');
  assert.equal(tool1.result.rawExtraction.operations[1].product, expectedClippedProduct, '80 字符边界 emoji 须安全截断');
  assert.equal(tool1.result.rawExtraction.operations[1].quantity, '1', '7.4-1 数值 quantity 须在 rawExtraction 保留');
  assert.equal(tool1.result.rawExtraction.operations[1].price, '38.5', '7.4-1 数值 price 须在 rawExtraction 保留');

  // 2. allSkipped image turn: exact duplicate still persists rawExtraction
  draft = after1;
  const materialId2 = await uploadImage(draft, Buffer.concat([png, Buffer.from([1])]));
  nextImageOutput = () => ({
    operations: [
      { action: 'add', customer: '王记餐饮', product: '鱼豆腐', brand: '安井', specification: '500g', quantity: '2', unit: '箱' },
    ],
    question: '',
  });
  const turn2 = await agentPost(api, token, 'turns', agentInput(draft, '', [materialId2]));
  assert.equal(turn2.status, 202, JSON.stringify(turn2.data));
  const done2 = await waitForAgent(api, token, turn2.data.turnId);
  assert.equal(done2.status, 'completed', JSON.stringify(done2));
  assert.equal(done2.events.some(event => event.kind === 'model' || event.kind === 'tool'), false);
  const events2 = (await db.admin.query(
    'SELECT kind, payload FROM dispatch.agent_events WHERE account_id = $1 AND turn_id = $2 ORDER BY seq',
    [account.id, turn2.data.turnId])).rows;
  assert.equal(events2.find(e => e.kind === 'model' && e.payload.tool === 'extract_image')?.payload.materialId, materialId2);
  const tool2 = events2.find(e => e.kind === 'tool' && e.payload.name === 'import_image')?.payload;
  assert.equal(tool2.result.outcome, 'skipped');
  assert.equal(tool2.result.rawExtraction.operationCount, 1);
  assert.equal(tool2.result.rawExtraction.operations[0].product, '鱼豆腐');

  // 3. conflicts image turn: different quantity conflict still persists rawExtraction
  draft = await read(api, token);
  const materialId3 = await uploadImage(draft, Buffer.concat([png, Buffer.from([2])]));
  nextImageOutput = () => ({
    operations: [
      { action: 'add', customer: '王记餐饮', product: '鱼豆腐', brand: '安井', specification: '500g', quantity: '5', unit: '箱' },
    ],
    question: '',
  });
  const turn3 = await agentPost(api, token, 'turns', agentInput(draft, '', [materialId3]));
  assert.equal(turn3.status, 202, JSON.stringify(turn3.data));
  const done3 = await waitForAgent(api, token, turn3.data.turnId);
  assert.equal(done3.status, 'completed', JSON.stringify(done3));
  assert.equal(done3.events.some(event => event.kind === 'model' || event.kind === 'tool'), false);
  const events3 = (await db.admin.query(
    'SELECT kind, payload FROM dispatch.agent_events WHERE account_id = $1 AND turn_id = $2 ORDER BY seq',
    [account.id, turn3.data.turnId])).rows;
  const tool3 = events3.find(e => e.kind === 'tool' && e.payload.name === 'import_image')?.payload;
  assert.equal(tool3.result.outcome, 'applied');
  assert.equal(tool3.result.added, 0);
  assert.equal(tool3.result.conflicts, 1);
  assert.equal(tool3.result.rawExtraction.operationCount, 1);
  assert.equal(tool3.result.rawExtraction.operations[0].quantity, '5');

  // 4. repeated conflict image turn: already tracked in pendingConflicts -> outcome='issues' still persists rawExtraction
  draft = await read(api, token);
  const materialId4 = await uploadImage(draft, Buffer.concat([png, Buffer.from([3])]));
  nextImageOutput = () => ({
    operations: [
      { action: 'add', customer: '王记餐饮', product: '鱼豆腐', brand: '安井', specification: '500g', quantity: '5', unit: '箱' },
    ],
    question: '',
  });
  const turn4 = await agentPost(api, token, 'turns', agentInput(draft, '', [materialId4]));
  assert.equal(turn4.status, 202, JSON.stringify(turn4.data));
  const done4 = await waitForAgent(api, token, turn4.data.turnId);
  assert.equal(done4.status, 'completed', JSON.stringify(done4));
  const events4 = (await db.admin.query(
    'SELECT kind, payload FROM dispatch.agent_events WHERE account_id = $1 AND turn_id = $2 ORDER BY seq',
    [account.id, turn4.data.turnId])).rows;
  const tool4 = events4.find(e => e.kind === 'tool' && e.payload.name === 'import_image')?.payload;
  assert.equal(tool4.result.outcome, 'issues');
  assert.equal(tool4.result.conflicts, 1);
  assert.equal(tool4.result.rawExtraction.operationCount, 1);
  assert.equal(tool4.result.rawExtraction.operations[0].quantity, '5');
});

test('7.2-2 DraftStore.save records manual_diff only on real edits, deduplicates idempotent replays and hides it from client', { timeout: 60_000 }, async t => {
  const db = await isolatedDatabase(t);
  const api = await start(db, undefined, undefined, undefined, undefined,
    async () => makeToolReply(['edit_draft', { operations: [
      { action: 'add', customer: '王记餐饮', product: '鱼豆腐', quantity: '2', unit: '箱' },
      { action: 'add', customer: '王记餐饮', product: '虾滑', quantity: '3', unit: '袋' },
      { action: 'add', customer: '王记餐饮', product: '春卷', quantity: '1', unit: '箱' },
    ] }]),
    async () => ({ draft: true, preview: false, query: false, answering: false }));
  const token = await login(api, 'a');
  const { rows: [account] } = await db.admin.query("SELECT id FROM dispatch.accounts WHERE identity_subject = 'a'");

  let draft = await read(api, token);
  const aiTurn = await agentPost(api, token, 'turns', agentInput(draft, '王记餐饮两箱鱼豆腐三袋虾滑一箱春卷'));
  assert.equal(aiTurn.status, 202, JSON.stringify(aiTurn.data));
  const aiDone = await waitForAgent(api, token, aiTurn.data.turnId);
  assert.equal(aiDone.status, 'completed');

  const readManualDiffs = async () => (await db.admin.query(
    "SELECT seq, turn_id, payload FROM dispatch.agent_events WHERE account_id = $1 AND kind = 'manual_diff' ORDER BY seq",
    [account.id])).rows;
  assert.equal((await readManualDiffs()).length, 0);

  // 场景 1 & 3：改 1 行品名、删 1 行、手动补 1 行，且同一 requestId 幂等重放只写 1 条 manual_diff
  draft = await read(api, token);
  const customer = draft.customers[0];
  assert.equal(customer.items.length, 3);
  const [line1, line2] = customer.items;
  const manualAddedId = randomUUID();
  const editRequestId = randomUUID();
  const editBody = {
    requestId: editRequestId,
    revision: draft.revision,
    customers: [{
      ...customer,
      items: [
        { ...line1, product: '安井鱼豆腐' },
        { ...line2 },
        { id: manualAddedId, product: '手打牛肉丸', brand: '', specification: '500g', unit: '袋', quantity: '4', price: '35' },
      ],
    }],
  };
  const saved1 = await api.request(`/v1/drafts/${draft.id}`, { method: 'PUT', token, body: editBody });
  assert.equal(saved1.status, 200, JSON.stringify(saved1.data));
  const replayed = await api.request(`/v1/drafts/${draft.id}`, { method: 'PUT', token, body: editBody });
  assert.equal(replayed.status, 200, JSON.stringify(replayed.data));

  let diffs = await readManualDiffs();
  assert.equal(diffs.length, 1, '同 requestId 幂等重放不得重复写 manual_diff');
  assert.equal(diffs[0].turn_id, null);
  assert.equal(diffs[0].payload.fromRevision, draft.revision);
  assert.equal(diffs[0].payload.toRevision, saved1.data.draft.revision);
  assert.equal(diffs[0].payload.lastTurnId, aiTurn.data.turnId);
  assert.equal(diffs[0].payload.editedCount, 1);
  assert.equal(diffs[0].payload.deletedCount, 1);
  assert.equal(diffs[0].payload.addedCount, 1);
  assert.deepEqual(diffs[0].payload.editedFields, ['product']);
  assert.equal(diffs[0].payload.truncated, false);
  const editedChange = diffs[0].payload.changes.find(c => c.kind === 'edited');
  assert.deepEqual(editedChange.fields, [{ field: 'product', before: '鱼豆腐', after: '安井鱼豆腐' }]);
  assert.equal(diffs[0].payload.changes.find(c => c.kind === 'deleted')?.product, '春卷');
  assert.equal(diffs[0].payload.changes.find(c => c.kind === 'added')?.lineId, manualAddedId);

  // 场景 2：无实质字段变化的保存（重复保存相同内容 + 增删占位空行）不写噪音 manual_diff
  draft = saved1.data.draft;
  const noopSave = await api.request(`/v1/drafts/${draft.id}`, {
    method: 'PUT', token,
    body: {
      requestId: randomUUID(), revision: draft.revision,
      customers: [{
        ...draft.customers[0],
        items: [
          ...draft.customers[0].items,
          { id: randomUUID(), product: '', brand: '', specification: '', unit: '箱', quantity: '', price: null },
        ],
      }],
    },
  });
  assert.equal(noopSave.status, 200, JSON.stringify(noopSave.data));
  diffs = await readManualDiffs();
  assert.equal(diffs.length, 1, '仅增删占位空行或无实质变更不得写入 manual_diff');

  // 场景 4：仅把 price: null 补填为 82 记入 edited（仅含 price 字段）
  draft = noopSave.data.draft;
  const priceFill = await api.request(`/v1/drafts/${draft.id}`, {
    method: 'PUT', token,
    body: {
      requestId: randomUUID(), revision: draft.revision,
      customers: [{
        ...draft.customers[0],
        items: draft.customers[0].items.map(item => item.id === line2.id ? { ...item, price: '82' } : item),
      }],
    },
  });
  assert.equal(priceFill.status, 200, JSON.stringify(priceFill.data));
  diffs = await readManualDiffs();
  assert.equal(diffs.length, 2);
  assert.equal(diffs[1].payload.editedCount, 1);
  assert.deepEqual(diffs[1].payload.editedFields, ['price']);
  assert.deepEqual(diffs[1].payload.changes[0].fields, [{ field: 'price', before: null, after: '82' }]);

  // 客户端不可见守卫
  const conv = await api.request('/v1/agent/conversation', { token });
  assert.equal(conv.status, 200);
  assert.equal(JSON.stringify(conv.data).includes('manual_diff'), false);
  const polled = await api.request(`/v1/agent/turns/${aiTurn.data.turnId}/events?after=0`, { token });
  assert.equal(polled.status, 200);
  assert.equal(JSON.stringify(polled.data).includes('manual_diff'), false);
});

test('7.2-1/7.2-2 offline: summarizeRawImageExtraction and diffDraftLines handle numeric fields, UTF-16/NUL safety, and bounds', () => {
  const { summarizeRawImageExtraction } = require('../../code/server-dist/server/agent/runtime');
  const { diffDraftLines } = require('../../code/server-dist/server/drafts');

  assert.equal(summarizeRawImageExtraction(null), undefined);
  assert.equal(summarizeRawImageExtraction({}), undefined);
  const longEmoji = '冻'.repeat(79) + '😀多出来';
  const raw = summarizeRawImageExtraction({
    question: '请确认\0' + '问'.repeat(210),
    operations: [
      { customer: '王记', product: longEmoji, quantity: 3, price: 82.5, unit: '箱' },
      { product: '坏数\0品', quantity: NaN, price: Infinity },
      ...Array.from({ length: 65 }, (_, i) => ({ product: `货品${i + 1}`, quantity: '1', unit: '袋' })),
    ],
  });
  assert.equal(raw.operationCount, 67);
  assert.equal(raw.truncated, true);
  assert.equal(raw.operations.length, 64);
  assert.equal(raw.operations[0].product, '冻'.repeat(79) + '😀');
  assert.equal(raw.operations[0].quantity, '3');
  assert.equal(raw.operations[0].price, '82.5');
  assert.equal(raw.operations[1].product, '坏数品');
  assert.equal(raw.operations[1].quantity, undefined);
  assert.equal(raw.operations[1].price, undefined);
  assert.equal(raw.question.includes('\0'), false);
  assert.equal(Array.from(raw.question).length, 199);

  const lineA = { id: 'l1', product: '鱼豆腐', brand: '', specification: '', unit: '箱', quantity: '2', price: null, priceSource: null };
  const lineB = { id: 'l2', product: '春卷', brand: '', specification: '', unit: '箱', quantity: '1', price: '45', priceSource: 'catalog' };
  const placeholder = { id: 'l-empty', product: '', brand: '', specification: '', unit: '箱', quantity: '', price: null };
  const before = [{ id: 'c1', customer: '王记', items: [lineA, lineB] }];
  const noopAfter = [{ id: 'c1', customer: '王记', items: [lineA, lineB, placeholder] }];
  assert.equal(diffDraftLines(before, noopAfter).changes.length, 0);

  const after = [{
    id: 'c1', customer: '王记',
    items: [
      { ...lineA, product: longEmoji, price: '82', priceSource: 'manual' },
      { id: 'l3', product: '虾滑\0测试', brand: '', specification: '', unit: '袋', quantity: '4', price: '30' },
    ],
  }];
  const diff = diffDraftLines(before, after);
  assert.equal(diff.editedCount, 1);
  assert.equal(diff.deletedCount, 1);
  assert.equal(diff.addedCount, 1);
  assert.deepEqual(diff.editedFields, ['product', 'price']);
  assert.equal(diff.changes.find(c => c.kind === 'edited').fields[0].after, '冻'.repeat(79) + '😀');
  assert.equal(diff.changes.find(c => c.kind === 'added').product, '虾滑测试');
});
