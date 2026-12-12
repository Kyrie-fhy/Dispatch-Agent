const assert = require('node:assert/strict');
const { test } = require('node:test');
const {
  configuredSlowThresholdMs,
  createHttpLogger,
  extractPgCode,
  extractTopFrame,
  isHttpLogSilent,
  normalizeRoute,
} = require('../../code/server-dist/server/logger');
const { startLocalServer } = require('../../code/server-dist/server/main');

test('G6 logger: normalizeRoute strips query/hash and normalizes UUIDs, sheet keys, and sensitive segments', () => {
  const uuid1 = '550e8400-e29b-41d4-a716-446655440000';
  const uuid2 = '11111111-2222-3333-4444-555555555555';

  assert.equal(normalizeRoute('/healthz'), '/healthz');
  assert.equal(normalizeRoute('/'), '/');
  assert.equal(normalizeRoute(`/v1/drafts/${uuid1}`), '/v1/drafts/:id');
  assert.equal(normalizeRoute(`/v1/drafts/${uuid1}/conflicts/${uuid2}/resolve`), '/v1/drafts/:id/conflicts/:id/resolve');
  assert.equal(normalizeRoute('/v1/trips/preview'), '/v1/trips/preview');
  assert.equal(normalizeRoute('/v1/trips/confirm'), '/v1/trips/confirm');
  assert.equal(normalizeRoute('/v1/trips/next-draft'), '/v1/trips/next-draft');
  assert.equal(normalizeRoute(`/v1/trips/${uuid1}/turns`), '/v1/trips/:id/turns');
  assert.equal(
    normalizeRoute(`/v1/trips/${uuid1}/sheets/%E8%80%81%E7%8E%8B%E9%A4%90%E9%A5%AE/delivery/line?x=1`),
    '/v1/trips/:id/sheets/:sheetId/delivery/line',
  );
  assert.equal(normalizeRoute(`/v1/customers/${uuid1}/prices/${uuid2}?requestId=abc`), '/v1/customers/:id/prices/:id');
  assert.equal(normalizeRoute('/v1/customers/老王餐饮'), '/v1/customers/:id');
  assert.equal(normalizeRoute(`/v1/agent/turns/${uuid1}/events?after=12`), '/v1/agent/turns/:id/events');
  assert.equal(normalizeRoute(`/v1/materials/${uuid1}/content`), '/v1/materials/:id/content');
  assert.equal(normalizeRoute('/v1/catalog/search?q=安井水饺13800138000#frag'), '/v1/catalog/search');
  assert.equal(
    normalizeRoute(`/admin/api/accounts/${uuid1}/catalog/variants/${uuid2}`),
    '/admin/api/accounts/:id/catalog/variants/:id',
  );
  assert.equal(
    normalizeRoute(`/admin/api/accounts/${uuid1}/turns/${uuid2}/eval-case?catalog=1`),
    '/admin/api/accounts/:id/turns/:id/eval-case',
  );
  assert.equal(
    normalizeRoute(`/admin/api/accounts/${uuid1}/catalog/export.csv`),
    '/admin/api/accounts/:id/catalog/export.csv',
  );
  assert.equal(
    normalizeRoute(`/admin/api/activation-codes/${uuid1}/revoke`),
    '/admin/api/activation-codes/:id/revoke',
  );
  assert.equal(normalizeRoute('/v1/unknown/张记餐饮/13800138000'), '/v1/unknown/:redacted/:redacted');
  assert.ok(normalizeRoute(`/v1/${'a/'.repeat(120)}`).length <= 160);
});

test('G6 logger: extractTopFrame and extractPgCode redact message, paths, and phones while preserving SQLSTATE', () => {
  const err = new Error('duplicate key value violates unique constraint: 宏伟火锅 13800138000\nsecond line secret');
  err.name = 'DatabaseError';
  err.code = '23505';
  err.stack = [
    `DatabaseError: ${err.message}`,
    '    at handle (/Users/alice/workspace/Dispatch Agent/code/server-dist/server/main.js:420:15)',
    '    at Server.<anonymous> (/Users/alice/workspace/Dispatch Agent/code/server-dist/server/main.js:475:10)',
  ].join('\n');

  assert.equal(extractPgCode(err), '23505');
  assert.equal(extractPgCode({ code: 'ECONNREFUSED' }), undefined);
  assert.equal(extractPgCode({ code: 'not-a-pg-code' }), undefined);

  const frame = extractTopFrame(err, '/Users/alice/workspace/Dispatch Agent');
  assert.equal(frame, 'at handle (code/server-dist/server/main.js:420:15)');
  assert.equal(frame.includes('宏伟'), false);
  assert.equal(frame.includes('13800138000'), false);
  assert.equal(frame.includes('/Users/alice'), false);

  const externalErr = new Error('boom');
  externalErr.stack = 'Error: boom\n    at fn (/private/var/secret-home/app/foo.js:9:3?token=abc)';
  const extFrame = extractTopFrame(externalErr, '/other/cwd');
  assert.equal(extFrame, 'at fn (foo.js:9:3)');
  assert.equal(extFrame.includes('secret-home'), false);
  assert.equal(extFrame.includes('token=abc'), false);
});

