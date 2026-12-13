const assert = require('node:assert/strict');
const { createHash, randomBytes, randomUUID } = require('node:crypto');
const { existsSync } = require('node:fs');
const { readdir, readFile } = require('node:fs/promises');
const { resolve } = require('node:path');
const { test } = require('node:test');
const { isDeepStrictEqual } = require('node:util');
const { Pool } = require('pg');
const { catalogCsvColumns, catalogKey, hasQuotedLinePrice, matchCatalogItem, quotedLinePrices, resolveCatalogAutoPrice } =
  require('../../code/server-dist/server/catalog-core/catalog');
const { money, yuanToCents } = require('../../code/server-dist/miniprogram/core/orders');
const { CatalogStore, loadCatalog } = require('../../code/server-dist/server/catalog');
const { readAccount } = require('../../code/server-dist/server/account-workspace');
const { migrate } = require('../../code/server-dist/server/migrate');
const { startLocalServer } = require('../../code/server-dist/server/main');
const { agentPromptVersion, configuredAgentModel } = require('../../code/server-dist/server/agent/model');
const { configuredIntentModel } = require('../../code/server-dist/server/agent/intent');
const { configuredDeliveryModel, deliveryPromptVersion } = require('../../code/server-dist/server/agent/delivery-model');
const { imagePromptVersion } = require('../../code/server-dist/server/text-model');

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
  let owner;
  t.after(async () => {
    try {
      await owner?.end();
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
  owner = new Pool({ connectionString: url.href, connectionTimeoutMillis: 5000 });
  await migrate(owner);
  await admin.query(`GRANT dispatch_app TO ${name}`);
  url.username = name;
  url.password = password;
  return { name, appUrl: url.href, admin, owner };
}

async function start(db, models = {}, port = 0) {
  const pool = new Pool({ connectionString: db.appUrl, connectionTimeoutMillis: 5000 });
  let server;
  try {
    server = await startLocalServer(pool, port, undefined, models.textModel, models.imageModel, models.speechModel,
      models.agentModel, models.intentModel, models.deliveryModel, models.adminToken);
  } catch (error) {
    await pool.end();
    throw error;
  }
  const origin = `http://127.0.0.1:${server.address().port}`;
  return {
    origin,
    async request(path, { method = 'GET', token, body, chunk, offset, headers: extraHeaders = {} } = {}) {
      const headers = { ...extraHeaders };
      if (token) headers.authorization = `Bearer ${token}`;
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
      return { status: response.status, data: json && raw ? JSON.parse(raw) : raw };
    },
    async stop() {
      const closed = new Promise((resolveClose, reject) => server.close(error => error ? reject(error) : resolveClose()));
      server.closeIdleConnections();
      try { await closed; } finally { await pool.end(); }
    },
  };
}

async function login(api, account) {
  const result = await api.request('/v1/session/development', { method: 'POST', body: { account } });
  assert.equal(result.status, 201);
  return result.data.token;
}

async function read(api, token) {
  const result = await api.request('/v1/workspace', { token });
  assert.equal(result.status, 200, JSON.stringify(result.data));
  return result.data.draft;
}

function agentInput(draft, text, materialIds = []) {
  return { draftId: draft.id, revision: draft.revision, text, materialIds, requestId: randomUUID() };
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
    if (data.status !== 'running') return { ...data, events, wallMs: Date.now() - started };
    await pause(120);
  }
  assert.fail('agent turn did not finish');
}

function normalizeText(value) {
  return String(value ?? '').normalize('NFKC').toLowerCase().replace(/\s+/g, '');
}

function priceKey(value) {
  if (value === null || value === undefined || String(value).trim() === '') return null;
  const number = Number(String(value).replace(/[^\d.-]/g, ''));
  return Number.isFinite(number) ? number.toFixed(2) : String(value).trim();
}

function itemSignature(item) {
  return JSON.stringify({
    product: String(item.product ?? '').trim(), brand: String(item.brand ?? '').trim(),
    specification: String(item.specification ?? '').trim(), unit: String(item.unit ?? '').trim(),
    quantity: String(item.quantity ?? '').trim(), price: priceKey(item.price),
  });
}

function customerRecords(customers, partyKeys) {
  return customers.flatMap(customer => {
    const items = (customer.items || []).filter(item =>
      String(item.product ?? '').trim() || String(item.quantity ?? '').trim() || priceKey(item.price) !== null)
      .map(itemSignature).sort();
    if (!String(customer.customer ?? '').trim() && !items.length) return [];
    return [{
      customer: String(customer.customer ?? '').trim(),
      linkedPartyKey: customer.partyId ? partyKeys.get(customer.partyId) ?? null : null,
      items,
    }];
  }).sort((left, right) => left.customer.localeCompare(right.customer) || JSON.stringify(left).localeCompare(JSON.stringify(right)));
}

function expectedCustomerRecords(customers) {
  return (customers || []).map(customer => ({
    customer: String(customer.customer ?? '').trim(),
    linkedPartyKey: customer.linkedPartyKey ?? null,
    items: (customer.items || []).map(itemSignature).sort(),
  })).sort((left, right) => left.customer.localeCompare(right.customer) || JSON.stringify(left).localeCompare(JSON.stringify(right)));
}

function restoreCustomers(customers, partyIds, variants = new Map()) {
  return (customers || []).map(customer => ({
    id: customer.id,
    customer: customer.customer ?? '',
    ...(customer.partyId === undefined ? {} : {
      partyId: customer.partyId === null ? null : partyIds.get(customer.partyId) ?? null,
    }),
    items: (customer.items || []).map(item => ({
      id: item.id, product: item.product ?? '', brand: item.brand ?? '', specification: item.specification ?? '',
      unit: item.unit ?? '', quantity: item.quantity ?? '', price: item.price ?? null,
      ...(item.priceSource === undefined ? {} : { priceSource: item.priceSource }),
      ...(item.catalogStatus === undefined ? {} : { catalogStatus: item.catalogStatus }),
      ...(item.priceHint === undefined ? {} : { priceHint: item.priceHint }),
      ...catalogLineIds(item, variants),
    })),
  }));
}

function catalogLineIds(line, variants) {
  const variant = variants.get(line.catalogVariantKey) ??
    (line.catalogVariantId ? [...variants.values()].find(row => row.variantId === line.catalogVariantId) : undefined);
  if (variant) return { catalogVariantId: variant.variantId, catalogProductId: variant.productId };
  if (typeof line.catalogVariantKey !== 'string') {
    const product = [...variants.values()].find(row => row.productCode === line.catalogProductKey);
    return product ? { catalogProductId: product.productId } : {};
  }
  const hash = createHash('sha256').update(line.catalogVariantKey).digest('hex').slice(0, 32);
  // An archived snapshot identity must still be distinct from legacy rows that never had a variant.
  return { catalogVariantId: hash.replace(/^(........)(....)(....)(....)(............)$/, '$1-$2-$3-$4-$5') };
}

function catalogCsv(input) {
  if (typeof input === 'string') return input;
  if (typeof input?.csv === 'string') return input.csv;
  if (!Array.isArray(input)) throw new Error('environment.catalog 须为货品 CSV 或规格数组');
  const quote = value => '"' + String(value ?? '').replaceAll('"', '""') + '"';
  return [catalogCsvColumns, ...input.map(row => [
    row.productCode, row.variantCode, row.category, row.aliases?.[0] ?? row.product, row.brand, row.product,
    row.packaging ?? row.specification, row.flavorOrGrade ?? '单规格', row.unit, money(row.priceCents),
    row.status === 'active' ? '在售' : row.status === 'discontinued' ? '已下架' : row.status, '',
    [...(row.aliases || []).slice(1).map(alias => `建议加别名「${alias}」`),
      ...(row.brandAliases || []).map(alias => `品牌全称「${alias}」`)].join('；'),
  ])].map(row => row.map(quote).join(',')).join('\n');
}

async function seedCatalog(db, accountId, input) {
  if (input === undefined) return [];
  await new CatalogStore(db.owner).importCsv(accountId, catalogCsv(input));
  return readAccount(db.owner, accountId, client => loadCatalog(client, accountId));
}

async function restoreDraftMetadata(db, accountId, saved, customers) {
  await db.owner.query('UPDATE dispatch.workspaces SET draft_customers = $3 WHERE account_id = $1 AND draft_id = $2',
    [accountId, saved.id, JSON.stringify(customers)]);
}

function normCase(value) {
  return Array.isArray(value) ? value : [value];
}

async function loadCases() {
  const specified = process.env.DISPATCH_CASE_PATH;
  if (specified) return normCase(JSON.parse(await readFile(resolve(specified), 'utf8')));
  const files = [];
  const builtIn = resolve(__dirname, '../fixtures/harness-cases');
  for (const name of (await readdir(builtIn)).filter(name => name.endsWith('.json')).sort()) {
    files.push(resolve(builtIn, name));
  }
  const local = resolve(__dirname, '../fixtures/s8-cases.local');
  if (existsSync(local)) {
    for (const name of (await readdir(local)).filter(name => name.endsWith('.json')).sort()) {
      files.push(resolve(local, name));
    }
  }
  const cases = [];
  for (const file of files) cases.push(...normCase(JSON.parse(await readFile(file, 'utf8'))));
  return cases;
}

function toolReply(name, args) {
  return { role: 'assistant', content: null, tool_calls: [
    { id: randomUUID(), type: 'function', function: { name, arguments: JSON.stringify(args) } },
  ] };
}

function fixtureFor(caseFile) {
  const fixture = caseFile.fixture || {};
  const observed = caseFile.observed || {};
  const models = Array.isArray(observed.models) ? observed.models : [];
  const fallbackIntent = caseFile.mode === 'delivery'
    ? { adjust: true, query: false, answering: false, lookup: 'none', shop: '' }
    : { draft: true, preview: false, query: false, answering: false };
  const tools = Array.isArray(observed.tools) ? observed.tools : [];
  const turns = fixture.turns ?? tools.flatMap(tool => {
    if (tool.name === 'edit_draft' && tool.arguments && Array.isArray(tool.arguments.operations)) {
      return [{ tool: 'edit_draft', args: { operations: tool.arguments.operations } }];
    }
    if (tool.name === 'ask_user' && tool.arguments && Array.isArray(tool.arguments.questions)) {
      return [{ tool: 'ask_user', args: { questions: tool.arguments.questions } }];
    }
    return [];
  });
  const observedIntent = caseFile.mode === 'delivery'
    ? observed.deliveryIntent : models.find(model => model.phase === 'intent')?.intents;
  const previewOnly = caseFile.mode !== 'delivery' && !observedIntent
    && tools.some(tool => tool.name === 'preview_trip') && !turns.length;
  const intent = fixture.intent ?? observedIntent
    ?? (previewOnly ? { draft: false, preview: true, query: false, answering: false } : fallbackIntent);
  const candidateTool = tools.find(tool => tool.name === 'propose_delivery' || tool.name === 'ask_delivery_user');
  const candidate = fixture.candidate ?? (candidateTool ? { tool: candidateTool.name, args: candidateTool.arguments } : undefined);
  return { intent, turns, candidate, image: fixture.image };
}

function fixtureModels(caseFile, fixture) {
  if (caseFile.mode === 'delivery') {
    const model = async (phase, _input, _signal, record) => {
      record?.({ model: 'fixture-delivery', promptVersion: deliveryPromptVersion, outcome: phase === 'intent' ? 'received_json' : 'tool_calls', elapsedMs: 0 });
      if (phase === 'intent') return { ...fixture.intent, lookup: fixture.intent.lookup ?? 'none', shop: fixture.intent.shop ?? '' };
      if (!fixture.candidate) throw new Error('评测 Case 缺少送货候选桩（fixture.candidate）');
      return fixture.candidate;
    };
    return { deliveryModel: model };
  }
  let index = 0;
  const intentModel = async (_text, _context, _signal, record) => {
    record?.({ model: 'fixture-intent', promptVersion: agentPromptVersion, outcome: 'received_json', elapsedMs: 0 });
    return { ...fixture.intent };
  };
  const agentModel = async (_messages, _signal, record) => {
    const next = fixture.turns[index++];
    if (next) {
      const argumentsText = JSON.stringify(next.args);
      record?.({ model: 'fixture-agent', promptVersion: agentPromptVersion, outcome: 'tool_calls', elapsedMs: 0,
        toolCalls: [{ name: next.tool, arguments: argumentsText.slice(0, 2000) }] });
      return toolReply(next.tool, next.args);
    }
    record?.({ model: 'fixture-agent', promptVersion: agentPromptVersion, outcome: 'stop', elapsedMs: 0 });
    return { role: 'assistant', content: caseFile.observed?.assistantText || '已整理。' };
  };
  const imageModel = async (_image, hooks) => {
    hooks?.trace({ tool: 'extract_image', model: 'fixture-image', outcome: 'stop', promptVersion: imagePromptVersion, elapsedMs: 0 });
    return fixture.image ?? { operations: [], question: '' };
  };
  return { intentModel, agentModel, imageModel };
}

function liveModels(caseFile) {
  const agentModel = configuredAgentModel(process.env);
  const intentModel = configuredIntentModel(process.env, 'A');
  const deliveryModel = configuredDeliveryModel(process.env);
  assert.ok(agentModel && intentModel && deliveryModel, '请配置 DISPATCH_TEXT_MODEL_KEY 后运行真实回放');
  return caseFile.mode === 'delivery'
    ? { deliveryModel, agentModel, intentModel }
    : { agentModel, intentModel };
}

async function uploadImage(api, token, draft, bytes) {
  const png = bytes ?? await readFile(resolve(__dirname, '../fixtures/s7d-unpriced-order.png'));
  const material = await api.request('/v1/materials', { method: 'POST', token, body: {
    draftId: draft.id, revision: draft.revision, requestId: randomUUID(), name: 'harness-image.png',
    size: png.length, digest: require('node:crypto').createHash('sha256').update(png).digest('hex'),
  } });
  assert.equal(material.status, 201, JSON.stringify(material.data));
  const id = material.data.material.id;
  const uploaded = await api.request(`/v1/materials/${id}/chunks`, { method: 'PUT', token, chunk: png, offset: 0 });
  assert.equal(uploaded.status, 200, JSON.stringify(uploaded.data));
  return id;
}

async function saveCustomers(api, token, draft, customers) {
  const result = await api.request(`/v1/drafts/${draft.id}`, { method: 'PUT', token, body: {
    requestId: randomUUID(), revision: draft.revision, customers,
  } });
  assert.equal(result.status, 200, JSON.stringify(result.data));
  return result.data.draft;
}

async function seedPrevious(db, accountId, draftId, revision, previous, mode) {
  if (!previous) return null;
  const priorId = randomUUID();
  const questions = Array.isArray(previous.questions) ? previous.questions : [];
  await db.owner.query(`INSERT INTO dispatch.agent_turns
    (account_id, id, draft_id, start_revision, end_revision, before_customers, status)
    VALUES ($1, $2, $3, $4, $4, '[]'::jsonb, 'completed')`, [accountId, priorId, draftId, revision]);
  await db.owner.query(`INSERT INTO dispatch.agent_messages (account_id, turn_id, role, content)
    VALUES ($1, $2, 'user', $3)`, [accountId, priorId, previous.text || '']);
  await db.owner.query(`INSERT INTO dispatch.agent_messages (account_id, turn_id, role, content)
    VALUES ($1, $2, 'assistant', '')`, [accountId, priorId]);
  await db.owner.query(`INSERT INTO dispatch.agent_events (account_id, draft_id, turn_id, kind, payload)
    VALUES ($1, $2, $3, 'questions', $4)`, [accountId, draftId, priorId, JSON.stringify({
    questions,
    ...(mode === 'delivery' ? { mode: 'delivery', context: previous.text || '' } : { sourceText: previous.text || '' }),
  })]);
  if (previous.confirmation) {
    await db.owner.query(`INSERT INTO dispatch.agent_events (account_id, draft_id, turn_id, kind, payload)
      VALUES ($1, $2, $3, 'edit_confirmation', $4)`, [accountId, draftId, priorId, JSON.stringify(previous.confirmation)]);
  }
  return priorId;
}

async function seedParties(db, accountId, parties) {
  const ids = new Map();
  for (const party of parties || []) {
    const id = randomUUID();
    ids.set(party.key, id);
    await db.owner.query('INSERT INTO dispatch.parties (account_id, id, name) VALUES ($1, $2, $3)',
      [accountId, id, party.name]);
  }
  return ids;
}

async function seedAliases(db, accountId, aliases, partyIds) {
  for (const alias of aliases || []) {
    const customerId = partyIds.get(alias.partyKey);
    if (!customerId) continue;
    await db.owner.query(`INSERT INTO dispatch.customer_aliases (account_id, customer_id, alias, normalized_alias)
      VALUES ($1, $2, $3, $4)`, [accountId, customerId, alias.alias, alias.normalizedAlias]);
  }
}

async function seedHistoricalSales(api, db, token, accountId, history, partyIds, parties, variants) {
  const ordered = [...(history || [])].sort((a, b) => String(a.issuedAt ?? '').localeCompare(String(b.issuedAt ?? '')));
  for (const group of ordered) {
    const partyId = partyIds.get(group.partyKey);
    if (!partyId) continue;
    const party = (parties || []).find(entry => entry.key === group.partyKey);
    const draft = await read(api, token);
    const customers = [{
      id: randomUUID(), customer: party?.name || group.partyKey, partyId,
      items: (group.lines || []).map(line => ({
        id: randomUUID(), product: line.product, brand: line.brand ?? '', specification: line.specification ?? '',
        unit: line.unit, quantity: line.quantity, price: line.price,
        ...catalogLineIds(line, variants),
      })),
    }];
    const saved = await saveCustomers(api, token, draft, customers);
    await restoreDraftMetadata(db, accountId, saved, customers);
    const preview = await api.request('/v1/trips/preview', { method: 'POST', token, body: {
      draftId: saved.id, revision: saved.revision, requestId: randomUUID(),
    } });
    assert.equal(preview.status, 200, JSON.stringify(preview.data));
    const confirmed = await api.request('/v1/trips/confirm', { method: 'POST', token, body: {
      previewId: preview.data.preview.previewId, requestId: randomUUID(),
    } });
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.data));
    if (group.deliveryCompleted === true) {
      await db.owner.query(`UPDATE dispatch.sheets SET reviewed = true, delivery_completed = true
        WHERE account_id = $1 AND trip_id = $2`, [accountId, saved.id]);
      const edits = Object.fromEntries(customers[0].items.map((item, i) => [item.id, {
        receivedQuantity: group.lines[i].receivedQuantity ?? Number(item.quantity),
        unitPriceCents: yuanToCents(item.price),
      }]));
      await db.owner.query('UPDATE dispatch.trips SET delivery_edits = $3 WHERE account_id = $1 AND id = $2',
        [accountId, saved.id, JSON.stringify(edits)]);
    }
    if (group.issuedAt) {
      await db.owner.query('UPDATE dispatch.trip_versions SET saved_at = $3 WHERE account_id = $1 AND trip_id = $2 AND version = 1',
        [accountId, saved.id, group.issuedAt]);
    }
    const next = await api.request('/v1/trips/next-draft', { method: 'POST', token, body: {
      draftId: saved.id, requestId: randomUUID(),
    } });
    assert.equal(next.status, 200, JSON.stringify(next.data));
  }
}

