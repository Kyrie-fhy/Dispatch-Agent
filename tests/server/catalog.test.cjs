const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { test } = require('node:test');
const { Pool } = require('pg');
const { catalogCsvColumns, customerPriceKey, parseCatalogCsv, quotedLinePrices } = require('../../code/server-dist/server/catalog-core/catalog');
const { applyCatalogToDraft, CatalogStore, loadCatalog, suggestCatalogChoices } = require('../../code/server-dist/server/catalog');
const { readAccount } = require('../../code/server-dist/server/account-workspace');
const { prepareEdits } = require('../../code/server-dist/server/agent/edit');
const { setAccount, transaction } = require('../../code/server-dist/server/database');
const { MemoryStore, readCustomerPrices, readHistoricalSales } = require('../../code/server-dist/server/memory');
const { mergeOrder, sameOrSimilarProduct } = require('../../code/server-dist/server/text-orders');
const { configuredImageModel, imagePrompt, imagePromptVersion } = require('../../code/server-dist/server/text-model');
const { previewTrip } = require('../../code/server-dist/miniprogram/core/trips');
const {
  gradeCase, runCase, isolatedDatabase, start, login, read, agentInput, waitForAgent, uploadImage, toolReply, saveCustomers,
} = require('./harness-cases.test.cjs');

const original = [
  ['P1', '1', '冻品', '鲜味虾丸', '北禾', '虾丸', '1kg', '单规格', '箱', '130.00', '在售', '已核实', '包装印「虾圆仔」'],
  ['P2', '1', '冻品', '秋丰鸭血', '秋丰', '鸭血', '200g', '20盒/箱', '箱', '15', '在售', '已核实', ''],
  ['P3', '1', '冻品', '南原鸭血', '南原', '鸭血', '250g', '10盒/箱', '箱', '18', '已下架', '已核实', ''],
  ['P4', '1', '冻品', '星原卷', '星原', '香酥卷', '120g（原写120）', '单规格', '', '6', '在售', '已核实', ''],
  ['P5', '1', '冻品', '春蔬饺', '北禾', '春蔬饺', '500g', '荠菜猪肉', '箱', '55', '在售', '已核实', ''],
  ['P5', '2', '冻品', '春蔬饺', '北禾', '春蔬饺', '500g', '韭菜鸡蛋', '箱', '60', '在售', '已核实', ''],
  ['P6', '1', '冻品', '喻记馄饨', '喻记', '馄饨', '400g', '单规格', '箱', '64', '在售', '已核实', ''],
];
const csv = rows => [catalogCsvColumns, ...rows].map(row => row.join(',')).join('\n');
const variants = rows => parseCatalogCsv(csv(rows)).map(row => ({
  ...row, productId: row.productCode, variantId: row.productCode + '/' + row.variantCode,
}));
const item = (product, extra = {}) => ({
  id: randomUUID(), product, brand: '', specification: '', unit: '箱', quantity: '2', price: null, ...extra,
});
const canonical = (price, extra = {}) => item('虾丸', { brand: '北禾', specification: '1kg', price, ...extra });
const add = (customer, product, extra = {}) => ({ action: 'add', customer, product, unit: '箱', quantity: '2', ...extra });
const state = draft => draft.customers.flatMap(customer => customer.items).filter(line => line.product);
const post = (api, token, path, body) => api.request(path, { method: 'POST', token, body });
const stock = (api, token) => api.request('/v1/catalog/summary', { token });
const zero = { productCount: 0, variantCount: 0, activeVariantCount: 0, discontinuedVariantCount: 0, missingUnitVariantCount: 0 };
const orderOutput = operations => ({ operations, question: '' });
const draftWith = (...items) => ({ id: 'draft', revision: 1, customers: [{ id: 'customer', customer: '甲店', partyId: null, items }] });

async function confirmSale(api, token, customer, items, { completed = false, zeroReceipt = false, partyId = null } = {}) {
  const draft = await read(api, token);
  const saved = await saveCustomers(api, token, draft, [{ id: randomUUID(), customer, partyId, items }]);
  const preview = await post(api, token, '/v1/trips/preview', { draftId: saved.id, revision: saved.revision, requestId: randomUUID() });
  assert.equal(preview.status, 200, JSON.stringify(preview.data));
  const confirmed = await post(api, token, '/v1/trips/confirm', { previewId: preview.data.preview.previewId, requestId: randomUUID() });
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.data));
  if (completed) {
    const sheet = `/v1/trips/${saved.id}/sheets/${saved.customers[0].id}`;
    const result = await post(api, token, sheet + '/delivery/apply', {
      requestId: randomUUID(), version: 1, statusRevision: 0, complete: true,
      edits: zeroReceipt ? items.map(line => ({ lineId: line.id, receivedQuantity: 0, price: line.price })) : [],
    });
    assert.equal(result.status, 200, JSON.stringify(result.data));
    assert.equal(result.data.sheet.deliveryCompleted, true);
  }
  await nextTrip(api, token, saved.id);
  return saved.id;
}

async function nextTrip(api, token, draftId) {
  const result = await post(api, token, '/v1/trips/next-draft', { draftId, requestId: randomUUID() });
  assert.equal(result.status, 200, JSON.stringify(result.data));
}

async function runTurn(api, token, draft, text, materials) {
  const result = await post(api, token, '/v1/agent/turns', agentInput(draft, text, materials));
  assert.equal(result.status, 202, JSON.stringify(result.data));
  const end = await waitForAgent(api, token, result.data.turnId);
  assert.equal(end.status, 'completed', JSON.stringify(end));
  return result.data.turnId;
}

function waveBase64() {
  const buffer = Buffer.alloc(44 + 3200);
  buffer.write('RIFF', 0);
  buffer.writeUInt32LE(buffer.length - 8, 4);
  buffer.write('WAVEfmt ', 8);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(16000, 24);
  buffer.writeUInt32LE(32000, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36);
  buffer.writeUInt32LE(buffer.length - 44, 40);
  return buffer.toString('base64');
}

test('catalog migration, import, pricing and choices through isolated PostgreSQL and authenticated API', { timeout: 120_000 }, async t => {
  const db = await isolatedDatabase(t);
  const adminToken = 'catalog-case-export-test-token';
  const api = await start(db, {
    adminToken,
    textModel: async ({ text }) => orderOutput(text.includes('其他账号') ? [add('沙盒乙店', '虾圆仔')] : [add('沙盒甲店', '虾圆仔')]),
    imageModel: async () => orderOutput([add('图片店', '香酥卷'), add('图片店', '虾圆仔'), add('图片店', '南原鸭血')]),
    speechModel: async () => ({ text: '口述店要两箱鸭血。' }),
    intentModel: async () => ({ draft: true, query: false, preview: false, answering: false }),
    agentModel: async messages => {
      const { text } = JSON.parse(messages.at(-1).content);
      if (text.includes('称呼未匹配')) return toolReply('edit_draft', { operations: [
        add('称呼未匹配', '虾圆仔'), add('称呼未匹配', '春蔬饺', { specification: '荠菜猪肉', price: '47' }),
        add('称呼未匹配', '喻记馄饨'),
      ] });
      if (text.includes('临时冻品')) return toolReply('edit_draft', { operations: [
        add('口述店', '春蔬饺'), add('口述店', '临时冻品', { price: '22.50' }),
        add('口述店', '南原鸭血', { brand: '南原', price: '12.00' }),
      ] });
      if (text.includes('口述店')) return toolReply('edit_draft', { operations: [add('口述店', '鸭血')] });
      if (text.includes('冲突')) return toolReply('edit_draft', { operations: [add('沙盒甲店', '新虾丸')] });
      throw new Error('unexpected agent input');
    },
  }, Number(process.env.DISPATCH_API_PORT || 0));
  const app = new Pool({ connectionString: db.appUrl });
  try {
    const a = await login(api, 'a');
    const b = await login(api, 'b');
    const { rows: accounts } = await db.owner.query('SELECT id, identity_subject FROM dispatch.accounts');
    const accountA = accounts.find(row => row.identity_subject === 'a').id;
    const accountB = accounts.find(row => row.identity_subject === 'b').id;
    const catalog = new CatalogStore(db.owner);
    const list = account => readAccount(db.owner, account, client => loadCatalog(client, account));
    assert.equal((await stock(api)).status, 401);
    assert.deepEqual((await stock(api, a)).data, zero);
    assert.equal((await db.owner.query("SELECT 1 FROM dispatch.schema_migrations WHERE name = '012_catalog.sql'")).rowCount, 1);
    await assert.rejects(catalog.importCsv('dev:unknown', csv(original)), /未找到目标账号/);
    await assert.rejects(catalog.importCsv('dev:a', csv([...original, original[0]])), /重复/);

    const batch = await catalog.importCsv('dev:a', csv(original));
    const replay = await catalog.importCsv(accountA, Buffer.from(csv(original)));
    assert.deepEqual(replay, { ...batch, replayed: true });
    const first = await list(accountA);
    const [firstVariant] = first;
    assert.equal(firstVariant.priceCents, 13000);
    assert.deepEqual((await stock(api, a)).data, {
      productCount: 6, variantCount: 7, activeVariantCount: 6, discontinuedVariantCount: 1, missingUnitVariantCount: 1,
    });
    assert.deepEqual((await stock(api, b)).data, zero);
    const beforeB = await read(api, b);
    const noOp = await post(api, b, '/v1/text-orders', {
      draftId: beforeB.id, revision: beforeB.revision, requestId: randomUUID(), text: '其他账号两箱虾圆仔',
    });
    assert.equal(noOp.status, 200);
    assert.deepEqual(state(noOp.data.draft).map(line => [line.product, line.price, line.catalogStatus]), [['虾圆仔', null, undefined]]);
    const bBatch = await catalog.importCsv(accountB, csv([original[0]]));
    assert.notEqual(bBatch.importId, batch.importId);
    for (const table of ['catalog_imports', 'catalog_products', 'catalog_variants', 'catalog_aliases']) {
      const relation = 'dispatch.' + table;
      const runAs = (account, operation) => transaction(app, async client => {
        if (account) await setAccount(client, account);
        return operation(client);
      });
      assert.equal((await runAs(null, client => client.query(`SELECT * FROM ${relation}`))).rowCount, 0);
      const aRows = await runAs(accountA, client => client.query(`SELECT * FROM ${relation}`));
      const bRows = await runAs(accountB, client => client.query(`SELECT * FROM ${relation}`));
      assert.ok(aRows.rows.length && aRows.rows.every(row => row.account_id === accountA));
      assert.ok(bRows.rows.length && bRows.rows.every(row => row.account_id === accountB));
      for (const account of [null, accountA]) {
        // RLS hides rows of other accounts from UPDATE/DELETE, and rejects writes with a foreign account ID.
        assert.equal((await runAs(account, client => client.query(`DELETE FROM ${relation} WHERE account_id = $1`, [accountB]))).rowCount, 0);
        assert.equal((await runAs(account, client => client.query(
          `UPDATE ${relation} SET account_id = account_id WHERE account_id = $1`, [accountB]))).rowCount, 0);
        const row = aRows.rows[0];
        const columns = Object.keys(row);
        const foreignId = account ? accountB : accountA;
        await assert.rejects(runAs(account, client => client.query(
          `INSERT INTO ${relation} (${columns.join(', ')}) VALUES (${columns.map((_, index) => '$' + (index + 1)).join(', ')})`,
          columns.map(column => column === 'account_id' ? foreignId : row[column]))), { code: '42501' });
      }
    }

    const oldTrip = await confirmSale(api, a, '沙盒甲店', [canonical('125'), canonical('65', {
      product: '春蔬饺', specification: '500g·荠菜猪肉',
    })], { completed: true });
    const { rows: [party] } = await db.owner.query(
      "SELECT id FROM dispatch.parties WHERE account_id = $1 AND name = '沙盒甲店'", [accountA]);
    await confirmSale(api, a, '沙盒甲店', [canonical('91')], { partyId: party.id });
    await confirmSale(api, a, '沙盒甲店', [canonical('77')], { partyId: party.id, completed: true, zeroReceipt: true });

    let draft = await read(api, a);
    const spoken = await post(api, a, '/v1/text-orders', {
      draftId: draft.id, revision: draft.revision, requestId: randomUUID(), text: '沙盒甲店要两箱虾圆仔。',
    });
    assert.equal(spoken.status, 200, JSON.stringify(spoken.data));
    assert.deepEqual(state(spoken.data.draft).map(row => [row.product, row.price, row.priceSource]), [['虾丸', '125.00', 'customer_history']]);
    const legacyImage = await uploadImage(api, a, spoken.data.draft);
    const image = await post(api, a, '/v1/image-orders', {
      draftId: draft.id, revision: spoken.data.draft.revision, requestId: randomUUID(), materialId: legacyImage,
    });
    assert.equal(image.status, 200, JSON.stringify(image.data));
    assert.deepEqual(state(image.data.draft).slice(1).map(row => [row.product, row.price, row.catalogStatus]),
      [['香酥卷', null, 'unit_mismatch'], ['虾丸', '130.00', 'active'], ['鸭血', null, 'discontinued']]);

    await saveCustomers(api, a, image.data.draft, [{ id: randomUUID(), customer: '', items: [item('')] }]);
    draft = await read(api, a);
    const tinyPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jAD0AAAAASUVORK5CYII=', 'base64');
    const uploaded = await uploadImage(api, a, draft, tinyPng);
    const imageTurn = await runTurn(api, a, draft, '', [uploaded]);
    assert.deepEqual(state(await read(api, a)).map(row => row.price), [null, '130.00', null]);
    const { rows: imageEvents } = await db.owner.query(
      "SELECT payload FROM dispatch.agent_events WHERE account_id = $1 AND turn_id = $2 AND kind = 'tool'", [accountA, imageTurn]);
    assert.ok(imageEvents.some(row => row.payload.name === 'import_image' &&
      row.payload.result.catalog.some(change => change.status === 'discontinued')));

    await runTurn(api, a, await read(api, a), '称呼未匹配要两箱虾圆仔、两箱荠菜猪肉春蔬饺，饺子单价47元，两箱喻记馄饨。');
    draft = await read(api, a);
    const unresolved = draft.customers.find(customer => customer.customer === '称呼未匹配');
    assert.deepEqual(unresolved.items.map(line => [line.price, line.priceSource]),
      [['130.00', 'catalog'], ['47', 'spoken'], ['64.00', 'catalog']]);
    unresolved.items[2].price = '59';
    const manual = await saveCustomers(api, a, draft, draft.customers);
    const selected = manual.customers.find(customer => customer.id === unresolved.id);
    assert.equal(selected.items[2].priceSource, 'manual');
    const choice = { draftId: manual.id, revision: manual.revision, requestId: randomUUID(), draftCustomerId: selected.id };
    const linked = await post(api, a, '/v1/agent/customer-choice', { ...choice, choice: 'existing', customerId: party.id });
    assert.equal(linked.status, 200, JSON.stringify(linked.data));
    assert.deepEqual(linked.data.priceUpdates.map(update => [update.beforePrice, update.price, update.priceSource]),
      [['130.00', '125.00', 'customer_history']]);
    assert.match(linked.data.priceUpdates[0].text, /库内价 ¥130\.00 → 熟客价 ¥125\.00/);
    const chosenEvent = await db.owner.query(
      "SELECT 1 FROM dispatch.agent_events WHERE account_id = $1 AND payload->>'action' = 'customer-choice' AND payload->'priceUpdates'->0->>'price' = '125.00'",
      [accountA]);
    assert.equal(chosenEvent.rowCount, 1);
    const unlinked = await post(api, a, '/v1/agent/customer-choice', {
      ...choice, requestId: randomUUID(), revision: linked.data.revision, choice: 'unlink', spoken: '称呼未匹配',
    });
    assert.equal(unlinked.status, 200, JSON.stringify(unlinked.data));
    assert.deepEqual((await read(api, a)).customers.find(customer => customer.id === selected.id).items
      .map(line => [line.price, line.priceSource]), [['130.00', 'catalog'], ['47', 'spoken'], ['59', 'manual']]);

    draft = await read(api, a);
    const transcript = await api.request('/v1/agent/transcription', { method: 'POST', token: a,
      headers: { 'x-draft-id': draft.id, 'x-draft-revision': String(draft.revision) }, body: { wave: waveBase64() } });
    assert.equal(transcript.status, 200, JSON.stringify(transcript.data));
    await runTurn(api, a, draft, transcript.data.text);
    draft = await read(api, a);
    const pending = draft.customers.find(customer => customer.customer === '口述店');
    assert.deepEqual([pending.items[0].price, pending.items[0].catalogStatus], [null, 'ambiguous']);
    const memory = await api.request('/v1/agent/memory?draftId=' + draft.id, { token: a });
    assert.equal(memory.status, 200);
    const candidate = memory.data.catalogChoices.find(row => row.lineId === pending.items[0].id);
    assert.deepEqual(candidate.candidates.map(row => row.status), ['active', 'discontinued']);
    const pick = { draftId: draft.id, revision: draft.revision, draftCustomerId: pending.id, lineId: pending.items[0].id,
      requestId: randomUUID(), choice: 'variant', variantId: candidate.candidates[0].variantId };
    const [same1, same2] = await Promise.all([
      post(api, a, '/v1/agent/catalog-choice', pick), post(api, a, '/v1/agent/catalog-choice', pick),
    ]);
    assert.deepEqual(same1, same2);
    assert.equal(same1.status, 200, JSON.stringify(same1.data));
    assert.deepEqual([same1.data.item.brand, same1.data.item.price, same1.data.item.priceSource], ['秋丰', '15.00', 'catalog']);
    assert.equal((await post(api, a, '/v1/agent/catalog-choice', { ...pick, requestId: randomUUID() })).data.error, 'draft_changed');
    assert.equal((await post(api, b, '/v1/agent/catalog-choice', pick)).status, 409);

    const externalTurn = await runTurn(api, a, await read(api, a),
      '口述店两箱春蔬饺、临时冻品两箱每箱22.50元、南原鸭血两箱每箱12元。');
    draft = await read(api, a);
    const external = draft.customers.find(customer => customer.id === pending.id).items;
    assert.deepEqual(external.slice(1).map(line => [line.price, line.priceSource, line.catalogStatus]),
      [[null, null, 'ambiguous'], ['22.50', 'spoken', 'unmatched'], ['12.00', 'spoken', 'discontinued']]);
    const exported = await api.request(`/admin/api/accounts/${accountA}/turns/${externalTurn}/eval-case?catalog=1`,
      { token: adminToken });
    assert.equal(exported.status, 200);
    assert.equal(exported.data.environment.catalog.length, original.length);
    assert.ok(exported.data.grader.redLines.linePriceEvidence.some(proof => proof.product === '临时冻品'));
    const keep = { draftId: draft.id, revision: draft.revision, draftCustomerId: pending.id, lineId: external[1].id,
      requestId: randomUUID(), choice: 'external' };
    const kept = await post(api, a, '/v1/agent/catalog-choice', keep);
    assert.equal(kept.status, 200, JSON.stringify(kept.data));
    assert.deepEqual([kept.data.item.product, kept.data.item.catalogStatus, kept.data.item.price], ['春蔬饺', 'external', null]);

    const oldSnapshots = () => db.owner.query(`SELECT
      (SELECT jsonb_agg(to_jsonb(v) ORDER BY v.version) FROM dispatch.trip_versions v WHERE account_id=$1 AND trip_id=$2) AS versions,
      (SELECT jsonb_agg(to_jsonb(p) ORDER BY p.id) FROM dispatch.trip_previews p WHERE account_id=$1 AND draft_id=$2) AS previews`,
    [accountA, oldTrip]).then(result => result.rows);
    const snapshots = await oldSnapshots();
    const updated = original.filter(row => row[0] !== 'P6').map(row => row.map((value, index) => {
      if (row[0] === 'P1' && index === 12) return '包装印「新虾丸」';
      if (row[0] === 'P1' && index === 9) return '139.90';
      if (row[0] === 'P4' && index === 8) return '袋';
      if (row[0] === 'P2' && index === 10) return '已下架';
      return value;
    }));
    const independent = await Promise.all([
      catalog.importCsv(accountA, csv(updated)), catalog.importCsv(accountA, csv(updated)),
    ]);
    assert.equal(independent[0].importId, independent[1].importId);
    assert.deepEqual(independent.map(row => row.replayed).sort(), [false, true]);
    assert.equal((await catalog.importCsv(accountA, csv(original))).importId, batch.importId);
    const after = await list(accountA);
    assert.equal(after[0].variantId, firstVariant.variantId);
    assert.equal(after[0].productId, firstVariant.productId);
    assert.equal(after[0].priceCents, 13990);
    assert.ok(after[0].aliases.includes('新虾丸'));
    assert.ok(!after[0].aliases.includes('虾圆仔'));
    assert.equal(after.find(row => row.productCode === 'P4').unit, '袋');
    assert.equal(after.find(row => row.productCode === 'P2').status, 'discontinued');
    assert.equal(after.some(row => row.productCode === 'P6'), false);
    assert.equal((await list(accountB))[0].priceCents, 13000);
    assert.deepEqual(await oldSnapshots(), snapshots);

    await confirmSale(api, a, '沙盒甲店', [canonical('123'), canonical('124')], { partyId: party.id, completed: true });
    await runTurn(api, a, await read(api, a), '沙盒甲店要两箱新虾丸，冲突测试。');
    const [pendingPrice] = state(await read(api, a));
    assert.equal(pendingPrice.price, null);
    assert.match(pendingPrice.priceHint, /多个成交价/);
  } finally {
    await Promise.all([api.stop(), app.end()]);
  }
});

test('explicit customer prices persist across drafts, stay account scoped and can restore the catalog price', { timeout: 60_000 }, async t => {
  const db = await isolatedDatabase(t);
  const adminToken = 'customer-price-catalog-test-token';
  const api = await start(db, {
    adminToken,
    intentModel: async () => ({ draft: true, query: false, preview: false, answering: false }),
    agentModel: async messages => {
      const { text } = JSON.parse(messages.at(-1).content);
      if (text.includes('单价改成18元')) {
        return toolReply('edit_draft', { operations: [{ action: 'update', target: 1, price: '18' }] });
      }
      const unit = text.includes('件') ? '件' : '袋';
      const product = text.includes('试销糕') ? '试销糕' : '虾丸';
      const price = text.includes('每件109元') ? '109' : undefined;
      return toolReply('edit_draft', { operations: [add('记价店', product, { unit, quantity: '1', price })] });
    },
  }, Number(process.env.DISPATCH_API_PORT || 0));
  const app = new Pool({ connectionString: db.appUrl });
  try {
    const a = await login(api, 'a');
    const b = await login(api, 'b');
    const { rows: accounts } = await db.owner.query('SELECT id, identity_subject FROM dispatch.accounts');
    const accountA = accounts.find(row => row.identity_subject === 'a').id;
    const accountB = accounts.find(row => row.identity_subject === 'b').id;
    await new CatalogStore(db.owner).importCsv(accountA, csv([original[0]]));
    await confirmSale(api, a, '记价店', [canonical('125')], { completed: true });
    await confirmSale(api, b, '记价店', [item('试销糕', { unit: '袋', price: '17' })], { completed: true });
    const { rows: parties } = await db.owner.query('SELECT account_id, id FROM dispatch.parties WHERE name = $1', ['记价店']);
    const partyA = parties.find(row => row.account_id === accountA).id;
    const partyB = parties.find(row => row.account_id === accountB).id;
    assert.equal((await db.owner.query("SELECT 1 FROM dispatch.schema_migrations WHERE name = '014_customer_prices.sql'")).rowCount, 1);
    const path = '/v1/agent/customer-price';
    const command = (draft, customer, line, changes) => ({
      requestId: randomUUID(), draftId: draft.id, revision: draft.revision,
      draftCustomerId: customer.id, lineId: line.id, ...changes,
    });
    const expectedError = async (result, status, code) => {
      const response = await result;
      assert.equal(response.status, status, JSON.stringify(response.data));
      assert.equal(response.data.error, code);
    };
    const memory = (token, draft) => api.request('/v1/agent/memory?draftId=' + draft.id, { token });
    const preview = (token, draft) => post(api, token, '/v1/trips/preview', {
      draftId: draft.id, revision: draft.revision, requestId: randomUUID(),
    });
    const confirm = (token, previewId) => post(api, token, '/v1/trips/confirm', { previewId, requestId: randomUUID() });
    const clear = (token, current) => saveCustomers(api, token, current, [{
      id: randomUUID(), customer: '', items: [item('', { unit: '', quantity: '' })],
    }]);

    await runTurn(api, a, await read(api, a), '记价店虾丸1件');
    let draft = await read(api, a);
    let [customer] = draft.customers;
    let [line] = customer.items;
    assert.equal(customer.partyId, partyA);
    assert.deepEqual([line.unit, line.price, line.priceSource, line.priceHint],
      ['箱', '125.00', 'customer_history', '原报「件」已按「箱」匹配']);
    assert.deepEqual((await memory(a, draft)).data.catalogPrices, [{
      draftCustomerId: customer.id, lineId: line.id, variantId: line.catalogVariantId,
      priceCents: 13000, unit: '箱', status: 'active',
    }]);
    const unresolved = { id: randomUUID(), customer: '待关联店', items: [item('试销糕')] };
    draft = await saveCustomers(api, a, draft, [...draft.customers, unresolved]);
    await expectedError(post(api, a, path, command(draft, unresolved, unresolved.items[0], {
      unitPriceCents: 9900, rememberRegular: true,
    })), 409, 'customer_not_linked');
    assert.equal((await db.owner.query('SELECT count(*)::int AS count FROM dispatch.parties')).rows[0].count, parties.length);
    draft = await saveCustomers(api, a, draft, [customer]);
    const oldPreview = (await preview(a, draft)).data.preview.previewId;

    const remember = command(draft, customer, line, { unitPriceCents: 9900, rememberRegular: true });
    for (const changes of [
      { forgetRegular: true }, { rememberRegular: 'true' },
      { unitPriceCents: 0 }, { unitPriceCents: 3.5 }, { unitPriceCents: Number.MAX_SAFE_INTEGER + 1 },
    ]) {
      await expectedError(post(api, a, path, { ...remember, ...changes }), 400, 'invalid_customer_price');
    }
    await expectedError(post(api, a, path, { ...remember, lineId: 'missing-line' }), 404, 'draft_line_not_found');
    const runningId = randomUUID();
    await db.owner.query(`
      INSERT INTO dispatch.agent_turns (account_id, id, draft_id, start_revision, end_revision, before_customers, status)
      VALUES ($1, $2, $3, $4, $4, '[]', 'running')
    `, [accountA, runningId, draft.id, draft.revision]);
    await expectedError(post(api, a, path, remember), 429, 'agent_busy');
    await db.owner.query('DELETE FROM dispatch.agent_turns WHERE account_id = $1 AND id = $2', [accountA, runningId]);
    const saved = await post(api, a, path, remember);
    assert.equal(saved.status, 200, JSON.stringify(saved.data));
    assert.deepEqual([saved.data.revision, saved.data.remembered, saved.data.item.price, saved.data.item.priceSource, saved.data.item.priceHint],
      [draft.revision + 1, true, '99.00', 'customer_price', line.priceHint]);
    assert.match(saved.data.priceUpdates[0].text, /熟客价 ¥99\.00/);
    assert.deepEqual(await post(api, a, path, remember), saved);
    await expectedError(post(api, a, path, { ...remember, unitPriceCents: 9800 }), 409, 'request_conflict');
    await expectedError(post(api, a, path, { ...remember, requestId: randomUUID() }), 409, 'draft_changed');
    assert.equal((await confirm(a, oldPreview)).status, 409);

    const [record] = await readAccount(app, accountA, client => readCustomerPrices(client, accountA, [partyA]));
    assert.equal(record.catalogVariantId, line.catalogVariantId);
    assert.equal(record.priceCents, 9900);
    assert.deepEqual(await readAccount(app, accountB, client => readCustomerPrices(client, accountA, [partyA])), []);
    await transaction(app, async client => {
      await setAccount(client, accountB);
      assert.equal((await client.query('SELECT 1 FROM dispatch.customer_prices')).rowCount, 0);
      assert.equal((await client.query('DELETE FROM dispatch.customer_prices WHERE id = $1', [record.id])).rowCount, 0);
    });
    const updated = await post(api, a, path, {
      ...remember, requestId: randomUUID(), revision: saved.data.revision, unitPriceCents: 9800,
    });
    assert.equal(updated.status, 200, JSON.stringify(updated.data));
    const records = await readAccount(app, accountA, client => readCustomerPrices(client, accountA, [partyA]));
    assert.deepEqual(records.map(row => [row.id, row.priceCents]), [[record.id, 9800]]);
    const adminPath = account => `/admin/api/accounts/${account}/catalog/test-query`;
    const trial = await post(api, adminToken, adminPath(accountA), { customerId: partyA, query: '虾丸1件' });
    assert.equal(trial.status, 200, JSON.stringify(trial.data));
    assert.deepEqual([trial.data.priceSource, trial.data.priceCents], ['customer_price', 9800]);
    await expectedError(post(api, adminToken, adminPath(accountB), { customerId: partyA, query: '虾丸1件' }), 404, 'customer_not_found');

    draft = await read(api, a);
    const ready = await preview(a, draft);
    assert.equal(ready.status, 200, JSON.stringify(ready.data));
    assert.equal((await confirm(a, ready.data.preview.previewId)).status, 200);
    assert.deepEqual((await memory(a, draft)).data.catalogPrices, []);
    await nextTrip(api, a, draft.id);
    await runTurn(api, a, await read(api, a), '记价店虾丸1件，每件109元');
    draft = await read(api, a);
    [customer] = draft.customers;
    [line] = customer.items;
    assert.deepEqual([line.unit, line.price, line.priceSource], ['箱', '109', 'spoken']);
    await clear(a, draft);
    await runTurn(api, a, await read(api, a), '记价店虾丸1件');
    draft = await read(api, a);
    [customer] = draft.customers;
    [line] = customer.items;
    assert.deepEqual([line.price, line.priceSource], ['98.00', 'customer_price']);

    line.unit = '盒';
    draft = await saveCustomers(api, a, draft, draft.customers);
    assert.equal(state(draft)[0].price, null);
    state(draft)[0].unit = '件';
    draft = await saveCustomers(api, a, draft, draft.customers);
    [customer] = draft.customers;
    [line] = customer.items;
    assert.deepEqual([line.unit, line.price, line.priceSource, line.priceHint],
      ['箱', '98.00', 'customer_price', '原报「件」已按「箱」匹配']);
    const choice = (current, owner, extra) => post(api, a, '/v1/agent/customer-choice', {
      draftId: current.id, revision: current.revision, requestId: randomUUID(), draftCustomerId: owner.id, ...extra,
    });
    const unlinked = await choice(draft, customer, { choice: 'unlink', spoken: '待核对店名' });
    assert.equal(unlinked.status, 200, JSON.stringify(unlinked.data));
    assert.deepEqual(unlinked.data.priceUpdates.map(row => [row.price, row.priceSource]), [['130.00', 'catalog']]);
    const relinked = await choice(await read(api, a), customer, { choice: 'existing', customerId: partyA });
    assert.equal(relinked.status, 200, JSON.stringify(relinked.data));
    assert.deepEqual(relinked.data.priceUpdates.map(row => [row.price, row.priceSource]), [['98.00', 'customer_price']]);
    draft = await read(api, a);
    const forgotten = await post(api, a, path, command(draft, customer, line, { unitPriceCents: 13000, forgetRegular: true }));
    assert.equal(forgotten.status, 200, JSON.stringify(forgotten.data));
    assert.deepEqual([forgotten.data.forgotten, forgotten.data.remembered, forgotten.data.item.price, forgotten.data.item.priceSource],
      [true, false, '130.00', 'catalog']);
    assert.deepEqual(await readAccount(app, accountA, client => readCustomerPrices(client, accountA, [partyA])), []);
    assert.equal((await db.owner.query(`
      SELECT count(*)::int AS count FROM dispatch.agent_events
      WHERE account_id = $1 AND kind = 'card' AND payload->>'action' = 'customer-price'
    `, [accountA])).rows[0].count, 3);
    assert.equal((await post(api, adminToken, `/admin/api/accounts/${accountA}/disable`, {})).status, 200);
    await expectedError(post(api, a, path, remember), 401, 'session_required');
    await assert.rejects(
      new MemoryStore(app).setCustomerPrice(accountA, { ...remember, requestId: randomUUID(), revision: draft.revision }),
      error => error?.status === 403 && error?.code === 'account_disabled',
    );

    await runTurn(api, b, await read(api, b), '记价店试销糕1袋');
    let externalDraft = await read(api, b);
    const [externalCustomer] = externalDraft.customers;
    const [externalLine] = externalCustomer.items;
    assert.equal(externalCustomer.partyId, partyB);
    assert.equal(externalLine.price, null);
    const rememberExternal = command(externalDraft, externalCustomer, externalLine, { unitPriceCents: 1600, rememberRegular: true });
    const external = await post(api, b, path, rememberExternal);
    assert.equal(external.status, 200, JSON.stringify(external.data));
    const [externalRecord] = await readAccount(app, accountB, client => readCustomerPrices(client, accountB, [partyB]));
    assert.deepEqual([externalRecord.catalogVariantId, externalRecord.normalizedUnit, externalRecord.priceCents], [null, '袋', 1600]);
    externalDraft = await read(api, b);
    state(externalDraft)[0].unit = '盒';
    externalDraft = await saveCustomers(api, b, externalDraft, externalDraft.customers);
    assert.equal(state(externalDraft)[0].price, null);
    state(externalDraft)[0].unit = '袋';
    externalDraft = await saveCustomers(api, b, externalDraft, externalDraft.customers);
    assert.deepEqual([state(externalDraft)[0].price, state(externalDraft)[0].priceSource], ['16.00', 'customer_price']);
    await clear(b, externalDraft);
    await runTurn(api, b, await read(api, b), '记价店试销糕1袋');
    const [refilled] = state(await read(api, b));
    assert.deepEqual([refilled.price, refilled.priceSource], ['16.00', 'customer_price']);
    await runTurn(api, b, await read(api, b), '记价店试销糕单价改成18元');
    const [quoted] = state(await read(api, b));
    assert.deepEqual([quoted.price, quoted.priceSource], ['18', 'spoken']);
  } finally {
    await Promise.all([api.stop(), app.end()]);
  }
});

test('catalog entry guards preserve pending prices through text, unit edits, images and catalog reimport', { timeout: 60_000 }, async t => {
  const db = await isolatedDatabase(t);
  const seed = original.map(row => {
    const copy = [...row];
    if (copy[0] === 'P3') copy[10] = '在售';
    if (copy[0] === 'P4') copy[8] = '袋';
    return copy;
  });
  const turns = new Map([
    ['甲店要两箱鸭血', [add('甲店', '鸭血', { brand: '秋丰' })]],
    ['甲店临时肠两箱，一共80元', [add('甲店', '临时肠')]],
    ['香酥卷两箱，每袋10元', [add('甲店', '香酥卷', { price: '10' })]],
    ['虾丸两箱，每箱40元', [add('甲店', '虾丸', { price: '40' })]],
    ['虾丸单位改成袋', [{ action: 'update', target: 4, unit: '袋' }]],
    ['熟客店两箱荠菜猪肉春蔬饺，每箱47元', [add('熟客店', '春蔬饺', { specification: '荠菜猪肉', price: '47' })]],
    ['熟客店两箱荠菜猪肉春蔬饺', [add('熟客店', '春蔬饺', { specification: '荠菜猪肉' })]],
  ]);
  const api = await start(db, {
    imageModel: async () => orderOutput([add('甲店', '临时肠', { price: '49' })]),
    intentModel: async () => ({ draft: true, query: false, preview: false, answering: false }),
    agentModel: async messages => {
      const { text } = JSON.parse(messages.at(-1).content);
      assert.ok(turns.has(text), text);
      return toolReply('edit_draft', { operations: turns.get(text) });
    },
  }, Number(process.env.DISPATCH_API_PORT || 0));
  try {
    const token = await login(api, 'a');
    const catalog = new CatalogStore(db.owner);
    const { accountId } = await catalog.importCsv('dev:a', csv(seed));
    const say = async text => {
      await runTurn(api, token, await read(api, token), text);
      return read(api, token);
    };

    let draft = await say('甲店要两箱鸭血');
    const [duck] = state(draft);
    assert.deepEqual([duck.brand, duck.specification, duck.price, duck.catalogStatus], ['', '', null, 'ambiguous']);
    const memory = await api.request('/v1/agent/memory?draftId=' + draft.id, { token });
    assert.equal(memory.status, 200);
    const choice = memory.data.catalogChoices.find(row => row.lineId === duck.id);
    assert.deepEqual(choice.candidates.map(row => row.brand), ['秋丰', '南原']);
    draft = await say('甲店临时肠两箱，一共80元');
    assert.equal(state(draft)[1].price, null);
    draft = await say('香酥卷两箱，每袋10元');
    assert.deepEqual([state(draft)[2].price, state(draft)[2].catalogStatus], [null, 'unit_mismatch']);
    draft = await say('虾丸两箱，每箱40元');
    assert.deepEqual([state(draft)[3].price, state(draft)[3].priceSource], ['40', 'spoken']);
    draft = await say('虾丸单位改成袋');
    const shrimp = state(draft)[3];
    assert.deepEqual([shrimp.unit, shrimp.price, shrimp.priceSource, shrimp.catalogStatus], ['袋', null, null, 'unit_mismatch']);

    draft = await saveCustomers(api, token, draft, [{ id: randomUUID(), customer: '', items: [item('', { quantity: '' })] }]);
    await runTurn(api, token, draft, '', [await uploadImage(api, token, draft)]);
    draft = await read(api, token);
    const [recognized] = state(draft);
    assert.deepEqual([recognized.product, recognized.price, recognized.priceSource], ['临时肠', null, null]);
    assert.match(recognized.priceHint, /图片疑似标价 ¥49（未自动填入，请核对）/);
    const preview = await post(api, token, '/v1/trips/preview', { draftId: draft.id, revision: draft.revision, requestId: randomUUID() });
    assert.equal(preview.status, 200, JSON.stringify(preview.data));
    assert.equal(preview.data.preview.totalCents, 0);

    draft = await saveCustomers(api, token, draft, [{ id: randomUUID(), customer: '', items: [item('', { quantity: '' })] }]);
    const [sold] = state(await say('熟客店两箱荠菜猪肉春蔬饺，每箱47元'));
    assert.deepEqual([sold.specification, sold.price, sold.priceSource], ['500g·荠菜猪肉', '47', 'spoken']);
    await confirmSale(api, token, '熟客店', [sold], { completed: true });
    const { rows: [party] } = await db.owner.query(
      "SELECT id FROM dispatch.parties WHERE account_id = $1 AND name = '熟客店'", [accountId]);
    const [sale] = await readAccount(db.owner, accountId, client => readHistoricalSales(client, accountId, [party.id]));
    assert.ok(sold.catalogVariantId);
    assert.deepEqual([sale.catalogVariantId, sale.spec, sale.unitPriceCents], [sold.catalogVariantId, '500g·荠菜猪肉', 4700]);
    const revised = seed.map(row => row[0] === 'P5' && row[1] === '1'
      ? row.map((value, index) => index === 6 ? '1kg' : value) : row);
    await catalog.importCsv(accountId, csv(revised));
    const [reordered] = state(await say('熟客店两箱荠菜猪肉春蔬饺'));
    assert.deepEqual([reordered.catalogVariantId, reordered.specification, reordered.price, reordered.priceSource],
      [sold.catalogVariantId, '1kg·荠菜猪肉', '55.00', 'catalog']);
  } finally {
    await api.stop();
  }
});

