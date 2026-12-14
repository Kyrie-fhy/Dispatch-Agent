const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { emptyTrip } = require('../code/dist/core/trips');
const { agentSession } = require('../code/dist/services/agent-session');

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
  };
  t.after(() => {
    agentSession.token = '';
    agentSession.disabledMessage = '';
    delete global.wx;
    delete global.Page;
  });
  return { requests, navigation, toasts };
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

test('profile opens catalog self-service page and catalog page runs preview -> warning ack -> confirm flow', async t => {
  let revision = 2;
  let items = [sampleItem()];
  const { requests, navigation, toasts } = setupEnv(t, req => {
    if (req.method === 'GET' && req.path === '/catalog/items') {
      return req.ok(listPayload(items, revision));
    }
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

  const profile = loadPage('profile');
  profile.openCatalog();
  assert.equal(navigation.at(-1), '/pages/catalog/index');

  const page = loadPage('catalog');
  await page.onShow();
  assert.equal(page.data.loaded, true);
  assert.equal(page.data.items.length, 1);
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

test('catalog page handles 409 revision conflict, 403 account_disabled, and order-sheet create prefill', async t => {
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

  // 订单本「顺手入库」跳转参数预填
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
  assert.equal(page.data.form.brand, '双汇');
  assert.equal(page.data.form.specification, '2kg/袋');
  assert.equal(page.data.form.unit, '袋');
  assert.equal(page.data.form.price, '36');

  // 409 冲突自动刷新版本号并提示
  failMode = 'conflict';
  await page.submitPreview();
  assert.match(page.data.modalError, /货品库已更新/);
  assert.equal(page.data.catalogRevision, 5);

  // 403 account_disabled 清会话切受限卡
  failMode = 'disabled';
  page.closeModal();
  await page.retryLoad();
  assert.equal(page.data.signedIn, false);
  assert.equal(page.data.authGate, 'disabled');
  assert.equal(agentSession.token, '');
  page.goAssistant();
  assert.equal(navigation.at(-1), '/pages/agent/index');
});

test('agent order sheet opens prefilled catalog create flow for external items only', async t => {
  const { navigation } = setupEnv(t, req => req.ok({}));
  const agent = loadPage('agent');
  let idSeq = 0;
  const draft = emptyTrip(() => `id-${++idSeq}`);
  draft.revision = 4;
  draft.customers[0].customer = '张记烧烤';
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
  agent.draft = draft;

  // 库外新货打开改单价弹层允许顺手入库
  agent.openPriceEditSheet(tap({ line: 'ext-line' }));
  assert.equal(agent.data.priceEditSheet.canSaveToCatalog, true);
  agent.editPriceModalInput(input('72'));
  agent.savePriceSheetToCatalog();
  const sheetUrl = navigation.at(-1);
  assert.ok(sheetUrl.startsWith('/pages/catalog/index?mode=create&'));
  assert.match(sheetUrl, /product=%E6%89%8B%E5%B7%A5%E7%89%9B%E8%82%89%E4%B8%B2/);
  assert.match(sheetUrl, /price=72/);

  // 库内货品打开改单价弹层不显示顺手入库
  agent.openPriceEditSheet(tap({ line: 'cat-line' }));
  assert.equal(agent.data.priceEditSheet.canSaveToCatalog, false);

  // 待填价行（库外新货）支持直接跳转顺手入库
  const pendingRows = agent.buildPriceRows();
  assert.equal(pendingRows.length, 1);
  assert.equal(pendingRows[0].canSaveToCatalog, true);
  agent.setData({ priceDrawerRows: [{ ...pendingRows[0], price: '45' }] });
  agent.saveDrawerRowToCatalog(tap({ line: 'pending-ext' }));
  const drawerUrl = navigation.at(-1);
  assert.match(drawerUrl, /product=%E7%A7%98%E5%88%B6%E9%B8%A1%E7%BF%85/);
  assert.match(drawerUrl, /price=45/);
});

test('catalog page complies with miniprogram design and static guardrails', () => {
  const dir = path.join(__dirname, '..', 'code/miniprogram/pages/catalog');
  const wxml = fs.readFileSync(path.join(dir, 'index.wxml'), 'utf8');
  const wxss = fs.readFileSync(path.join(dir, 'index.wxss'), 'utf8');

  assert.equal(/\*/.test(wxss), false, 'WXSS 禁用通配符 *');
  assert.equal(/\.input-clear-btn|\.input-clear-icon/.test(wxss), false, '清除按钮样式须复用 app.wxss');
  assert.equal(/safe-area-inset-top/.test(wxss), false, '页面根节点禁用 safe-area-inset-top');
  assert.match(wxss, /safe-area-inset-bottom/);
  assert.equal(/cover-view|size="mini"/.test(wxml), false, '禁用 cover-view 与 size=mini');
  assert.equal(/单据本|草稿/.test(wxml), false, '配送员端禁用单据本与草稿字样');
  assert.match(wxml, /type="digit"[^>]*cursor-spacing="28"/);
});
