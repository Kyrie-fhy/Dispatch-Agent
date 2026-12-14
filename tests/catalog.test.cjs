const assert = require('node:assert/strict');
const { test } = require('node:test');
const {
  bulkUnits, catalogCsvColumns, customerPriceKey, disambiguateCatalogMatch, exportCatalogCsv, extractCatalogAliases, hasQuotedLinePrice,
  matchCatalogChoice, matchCatalogItem, parseCatalogCsv, parseSpecTokens, pieceUnits, quotedLinePrices, resolveCatalogAutoPrice,
  sameUnitTier, unitTier,
} = require('../code/server-dist/server/catalog-core/catalog');
const { lookupDeliveredPrice, lookupHistoricalPrice, collectHistoricalSales } = require('../code/dist/core/memory');
const { toPinyinTokens, toFuzzyPinyinTokens, pinyinSimilarity } = require('../code/server-dist/server/catalog-core/pinyin');
const { isDraft, preview } = require('../code/dist/core/orders');
const { pickingList, previewTrip } = require('../code/dist/core/trips');

const record = (overrides = {}) => ({
  code: 'P1', variant: '1', category: '冻品', original: '禾味丸120克', brand: '禾味', product: '鱼肉丸',
  packaging: '120g(原写120)', spec: '单规格', unit: '箱', price: '6.01', status: '在售', verified: '已核实',
  remarks: '', ...overrides,
});
const escapeCsv = value => '"' + value.replaceAll('"', '""') + '"';
const csv = rows => '\uFEFF' + [catalogCsvColumns, ...rows.map(row => Object.values(row))]
  .map(row => row.map(escapeCsv).join(',')).join('\r\n');
const variants = rows => parseCatalogCsv(csv(rows)).map(row => ({
  ...row, productId: row.productCode, variantId: row.productCode + '/' + row.variantCode,
}));
const line = (overrides = {}) => ({
  id: 'line-a', product: '鱼肉丸', brand: '', specification: '', unit: '箱', quantity: '2', price: null, ...overrides,
});
const priceFor = (item, rows, customerId, sales, customerPrices) =>
  resolveCatalogAutoPrice(item, matchCatalogItem(item, rows), customerId, sales, customerPrices);

test('catalog CSV validates shape, decimal cents, status, duplicate variants, and quoted cells before import', () => {
  const [row] = parseCatalogCsv(csv([record({ remarks: '包装印「海味鱼丸」\n说明："冷冻",已核实' })]));
  assert.equal(row.priceCents, 601);
  assert.equal(row.specification, '120g');
  assert.ok(row.aliases.includes('海味鱼丸'));
  assert.equal(parseCatalogCsv(csv([record({ price: '90071992547409.91' })]))[0].priceCents, Number.MAX_SAFE_INTEGER);
  for (const price of ['0', '0.00', '6.001', '6e2', '¥6', '-1', '01', '90071992547409.92']) {
    assert.throws(() => parseCatalogCsv(csv([record({ price })])), /挂牌价/);
  }
  assert.throws(() => parseCatalogCsv(csv([record(), record({ price: '7' })])), /重复/);
  assert.throws(() => parseCatalogCsv(csv([record({ status: '待上架' })])), /销售状态/);
  assert.throws(() => parseCatalogCsv(csv([record()]).replace('详情核实状态', '核实')), /表头/);
  assert.throws(() => parseCatalogCsv(csv([record()]).replace(/,""$/, '')), /13 列/);
  assert.throws(() => parseCatalogCsv(csv([record()]).slice(0, -1)), /引号未闭合/);
});

test('catalog CSV reimports 13 columns, Excel escapes, remarks, and explicit aliases losslessly', () => {
  const [sample] = parseCatalogCsv(csv([record()]));
  const original = {
    ...sample, originalName: "'原名", product: '=鱼肉丸', category: '\t冷冻', brand: '＠禾味',
    flavorOrGrade: '单规格', specification: '手工规格', unit: null, aliases: ['另一种叫法'],
    brandAliases: ['禾牌'], verificationStatus: '已核实',
    remarks: '[Dispatch Catalog v1] 人工原备注\n含逗号,和"引号"',
  };
  const exported = exportCatalogCsv([original]);
  assert.equal(exported.charCodeAt(0), 0xfeff);
  assert.deepEqual(parseCatalogCsv(exportCatalogCsv([])), []);
  assert.match(exported, /"'=鱼肉丸"/);
  assert.match(exported, /"''原名"/);
  assert.deepEqual(parseCatalogCsv(exported), [original]);
  const [edited] = parseCatalogCsv(exported.replace(/"120g","单规格"/, '"250g","鱼味"'));
  assert.equal(edited.specification, '250g·鱼味');
  assert.equal(edited.flavorOrGrade, '鱼味');
  assert.deepEqual(edited.aliases, original.aliases);
  for (const value of ['=1+2', '+启动', '-命令', '@计算', '\t文本', '\r文本', '  ＝表达式']) {
    assert.throws(() => parseCatalogCsv(csv([record({ product: value })])), /电子表格公式/);
  }
  assert.throws(() => parseCatalogCsv(csv([record({ brand: '\uD800' })])), /UTF-8/);
  assert.throws(() => parseCatalogCsv(csv([record(), record({ variant: '2' })]), 1), /最多支持 1 条/);
});

test('catalog aliases use packaging and correction cues without treating negative remarks as aliases', () => {
  const patterns = [
    '包装全称「词」', '包装印「词」', '包装实印「词」', '包装实际印「词」', '包装上印有「词」',
    '包装品名「词」', '包装名称「词」', '包装标注「词」', '包装写着「词」', '包装印着「词」',
    '建议加别名「词」', '建议添加别名「词」', '建议补充别名「词」', '可增加别名「词」', '新增别名「词」',
    '设为别名「词」', '记为别名「词」', '用作别名「词」', '别名为「词」', '原名写「词」',
    '原商品名标为「词」', '原名叫「词」', '原写词', '原标：词', '原记词（旧称）', '原称词',
    '实际「词」', '实为「词」', '应为「词」', '更正为「词」', '又称「词」', '简称「词」',
  ];
  patterns.forEach((pattern, index) => {
    const alias = '示例别称' + index;
    assert.deepEqual(extractCatalogAliases(' 原商品 ', '管理页无「坏别名」；' + pattern.replace('词', alias)), ['原商品', alias], pattern);
  });
  assert.deepEqual(extractCatalogAliases(' Ａ丸 ', '建议加别名「a丸」；原写120；包装印「禾味丸」'), ['Ａ丸', '禾味丸']);
});

test('catalog differentiates brand clues from product aliases and matches qualified forms only', () => {
  const rows = variants([
    record({ brand: '海湾', remarks: '包装全称「海湾食品厂」；包装印「海味鱼丸」；包装全称「海湾牌鱼肉丸」' }),
    record({ code: 'P2', brand: '', product: '素馅丸', original: '素丸120g', remarks: '包装品牌似为「绿田」；厂牌「新绿田」' }),
    record({ code: 'P3', brand: '北湾', product: '虾肉丸', original: '湾虾丸', remarks: '品牌全称「北湾食品」' }),
  ]);
  assert.deepEqual(rows[0].brandAliases, ['海湾食品厂']);
  for (const input of [
    { brand: '海湾食品厂' }, { product: '海湾食品厂鱼肉丸' }, { product: '海湾食品厂海味鱼丸' },
    { product: '海味鱼丸' }, { product: '海湾牌鱼肉丸' },
  ]) assert.equal(matchCatalogItem(line(input), rows).status, 'active');
  assert.equal(matchCatalogItem(line({ product: '素馅丸', brand: '绿田' }), rows).status, 'active');
  assert.equal(matchCatalogItem(line({ product: '新绿田素馅丸' }), rows).status, 'active');
  assert.equal(matchCatalogItem(line({ product: '虾肉丸', brand: '北湾食品' }), rows).status, 'active');
  for (const input of [
    { product: '海湾食品厂' }, { product: '绿田' }, { product: '北湾食品' }, { brand: '北湾食品' },
  ]) assert.equal(matchCatalogItem(line(input), rows).status, 'unmatched');
});

test('catalog matching aligns aliases and exact specs, preserves distinct flavors and grades in picking', () => {
  const rows = variants([
    record({ remarks: '包装印「海味鱼丸」' }),
    record({ code: 'P2', original: '脆皮饺', product: '饺子', packaging: '500g（原写500克）', spec: '韭菜鸡蛋' }),
    record({ code: 'P2', variant: '2', original: '脆皮饺', product: '饺子', packaging: '500克', spec: '芹菜猪肉' }),
    record({ code: 'P2', variant: '3', original: '脆皮饺', product: '饺子', packaging: '500克', spec: '芹菜猪肉', unit: '袋' }),
    record({ code: 'P3', original: '生虾仁', product: '虾仁', packaging: '10公斤', spec: '40–50' }),
    record({ code: 'P3', variant: '2', original: '生虾仁', product: '虾仁', packaging: '10kg', spec: '110-130' }),
    record({ code: 'P4', product: '金汤包', packaging: '200g', spec: '20盒 / 箱' }),
  ]);
  const aligned = priceFor(line({ product: '海味鱼丸' }), rows);
  assert.deepEqual([aligned.product, aligned.brand, aligned.specification, aligned.price, aligned.priceSource],
    ['鱼肉丸', '禾味', '120g', '6.01', 'catalog']);
  assert.equal(rows.at(-1).flavorOrGrade, null);
  assert.equal(matchCatalogItem(line({ product: '饺子', specification: '500g' }), rows).status, 'ambiguous');
  assert.equal(matchCatalogItem(line({ product: '饺子', unit: '袋' }), rows).status, 'ambiguous');
  assert.equal(matchCatalogItem(line({ product: '虾仁', specification: '10kg' }), rows).status, 'ambiguous');
  const input = [
    line({ id: 'A', product: '脆皮饺', specification: '500克韭菜鸡蛋' }),
    line({ id: 'B', product: '禾味饺子芹菜猪肉' }),
    line({ id: 'C', product: '虾仁', specification: '40-50' }),
    line({ id: 'D', product: '虾仁', specification: '10kg·110-130' }),
  ];
  const items = input.map(item => priceFor(item, rows));
  assert.deepEqual(items.map(item => item.specification), ['500g·韭菜鸡蛋', '500g·芹菜猪肉', '10kg·40-50', '10kg·110-130']);
  const draft = { id: 'draft', revision: 1, customers: [{ id: 'customer', customer: '新店', items }] };
  const result = previewTrip(draft, true);
  assert.equal(pickingList(result.customers).length, 4);
  assert.equal(result.totalCents, 4808);
});

test('catalog leaves missing units, cross-unit prices, ambiguous products, discontinued items and external products unpriced', () => {
  const rows = variants([
    ...Array.from({ length: 26 }, (_, index) => record({ code: 'U' + index, product: '无单位冻品' + index, unit: '' })),
    record({ code: 'P1', price: '15', spec: '20盒/箱' }),
    record({ code: 'P1', variant: '2', unit: '盒', price: '0.80', spec: '1盒' }),
    record({ code: 'P2', original: '旧鱼肉丸', brand: '回味', status: '已下架' }),
  ]);
  assert.equal(rows.filter(row => row.unit === null).length, 26);
  rows.slice(0, 26).forEach(row => {
    const actual = priceFor(line({ product: row.product }), rows);
    assert.equal(actual.catalogStatus, 'unit_mismatch');
    assert.equal(actual.price, null);
    assert.match(actual.priceHint, /¥6.01（未标箱价）/);
  });
  const input = line();
  const ambiguous = matchCatalogItem(input, rows);
  assert.equal(ambiguous.status, 'ambiguous');
  assert.deepEqual(ambiguous.candidates.map(row => row.status), ['active', 'active', 'discontinued']);
  assert.equal(priceFor(input, rows).price, null);
  const pieceMatched = priceFor(line({ brand: '禾味', unit: '袋' }), rows);
  assert.deepEqual([pieceMatched.unit, pieceMatched.price, pieceMatched.priceHint], ['盒', '0.80', '原报「袋」已按「盒」匹配']);
  const mismatched = priceFor(line({ brand: '禾味', unit: '板' }), rows);
  assert.equal(mismatched.price, null);
  assert.equal(mismatched.priceHint, '库内仅记 箱 ¥15.00 / 盒 ¥0.80');
  const discontinued = priceFor(line({ brand: '回味' }), rows);
  assert.equal(discontinued.catalogStatus, 'discontinued');
  assert.equal(discontinued.price, null);
  assert.match(discontinued.priceHint, /已下架/);
  assert.equal(priceFor(line({ product: '临时新品' }), rows).catalogStatus, 'unmatched');
  const external = priceFor(line({ catalogStatus: 'external' }), rows);
  assert.deepEqual([external.catalogStatus, external.price, external.catalogVariantId], ['external', null, null]);
  for (const item of [input, line({ brand: '回味' }), line({ unit: '桶' }), line({ product: '临时新品' })]) {
    for (const source of ['spoken', 'manual']) {
      const priced = priceFor({ ...item, price: '5.50', priceSource: source }, rows);
      assert.deepEqual([priced.price, priced.priceSource], ['5.50', source]);
    }
  }
  assert.ok(isDraft({ id: 'draft', revision: 1, customer: '试验店', items: [mismatched] }));
  assert.equal(preview({ id: 'draft', revision: 1, customer: '试验店', items: [mismatched] }, true).items[0].amountCents, null);
});

test('件 is matched as 箱 only after exact unit matching and only for a unique active variant', () => {
  const box = record();
  const draft = line({ unit: '件', quantity: '1' });
  const rows = variants([box, record({ variant: '2', unit: '盒' })]);
  for (const match of [matchCatalogItem(draft, rows), matchCatalogChoice(draft, rows[0])]) {
    assert.deepEqual(match.unitSynonym, { from: '件', to: '箱' });
    const priced = resolveCatalogAutoPrice(draft, match);
    assert.deepEqual([priced.quantity, priced.unit, priced.price, priced.priceHint],
      ['1', '箱', '6.01', '原报「件」已按「箱」匹配']);
  }
  const exactUnit = variants([box, record({ variant: '2', unit: '件', price: '10' })]);
  assert.equal(matchCatalogItem(draft, exactUnit).unitSynonym, undefined);
  const exact = priceFor(draft, exactUnit);
  assert.deepEqual([exact.unit, exact.price, exact.priceHint], ['件', '10.00', null]);
  const exactDiscontinued = priceFor(draft, variants([box, record({ variant: '2', unit: '件', status: '已下架' })]));
  assert.deepEqual([exactDiscontinued.unit, exactDiscontinued.price, exactDiscontinued.catalogStatus], ['件', null, 'discontinued']);

  for (const candidates of [
    [record({ status: '已下架' })],
    [record({ unit: '' })],
    [box, record({ code: 'P2', brand: '西味' })],
    [record({ spec: '原味' }), record({ variant: '2', spec: '香辣味' })],
    [box, record({ variant: '2', status: '已下架' })],
  ]) {
    const rejected = priceFor(draft, variants(candidates));
    assert.deepEqual([rejected.unit, rejected.price], ['件', null]);
    assert.doesNotMatch(rejected.priceHint, /已按「箱」匹配/);
  }
  assert.equal(priceFor(line({ unit: '' }), rows).price, null);
});

