const test = require('node:test');
const assert = require('node:assert/strict');
const { nextFocus, measureEdit, shopPosition, issuedReceipt } = require('../code/dist/pages/agent/focus-flow');
const { buildPendingQueue } = require('../code/dist/pages/agent/pending-queue');

const line = (id, overrides = {}) => ({ id, product: id, price: null, quantity: '4', unit: '',
  specification: '', brand: '', ...overrides });
const shop = (id, ...items) => ({ id, customer: id, partyId: null, items });
const draft = (...customers) => ({ id: 'trip', revision: 1, customers });
const queue = d => buildPendingQueue(d, false);
const advance = (d, prev = null, enter = false) => nextFocus(d, queue(d), prev, enter);

test('focus: batch changes only unquoted rows without units in this shop', () => {
  const d = draft(shop('宋总', line('海螺'), line('章鱼丸'),
    line('已有单位', { unit: '盒', price: '5' })), shop('北街', line('另店')));
  const q = queue(d), f = advance(d);
  assert.deepEqual([f.phase, f.product, f.batch, f.done, f.count], ['question', '海螺', 2, 0, 3]);
  const edit = (flow = f, key = f.key, unit = '袋') => measureEdit(d, q, flow, key, unit, true);
  assert.equal(edit({ ...f, quantity: '0' }), undefined);
  assert.equal(edit(f, 'wrong'), undefined);
  assert.equal(edit(f, f.key, '桶'), undefined);
  const customers = edit({ ...f, quantity: '6' });
  assert.deepEqual(customers[0].items.map(l => [l.quantity, l.unit, l.price]), [['6', '袋', null], ['4', '袋', null], ['4', '盒', '5']]);
  assert.equal(customers[0].items[0].priceSource, undefined);
  assert.equal(customers[1].items[0].unit, '');
  assert.equal(d.customers[0].items[0].price, null);
  const next = { ...d, customers, revision: 2 };
  const second = advance(next, f);
  assert.deepEqual([second.customer, second.batch, second.done, second.count], ['北街', 1, 2, 3]);
  assert.equal(measureEdit(next, queue(next), second, second.key, '袋', true), undefined);
  assert.equal(measureEdit(next, q, f, f.key, '袋', false), undefined);
  assert.equal(nextFocus(next, q, f), null);
  assert.equal(advance({ ...next, id: 'new' }, second).done, 0);
});

test('focus: only genuine catalog or customer matches count after recalculation, never deletions or manual edits', () => {
  const d = draft(shop('宋总', line('A'), line('B'), line('C'), line('D'), line('E'), line('F', { unit: '件', price: '1.01' })));
  const f = advance(d);
  assert.equal(f.beforeCents, 404);
  const shopA = shop('宋总', line('A', { unit: '袋', price: '2.10', priceSource: 'catalog' }),
    line('B', { unit: '箱', price: '3', priceSource: 'customer_history' }),
    line('C', { unit: '件', price: '4', priceSource: 'manual' }), line('E', { unit: '箱' }), d.customers[0].items[5]);
  const next = { ...draft(shopA), revision: 2 };
  const done = advance(next, f);
  assert.deepEqual([done.phase, done.automatic, done.missing.length, done.done, done.count], ['recount', 2, 5, 5, 5]);
  assert.equal(queue(next).knownTotalCents, 4044);
  assert.equal(queue(next).priceCount, 1);
  assert.deepEqual(advance(next, done), done);
  const pricing = advance(next, done, true);
  assert.deepEqual([pricing.phase, pricing.automatic, pricing.done, pricing.count], ['prices', 2, 0, 1]);
  assert.equal(shopPosition(pricing, queue(next).prices[0]), '本店 1/1');
  assert.equal(shopPosition(pricing, { draftCustomerId: 'other', lineId: 'E' }), '');
  shopA.items[3].price = '9.50';
  assert.equal(advance(next, pricing).phase, 'ready');
  assert.equal(advance(draft(), f), null);
});

test('focus: a mismatch returned after unit entry is a new confirmation, cannot be skipped as a completed measure', () => {
  const d = draft(shop('南街', line('鱼饼')));
  const first = advance(d);
  const next = draft(shop('南街', line('鱼饼', { unit: '箱', catalogStatus: 'unit_mismatch' })));
  next.revision++;
  const review = advance(next, first);
  assert.deepEqual([review.phase, review.label, review.done, review.count], ['question', '核单位', 1, 2]);
  assert.ok(review.task.review);
  const reviewed = buildPendingQueue(next, false, [], null, [review.task.review]);
  assert.equal(nextFocus(next, reviewed, review).phase, 'recount');
  assert.equal(reviewed.priceCount, 1);
});

test('focus: issued totals keep unknown prices separate and do not display a zero-priced receipt', () => {
  const a = line('水饺', { unit: '箱' }), b = line('鱼饼', { unit: '盒' });
  const d = draft(shop('南街', a, b));
  assert.equal(issuedReceipt(d), '1 家 · 2 样 · 待填价');
  a.price = '3.05';
  assert.equal(issuedReceipt(d), '1 家 · 2 样 · ¥12.20 · 1 样待填价');
});

test('focus: every quoted source is excluded from the batch count and writes, even as the active task', () => {
  for (const priceSource of ['spoken', 'manual', 'catalog', 'customer_price', 'customer_history']) {
    const quoted = line('报价', { price: '28.50', priceSource });
    const others = [line('海螺'), line('虾丸')];
    const fixed = line('已定', { unit: '盒', price: '2' });
    const north = shop('北街', line('海螺'));
    const d = draft(shop('南街', ...others, quoted, fixed), north);
    const f = advance(d);
    assert.equal(f.batch, 2);
    const next = measureEdit(d, queue(d), f, f.key, '袋', true);
    assert.deepEqual(next, [shop('南街', ...others.map(l => ({ ...l, unit: '袋' })), quoted, fixed), north]);
    const current = draft(shop('南街', quoted, ...others), north);
    const focus = advance(current);
    assert.equal(focus.batch, 0);
    assert.equal(focus.quote, '28.50');
    assert.equal(measureEdit(current, queue(current), focus, focus.key, '袋', true), undefined);
    assert.deepEqual(measureEdit(current, queue(current), focus, focus.key, '袋', false),
      [shop('南街', { ...quoted, unit: '袋' }, ...others), north]);
  }
});