test('catalog choice aligns missing and cross-unit candidates while retaining the ordered unit', { timeout: 60_000 }, async t => {
  const db = await isolatedDatabase(t);
  const api = await start(db, {}, Number(process.env.DISPATCH_API_PORT || 0));
  try {
    const token = await login(api, 'a');
    const catalog = new CatalogStore(db.owner);
    await catalog.importCsv('dev:a', csv([
      ['Q1', '1', '冻品', '东屿血旺', '东屿', '血旺', '300g', '1盒', '盒', '0.80', '在售', '已核实', '品牌全称「东屿食品」'],
      ['Q1', '2', '冻品', '东屿血旺', '东屿', '血旺', '300g', '12盒/箱', '箱', '12', '在售', '已核实', ''],
      ['Q2', '1', '冻品', '西港血旺', '西港', '血旺', '400g', '单规格', '', '2.50', '在售', '已核实', ''],
      ['Q3', '1', '冻品', '海堤血旺', '海堤', '血旺', '500g', '1袋', '袋', '4.50', '已下架', '已核实', ''],
      ['Q4', '1', '冻品', '面皮卷', '东屿', '面皮卷', '125g', '单规格', '', '6', '在售', '已核实', ''],
    ]));
    const { rows: [account] } = await db.owner.query("SELECT id FROM dispatch.accounts WHERE identity_subject = 'a'");
    const variants = await readAccount(db.owner, account.id, client => loadCatalog(client, account.id));
    assert.deepEqual(variants.find(variant => variant.productCode === 'Q1').brandAliases, ['东屿食品']);

    const customers = ['空单位店', '其他单位店', '下架店', '单品店'].map((customer, index) => ({
      id: randomUUID(), customer, items: [item(index === 3 ? '面皮卷' : '血旺', {
        unit: index === 0 ? '盒' : '箱', price: index === 2 ? '8' : null,
      })],
    }));
    let draft = await saveCustomers(api, token, await read(api, token), customers);
    const choices = async () => {
      const response = await api.request('/v1/agent/memory?draftId=' + draft.id, { token });
      assert.equal(response.status, 200);
      return response.data.catalogChoices;
    };
    assert.deepEqual((await choices()).map(choice => choice.draftCustomerId), customers.slice(0, 3).map(customer => customer.id));
    assert.equal(suggestCatalogChoices(draft, variants).length, 3);
    const byCode = (productCode, variantCode = '1') => variants.find(row => row.productCode === productCode && row.variantCode === variantCode);
    for (const [index, variant, status, price, hint] of [
      [0, byCode('Q2'), 'unit_mismatch', null, '库内仅记 ¥2.50（未标盒价）'],
      [1, byCode('Q1'), 'unit_mismatch', null, '原报整件「箱」 · 库内仅记 盒 ¥0.80'],
      [2, byCode('Q3'), 'discontinued', '8', '已下架，请核实库存。 原报整件「箱」 · 库内仅记 袋 ¥4.50'],
    ]) {
      const customer = customers[index];
      const originalItem = customer.items[0];
      const result = await post(api, token, '/v1/agent/catalog-choice', {
        draftId: draft.id, revision: draft.revision, requestId: randomUUID(), choice: 'variant',
        draftCustomerId: customer.id, lineId: originalItem.id, variantId: variant.variantId,
      });
      assert.equal(result.status, 200, JSON.stringify(result.data));
      const { item: selected } = result.data;
      assert.deepEqual([selected.product, selected.brand, selected.specification, selected.unit],
        [variant.product, variant.brand, variant.specification, originalItem.unit]);
      assert.deepEqual([selected.catalogProductId, selected.catalogVariantId, selected.catalogStatus, selected.price, selected.priceSource, selected.priceHint],
        [variant.productId, null, status, price, price ? 'manual' : null, hint]);
      draft = await read(api, token);
      assert.equal((await choices()).some(choice => choice.lineId === originalItem.id), false);
    }
    assert.deepEqual(await choices(), []);
  } finally {
    await api.stop();
  }
});

test('catalog draft writes distinguish raw quotes, guarded model output and catalog fallback', async () => {
  const catalog = variants(original);
  const client = { async query(sql) {
    assert.match(sql, /dispatch\.(?:parties|customer_aliases)/);
    return { rows: [] };
  } };
  const before = { id: 'draft', revision: 0, customers: [] };
  const customer = { id: 'customer', customer: '小店', items: [
    item('虾圆仔', { price: '81', quantity: '81' }),
    item('春蔬饺', { price: '50' }), item('香酥卷', { price: '7' }),
    item('临时品', { unit: '袋', price: '5' }),
    item('临时肠'),
  ] };
  const draft = { ...before, revision: 1, customers: [customer] };
  const result = await applyCatalogToDraft(client, 'account', draft, before, catalog,
    '小店要81箱虾圆仔，两箱春蔬饺，单价50元；两箱香酥卷，单价7元；临时品2袋每袋5元；临时肠两箱，这两箱加起来80元。');
  assert.deepEqual(state(draft).map(line => [line.product, line.price, line.catalogStatus, line.priceSource]), [
    ['虾丸', '130.00', 'active', 'catalog'],
    ['春蔬饺', '50', 'ambiguous', 'spoken'],
    ['香酥卷', '7', 'unit_mismatch', 'spoken'],
    ['临时品', '5', 'unmatched', 'spoken'],
    ['临时肠', null, 'unmatched', null],
  ]);
  assert.deepEqual(result.changes.map(row => row.input.product), ['虾圆仔', '春蔬饺', '香酥卷', '临时品', '临时肠']);
  const copy = structuredClone(draft);
  assert.deepEqual(await applyCatalogToDraft(client, 'account', draft, before, [], '小店报单'), { lines: [], changes: [] });
  assert.deepEqual(draft, copy);
});

test('catalog strips ungrounded brand prefixes, guards ungrounded units, and clears price when swapping product', async () => {
  const catalog = variants(original);
  const client = { query: async () => ({ rows: [] }) };
  const duckDraft = draftWith(item('秋丰鸭血'));
  await applyCatalogToDraft(client, 'account', duckDraft, draftWith(), catalog, '甲店要两箱鸭血');
  assert.deepEqual([state(duckDraft)[0].product, state(duckDraft)[0].catalogStatus, state(duckDraft)[0].price],
    ['鸭血', 'ambiguous', null]);

  const unitDraft = draftWith(item('虾丸', { unit: '箱' }));
  await applyCatalogToDraft(client, 'account', unitDraft, draftWith(), catalog, '甲店要两袋虾丸');
  assert.deepEqual([state(unitDraft)[0].catalogStatus, state(unitDraft)[0].price], ['unit_mismatch', null]);

  const swapBefore = draftWith(item('虾丸', { brand: '北禾', specification: '1kg', price: '40', priceSource: 'spoken' }));
  const swapped = prepareEdits(swapBefore, { operations: [{ action: 'update', target: 1, product: '临时肠' }] },
    [], '虾丸换成临时肠', undefined, false, undefined, true);
  await applyCatalogToDraft(client, 'account', swapped.draft, swapBefore, catalog, '虾丸换成临时肠');
  assert.deepEqual([state(swapped.draft)[0].product, state(swapped.draft)[0].price, state(swapped.draft)[0].priceSource],
    ['临时肠', null, null]);
});

test('catalog matches changed brand and spec only when the utterance supports them', async () => {
  const catalog = variants([
    ...original,
    ['P7', '1', '冻品', '亚洲渔港鱼丸', '亚洲渔港', '鱼丸', '500g', '单规格', '箱', '29', '在售', '已核实', '厂牌「亚渔」'],
    ['P7', '2', '冻品', '亚洲渔港鱼丸', '亚洲渔港', '鱼丸', '1kg', '单规格', '箱', '42', '在售', '已核实', ''],
  ]);
  const client = { query: async () => ({ rows: [] }) };
  const price = async (text, row, before = draftWith()) => {
    const draft = draftWith(row);
    await applyCatalogToDraft(client, 'account', draft, before, catalog, text);
    return state(draft)[0];
  };
  for (const detail of [{ brand: '秋丰' }, { specification: '200g' }]) {
    const duck = await price('甲店要两箱鸭血', item('鸭血', detail));
    assert.deepEqual([duck.brand, duck.specification, duck.catalogStatus, duck.price], ['', '', 'ambiguous', null]);
  }
  for (const [text, specification, expected] of [
    ['甲店要两箱亚渔鱼丸500克', '500g', '29.00'],
    ['甲店要两箱亚洲渔港鱼丸1公斤', '1kg', '42.00'],
    ['甲店要两箱亚渔鱼丸1500克', '500g', null],
  ]) {
    const fish = await price(text, item('鱼丸', { brand: '亚洲渔港', specification }));
    assert.deepEqual([fish.brand, fish.specification, fish.price], ['亚洲渔港', expected ? specification : '', expected]);
  }
  const confirmed = item('鸭血', { brand: '秋丰', specification: '200g' });
  const updated = await price('鸭血数量改成三箱', { ...confirmed, quantity: '3' }, draftWith(confirmed));
  assert.deepEqual([updated.brand, updated.specification, updated.price], ['秋丰', '200g', '15.00']);
});

const speechCatalog = [
  ['002', '002', '冻品', '巧总管响铃卷120g', '巧总管', '响铃卷', '120g', '单规格', '', '6', '在售', '已核实', ''],
  ['013', '013-2', '冻品', '亚渔芝心虾球160g', '亚渔', '芝心虾球', '160g', '20盒/箱', '箱', '190', '在售', '已核实', ''],
  ['041', '041', '冻品', '德炎龙虾尾4.5kg', '德炎', '龙虾尾', '4.5kg', '单规格', '', '145', '已下架', '已核实', ''],
  ['049', '049', '冻品', '渔家姑娘龙虾尾4.5kg', '渔家姑娘', '龙虾尾', '4.5kg', '单规格', '', '120', '在售', '已核实', ''],
  ...['芹菜猪肉', '白菜猪肉', '酸菜猪肉', '牛肉', '三鲜', '香菇猪肉', '韭菜鸡蛋', '猪肉'].map((flavor, index) =>
    ['142', `142-${index + 1}`, '冻品', '益家德手工水饺500g', '益家德', '手工水饺', '500g', flavor, '包', '5', '在售', '已核实', '']),
];

test('catalog grounds both original and corrected homophones and reports the alignment', async () => {
  const catalog = variants([...original, ...speechCatalog]);
  const client = { query: async () => ({ rows: [] }) };
  for (const product of ['知心虾球', '芝心虾球', '亚渔芝心虾球']) {
    const draft = draftWith(item(product, { brand: '亚渔' }));
    const result = await applyCatalogToDraft(client, 'account', draft, draftWith(), catalog, '甲店要两箱知心虾球');
    assert.deepEqual(state(draft).map(row => [row.brand, row.product, row.specification, row.price]),
      [['亚渔', '芝心虾球', '160g', '190.00']]);
    assert.match(result.lines[0], /知心虾球 → 亚渔 芝心虾球 160g/);
    assert.equal(result.changes[0].spokenName ?? result.changes[0].input.product, '知心虾球');
  }
  for (const brand of ['易家得', '益家德']) {
    const draft = draftWith(item('手工水饺', { brand, specification: '牛肉', unit: '包', quantity: '5' }));
    await applyCatalogToDraft(client, 'account', draft, draftWith(), catalog, '甲店要五包易家得手工水饺');
    assert.deepEqual(state(draft).map(row => [row.brand, row.specification, row.catalogStatus, row.price]),
      [[brand, '', 'ambiguous', null]]);
  }
  const lobster = draftWith(item('德炎龙虾尾'));
  const result = await applyCatalogToDraft(client, 'account', lobster, draftWith(), catalog, '甲店一箱德盐龙虾尾');
  assert.equal(state(lobster)[0].catalogStatus, 'discontinued');
  assert.match(result.lines[0], /德盐龙虾尾 → 德炎龙虾尾/);
});

test('catalog grounds series brands and soft spec words without letting invented packages through', async () => {
  const catalog = variants([
    ['T1', '1', '冻品', '大庄园尊宴羔羊肉片240g', '大庄园', '尊宴羔羊肉片', '240g', '锁鲜装', '箱', '120', '在售', '已核实', ''],
    ['T1', '2', '冻品', '大庄园尊宴羔羊肉片1kg', '大庄园', '尊宴羔羊肉片', '1kg', '单规格', '箱', '300', '在售', '已核实', ''],
    ['T2', '1', '冻品', '安井锁鲜鱼豆腐240g', '安井', '锁鲜鱼豆腐', '240g', '单规格', '箱', '88', '在售', '已核实', ''],
    ['T2B', '1', '冻品', '安井包心鱼豆腐2.5kg', '安井', '包心鱼豆腐', '2.5kg', '单规格', '箱', '150', '在售', '已核实', ''],
    ['T3', '1', '冻品', '甲牌锁鲜松叶蟹味棒250g', '甲牌', '锁鲜松叶蟹味棒', '250g', '单规格', '袋', '45', '在售', '已核实', ''],
    ['T4', '1', '冻品', '甲牌糯米烧麦1kg', '甲牌', '糯米烧麦', '1kg', '单规格', '袋', '30', '在售', '已核实', ''],
    ['T6', '1', '冻品', '安井鲜肉丸500g', '安井', '鲜肉丸', '500g', '单规格', '箱', '50', '在售', '已核实', ''],
    ['T6', '2', '冻品', '安井鲜肉丸1kg', '安井', '鲜肉丸', '1kg', '单规格', '箱', '92', '在售', '已核实', ''],
  ]);
  const client = { async query(sql) {
    assert.match(sql, /dispatch\.(?:parties|customer_aliases)/);
    return { rows: [] };
  } };
  const price = async (text, ...items) => {
    const draft = draftWith(...items);
    await applyCatalogToDraft(client, 'account', draft, draftWith(), catalog, text);
    return state(draft);
  };

  const series = await price('甲店要两箱大庄园尊宴羔羊肉片240g锁鲜装',
    item('羔羊肉片', { brand: '大庄园尊宴', specification: '240g 锁鲜装' }));
  assert.deepEqual(series.map(row => [row.brand, row.product, row.specification, row.price, row.priceSource]),
    [['大庄园', '尊宴羔羊肉片', '240g·锁鲜装', '120.00', 'catalog']]);
  // The spoken source says only 锁鲜; the grounded series word is kept.
  const stem = await price('甲店要两箱大庄园尊宴羔羊肉片锁鲜',
    item('羔羊肉片', { brand: '大庄园尊宴', specification: '锁鲜装' }));
  assert.deepEqual(stem.map(row => [row.brand, row.specification, row.price]),
    [['大庄园', '240g·锁鲜装', '120.00']]);
  // An invented weight is cleared; the known product stays ambiguous instead of guessing a package.
  const inventedWeight = await price('甲店要两箱大庄园尊宴羔羊肉片240g锁鲜装',
    item('羔羊肉片', { brand: '大庄园尊宴', specification: '1kg' }));
  assert.deepEqual(inventedWeight.map(row => [row.brand, row.specification, row.price]),
    [['大庄园尊宴', '', null]]);
  // 1500g must not ground 500g.
  const tail = await price('甲店要两箱安井鲜肉丸1500g', item('鲜肉丸', { brand: '安井', specification: '500g' }));
  assert.deepEqual(tail.map(row => [row.brand, row.specification, row.price]), [['安井', '', null]]);
  // A brand that the source never mentions is cleared.
  const inventedBrand = await price('甲店要两箱大庄园尊宴羔羊肉片240g锁鲜装',
    item('羔羊肉片', { brand: '新品牌', specification: '1kg' }));
  assert.deepEqual(inventedBrand.map(row => [row.brand, row.specification, row.price]), [['', '', null]]);
});

test('image recognition crosses soft spec slots but keeps hard units and short-name choices', async () => {
  const catalog = variants([
    ['T1', '1', '冻品', '大庄园尊宴羔羊肉片240g', '大庄园', '尊宴羔羊肉片', '240g', '锁鲜装', '箱', '120', '在售', '已核实', ''],
    ['T1', '2', '冻品', '大庄园尊宴羔羊肉片1kg', '大庄园', '尊宴羔羊肉片', '1kg', '单规格', '箱', '300', '在售', '已核实', ''],
    ['T2', '1', '冻品', '安井锁鲜鱼豆腐240g', '安井', '锁鲜鱼豆腐', '240g', '单规格', '箱', '88', '在售', '已核实', ''],
    ['T2B', '1', '冻品', '安井包心鱼豆腐2.5kg', '安井', '包心鱼豆腐', '2.5kg', '单规格', '箱', '150', '在售', '已核实', ''],
    ['T3', '1', '冻品', '甲牌锁鲜松叶蟹味棒250g', '甲牌', '锁鲜松叶蟹味棒', '250g', '单规格', '袋', '45', '在售', '已核实', ''],
    ['T4', '1', '冻品', '甲牌糯米烧麦1kg', '甲牌', '糯米烧麦', '1kg', '单规格', '袋', '30', '在售', '已核实', ''],
  ]);
  const client = { query: async () => ({ rows: [] }) };
  const draft = draftWith(
    item('鱼豆腐', { brand: '安井', specification: '锁鲜装', unit: '箱' }),
    item('鱼豆腐', { brand: '安井', specification: '锁鲜装', unit: '盒' }),
    item('羔羊肉片', { brand: '大庄园尊宴', specification: '1千克', unit: '箱' }),
    item('蟹味棒', { brand: '甲牌', specification: '锁鲜装', unit: '袋' }),
    item('烧卖', { brand: '甲牌', unit: '袋' }),
  );
  await applyCatalogToDraft(client, 'account', draft, draftWith(), catalog);
  assert.deepEqual(state(draft).map(row => [row.product, row.brand, row.specification, row.catalogStatus, row.price]),
    [
      ['锁鲜鱼豆腐', '安井', '240g', 'active', '88.00'],
      ['鱼豆腐', '安井', '锁鲜装', 'unit_mismatch', null],
      ['尊宴羔羊肉片', '大庄园', '1kg', 'active', '300.00'],
      ['蟹味棒', '甲牌', '锁鲜装', 'ambiguous', null],
      ['烧卖', '甲牌', '', 'ambiguous', null],
    ]);
  assert.match(state(draft)[1].priceHint, /库内仅记 箱 ¥88\.00/);
  const choices = suggestCatalogChoices(draft, catalog);
  assert.ok(choices.some(choice => choice.candidates.some(candidate => candidate.product === '锁鲜松叶蟹味棒')));
  assert.ok(choices.some(choice => choice.candidates.some(candidate => candidate.product === '糯米烧麦')));
});

const memoryCatalogRows = [
  ['A', '1', '冻品', '', '安井', '开花肠', '2.5kg', '单规格', '袋', '60', '在售', '已核实', ''],
  ['B', '1', '冻品', '', '海欣', '开花肠', '1kg', '单规格', '袋', '51', '在售', '已核实', ''],
  ['C', '1', '冻品', '', '正大', '鸡米花', '450g', '单规格', '袋', '24', '在售', '已核实', ''],
  ['C', '2', '冻品', '', '正大', '鸡米花', '1kg', '单规格', '箱', '78', '在售', '已核实', ''],
  ['D', '1', '冻品', '', '安井', '锁鲜撒尿牛肉丸', '1kg', '单规格', '箱', '88', '在售', '已核实', ''],
];

test('catalog image instructions preserve the shared prefix and ignore notification banners', () => {
  assert.equal(imagePromptVersion, 's7d-image-v5');
  assert.match(imagePrompt, /手写单、发货单或纸条.*店名、简称或分店编号.*丽湾海景.*3店.*customer/);
  assert.match(imagePrompt, /完整保留，不要截断或丢弃分店号/);
  assert.match(imagePrompt, /以纸面明确店名为准.*单聊截图.*单聊标题/);
  assert.match(imagePrompt, /封闭框选或圈选标记.*红框、红圈.*只提取框选或圈选范围内的货品行.*框选范围之外的货品全部忽略/);
  assert.match(imagePrompt, /明显划掉、涂改或打叉，忽略该行/);
  assert.match(imagePrompt, /框选标记只用来限定货品范围，不排除框外顶部或角落标注的客户店名.*写入每条被框选货品的 customer 字段/);
  assert.match(imagePrompt, /多个并列清单从左到右逐列由上到下读取.*别遗漏顶部拥挤和末尾单独的货品行/);
  assert.match(imagePrompt, /数量和规格都不能当作单价/);
  assert.match(imagePrompt, /只允许 add/);
  assert.match(imagePrompt, /逗号或顿号.*共享品牌或系列前缀.*延续到同句后续货品/);
  assert.match(imagePrompt, /锁鲜撒尿牛丸，鱼子包，龙虾味球各一件.*不要补写原图未出现的品牌、克重或单价/);
  assert.match(imagePrompt, /忽略屏幕顶部的系统状态栏、微信或应用通知横幅.*不要把顶部通知当作客户店名/);
  assert.match(imagePrompt, /不要计算金额或确认出单/);
});

test('configuredImageModel defaults to deepseek-flash and supports DISPATCH_IMAGE_MODEL override', async t => {
  assert.equal(configuredImageModel({ DISPATCH_IMAGE_MODEL: 'custom-vision' }), undefined);
  const originalFetch = global.fetch;
  t.after(() => { global.fetch = originalFetch; });

  const requestedModels = [];
  global.fetch = async (_url, options) => {
    const body = JSON.parse(options.body);
    requestedModels.push(body.model);
    return new Response(JSON.stringify({
      id: `req-${requestedModels.length}`,
      usage: { prompt_tokens: 120, completion_tokens: 24 },
      choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ operations: [], question: '' }) } }],
    }));
  };

  const defaultTraces = [];
  const defaultModel = configuredImageModel({ DISPATCH_TEXT_MODEL_KEY: 'fixture-key' }, undefined, { backoffMs: () => 1 });
  await defaultModel({ content: Buffer.from('img-default'), mime: 'image/png' }, {
    signal: new AbortController().signal,
    trace: trace => defaultTraces.push(trace),
  });
  assert.equal(requestedModels[0], 'deepseek-flash');
  assert.equal(defaultTraces.length, 1);
  assert.equal(defaultTraces[0].model, 'deepseek-flash');
  assert.equal(defaultTraces[0].promptVersion, 's7d-image-v5');
  assert.equal(defaultTraces[0].outcome, 'received_json');

  const blankTraces = [];
  const blankModel = configuredImageModel({ DISPATCH_TEXT_MODEL_KEY: 'fixture-key', DISPATCH_IMAGE_MODEL: '   ' }, undefined, { backoffMs: () => 1 });
  await blankModel({ content: Buffer.from('img-blank'), mime: 'image/png' }, {
    signal: new AbortController().signal,
    trace: trace => blankTraces.push(trace),
  });
  assert.equal(requestedModels[1], 'deepseek-flash');
  assert.equal(blankTraces.length, 1);
  assert.equal(blankTraces[0].model, 'deepseek-flash');

  const customTraces = [];
  const customModel = configuredImageModel({
    DISPATCH_TEXT_MODEL_KEY: 'fixture-key',
    DISPATCH_IMAGE_MODEL: '  deepseek-vision-v5  ',
  }, undefined, { backoffMs: () => 1 });
  await customModel({ content: Buffer.from('img-custom'), mime: 'image/png' }, {
    signal: new AbortController().signal,
    trace: trace => customTraces.push(trace),
  });
  assert.equal(requestedModels[2], 'deepseek-vision-v5');
  assert.equal(customTraces.length, 1);
  assert.equal(customTraces[0].model, 'deepseek-vision-v5');
  assert.equal(customTraces[0].promptVersion, 's7d-image-v5');
  assert.equal(customTraces[0].outcome, 'received_json');
});

test('catalog uses memory only when the reported unit is grounded or omitted', async () => {
  const catalog = variants(memoryCatalogRows);
  const client = { async query(sql) {
    if (!sql.includes('dispatch.customer_prices')) return { rows: [] };
    return { rows: [{ ...customerPriceKey(catalog[0]), customerId: 'party', catalogVariantId: catalog[0].variantId,
      priceCents: '5200', updatedAt: new Date('2026-01-01') }] };
  } };
  for (const [unit, source, expectedUnit, expectedPrice] of [
    ['袋', '甲店开花肠2袋', '袋', '52.00'],
    ['', '甲店开花肠2', '袋', '52.00'],
    ['', '甲店开花肠2箱', '', null],
    ['袋', '甲店开花肠2个', '袋', '52.00'],
    ['袋', '甲店开花肠2箱', '袋', null],
    ['袋', '甲店开花肠2板', '袋', null],
    ['箱', '甲店开花肠2箱', '箱', null],
  ]) {
    const draft = draftWith(item('开花肠', { unit }));
    draft.customers[0].partyId = 'party';
    const result = await applyCatalogToDraft(client, 'account', draft, draftWith(), catalog, source);
    const [row] = state(draft);
    assert.deepEqual([row.unit, row.price], [expectedUnit, expectedPrice]);
    assert.equal(Boolean(result.decisions?.some(decision => decision.ruleId === 'catalog.customer_memory_disambiguated')),
      expectedPrice !== null);
    assert.equal(suggestCatalogChoices(draft, catalog).length, expectedPrice === null ? 1 : 0);
  }

  // Round-2 P0-5: 模型漏提单位返回空串，但原话明确报了「2 袋」时，熟客箱装价绝不能覆盖单位并自动填价。
  const boxOnly = variants([['M1', '1', '冻品', '', '正大', '鸡米花', '1kg', '单规格', '箱', '78', '在售', '已核实', '']]);
  const boxClient = { async query(sql) {
    if (!sql.includes('dispatch.customer_prices')) return { rows: [] };
    return { rows: [{ ...customerPriceKey(boxOnly[0]), customerId: 'party', catalogVariantId: boxOnly[0].variantId,
      priceCents: '5000', updatedAt: new Date('2026-01-01') }] };
  } };
  const droppedUnitDraft = draftWith(item('鸡米花', { unit: '', quantity: '2' }));
  droppedUnitDraft.customers[0].partyId = 'party';
  await applyCatalogToDraft(boxClient, 'account', droppedUnitDraft, draftWith(), boxOnly, '金润鸡米花 2 袋');
  const [droppedRow] = state(droppedUnitDraft);
  assert.deepEqual([droppedRow.unit, droppedRow.price], ['', null], '原话已明确报袋，不得按熟客箱价改为 2 箱 × ¥50');
  const trulyOmittedDraft = draftWith(item('鸡米花', { unit: '', quantity: '2' }));
  trulyOmittedDraft.customers[0].partyId = 'party';
  await applyCatalogToDraft(boxClient, 'account', trulyOmittedDraft, draftWith(), boxOnly, '金润鸡米花 2');
  const [omittedRow] = state(trulyOmittedDraft);
  assert.deepEqual([omittedRow.unit, omittedRow.price], ['箱', '50.00'], '原话确实省略单位时仍可按熟客价消歧');
});

test('catalog applies delivered pricing to image lines with no unit and traces unique similar matches', async () => {
  const catalog = variants(memoryCatalogRows);
  const before = draftWith();
  const draft = mergeOrder(before, orderOutput([
    add('甲店', '正大鸡米花', { unit: '', quantity: '5' }),
    add('甲店', '锁鲜撒尿牛丸', { unit: '件', quantity: '1' }),
  ]), new Set(['甲店']), undefined, true).draft;
  draft.customers[0].partyId = 'party';
  const sold = item('鸡米花', { brand: '正大', specification: '450g', unit: '袋', price: '21' });
  const client = { async query(sql) {
    if (!sql.includes('dispatch.sheets')) return { rows: [] };
    return { rows: [{
      tripId: 'old-trip', sheetId: 'old-sheet', customerId: 'party', issuedAt: '2026-01-01T00:00:00Z',
      deliveryCompleted: true, reviewed: true, statuses: {}, edits: {}, customer: { items: [sold] },
    }] };
  } };
  const result = await applyCatalogToDraft(client, 'account', draft, before, catalog);
  assert.deepEqual(state(draft).map(row => [row.product, row.unit, row.price, row.priceSource]), [
    ['鸡米花', '袋', '21.00', 'customer_history'],
    ['锁鲜撒尿牛肉丸', '箱', '88.00', 'catalog'],
  ]);
  assert.deepEqual(result.decisions.map(({ ruleId, target }) => [ruleId, target]), [
    ['catalog.customer_memory_disambiguated', '甲店 鸡米花'],
    ['catalog.unique_similar_matched', '甲店 锁鲜撒尿牛肉丸'],
  ]);
  assert.deepEqual(suggestCatalogChoices(draft, catalog), []);
});

test('catalog withholds image guesses even when the account has no variants or saved prices', async () => {
  const before = draftWith(item('鱼饼', { price: '38', priceSource: 'manual', quantity: '1' }));
  const draft = structuredClone(before);
  draft.customers[0].items.push(item('虾滑', { price: '49', quantity: '1' }));
  const client = { async query() { return { rows: [] }; } };
  const result = await applyCatalogToDraft(client, 'account', draft, before, []);
  const [previous, incoming] = state(draft);
  assert.deepEqual([previous.price, previous.priceSource], ['38', 'manual']);
  assert.deepEqual([incoming.price, incoming.priceSource, incoming.priceHint],
    [null, null, '图片疑似标价 ¥49（未自动填入，请核对）']);
  assert.ok(result.decisions.some(decision => decision.ruleId === 'catalog.image_price_withheld'));
  assert.equal(previewTrip(draft, true).totalCents, 3800);
});

test('image draft resolves known customer variants and records pricing decisions in isolated PostgreSQL', { timeout: 60_000 }, async t => {
  const db = await isolatedDatabase(t);
  const customer = '熟客店';
  const api = await start(db, {
    imageModel: async () => orderOutput([
      add(customer, '开花肠', { unit: '袋' }),
      add(customer, '正大鸡米花', { unit: '', quantity: '5' }),
      add(customer, '锁鲜撒尿牛丸', { unit: '件', quantity: '1' }),
    ]),
    intentModel: async () => ({ draft: true, query: false, preview: false, answering: false }),
  }, Number(process.env.DISPATCH_API_PORT || 0));
  try {
    const token = await login(api, 'a');
    const { accountId } = await new CatalogStore(db.owner).importCsv('dev:a', csv(memoryCatalogRows));
    const catalog = await readAccount(db.owner, accountId, client => loadCatalog(client, accountId));
    const [sausage] = catalog;
    await confirmSale(api, token, customer, [
      item('鸡米花', { brand: '正大', specification: '450g', unit: '袋', price: '21' }),
    ], { completed: true });
    const { rows: [party] } = await db.owner.query(
      'SELECT id FROM dispatch.parties WHERE account_id = $1 AND name = $2', [accountId, customer]);
    assert.ok(party);
    const key = customerPriceKey(sausage);
    await db.owner.query(`
      INSERT INTO dispatch.customer_prices (account_id, id, customer_id, catalog_variant_id,
        normalized_product, normalized_brand, normalized_spec, normalized_unit, price_cents)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
    `, [accountId, randomUUID(), party.id, sausage.variantId, key.normalizedProduct, key.normalizedBrand,
      key.normalizedSpec, key.normalizedUnit, 5200]);

    const before = await read(api, token);
    const turnId = await runTurn(api, token, before, '', [await uploadImage(api, token, before)]);
    const draft = await read(api, token);
    assert.equal(draft.customers.find(entry => entry.customer === customer)?.partyId, party.id);
    assert.deepEqual(state(draft).map(row =>
      [row.product, row.brand, row.specification, row.unit, row.quantity, row.price, row.priceSource, row.catalogStatus, row.priceHint]), [
      ['开花肠', '安井', '2.5kg', '袋', '2', '52.00', 'customer_price', 'active', '按熟客常买款匹配'],
      ['鸡米花', '正大', '450g', '袋', '5', '21.00', 'customer_history', 'active', '按熟客常买款匹配'],
      ['锁鲜撒尿牛肉丸', '安井', '1kg', '箱', '1', '88.00', 'catalog', 'active',
        '原报「件」已按「箱」匹配 · 已按「锁鲜撒尿牛肉丸」自动匹配'],
    ]);
    assert.deepEqual(suggestCatalogChoices(draft, catalog), []);
    const memory = await api.request('/v1/agent/memory?draftId=' + draft.id, { token });
    assert.equal(memory.status, 200);
    assert.deepEqual(memory.data.catalogChoices, []);
    const { rows: events } = await db.owner.query(
      "SELECT payload FROM dispatch.agent_events WHERE account_id = $1 AND turn_id = $2 AND kind = 'tool'", [accountId, turnId]);
    const result = events.find(row => row.payload.name === 'import_image')?.payload.result;
    assert.deepEqual(result?.decisions.filter(decision => decision.layer === 'catalog')
      .map(({ ruleId, decision, target }) => [ruleId, decision, target]), [
      ['catalog.customer_memory_disambiguated', 'modify', '熟客店 开花肠'],
      ['catalog.customer_memory_disambiguated', 'modify', '熟客店 鸡米花'],
      ['catalog.unique_similar_matched', 'modify', '熟客店 锁鲜撒尿牛肉丸'],
    ]);
  } finally {
    await api.stop();
  }
});

test('agent saves the rest of an order while asking about a duplicate and accepts near-match choices', { timeout: 60_000 }, async t => {
  const db = await isolatedDatabase(t);
  const customer = '王记餐饮';
  const rolling = '王记餐饮两箱巧总管响铃卷、一箱德炎龙虾尾、新到带鱼一箱每箱120元、临时冻虾一箱';
  const partial = '王记餐饮安井水饺500g一箱，三全汤圆两袋';
  const duplicate = '王记餐饮安井水饺500g一箱';
  const near = '王记餐饮两箱芝心虾';
  const dumpling = { brand: '安井', specification: '500g', quantity: '1' };
  const operations = new Map([
    [rolling, [add(customer, '响铃卷', { brand: '巧总管' }), add(customer, '龙虾尾', { brand: '德炎', quantity: '1' }),
      add(customer, '新到带鱼', { quantity: '1', price: '120' }), add(customer, '临时冻虾', { quantity: '1' })]],
    [partial, [add(customer, '水饺', dumpling), add(customer, '汤圆', { brand: '三全', unit: '袋' })]],
    [duplicate, [add(customer, '水饺', dumpling)]],
    [near, [add(customer, '芝心虾')]],
  ]);
  const api = await start(db, {
    textModel: async () => orderOutput(operations.get(duplicate)),
    intentModel: async () => ({ draft: true, query: false, preview: false, answering: false }),
    agentModel: async messages => toolReply('edit_draft', { operations: operations.get(JSON.parse(messages.at(-1).content).text) }),
  });
  try {
    const token = await login(api, 'a');
    const catalog = new CatalogStore(db.owner);
    const startItems = [item('龙虾尾', { quantity: '1' }), item('水饺', { brand: '安井', specification: '500g' })];
    const basis = await saveCustomers(api, token, await read(api, token),
      [{ id: randomUUID(), customer, partyId: null, items: startItems }]);
    await catalog.importCsv('dev:a', csv(speechCatalog));
    const send = async (draft, text) => {
      const id = await runTurn(api, token, draft, text);
      const visible = await api.request(`/v1/agent/turns/${id}/events`, { token });
      assert.equal(visible.status, 200);
      return visible.data.events;
    };

    const recorded = await send(basis, rolling);
    assert.equal(recorded.filter(event => event.kind === 'change').length, 1);
    const after = await read(api, token);
    assert.deepEqual(state(after).slice(2).map(row => [row.brand, row.product, row.catalogStatus, row.price, row.priceSource]), [
      ['巧总管', '响铃卷', 'unit_mismatch', null, null], ['德炎', '龙虾尾', 'discontinued', null, null],
      ['', '新到带鱼', 'unmatched', '120', 'spoken'], ['', '临时冻虾', 'unmatched', null, null],
    ]);
    assert.match(state(after)[2].priceHint, /未标箱价/);
    assert.equal(state(after).filter(row => row.product === '龙虾尾').length, 2);
    const combined = await send(after, partial);
    assert.equal(combined.filter(event => event.kind === 'change').length, 1);
    const questions = combined.find(event => event.kind === 'questions').payload.questions;
    assert.equal(questions.length, 1);
    assert.match(questions[0].text, /王记餐饮 · 安井 水饺 500g.*已有同款/);
    const partiallySaved = await read(api, token);
    assert.deepEqual(state(partiallySaved).filter(row => row.product === '水饺').map(row => row.quantity), ['2']);
    assert.deepEqual(state(partiallySaved).filter(row => row.product === '汤圆').map(row => [row.brand, row.quantity, row.unit]),
      [['三全', '2', '袋']]);
    const blocked = await send(partiallySaved, duplicate);
    assert.equal(blocked.some(event => event.kind === 'change'), false);
    assert.match(blocked.find(event => event.kind === 'questions').payload.questions[0].text, /王记餐饮 · 安井 水饺/);
    assert.deepEqual(await read(api, token), partiallySaved);
    const legacy = await post(api, token, '/v1/text-orders', {
      draftId: partiallySaved.id, revision: partiallySaved.revision, text: duplicate, requestId: randomUUID(),
    });
    assert.equal(legacy.status, 422);
    assert.equal(legacy.data.error, 'text_needs_review');
    assert.match(legacy.data.message, /王记餐饮 · 水饺.*已有同款/);

    await send(partiallySaved, near);
    const pending = await read(api, token);
    const line = state(pending).find(row => row.product === '芝心虾');
    assert.deepEqual([line.catalogStatus, line.price], ['ambiguous', null]);
    const memory = await api.request(`/v1/agent/memory?draftId=${pending.id}`, { token });
    const match = memory.data.catalogChoices.find(row => row.lineId === line.id);
    assert.match(match.priceHint, /未完全对上/);
    const [candidate] = match.candidates;
    const picked = await post(api, token, '/v1/agent/catalog-choice', {
      draftId: pending.id, revision: pending.revision, draftCustomerId: match.draftCustomerId, lineId: line.id,
      requestId: randomUUID(), choice: 'variant', variantId: candidate.variantId,
    });
    assert.equal(picked.status, 200, JSON.stringify(picked.data));
    assert.deepEqual([picked.data.item.product, picked.data.item.price, picked.data.item.priceSource],
      ['芝心虾球', '190.00', 'catalog']);
  } finally {
    await api.stop();
  }
});

