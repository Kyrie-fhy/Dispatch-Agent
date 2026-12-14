const test = require('node:test');
const assert = require('node:assert/strict');
const {
  encodeCatalogPreviewToken,
  verifyCatalogPreviewToken,
  normalizeCatalogDraftPayload,
  buildCatalogFieldChanges,
  evaluateCatalogWarnings,
} = require('../../code/server-dist/server/catalog-service');

const SECRET = 'catalog-preview-test-secret-0123456789';
const ACC_A = '11111111-1111-4111-8111-111111111111';
const ACC_B = '22222222-2222-4222-8222-222222222222';
const PROD_1 = '33333333-3333-4333-8333-333333333331';
const PROD_2 = '33333333-3333-4333-8333-333333333332';
const VAR_1 = '44444444-4444-4444-8444-444444444441';
const VAR_2 = '44444444-4444-4444-8444-444444444442';
const VAR_3 = '44444444-4444-4444-8444-444444444443';

const makeVariant = (overrides = {}) => ({
  productId: PROD_1,
  variantId: VAR_1,
  productCode: 'P-1',
  variantCode: 'V-1',
  category: '冻品',
  product: '脆皮鸡排',
  brand: '安井',
  packaging: '10kg/箱',
  flavorOrGrade: null,
  specification: '10kg/箱',
  unit: '箱',
  priceCents: 10000,
  status: 'active',
  aliases: ['脆皮大鸡排'],
  brandAliases: [],
  ...overrides,
});

test('preview token signs, verifies, and rejects tampering or cross-account reuse', () => {
  const payload = {
    accountId: ACC_A,
    variantId: VAR_1,
    payloadSha256: 'a'.repeat(64),
    catalogRevision: 3,
    expiresAt: Date.now() + 60_000,
  };
  const token = encodeCatalogPreviewToken(SECRET, payload);
  const decoded = verifyCatalogPreviewToken(SECRET, token, ACC_A);
  assert.deepEqual(decoded, payload);

  assert.throws(() => verifyCatalogPreviewToken(SECRET, token, ACC_B), /预览凭证无效/);
  assert.throws(() => verifyCatalogPreviewToken('wrong-secret', token, ACC_A), /预览凭证无效/);
  const [body, mac] = token.split('.');
  const flipped = `${body}.${mac[0] === 'A' ? 'B' : 'A'}${mac.slice(1)}`;
  assert.throws(() => verifyCatalogPreviewToken(SECRET, flipped, ACC_A), /预览凭证无效/);
  assert.throws(() => verifyCatalogPreviewToken(SECRET, 'not-a-token', ACC_A), /预览凭证无效/);
});

test('normalizeCatalogDraftPayload enforces required fields, unit rules, integer cents, and alias dedup', () => {
  assert.throws(() => normalizeCatalogDraftPayload({ product: '', unit: '箱', priceCents: 1000 }), /请填写品名/);
  assert.throws(() => normalizeCatalogDraftPayload({ product: '鸡排', unit: '', priceCents: 1000 }), /请填写计价单位/);
  assert.throws(() => normalizeCatalogDraftPayload({ product: '鸡排', unit: '箱', priceCents: 0 }), /挂牌价/);
  assert.throws(() => normalizeCatalogDraftPayload({ product: '鸡排', unit: '箱', priceCents: 12.5 }), /挂牌价/);
  assert.throws(() => normalizeCatalogDraftPayload({ product: '鸡排', unit: '箱', priceCents: 1000, status: 'deleted' }), /销售状态/);

  const created = normalizeCatalogDraftPayload({
    product: ' 脆皮鸡排 ',
    brand: '安井',
    specification: '10千克/箱',
    unit: ' 箱 ',
    priceCents: 12550,
    aliases: ['大鸡排', '大鸡排', ' 安井鸡排 '],
  });
  assert.equal(created.variantId, null);
  assert.equal(created.after.product, '脆皮鸡排');
  assert.equal(created.after.specification, '10kg/箱');
  assert.equal(created.after.unit, '箱');
  assert.equal(created.after.status, 'active');
  assert.deepEqual(created.after.aliases, ['大鸡排', '安井鸡排']);

  // 编辑态可仅改状态，沿用原有缺少单位的记录，但若显式清空单位则拒绝
  const missingUnitBase = makeVariant({ unit: null });
  const quickOff = normalizeCatalogDraftPayload({ variantId: VAR_1, status: 'discontinued' }, missingUnitBase);
  assert.equal(quickOff.after.unit, null);
  assert.equal(quickOff.after.status, 'discontinued');
  assert.throws(() => normalizeCatalogDraftPayload({ variantId: VAR_1, unit: '' }, missingUnitBase), /计价单位不能为空/);
});

