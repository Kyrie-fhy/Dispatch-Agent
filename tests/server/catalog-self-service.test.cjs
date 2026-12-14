const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { test } = require('node:test');
const { isolatedDatabase, start, login } = require('./harness-cases.test.cjs');

const command = fields => ({ requestId: randomUUID(), ...fields });

function expect(response, status, error) {
  assert.equal(response.status, status, JSON.stringify(response.data));
  if (error) assert.equal(response.data.error, error);
  return response.data;
}

test('catalog self-service API enforces preview-confirm, +-30% warning, customer price impact, revision lock, idempotency, and RLS', { timeout: 120_000 }, async t => {
  const db = await isolatedDatabase(t);
  const api = await start(db);
  try {
    const a = await login(api, 'a');
    const b = await login(api, 'b');
    const get = (path, token = a) => api.request(path, { token });
    const post = (path, body, token = a) => api.request(path, { token, method: 'POST', body });

    // 1. 初始列表为空
    const empty = expect(await get('/v1/catalog/items'), 200);
    assert.equal(empty.items.length, 0);
    assert.equal(empty.catalogRevision, 0);

    // 2. 新增货品：预览 -> 确认，校验必填与篡改拦截
    expect(await post('/v1/catalog/items/preview', { product: '脆皮鸡排', unit: '', priceCents: 10000 }), 400, 'invalid_catalog_input');
    const createPayload = {
      expectedRevision: 0,
      product: '脆皮鸡排',
      brand: '安井',
      specification: '10kg/箱',
      unit: '箱',
      priceCents: 10000,
      category: '冻品',
      aliases: ['大脆皮鸡排'],
    };
    const preview1 = expect(await post('/v1/catalog/items/preview', createPayload), 200);
    assert.equal(preview1.mode, 'create');
    assert.equal(preview1.warnings.length, 0);
    assert.ok(preview1.previewToken);

    // 篡改价格后提交被拦截
    expect(await post('/v1/catalog/items/confirm', command({
      ...createPayload, priceCents: 1000, previewToken: preview1.previewToken,
    })), 400, 'invalid_catalog_preview');

    // 跨账号复用 previewToken 被拦截
    expect(await post('/v1/catalog/items/confirm', command({
      ...createPayload, previewToken: preview1.previewToken,
    }), b), 400, 'invalid_catalog_preview');

    // 正常确认 + 幂等重放 + 同 requestId 改内容 409
    const confirmReqId = randomUUID();
    const saved1 = expect(await post('/v1/catalog/items/confirm', {
      ...createPayload, previewToken: preview1.previewToken, requestId: confirmReqId,
    }), 200);
    assert.equal(saved1.catalogRevision, 1);
    assert.equal(saved1.item.product, '脆皮鸡排');
    assert.equal(saved1.item.priceCents, 10000);

    const replayed = expect(await post('/v1/catalog/items/confirm', {
      ...createPayload, previewToken: preview1.previewToken, requestId: confirmReqId,
    }), 200);
    assert.equal(replayed.item.variantId, saved1.item.variantId);
    assert.equal(replayed.catalogRevision, 1);

    expect(await post('/v1/catalog/items/confirm', {
      ...createPayload, priceCents: 11000, previewToken: preview1.previewToken, requestId: confirmReqId,
    }), 409, 'request_conflict');

    // 账号 B 看不到账号 A 的货品（RLS 隔离）
    const bList = expect(await get('/v1/catalog/items', b), 200);
    assert.equal(bList.items.length, 0);

    // 3. 给熟客绑定该规格熟客价，再测 ±30% 改价预警 + 改单位影响熟客价预警
    const createdCust = expect(await post('/v1/customers', command({ name: '王记炸鸡' })), 201);
    expect(await post(`/v1/customers/${createdCust.customer.id}/prices`, command({
      catalogVariantId: saved1.item.variantId, unitPriceCents: 9500,
    })), 200);

    const editPayload = {
      variantId: saved1.item.variantId,
      expectedRevision: 1,
      unit: '袋',
      priceCents: 6000, // -40% 超过 ±30%
    };
    const editPreview = expect(await post('/v1/catalog/items/preview', editPayload), 200);
    assert.equal(editPreview.mode, 'update');
    assert.ok(editPreview.warnings.some(w => w.code === 'price_jump'));
    const custWarn = editPreview.warnings.find(w => w.code === 'customer_prices_affected');
    assert.ok(custWarn);
    assert.equal(custWarn.affectedCount, 1);

    // 确认修改后，再用旧 previewToken 触发 409 catalog_changed
    const saved2 = expect(await post('/v1/catalog/items/confirm', command({
      ...editPayload, previewToken: editPreview.previewToken,
    })), 200);
    assert.equal(saved2.catalogRevision, 2);
    assert.equal(saved2.item.unit, '袋');
    assert.equal(saved2.item.priceCents, 6000);

    expect(await post('/v1/catalog/items/confirm', command({
      ...editPayload, previewToken: editPreview.previewToken,
    })), 409, 'catalog_changed');

    // 4. 快捷下架与筛选验证
    const offPreview = expect(await post('/v1/catalog/items/preview', {
      variantId: saved1.item.variantId, expectedRevision: 2, status: 'discontinued',
    }), 200);
    assert.ok(offPreview.warnings.some(w => w.code === 'customer_prices_affected'));
    const saved3 = expect(await post('/v1/catalog/items/confirm', command({
      variantId: saved1.item.variantId, expectedRevision: 2, status: 'discontinued',
      previewToken: offPreview.previewToken,
    })), 200);
    assert.equal(saved3.item.status, 'discontinued');

    const activeOnly = expect(await get('/v1/catalog/items?status=active'), 200);
    assert.equal(activeOnly.items.length, 0);
    const offOnly = expect(await get('/v1/catalog/items?status=discontinued&q=%E9%B8%A1%E6%8E%92'), 200);
    assert.equal(offOnly.items.length, 1);
  } finally {
    await api.close();
  }
});