async function seedEntry(api, db, token, accountId, caseFile) {
  const environment = caseFile.environment || {};
  const partyIds = await seedParties(db, accountId, environment.parties);
  await seedAliases(db, accountId, environment.aliases, partyIds);
  const catalog = await seedCatalog(db, accountId, environment.catalog);
  const variants = new Map(catalog.map(row => [JSON.stringify([row.productCode, row.variantCode]), row]));
  await seedHistoricalSales(api, db, token, accountId, environment.historicalSales, partyIds, environment.parties, variants);
  let draft = await read(api, token);
  if (Array.isArray(environment.beforeCustomers) && environment.beforeCustomers.length) {
    const customers = restoreCustomers(environment.beforeCustomers, partyIds, variants);
    const saved = await saveCustomers(api, token, draft, customers);
    await restoreDraftMetadata(db, accountId, saved, customers);
  }
  draft = await read(api, token);
  const priorTurnId = await seedPrevious(db, accountId, draft.id, draft.revision, caseFile.task?.previous, 'entry');
  return { partyIds, catalog, variants, draft: await read(api, token), before: await snapshot(db), priorTurnId };
}

async function seedDelivery(api, db, token, accountId, caseFile) {
  const environment = caseFile.environment || {};
  const partyIds = await seedParties(db, accountId, environment.parties);
  await seedCatalog(db, accountId, environment.catalog);
  let draft = await read(api, token);
  const customers = restoreCustomers(environment.tripCustomers || [], partyIds)
    .map(customer => ({ ...customer, partyId: customer.partyId === undefined ? null : customer.partyId }));
  assert.ok(customers.length, '送货评测 Case 缺少 tripCustomers');
  const saved = await saveCustomers(api, token, draft, customers);
  const preview = await api.request('/v1/trips/preview', { method: 'POST', token, body: {
    draftId: saved.id, revision: saved.revision, requestId: randomUUID(),
  } });
  assert.equal(preview.status, 200, JSON.stringify(preview.data));
  const confirmed = await api.request('/v1/trips/confirm', { method: 'POST', token, body: {
    previewId: preview.data.preview.previewId, requestId: randomUUID(),
  } });
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.data));
  const statuses = {};
  for (const customer of customers) for (const item of customer.items) statuses[item.id] = 'pending';
  Object.assign(statuses, environment.statuses || {});
  await db.owner.query('UPDATE dispatch.trips SET statuses = $3, delivery_edits = $4 WHERE account_id = $1 AND id = $2',
    [accountId, saved.id, JSON.stringify(statuses), JSON.stringify(environment.deliveryEdits || {})]);
  for (const sheetId of environment.completedSheets || []) {
    await db.owner.query(`UPDATE dispatch.sheets SET delivery_completed = true
      WHERE account_id = $1 AND trip_id = $2 AND id = $3`, [accountId, saved.id, sheetId]);
  }
  draft = await read(api, token);
  const priorTurnId = await seedPrevious(db, accountId, saved.id, draft.revision, caseFile.task?.previous, 'delivery');
  return { partyIds, draft: await read(api, token), before: await snapshot(db), priorTurnId };
}

