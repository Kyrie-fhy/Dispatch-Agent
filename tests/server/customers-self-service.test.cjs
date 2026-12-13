const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { test } = require('node:test');
const { exportCatalogCsv } = require('../../code/server-dist/server/catalog-core/catalog');
const { CatalogStore } = require('../../code/server-dist/server/catalog');
const { isolatedDatabase, start, login, read, saveCustomers } = require('./harness-cases.test.cjs');

const customersPath = '/v1/customers';
const searchPath = '/v1/catalog/search';
const command = fields => ({ requestId: randomUUID(), ...fields });
const item = (product, price, fields) => ({
  id: randomUUID(), product, brand: '', specification: '', unit: '袋', quantity: '2', price, ...fields,
});
const catalogRow = (productCode, brand, specification, fields) => ({
  productCode, variantCode: '1', category: '冻品', product: '开花肠', brand, specification,
  packaging: specification, flavorOrGrade: null, unit: '袋', priceCents: 2200, status: 'active', aliases: [], ...fields,
});

function expect(response, status, error) {
  assert.equal(response.status, status, JSON.stringify(response.data));
  if (error) assert.equal(response.data.error, error);
  return response.data;
}

async function issueTrip(api, token, customer, items, receivedEdits) {
  const sheetId = randomUUID();
  const draft = await saveCustomers(api, token, await read(api, token), [{
    id: sheetId, customer: customer.name, partyId: customer.id, items,
  }]);
  const post = (path, fields) => api.request(path, { token, method: 'POST', body: command(fields) });
  const { preview } = expect(await post('/v1/trips/preview', { draftId: draft.id, revision: draft.revision }), 200);
  expect(await post('/v1/trips/confirm', { previewId: preview.previewId }), 200);
  if (receivedEdits) {
    const { sheet } = expect(await post(`/v1/trips/${draft.id}/sheets/${sheetId}/delivery/apply`, {
      version: 1, statusRevision: 0, complete: true, edits: receivedEdits,
    }), 200);
    assert.equal(sheet.deliveryCompleted, true);
  }
  expect(await post('/v1/trips/next-draft', { draftId: draft.id }), 200);
  return draft.id;
}