test('evaluateCatalogWarnings enforces strict > ±30% price jump threshold', () => {
  const before = makeVariant({ priceCents: 10000 });
  const catalog = [before];

  // 恰好 +30%（¥130.00）与 -30%（¥70.00）不触发预警
  const exactUp = evaluateCatalogWarnings(before, { ...before, priceCents: 13000 }, catalog, 0);
  assert.equal(exactUp.some(w => w.code === 'price_jump'), false);
  const exactDown = evaluateCatalogWarnings(before, { ...before, priceCents: 7000 }, catalog, 0);
  assert.equal(exactDown.some(w => w.code === 'price_jump'), false);

  // 超过 +30%（¥130.01）与超过 -30%（¥69.99）触发预警
  const overUp = evaluateCatalogWarnings(before, { ...before, priceCents: 13001 }, catalog, 0);
  const upWarn = overUp.find(w => w.code === 'price_jump');
  assert.ok(upWarn, '上涨超过 30% 须触发 price_jump');
  assert.match(upWarn.message, /超过 30%/);

  const overDown = evaluateCatalogWarnings(before, { ...before, priceCents: 6999 }, catalog, 0);
  const downWarn = overDown.find(w => w.code === 'price_jump');
  assert.ok(downWarn, '下跌超过 30% 须触发 price_jump');
  assert.match(downWarn.message, /-30%|超过 30%/);
});

test('evaluateCatalogWarnings detects customer prices, duplicates, broad aliases, and shared siblings', () => {
  const v1 = makeVariant();
  const v1Sibling = makeVariant({ variantId: VAR_2, variantCode: 'V-2', specification: '5kg/箱', priceCents: 5500 });
  const vOther = makeVariant({
    productId: PROD_2, variantId: VAR_3, productCode: 'P-2', variantCode: 'V-1',
    product: '手抓饼', brand: '思念', specification: '100片/箱', aliases: ['原味手抓饼'],
  });
  const catalog = [v1, v1Sibling, vOther];

  // 改单位 + 改品名 + 新增过短/撞车别名 + 存在 2 家熟客价
  const warnings = evaluateCatalogWarnings(v1, {
    ...v1,
    product: '脆皮大鸡排',
    unit: '袋',
    aliases: ['脆皮大鸡排', '鸡排', '手抓饼'],
  }, catalog, 2);
  const codes = warnings.map(w => w.code);
  assert.ok(codes.includes('customer_prices_affected'));
  assert.ok(codes.includes('broad_alias'));
  assert.ok(codes.includes('shared_product_fields'));

  // 新增同名同品牌同规格触发 ambiguous_duplicate
  const dupWarnings = evaluateCatalogWarnings(null, {
    category: '冻品', product: '脆皮鸡排', brand: '安井', packaging: '10kg/箱',
    flavorOrGrade: null, specification: '10kg/箱', unit: '箱', priceCents: 10500,
    status: 'active', aliases: [], brandAliases: [],
  }, catalog, 0);
  assert.ok(dupWarnings.some(w => w.code === 'ambiguous_duplicate'));

  // 仅改价不触发 customer_prices_affected
  const priceOnly = evaluateCatalogWarnings(v1, { ...v1, priceCents: 10500 }, catalog, 3);
  assert.equal(priceOnly.some(w => w.code === 'customer_prices_affected'), false);
});

test('buildCatalogFieldChanges computes concise diffs for create, update, and no-op', () => {
  const before = makeVariant();
  assert.equal(buildCatalogFieldChanges(before, { ...before }).length, 0);

  const edited = buildCatalogFieldChanges(before, { ...before, priceCents: 12000, status: 'discontinued' });
  assert.deepEqual(edited.map(c => c.field), ['priceCents', 'status']);
  assert.equal(edited[0].before, '¥100.00');
  assert.equal(edited[0].after, '¥120.00');
  assert.equal(edited[1].after, '已下架');

  const created = buildCatalogFieldChanges(null, { ...before, brand: '安井', aliases: ['脆皮大鸡排'] });
  assert.ok(created.some(c => c.field === 'product' && c.after === '脆皮鸡排'));
  assert.ok(created.some(c => c.field === 'priceCents' && c.after === '¥100.00'));
});
