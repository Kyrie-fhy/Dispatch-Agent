const assert = require('node:assert/strict');
const { createHash, randomUUID } = require('node:crypto');
const { test } = require('node:test');
const { turnTimeoutMs } = require('../../code/server-dist/server/agent/runtime');
const { isolatedDatabase, start, login, read, agentInput, waitForAgent } = require('./harness-cases.test.cjs');

const pause = ms => new Promise(done => setTimeout(done, ms));
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+lRJ0AAAAASUVORK5CYII=',
  'base64');
const imageBytes = index => Buffer.concat([png, Buffer.from(`#${index}`)]);
const jpegBytes = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('jpeg-body')]);
const heicBytes = (() => {
  const buffer = Buffer.alloc(24);
  buffer.writeUInt32BE(24, 0);
  buffer.write('ftyp', 4, 'ascii');
  buffer.write('heic', 8, 'ascii');
  buffer.writeUInt32BE(0, 12);
  buffer.write('mif1', 16, 'ascii');
  buffer.write('heic', 20, 'ascii');
  return buffer;
})();

function materialBody(draft, bytes, name = '材料.png', requestId = randomUUID()) {
  return { draftId: draft.id, revision: draft.revision, requestId, name, size: bytes.length,
    digest: createHash('sha256').update(bytes).digest('hex') };
}

async function beginUpload(api, token, draft, bytes, name) {
  const begun = await api.request('/v1/materials', { method: 'POST', token, body: materialBody(draft, bytes, name) });
  assert.equal(begun.status, 201, JSON.stringify(begun.data));
  return begun.data.material.id;
}

async function upload(api, token, draft, bytes, name) {
  const id = await beginUpload(api, token, draft, bytes, name);
  const uploaded = await api.request(`/v1/materials/${id}/chunks`, { method: 'PUT', token, chunk: bytes, offset: 0 });
  assert.equal(uploaded.status, 200, JSON.stringify(uploaded.data));
  return id;
}

async function accountId(db) {
  const { rows: [account] } = await db.owner.query(
    "SELECT id FROM dispatch.accounts WHERE identity_provider = 'development' AND identity_subject = 'a'");
  assert.ok(account, 'development account a should exist');
  return account.id;
}

test('7.1-2 dynamic turn timeout grows with image count and caps at two minutes', () => {
  assert.equal(turnTimeoutMs(0), 60_000);
  assert.equal(turnTimeoutMs(2), 60_000);
  assert.equal(turnTimeoutMs(5), 90_000);
  assert.equal(turnTimeoutMs(9), 120_000);
});

test('7.1-2 accepts at most 9 images, recognizes 6 with 3-way concurrency and keeps original order', { timeout: 120_000 },
  async t => {
    const db = await isolatedDatabase(t);
    let inFlight = 0;
    let peak = 0;
    let calls = 0;
    const imageModel = async (image, hooks) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      calls += 1;
      try {
        hooks?.trace?.({ model: 'fixture-image', promptVersion: 'test', outcome: 'stop', elapsedMs: 0 });
        await pause(150);
        const marker = /#(\d+)\s*$/.exec(image.content.toString('latin1'));
        const index = Number(marker?.[1] ?? 0);
        return { operations: [{ action: 'add', customer: '并发客户', product: `货品${index}`, brand: '',
          specification: '500g', unit: '箱', quantity: '1', price: '' }] };
      } finally {
        inFlight -= 1;
      }
    };
    const api = await start(db, { imageModel });
    try {
      const token = await login(api, 'a');
      const draft = await read(api, token);

      const tooMany = await api.request('/v1/agent/turns', { method: 'POST', token,
        body: { ...agentInput(draft, ''), materialIds: Array.from({ length: 10 }, () => randomUUID()) } });
      assert.equal(tooMany.status, 400, JSON.stringify(tooMany.data));
      assert.equal(tooMany.data.error, 'invalid_agent_message');

      const materials = [];
      for (let index = 0; index < 6; index += 1) materials.push(await upload(api, token, draft, imageBytes(index)));

      const submitted = await api.request('/v1/agent/turns', { method: 'POST', token,
        body: { ...agentInput(draft, ''), materialIds: materials } });
      assert.equal(submitted.status, 202, JSON.stringify(submitted.data));
      const turn = await waitForAgent(api, token, submitted.data.turnId);
      assert.equal(turn.status, 'completed', JSON.stringify(turn.events.filter(event => event.kind === 'step').slice(-4)));
      assert.equal(calls, 6);
      assert.ok(peak <= 3, `最多 3 路并发，实际 ${peak}`);
      assert.ok(peak > 1, `应实际并发识别，实际 ${peak}`);

      const after = await read(api, token);
      const products = after.customers.flatMap(customer => customer.items.map(item => item.product)).filter(Boolean);
      assert.deepEqual(products, ['货品0', '货品1', '货品2', '货品3', '货品4', '货品5']);
      const account = await accountId(db);
      const { rows: [stored] } = await db.owner.query(
        'SELECT count(*)::int AS count FROM dispatch.image_order_inputs WHERE account_id = $1 AND draft_id = $2',
        [account, draft.id]);
      assert.equal(stored.count, 6);
    } finally {
      await api.stop();
    }
  });

