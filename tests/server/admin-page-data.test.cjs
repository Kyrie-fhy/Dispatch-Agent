const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');

const { adminDataScript } = require('../../code/server-dist/server/admin/page-data');
const { adminCatalogScript } = require('../../code/server-dist/server/admin/page-data-catalog');
const { adminCatalogModalsScript } = require('../../code/server-dist/server/admin/page-data-catalog-modals');
const { adminCustomersScript } = require('../../code/server-dist/server/admin/page-data-customers');
const { adminQualityScript } = require('../../code/server-dist/server/admin/page-data-quality');
const { adminMistakesScript } = require('../../code/server-dist/server/admin/page-data-mistakes');
const { adminDataEventsScript } = require('../../code/server-dist/server/admin/page-data-events');
const { adminShellHtml, adminShellScript } = require('../../code/server-dist/server/admin/page-shell');
const { adminOpsScript } = require('../../code/server-dist/server/admin/page-ops');
const { adminPage } = require('../../code/server-dist/server/admin/page');

const flush = async (rounds = 20) => {
  for (let i = 0; i < rounds; i++) await new Promise(resolve => setImmediate(resolve));
};

const voidTags = new Set(['INPUT', 'BR', 'HR', 'IMG', 'META', 'LINK']);
const decodeHtml = text => String(text)
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
  .replace(/&#39;/g, "'").replace(/&amp;/g, '&');

class FakeClassList {
  constructor(node) { this.node = node; }
  _set() { return new Set(String(this.node.attributes.class || '').split(/\s+/).filter(Boolean)); }
  _save(set) { this.node.attributes.class = [...set].join(' '); }
  add(...names) { const s = this._set(); names.forEach(n => n && s.add(n)); this._save(s); }
  remove(...names) { const s = this._set(); names.forEach(n => s.delete(n)); this._save(s); }
  contains(name) { return this._set().has(name); }
  toggle(name, force) {
    const s = this._set();
    const on = force === undefined ? !s.has(name) : Boolean(force);
    if (on) s.add(name); else s.delete(name);
    this._save(s);
    return on;
  }
}

class FakeNode {
  constructor(doc, tagName, text = null) {
    this.ownerDocument = doc;
    this.tagName = tagName ? tagName.toUpperCase() : '#TEXT';
    this.nodeType = text === null ? 1 : 3;
    this.textData = text === null ? '' : String(text);
    this.attributes = {};
    this.children = [];
    this.parentNode = null;
    this.listeners = {};
    this.disabled = false;
    this.checked = false;
    this.value = '';
    this.scrollTop = 0;
    this.classList = new FakeClassList(this);
  }
  get isConnected() {
    let cur = this;
    while (cur) { if (cur === this.ownerDocument.body) return true; cur = cur.parentNode; }
    return false;
  }
  get id() { return this.attributes.id || ''; }
  set id(v) { this.attributes.id = String(v); }
  get className() { return this.attributes.class || ''; }
  set className(v) { this.attributes.class = String(v); }
  setAttribute(name, value) {
    const val = String(value);
    this.attributes[name] = val;
    if (name === 'value') this.value = val;
    if (name === 'checked') this.checked = true;
    if (name === 'disabled') this.disabled = true;
  }
  getAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null; }
  appendChild(child) {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.children.push(child);
    return child;
  }
  removeChild(child) {
    const idx = this.children.indexOf(child);
    if (idx >= 0) this.children.splice(idx, 1);
    child.parentNode = null;
    return child;
  }
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
  focus() { this.ownerDocument.activeElement = this; }
  click() { this.ownerDocument._fire(this, 'click'); }
  scrollIntoView() {}
  get textContent() {
    if (this.nodeType === 3) return this.textData;
    return this.children.map(c => c.textContent).join('');
  }
  set textContent(val) {
    if (this.nodeType === 3) { this.textData = String(val); return; }
    this.children = [new FakeNode(this.ownerDocument, null, val)];
    this.children[0].parentNode = this;
  }
  get innerHTML() { return this._rawHtml || ''; }
  set innerHTML(html) {
    this._rawHtml = String(html);
    this.children = [];
    for (const child of parseHtml(this.ownerDocument, this._rawHtml)) this.appendChild(child);
    this._syncSelectValues();
  }
  _syncSelectValues() {
    if (this.tagName === 'SELECT') {
      const options = this.querySelectorAll('option');
      const selected = options.find(o => Object.prototype.hasOwnProperty.call(o.attributes, 'selected')) || options[0];
      if (selected) this.value = selected.attributes.value ?? selected.textContent;
    }
    if (this.tagName === 'TEXTAREA') {
      this.value = this.textContent;
    }
    for (const child of this.children) if (child.nodeType === 1) child._syncSelectValues();
  }
  matches(selector) {
    if (this.nodeType !== 1) return false;
    if (selector.includes(',')) return selector.split(',').some(part => this.matches(part.trim()));
    const parts = selector.trim().split(/\s+/);
    if (parts.length > 1) {
      if (!this.matches(parts[parts.length - 1])) return false;
      let cur = this.parentNode;
      let idx = parts.length - 2;
      while (cur && idx >= 0) {
        if (cur.matches(parts[idx])) idx -= 1;
        cur = cur.parentNode;
      }
      return idx < 0;
    }
    const sel = parts[0];
    if (sel.startsWith('#')) return this.id === sel.slice(1);
    if (sel.startsWith('.')) return this.classList.contains(sel.slice(1));
    const attrChecked = /^([a-z0-9_-]*)\[([^=\]]+)(?:="([^"]*)")?\](:checked)?$/i.exec(sel);
    if (attrChecked) {
      const [, tag, attr, expected, checkedFlag] = attrChecked;
      if (tag && this.tagName !== tag.toUpperCase()) return false;
      if (expected !== undefined) {
        if (this.getAttribute(attr) !== expected) return false;
      } else if (this.getAttribute(attr) === null) return false;
      if (checkedFlag && !this.checked) return false;
      return true;
    }
    return this.tagName === sel.toUpperCase();
  }
  closest(selector) {
    let cur = this;
    while (cur && cur.nodeType === 1) {
      if (cur.matches(selector)) return cur;
      cur = cur.parentNode;
    }
    return null;
  }
  querySelectorAll(selector) {
    const out = [];
    const visit = node => {
      for (const child of node.children) {
        if (child.nodeType === 1) {
          if (child.matches(selector)) out.push(child);
          visit(child);
        }
      }
    };
    visit(this);
    return out;
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
}