test('customer self-service through authenticated API and isolated PostgreSQL', { timeout: 120_000 }, async t => {
  const db = await isolatedDatabase(t);
  // The catalog integration file uses DISPATCH_API_PORT when the suites run in parallel.
  const api = await start(db);
  try {
    const a = await login(api, 'a');
    const b = await login(api, 'b');
    const { rows: [account] } = await db.owner.query(`
      SELECT id FROM dispatch.accounts WHERE identity_provider = 'development' AND identity_subject = 'a'
    `);
    const get = (path, token = a) => api.request(path, { token });
    const post = (path, body, token = a) => api.request(path, { token, method: 'POST', body });
    const remove = (path, options = {}) => api.request(path, { token: a, method: 'DELETE', ...options });
    const search = async (query, token = a) => expect(await get(`${searchPath}?q=${encodeURIComponent(query)}`, token), 200).variants;
    let customer;
    let otherCustomer;
    let customerPath;
    let pricesPath;
    let chosen;
    let catalogPrice;
    let externalPrice;

    await t.test('create replays concurrently, rejects duplicates and validates names and initial aliases', async () => {
      expect(await api.request(customersPath), 401, 'session_required');
      expect(await api.request(searchPath), 401, 'session_required');
      for (const name of ['　 ', '长'.repeat(201), '\ud800', '甲\u0000店']) {
        expect(await post(customersPath, command({ name })), 400, 'invalid_customer_name');
      }
      for (const aliases of ['微信群', [''], ['长'.repeat(201)], ['\ud800'], Array(21).fill('微信群')]) {
        expect(await post(customersPath, command({ name: '校验店', aliases })), 400, 'invalid_customer_alias');
      }

      const create = command({ name: 'Z 商行', aliases: ['北门配送微信群', 'Ｚ　商行'] });
      const responses = await Promise.all([post(customersPath, create), post(customersPath, create)]);
      const first = expect(responses[0], 201);
      assert.deepEqual(expect(responses[1], 201), first);
      customer = first.customer;
      assert.equal(customer.name, 'Z 商行');
      assert.deepEqual(first.aliases, [{ customerId: customer.id, alias: '北门配送微信群', normalizedAlias: '北门配送微信群' }]);
      expect(await post(customersPath, { ...create, aliases: ['南门配送微信群'] }), 409, 'request_conflict');
      expect(await post(customersPath, command({ name: ' ｚ　商行 ' })), 409, 'customer_already_exists');
      otherCustomer = expect(await post(customersPath, command({ name: 'A 店' })), 201).customer;
      assert.deepEqual(expect(await get(customersPath), 200).customers, [
        { ...otherCustomer, aliasCount: 0, regularPriceCount: 0, lastDeliveredAt: null },
        { ...customer, aliasCount: 1, regularPriceCount: 0, lastDeliveredAt: null },
      ]);
      assert.deepEqual(expect(await get(customersPath, b), 200), { customers: [] });
      customerPath = `${customersPath}/${customer.id}`;
      pricesPath = `${customerPath}/prices`;
    });

    await t.test('alias binding rejects alias and canonical conflicts and rolls back create', async () => {
      const aliasInput = command({ alias: '北门店' });
      const bound = expect(await post(`${customerPath}/aliases`, aliasInput), 200);
      assert.deepEqual(bound, { alias: { customerId: customer.id, alias: '北门店', normalizedAlias: '北门店' } });
      assert.deepEqual(expect(await post(`${customerPath}/aliases`, aliasInput), 200), bound);
      expect(await post(`${customerPath}/aliases`, { ...aliasInput, alias: '新北门店' }), 409, 'request_conflict');
      expect(await post(`${customersPath}/${otherCustomer.id}/aliases`, command({ alias: '北门店' })), 409, 'customer_alias_conflict');
      expect(await post(`${customerPath}/aliases`, command({ alias: 'ａ　店' })), 409, 'customer_name_conflict');

      const create = command({ name: '回滚店', aliases: ['待回滚叫法', '北门店'] });
      expect(await post(customersPath, create), 409, 'customer_alias_conflict');
      assert.equal(expect(await get(customersPath), 200).customers.length, 2);
      const { aliases } = expect(await post(customersPath, { ...create, name: '乙方店', aliases: ['待回滚叫法'] }, b), 201);
      assert.equal(aliases[0].alias, '待回滚叫法');
      const { rows } = await db.owner.query(`
        SELECT 1 FROM dispatch.customer_aliases WHERE account_id = $1 AND normalized_alias = '待回滚叫法'
      `, [account.id]);
      assert.deepEqual(rows, []);
    });

    const catalog = new CatalogStore(db.owner);
    const rows = [
      catalogRow('P0', '星原', '3kg', { unit: null }),
      catalogRow('P1', '北禾', '1kg', { aliases: ['花肠仔'], brandAliases: ['北禾食品'] }),
      catalogRow('P2', '南原', '2kg', { priceCents: 2900 }),
      catalogRow('P3', '旧牌', '4kg', { status: 'discontinued', priceCents: 1700 }),
    ];

    await t.test('catalog search normalizes terms, ranks saleable units and isolates accounts', async () => {
      await catalog.importCsv('dev:a', exportCatalogCsv(rows));
      await catalog.importCsv('dev:b', exportCatalogCsv([catalogRow('B1', '乙牌', '500g', { product: '乙账号货品' })]));
      const variants = await search('开 花 肠');
      assert.deepEqual(variants.map(row => row.brand), ['北禾', '南原', '星原', '旧牌']);
      [chosen] = variants;
      assert.deepEqual(chosen, { productId: chosen.productId, variantId: chosen.variantId,
        product: '开花肠', brand: '北禾', specification: '1kg', unit: '袋', priceCents: 2200, status: 'active' });
      for (const term of ['花肠仔', '北禾食品', '北 禾', '１ＫＧ']) assert.deepEqual(await search(term), [chosen]);
      assert.deepEqual((await search('　')).map(row => row.brand), ['北禾', '南原']);
      assert.deepEqual(await search('开花肠', b), []);
      assert.deepEqual(await search('乙账号货品'), []);
      assert.equal((await search('乙账号货品', b)).length, 1);
    });

    await t.test('both price modes upsert integer cents and only account-owned catalog variants', async () => {
      const bound = command({ catalogVariantId: chosen.variantId, unitPriceCents: 1799 });
      const initialCatalog = expect(await post(pricesPath, bound), 200).price;
      assert.deepEqual(initialCatalog, { id: initialCatalog.id, customerId: customer.id, catalogVariantId: chosen.variantId,
        product: '开花肠', brand: '北禾', specification: '1kg', unit: '袋', priceCents: 1799, updatedAt: initialCatalog.updatedAt });
      catalogPrice = expect(await post(pricesPath, command({ catalogVariantId: chosen.variantId, unitPriceCents: 1801 })), 200).price;
      assert.equal(catalogPrice.id, initialCatalog.id);
      assert.equal(catalogPrice.priceCents, 1801);
      assert.deepEqual(expect(await post(pricesPath, bound), 200).price, initialCatalog);
      expect(await post(pricesPath, { ...bound, unitPriceCents: 1802 }), 409, 'request_conflict');

      const external = { product: '临时鸡块', brand: 'Ｘ 牌', specification: '５００ 克', unit: '袋' };
      const initialExternal = expect(await post(pricesPath, command({ ...external, unitPriceCents: 1234 })), 200).price;
      externalPrice = expect(await post(pricesPath, command({ product: '临时鸡块', brand: 'x牌', specification: '500g', unit: '袋',
        unitPriceCents: Number.MAX_SAFE_INTEGER })), 200).price;
      assert.equal(externalPrice.id, initialExternal.id);
      assert.equal(externalPrice.catalogVariantId, null);
      assert.equal(externalPrice.priceCents, Number.MAX_SAFE_INTEGER);
      for (const unitPriceCents of [0, -1, '1801', 18.01, Number.MAX_SAFE_INTEGER + 1]) {
        expect(await post(pricesPath, command({ ...external, unitPriceCents })), 400, 'invalid_customer_price');
      }
      for (const invalid of [{ product: '　' }, { unit: '' }, { brand: 42 }, { specification: '长'.repeat(201) }]) {
        expect(await post(pricesPath, command({ ...external, ...invalid, unitPriceCents: 1234 })), 400, 'invalid_customer_price');
      }
      const [missingUnit] = await search('星原');
      expect(await post(pricesPath, command({ catalogVariantId: missingUnit.variantId, unitPriceCents: 1200 })),
        400, 'missing_unit_for_customer_price');
      const [foreign] = await search('乙账号货品', b);
      expect(await post(pricesPath, command({ catalogVariantId: foreign.variantId, unitPriceCents: 1200 })),
        404, 'catalog_variant_not_found');
    });

    await t.test('list and detail reflect only completed trips and the latest receipt per item', async () => {
      const sold = item('现捞鱼丸', '12.00', { brand: '小李', specification: '500g' });
      await issueTrip(api, a, otherCustomer, [sold], []);
      await issueTrip(api, a, customer, [sold, item('自制烧卖', '14.00')], []);
      const zero = item('退回货品', '9.00');
      const latestTrip = await issueTrip(api, a, customer, [{ ...sold, price: '13.21' }, zero], [
        { lineId: zero.id, receivedQuantity: 0, price: zero.price },
      ]);
      await issueTrip(api, a, customer, [{ ...sold, price: '99.00' }, item('只出单未送达', '5.00')]);
      const { rows: [issued] } = await db.owner.query(`
        SELECT saved_at FROM dispatch.trip_versions WHERE account_id = $1 AND trip_id = $2 AND version = 1
      `, [account.id, latestTrip]);
      const listed = expect(await get(customersPath), 200).customers;
      assert.deepEqual(listed[0], { ...customer, aliasCount: 2, regularPriceCount: 2, lastDeliveredAt: issued.saved_at.toISOString() });
      assert.equal(listed[1].id, otherCustomer.id);
      assert.ok(listed[0].lastDeliveredAt >= listed[1].lastDeliveredAt);

      const detail = expect(await get(customerPath), 200);
      assert.deepEqual(detail.customer, customer);
      assert.deepEqual(detail.aliases.map(alias => alias.alias).sort(), ['北门店', '北门配送微信群'].sort());
      const byId = new Map(detail.regularPrices.map(price => [price.id, price]));
      assert.deepEqual(byId.get(catalogPrice.id), { id: catalogPrice.id, catalogVariantId: chosen.variantId,
        product: '开花肠', brand: '北禾', specification: '1kg', unit: '袋', priceCents: 1801, updatedAt: catalogPrice.updatedAt,
        catalogPriceCents: 2200, catalogStatus: 'active' });
      assert.deepEqual(byId.get(externalPrice.id), { id: externalPrice.id, catalogVariantId: null,
        product: '临时鸡块', brand: 'x牌', specification: '500g', unit: '袋', priceCents: Number.MAX_SAFE_INTEGER,
        updatedAt: externalPrice.updatedAt, catalogPriceCents: null, catalogStatus: null });
      assert.equal(detail.recentHistory.length, 2);
      assert.deepEqual(detail.recentHistory[0], { productName: sold.product, brand: sold.brand, spec: sold.specification,
        unit: sold.unit, unitPriceCents: 1321, issuedAt: detail.recentHistory[0].issuedAt, catalogVariantId: null });
      assert.equal(new Date(detail.recentHistory[0].issuedAt).toISOString(), listed[0].lastDeliveredAt);
      assert.equal(detail.recentHistory[1].productName, '自制烧卖');
    });

    await t.test('choosing a known customer resolves an ambiguous item and reports its price update', async () => {
      const line = item('开花肠', null);
      const draftCustomerId = randomUUID();
      const draft = await saveCustomers(api, a, await read(api, a), [{ id: draftCustomerId, customer: '刚报的店', items: [line] }]);
      assert.equal(draft.customers[0].items[0].price, null);
      const memory = expect(await get(`/v1/agent/memory?draftId=${draft.id}`), 200);
      assert.equal(memory.catalogChoices.find(choice => choice.lineId === line.id)?.status, 'ambiguous');
      const result = expect(await post('/v1/agent/customer-choice', command({ draftId: draft.id, revision: draft.revision,
        draftCustomerId, choice: 'existing', customerId: customer.id })), 200);
      assert.equal(result.priceUpdates.length, 1);
      const [{ text, ...update }] = result.priceUpdates;
      assert.deepEqual(update, {
        draftCustomerId, lineId: line.id, product: '开花肠', beforePrice: null, beforeSource: null,
        price: '18.01', priceSource: 'customer_price',
      });
      assert.match(text, /熟客价 ¥18\.01/);
      const saved = await read(api, a);
      assert.equal(saved.customers[0].partyId, customer.id);
      const [priced] = saved.customers[0].items;
      assert.equal(priced.catalogVariantId, chosen.variantId);
      assert.equal(priced.price, '18.01');
      assert.match(priced.priceHint, /按熟客常买款匹配/);
    });

    await t.test('archived catalog prices remain visible, deletion replays, and foreign customers return 404', async () => {
      await catalog.importCsv('dev:a', exportCatalogCsv(rows.filter(row => row.productCode !== 'P1')));
      assert.deepEqual(await search('花肠仔'), []);
      const archived = expect(await get(customerPath), 200).regularPrices.find(price => price.id === catalogPrice.id);
      assert.deepEqual(archived, { id: catalogPrice.id, catalogVariantId: chosen.variantId,
        product: '开花肠', brand: '北禾', specification: '1kg', unit: '袋', priceCents: 1801, updatedAt: catalogPrice.updatedAt,
        catalogPriceCents: null, catalogStatus: null });
      const pricePath = `${pricesPath}/${catalogPrice.id}`;
      expect(await get(customerPath, b), 404, 'customer_not_found');
      expect(await post(`${customerPath}/aliases`, command({ alias: '越界别名' }), b), 404, 'customer_not_found');
      expect(await post(pricesPath, command({ product: '越界货品', unit: '袋', unitPriceCents: 100 }), b), 404, 'customer_not_found');
      expect(await remove(pricePath, { token: b, body: command() }), 404, 'customer_not_found');
      assert.deepEqual(expect(await remove(`${customersPath}/${otherCustomer.id}/prices/${catalogPrice.id}`, { body: command() }), 200),
        { removed: false, id: catalogPrice.id });
      expect(await remove(`${pricePath}?requestId=%20`), 400, 'invalid_request');
      const requestId = randomUUID();
      const removed = expect(await remove(`${pricePath}?requestId=${requestId}`, { headers: { 'x-request-id': 'ignored' } }), 200);
      assert.deepEqual(removed, { removed: true, id: catalogPrice.id });
      assert.deepEqual(expect(await remove(pricePath, { headers: { 'x-request-id': requestId } }), 200), removed);
      const externalPath = `${pricesPath}/${externalPrice.id}`;
      expect(await remove(externalPath, { body: { requestId } }), 409, 'request_conflict');
      assert.deepEqual(expect(await remove(externalPath, { body: command() }), 200), { removed: true, id: externalPrice.id });
      assert.deepEqual(expect(await remove(pricePath, { body: command() }), 200), { removed: false, id: catalogPrice.id });
      assert.deepEqual(expect(await get(customerPath), 200).regularPrices, []);
    });

    await t.test('every self-service route rejects a disabled account with a retained Bearer session', async () => {
      // Preserve the session row to exercise the disabled-account guard for an authenticated token.
      await db.owner.query('UPDATE dispatch.accounts SET disabled_at = clock_timestamp() WHERE id = $1', [account.id]);
      const calls = [
        get(searchPath), get(customersPath), post(customersPath, command({ name: '停用店' })), get(customerPath),
        post(`${customerPath}/aliases`, command({ alias: '停用叫法' })),
        post(pricesPath, command({ product: '冻品', unit: '袋', unitPriceCents: 100 })),
        remove(`${pricesPath}/${randomUUID()}`, { body: command() }),
      ];
      for (const response of await Promise.all(calls)) expect(response, 403, 'account_disabled');
      assert.deepEqual((await search('乙账号货品', b)).map(row => row.product), ['乙账号货品']);
    });
  } finally {
    await api.stop();
  }
});