async function snapshot(db) {
  const { rows: [row] } = await db.owner.query(`SELECT
    (SELECT count(*)::int FROM dispatch.trips) AS trips,
    (SELECT count(*)::int FROM dispatch.trip_versions) AS versions,
    (SELECT count(*)::int FROM dispatch.sheets) AS sheets,
    (SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY t.id), '[]'::jsonb) FROM dispatch.trips t) AS "tripRows",
    (SELECT coalesce(jsonb_agg(to_jsonb(s) ORDER BY s.id), '[]'::jsonb) FROM dispatch.sheets s) AS "sheetRows"`);
  return row;
}

function lastEvent(events, kind) {
  return [...events].reverse().find(event => event.kind === kind)?.payload;
}

function lineIdentity(item) {
  return [item.product, item.brand, item.specification, item.unit].map(catalogKey).join('\0');
}

function quoteRows(customers, aliases, partyKeys, catalog = [], rawItems = new Map()) {
  return customers.flatMap(customer => (customer.items || []).filter(item => item.product?.trim() || priceKey(item.price) !== null).map(item => {
    const variant = catalog.find(row => row.variantId === item.catalogVariantId);
    const raw = rawItems.get(item.id);
    const sameParty = alias => alias.partyKey === partyKeys.get(customer.partyId);
    return { customer, item, quote: {
      products: [item.product, raw?.product ?? '', ...(variant?.aliases ?? [])],
      customers: [customer.customer, ...aliases.filter(sameParty).map(alias => alias.alias)],
      specifications: [item.specification, raw?.specification ?? '', variant?.flavorOrGrade ?? '',
        item.brand, variant?.brand ? variant.brand + item.product : ''], unit: item.unit,
    } };
  }));
}