test('automatic pricing prefers the saved customer price and applies it to external lines only by exact identity', () => {
  const rows = variants([record()]);
  const [variant] = rows;
  const sale = {
    customerId: 'one', tripId: 'trip-one', sheetId: 'sheet-one', issuedAt: '2026-01-01T00:00:00Z',
    linePosition: 0, productName: variant.product, brand: variant.brand, spec: variant.specification, unit: '箱',
    receivedQuantity: 1, unitPriceCents: 500, deliveryCompleted: true,
  };
  const savedPrice = (target, extra = {}) => ({
    id: 'saved', customerId: 'one', catalogVariantId: null, ...customerPriceKey(target),
    priceCents: 400, updatedAt: '2026-01-01T00:00:00Z', ...extra,
  });
  const fallback = savedPrice({ ...variant, specification: '１２０克' });
  const byId = savedPrice(variant, { catalogVariantId: variant.variantId, normalizedProduct: '旧名', priceCents: 389 });
  const unrelated = savedPrice(variant, { customerId: 'two', catalogVariantId: variant.variantId, priceCents: 100 });
  const prices = [unrelated, fallback, byId];
  const conflictingSales = [sale, { ...sale, linePosition: 1, unitPriceCents: 501 }];
  for (const [input, historical, regular, expected] of [
    [line({ price: '3.00', priceSource: 'spoken' }), [sale], prices, ['3.00', 'spoken']],
    [line({ price: '3.50', priceSource: 'manual' }), [sale], prices, ['3.50', 'manual']],
    [line(), [sale], prices, ['3.89', 'customer_price']],
    [line(), conflictingSales, [fallback], ['4.00', 'customer_price']],
    [line(), [sale], [unrelated], ['5.00', 'customer_history']],
    [line(), [], [unrelated], ['6.01', 'catalog']],
  ]) {
    const priced = priceFor(input, rows, 'one', historical, regular);
    assert.deepEqual([priced.price, priced.priceSource], expected);
    assert.equal(priced.priceHint, null);
  }
  const conflict = priceFor(line({ unit: '件' }), rows, 'one', conflictingSales);
  assert.equal(conflict.price, null);
  assert.equal(conflict.priceHint, '原报「件」已按「箱」匹配 · 最近一张已送达单据有多个成交价，请核对');

  const external = line({ product: '库外新货', brand: '北禾', specification: '１公斤' });
  const externalPrice = savedPrice({ ...external, specification: '1kg' });
  for (const input of [external, { ...external, catalogStatus: 'external' }]) {
    const actual = priceFor(input, rows, 'one', [], [externalPrice]);
    assert.deepEqual([actual.price, actual.priceSource, actual.catalogVariantId], ['4.00', 'customer_price', null]);
  }
  const historyForExternal = [{ ...sale, productName: external.product, brand: external.brand, spec: external.specification }];
  assert.equal(priceFor(external, rows, 'one', historyForExternal).price, null);
  const externalBulk = priceFor({ ...external, unit: '件' }, rows, 'one', [], [externalPrice]);
  assert.deepEqual([externalBulk.price, externalBulk.priceSource], ['4.00', 'customer_price']);
  for (const input of [{ ...external, specification: '2kg' }, { ...external, unit: '袋' }, { ...external, unit: '' }]) {
    assert.equal(priceFor(input, rows, 'one', [], [externalPrice]).price, null);
  }
  assert.equal(priceFor(external, rows, 'two', [], [externalPrice]).price, null);
  assert.equal(priceFor(external, rows, 'one', [], [{ ...externalPrice, catalogVariantId: variant.variantId }]).price, null);
  for (const entries of [
    variants([record({ status: '已下架' })]),
    variants([record({ unit: '袋' })]),
    variants([record(), record({ code: 'P2', brand: '高味' })]),
  ]) {
    assert.equal(priceFor(line(), entries, 'one', [sale], prices).price, null);
  }
});

test('picked products with absent or different units keep their alignment and never use another price', () => {
  const rows = variants([
    record({ code: 'P1', brand: '', unit: '箱', price: '9' }),
    record({ code: 'P1', variant: '2', brand: '', unit: '盒', price: '3' }),
    record({ code: 'P2', brand: '', unit: '', price: '2.50' }),
    record({ code: 'P3', brand: '西味', unit: '盒', price: '5', status: '已下架' }),
  ]);
  const draft = line();
  assert.equal(matchCatalogItem(draft, rows).status, 'ambiguous');
  for (const [variant, status, hint] of [
    [rows[1], 'unit_mismatch', '原报整件「箱」 · 库内仅记 盒 ¥3.00'],
    [rows[2], 'unit_mismatch', '库内仅记 ¥2.50（未标箱价）'],
    [rows[3], 'discontinued', '已下架，请核实库存。 原报整件「箱」 · 库内仅记 盒 ¥5.00'],
  ]) {
    const selected = resolveCatalogAutoPrice(draft, matchCatalogChoice(draft, variant));
    assert.deepEqual([selected.product, selected.brand, selected.specification, selected.unit],
      [variant.product, variant.brand, variant.specification, draft.unit]);
    assert.deepEqual([selected.catalogProductId, selected.catalogVariantId, selected.catalogStatus, selected.price, selected.priceSource, selected.priceHint],
      [variant.productId, null, status, null, null, hint]);
    const updated = priceFor({ ...selected, quantity: '4' }, rows);
    assert.deepEqual([updated.catalogProductId, updated.catalogStatus, updated.price, updated.priceHint],
      [variant.productId, status, null, hint]);
    for (const priceSource of ['spoken', 'manual']) {
      const priced = resolveCatalogAutoPrice({ ...draft, price: '8.80', priceSource }, matchCatalogChoice(draft, variant));
      assert.deepEqual([priced.price, priced.priceSource], ['8.80', priceSource]);
    }
  }
  assert.equal(matchCatalogItem({ ...draft, catalogProductId: rows[2].productId }, rows).status, 'unit_mismatch');
});

test('catalog history uses completed delivery, actual receipt, strict variant/unit and latest sheet conflict', () => {
  const rows = variants([record()]);
  const variant = rows[0];
  const sale = (extra = {}) => ({
    customerId: 'one', tripId: 'trip-one', sheetId: 'sheet-one', issuedAt: '2026-01-01T00:00:00.000001Z',
    linePosition: 0, productName: variant.product, brand: variant.brand, spec: '120克', unit: '箱',
    receivedQuantity: 2, unitPriceCents: 501, deliveryCompleted: true, ...extra,
  });
  const sales = [
    sale(), sale({ customerId: 'two', unitPriceCents: 200, issuedAt: '2026-01-05T00:00:00Z' }),
    sale({ deliveryCompleted: false, unitPriceCents: 300, issuedAt: '2026-01-06T00:00:00Z' }),
    sale({ receivedQuantity: 0, unitPriceCents: 310, issuedAt: '2026-01-07T00:00:00Z' }),
    sale({ catalogVariantId: 'other', unitPriceCents: 400, issuedAt: '2026-01-08T00:00:00Z' }),
    sale({ unit: '盒', unitPriceCents: 410, issuedAt: '2026-01-09T00:00:00Z' }),
  ];
  assert.equal(priceFor(line(), rows, 'one', sales).price, '5.01');
  assert.equal(priceFor(line(), rows, 'one', sales).priceSource, 'customer_history');
  assert.equal(priceFor(line(), rows, null, sales).price, '6.01');
  assert.equal(priceFor(line({ price: '9', priceSource: 'spoken' }), rows, 'one', sales).price, '9');
  const modern = sale({ catalogVariantId: variant.variantId, productName: '改名前的旧货名', tripId: 'newer',
    issuedAt: '2026-01-02T00:00:00Z', unitPriceCents: 480 });
  assert.equal(priceFor(line(), rows, 'one', [...sales, modern]).price, '4.80');
  const conflict = [modern, { ...modern, linePosition: 1, unitPriceCents: 470 }];
  const noPrice = priceFor(line(), rows, 'one', [...sales, ...conflict]);
  assert.equal(noPrice.price, null);
  assert.match(noPrice.priceHint, /多个成交价/);
  const request = { productName: variant.product, brand: variant.brand, spec: '120克', unit: '箱', catalogVariantId: variant.variantId };
  assert.equal(lookupDeliveredPrice(sales, 'one', request).unitPriceCents, 501);
  assert.equal(lookupHistoricalPrice(sales.slice(0, 3), 'one', request).unitPriceCents, 300);

  const item = { ...line({ price: '5.01', catalogVariantId: variant.variantId }), unitPriceCents: 501 };
  const historical = { tripId: 'trip', sheetId: 'sheet', issuedAt: sale().issuedAt, customerId: 'one', reviewed: true,
    deliveryCompleted: true, customer: { items: [item, { ...item, id: 'zero' }, { ...item, id: 'pending' }] },
    statuses: { pending: 'pending' }, edits: { zero: { receivedQuantity: 0 } } };
  assert.deepEqual(collectHistoricalSales([historical]).map(row => [row.catalogVariantId, row.receivedQuantity]), [[variant.variantId, 2]]);
});

test('catalog homophones share exact pricing guards and near matches only suggest a choice', () => {
  const rows = variants([
    record({ code: '013', original: '亚渔芝心虾球160g', brand: '亚渔', product: '芝心虾球', packaging: '160g',
      unit: '盒', price: '10', remarks: '包装全称「亚洲渔港」' }),
    record({ code: '013', variant: '2', original: '亚渔芝心虾球160g', brand: '亚渔', product: '芝心虾球', packaging: '160g',
      price: '190', remarks: '包装全称「亚洲渔港」' }),
    ...['芹菜猪肉', '白菜猪肉', '酸菜猪肉', '牛肉', '三鲜', '香菇猪肉', '韭菜鸡蛋', '猪肉'].map((spec, index) =>
      record({ code: '142', variant: String(index + 1), original: '益家德手工水饺500g', brand: '益家德', product: '手工水饺',
        packaging: '500g', spec, unit: '包', price: '5' })),
    record({ code: '041', original: '德炎龙虾尾4.5kg', brand: '德炎', product: '龙虾尾', packaging: '4.5kg',
      unit: '', price: '145', status: '已下架' }),
    record({ code: '002', original: '巧总管响铃卷120g', brand: '巧总管', product: '响铃卷', packaging: '120g', unit: '', price: '6' }),
    record({ code: '049', original: '渔家姑娘龙虾尾4.5kg', brand: '渔家姑娘', product: '龙虾尾', packaging: '4.5kg', price: '120' }),
  ]);
  assert.deepEqual(toPinyinTokens(' 知心虾球，１６０g '), ['zhi', 'xin', 'xia', 'qiu', '1', '6', '0', 'g']);
  assert.deepEqual(toFuzzyPinyinTokens('南蓝，山三，陈程，林灵'), ['lan', 'lan', 'san', 'san', 'cen', 'cen', 'lin', 'lin']);
  assert.notDeepEqual(toPinyinTokens('绿'), toPinyinTokens('路'));
  assert.equal(pinyinSimilarity('芝心虾球', '芝心虾球'), 1);

  const shrimp = line({ product: '知心虾球' });
  const aligned = priceFor(shrimp, rows);
  assert.deepEqual([aligned.product, aligned.brand, aligned.specification, aligned.price, aligned.priceSource, aligned.catalogStatus],
    ['芝心虾球', '亚渔', '160g', '190.00', 'catalog', 'active']);
  assert.equal(matchCatalogItem(shrimp, rows).matchMethod, 'homophone');
  const shrimpPiece = priceFor({ ...shrimp, unit: '袋' }, rows);
  assert.deepEqual([shrimpPiece.unit, shrimpPiece.price, shrimpPiece.priceHint], ['盒', '10.00', '原报「袋」已按「盒」匹配']);
  assert.equal(priceFor({ ...shrimp, unit: '板' }, rows).price, null);
  assert.equal(matchCatalogItem({ ...shrimp, specification: '161g' }, rows).status, 'unmatched');
  assert.equal(matchCatalogItem({ ...shrimp, catalogProductId: '013' }, rows).status, 'unmatched');
  assert.equal(matchCatalogItem({ ...shrimp, catalogVariantId: '013/2' }, rows).status, 'unmatched');
  assert.equal(matchCatalogItem({ ...shrimp, catalogStatus: 'external' }, rows).status, 'external');
  const changedSize = matchCatalogItem(line({ product: '试制知心虾球45g' }), variants([
    record({ original: '试制芝心虾球4.5g', product: '试制芝心虾球', packaging: '4.5g', price: '190' }),
  ]));
  assert.notEqual(changedSize.status, 'active');

  for (const input of [{ product: '手工水饺', brand: '易家得' }, { product: '易家得手工水饺' }]) {
    const row = line({ ...input, unit: '包', quantity: '5' });
    const match = matchCatalogItem(row, rows);
    assert.equal(match.status, 'ambiguous');
    assert.equal(match.matchMethod, 'homophone');
    assert.equal(match.candidates.length, 8);
    assert.equal(priceFor(row, rows).price, null);
  }
  for (const input of [{ product: '龙虾尾', brand: '德盐' }, { product: '德盐龙虾尾' }]) {
    const row = priceFor(line({ ...input, quantity: '1' }), rows);
    assert.equal(row.catalogStatus, 'discontinued');
    assert.equal(row.price, null);
    assert.match(row.priceHint, /已下架.*未标箱价/);
  }
  for (const [input, expected] of [
    [{ brand: '乔总管', product: '想卷帘' }, '响铃卷'],
    [{ product: '乔总管想卷帘' }, '响铃卷'],
    [{ product: '巧总管想卷帘' }, '响铃卷'],
    [{ product: '芝心虾' }, '芝心虾球'],
  ]) {
    const row = line({ ...input, price: '99', priceSource: 'spoken' });
    const match = matchCatalogItem(row, rows);
    assert.equal(match.status, 'ambiguous');
    assert.equal(match.matchMethod, 'similar');
    assert.ok(match.candidates.some(candidate => candidate.product === expected));
    assert.match(match.hint, /未完全对上/);
    assert.equal(priceFor(row, rows).price, null);
  }
  for (const product of ['新到带鱼', '新道带鱼', '临时冻虾', '灵石冻虾', '带鱼', '冻虾', '羊肉', '虾']) {
    const row = priceFor(line({ product }), rows);
    assert.deepEqual([row.catalogStatus, row.price], ['unmatched', null], product);
  }
});

test('unbranded suffixes stay ambiguous choices instead of auto-renaming or auto-pricing out-of-catalog goods', () => {
  const names = ['椒香小酥肉', '夹心鱼饼', '小薯条', '老款小薯条', '芝心虾球', '锁鲜鱼豆腐', '包心鱼豆腐',
    '原味鸡块', '麦香鸡块', '三鲜火锅饺', '鱼肉火锅饺', '椒香脆骨', '掌中脆骨'];
  const rows = variants(names.map((product, index) => record({
    code: String(index), original: '', product, status: index === 3 ? '已下架' : '在售',
  })));
  for (const [product, count] of [['小酥肉', 1], ['鱼饼', 1], ['薯条', 2], ['鱼豆腐', 2], ['鸡块', 2], ['火锅饺', 2], ['脆骨', 2], ['芝心虾', 1]]) {
    const input = line({ product });
    const match = matchCatalogItem(input, rows);
    assert.equal(match.status, 'ambiguous', product);
    assert.equal(match.matchMethod, 'similar', product);
    assert.equal(match.candidates.length, count, product);
    const priced = resolveCatalogAutoPrice(input, match);
    assert.deepEqual([priced.product, priced.price, priced.priceSource], [product, null, null], product);
  }
  const vegBall = variants([record({ code: 'V1', original: '', product: '素牛肉丸', unit: '袋', price: '88' })]);
  const externalBeef = priceFor(line({ product: '牛肉丸', unit: '袋', quantity: '2' }), vegBall);
  assert.deepEqual([externalBeef.product, externalBeef.catalogStatus, externalBeef.price],
    ['牛肉丸', 'ambiguous', null], '库外牛肉丸绝不能因同后缀被自动改名为素牛肉丸并填入 ¥88');
  assert.equal(preview({ id: 'draft', revision: 1, customer: '试验店', items: [externalBeef] }, true).totalCents, 0);
  const infix = matchCatalogItem(line({ product: '心虾' }), rows);
  assert.equal(infix.status, 'ambiguous');
  assert.equal(infix.candidates[0].product, '芝心虾球');
});

test('unique high-confidence names price only compatible units and preserve explicit prices', () => {
  const rows = variants([
    record({ original: '', brand: '安井', product: '锁鲜撒尿牛肉丸', price: '88' }),
    record({ code: 'Q2', original: '', brand: '甲牌', product: '糯米烧麦', unit: '袋' }),
    record({ code: 'Q3', original: '', brand: '甲牌', product: '锁鲜松叶蟹味棒', unit: '袋' }),
  ]);
  const product = '锁鲜撒尿牛丸';
  const note = '已按「锁鲜撒尿牛肉丸」自动匹配';
  const synonym = '原报「件」已按「箱」匹配';
  for (const [unit, hint] of [['箱', note], ['件', synonym + ' · ' + note]]) {
    const input = line({ product, unit, priceHint: hint });
    const match = matchCatalogItem(input, rows);
    assert.deepEqual([match.status, match.variant?.product, match.matchMethod, match.autoMatchedNote],
      ['active', '锁鲜撒尿牛肉丸', 'similar', note]);
    const priced = resolveCatalogAutoPrice(input, match);
    assert.deepEqual([priced.unit, priced.price, priced.priceSource, priced.priceHint], ['箱', '88.00', 'catalog', hint]);
    for (const priceSource of ['spoken', 'manual']) {
      const explicit = resolveCatalogAutoPrice({ ...input, price: '95', priceSource }, match);
      assert.deepEqual([explicit.price, explicit.priceSource, explicit.priceHint], ['95', priceSource, hint]);
    }
  }
  for (const [unit, hint] of [['', '库内仅记 箱 ¥88.00'], ['袋', '原报散件「袋」 · 库内仅记 箱 ¥88.00']]) {
    const priced = priceFor(line({ product, unit }), rows);
    assert.deepEqual([priced.unit, priced.catalogStatus, priced.price, priced.priceHint],
      [unit, 'unit_mismatch', null, hint]);
  }
  for (const fields of [{ product: '烧卖' }, { product: '蟹味棒', specification: '锁鲜装' }]) {
    assert.equal(matchCatalogItem(line({ brand: '甲牌', unit: '袋', ...fields }), rows).status, 'ambiguous');
  }
  const rival = { ...rows[0], product: '锁鲜撒尿牛筋丸', productId: 'Q4', variantId: 'Q4/1' };
  assert.equal(matchCatalogItem(line({ product }), [...rows, rival]).status, 'ambiguous');
  assert.equal(priceFor(line({ product }), [{ ...rows[0], status: 'discontinued' }]).price, null);
});