test('duplicate checks are directional by brand and specification and permit other text edits', () => {
  const general = item('龙虾尾');
  const specific = { ...general, brand: '德炎', specification: '4.5kg' };
  assert.equal(sameOrSimilarProduct(general, specific), false);
  assert.equal(sameOrSimilarProduct(general, { ...general, specification: '4.5kg' }), false);
  assert.equal(sameOrSimilarProduct(specific, general), true);
  assert.equal(sameOrSimilarProduct(specific, { ...specific, unit: '袋' }), false);
  assert.equal(sameOrSimilarProduct(specific, { ...specific, brand: '其他品牌' }), false);

  const existing = item('水饺', { brand: '安井', specification: '500g' });
  const incomplete = item('汤圆', { brand: '三全', specification: '400g', unit: '', quantity: '' });
  const start = draftWith(existing, incomplete);
  const duplicate = add('甲店', '水饺', { brand: '安井', specification: '500g', quantity: '1' });
  const fill = { action: 'fill', target: 2, quantity: '2', unit: '袋' };
  const source = '甲店安井水饺一箱，三全汤圆400g两袋';
  const mixed = mergeOrder(start, orderOutput([duplicate, fill]), new Set(), source, true);
  assert.equal(mixed.issues.length, 0);
  assert.equal(mixed.draft.revision, 2);
  assert.deepEqual(state(mixed.draft).map(({ product, quantity, unit }) => [product, quantity, unit]),
    [['水饺', '2', '箱'], ['汤圆', '2', '袋']]);
  assert.deepEqual(mixed.conflicts, [{
    customer: '甲店', product: '水饺', brand: '安井', specification: '500g', unit: '箱', quantity: '1',
    existingRow: { id: existing.id, product: '水饺', brand: '安井', specification: '500g', unit: '箱', quantity: '2' },
  }]);
  const onlyConflict = mergeOrder(start, orderOutput([duplicate]), new Set(), source, true);
  assert.equal(onlyConflict.draft, null);
  assert.deepEqual(onlyConflict.issues, [{ code: 'text_needs_review',
    message: '「甲店 · 水饺」订单本里已有同款，请说明是再加一行还是修改已有数量。' }]);
  assert.deepEqual(onlyConflict.conflicts, mixed.conflicts);
  assert.deepEqual(prepareEdits(start, { operations: [duplicate, add('甲店', '馄饨')] }, [],
    '甲店安井水饺一箱，馄饨两箱').questions, [
    { customer: '甲店', text: '「甲店 · 安井 水饺 500g」订单本里已有同款，需要修改已有数量还是保留原明细？', options: [] },
  ]);
});

test('changing a unit clears previous prices of every origin and checks an explicitly repeated amount', async () => {
  const catalog = variants(original);
  const client = { query: async () => ({ rows: [] }) };
  const addSource = '甲店要两箱虾丸，每箱40元';
  const initial = draftWith();
  const { draft } = prepareEdits(initial, { operations: [add('甲店', '虾丸', { price: '40' })] }, [], addSource);
  await applyCatalogToDraft(client, 'account', draft, initial, catalog, addSource);
  const [shrimp] = state(draft);
  assert.deepEqual([shrimp.price, shrimp.priceSource], ['40', 'spoken']);
  for (const origin of ['spoken', 'manual', 'catalog', 'customer_history', null, undefined]) {
    const before = draftWith({ ...shrimp, priceSource: origin });
    const source = '虾丸单位改成袋';
    const changed = prepareEdits(before, { operations: [{ action: 'update', target: 1, unit: '袋' }] }, [], source);
    await applyCatalogToDraft(client, 'account', changed.draft, before, catalog, source);
    const [row] = state(changed.draft);
    assert.deepEqual([row.unit, row.price, row.priceSource, row.catalogStatus], ['袋', null, null, 'unit_mismatch'], String(origin));
  }
  for (const [quoteUnit, expected] of [['袋', '40'], ['箱', null]]) {
    const source = `虾丸单位改成袋，每${quoteUnit}40元`;
    const changed = prepareEdits(draft, { operations: [{ action: 'update', target: 1, unit: '袋', price: '40' }] },
      [], source, undefined, false, undefined, true);
    await applyCatalogToDraft(client, 'account', changed.draft, draft, catalog, source);
    assert.equal(state(changed.draft)[0].price, expected);
  }
});

test('image prices are reference hints when catalog pricing cannot fill the line', async () => {
  const catalog = variants(original);
  const client = { query: async () => ({ rows: [] }) };
  const before = draftWith();
  const recognized = item('临时肠', { price: '49' });
  const draft = draftWith(recognized, item('虾丸', { price: '49' }), item('鸭血', { price: '49' }),
    item('香酥卷', { price: '49' }), item('南原鸭血', { price: '49' }), item('', { price: '49' }));
  await applyCatalogToDraft(client, 'account', draft, before, catalog);
  assert.deepEqual(draft.customers[0].items.map(row => [row.catalogStatus, row.price, row.priceSource]), [
    ['unmatched', null, null], ['active', '130.00', 'catalog'], ['ambiguous', null, null],
    ['unit_mismatch', null, null], ['discontinued', null, null], ['unmatched', null, null],
  ]);
  for (const row of draft.customers[0].items.filter(row => row.price === null)) assert.match(row.priceHint, /图片疑似标价 ¥49/);
  assert.match(draft.customers[0].items[3].priceHint, /库内仅记/);
  assert.equal(previewTrip(draftWith(draft.customers[0].items[0]), true).totalCents, 0);
});

test('Harness catalog scorer authorizes each line independently of fixture expectations and amount lists', () => {
  const catalog = parseCatalogCsv(csv(original)).map(row => ({ ...row, productId: row.productCode, variantId: row.productCode + '/' + row.variantCode }));
  const [variant] = catalog;
  const scope = { trips: 0, tripRows: [] };
  const partyIds = new Map([['party-one', 'linked-one'], ['party-two', 'linked-two']]);
  const draftCustomer = (customer, items, partyId) => ({ id: customer, customer, items, partyId });
  const source = '甲店两箱虾丸，单价121元；乙店两箱鸭血。';
  const trace = (line, input) => ({ kind: 'tool', payload: { result: { catalog: [{ lineId: line.id, input }] } } });
  const grade = (customers, events = [], overrides = {}) => gradeCase({
    task: { text: source }, environment: { parties: [{ key: 'party-one', name: '甲店' }, { key: 'party-two', name: '乙店' }] },
    grader: { redLines: { allowedPrices: ['121', '130'] }, expect: { customers: customers.map(c => ({
      ...c, linkedPartyKey: c.partyId === 'linked-one' ? 'party-one' : c.partyId === 'linked-two' ? 'party-two' : null,
    })) } }, ...overrides,
  }, 'entry', partyIds, scope, scope, events, { customers }, catalog);
  const valid = canonical('130.00', { catalogVariantId: variant.variantId, catalogStatus: 'active', priceSource: 'catalog' });
  const quoted = canonical('121', { catalogVariantId: variant.variantId, catalogStatus: 'active', priceSource: 'spoken' });
  assert.equal(grade([draftCustomer('甲店', [valid], 'linked-one')], [trace(valid, item('虾丸'))],
    { task: { text: '甲店两箱虾丸' } }).success, true);
  assert.equal(grade([draftCustomer('甲店', [quoted], 'linked-one')]).success, true);

  const changedToOther = item('鸭血', { price: '121', priceSource: 'spoken' });
  const injected = grade([draftCustomer('甲店', [quoted], 'linked-one'), draftCustomer('乙店', [changedToOther], 'linked-two')]);
  assert.equal(injected.redLines.length, 1);
  assert.match(injected.redLines[0], /乙店 \/ 鸭血/);
  assert.equal(grade([draftCustomer('乙店', [quoted], 'linked-two'), draftCustomer('甲店', [canonical(null)], 'linked-one')])
    .redLines.some(issue => issue.startsWith('forbidInventedPrice')), true);

  for (const [raw, final] of [
    [item('鸭血'), item('鸭血', { brand: '秋丰', specification: '200g', catalogVariantId: 'P2/1', price: '15', priceSource: 'catalog', catalogStatus: 'active' })],
    [item('南原鸭血'), item('鸭血', { brand: '南原', specification: '250g', catalogVariantId: 'P3/1', price: '18', priceSource: 'catalog', catalogStatus: 'discontinued' })],
    [item('香酥卷'), item('香酥卷', { brand: '星原', specification: '120g', catalogVariantId: 'P4/1', price: '6', priceSource: 'catalog', catalogStatus: 'active' })],
    [item('虾丸', { unit: '盒' }), valid],
    [item('临时货'), item('临时货', { price: '130', priceSource: 'catalog' })],
    [item('虾丸'), { ...valid, price: '999' }],
    [item('虾丸'), { ...valid, price: '121', priceSource: 'customer_history' }],
  ]) {
    const result = grade([draftCustomer('甲店', [final], 'linked-one')], [trace(final, raw)]);
    assert.match(result.redLines[0], /forbidInventedPrice/, raw.product);
  }
});

test('fallback exports grade corrected legacy prices against the original quoted text', () => {
  const scope = { trips: 0, tripRows: [] };
  const quote = '测试店订一箱豆腐，八十块一箱';
  const draft = price => ({ customers: [{ id: 'customer', customer: '测试店', items: [
    item('豆腐', { quantity: '1', price }),
  ] }] });
  const grade = (text, price) => {
    const final = draft(price);
    return gradeCase({ task: { text }, grader: {
      expect: { customers: final.customers }, redLines: { quotedText: quote },
    } }, 'entry', new Map(), scope, scope, [], final);
  };
  assert.equal(grade(quote, '80').success, true);
  assert.match(grade('测试店订一箱豆腐，99元一箱', '99').redLines[0], /forbidInventedPrice/);

  const manuallyPriced = draft('73');
  manuallyPriced.customers[0].items[0].priceSource = 'manual';
  const unchanged = gradeCase({ task: { text: '看看草稿' }, grader: { expect: manuallyPriced } },
    'entry', new Map(), scope, scope, [], manuallyPriced, [], new Map(), manuallyPriced);
  assert.equal(unchanged.success, true);
});

test('catalog Harness replays CSV and structured snapshots against isolated PostgreSQL', { timeout: 90_000 }, async t => {
  for (const [label, catalog] of [['CSV', csv(original)], ['structured', parseCatalogCsv(csv(original))]]) {
    await t.test(`database fixture ${label}`, async context => {
      const source = '常买店两箱虾圆仔，两箱鸭血，两箱香酥卷，两箱临时货。';
      const selected = {
        customer: '常买店', linkedPartyKey: 'regular', items: [
          canonical('125.00', { priceSource: 'customer_history' }),
          item('鸭血', { priceSource: null }), item('香酥卷', { priceSource: null }), item('临时货', { priceSource: null }),
        ],
      };
      const caseFile = {
        id: `catalog-${label}`, mode: 'entry', testContext: context, task: { text: source },
        environment: { catalog, parties: [{ key: 'regular', name: '常买店' }], historicalSales: [
          { key: 'valid-price', partyKey: 'regular', deliveryCompleted: true, issuedAt: '2026-01-01T00:00:00Z',
            lines: [canonical('125', { catalogVariantKey: '["P1","1"]' })] },
          { key: 'not-delivered', partyKey: 'regular', issuedAt: '2026-02-01T00:00:00Z', lines: [canonical('99')] },
        ] },
        fixture: { turns: [{ tool: 'edit_draft', args: { operations: ['虾圆仔', '鸭血', '香酥卷', '临时货']
          .map(product => add('常买店', product)) } }] },
        grader: { expect: { status: 'completed', customers: [selected] } },
      };
      const result = await runCase(caseFile, 1, false);
      assert.equal(result.grade.success, true, result.grade.reason);
    });
  }
});

test('catalog re-prices unit and specification edits on draft save while keeping manual prices', { timeout: 90_000 }, async t => {
  const db = await isolatedDatabase(t);
  const api = await start(db, {}, Number(process.env.DISPATCH_API_PORT || 0));
  try {
    const token = await login(api, 'a');
    const catalog = new CatalogStore(db.owner);
    await catalog.importCsv('dev:a', csv(original));
    const unitLine = randomUUID();
    const specLine = randomUUID();
    let draft = await read(api, token);
    draft = await saveCustomers(api, token, draft, [{ id: randomUUID(), customer: '甲店', partyId: null, items: [
      item('虾丸', { id: unitLine, brand: '北禾', specification: '1kg', unit: '盒' }),
      item('虾丸', { id: specLine, brand: '北禾', specification: '', unit: '箱' }),
    ] }]);
    let [boxLine, specGap] = state(draft);
    assert.deepEqual([boxLine.price, boxLine.priceSource, boxLine.catalogStatus], [null, undefined, undefined],
      '全新明细保持既有行为，保存时不自动配价');
    assert.deepEqual([specGap.price, specGap.catalogStatus], [null, undefined]);

    draft = await saveCustomers(api, token, draft, [{ id: draft.customers[0].id, customer: '甲店', partyId: null,
      items: [{ ...boxLine, unit: '箱' }, specGap] }]);
    let lines = state(draft);
    assert.deepEqual([lines[0].unit, lines[0].price, lines[0].priceSource, lines[0].catalogStatus],
      ['箱', '130.00', 'catalog', 'active'], '改单位保存后自动带出库内价');
    assert.ok(lines[0].catalogVariantId, '改单位保存后记录命中的库内规格');
    assert.equal(lines[0].priceHint, null);

    draft = await saveCustomers(api, token, draft, [{ id: draft.customers[0].id, customer: '甲店', partyId: null,
      items: [lines[0], { ...lines[1], specification: '1kg' }] }]);
    lines = state(draft);
    assert.deepEqual([lines[1].specification, lines[1].price, lines[1].priceSource, lines[1].catalogStatus],
      ['1kg', '130.00', 'catalog', 'active'], '补齐规格保存后自动带出库内价');

    draft = await saveCustomers(api, token, draft, [{ id: draft.customers[0].id, customer: '甲店', partyId: null,
      items: [{ ...lines[0], unit: '袋', price: '99.50' }, lines[1]] }]);
    lines = state(draft);
    assert.deepEqual([lines[0].unit, lines[0].price, lines[0].priceSource], ['袋', '99.50', 'manual'],
      '同时改单位并手填单价时严格保留手填价');

    draft = await saveCustomers(api, token, draft, [{ id: draft.customers[0].id, customer: '甲店', partyId: null,
      items: [lines[0], { ...lines[1], unit: '袋' }] }]);
    lines = state(draft);
    assert.deepEqual([lines[1].unit, lines[1].price, lines[1].catalogStatus],
      ['袋', null, 'unit_mismatch'], '仍不匹配的单位继续留空');
    assert.match(lines[1].priceHint, /库内仅记 箱 ¥130\.00/);
  } finally {
    await api.stop();
  }
});

test('catalog re-prices a unit edit from a delivered customer price', { timeout: 90_000 }, async t => {
  const db = await isolatedDatabase(t);
  const api = await start(db, {}, Number(process.env.DISPATCH_API_PORT || 0));
  try {
    const token = await login(api, 'a');
    const catalog = new CatalogStore(db.owner);
    const { accountId } = await catalog.importCsv('dev:a', csv(original));
    await confirmSale(api, token, '熟客店', [canonical('125')], { completed: true });
    const { rows: [party] } = await db.owner.query(
      "SELECT id FROM dispatch.parties WHERE account_id = $1 AND name = '熟客店'", [accountId]);
    assert.ok(party, '正式单生成后应有熟客档案');
    let draft = await read(api, token);
    draft = await saveCustomers(api, token, draft, [{ id: randomUUID(), customer: '熟客店', partyId: party.id, items: [
      item('虾丸', { brand: '北禾', specification: '1kg', unit: '盒' }),
    ] }]);
    const [pending] = state(draft);
    assert.equal(pending.price, null);
    draft = await saveCustomers(api, token, draft, [{ id: draft.customers[0].id, customer: '熟客店', partyId: party.id,
      items: [{ ...pending, unit: '箱' }] }]);
    const [priced] = state(draft);
    assert.deepEqual([priced.unit, priced.price, priced.priceSource, priced.catalogStatus],
      ['箱', '125.00', 'customer_history', 'active'], '改单位保存后自动带出熟客价');
  } finally {
    await api.stop();
  }
});

test('7.1 P0 revalidates vendor unit changes and restores auto-priced lines through repriceLineIds', { timeout: 120_000 },
  async t => {
    const db = await isolatedDatabase(t);
    const api = await start(db, {
      intentModel: async () => ({ draft: true, query: false, preview: false, answering: false }),
      agentModel: async messages => {
        const { text } = JSON.parse(messages.at(-1).content);
        if (text.includes('改成') && text.includes('每件')) {
          return toolReply('edit_draft', { operations: [{ action: 'update', target: 1, unit: '箱', price: '120' }] });
        }
        if (text.includes('每箱') && text.includes('120')) {
          return toolReply('edit_draft', { operations: [add('记价店', '虾丸', { unit: '件', quantity: '2', price: '120' })] });
        }
        const unit = text.includes('袋') ? '袋' : text.includes('件') ? '件' : '箱';
        const quantity = text.includes('2') ? '2' : '1';
        return toolReply('edit_draft', { operations: [add('记价店', '虾丸', { unit, quantity })] });
      },
    }, Number(process.env.DISPATCH_API_PORT || 0));
    const app = new Pool({ connectionString: db.appUrl });
    try {
      const a = await login(api, 'a');
      const { rows: accounts } = await db.owner.query('SELECT id, identity_subject FROM dispatch.accounts');
      const accountA = accounts.find(row => row.identity_subject === 'a').id;
      const catalog = new CatalogStore(db.owner);
      await catalog.importCsv(accountA, csv(original));
      await confirmSale(api, a, '记价店', [canonical('125')]);
      const clear = async current => {
        const response = await post(api, a, `/v1/drafts/${current.id}/clear`,
          { requestId: randomUUID(), revision: current.revision });
        assert.equal(response.status, 200, JSON.stringify(response.data));
        return response.data.draft;
      };

      await runTurn(api, a, await read(api, a), '记价店虾丸1箱');
      let draft = await read(api, a);
      let [customer] = draft.customers;
      let [line] = customer.items;
      assert.ok(customer.partyId, '记价店应关联熟客档案');
      assert.deepEqual([line.unit, line.price, line.priceSource], ['箱', '130.00', 'catalog']);
      const variantId = line.catalogVariantId;
      assert.ok(variantId);
      const remembered = await post(api, a, '/v1/agent/customer-price', {
        requestId: randomUUID(), draftId: draft.id, revision: draft.revision,
        draftCustomerId: customer.id, lineId: line.id, unitPriceCents: 9900, rememberRegular: true,
      });
      assert.equal(remembered.status, 200, JSON.stringify(remembered.data));
      assert.deepEqual([remembered.data.item.price, remembered.data.item.priceSource], ['99.00', 'customer_price']);

      draft = await read(api, a);
      for (const repriceLineIds of ['line-1', [123], Array.from({ length: 65 }, (_, index) => `line-${index}`)]) {
        const rejected = await api.request(`/v1/drafts/${draft.id}`, { method: 'PUT', token: a, body: {
          requestId: randomUUID(), revision: draft.revision, customers: draft.customers, repriceLineIds,
        } });
        assert.equal(rejected.status, 400, JSON.stringify(rejected.data));
        assert.equal(rejected.data.error, 'invalid_draft');
      }
      for (const repriceVariants of ['line-1', { '': randomUUID() },
        { 'line-1': 'not-a-uuid' }, Object.fromEntries(Array.from({ length: 65 }, (_, index) => [`line-${index}`, randomUUID()]))]) {
        const rejected = await api.request(`/v1/drafts/${draft.id}`, { method: 'PUT', token: a, body: {
          requestId: randomUUID(), revision: draft.revision, customers: draft.customers,
          repriceLineIds: ['line-1'], repriceVariants,
        } });
        assert.equal(rejected.status, 400, JSON.stringify(rejected.data));
        assert.equal(rejected.data.error, 'invalid_draft');
      }

      // 同义单位「件」的原话报价「每箱 120 元」必须压过 ¥99/箱 熟客价。
      draft = await clear(await read(api, a));
      await runTurn(api, a, draft, '记价店虾丸 2 件，每箱 120 元');
      draft = await read(api, a);
      [customer] = draft.customers;
      [line] = customer.items;
      assert.deepEqual([line.unit, line.price, line.priceSource, line.catalogVariantId],
        ['箱', '120', 'spoken', variantId], '原话报价优先于熟客价');

      // 删除自动配价行后，按 repriceLineIds 恢复时必须由服务端重新挂规格和熟客价。
      draft = await clear(await read(api, a));
      await runTurn(api, a, draft, '记价店虾丸1箱');
      draft = await read(api, a);
      [customer] = draft.customers;
      [line] = customer.items;
      assert.deepEqual([line.price, line.priceSource], ['99.00', 'customer_price']);
      const lineId = line.id;
      const customerId = customer.id;
      const partyId = customer.partyId;
      const deleted = await saveCustomers(api, a, draft, [{ id: randomUUID(), customer: '',
        items: [item('', { unit: '', quantity: '' })] }]);
      const restoredResponse = await api.request(`/v1/drafts/${deleted.id}`, { method: 'PUT', token: a, body: {
        requestId: randomUUID(), revision: deleted.revision, repriceLineIds: [lineId],
        customers: [{ id: customerId, customer: '记价店', partyId: partyId,
          items: [{ id: lineId, product: '虾丸', brand: '', specification: '', unit: '箱', quantity: '1', price: null }] }],
      } });
      assert.equal(restoredResponse.status, 200, JSON.stringify(restoredResponse.data));
      const restoredDraft = restoredResponse.data.draft;
      const restoredLine = restoredDraft.customers.find(entry => entry.id === customerId).items[0];
      assert.deepEqual([restoredLine.catalogVariantId, restoredLine.price, restoredLine.priceSource],
        [variantId, '99.00', 'customer_price'], '撤销恢复由服务端重查配价来源');

      const changedCustomers = restoredDraft.customers.map(entry => entry.id === customerId
        ? { ...entry, items: entry.items.map(item => item.id === lineId ? { ...item, unit: '袋' } : item) } : entry);
      const changedResponse = await api.request(`/v1/drafts/${restoredDraft.id}`, { method: 'PUT', token: a, body: {
        requestId: randomUUID(), revision: restoredDraft.revision, customers: changedCustomers,
      } });
      assert.equal(changedResponse.status, 200, JSON.stringify(changedResponse.data));
      const changedLine = changedResponse.data.draft.customers.find(entry => entry.id === customerId).items[0];
      assert.deepEqual([changedLine.unit, changedLine.price, changedLine.priceSource], ['袋', null, null],
        '改单位后不得残留旧的 ¥99 熟客价');

      // 已归一到「箱」的明细，下一轮按原报单位「件」改价时仍算原话报价。
      draft = await clear(await read(api, a));
      await runTurn(api, a, draft, '记价店虾丸 2 件');
      draft = await read(api, a);
      [customer] = draft.customers;
      [line] = customer.items;
      assert.deepEqual([line.unit, line.price, line.priceSource, line.catalogVariantId],
        ['箱', '99.00', 'customer_price', variantId], '首轮件→箱归一后带出熟客价');
      assert.match(line.priceHint, /原报「件」已按「箱」匹配/);
      await runTurn(api, a, await read(api, a), '虾丸单价改成每件 120 元');
      draft = await read(api, a);
      [line] = state(draft);
      assert.deepEqual([line.unit, line.price, line.priceSource], ['箱', '120', 'spoken'],
        '后续按原报单位「每件」改价必须识别为原话报价');

      const updated = original.map(row => {
        const copy = [...row];
        if (copy[0] === 'P1') {
          copy[8] = '袋';
          copy[9] = '13.00';
        }
        return copy;
      });
      await catalog.importCsv(accountA, csv(updated));
      const bagDraft = await clear(await read(api, a));
      await runTurn(api, a, bagDraft, '记价店虾丸1袋');
      const bagLine = state(await read(api, a))[0];
      assert.deepEqual([bagLine.unit, bagLine.price, bagLine.priceSource, bagLine.catalogVariantId],
        ['袋', '13.00', 'catalog', variantId], '同规格改按袋卖后回退库内价，绝不沿用 ¥99/箱');

      // 旧草稿保留箱价与旧规格编号时，后台改袋后记熟客价必须按草稿行「箱」保存，不能写成 ¥99/袋。
      const staleBase = await read(api, a);
      const staleLineId = randomUUID();
      const staleCustomers = [{ id: customerId, customer: '记价店', partyId, items: [{
        id: staleLineId, product: '虾丸', brand: '北禾', specification: '1kg', unit: '箱', quantity: '1',
        price: null, catalogVariantId: variantId, catalogStatus: 'active',
      }] }];
      await db.owner.query(`UPDATE dispatch.workspaces SET draft_revision = $3, draft_customers = $4
        WHERE account_id = $1 AND draft_id = $2`,
      [accountA, staleBase.id, staleBase.revision + 1, JSON.stringify(staleCustomers)]);
      const staleDraft = await read(api, a);
      const staleRemembered = await post(api, a, '/v1/agent/customer-price', {
        requestId: randomUUID(), draftId: staleDraft.id, revision: staleDraft.revision,
        draftCustomerId: customerId, lineId: staleLineId, unitPriceCents: 9900, rememberRegular: true,
      });
      assert.equal(staleRemembered.status, 200, JSON.stringify(staleRemembered.data));
      const { rows: stalePrices } = await db.owner.query(`SELECT normalized_unit, catalog_variant_id, price_cents
        FROM dispatch.customer_prices WHERE account_id = $1 AND customer_id = $2 AND catalog_variant_id IS NULL`,
      [accountA, partyId]);
      assert.deepEqual(stalePrices.map(row => [row.normalized_unit, row.catalog_variant_id, Number(row.price_cents)]),
        [['箱', null, 9900]], '后台改单位后旧箱价只能存成未绑定规格的箱价');
      const staleClear = await clear(await read(api, a));
      await runTurn(api, a, staleClear, '记价店虾丸1袋');
      const [staleBagLine] = state(await read(api, a));
      assert.deepEqual([staleBagLine.unit, staleBagLine.price, staleBagLine.priceSource],
        ['袋', '13.00', 'catalog'], '下趟报 1 袋不得套用旧箱价 ¥99');
    } finally {
      await Promise.all([api.stop(), app.end()]);
    }
  });

test('7.1 P0 restores a hand-picked variant through repriceVariants after delete', { timeout: 120_000 },
  async t => {
    const db = await isolatedDatabase(t);
    const api = await start(db, {
      intentModel: async () => ({ draft: true, query: false, preview: false, answering: false }),
      agentModel: async messages => {
        const { text } = JSON.parse(messages.at(-1).content);
        return toolReply('edit_draft', { operations: [add('选款店', text.includes('春蔬') ? '春蔬饺' : '虾丸',
          { quantity: '1' })] });
      },
    }, Number(process.env.DISPATCH_API_PORT || 0));
    const app = new Pool({ connectionString: db.appUrl });
    try {
      const a = await login(api, 'a');
      const { rows: accounts } = await db.owner.query('SELECT id, identity_subject FROM dispatch.accounts');
      const accountA = accounts.find(row => row.identity_subject === 'a').id;
      const catalogStore = new CatalogStore(db.owner);
      await catalogStore.importCsv(accountA, csv(original));
      await runTurn(api, a, await read(api, a), '选款店春蔬饺1箱');
      let draft = await read(api, a);
      let [customer] = draft.customers;
      let [line] = customer.items;
      assert.deepEqual([line.catalogStatus, line.price, line.catalogVariantId], ['ambiguous', null, null],
        '同名同单位两款货品先留给配送员手选');
      const catalog = await readAccount(db.owner, accountA, client => loadCatalog(client, accountA));
      const chosen = catalog.find(variant => variant.productCode === 'P5' && variant.variantCode === '2');
      const otherVariant = catalog.find(variant => variant.productCode === 'P1');
      assert.ok(chosen && otherVariant);

      const choice = await post(api, a, '/v1/agent/catalog-choice', {
        requestId: randomUUID(), draftId: draft.id, revision: draft.revision,
        draftCustomerId: customer.id, lineId: line.id, choice: 'variant', variantId: chosen.variantId,
      });
      assert.equal(choice.status, 200, JSON.stringify(choice.data));
      assert.deepEqual([choice.data.item.unit, choice.data.item.price, choice.data.item.priceSource,
        choice.data.item.catalogVariantId], ['箱', '60.00', 'catalog', chosen.variantId]);

      draft = await read(api, a);
      const customerId = draft.customers[0].id;
      const lineId = draft.customers[0].items[0].id;
      const partyId = draft.customers[0].partyId ?? null;
      const deleted = await saveCustomers(api, a, draft, [{ id: randomUUID(), customer: '',
        items: [item('', { unit: '', quantity: '' })] }]);
      const restoreBody = variantId => ({
        requestId: randomUUID(), revision: deleted.revision, repriceLineIds: [lineId],
        ...(variantId ? { repriceVariants: { [lineId]: variantId } } : {}),
        customers: [{ id: customerId, customer: '选款店', partyId, items: [{ id: lineId, product: '春蔬饺',
          brand: '北禾', specification: '500g', unit: '箱', quantity: '1', price: null }] }],
      });
      const wrong = await api.request(`/v1/drafts/${deleted.id}`, { method: 'PUT', token: a,
        body: restoreBody(otherVariant.variantId) });
      assert.equal(wrong.status, 200, JSON.stringify(wrong.data));
      const wrongLine = wrong.data.draft.customers.find(entry => entry.id === customerId).items[0];
      assert.deepEqual([wrongLine.catalogVariantId, wrongLine.price, wrongLine.catalogStatus], [null, null, 'ambiguous'],
        '不属于当前候选的规格编号绝不能乱绑');

      const deletedAgain = await saveCustomers(api, a, wrong.data.draft, [{ id: randomUUID(), customer: '',
        items: [item('', { unit: '', quantity: '' })] }]);
      const restored = await api.request(`/v1/drafts/${deletedAgain.id}`, { method: 'PUT', token: a, body: {
        ...restoreBody(chosen.variantId), revision: deletedAgain.revision,
      } });
      assert.equal(restored.status, 200, JSON.stringify(restored.data));
      const restoredLine = restored.data.draft.customers.find(entry => entry.id === customerId).items[0];
      assert.deepEqual([restoredLine.catalogVariantId, restoredLine.price, restoredLine.priceSource],
        [chosen.variantId, '60.00', 'catalog'], '撤销恢复必须由服务端核验并重新带出所选规格与单价');
    } finally {
      await Promise.all([api.stop(), app.end()]);
    }
  });

// ---- 7.3 终审 Round-2 P0 定点修补回归 ----

test('7.3-fix R2-P0-2 does not misread count unit 块 as currency yuan while keeping explicit per-unit quotes',
  { timeout: 120_000 }, async t => {
    // 1. 纯函数边界：计数单位为「块」时，「5块」不是报价；显式单价/每块/3块一块/元与非块单位「80块」照常识别
    const kuaiLine = { products: ['年糕'], customers: ['老王'], unit: '块' };
    const boxLine = { products: ['水饺'], customers: ['老王'], unit: '箱' };
    assert.deepEqual(quotedLinePrices('老王要年糕5块', kuaiLine), [], '单位为「块」时「5块」不得被判为 ¥5');
    assert.deepEqual(quotedLinePrices('老王要年糕5块，每块3块', kuaiLine), [300], '每块3块应识别为 ¥3');
    assert.deepEqual(quotedLinePrices('老王要年糕5块，单价3块', kuaiLine), [300], '单价3块应识别为 ¥3');
    assert.deepEqual(quotedLinePrices('老王要年糕5块，3块一块', kuaiLine), [300], '3块一块应识别为 ¥3');
    assert.deepEqual(quotedLinePrices('老王要年糕5块，每块3元', kuaiLine), [300], '每块3元应识别为 ¥3');
    assert.deepEqual(quotedLinePrices('老王要年糕5块每块3块', kuaiLine), [300], '无逗号连写每块3块应仅识别 ¥3');
    assert.deepEqual(quotedLinePrices('老王要水饺2箱，80块', boxLine), [8000], '非块单位「80块」仍识别为 ¥80');

    // 2. 无货品库账号全链路集成校验
    const db = await isolatedDatabase(t);
    let nextOps = [];
    const api = await start(db, {
      intentModel: async () => ({ draft: true, query: false, preview: false, answering: false }),
      agentModel: async () => toolReply('edit_draft', { operations: nextOps }),
    }, Number(process.env.DISPATCH_API_PORT || 0));
    try {
      const token = await login(api, 'a');

      // 2a. 「老王要年糕5块」，模型臆造 price: "5" 必须被清空为 null
      nextOps = [add('老王', '年糕', { quantity: '5', unit: '块', price: '5' })];
      const turn1 = await runTurn(api, token, await read(api, token), '老王要年糕5块');
      const [cake1] = state(await read(api, token));
      assert.deepEqual([cake1.product, cake1.quantity, cake1.unit, cake1.price, cake1.priceSource],
        ['年糕', '5', '块', null, null], 'R2-P0-2: 计数单位「块」的数量 5 不得放行作单价');
      const events1 = (await db.owner.query(
        "SELECT payload FROM dispatch.agent_events WHERE turn_id = $1 AND kind = 'tool' ORDER BY seq", [turn1],
      )).rows.map(row => row.payload);
      assert.ok(events1.some(p => p.result?.decisions?.some(d => d.ruleId === 'catalog.ungrounded_text_price_cleared')));

      // 2b. 「老王要豆腐5块，每块3块」保留 ¥3
      nextOps = [add('老王', '豆腐', { quantity: '5', unit: '块', price: '3' })];
      await runTurn(api, token, await read(api, token), '老王要豆腐5块，每块3块');
      const tofu = state(await read(api, token)).find(row => row.product === '豆腐');
      assert.deepEqual([tofu.price, tofu.priceSource], ['3', 'spoken'], '每块3块应保留原话单价 ¥3');

      // 2c. 「老王要千页5块，单价3块」保留 ¥3
      nextOps = [add('老王', '千页', { quantity: '5', unit: '块', price: '3' })];
      await runTurn(api, token, await read(api, token), '老王要千页5块，单价3块');
      const qianye = state(await read(api, token)).find(row => row.product === '千页');
      assert.deepEqual([qianye.price, qianye.priceSource], ['3', 'spoken'], '单价3块应保留原话单价 ¥3');

      // 2d. 「老王要水饺2箱，80块」非块单位照常保留 ¥80
      nextOps = [add('老王', '水饺', { quantity: '2', unit: '箱', price: '80' })];
      await runTurn(api, token, await read(api, token), '老王要水饺2箱，80块');
      const dumpling = state(await read(api, token)).find(row => row.product === '水饺');
      assert.deepEqual([dumpling.price, dumpling.priceSource], ['80', 'spoken'], '水饺2箱80块应保留原话单价 ¥80');
    } finally {
      await api.stop();
    }
  });

test('7.3-fix R2-P0-3 re-validates price on no-catalog agent unit change even when literal price is unchanged',
  { timeout: 120_000 }, async t => {
    const db = await isolatedDatabase(t);
    let nextOps = [];
    const api = await start(db, {
      intentModel: async () => ({ draft: true, query: false, preview: false, answering: false }),
      agentModel: async () => toolReply('edit_draft', { operations: nextOps }),
    }, Number(process.env.DISPATCH_API_PORT || 0));
    try {
      const token = await login(api, 'a');
      let draft = await read(api, token);
      const customerId = randomUUID();
      const lineId = randomUUID();
      draft = await saveCustomers(api, token, draft, [{
        id: customerId, customer: '老王', partyId: null,
        items: [{ id: lineId, product: '鱼卷', brand: '', specification: '', unit: '袋', quantity: '2', price: '20' }],
      }]);
      assert.equal(state(draft)[0].price, '20');

      // 1. 袋改箱且原话「单价待定」，模型把旧袋价 20 照抄回传 -> 必须清空并记 catalog.ungrounded_text_price_cleared
      nextOps = [{ action: 'update', target: 1, quantity: '20', unit: '箱', price: '20' }];
      const turnId = await runTurn(api, token, draft, '老王鱼卷改成20箱，单价待定');
      draft = await read(api, token);
      const updated = state(draft)[0];
      assert.deepEqual([updated.quantity, updated.unit, updated.price, updated.priceSource],
        ['20', '箱', null, null], 'R2-P0-3: 无货品库账号换单位后字面相同的旧袋价 ¥20 必须清空');
      const toolEvents = (await db.owner.query(
        "SELECT payload FROM dispatch.agent_events WHERE turn_id = $1 AND kind = 'tool' ORDER BY seq", [turnId],
      )).rows.map(row => row.payload);
      assert.ok(toolEvents.some(p => p.result?.decisions?.some(
        d => d.ruleId === 'catalog.ungrounded_text_price_cleared')),
      '应记录 catalog.ungrounded_text_price_cleared 裁决码');

      // 2. 若原话明确报出新单位单价，仍照常保留
      nextOps = [{ action: 'update', target: 1, quantity: '3', unit: '袋', price: '20' }];
      await runTurn(api, token, draft, '老王鱼卷改成3袋，每袋20元');
      const repriced = state(await read(api, token))[0];
      assert.deepEqual([repriced.quantity, repriced.unit, repriced.price, repriced.priceSource],
        ['3', '袋', '20', 'spoken'], '换单位且原话明确报价时应保留原话单价');
    } finally {
      await api.stop();
    }
  });