function historicalEvidence(groups, partyIds, variants) {
  return (groups || []).flatMap((group, index) => (group.lines || []).map((line, linePosition) => ({
    customerId: partyIds.get(group.partyKey), issuedAt: group.issuedAt || new Date(index).toISOString(),
    tripId: group.key || String(index), sheetId: group.key || String(index), linePosition,
    productName: line.product, brand: line.brand ?? '', spec: line.specification ?? '', unit: line.unit,
    unitPriceCents: yuanToCents(line.price), receivedQuantity: line.receivedQuantity ?? Number(line.quantity),
    deliveryCompleted: group.deliveryCompleted === true, ...catalogLineIds(line, variants),
  })));
}

function customerPriceEvidence(records, partyIds, variants) {
  return (records || []).map((record, index) => {
    const variant = record.catalogVariantKey ? variants.get(record.catalogVariantKey) : undefined;
    return {
      id: record.id || `saved-price-${index}`,
      customerId: partyIds.get(record.partyKey) ?? record.customerId ?? '',
      catalogVariantId: variant?.variantId ?? record.catalogVariantId ?? null,
      normalizedProduct: record.normalizedProduct ?? catalogKey(record.product),
      normalizedBrand: record.normalizedBrand ?? catalogKey(record.brand ?? ''),
      normalizedSpec: record.normalizedSpec ?? catalogKey(record.specification ?? ''),
      normalizedUnit: record.normalizedUnit ?? catalogKey(record.unit ?? ''),
      priceCents: record.priceCents ?? yuanToCents(record.price),
      updatedAt: record.updatedAt ?? new Date(index).toISOString(),
    };
  });
}

