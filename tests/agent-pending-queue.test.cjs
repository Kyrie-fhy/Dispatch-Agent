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
  assert.deepEqual(kinds(result), ['question', 'image', 'conflict', 'name', 'customer', 'variant']);
  assert.equal(result.blockers[1].materialId, '6');
  assert.equal(result.blockers[2].conflictId, 'c');
  assert.deepEqual([result.failedImageCount, result.blockerCount, result.priceCount, result.primary.stage], [1, 6, 1, 1]);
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
  assert.deepEqual(kinds(q), ['question', 'conflict', 'conflict', 'variant']);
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
  for (const price of [null, undefined, '   ']) {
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
  for (const turns of [[latest, turn([])], [{ ...latest, events: [question(['改']), event('end', { revision: 6 })] }]]) {
    const [task] = buildPendingQueue(input, false, turns).blockers;
    assert.equal(task.kind, 'question');
    assert.ok(task.review, '历史问题保留核对入口');
  }
  for (const turns of [[undone], [{ ...latest, status: 'failed' }], [{ ...latest, status: 'running' }]]) {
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
  assert.equal(buildPendingQueue(input, false, [fallback, ok]).failedImageCount, 2, '无关材料成功不能抵消未知漏图');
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

const retryReminder = numbers => ({ customer: '', options: [],
  text: `第 ${numbers} 张图暂未识别成功，已保留在底部缩略图，可点选后重发。` });
const asks = (...questions) => event('questions', { questions });

test('P0 #3: count-only and partially identified misses survive a manual edit without borrowing an image ID', () => {
  const input = draft(shop('A', [line('a')]));
  for (const known of [false, true]) {
    const count = known ? 2 : 1;
    const source = turn(known ? [step(1, 'failed')] : [], {
      customerCount: 1, sourceHeader: '图 3 张', items: [{ customerId: 'A', added: 1 }], failedImageCount: count,
    }, { materialIds: ['one', 'two', 'three'] });
    const edited = { ...input, revision: 8 };
    const summary = draftSummary(edited, [source], null, new Set());
    assert.equal(summary.queue.round, null, 'expired actions stay expired');
    assert.equal(summary.reportTurnId, source.id);
    assert.equal(summary.queue.failedImageCount, count);
    assert.equal(summary.queue.primary.stage, 1);
    assert.deepEqual(summary.pendingItems.map(p => p.materialId), known ? ['two', ''] : ['']);
    assert.match(summary.pendingItems.at(-1).detail, /重传|重发/);
    assert.ok(summary.queue.blockers.every(b => b.turnId === source.id));
    const rejected = turn([step(0, 'needs_input')], null, { id: 'invalid', materialIds: ['rejected'] });
    assert.equal(buildPendingQueue(edited, false, [source, rejected]).failedImageCount, count);
    if (known) {
      const retry = turn([step(0, 'done')], { failedImageCount: 0 }, { id: 'retry', materialIds: ['two'] });
      const after = buildPendingQueue(edited, false, [source, retry]);
      assert.deepEqual(after.blockers.map(b => [b.materialId, b.turnId]), [['', source.id]],
        '重发已知材料不能替另一张没有材料 ID 的图销账');
    }
    assert.equal(buildPendingQueue(edited, false, [source, turn([], null, { id: 'text' })]).failedImageCount, count);
    assert.equal(buildPendingQueue(edited, false, [{ ...source, events: [...source.events, event('undo', {})] }]).failedImageCount, 0);
    assert.equal(buildPendingQueue({ ...input, id: 'next' }, false, []).failedImageCount, 0);
  }
});

test('P0 #4: carried reminder follows the original failed material IDs through partial and complete retries', () => {
  const input = draft(shop('A', [line('x', { price: null }), line('y', { price: null })]));
  const reminder = retryReminder('2、3');
  const source = turn([step(2, 'failed'), step(1, 'done'), step(1, 'failed'), asks(reminder)],
    { failedImageCount: 2 }, { materialIds: ['a', 'b', 'c'] });
  const retry = (id, ...other) => turn([step(0, 'done'), asks(reminder, ...other)], null, { id, materialIds: [id] });
  const partial = [source, retry('b')];
  const q = buildPendingQueue(input, false, partial);
  assert.deepEqual(q.blockers.map(b => b.materialId), ['c']);
  assert.equal(q.primary.stage, 1);
  assert.deepEqual(q.questions, [], 'only the unresolved image card remains, no instruction to resend both');
  const unrelated = buildPendingQueue(input, false, [...partial, retry('other')]);
  assert.deepEqual(unrelated.blockers.map(b => b.materialId), ['c']);
  const ok = buildPendingQueue(input, false, [...partial, retry('c')]);
  assert.deepEqual([ok.failedImageCount, ok.blockerCount, ok.priceCount, ok.primary.stage], [0, 0, 2, 2]);
  assert.deepEqual(ok.questions, []);
  const independent = { text: '第 2 张图客户名称有误，请确认是哪家？', customer: '', options: ['南街', '北街'] };
  const sameWords = { ...reminder, options: ['保留'] };
  const wrongId = { ...reminder, materialId: 'other' };
  const more = buildPendingQueue(input, false, [...partial, retry('c', independent, sameWords, wrongId)]);
  assert.deepEqual(more.questions, [independent, sameWords, wrongId]);
  assert.deepEqual(kinds(more), ['question', 'question', 'question']);
  assert.deepEqual(buildPendingQueue(input, false, [retry('b')]).questions, [reminder],
    'a matching string without a recorded source failure is not proof of resolution');
});

test('P0 #5: only explicitly linked conflicts or exact legacy image actions fold into their cards', () => {
  const conflict = { id: 'conflict', lineId: 'x', product: '水饺', brand: '', specification: '',
    existingQuantity: '2', existingUnit: '箱', quantity: '3', unit: '箱' };
  const input = draft(shop('A', [line('x')], { pendingConflicts: [conflict] }));
  const legacy = { customer: 'A', text: '「A · 水饺」订单本里已有 2 箱，新图是 3 箱，要怎么处理？',
    options: ['改成 3 箱', '加上 3 箱', '保留原明细'] };
  const linked = { ...legacy, conflictId: conflict.id, text: '新的文案' };
  const others = [{ ...linked, conflictId: 'wrong' }, { ...linked, draftCustomerId: 'B' },
    { ...legacy, options: ['换货'] }, { ...legacy, text: '另一笔 3 箱怎么处理？' },
    { customer: '', text: '请确认客户名称，是南街店还是北街店？', options: ['南街店', '北街店'] },
    { customer: '', text: '客户名称印错了，应该怎么写？', options: [] }];
  const pair = { ...legacy, text: '水饺数量有变化', draftCustomerId: 'A', lineId: 'x' };
  const prefixed = { ...legacy, options: ['水饺 改成 3 箱', '水饺 加上 3 箱', '保留「水饺」原明细'] };
  others.push({ ...pair, lineId: 'y' }, { ...pair, options: ['确定', '取消'] });
  const q = buildPendingQueue(input, false, [turn([asks(legacy, linked, pair, prefixed, ...others)])]);
  assert.deepEqual(kinds(q), [...others.map(() => 'question'), 'conflict']);
  assert.deepEqual(q.questions, others);
  const askName = { customer: '第 1 位客户', text: '请填写客户名称', options: [] };
  const named = draft(shop('A', [line('x')]));
  assert.deepEqual(buildPendingQueue(named, false, [turn([asks(legacy, askName)])]).questions, [legacy, askName]);
});

test('P0 #8: only an entirely empty trip omits placeholders, saved blank lines stay addressable until fixed', () => {
  const empty = emptyTrip(() => 'empty');
  const initial = draftSummary(empty, [], null, new Set());
  assert.deepEqual([initial.queue.primary, initial.queue.lineCount, initial.customers.length], [null, 0, 0]);
  const blank = { ...empty.customers[0].items[0], id: 'extra', price: null };
  const input = draft(shop('A', [line('a'), blank]));
  assert.throws(() => previewTrip(input, true), /第 2 条：请填写货品/);
  const summary = draftSummary(input, [], null, new Set());
  assert.deepEqual(kinds(summary.queue), ['product']);
  assert.deepEqual([summary.queue.primary.stage, summary.queue.lineCount, summary.queue.priceCount], [1, 2, 0]);
  assert.equal(summary.queue.knownTotalCents, 220);
  assert.equal(summary.pendingItems[0].lineId, blank.id);
  assert.equal(summary.pendingItems[0].draftCustomerId, 'A');
  assert.equal(summary.customers[0].lines[1].id, blank.id);
  assert.equal(summary.customers[0].pendingCount, 0);
  assert.doesNotMatch(summary.customers[0].lines[1].price, /¥0/);
  assert.deepEqual(kinds(buildPendingQueue(draft(shop('A', [blank])), false)), ['product']);
  assert.deepEqual(kinds(buildPendingQueue(draft(shop('A', [line('a')]), empty.customers[0]), false)), ['name', 'product']);
  for (const items of [[line('a')], [line('a'), line(blank.id)]]) {
    const next = draft(shop('A', items));
    const q = buildPendingQueue(next, false);
    assert.equal(q.primary.stage, 3);
    assert.equal(q.knownTotalCents, previewTrip(next, true).totalCents);
  }
});

test('P0 B: count-only misses are scoped to each source turn and require one explicit review each', () => {
  const input = draft(shop('A', [line('a')]));
  const old = turn([], { failedImageCount: 2 }, { id: 'old' });
  const mixed = turn([step(0, 'failed')], { failedImageCount: 2 }, { id: 'mixed', materialIds: ['X'] });
  const ok = id => turn([step(0, 'done')], { failedImageCount: 0 }, { id, materialIds: [id] });
  const turns = [old, old, mixed, ok('other')];
  const queue = (events, reviews = []) => buildPendingQueue(input, false, events, null, reviews);
  const before = queue(turns);
  assert.deepEqual(before.blockers.map(b => [b.turnId, b.materialId]),
    [['mixed', 'X'], ['old', ''], ['old', ''], ['mixed', '']]);
  const [, a, b, c] = before.blockers;
  assert.equal(new Set([a.review, b.review, c.review]).size, 3);
  const partial = queue([...turns, ok('X')], [a.review]);
  assert.deepEqual(partial.blockers.map(item => item.turnId), ['old', 'mixed']);
  assert.equal(partial.primary.stage, 1);
  const undone = { ...mixed, events: [...mixed.events, event('undo', {})] };
  assert.equal(queue([old, undone], [a.review]).failedImageCount, 1);
  assert.equal(queue([old, undone], [a.review, b.review]).primary.stage, 3);
  assert.equal(buildPendingQueue({ ...input, id: 'next' }, false, [old], null, [a.review, b.review]).failedImageCount, 2);
  assert.deepEqual(queue([], [a.review]).reviewed, []);
});

test('P0 C: missing original quantity permits only replacement and keep, including legacy prefixed actions', () => {
  const conflict = { id: 'c', lineId: 'x', product: '鱼饼', quantity: '3', existingQuantity: '', unit: '袋' };
  const input = draft(shop('A', [line('x', { product: '鱼饼', unit: '袋', quantity: '' })], { pendingConflicts: [conflict] }));
  const legacy = { customer: 'A', text: '「A · 鱼饼」订单本里已有 未填数量，新图是 3 袋，要怎么处理？',
    options: ['鱼饼 改成 3 袋', '鱼饼 加上 3 袋', '保留「鱼饼」原明细'] };
  const other = { ...legacy, options: ['鱼饼 改成 3 袋', '鱼饼 加上 4 袋', '保留「鱼饼」原明细'] };
  const q = buildPendingQueue(input, false, [turn([asks(legacy, { ...legacy, conflictId: 'c', text: '新问法' }, other)])]);
  assert.deepEqual(q.questions, [other]);
  assert.equal(q.conflicts[0].canReplace, true);
  assert.equal(q.conflicts[0].canAdd, false);
});

test('P0 F: manual review never replaces mandatory fields or transfers across line identities', () => {
  for (const catalogStatus of ['unit_mismatch', 'discontinued']) {
    const item = line('x', { price: null, catalogStatus });
    const input = draft(shop('A', [item]));
    const q = buildPendingQueue(input, false);
    const review = q.blockers[0].review;
    assert.ok(review);
    const reviewed = changed => buildPendingQueue(changed, false, [], null, [review]);
    assert.equal(reviewed({ ...input, revision: input.revision + 1 }).primary.stage, 2);
    for (const change of [{ unit: '袋' }, { quantity: '' }, { unit: '' }, { product: '鱼饼' },
      { brand: '乙' }, { specification: '500g' }, { catalogVariantId: 'new' }]) {
      const after = reviewed(draft(shop('A', [{ ...item, ...change }])));
      assert.equal(after.primary.stage, 1, JSON.stringify(change));
      assert.deepEqual(after.reviewed, []);
      assert.equal(after.knownTotalCents, null);
    }
    assert.equal(reviewed(draft(shop('A', [item], { partyId: 'other' }))).primary.stage, 1);
  }
});

test('P0 B: an acknowledged old miss retires only its system retry prompt, not business questions', () => {
  const input = draft(shop('A', [line('x')]));
  const reminder = retryReminder('2');
  const other = { ...reminder, options: ['需补录'] };
  const old = turn([asks(reminder)], { failedImageCount: 1 });
  const receipt = buildPendingQueue(input, false, [old]);
  const reviews = [receipt.blockers[0].review];
  assert.equal(buildPendingQueue(input, false, [old], null, reviews).primary.stage, 3);
  const next = turn([step(0, 'done'), asks(reminder, other)], { failedImageCount: 0 }, { id: 'new', materialIds: ['X'] });
  const partial = buildPendingQueue(input, false, [old, next], null, reviews);
  assert.equal(partial.failedImageCount, 0);
  assert.deepEqual(partial.questions, [other]);
  assert.equal(partial.primary.stage, 1);
});

test('mixed turns retain committed photo failures independently of terminal status and questions', () => {
  const input = draft(shop('A', [line('a')]));
  for (const status of ['failed', 'interrupted', 'cancelled']) {
    const mixed = turn([step(0, 'done'), step(1, 'failed'), event('change', { lines: ['水饺'] }),
      event('step', { id: 'merge', state: 'needs_input' }), question(['改', '不改'])], null,
    { status, materialIds: ['one', 'two'] });
    mixed.events.at(-1).payload.status = status;
    const queue = (...turns) => buildPendingQueue(input, false, turns);
    const q = queue(mixed);
    assert.deepEqual([q.failedImageCount, q.primary.stage, q.blockers[0].materialId], [1, 1, 'two']);
    assert.deepEqual(q.questions, []);
    assert.equal(q.round, null);
    const retry = turn([step(0, 'done')], null, { id: 'retry', materialIds: ['two'] });
    const aborted = { ...retry, status, events: [step(0, 'done'), event('end', { status, revision: 7 })] };
    assert.equal(queue(mixed, aborted).failedImageCount, 1, '识别后合并前中断不能抵消');
    assert.equal(queue(mixed, { ...retry, materialIds: ['one'] }).failedImageCount, 1);
    assert.equal(queue(mixed, retry).primary.stage, 3);
    assert.equal(queue(mixed, { ...retry, events: [...retry.events, event('undo', {})] }).failedImageCount, 1);
    assert.equal(queue({ ...mixed, events: [...mixed.events, event('undo', {})] }).primary.stage, 3);
  }
});

test('queue rejects malformed prices and untrimmed quantities exactly where flexible preview rejects them', () => {
  for (const fields of [{ quantity: ' 2 ' }, ...['0', '0.00', '-1', '0.013', 'Infinity', 99].map(price => ({ price }))]) {
    const d = draft(shop('店', [line('a', fields)]));
    const queue = buildPendingQueue(d, false);
    assert.throws(() => previewTrip(d, true));
    assert.deepEqual(kinds(queue), [fields.quantity ? 'measure' : 'amount']);
    assert.equal(queue.priceCount, 0);
    assert.equal(queue.primary.stage, 1);
  }
});

test('questions survive all 60 turns, only unique explicit answers or source undo resolve them', () => {
  const d = draft(shop('甲', [line('a')]));
  const name = { text: '客户名称应为甲店还是甲店南店？', customer: '甲', options: ['甲店', '甲店南店'] };
  const place = { text: '放在哪？', customer: '甲', options: ['前台', '仓库'] };
  const first = turn([asks(name, place), step(0, 'failed')], null, { id: 'source', materialIds: ['m'] });
  const queries = Array.from({ length: 59 }, (_, i) => turn([], null, { id: 'query' + i, text: '甲店' }));
  const q = buildPendingQueue(d, false, [first, ...queries]);
  assert.deepEqual(q.questions, [name, place]);
  assert.deepEqual(kinds(q), ['question', 'question', 'image']);
  assert.ok(q.blockers.slice(0, 2).every(b => b.turnId === 'source' && b.review));
  const answer = turn([event('plan', { steps: [{ id: 'edit', text: '按你的回答改订单' }] })], null,
    { id: 'answer', text: '甲店南店' });
  const answered = buildPendingQueue(d, false, [first, answer, queries[0]]);
  assert.deepEqual(answered.questions, [place]);
  assert.deepEqual(buildPendingQueue(d, false, [first, { ...answer, status: 'failed' }]).questions, [name, place]);
  assert.deepEqual(buildPendingQueue(d, false, [first, { ...answer, events: [...answer.events, event('undo', {})] }]).questions, [name, place]);
  const undone = { ...first, events: [...first.events, event('undo', {})] };
  assert.equal(buildPendingQueue(d, false, [undone, ...queries]).blockerCount, 0);
});

test('question instances only span uninterrupted, unanswered carries and resolve one source and target at a time', () => {
  const d = draft(shop('甲', [line('x'), line('y')]));
  const q = { customer: '甲', text: '甲店还是甲店南店？', options: ['甲店', '甲店南店'] };
  const place = { customer: '甲', text: '放哪里？', options: ['前台', '后门'] };
  const ask = (id, ...questions) => turn(questions.length ? [asks(...questions)] : [], null, { id });
  const first = ask('1', q), carried = ask('2', { ...q }), again = ask('3', { ...q }), gap = ask('gap');
  const queue = (history, ...reviews) => buildPendingQueue(d, false, history, null, reviews);
  const ids = (...args) => queue(...args).blockers.map(b => b.turnId);
  const review = queue([first, gap]).blockers[0].review;
  assert.deepEqual(ids([first, carried, again]), ['1']);
  assert.deepEqual(ids([first, carried], review), ['2']);
  const continued = queue([first, carried, gap]).blockers[0].review;
  assert.deepEqual(ids([first, carried, gap], continued), []);
  assert.deepEqual(ids([first, carried, again], continued), ['3']);
  assert.deepEqual(ids([first, gap, again]), ['1', '3']);
  assert.deepEqual(ids([first, gap, again], review), ['3']);
  assert.deepEqual(ids([first, { ...gap, status: 'failed' }, again], review), ['3']);
  assert.deepEqual(ids([first, gap, { ...again, events: [...again.events, event('undo', {})] }], review), []);
  const other = ask('other', { ...q, lineId: 'x' }, { ...q, lineId: 'y' });
  const two = queue([other, gap]);
  assert.equal(two.blockerCount, 2);
  assert.deepEqual(queue([other, gap], two.blockers[0].review).questions.map(v => v.lineId), ['y']);
  const answered = turn([event('plan', { steps: [{ id: 'edit', text: '按你的回答改订单' }] })], null,
    { id: 'answer', text: '甲店南店' });
  assert.deepEqual(ids([first, answered, again]), ['3']);
  assert.deepEqual(ids([first, gap, again, answered]), ['1']);
  assert.deepEqual(queue([ask('multi', q, place), answered]).questions, [place]);
});

test('a resolved picture conflict and old reviewed question do not suppress an independent third-turn customer question', () => {
  const c = { id: 'image', lineId: 'x', product: '水饺', existingQuantity: '2', quantity: '3', unit: '箱' };
  const d = draft(shop('甲', [line('x')], { pendingConflicts: [c] }));
  const linked = { conflictId: c.id, text: '3 箱怎么处理？', customer: '甲', options: ['保留原明细'] };
  const name = { text: '客户名称应为甲店还是甲店南店？', customer: '甲', options: ['甲店', '甲店南店'] };
  const old = turn([asks(linked, name)], null, { id: 'a' }), gap = turn([], null, { id: 'b' });
  const fresh = turn([asks({ ...name })], null, { id: 'c' });
  const before = buildPendingQueue(d, false, [old, gap]);
  const reviewed = [before.blockers[0].review];
  const history = [old, gap, fresh];
  const current = buildPendingQueue(d, false, history, null, reviewed);
  assert.deepEqual(kinds(current), ['question', 'conflict']);
  reviewed.push(...current.conflicts[0].resolved);
  delete d.customers[0].pendingConflicts;
  const after = buildPendingQueue(d, false, history, null, reviewed);
  assert.deepEqual(after.questions, [name]);
  assert.equal(after.blockers[0].turnId, 'c');
});
