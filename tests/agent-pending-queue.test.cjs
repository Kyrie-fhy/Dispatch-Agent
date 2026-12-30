const test = require('node:test');
const assert = require('node:assert/strict');
const { buildPendingQueue, pendingLine } = require('../code/dist/pages/agent/pending-queue');
const { draftSummary } = require('../code/dist/pages/agent/view-model');
const { emptyTrip, previewTrip } = require('../code/dist/core/trips');

const line = (id, fields) => ({ id, product: '水饺', brand: '', specification: '', unit: '箱',
  quantity: '2', price: '1.10', ...fields });
const shop = (id, items, fields) => ({ id, customer: id, partyId: null, items, ...fields });
const draft = (...customers) => ({ id: 'trip', revision: 7, customers });
const event = (kind, payload) => ({ kind, payload });
const step = (n, state) => event('step', { id: 'image-' + n, state });
const question = options => event('questions', { questions: [{ customer: '', text: '需要确认吗？', options }] });
const turn = (events, receipt, fields) => ({
  id: 'round', revision: 5, status: 'completed', text: '', materialIds: [],
  events: [...events, event('end', { revision: 7, status: 'completed', text: '已更新', roundReceipt: receipt })],
  ...fields,
});
const memory = fields => ({ draftId: 'trip', revision: 7, confirmed: false,
  customers: [], mentions: [], prices: [], ...fields });
const kinds = q => q.blockers.map(b => b.kind);

test('P0: 6 pictures, 4 shops and 13 lines show three decisions first, not the ten pending prices', () => {
  const stores = [5, 3, 3, 2].map((count, i) => shop('s' + i, Array.from({ length: count }, (_, j) =>
    line(i + '-' + j, { price: i === 0 && j >= 2 ? '64' : null }))));
  delete stores[0].partyId;
  const input = draft(...stores);
  const receipt = { sourceHeader: '图 6 张', customerCount: 4, failedImageCount: 0,
    items: stores.map(s => ({ customerId: s.id, customer: s.customer, added: s.items.length })) };
  const latest = turn([], receipt, { materialIds: ['a', 'b', 'c', 'd', 'e', 'f'] });
  const hints = memory({ mentions: [{ draftCustomerId: 's0', resolution: { status: 'ambiguous' } }],
    catalogChoices: ['0-0', '0-1'].map(lineId => ({ draftCustomerId: 's0', lineId, status: 'ambiguous' })) });
  const q = buildPendingQueue(input, false, [latest], hints);
  assert.deepEqual(q.round, { turnId: 'round', imageCount: 6, customerCount: 4, lineCount: 13 });
  assert.deepEqual([q.customerCount, q.lineCount, q.knownTotalCents, q.knownTotalLabel], [4, 13, 38400, '¥384.00']);
  assert.deepEqual(kinds(q), ['customer', 'variant', 'variant']);
  assert.equal(q.blockerText, '1 家待确认客户 · 2 样待选款');
  assert.equal(q.blockerCount, 3);
  assert.equal(q.priceCount, 10);
  assert.deepEqual(q.primary, { stage: 1, action: 'openPending', tab: 'pending', label: '开始处理（3 项）' });
  assert.deepEqual(draftSummary(input, [latest], hints, new Set()).queue, q);
  // Only a new server snapshot can remove the choice or provide a price.
  const next = structuredClone(input);
  next.revision++;
  next.customers[0].partyId = 'customer';
  for (const item of next.customers[0].items.slice(0, 2)) item.price = '17.65';
  const after = buildPendingQueue(next, false, [latest], hints);
  assert.equal(after.priceCount, 8);
  assert.equal(after.primary.stage, 2);
  assert.equal(after.round, null);
  assert.equal(input.customers[0].items[0].price, null);
});

test('P0: failed photos, conflict, missing name, store and variant choices stay ahead of prices', () => {
  const conflict = { id: 'c', lineId: 'a' };
  const item = line('a', { catalogStatus: 'ambiguous', price: null });
  const input = draft(shop('A', [item], { partyId: undefined, pendingConflicts: [conflict, conflict] }),
    shop('B', [line('b')], { customer: ' ', partyId: undefined }), shop('C', [line('c')]));
  const receipt = { sourceHeader: '图 6 张', customerCount: 2, failedImageCount: 1,
    items: [{ customerId: 'A', added: 1 }, { customerId: 'B', added: 1 }] };
  const latest = turn([step(5, 'done'), step(5, 'failed'), step(5, 'failed'), question(['保留原明细'])],
    receipt, { materialIds: ['1', '2', '3', '4', '5', '6'] });
  const result = buildPendingQueue(input, false, [latest], memory({
    catalogChoices: [{ draftCustomerId: 'A', lineId: 'a' }], mentions: [{ draftCustomerId: 'A' }] }));
  assert.deepEqual(kinds(result), ['image', 'conflict', 'name', 'customer', 'variant']);
  assert.equal(result.blockers[0].materialId, '6');
  assert.equal(result.blockers[1].conflictId, 'c');
  assert.deepEqual([result.failedImageCount, result.blockerCount, result.priceCount, result.primary.stage], [1, 5, 1, 1]);
  assert.deepEqual([result.round.customerCount, result.round.lineCount, result.customerCount, result.lineCount], [2, 2, 3, 3]);
  assert.match(result.blockerText, /1 张未识别/);
});