function parseHtml(doc, html) {
  const root = new FakeNode(doc, 'div');
  const stack = [root];
  const re = /<\/([a-zA-Z0-9-]+)\s*>|<([a-zA-Z0-9-]+)([^<>]*?)(\/?)>/g;
  let last = 0;
  let m;
  while ((m = re.exec(html))) {
    if (m.index > last) {
      stack[stack.length - 1].appendChild(new FakeNode(doc, null, decodeHtml(html.slice(last, m.index))));
    }
    last = re.lastIndex;
    if (m[1]) {
      const tag = m[1].toUpperCase();
      for (let i = stack.length - 1; i > 0; i--) {
        if (stack[i].tagName === tag) { stack.length = i; break; }
      }
      continue;
    }
    const node = new FakeNode(doc, m[2]);
    for (const a of (m[3] || '').matchAll(/([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g)) {
      node.setAttribute(a[1], decodeHtml(a[2] ?? a[3] ?? a[4] ?? ''));
    }
    stack[stack.length - 1].appendChild(node);
    if (!voidTags.has(node.tagName) && m[4] !== '/') stack.push(node);
  }
  if (last < html.length) {
    stack[stack.length - 1].appendChild(new FakeNode(doc, null, decodeHtml(html.slice(last))));
  }
  return root.children.slice();
}

function createHarness(handler) {
  const doc = {
    listeners: {},
    activeElement: null,
    createElement(tag) { return new FakeNode(doc, tag); },
    getElementById(id) { return doc.body.querySelector('#' + id); },
    querySelector(sel) { return doc.body.querySelector(sel); },
    querySelectorAll(sel) { return doc.body.querySelectorAll(sel); },
    addEventListener(type, fn) { (doc.listeners[type] ||= []).push(fn); },
    _fire(node, type, extra = {}) {
      const event = { type, target: node, currentTarget: node, preventDefault() {}, stopPropagation() {}, ...extra };
      let cur = node;
      while (cur) {
        for (const fn of (cur.listeners[type] || []).slice()) fn.call(cur, event);
        cur = cur.parentNode;
      }
      for (const fn of (doc.listeners[type] || []).slice()) fn.call(doc, event);
    },
  };
  doc.body = new FakeNode(doc, 'body');
  doc.body.innerHTML = adminShellHtml;

  const calls = [];
  const copied = [];
  const storage = new Map();
  const resJson = (status, data) => ({
    status,
    ok: status >= 200 && status < 300,
    text: async () => data === undefined ? '' : JSON.stringify(data),
    blob: async () => ({ size: 10 }),
  });

  const sandbox = {
    document: doc,
    sessionStorage: {
      getItem: k => storage.has(k) ? storage.get(k) : null,
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: k => storage.delete(k),
    },
    localStorage: {
      getItem: () => null,
      setItem: () => {},
      removeItem: () => {},
    },
    navigator: {
      clipboard: { writeText: async text => { copied.push(text); } },
    },
    URL: { createObjectURL: () => 'blob:mock', revokeObjectURL: () => {} },
    console,
    setTimeout: (fn, ms) => (ms >= 1000 ? 0 : setTimeout(fn, 0)),
    clearTimeout,
    fetch: async (url, init = {}) => {
      const call = {
        url: String(url),
        method: init.method || 'GET',
        body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
      };
      calls.push(call);
      const custom = handler ? handler(call, resJson) : undefined;
      if (custom !== undefined) return custom;
      const path = call.url.replace('/admin/api', '');
      if (path === '/accounts') return resJson(200, { accounts: [{ id: 'acc-1', remarkName: '张师傅', disabled: false, missingUnitCount: 0, openMistakeCount: 1 }] });
      if (path === '/system/status') return resJson(200, { database: { reachable: true }, wechat: {}, models: {} });
      if (path === '/accounts/acc-1/dashboard') {
        return resJson(200, {
          pulse: { stage: 'draft', storeCount: 1, deliveredCount: 0, pendingPriceCount: 0, knownAmountCents: 1980 },
          todos: { missingUnitCount: 0, attentionTurnCount7d: 1, openMistakeCount: 1 },
          ai7d: {
            turnCount: 4, avgElapsedMs: 1100, inputTokens: 120, outputTokens: 40, estimatedCostYuan: 0.02,
            autoPriceHitRate: { numerator: 3, denominator: 4, rate: 0.75 },
            firstPassRate: { numerator: 3, denominator: 4, rate: 0.75 },
            manualDiff7d: { saveCount: 1, editedLineCount: 1, correctedLineCount: 1, deletedLineCount: 0, addedLineCount: 0, topEditedFields: [{ field: 'price', count: 1 }] },
            topRules: [{ ruleId: 'catalog.unit_mismatch', decision: 'block', layer: 'catalog', count: 2, turnCount: 2 }],
          },
        });
      }
      return resJson(200, {});
    },
  };
  sandbox.window = sandbox;
  const ctx = vm.createContext(sandbox);
  for (const script of [adminShellScript, adminOpsScript, adminDataScript]) {
    new vm.Script(script).runInContext(ctx);
  }
  const App = sandbox.__dispatchAdmin;
  const open = async section => {
    sandbox.sessionStorage.setItem('dispatchAdminToken', 'test-token-1234567890');
    App.state.token = 'test-token-1234567890';
    await App.loadAccounts();
    App.navigate(section);
    await flush();
  };
  return { doc, App, calls, copied, open, sandbox };
}

test('G8-B admin page-data split exports valid fragments and full adminPage assembly', () => {
  for (const [name, value] of [
    ['adminDataScript', adminDataScript],
    ['adminCatalogScript', adminCatalogScript],
    ['adminCatalogModalsScript', adminCatalogModalsScript],
    ['adminCustomersScript', adminCustomersScript],
    ['adminQualityScript', adminQualityScript],
    ['adminMistakesScript', adminMistakesScript],
    ['adminDataEventsScript', adminDataEventsScript],
  ]) {
    assert.equal(typeof value, 'string', `${name} 必须导出字符串`);
    assert.ok(value.trim().length > 0, `${name} 不能为空`);
  }
  assert.doesNotThrow(() => new vm.Script(adminDataScript));
  assert.ok(adminPage.includes('window.__dispatchAdmin.boot()'));
  assert.ok(adminPage.includes('views.catalog'));
  assert.ok(adminPage.includes('views.customers'));
  assert.ok(adminPage.includes('views.quality'));
  assert.ok(adminPage.includes('views.mistakes'));
});

test('G8-B admin catalog section preserves search, filter, Enter test-query (IME safe), and quick toggle', async () => {
  const catalog = {
    catalogRevision: 3,
    importedAt: '2026-12-01T08:00:00Z',
    categories: ['冻品'],
    summary: { productCount: 1, variantCount: 2, activeVariantCount: 1, discontinuedVariantCount: 1, missingUnitVariantCount: 1 },
    items: [
      {
        productId: 'p1', variantId: 'v1', product: '鱼豆腐', brand: '安井', category: '冻品',
        packaging: '袋装', flavorOrGrade: '原味', specification: '500g', unit: '箱', priceCents: 8200,
        status: 'active', aliases: ['鱼豆付'], brandAliases: [], productCode: 'P001', variantCode: 'V001',
      },
      {
        productId: 'p1', variantId: 'v2', product: '鱼豆腐', brand: '安井', category: '冻品',
        packaging: '袋装', flavorOrGrade: '香辣', specification: '250g', unit: null, priceCents: 4200,
        status: 'discontinued', aliases: [], brandAliases: [], productCode: 'P001', variantCode: 'V002',
      },
    ],
  };
  const { doc, calls, open } = createHarness((call, resJson) => {
    const path = call.url.replace('/admin/api', '');
    if (path === '/accounts/acc-1/catalog') return resJson(200, catalog);
    if (path === '/accounts/acc-1/customers') return resJson(200, { customers: [] });
    if (path === '/accounts/acc-1/catalog/test-query') {
      return resJson(200, { status: 'active', priceCents: 8200, priceSource: 'catalog', item: catalog.items[0] });
    }
    if (path === '/accounts/acc-1/catalog/variants/v1' && call.method === 'PATCH') {
      catalog.items[0].status = call.body.status;
      catalog.catalogRevision += 1;
      return resJson(200, { catalogRevision: catalog.catalogRevision, item: catalog.items[0] });
    }
    return undefined;
  });

  await open('catalog');
  assert.equal(doc.querySelectorAll('#catalogRows tr').length, 2);

  // Filter missing unit
  doc._fire(doc.querySelector('[data-catalog-status="missing"]'), 'click');
  assert.equal(doc.querySelectorAll('#catalogRows tr').length, 1);

  // Reset filter via status=all then search
  doc._fire(doc.querySelector('[data-catalog-status="all"]'), 'click');
  const search = doc.getElementById('catalog-search');
  search.value = '不存在的货';
  doc._fire(search, 'input');
  assert.ok(doc.getElementById('catalogRows').innerHTML.includes('重置筛选'));
  doc._fire(doc.querySelector('[data-catalog-reset]'), 'click');
  assert.equal(doc.querySelectorAll('#catalogRows tr').length, 2);

  // IME composing Enter must NOT trigger test-query
  const qInput = doc.getElementById('catalog-query-text');
  qInput.value = '安井鱼豆腐 2箱';
  doc._fire(qInput, 'keydown', { key: 'Enter', isComposing: true });
  await flush();
  assert.equal(calls.filter(c => c.url.includes('/test-query')).length, 0);

  // Normal Enter triggers test-query
  doc._fire(qInput, 'keydown', { key: 'Enter', isComposing: false });
  await flush();
  assert.equal(calls.filter(c => c.url.includes('/test-query')).length, 1);
  assert.ok(doc.getElementById('catalog-query-result').innerHTML.includes('已自动配价'));

  // Quick toggle sends PATCH and refreshes in place
  doc._fire(doc.querySelector('[data-catalog-toggle="v1"]'), 'click');
  await flush();
  const patch = calls.find(c => c.method === 'PATCH' && c.url.includes('/catalog/variants/v1'));
  assert.ok(patch);
  assert.equal(patch.body.status, 'discontinued');
});

test('G8-B admin customers section preserves search, history prices toggle, and alias 409 conflict ack', async () => {
  const { doc, calls, open } = createHarness((call, resJson) => {
    const path = call.url.replace('/admin/api', '');
    if (path === '/accounts/acc-1/customers') {
      return resJson(200, {
        customers: [{
          id: 'c1', name: '宏伟超市', deliveredTripCount: 3, lastDeliveredAt: '2026-12-01T10:00:00Z',
          aliases: [{ alias: '老宏' }],
        }],
      });
    }
    if (path === '/accounts/acc-1/customers/c1/prices') {
      return resJson(200, { sales: [{ issuedAt: '2026-12-01T10:00:00Z', productName: '鱼豆腐', brand: '安井', spec: '500g', unit: '箱', receivedQuantity: '2', unitPriceCents: 8000 }] });
    }
    if (path === '/accounts/acc-1/customer-aliases' && call.method === 'POST') {
      if (!call.body.allowRebind) return resJson(409, { code: 'customer_alias_conflict', message: 'conflict' });
      return resJson(200, { ok: true });
    }
    return undefined;
  });

  await open('customers');
  assert.ok(doc.getElementById('customerList').textContent.includes('宏伟超市'));

  // Expand prices
  doc._fire(doc.querySelector('[data-customer-prices="c1"]'), 'click');
  await flush();
  assert.ok(doc.getElementById('customerPrices-c1').innerHTML.includes('¥80.00'));

  // Add alias -> 409 -> check ack -> succeed
  doc._fire(doc.querySelector('[data-customer-alias-add="c1"]'), 'click');
  const aliasInput = doc.getElementById('customerAliasInput');
  aliasInput.value = '宏记';
  const confirmBtn = doc.querySelector('#modalRoot [data-modal-confirm]');
  doc._fire(confirmBtn, 'click');
  await flush();
  assert.ok(doc.getElementById('customerAliasAck'), '409 冲突后应渲染二次确认勾选框');
  doc.getElementById('customerAliasAck').checked = true;
  doc._fire(confirmBtn, 'click');
  await flush();
  const aliasPosts = calls.filter(c => c.url.includes('/customer-aliases') && c.method === 'POST');
  assert.equal(aliasPosts.length, 2);
  assert.equal(aliasPosts[1].body.allowRebind, true);
});

test('G8-B admin quality, mistakes, and dashboard preserve 7.2 metrics, prototype guards, XSS escaping, and actions', async () => {
  const { doc, calls, copied, open } = createHarness((call, resJson) => {
    const path = call.url.replace('/admin/api', '');
    if (path.startsWith('/accounts/acc-1/quality-turns')) {
      return resJson(200, {
        summary: {
          topRules: [{ ruleId: 'edit.bad<svg>', decision: 'constructor', layer: 'edit', count: 4, turnCount: 2 }],
        },
        turns: [{
          id: 'turn-72', createdAt: '2026-12-10T08:00:00Z', elapsedMs: 950,
          status: 'completed', undone: false, unpriced: false, question: false, manualEdited: true,
          userText: '来两箱<script>alert(1)</script>', assistantText: '已整理', materials: [],
          events: [
            { seq: 1, kind: 'model', payload: { model: 'vision-1', promptVersion: 'v5', outcome: 'received_json', attempt: 2, elapsedMs: 120, inputTokens: 20, outputTokens: 10, materialId: 'mat12345-abcd' } },
            { seq: 2, kind: 'tool', payload: { name: 'import_image', arguments: { materialId: 'mat12345-abcd' }, result: { outcome: 'applied', rawExtraction: { operationCount: 1, truncated: false, operations: [{ customer: '<img src=x>', product: '水饺', quantity: '2', unit: '箱' }] } } } },
          ],
          manualDiffs: [{
            createdAt: '2026-12-10T08:01:00Z',
            changes: [{ kind: 'edited', customer: '甲店', product: '水饺', fields: [{ field: 'toString', before: '1', after: '2' }] }],
          }],
        }],
      });
    }
    if (path.startsWith('/accounts/acc-1/mistakes?')) {
      return resJson(200, {
        mistakes: [{
          turnId: 'turn-72', category: '货品认错', status: 'open', createdAt: '2026-12-10T08:05:00Z',
          userTextPreview: '原始<script>x</script>', expectedOutcome: '正确结果', note: '', hasImages: true,
        }],
      });
    }
    if (path === '/accounts/acc-1/mistakes/turn-72' && call.method === 'PATCH') {
      return resJson(200, { ok: true });
    }
    if (path === '/accounts/acc-1/mistakes/turn-72/export') {
      return resJson(200, { turnId: 'turn-72', redacted: true });
    }
    return undefined;
  });

  // Dashboard 7.2 firstPassRate + topRules
  await open('dashboard');
  const dashHtml = doc.getElementById('view').innerHTML;
  assert.ok(dashHtml.includes('AI 一次做对率'));
  assert.ok(dashHtml.includes('75.0%'));
  assert.ok(dashHtml.includes('catalog.unit_mismatch'));

  // Quality 7.2 manual_edited filter + topRules + manualDiffs + rawExtraction + XSS + prototype guards
  await open('quality');
  doc._fire(doc.querySelector('[data-quality-filter="manual_edited"]'), 'click');
  await flush();
  assert.ok(calls.some(c => c.url.includes('/quality-turns?filter=manual_edited')));
  const qHtml = doc.getElementById('view').innerHTML;
  assert.ok(qHtml.includes('有人工改单'));
  assert.ok(qHtml.includes('edit.bad&lt;svg&gt;'));
  assert.ok(qHtml.includes('>constructor<'));
  assert.ok(qHtml.includes('toString：1 → 2'));
  assert.ok(qHtml.includes('&lt;img src=x&gt;'));
  assert.ok(qHtml.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.equal(qHtml.includes('<script>alert(1)</script>'), false);
  assert.ok(qHtml.includes('第 2 次尝试'));
  assert.ok(qHtml.includes('图片 #mat12345'));

  // Mistakes section: XSS escape, status patch, and copy redacted case
  await open('mistakes');
  const mHtml = doc.getElementById('view').innerHTML;
  assert.ok(mHtml.includes('&lt;script&gt;x&lt;/script&gt;'));
  assert.equal(mHtml.includes('<script>x</script>'), false);

  doc._fire(doc.querySelector('[data-mistake-copy="turn-72"]'), 'click');
  await flush();
  assert.equal(copied.length, 1);
  assert.ok(copied[0].includes('"redacted": true'));

  doc._fire(doc.querySelector('[data-mistake-status="turn-72"]'), 'click');
  await flush();
  const statusPatch = calls.find(c => c.method === 'PATCH' && c.url.includes('/mistakes/turn-72'));
  assert.ok(statusPatch);
  assert.equal(statusPatch.body.status, 'resolved');
});