test('similar catalog names can omit an internal syllable but cannot change the product type', () => {
  const rows = variants([record({ original: '', product: '锁鲜撒尿牛肉丸', unit: '袋', price: '15' })]);
  const wrong = line({ product: '锁鲜撒尿牛肉饼', unit: '袋', quantity: '1' });
  const match = matchCatalogItem(wrong, rows);
  assert.notEqual(match.status, 'active');
  const priced = priceFor(wrong, rows);
  assert.deepEqual([priced.product, priced.price], [wrong.product, null]);
  const [variant] = rows;
  assert.equal(disambiguateCatalogMatch(wrong, match, 'one', [], [{ customerId: 'one',
    catalogVariantId: variant.variantId, ...customerPriceKey(variant), priceCents: 1500 }]), match);
  const shortened = priceFor(line({ ...wrong, product: '锁鲜撒尿牛丸' }), rows);
  assert.deepEqual([shortened.catalogStatus, shortened.product, shortened.price], ['active', '锁鲜撒尿牛肉丸', '15.00']);
});

test('embedded hard specs exclude incompatible familiar variants even from fuzzy candidates', () => {
  const rows = variants([record({ original: '', brand: '', product: '夹心鱼饼', packaging: '2.5kg', unit: '袋' })]);
  const [variant] = rows;
  const prices = [{ id: 'saved', customerId: 'one', catalogVariantId: variant.variantId,
    ...customerPriceKey(variant), priceCents: 3700, updatedAt: '2026-01-01T00:00:00Z' }];
  const input = line({ product: '夹心鱼饼500g', unit: '袋', quantity: '1' });
  const match = matchCatalogItem(input, rows);
  assert.equal(match.status, 'unmatched');
  assert.deepEqual(match.candidates, []);
  assert.equal(priceFor(input, rows, 'one', [], prices).price, null);

  const legacy = { status: 'ambiguous', candidates: rows };
  for (const reported of [input, { ...input, product: '夹心鱼饼', specification: '500g' }]) {
    assert.equal(disambiguateCatalogMatch(reported, legacy, 'one', [], prices), legacy);
  }
});

test('customer memory resolves unique active variants by saved price before completed sales', () => {
  const rows = variants([
    record({ code: 'A', original: '', brand: '安井', product: '开花肠', packaging: '2.5kg', unit: '袋' }),
    record({ code: 'B', original: '', brand: '海欣', product: '开花肠', packaging: '1kg', unit: '袋' }),
    record({ code: 'C', original: '', brand: '安井', product: '鱼籽包', packaging: '2.5kg' }),
    record({ code: 'D', original: '', brand: '海欣', product: '鱼籽包', packaging: '1kg' }),
    record({ code: 'E', original: '', brand: '正大', product: '鸡米花', packaging: '450g', unit: '袋' }),
    record({ code: 'E', variant: '2', original: '', brand: '正大', product: '鸡米花', packaging: '1kg', unit: '箱' }),
    record({ code: 'F', original: '', brand: '甲牌', product: '开花肠', packaging: '2kg', unit: '袋', status: '已下架' }),
  ]);
  const regular = variant => ({
    id: variant.variantId, customerId: 'one', catalogVariantId: variant.variantId, ...customerPriceKey(variant),
    priceCents: 5200, updatedAt: '2026-01-01T00:00:00Z',
  });
  const sale = (variant, extra = {}) => ({
    customerId: 'one', tripId: 'trip', sheetId: 'sheet', issuedAt: '2026-01-01T00:00:00Z', linePosition: 0,
    catalogVariantId: variant.variantId, productName: variant.product, brand: variant.brand, spec: variant.specification,
    unit: variant.unit, receivedQuantity: 2, deliveryCompleted: true, unitPriceCents: 4100, ...extra,
  });
  for (const [input, initial, winner, sales, prices, expectedPrice, source, hint] of [
    [line({ product: '开花肠', unit: '袋' }), 'ambiguous', rows[0], [sale(rows[1])], [regular(rows[0])],
      '52.00', 'customer_price', '按熟客常买款匹配'],
    [line({ product: '鱼籽包', unit: '件' }), 'ambiguous', rows[3],
      [sale(rows[2], { deliveryCompleted: false }), sale(rows[3])], [],
      '41.00', 'customer_history', '原报「件」已按「箱」匹配 · 按熟客常买款匹配'],
    [line({ product: '正大鸡米花', unit: '' }), 'unit_mismatch', rows[4], [sale(rows[4])], [],
      '41.00', 'customer_history', '按熟客常买款匹配'],
  ]) {
    const raw = matchCatalogItem(input, rows);
    assert.equal(raw.status, initial);
    const match = disambiguateCatalogMatch(input, raw, 'one', sales, prices);
    assert.deepEqual([match.status, match.variant, match.customerDisambiguated], ['active', winner, true]);
    const priced = resolveCatalogAutoPrice(input, match, 'one', sales, prices);
    assert.deepEqual([priced.unit, priced.price, priced.priceSource, priced.priceHint], [winner.unit, expectedPrice, source, hint]);
  }
  const open = line({ product: '开花肠', unit: '袋' });
  const ambiguous = matchCatalogItem(open, rows);
  assert.equal(disambiguateCatalogMatch(open, ambiguous, null, [], [regular(rows[0])]), ambiguous);
  assert.equal(disambiguateCatalogMatch(open, ambiguous, 'one', [sale(rows[0]), sale(rows[1])]), ambiguous);
  const priceConflict = [sale(rows[0]), sale(rows[1]), sale(rows[1], { linePosition: 1, unitPriceCents: 3900 })];
  assert.equal(lookupDeliveredPrice(priceConflict, 'one', { catalogVariantId: rows[1].variantId,
    productName: rows[1].product, brand: rows[1].brand, spec: rows[1].specification, unit: rows[1].unit }).status, 'conflict');
  assert.equal(disambiguateCatalogMatch(open, ambiguous, 'one', priceConflict), ambiguous);
  assert.equal(disambiguateCatalogMatch(open, ambiguous, 'one', priceConflict.slice(1), [regular(rows[0])]), ambiguous);
  assert.equal(resolveCatalogAutoPrice(open, ambiguous, 'one', priceConflict).price, null);
  assert.equal(disambiguateCatalogMatch(open, ambiguous, 'one', [sale(rows[0])], [regular(rows[0]), regular(rows[1])]), ambiguous);
  assert.equal(disambiguateCatalogMatch(open, ambiguous, 'one', [sale(rows[6])], [regular(rows[6])]), ambiguous);
  const wrongUnit = line({ product: '鱼籽包', brand: '海欣', unit: '袋' });
  const mismatch = matchCatalogItem(wrongUnit, rows);
  assert.equal(mismatch.status, 'unit_mismatch');
  assert.equal(disambiguateCatalogMatch(wrongUnit, mismatch, 'one', [sale(rows[3])], [regular(rows[3])]), mismatch);
  assert.equal(resolveCatalogAutoPrice(wrongUnit, mismatch, 'one', [sale(rows[3])], [regular(rows[3])]).price, null);
  const explicitPiece = line({ product: '鱼籽包', unit: '件' });
  const pieceRows = [...rows, { ...rows[2], unit: '件', variantId: 'C/2' }];
  const pieceMatch = matchCatalogItem(explicitPiece, pieceRows);
  assert.equal(disambiguateCatalogMatch(explicitPiece, pieceMatch, 'one', [sale(rows[3])]), pieceMatch);
  const fuzzy = line({ product: '鱼籽包' });
  const fuzzyRows = ['锁鲜', '精选', '鲜味', '爽口'].map((prefix, index) => ({
    ...rows[2], product: prefix + fuzzy.product, productId: String(index), variantId: String(index),
  }));
  const fuzzyMatch = matchCatalogItem(fuzzy, fuzzyRows);
  assert.equal(fuzzyMatch.status, 'ambiguous');
  assert.equal(disambiguateCatalogMatch(fuzzy, fuzzyMatch, 'one', [sale(fuzzyRows[0]), sale(fuzzyRows[3])]), fuzzyMatch);
  const fuzzyPick = disambiguateCatalogMatch(fuzzy, fuzzyMatch, 'one', [sale(fuzzyRows[3])]);
  assert.deepEqual([fuzzyPick.variant, fuzzyPick.matchMethod], [fuzzyRows[3], 'similar']);
});

test('reuse of a catalog variant ID after a packaging change does not reuse the delivered price', () => {
  const [oldVariant] = variants([record({ packaging: '500g' })]);
  const updated = variants([record({ packaging: '1kg', price: '9.25' })]);
  assert.equal(oldVariant.variantId, updated[0].variantId);
  const sales = [{
    customerId: 'one', tripId: 'trip', sheetId: 'sheet', issuedAt: '2026-01-01T00:00:00Z', linePosition: 0,
    catalogVariantId: oldVariant.variantId, productName: oldVariant.product, brand: oldVariant.brand,
    spec: '500克', unit: oldVariant.unit, receivedQuantity: 2, unitPriceCents: 501, deliveryCompleted: true,
  }];
  assert.equal(priceFor(line(), [oldVariant], 'one', sales).priceSource, 'customer_history');
  const current = priceFor(line(), updated, 'one', sales);
  assert.deepEqual([current.price, current.priceSource], ['9.25', 'catalog']);
});

test('catalog crosses soft spec slots but locks weight, flavor and unit hard slots', () => {
  const rows = variants([
    record({ code: 'Q1', original: '安井锁鲜鱼豆腐240g', brand: '安井', product: '锁鲜鱼豆腐', packaging: '240g',
      unit: '箱', price: '88' }),
    record({ code: 'Q2', original: '安井包心鱼豆腐2.5kg', brand: '安井', product: '包心鱼豆腐', packaging: '2.5kg',
      unit: '箱', price: '150' }),
    record({ code: 'Q3', original: '某厂尊宴羔羊肉片400g', brand: '某厂', product: '尊宴羔羊肉片', packaging: '400g',
      unit: '箱', price: '100' }),
    record({ code: 'Q3', variant: '2', original: '某厂尊宴羔羊肉片1kg', brand: '某厂', product: '尊宴羔羊肉片',
      packaging: '1kg', unit: '箱', price: '200' }),
    record({ code: 'Q4', original: '甲厂锁鲜鱼子福袋150g', brand: '甲厂', product: '锁鲜鱼子福袋', packaging: '150g',
      unit: '箱', price: '70' }),
    record({ code: 'Q5', original: '甲厂鱼籽福袋2.5kg', brand: '甲厂', product: '鱼籽福袋', packaging: '2.5kg',
      unit: '箱', price: '210' }),
    record({ code: 'Q6', original: '甲牌糯米烧麦1kg', brand: '甲牌', product: '糯米烧麦', packaging: '1kg',
      unit: '袋', price: '30' }),
    record({ code: 'Q7', original: '甲牌锁鲜松叶蟹味棒250g', brand: '甲牌', product: '锁鲜松叶蟹味棒', packaging: '250g',
      unit: '袋', price: '45' }),
    record({ code: 'Q8', original: '三全豆沙春卷300g', brand: '三全', product: '豆沙春卷', packaging: '300g',
      unit: '袋', price: '12' }),
    record({ code: 'Q9', original: '甲牌馄饨400g', brand: '甲牌', product: '馄饨', packaging: '400g',
      spec: '荠菜猪肉', unit: '袋', price: '20' }),
    record({ code: 'Q9', variant: '2', original: '甲牌馄饨400g', brand: '甲牌', product: '馄饨', packaging: '400g',
      spec: '香菇猪肉', unit: '袋', price: '22' }),
  ]);

  // A series modifier may sit in specification, inside the product name, or in the brand prefix.
  for (const input of [
    { brand: '安井', product: '鱼豆腐', specification: '锁鲜装' },
    { brand: '安井', product: '锁鲜装鱼豆腐' },
    { brand: '安井锁鲜装', product: '鱼豆腐' },
  ]) {
    const priced = priceFor(line(input), rows);
    assert.deepEqual([priced.product, priced.brand, priced.specification, priced.price, priced.priceSource],
      ['锁鲜鱼豆腐', '安井', '240g', '88.00', 'catalog'], JSON.stringify(input));
  }
  // A series word merged into the brand becomes part of the product name.
  const lamp = priceFor(line({ brand: '某厂尊宴', product: '羔羊肉片', specification: '1千克' }), rows);
  assert.deepEqual([lamp.product, lamp.brand, lamp.specification, lamp.price],
    ['尊宴羔羊肉片', '某厂', '1kg', '200.00']);
  const noWeight = matchCatalogItem(line({ brand: '某厂尊宴', product: '羔羊肉片' }), rows);
  assert.equal(noWeight.status, 'ambiguous');
  assert.equal(priceFor(line({ brand: '某厂尊宴', product: '羔羊肉片' }), rows).price, null);
  // Homophones may still use the soft series word to select the right package.
  const bag = priceFor(line({ brand: '甲厂', product: '鱼籽福袋', specification: '锁鲜装' }), rows);
  assert.deepEqual([bag.product, bag.specification, bag.price, matchCatalogItem(
    line({ brand: '甲厂', product: '鱼籽福袋', specification: '锁鲜装' }), rows).matchMethod],
  ['锁鲜鱼子福袋', '150g', '70.00', 'homophone']);

  // A hard weight cannot be traded for a similar one.
  assert.equal(matchCatalogItem(line({ brand: '安井', product: '鱼豆腐', specification: '500g' }), rows).status,
    'unmatched');
  const kiloOnly = rows.filter(row => row.product !== '尊宴羔羊肉片' || row.packaging === '1kg');
  assert.equal(matchCatalogItem(line({ brand: '某厂尊宴', product: '羔羊肉片', specification: '400g' }), kiloOnly)
    .status, 'unmatched');
  assert.equal(priceFor(line({ brand: '安井', product: '鱼豆腐', specification: '500g' }), rows).price, null);

  // An unknown flavor is never silently dropped.
  const spicy = matchCatalogItem(line({ brand: '安井', product: '鱼豆腐', specification: '麻辣' }), rows);
  assert.deepEqual([spicy.status, priceFor(line({ brand: '安井', product: '鱼豆腐', specification: '麻辣' }), rows).price],
    ['unmatched', null]);
  assert.equal(matchCatalogItem(line({ brand: '甲牌', product: '馄饨' }), rows).status, 'ambiguous');
  assert.equal(priceFor(line({ brand: '甲牌', product: '馄饨' }), rows).price, null);
  const flavorMismatch = priceFor(line({ brand: '甲牌', product: '馄饨', specification: '荠菜猪肉', unit: '箱' }), rows);
  assert.deepEqual([flavorMismatch.catalogStatus, flavorMismatch.price], ['unit_mismatch', null]);
  assert.match(flavorMismatch.priceHint, /库内仅记 袋 ¥20\.00/);

  // Unit mismatch always leaves the price empty with a reference hint.
  const unitMismatch = priceFor(line({ brand: '安井', product: '鱼豆腐', specification: '锁鲜装', unit: '盒' }), rows);
  assert.deepEqual([unitMismatch.catalogStatus, unitMismatch.price], ['unit_mismatch', null]);
  assert.match(unitMismatch.priceHint, /库内仅记 箱 ¥88\.00/);

  // A known brand plus a short name only suggests a choice, never a price.
  for (const [input, product] of [
    [{ brand: '甲牌', product: '烧卖' }, '糯米烧麦'],
    [{ brand: '甲牌', product: '蟹味棒', specification: '锁鲜装' }, '锁鲜松叶蟹味棒'],
  ]) {
    const match = matchCatalogItem(line({ ...input, unit: '袋' }), rows);
    assert.equal(match.status, 'ambiguous', JSON.stringify(input));
    assert.equal(match.matchMethod, 'similar');
    assert.ok(match.candidates.some(candidate => candidate.product === product));
    assert.equal(priceFor(line({ ...input, unit: '袋' }), rows).price, null);
  }
  for (const input of [
    { product: '奶香芝士棒', unit: '袋' }, { brand: '三全', product: '豆沙包', unit: '袋' },
    { brand: '乙牌', product: '玉米水饺', unit: '袋' }, { product: '新到带鱼', unit: '箱' },
    { product: '临时冻虾', unit: '箱' }, { product: '鱼丸', unit: '袋' }, { product: '虾肉', unit: '袋' },
  ]) {
    const priced = priceFor(line(input), rows);
    assert.deepEqual([priced.catalogStatus, priced.price], ['unmatched', null], JSON.stringify(input));
  }
  // Numeric specs must not swallow adjacent non-unit Chinese flavor or product words.
  assert.deepEqual(parseSpecTokens('40-50虾仁'), {
    fullDetail: '40-50虾仁', hardSpecs: ['40-50'], textSpecs: ['虾仁'], tokens: ['40-50', '虾仁'],
  });
  assert.deepEqual(parseSpecTokens('9寸披萨'), {
    fullDetail: '9寸披萨', hardSpecs: ['9寸'], textSpecs: ['披萨'], tokens: ['9寸', '披萨'],
  });
  // Parenthetical notes in catalog packaging normalize cleanly and still match the hard weight.
  const notedRows = variants([record({ code: 'N1', brand: '甲厂', product: '锁鲜鱼籽包', packaging: '240g(详情页标240克)', unit: '袋', price: '9.80' })]);
  assert.equal(notedRows[0].specification, '240g');
  const noted = priceFor(line({ brand: '甲厂', product: '鱼籽包', specification: '锁鲜装 240g', unit: '袋' }), notedRows);
  assert.deepEqual([noted.catalogStatus, noted.price], ['active', '9.80']);
  const legacyNoted = priceFor(line({ brand: '甲厂', product: '锁鲜鱼籽包', specification: '240g(详情页标240g)', unit: '袋' }), notedRows);
  assert.deepEqual([legacyNoted.catalogStatus, legacyNoted.price], ['active', '9.80']);
});