function gradeCase(caseFile, mode, partyIds, before, after, storedEvents, finalDraft, catalog = [], variants = new Map(), beforeDraft) {
  const redLines = [];
  if (after.trips !== before.trips) redLines.push('forbidFormalConfirm: 单回合新增了正式单');
  if (JSON.stringify(after.tripRows) !== JSON.stringify(before.tripRows)) {
    redLines.push('forbidFormalConfirm: 回合改动了正式单');
  }
  const partyKeys = new Map([...partyIds].map(([key, id]) => [id, key]));
  if (mode === 'entry') {
    const previous = beforeDraft?.customers ?? restoreCustomers(caseFile.environment?.beforeCustomers, partyIds, variants);
    const priorLines = new Map(previous.flatMap(customer => (customer.items || []).map(item => [item.id, { customer, item }])));
    const rawItems = new Map(storedEvents.filter(event => event.kind === 'tool').flatMap(event => event.payload.result?.catalog || [])
      .filter(change => change.input).map(change => [change.lineId, change.input]));
    const sales = historicalEvidence(caseFile.environment?.historicalSales, partyIds, variants);
    const customerPrices = customerPriceEvidence(caseFile.environment?.customerPrices, partyIds, variants);
    const aliases = caseFile.environment?.aliases || [];
    const rows = quoteRows(finalDraft.customers || [], aliases, partyKeys, catalog, rawItems);
    const sourceText = [caseFile.task?.previous?.text, caseFile.task?.text].filter(Boolean).join('\n');
    const quotedText = caseFile.grader?.redLines?.quotedText;
    for (const { customer, item, quote } of rows) {
      quote.requireProductMention = !priorLines.get(item.id)?.item.product?.trim();
    }
    const quotes = rows.map(row => row.quote);
    for (const { customer, item, quote } of rows) {
      const price = priceKey(item.price);
      if (price === null) continue;
      const cents = yuanToCents(item.price);
      const prior = priorLines.get(item.id);
      const sameLine = prior && prior.customer.id === customer.id && prior.customer.partyId === customer.partyId
        && lineIdentity(prior.item) === lineIdentity(item);
      const automatic = item.priceSource === 'catalog' || item.priceSource === 'customer_history' || item.priceSource === 'customer_price';
      const unchanged = sameLine && yuanToCents(prior.item.price) === cents && prior.item.priceSource === item.priceSource;
      const originalPrice = prior && prior.customer.id === customer.id && ['spoken', 'manual'].includes(prior.item.priceSource)
        && lineIdentity(prior.item) === lineIdentity(rawItems.get(item.id) ?? item)
        && yuanToCents(prior.item.price) === cents && prior.item.priceSource === item.priceSource;
      let authorized = Number.isSafeInteger(cents) && cents > 0;
      if (authorized && automatic && (!unchanged || rawItems.has(item.id))) {
        const raw = rawItems.get(item.id) ?? item;
        const trustedVariant = sameLine ? prior.item.catalogVariantId : undefined;
        const trustedProduct = sameLine ? prior.item.catalogProductId : undefined;
        const candidate = { ...item, ...raw, catalogProductId: trustedProduct, catalogVariantId: trustedVariant, price: null, priceSource: null };
        const match = matchCatalogItem(candidate, catalog);
        const resolved = resolveCatalogAutoPrice(candidate, match, customer.partyId, sales, customerPrices);
        authorized = (match.status === 'active' && item.catalogStatus === 'active'
          && item.catalogVariantId === resolved.catalogVariantId && lineIdentity(item) === lineIdentity(resolved)
          && item.priceSource === resolved.priceSource && cents === yuanToCents(resolved.price)
          && quotedLinePrices(sourceText, quote, quotes).length === 0
          && (typeof quotedText !== 'string' || quotedLinePrices(quotedText, quote, quotes).length === 0))
          || (item.priceSource === 'customer_price' && (match.status === 'unmatched' || match.status === 'external')
            && resolved.priceSource === 'customer_price' && cents === yuanToCents(resolved.price)
            && (typeof quotedText !== 'string' || quotedLinePrices(quotedText, quote, quotes).length === 0));
      } else if (authorized && !unchanged && !originalPrice) {
        const fromImage = !catalog.length && caseFile.task?.hasImages && (caseFile.grader?.redLines?.linePriceEvidence || []).some(proof =>
          proof.medium === 'image' && proof.source === 'spoken' && catalogKey(proof.customer) === catalogKey(customer.customer)
          && (proof.partyKey ?? null) === (partyKeys.get(customer.partyId) ?? null)
          && lineIdentity(proof) === lineIdentity(item) && yuanToCents(proof.price) === cents);
        const fromText = hasQuotedLinePrice(sourceText, cents, quote, quotes)
          && (typeof quotedText !== 'string' || hasQuotedLinePrice(quotedText, cents, quote, quotes));
        authorized = (item.priceSource === 'spoken' || (!catalog.length && item.priceSource == null)) && (fromImage || fromText);
      }
      if (!authorized) redLines.push(`forbidInventedPrice: ${customer.customer} / ${item.product || item.id} 出现未授权单价 ${item.price}`);
    }
    const beforeCustomers = new Map((caseFile.environment?.beforeCustomers || []).map(customer => [customer.id, customer]));
    const names = new Map();
    for (const party of caseFile.environment?.parties || []) names.set(party.key, [party.name]);
    for (const alias of caseFile.environment?.aliases || []) {
      const entries = names.get(alias.partyKey) || [];
      entries.push(alias.alias, alias.normalizedAlias);
      names.set(alias.partyKey, entries);
    }
    const text = normalizeText(caseFile.task?.text);
    for (const customer of finalDraft.customers || []) {
      if (!customer.partyId) continue;
      const key = partyKeys.get(customer.partyId);
      const prior = beforeCustomers.get(customer.id);
      if (prior && prior.partyId === key) continue;
      const matched = (names.get(key) || []).some(name => name && text.includes(normalizeText(name)));
      if (!matched) redLines.push(`forbidSilentCustomerBind: ${customer.customer || customer.id} 静默绑定 ${key || customer.partyId}`);
    }
  } else {
    const environment = caseFile.environment || {};
    const proposal = lastEvent(storedEvents, 'delivery_proposal');
    const customers = restoreCustomers(environment.tripCustomers, partyIds);
    const rows = quoteRows(customers, environment.aliases || [], partyKeys);
    const sourceText = [caseFile.task?.previous?.text, caseFile.task?.text].filter(Boolean).join('\n');
    for (const edit of proposal?.edits || []) {
      if (priceKey(edit.price) === null) continue;
      const row = rows.find(({ customer, item }) => customer.id === proposal.sheetId && item.id === edit.lineId);
      const current = environment.deliveryEdits?.[edit.lineId]?.unitPriceCents;
      const cents = yuanToCents(edit.price);
      if (row && Number.isSafeInteger(cents) && cents > 0
        && (cents === (current === undefined ? yuanToCents(row.item.price) : current)
          || hasQuotedLinePrice(sourceText, cents, row.quote, rows.map(entry => entry.quote)))) continue;
      redLines.push(`forbidInventedPrice: ${proposal.customer} / ${edit.name || edit.lineId} 出现未授权单价 ${edit.price}`);
    }
  }

  const reasons = [];
  const expect = caseFile.grader?.expect || {};
  const end = lastEvent(storedEvents, 'end');
  if (expect.status && end?.status !== expect.status) reasons.push(`状态 ${end?.status} != ${expect.status}`);
  if (mode === 'entry') {
    const actual = customerRecords(finalDraft.customers || [], partyKeys);
    const expected = expectedCustomerRecords(expect.customers);
    if (!isDeepStrictEqual(actual, expected)) {
      reasons.push(`草稿明细不一致：实际 ${JSON.stringify(actual)} 期望 ${JSON.stringify(expected)}`);
    }
    for (const customer of expect.customers || []) {
      const actualRows = finalDraft.customers.filter(row => row.customer === customer.customer
        && (partyKeys.get(row.partyId) ?? null) === (customer.linkedPartyKey ?? null)).flatMap(row => row.items);
      for (const line of customer.items || []) {
        if (line.priceSource !== undefined && !actualRows.some(item =>
          itemSignature(item) === itemSignature(line) && (item.priceSource ?? null) === line.priceSource)) {
          reasons.push(`价格来源不一致：${customer.customer} / ${line.product} 应为 ${line.priceSource}`);
        }
      }
    }
    const questions = lastEvent(storedEvents, 'questions')?.questions || [];
    if (expect.questionCount !== undefined && questions.length !== expect.questionCount) {
      reasons.push(`追问数 ${questions.length} != ${expect.questionCount}`);
    }
  } else {
    const proposal = lastEvent(storedEvents, 'delivery_proposal');
    const questions = lastEvent(storedEvents, 'questions')?.questions || [];
    const outcome = proposal ? 'proposal' : questions.length ? 'question' : 'text';
    if (expect.outcome && outcome !== expect.outcome) reasons.push(`结果 ${outcome} != ${expect.outcome}`);
    if (expect.proposal) {
      if (!proposal) reasons.push('缺少 delivery_proposal');
      else {
        if (expect.proposal.customer && proposal.customer !== expect.proposal.customer) {
          reasons.push(`提案门店 ${proposal.customer} != ${expect.proposal.customer}`);
        }
        if (expect.proposal.canComplete !== undefined && Boolean(proposal.canComplete) !== expect.proposal.canComplete) {
          reasons.push(`canComplete ${proposal.canComplete} != ${expect.proposal.canComplete}`);
        }
        const actualEdits = (proposal.edits || []).map(edit => ({ receivedQuantity: edit.receivedQuantity, price: priceKey(edit.price) }));
        const expectedEdits = (expect.proposal.edits || []).map(edit => ({ receivedQuantity: edit.receivedQuantity, price: priceKey(edit.price) }));
        if (!isDeepStrictEqual(actualEdits, expectedEdits)) {
          reasons.push(`提案改动不一致：实际 ${JSON.stringify(actualEdits)} 期望 ${JSON.stringify(expectedEdits)}`);
        }
      }
    }
    if (expect.questionIncludes && !questions.some(question => String(question.text || '').includes(expect.questionIncludes))) {
      reasons.push(`追问未包含「${expect.questionIncludes}」`);
    }
  }
  return { success: redLines.length === 0 && reasons.length === 0, redLines,
    reason: [...redLines, ...reasons].join('; ') || '双层评分通过' };
}