test('P0: quantity plus unit is one decision, with the same line queued once for later pricing', () => {
  const item = line('a', { quantity: '', unit: ' ', price: null });
  const input = draft(shop('A', [item]));
  const summary = draftSummary(input, [], null, new Set());
  const q = summary.queue;
  assert.deepEqual(kinds(q), ['measure']);
  assert.equal(q.priceCount, 1);
  assert.equal(q.prices[0].lineId, q.blockers[0].lineId);
  assert.notEqual(q.prices[0].key, q.blockers[0].key);
  assert.equal(q.knownTotalCents, null);
  assert.equal(q.knownTotalLabel, '待填价');
  assert.equal(pendingLine(item).priceCents, null);
  assert.equal(summary.customers[0].lines[0].price, '待填价');
  assert.equal(q.blockerCount, 1);
  assert.equal(summary.queue.priceCount, 1);
  assert.equal(summary.queue.prices[0].lineId, summary.queue.blockers[0].lineId);
  for (const quantity of ['0', '-1', '1.5', '9007199254740992']) {
    assert.equal(pendingLine({ ...item, quantity }).quantityMissing, true);
  }
});

test('P0: repeated references do not double-count stores, lines, conflicts, round additions or money', () => {
  const a = line('x', { price: null });
  const b = line('y', { quantity: '3', price: '0.10' });
  const c = { id: 'id1', lineId: 'x' };
  const first = shop('A', [a, a, b, b], { pendingConflicts: [c, { ...c, id: 'id2' }] });
  const input = draft(first, structuredClone(first), shop('B', [a]));
  const row = { customerId: 'A', added: 2 };
  const latest = turn([question(['保留原明细', '加上'])], { items: [row, row], failedImageCount: 0 });
  const ref = { draftCustomerId: 'A', lineId: 'x' };
  const hints = memory({ catalogChoices: [ref, ref, { ...ref, lineId: 'gone' }] });
  const original = structuredClone(input);
  const q = buildPendingQueue(input, false, [latest, latest], hints);
  assert.deepEqual(input, original);
  assert.deepEqual([q.customerCount, q.lineCount, q.knownTotalCents, q.knownTotalLabel], [2, 3, 30, '¥0.30']);
  assert.deepEqual([q.round.customerCount, q.round.lineCount], [1, 2]);
  assert.deepEqual(kinds(q), ['conflict', 'conflict', 'variant']);
  assert.deepEqual(q.prices.map(p => p.draftCustomerId), ['A', 'B']);
  const keys = [...q.blockers, ...q.prices].map(item => item.key);
  assert.equal(new Set(keys).size, keys.length);
  assert.deepEqual(buildPendingQueue(structuredClone(input), false, [latest], hints), q);
  for (const change of [{ revision: 8 }, { id: 'other' }]) {
    const result = buildPendingQueue({ ...input, ...change }, false, [], hints);
    assert.deepEqual(kinds(result), ['conflict', 'conflict']);
    assert.ok([...result.prices, ...result.blockers].every(item => !keys.includes(item.key)));
  }
});

test('P0: only the current draft price determines fill or preview, without adopting suggestions', () => {
  for (const price of [null, undefined, '   ', '0', '-1', '0.013', 99, 'Infinity']) {
    const input = draft(shop('A', [line('a', { price })]));
    const q = buildPendingQueue(input, false, [], memory({ prices: [{ lineId: 'a', unitPriceCents: 123 }] }));
    assert.equal(q.blockerCount, 0);
    assert.equal(q.knownTotalLabel, '待填价');
    assert.deepEqual(q.primary, { stage: 2, action: 'openPrices', tab: 'pending', label: '填单价（1 样）' });
  }
  const input = draft(shop('A', [line('a'), line('b', { quantity: '3', price: '0.01' })]));
  const q = buildPendingQueue(input, false);
  assert.equal(q.knownTotalCents, previewTrip(input, true).totalCents);
  assert.equal(q.knownTotalLabel, '¥2.23');
  assert.deepEqual(q.primary, { stage: 3, action: 'previewInSheet', tab: 'pending', label: '预览出单' });
  assert.equal(q.priceCount, 0);
  assert.equal(buildPendingQueue(emptyTrip(() => 'empty'), false).primary, null);
});