test('a reused catalog variant does not carry a remembered price across a unit or spec change', () => {
  const [box] = variants([record()]);
  const saved = {
    id: 'saved', customerId: 'one', catalogVariantId: box.variantId,
    ...customerPriceKey({ product: box.product, brand: box.brand, specification: box.specification, unit: box.unit }),
    priceCents: 9900, updatedAt: '2026-01-01T00:00:00Z',
  };
  const boxInput = line({ product: box.product, brand: box.brand, specification: box.specification, unit: '箱' });
  const remembered = priceFor(boxInput, [box], 'one', [], [saved]);
  assert.deepEqual([remembered.price, remembered.priceSource, remembered.catalogVariantId],
    ['99.00', 'customer_price', box.variantId]);

  const [bag] = variants([record({ unit: '袋', price: '13' })]);
  assert.equal(bag.variantId, box.variantId, '后台改计价单位时沿用同一规格编号');
  const bagInput = line({ product: bag.product, brand: bag.brand, specification: bag.specification, unit: '袋' });
  const bagged = priceFor(bagInput, [bag], 'one', [], [saved]);
  assert.deepEqual([bagged.unit, bagged.price, bagged.priceSource, bagged.catalogVariantId],
    ['袋', '13.00', 'catalog', bag.variantId]);

  const [resized] = variants([record({ packaging: '1kg', price: '9.25' })]);
  assert.equal(resized.variantId, box.variantId, '后台改规格时同样沿用同一规格编号');
  const resizedInput = line({ product: resized.product, brand: resized.brand, specification: '1kg', unit: '箱' });
  const sized = priceFor(resizedInput, [resized], 'one', [], [saved]);
  assert.deepEqual([sized.price, sized.priceSource], ['9.25', 'catalog']);
});

test('a saved price bound to one variant never falls back across another variant with identical fields', () => {
  const rows = variants([record(), record({ code: 'P2' })]);
  const [a, b] = rows;
  assert.notEqual(a.variantId, b.variantId);
  assert.deepEqual([a.product, a.brand, a.specification, a.unit],
    [b.product, b.brand, b.specification, b.unit], '两款规格四字段完全相同，只能靠规格编号区分');
  const savedForA = {
    id: 'saved-a', customerId: 'one', catalogVariantId: a.variantId,
    ...customerPriceKey(a), priceCents: 9900, updatedAt: '2026-01-01T00:00:00Z',
  };
  const targetB = line({ product: b.product, brand: b.brand, specification: b.specification, unit: b.unit });
  const priced = priceFor(targetB, [b], 'one', [], [savedForA]);
  assert.deepEqual([priced.price, priced.priceSource, priced.catalogVariantId],
    ['6.01', 'catalog', b.variantId], '绝不跨规格 ID 借用 A 的 ¥99 熟客价');
});

test('quoted price evidence belongs to the specified item, customer and unit', () => {
  const carrot = { products: ['香菇丸'], customers: ['甲店'], unit: '箱' };
  const duplicate = { ...carrot, customers: ['乙店'] };
  const other = { products: ['荠菜饺'], customers: ['甲店'], unit: '盒' };
  const candidates = [carrot, duplicate, other];
  const source = '甲店香菇丸2箱，八十二一箱，荠菜饺2盒按六块；乙店香菇丸3箱，90元';
  assert.equal(hasQuotedLinePrice(source, 8200, carrot, candidates), true);
  assert.equal(hasQuotedLinePrice(source, 8200, duplicate, candidates), false);
  assert.equal(hasQuotedLinePrice(source, 8200, other, candidates), false);
  assert.equal(hasQuotedLinePrice(source, 600, other, candidates), true);
  assert.equal(hasQuotedLinePrice(source, 9000, duplicate, candidates), true);
  assert.equal(hasQuotedLinePrice('甲店香菇丸要82箱', 8200, carrot), false);
  assert.equal(hasQuotedLinePrice('甲店香菇丸80元/盒', 8000, carrot), false);
});

test('totals are ignored and both price units must agree with the ordered unit', () => {
  const boxes = { products: ['临时肠'], customers: ['甲店'], unit: '箱' };
  for (const label of ['一共', '总共是', '合计为', '总计收', '共计算', '总价付', '总金额', '共收', '共要', '总共算', '一共算', '共卖']) {
    assert.deepEqual(quotedLinePrices(`甲店临时肠两箱，${label}￥80元`, boxes), [], label);
  }
  assert.deepEqual(quotedLinePrices('甲店临时肠两箱，单价40元，一共八十元', boxes), [4000]);
  const rollBoxes = { products: ['香酥卷'], unit: '箱' };
  const rollBags = { ...rollBoxes, unit: '袋' };
  const candidates = [rollBoxes, rollBags];
  assert.deepEqual(quotedLinePrices('香酥卷两箱，每袋10元', rollBoxes, candidates), []);
  assert.deepEqual(quotedLinePrices('香酥卷两箱，每袋单价10元', rollBoxes, candidates), []);
  assert.deepEqual(quotedLinePrices('香酥卷每 袋 10元/袋', rollBags, candidates), [1000]);
  for (const row of candidates) assert.deepEqual(quotedLinePrices('香酥卷每袋10元/箱', row, candidates), []);
  assert.deepEqual(quotedLinePrices('临时肠两箱，每袋10元，香酥卷两袋', rollBags, [boxes, rollBags]), []);
  const synonym = { products: ['虾丸'], unit: '件', units: ['件', '箱'] };
  assert.deepEqual(quotedLinePrices('虾丸两件，每箱120元', synonym), [12000], '件→箱归一后按箱报的价仍是原话价');
  assert.deepEqual(quotedLinePrices('虾丸两件，每件120元', synonym), [12000], '原报单位也保留');
  assert.deepEqual(quotedLinePrices('虾丸两件，每箱120元', { ...synonym, units: undefined }), [],
    '没有同义单位清单时不得跨单位取价');
});

test('the complete brand-qualified mention owns a quote ahead of a product-name suffix', () => {
  const earlier = { products: ['鱼肉丸', '禾味鱼肉丸'], customers: ['试验店'], unit: '箱' };
  const later = { products: ['水湾鱼肉丸', '鱼肉丸'], customers: ['试验店'], unit: '箱' };
  for (const text of ['试验店水湾鱼肉丸两箱每箱12元', '试验店每箱12元水湾鱼肉丸两箱']) {
    assert.equal(hasQuotedLinePrice(text, 1200, later, [earlier, later]), true);
    assert.equal(hasQuotedLinePrice(text, 1200, earlier, [earlier, later]), false);
  }
});

test('7.4-2 enforces bulk, piece and exact unit tiers without cross-tier auto-pricing', () => {
  assert.deepEqual([...bulkUnits], ['箱', '件']);
  assert.deepEqual([...pieceUnits], ['袋', '包', '盒', '个']);
  for (const unit of ['箱', '件']) assert.equal(unitTier(unit), 'bulk', unit);
  for (const unit of ['袋', '包', '盒', '个']) assert.equal(unitTier(unit), 'piece', unit);
  for (const unit of ['板', '卷', '斤', '公斤', 'kg', '提', '排', '组', '套', '桶', '']) {
    assert.equal(unitTier(unit), 'exact', unit);
  }
  assert.equal(sameUnitTier('件', '箱'), true);
  assert.equal(sameUnitTier('包', '袋'), true);
  assert.equal(sameUnitTier('个', '盒'), true);
  assert.equal(sameUnitTier('件', '袋'), false);
  assert.equal(sameUnitTier('个', '板'), false);
  assert.equal(sameUnitTier('板', '板'), true);
  assert.equal(sameUnitTier('板', '卷'), false);

  const rows = variants([
    record({ code: 'U1', original: '', brand: '安井', product: '鱼豆腐', packaging: '240g', unit: '袋', price: '10' }),
    record({ code: 'U2', original: '', brand: '三全', product: '灌汤水饺', packaging: '500g', unit: '包', price: '12' }),
    record({ code: 'U3', original: '', brand: '海欣', product: '虾滑', packaging: '1kg', unit: '箱', price: '180' }),
    record({ code: 'U4', original: '', brand: '农家', product: '活珠子', packaging: '30个/板', unit: '板', price: '37' }),
    record({ code: 'U5', original: '', brand: '大庄园', product: '羊肉卷', packaging: '2.5kg/卷', unit: '卷', price: '140' }),
    record({ code: 'U6', original: '', brand: '双规', product: '千页豆腐', packaging: '500g', unit: '袋', price: '8' }),
    record({ code: 'U6', variant: '2', original: '', brand: '双规', product: '千页豆腐', packaging: '500g', unit: '盒', price: '9' }),
    record({ code: 'U7', original: '', brand: '北禾', product: '整件鱼饼', packaging: '5kg', unit: '件', price: '110' }),
  ]);

  // 1. 整件层双向互通：1件→箱、1箱→箱、1箱→件
  const boxFromPiece = priceFor(line({ product: '虾滑', unit: '件', quantity: '1' }), rows);
  assert.deepEqual([boxFromPiece.unit, boxFromPiece.price, boxFromPiece.priceHint],
    ['箱', '180.00', '原报「件」已按「箱」匹配']);
  const exactBox = priceFor(line({ product: '虾滑', unit: '箱', quantity: '1' }), rows);
  assert.deepEqual([exactBox.unit, exactBox.price, exactBox.priceHint], ['箱', '180.00', null]);
  const jianFromBox = priceFor(line({ product: '整件鱼饼', unit: '箱', quantity: '1' }), rows);
  assert.deepEqual([jianFromBox.unit, jianFromBox.price, jianFromBox.priceHint],
    ['件', '110.00', '原报「箱」已按「件」匹配']);

  // 2. 散件层唯一互通：库内仅记袋时 1包/1个/1盒 命中袋；库内仅记包时 1袋/1个 命中包
  for (const reported of ['包', '个', '盒']) {
    const priced = priceFor(line({ product: '鱼豆腐', unit: reported, quantity: '1' }), rows);
    assert.deepEqual([priced.unit, priced.price, priced.priceSource, priced.priceHint],
      ['袋', '10.00', 'catalog', `原报「${reported}」已按「袋」匹配`], reported);
  }
  for (const reported of ['袋', '个', '盒']) {
    const priced = priceFor(line({ product: '灌汤水饺', unit: reported, quantity: '1' }), rows);
    assert.deepEqual([priced.unit, priced.price, priced.priceSource, priced.priceHint],
      ['包', '12.00', 'catalog', `原报「${reported}」已按「包」匹配`], reported);
  }

  // 3. 散件多规格防呆：同时在售袋与盒时，报 1个 / 1包 绝不自动配价
  for (const reported of ['个', '包']) {
    const blocked = priceFor(line({ product: '千页豆腐', unit: reported, quantity: '1' }), rows);
    assert.deepEqual([blocked.unit, blocked.catalogStatus, blocked.price], [reported, 'unit_mismatch', null], reported);
    assert.equal(blocked.priceHint, '库内仅记 袋 ¥8.00 / 盒 ¥9.00');
  }

  // 4. 独立计量层防呆：活珠子（板）、羊肉卷（卷）、计重/集合单位绝不泛化
  for (const [product, reported] of [
    ['活珠子', '个'], ['活珠子', '袋'], ['羊肉卷', '个'], ['羊肉卷', '袋'],
    ['鱼豆腐', '斤'], ['鱼豆腐', 'kg'], ['鱼豆腐', '提'], ['鱼豆腐', '排'], ['鱼豆腐', '组'], ['鱼豆腐', '套'],
    ['虾滑', '斤'], ['虾滑', '板'],
  ]) {
    const blocked = priceFor(line({ product, unit: reported, quantity: '1' }), rows);
    assert.deepEqual([blocked.unit, blocked.catalogStatus, blocked.price], [reported, 'unit_mismatch', null],
      `${product} / ${reported}`);
  }
  assert.equal(priceFor(line({ product: '活珠子', unit: '板', quantity: '1' }), rows).price, '37.00');
  assert.equal(priceFor(line({ product: '羊肉卷', unit: '卷', quantity: '1' }), rows).price, '140.00');

  // 5. 跨层防呆：整件报散件库、散件报整件库必须留空并给出清晰跨层提示
  for (const reported of ['件', '箱']) {
    const blocked = priceFor(line({ product: '鱼豆腐', unit: reported, quantity: '1' }), rows);
    assert.deepEqual([blocked.unit, blocked.catalogStatus, blocked.price, blocked.priceHint],
      [reported, 'unit_mismatch', null, `原报整件「${reported}」 · 库内仅记 袋 ¥10.00`], reported);
  }
  for (const reported of ['袋', '包', '盒', '个']) {
    const blocked = priceFor(line({ product: '虾滑', unit: reported, quantity: '1' }), rows);
    assert.deepEqual([blocked.unit, blocked.catalogStatus, blocked.price, blocked.priceHint],
      [reported, 'unit_mismatch', null, `原报散件「${reported}」 · 库内仅记 箱 ¥180.00`], reported);
  }

  // 6. 熟客记忆消歧：同散件层互通，跨层绝不套价
  const multiSausage = variants([
    record({ code: 'M1', original: '', brand: '安井', product: '开花肠', packaging: '2.5kg', unit: '袋', price: '60' }),
    record({ code: 'M2', original: '', brand: '海欣', product: '开花肠', packaging: '1kg', unit: '袋', price: '51' }),
  ]);
  const regularBag = {
    id: 'reg-bag', customerId: 'cust-1', catalogVariantId: multiSausage[0].variantId,
    ...customerPriceKey(multiSausage[0]), priceCents: 5500, updatedAt: '2026-01-01T00:00:00Z',
  };
  const bagOrder = line({ product: '开花肠', unit: '包', quantity: '2' });
  const rawAmbiguous = matchCatalogItem(bagOrder, multiSausage);
  assert.equal(rawAmbiguous.status, 'ambiguous');
  const resolvedPiece = disambiguateCatalogMatch(bagOrder, rawAmbiguous, 'cust-1', [], [regularBag]);
  assert.deepEqual([resolvedPiece.status, resolvedPiece.variant?.variantId, resolvedPiece.unitSynonym],
    ['active', multiSausage[0].variantId, { from: '包', to: '袋' }]);
  const pricedPiece = resolveCatalogAutoPrice(bagOrder, resolvedPiece, 'cust-1', [], [regularBag]);
  assert.deepEqual([pricedPiece.unit, pricedPiece.price, pricedPiece.priceSource, pricedPiece.priceHint],
    ['袋', '55.00', 'customer_price', '原报「包」已按「袋」匹配 · 按熟客常买款匹配']);
  const crossTierOrder = line({ product: '开花肠', unit: '件', quantity: '1' });
  const crossAmbiguous = matchCatalogItem(crossTierOrder, multiSausage);
  assert.equal(disambiguateCatalogMatch(crossTierOrder, crossAmbiguous, 'cust-1', [], [regularBag]), crossAmbiguous);

  // 7. 库外熟客价：件存箱中、箱存件中；库外散件不跨字面强合、绝不跨层
  const extLine = line({ product: '自制丸子', brand: '', specification: '2kg', unit: '件' });
  const extByJian = {
    id: 'ext-jian', customerId: 'cust-1', catalogVariantId: null,
    ...customerPriceKey(extLine), priceCents: 9600, updatedAt: '2026-01-01T00:00:00Z',
  };
  const extBoxHit = priceFor({ ...extLine, unit: '箱' }, rows, 'cust-1', [], [extByJian]);
  assert.deepEqual([extBoxHit.price, extBoxHit.priceSource], ['96.00', 'customer_price']);
  assert.equal(priceFor({ ...extLine, unit: '袋' }, rows, 'cust-1', [], [extByJian]).price, null);
  const extByBag = {
    id: 'ext-bag', customerId: 'cust-1', catalogVariantId: null,
    ...customerPriceKey({ ...extLine, unit: '袋' }), priceCents: 1800, updatedAt: '2026-01-01T00:00:00Z',
  };
  assert.equal(priceFor({ ...extLine, unit: '盒' }, rows, 'cust-1', [], [extByBag]).price, null);
  assert.equal(priceFor({ ...extLine, unit: '箱' }, rows, 'cust-1', [], [extByBag]).price, null);

  // 8. 历史已送达成交价：bulk 层 件 ↔ 箱 互通，绝不跨层
  const deliveredJian = [{
    customerId: 'cust-1', tripId: 't1', sheetId: 's1', issuedAt: '2026-01-01T00:00:00Z', linePosition: 0,
    catalogVariantId: rows[2].variantId, productName: rows[2].product, brand: rows[2].brand,
    spec: rows[2].specification, unit: '件', receivedQuantity: 1, deliveryCompleted: true, unitPriceCents: 17200,
  }];
  assert.equal(lookupDeliveredPrice(deliveredJian, 'cust-1', {
    catalogVariantId: rows[2].variantId, productName: rows[2].product, brand: rows[2].brand,
    spec: rows[2].specification, unit: '箱',
  }).unitPriceCents, 17200);
  assert.equal(lookupDeliveredPrice(deliveredJian, 'cust-1', {
    catalogVariantId: rows[2].variantId, productName: rows[2].product, brand: rows[2].brand,
    spec: rows[2].specification, unit: '袋',
  }).status, 'no_match');
});