test('7.1 P0 recognizes all nine images in one turn without hitting the tool limit', { timeout: 180_000 },
  async t => {
    const db = await isolatedDatabase(t);
    const calls = [];
    const imageModel = async image => {
      const marker = /#(\d+)\s*$/.exec(image.content.toString('latin1'));
      const index = Number(marker?.[1] ?? 0);
      calls.push(index);
      return { operations: [{ action: 'add', customer: '九图客户', product: `九图货品${index}`, brand: '',
        specification: '500g', unit: '箱', quantity: '1', price: '' }] };
    };
    const api = await start(db, { imageModel });
    try {
      const token = await login(api, 'a');
      const draft = await read(api, token);
      const materials = [];
      for (let index = 0; index < 9; index += 1) {
        materials.push(await upload(api, token, draft, imageBytes(index), `九图${index}.png`));
      }
      const submitted = await api.request('/v1/agent/turns', { method: 'POST', token,
        body: { ...agentInput(draft, ''), materialIds: materials } });
      assert.equal(submitted.status, 202, JSON.stringify(submitted.data));
      const turn = await waitForAgent(api, token, submitted.data.turnId);
      assert.equal(turn.status, 'completed', JSON.stringify(turn.events.filter(event => event.kind === 'step')));
      assert.equal(calls.length, 9, '九张图都应进入识别');
      assert.equal(turn.events.some(event => event.kind === 'end' && event.payload.code === 'agent_tool_limit'), false);

      const after = await read(api, token);
      const products = after.customers.flatMap(customer => customer.items.map(item => item.product)).filter(Boolean);
      assert.deepEqual(products.sort(), Array.from({ length: 9 }, (_, index) => `九图货品${index}`).sort(),
        '九张图的明细应全部落库，第 9 张不得漏录');
      const account = await accountId(db);
      const { rows: [tools] } = await db.owner.query(`SELECT count(*)::int AS count FROM dispatch.agent_events
        WHERE account_id = $1 AND turn_id = $2 AND kind = 'tool' AND payload->>'name' = 'import_image'`,
      [account, submitted.data.turnId]);
      assert.equal(tools.count, 9, '九张图应各留下一次 import_image 工具记录');
    } finally {
      await api.stop();
    }
  });