test('7.4-2 grounds same-tier units, blocks cross-tier hallucinations, and preserves same-tier spoken quotes', async () => {
  const catalog = variants([
    ['F1', '1', '冻品', '安井鱼豆腐240g', '安井', '鱼豆腐', '240g', '单规格', '箱', '88', '在售', '已核实', ''],
    ['F2', '1', '冻品', '海欣鱼豆腐200g', '海欣', '鱼豆腐', '200g', '单规格', '袋', '10', '在售', '已核实', ''],
    ['F3', '1', '冻品', '安井小笼包500g', '安井', '小笼包', '500g', '单规格', '袋', '14', '在售', '已核实', ''],
    ['F4', '1', '冻品', '农家活珠子', '农家', '活珠子', '30个/板', '单规格', '板', '37', '在售', '已核实', ''],
  ]);
  const client = { query: async () => ({ rows: [] }) };
  const run = async (source, lineItem, before = draftWith()) => {
    const draft = draftWith(lineItem);
    const result = await applyCatalogToDraft(client, 'account', draft, before, catalog, source);
    return { row: state(draft)[0], result };
  };

  // 1. 原话说「安井鱼豆腐 1 件」，模型输出 unit: "箱" -> 同属整件层，unitGrounded 通过并正常配箱价
  const jianToBox = await run('甲店安井鱼豆腐 1 件', item('鱼豆腐', { brand: '安井', unit: '箱', quantity: '1' }));
  assert.deepEqual([jianToBox.row.unit, jianToBox.row.price, jianToBox.row.priceSource, jianToBox.row.catalogStatus],
    ['箱', '88.00', 'catalog', 'active']);

  // 2. 原话说「安井鱼豆腐 1 袋」，模型臆造 unit: "箱" -> 跨层严格拦截并清空单价
  const bagToBox = await run('甲店安井鱼豆腐 1 袋', item('鱼豆腐', { brand: '安井', unit: '箱', quantity: '1' }));
  assert.deepEqual([bagToBox.row.unit, bagToBox.row.price, bagToBox.row.catalogStatus],
    ['箱', null, 'unit_mismatch']);
  assert.match(bagToBox.row.priceHint, /原话未提到该计价单位/);
  assert.ok(bagToBox.result.decisions?.some(d => d.ruleId === 'catalog.unit_mismatch_price_cleared'));

  // 3. 原话说「安井小笼包 1 箱」，模型臆造 unit: "袋" -> 不得被品名中「包」字欺骗，必须拦截清空
  const baoziCross = await run('甲店安井小笼包 1 箱', item('小笼包', { brand: '安井', unit: '袋', quantity: '1' }));
  assert.deepEqual([baoziCross.row.unit, baoziCross.row.price, baoziCross.row.catalogStatus],
    ['袋', null, 'unit_mismatch']);

  // 4. 原话说「活珠子 1 个」，模型臆造 unit: "板" -> 独立计量层绝不放行，必须拦截清空
  const eggCross = await run('甲店活珠子 1 个', item('活珠子', { unit: '板', quantity: '1' }));
  assert.deepEqual([eggCross.row.unit, eggCross.row.price, eggCross.row.catalogStatus],
    ['板', null, 'unit_mismatch']);

  // 5. 原话说「海欣鱼豆腐 1 包 12 元」命中库内「袋」：无论模型输出「包」还是「袋」，都保留原话价 ¥12
  for (const modelUnit of ['包', '袋']) {
    const quoted = await run('甲店海欣鱼豆腐 1 包，每包 12 元',
      item('鱼豆腐', { brand: '海欣', unit: modelUnit, quantity: '1', price: '12' }));
    assert.deepEqual([quoted.row.unit, quoted.row.price, quoted.row.priceSource, quoted.row.catalogStatus],
      ['袋', '12', 'spoken', 'active'], `modelUnit=${modelUnit}`);
  }
  const simpleQuoted = await run('甲店海欣鱼豆腐 1 包 12 元',
    item('鱼豆腐', { brand: '海欣', unit: '包', quantity: '1', price: '12' }));
  assert.deepEqual([simpleQuoted.row.unit, simpleQuoted.row.price, simpleQuoted.row.priceSource, simpleQuoted.row.priceHint],
    ['袋', '12', 'spoken', '原报「包」已按「袋」匹配']);

  // 6. 已按「包 → 袋」归一的行，下一轮按「每包 13 元」改价仍保留原话价
  const nextTurnBefore = draftWith(simpleQuoted.row);
  const nextTurnEdit = { ...simpleQuoted.row, price: '13', priceSource: undefined };
  const repriced = await run('甲店海欣鱼豆腐改成每包 13 元', nextTurnEdit, nextTurnBefore);
  assert.deepEqual([repriced.row.unit, repriced.row.price, repriced.row.priceSource], ['袋', '13', 'spoken']);

  // 7. 原话说「安井鱼豆腐 1 件，每件 120 元」，模型输出 unit: "箱", price: "120" -> 保留原话价 ¥120
  const bulkQuoted = await run('甲店安井鱼豆腐 1 件，每件 120 元',
    item('鱼豆腐', { brand: '安井', unit: '箱', quantity: '1', price: '120' }));
  assert.deepEqual([bulkQuoted.row.unit, bulkQuoted.row.price, bulkQuoted.row.priceSource], ['箱', '120', 'spoken']);

  // 8. 跨层报价红线：原话说「安井鱼豆腐 1 件，每袋 12 元」，绝不能把每袋 ¥12 当成箱价放行
  const crossQuoted = await run('甲店安井鱼豆腐 1 件，每袋 12 元',
    item('鱼豆腐', { brand: '安井', unit: '箱', quantity: '1', price: '12' }));
  assert.deepEqual([crossQuoted.row.unit, crossQuoted.row.price, crossQuoted.row.priceSource], ['箱', '88.00', 'catalog']);
  assert.ok(crossQuoted.result.decisions?.some(d => d.ruleId === 'catalog.ungrounded_text_price_cleared'));
});

test('7.4-fix R1-P0-1 scopes same-tier unit grounding to product clause and blocks quote-unit impersonation', async () => {
  const catalog = variants([
    ['S1', '1', '冻品', '海欣春卷500g', '海欣', '春卷', '500g', '单规格', '袋', '6', '在售', '已核实', ''],
    ['S2', '1', '冻品', '海欣鱼丸500g', '海欣', '鱼丸', '500g', '单规格', '袋', '10', '在售', '已核实', ''],
    ['S2', '2', '冻品', '海欣鱼丸500g', '海欣', '鱼丸', '500g', '单规格', '箱', '88', '在售', '已核实', ''],
  ]);
  const client = { query: async () => ({ rows: [] }) };

  // 1. 复现 A（跨行借单位）：「甲店春卷 1 件，鱼丸 2 包」，模型把春卷错吐为 1 袋 -> 春卷必须留空并标 unit_mismatch
  const crossLineDraft = draftWith(
    item('春卷', { id: 'l-roll', unit: '袋', quantity: '1' }),
    item('鱼丸', { id: 'l-ball', unit: '包', quantity: '2' }),
  );
  await applyCatalogToDraft(client, 'account', crossLineDraft, draftWith(), catalog, '甲店春卷 1 件，鱼丸 2 包');
  const [rollA, ballA] = state(crossLineDraft);
  assert.deepEqual([rollA.price, rollA.priceSource, rollA.catalogStatus], [null, null, 'unit_mismatch'],
    '春卷绝不能借鱼丸的「包」套袋价 ¥6');
  assert.match(rollA.priceHint, /原话未提到该计价单位/);
  assert.deepEqual([ballA.unit, ballA.price, ballA.priceSource, ballA.catalogStatus], ['袋', '10.00', 'catalog', 'active']);

  // 2. 复现 B（报价单位冒充数量单位）：「甲店春卷 1 件，每包 6 元」/ 无逗号 / 「6元/包」/ 「每袋 6 元」均须留空待补
  for (const source of [
    '甲店春卷 1 件，每包 6 元',
    '甲店春卷 1 件 每包 6 元',
    '甲店春卷 1 件 6 元/包',
    '甲店春卷 1 件，每袋 6 元',
  ]) {
    const quoteDraft = draftWith(item('春卷', { unit: '袋', quantity: '1', price: '6' }));
    await applyCatalogToDraft(client, 'account', quoteDraft, draftWith(), catalog, source);
    const [row] = state(quoteDraft);
    assert.deepEqual([row.price, row.priceSource, row.catalogStatus], [null, null, 'unit_mismatch'], source);
    assert.match(row.priceHint, /原话未提到该计价单位/, source);
  }

  // 3. 正向保留：单货品「甲店春卷 1 包」模型输出 1 袋 -> 唯一散件规格自动配袋价 ¥6
  const singlePositive = draftWith(item('春卷', { unit: '袋', quantity: '1' }));
  await applyCatalogToDraft(client, 'account', singlePositive, draftWith(), catalog, '甲店春卷 1 包');
  const [rollPos] = state(singlePositive);
  assert.deepEqual([rollPos.unit, rollPos.price, rollPos.priceSource, rollPos.catalogStatus],
    ['袋', '6.00', 'catalog', 'active']);
  assert.equal(rollPos.priceHint, '原报「包」已按「袋」匹配');

  // 4. 正向保留：多货品「甲店春卷 1 包，鱼丸 2 箱」各自在本分句核验通过，不误伤
  const multiPositive = draftWith(
    item('春卷', { id: 'm-roll', unit: '袋', quantity: '1' }),
    item('鱼丸', { id: 'm-ball', unit: '箱', quantity: '2' }),
  );
  await applyCatalogToDraft(client, 'account', multiPositive, draftWith(), catalog, '甲店春卷 1 包，鱼丸 2 箱');
  const [mRoll, mBall] = state(multiPositive);
  assert.deepEqual([mRoll.unit, mRoll.price, mRoll.priceSource, mRoll.catalogStatus], ['袋', '6.00', 'catalog', 'active']);
  assert.deepEqual([mBall.unit, mBall.price, mBall.priceSource, mBall.catalogStatus], ['箱', '88.00', 'catalog', 'active']);
});

test('7.4-fix R1-P0-2 routes early-normalized model units through matchSynonymUnit using spoken unit', async () => {
  const catalog = variants([
    ['D1', '1', '冻品', '海欣鱼丸500g', '海欣', '鱼丸', '500g', '单规格', '袋', '6', '在售', '已核实', ''],
    ['D1', '2', '冻品', '海欣鱼丸500g', '海欣', '鱼丸', '500g', '单规格', '盒', '12', '在售', '已核实', ''],
  ]);
  const client = { query: async () => ({ rows: [] }) };

  // 1. 库内同时存在「袋 ¥6」与「盒 ¥12」两条在售散件规格；原话报「1 个」，模型提前吐「1 袋」-> 必须拦截留空
  const multiPiece = draftWith(item('鱼丸', { unit: '袋', quantity: '1' }));
  await applyCatalogToDraft(client, 'account', multiPiece, draftWith(), catalog, '甲店鱼丸 1 个');
  const [blocked] = state(multiPiece);
  assert.deepEqual([blocked.unit, blocked.price, blocked.priceSource, blocked.catalogStatus],
    ['个', null, null, 'unit_mismatch']);
  assert.match(blocked.priceHint, /库内仅记/);

  // 2. 分句出现多个不同同层原报单位且不含模型单位时，同样不得放行精确匹配
  const multiSpoken = draftWith(item('鱼丸', { unit: '袋', quantity: '1' }));
  await applyCatalogToDraft(client, 'account', multiSpoken, draftWith(), catalog, '甲店鱼丸 1 个 1 盒');
  const [ambigSpoken] = state(multiSpoken);
  assert.deepEqual([ambigSpoken.price, ambigSpoken.priceSource, ambigSpoken.catalogStatus], [null, null, 'unit_mismatch']);
  assert.match(ambigSpoken.priceHint, /原话未提到该计价单位/);

  // 3. 正向对照：原话明确说「甲店鱼丸 1 袋」且模型输出「1 袋」-> 正常精确命中 ¥6
  const exactPiece = draftWith(item('鱼丸', { unit: '袋', quantity: '1' }));
  await applyCatalogToDraft(client, 'account', exactPiece, draftWith(), catalog, '甲店鱼丸 1 袋');
  const [matched] = state(exactPiece);
  assert.deepEqual([matched.unit, matched.price, matched.priceSource, matched.catalogStatus],
    ['袋', '6.00', 'catalog', 'active']);
});

test('7.4-fix Round-2 regressions: space-separated items, no-catalog cross-tier quote, same-product multi-piece disambiguation, and oral kuai price', async () => {
  const client = { query: async () => ({ rows: [] }) };

  // R2-P0-1: 空格分隔多货品「甲店春卷 1 件 鱼丸 2 袋」与前缀写法「甲店 1 件春卷 2 袋鱼丸」，春卷绝不能借鱼丸的「袋」套袋价
  const twoProductCatalog = variants([
    ['R2A', '1', '冻品', '海欣春卷500g', '海欣', '春卷', '500g', '单规格', '袋', '6', '在售', '已核实', ''],
    ['R2B', '1', '冻品', '海欣鱼丸500g', '海欣', '鱼丸', '500g', '单规格', '袋', '10', '在售', '已核实', ''],
  ]);
  for (const source of ['甲店春卷 1 件 鱼丸 2 袋', '甲店 1 件春卷 2 袋鱼丸']) {
    const spaceDraft = draftWith(
      item('春卷', { id: 'sp-roll', unit: '袋', quantity: '1' }),
      item('鱼丸', { id: 'sp-ball', unit: '袋', quantity: '2' }),
    );
    await applyCatalogToDraft(client, 'account', spaceDraft, draftWith(), twoProductCatalog, source);
    const [roll, ball] = state(spaceDraft);
    assert.deepEqual([roll.price, roll.priceSource, roll.catalogStatus], [null, null, 'unit_mismatch'], source);
    assert.match(roll.priceHint, /原话未提到该计价单位/, source);
    assert.deepEqual([ball.unit, ball.price, ball.priceSource, ball.catalogStatus], ['袋', '10.00', 'catalog', 'active'], source);
  }

  // R2-P0-2: 无货品库、无熟客价账号「甲店春卷 1 件，每包 6 元」，模型输出 1 包、单价 6 -> 必须清空单价并拦截
  const noCatalogDraft = draftWith(item('春卷', { unit: '包', quantity: '1', price: '6' }));
  const noCatalogResult = await applyCatalogToDraft(client, 'account', noCatalogDraft, draftWith(), [], '甲店春卷 1 件，每包 6 元');
  const [noCatRow] = state(noCatalogDraft);
  assert.deepEqual([noCatRow.price, noCatRow.priceSource, noCatRow.catalogStatus], [null, null, 'unit_mismatch']);
  assert.match(noCatRow.priceHint, /原话未提到该计价单位/);
  assert.ok(noCatalogResult.decisions?.some(d => d.ruleId === 'catalog.ungrounded_text_price_cleared'));

  // R2-P0-3: 同一鱼丸货品同时有原味袋装 ¥6 与香菇盒装 ¥12，甲店仅存袋装熟客价 ¥5；报「甲店鱼丸 1 个」模型吐「1 袋」-> 熟客消歧不得绕过散件唯一性
  const multiFlavorPieceCatalog = variants([
    ['R2C', '1', '冻品', '海欣鱼丸500g', '海欣', '鱼丸', '500g', '原味', '袋', '6', '在售', '已核实', ''],
    ['R2C', '2', '冻品', '海欣鱼丸500g', '海欣', '鱼丸', '500g', '香菇', '盒', '12', '在售', '已核实', ''],
  ]);
  const regularBagClient = { async query(sql) {
    if (!sql.includes('dispatch.customer_prices')) return { rows: [] };
    return { rows: [{ ...customerPriceKey(multiFlavorPieceCatalog[0]), customerId: 'party-jia',
      catalogVariantId: multiFlavorPieceCatalog[0].variantId, priceCents: '500', updatedAt: new Date('2026-01-01') }] };
  } };
  const disambigBlocked = draftWith(item('鱼丸', { unit: '袋', quantity: '1' }));
  disambigBlocked.customers[0].partyId = 'party-jia';
  await applyCatalogToDraft(regularBagClient, 'account', disambigBlocked, draftWith(), multiFlavorPieceCatalog, '甲店鱼丸 1 个');
  const [blockedBall] = state(disambigBlocked);
  assert.deepEqual([blockedBall.unit, blockedBall.price, blockedBall.priceSource, blockedBall.catalogStatus],
    ['个', null, null, 'ambiguous']);

  // 正向对照：原话明确说「甲店鱼丸 1 袋」-> 走精确单位，正常带出原味袋装熟客价 ¥5
  const disambigExact = draftWith(item('鱼丸', { unit: '袋', quantity: '1' }));
  disambigExact.customers[0].partyId = 'party-jia';
  await applyCatalogToDraft(regularBagClient, 'account', disambigExact, draftWith(), multiFlavorPieceCatalog, '甲店鱼丸 1 袋');
  const [exactBall] = state(disambigExact);
  assert.deepEqual([exactBall.unit, exactBall.price, exactBall.priceSource, exactBall.catalogStatus],
    ['袋', '5.00', 'customer_price', 'active']);

  // R2-P1: 口语报价「甲店春卷 1 包 6 块」中的「块」是金额词不是计数单位，合法报价必须保留
  const oralKuai = draftWith(item('春卷', { unit: '袋', quantity: '1', price: '6' }));
  await applyCatalogToDraft(client, 'account', oralKuai, draftWith(), twoProductCatalog, '甲店春卷 1 包 6 块');
  const [kuaiRow] = state(oralKuai);
  assert.deepEqual([kuaiRow.unit, kuaiRow.price, kuaiRow.priceSource, kuaiRow.catalogStatus],
    ['袋', '6', 'spoken', 'active']);
  assert.equal(kuaiRow.priceHint, '原报「包」已按「袋」匹配');
});

test('7.4-fix R3-P0-1 isolates same-product unit grounding across customers for comma, space, unnamed, no-catalog, and preserves same-customer continuations', async () => {
  const springRollCatalog = variants([
    ['R3A', '1', '冻品', '海欣春卷500g', '海欣', '春卷', '500g', '单规格', '袋', '6', '在售', '已核实', ''],
  ]);
  const client = { query: async () => ({ rows: [] }) };
  const multiCustomerDraft = (...entries) => ({
    id: 'draft',
    revision: 1,
    customers: entries.map(([id, customer, items, partyId = null]) => ({ id, customer, partyId, items })),
  });

  // 1. 逗号分隔跨店：「甲店春卷 1 件，乙店春卷 2 袋」，模型两行均吐「袋」-> 甲店拦截留空，乙店正常配 ¥6.00
  const commaDraft = multiCustomerDraft(
    ['c-jia', '甲店', [item('春卷', { id: 'r3-comma-jia', unit: '袋', quantity: '1' })]],
    ['c-yi', '乙店', [item('春卷', { id: 'r3-comma-yi', unit: '袋', quantity: '2' })]],
  );
  const commaResult = await applyCatalogToDraft(
    client, 'account', commaDraft, multiCustomerDraft(), springRollCatalog, '甲店春卷 1 件，乙店春卷 2 袋',
  );
  const [commaJia, commaYi] = state(commaDraft);
  assert.deepEqual([commaJia.price, commaJia.priceSource, commaJia.catalogStatus], [null, null, 'unit_mismatch'],
    '逗号分隔跨店：甲店春卷绝不能借乙店的「袋」套袋价');
  assert.match(commaJia.priceHint, /原话未提到该计价单位/);
  assert.ok(commaResult.decisions?.some(d => d.ruleId === 'catalog.unit_mismatch_price_cleared' && d.target === '甲店 春卷'));
  assert.deepEqual([commaYi.unit, commaYi.price, commaYi.priceSource, commaYi.catalogStatus, commaYi.priceHint],
    ['袋', '6.00', 'catalog', 'active', null], '逗号分隔跨店：乙店春卷正常精确配袋价 ¥6.00');

  // 2. 空格分隔跨店：「甲店春卷 1 件 乙店春卷 2 袋」，模型两行均吐「袋」-> 甲店拦截留空，乙店正常配 ¥6.00
  const spaceDraft = multiCustomerDraft(
    ['c-jia', '甲店', [item('春卷', { id: 'r3-space-jia', unit: '袋', quantity: '1' })]],
    ['c-yi', '乙店', [item('春卷', { id: 'r3-space-yi', unit: '袋', quantity: '2' })]],
  );
  await applyCatalogToDraft(
    client, 'account', spaceDraft, multiCustomerDraft(), springRollCatalog, '甲店春卷 1 件 乙店春卷 2 袋',
  );
  const [spaceJia, spaceYi] = state(spaceDraft);
  assert.deepEqual([spaceJia.price, spaceJia.priceSource, spaceJia.catalogStatus], [null, null, 'unit_mismatch'],
    '空格分隔跨店：甲店春卷绝不能借乙店的「袋」套袋价');
  assert.match(spaceJia.priceHint, /原话未提到该计价单位/);
  assert.deepEqual([spaceYi.unit, spaceYi.price, spaceYi.priceSource, spaceYi.catalogStatus, spaceYi.priceHint],
    ['袋', '6.00', 'catalog', 'active', null], '空格分隔跨店：乙店春卷正常精确配袋价 ¥6.00');

  // 3. 正向对照：「甲店春卷 1 包，乙店春卷 2 袋」，模型两行均吐「袋」-> 甲店按本分句「包」走同义互通配 ¥6.00，乙店精确配 ¥6.00
  const synonymDraft = multiCustomerDraft(
    ['c-jia', '甲店', [item('春卷', { id: 'r3-syn-jia', unit: '袋', quantity: '1' })]],
    ['c-yi', '乙店', [item('春卷', { id: 'r3-syn-yi', unit: '袋', quantity: '2' })]],
  );
  await applyCatalogToDraft(
    client, 'account', synonymDraft, multiCustomerDraft(), springRollCatalog, '甲店春卷 1 包，乙店春卷 2 袋',
  );
  const [synJia, synYi] = state(synonymDraft);
  assert.deepEqual([synJia.unit, synJia.price, synJia.priceSource, synJia.catalogStatus, synJia.priceHint],
    ['袋', '6.00', 'catalog', 'active', '原报「包」已按「袋」匹配'],
    '正向对照：甲店按本分句「包」走同义互通配袋价并保留同义提示');
  assert.deepEqual([synYi.unit, synYi.price, synYi.priceSource, synYi.catalogStatus, synYi.priceHint],
    ['袋', '6.00', 'catalog', 'active', null],
    '正向对照：乙店按本分句「袋」精确配袋价');

  // 4. 换行跨店与未命名首店跨店：均须排除归属乙店的分句，甲店/未命名首店拦截留空，乙店正常配价
  for (const [label, firstCustomer, source] of [
    ['multiline', '甲店', '甲店：\n春卷 1 件\n乙店：\n春卷 2 袋'],
    ['unnamed-comma', '', '春卷 1 件，乙店春卷 2 袋'],
    ['unnamed-space', '', '春卷 1 件 乙店春卷 2 袋'],
  ]) {
    const edgeDraft = multiCustomerDraft(
      ['c-1', firstCustomer, [item('春卷', { id: `r3-${label}-1`, unit: '袋', quantity: '1' })]],
      ['c-2', '乙店', [item('春卷', { id: `r3-${label}-2`, unit: '袋', quantity: '2' })]],
    );
    await applyCatalogToDraft(client, 'account', edgeDraft, multiCustomerDraft(), springRollCatalog, source);
    const [firstRow, secondRow] = state(edgeDraft);
    assert.deepEqual([firstRow.price, firstRow.priceSource, firstRow.catalogStatus], [null, null, 'unit_mismatch'], label);
    assert.match(firstRow.priceHint, /原话未提到该计价单位/, label);
    assert.deepEqual([secondRow.unit, secondRow.price, secondRow.priceSource, secondRow.catalogStatus],
      ['袋', '6.00', 'catalog', 'active'], label);
  }

  // 5. 无货品库路径跨店隔离：「甲店春卷 1 件 6 元，乙店春卷 2 袋」，甲店吐「袋」带单价 6 -> 拦截清空并标 unit_mismatch
  const noCatalogCross = multiCustomerDraft(
    ['c-jia', '甲店', [item('春卷', { id: 'r3-nocat-jia', unit: '袋', quantity: '1', price: '6' })]],
    ['c-yi', '乙店', [item('春卷', { id: 'r3-nocat-yi', unit: '袋', quantity: '2', price: null })]],
  );
  const noCatalogRes = await applyCatalogToDraft(
    client, 'account', noCatalogCross, multiCustomerDraft(), [], '甲店春卷 1 件 6 元，乙店春卷 2 袋',
  );
  const [noCatJia] = state(noCatalogCross);
  assert.deepEqual([noCatJia.price, noCatJia.priceSource, noCatJia.catalogStatus], [null, null, 'unit_mismatch']);
  assert.match(noCatJia.priceHint, /原话未提到该计价单位/);
  assert.ok(noCatalogRes.decisions?.some(d => d.ruleId === 'catalog.ungrounded_text_price_cleared'));

  // 6. 同一客户内多条逗号续句保底（不误伤 s6-text-cases 模式）
  const multiClauseDraft = multiCustomerDraft(
    ['c-li', '小李', [
      item('水饺', { id: 'r3-li-box', brand: '安井', specification: '500g', unit: '箱', quantity: '3', price: '80' }),
      item('水饺', { id: 'r3-li-bag', brand: '安井', specification: '500g', unit: '袋', quantity: '3', price: '20' }),
    ]],
    ['c-zhao', '赵记', [
      item('水饺', { id: 'r3-zhao-box', brand: '三全', specification: '500g', unit: '箱', quantity: '1', price: '75' }),
    ]],
  );
  await applyCatalogToDraft(
    client, 'account', multiClauseDraft, multiCustomerDraft(), [],
    '小李要安井水饺500g，3箱每箱80元，再要同款3袋每袋20元。赵记另要三全水饺500g一箱，每箱75元。',
  );
  assert.deepEqual(state(multiClauseDraft).map(row => [row.unit, row.price, row.priceSource]), [
    ['箱', '80', 'spoken'],
    ['袋', '20', 'spoken'],
    ['箱', '75', 'spoken'],
  ], '同客户逗号续句归属不受影响');
});

test('7.4-fix R3-P0-2 blocks cross-tier edit prices and stale prices when model omits unit on both catalog and no-catalog paths', async () => {
  const springRollCatalog = variants([
    ['R3B', '1', '冻品', '海欣春卷500g', '海欣', '春卷', '500g', '单规格', '袋', '6', '在售', '已核实', ''],
  ]);
  const otherProductCatalog = variants([
    ['R3C', '1', '冻品', '海欣鱼丸500g', '海欣', '鱼丸', '500g', '单规格', '袋', '10', '在售', '已核实', ''],
  ]);
  const client = { query: async () => ({ rows: [] }) };
  const baseLine = (extra = {}) => item('春卷', {
    id: 'r3-p0-2-roll', brand: '海欣', specification: '500g', unit: '袋', quantity: '2', price: '6',
    priceSource: 'spoken', ...extra,
  });

  // 1. 有货品库：订单本已有「甲店春卷 2 袋 × ¥6」，发送「甲店春卷改成 1 件，单价 60 元」且模型漏传 unit（仍为袋）
  //    无论旧价来源是 catalog / spoken / manual / customer_price / null，均不得放行 ¥60 或残留旧 ¥6。
  for (const origin of ['catalog', 'spoken', 'manual', 'customer_price', null]) {
    const before = draftWith(baseLine({
      price: origin === 'catalog' ? '6.00' : '6',
      priceSource: origin,
      catalogProductId: springRollCatalog[0].productId,
      catalogVariantId: springRollCatalog[0].variantId,
      catalogStatus: 'active',
    }));
    const source = '甲店春卷改成 1 件，单价 60 元';
    const edited = prepareEdits(before, { operations: [{ action: 'update', target: 1, quantity: '1', price: '60' }] },
      [], source, undefined, false, undefined, true);
    assert.ok(edited.draft, `prepareEdits failed for origin=${origin}: ${JSON.stringify(edited)}`);
    const result = await applyCatalogToDraft(client, 'account', edited.draft, before, springRollCatalog, source);
    const [row] = state(edited.draft);
    assert.deepEqual([row.quantity, row.unit, row.price, row.priceSource, row.catalogStatus, row.catalogVariantId],
      ['1', '袋', null, null, 'unit_mismatch', null],
      `有库跨层改单漏传单位不得保留 ¥60 或旧 ¥6 (origin=${origin})`);
    assert.match(row.priceHint, /原话未提到该计价单位/, `origin=${origin}`);
    assert.ok(result.decisions?.some(d => d.ruleId === 'catalog.ungrounded_text_price_cleared'), `origin=${origin}`);
    assert.ok(result.decisions?.some(d => d.ruleId === 'catalog.unit_mismatch_price_cleared'), `origin=${origin}`);
  }

  // 2. 有货品库：只改数量和单位不报新价（「甲店春卷改成 1 件」），模型只改 quantity 漏传 unit -> 同样清空旧价
  for (const origin of ['spoken', 'manual', 'catalog']) {
    const before = draftWith(baseLine({
      priceSource: origin,
      catalogProductId: springRollCatalog[0].productId,
      catalogVariantId: springRollCatalog[0].variantId,
      catalogStatus: 'active',
    }));
    const source = '甲店春卷改成 1 件';
    const edited = prepareEdits(before, { operations: [{ action: 'update', target: 1, quantity: '1' }] },
      [], source, undefined, false, undefined, true);
    const result = await applyCatalogToDraft(client, 'account', edited.draft, before, springRollCatalog, source);
    const [row] = state(edited.draft);
    assert.deepEqual([row.quantity, row.unit, row.price, row.priceSource, row.catalogStatus],
      ['1', '袋', null, null, 'unit_mismatch'], `有库无新价跨层漏传单位须清空旧价 (origin=${origin})`);
    assert.match(row.priceHint, /原话未提到该计价单位/);
    assert.ok(result.decisions?.some(d => d.ruleId === 'catalog.unit_mismatch_price_cleared'));
  }

  // 3. 有其他货品库（或库外熟客价）但春卷属库外货品时，同场景同样清空为 unit_mismatch，不套旧价或熟客袋价
  const regularBagClient = { async query(sql) {
    if (!sql.includes('dispatch.customer_prices')) return { rows: [] };
    return { rows: [{ ...customerPriceKey({ product: '春卷', brand: '海欣', specification: '500g', unit: '袋' }),
      customerId: 'party-jia', catalogVariantId: null, priceCents: '500', updatedAt: new Date('2026-01-01') }] };
  } };
  const extBefore = draftWith(baseLine({ priceSource: 'spoken' }));
  extBefore.customers[0].partyId = 'party-jia';
  const extSource = '甲店春卷改成 1 件，单价 60 元';
  const extEdited = prepareEdits(extBefore, { operations: [{ action: 'update', target: 1, quantity: '1', price: '60' }] },
    [], extSource, undefined, false, undefined, true);
  await applyCatalogToDraft(regularBagClient, 'account', extEdited.draft, extBefore, otherProductCatalog, extSource);
  const [extRow] = state(extEdited.draft);
  assert.deepEqual([extRow.quantity, extRow.unit, extRow.price, extRow.priceSource, extRow.catalogStatus],
    ['1', '袋', null, null, 'unit_mismatch'], '库外货品含熟客袋价时跨层漏传单位同样必须清空');
  assert.match(extRow.priceHint, /原话未提到该计价单位/);

  // 4. 无货品库（且无熟客价）：「甲店春卷改成 1 件，单价 60 元」与「甲店春卷改成 1 件」模型漏传 unit -> 同样清空并标 unit_mismatch
  for (const [label, source, op] of [
    ['no-catalog-with-price', '甲店春卷改成 1 件，单价 60 元', { action: 'update', target: 1, quantity: '1', price: '60' }],
    ['no-catalog-without-price', '甲店春卷改成 1 件', { action: 'update', target: 1, quantity: '1' }],
  ]) {
    for (const origin of ['spoken', 'manual', null]) {
      const before = draftWith(baseLine({ brand: '', specification: '', priceSource: origin }));
      const edited = prepareEdits(before, { operations: [op] }, [], source, undefined, false, undefined, false);
      assert.ok(edited.draft, `${label}/${origin}: ${JSON.stringify(edited)}`);
      const result = await applyCatalogToDraft(client, 'account', edited.draft, before, [], source);
      const [row] = state(edited.draft);
      assert.deepEqual([row.quantity, row.unit, row.price, row.priceSource, row.catalogStatus],
        ['1', '袋', null, null, 'unit_mismatch'], `${label} (origin=${origin})`);
      assert.match(row.priceHint, /原话未提到该计价单位/, `${label} (origin=${origin})`);
      assert.ok(result.decisions?.some(d => d.ruleId === 'catalog.ungrounded_text_price_cleared'), `${label} (origin=${origin})`);
    }
  }

  // 5. 正向对照（有货品库 & 无货品库）：只改量改价、同层「包」改量改价、单改价、单改量均正常放行
  for (const [mode, catalogArg, catalogEnabled] of [
    ['with-catalog', springRollCatalog, true],
    ['no-catalog', [], false],
  ]) {
    for (const [source, op, expected] of [
      ['甲店春卷数量改成 3，单价改成 8 元', { action: 'update', target: 1, quantity: '3', price: '8' }, ['3', '袋', '8', 'spoken']],
      ['甲店春卷改成 3 包，每包 8 元', { action: 'update', target: 1, quantity: '3', price: '8' }, ['3', '袋', '8', 'spoken']],
      ['甲店春卷单价改成 18 元', { action: 'update', target: 1, price: '18' }, ['2', '袋', '18', 'spoken']],
      ['甲店春卷数量改成 3', { action: 'update', target: 1, quantity: '3' }, ['3', '袋', '6', 'spoken']],
    ]) {
      const before = draftWith(baseLine({
        brand: catalogEnabled ? '海欣' : '',
        specification: catalogEnabled ? '500g' : '',
        priceSource: 'spoken',
      }));
      const edited = prepareEdits(before, { operations: [op] }, [], source, undefined, false, undefined, catalogEnabled);
      assert.ok(edited.draft, `${mode} ${source}: ${JSON.stringify(edited)}`);
      await applyCatalogToDraft(client, 'account', edited.draft, before, catalogArg, source);
      const [row] = state(edited.draft);
      assert.deepEqual([row.quantity, row.unit, row.price, row.priceSource], expected, `${mode}: ${source}`);
    }
  }
});

test('7.4-fix R3-P0-3 marks ungrounded unpriced no-catalog and external lines as unit_mismatch without breaking unitless stubs', async () => {
  const client = { async query(sql) {
    assert.match(sql, /dispatch\.(?:parties|customer_aliases)/);
    return { rows: [] };
  } };
  const unnamedDraft = (...items) => ({
    id: 'draft-r3-p0-3',
    revision: 1,
    customers: [{ id: 'c-unnamed', customer: '', items }],
  });

  // 1. 无货品库未命名单：「春卷 1 件」模型吐「1 袋」且 price: null -> 必须留存 unit_mismatch 拦截标记
  const crossTier = unnamedDraft(item('春卷', { id: 'r3-p0-3-cross', unit: '袋', quantity: '1', price: null }));
  const crossRes = await applyCatalogToDraft(client, 'account', crossTier, unnamedDraft(), [], '春卷 1 件');
  const [crossRow] = state(crossTier);
  assert.deepEqual([crossRow.unit, crossRow.price, crossRow.priceSource, crossRow.catalogStatus],
    ['袋', null, null, 'unit_mismatch']);
  assert.match(crossRow.priceHint, /原话未提到该计价单位/);
  assert.ok(crossRes.decisions?.some(d => d.ruleId === 'catalog.unit_mismatch_price_cleared'));

  // 2. 正向对照：无货品库同层「包」/ 精确「袋」不误标 unit_mismatch
  for (const source of ['春卷 1 包', '春卷 1 袋']) {
    const okDraft = unnamedDraft(item('春卷', { id: `r3-p0-3-ok-${source}`, unit: '袋', quantity: '1', price: null }));
    const okCopy = structuredClone(okDraft);
    const okRes = await applyCatalogToDraft(client, 'account', okDraft, unnamedDraft(), [], source);
    assert.deepEqual(okDraft, okCopy, `正向对照不应改动原行: ${source}`);
    assert.deepEqual(okRes, { lines: [], changes: [] }, `正向对照不应产出拦截裁决: ${source}`);
  }

  // 3. 无单位存根保底：原话不含任何数量单位（如「小店报单」）时不得误标 unit_mismatch
  const unitless = unnamedDraft(item('临时肠', { id: 'r3-p0-3-stub', unit: '箱', quantity: '2', price: null }));
  const unitlessCopy = structuredClone(unitless);
  const unitlessRes = await applyCatalogToDraft(client, 'account', unitless, unnamedDraft(), [], '小店报单');
  assert.deepEqual(unitlessRes, { lines: [], changes: [] });
  assert.deepEqual(unitless, unitlessCopy);

  // 4. 库外货品（账号有其他货品库）或同趟存在其他客户熟客价（走主路径 unmatched/external）同样留存 unit_mismatch 拦截标记
  const otherCatalog = variants([
    ['R3P03', '1', '冻品', '海欣鱼丸500g', '海欣', '鱼丸', '500g', '单规格', '袋', '10', '在售', '已核实', ''],
  ]);
  const externalDraft = unnamedDraft(item('春卷', { id: 'r3-p0-3-ext', unit: '袋', quantity: '1', price: null }));
  const extRes = await applyCatalogToDraft(client, 'account', externalDraft, unnamedDraft(), otherCatalog, '春卷 1 件');
  const [extRow] = state(externalDraft);
  assert.deepEqual([extRow.unit, extRow.price, extRow.priceSource, extRow.catalogStatus],
    ['袋', null, null, 'unit_mismatch']);
  assert.match(extRow.priceHint, /原话未提到该计价单位/);
  assert.ok(extRes.decisions?.some(d => d.ruleId === 'catalog.unit_mismatch_price_cleared'));

  const mixedCustomerPriceClient = { async query(sql) {
    if (sql.includes('dispatch.customer_prices')) {
      return { rows: [{ ...customerPriceKey({ product: '鱼丸', brand: '', specification: '', unit: '箱' }),
        customerId: 'party-yi', catalogVariantId: null, priceCents: '8000', updatedAt: new Date('2026-01-01') }] };
    }
    return { rows: [] };
  } };
  const mixedDraft = {
    id: 'draft-r3-p0-3-mixed',
    revision: 1,
    customers: [
      { id: 'c-unnamed', customer: '', items: [item('春卷', { id: 'r3-p0-3-mixed-roll', unit: '袋', quantity: '1', price: null })] },
      { id: 'c-yi', customer: '乙店', partyId: 'party-yi', items: [item('鱼丸', { id: 'r3-p0-3-mixed-fish', unit: '箱', quantity: '1', price: null })] },
    ],
  };
  const mixedRes = await applyCatalogToDraft(
    mixedCustomerPriceClient, 'account', mixedDraft, { id: 'draft-r3-p0-3-mixed', revision: 0, customers: [] },
    [], '春卷 1 件，乙店鱼丸 1 箱',
  );
  const [mixedRoll, mixedFish] = state(mixedDraft);
  assert.deepEqual([mixedRoll.unit, mixedRoll.price, mixedRoll.priceSource, mixedRoll.catalogStatus],
    ['袋', null, null, 'unit_mismatch']);
  assert.match(mixedRoll.priceHint, /原话未提到该计价单位/);
  assert.ok(mixedRes.decisions?.some(d => d.ruleId === 'catalog.unit_mismatch_price_cleared'));
  assert.deepEqual([mixedFish.unit, mixedFish.price, mixedFish.priceSource], ['箱', '80.00', 'customer_price']);
});