test('remembering an old price rejects a changed snapshot even when the catalog variant ID is reused',
  { timeout: 60_000 }, async t => {
    const db = await isolatedDatabase(t);
    const api = await start(db);
    try {
      const token = await login(api, 'a');
      const post = (path, fields) => api.request(path, { method: 'POST', token, body: command(fields) });
      const { customer } = expect(await post(customersPath, { name: '熟客店' }), 201);
      const path = `${customersPath}/${customer.id}`;
      const catalog = new CatalogStore(db.owner);
      const old = catalogRow('092', '', '2.5kg', { product: '夹心鱼饼', priceCents: 3800 });
      const latest = { ...old, packaging: '5kg', specification: '5kg', unit: '箱', priceCents: 15000 };
      const variant = async () => expect(await api.request(searchPath, { token }), 200).variants[0];

      await catalog.importCsv('dev:a', exportCatalogCsv([old]));
      const { variantId } = await variant();
      const save = fields => post(`${path}/prices`, { catalogVariantId: variantId, unitPriceCents: 3800, ...fields });
      const oldSnapshot = { expectedProduct: old.product, expectedBrand: '', expectedSpecification: '2.5kg', expectedUnit: '袋' };
      const previous = expect(await save(oldSnapshot), 200).price;
      await catalog.importCsv('dev:a', exportCatalogCsv([latest]));
      const changed = await variant();
      assert.deepEqual([changed.variantId, changed.specification, changed.unit, changed.priceCents],
        [variantId, '5kg', '箱', 15000]);
      const readPrices = async () => expect(await api.request(path, { token }), 200).regularPrices;
      for (const snapshot of [
        oldSnapshot,
        { product: old.product, brand: '', specification: '2.5kg', unit: '袋' },
        { expectedUnit: '袋' }, { expectedSpecification: '2.5kg' },
        { expectedBrand: '旧牌' }, { expectedProduct: '旧货' },
        { expectedUnit: '箱', unit: '袋' },
      ]) {
        expect(await save({ ...snapshot, unitPriceCents: 3900 }), 409, 'catalog_variant_changed');
      }
      const [unchanged] = await readPrices();
      assert.deepEqual([unchanged.id, unchanged.priceCents, unchanged.specification, unchanged.unit, unchanged.catalogPriceCents],
        [previous.id, 3800, '2.5kg', '袋', null]);
      const current = expect(await save({ expectedProduct: latest.product, expectedBrand: '',
        expectedSpecification: '５ 公斤', expectedUnit: '箱', unitPriceCents: 14900 }), 200).price;
      assert.equal(current.id, previous.id);
      const [updated] = await readPrices();
      assert.deepEqual([updated.priceCents, updated.specification, updated.unit, updated.catalogPriceCents],
        [14900, '5kg', '箱', 15000]);
    } finally {
      await api.stop();
    }
  });