test('7.1-2 serves authenticated original image bytes with safe headers and account isolation', { timeout: 60_000 },
  async t => {
    const db = await isolatedDatabase(t);
    const api = await start(db);
    try {
      const a = await login(api, 'a');
      const b = await login(api, 'b');
      const draft = await read(api, a);

      const pngId = await upload(api, a, draft, imageBytes(7));
      const pngResponse = await fetch(`${api.origin}/v1/materials/${pngId}/content`,
        { headers: { authorization: `Bearer ${a}` } });
      assert.equal(pngResponse.status, 200);
      assert.equal(pngResponse.headers.get('content-type'), 'image/png');
      assert.equal(pngResponse.headers.get('cache-control'), 'private, no-store');
      assert.equal(pngResponse.headers.get('x-content-type-options'), 'nosniff');
      assert.deepEqual(Buffer.from(await pngResponse.arrayBuffer()), imageBytes(7));

      const heicId = await upload(api, a, draft, heicBytes, '材料.heic');
      const heicResponse = await fetch(`${api.origin}/v1/materials/${heicId}/content`,
        { headers: { authorization: `Bearer ${a}` } });
      assert.equal(heicResponse.status, 200);
      assert.equal(heicResponse.headers.get('content-type'), 'image/heic', '按 ftyp 魔数识别，不只靠后缀');
      assert.deepEqual(Buffer.from(await heicResponse.arrayBuffer()), heicBytes);

      const jpgId = await upload(api, a, draft, jpegBytes, '材料.jpg');
      const jpgResponse = await fetch(`${api.origin}/v1/materials/${jpgId}/content`,
        { headers: { authorization: `Bearer ${a}` } });
      assert.equal(jpgResponse.status, 200);
      assert.equal(jpgResponse.headers.get('content-type'), 'image/jpeg');
      assert.deepEqual(Buffer.from(await jpgResponse.arrayBuffer()), jpegBytes);

      const incompleteId = await beginUpload(api, a, draft, imageBytes(8));
      const incomplete = await api.request(`/v1/materials/${incompleteId}/content`, { token: a });
      assert.equal(incomplete.status, 409, JSON.stringify(incomplete.data));
      assert.equal(incomplete.data.error, 'material_incomplete');

      const crossAccount = await api.request(`/v1/materials/${pngId}/content`, { token: b });
      assert.equal(crossAccount.status, 404, JSON.stringify(crossAccount.data));
      assert.equal(crossAccount.data.error, 'material_not_found');

      const anonymous = await fetch(`${api.origin}/v1/materials/${pngId}/content`);
      assert.equal(anonymous.status, 401);
      assert.equal((await anonymous.json()).error, 'session_required');
    } finally {
      await api.stop();
    }
  });