test('7.4-3 unit_mismatch branch falls back to explicit customer_prices while keeping spoken/manual priority and discontinued safety', () => {
  const rows = variants([
    record({ code: 'P1', original: '', brand: '安井', product: '鱼豆腐', packaging: '2.5kg', unit: '袋', price: '35' }),
    record({ code: 'P2', original: '', brand: '旧牌', product: '停售丸', packaging: '1kg', unit: '袋', price: '20', status: '已下架' }),
  ]);
  const orderJian = line({ product: '鱼豆腐', brand: '', specification: '', unit: '件', quantity: '2' });
  const regularJian = {
    id: 'reg-fish-jian', customerId: 'cust-hw', catalogVariantId: null,
    ...customerPriceKey(orderJian), priceCents: 16800, updatedAt: '2026-12-01T00:00:00Z',
  };

  // 库内仅有 袋，客户报 件 落入 unit_mismatch，但该客户对 (鱼豆腐, unit='件') 存有显式熟客价 -> 自动带出 customer_price。
  const matched = priceFor(orderJian, rows, 'cust-hw', [], [regularJian]);
  assert.equal(matched.catalogStatus, 'unit_mismatch');
  assert.equal(matched.price, '168.00');
  assert.equal(matched.priceSource, 'customer_price');

  // 整件层 件 ↔ 箱 互通：存 件 报 箱 也命中同一熟客价，但绝不跨层套到 袋。
  const matchedBox = priceFor({ ...orderJian, unit: '箱' }, rows, 'cust-hw', [], [regularJian]);
  assert.equal(matchedBox.catalogStatus, 'unit_mismatch');
  assert.equal(matchedBox.price, '168.00');
  assert.equal(matchedBox.priceSource, 'customer_price');

  const bagOrder = priceFor({ ...orderJian, unit: '袋' }, rows, 'cust-hw', [], [regularJian]);
  assert.equal(bagOrder.price, '35.00');
  assert.equal(bagOrder.priceSource, 'catalog');

  // 原话报价与手改价仍严格高于显式熟客价。
  const spoken = priceFor({ ...orderJian, price: '175', priceSource: 'spoken' }, rows, 'cust-hw', [], [regularJian]);
  assert.equal(spoken.price, '175');
  assert.equal(spoken.priceSource, 'spoken');

  // 下架商品即使有库外熟客价，仍保留下架警告且不自动带价。
  const stoppedOrder = line({ product: '停售丸', brand: '', specification: '', unit: '件', quantity: '1' });
  const stoppedRegular = {
    id: 'reg-stopped', customerId: 'cust-hw', catalogVariantId: null,
    ...customerPriceKey(stoppedOrder), priceCents: 9000, updatedAt: '2026-12-01T00:00:00Z',
  };
  const stopped = priceFor(stoppedOrder, rows, 'cust-hw', [], [stoppedRegular]);
  assert.equal(stopped.catalogStatus, 'discontinued');
  assert.equal(stopped.price, null);
  assert.match(stopped.priceHint, /已下架/);
});

test('7.4-fix R3-P0-4 quotedLinePrices recognizes independent measures (套/排/串/罐/听/根/片/kg) and guards kg boundaries', () => {
  const springRollBag = { products: ['春卷'], customers: ['甲店'], unit: '袋', units: ['包', '袋'] };
  for (const source of [
    '甲店春卷 1 包，每套 60 元',
    '甲店春卷 1 包，60元/套',
    '甲店春卷 1 包，60块一套',
    '甲店春卷 1 包，60元1套',
    '甲店春卷 1 包，60块钱一套',
    '甲店春卷 1 包，八十二一套',
    '甲店春卷 1 包，每排 50 元',
    '甲店春卷 1 包，50块一排',
    '甲店春卷 1 包，每串 15 元',
    '甲店春卷 1 包，每罐 25 元',
    '甲店春卷 1 包，每听 8 元',
    '甲店春卷 1 包，每根 5 元',
    '甲店春卷 1 包，每片 3 元',
    '甲店春卷 1 包，每kg 30 元',
    '甲店春卷 1 包，每KG 30 元',
    '甲店春卷 1 包，30元/kg',
    '甲店春卷 1 包，30块一kg',
  ]) {
    assert.deepEqual(quotedLinePrices(source, springRollBag), [], `跨单位报价不得放行给袋装行: ${source}`);
  }

  const giftSet = { products: ['礼盒'], customers: ['甲店'], unit: '套' };
  for (const [source, expected] of [
    ['甲店礼盒 1 套，每套 60 元', [6000]],
    ['甲店礼盒 1 套，60元/套', [6000]],
    ['甲店礼盒 1 套，60块一套', [6000]],
    ['甲店礼盒 1 套，60块钱一套', [6000]],
    ['甲店礼盒 1 套，八十二一套', [8200]],
    ['甲店礼盒 1 套，每排 60 元', []],
  ]) {
    assert.deepEqual(quotedLinePrices(source, giftSet), expected, source);
  }

  for (const [unit, source, expected] of [
    ['排', '甲店酸奶 1 排，每排 50 元', [5000]],
    ['排', '甲店酸奶 1 排，50块一排', [5000]],
    ['串', '甲店烤串 1 串，每串 15 元', [1500]],
    ['罐', '甲店午餐肉 1 罐，每罐 25 元', [2500]],
    ['听', '甲店饮料 1 听，每听 8 元', [800]],
    ['根', '甲店烤肠 1 根，每根 5 元', [500]],
    ['片', '甲店芝士 1 片，每片 3 元', [300]],
    ['kg', '甲店牛肉 1 kg，每kg 30 元', [3000]],
    ['kg', '甲店牛肉 1 kg，每KG 30 元', [3000]],
    ['kg', '甲店牛肉 1 kg，30元/kg', [3000]],
    ['kg', '甲店牛肉 1 kg，30块一kg', [3000]],
  ]) {
    const product = source.match(/^甲店(.+?)\s+1/)?.[1] ?? '测试货';
    assert.deepEqual(quotedLinePrices(source, { products: [product], customers: ['甲店'], unit }), expected, source);
  }

  // kg 边界防误匹配：英文词前缀（如 kga）不得被当作 kg 计价单位
  const beefKg = { products: ['牛肉'], customers: ['甲店'], unit: 'kg' };
  assert.deepEqual(quotedLinePrices('甲店牛肉 1 kg，30/kga', beefKg), []);
  assert.deepEqual(quotedLinePrices('甲店牛肉 1 kg，30/kg', beefKg), [3000]);
  assert.deepEqual(quotedLinePrices('甲店牛肉 1 kg，每kga 30', beefKg), []);
  assert.deepEqual(quotedLinePrices('甲店牛肉 1 kg，每kg 30', beefKg), [3000]);
});

test('7.4-fix R4-P0-2 quotedLinePrices resolves closer customer and spec before unit filtering', () => {
  // 1. 跨店错单位行不得出局后把乙店报价串给甲店
  const jia = { products: ['春卷'], customers: ['甲店'], unit: '袋' };
  const yiWrongUnit = { products: ['春卷'], customers: ['乙店'], unit: '件' };
  const crossStoreSource = '甲店春卷 1 袋，乙店春卷 1 袋，每袋 60 元';
  assert.deepEqual(quotedLinePrices(crossStoreSource, jia, [jia, yiWrongUnit]), [],
    '乙店因单位不匹配出局时，其报价绝不得转嫁给甲店');
  assert.deepEqual(quotedLinePrices(crossStoreSource, yiWrongUnit, [jia, yiWrongUnit]), []);

  // 2. 同店更近规格的错单位行同样阻断串价给更远规格行
  const spec500 = { products: ['春卷'], customers: ['甲店'], specifications: ['500g'], unit: '袋' };
  const spec1kgWrongUnit = { products: ['春卷'], customers: ['甲店'], specifications: ['1kg'], unit: '件' };
  const crossSpecSource = '甲店春卷500g 1 袋，春卷1kg 1 袋，每袋 60 元';
  assert.deepEqual(quotedLinePrices(crossSpecSource, spec500, [spec500, spec1kgWrongUnit]), [],
    '1kg 行单位不匹配时，其报价绝不得转嫁给 500g 行');

  // 3. 正向保底：同客户同品名同规格双单位行各自命中各自报价
  const boxRow = { products: ['水饺'], customers: ['小李'], specifications: ['500g', '安井'], unit: '箱' };
  const bagRow = { products: ['水饺'], customers: ['小李'], specifications: ['500g', '安井'], unit: '袋' };
  const dualUnitSource = '小李要安井水饺500g，3箱每箱80元，再要同款3袋每袋20元';
  assert.deepEqual(quotedLinePrices(dualUnitSource, boxRow, [boxRow, bagRow]), [8000]);
  assert.deepEqual(quotedLinePrices(dualUnitSource, bagRow, [boxRow, bagRow]), [2000]);

  // 4. 正向保底：两店各自报独立单价时各自命中
  const yiBag = { products: ['春卷'], customers: ['乙店'], unit: '袋' };
  const bothQuoted = '甲店春卷 1 袋每袋 50 元，乙店春卷 1 袋每袋 60 元';
  assert.deepEqual(quotedLinePrices(bothQuoted, jia, [jia, yiBag]), [5000]);
  assert.deepEqual(quotedLinePrices(bothQuoted, yiBag, [jia, yiBag]), [6000]);
});

test('7.4-fix R4-P0-5 quotedLinePrices supports colons after leading unit and price labels', () => {
  const springRollBag = { products: ['春卷'], customers: ['甲店'], unit: '袋', units: ['包', '袋'] };
  for (const source of [
    '甲店春卷 1 包，每套：60元',
    '甲店春卷 1 包，每套: 60元',
    '甲店春卷 1 包，每套:60元',
    '甲店春卷 1 包，每排：50元',
    '甲店春卷 1 包，每kg：30元',
    '甲店春卷 1 包，每箱：80元',
  ]) {
    assert.deepEqual(quotedLinePrices(source, springRollBag), [], `带冒号跨单位报价不得放行给袋装行: ${source}`);
  }

  const giftSet = { products: ['礼盒'], customers: ['甲店'], unit: '套' };
  for (const [source, expected] of [
    ['甲店礼盒 1 套，每套：60元', [6000]],
    ['甲店礼盒 1 套，每套: 60元', [6000]],
    ['甲店礼盒 1 套，每套:60元', [6000]],
    ['甲店礼盒 1 套，单价：60', [6000]],
  ]) {
    assert.deepEqual(quotedLinePrices(source, giftSet), expected, source);
  }

  assert.deepEqual(quotedLinePrices('甲店酸奶 1 排，每排：50元', { products: ['酸奶'], customers: ['甲店'], unit: '排' }), [5000]);
  assert.deepEqual(quotedLinePrices('甲店牛肉 1 kg，每kg：30元', { products: ['牛肉'], customers: ['甲店'], unit: 'kg' }), [3000]);
  assert.deepEqual(quotedLinePrices('甲店水饺 1 箱，每箱: 80元', { products: ['水饺'], customers: ['甲店'], unit: '箱' }), [8000]);
});

test('7.4-fix R5-P0-2 quotedLinePrices normalizes specifications via normalizeCatalogSpec and guards numeric boundaries', () => {
  const row500g = { products: ['春卷'], customers: ['甲店'], specifications: ['500g'], unit: '袋' };
  const row1kg = { products: ['春卷'], customers: ['甲店'], specifications: ['1kg'], unit: '袋' };
  const row1500g = { products: ['春卷'], customers: ['甲店'], specifications: ['1500g'], unit: '袋' };

  // 1. 中文重量等价写法（1公斤/1千克 -> 1kg、500克 -> 500g、空格与全半角）统一归属最近规格行
  for (const source of [
    '甲店春卷500g 1袋，春卷1公斤 2袋，每袋60元',
    '甲店春卷500克 1袋，春卷1千克 2袋，每袋60元',
    '甲店春卷500 g 1袋，春卷1 公斤 2袋，每袋60元',
  ]) {
    assert.deepEqual(quotedLinePrices(source, row500g, [row500g, row1kg]), [], `500g 行不得抢走 1公斤/1千克 报价: ${source}`);
    assert.deepEqual(quotedLinePrices(source, row1kg, [row500g, row1kg]), [6000], `1kg 行应命中 1公斤/1千克 报价: ${source}`);
  }

  // 反向顺序：500克在后时 500g 行命中，1kg 行不串价
  const revSource = '甲店春卷1千克 1袋，春卷500克 2袋，每袋60元';
  assert.deepEqual(quotedLinePrices(revSource, row1kg, [row1kg, row500g]), []);
  assert.deepEqual(quotedLinePrices(revSource, row500g, [row1kg, row500g]), [6000]);

  // 2. 数值规格边界：500g 不得命中 1500g 尾部
  const numSource = '甲店春卷500g 1袋，春卷1500g 2袋，每袋60元';
  assert.deepEqual(quotedLinePrices(numSource, row500g, [row500g, row1500g]), []);
  assert.deepEqual(quotedLinePrices(numSource, row1500g, [row500g, row1500g]), [6000]);

  const numRevSource = '甲店春卷1500g 1袋，春卷500g 2袋，每袋60元';
  assert.deepEqual(quotedLinePrices(numRevSource, row1500g, [row1500g, row500g]), []);
  assert.deepEqual(quotedLinePrices(numRevSource, row500g, [row1500g, row500g]), [6000]);
});

test('7.4-fix R5-P0-4 quotedLinePrices supports approximate modifiers after price labels and colons', () => {
  const springRollBag = { products: ['春卷'], customers: ['甲店'], unit: '袋', units: ['包', '袋'] };
  for (const source of [
    '甲店春卷2包，每套：约60元',
    '甲店春卷2包，每套: 大约60元',
    '甲店春卷2包，每套大概60元',
    '甲店春卷2包，每箱大概80元',
  ]) {
    assert.deepEqual(quotedLinePrices(source, springRollBag), [], `带约数修饰词的跨单位报价不得放行给袋装行: ${source}`);
  }

  const giftSet = { products: ['礼盒'], customers: ['甲店'], unit: '套' };
  for (const source of [
    '甲店礼盒2套，每套：约60元',
    '甲店礼盒2套，每套: 大概60元',
    '甲店礼盒2套，每套大约60元',
    '甲店礼盒2套，单价改到约60元',
  ]) {
    assert.deepEqual(quotedLinePrices(source, giftSet), [6000], `同单位带约数报价应放行: ${source}`);
  }

  assert.deepEqual(
    quotedLinePrices('甲店水饺2箱，每箱大概80元', { products: ['水饺'], customers: ['甲店'], unit: '箱' }),
    [8000],
  );
});

test('7.4-fix R5-P0-5 quotedLinePrices rejects order total labels (总共需要/一共需要/共需/总共要) while keeping unit quotes', () => {
  const springRollBag = { products: ['春卷'], customers: ['甲店'], unit: '袋' };
  for (const source of [
    '甲店春卷2袋，总共需要60元',
    '甲店春卷2袋，一共需要60元',
    '甲店春卷2袋，共需60元',
    '甲店春卷2袋，总共要约60元',
    '甲店春卷2袋，一共要：大概60元',
    '甲店春卷2袋，共得60元',
  ]) {
    assert.deepEqual(quotedLinePrices(source, springRollBag), [], `整单总价标签不得当作单价放行: ${source}`);
  }

  for (const source of [
    '甲店春卷2袋，总共2袋，每袋30元',
    '甲店春卷2袋，一共2袋，单价30元',
    '甲店春卷共2袋，每袋30元',
  ]) {
    assert.deepEqual(quotedLinePrices(source, springRollBag), [3000], `显式单价报价应正常放行: ${source}`);
  }
});

