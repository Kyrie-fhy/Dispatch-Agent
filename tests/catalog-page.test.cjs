const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { emptyTrip } = require('../code/dist/core/trips');
const { agentSession } = require('../code/dist/services/agent-session');
const {
  classifyInboxPricePolicy,
  hasCatalogInboxItem,
  inboxKey,
  listCatalogInbox,
  removeCatalogInboxItem,
  toggleCatalogInboxItem,
} = require('../code/dist/services/catalog-inbox');

const token = 'c'.repeat(43);
const tap = dataset => ({ currentTarget: { dataset } });
const input = (value, dataset = {}) => ({ detail: { value }, currentTarget: { dataset } });

function loadPage(name) {
  let page;
  global.Page = config => {
    page = {
      ...config,
      data: structuredClone(config.data),
      setData(newData) {
        for (const [key, value] of Object.entries(newData)) {
          if (!/[.[]/.test(key)) { this.data[key] = value; continue; }
          const segments = key.replace(/\[(\d+)\]/g, '.$1').split('.');
          let target = this.data;
          for (const segment of segments.slice(0, -1)) target = target[segment];
          target[segments[segments.length - 1]] = value;
        }
      },
    };
  };
  const resolved = require.resolve(`../code/dist/pages/${name}/index`);
  delete require.cache[resolved];
  require(resolved);
  return page;
}

function setupEnv(t, handler) {
  const requests = [];
  const navigation = [];
  const toasts = [];
  const storage = new Map();
  agentSession.token = token;
  agentSession.remarkName = '测试配送员';
  agentSession.disabledMessage = '';
  global.wx = {
    request: req => {
      const url = new URL(req.url);
      const apiPath = url.pathname.slice(3);
      const entry = {
        method: req.method,
        path: apiPath,
        query: url.searchParams,
        data: req.data,
        headers: req.header,
        ok: (data, statusCode = 200) => req.success({ statusCode, data }),
      };
      requests.push(entry);
      handler(entry);
    },
    navigateTo: ({ url }) => navigation.push(url),
    switchTab: ({ url }) => navigation.push(url),
    showToast: payload => toasts.push(payload),
    getStorageSync: key => (storage.has(key) ? storage.get(key) : ''),
    setStorageSync: (key, value) => { storage.set(key, value); },
  };
  t.after(() => {
    agentSession.token = '';
    agentSession.disabledMessage = '';
    delete global.wx;
    delete global.Page;
  });
  return { requests, navigation, toasts, storage };
}

const sampleItem = (overrides = {}) => ({
  productId: '33333333-3333-4333-8333-333333333331',
  variantId: '44444444-4444-4444-8444-444444444441',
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

const listPayload = (items = [sampleItem()], revision = 2) => ({
  catalogRevision: revision,
  summary: {
    productCount: items.length,
    variantCount: items.length,
    activeVariantCount: items.filter(i => i.status === 'active').length,
    discontinuedVariantCount: items.filter(i => i.status === 'discontinued').length,
    missingUnitVariantCount: items.filter(i => i.unit === null).length,
  },
  categories: ['冻品', '面点'],
  total: items.length,
  hasMore: false,
  items,
});

test('catalog-inbox deduplicates items, aggregates multi-store price hints, blocks customer price prefill, and tolerates corrupt storage', t => {
  const { storage } = setupEnv(t, req => req.ok({}));

  assert.equal(
    inboxKey({ product: ' 手工 牛肉串 ', brand: '草原王', specification: '50串／盒', unit: '盒' }),
    inboxKey({ product: '手工牛肉串', brand: '草原王', specification: '50串/盒', unit: '盒' }),
  );

  // 门店 A 熟客价标记
  const r1 = toggleCatalogInboxItem({
    product: '手工牛肉串', brand: '草原王', specification: '50串/盒', unit: '盒',
    customerName: '王记餐饮', priceText: '92', kind: 'customer_price',
  });
  assert.equal(r1.marked, true);
  assert.equal(r1.total, 1);
  assert.equal(hasCatalogInboxItem({ product: '手工牛肉串', brand: '草原王', specification: '50串/盒', unit: '盒' }, '王记餐饮'), true);
  assert.equal(hasCatalogInboxItem({ product: '手工牛肉串', brand: '草原王', specification: '50串/盒', unit: '盒' }, '李记烧烤'), false);

  // 门店 B 同货不同价标记 -> 合并进 hints
  const r2 = toggleCatalogInboxItem({
    product: '手工牛肉串', brand: '草原王', specification: '50串/盒', unit: '盒',
    customerName: '李记烧烤', priceText: '100', kind: 'manual_price',
  });
  assert.equal(r2.marked, true);
  assert.equal(r2.total, 1);
  assert.equal(r2.entry.hints.length, 2);

  const policy = classifyInboxPricePolicy(r2.entry);
  assert.equal(policy.allowPrefill, false);
  assert.equal(policy.prefillPrice, '');
  assert.equal(policy.hasCustomerPrice, true);
  assert.equal(policy.hasMultiplePrices, true);
  assert.match(policy.summaryText, /王记餐饮 ¥92（熟客价）/);
  assert.match(policy.summaryText, /李记烧烤 ¥100/);
  assert.equal(policy.refHints.length, 2);

  // 王记再次点击 -> 取消王记线索，保留李记线索
  const r3 = toggleCatalogInboxItem({
    product: '手工牛肉串', brand: '草原王', specification: '50串/盒', unit: '盒',
    customerName: '王记餐饮', priceText: '92', kind: 'customer_price',
  });
  assert.equal(r3.marked, false);
  assert.equal(r3.total, 1);
  assert.equal(r3.entry.hints.length, 1);
  assert.equal(r3.entry.hints[0].customerName, '李记烧烤');

  // 单店普通手填价同样默认不预填（仅提供一键填入参考按钮）
  const singleManualPolicy = classifyInboxPricePolicy(r3.entry);
  assert.equal(singleManualPolicy.allowPrefill, false);
  assert.equal(singleManualPolicy.prefillPrice, '');
  assert.equal(singleManualPolicy.hasCustomerPrice, false);
  assert.equal(singleManualPolicy.refHints[0].label, '填入 ¥100');

  // 李记也取消 -> 条目彻底移除
  const r4 = toggleCatalogInboxItem({
    product: '手工牛肉串', brand: '草原王', specification: '50串/盒', unit: '盒',
    customerName: '李记烧烤', priceText: '100', kind: 'manual_price',
  });
  assert.equal(r4.marked, false);
  assert.equal(r4.total, 0);
  assert.equal(listCatalogInbox().length, 0);

  // 损坏 Storage 容错不崩溃
  storage.set('dispatch.catalog_inbox.v1', '{broken-json');
  assert.deepEqual(listCatalogInbox(), []);
  storage.set('dispatch.catalog_inbox.v1', JSON.stringify({ notAnArray: true }));
  assert.deepEqual(listCatalogInbox(), []);
  storage.set('dispatch.catalog_inbox.v1', JSON.stringify([null, { product: '' }, { product: '鱼豆腐', unit: '袋', hints: ['bad'] }]));
  assert.equal(listCatalogInbox().length, 1);
  assert.equal(listCatalogInbox()[0].product, '鱼豆腐');
  removeCatalogInboxItem(listCatalogInbox()[0].key);
  assert.equal(listCatalogInbox().length, 0);
});

test('profile skips counts, opens catalog page with inbox, and catalog page runs preview -> warning ack -> confirm flow', async t => {
  let revision = 2;
  let items = [sampleItem()];
  const { requests, navigation, toasts } = setupEnv(t, req => {
    if (req.method === 'GET' && req.path === '/workspace') {
      return req.ok({ draft: emptyTrip(() => 'id-1'), draftConfirmed: false, currentTrip: null, parties: [] });
    }
    if (req.method === 'GET' && req.path === '/customer-aliases') return req.ok({ aliases: [] });
    if (req.method === 'GET' && req.path === '/catalog/summary') return req.ok(listPayload(items, revision).summary);
    if (req.method === 'GET' && req.path === '/catalog/items') return req.ok(listPayload(items, revision));
    if (req.method === 'POST' && req.path === '/catalog/items/preview') {
      const nextPrice = req.data.priceCents ?? 10000;
      const jump = req.data.variantId && Math.abs(nextPrice - 10000) * 100 > 10000 * 30;
      return req.ok({
        mode: req.data.variantId ? 'update' : 'create',
        catalogRevision: revision,
        previewToken: 'mock.token',
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
        before: req.data.variantId ? items[0] : null,
        after: { ...sampleItem(), ...req.data, priceCents: nextPrice },
        changes: [{ field: 'priceCents', label: '挂牌价', before: '¥100.00', after: `¥${(nextPrice / 100).toFixed(2)}` }],
        warnings: jump ? [{ code: 'price_jump', level: 'warn', changePercent: -40, message: '涨跌幅超过 30%，请确认未输错' }] : [],
      });
    }
    if (req.method === 'POST' && req.path === '/catalog/items/confirm') {
      revision += 1;
      items = [sampleItem({ priceCents: req.data.priceCents })];
      return req.ok({ catalogRevision: revision, item: items[0], summary: listPayload(items, revision).summary });
    }
    req.ok({});
  });

  toggleCatalogInboxItem({ product: '秘制鸡翅', unit: '袋', customerName: '张记', priceText: '45', kind: 'manual_price' });
  const profile = loadPage('profile');
  await profile.onShow();
  assert.equal(profile.data.catalogInboxCount, undefined);
  assert.deepEqual(requests.map(r => r.path), ['/workspace']);
  profile.openCatalog();
  assert.equal(navigation.at(-1), '/pages/catalog/index');

  const page = loadPage('catalog');
  await page.onShow();
  assert.equal(page.data.loaded, true);
  assert.equal(page.data.items.length, 1);
  assert.equal(page.data.inbox.length, 1);
  assert.equal(page.data.catalogRevision, 2);

  // 打开编辑并把 100 元改成 60 元（-40% 触发预警）
  page.openEdit(tap({ id: items[0].variantId }));
  assert.equal(page.data.modalOpen, true);
  assert.equal(page.data.modalStep, 'form');
  page.onFormInput(input('60', { field: 'price' }));
  await page.submitPreview();
  assert.equal(page.data.modalStep, 'preview');
  assert.equal(page.data.preview.warnings.length, 1);
  assert.equal(page.data.warningAcked, false);

  // 未勾选确认时不允许写入
  page.submitConfirm();
  assert.match(page.data.modalError, /先勾选确认/);
  assert.equal(requests.filter(r => r.path === '/catalog/items/confirm').length, 0);

  // 勾选后确认写入成功并刷新列表
  page.toggleWarningAck();
  await page.submitConfirm();
  const confirmReq = requests.find(r => r.path === '/catalog/items/confirm');
  assert.ok(confirmReq);
  assert.equal(confirmReq.data.previewToken, 'mock.token');
  assert.ok(confirmReq.data.requestId);
  assert.equal(page.data.modalOpen, false);
  assert.equal(page.data.catalogRevision, 3);
  assert.equal(page.data.items[0].priceCents, 6000);
  assert.equal(toasts.at(-1).title, '已保存到货品库');
});

test('catalog page reviews inbox item with customer-price isolation, required standard-price ack, auto-removal, and ignore', async t => {
  let revision = 2;
  let items = [sampleItem()];
  const { requests, toasts } = setupEnv(t, req => {
    if (req.method === 'GET' && req.path === '/catalog/items') return req.ok(listPayload(items, revision));
    if (req.method === 'POST' && req.path === '/catalog/items/preview') {
      return req.ok({
        mode: 'create',
        catalogRevision: revision,
        previewToken: 'inbox.token',
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
        before: null,
        after: { ...sampleItem(), product: req.data.product, unit: req.data.unit, priceCents: req.data.priceCents },
        changes: [{ field: 'priceCents', label: '挂牌价', before: '—', after: `¥${(req.data.priceCents / 100).toFixed(2)}` }],
        warnings: [],
      });
    }
    if (req.method === 'POST' && req.path === '/catalog/items/confirm') {
      revision += 1;
      const added = sampleItem({ variantId: '44444444-4444-4444-8444-444444444442', product: req.data.product, unit: req.data.unit, priceCents: req.data.priceCents });
      items = [...items, added];
      return req.ok({ catalogRevision: revision, item: added, summary: listPayload(items, revision).summary });
    }
    req.ok({});
  });

  const markedA = toggleCatalogInboxItem({
    product: '手工牛肉串', brand: '草原王', specification: '50串/盒', unit: '盒',
    customerName: '王记餐饮', priceText: '92', kind: 'customer_price',
  });
  const markedB = toggleCatalogInboxItem({
    product: '临时试吃丸子', unit: '袋', customerName: '张记', priceText: '', kind: 'unpriced',
  });

  const page = loadPage('catalog');
  await page.onShow();
  assert.equal(page.data.inbox.length, 2);

  // 点击「忽略」直接移除第二条
  page.ignoreInboxItem(tap({ key: markedB.entry.key }));
  assert.equal(page.data.inbox.length, 1);
  assert.equal(listCatalogInbox().length, 1);
  assert.equal(toasts.at(-1).title, '已忽略');

  // 点击「完善并入库」审核熟客价线索：价格框强制留空，绝不自动预填 ¥92
  page.reviewInboxItem(tap({ key: markedA.entry.key }));
  assert.equal(page.data.modalOpen, true);
  assert.equal(page.data.form.product, '手工牛肉串');
  assert.equal(page.data.form.brand, '草原王');
  assert.equal(page.data.form.specification, '50串/盒');
  assert.equal(page.data.form.unit, '盒');
  assert.equal(page.data.form.price, '', '熟客价严禁自动预填为标准挂牌价');
  assert.match(page.data.inboxNotice, /王记餐饮/);
  assert.match(page.data.inboxNotice, /熟客价/);
  assert.equal(page.data.inboxRefs[0].label, '参考 ¥92');

  // 手动填写面向所有客户的标准挂牌价 108 元并进入预览确认页
  page.onFormInput(input('108', { field: 'price' }));
  await page.submitPreview();
  assert.equal(page.data.modalStep, 'preview');
  assert.equal(page.data.previewPriceText, '108.00');
  assert.equal(page.data.standardPriceAcked, false);

  // 未勾选「确认标准挂牌价」前阻断提交（即便服务端 warnings 为空）
  page.submitConfirm();
  assert.match(page.data.modalError, /标准挂牌价/);
  assert.equal(requests.filter(r => r.path === '/catalog/items/confirm').length, 0);

  // 勾选后提交成功，并自动清除该条待审核项
  page.toggleStandardPriceAck();
  await page.submitConfirm();
  assert.equal(requests.filter(r => r.path === '/catalog/items/confirm').length, 1);
  assert.equal(page.data.modalOpen, false);
  assert.equal(page.data.inbox.length, 0);
  assert.equal(listCatalogInbox().length, 0);
  assert.equal(page.data.items.length, 2);
});

test('catalog page handles 409 revision conflict, 403 account_disabled, and keeps inbox across logout/re-login', async t => {
  let failMode = '';
  const { navigation } = setupEnv(t, req => {
    if (req.method === 'GET' && req.path === '/catalog/items') {
      if (failMode === 'disabled') {
        return req.ok({ error: 'account_disabled', message: '账号已停用' }, 403);
      }
      return req.ok(listPayload([sampleItem()], failMode === 'conflict' ? 5 : 2));
    }
    if (req.method === 'POST' && req.path === '/catalog/items/preview') {
      return req.ok({ error: 'catalog_changed', message: '货品库已更新，请刷新后再修改' }, 409);
    }
    req.ok({});
  });

  toggleCatalogInboxItem({ product: '秘制鸡翅', unit: '袋', customerName: '张记', priceText: '45', kind: 'manual_price' });

  const page = loadPage('catalog');
  page.onLoad({
    mode: 'create',
    product: encodeURIComponent('新上烤肠'),
    brand: encodeURIComponent('双汇'),
    spec: encodeURIComponent('2kg/袋'),
    unit: encodeURIComponent('袋'),
    price: '36',
  });
  await page.onShow();
  assert.equal(page.data.modalOpen, true);
  assert.equal(page.data.form.product, '新上烤肠');
  assert.equal(page.data.form.price, '', 'URL 创建入口也不自动预填单价');

  page.onFormInput(input('42', { field: 'price' }));
  failMode = 'conflict';
  await page.submitPreview();
  assert.match(page.data.modalError, /货品库已更新/);
  assert.equal(page.data.catalogRevision, 5);

  // 403 account_disabled 清会话切受限卡，但不丢本地待审核清单
  failMode = 'disabled';
  page.closeModal();
  await page.retryLoad();
  assert.equal(page.data.signedIn, false);
  assert.equal(page.data.authGate, 'disabled');
  assert.equal(agentSession.token, '');
  assert.equal(listCatalogInbox().length, 1, '退出或停用不清空本地待审核清单');
  page.goAssistant();
  assert.equal(navigation.at(-1), '/pages/agent/index');
});

test('agent order sheet marks external items in-place without navigating and distinguishes customer_price vs manual_price', async t => {
  const { navigation, toasts } = setupEnv(t, req => {
    if (req.path === '/agent/conversation') req.ok({ draft, turns: [], draftConfirmed: false });
    else if (req.path === '/agent/memory') req.ok({ draftId: draft.id, revision: draft.revision, customers: [], mentions: [], prices: [] });
    else assert.fail('意外请求 ' + req.path);
  });
  const agent = loadPage('agent');
  let idSeq = 0;
  const draft = emptyTrip(() => `id-${++idSeq}`);
  draft.revision = 4;
  draft.customers[0].customer = '张记烧烤';
  draft.customers[0].partyId = 'party-1';
  draft.customers[0].items = [
    {
      id: 'ext-line', product: '手工牛肉串', brand: '草原王', specification: '50串/盒',
      quantity: '3', unit: '盒', price: '68', catalogVariantId: null,
    },
    {
      id: 'cat-line', product: '脆皮鸡排', brand: '安井', specification: '10kg/箱',
      quantity: '1', unit: '箱', price: '100', catalogVariantId: '44444444-4444-4444-8444-444444444441',
    },
    {
      id: 'pending-ext', product: '秘制鸡翅', brand: '', specification: '1kg',
      quantity: '2', unit: '袋', price: null, catalogVariantId: null,
    },
  ];
  await agent.onShow();
  t.after(() => agent.onHide());
  assert.equal(agent.draft.id, draft.id);

  // 库外新货打开改单价弹层：默认勾选记住熟客价 -> 标记后记录为 customer_price 且不跳转、不关弹层
  agent.openPriceEditSheet(tap({ line: 'ext-line' }));
  assert.equal(agent.data.priceEditSheet.canSaveToCatalog, true);
  assert.equal(agent.data.priceEditSheet.catalogMarked, false);
  agent.editPriceModalInput(input('72'));
  agent.savePriceSheetToCatalog();
  assert.equal(navigation.length, 0, '改单价弹层标记待入库严禁跳页打断录单');
  assert.ok(agent.data.priceEditSheet, '标记后改单价弹层保持打开');
  assert.equal(agent.data.priceEditSheet.catalogMarked, true);
  assert.equal(toasts.at(-1).title, '已标为待入货品库');
  const savedSheetItem = listCatalogInbox().find(e => e.product === '手工牛肉串');
  assert.equal(savedSheetItem.hints[0].priceText, '72');
  assert.equal(savedSheetItem.hints[0].kind, 'customer_price');

  // 再次点击取消标记，改为取消熟客价勾选后再标 -> 记录为 manual_price
  agent.savePriceSheetToCatalog();
  assert.equal(agent.data.priceEditSheet.catalogMarked, false);
  assert.equal(toasts.at(-1).title, '已取消待入库标记');
  agent.togglePriceModalRemember();
  agent.savePriceSheetToCatalog();
  assert.equal(agent.data.priceEditSheet.catalogMarked, true);
  assert.equal(listCatalogInbox().find(e => e.product === '手工牛肉串').hints[0].kind, 'manual_price');

  // 库内货品打开改单价弹层不显示待入库按钮
  agent.openPriceEditSheet(tap({ line: 'cat-line' }));
  assert.equal(agent.data.priceEditSheet.canSaveToCatalog, false);

  // 待填价行（库外新货）原地轻标记不跳页，正确按 rememberRegular 判定 kind
  const pendingRows = agent.buildPriceRows();
  assert.equal(pendingRows.length, 1);
  assert.equal(pendingRows[0].canSaveToCatalog, true);
  assert.equal(pendingRows[0].catalogMarked, false);
  agent.setData({ priceDrawerRows: [{ ...pendingRows[0], price: '45', rememberRegular: true }] });
  agent.saveDrawerRowToCatalog(tap({ line: 'pending-ext' }));
  assert.equal(navigation.length, 0, '待填价抽屉行标记待入库严禁跳页');
  assert.equal(agent.data.priceDrawerRows[0].catalogMarked, true);
  const savedDrawerItem = listCatalogInbox().find(e => e.product === '秘制鸡翅');
  assert.equal(savedDrawerItem.hints[0].priceText, '45');
  assert.equal(savedDrawerItem.hints[0].kind, 'customer_price');
});

test('customers and catalog pages deduplicate create buttons and comply with static guardrails', () => {
  const catalogDir = path.join(__dirname, '..', 'code/miniprogram/pages/catalog');
  const customersDir = path.join(__dirname, '..', 'code/miniprogram/pages/customers');
  const inboxFile = path.join(__dirname, '..', 'code/miniprogram/services/catalog-inbox.ts');

  const catalogWxml = fs.readFileSync(path.join(catalogDir, 'index.wxml'), 'utf8');
  const catalogWxss = fs.readFileSync(path.join(catalogDir, 'index.wxss'), 'utf8');
  const catalogTs = fs.readFileSync(path.join(catalogDir, 'index.ts'), 'utf8');
  const customersWxml = fs.readFileSync(path.join(customersDir, 'index.wxml'), 'utf8');
  const customersWxss = fs.readFileSync(path.join(customersDir, 'index.wxss'), 'utf8');
  const inboxTs = fs.readFileSync(inboxFile, 'utf8');

  // 两页均已移除顶部右上角 .head-create，统一底部唯一入口
  assert.equal(/head-create/.test(customersWxml), false, '熟客档案页 WXML 不应再含右上角 head-create');
  assert.equal(/head-create/.test(customersWxss), false, '熟客档案页 WXSS 不应再含 head-create');
  assert.match(customersWxml, /bottom-action-bar/);
  assert.equal(/head-create/.test(catalogWxml), false, '货品库页 WXML 不应再含右上角 head-create');
  assert.equal(/head-create/.test(catalogWxss), false, '货品库页 WXSS 不应再含 head-create');
  assert.match(catalogWxml, /bottom-action-bar/);
  assert.match(catalogWxml, /待审核入库/);
  assert.match(catalogWxml, /标准挂牌价/);
  assert.match(catalogWxss, /\.inbox-actions\{display:grid;grid-template-columns:repeat\(2,minmax\(0,1fr\)\)/);
  assert.match(catalogWxss, /\.inbox-btn\{width:100%;height:var\(--tap-card-btn\);/);
  assert.match(catalogWxss, /\.row-btn\{height:var\(--tap-card-btn\);/);
  const shared = fs.readFileSync(path.join(catalogDir, '../../app.wxss'), 'utf8');
  assert.match(shared, /\.modal-btn \{ height: var\(--tap-min\);/);
  for (const source of [catalogWxml, customersWxml]) {
    assert.doesNotMatch(source, /page-title|page-head/);
    assert.match(source, /class="page-sub num"/);
    assert.match(source, /class="btn-secondary modal-close"/);
    assert.match(source, /class="retry-banner error-row">\s*<text class="retry-text">\{\{listError\}\}<\/text>\s*<button class="btn-ghost retry-inline-btn" bindtap="retryLoad"/);
    assert.match(source, /class="skeleton-card"/);
  }
  assert.match(catalogWxss, /\.form-price-input\{padding-right:156rpx/);
  assert.match(catalogWxss, /\.badge-off\{background:var\(--danger-weak\);color:var\(--danger\)/);
  assert.match(customersWxss, /\.warn-tag\s*\{[^}]*var\(--danger-weak\)[^}]*var\(--danger\)/);

  // 设计规范与静态守卫
  const stripCssComments = css => css.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.equal(/\*/.test(stripCssComments(catalogWxss)), false, '货品库 WXSS 禁用通配符 *');
  assert.equal(/\*/.test(stripCssComments(customersWxss)), false, '熟客档案 WXSS 禁用通配符 *');
  assert.equal(/\.input-clear-btn|\.input-clear-icon/.test(catalogWxss), false, '清除按钮样式须复用 app.wxss');
  assert.equal(/safe-area-inset-top/.test(catalogWxss), false, '页面根节点禁用 safe-area-inset-top');
  assert.match(catalogWxss, /safe-area-inset-bottom/);
  assert.equal(/cover-view|size="mini"/.test(catalogWxml), false, '禁用 cover-view 与 size=mini');
  assert.equal(/单据本|草稿/.test(catalogWxml), false, '配送员端禁用单据本与草稿字样');
  assert.match(catalogWxml, /type="digit"[^>]*cursor-spacing="108"/);
  assert.match(catalogWxml, /item.field === 'status' && preview.after.status === 'discontinued' \? 'badge-off'/);
  assert.match(customersWxml, /cursor-spacing="180" bindinput="inputPriceUnit"/);
  assert.equal(/\bcatch\s*(?:\([^)]*\))?\s*\{\s*\}/.test(inboxTs), false, 'catalog-inbox.ts 禁空 catch');
  assert.equal(/\.normalize\s*\(/.test(inboxTs), false, 'catalog-inbox.ts 禁用 String.prototype.normalize');
  assert.ok(inboxTs.split('\n').length - 1 <= 180, 'catalog-inbox.ts 须控制在 180 行以内');
  assert.ok(catalogTs.split('\n').length - 1 < 500, 'catalog/index.ts 须保持 500 行以内');
});

test('货品库手填、点选和清除计价单位都不能带入旧价，换单位后须重新填价才可预览', async t => {
  const { requests } = setupEnv(t, req => {
    assert.equal(req.path, '/catalog/items');
    req.ok(listPayload());
  });
  const page = loadPage('catalog');
  await page.onShow();
  page.openEdit(tap({ id: page.data.items[0].variantId }));
  page.pickFormValue(tap({ field: 'unit', value: '箱' }));
  assert.equal(page.data.form.price, '100.00');
  page.pickFormValue(tap({ field: 'unit', value: '袋' }));
  assert.equal(page.data.form.price, '');
  page.onFormInput(input('9', { field: 'price' }));
  page.onFormInput(input('斤', { field: 'unit' }));
  assert.equal(page.data.form.price, '');
  page.onFormInput(input('5', { field: 'price' }));
  page.clearFormField(tap({ field: 'unit' }));
  assert.equal(page.data.form.price, '');
  page.onFormInput(input('袋', { field: 'unit' }));
  await page.submitPreview();
  assert.match(page.data.modalError, /标准挂牌价/);
  assert.equal(requests.length, 1);
});

test('熟客价手动改单位、清空单位或切到另一单位的库内规格，均要求重新定价', t => {
  setupEnv(t, () => assert.fail('本地编辑不应产生请求'));
  const page = loadPage('customers');
  const boxes = sampleItem({ variantId: 'boxes' });
  const bags = sampleItem({ variantId: 'bags', unit: '袋' });
  page.setData({ priceMode: 'external', priceUnit: '箱', priceValue: '100', priceResults: [boxes, bags] });
  page.inputPriceUnit(input('箱'));
  assert.equal(page.data.priceValue, '100');
  page.inputPriceUnit(input('袋'));
  assert.equal(page.data.priceValue, '');
  page.inputPriceValue(input('12'));
  page.clearPriceField(tap({ field: 'priceUnit' }));
  assert.equal(page.data.priceValue, '');
  page.inputPriceUnit(input('斤'));
  page.inputPriceValue(input('6'));
  page.switchPriceMode(tap({ mode: 'catalog' }));
  assert.equal(page.data.priceValue, '');
  page.selectPriceVariant(tap({ variant: 'boxes' }));
  page.inputPriceValue(input('95'));
  page.selectPriceVariant(tap({ variant: 'boxes' }));
  assert.equal(page.data.priceValue, '95');
  page.selectPriceVariant(tap({ variant: 'bags' }));
  assert.equal(page.data.priceValue, '');
  page.inputPriceValue(input('12'));
  page.switchPriceMode(tap({ mode: 'external' }));
  assert.equal(page.data.priceValue, '');
});

for (const kind of ['manual_price', 'customer_price']) {
  test('审核入库不允许旧单位快捷填价，保留手填、风险与标准价二次确认 ' + kind, async t => {
    const { requests } = setupEnv(t, req => {
      if (req.method === 'GET') return req.ok(listPayload([]));
      if (req.path.endsWith('/preview')) {
        return req.ok({ mode: 'create', changes: [{ field: 'unit' }], warnings: [{ code: 'check' }],
          after: req.data, previewToken: 'preview' });
      }
      req.ok({});
    });
    const { entry } = toggleCatalogInboxItem({ product: '鱼丸', unit: '袋', priceText: '6.50', kind });
    const page = loadPage('catalog');
    const apply = version => page.applyInboxRefPrice(tap({ price: '6.50', version }));
    const posts = () => requests.filter(r => r.method === 'POST');
    await page.onShow();
    page.reviewInboxItem(tap({ key: entry.key }));
    const original = page.data.refVersion;
    assert.equal(page.data.form.price, '');
    assert.equal(page.data.inboxRefs[0].unit, '袋');
    page.applyInboxRefPrice(tap({ version: original, price: '1' }));
    assert.equal(page.data.form.price, '', '拒绝非当前线索的数字');
    apply(original);
    page.onFormInput(input('500g', { field: 'specification' }));
    page.pickFormValue(tap({ field: 'unit', value: '袋' }));
    assert.equal(page.data.form.price, '6.50');
    assert.equal(page.data.refVersion, original);

    for (const change of [
      () => page.pickFormValue(tap({ field: 'unit', value: '箱' })),
      () => page.onFormInput(input('包', { field: 'unit' })),
      () => page.clearFormField(tap({ field: 'unit' })),
    ]) {
      const version = page.data.refVersion;
      change();
      assert.equal(page.data.form.price, '');
      assert.equal(page.data.refsEnabled, false);
      apply(version);
      apply(page.data.refVersion);
      page.applyInboxRefPrice(tap({ price: '6.50' }));
      assert.equal(page.data.form.price, '');
      await page.submitPreview();
      assert.equal(posts().length, 0);
      page.pickFormValue(tap({ field: 'unit', value: '袋' }));
      assert.equal(page.data.refsEnabled, true);
      apply(version);
      assert.equal(page.data.form.price, '', '单位切回后仍拒绝旧按钮事件');
      apply(page.data.refVersion);
      assert.equal(page.data.form.price, '6.50');
    }

    page.pickFormValue(tap({ field: 'unit', value: '箱' }));
    const manual = kind === 'manual_price' ? '6.50' : '52.35';
    const cents = kind === 'manual_price' ? 650 : 5235;
    page.onFormInput(input(manual, { field: 'price' }));
    apply(original);
    assert.equal(page.data.form.price, manual, '明确手填的新单位价格可以与旧单位数值相同');
    await page.submitPreview();
    await page.submitConfirm();
    assert.match(page.data.modalError, /风险/);
    page.toggleWarningAck();
    await page.submitConfirm();
    assert.match(page.data.modalError, /标准挂牌价/);
    assert.equal(posts().length, 1);
    page.toggleStandardPriceAck();
    await page.submitConfirm();
    assert.deepEqual(posts().map(r => [r.path, r.data.unit, r.data.priceCents]), [
      ['/catalog/items/preview', '箱', cents], ['/catalog/items/confirm', '箱', cents],
    ]);
    assert.equal(listCatalogInbox().length, 0);
  });
}

test('审核价按原单位精确匹配全半角、空白和大小写，不接受同层异单位及无来源单位', async t => {
  setupEnv(t, req => req.ok(listPayload([])));
  const page = loadPage('catalog');
  for (const unit of ['ＫＧ', '', '包']) {
    const { entry } = toggleCatalogInboxItem({ product: '鱼丸', unit, priceText: '2.50' });
    await page.onShow();
    page.reviewInboxItem(tap({ key: entry.key }));
    if (!unit) assert.equal(page.data.refsEnabled, false);
    page.onFormInput(input(unit === 'ＫＧ' ? ' k g ' : '袋', { field: 'unit' }));
    page.applyInboxRefPrice(tap({ price: '2.50', version: page.data.refVersion }));
    assert.equal(page.data.form.price, unit === 'ＫＧ' ? '2.50' : '');
    page.closeModal();
  }
});

test('货品库重试保留已提交的搜索、筛选和分页偏移，不丢已有页或追加两次', async t => {
  let fail = false;
  const { requests } = setupEnv(t, req => {
    if (fail) return req.ok({ message: '稍后重试' }, 503);
    const offset = Number(req.query.get('offset'));
    req.ok({ ...listPayload([sampleItem({ variantId: 'v' + offset })]), total: 3, hasMore: offset < 2 });
  });
  const page = loadPage('catalog');
  await page.onShow();
  page.onSearchInput(input('鱼 丸'));
  await page.setStatusFilter(tap({ status: 'active' }));
  await page.loadMore();
  fail = true;
  await page.loadMore();
  assert.ok(page.data.listError);
  assert.deepEqual(page.data.items.map(item => item.variantId), ['v0', 'v1']);
  const failed = requests.at(-1).query;
  assert.deepEqual(Object.fromEntries(failed), { q: '鱼 丸', status: 'active', limit: '50', offset: '2' });
  page.onSearchInput(input('未提交的新关键词'));
  fail = false;
  const pending = page.retryLoad();
  assert.equal(page.data.loadingMore, true);
  await page.retryLoad();
  await pending;
  assert.equal(requests.at(-1).query.toString(), failed.toString());
  assert.equal(page.data.listError, '');
  assert.equal(page.data.loadingMore, false);
  assert.deepEqual(page.data.items.map(item => item.variantId), ['v0', 'v1', 'v2']);
  fail = true;
  await page.setStatusFilter(tap({ status: 'discontinued' }));
  assert.ok(page.data.listError);
  assert.equal(page.data.items.length, 3);
  fail = false;
  await page.retryLoad();
  assert.equal(requests.at(-1).query.get('offset'), '0');
  assert.equal(requests.at(-1).query.get('status'), 'discontinued');
  assert.equal(requests.at(-1).query.get('q'), '未提交的新关键词');
  assert.deepEqual(page.data.items.map(item => item.variantId), ['v0']);
});