test('7.1-2 clears the trip draft, releases text/image dedup and replays idempotently', { timeout: 120_000 },
  async t => {
    const db = await isolatedDatabase(t);
    const textModel = async () => ({ operations: [{ action: 'add', customer: '王记餐饮', product: '水饺',
      brand: '', specification: '500g', unit: '箱', quantity: '1', price: '80' }] });
    const imageModel = async () => ({ operations: [{ action: 'add', customer: '王记餐饮', product: '馄饨',
      brand: '', specification: '500g', unit: '箱', quantity: '2', price: '60' }] });
    const api = await start(db, { textModel, imageModel });
    try {
    const token = await login(api, 'a');
    const initial = await read(api, token);

    const image = await upload(api, token, initial, imageBytes(3));
    const submitted = await api.request('/v1/agent/turns', { method: 'POST', token,
      body: { ...agentInput(initial, ''), materialIds: [image] } });
    assert.equal(submitted.status, 202, JSON.stringify(submitted.data));
    const turn = await waitForAgent(api, token, submitted.data.turnId);
    assert.equal(turn.status, 'completed', JSON.stringify(turn.events.filter(event => event.kind === 'step')));

    const withImage = await read(api, token);
    assert.equal(withImage.revision, initial.revision + 1);
    const duplicateImage = await api.request('/v1/image-orders', { method: 'POST', token,
      body: { requestId: randomUUID(), draftId: withImage.id, revision: withImage.revision, materialId: image } });
    assert.equal(duplicateImage.status, 409, JSON.stringify(duplicateImage.data));
    assert.equal(duplicateImage.data.error, 'duplicate_order_image');

    const text = '王记餐饮 水饺 1箱';
    const withText = await api.request('/v1/text-orders', { method: 'POST', token,
      body: { requestId: randomUUID(), draftId: withImage.id, revision: withImage.revision, text } });
    assert.equal(withText.status, 200, JSON.stringify(withText.data));
    const filled = withText.data.draft;
    const duplicateText = await api.request('/v1/text-orders', { method: 'POST', token,
      body: { requestId: randomUUID(), draftId: filled.id, revision: filled.revision, text } });
    assert.equal(duplicateText.status, 409, JSON.stringify(duplicateText.data));
    assert.equal(duplicateText.data.error, 'duplicate_order_text');

    const meaningful = item => Boolean(item.product?.trim() || item.brand?.trim() || item.specification?.trim()
      || item.quantity?.trim() || item.price);
    const expectedCustomers = filled.customers.filter(customer => customer.customer.trim()
      || customer.items.some(meaningful)).length;
    const expectedItems = filled.customers.reduce((sum, customer) =>
      sum + customer.items.filter(meaningful).length, 0);
    const clearRequestId = randomUUID();
    const clearBody = { requestId: clearRequestId, revision: filled.revision };
    const cleared = await api.request(`/v1/drafts/${filled.id}/clear`, { method: 'POST', token, body: clearBody });
    assert.equal(cleared.status, 200, JSON.stringify(cleared.data));
    assert.equal(cleared.data.draft.id, filled.id);
    assert.equal(cleared.data.draft.revision, filled.revision + 1);
    assert.equal(cleared.data.draft.customers.length, 1);
    assert.equal(cleared.data.draft.customers[0].customer, '');
    assert.equal(cleared.data.draft.customers[0].items.length, 1);
    assert.equal(cleared.data.draft.customers[0].items[0].product, '');

    const account = await accountId(db);
    const { rows: [card] } = await db.owner.query(`SELECT payload FROM dispatch.agent_events
      WHERE account_id = $1 AND draft_id = $2 AND kind = 'card' AND payload->>'action' = 'clear-draft'
      ORDER BY seq DESC LIMIT 1`, [account, filled.id]);
    assert.ok(card, '清空应写入审计事件');
    assert.equal(card.payload.clearedCustomers, expectedCustomers);
    assert.equal(card.payload.clearedItems, expectedItems);
    const { rows: [dedup] } = await db.owner.query(`SELECT
      (SELECT count(*)::int FROM dispatch.image_order_inputs WHERE account_id = $1 AND draft_id = $2) AS images,
      (SELECT count(*)::int FROM dispatch.text_order_inputs WHERE account_id = $1 AND draft_id = $2) AS texts`,
    [account, filled.id]);
    assert.deepEqual(dedup, { images: 0, texts: 0 });

    const replay = await api.request(`/v1/drafts/${filled.id}/clear`, { method: 'POST', token, body: clearBody });
    assert.equal(replay.status, 200, JSON.stringify(replay.data));
    assert.deepEqual(replay.data, cleared.data);

    const conflict = await api.request(`/v1/drafts/${filled.id}/clear`, { method: 'POST', token,
      body: { requestId: clearRequestId, revision: filled.revision + 5 } });
    assert.equal(conflict.status, 409, JSON.stringify(conflict.data));
    assert.equal(conflict.data.error, 'request_conflict');

    const stale = await api.request(`/v1/drafts/${filled.id}/clear`, { method: 'POST', token,
      body: { requestId: randomUUID(), revision: filled.revision } });
    assert.equal(stale.status, 409, JSON.stringify(stale.data));
    assert.equal(stale.data.error, 'draft_changed');

    const reset = cleared.data.draft;
    const retriedImage = await upload(api, token, reset, imageBytes(3));
    const retriedImageOrder = await api.request('/v1/image-orders', { method: 'POST', token,
      body: { requestId: randomUUID(), draftId: reset.id, revision: reset.revision, materialId: retriedImage } });
    assert.equal(retriedImageOrder.status, 200, JSON.stringify(retriedImageOrder.data));
    const afterImage = retriedImageOrder.data.draft;
    const retriedText = await api.request('/v1/text-orders', { method: 'POST', token,
      body: { requestId: randomUUID(), draftId: afterImage.id, revision: afterImage.revision, text } });
    assert.equal(retriedText.status, 200, JSON.stringify(retriedText.data));

    const current = retriedText.data.draft;
    const reviewed = await api.request('/v1/trips/preview', { method: 'POST', token,
      body: { requestId: randomUUID(), draftId: current.id, revision: current.revision } });
    assert.equal(reviewed.status, 200, JSON.stringify(reviewed.data));
    const issued = await api.request('/v1/trips/confirm', { method: 'POST', token,
      body: { requestId: randomUUID(), previewId: reviewed.data.preview.previewId } });
    assert.equal(issued.status, 200, JSON.stringify(issued.data));

    const confirmed = await api.request(`/v1/drafts/${current.id}/clear`, { method: 'POST', token,
      body: { requestId: randomUUID(), revision: current.revision } });
    assert.equal(confirmed.status, 409, JSON.stringify(confirmed.data));
    assert.equal(confirmed.data.error, 'draft_confirmed');

    await db.owner.query('UPDATE dispatch.accounts SET disabled_at = now() WHERE id = $1', [account]);
    const disabled = await api.request(`/v1/drafts/${current.id}/clear`, { method: 'POST', token,
      body: { requestId: randomUUID(), revision: current.revision } });
    assert.equal(disabled.status, 403, JSON.stringify(disabled.data));
    assert.equal(disabled.data.error, 'account_disabled');
    } finally {
      await api.stop();
    }
  });