test('G6 logger: silence and slow-threshold environment switches behave as configured', () => {
  assert.equal(isHttpLogSilent({}), false);
  assert.equal(isHttpLogSilent({ NODE_TEST_CONTEXT: 'child-v8' }), true);
  assert.equal(isHttpLogSilent({ NODE_TEST_CONTEXT: 'child-v8', DISPATCH_HTTP_LOG: '1' }), false);
  assert.equal(isHttpLogSilent({ DISPATCH_HTTP_LOG: '0' }), true);
  assert.equal(isHttpLogSilent({ DISPATCH_HTTP_LOG: 'silent' }), true);
  assert.equal(isHttpLogSilent({ DISPATCH_LOG_SILENT: '1' }), true);
  assert.equal(isHttpLogSilent({ DISPATCH_LOG_SILENT: '1', DISPATCH_HTTP_LOG: '1' }), true);

  assert.equal(configuredSlowThresholdMs({}), 1500);
  assert.equal(configuredSlowThresholdMs({ DISPATCH_LOG_SLOW_MS: '800' }), 800);
  assert.equal(configuredSlowThresholdMs({ DISPATCH_LOG_SLOW_MS: 'invalid' }), 1500);
});

test('G6 logger: startLocalServer logs structured JSON for 200, 4xx, slow warn, /admin, and 500 without altering HTTP responses or leaking secrets', async t => {
  let failHealthz = false;
  let throwOnConnect = false;
  const mockPool = {
    async query(sql) {
      if (sql.includes('pg_has_role')) return { rows: [{ permitted: true }] };
      if (sql.includes('SELECT id FROM dispatch.accounts')) return { rows: [] };
      if (sql.includes('SELECT 1 FROM dispatch.workspaces LIMIT 0')) {
        if (failHealthz) throw new Error('db down');
        return { rows: [] };
      }
      return { rows: [] };
    },
    async connect() {
      if (throwOnConnect) {
        const pgErr = new Error('duplicate key for 张记餐饮 13800138000 secret-body');
        pgErr.name = 'DatabaseError';
        pgErr.code = '23505';
        pgErr.detail = 'Key (phone)=(13800138000) already exists';
        throw pgErr;
      }
      throw new Error('unexpected connect');
    },
  };

  let fakeNow = 1000;
  let seq = 0;
  const lines = [];
  const records = [];
  const httpLogger = createHttpLogger({
    silent: false,
    slowThresholdMs: 1500,
    now: () => fakeNow,
    clock: () => '2026-12-12T15:00:00.000Z',
    idGenerator: () => `req0000${++seq}`,
    sink: (line, record) => {
      lines.push(line);
      records.push(record);
    },
  });

  const adminToken = 'test-admin-secret-token-123456';
  const server = await startLocalServer(
    mockPool,
    0,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    adminToken,
    undefined,
    { httpLogger },
  );
  t.after(() => new Promise(resolve => { server.closeAllConnections?.(); server.close(resolve); }));
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  // 1. Normal 200 GET /healthz
  const res200 = await fetch(`${baseUrl}/healthz?debug=老王13800138000`);
  assert.equal(res200.status, 200);
  assert.deepEqual(await res200.json(), { status: 'ready' });
  assert.equal(records.length, 1);
  assert.deepEqual(records[0], {
    ts: '2026-12-12T15:00:00.000Z',
    level: 'info',
    reqId: 'req00001',
    method: 'GET',
    route: '/healthz',
    status: 200,
    durationMs: 0,
  });

  // 2. Slow request (> 1500ms) -> level: "warn"
  let slowTick = 0;
  const slowRecords = [];
  const slowLogger = createHttpLogger({
    silent: false,
    slowThresholdMs: 1500,
    now: () => (slowTick++ === 0 ? 100 : 1750),
    clock: () => '2026-12-12T15:00:01.000Z',
    idGenerator: () => 'slow0001',
    sink: (_line, record) => slowRecords.push(record),
  });
  const slowServer = await startLocalServer(
    mockPool, 0, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    { httpLogger: slowLogger },
  );
  t.after(() => new Promise(resolve => { slowServer.closeAllConnections?.(); slowServer.close(resolve); }));
  const slowRes = await fetch(`http://127.0.0.1:${slowServer.address().port}/healthz`);
  assert.equal(slowRes.status, 200);
  assert.equal(slowRecords.length, 1);
  assert.equal(slowRecords[0].level, 'warn');
  assert.equal(slowRecords[0].durationMs, 1650);

  // 3. Expected 401 HttpError with sensitive headers, query, UUID, and body -> redacted + exact response preserved
  const draftUuid = '550e8400-e29b-41d4-a716-446655440000';
  const res401 = await fetch(`${baseUrl}/v1/drafts/${draftUuid}?q=宏伟火锅`, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer super-secret-bearer-token-should-not-log',
      Cookie: 'sid=secret-cookie-value',
    },
    body: JSON.stringify({ customer: '宏伟火锅', phone: '13800138000' }),
  });
  assert.equal(res401.status, 401);
  assert.deepEqual(await res401.json(), { error: 'session_required', message: '请先登录' });
  assert.equal(records.length, 2);
  assert.deepEqual(records[1], {
    ts: '2026-12-12T15:00:00.000Z',
    level: 'info',
    reqId: 'req00002',
    method: 'PUT',
    route: '/v1/drafts/:id',
    status: 401,
    durationMs: 0,
    errorCode: 'session_required',
  });
  assert.equal(lines[1].includes('super-secret'), false);
  assert.equal(lines[1].includes('secret-cookie'), false);
  assert.equal(lines[1].includes('宏伟'), false);
  assert.equal(lines[1].includes('13800138000'), false);
  assert.equal(lines[1].includes(draftUuid), false);

  // 4. /admin auth failure -> normalized route & zero admin token leak
  const resAdmin401 = await fetch(`${baseUrl}/admin/api/accounts/${draftUuid}/dashboard`, {
    headers: { Authorization: `Bearer wrong-${adminToken}` },
  });
  assert.equal(resAdmin401.status, 401);
  assert.deepEqual(await resAdmin401.json(), { error: 'admin_auth_required', message: '请输入正确的排障后台口令' });
  assert.equal(records[2].route, '/admin/api/accounts/:id/dashboard');
  assert.equal(records[2].errorCode, 'admin_auth_required');
  assert.equal(lines[2].includes(adminToken), false);

  // 5. Unhandled 500 error (PG DatabaseError) -> level: "error", pgCode, errorName, redacted topFrame, no PII/detail/message
  throwOnConnect = true;
  const res500 = await fetch(`${baseUrl}/v1/session/development`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ account: 'a' }),
  });
  assert.equal(res500.status, 500);
  assert.deepEqual(await res500.json(), { error: 'server_error', message: '服务暂时无法处理，请重试' });
  const errRecord = records[3];
  const errLine = lines[3];
  assert.equal(errRecord.level, 'error');
  assert.equal(errRecord.reqId, 'req00004');
  assert.equal(errRecord.method, 'POST');
  assert.equal(errRecord.route, '/v1/session/development');
  assert.equal(errRecord.status, 500);
  assert.equal(errRecord.errorCode, 'server_error');
  assert.equal(errRecord.errorName, 'DatabaseError');
  assert.equal(errRecord.pgCode, '23505');
  assert.ok(typeof errRecord.topFrame === 'string' && errRecord.topFrame.startsWith('at '));
  assert.equal(errLine.includes('张记餐饮'), false);
  assert.equal(errLine.includes('13800138000'), false);
  assert.equal(errLine.includes('secret-body'), false);
  assert.equal(errLine.includes('already exists'), false);

  // 6. Silent logger emits nothing
  const silentRecords = [];
  const silentLogger = createHttpLogger({
    env: { DISPATCH_HTTP_LOG: '0' },
    sink: (_line, record) => silentRecords.push(record),
  });
  const silentServer = await startLocalServer(
    mockPool, 0, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    { httpLogger: silentLogger },
  );
  t.after(() => new Promise(resolve => { silentServer.closeAllConnections?.(); silentServer.close(resolve); }));
  const resSilent = await fetch(`http://127.0.0.1:${silentServer.address().port}/healthz`);
  assert.equal(resSilent.status, 200);
  assert.equal(silentRecords.length, 0);

  // Sanity: all logged lines are valid single-line JSON
  for (const line of lines) {
    assert.equal(line.includes('\n'), false);
    assert.doesNotThrow(() => JSON.parse(line));
  }
});