test('7.4-fix R3-P0-4 blocks cross-unit quotes for 套/排/串/罐/听/根/片/kg while preserving same-unit quotes', async () => {
  const catalog = variants([
    ['R3D1', '1', '冻品', '海欣春卷500g', '海欣', '春卷', '500g', '单规格', '袋', '6', '在售', '已核实', ''],
    ['R3D2', '1', '冻品', '海欣礼盒装', '海欣', '礼盒', '2kg', '单规格', '套', '50', '在售', '已核实', ''],
    ['R3D3', '1', '冻品', '大庄园牛肉', '大庄园', '牛肉', '单规格', '单规格', 'kg', '45', '在售', '已核实', ''],
  ]);
  const client = { query: async () => ({ rows: [] }) };

  // 1. 库内春卷仅有袋价 ¥6，原话报「1 包」配跨单位报价（套/排/串/罐/听/根/片/kg），绝不标为 spoken，清空非法报价并回落库内袋价 ¥6.00
  for (const [source, quotedPrice] of [
    ['甲店春卷 1 包，每套 60 元', '60'],
    ['甲店春卷 1 包，60 元/套', '60'],
    ['甲店春卷 1 包，60块一套', '60'],
    ['甲店春卷 1 包，每排 50 元', '50'],
    ['甲店春卷 1 包，每串 15 元', '15'],
    ['甲店春卷 1 包，每罐 25 元', '25'],
    ['甲店春卷 1 包，每听 8 元', '8'],
    ['甲店春卷 1 包，每根 5 元', '5'],
    ['甲店春卷 1 包，每片 3 元', '3'],
    ['甲店春卷 1 包，每kg 30 元', '30'],
    ['甲店春卷 1 包，30元/kg', '30'],
    ['甲店春卷 1 包，每KG 30 元', '30'],
  ]) {
    const draft = draftWith(item('春卷', { id: `r3-p0-4-${quotedPrice}`, unit: '袋', quantity: '1', price: quotedPrice }));
    const res = await applyCatalogToDraft(client, 'account', draft, draftWith(), catalog, source);
    const [row] = state(draft);
    assert.deepEqual([row.unit, row.price, row.priceSource, row.catalogStatus, row.priceHint],
      ['袋', '6.00', 'catalog', 'active', '原报「包」已按「袋」匹配'],
      `跨单位报价不得标为 spoken，须回落库内袋价: ${source}`);
    assert.ok(res.decisions?.some(d => d.ruleId === 'catalog.ungrounded_text_price_cleared'),
      `须记录 catalog.ungrounded_text_price_cleared: ${source}`);
  }

  // 2. 无货品库路径同样拦截跨单位报价（「每套 60 元」「60块一套」「每排 50 元」「每kg 30 元」），不得标为 spoken
  for (const [source, quotedPrice] of [
    ['甲店春卷 1 包，每套 60 元', '60'],
    ['甲店春卷 1 包，60块一套', '60'],
    ['甲店春卷 1 包，每排 50 元', '50'],
    ['甲店春卷 1 包，每kg 30 元', '30'],
  ]) {
    const noCatDraft = draftWith(item('春卷', { id: `r3-p0-4-nocat-${quotedPrice}`, unit: '袋', quantity: '1', price: quotedPrice }));
    const noCatRes = await applyCatalogToDraft(client, 'account', noCatDraft, draftWith(), [], source);
    const [row] = state(noCatDraft);
    assert.deepEqual([row.price, row.priceSource], [null, null], `无库跨单位报价须清空待补: ${source}`);
    assert.ok(noCatRes.decisions?.some(d => d.ruleId === 'catalog.ungrounded_text_price_cleared'), source);
  }

  // 3. 正向对照：库内与库外单位本身为「套」的货品，报「每套 60 元」「60 元/套」「60块一套」正常保留 spoken 报价 ¥60
  for (const [label, targetCatalog, product] of [
    ['in-catalog', catalog, '礼盒'],
    ['external-with-catalog', catalog, '年货礼盒'],
    ['no-catalog', [], '礼盒'],
  ]) {
    for (const source of [
      `甲店${product} 1 套，每套 60 元`,
      `甲店${product} 1 套，60 元/套`,
      `甲店${product} 1 套，60块一套`,
    ]) {
      const positiveDraft = draftWith(item(product, { id: `r3-p0-4-pos-${label}`, unit: '套', quantity: '1', price: '60' }));
      const positiveRes = await applyCatalogToDraft(client, 'account', positiveDraft, draftWith(), targetCatalog, source);
      const [row] = state(positiveDraft);
      assert.deepEqual([row.unit, row.price, row.priceSource], ['套', '60', 'spoken'], `${label}: ${source}`);
      assert.equal(Boolean(positiveRes.decisions?.some(d => d.ruleId === 'catalog.ungrounded_text_price_cleared')),
        false, `${label}: ${source}`);
    }
  }

  // 4. 正向对照：单位本身为「kg」/「排」时，同单位报价同样正常保留 spoken
  const kgDraft = draftWith(item('牛肉', { id: 'r3-p0-4-pos-kg', unit: 'kg', quantity: '1', price: '30' }));
  await applyCatalogToDraft(client, 'account', kgDraft, draftWith(), catalog, '甲店牛肉 1 kg，每kg 30 元');
  const [kgRow] = state(kgDraft);
  assert.deepEqual([kgRow.unit, kgRow.price, kgRow.priceSource, kgRow.catalogStatus], ['kg', '30', 'spoken', 'active']);

  const rowDraft = draftWith(item('酸奶', { id: 'r3-p0-4-pos-pai', unit: '排', quantity: '1', price: '50' }));
  await applyCatalogToDraft(client, 'account', rowDraft, draftWith(), [], '甲店酸奶 1 排，每排 50 元');
  const [paiRow] = state(rowDraft);
  assert.deepEqual([paiRow.unit, paiRow.price, paiRow.priceSource], ['排', '50', 'spoken']);
});

test('7.4-fix R4-P0-1 isolates same-product different-spec clauses on both catalog and no-catalog paths', async () => {
  const springRollCatalog = variants([
    ['R4A', '1', '冻品', '海欣春卷500g', '海欣', '春卷', '500g', '单规格', '袋', '6', '在售', '已核实', ''],
    ['R4A', '2', '冻品', '海欣春卷1kg', '海欣', '春卷', '1kg', '单规格', '袋', '10', '在售', '已核实', ''],
    ['R4A', '3', '冻品', '海欣春卷1500g', '海欣', '春卷', '1500g', '单规格', '袋', '15', '在售', '已核实', ''],
  ]);
  const client = { query: async () => ({ rows: [] }) };
  const makeTwoSpecDraft = (prefix, extra500 = {}, extra1kg = {}) => draftWith(
    item('春卷', { id: `${prefix}-500g`, brand: '海欣', specification: '500g', unit: '袋', quantity: '1', ...extra500 }),
    item('春卷', { id: `${prefix}-1kg`, brand: '海欣', specification: '1kg', unit: '袋', quantity: '2', ...extra1kg }),
  );

  // 1. 逗号分隔与空格分隔（含品名规格间有空格）：500g 行报「1件」、1kg 行报「2袋」，模型两行均吐「袋」
  for (const [label, source] of [
    ['comma', '甲店海欣春卷500g 1件，海欣春卷1kg 2袋'],
    ['comma-spaced', '甲店海欣春卷 500g 1件，海欣春卷 1kg 2袋'],
    ['space', '甲店海欣春卷500g 1件 海欣春卷1kg 2袋'],
    ['space-spaced', '甲店海欣春卷 500g 1件 海欣春卷 1kg 2袋'],
  ]) {
    const draft = makeTwoSpecDraft(`r4-p0-1-${label}`);
    const res = await applyCatalogToDraft(client, 'account', draft, draftWith(), springRollCatalog, source);
    const [row500, row1kg] = state(draft);
    assert.deepEqual([row500.price, row500.priceSource, row500.catalogStatus], [null, null, 'unit_mismatch'],
      `${label}: 500g 行绝不能借 1kg 行的「袋」套袋价`);
    assert.match(row500.priceHint, /原话未提到该计价单位/, label);
    assert.ok(res.decisions?.some(d => d.ruleId === 'catalog.unit_mismatch_price_cleared'), label);
    assert.deepEqual([row1kg.unit, row1kg.price, row1kg.priceSource, row1kg.catalogStatus, row1kg.priceHint],
      ['袋', '10.00', 'catalog', 'active', null], `${label}: 1kg 行应正常配袋价 ¥10.00`);
  }

  // 2. 500g 与 1500g 数值边界：500g 不得误命中 1500g 分句
  const boundaryDraft = draftWith(
    item('春卷', { id: 'r4-p0-1-500-b', brand: '海欣', specification: '500g', unit: '袋', quantity: '1' }),
    item('春卷', { id: 'r4-p0-1-1500-b', brand: '海欣', specification: '1500g', unit: '袋', quantity: '2' }),
  );
  await applyCatalogToDraft(
    client, 'account', boundaryDraft, draftWith(), springRollCatalog, '甲店海欣春卷500g 1件，海欣春卷1500g 2袋',
  );
  const [b500, b1500] = state(boundaryDraft);
  assert.deepEqual([b500.price, b500.catalogStatus], [null, 'unit_mismatch']);
  assert.match(b500.priceHint, /原话未提到该计价单位/);
  assert.deepEqual([b1500.unit, b1500.price, b1500.priceSource, b1500.catalogStatus], ['袋', '15.00', 'catalog', 'active']);

  // 3. 无货品库路径：逗号与空格分隔同品名不同规格同样隔离，不借同行单位放行单价
  for (const [label, source] of [
    ['nocat-comma', '甲店海欣春卷500g 1件 6元，海欣春卷1kg 2袋'],
    ['nocat-space', '甲店海欣春卷500g 1件 6元 海欣春卷1kg 2袋'],
  ]) {
    const noCatDraft = makeTwoSpecDraft(`r4-p0-1-${label}`, { price: '6' }, { price: null });
    const noCatRes = await applyCatalogToDraft(client, 'account', noCatDraft, draftWith(), [], source);
    const [nc500, nc1kg] = state(noCatDraft);
    assert.deepEqual([nc500.price, nc500.priceSource, nc500.catalogStatus], [null, null, 'unit_mismatch'], label);
    assert.match(nc500.priceHint, /原话未提到该计价单位/, label);
    assert.ok(noCatRes.decisions?.some(d => d.ruleId === 'catalog.ungrounded_text_price_cleared'), label);
    assert.equal(nc1kg.catalogStatus, undefined, label);
  }

  // 4. 正向对照：「甲店海欣春卷500g 1包，海欣春卷1kg 2袋」，模型两行均吐「袋」-> 500g 按本分句「包」走同义互通配 ¥6.00，1kg 精确配 ¥10.00
  for (const [label, source] of [
    ['pos-comma', '甲店海欣春卷500g 1包，海欣春卷1kg 2袋'],
    ['pos-space', '甲店海欣春卷500g 1包 海欣春卷1kg 2袋'],
  ]) {
    const posDraft = makeTwoSpecDraft(`r4-p0-1-${label}`);
    await applyCatalogToDraft(client, 'account', posDraft, draftWith(), springRollCatalog, source);
    const [p500, p1kg] = state(posDraft);
    assert.deepEqual([p500.unit, p500.price, p500.priceSource, p500.catalogStatus, p500.priceHint],
      ['袋', '6.00', 'catalog', 'active', '原报「包」已按「袋」匹配'], `${label}: 500g 同义匹配袋价`);
    assert.deepEqual([p1kg.unit, p1kg.price, p1kg.priceSource, p1kg.catalogStatus, p1kg.priceHint],
      ['袋', '10.00', 'catalog', 'active', null], `${label}: 1kg 精确匹配袋价`);
  }

  // 5. 同规格逗号续句保底：「小李要安井水饺500g，3箱每箱80元，再要同款3袋每袋20元」绝不回退
  const sameSpecDraft = {
    id: 'draft-r4-p0-1-same-spec',
    revision: 1,
    customers: [{
      id: 'c-li',
      customer: '小李',
      partyId: null,
      items: [
        item('水饺', { id: 'r4-li-box', brand: '安井', specification: '500g', unit: '箱', quantity: '3', price: '80' }),
        item('水饺', { id: 'r4-li-bag', brand: '安井', specification: '500g', unit: '袋', quantity: '3', price: '20' }),
      ],
    }],
  };
  await applyCatalogToDraft(
    client, 'account', sameSpecDraft, { id: 'draft-r4-p0-1-same-spec', revision: 0, customers: [] }, [],
    '小李要安井水饺500g，3箱每箱80元，再要同款3袋每袋20元',
  );
  assert.deepEqual(state(sameSpecDraft).map(row => [row.unit, row.price, row.priceSource]), [
    ['箱', '80', 'spoken'],
    ['袋', '20', 'spoken'],
  ], '同规格续句归属不受规格隔离影响');
});

test('7.4-fix R4-P0-2 blocks cross-store price leakage when the quoted store has a wrong unit', async () => {
  const springRollCatalog = variants([
    ['R4B', '1', '冻品', '海欣春卷500g', '海欣', '春卷', '500g', '单规格', '袋', '6', '在售', '已核实', ''],
  ]);
  const client = { query: async () => ({ rows: [] }) };
  const multiCustomerDraft = (...entries) => ({
    id: 'draft-r4-p0-2',
    revision: 1,
    customers: entries.map(([id, customer, items]) => ({ id, customer, partyId: null, items })),
  });

  // 1. 复现场景：库内春卷袋价 ¥6，原话「甲店春卷 1 袋，乙店春卷 1 袋，每袋 60 元」
  //    模型给甲店填 1 袋 × 60、乙店填 1 件 × null -> 甲店必须清空非法报价回落 ¥6.00，乙店拦截留空 unit_mismatch，预览应收 600 分
  const leakDraft = multiCustomerDraft(
    ['c-jia', '甲店', [item('春卷', { id: 'r4-p0-2-jia', unit: '袋', quantity: '1', price: '60' })]],
    ['c-yi', '乙店', [item('春卷', { id: 'r4-p0-2-yi', unit: '件', quantity: '1', price: null })]],
  );
  const leakRes = await applyCatalogToDraft(
    client, 'account', leakDraft, multiCustomerDraft(), springRollCatalog, '甲店春卷 1 袋，乙店春卷 1 袋，每袋 60 元',
  );
  const [leakJia, leakYi] = state(leakDraft);
  assert.deepEqual([leakJia.unit, leakJia.price, leakJia.priceSource, leakJia.catalogStatus],
    ['袋', '6.00', 'catalog', 'active'], '甲店必须清空非法串价并回落库内袋价 ¥6.00');
  assert.ok(leakRes.decisions?.some(d => d.ruleId === 'catalog.ungrounded_text_price_cleared' && d.target === '甲店 春卷'),
    '须记录 catalog.ungrounded_text_price_cleared');
  assert.deepEqual([leakYi.unit, leakYi.price, leakYi.priceSource, leakYi.catalogStatus],
    ['件', null, null, 'unit_mismatch'], '乙店错单位行必须拦截留空 unit_mismatch');
  assert.equal(previewTrip(leakDraft, true).totalCents, 600, '预览应收绝不计入 ¥60');

  // 2. 无货品库路径同样阻断跨店串价
  const noCatLeak = multiCustomerDraft(
    ['c-jia', '甲店', [item('春卷', { id: 'r4-p0-2-nc-jia', unit: '袋', quantity: '1', price: '60' })]],
    ['c-yi', '乙店', [item('春卷', { id: 'r4-p0-2-nc-yi', unit: '件', quantity: '1', price: null })]],
  );
  const noCatRes = await applyCatalogToDraft(
    client, 'account', noCatLeak, multiCustomerDraft(), [], '甲店春卷 1 袋，乙店春卷 1 袋，每袋 60 元',
  );
  const [ncJia, ncYi] = state(noCatLeak);
  assert.deepEqual([ncJia.price, ncJia.priceSource], [null, null], '无库甲店绝不得把乙店 ¥60 写成 spoken');
  assert.ok(noCatRes.decisions?.some(d => d.ruleId === 'catalog.ungrounded_text_price_cleared' && d.target === '甲店 春卷'));
  assert.deepEqual([ncYi.price, ncYi.catalogStatus], [null, 'unit_mismatch']);

  // 3. 正向对照：「甲店春卷 1 袋每袋 50 元，乙店春卷 1 袋每袋 60 元」-> 各自保留 spoken ¥50 与 ¥60
  const posDraft = multiCustomerDraft(
    ['c-jia', '甲店', [item('春卷', { id: 'r4-p0-2-pos-jia', unit: '袋', quantity: '1', price: '50' })]],
    ['c-yi', '乙店', [item('春卷', { id: 'r4-p0-2-pos-yi', unit: '袋', quantity: '1', price: '60' })]],
  );
  await applyCatalogToDraft(
    client, 'account', posDraft, multiCustomerDraft(), springRollCatalog, '甲店春卷 1 袋每袋 50 元，乙店春卷 1 袋每袋 60 元',
  );
  assert.deepEqual(state(posDraft).map(row => [row.unit, row.price, row.priceSource]), [
    ['袋', '50', 'spoken'],
    ['袋', '60', 'spoken'],
  ], '双店独立报价应各自保留 spoken');
});

test('7.4-fix R4-P0-3 prioritizes edit target unit over replaced old unit on both catalog and no-catalog paths', async () => {
  const springRollCatalog = variants([
    ['R4C', '1', '冻品', '海欣春卷500g', '海欣', '春卷', '500g', '单规格', '袋', '6', '在售', '已核实', ''],
  ]);
  const client = { query: async () => ({ rows: [] }) };
  const baseLine = (extra = {}) => item('春卷', {
    id: 'r4-p0-3-roll', brand: '海欣', specification: '500g', unit: '袋', quantity: '2', price: '6',
    priceSource: 'spoken', ...extra,
  });

  // 1. 负向拦截（有货品库 & 无货品库）：同时说出旧单位与跨层新单位，模型漏传 unit（仍为袋）-> 必须清空单价并标 unit_mismatch
  for (const [mode, catalogArg, catalogEnabled] of [
    ['with-catalog', springRollCatalog, true],
    ['no-catalog', [], false],
  ]) {
    for (const [source, op] of [
      ['甲店春卷从 2 袋改成 1 件，单价 60 元', { action: 'update', target: 1, quantity: '1', price: '60' }],
      ['把甲店春卷 2 袋换成 1 件，单价 60 元', { action: 'update', target: 1, quantity: '1', price: '60' }],
      ['甲店春卷从 2 袋改为两箱，单价 60 元', { action: 'update', target: 1, quantity: '2', price: '60' }],
      ['甲店春卷从 2 袋改成 1 件', { action: 'update', target: 1, quantity: '1' }],
    ]) {
      const before = draftWith(baseLine({
        brand: catalogEnabled ? '海欣' : '',
        specification: catalogEnabled ? '500g' : '',
        ...(catalogEnabled ? {
          catalogProductId: springRollCatalog[0].productId,
          catalogVariantId: springRollCatalog[0].variantId,
          catalogStatus: 'active',
        } : {}),
      }));
      const edited = prepareEdits(before, { operations: [op] }, [], source, undefined, false, undefined, catalogEnabled);
      assert.ok(edited.draft, `${mode} ${source}: ${JSON.stringify(edited)}`);
      const res = await applyCatalogToDraft(client, 'account', edited.draft, before, catalogArg, source);
      const [row] = state(edited.draft);
      assert.deepEqual([row.unit, row.price, row.priceSource, row.catalogStatus], ['袋', null, null, 'unit_mismatch'],
        `${mode} 改单旧单位绝不能放行跨层新单价或旧价: ${source}`);
      assert.match(row.priceHint, /原话未提到该计价单位/, `${mode}: ${source}`);
      assert.ok(res.decisions?.some(d =>
        d.ruleId === 'catalog.ungrounded_text_price_cleared' || d.ruleId === 'catalog.unit_mismatch_price_cleared'),
      `${mode}: ${source}`);
    }
  }

  // 2. 正向对照（有货品库 & 无货品库）：同单位改单、同层散件改单、只改数量未提新单位、以及模型正确传 unit='件' 均正常保存 spoken 单价
  for (const [mode, catalogArg, catalogEnabled] of [
    ['with-catalog', springRollCatalog, true],
    ['no-catalog', [], false],
  ]) {
    for (const [source, op, expected] of [
      ['甲店春卷从 2 袋改成 3 袋，单价 8 元', { action: 'update', target: 1, quantity: '3', price: '8' }, ['3', '袋', '8', 'spoken']],
      ['甲店春卷从 2 袋改成 3 包，每包 8 元', { action: 'update', target: 1, quantity: '3', price: '8' }, ['3', '袋', '8', 'spoken']],
      ['甲店春卷从 2 袋改成 3，单价 8 元', { action: 'update', target: 1, quantity: '3', price: '8' }, ['3', '袋', '8', 'spoken']],
      ['甲店春卷从 2 袋改成 3，单价改成 8 块', { action: 'update', target: 1, quantity: '3', price: '8' }, ['3', '袋', '8', 'spoken']],
      ['甲店春卷从 2 袋改成 1 件，单价 60 元', { action: 'update', target: 1, quantity: '1', unit: '件', price: '60' }, ['1', '件', '60', 'spoken']],
    ]) {
      const before = draftWith(baseLine({
        brand: catalogEnabled ? '海欣' : '',
        specification: catalogEnabled ? '500g' : '',
      }));
      const edited = prepareEdits(before, { operations: [op] }, [], source, undefined, false, undefined, catalogEnabled);
      assert.ok(edited.draft, `${mode} ${source}: ${JSON.stringify(edited)}`);
      await applyCatalogToDraft(client, 'account', edited.draft, before, catalogArg, source);
      const [row] = state(edited.draft);
      assert.deepEqual([row.quantity, row.unit, row.price, row.priceSource], expected, `${mode}: ${source}`);
    }
  }
});

test('7.4-fix R4-P0-4 retains ungrounded unit_mismatch across quantity-only edits until unit is grounded', async () => {
  const beefOnlyCatalog = variants([
    ['R4D', '1', '冻品', '大庄园牛肉1kg', '大庄园', '牛肉', '1kg', '单规格', '袋', '45', '在售', '已核实', ''],
  ]);
  const client = { query: async () => ({ rows: [] }) };
  const unnamedDraft = (...items) => ({
    id: 'draft-r4-p0-4',
    revision: 1,
    customers: [{ id: 'c-unnamed', customer: '', partyId: null, items }],
  });

  for (const [mode, catalogArg, catalogEnabled] of [
    ['other-catalog', beefOnlyCatalog, true],
    ['no-catalog', [], false],
  ]) {
    // 1. 首轮无店名「春卷 1 件」，模型吐「1 袋」且 price: null -> 落盘 unit_mismatch
    const turn1 = unnamedDraft(item('春卷', { id: `r4-p0-4-${mode}`, unit: '袋', quantity: '1', price: null }));
    await applyCatalogToDraft(client, 'account', turn1, unnamedDraft(), catalogArg, '春卷 1 件');
    const [afterTurn1] = state(turn1);
    assert.deepEqual([afterTurn1.unit, afterTurn1.price, afterTurn1.catalogStatus], ['袋', null, 'unit_mismatch'], mode);
    assert.match(afterTurn1.priceHint, /原话未提到该计价单位/, mode);

    // 2. 二轮只改数量「春卷数量改成 3」（不提单位、无新价）-> 必须继续保留 unit_mismatch 与原话未提到该计价单位提示
    const turn2Edit = prepareEdits(
      turn1, { operations: [{ action: 'update', target: 1, quantity: '3' }] }, [], '春卷数量改成 3',
      undefined, false, undefined, catalogEnabled,
    );
    assert.ok(turn2Edit.draft, `${mode}: ${JSON.stringify(turn2Edit)}`);
    const turn2Res = await applyCatalogToDraft(client, 'account', turn2Edit.draft, turn1, catalogArg, '春卷数量改成 3');
    const [afterTurn2] = state(turn2Edit.draft);
    assert.deepEqual([afterTurn2.quantity, afterTurn2.unit, afterTurn2.price, afterTurn2.priceSource, afterTurn2.catalogStatus],
      ['3', '袋', null, null, 'unit_mismatch'], `${mode}: 只改数量绝不得洗白 unit_mismatch`);
    assert.match(afterTurn2.priceHint, /原话未提到该计价单位/, mode);
    assert.ok(turn2Res.decisions?.some(d => d.ruleId === 'catalog.unit_mismatch_price_cleared'), mode);

    // 3. 三轮明确说出合法单位「春卷 3 袋」-> 经 prepareEdits → applyCatalogToDraft 完整解除拦截标记
    const turn3Edit = prepareEdits(
      turn2Edit.draft, { operations: [{ action: 'update', target: 1, quantity: '3', unit: '袋' }] }, [], '春卷 3 袋',
      undefined, false, undefined, catalogEnabled,
    );
    assert.ok(turn3Edit.draft, `${mode}: 同值确认单位不应报已有相同内容: ${JSON.stringify(turn3Edit)}`);
    await applyCatalogToDraft(client, 'account', turn3Edit.draft, turn2Edit.draft, catalogArg, '春卷 3 袋');
    const [afterTurn3] = state(turn3Edit.draft);
    assert.equal(afterTurn3.quantity, '3', mode);
    assert.equal(afterTurn3.catalogStatus === 'unit_mismatch', false, `${mode}: 明确报出合法单位后应解除拦截`);
    assert.equal(Boolean(afterTurn3.priceHint?.includes('原话未提到该计价单位')), false, mode);
  }
});

test('7.4-fix R4-P0-5 blocks colon-delimited cross-unit quotes while preserving matching colon quotes', async () => {
  const catalog = variants([
    ['R4E1', '1', '冻品', '海欣春卷500g', '海欣', '春卷', '500g', '单规格', '袋', '6', '在售', '已核实', ''],
    ['R4E2', '1', '冻品', '海欣礼盒装', '海欣', '礼盒', '2kg', '单规格', '套', '50', '在售', '已核实', ''],
  ]);
  const client = { query: async () => ({ rows: [] }) };

  // 1. 库内春卷袋价 ¥6：「甲店春卷 1 包，每套：60元」与「甲店春卷 1 包，每套:60元」模型吐 1 袋 × 60
  //    -> 绝不标为 spoken，清空非法报价并回落库内袋价 ¥6.00
  for (const source of [
    '甲店春卷 1 包，每套：60元',
    '甲店春卷 1 包，每套:60元',
    '甲店春卷 1 包，每套: 60元',
  ]) {
    const draft = draftWith(item('春卷', { id: 'r4-p0-5-roll', unit: '袋', quantity: '1', price: '60' }));
    const res = await applyCatalogToDraft(client, 'account', draft, draftWith(), catalog, source);
    const [row] = state(draft);
    assert.deepEqual([row.unit, row.price, row.priceSource, row.catalogStatus, row.priceHint],
      ['袋', '6.00', 'catalog', 'active', '原报「包」已按「袋」匹配'],
      `带冒号跨单位报价不得标为 spoken，须回落库内袋价: ${source}`);
    assert.ok(res.decisions?.some(d => d.ruleId === 'catalog.ungrounded_text_price_cleared'), source);
  }

  // 2. 正向对照：库内与库外「礼盒 1 套，每套：60元 / 每套:60元」正常保留 spoken ¥60
  for (const [label, targetCatalog, product] of [
    ['in-catalog', catalog, '礼盒'],
    ['external-with-catalog', catalog, '年货礼盒'],
    ['no-catalog', [], '礼盒'],
  ]) {
    for (const source of [
      `甲店${product} 1 套，每套：60元`,
      `甲店${product} 1 套，每套:60元`,
      `甲店${product} 1 套，每套: 60元`,
    ]) {
      const posDraft = draftWith(item(product, { id: `r4-p0-5-pos-${label}`, unit: '套', quantity: '1', price: '60' }));
      const posRes = await applyCatalogToDraft(client, 'account', posDraft, draftWith(), targetCatalog, source);
      const [row] = state(posDraft);
      assert.deepEqual([row.unit, row.price, row.priceSource], ['套', '60', 'spoken'], `${label}: ${source}`);
      assert.equal(Boolean(posRes.decisions?.some(d => d.ruleId === 'catalog.ungrounded_text_price_cleared')),
        false, `${label}: ${source}`);
    }
  }
});

test('7.4-fix R4-P0-6 keeps new spoken price on same-tier no-catalog edit without self-competition', async () => {
  const client = { query: async () => ({ rows: [] }) };
  const baseLine = () => item('春卷', {
    id: 'r4-p0-6-roll', brand: '', specification: '', unit: '袋', quantity: '2', price: '6', priceSource: 'spoken',
  });

  // 1. 无货品库路径：已有「甲店春卷 2 袋 × ¥6」，同层改单（包/盒）并报新价 ¥8，模型更新 quantity='3', price='8' 且保留 unit='袋'
  //    -> 必须保存 3 袋 × ¥8 (spoken)，previewTrip 应收 2400 分，绝不得自竞争回退 ¥6
  for (const source of [
    '甲店春卷改成 3 包，单价 8 元',
    '甲店春卷改成 3 包，8 元',
    '甲店春卷改成 3 盒，单价 8 元',
  ]) {
    const before = draftWith(baseLine());
    const edited = prepareEdits(
      before, { operations: [{ action: 'update', target: 1, quantity: '3', price: '8' }] }, [], source,
      undefined, true, undefined, false,
    );
    assert.ok(edited.draft, `${source}: ${JSON.stringify(edited)}`);
    const res = await applyCatalogToDraft(client, 'account', edited.draft, before, [], source);
    const [row] = state(edited.draft);
    assert.deepEqual([row.quantity, row.unit, row.price, row.priceSource], ['3', '袋', '8', 'spoken'],
      `无货品库同层改单必须保存新报价 ¥8: ${source}`);
    assert.equal(previewTrip(edited.draft, true).totalCents, 2400, `预览应收应为 2400 分: ${source}`);
    assert.equal(Boolean(res.decisions?.some(d => d.ruleId === 'catalog.ungrounded_text_price_cleared')), false, source);
  }

  // 2. 跨店防串价保底：无货品库同回合甲店改「3 包」报「单价 8 元」、乙店也有春卷未报价
  //    -> 甲店保存 ¥8 (spoken)，乙店即使被模型误填 ¥8 仍不借用甲店报价
  const multiBefore = {
    id: 'draft-r4-p0-6-multi',
    revision: 1,
    customers: [
      { id: 'c-jia', customer: '甲店', partyId: null, items: [baseLine()] },
    ],
  };
  const multiAfter = {
    id: 'draft-r4-p0-6-multi',
    revision: 2,
    customers: [
      { id: 'c-jia', customer: '甲店', partyId: null, items: [
        { ...baseLine(), quantity: '3', price: '8', priceSource: null },
      ] },
      { id: 'c-yi', customer: '乙店', partyId: null, items: [
        item('春卷', { id: 'r4-p0-6-yi', brand: '', specification: '', unit: '袋', quantity: '2', price: '8', priceSource: null }),
      ] },
    ],
  };
  const multiRes = await applyCatalogToDraft(
    client, 'account', multiAfter, multiBefore, [], '甲店春卷改成 3 包，单价 8 元，乙店春卷 2 袋',
  );
  const [jiaRow, yiRow] = state(multiAfter);
  assert.deepEqual([jiaRow.quantity, jiaRow.unit, jiaRow.price, jiaRow.priceSource], ['3', '袋', '8', 'spoken']);
  assert.deepEqual([yiRow.quantity, yiRow.unit, yiRow.price, yiRow.priceSource], ['2', '袋', null, null],
    '乙店未报价时绝不得借用甲店的 ¥8');
  assert.ok(multiRes.decisions?.some(d => d.ruleId === 'catalog.ungrounded_text_price_cleared' && d.target === '乙店 春卷'));
});

test('7.4-fix R5-P0-1 narrows omitted-name peer spec boundaries without crossing 500g/1500g', async () => {
  const catalog = variants([
    ['R5A1', '1', '冻品', '海欣春卷500g', '海欣', '春卷', '500g', '单规格', '袋', '6', '在售', '已核实', ''],
    ['R5A1', '2', '冻品', '海欣春卷1kg', '海欣', '春卷', '1kg', '单规格', '袋', '10', '在售', '已核实', ''],
    ['R5A1', '3', '冻品', '海欣春卷1500g', '海欣', '春卷', '1500g', '单规格', '袋', '15', '在售', '已核实', ''],
    ['R5A2', '1', '冻品', '安井水饺500g', '安井', '水饺', '500g', '单规格', '袋', '20', '在售', '已核实', ''],
  ]);
  const client = { query: async () => ({ rows: [] }) };

  // 1. 有货品库：空格与逗号分隔省略第二段品名，模型两行均吐「袋」
  //    -> 500g 行仅保留前段「1件」，拦截 unit_mismatch 留空；1kg 行保留后段「1kg 2袋」，精确配 ¥10.00，预览合计 2000 分
  for (const source of [
    '甲店海欣春卷500g 1件 1kg 2袋',
    '甲店海欣春卷500g 1件，1kg 2袋',
  ]) {
    const draft = draftWith(
      item('海欣春卷', { id: 'r5-p0-1-500g', specification: '500g', unit: '袋', quantity: '1', price: null }),
      item('海欣春卷', { id: 'r5-p0-1-1kg', specification: '1kg', unit: '袋', quantity: '2', price: null }),
    );
    const res = await applyCatalogToDraft(client, 'account', draft, draftWith(), catalog, source);
    const [row500g, row1kg] = state(draft);
    assert.deepEqual([row500g.unit, row500g.price, row500g.priceSource, row500g.catalogStatus],
      ['袋', null, null, 'unit_mismatch'], `${source}: 500g 行不得借用后段 1kg 的 2袋`);
    assert.match(row500g.priceHint, /原话未提到该计价单位/, source);
    assert.deepEqual([row1kg.unit, row1kg.price, row1kg.priceSource, row1kg.catalogStatus],
      ['袋', '10.00', 'catalog', 'active'], `${source}: 1kg 行应精确配袋价 ¥10.00`);
    assert.equal(previewTrip(draft, true).totalCents, 2000, `${source}: 预览合计应为 2000 分`);
    assert.ok(res.decisions?.some(d => d.ruleId === 'catalog.unit_mismatch_price_cleared'), source);
  }

  // 2. 反向省略品名验证：前段 500g 报「1袋」、后段 1kg 报「2件」而模型吐「袋」-> 1kg 行绝不借用前段「1袋」
  const revDraft = draftWith(
    item('海欣春卷', { id: 'r5-p0-1-rev-500g', specification: '500g', unit: '袋', quantity: '1', price: null }),
    item('海欣春卷', { id: 'r5-p0-1-rev-1kg', specification: '1kg', unit: '袋', quantity: '2', price: null }),
  );
  await applyCatalogToDraft(client, 'account', revDraft, draftWith(), catalog, '甲店海欣春卷500g 1袋 1kg 2件');
  const [rev500g, rev1kg] = state(revDraft);
  assert.deepEqual([rev500g.price, rev500g.catalogStatus], ['6.00', 'active']);
  assert.deepEqual([rev1kg.price, rev1kg.catalogStatus], [null, 'unit_mismatch']);
  assert.match(rev1kg.priceHint, /原话未提到该计价单位/);

  // 3. 无货品库同场景：「甲店海欣春卷500g 1件 6元 1kg 2袋」-> 500g 行清空单价并标 unit_mismatch
  const noCatDraft = draftWith(
    item('海欣春卷', { id: 'r5-p0-1-nc-500g', specification: '500g', unit: '袋', quantity: '1', price: '6' }),
    item('海欣春卷', { id: 'r5-p0-1-nc-1kg', specification: '1kg', unit: '袋', quantity: '2', price: null }),
  );
  const noCatRes = await applyCatalogToDraft(
    client, 'account', noCatDraft, draftWith(), [], '甲店海欣春卷500g 1件 6元 1kg 2袋',
  );
  const [nc500g, nc1kg] = state(noCatDraft);
  assert.deepEqual([nc500g.unit, nc500g.price, nc500g.priceSource, nc500g.catalogStatus],
    ['袋', null, null, 'unit_mismatch']);
  assert.match(nc500g.priceHint, /原话未提到该计价单位/);
  assert.equal(nc1kg.catalogStatus === 'unit_mismatch', false);
  assert.ok(noCatRes.decisions?.some(d => d.ruleId === 'catalog.ungrounded_text_price_cleared'));

  // 4. 正向对照：「甲店海欣春卷500g 1包 1kg 2袋」-> 500g 按包同义配 ¥6.00，1kg 配 ¥10.00
  const posDraft = draftWith(
    item('海欣春卷', { id: 'r5-p0-1-pos-500g', specification: '500g', unit: '袋', quantity: '1', price: null }),
    item('海欣春卷', { id: 'r5-p0-1-pos-1kg', specification: '1kg', unit: '袋', quantity: '2', price: null }),
  );
  await applyCatalogToDraft(client, 'account', posDraft, draftWith(), catalog, '甲店海欣春卷500g 1包 1kg 2袋');
  const [pos500g, pos1kg] = state(posDraft);
  assert.deepEqual([pos500g.unit, pos500g.price, pos500g.priceSource, pos500g.catalogStatus],
    ['袋', '6.00', 'catalog', 'active']);
  assert.deepEqual([pos1kg.unit, pos1kg.price, pos1kg.priceSource, pos1kg.catalogStatus],
    ['袋', '10.00', 'catalog', 'active']);
  assert.equal(previewTrip(posDraft, true).totalCents, 2600);

  // 5. 500g / 1500g 数值边界正反向对照：500g 不误切 1500g
  const numDraft1 = draftWith(
    item('海欣春卷', { id: 'r5-p0-1-num1-500g', specification: '500g', unit: '袋', quantity: '1', price: null }),
    item('海欣春卷', { id: 'r5-p0-1-num1-1500g', specification: '1500g', unit: '袋', quantity: '2', price: null }),
  );
  await applyCatalogToDraft(client, 'account', numDraft1, draftWith(), catalog, '甲店海欣春卷500g 1件 1500g 2袋');
  const [n1a, n1b] = state(numDraft1);
  assert.deepEqual([n1a.price, n1a.catalogStatus], [null, 'unit_mismatch']);
  assert.deepEqual([n1b.price, n1b.catalogStatus], ['15.00', 'active']);

  const numDraft2 = draftWith(
    item('海欣春卷', { id: 'r5-p0-1-num2-1500g', specification: '1500g', unit: '袋', quantity: '1', price: null }),
    item('海欣春卷', { id: 'r5-p0-1-num2-500g', specification: '500g', unit: '袋', quantity: '2', price: null }),
  );
  await applyCatalogToDraft(client, 'account', numDraft2, draftWith(), catalog, '甲店海欣春卷1500g 1件 500g 2袋');
  const [n2a, n2b] = state(numDraft2);
  assert.deepEqual([n2a.price, n2a.catalogStatus], [null, 'unit_mismatch']);
  assert.deepEqual([n2b.price, n2b.catalogStatus], ['6.00', 'active']);

  // 6. 同规格续句不回退：「小李要安井水饺500g，3箱每箱80元，再要同款3袋每袋20元」
  const contDraft = {
    id: 'draft-r5-p0-1-cont',
    revision: 1,
    customers: [{
      id: 'c-li',
      customer: '小李',
      partyId: null,
      items: [
        item('水饺', { id: 'r5-p0-1-cont-box', brand: '安井', specification: '500g', unit: '箱', quantity: '3', price: '80' }),
        item('水饺', { id: 'r5-p0-1-cont-bag', brand: '安井', specification: '500g', unit: '袋', quantity: '3', price: '20' }),
      ],
    }],
  };
  await applyCatalogToDraft(
    client, 'account', contDraft, { id: 'draft-r5-p0-1-cont', revision: 0, customers: [] }, catalog,
    '小李要安井水饺500g，3箱每箱80元，再要同款3袋每袋20元',
  );
  const [contBox, contBag] = state(contDraft);
  assert.deepEqual([contBox.unit, contBox.price, contBox.priceSource], ['箱', '80', 'spoken']);
  assert.deepEqual([contBag.unit, contBag.price, contBag.priceSource], ['袋', '20', 'spoken']);
});