async function toolEvents(db, turnId, account) {
  const { rows } = await db.owner.query(
    `SELECT payload FROM dispatch.agent_events
     WHERE account_id = $1 AND turn_id = $2 AND kind = 'tool' AND payload->>'name' = 'import_image'
     ORDER BY seq`,
    [account, turnId]);
  return rows.map(row => row.payload);
}

function changeLines(turn) {
  return turn.events.filter(event => event.kind === 'change').flatMap(event => event.payload.lines);
}

test('7.1-fix-1 merges a continued screenshot: skips the overlapping row and keeps new goods', { timeout: 60_000 },
  async t => {
    const db = await isolatedDatabase(t);
    const first = [
      { action: 'add', customer: '金润', product: '鸡柳', brand: '', specification: '', unit: '箱', quantity: '1', price: '' },
      { action: 'add', customer: '金润', product: '大包芝士碎', brand: '', specification: '', unit: '包', quantity: '1', price: '' },
    ];
    const second = [
      { action: 'add', customer: '金润', product: '大包芝士碎', brand: '', specification: '', unit: '包', quantity: '1', price: '' },
      { action: 'add', customer: '金润', product: '虾味火锅饺', brand: '', specification: '', unit: '袋', quantity: '1', price: '' },
      { action: 'add', customer: '金润', product: '夹心蟹味排', brand: '', specification: '', unit: '袋', quantity: '1', price: '' },
    ];
    const imageModel = async image => {
      const marker = /#(\d+)\s*$/.exec(image.content.toString('latin1'));
      return { operations: Number(marker?.[1] ?? 0) === 0 ? first : second };
    };
    const api = await start(db, { imageModel });
    try {
      const token = await login(api, 'a');
      const draft = await read(api, token);
      const images = [await upload(api, token, draft, imageBytes(0), '金润1.png'),
        await upload(api, token, draft, imageBytes(1), '金润2.png')];
      const submitted = await api.request('/v1/agent/turns', { method: 'POST', token,
        body: { ...agentInput(draft, ''), materialIds: images } });
      assert.equal(submitted.status, 202, JSON.stringify(submitted.data));
      const turn = await waitForAgent(api, token, submitted.data.turnId);
      assert.equal(turn.status, 'completed', JSON.stringify(turn.events.filter(event => event.kind === 'end')));
      assert.equal(turn.events.some(event => event.kind === 'questions' && event.payload.questions.length), false,
        '续截图片不应产生阻断追问');

      const after = await read(api, token);
      const jinrun = after.customers.find(customer => customer.customer === '金润');
      assert.ok(jinrun, '金润应落库');
      const items = jinrun.items.filter(item => item.product);
      assert.deepEqual(items.map(item => [item.product, item.quantity, item.unit]), [
        ['鸡柳', '1', '箱'], ['大包芝士碎', '1', '包'],
        ['虾味火锅饺', '1', '袋'], ['夹心蟹味排', '1', '袋'],
      ], '四样货应齐全、不重复、不漏货');
      assert.match(changeLines(turn).join(' '), /已自动跳过 1 条截图重复行（如 大包芝士碎）/);
      const account = await accountId(db);
      const tools = await toolEvents(db, submitted.data.turnId, account);
      assert.ok(JSON.stringify(tools).includes('edit.image_exact_duplicate_skipped'),
        '应记录续截完全重复的裁决码');
    } finally {
      await api.stop();
    }
  });