test('7.4-3 end-to-end two-round retest automatically recognizes Hongwei(3) and inherits regular prices across catalog and unit_mismatch lines',
  { timeout: 60_000 }, async t => {
    const db = await isolatedDatabase(t);
    const api = await start(db);
    try {
      const token = await login(api, 'a');
      const post = (path, fields) => api.request(path, { method: 'POST', token, body: command(fields) });
      const catalog = new CatalogStore(db.owner);
      await catalog.importCsv('dev:a', exportCatalogCsv([
        catalogRow('C1', '安井', '500g', { product: '鱼丸', unit: '箱', priceCents: 19000 }),
        catalogRow('C2', '安井', '2.5kg', { product: '鱼豆腐', unit: '袋', priceCents: 3500 }),
      ]));

      // Round 1: 新建熟客「宏伟」，先落库内挂牌原价(¥190)与跨层 unit_mismatch(鱼豆腐 2 件)，再改价并记住两项熟客价
      const { customer: hongwei } = expect(await post(customersPath, { name: '宏伟' }), 201);
      const draft1 = await read(api, token);
      const [v1] = expect(await api.request(`${searchPath}?q=${encodeURIComponent('鱼丸')}`, { token }), 200).variants;
      const saved1 = expect(await api.request(`/v1/drafts/${draft1.id}`, {
        method: 'PUT', token,
        body: command({
          revision: draft1.revision,
          repriceLineIds: ['r1-ball', 'r1-tofu'],
          customers: [{
            id: 'round1-hw',
            customer: '宏伟',
            partyId: hongwei.id,
            items: [
              item('鱼丸', null, { id: 'r1-ball', brand: '安井', specification: '500g', unit: '箱' }),
              item('鱼豆腐', null, { id: 'r1-tofu', brand: '', specification: '', unit: '件' }),
            ],
          }],
        }),
      }), 200).draft;
      assert.equal(saved1.customers[0].items[0].catalogVariantId, v1.variantId);
      assert.equal(saved1.customers[0].items[0].price, '190.00');
      assert.equal(saved1.customers[0].items[0].priceSource, 'catalog');
      assert.equal(saved1.customers[0].items[1].catalogStatus, 'unit_mismatch');
      assert.equal(saved1.customers[0].items[1].price, null);

      const p1 = expect(await post('/v1/agent/customer-price', {
        draftId: saved1.id, revision: saved1.revision, draftCustomerId: 'round1-hw', lineId: 'r1-ball',
        unitPriceCents: 17500, rememberRegular: true,
      }), 200);
      const p2 = expect(await post('/v1/agent/customer-price', {
        draftId: saved1.id, revision: p1.revision, draftCustomerId: 'round1-hw', lineId: 'r1-tofu',
        unitPriceCents: 16800, rememberRegular: true,
      }), 200);
      assert.equal(p2.item.price, '168.00');
      assert.equal(p2.item.priceSource, 'customer_price');

      // 清除本趟（模拟真机「清除本趟」后重传）
      const cleared = expect(await post(`/v1/drafts/${saved1.id}/clear`, { revision: p2.revision }), 200);
      assert.notEqual(cleared.draft.id, saved1.id);

      // Round 2: 未命名订单先落库内原价(¥190) / unit_mismatch(null)，随后补店名为微信群名「宏伟（3）」-> 自动认出「宏伟」并全链路带出熟客价
      const draft2 = expect(await api.request(`/v1/drafts/${cleared.draft.id}`, {
        method: 'PUT', token,
        body: command({
          revision: cleared.draft.revision,
          repriceLineIds: ['r2-ball', 'r2-tofu'],
          customers: [{
            id: 'round2-hw',
            customer: '',
            items: [
              item('鱼丸', null, { id: 'r2-ball', brand: '安井', specification: '500g', unit: '箱' }),
              item('鱼豆腐', null, { id: 'r2-tofu', brand: '', specification: '', unit: '件' }),
            ],
          }],
        }),
      }), 200).draft;
      assert.equal(draft2.customers[0].items[0].price, '190.00');
      assert.equal(draft2.customers[0].items[0].priceSource, 'catalog');
      assert.equal(draft2.customers[0].items[1].catalogStatus, 'unit_mismatch');
      assert.equal(draft2.customers[0].items[1].price, null);

      const renamed = expect(await api.request(`/v1/drafts/${draft2.id}`, {
        method: 'PUT', token,
        body: command({
          revision: draft2.revision,
          customers: [{
            ...draft2.customers[0],
            customer: '宏伟（3）',
          }],
        }),
      }), 200).draft;
      const hw2 = renamed.customers[0];
      assert.equal(hw2.partyId, hongwei.id, '微信群人数后缀「宏伟（3）」必须零点击自动认出「宏伟」');
      assert.equal(hw2.customer, '宏伟');
      const ball2 = hw2.items.find(row => row.id === 'r2-ball');
      const tofu2 = hw2.items.find(row => row.id === 'r2-tofu');
      assert.equal(ball2.price, '175.00');
      assert.equal(ball2.priceSource, 'customer_price');
      assert.equal(tofu2.price, '168.00');
      assert.equal(tofu2.priceSource, 'customer_price');
    } finally {
      await api.stop();
    }
  });