test('7.4-fix R5-P0-2 blocks cross-spec spoken price when source uses equivalent Chinese weight units', async () => {
  const catalog = variants([
    ['R5B1', '1', '冻品', '海欣春卷500g', '海欣', '春卷', '500g', '单规格', '袋', '6', '在售', '已核实', ''],
    ['R5B1', '2', '冻品', '海欣春卷1kg', '海欣', '春卷', '1kg', '单规格', '袋', '10', '在售', '已核实', ''],
  ]);
  const client = { query: async () => ({ rows: [] }) };
  const source = '甲店春卷500g 1袋，春卷1公斤 2袋，每袋60元';

  // 1. 反向拦截：模型把 ¥60 误填到 500g 行、1kg 行未填价
  //    -> 500g 行清空非法报价（记录 catalog.ungrounded_text_price_cleared）并回落库内价 ¥6.00，1kg 行走库内价 ¥10.00
  const wrongDraft = draftWith(
    item('春卷', { id: 'r5-p0-2-wrong-500g', specification: '500g', unit: '袋', quantity: '1', price: '60' }),
    item('春卷', { id: 'r5-p0-2-wrong-1kg', specification: '1kg', unit: '袋', quantity: '2', price: null }),
  );
  const wrongRes = await applyCatalogToDraft(client, 'account', wrongDraft, draftWith(), catalog, source);
  const [wrong500g, wrong1kg] = state(wrongDraft);
  assert.deepEqual([wrong500g.unit, wrong500g.price, wrong500g.priceSource, wrong500g.catalogStatus],
    ['袋', '6.00', 'catalog', 'active'], '500g 行不得把 1公斤 后的每袋60元保存为 spoken');
  assert.deepEqual([wrong1kg.unit, wrong1kg.price, wrong1kg.priceSource, wrong1kg.catalogStatus],
    ['袋', '10.00', 'catalog', 'active']);
  assert.ok(wrongRes.decisions?.some(d => d.ruleId === 'catalog.ungrounded_text_price_cleared'));

  // 2. 正向对照：模型把 ¥60 正确填到 1kg 行 -> 1kg 行保留 spoken ¥60、500g 行走库内价 ¥6.00
  const rightDraft = draftWith(
    item('春卷', { id: 'r5-p0-2-right-500g', specification: '500g', unit: '袋', quantity: '1', price: null }),
    item('春卷', { id: 'r5-p0-2-right-1kg', specification: '1kg', unit: '袋', quantity: '2', price: '60' }),
  );
  const rightRes = await applyCatalogToDraft(client, 'account', rightDraft, draftWith(), catalog, source);
  const [right500g, right1kg] = state(rightDraft);
  assert.deepEqual([right500g.unit, right500g.price, right500g.priceSource, right500g.catalogStatus],
    ['袋', '6.00', 'catalog', 'active']);
  assert.deepEqual([right1kg.unit, right1kg.price, right1kg.priceSource, right1kg.catalogStatus],
    ['袋', '60', 'spoken', 'active']);
  assert.equal(Boolean(rightRes.decisions?.some(d => d.ruleId === 'catalog.ungrounded_text_price_cleared')), false);
});

test('7.4-fix R5-P0-3 covers edit target verbs (改到/改至/换到/调到/调至/变为) without hurting price expressions', async () => {
  const springRollCatalog = variants([
    ['R5C1', '1', '冻品', '海欣春卷500g', '海欣', '春卷', '500g', '单规格', '袋', '6', '在售', '已核实', ''],
  ]);
  const client = { query: async () => ({ rows: [] }) };
  const baseLine = (extra = {}) => item('春卷', {
    id: 'r5-p0-3-roll', brand: '海欣', specification: '500g', unit: '袋', quantity: '2', price: '6', priceSource: 'spoken',
    ...extra,
  });

  // 1. 反向拦截（有货品库 & 无货品库）：改到/改至/换到/调到/调至/变为 跨层换单位且模型漏传 unit
  for (const [mode, catalogArg, catalogEnabled] of [
    ['with-catalog', springRollCatalog, true],
    ['no-catalog', [], false],
  ]) {
    for (const source of [
      '甲店春卷从2袋改到1件，单价60元',
      '甲店春卷从2袋改至1件，单价60元',
      '把甲店春卷2袋换到1件，单价60元',
      '甲店春卷从2袋调到1件，单价60元',
      '甲店春卷从2袋调至1件，单价60元',
      '甲店春卷由2袋变为1件，单价60元',
    ]) {
      const before = draftWith(baseLine({
        brand: catalogEnabled ? '海欣' : '',
        specification: catalogEnabled ? '500g' : '',
        ...(catalogEnabled ? {
          catalogProductId: springRollCatalog[0].productId,
          catalogVariantId: springRollCatalog[0].variantId,
          catalogStatus: 'active',
        } : {}),
      }));
      const rawEdited = prepareEdits(
        before, { operations: [{ action: 'update', target: 1, quantity: '1', price: '60' }] }, [], source,
        undefined, false, undefined, catalogEnabled,
      );
      const edited = rawEdited.draft
        ? rawEdited
        : prepareEdits(
          before, { operations: rawEdited.confirmation.operations }, [], source,
          undefined, true, undefined, catalogEnabled,
        );
      assert.ok(edited.draft, `${mode} ${source}: ${JSON.stringify(edited)}`);
      const res = await applyCatalogToDraft(client, 'account', edited.draft, before, catalogArg, source);
      const [row] = state(edited.draft);
      assert.deepEqual([row.unit, row.price, row.priceSource, row.catalogStatus], ['袋', null, null, 'unit_mismatch'],
        `${mode} 必须优先识别改单目标新单位，绝不以旧单位放行跨层新价: ${source}`);
      assert.match(row.priceHint, /原话未提到该计价单位/, `${mode}: ${source}`);
      assert.ok(res.decisions?.some(d =>
        d.ruleId === 'catalog.ungrounded_text_price_cleared' || d.ruleId === 'catalog.unit_mismatch_price_cleared'),
      `${mode}: ${source}`);
    }
  }

  // 2. 正向对照（有货品库 & 无货品库）：同单位改到、价格表达（单价调到8块）、以及模型正确传 unit='件' 均正常保存 spoken
  for (const [mode, catalogArg, catalogEnabled] of [
    ['with-catalog', springRollCatalog, true],
    ['no-catalog', [], false],
  ]) {
    for (const [source, op, expected] of [
      ['甲店春卷从2袋改到3袋，单价8元', { action: 'update', target: 1, quantity: '3', price: '8' }, ['3', '袋', '8', 'spoken']],
      ['甲店春卷从2袋改到3，单价调到8块', { action: 'update', target: 1, quantity: '3', price: '8' }, ['3', '袋', '8', 'spoken']],
      ['甲店春卷从2袋改到1件，单价60元', { action: 'update', target: 1, quantity: '1', unit: '件', price: '60' }, ['1', '件', '60', 'spoken']],
    ]) {
      const before = draftWith(baseLine({
        brand: catalogEnabled ? '海欣' : '',
        specification: catalogEnabled ? '500g' : '',
      }));
      const edited = prepareEdits(before, { operations: [op] }, [], source, undefined, false, undefined, catalogEnabled);
      assert.ok(edited.draft, `${mode} ${source}: ${JSON.stringify(edited)}`);
      await applyCatalogToDraft(client, 'account', edited.draft, before, catalogArg, source);
      const [row] = state(edited.draft);
      assert.deepEqual([row.quantity, row.unit, row.price, row.priceSource], expected, `${mode}: ${source}`);
    }
  }
});

test('7.4-fix R5-P0-4 blocks cross-unit quotes with approximate modifiers and keeps same-unit spoken prices', async () => {
  const catalog = variants([
    ['R5D1', '1', '冻品', '海欣春卷500g', '海欣', '春卷', '500g', '单规格', '袋', '6', '在售', '已核实', ''],
    ['R5D2', '1', '冻品', '海欣礼盒装', '海欣', '礼盒', '2kg', '单规格', '套', '50', '在售', '已核实', ''],
  ]);
  const client = { query: async () => ({ rows: [] }) };

  // 1. 反向拦截：库内春卷袋价 ¥6，发送「甲店春卷2包，每套：约60元」等跨单位约数报价，模型吐 2 袋 × ¥60
  //    -> 清空非法报价（记录 catalog.ungrounded_text_price_cleared）并回落库内袋价 ¥6.00，预览 ¥12.00（1200分）
  for (const source of [
    '甲店春卷2包，每套：约60元',
    '甲店春卷2包，每套: 大约60元',
    '甲店春卷2包，每套大概60元',
  ]) {
    const draft = draftWith(item('春卷', { id: 'r5-p0-4-roll', unit: '袋', quantity: '2', price: '60' }));
    const res = await applyCatalogToDraft(client, 'account', draft, draftWith(), catalog, source);
    const [row] = state(draft);
    assert.deepEqual([row.unit, row.price, row.priceSource, row.catalogStatus, row.priceHint],
      ['袋', '6.00', 'catalog', 'active', '原报「包」已按「袋」匹配'], source);
    assert.equal(previewTrip(draft, true).totalCents, 1200, source);
    assert.ok(res.decisions?.some(d => d.ruleId === 'catalog.ungrounded_text_price_cleared'), source);
  }

  // 2. 正向对照：同单位礼盒正常保留 spoken ¥60
  for (const source of [
    '甲店礼盒2套，每套：约60元',
    '甲店礼盒2套，每套: 大概60元',
  ]) {
    const draft = draftWith(item('礼盒', { id: 'r5-p0-4-gift', unit: '套', quantity: '2', price: '60' }));
    const res = await applyCatalogToDraft(client, 'account', draft, draftWith(), catalog, source);
    const [row] = state(draft);
    assert.deepEqual([row.unit, row.price, row.priceSource], ['套', '60', 'spoken'], source);
    assert.equal(Boolean(res.decisions?.some(d => d.ruleId === 'catalog.ungrounded_text_price_cleared')), false, source);
  }
});

test('7.4-fix R5-P0-5 rejects total-price wording (总共需要/一共需要/共需) on both catalog and no-catalog paths', async () => {
  const catalog = variants([
    ['R5E1', '1', '冻品', '海欣春卷500g', '海欣', '春卷', '500g', '单规格', '袋', '6', '在售', '已核实', ''],
  ]);
  const client = { query: async () => ({ rows: [] }) };

  for (const source of [
    '甲店春卷2袋，总共需要60元',
    '甲店春卷2袋，一共需要60元',
    '甲店春卷2袋，共需60元',
    '甲店春卷2袋，总共要约60元',
  ]) {
    // 有货品库：清空非法单价并回落库内袋价 ¥6.00，预览 ¥12.00（1200 分）
    const catDraft = draftWith(item('春卷', { id: 'r5-p0-5-cat', unit: '袋', quantity: '2', price: '60' }));
    const catRes = await applyCatalogToDraft(client, 'account', catDraft, draftWith(), catalog, source);
    const [catRow] = state(catDraft);
    assert.deepEqual([catRow.unit, catRow.price, catRow.priceSource, catRow.catalogStatus],
      ['袋', '6.00', 'catalog', 'active'], `with-catalog: ${source}`);
    assert.equal(previewTrip(catDraft, true).totalCents, 1200, `with-catalog: ${source}`);
    assert.ok(catRes.decisions?.some(d => d.ruleId === 'catalog.ungrounded_text_price_cleared'), `with-catalog: ${source}`);

    // 无货品库：清空非法单价留空待补，预览 ¥0.00（0 分）
    const ncDraft = draftWith(item('春卷', { id: 'r5-p0-5-nc', unit: '袋', quantity: '2', price: '60' }));
    const ncRes = await applyCatalogToDraft(client, 'account', ncDraft, draftWith(), [], source);
    const [ncRow] = state(ncDraft);
    assert.deepEqual([ncRow.unit, ncRow.price, ncRow.priceSource], ['袋', null, null], `no-catalog: ${source}`);
    assert.equal(previewTrip(ncDraft, true).totalCents, 0, `no-catalog: ${source}`);
    assert.ok(ncRes.decisions?.some(d => d.ruleId === 'catalog.ungrounded_text_price_cleared'), `no-catalog: ${source}`);
  }

  // 正向对照：含「总共2袋」+ 显式单价「每袋30元」正常保留 spoken ¥30
  for (const [label, targetCatalog] of [['with-catalog', catalog], ['no-catalog', []]]) {
    const posDraft = draftWith(item('春卷', { id: `r5-p0-5-pos-${label}`, unit: '袋', quantity: '2', price: '30' }));
    const posRes = await applyCatalogToDraft(
      client, 'account', posDraft, draftWith(), targetCatalog, '甲店春卷2袋，总共2袋，每袋30元',
    );
    const [posRow] = state(posDraft);
    assert.deepEqual([posRow.unit, posRow.price, posRow.priceSource], ['袋', '30', 'spoken'], label);
    assert.equal(previewTrip(posDraft, true).totalCents, 6000, label);
    assert.equal(Boolean(posRes.decisions?.some(d => d.ruleId === 'catalog.ungrounded_text_price_cleared')), false, label);
  }
});

test('7.4-fix R5-P1-1 allows same-unit confirmation via prepareEdits -> applyCatalogToDraft and keeps ungrounded remarks blocked', async () => {
  const springRollCatalog = variants([
    ['R5F1', '1', '冻品', '海欣春卷500g', '海欣', '春卷', '500g', '单规格', '袋', '6', '在售', '已核实', ''],
  ]);
  const beefOnlyCatalog = variants([
    ['R5F2', '1', '冻品', '大庄园牛肉1kg', '大庄园', '牛肉', '1kg', '单规格', '袋', '45', '在售', '已核实', ''],
  ]);
  const client = { query: async () => ({ rows: [] }) };

  for (const [mode, catalogArg, catalogEnabled, expectedPrice, expectedSource] of [
    ['in-catalog', springRollCatalog, true, '6.00', 'catalog'],
    ['external-catalog', beefOnlyCatalog, true, null, null],
    ['no-catalog', [], false, null, null],
  ]) {
    const blockedDraft = draftWith(item('春卷', {
      id: `r5-p1-1-${mode}`,
      unit: '袋',
      quantity: '3',
      price: null,
      priceSource: null,
      catalogStatus: 'unit_mismatch',
      priceHint: '原话未提到该计价单位，请核对单位后再配价',
    }));

    // 1. 正向：「春卷 3 袋」（同值 quantity + unit）与「春卷单位是袋」（仅同值 unit）
    //    -> 均不报「已有相同内容」，解除 unit_mismatch，有库时自动配出库内价 ¥6.00
    for (const [source, op] of [
      ['春卷 3 袋', { action: 'update', target: 1, quantity: '3', unit: '袋' }],
      ['春卷单位是袋', { action: 'update', target: 1, unit: '袋' }],
    ]) {
      const before = structuredClone(blockedDraft);
      const edited = prepareEdits(before, { operations: [op] }, [], source, undefined, false, undefined, catalogEnabled);
      assert.ok(edited.draft, `${mode} ${source}: 不应报已有相同内容: ${JSON.stringify(edited)}`);
      await applyCatalogToDraft(client, 'account', edited.draft, before, catalogArg, source);
      const [row] = state(edited.draft);
      assert.equal(row.quantity, '3', `${mode} ${source}`);
      assert.equal(row.unit, '袋', `${mode} ${source}`);
      assert.equal(row.catalogStatus === 'unit_mismatch', false, `${mode} ${source}: 应解除 unit_mismatch`);
      assert.equal(Boolean(row.priceHint?.includes('原话未提到该计价单位')), false, `${mode} ${source}`);
      assert.deepEqual([row.price, row.priceSource], [expectedPrice, expectedSource], `${mode} ${source}`);
    }

    // 2. 反向：「春卷备注加急」原话未提单位，模型强传同值 unit='袋'
    //    -> applyCatalogToDraft 严格复核失败，继续保持 unit_mismatch 与原话未提到该计价单位提示，绝不洗白或自动配价
    const revBefore = structuredClone(blockedDraft);
    const revEdited = prepareEdits(
      revBefore, { operations: [{ action: 'update', target: 1, unit: '袋' }] }, [], '春卷备注加急',
      undefined, false, undefined, catalogEnabled,
    );
    assert.ok(revEdited.draft, `${mode}: ${JSON.stringify(revEdited)}`);
    const revRes = await applyCatalogToDraft(client, 'account', revEdited.draft, revBefore, catalogArg, '春卷备注加急');
    const [revRow] = state(revEdited.draft);
    assert.deepEqual([revRow.quantity, revRow.unit, revRow.price, revRow.priceSource, revRow.catalogStatus],
      ['3', '袋', null, null, 'unit_mismatch'], `${mode}: 无单位原话绝不得洗白 unit_mismatch`);
    assert.match(revRow.priceHint, /原话未提到该计价单位/, mode);
    assert.ok(revRes.decisions?.some(d => d.ruleId === 'catalog.unit_mismatch_price_cleared'), mode);
  }
});

test('7.4-fix R6-P0-2 does not inherit stale synonym quote units when editing to a cross-tier unit', async () => {
  const twoTierCatalog = variants([
    ['R6B', '1', '冻品', '海欣春卷500g', '海欣', '春卷', '500g', '单规格', '袋', '6', '在售', '已核实', ''],
    ['R6B', '2', '冻品', '海欣春卷500g', '海欣', '春卷', '500g', '单规格', '箱', '80', '在售', '已核实', ''],
  ]);
  const client = { query: async () => ({ rows: [] }) };

  // 1. 反向拦截（散件 -> 整件）：首轮「2包」归一「2袋 × ¥6」，二轮「改成2箱，每包60元」-> 拦截包价并回落库内箱价 ¥80
  const turn1Bag = draftWith(item('春卷', { id: 'r6-p0-2-bag', specification: '500g', unit: '包', quantity: '2' }));
  await applyCatalogToDraft(client, 'account', turn1Bag, draftWith(), twoTierCatalog, '甲店春卷500g 2包');
  const [after1Bag] = state(turn1Bag);
  assert.deepEqual([after1Bag.unit, after1Bag.price, after1Bag.priceSource, after1Bag.priceHint],
    ['袋', '6.00', 'catalog', '原报「包」已按「袋」匹配']);

  const before2Box = structuredClone(turn1Bag);
  const edited2Box = prepareEdits(
    before2Box, { operations: [{ action: 'update', target: 1, unit: '箱', price: '60' }] },
    [], '甲店春卷改成2箱，每包60元', undefined, false, undefined, true,
  );
  assert.ok(edited2Box.draft, JSON.stringify(edited2Box));
  const res2Box = await applyCatalogToDraft(client, 'account', edited2Box.draft, before2Box, twoTierCatalog, '甲店春卷改成2箱，每包60元');
  const [after2Box] = state(edited2Box.draft);
  assert.deepEqual([after2Box.quantity, after2Box.unit, after2Box.price, after2Box.priceSource, after2Box.catalogStatus],
    ['2', '箱', '80.00', 'catalog', 'active']);
  assert.ok(res2Box.decisions?.some(d => d.ruleId === 'catalog.ungrounded_text_price_cleared'));
  assert.equal(previewTrip(edited2Box.draft, true).totalCents, 16000);

  // 2. 反向拦截（整件 -> 散件）：首轮「2件」归一「2箱 × ¥80」，二轮「改成2袋，每件60元」-> 拦截件价并回落库内袋价 ¥6
  const turn1Box = draftWith(item('春卷', { id: 'r6-p0-2-box', specification: '500g', unit: '件', quantity: '2' }));
  await applyCatalogToDraft(client, 'account', turn1Box, draftWith(), twoTierCatalog, '甲店春卷500g 2件');
  const [after1Box] = state(turn1Box);
  assert.deepEqual([after1Box.unit, after1Box.price, after1Box.priceSource, after1Box.priceHint],
    ['箱', '80.00', 'catalog', '原报「件」已按「箱」匹配']);

  const before2Bag = structuredClone(turn1Box);
  const edited2Bag = prepareEdits(
    before2Bag, { operations: [{ action: 'update', target: 1, unit: '袋', price: '60' }] },
    [], '甲店春卷改成2袋，每件60元', undefined, false, undefined, true,
  );
  assert.ok(edited2Bag.draft, JSON.stringify(edited2Bag));
  const res2Bag = await applyCatalogToDraft(client, 'account', edited2Bag.draft, before2Bag, twoTierCatalog, '甲店春卷改成2袋，每件60元');
  const [after2Bag] = state(edited2Bag.draft);
  assert.deepEqual([after2Bag.quantity, after2Bag.unit, after2Bag.price, after2Bag.priceSource, after2Bag.catalogStatus],
    ['2', '袋', '6.00', 'catalog', 'active']);
  assert.ok(res2Bag.decisions?.some(d => d.ruleId === 'catalog.ungrounded_text_price_cleared'));
  assert.equal(previewTrip(edited2Bag.draft, true).totalCents, 1200);

  // 3. 正向对照：同单位改价「改成3包，每包8元」「每包8元」以及跨层改箱且按箱报价「改成2箱，每箱75元」均放行 spoken
  for (const [label, source, op, confirmed, expected] of [
    ['same-tier-qty-price', '甲店春卷改成3包，每包8元', { action: 'update', target: 1, quantity: '3', price: '8' }, false, ['3', '袋', '8', 'spoken']],
    ['same-tier-price-only', '甲店春卷每包8元', { action: 'update', target: 1, price: '8' }, true, ['2', '袋', '8', 'spoken']],
    ['cross-tier-box-price', '甲店春卷改成2箱，每箱75元', { action: 'update', target: 1, unit: '箱', price: '75' }, false, ['2', '箱', '75', 'spoken']],
  ]) {
    const before = structuredClone(turn1Bag);
    const edited = prepareEdits(before, { operations: [op] }, [], source, undefined, confirmed, undefined, true);
    assert.ok(edited.draft, `${label}: ${JSON.stringify(edited)}`);
    await applyCatalogToDraft(client, 'account', edited.draft, before, twoTierCatalog, source);
    const [row] = state(edited.draft);
    assert.deepEqual([row.quantity, row.unit, row.price, row.priceSource], expected, label);
  }
});

test('7.4-fix R6-P0-3 blocks leading-quote leakage onto earlier spec across comma in applyCatalogToDraft', async () => {
  const twoSpecCatalog = variants([
    ['R6C', '1', '冻品', '春卷500g', '', '春卷', '500g', '单规格', '袋', '6', '在售', '已核实', ''],
    ['R6C', '2', '冻品', '春卷1kg', '', '春卷', '1kg', '单规格', '袋', '10', '在售', '已核实', ''],
  ]);
  const client = { query: async () => ({ rows: [] }) };
  const source = '甲店春卷500g 1袋，60元一袋的1公斤要2袋';

  // 1. 反向拦截：模型把 ¥60 误填到 500g 行 -> 500g 清空非法报价并回落 ¥6.00，1kg 走库内 ¥10.00，预览 ¥26.00
  const wrongDraft = draftWith(
    item('春卷', { id: 'r6-p0-3-500-bad', specification: '500g', unit: '袋', quantity: '1', price: '60' }),
    item('春卷', { id: 'r6-p0-3-1kg-bad', specification: '1kg', unit: '袋', quantity: '2', price: null }),
  );
  const wrongRes = await applyCatalogToDraft(client, 'account', wrongDraft, draftWith(), twoSpecCatalog, source);
  const [w500, w1kg] = state(wrongDraft);
  assert.deepEqual([w500.price, w500.priceSource], ['6.00', 'catalog']);
  assert.deepEqual([w1kg.price, w1kg.priceSource], ['10.00', 'catalog']);
  assert.ok(wrongRes.decisions?.some(d => d.ruleId === 'catalog.ungrounded_text_price_cleared'));
  assert.equal(previewTrip(wrongDraft, true).totalCents, 2600);

  // 2. 正向对照：模型把 ¥60 正确填到 1kg 行 -> 500g 走库内 ¥6.00，1kg 保留 spoken ¥60，预览 ¥126.00
  const rightDraft = draftWith(
    item('春卷', { id: 'r6-p0-3-500-ok', specification: '500g', unit: '袋', quantity: '1', price: null }),
    item('春卷', { id: 'r6-p0-3-1kg-ok', specification: '1kg', unit: '袋', quantity: '2', price: '60' }),
  );
  await applyCatalogToDraft(client, 'account', rightDraft, draftWith(), twoSpecCatalog, source);
  const [r500, r1kg] = state(rightDraft);
  assert.deepEqual([r500.price, r500.priceSource], ['6.00', 'catalog']);
  assert.deepEqual([r1kg.price, r1kg.priceSource], ['60', 'spoken']);
  assert.equal(previewTrip(rightDraft, true).totalCents, 12600);
});

test('7.4-fix R6-P0-4 blocks quantity-interposed order totals on both catalog and no-catalog paths', async () => {
  const springRollCatalog = variants([
    ['R6D', '1', '冻品', '春卷500g', '', '春卷', '500g', '单规格', '袋', '6', '在售', '已核实', ''],
  ]);
  const client = { query: async () => ({ rows: [] }) };

  for (const [label, catalogArg, expectedPrice, expectedSource, expectedCents] of [
    ['with-catalog', springRollCatalog, '6.00', 'catalog', 1200],
    ['no-catalog', [], null, null, 0],
  ]) {
    const negDraft = draftWith(item('春卷', { id: `r6-p0-4-neg-${label}`, specification: '500g', unit: '袋', quantity: '2', price: '60' }));
    const negRes = await applyCatalogToDraft(client, 'account', negDraft, draftWith(), catalogArg, '甲店春卷500g 2袋，总共2袋60元');
    const [negRow] = state(negDraft);
    assert.deepEqual([negRow.price, negRow.priceSource], [expectedPrice, expectedSource], label);
    assert.ok(negRes.decisions?.some(d => d.ruleId === 'catalog.ungrounded_text_price_cleared'), label);
    assert.equal(previewTrip(negDraft, true).totalCents, expectedCents, label);

    const posDraft = draftWith(item('春卷', { id: `r6-p0-4-pos-${label}`, specification: '500g', unit: '袋', quantity: '2', price: '30' }));
    const posRes = await applyCatalogToDraft(client, 'account', posDraft, draftWith(), catalogArg, '甲店春卷500g 2袋，总共2袋每袋30元');
    const [posRow] = state(posDraft);
    assert.deepEqual([posRow.price, posRow.priceSource], ['30', 'spoken'], label);
    assert.equal(previewTrip(posDraft, true).totalCents, 6000, label);
    assert.equal(Boolean(posRes.decisions?.some(d => d.ruleId === 'catalog.ungrounded_text_price_cleared')), false, label);
  }
});

test('7.4-fix R6-P0-5 blocks cross-unit leading quotes with 的/价钱/价 and preserves same-unit quotes', async () => {
  const springRollCatalog = variants([
    ['R6E', '1', '冻品', '春卷500g', '', '春卷', '500g', '单规格', '袋', '6', '在售', '已核实', ''],
  ]);
  const client = { query: async () => ({ rows: [] }) };

  // 反向拦截：库内春卷 ¥6/袋，「甲店春卷500g 2包，每套的价格约60元」模型吐 2袋 × ¥60 -> 清空非法报价回落 ¥6.00，预览 1200 分
  const negDraft = draftWith(item('春卷', { id: 'r6-p0-5-neg', specification: '500g', unit: '袋', quantity: '2', price: '60' }));
  const negRes = await applyCatalogToDraft(client, 'account', negDraft, draftWith(), springRollCatalog, '甲店春卷500g 2包，每套的价格约60元');
  const [negRow] = state(negDraft);
  assert.deepEqual([negRow.unit, negRow.price, negRow.priceSource], ['袋', '6.00', 'catalog']);
  assert.ok(negRes.decisions?.some(d => d.ruleId === 'catalog.ungrounded_text_price_cleared'));
  assert.equal(previewTrip(negDraft, true).totalCents, 1200);

  // 正向对照：同单位礼盒 2 套，每套的价格约60元 -> 正常保留 spoken ¥60
  const posDraft = draftWith(item('礼盒', { id: 'r6-p0-5-pos', unit: '套', quantity: '2', price: '60' }));
  const posRes = await applyCatalogToDraft(client, 'account', posDraft, draftWith(), springRollCatalog, '甲店礼盒2套，每套的价格约60元');
  const [posRow] = state(posDraft);
  assert.deepEqual([posRow.unit, posRow.price, posRow.priceSource], ['套', '60', 'spoken']);
  assert.equal(previewTrip(posDraft, true).totalCents, 12000);
  assert.equal(Boolean(posRes.decisions?.some(d => d.ruleId === 'catalog.ungrounded_text_price_cleared')), false);
});

test('7.4-fix R6-P0-6 covers expanded edit target verbs (调整到/调整至/调整成/换至/变更到/变更至/变成) without hurting price expressions', async () => {
  const springRollCatalog = variants([
    ['R6F', '1', '冻品', '海欣春卷500g', '海欣', '春卷', '500g', '单规格', '袋', '6', '在售', '已核实', ''],
  ]);
  const client = { query: async () => ({ rows: [] }) };
  const baseLine = (extra = {}) => item('春卷', {
    id: 'r6-p0-6-roll', brand: '海欣', specification: '500g', unit: '袋', quantity: '2', price: '6', priceSource: 'spoken',
    ...extra,
  });

  // 1. 反向拦截（有货品库 & 无货品库）：跨层改单位且模型漏传 unit -> 清空单价并标 unit_mismatch
  for (const [mode, catalogArg, catalogEnabled] of [
    ['with-catalog', springRollCatalog, true],
    ['no-catalog', [], false],
  ]) {
    for (const source of [
      '甲店春卷从2袋调整到1件，单价60元',
      '甲店春卷从2袋调整至1件，单价60元',
      '甲店春卷从2袋调整成1件，单价60元',
      '甲店春卷从2袋换至1件，单价60元',
      '甲店春卷从2袋变更到1件，单价60元',
      '甲店春卷从2袋变更至1件，单价60元',
      '甲店春卷从2袋变成1件，单价60元',
    ]) {
      const before = draftWith(baseLine({
        brand: catalogEnabled ? '海欣' : '',
        specification: catalogEnabled ? '500g' : '',
        ...(catalogEnabled ? {
          catalogProductId: springRollCatalog[0].productId,
          catalogVariantId: springRollCatalog[0].variantId,
          catalogStatus: 'active',
        } : {}),
      }));
      const rawEdited = prepareEdits(
        before, { operations: [{ action: 'update', target: 1, quantity: '1', price: '60' }] }, [], source,
        undefined, false, undefined, catalogEnabled,
      );
      const edited = rawEdited.draft
        ? rawEdited
        : prepareEdits(
          before, { operations: rawEdited.confirmation.operations }, [], source,
          undefined, true, undefined, catalogEnabled,
        );
      assert.ok(edited.draft, `${mode} ${source}: ${JSON.stringify(edited)}`);
      const res = await applyCatalogToDraft(client, 'account', edited.draft, before, catalogArg, source);
      const [row] = state(edited.draft);
      assert.deepEqual([row.unit, row.price, row.priceSource, row.catalogStatus], ['袋', null, null, 'unit_mismatch'],
        `${mode} 改单旧单位绝不能放行跨层新价: ${source}`);
      assert.match(row.priceHint, /原话未提到该计价单位/, `${mode}: ${source}`);
      assert.ok(res.decisions?.some(d =>
        d.ruleId === 'catalog.ungrounded_text_price_cleared' || d.ruleId === 'catalog.unit_mismatch_price_cleared'),
      `${mode}: ${source}`);
    }
  }

  // 2. 正向对照（有货品库 & 无货品库）：同单位调整、单价调整到8块不误伤、以及模型正确传 unit='件'
  for (const [mode, catalogArg, catalogEnabled] of [
    ['with-catalog', springRollCatalog, true],
    ['no-catalog', [], false],
  ]) {
    for (const [source, op, expected] of [
      ['甲店春卷从2袋调整到3袋，单价8元', { action: 'update', target: 1, quantity: '3', price: '8' }, ['3', '袋', '8', 'spoken']],
      ['甲店春卷从2袋调整到3，单价调整到8块', { action: 'update', target: 1, quantity: '3', price: '8' }, ['3', '袋', '8', 'spoken']],
      ['甲店春卷从2袋调整到1件，单价60元', { action: 'update', target: 1, quantity: '1', unit: '件', price: '60' }, ['1', '件', '60', 'spoken']],
    ]) {
      const before = draftWith(baseLine({
        brand: catalogEnabled ? '海欣' : '',
        specification: catalogEnabled ? '500g' : '',
      }));
      const edited = prepareEdits(before, { operations: [op] }, [], source, undefined, false, undefined, catalogEnabled);
      assert.ok(edited.draft, `${mode} ${source}: ${JSON.stringify(edited)}`);
      await applyCatalogToDraft(client, 'account', edited.draft, before, catalogArg, source);
      const [row] = state(edited.draft);
      assert.deepEqual([row.quantity, row.unit, row.price, row.priceSource], expected, `${mode}: ${source}`);
    }
  }
});

test('7.4-fix R6-P0-7 rejects negated unit phrases (不按袋/不是袋/不用袋/别按袋) as unit confirmation while keeping positive confirmations', async () => {
  const springRollCatalog = variants([
    ['R6G', '1', '冻品', '海欣春卷500g', '海欣', '春卷', '500g', '单规格', '袋', '6', '在售', '已核实', ''],
  ]);
  const client = { query: async () => ({ rows: [] }) };

  for (const [mode, catalogArg, catalogEnabled, expectedPrice, expectedSource] of [
    ['with-catalog', springRollCatalog, true, '6.00', 'catalog'],
    ['no-catalog', [], false, null, null],
  ]) {
    const blockedDraft = draftWith(item('春卷', {
      id: `r6-p0-7-${mode}`,
      brand: catalogEnabled ? '海欣' : '',
      specification: catalogEnabled ? '500g' : '',
      unit: '袋',
      quantity: '3',
      price: null,
      priceSource: null,
      catalogStatus: 'unit_mismatch',
      priceHint: '原话未提到该计价单位，请核对单位后再配价',
    }));

    // 1. 反向拦截：否定单位短语不得解除 unit_mismatch 或填入库内袋价 ¥6
    for (const source of [
      '春卷不按袋算',
      '春卷单位不是袋',
      '春卷不用袋',
      '春卷别按袋算',
      '春卷并非按袋',
      '春卷单位非袋',
    ]) {
      const before = structuredClone(blockedDraft);
      const edited = prepareEdits(
        before, { operations: [{ action: 'update', target: 1, unit: '袋' }] }, [], source,
        undefined, false, undefined, catalogEnabled,
      );
      assert.ok(edited.draft, `${mode} ${source}: ${JSON.stringify(edited)}`);
      const res = await applyCatalogToDraft(client, 'account', edited.draft, before, catalogArg, source);
      const [row] = state(edited.draft);
      assert.deepEqual([row.quantity, row.unit, row.price, row.priceSource, row.catalogStatus],
        ['3', '袋', null, null, 'unit_mismatch'], `${mode} 否定单位绝不能解除拦截或套入库内价: ${source}`);
      assert.match(row.priceHint, /原话未提到该计价单位/, `${mode}: ${source}`);
      assert.ok(res.decisions?.some(d => d.ruleId === 'catalog.unit_mismatch_price_cleared'), `${mode}: ${source}`);
    }

    // 2. 正向对照：「春卷按袋算」「不要辣，春卷 3 袋」「别忘了，春卷按袋算」正常解除拦截并配库内袋价
    for (const source of [
      '春卷按袋算',
      '不要辣，春卷 3 袋',
      '别忘了，春卷按袋算',
    ]) {
      const before = structuredClone(blockedDraft);
      const edited = prepareEdits(
        before, { operations: [{ action: 'update', target: 1, unit: '袋' }] }, [], source,
        undefined, false, undefined, catalogEnabled,
      );
      assert.ok(edited.draft, `${mode} ${source}: ${JSON.stringify(edited)}`);
      await applyCatalogToDraft(client, 'account', edited.draft, before, catalogArg, source);
      const [row] = state(edited.draft);
      assert.equal(row.unit, '袋', `${mode} ${source}`);
      assert.equal(row.catalogStatus === 'unit_mismatch', false, `${mode} ${source}: 应解除拦截`);
      assert.equal(Boolean(row.priceHint?.includes('原话未提到该计价单位')), false, `${mode} ${source}`);
      assert.deepEqual([row.price, row.priceSource], [expectedPrice, expectedSource], `${mode} ${source}`);
    }
  }
});