test('7.1-fix-1 splits an image same-product conflict while keeping new goods and closes via 保留原明细', { timeout: 60_000 },
  async t => {
    const db = await isolatedDatabase(t);
    const seed = [{ action: 'add', customer: '金润', product: '大包芝士碎', brand: '', specification: '', unit: '包', quantity: '1', price: '' }];
    const conflicting = [
      { action: 'add', customer: '金润', product: '大包芝士碎', brand: '', specification: '', unit: '包', quantity: '2', price: '' },
      { action: 'add', customer: '金润', product: '虾味火锅饺', brand: '', specification: '', unit: '袋', quantity: '1', price: '' },
    ];
    const imageModel = async image => {
      const marker = /#(\d+)\s*$/.exec(image.content.toString('latin1'));
      return { operations: Number(marker?.[1] ?? 0) === 0 ? seed : conflicting };
    };
    const api = await start(db, { imageModel });
    try {
      const token = await login(api, 'a');
      const initial = await read(api, token);
      const seedImage = await upload(api, token, initial, imageBytes(0), '金润种子.png');
      const seeded = await api.request('/v1/agent/turns', { method: 'POST', token,
        body: { ...agentInput(initial, ''), materialIds: [seedImage] } });
      assert.equal(seeded.status, 202, JSON.stringify(seeded.data));
      const seededTurn = await waitForAgent(api, token, seeded.data.turnId);
      assert.equal(seededTurn.status, 'completed', JSON.stringify(seededTurn.events.filter(event => event.kind === 'end')));
      const before = await read(api, token);
      const row = before.customers.find(customer => customer.customer === '金润').items.find(item => item.product === '大包芝士碎');
      assert.deepEqual([row.quantity, row.unit], ['1', '包']);

      const image = await upload(api, token, before, imageBytes(1), '金润冲突.png');
      const submitted = await api.request('/v1/agent/turns', { method: 'POST', token,
        body: { ...agentInput(before, ''), materialIds: [image] } });
      assert.equal(submitted.status, 202, JSON.stringify(submitted.data));
      const turn = await waitForAgent(api, token, submitted.data.turnId);
      assert.equal(turn.status, 'completed', JSON.stringify(turn.events.filter(event => event.kind === 'end')));
      const questions = turn.events.find(event => event.kind === 'questions')?.payload.questions ?? [];
      assert.equal(questions.length, 1, JSON.stringify(questions));
      assert.equal(questions[0].customer, '金润');
      assert.match(questions[0].text, /金润/);
      assert.match(questions[0].text, /大包芝士碎/);
      assert.match(questions[0].text, /1 包/);
      assert.match(questions[0].text, /2 包/);
      assert.deepEqual(questions[0].options, ['改成 2 包', '加上 2 包', '保留原明细']);

      const after = await read(api, token);
      const items = after.customers.find(customer => customer.customer === '金润').items.filter(item => item.product);
      assert.deepEqual(items.map(item => [item.product, item.quantity, item.unit]), [
        ['大包芝士碎', '1', '包'], ['虾味火锅饺', '1', '袋'],
      ], '冲突行保留原数量，新货正常入单');
      const account = await accountId(db);
      const tools = await toolEvents(db, submitted.data.turnId, account);
      assert.ok(JSON.stringify(tools).includes('edit.duplicate_product_ambiguity'), '应记录同款冲突的裁决码');

      const answer = '保留原明细';
      const answered = await api.request('/v1/agent/turns', { method: 'POST', token,
        body: { draftId: after.id, revision: after.revision, text: answer, materialIds: [], requestId: randomUUID(),
          direct: { intent: 'draft', turnId: submitted.data.turnId, answer } } });
      assert.equal(answered.status, 202, JSON.stringify(answered.data));
      const closed = await waitForAgent(api, token, answered.data.turnId);
      assert.equal(closed.status, 'completed', JSON.stringify(closed.events.filter(event => event.kind === 'end')));
      assert.equal(closed.events.some(event => event.kind === 'questions' && event.payload.questions.length), false,
        '点选保留原明细后不应残留旧追问');
      const final = await read(api, token);
      const finalItems = final.customers.find(customer => customer.customer === '金润').items.filter(item => item.product);
      assert.deepEqual(finalItems.map(item => [item.product, item.quantity, item.unit]), [
        ['大包芝士碎', '1', '包'], ['虾味火锅饺', '1', '袋'],
      ]);
    } finally {
      await api.stop();
    }
  });