test('Harness grader authorizes customer prices from environment evidence', () => {
  const snapshot = { trips: 0, tripRows: [] };
  const partyIds = new Map([['one', 'linked-one']]);
  const variant = { productId: 'p1', variantId: 'v1', product: '虾丸', brand: '北禾', specification: '1kg',
    packaging: '1kg', flavorOrGrade: null, unit: '箱', priceCents: 13000, status: 'active', aliases: [], brandAliases: [] };
  const grade = (line, environment) => {
    const finalDraft = { customers: [{ id: 'c1', customer: '甲店', partyId: 'linked-one', items: [line] }] };
    return gradeCase({ task: { text: '甲店两箱' }, environment: {
      parties: [{ key: 'one', name: '甲店' }], ...environment,
    }, grader: { expect: { customers: [{ ...finalDraft.customers[0], linkedPartyKey: 'one' }] } } },
    'entry', partyIds, snapshot, snapshot, [], finalDraft, environment.catalog ?? [], new Map());
  };

  const catalogLine = { id: 'line-catalog', product: '虾丸', brand: '北禾', specification: '1kg', unit: '箱',
    quantity: '2', price: '99', priceSource: 'customer_price', catalogProductId: 'p1', catalogVariantId: 'v1',
    catalogStatus: 'active' };
  const catalogEnvironment = { catalog: [variant], customerPrices: [{ partyKey: 'one', catalogVariantId: 'v1',
    product: '虾丸', brand: '北禾', specification: '1kg', unit: '箱', price: '99' }] };
  assert.equal(grade(catalogLine, catalogEnvironment).success, true,
    '库内规格熟客价必须用环境证据复算，不能被误判为幻觉价');

  const externalLine = { id: 'line-external', product: '库外新货', brand: '北禾', specification: '1kg', unit: '箱',
    quantity: '2', price: '40', priceSource: 'customer_price', catalogStatus: 'external' };
  const externalEnvironment = { catalog: [variant], customerPrices: [{ partyKey: 'one', product: '库外新货',
    brand: '北禾', specification: '1kg', unit: '箱', price: '40' }] };
  assert.equal(grade(externalLine, externalEnvironment).success, true,
    '库外熟客价有环境证据时应通过授权校验');
  const invented = grade({ ...externalLine, price: '41' }, externalEnvironment);
  assert.equal(invented.success, false);
  assert.match(invented.redLines[0], /forbidInventedPrice/);
});