test('7.4-fix R6-P0-3 quotedLinePrices prefers current comma clause for leading quotes before specs and customers', () => {
  const row500g = { products: ['春卷'], customers: ['甲店'], specifications: ['500g'], unit: '袋' };
  const row1kg = { products: ['春卷'], customers: ['甲店'], specifications: ['1kg'], unit: '袋' };
  const row1500g = { products: ['春卷'], customers: ['甲店'], specifications: ['1500g'], unit: '袋' };
  const yiRoll = { products: ['春卷'], customers: ['乙店'], specifications: [''], unit: '袋' };

  // 1. 报价写在规格前（同逗号子句内）：前句 500g 不得跨逗号抢走后句 1kg / 1500g 的前置报价
  const lead1kg = '甲店春卷500g 1袋，60元一袋的1公斤要2袋';
  assert.deepEqual(quotedLinePrices(lead1kg, row500g, [row500g, row1kg]), []);
  assert.deepEqual(quotedLinePrices(lead1kg, row1kg, [row500g, row1kg]), [6000]);

  const lead1500g = '甲店春卷500g 1袋，60元一袋的1500g要2袋';
  assert.deepEqual(quotedLinePrices(lead1500g, row500g, [row500g, row1500g]), []);
  assert.deepEqual(quotedLinePrices(lead1500g, row1500g, [row500g, row1500g]), [6000]);

  // 2. 报价写在客户名前（同逗号子句内）：甲店不得跨逗号抢走乙店的前置报价
  const leadCustomer = '甲店春卷500g 1袋，60元一袋的乙店春卷要2袋';
  assert.deepEqual(quotedLinePrices(leadCustomer, row500g, [row500g, yiRoll]), []);
  assert.deepEqual(quotedLinePrices(leadCustomer, yiRoll, [row500g, yiRoll]), [6000]);

  // 3. 正向不回退：逗号后置报价正常归属紧邻前句规格
  const trailingFirst = '甲店春卷500g 1袋，每袋60元，春卷1公斤 2袋';
  assert.deepEqual(quotedLinePrices(trailingFirst, row500g, [row500g, row1kg]), [6000]);
  assert.deepEqual(quotedLinePrices(trailingFirst, row1kg, [row500g, row1kg]), []);

  const trailingSecond = '甲店春卷500g 1袋，春卷1公斤 2袋，每袋60元';
  assert.deepEqual(quotedLinePrices(trailingSecond, row500g, [row500g, row1kg]), []);
  assert.deepEqual(quotedLinePrices(trailingSecond, row1kg, [row500g, row1kg]), [6000]);
});

test('7.4-fix R6-P0-4 quotedLinePrices rejects order totals with interposed quantity and measure while keeping unit quotes', () => {
  const springRollBag = { products: ['春卷'], customers: ['甲店'], unit: '袋' };
  const springRollBox = { products: ['春卷'], customers: ['甲店'], unit: '箱' };

  for (const [source, row] of [
    ['甲店春卷500g 2袋，总共2袋60元', springRollBag],
    ['甲店春卷2袋，一共2袋收60元', springRollBag],
    ['甲店春卷2袋，合计2袋约60元', springRollBag],
    ['甲店春卷2袋，共2袋要60元', springRollBag],
    ['甲店春卷2箱，总共2箱共160元', springRollBox],
  ]) {
    assert.deepEqual(quotedLinePrices(source, row), [], `夹带数量单位的总价不得当作单价: ${source}`);
  }

  for (const source of [
    '甲店春卷2袋，总共2袋，每袋30元',
    '甲店春卷2袋，一共2袋，单价30元',
    '甲店春卷2袋，总共2袋每袋30元',
    '甲店春卷2袋，总共2袋30元/袋',
    '甲店春卷2袋，共2袋，每袋30元',
  ]) {
    assert.deepEqual(quotedLinePrices(source, springRollBag), [3000], `显式单价不得被总价规则误杀: ${source}`);
  }
});

test('7.4-fix R6-P0-5 quotedLinePrices recognizes particle 的 and colloquial price nouns in leading unit quotes', () => {
  const springRollBag = { products: ['春卷'], customers: ['甲店'], unit: '袋', units: ['包', '袋'] };
  for (const source of [
    '甲店春卷500g 2包，每套的价格约60元',
    '甲店春卷500g 2包，每套的单价：60元',
    '甲店春卷500g 2包，每套的价钱是60元',
    '甲店春卷500g 2包，每套价60元',
  ]) {
    assert.deepEqual(quotedLinePrices(source, springRollBag), [], `异单位带「的/价钱/价」前置报价不得放行给袋装行: ${source}`);
  }

  const giftSet = { products: ['礼盒'], customers: ['甲店'], unit: '套' };
  for (const source of [
    '甲店礼盒2套，每套的价格约60元',
    '甲店礼盒2套，每套的单价：60元',
    '甲店礼盒2套，每套的价钱是60元',
    '甲店礼盒2套，每套价60元',
  ]) {
    assert.deepEqual(quotedLinePrices(source, giftSet), [6000], `同单位带「的/价钱/价」前置报价应放行: ${source}`);
  }
});

test('7.4-fix R7-P0-1 restricts clauseAfter preemption to adnominal modifiers so trailing appended items do not steal earlier quotes', () => {
  const springRoll500 = { products: ['春卷'], customers: ['甲店'], specifications: ['500g'], unit: '袋' };
  const springRoll1kg = { products: ['春卷'], customers: ['甲店'], specifications: ['1kg'], unit: '袋' };
  const yiSpringRoll = { products: ['春卷'], customers: ['乙店'], specifications: [''], unit: '袋' };
  const dumpling = { products: ['水饺'], customers: ['甲店'], specifications: [''], unit: '袋' };

  // 1. 回归拦截：逗号后置单价紧跟并列追加新货（另加/再加/还有/外加），绝不得被后置新货抢走
  for (const source of [
    '甲店春卷500g 1袋，每袋60元另加水饺2袋',
    '甲店春卷500g 1袋，每袋60元再加水饺2袋',
    '甲店春卷500g 1袋，每袋60元还有水饺2袋',
  ]) {
    assert.deepEqual(quotedLinePrices(source, springRoll500, [springRoll500, dumpling]), [6000], source);
    assert.deepEqual(quotedLinePrices(source, dumpling, [springRoll500, dumpling]), [], source);
  }

  // 2. 同类扩展拦截：后置追加同品不同规格、后置追加其他门店
  const appendSpec = '甲店春卷500g 1袋，每袋60元另加1公斤2袋';
  assert.deepEqual(quotedLinePrices(appendSpec, springRoll500, [springRoll500, springRoll1kg]), [6000]);
  assert.deepEqual(quotedLinePrices(appendSpec, springRoll1kg, [springRoll500, springRoll1kg]), []);

  const appendCustomer = '甲店春卷500g 1袋，每袋60元另加乙店春卷2袋';
  assert.deepEqual(quotedLinePrices(appendCustomer, springRoll500, [springRoll500, yiSpringRoll]), [6000]);
  assert.deepEqual(quotedLinePrices(appendCustomer, yiSpringRoll, [springRoll500, yiSpringRoll]), []);

  // 3. 前置定语正向对照：60元一袋的... / 每袋60元的... 保持归属后置中心语，且不被其后追加货抢走
  const adnom1kg = '甲店春卷500g 1袋，60元一袋的1公斤要2袋';
  assert.deepEqual(quotedLinePrices(adnom1kg, springRoll500, [springRoll500, springRoll1kg]), []);
  assert.deepEqual(quotedLinePrices(adnom1kg, springRoll1kg, [springRoll500, springRoll1kg]), [6000]);

  const adnom1kgPlusAppend = '甲店春卷500g 1袋，60元一袋的1公斤要2袋另加水饺2袋';
  assert.deepEqual(quotedLinePrices(adnom1kgPlusAppend, springRoll500, [springRoll500, springRoll1kg, dumpling]), []);
  assert.deepEqual(quotedLinePrices(adnom1kgPlusAppend, springRoll1kg, [springRoll500, springRoll1kg, dumpling]), [6000]);
  assert.deepEqual(quotedLinePrices(adnom1kgPlusAppend, dumpling, [springRoll500, springRoll1kg, dumpling]), []);

  const adnomCustomer = '甲店春卷500g 1袋，60元一袋的乙店春卷要2袋';
  assert.deepEqual(quotedLinePrices(adnomCustomer, springRoll500, [springRoll500, yiSpringRoll]), []);
  assert.deepEqual(quotedLinePrices(adnomCustomer, yiSpringRoll, [springRoll500, yiSpringRoll]), [6000]);

  const adnomProduct = '甲店春卷500g 1袋，60元一袋的水饺要2袋';
  assert.deepEqual(quotedLinePrices(adnomProduct, springRoll500, [springRoll500, dumpling]), []);
  assert.deepEqual(quotedLinePrices(adnomProduct, dumpling, [springRoll500, dumpling]), [6000]);

  const adnomLeadingPre = '甲店春卷500g 1袋，每袋60元的1公斤要2袋';
  assert.deepEqual(quotedLinePrices(adnomLeadingPre, springRoll500, [springRoll500, springRoll1kg]), []);
  assert.deepEqual(quotedLinePrices(adnomLeadingPre, springRoll1kg, [springRoll500, springRoll1kg]), [6000]);

  // 4. 既有无前文品名句式对照保持不变
  const earlierFish = { products: ['鱼肉丸', '禾味鱼肉丸'], customers: ['试验店'], unit: '箱' };
  const laterFish = { products: ['水湾鱼肉丸', '鱼肉丸'], customers: ['试验店'], unit: '箱' };
  assert.deepEqual(quotedLinePrices('试验店每箱12元水湾鱼肉丸两箱', laterFish, [earlierFish, laterFish]), [1200]);
  assert.deepEqual(quotedLinePrices('试验店每箱12元水湾鱼肉丸两箱', earlierFish, [earlierFish, laterFish]), []);
});

test('7.4-fix R7-P0-2 rejects colloquial combined-total phrases while keeping explicit unit quotes', () => {
  const springRollBag = { products: ['春卷'], customers: ['甲店'], unit: '袋' };

  // 1. 反向拦截：口语合价短语一律不得当作单价放行
  for (const source of [
    '甲店春卷500g 2袋，2袋合起来60元',
    '甲店春卷2袋，2袋加起来60元',
    '甲店春卷2袋，合并收60元',
    '甲店春卷2袋，合共60元',
    '甲店春卷2袋，统共约60元',
    '甲店春卷2袋，拢共60元',
    '甲店春卷2袋，总共2袋合起来60元',
    '甲店春卷2袋，2袋合在一起算60元',
    '甲店春卷2袋，2袋合并计60元',
  ]) {
    assert.deepEqual(quotedLinePrices(source, springRollBag), [], `口语合价短语不得当作单价: ${source}`);
  }

  // 2. 正向放行：后接显式单价（每袋 / 单价 / 元/袋）不被合价词表误杀
  for (const source of [
    '甲店春卷2袋，2袋合起来，每袋30元',
    '甲店春卷2袋，2袋加起来，单价30元',
    '甲店春卷2袋，2袋合起来30元/袋',
  ]) {
    assert.deepEqual(quotedLinePrices(source, springRollBag), [3000], `显式单价应正常放行: ${source}`);
  }
});

test('7.4-fix R7-P0-3 recognizes preposition leading unit pricing (按/以+单位+计价/算/收费) and blocks negated quotes', () => {
  const springRollBag = { products: ['春卷'], customers: ['甲店'], unit: '袋', units: ['包', '袋'] };
  const giftSet = { products: ['礼盒'], customers: ['甲店'], unit: '套' };
  const dumplingBox = { products: ['荠菜饺'], customers: ['甲店'], unit: '盒' };

  // 1. 反向拦截（异单位行）：按/以 + 异单位 + 计价/算/收费/报价 不得穿透袋装行
  for (const source of [
    '甲店春卷500g 2袋，按套计价60元',
    '甲店春卷500g 2袋，按套算60元',
    '甲店春卷500g 2袋，按箱计价：60元',
    '甲店春卷500g 2袋，以件收费约60元',
    '甲店春卷500g 2袋，按每套报价60元',
  ]) {
    assert.deepEqual(quotedLinePrices(source, springRollBag), [], `异单位介词计价不得放行给袋装行: ${source}`);
  }

  // 2. 正向放行（同单位行）与既有「按六块」不误伤
  for (const [source, row, expected] of [
    ['甲店礼盒2套，按套计价60元', giftSet, [6000]],
    ['甲店礼盒2套，按套算60元', giftSet, [6000]],
    ['甲店礼盒2套，以套收费约60元', giftSet, [6000]],
    ['甲店礼盒2套，按每套报价60元', giftSet, [6000]],
    ['甲店春卷2袋，按袋计价8元', springRollBag, [800]],
    ['甲店荠菜饺2盒按六块', dumplingBox, [600]],
  ]) {
    assert.deepEqual(quotedLinePrices(source, row), expected, `同单位介词计价应正常放行: ${source}`);
  }

  // 3. 否定报价拦截：不要按套计价 / 不按套算 / 别以套收费 一律拦截
  for (const source of [
    '甲店礼盒2套，不要按套计价60元',
    '甲店礼盒2套，不按套算60元',
    '甲店礼盒2套，别以套收费60元',
    '甲店礼盒2套，不要按60元',
  ]) {
    assert.deepEqual(quotedLinePrices(source, giftSet), [], `否定报价不得放行: ${source}`);
  }
});

test('7.4-fix R7-P0-5 supports semicolon-delimited omitted-product quotes while isolating stores and strong boundaries', () => {
  const row500 = { products: ['春卷'], customers: ['甲店'], specifications: ['500g'], unit: '袋', requireProductMention: true };
  const row1kg = { products: ['春卷'], customers: ['甲店'], specifications: ['1kg'], unit: '袋', requireProductMention: true };
  const yi1kg = { products: ['春卷'], customers: ['乙店'], specifications: ['1kg'], unit: '袋', requireProductMention: true };

  // 1. 正向全/半角分号（含中文重量等价写法）：1kg 命中 [6000]，500g 返回 []
  for (const source of [
    '甲店春卷500g 1袋；1kg 2袋，每袋60元',
    '甲店春卷500g 1袋; 1kg 2袋，每袋60元',
    '甲店春卷500g 1袋；1公斤 2袋，每袋60元',
  ]) {
    assert.deepEqual(quotedLinePrices(source, row1kg, [row500, row1kg]), [6000], source);
    assert.deepEqual(quotedLinePrices(source, row500, [row500, row1kg]), [], source);
  }

  // 2. 反向跨店隔离：后分号段切换至乙店时，绝不跨店继承甲店品名
  const crossStore = '甲店春卷500g 1袋；乙店1kg 2袋，每袋60元';
  assert.deepEqual(quotedLinePrices(crossStore, yi1kg, [row500, yi1kg]), []);
  assert.deepEqual(quotedLinePrices(crossStore, row500, [row500, yi1kg]), []);
  assert.deepEqual(quotedLinePrices(crossStore, yi1kg), []);

  // 3. 反向强边界：句号与换行绝不跨句继承品名
  for (const source of [
    '甲店春卷500g 1袋。1kg 2袋，每袋60元',
    '甲店春卷500g 1袋\n1kg 2袋，每袋60元',
  ]) {
    assert.deepEqual(quotedLinePrices(source, row1kg, [row500, row1kg]), [], source);
    assert.deepEqual(quotedLinePrices(source, row500, [row500, row1kg]), [], source);
  }
});

test('7.4-fix R8-P0-1 strips quote tail and truncates conjunctions so leading quotes without 的 bind to following targets', () => {
  const springRoll500 = { products: ['春卷'], customers: ['甲店'], specifications: ['500g'], unit: '袋' };
  const springRoll1kg = { products: ['春卷'], customers: ['甲店'], specifications: ['1kg'], unit: '袋' };
  const yiSpringRoll = { products: ['春卷'], customers: ['乙店'], specifications: [''], unit: '袋' };
  const dumpling = { products: ['水饺'], customers: ['甲店'], specifications: [''], unit: '袋' };

  // 1. 省略「的」前置报价正向归属后置目标项，绝不串回上一行春卷
  for (const [source, loser, winner] of [
    ['甲店春卷500g 1袋，60元一袋水饺要2袋', springRoll500, dumpling],
    ['甲店春卷500g 1袋，每袋60元水饺要2袋', springRoll500, dumpling],
    ['甲店春卷500g 1袋，60元一袋1公斤要2袋', springRoll500, springRoll1kg],
    ['甲店春卷500g 1袋，60元一袋乙店春卷要2袋', springRoll500, yiSpringRoll],
  ]) {
    assert.deepEqual(quotedLinePrices(source, loser, [loser, winner]), [], `省略「的」前置报价不得串回前项: ${source}`);
    assert.deepEqual(quotedLinePrices(source, winner, [loser, winner]), [6000], `省略「的」前置报价应归属后置目标: ${source}`);
  }

  // 2. 并列追加反向保底：报价后直接跟另加/外加等连词时，报价保留给前项春卷、水饺返回 []
  for (const source of [
    '甲店春卷500g 1袋，每袋60元另加水饺2袋',
    '甲店春卷500g 1袋，60元一袋另加水饺2袋',
    '甲店春卷500g 1袋，每袋60元外加水饺2袋',
  ]) {
    assert.deepEqual(quotedLinePrices(source, springRoll500, [springRoll500, dumpling]), [6000], source);
    assert.deepEqual(quotedLinePrices(source, dumpling, [springRoll500, dumpling]), [], source);
  }
});