test('7.1-fix-1 treats an all-duplicate continued screenshot as a gentle no-op', { timeout: 60_000 },
  async t => {
    const db = await isolatedDatabase(t);
    const operation = { action: 'add', customer: '金润', product: '大包芝士碎', brand: '', specification: '',
      unit: '包', quantity: '1', price: '' };
    const imageModel = async () => ({ operations: [operation] });
    const api = await start(db, { imageModel });
    try {
      const token = await login(api, 'a');
      const initial = await read(api, token);
      const first = await upload(api, token, initial, imageBytes(0), '金润1.png');
      const seeded = await api.request('/v1/agent/turns', { method: 'POST', token,
        body: { ...agentInput(initial, ''), materialIds: [first] } });
      assert.equal(seeded.status, 202, JSON.stringify(seeded.data));
      const seededTurn = await waitForAgent(api, token, seeded.data.turnId);
      assert.equal(seededTurn.status, 'completed', JSON.stringify(seededTurn.events.filter(event => event.kind === 'end')));
      const before = await read(api, token);

      // 不同二进制摘要模拟微调截屏范围后的重复截图。
      const second = await upload(api, token, before, imageBytes(9), '金润2.png');
      const submitted = await api.request('/v1/agent/turns', { method: 'POST', token,
        body: { ...agentInput(before, ''), materialIds: [second] } });
      assert.equal(submitted.status, 202, JSON.stringify(submitted.data));
      const turn = await waitForAgent(api, token, submitted.data.turnId);
      assert.equal(turn.status, 'completed', JSON.stringify(turn.events.filter(event => event.kind === 'end')));
      assert.equal(turn.events.some(event => event.kind === 'questions' && event.payload.questions.length), false);
      const after = await read(api, token);
      assert.equal(after.revision, before.revision, '整图重复不应递增修订');
      assert.match(JSON.stringify(turn.events), /图片内容均已在草稿中，未重复录入/);
    } finally {
      await api.stop();
    }
  });

test('7.1-fix-1 keeps the direct image-order API returning 422 image_needs_review on duplicates', { timeout: 60_000 },
  async t => {
    const db = await isolatedDatabase(t);
    const operation = { action: 'add', customer: '金润', product: '大包芝士碎', brand: '', specification: '',
      unit: '包', quantity: '1', price: '' };
    const imageModel = async () => ({ operations: [operation] });
    const api = await start(db, { imageModel });
    try {
      const token = await login(api, 'a');
      const draft = await read(api, token);
      const first = await upload(api, token, draft, imageBytes(0), '直连1.png');
      const created = await api.request('/v1/image-orders', { method: 'POST', token,
        body: { requestId: randomUUID(), draftId: draft.id, revision: draft.revision, materialId: first } });
      assert.equal(created.status, 200, JSON.stringify(created.data));
      const after = created.data.draft;

      const second = await upload(api, token, after, imageBytes(1), '直连2.png');
      const duplicate = await api.request('/v1/image-orders', { method: 'POST', token,
        body: { requestId: randomUUID(), draftId: after.id, revision: after.revision, materialId: second } });
      assert.equal(duplicate.status, 422, JSON.stringify(duplicate.data));
      assert.equal(duplicate.data.error, 'image_needs_review');
    } finally {
      await api.stop();
    }
  });

async function putCustomers(api, token, draft, customers) {
  const result = await api.request(`/v1/drafts/${draft.id}`, { method: 'PUT', token,
    body: { requestId: randomUUID(), revision: draft.revision, customers } });
  assert.equal(result.status, 200, JSON.stringify(result.data));
  return result.data.draft;
}

async function createParty(api, token, name) {
  const result = await api.request('/v1/customers', { method: 'POST', token,
    body: { requestId: randomUUID(), name } });
  assert.equal(result.status, 201, JSON.stringify(result.data));
  return result.data.customer.id;
}

const screenshotLine = (product, unit = '箱') => ({ action: 'add', customer: '', product, brand: '',
  specification: '', unit, quantity: '1', price: '' });