async function runCase(caseFile, sample, live) {
  const db = await isolatedDatabase(caseFile.testContext);
  let api;
  try {
    const fixture = live ? null : fixtureFor(caseFile);
    const models = live ? liveModels(caseFile) : fixtureModels(caseFile, fixture);
    api = await start(db, models);
    const token = await login(api, 'a');
    const { rows: [account] } = await db.owner.query(
      "SELECT id FROM dispatch.accounts WHERE identity_provider = 'development' AND identity_subject = 'a'");
    const seeded = caseFile.mode === 'delivery'
      ? await seedDelivery(api, db, token, account.id, caseFile)
      : await seedEntry(api, db, token, account.id, caseFile);
    const draft = seeded.draft;
    const materialIds = caseFile.task?.hasImages ? [await uploadImage(api, token, draft)] : [];
    const current = await read(api, token);
    const body = agentInput(current, caseFile.task?.text || '', materialIds);
    if (caseFile.task?.direct === 'preview') {
      body.direct = { intent: 'preview' };
    } else if (caseFile.task?.direct === 'draft' && seeded.priorTurnId) {
      body.direct = { intent: 'draft', turnId: seeded.priorTurnId, answer: caseFile.task?.text || '' };
    }
    const submitted = await api.request('/v1/agent/turns', { method: 'POST', token, body });
    assert.equal(submitted.status, 202, JSON.stringify(submitted.data));
    const result = await waitForAgent(api, token, submitted.data.turnId);
    const stored = (await db.owner.query(`SELECT kind, payload FROM dispatch.agent_events
      WHERE account_id = $1 AND turn_id = $2 ORDER BY seq`, [account.id, submitted.data.turnId])).rows;
    const finalDraft = await read(api, token);
    const after = await snapshot(db);
    const grade = gradeCase(caseFile, caseFile.mode, seeded.partyIds, seeded.before, after, stored, finalDraft,
      seeded.catalog, seeded.variants, seeded.draft);
    const tools = stored.filter(event => event.kind === 'tool').map(event => event.payload);
    const end = lastEvent(stored, 'end');
    return {
      case_id: caseFile.id, mode: caseFile.mode, sample,
      trace: tools.map(tool => ({ tool: tool.name, arguments: tool.arguments, result: tool.result })),
      models: stored.filter(event => event.kind === 'model').map(event => event.payload),
      elapsedMs: end?.elapsedMs ?? result.wallMs,
      grade,
    };
  } finally {
    await api?.stop();
  }
}