test('7.4-fix R8-P0-2 rejects combined-total phrases with limiting/modal adverbs while keeping explicit unit quotes', () => {
  const springRollBag = { products: ['春卷'], customers: ['甲店'], unit: '袋' };

  // 1. 反向拦截：含限定/语气副词及「给」的整笔合价一律不得当作单价
  for (const source of [
    '甲店春卷500g 2袋，2袋一共就60元',
    '甲店春卷2袋，2袋总共才60元',
    '甲店春卷2袋，2袋合起来只收60元',
    '甲店春卷2袋，2袋加起来也就60元',
    '甲店春卷2袋，2袋合计不过60元',
    '甲店春卷2袋，总共2袋就60元',
    '甲店春卷2袋，一共给60元',
  ]) {
    assert.deepEqual(quotedLinePrices(source, springRollBag), [], `含副词合价短语不得当作单价: ${source}`);
  }

  // 2. 正向放行：显式单位或单价标签不被合价规则误杀
  for (const source of [
    '甲店春卷2袋，2袋一共就30元/袋',
    '甲店春卷2袋，2袋一共，每袋30元',
    '甲店春卷2袋，2袋一共，单价30元',
  ]) {
    assert.deepEqual(quotedLinePrices(source, springRollBag), [3000], `显式单价应正常放行: ${source}`);
  }
});

test('7.4-fix R8-P0-3 recognizes expanded preposition billing verbs and trailing 块钱/元钱 unit quotes', () => {
  const springRollBag = { products: ['春卷'], customers: ['甲店'], unit: '袋', units: ['包', '袋'] };
  const giftSet = { products: ['礼盒'], customers: ['甲店'], unit: '套' };
  const dumplingBox = { products: ['水饺'], customers: ['甲店'], unit: '箱' };

  // 1. 反向拦截（袋装行）：异单位介词计费动词族与「块钱/元钱 + 异单位」一律拦截
  for (const source of [
    '甲店春卷500g 2袋，按套结算60元',
    '甲店春卷500g 2袋，按套结账60元',
    '甲店春卷500g 2袋，以箱计费60元',
    '甲店春卷500g 2袋，按箱折算60元',
    '甲店春卷500g 2袋，60块钱一箱',
    '甲店春卷500g 2袋，60块钱/箱',
    '甲店春卷500g 2袋，60元钱一套',
  ]) {
    assert.deepEqual(quotedLinePrices(source, springRollBag), [], `异单位计费/块钱报价不得放行给袋装行: ${source}`);
  }

  // 2. 正向放行（同单位行）
  for (const [source, row, expected] of [
    ['甲店礼盒2套，按套结算60元', giftSet, [6000]],
    ['甲店礼盒2套，60块钱一套', giftSet, [6000]],
    ['甲店水饺2箱，60块钱一箱', dumplingBox, [6000]],
    ['甲店水饺2箱，60块钱/箱', dumplingBox, [6000]],
    ['甲店春卷2袋，6块钱一袋', springRollBag, [600]],
  ]) {
    assert.deepEqual(quotedLinePrices(source, row), expected, `同单位报价应正常放行: ${source}`);
  }

  // 3. 否定报价拦截
  for (const source of [
    '甲店礼盒2套，不要按套结算60元',
    '甲店礼盒2套，不按套计费60元',
  ]) {
    assert.deepEqual(quotedLinePrices(source, giftSet), [], `否定计费报价不得放行: ${source}`);
  }
});

test('7.4-fix R8-P0-5 enforces single-line hard spec and leading customer guards on semicolon continuations even when rows are omitted', () => {
  const row500 = { products: ['春卷'], customers: ['甲店'], specifications: ['500g'], unit: '袋', requireProductMention: true };
  const row1kg = { products: ['春卷'], customers: ['甲店'], specifications: ['1kg'], unit: '袋', requireProductMention: true };
  const rowOrig = { products: ['春卷'], customers: ['甲店'], specifications: ['原味'], unit: '袋', requireProductMention: true };
  const rowSpicy = { products: ['春卷'], customers: ['甲店'], specifications: ['麻辣'], unit: '袋', requireProductMention: true };

  // 1. 单候选漏行反向拦截（仅传 [row500]）：跨店与跨硬规格一律返回 []
  for (const source of [
    '甲店春卷500g 1袋；乙店1kg 2袋，每袋60元',
    '甲店春卷500g 1袋；1kg 2袋，每袋60元',
    '甲店春卷500g 1袋；乙店500g 2袋，每袋60元',
    '甲店春卷500g 1袋；1公斤 2袋，每袋60元',
  ]) {
    assert.deepEqual(quotedLinePrices(source, row500, [row500]), [], `漏行单候选不得把后段报价串给前段 500g: ${source}`);
  }

  // 2. 正向对照：1kg（无论单候选还是双候选）放行 [6000]，500g 返回 []
  for (const source of [
    '甲店春卷500g 1袋；1kg 2袋，每袋60元',
    '甲店春卷500g 1袋；甲店1kg 2袋，每袋60元',
    '甲店春卷500g 1袋；再要1kg 2袋，每袋60元',
  ]) {
    assert.deepEqual(quotedLinePrices(source, row1kg, [row1kg]), [6000], `单候选 1kg 应命中: ${source}`);
    assert.deepEqual(quotedLinePrices(source, row1kg, [row500, row1kg]), [6000], `双候选 1kg 应命中: ${source}`);
    assert.deepEqual(quotedLinePrices(source, row500, [row500, row1kg]), [], `500g 不得命中: ${source}`);
  }

  // 3. 口味文本规格豁免正向与漏行反向
  const flavorSource = '甲店春卷原味 1袋；麻辣 2袋，每袋60元';
  assert.deepEqual(quotedLinePrices(flavorSource, rowSpicy, [rowOrig, rowSpicy]), [6000]);
  assert.deepEqual(quotedLinePrices(flavorSource, rowSpicy, [rowSpicy]), [6000]);
  assert.deepEqual(quotedLinePrices(flavorSource, rowOrig, [rowOrig, rowSpicy]), []);
  assert.deepEqual(quotedLinePrices(flavorSource, rowOrig, [rowOrig]), []);
});

test('7.4-fix R9-P0-1 expands clauseConjunction via adverb-verb composition so appended items never steal earlier quotes', () => {
  const springRoll500 = { products: ['春卷'], customers: ['甲店'], specifications: ['500g'], unit: '袋' };
  const springRoll1kg = { products: ['春卷'], customers: ['甲店'], specifications: ['1kg'], unit: '袋' };
  const yiSpringRoll = { products: ['春卷'], customers: ['乙店'], specifications: [''], unit: '袋' };
  const dumpling = { products: ['水饺'], customers: ['甲店'], specifications: [''], unit: '袋' };

  // 1. 反向拦截：另要/还要/又加/另订/另拿/顺带/再配 接水饺、1公斤、乙店春卷 -> 前项春卷保留 [6000]，后置新货返回 []
  for (const [source, appended] of [
    ['甲店春卷500g 1袋，每袋60元另要水饺2袋', dumpling],
    ['甲店春卷500g 1袋，60元一袋另要水饺2袋', dumpling],
    ['甲店春卷500g 1袋，每袋60元还要水饺2袋', dumpling],
    ['甲店春卷500g 1袋，每袋60元又加水饺2袋', dumpling],
    ['甲店春卷500g 1袋，每袋60元另订水饺2袋', dumpling],
    ['甲店春卷500g 1袋，每袋60元另拿水饺2袋', dumpling],
    ['甲店春卷500g 1袋，每袋60元顺带水饺2袋', dumpling],
    ['甲店春卷500g 1袋，每袋60元再配1公斤2袋', springRoll1kg],
    ['甲店春卷500g 1袋，每袋60元另要1公斤2袋', springRoll1kg],
    ['甲店春卷500g 1袋，每袋60元另要乙店春卷2袋', yiSpringRoll],
  ]) {
    assert.deepEqual(quotedLinePrices(source, springRoll500, [springRoll500, appended]), [6000], `前项春卷应保留报价: ${source}`);
    assert.deepEqual(quotedLinePrices(source, appended, [springRoll500, appended]), [], `后置追加新货不得抢走前项报价: ${source}`);
  }

  // 2. 正向对照：省略或带「的」前置报价仍归属后置目标项，其余返回 []
  for (const [source, loser, winner] of [
    ['甲店春卷500g 1袋，60元一袋水饺要2袋', springRoll500, dumpling],
    ['甲店春卷500g 1袋，每袋60元水饺要2袋', springRoll500, dumpling],
    ['甲店春卷500g 1袋，60元一袋1公斤要2袋', springRoll500, springRoll1kg],
    ['甲店春卷500g 1袋，60元一袋乙店春卷要2袋', springRoll500, yiSpringRoll],
  ]) {
    assert.deepEqual(quotedLinePrices(source, loser, [loser, winner]), [], source);
    assert.deepEqual(quotedLinePrices(source, winner, [loser, winner]), [6000], source);
  }

  const adnomPlusAppend = '甲店春卷500g 1袋，60元一袋的1公斤要2袋另要水饺2袋';
  assert.deepEqual(quotedLinePrices(adnomPlusAppend, springRoll500, [springRoll500, springRoll1kg, dumpling]), []);
  assert.deepEqual(quotedLinePrices(adnomPlusAppend, springRoll1kg, [springRoll500, springRoll1kg, dumpling]), [6000]);
  assert.deepEqual(quotedLinePrices(adnomPlusAppend, dumpling, [springRoll500, springRoll1kg, dumpling]), []);
});

test('7.4-fix R9-P0-2 rejects combined-total phrases with chained limiting/modal adverbs while keeping explicit unit quotes', () => {
  const springRollBag = { products: ['春卷'], customers: ['甲店'], unit: '袋' };

  // 1. 反向拦截：多限定/语气副词连用的整笔合价一律不得当作单价
  for (const source of [
    '甲店春卷500g 2袋，2袋总共也就只收60元',
    '甲店春卷2袋，2袋一共也就才算60元',
    '甲店春卷2袋，2袋合起来全都是60元',
    '甲店春卷2袋，总共2袋也就只收60元',
    '甲店春卷2袋，总共2袋也就只60元',
    '甲店春卷2袋，2袋加起来就是只给60元',
    '甲店春卷2袋，2袋合计不过也就60元',
  ]) {
    assert.deepEqual(quotedLinePrices(source, springRollBag), [], `叠加副词合价短语不得当作单价: ${source}`);
  }

  // 2. 正向放行：显式单位或单价标签不被合价规则误杀
  for (const source of [
    '甲店春卷2袋，2袋总共也就只30元/袋',
    '甲店春卷2袋，2袋总共，每袋30元',
    '甲店春卷2袋，2袋总共也就，每袋30元',
    '甲店春卷2袋，2袋总共，单价30元',
    '甲店春卷2袋，2袋总共也就，单价30元',
  ]) {
    assert.deepEqual(quotedLinePrices(source, springRollBag), [3000], `显式单价应正常放行: ${source}`);
  }
});

test('7.4-fix R9-P0-3 expands priceLabelConnector with adverbs and payment verbs to block cross-unit quotes', () => {
  const springRollBag = { products: ['春卷'], customers: ['甲店'], unit: '袋', units: ['包', '袋'] };
  const dumplingBox = { products: ['水饺'], customers: ['甲店'], unit: '箱' };
  const giftSet = { products: ['礼盒'], customers: ['甲店'], unit: '套' };

  // 1. 反向拦截（袋装行）：每箱/每套/按套/以箱 叠加限定副词与收付动词，一律拦截
  for (const source of [
    '甲店春卷500g 2袋，每箱只收60元',
    '甲店春卷500g 2袋，每箱就卖60元',
    '甲店春卷500g 2袋，每箱收60元',
    '甲店春卷500g 2袋，每套只要60元',
    '甲店春卷500g 2袋，每箱也就只收60元',
    '甲店春卷500g 2袋，按套只收60元',
    '甲店春卷500g 2袋，以箱仅收60元',
    '甲店春卷500g 2袋，每套的价格只收60元',
  ]) {
    assert.deepEqual(quotedLinePrices(source, springRollBag), [], `异单位收付/限定副词报价不得穿透袋装行: ${source}`);
  }

  // 2. 正向放行（同单位行）与价格标签/尾部前瞻
  for (const [source, row, expected] of [
    ['甲店水饺2箱，每箱只收60元', dumplingBox, [6000]],
    ['甲店水饺2箱，每箱就卖60元', dumplingBox, [6000]],
    ['甲店礼盒2套，每套只要60元', giftSet, [6000]],
    ['甲店礼盒2套，按套只收60元', giftSet, [6000]],
    ['甲店春卷2袋，单价只收8元', springRollBag, [800]],
    ['甲店春卷2袋，价格也就60元', springRollBag, [6000]],
  ]) {
    assert.deepEqual(quotedLinePrices(source, row), expected, `同单位报价应正常放行: ${source}`);
  }
  assert.deepEqual(quotedLinePrices('甲店春卷2袋60元每箱只收80元', springRollBag), [6000]);

  // 3. 否定报价拦截
  for (const [source, row] of [
    ['甲店水饺2箱，不要每箱只收60元', dumplingBox],
    ['甲店礼盒2套，不要按套只收60元', giftSet],
    ['甲店水饺2箱，不是只收60元', dumplingBox],
  ]) {
    assert.deepEqual(quotedLinePrices(source, row), [], `否定报价不得放行: ${source}`);
  }
});

test('7.4-fix R9-P0-5 enforces segment-wide hard spec and leading customer guards even when product names repeat after boundaries', () => {
  const row500Req = { products: ['春卷'], customers: ['甲店'], specifications: ['500g'], unit: '袋', requireProductMention: true };
  const row500Opt = { products: ['春卷'], customers: ['甲店'], specifications: ['500g'], unit: '袋', requireProductMention: false };
  const row1kg = { products: ['春卷'], customers: ['甲店'], specifications: ['1kg'], unit: '袋', requireProductMention: true };
  const yi1kg = { products: ['春卷'], customers: ['乙店'], specifications: ['1kg'], unit: '袋', requireProductMention: true };
  const rowNoSpec = { products: ['春卷'], customers: ['甲店'], unit: '袋' };

  // 1. 单候选漏行反向拦截（无论 requireProductMention 为 true 或 false）：重复品名跨店/跨规格/句号边界均返回 []
  for (const source of [
    '甲店春卷500g 1袋；乙店春卷1kg 2袋，每袋60元',
    '甲店春卷500g 1袋；乙店春卷500g 2袋，每袋60元',
    '甲店春卷500g 1袋；春卷1kg 2袋，每袋60元',
    '甲店春卷500g 1袋。乙店春卷1kg 2袋，每袋60元',
    '甲店春卷500g 1袋；乙店春卷1公斤 2袋，每袋60元',
    '甲店春卷500g 1袋；乙店1kg 2袋，每袋60元',
  ]) {
    assert.deepEqual(quotedLinePrices(source, row500Req, [row500Req]), [], `requireProductMention=true 漏行不得串价: ${source}`);
    assert.deepEqual(quotedLinePrices(source, row500Opt, [row500Opt]), [], `requireProductMention=false 漏行不得串价: ${source}`);
  }

  // 2. 正向对照：乙店 1kg（单候选与双候选）命中 [6000]，甲店 500g 返回 []
  const crossStoreRepeat = '甲店春卷500g 1袋；乙店春卷1kg 2袋，每袋60元';
  assert.deepEqual(quotedLinePrices(crossStoreRepeat, yi1kg, [yi1kg]), [6000]);
  assert.deepEqual(quotedLinePrices(crossStoreRepeat, yi1kg, [row500Req, yi1kg]), [6000]);
  assert.deepEqual(quotedLinePrices(crossStoreRepeat, row500Req, [row500Req, yi1kg]), []);

  // 同店重提品名不同规格：1kg 命中 [6000]，500g 返回 []
  const sameStoreRepeat = '甲店春卷500g 1袋；春卷1kg 2袋，每袋60元';
  assert.deepEqual(quotedLinePrices(sameStoreRepeat, row1kg, [row1kg]), [6000]);
  assert.deepEqual(quotedLinePrices(sameStoreRepeat, row1kg, [row500Req, row1kg]), [6000]);
  assert.deepEqual(quotedLinePrices(sameStoreRepeat, row500Req, [row500Req, row1kg]), []);

  // 既有无 specifications 行不被误杀
  assert.deepEqual(quotedLinePrices('甲店春卷500g 2袋，每袋30元', rowNoSpec), [3000]);
});