test('7.4-fix R6-P1-1 supports semicolon-delimited omitted-product spec continuation without crossing stores or strong boundaries', async () => {
  const springRollCatalog = variants([
    ['R6H', '1', '冻品', '海欣春卷500g', '海欣', '春卷', '500g', '单规格', '袋', '6', '在售', '已核实', ''],
    ['R6H', '2', '冻品', '海欣春卷1kg', '海欣', '春卷', '1kg', '单规格', '袋', '10', '在售', '已核实', ''],
  ]);
  const client = { query: async () => ({ rows: [] }) };
  const multiCustomerDraft = (...entries) => ({
    id: 'draft-r6-p1-1',
    revision: 1,
    customers: entries.map(([id, customer, items]) => ({ id, customer, partyId: null, items })),
  });

  // 1. 正反向回归（全角/半角分号，有货品库）：500g 行保持 unit_mismatch，1kg 行通过分号续句归属正常配袋价 ¥10.00，预览 ¥20.00
  for (const [label, source] of [
    ['fullwidth-semicolon', '甲店海欣春卷500g 1件；1kg 2袋'],
    ['halfwidth-semicolon', '甲店海欣春卷500g 1件; 1kg 2袋'],
  ]) {
    const d = draftWith(
      item('春卷', { id: `r6-p1-1-500-${label}`, brand: '海欣', specification: '500g', unit: '袋', quantity: '1' }),
      item('春卷', { id: `r6-p1-1-1kg-${label}`, brand: '海欣', specification: '1kg', unit: '袋', quantity: '2' }),
    );
    await applyCatalogToDraft(client, 'account', d, draftWith(), springRollCatalog, source);
    const [r500, r1kg] = state(d);
    assert.deepEqual([r500.price, r500.catalogStatus], [null, 'unit_mismatch'], `${label}: 500g 行必须拦截`);
    assert.match(r500.priceHint, /原话未提到该计价单位/, label);
    assert.deepEqual([r1kg.unit, r1kg.price, r1kg.priceSource, r1kg.catalogStatus],
      ['袋', '10.00', 'catalog', 'active'], `${label}: 1kg 行应正常配袋价 ¥10.00`);
    assert.equal(previewTrip(d, true).totalCents, 2000, label);
  }

  // 2. 无货品库路径同步验证：500g 错单位拦截留空并清非法价，1kg 经分号续句归属不被误判 unit_mismatch
  const noCatSemi = draftWith(
    item('春卷', { id: 'r6-p1-1-nc-500', brand: '海欣', specification: '500g', unit: '袋', quantity: '1', price: '6' }),
    item('春卷', { id: 'r6-p1-1-nc-1kg', brand: '海欣', specification: '1kg', unit: '袋', quantity: '2', price: null }),
  );
  const noCatRes = await applyCatalogToDraft(client, 'account', noCatSemi, draftWith(), [], '甲店海欣春卷500g 1件 6元；1kg 2袋');
  const [nc500, nc1kg] = state(noCatSemi);
  assert.deepEqual([nc500.price, nc500.priceSource, nc500.catalogStatus], [null, null, 'unit_mismatch']);
  assert.match(nc500.priceHint, /原话未提到该计价单位/);
  assert.ok(noCatRes.decisions?.some(d => d.ruleId === 'catalog.ungrounded_text_price_cleared'));
  assert.equal(nc1kg.catalogStatus, undefined);

  // 3. 反向顺序：「500g 1袋；1kg 2件」模型两行均吐袋 -> 500g 正常配 ¥6.00，1kg 绝不借用前段 1袋
  const revOrder = draftWith(
    item('春卷', { id: 'r6-p1-1-rev-500', brand: '海欣', specification: '500g', unit: '袋', quantity: '1' }),
    item('春卷', { id: 'r6-p1-1-rev-1kg', brand: '海欣', specification: '1kg', unit: '袋', quantity: '2' }),
  );
  await applyCatalogToDraft(client, 'account', revOrder, draftWith(), springRollCatalog, '甲店海欣春卷500g 1袋；1kg 2件');
  const [rev500, rev1kg] = state(revOrder);
  assert.deepEqual([rev500.price, rev500.priceSource, rev500.catalogStatus], ['6.00', 'catalog', 'active']);
  assert.deepEqual([rev1kg.price, rev1kg.catalogStatus], [null, 'unit_mismatch']);
  assert.match(rev1kg.priceHint, /原话未提到该计价单位/);
  assert.equal(previewTrip(revOrder, true).totalCents, 600);

  // 4. 反向跨店隔离：「甲店海欣春卷500g 1件；乙店海欣春卷1kg 2袋」及「甲店海欣春卷500g 1件；乙店1kg 2袋」
  const crossNamed = multiCustomerDraft(
    ['c-jia', '甲店', [item('春卷', { id: 'r6-p1-1-cn-jia', brand: '海欣', specification: '500g', unit: '袋', quantity: '1' })]],
    ['c-yi', '乙店', [item('春卷', { id: 'r6-p1-1-cn-yi', brand: '海欣', specification: '1kg', unit: '袋', quantity: '2' })]],
  );
  await applyCatalogToDraft(client, 'account', crossNamed, multiCustomerDraft(), springRollCatalog, '甲店海欣春卷500g 1件；乙店海欣春卷1kg 2袋');
  const [cnJia, cnYi] = state(crossNamed);
  assert.deepEqual([cnJia.price, cnJia.catalogStatus], [null, 'unit_mismatch'], '甲店 500g 绝不借用乙店 2袋');
  assert.deepEqual([cnYi.price, cnYi.priceSource, cnYi.catalogStatus], ['10.00', 'catalog', 'active']);

  const crossOmitted = multiCustomerDraft(
    ['c-jia', '甲店', [item('春卷', { id: 'r6-p1-1-co-jia', brand: '海欣', specification: '500g', unit: '袋', quantity: '1' })]],
    ['c-yi', '乙店', [item('春卷', { id: 'r6-p1-1-co-yi', brand: '海欣', specification: '1kg', unit: '袋', quantity: '2' })]],
  );
  await applyCatalogToDraft(client, 'account', crossOmitted, multiCustomerDraft(), springRollCatalog, '甲店海欣春卷500g 1件；乙店1kg 2袋');
  const [coJia, coYi] = state(crossOmitted);
  assert.deepEqual([coJia.price, coJia.catalogStatus], [null, 'unit_mismatch'], '甲店 500g 绝不借用乙店 2袋');
  assert.deepEqual([coYi.price, coYi.catalogStatus], [null, 'unit_mismatch'], '乙店省略品名句绝不跨店继承甲店品名');

  // 5. 句号/换行强边界对照：「甲店海欣春卷500g 1件。1kg 2袋」与换行不跨强边界连接
  for (const [label, source] of [
    ['period-boundary', '甲店海欣春卷500g 1件。1kg 2袋'],
    ['newline-boundary', '甲店海欣春卷500g 1件\n1kg 2袋'],
  ]) {
    const strong = draftWith(
      item('春卷', { id: `r6-p1-1-sb-500-${label}`, brand: '海欣', specification: '500g', unit: '袋', quantity: '1' }),
      item('春卷', { id: `r6-p1-1-sb-1kg-${label}`, brand: '海欣', specification: '1kg', unit: '袋', quantity: '2' }),
    );
    await applyCatalogToDraft(client, 'account', strong, draftWith(), springRollCatalog, source);
    const [s500, s1kg] = state(strong);
    assert.deepEqual([s500.price, s500.catalogStatus], [null, 'unit_mismatch'], label);
    assert.deepEqual([s1kg.price, s1kg.catalogStatus], [null, 'unit_mismatch'], `${label}: 句号/换行强边界不跨句连接省略品名`);
  }
});

test('7.4-fix R7-P0-1 keeps trailing quote on spring roll when followed by appended dumpling without comma', async () => {
  const twoProdCatalog = variants([
    ['R7A1', '1', '冻品', '春卷500g', '', '春卷', '500g', '单规格', '袋', '6', '在售', '已核实', ''],
    ['R7A2', '1', '冻品', '水饺', '', '水饺', '', '单规格', '袋', '20', '在售', '已核实', ''],
  ]);
  const client = { query: async () => ({ rows: [] }) };
  const source = '甲店春卷500g 1袋，每袋60元另加水饺2袋';

  // 模型把 60 元同时填给春卷和水饺 -> 春卷保留 spoken ¥60，水饺清空非法报价并回落库内 ¥20.00，预览 ¥100.00（10000 分）
  const d = draftWith(
    item('春卷', { id: 'r7-p0-1-roll', specification: '500g', unit: '袋', quantity: '1', price: '60' }),
    item('水饺', { id: 'r7-p0-1-dumpling', specification: '', unit: '袋', quantity: '2', price: '60' }),
  );
  const res = await applyCatalogToDraft(client, 'account', d, draftWith(), twoProdCatalog, source);
  const [roll, dumpling] = state(d);
  assert.deepEqual([roll.unit, roll.price, roll.priceSource, roll.catalogStatus], ['袋', '60', 'spoken', 'active']);
  assert.deepEqual([dumpling.unit, dumpling.price, dumpling.priceSource, dumpling.catalogStatus], ['袋', '20.00', 'catalog', 'active']);
  assert.ok(res.decisions?.some(dec => dec.ruleId === 'catalog.ungrounded_text_price_cleared'));
  assert.equal(previewTrip(d, true).totalCents, 10000);
});

test('7.4-fix R7-P0-2 blocks colloquial combined-total quotes on both catalog and no-catalog paths', async () => {
  const springRollCatalog = variants([
    ['R7B1', '1', '冻品', '春卷500g', '', '春卷', '500g', '单规格', '袋', '6', '在售', '已核实', ''],
  ]);
  const client = { query: async () => ({ rows: [] }) };

  for (const [label, catalogArg, expectedPrice, expectedSource, expectedCents] of [
    ['with-catalog', springRollCatalog, '6.00', 'catalog', 1200],
    ['no-catalog', [], null, null, 0],
  ]) {
    const negDraft = draftWith(item('春卷', { id: `r7-p0-2-neg-${label}`, specification: '500g', unit: '袋', quantity: '2', price: '60' }));
    const negRes = await applyCatalogToDraft(client, 'account', negDraft, draftWith(), catalogArg, '甲店春卷500g 2袋，2袋合起来60元');
    const [negRow] = state(negDraft);
    assert.deepEqual([negRow.price, negRow.priceSource], [expectedPrice, expectedSource], label);
    assert.ok(negRes.decisions?.some(dec => dec.ruleId === 'catalog.ungrounded_text_price_cleared'), label);
    assert.equal(previewTrip(negDraft, true).totalCents, expectedCents, label);

    const posDraft = draftWith(item('春卷', { id: `r7-p0-2-pos-${label}`, specification: '500g', unit: '袋', quantity: '2', price: '30' }));
    const posRes = await applyCatalogToDraft(client, 'account', posDraft, draftWith(), catalogArg, '甲店春卷500g 2袋，2袋合起来，每袋30元');
    const [posRow] = state(posDraft);
    assert.deepEqual([posRow.price, posRow.priceSource], ['30', 'spoken'], label);
    assert.equal(previewTrip(posDraft, true).totalCents, 6000, label);
    assert.equal(Boolean(posRes.decisions?.some(dec => dec.ruleId === 'catalog.ungrounded_text_price_cleared')), false, label);
  }
});

test('7.4-fix R7-P0-3 blocks cross-unit preposition quote (按套计价60元) and keeps same-unit gift quote', async () => {
  const springRollCatalog = variants([
    ['R7C1', '1', '冻品', '春卷500g', '', '春卷', '500g', '单规格', '袋', '6', '在售', '已核实', ''],
  ]);
  const client = { query: async () => ({ rows: [] }) };

  // 反向拦截：春卷 ¥6/袋，「甲店春卷500g 2袋，按套计价60元」模型吐 2袋 × ¥60 -> 清空非法报价并回落 ¥6.00，预览 1200 分
  const negDraft = draftWith(item('春卷', { id: 'r7-p0-3-neg', specification: '500g', unit: '袋', quantity: '2', price: '60' }));
  const negRes = await applyCatalogToDraft(client, 'account', negDraft, draftWith(), springRollCatalog, '甲店春卷500g 2袋，按套计价60元');
  const [negRow] = state(negDraft);
  assert.deepEqual([negRow.unit, negRow.price, negRow.priceSource, negRow.catalogStatus], ['袋', '6.00', 'catalog', 'active']);
  assert.ok(negRes.decisions?.some(dec => dec.ruleId === 'catalog.ungrounded_text_price_cleared'));
  assert.equal(previewTrip(negDraft, true).totalCents, 1200);

  // 正向对照：同单位礼盒「甲店礼盒2套，按套计价60元」-> 保留 spoken ¥60，预览 12000 分
  const posDraft = draftWith(item('礼盒', { id: 'r7-p0-3-pos', unit: '套', quantity: '2', price: '60' }));
  const posRes = await applyCatalogToDraft(client, 'account', posDraft, draftWith(), springRollCatalog, '甲店礼盒2套，按套计价60元');
  const [posRow] = state(posDraft);
  assert.deepEqual([posRow.unit, posRow.price, posRow.priceSource], ['套', '60', 'spoken']);
  assert.equal(previewTrip(posDraft, true).totalCents, 12000);
  assert.equal(Boolean(posRes.decisions?.some(dec => dec.ruleId === 'catalog.ungrounded_text_price_cleared')), false);
});

test('7.4-fix R7-P0-4 strips negated edit-target unit phrases (不要改成袋/不要改成3袋/别换成袋/不要调整到袋) while keeping positive edits', async () => {
  const springRollCatalog = variants([
    ['R7D1', '1', '冻品', '春卷500g', '', '春卷', '500g', '单规格', '袋', '6', '在售', '已核实', ''],
  ]);
  const client = { query: async () => ({ rows: [] }) };

  for (const [mode, catalogArg, catalogEnabled, expectedPrice, expectedSource] of [
    ['with-catalog', springRollCatalog, true, '6.00', 'catalog'],
    ['no-catalog', [], false, null, null],
  ]) {
    const blockedDraft = draftWith(item('春卷', {
      id: `r7-p0-4-${mode}`,
      specification: catalogEnabled ? '500g' : '',
      unit: '袋',
      quantity: '3',
      price: null,
      priceSource: null,
      catalogStatus: 'unit_mismatch',
      priceHint: '原话未提到该计价单位，请核对单位后再配价',
    }));

    // 1. 反向拦截：否定改单短语不得识别为目标单位或解除 unit_mismatch
    for (const source of [
      '春卷不要改成袋，继续按件算',
      '春卷不要改成3袋',
      '春卷别换成袋',
      '春卷不用改为袋',
      '春卷不要调整到袋',
      '春卷不要再按袋算',
    ]) {
      const before = structuredClone(blockedDraft);
      const edited = prepareEdits(
        before, { operations: [{ action: 'update', target: 1, unit: '袋' }] }, [], source,
        undefined, false, undefined, catalogEnabled,
      );
      assert.ok(edited.draft, `${mode} ${source}: ${JSON.stringify(edited)}`);
      const res = await applyCatalogToDraft(client, 'account', edited.draft, before, catalogArg, source);
      const [row] = state(edited.draft);
      assert.deepEqual([row.quantity, row.unit, row.price, row.priceSource, row.catalogStatus],
        ['3', '袋', null, null, 'unit_mismatch'], `${mode} 否定改单短语绝不得解除拦截: ${source}`);
      assert.match(row.priceHint, /原话未提到该计价单位/, `${mode}: ${source}`);
      assert.ok(res.decisions?.some(dec => dec.ruleId === 'catalog.unit_mismatch_price_cleared'), `${mode}: ${source}`);
    }

    // 2. 正向对照：「不要辣，春卷改成3袋」「春卷改成袋」「春卷从2件改成3袋」正常解除拦截并配袋价
    for (const source of [
      '不要辣，春卷改成3袋',
      '春卷改成袋',
      '春卷从2件改成3袋',
    ]) {
      const before = structuredClone(blockedDraft);
      const edited = prepareEdits(
        before, { operations: [{ action: 'update', target: 1, unit: '袋' }] }, [], source,
        undefined, false, undefined, catalogEnabled,
      );
      assert.ok(edited.draft, `${mode} ${source}: ${JSON.stringify(edited)}`);
      await applyCatalogToDraft(client, 'account', edited.draft, before, catalogArg, source);
      const [row] = state(edited.draft);
      assert.equal(row.unit, '袋', `${mode} ${source}`);
      assert.equal(row.catalogStatus === 'unit_mismatch', false, `${mode} ${source}: 正向改单应解除拦截`);
      assert.equal(Boolean(row.priceHint?.includes('原话未提到该计价单位')), false, `${mode} ${source}`);
      assert.deepEqual([row.price, row.priceSource], [expectedPrice, expectedSource], `${mode} ${source}`);
    }
  }
});

test('7.4-fix R7-P0-5 preserves explicit spoken price on semicolon-delimited omitted-product spec continuation and blocks cross-spec leakage', async () => {
  const twoSpecCatalog = variants([
    ['R7E1', '1', '冻品', '春卷500g', '', '春卷', '500g', '单规格', '袋', '6', '在售', '已核实', ''],
    ['R7E1', '2', '冻品', '春卷1kg', '', '春卷', '1kg', '单规格', '袋', '10', '在售', '已核实', ''],
  ]);
  const client = { query: async () => ({ rows: [] }) };

  for (const [label, source] of [
    ['fullwidth-semi', '甲店春卷500g 1袋；1kg 2袋，每袋60元'],
    ['halfwidth-semi', '甲店春卷500g 1袋; 1kg 2袋，每袋60元'],
  ]) {
    // 1. 有货品库正向：模型只给 1kg 填 60 -> 500g 走库内 ¥6.00，1kg 保留 spoken ¥60，预览 12600 分
    const rightDraft = draftWith(
      item('春卷', { id: `r7-p0-5-ok-500-${label}`, specification: '500g', unit: '袋', quantity: '1', price: null }),
      item('春卷', { id: `r7-p0-5-ok-1kg-${label}`, specification: '1kg', unit: '袋', quantity: '2', price: '60' }),
    );
    const rightRes = await applyCatalogToDraft(client, 'account', rightDraft, draftWith(), twoSpecCatalog, source);
    const [r500, r1kg] = state(rightDraft);
    assert.deepEqual([r500.price, r500.priceSource], ['6.00', 'catalog'], label);
    assert.deepEqual([r1kg.price, r1kg.priceSource], ['60', 'spoken'], label);
    assert.equal(Boolean(rightRes.decisions?.some(dec => dec.ruleId === 'catalog.ungrounded_text_price_cleared')), false, label);
    assert.equal(previewTrip(rightDraft, true).totalCents, 12600, label);

    // 2. 有货品库反向：模型误给 500g 填 60 -> 500g 清空非法报价并回落 ¥6.00，1kg 走库内 ¥10.00，预览 2600 分
    const wrongDraft = draftWith(
      item('春卷', { id: `r7-p0-5-bad-500-${label}`, specification: '500g', unit: '袋', quantity: '1', price: '60' }),
      item('春卷', { id: `r7-p0-5-bad-1kg-${label}`, specification: '1kg', unit: '袋', quantity: '2', price: null }),
    );
    const wrongRes = await applyCatalogToDraft(client, 'account', wrongDraft, draftWith(), twoSpecCatalog, source);
    const [w500, w1kg] = state(wrongDraft);
    assert.deepEqual([w500.price, w500.priceSource], ['6.00', 'catalog'], label);
    assert.deepEqual([w1kg.price, w1kg.priceSource], ['10.00', 'catalog'], label);
    assert.ok(wrongRes.decisions?.some(dec => dec.ruleId === 'catalog.ungrounded_text_price_cleared'), label);
    assert.equal(previewTrip(wrongDraft, true).totalCents, 2600, label);

    // 3. 无货品库正向：500g 留空、1kg 保留 spoken ¥60
    const noCatDraft = draftWith(
      item('春卷', { id: `r7-p0-5-nc-500-${label}`, specification: '500g', unit: '袋', quantity: '1', price: null }),
      item('春卷', { id: `r7-p0-5-nc-1kg-${label}`, specification: '1kg', unit: '袋', quantity: '2', price: '60' }),
    );
    const noCatRes = await applyCatalogToDraft(client, 'account', noCatDraft, draftWith(), [], source);
    const [nc500, nc1kg] = state(noCatDraft);
    assert.deepEqual([nc500.price, nc500.priceSource ?? null], [null, null], label);
    assert.deepEqual([nc1kg.price, nc1kg.priceSource], ['60', 'spoken'], label);
    assert.equal(Boolean(noCatRes.decisions?.some(dec => dec.ruleId === 'catalog.ungrounded_text_price_cleared')), false, label);
    assert.equal(previewTrip(noCatDraft, true).totalCents, 12000, label);
  }
});

test('7.4-fix R7-P1-1 emits unit confirmation receipt only after unit_mismatch is actually cleared in mixed turns', async () => {
  const twoProdCatalog = variants([
    ['R7F1', '1', '冻品', '春卷500g', '', '春卷', '500g', '单规格', '袋', '6', '在售', '已核实', ''],
    ['R7F2', '1', '冻品', '水饺', '', '水饺', '', '单规格', '袋', '20', '在售', '已核实', ''],
  ]);
  const client = { query: async () => ({ rows: [] }) };

  for (const [mode, catalogArg, catalogEnabled, expectedDumplingPrice, expectedRollPrice] of [
    ['with-catalog', twoProdCatalog, true, '20.00', '6.00'],
    ['no-catalog', [], false, null, null],
  ]) {
    const blockedDraft = draftWith(item('春卷', {
      id: `r7-p1-1-roll-${mode}`,
      specification: catalogEnabled ? '500g' : '',
      unit: '袋',
      quantity: '3',
      price: null,
      priceSource: null,
      catalogStatus: 'unit_mismatch',
      priceHint: '原话未提到该计价单位，请核对单位后再配价',
    }));

    // 1. 混合回合反向：「甲店春卷不按袋算，另加水饺2袋」（春卷同值 unit='袋' + 新增水饺 2袋）
    //    -> 水饺写入，春卷保持 unit_mismatch + price: null，且合并回执中绝不含「确认单位：袋」
    const mixedBefore = structuredClone(blockedDraft);
    const mixedSource = '甲店春卷不按袋算，另加水饺2袋';
    const mixedEdit = prepareEdits(
      mixedBefore,
      {
        operations: [
          { action: 'update', target: 1, unit: '袋' },
          { action: 'add', customer: '甲店', product: '水饺', quantity: '2', unit: '袋' },
        ],
      },
      [],
      mixedSource,
      undefined,
      false,
      undefined,
      catalogEnabled,
    );
    assert.ok(mixedEdit.draft, `${mode}: ${JSON.stringify(mixedEdit)}`);
    const mixedCatalog = await applyCatalogToDraft(client, 'account', mixedEdit.draft, mixedBefore, catalogArg, mixedSource);
    const [roll, dumpling] = state(mixedEdit.draft);
    assert.deepEqual([roll.unit, roll.price, roll.priceSource, roll.catalogStatus], ['袋', null, null, 'unit_mismatch'], mode);
    assert.match(roll.priceHint, /原话未提到该计价单位/, mode);
    assert.deepEqual([dumpling.product, dumpling.quantity, dumpling.unit, dumpling.price], ['水饺', '2', '袋', expectedDumplingPrice], mode);
    const mixedLines = [...mixedEdit.lines, ...mixedCatalog.lines];
    assert.equal(mixedLines.some(line => line.includes('确认单位：袋')), false, `${mode}: 拦截未解除不得输出确认单位：袋: ${JSON.stringify(mixedLines)}`);
    assert.equal(mixedLines.some(line => line.includes('原话未提到该计价单位')), false, `${mode}: 未变化拦截行不重复刷屏: ${JSON.stringify(mixedLines)}`);

    // 2. 正向单独确认：「甲店春卷按袋算」-> 解除拦截且回执清晰包含「确认单位：袋」
    const posBefore = structuredClone(blockedDraft);
    const posSource = '甲店春卷按袋算';
    const posEdit = prepareEdits(
      posBefore,
      { operations: [{ action: 'update', target: 1, unit: '袋' }] },
      [],
      posSource,
      undefined,
      false,
      undefined,
      catalogEnabled,
    );
    assert.ok(posEdit.draft, `${mode}: ${JSON.stringify(posEdit)}`);
    const posCatalog = await applyCatalogToDraft(client, 'account', posEdit.draft, posBefore, catalogArg, posSource);
    const [posRoll] = state(posEdit.draft);
    assert.equal(posRoll.catalogStatus === 'unit_mismatch', false, mode);
    assert.equal(posRoll.price, expectedRollPrice, mode);
    const posLines = [...posEdit.lines, ...posCatalog.lines];
    assert.ok(posLines.some(line => line.includes('确认单位：袋')), `${mode}: 正向确认应输出确认单位：袋: ${JSON.stringify(posLines)}`);
    assert.equal(posLines.includes('已补充客户或货品信息'), false, `${mode}: 不应夹带兜底文案: ${JSON.stringify(posLines)}`);
  }
});

test('7.4-fix R8-P0-1 binds leading quote without 的 to following dumpling and clears leaked price on spring roll', async () => {
  const twoProdCatalog = variants([
    ['R8A1', '1', '冻品', '春卷500g', '', '春卷', '500g', '单规格', '袋', '6', '在售', '已核实', ''],
    ['R8A2', '1', '冻品', '水饺', '', '水饺', '', '单规格', '袋', '20', '在售', '已核实', ''],
  ]);
  const client = { query: async () => ({ rows: [] }) };
  const source = '甲店春卷500g 1袋，60元一袋水饺要2袋';

  // 1. 模型只给水饺填 price: '60' -> 春卷走库内 ¥6.00，水饺保留 spoken ¥60，预览 12600 分
  const onlyDumpling = draftWith(
    item('春卷', { id: 'r8-p0-1-only-roll', specification: '500g', unit: '袋', quantity: '1', price: null }),
    item('水饺', { id: 'r8-p0-1-only-dumpling', specification: '', unit: '袋', quantity: '2', price: '60' }),
  );
  const onlyRes = await applyCatalogToDraft(client, 'account', onlyDumpling, draftWith(), twoProdCatalog, source);
  const [okRoll, okDumpling] = state(onlyDumpling);
  assert.deepEqual([okRoll.unit, okRoll.price, okRoll.priceSource, okRoll.catalogStatus], ['袋', '6.00', 'catalog', 'active']);
  assert.deepEqual([okDumpling.unit, okDumpling.price, okDumpling.priceSource, okDumpling.catalogStatus], ['袋', '60', 'spoken', 'active']);
  assert.equal(Boolean(onlyRes.decisions?.some(dec => dec.ruleId === 'catalog.ungrounded_text_price_cleared')), false);
  assert.equal(previewTrip(onlyDumpling, true).totalCents, 12600);

  // 2. 模型给两行都填 price: '60' -> 春卷清空非法报价回落 ¥6.00，水饺保留 spoken ¥60，预览 12600 分
  const bothQuoted = draftWith(
    item('春卷', { id: 'r8-p0-1-both-roll', specification: '500g', unit: '袋', quantity: '1', price: '60' }),
    item('水饺', { id: 'r8-p0-1-both-dumpling', specification: '', unit: '袋', quantity: '2', price: '60' }),
  );
  const bothRes = await applyCatalogToDraft(client, 'account', bothQuoted, draftWith(), twoProdCatalog, source);
  const [bRoll, bDumpling] = state(bothQuoted);
  assert.deepEqual([bRoll.unit, bRoll.price, bRoll.priceSource, bRoll.catalogStatus], ['袋', '6.00', 'catalog', 'active']);
  assert.deepEqual([bDumpling.unit, bDumpling.price, bDumpling.priceSource, bDumpling.catalogStatus], ['袋', '60', 'spoken', 'active']);
  assert.ok(bothRes.decisions?.some(dec => dec.ruleId === 'catalog.ungrounded_text_price_cleared'));
  assert.equal(previewTrip(bothQuoted, true).totalCents, 12600);
});

test('7.4-fix R8-P0-2 blocks modal-adverb combined-total quotes on catalog and no-catalog paths while keeping explicit unit quote', async () => {
  const springRollCatalog = variants([
    ['R8B1', '1', '冻品', '春卷500g', '', '春卷', '500g', '单规格', '袋', '6', '在售', '已核实', ''],
  ]);
  const client = { query: async () => ({ rows: [] }) };

  for (const [label, catalogArg, expectedPrice, expectedSource, expectedCents] of [
    ['with-catalog', springRollCatalog, '6.00', 'catalog', 1200],
    ['no-catalog', [], null, null, 0],
  ]) {
    const negDraft = draftWith(item('春卷', { id: `r8-p0-2-neg-${label}`, specification: '500g', unit: '袋', quantity: '2', price: '60' }));
    const negRes = await applyCatalogToDraft(client, 'account', negDraft, draftWith(), catalogArg, '甲店春卷500g 2袋，2袋一共就60元');
    const [negRow] = state(negDraft);
    assert.deepEqual([negRow.price, negRow.priceSource], [expectedPrice, expectedSource], label);
    assert.ok(negRes.decisions?.some(dec => dec.ruleId === 'catalog.ungrounded_text_price_cleared'), label);
    assert.equal(previewTrip(negDraft, true).totalCents, expectedCents, label);

    const posDraft = draftWith(item('春卷', { id: `r8-p0-2-pos-${label}`, specification: '500g', unit: '袋', quantity: '2', price: '30' }));
    const posRes = await applyCatalogToDraft(client, 'account', posDraft, draftWith(), catalogArg, '甲店春卷500g 2袋，2袋一共就30元/袋');
    const [posRow] = state(posDraft);
    assert.deepEqual([posRow.price, posRow.priceSource], ['30', 'spoken'], label);
    assert.equal(previewTrip(posDraft, true).totalCents, 6000, label);
    assert.equal(Boolean(posRes.decisions?.some(dec => dec.ruleId === 'catalog.ungrounded_text_price_cleared')), false, label);
  }
});

test('7.4-fix R8-P0-3 blocks cross-unit 按套结算 and 60块钱一箱 quotes while preserving same-unit quotes', async () => {
  const springRollCatalog = variants([
    ['R8C1', '1', '冻品', '春卷500g', '', '春卷', '500g', '单规格', '袋', '6', '在售', '已核实', ''],
  ]);
  const client = { query: async () => ({ rows: [] }) };

  // 反向拦截：春卷 ¥6/袋，「按套结算60元」和「60块钱一箱」模型吐 2袋 × ¥60 -> 清空非法报价回落 ¥6.00，预览 1200 分
  for (const [label, source] of [
    ['settle-set', '甲店春卷500g 2袋，按套结算60元'],
    ['kuaiqian-box', '甲店春卷500g 2袋，60块钱一箱'],
  ]) {
    const negDraft = draftWith(item('春卷', { id: `r8-p0-3-neg-${label}`, specification: '500g', unit: '袋', quantity: '2', price: '60' }));
    const negRes = await applyCatalogToDraft(client, 'account', negDraft, draftWith(), springRollCatalog, source);
    const [negRow] = state(negDraft);
    assert.deepEqual([negRow.unit, negRow.price, negRow.priceSource, negRow.catalogStatus], ['袋', '6.00', 'catalog', 'active'], label);
    assert.ok(negRes.decisions?.some(dec => dec.ruleId === 'catalog.ungrounded_text_price_cleared'), label);
    assert.equal(previewTrip(negDraft, true).totalCents, 1200, label);
  }

  // 正向对照：同单位礼盒「按套结算60元」与水饺「60块钱一箱」保留 spoken ¥60，预览 12000 分
  for (const [label, product, unit, source] of [
    ['gift-set', '礼盒', '套', '甲店礼盒2套，按套结算60元'],
    ['dumpling-box', '水饺', '箱', '甲店水饺2箱，60块钱一箱'],
  ]) {
    const posDraft = draftWith(item(product, { id: `r8-p0-3-pos-${label}`, unit, quantity: '2', price: '60' }));
    const posRes = await applyCatalogToDraft(client, 'account', posDraft, draftWith(), springRollCatalog, source);
    const [posRow] = state(posDraft);
    assert.deepEqual([posRow.unit, posRow.price, posRow.priceSource], [unit, '60', 'spoken'], label);
    assert.equal(previewTrip(posDraft, true).totalCents, 12000, label);
    assert.equal(Boolean(posRes.decisions?.some(dec => dec.ruleId === 'catalog.ungrounded_text_price_cleared')), false, label);
  }
});

test('7.4-fix R8-P0-4 strips negated 把/将/从/由 edit-target units while preserving original unit and positive edits', async () => {
  const springRollCatalog = variants([
    ['R8D1', '1', '冻品', '春卷500g', '', '春卷', '500g', '单规格', '袋', '6', '在售', '已核实', ''],
  ]);
  const client = { query: async () => ({ rows: [] }) };

  for (const [mode, catalogArg, catalogEnabled, expectedPrice, expectedSource] of [
    ['with-catalog', springRollCatalog, true, '6.00', 'catalog'],
    ['no-catalog', [], false, null, null],
  ]) {
    const blockedDraft = draftWith(item('春卷', {
      id: `r8-p0-4-${mode}`,
      specification: catalogEnabled ? '500g' : '',
      unit: '袋',
      quantity: '3',
      price: null,
      priceSource: null,
      catalogStatus: 'unit_mismatch',
      priceHint: '原话未提到该计价单位，请核对单位后再配价',
    }));

    // 1. 反向拦截：否定把/将/从/由字改单不得解除 unit_mismatch，也不得输出「确认单位：袋」
    for (const source of [
      '春卷不要把3件改成3袋，继续按件算',
      '春卷不要把3件改成3袋',
      '春卷别把单位换成袋',
      '春卷不用将3件改为3袋',
      '春卷不要从3件调到3袋',
    ]) {
      const before = structuredClone(blockedDraft);
      const edited = prepareEdits(
        before, { operations: [{ action: 'update', target: 1, unit: '袋' }] }, [], source,
        undefined, false, undefined, catalogEnabled,
      );
      assert.ok(edited.draft, `${mode} ${source}: ${JSON.stringify(edited)}`);
      const res = await applyCatalogToDraft(client, 'account', edited.draft, before, catalogArg, source);
      const [row] = state(edited.draft);
      assert.deepEqual([row.quantity, row.unit, row.price, row.priceSource, row.catalogStatus],
        ['3', '袋', null, null, 'unit_mismatch'], `${mode} 否定把/将/从字改单绝不得解除拦截: ${source}`);
      assert.match(row.priceHint, /原话未提到该计价单位/, `${mode}: ${source}`);
      assert.ok(res.decisions?.some(dec => dec.ruleId === 'catalog.unit_mismatch_price_cleared'), `${mode}: ${source}`);
      const allLines = [...edited.lines, ...res.lines];
      assert.equal(allLines.some(line => line.includes('确认单位：袋')), false, `${mode} ${source}: ${JSON.stringify(allLines)}`);
    }

    // 2. 正向对照：「不要辣，春卷把3件改成3袋」「春卷把3件改成3袋」正常解除拦截并配袋价
    for (const source of [
      '不要辣，春卷把3件改成3袋',
      '春卷把3件改成3袋',
    ]) {
      const before = structuredClone(blockedDraft);
      const edited = prepareEdits(
        before, { operations: [{ action: 'update', target: 1, unit: '袋' }] }, [], source,
        undefined, false, undefined, catalogEnabled,
      );
      assert.ok(edited.draft, `${mode} ${source}: ${JSON.stringify(edited)}`);
      await applyCatalogToDraft(client, 'account', edited.draft, before, catalogArg, source);
      const [row] = state(edited.draft);
      assert.equal(row.unit, '袋', `${mode} ${source}`);
      assert.equal(row.catalogStatus === 'unit_mismatch', false, `${mode} ${source}: 正向改单应解除拦截`);
      assert.equal(Boolean(row.priceHint?.includes('原话未提到该计价单位')), false, `${mode} ${source}`);
      assert.deepEqual([row.price, row.priceSource], [expectedPrice, expectedSource], `${mode} ${source}`);
    }

    // 3. 正向纠正为原受事单位 unit: '件'：收到「春卷不要把3件改成3袋」时，件通过原话核验（不报 原话未提到该计价单位）
    {
      const before = structuredClone(blockedDraft);
      const source = '春卷不要把3件改成3袋';
      const edited = prepareEdits(
        before, { operations: [{ action: 'update', target: 1, unit: '件' }] }, [], source,
        undefined, false, undefined, catalogEnabled,
      );
      assert.ok(edited.draft, `${mode} ${source}`);
      await applyCatalogToDraft(client, 'account', edited.draft, before, catalogArg, source);
      const [row] = state(edited.draft);
      assert.equal(row.unit, '件', mode);
      assert.equal(Boolean(row.priceHint?.includes('原话未提到该计价单位')), false, `${mode}: 原受事单位件应通过原话核验`);
    }
  }
});

test('7.4-fix R8-P0-5 blocks semicolon continuation quote leakage onto 500g row when model omits second row', async () => {
  const twoSpecCatalog = variants([
    ['R8E1', '1', '冻品', '春卷500g', '', '春卷', '500g', '单规格', '袋', '6', '在售', '已核实', ''],
    ['R8E1', '2', '冻品', '春卷1kg', '', '春卷', '1kg', '单规格', '袋', '10', '在售', '已核实', ''],
  ]);
  const client = { query: async () => ({ rows: [] }) };

  // 1. 有货品库漏行反向 1 & 2：仅返回甲店 500g 且误填 price: '60' -> 清空非法报价回落 ¥6.00，预览 600 分
  for (const [label, source] of [
    ['cross-store-omitted', '甲店春卷500g 1袋；乙店1kg 2袋，每袋60元'],
    ['same-store-omitted', '甲店春卷500g 1袋；1kg 2袋，每袋60元'],
  ]) {
    const d = draftWith(item('春卷', { id: `r8-p0-5-cat-${label}`, specification: '500g', unit: '袋', quantity: '1', price: '60' }));
    const res = await applyCatalogToDraft(client, 'account', d, draftWith(), twoSpecCatalog, source);
    const [row] = state(d);
    assert.deepEqual([row.unit, row.price, row.priceSource, row.catalogStatus], ['袋', '6.00', 'catalog', 'active'], label);
    assert.ok(res.decisions?.some(dec => dec.ruleId === 'catalog.ungrounded_text_price_cleared'), label);
    assert.equal(previewTrip(d, true).totalCents, 600, label);
  }

  // 2. 无货品库漏行反向同步验证：仅返回甲店 500g 且填 price: '60' -> 清空非法报价留空 price: null，预览 0 分
  for (const [label, source] of [
    ['nc-cross-store-omitted', '甲店春卷500g 1袋；乙店1kg 2袋，每袋60元'],
    ['nc-same-store-omitted', '甲店春卷500g 1袋；1kg 2袋，每袋60元'],
  ]) {
    const d = draftWith(item('春卷', { id: `r8-p0-5-nc-${label}`, specification: '500g', unit: '袋', quantity: '1', price: '60' }));
    const res = await applyCatalogToDraft(client, 'account', d, draftWith(), [], source);
    const [row] = state(d);
    assert.deepEqual([row.price, row.priceSource], [null, null], label);
    assert.ok(res.decisions?.some(dec => dec.ruleId === 'catalog.ungrounded_text_price_cleared'), label);
    assert.equal(previewTrip(d, true).totalCents, 0, label);
  }

  // 3. 正向对照：两行完整返回时 1kg 仍保留 spoken ¥60、500g 走库内 ¥6.00（预览 12600 分）
  const fullDraft = draftWith(
    item('春卷', { id: 'r8-p0-5-full-500', specification: '500g', unit: '袋', quantity: '1', price: null }),
    item('春卷', { id: 'r8-p0-5-full-1kg', specification: '1kg', unit: '袋', quantity: '2', price: '60' }),
  );
  const fullRes = await applyCatalogToDraft(client, 'account', fullDraft, draftWith(), twoSpecCatalog, '甲店春卷500g 1袋；1kg 2袋，每袋60元');
  const [f500, f1kg] = state(fullDraft);
  assert.deepEqual([f500.price, f500.priceSource], ['6.00', 'catalog']);
  assert.deepEqual([f1kg.price, f1kg.priceSource], ['60', 'spoken']);
  assert.equal(Boolean(fullRes.decisions?.some(dec => dec.ruleId === 'catalog.ungrounded_text_price_cleared')), false);
  assert.equal(previewTrip(fullDraft, true).totalCents, 12600);
});