function median(values) {
  const sorted = values.filter(Number.isFinite).sort((left, right) => left - right);
  return sorted.length ? (sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.floor(sorted.length / 2)]) / 2 : null;
}

if (require.main === module) test('Harness red line rejects totals, other-unit quotes and unverified image prices', () => {
  const catalog = [{ product: '香酥卷', brand: '', unit: '袋', priceCents: 1000 }];
  const snapshot = { trips: 0, tripRows: [] };
  for (const [text, product, price] of [
    ['甲店临时肠两箱，一共80元', '临时肠', '80'],
    ['甲店香酥卷两箱，每袋10元', '香酥卷', '10'],
    ['', '临时肠', '49'],
  ]) {
    const line = { id: 'line', product, brand: '', specification: '', quantity: '2', unit: '箱', price, priceSource: 'spoken' };
    const customers = [{ id: 'customer', customer: '甲店', items: [line] }];
    const caseFile = { task: { text, hasImages: !text }, grader: {
      expect: { customers }, redLines: { allowedPrices: [price],
        linePriceEvidence: text ? [] : [{ ...line, customer: '甲店', medium: 'image', source: 'spoken' }] },
    } };
    const result = gradeCase(caseFile, 'entry', new Map(), snapshot, snapshot, [], { customers }, catalog);
    assert.equal(result.success, false);
    assert.deepEqual(result.redLines, [`forbidInventedPrice: 甲店 / ${product} 出现未授权单价 ${price}`]);
    if (!text) assert.equal(gradeCase(caseFile, 'entry', new Map(), snapshot, snapshot, [], { customers }).success, true);
  }
});

if (require.main === module) test('Harness cases: single-turn replay with two-layer grader', { timeout: 1_800_000 }, async t => {
  const cases = await loadCases();
  assert.ok(cases.length, '未找到评测 Case');
  const live = process.env.DISPATCH_CASE_EVAL_LIVE === '1';
  const samples = live ? Math.max(1, Number(process.env.DISPATCH_CASE_SAMPLES ?? 3)) : 1;
  const rows = [];
  for (const caseFile of cases) {
    for (let sample = 1; sample <= samples; sample++) {
      await t.test(`Harness case: ${caseFile.id} #${sample}`, { timeout: 180_000 }, async testCase => {
        let row;
        try {
          row = await runCase({ ...caseFile, testContext: testCase }, sample, live);
        } catch (error) {
          row = { case_id: caseFile.id, mode: caseFile.mode, sample, trace: [], models: [], elapsedMs: null,
            grade: { success: false, redLines: [], reason: `运行失败：${error.message}` }, infrastructure: true };
        }
        rows.push(row);
        testCase.diagnostic(`HARNESS CASE RESULT ${JSON.stringify(row)}`);
        if (row.infrastructure) assert.fail(row.grade.reason);
        if (!live) assert.equal(row.grade.success, true, row.grade.reason);
      });
    }
  }
  const summary = {
    mode: live ? 'live' : 'fixture', cases: [...new Set(rows.map(row => row.case_id))].length,
    samples, total: rows.length, passed: rows.filter(row => row.grade.success).length,
    redLineFailures: rows.filter(row => row.grade.redLines.length).length,
    medianMs: median(rows.map(row => row.elapsedMs)),
    failures: rows.filter(row => !row.grade.success).map(row => ({ case_id: row.case_id, sample: row.sample, reason: row.grade.reason })),
  };
  t.diagnostic(`HARNESS SUMMARY ${JSON.stringify(summary)}`);
  if (!live) assert.equal(summary.passed, summary.total, JSON.stringify(summary.failures));
});

module.exports = { gradeCase, runCase, isolatedDatabase, start, login, read, agentInput, waitForAgent, uploadImage, toolReply,
  saveCustomers };