test('P0: stale, failed, undone and historical answers never become actionable again', () => {
  const input = draft(shop('A', [line('a')]));
  const latest = turn([question(['改', '不改'])]);
  assert.deepEqual(kinds(buildPendingQueue(input, false, [latest])), ['question']);
  const undone = { ...latest, events: [...latest.events, event('undo', { revision: 8 })] };
  for (const turns of [[undone], [latest, turn([])], [{ ...latest, status: 'failed' }],
    [{ ...latest, status: 'running' }], [{ ...latest, events: [question(['改']), event('end', { revision: 6 })] }]]) {
    assert.deepEqual(buildPendingQueue(input, false, turns).blockers, []);
  }
  assert.equal(buildPendingQueue(input, true, [latest]), null);
  assert.equal(buildPendingQueue(input, false, [latest], memory({ confirmed: true })), null);
  assert.equal(buildPendingQueue(null, false), null);
});

test('P0: unresolved image IDs survive draft edits, resending the successful image clears it once', () => {
  const input = draft(shop('A', [line('a')]));
  const failed = turn([step(0, 'failed')], null, { materialIds: ['X', 'Y'] });
  const again = turn([step(1, 'failed')], { failedImageCount: 1 }, { id: 'retry', materialIds: ['Z', 'X'] });
  const ok = turn([step(0, 'done')], null, { id: 'ok', materialIds: ['X'] });
  assert.equal(buildPendingQueue({ ...input, revision: 8 }, false, [failed, again]).failedImageCount, 1);
  assert.equal(buildPendingQueue(input, false, [failed, again, ok]).failedImageCount, 0);
  const fallback = turn([], { failedImageCount: 2, items: null });
  const q = buildPendingQueue(input, false, [fallback]);
  assert.equal(q.round, null);
  assert.equal(q.failedImageCount, 2);
  assert.deepEqual(q.blockers.map(b => b.materialId), ['', '']);
  assert.equal(buildPendingQueue(input, false, [fallback, ok]).failedImageCount, 0);
});

test('P0: incomplete drafts, old receipts and malformed price fields are safe to inspect', () => {
  assert.equal(buildPendingQueue({}, false), null);
  const input = draft(null, shop('A', [null, { id: 'a', product: '水饺' }]));
  const broken = turn([null, event('questions', {}), event('step', {})],
    { items: [null, {}], failedImageCount: Number.MAX_SAFE_INTEGER });
  for (const recent of [broken, {}, null, turn([]), { status: 'completed', events: [event('end', {})] }]) {
    const q = buildPendingQueue(input, false, [recent], memory({ catalogChoices: {} }));
    assert.equal(q.round, null);
    assert.deepEqual(kinds(q), ['measure']);
    assert.equal(q.knownTotalCents, null);
    assert.equal(q.priceCount, 1);
  }
});

test('P0: stock, mismatched units, duplicate unlinked stores and incomplete products need review', () => {
  const input = draft(shop('A', [
    line('off', { catalogStatus: 'discontinued' }),
    line('unit', { catalogStatus: 'unit_mismatch', price: null }),
    line('bad', { product: '' }),
    line('new', { catalogStatus: 'external', price: null }),
  ]), shop('B', [], { customer: 'ａ' }));
  const q = buildPendingQueue(input, false);
  assert.deepEqual(kinds(q), ['duplicate', 'product', 'product', 'measure', 'stock']);
  assert.equal(q.primary.stage, 1);
  assert.deepEqual(q.prices.map(row => row.lineId), ['unit', 'new']);
  assert.equal(q.knownTotalCents, 220);
});

test('P0: unsafe line or accumulated totals cannot trigger a preview or produce rounded cents', () => {
  const big = line('large', { price: '90071992547409.91', quantity: '1' });
  for (const lines of [[{ ...big, quantity: '2' }], [big, line('small')]]) {
    const q = buildPendingQueue(draft(shop('A', lines)), false);
    assert.deepEqual(kinds(q), ['amount']);
    assert.equal(q.primary.stage, 1);
    assert.ok(q.knownTotalCents === null || Number.isSafeInteger(q.knownTotalCents));
  }
});

test('P0: missing targets never create actionable links, live catalog warnings use the same revision', () => {
  assert.equal(buildPendingQueue(draft(shop('A', [line('')])), false), null);
  assert.equal(buildPendingQueue(draft(shop('', [line('a')])), false), null);
  assert.equal(draftSummary(draft(shop('A')), [], null, new Set()), null);
  const partial = draftSummary(draft(shop('A', [{ id: 'x', product: '鸡翅' }])), [], null, new Set());
  assert.deepEqual(kinds(partial.queue), ['measure']);
  assert.equal(partial.customers[0].lines[0].price, '待填价');
  const input = draft(shop('A', [line('a')]));
  const hints = memory({ catalogPrices: [{ draftCustomerId: 'A', lineId: 'a', status: 'discontinued', priceCents: 110 }] });
  assert.deepEqual(kinds(buildPendingQueue(input, false, [], hints)), ['stock']);
  assert.deepEqual(kinds(buildPendingQueue(input, false, [], { ...hints, revision: 6 })), []);
});