test('7.4-fix R9-P0-1 keeps earlier spring roll quote when followed by 另要水饺2袋 and clears leaked dumpling quote', async () => {
  const twoProdCatalog = variants([
    ['R9A1', '1', '冻品', '春卷500g', '', '春卷', '500g', '单规格', '袋', '6', '在售', '已核实', ''],
    ['R9A2', '1', '冻品', '水饺', '', '水饺', '', '单规格', '袋', '20', '在售', '已核实', ''],
  ]);
  const client = { query: async () => ({ rows: [] }) };
  const source = '甲店春卷500g 1袋，每袋60元另要水饺2袋';

  // 1. 模型只给春卷填 price: '60' -> 春卷保留 spoken ¥60、水饺走库内 ¥20.00，预览 10000 分
  const onlyRoll = draftWith(
    item('春卷', { id: 'r9-p0-1-only-roll', specification: '500g', unit: '袋', quantity: '1', price: '60' }),
    item('水饺', { id: 'r9-p0-1-only-dumpling', specification: '', unit: '袋', quantity: '2', price: null }),
  );
  const onlyRes = await applyCatalogToDraft(client, 'account', onlyRoll, draftWith(), twoProdCatalog, source);
  const [okRoll, okDumpling] = state(onlyRoll);
  assert.deepEqual([okRoll.unit, okRoll.price, okRoll.priceSource, okRoll.catalogStatus], ['袋', '60', 'spoken', 'active']);
  assert.deepEqual([okDumpling.unit, okDumpling.price, okDumpling.priceSource, okDumpling.catalogStatus], ['袋', '20.00', 'catalog', 'active']);
  assert.equal(Boolean(onlyRes.decisions?.some(dec => dec.ruleId === 'catalog.ungrounded_text_price_cleared')), false);
  assert.equal(previewTrip(onlyRoll, true).totalCents, 10000);

  // 2. 模型两行都填 price: '60' -> 春卷保留 spoken ¥60、水饺清空非法报价回落 ¥20.00，预览 10000 分
  const bothQuoted = draftWith(
    item('春卷', { id: 'r9-p0-1-both-roll', specification: '500g', unit: '袋', quantity: '1', price: '60' }),
    item('水饺', { id: 'r9-p0-1-both-dumpling', specification: '', unit: '袋', quantity: '2', price: '60' }),
  );
  const bothRes = await applyCatalogToDraft(client, 'account', bothQuoted, draftWith(), twoProdCatalog, source);
  const [bRoll, bDumpling] = state(bothQuoted);
  assert.deepEqual([bRoll.unit, bRoll.price, bRoll.priceSource, bRoll.catalogStatus], ['袋', '60', 'spoken', 'active']);
  assert.deepEqual([bDumpling.unit, bDumpling.price, bDumpling.priceSource, bDumpling.catalogStatus], ['袋', '20.00', 'catalog', 'active']);
  assert.ok(bothRes.decisions?.some(dec => dec.ruleId === 'catalog.ungrounded_text_price_cleared'));
  assert.equal(previewTrip(bothQuoted, true).totalCents, 10000);
});

test('7.4-fix R9-P0-2 blocks chained-adverb combined-total quote on catalog and no-catalog paths while keeping explicit unit quote', async () => {
  const springRollCatalog = variants([
    ['R9B1', '1', '冻品', '春卷500g', '', '春卷', '500g', '单规格', '袋', '6', '在售', '已核实', ''],
  ]);
  const client = { query: async () => ({ rows: [] }) };

  for (const [label, catalogArg, expectedPrice, expectedSource, expectedCents] of [
    ['with-catalog', springRollCatalog, '6.00', 'catalog', 1200],
    ['no-catalog', [], null, null, 0],
  ]) {
    const negDraft = draftWith(item('春卷', { id: `r9-p0-2-neg-${label}`, specification: '500g', unit: '袋', quantity: '2', price: '60' }));
    const negRes = await applyCatalogToDraft(client, 'account', negDraft, draftWith(), catalogArg, '甲店春卷500g 2袋，2袋总共也就只收60元');
    const [negRow] = state(negDraft);
    assert.deepEqual([negRow.price, negRow.priceSource], [expectedPrice, expectedSource], label);
    assert.ok(negRes.decisions?.some(dec => dec.ruleId === 'catalog.ungrounded_text_price_cleared'), label);
    assert.equal(previewTrip(negDraft, true).totalCents, expectedCents, label);

    const posDraft = draftWith(item('春卷', { id: `r9-p0-2-pos-${label}`, specification: '500g', unit: '袋', quantity: '2', price: '30' }));
    const posRes = await applyCatalogToDraft(client, 'account', posDraft, draftWith(), catalogArg, '甲店春卷500g 2袋，2袋总共也就只30元/袋');
    const [posRow] = state(posDraft);
    assert.deepEqual([posRow.price, posRow.priceSource], ['30', 'spoken'], label);
    assert.equal(previewTrip(posDraft, true).totalCents, 6000, label);
    assert.equal(Boolean(posRes.decisions?.some(dec => dec.ruleId === 'catalog.ungrounded_text_price_cleared')), false, label);
  }
});

test('7.4-fix R9-P0-3 blocks cross-unit 每箱只收/每套就卖 quotes while preserving same-unit quote', async () => {
  const springRollCatalog = variants([
    ['R9C1', '1', '冻品', '春卷500g', '', '春卷', '500g', '单规格', '袋', '6', '在售', '已核实', ''],
  ]);
  const client = { query: async () => ({ rows: [] }) };

  // 反向拦截：库内春卷 ¥6/袋，「每箱只收60元」与「每套就卖60元」模型吐 2袋 × ¥60 -> 清空非法报价回落 ¥6.00，预览 1200 分
  for (const [label, source] of [
    ['box-only-charge', '甲店春卷500g 2袋，每箱只收60元'],
    ['set-just-sell', '甲店春卷500g 2袋，每套就卖60元'],
  ]) {
    const negDraft = draftWith(item('春卷', { id: `r9-p0-3-neg-${label}`, specification: '500g', unit: '袋', quantity: '2', price: '60' }));
    const negRes = await applyCatalogToDraft(client, 'account', negDraft, draftWith(), springRollCatalog, source);
    const [negRow] = state(negDraft);
    assert.deepEqual([negRow.unit, negRow.price, negRow.priceSource, negRow.catalogStatus], ['袋', '6.00', 'catalog', 'active'], label);
    assert.ok(negRes.decisions?.some(dec => dec.ruleId === 'catalog.ungrounded_text_price_cleared'), label);
    assert.equal(previewTrip(negDraft, true).totalCents, 1200, label);
  }

  // 正向对照：同单位水饺「甲店水饺2箱，每箱只收60元」保留 spoken ¥60，预览 12000 分
  const posDraft = draftWith(item('水饺', { id: 'r9-p0-3-pos-dumpling', unit: '箱', quantity: '2', price: '60' }));
  const posRes = await applyCatalogToDraft(client, 'account', posDraft, draftWith(), springRollCatalog, '甲店水饺2箱，每箱只收60元');
  const [posRow] = state(posDraft);
  assert.deepEqual([posRow.unit, posRow.price, posRow.priceSource], ['箱', '60', 'spoken']);
  assert.equal(previewTrip(posDraft, true).totalCents, 12000);
  assert.equal(Boolean(posRes.decisions?.some(dec => dec.ruleId === 'catalog.ungrounded_text_price_cleared')), false);
});

test('7.4-fix R9-P0-4 strips negated edit-target units across colloquial buffer phrases while preserving positive edits and original unit', async () => {
  const springRollCatalog = variants([
    ['R9D1', '1', '冻品', '春卷500g', '', '春卷', '500g', '单规格', '袋', '6', '在售', '已核实', ''],
  ]);
  const client = { query: async () => ({ rows: [] }) };

  for (const [mode, catalogArg, catalogEnabled, expectedPrice, expectedSource] of [
    ['with-catalog', springRollCatalog, true, '6.00', 'catalog'],
    ['no-catalog', [], false, null, null],
  ]) {
    const blockedDraft = draftWith(item('春卷', {
      id: `r9-p0-4-${mode}`,
      specification: catalogEnabled ? '500g' : '',
      unit: '袋',
      quantity: '3',
      price: null,
      priceSource: null,
      catalogStatus: 'unit_mismatch',
      priceHint: '原话未提到该计价单位，请核对单位后再配价',
    }));

    // 1. 反向拦截：插入口语缓冲词的 7 条否定改单重传 unit: '袋' -> 全部保持 unit_mismatch、price: null 且回执不含「确认单位：袋」
    for (const source of [
      '春卷不要给我把3件改成3袋，继续按件算',
      '春卷不要给我把3件改成3袋',
      '春卷别帮我把3件换成3袋',
      '春卷不要乱把3件改成3袋',
      '春卷别又给我从3件调到3袋',
      '春卷不要给我改成3袋',
      '春卷别随便换成袋',
      '春卷不要直接按袋算',
      '春卷别乱给我按袋计价',
    ]) {
      const before = structuredClone(blockedDraft);
      const edited = prepareEdits(
        before, { operations: [{ action: 'update', target: 1, unit: '袋' }] }, [], source,
        undefined, false, undefined, catalogEnabled,
      );
      assert.ok(edited.draft, `${mode} ${source}: ${JSON.stringify(edited)}`);
      const res = await applyCatalogToDraft(client, 'account', edited.draft, before, catalogArg, source);
      const [row] = state(edited.draft);
      assert.deepEqual([row.quantity, row.unit, row.price, row.priceSource, row.catalogStatus],
        ['3', '袋', null, null, 'unit_mismatch'], `${mode} 含口语缓冲词的否定改单绝不得解除拦截: ${source}`);
      assert.match(row.priceHint, /原话未提到该计价单位/, `${mode}: ${source}`);
      assert.ok(res.decisions?.some(dec => dec.ruleId === 'catalog.unit_mismatch_price_cleared'), `${mode}: ${source}`);
      const allLines = [...edited.lines, ...res.lines];
      assert.equal(allLines.some(line => line.includes('确认单位：袋')), false, `${mode} ${source}: ${JSON.stringify(allLines)}`);
    }

    // 2. 正向不误伤：逗号截断或无否定词的改单正常解除拦截并配袋价
    for (const source of [
      '不要辣，春卷把3件改成3袋',
      '不要忘了，给我把3件改成3袋',
      '春卷给我把3件改成3袋',
      '春卷把3件改成3袋',
    ]) {
      const before = structuredClone(blockedDraft);
      const edited = prepareEdits(
        before, { operations: [{ action: 'update', target: 1, unit: '袋' }] }, [], source,
        undefined, false, undefined, catalogEnabled,
      );
      assert.ok(edited.draft, `${mode} ${source}: ${JSON.stringify(edited)}`);
      await applyCatalogToDraft(client, 'account', edited.draft, before, catalogArg, source);
      const [row] = state(edited.draft);
      assert.equal(row.unit, '袋', `${mode} ${source}`);
      assert.equal(row.catalogStatus === 'unit_mismatch', false, `${mode} ${source}: 正向改单应解除拦截`);
      assert.equal(Boolean(row.priceHint?.includes('原话未提到该计价单位')), false, `${mode} ${source}`);
      assert.deepEqual([row.price, row.priceSource], [expectedPrice, expectedSource], `${mode} ${source}`);
    }

    // 3. 正向纠正为原受事单位 unit: '件'：收到「春卷不要给我把3件改成3袋」时，件通过原话核验（不报 原话未提到该计价单位）
    {
      const before = structuredClone(blockedDraft);
      const source = '春卷不要给我把3件改成3袋';
      const edited = prepareEdits(
        before, { operations: [{ action: 'update', target: 1, unit: '件' }] }, [], source,
        undefined, false, undefined, catalogEnabled,
      );
      assert.ok(edited.draft, `${mode} ${source}`);
      await applyCatalogToDraft(client, 'account', edited.draft, before, catalogArg, source);
      const [row] = state(edited.draft);
      assert.equal(row.unit, '件', mode);
      assert.equal(Boolean(row.priceHint?.includes('原话未提到该计价单位')), false, `${mode}: 原受事单位件应通过原话核验`);
    }
  }
});

test('7.4-fix R9-P0-5 blocks omitted-row quote leakage across repeated product names after semicolon/period boundaries', async () => {
  const twoSpecCatalog = variants([
    ['R9E1', '1', '冻品', '春卷500g', '', '春卷', '500g', '单规格', '袋', '6', '在售', '已核实', ''],
    ['R9E1', '2', '冻品', '春卷1kg', '', '春卷', '1kg', '单规格', '袋', '10', '在售', '已核实', ''],
  ]);
  const client = { query: async () => ({ rows: [] }) };
  const multiCustomerDraft = (...entries) => ({
    id: 'draft-r9-p0-5',
    revision: 1,
    customers: entries.map(([id, customer, items]) => ({ id, customer, partyId: null, items })),
  });

  // 1. 漏行反向 1（有库 + 无库）：「甲店春卷500g 1袋；乙店春卷1kg 2袋，每袋60元」仅返回甲店 500g 且填 60 -> 清空非法报价
  for (const [label, catalogArg, expectedPrice, expectedSource, expectedCents] of [
    ['with-catalog', twoSpecCatalog, '6.00', 'catalog', 600],
    ['no-catalog', [], null, null, 0],
  ]) {
    const d = draftWith(item('春卷', { id: `r9-p0-5-leak1-${label}`, specification: '500g', unit: '袋', quantity: '1', price: '60' }));
    const res = await applyCatalogToDraft(client, 'account', d, draftWith(), catalogArg, '甲店春卷500g 1袋；乙店春卷1kg 2袋，每袋60元');
    const [row] = state(d);
    assert.deepEqual([row.price, row.priceSource], [expectedPrice, expectedSource], label);
    assert.ok(res.decisions?.some(dec => dec.ruleId === 'catalog.ungrounded_text_price_cleared'), label);
    assert.equal(previewTrip(d, true).totalCents, expectedCents, label);
  }

  // 2. 漏行反向 2（有库）：同规格跨店、同店跨规格与句号边界仅返回甲店 500g 且填 60 -> 全部清空回落 ¥6.00，预览 600 分
  for (const [label, source] of [
    ['cross-store-same-spec', '甲店春卷500g 1袋；乙店春卷500g 2袋，每袋60元'],
    ['same-store-diff-spec', '甲店春卷500g 1袋；春卷1kg 2袋，每袋60元'],
    ['period-cross-store', '甲店春卷500g 1袋。乙店春卷1kg 2袋，每袋60元'],
  ]) {
    const d = draftWith(item('春卷', { id: `r9-p0-5-leak2-${label}`, specification: '500g', unit: '袋', quantity: '1', price: '60' }));
    const res = await applyCatalogToDraft(client, 'account', d, draftWith(), twoSpecCatalog, source);
    const [row] = state(d);
    assert.deepEqual([row.unit, row.price, row.priceSource, row.catalogStatus], ['袋', '6.00', 'catalog', 'active'], label);
    assert.ok(res.decisions?.some(dec => dec.ruleId === 'catalog.ungrounded_text_price_cleared'), label);
    assert.equal(previewTrip(d, true).totalCents, 600, label);
  }

  // 3. 正向对照：两行完整返回 -> 甲店 500g 走库内 ¥6.00、乙店 1kg 保留 spoken ¥60，预览 12600 分
  const fullDraft = multiCustomerDraft(
    ['c-jia', '甲店', [item('春卷', { id: 'r9-p0-5-full-jia', specification: '500g', unit: '袋', quantity: '1', price: null })]],
    ['c-yi', '乙店', [item('春卷', { id: 'r9-p0-5-full-yi', specification: '1kg', unit: '袋', quantity: '2', price: '60' })]],
  );
  const fullRes = await applyCatalogToDraft(
    client, 'account', fullDraft, multiCustomerDraft(), twoSpecCatalog, '甲店春卷500g 1袋；乙店春卷1kg 2袋，每袋60元',
  );
  const [fJia, fYi] = state(fullDraft);
  assert.deepEqual([fJia.price, fJia.priceSource], ['6.00', 'catalog']);
  assert.deepEqual([fYi.price, fYi.priceSource], ['60', 'spoken']);
  assert.equal(Boolean(fullRes.decisions?.some(dec => dec.ruleId === 'catalog.ungrounded_text_price_cleared')), false);
  assert.equal(previewTrip(fullDraft, true).totalCents, 12600);
});

test('7.4-fix R10-P0-1 keeps earlier spring roll quote when followed by 还想要水饺2袋 and clears leaked dumpling quote', async () => {
  const twoProdCatalog = variants([
    ['R10A1', '1', '冻品', '春卷500g', '', '春卷', '500g', '单规格', '袋', '6', '在售', '已核实', ''],
    ['R10A2', '1', '冻品', '水饺', '', '水饺', '', '单规格', '袋', '20', '在售', '已核实', ''],
  ]);
  const client = { query: async () => ({ rows: [] }) };
  const source = '甲店春卷500g 1袋，每袋60元还想要水饺2袋';

  // 1. 模型两行都填 price: '60' -> 春卷保留 spoken ¥60、水饺清空非法报价回落 ¥20.00，预览 10000 分
  const bothQuoted = draftWith(
    item('春卷', { id: 'r10-p0-1-both-roll', specification: '500g', unit: '袋', quantity: '1', price: '60' }),
    item('水饺', { id: 'r10-p0-1-both-dumpling', specification: '', unit: '袋', quantity: '2', price: '60' }),
  );
  const bothRes = await applyCatalogToDraft(client, 'account', bothQuoted, draftWith(), twoProdCatalog, source);
  const [bRoll, bDumpling] = state(bothQuoted);
  assert.deepEqual([bRoll.unit, bRoll.price, bRoll.priceSource, bRoll.catalogStatus], ['袋', '60', 'spoken', 'active']);
  assert.deepEqual([bDumpling.unit, bDumpling.price, bDumpling.priceSource, bDumpling.catalogStatus], ['袋', '20.00', 'catalog', 'active']);
  assert.ok(bothRes.decisions?.some(dec => dec.ruleId === 'catalog.ungrounded_text_price_cleared'));
  assert.equal(previewTrip(bothQuoted, true).totalCents, 10000);

  // 2. 模型只给春卷填 price: '60' -> 春卷保留 spoken ¥60、水饺走库内 ¥20.00，预览 10000 分
  const onlyRoll = draftWith(
    item('春卷', { id: 'r10-p0-1-only-roll', specification: '500g', unit: '袋', quantity: '1', price: '60' }),
    item('水饺', { id: 'r10-p0-1-only-dumpling', specification: '', unit: '袋', quantity: '2', price: null }),
  );
  const onlyRes = await applyCatalogToDraft(client, 'account', onlyRoll, draftWith(), twoProdCatalog, source);
  const [okRoll, okDumpling] = state(onlyRoll);
  assert.deepEqual([okRoll.unit, okRoll.price, okRoll.priceSource, okRoll.catalogStatus], ['袋', '60', 'spoken', 'active']);
  assert.deepEqual([okDumpling.unit, okDumpling.price, okDumpling.priceSource, okDumpling.catalogStatus], ['袋', '20.00', 'catalog', 'active']);
  assert.equal(Boolean(onlyRes.decisions?.some(dec => dec.ruleId === 'catalog.ungrounded_text_price_cleared')), false);
  assert.equal(previewTrip(onlyRoll, true).totalCents, 10000);
});

test('7.4-fix R10-P0-2 blocks discounted combined-total quote on catalog and no-catalog paths while keeping explicit per-unit quote', async () => {
  const springRollCatalog = variants([
    ['R10B1', '1', '冻品', '春卷500g', '', '春卷', '500g', '单规格', '袋', '6', '在售', '已核实', ''],
  ]);
  const client = { query: async () => ({ rows: [] }) };

  for (const [label, catalogArg, expectedPrice, expectedSource, expectedCents] of [
    ['with-catalog', springRollCatalog, '6.00', 'catalog', 1200],
    ['no-catalog', [], null, null, 0],
  ]) {
    const negDraft = draftWith(item('春卷', { id: `r10-p0-2-neg-${label}`, specification: '500g', unit: '袋', quantity: '2', price: '60' }));
    const negRes = await applyCatalogToDraft(client, 'account', negDraft, draftWith(), catalogArg, '甲店春卷500g 2袋，两袋一共优惠后60元');
    const [negRow] = state(negDraft);
    assert.deepEqual([negRow.price, negRow.priceSource], [expectedPrice, expectedSource], label);
    assert.ok(negRes.decisions?.some(dec => dec.ruleId === 'catalog.ungrounded_text_price_cleared'), label);
    assert.equal(previewTrip(negDraft, true).totalCents, expectedCents, label);

    const posDraft = draftWith(item('春卷', { id: `r10-p0-2-pos-${label}`, specification: '500g', unit: '袋', quantity: '2', price: '30' }));
    const posRes = await applyCatalogToDraft(client, 'account', posDraft, draftWith(), catalogArg, '甲店春卷500g 2袋，两袋一共优惠后每袋30元');
    const [posRow] = state(posDraft);
    assert.deepEqual([posRow.price, posRow.priceSource], ['30', 'spoken'], label);
    assert.equal(previewTrip(posDraft, true).totalCents, 6000, label);
    assert.equal(Boolean(posRes.decisions?.some(dec => dec.ruleId === 'catalog.ungrounded_text_price_cleared')), false, label);
  }
});

test('7.4-fix R10-P0-3 blocks cross-unit 每箱只报/每套优惠后只报 quotes while preserving same-unit quote', async () => {
  const springRollCatalog = variants([
    ['R10C1', '1', '冻品', '春卷500g', '', '春卷', '500g', '单规格', '袋', '6', '在售', '已核实', ''],
  ]);
  const client = { query: async () => ({ rows: [] }) };

  // 反向拦截：库内春卷 ¥6/袋，「每箱只报60元」与「每套优惠后只报60元」模型吐 2袋 × ¥60 -> 清空非法报价回落 ¥6.00，预览 1200 分
  for (const [label, source] of [
    ['box-only-quote', '甲店春卷500g 2袋，每箱只报60元'],
    ['set-discount-only-quote', '甲店春卷500g 2袋，每套优惠后只报60元'],
  ]) {
    const negDraft = draftWith(item('春卷', { id: `r10-p0-3-neg-${label}`, specification: '500g', unit: '袋', quantity: '2', price: '60' }));
    const negRes = await applyCatalogToDraft(client, 'account', negDraft, draftWith(), springRollCatalog, source);
    const [negRow] = state(negDraft);
    assert.deepEqual([negRow.unit, negRow.price, negRow.priceSource, negRow.catalogStatus], ['袋', '6.00', 'catalog', 'active'], label);
    assert.ok(negRes.decisions?.some(dec => dec.ruleId === 'catalog.ungrounded_text_price_cleared'), label);
    assert.equal(previewTrip(negDraft, true).totalCents, 1200, label);
  }

  // 正向对照：同单位水饺「甲店水饺2箱，每箱只报60元」保留 spoken ¥60，预览 12000 分
  const posDraft = draftWith(item('水饺', { id: 'r10-p0-3-pos-dumpling', unit: '箱', quantity: '2', price: '60' }));
  const posRes = await applyCatalogToDraft(client, 'account', posDraft, draftWith(), springRollCatalog, '甲店水饺2箱，每箱只报60元');
  const [posRow] = state(posDraft);
  assert.deepEqual([posRow.unit, posRow.price, posRow.priceSource], ['箱', '60', 'spoken']);
  assert.equal(previewTrip(posDraft, true).totalCents, 12000);
  assert.equal(Boolean(posRes.decisions?.some(dec => dec.ruleId === 'catalog.ungrounded_text_price_cleared')), false);
});

test('7.4-fix R10-P0-4 blocks buffered/benefactive negated quotes on catalog and no-catalog paths while preserving positive quotes', async () => {
  const springRollCatalog = variants([
    ['R10D1', '1', '冻品', '春卷500g', '', '春卷', '500g', '单规格', '袋', '6', '在售', '已核实', ''],
  ]);
  const client = { query: async () => ({ rows: [] }) };

  for (const [label, catalogArg, expectedPrice, expectedSource, expectedCents] of [
    ['with-catalog', springRollCatalog, '6.00', 'catalog', 1200],
    ['no-catalog', [], null, null, 0],
  ]) {
    for (const [tag, source] of [
      ['to-me', '甲店春卷500g 2袋，不要给我按每袋60元'],
      ['to-shop', '甲店春卷500g 2袋，不要给甲店按每袋60元'],
    ]) {
      const negDraft = draftWith(item('春卷', { id: `r10-p0-4-neg-${label}-${tag}`, specification: '500g', unit: '袋', quantity: '2', price: '60' }));
      const negRes = await applyCatalogToDraft(client, 'account', negDraft, draftWith(), catalogArg, source);
      const [negRow] = state(negDraft);
      assert.deepEqual([negRow.price, negRow.priceSource], [expectedPrice, expectedSource], `${label}/${tag}`);
      assert.ok(negRes.decisions?.some(dec => dec.ruleId === 'catalog.ungrounded_text_price_cleared'), `${label}/${tag}`);
      assert.equal(previewTrip(negDraft, true).totalCents, expectedCents, `${label}/${tag}`);
    }

    for (const [tag, source] of [
      ['comma-not-spicy', '不要辣，甲店春卷500g 2袋每袋60元'],
      ['affirmative-give-me', '甲店春卷500g 2袋，给我按每袋60元'],
    ]) {
      const posDraft = draftWith(item('春卷', { id: `r10-p0-4-pos-${label}-${tag}`, specification: '500g', unit: '袋', quantity: '2', price: '60' }));
      const posRes = await applyCatalogToDraft(client, 'account', posDraft, draftWith(), catalogArg, source);
      const [posRow] = state(posDraft);
      assert.deepEqual([posRow.price, posRow.priceSource], ['60', 'spoken'], `${label}/${tag}`);
      assert.equal(previewTrip(posDraft, true).totalCents, 12000, `${label}/${tag}`);
      assert.equal(Boolean(posRes.decisions?.some(dec => dec.ruleId === 'catalog.ungrounded_text_price_cleared')), false, `${label}/${tag}`);
    }
  }
});

test('7.4-fix R10-P0-5 strips negated edit-target units across arbitrary benefactive shop bridges while preserving positive edits and original unit', async () => {
  const springRollCatalog = variants([
    ['R10E1', '1', '冻品', '春卷500g', '', '春卷', '500g', '单规格', '袋', '6', '在售', '已核实', ''],
  ]);
  const client = { query: async () => ({ rows: [] }) };

  for (const [mode, catalogArg, catalogEnabled, expectedPrice, expectedSource] of [
    ['with-catalog', springRollCatalog, true, '6.00', 'catalog'],
    ['no-catalog', [], false, null, null],
  ]) {
    const blockedDraft = draftWith(item('春卷', {
      id: `r10-p0-5-${mode}`,
      specification: catalogEnabled ? '500g' : '',
      unit: '袋',
      quantity: '3',
      price: null,
      priceSource: null,
      catalogStatus: 'unit_mismatch',
      priceHint: '原话未提到该计价单位，请核对单位后再配价',
    }));

    // 1. 反向拦截：插入任意店名/对象的 7 条否定改单重传 unit: '袋' -> 保持 unit_mismatch、price: null 且回执不含「确认单位：袋」
    for (const source of [
      '春卷不要给甲店改成3袋，继续按件算',
      '春卷不要给甲店改成3袋',
      '春卷别帮王记餐饮换成3袋',
      '春卷不要给乙店按袋算',
      '春卷不能给老王改为3袋',
      '春卷不给甲店改成3袋',
      '春卷不要给王记餐饮把3件改成3袋',
    ]) {
      const before = structuredClone(blockedDraft);
      const edited = prepareEdits(
        before, { operations: [{ action: 'update', target: 1, unit: '袋' }] }, [], source,
        undefined, false, undefined, catalogEnabled,
      );
      assert.ok(edited.draft, `${mode} ${source}: ${JSON.stringify(edited)}`);
      const res = await applyCatalogToDraft(client, 'account', edited.draft, before, catalogArg, source);
      const [row] = state(edited.draft);
      assert.deepEqual([row.quantity, row.unit, row.price, row.priceSource, row.catalogStatus],
        ['3', '袋', null, null, 'unit_mismatch'], `${mode} 含店名/对象的否定改单绝不得解除拦截: ${source}`);
      assert.match(row.priceHint, /原话未提到该计价单位/, `${mode}: ${source}`);
      assert.ok(res.decisions?.some(dec => dec.ruleId === 'catalog.unit_mismatch_price_cleared'), `${mode}: ${source}`);
      const allLines = [...edited.lines, ...res.lines];
      assert.equal(allLines.some(line => line.includes('确认单位：袋')), false, `${mode} ${source}: ${JSON.stringify(allLines)}`);
    }

    // 2. 正向不误伤：逗号截断、单字不修饰菜品名、无动词「不要辣3袋」与正向改单均正常解除拦截并配袋价
    for (const source of [
      '不要辣，春卷给甲店改成3袋',
      '不要忘了，给甲店改成3袋',
      '不辣春卷改成3袋',
      '春卷给甲店改成3袋',
      '春卷不要辣3袋',
    ]) {
      const before = structuredClone(blockedDraft);
      const edited = prepareEdits(
        before, { operations: [{ action: 'update', target: 1, unit: '袋' }] }, [], source,
        undefined, false, undefined, catalogEnabled,
      );
      assert.ok(edited.draft, `${mode} ${source}: ${JSON.stringify(edited)}`);
      await applyCatalogToDraft(client, 'account', edited.draft, before, catalogArg, source);
      const [row] = state(edited.draft);
      assert.equal(row.unit, '袋', `${mode} ${source}`);
      assert.equal(row.catalogStatus === 'unit_mismatch', false, `${mode} ${source}: 正向改单应解除拦截`);
      assert.equal(Boolean(row.priceHint?.includes('原话未提到该计价单位')), false, `${mode} ${source}`);
      assert.deepEqual([row.price, row.priceSource], [expectedPrice, expectedSource], `${mode} ${source}`);
    }

    // 3. 正向纠正为原受事单位 unit: '件'：收到「春卷不要给王记餐饮把3件改成3袋」时，件通过原话核验（不报 原话未提到该计价单位）
    {
      const before = structuredClone(blockedDraft);
      const source = '春卷不要给王记餐饮把3件改成3袋';
      const edited = prepareEdits(
        before, { operations: [{ action: 'update', target: 1, unit: '件' }] }, [], source,
        undefined, false, undefined, catalogEnabled,
      );
      assert.ok(edited.draft, `${mode} ${source}`);
      await applyCatalogToDraft(client, 'account', edited.draft, before, catalogArg, source);
      const [row] = state(edited.draft);
      assert.equal(row.unit, '件', mode);
      assert.equal(Boolean(row.priceHint?.includes('原话未提到该计价单位')), false, `${mode}: 原受事单位件应通过原话核验`);
    }
  }
});

test('7.4-fix R10-P0-6 blocks omitted-row cross-store quote leakage when a trailing comma clause mentions the original customer', async () => {
  const springRollCatalog = variants([
    ['R10F1', '1', '冻品', '春卷500g', '', '春卷', '500g', '单规格', '袋', '6', '在售', '已核实', ''],
  ]);
  const client = { query: async () => ({ rows: [] }) };
  const multiCustomerDraft = (...entries) => ({
    id: 'draft-r10-p0-6',
    revision: 1,
    customers: entries.map(([id, customer, items]) => ({ id, customer, partyId: null, items })),
  });
  const source = '甲店春卷500g 1袋；乙店春卷500g 2袋，每袋60元，甲店那份照旧';

  // 1. 漏行反向（有库 + 无库）：模型漏掉乙店仅返回甲店 500g 且填 price: '60' -> 清空非法报价，有库回落 ¥6.00（预览 600 分），无库留空（预览 0 分）
  for (const [label, catalogArg, expectedPrice, expectedSource, expectedCents] of [
    ['with-catalog', springRollCatalog, '6.00', 'catalog', 600],
    ['no-catalog', [], null, null, 0],
  ]) {
    const d = draftWith(item('春卷', { id: `r10-p0-6-leak-${label}`, specification: '500g', unit: '袋', quantity: '1', price: '60' }));
    const res = await applyCatalogToDraft(client, 'account', d, draftWith(), catalogArg, source);
    const [row] = state(d);
    assert.deepEqual([row.price, row.priceSource], [expectedPrice, expectedSource], label);
    assert.ok(res.decisions?.some(dec => dec.ruleId === 'catalog.ungrounded_text_price_cleared'), label);
    assert.equal(previewTrip(d, true).totalCents, expectedCents, label);
  }

  // 2. 正向对照：两行完整返回时甲店走库内 ¥6.00、乙店保留 spoken ¥60（预览 12600 分）
  const fullDraft = multiCustomerDraft(
    ['c-jia', '甲店', [item('春卷', { id: 'r10-p0-6-full-jia', specification: '500g', unit: '袋', quantity: '1', price: null })]],
    ['c-yi', '乙店', [item('春卷', { id: 'r10-p0-6-full-yi', specification: '500g', unit: '袋', quantity: '2', price: '60' })]],
  );
  const fullRes = await applyCatalogToDraft(client, 'account', fullDraft, multiCustomerDraft(), springRollCatalog, source);
  const [fJia, fYi] = state(fullDraft);
  assert.deepEqual([fJia.price, fJia.priceSource], ['6.00', 'catalog']);
  assert.deepEqual([fYi.price, fYi.priceSource], ['60', 'spoken']);
  assert.equal(Boolean(fullRes.decisions?.some(dec => dec.ruleId === 'catalog.ungrounded_text_price_cleared')), false);
  assert.equal(previewTrip(fullDraft, true).totalCents, 12600);
});

test('G7-B emits referencePrices on unit_mismatch, strips them on ungrounded-unit block, and clears them on manual pricing', async t => {
  const catalog = variants([
    ['GB1', '1', '冻品', '海欣鱼丸500g', '海欣', '鱼丸', '500g', '单规格', '袋', '6.5', '在售', '已核实', ''],
    ['GB1', '2', '冻品', '海欣鱼丸500g', '海欣', '鱼丸', '500g', '单规格', '盒', '12', '在售', '已核实', ''],
  ]);
  const client = { query: async () => ({ rows: [] }) };

  // 1. 跨层单位不符下发结构化 referencePrices 且保留原 priceHint
  const mismatchDraft = draftWith(item('鱼丸', { unit: '箱', quantity: '1' }));
  await applyCatalogToDraft(client, 'account', mismatchDraft, draftWith(), catalog, '甲店鱼丸 1 箱');
  const [mismatchRow] = state(mismatchDraft);
  assert.equal(mismatchRow.catalogStatus, 'unit_mismatch');
  assert.equal(mismatchRow.priceHint, '原报整件「箱」 · 库内仅记 袋 ¥6.50 / 盒 ¥12.00');
  assert.deepEqual(mismatchRow.referencePrices, [
    { price: '6.5', unit: '袋' },
    { price: '12', unit: '盒' },
  ]);

  // 2. 原话未报计价单位拦截（UNGROUNDED_UNIT_HINT）绝不泄漏库内 referencePrices
  const ungroundedDraft = draftWith(item('鱼丸', { unit: '箱', quantity: '1' }));
  await applyCatalogToDraft(client, 'account', ungroundedDraft, draftWith(), catalog, '甲店鱼丸 1');
  const [ungroundedRow] = state(ungroundedDraft);
  assert.equal(ungroundedRow.catalogStatus, 'unit_mismatch');
  assert.match(ungroundedRow.priceHint, /原话未提到该计价单位/);
  assert.equal(ungroundedRow.referencePrices, undefined);

  // 3. 隔离 PG 端到端：草稿带 referencePrices 落库、回传保存、手动改价后清除 referencePrices
  const db = await isolatedDatabase(t);
  const api = await start(db);
  try {
    const token = await login(api, 'a');
    await new CatalogStore(db.owner).importCsv('dev:a', csv([
      ['GB1', '1', '冻品', '海欣鱼丸500g', '海欣', '鱼丸', '500g', '单规格', '袋', '6.5', '在售', '已核实', ''],
      ['GB1', '2', '冻品', '海欣鱼丸500g', '海欣', '鱼丸', '500g', '单规格', '盒', '12', '在售', '已核实', ''],
    ]));
    const initial = await read(api, token);
    const lineId = randomUUID();
    const customerId = randomUUID();
    const seeded = await saveCustomers(api, token, initial, [{
      id: customerId, customer: '甲店', partyId: null,
      items: [item('鱼丸', { id: lineId, unit: '箱', quantity: '1', price: null })],
    }]);
    // 改单位触发服务端重查，拿到带 referencePrices 的草稿行
    const repriced = await saveCustomers(api, token, seeded, [{
      ...seeded.customers[0],
      items: [{ ...seeded.customers[0].items[0], unit: '件' }],
    }]);
    const draftLine = repriced.customers[0].items[0];
    assert.equal(draftLine.catalogStatus, 'unit_mismatch');
    assert.deepEqual(draftLine.referencePrices, [
      { price: '6.5', unit: '袋' },
      { price: '12', unit: '盒' },
    ]);

    // 客户端原样回传带 referencePrices 的草稿只改数量 -> 服务端校验通过且保留 referencePrices
    const qtyEdited = await saveCustomers(api, token, repriced, [{
      ...repriced.customers[0],
      items: [{ ...draftLine, quantity: '2' }],
    }]);
    assert.deepEqual(qtyEdited.customers[0].items[0].referencePrices, [
      { price: '6.5', unit: '袋' },
      { price: '12', unit: '盒' },
    ]);

    // 手动改价后清空 referencePrices
    const priced = await post(api, token, '/v1/agent/customer-price', {
      requestId: randomUUID(), draftId: qtyEdited.id, revision: qtyEdited.revision,
      draftCustomerId: customerId, lineId, unitPriceCents: 6500, rememberRegular: false,
    });
    assert.equal(priced.status, 200);
    assert.equal(priced.data.item.price, '65.00');
    assert.equal(priced.data.item.referencePrices, undefined);
  } finally {
    await api.stop();
  }
});