test('7.1-fix-5 stamps the source screenshot on an unnamed image customer and keeps it through manual saves',
  { timeout: 60_000 }, async t => {
    const db = await isolatedDatabase(t);
    const imageModel = async () => ({ operations: [screenshotLine('虾滑')] });
    const api = await start(db, { imageModel });
    try {
      const token = await login(api, 'a');
      const draft = await read(api, token);
      const materialId = await upload(api, token, draft, imageBytes(21), '无名客户.png');
      const imported = await api.request('/v1/image-orders', { method: 'POST', token,
        body: { requestId: randomUUID(), draftId: draft.id, revision: draft.revision, materialId } });
      assert.equal(imported.status, 200, JSON.stringify(imported.data));
      const after = imported.data.draft;
      const unnamed = after.customers.find(customer => !customer.customer.trim());
      assert.ok(unnamed, '图片识别为未命名客户');
      assert.deepEqual(unnamed.sourceMaterialIds, [materialId], '未命名客户应记下来源截图');

      const customers = after.customers.map(({ sourceMaterialIds, ...customer }) =>
        customer.id === unnamed.id ? { ...customer, customer: '金润',
          items: customer.items.map((item, index) => index === 0 ? { ...item, price: '12' } : item) } : customer);
      const saved = await putCustomers(api, token, after, customers);
      const renamed = saved.customers.find(customer => customer.id === unnamed.id);
      assert.equal(renamed.customer, '金润');
      assert.equal(renamed.items[0].price, '12');
      assert.deepEqual(renamed.sourceMaterialIds, [materialId], '手动改店名/改价不得弄丢来源截图');

      const forged = randomUUID();
      const forgedCustomers = saved.customers.map(customer => customer.id === unnamed.id
        ? { ...customer, sourceMaterialIds: [forged] } : customer);
      const forgedSaved = await putCustomers(api, token, saved, forgedCustomers);
      assert.deepEqual(forgedSaved.customers.find(customer => customer.id === unnamed.id).sourceMaterialIds,
        [materialId], '服务端不采信客户端伪造的来源截图编号');
    } finally {
      await api.stop();
    }
  });

test('7.1-fix-5 merges source screenshots when linking into an existing customer of the same trip',
  { timeout: 60_000 }, async t => {
    const db = await isolatedDatabase(t);
    const imageModel = async () => ({ operations: [screenshotLine('馄饨', '袋')] });
    const api = await start(db, { imageModel });
    try {
      const token = await login(api, 'a');
      const partyId = await createParty(api, token, '王记餐饮');
      const draft = await read(api, token);
      const materialId = await upload(api, token, draft, imageBytes(22), '王记馄饨.png');
      const imported = await api.request('/v1/image-orders', { method: 'POST', token,
        body: { requestId: randomUUID(), draftId: draft.id, revision: draft.revision, materialId } });
      assert.equal(imported.status, 200, JSON.stringify(imported.data));
      const after = imported.data.draft;
      const incoming = after.customers.find(customer => !customer.customer.trim());
      assert.ok(incoming);
      assert.deepEqual(incoming.sourceMaterialIds, [materialId]);

      const customers = after.customers.map(({ sourceMaterialIds, ...customer }) =>
        customer.id === incoming.id ? { ...customer, customer: '王记' } : customer);
      customers.push({ id: randomUUID(), customer: '王记餐饮', partyId,
        items: [{ id: randomUUID(), product: '水饺', brand: '', specification: '', unit: '箱',
          quantity: '1', price: '10' }] });
      const prepared = await putCustomers(api, token, after, customers);
      assert.deepEqual(prepared.customers.find(customer => customer.id === incoming.id).sourceMaterialIds,
        [materialId], '保存新兄弟客户时仍继承原客户来源截图');

      const chosen = await api.request('/v1/agent/customer-choice', { method: 'POST', token,
        body: { requestId: randomUUID(), draftId: prepared.id, revision: prepared.revision,
          draftCustomerId: incoming.id, choice: 'existing', customerId: partyId, remember: false } });
      assert.equal(chosen.status, 200, JSON.stringify(chosen.data));
      const merged = await read(api, token);
      assert.equal(merged.customers.length, 1);
      assert.equal(merged.customers[0].partyId, partyId);
      assert.deepEqual(merged.customers[0].items.map(item => item.product).sort(), ['水饺', '馄饨']);
      assert.deepEqual(merged.customers[0].sourceMaterialIds, [materialId], '合单后来源截图自动合并去重不丢失');
    } finally {
      await api.stop();
    }
  });