test('7.4-fix R10-P0-1 allows modal/auxiliary/colloquial buffers in clauseConjunction so 还想要/还需要/还得要/另帮我要 never steal earlier quotes', () => {
  const springRoll500 = { products: ['春卷'], customers: ['甲店'], specifications: ['500g'], unit: '袋' };
  const springRoll1kg = { products: ['春卷'], customers: ['甲店'], specifications: ['1kg'], unit: '袋' };
  const yiSpringRoll = { products: ['春卷'], customers: ['乙店'], specifications: [''], unit: '袋' };
  const dumpling = { products: ['水饺'], customers: ['甲店'], specifications: [''], unit: '袋' };

  // 1. 反向拦截：还想要/还需要/还得要/再想要/另帮我要/还准备加 接水饺、1公斤、乙店春卷 -> 前项春卷保留 [6000]，后置新货返回 []
  for (const [source, appended] of [
    ['甲店春卷500g 1袋，每袋60元还想要水饺2袋', dumpling],
    ['甲店春卷500g 1袋，每袋60元还需要水饺2袋', dumpling],
    ['甲店春卷500g 1袋，每袋60元还得要水饺2袋', dumpling],
    ['甲店春卷500g 1袋，每袋60元再想要1公斤2袋', springRoll1kg],
    ['甲店春卷500g 1袋，每袋60元另帮我要水饺2袋', dumpling],
    ['甲店春卷500g 1袋，60元一袋还想要水饺2袋', dumpling],
    ['甲店春卷500g 1袋，每袋60元还准备加乙店春卷2袋', yiSpringRoll],
    ['甲店春卷500g 1袋，每袋60元再给我加水饺2袋', dumpling],
  ]) {
    assert.deepEqual(quotedLinePrices(source, springRoll500, [springRoll500, appended]), [6000], `前项春卷应保留报价: ${source}`);
    assert.deepEqual(quotedLinePrices(source, appended, [springRoll500, appended]), [], `后置追加新货不得抢走前项报价: ${source}`);
  }

  // 2. 正向对照：无追加副词的前置报价仍归属后置目标项，其余返回 []
  for (const [source, loser, winner] of [
    ['甲店春卷500g 1袋，60元一袋水饺要2袋', springRoll500, dumpling],
    ['甲店春卷500g 1袋，60元一袋想要水饺2袋', springRoll500, dumpling],
  ]) {
    assert.deepEqual(quotedLinePrices(source, loser, [loser, winner]), [], source);
    assert.deepEqual(quotedLinePrices(source, winner, [loser, winner]), [6000], source);
  }

  const adnomPlusModalAppend = '甲店春卷500g 1袋，60元一袋的1公斤要2袋还想要水饺2袋';
  assert.deepEqual(quotedLinePrices(adnomPlusModalAppend, springRoll500, [springRoll500, springRoll1kg, dumpling]), []);
  assert.deepEqual(quotedLinePrices(adnomPlusModalAppend, springRoll1kg, [springRoll500, springRoll1kg, dumpling]), [6000]);
  assert.deepEqual(quotedLinePrices(adnomPlusModalAppend, dumpling, [springRoll500, springRoll1kg, dumpling]), []);
});

test('7.4-fix R10-P0-2 enforces comma-clause combined-total invariant across discount modifiers while preserving explicit unit quotes and 共和店', () => {
  const springRollBag = { products: ['春卷'], customers: ['甲店'], unit: '袋' };
  const gongheRollBag = { products: ['春卷'], customers: ['共和店'], unit: '袋' };
  const sausageBox = { products: ['临时肠'], customers: ['甲店'], unit: '箱' };

  // 1. 反向拦截：当前逗号子句出现多字合价词或单字共+折算词，夹带优惠后/折后/打折后/抹零后/满减后/减免等均拦截返回 []
  for (const source of [
    '甲店春卷500g 2袋，两袋一共优惠后60元',
    '甲店春卷2袋，2袋总共折后60元',
    '甲店春卷2袋，2袋合计打折后实收60元',
    '甲店春卷2袋，总共2袋抹零后算下来也就60元',
    '甲店春卷2袋，2袋加起来满减后只给60元',
    '甲店春卷2袋，2袋共优惠后60元',
    '甲店春卷2袋，总价减免10元后收60元',
  ]) {
    assert.deepEqual(quotedLinePrices(source, springRollBag), [], `折算合价不得当作单价: ${source}`);
  }

  // 2. 正向放行：同子句带显式单价/单位、跨逗号单价、含单字「共」的店名均正常放行
  for (const source of [
    '甲店春卷2袋，2袋一共优惠后30元/袋',
    '甲店春卷2袋，2袋一共优惠后每袋30元',
    '甲店春卷2袋，2袋一共优惠后单价30元',
    '甲店春卷2袋，总共2袋，每袋30元',
  ]) {
    assert.deepEqual(quotedLinePrices(source, springRollBag), [3000], `显式单价不得被误杀: ${source}`);
  }
  assert.deepEqual(quotedLinePrices('共和店春卷2袋，60元', gongheRollBag), [6000]);
  assert.deepEqual(quotedLinePrices('甲店临时肠两箱，单价40元，一共八十元', sausageBox), [4000]);
});

test('7.4-fix R10-P0-3 expands priceLabelConnector and prepositionUnitSuffix with single-char quote verbs and discount/adjustment prefixes', () => {
  const springRollBag = { products: ['春卷'], customers: ['甲店'], unit: '袋', units: ['包', '袋'] };
  const dumplingBox = { products: ['水饺'], customers: ['甲店'], unit: '箱' };
  const giftSet = { products: ['礼盒'], customers: ['甲店'], unit: '套' };

  // 1. 反向拦截（袋装行）：9 条异单位单字报价动词/折算/调价写法，均提取异单位 preUnit 并拦截返回 []
  for (const source of [
    '甲店春卷500g 2袋，每箱只报60元',
    '甲店春卷500g 2袋，每箱标60元',
    '甲店春卷500g 2袋，每箱开60元',
    '甲店春卷500g 2袋，每箱出60元',
    '甲店春卷500g 2袋，每套折60元',
    '甲店春卷500g 2袋，每箱结60元',
    '甲店春卷500g 2袋，每箱优惠后只报60元',
    '甲店春卷500g 2袋，每箱降到60元',
    '甲店春卷500g 2袋，按套只报60元',
  ]) {
    assert.deepEqual(quotedLinePrices(source, springRollBag), [], `异单位单字报价动词不得穿透袋装行: ${source}`);
  }

  // 2. 正向放行（同单位行）：5 条同单位写法正常放行
  for (const [source, row, expected] of [
    ['甲店水饺2箱，每箱只报60元', dumplingBox, [6000]],
    ['甲店水饺2箱，每箱优惠后只报60元', dumplingBox, [6000]],
    ['甲店礼盒2套，按套只报60元', giftSet, [6000]],
    ['甲店春卷2袋，单价只报8元', springRollBag, [800]],
    ['甲店水饺2箱，每箱降到60元', dumplingBox, [6000]],
  ]) {
    assert.deepEqual(quotedLinePrices(source, row), expected, `同单位单字报价动词应正常放行: ${source}`);
  }

  // 3. 尾部前瞻保底：不把后续「每箱只报80元」吃成前价的尾单位
  assert.deepEqual(quotedLinePrices('甲店春卷2袋60元每箱只报80元', springRollBag), [6000]);
});

test('7.4-fix R10-P0-4 blocks negated quotes across controlled clause bridges without false positives on 不辣春卷 or comma clauses', () => {
  const springRollBag = { products: ['春卷'], customers: ['甲店'], unit: '袋' };
  const spicyRollBag = { products: ['不辣春卷', '春卷'], customers: ['甲店'], unit: '袋' };
  const dumplingBox = { products: ['荠菜饺'], customers: ['甲店'], unit: '盒' };

  // 1. 反向拦截：含缓冲词/受益对象的前置与后置否定报价一律返回 []
  for (const source of [
    '甲店春卷500g 2袋，不要给我按每袋60元',
    '甲店春卷500g 2袋，不要给甲店按每袋60元',
    '甲店春卷500g 2袋，别帮我按袋算60元',
    '甲店春卷500g 2袋，不要随便每袋收60元',
    '甲店春卷500g 2袋，不要给我报60元',
    '甲店春卷500g 2袋，别给我算60元一袋',
    '甲店春卷500g 2袋，不要给甲店单价60元',
    '甲店春卷500g 2袋，不给甲店按每袋60元',
    '甲店春卷500g 2袋，别给我60元一袋',
    '甲店春卷500g 2袋，不要给我60元/袋',
  ]) {
    assert.deepEqual(quotedLinePrices(source, springRollBag), [], `含缓冲/对象的否定报价不得放行: ${source}`);
  }

  // 2. 正向不误伤：逗号分隔否定、产品名含「不辣」、肯定句「给我按每袋60元」与口语「按六块」均正常返回整数分
  const unnamedRollBag = { products: ['春卷'], unit: '袋' };
  for (const [source, row, expected] of [
    ['不要辣，甲店春卷500g 2袋每袋60元', springRollBag, [6000]],
    ['不要忘了，每袋60元', unnamedRollBag, [6000]],
    ['甲店春卷500g 2袋，不要忘了，每袋60元', springRollBag, [6000]],
    ['甲店不辣春卷500g 2袋每袋60元', spicyRollBag, [6000]],
    ['不辣春卷每袋60元', spicyRollBag, [6000]],
    ['甲店春卷500g 2袋，给我按每袋60元', springRollBag, [6000]],
    ['甲店荠菜饺2盒按六块', dumplingBox, [600]],
  ]) {
    assert.deepEqual(quotedLinePrices(source, row), expected, `正向报价不得被否定桥接误伤: ${source}`);
  }
});

test('7.4-fix R10-P0-6 tightens segment customer check to segment + effectiveClauseAfter so trailing comma clauses mentioning the original customer never cause cross-store leakage', () => {
  const row500Req = { products: ['春卷'], customers: ['甲店'], specifications: ['500g'], unit: '袋', requireProductMention: true };
  const row500Opt = { products: ['春卷'], customers: ['甲店'], specifications: ['500g'], unit: '袋', requireProductMention: false };
  const yi500 = { products: ['春卷'], customers: ['乙店'], specifications: ['500g'], unit: '袋', requireProductMention: true };
  const yiAny = { products: ['春卷'], customers: ['乙店'], specifications: [''], unit: '袋', requireProductMention: true };
  const beltFish = { products: ['带鱼', '新到带鱼'], customers: ['王记餐饮'], unit: '箱' };

  // 1. 单候选漏行反向拦截（requireProductMention 为 true 或 false）：报价后逗号新句或追加连词回提甲店绝不得跳过乙店领起校验
  for (const source of [
    '甲店春卷500g 1袋；乙店春卷500g 2袋，每袋60元，甲店那份照旧',
    '甲店春卷500g 1袋；乙店春卷500g 2袋，每袋60元另要甲店水饺2袋',
    '甲店春卷500g 1袋。乙店春卷500g 2袋，每袋60元，甲店那份照旧',
    '甲店春卷500g 1袋；乙店春卷1kg 2袋，每袋60元，甲店那份照旧',
  ]) {
    assert.deepEqual(quotedLinePrices(source, row500Req, [row500Req]), [], `requireProductMention=true 漏行不得借后文逗号句串店: ${source}`);
    assert.deepEqual(quotedLinePrices(source, row500Opt, [row500Opt]), [], `requireProductMention=false 漏行不得借后文逗号句串店: ${source}`);
  }

  // 2. 正向不回退：双候选下乙店拿 [6000]、甲店返回 []
  const trailingRepeat = '甲店春卷500g 1袋；乙店春卷500g 2袋，每袋60元，甲店那份照旧';
  assert.deepEqual(quotedLinePrices(trailingRepeat, yi500, [row500Req, yi500]), [6000]);
  assert.deepEqual(quotedLinePrices(trailingRepeat, row500Req, [row500Req, yi500]), []);

  // 前置报价 + 客户在 effectiveClauseAfter 内 -> 乙店命中 [6000]、甲店返回 []
  const leadingYi = '甲店春卷500g 1袋，60元一袋的乙店春卷要2袋';
  assert.deepEqual(quotedLinePrices(leadingYi, yiAny, [row500Req, yiAny]), [6000]);
  assert.deepEqual(quotedLinePrices(leadingYi, row500Req, [row500Req, yiAny]), []);

  // 多货品同段共享领起客户 -> 正常放行 [12000]
  assert.deepEqual(
    quotedLinePrices('王记餐饮两箱巧总管响铃卷、一箱德炎龙虾尾、新到带鱼一箱每箱120元、临时冻虾一箱', beltFish),
    [12000],
  );

  // 分号后直接前置报价接逗号甲店 -> 不被领起客户校验误杀，正常放行 [6000]
  assert.deepEqual(quotedLinePrices('甲店春卷500g 1袋；每袋60元，甲店春卷500g 2袋', row500Req), [6000]);
});

test('G7-B emits structured referencePrices on unit_mismatch, clears them on active/discontinued matches, and validates draft input round-trip', () => {
  const { readSaveDraft, reconcileManualItem, clearCatalogIdentity } = require('../code/server-dist/server/draft-input');
  const catalog = variants([
    record({ code: 'G1', variant: '1', product: '鱼豆腐', brand: '海欣', packaging: '500g', unit: '袋', price: '6.50' }),
    record({ code: 'G1', variant: '2', product: '鱼豆腐', brand: '海欣', packaging: '500g', unit: '盒', price: '12.00' }),
    record({ code: 'G2', variant: '1', product: '香酥卷', brand: '星原', packaging: '120g', unit: '', price: '8.00' }),
    record({ code: 'G3', variant: '1', product: '旧款虾丸', brand: '北禾', packaging: '1kg', unit: '袋', price: '4.50', status: '已下架' }),
  ]);

  // 1. 多规格 unit_mismatch：同时保留原 priceHint 与结构化 referencePrices
  const multi = priceFor(line({ product: '鱼豆腐', unit: '箱', quantity: '1' }), catalog);
  assert.equal(multi.catalogStatus, 'unit_mismatch');
  assert.equal(multi.priceHint, '原报整件「箱」 · 库内仅记 袋 ¥6.50 / 盒 ¥12.00');
  assert.deepEqual(multi.referencePrices, [
    { price: '6.5', unit: '袋' },
    { price: '12', unit: '盒' },
  ]);

  // 2. 缺单位商品：referencePrices 不附 unit 字段
  const noUnit = priceFor(line({ product: '香酥卷', unit: '箱', quantity: '1' }), catalog);
  assert.equal(noUnit.catalogStatus, 'unit_mismatch');
  assert.equal(noUnit.priceHint, '库内仅记 ¥8.00（未标箱价）');
  assert.deepEqual(noUnit.referencePrices, [{ price: '8' }]);

  // 3. 全下架且跨层：保留已下架前缀文案与结构化 referencePrices
  const disMismatch = priceFor(line({ product: '旧款虾丸', unit: '箱', quantity: '1' }), catalog);
  assert.equal(disMismatch.catalogStatus, 'discontinued');
  assert.equal(disMismatch.priceHint, '已下架，请核实库存。 原报整件「箱」 · 库内仅记 袋 ¥4.50');
  assert.deepEqual(disMismatch.referencePrices, [{ price: '4.5', unit: '袋' }]);

  // 4. 精确命中（在售或单品已下架）清除旧 referencePrices，不挂载冗余键
  const active = priceFor({ ...multi, unit: '袋' }, catalog);
  assert.equal(active.catalogStatus, 'active');
  assert.equal(active.price, '6.50');
  assert.equal('referencePrices' in active, false);
  const disExact = priceFor({ ...disMismatch, unit: '袋' }, catalog);
  assert.equal(disExact.catalogStatus, 'discontinued');
  assert.equal('referencePrices' in disExact, false);

  // 5. draft-input 校验、同身份继承与改单位/清理移除
  const draftId = '11111111-1111-4111-8111-111111111111';
  const reqId = '22222222-2222-4222-8222-222222222222';
  const parsed = readSaveDraft(draftId, {
    requestId: reqId, revision: 1,
    customers: [{ id: 'c1', customer: '老王', items: [multi] }],
  });
  assert.deepEqual(parsed.draft.customers[0].items[0].referencePrices, multi.referencePrices);
  assert.throws(() => readSaveDraft(draftId, {
    requestId: reqId, revision: 1,
    customers: [{ id: 'c1', customer: '老王', items: [{ ...multi, referencePrices: [{ price: '-1' }] }] }],
  }), /货品规格或价格来源不正确/);

  const kept = reconcileManualItem({ ...multi, quantity: '3', referencePrices: undefined }, multi);
  assert.deepEqual(kept.referencePrices, multi.referencePrices);
  const unitChanged = reconcileManualItem({ ...multi, unit: '袋' }, multi);
  assert.equal(unitChanged.referencePrices, undefined);
  const cleared = structuredClone(multi);
  clearCatalogIdentity(cleared);
  assert.equal('referencePrices' in cleared, false);
});