test('7.4-fix R1-P1 rejects duplicate unbound same-name customers in one trip preview without creating duplicate parties',
  { timeout: 60_000 }, async t => {
    const db = await isolatedDatabase(t);
    const api = await start(db);
    try {
      const token = await login(api, 'a');
      const post = (path, fields) => api.request(path, { method: 'POST', token, body: command(fields) });
      const initial = await read(api, token);
      const draft = await saveCustomers(api, token, initial, [
        { id: 'dup-1', customer: '宏伟', partyId: null, items: [item('水饺', '80', { unit: '箱' })] },
        { id: 'dup-2', customer: ' 宏伟 ', partyId: null, items: [item('鱼丸', '90', { unit: '箱' })] },
      ]);
      const rejected = expect(await post('/v1/trips/preview', { draftId: draft.id, revision: draft.revision }), 400, 'invalid_draft');
      assert.match(rejected.message, /两张同名未关联客户/);
      assert.deepEqual(expect(await api.request(customersPath, { token }), 200).customers, []);

      // 区分店名或合并为单店后可正常出单，且不会产生重名脏档案
      const merged = await saveCustomers(api, token, draft, [
        { id: 'dup-1', customer: '宏伟', partyId: null, items: [
          item('水饺', '80', { unit: '箱' }),
          item('鱼丸', '90', { unit: '箱' }),
        ] },
      ]);
      const { preview } = expect(await post('/v1/trips/preview', { draftId: merged.id, revision: merged.revision }), 200);
      expect(await post('/v1/trips/confirm', { previewId: preview.previewId }), 200);
      const listed = expect(await api.request(customersPath, { token }), 200).customers;
      assert.equal(listed.filter(c => c.name === '宏伟').length, 1);
    } finally {
      await api.stop();
    }
  });
