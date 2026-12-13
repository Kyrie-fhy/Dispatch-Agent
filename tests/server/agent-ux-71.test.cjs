const assert = require('node:assert/strict');
const { createHash, randomUUID } = require('node:crypto');
const { test } = require('node:test');
const { imageConflictQuestions, turnTimeoutMs } = require('../../code/server-dist/server/agent/runtime');
const { exportCatalogCsv } = require('../../code/server-dist/server/catalog-core/catalog');
const { emptyTrip } = require('../../code/server-dist/miniprogram/core/trips');
const { CatalogStore } = require('../../code/server-dist/server/catalog');
const { HttpError } = require('../../code/server-dist/server/http-error');
const { mergeOrder } = require('../../code/server-dist/server/text-orders');
const { prepareEdits } = require('../../code/server-dist/server/agent/edit');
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

test('7.1-r3-1 clears the trip draft by issuing a fresh draft id, releases text/image dedup and replays idempotently',
  { timeout: 120_000 },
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
    assert.notEqual(cleared.data.draft.id, filled.id, '清空后必须换发全新草稿编号');
    assert.equal(cleared.data.draft.revision, 0);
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
    assert.equal(card.payload.nextDraftId, cleared.data.draft.id, '审计事件应记录换发后的新草稿编号');
    const { rows: [dedup] } = await db.owner.query(`SELECT
      (SELECT count(*)::int FROM dispatch.image_order_inputs WHERE account_id = $1 AND draft_id = $2) AS images,
      (SELECT count(*)::int FROM dispatch.text_order_inputs WHERE account_id = $1 AND draft_id = $2) AS texts`,
    [account, filled.id]);
    assert.deepEqual(dedup, { images: 0, texts: 0 });

    // 旧草稿的回合与材料留在库中，但新草稿的会话与材料互不串味。
    const { rows: [oldTurns] } = await db.owner.query(
      'SELECT count(*)::int AS count FROM dispatch.agent_turns WHERE account_id = $1 AND draft_id = $2',
      [account, filled.id]);
    assert.equal(oldTurns.count, 1, '旧草稿的助手回合应保留在库中供后台回查');
    const conversation = await api.request('/v1/agent/conversation', { token });
    assert.equal(conversation.status, 200, JSON.stringify(conversation.data));
    assert.equal(conversation.data.draftId, cleared.data.draft.id);
    assert.equal(conversation.data.draft.id, cleared.data.draft.id);
    assert.deepEqual(conversation.data.turns, [], '换发新草稿后助手页对话应干净复位');
    assert.equal(conversation.data.draftConfirmed, false);
    const listed = await api.request('/v1/materials', { token });
    assert.equal(listed.status, 200, JSON.stringify(listed.data));
    const oldMaterial = listed.data.materials.find(item => item.id === image);
    assert.equal(oldMaterial.draftId, filled.id, '旧材料仍归属旧草稿');
    assert.equal(oldMaterial.draftCurrent, false, '旧材料不得再算当前趟材料');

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
    const { rows: [issuedTrips] } = await db.owner.query(
      'SELECT count(*)::int AS count FROM dispatch.trips WHERE account_id = $1', [account]);
    assert.equal(issuedTrips.count, 1, '清空被拒后正式单必须完好');

    // 已有历史正式单（current_trip_id 非空且不等于当前 draft_id）时清空新草稿，不得动正式单指针。
    const next = await api.request('/v1/trips/next-draft', { method: 'POST', token,
      body: { requestId: randomUUID(), draftId: current.id } });
    assert.equal(next.status, 200, JSON.stringify(next.data));
    const afterTrip = next.data.draft;
    const clearedNext = await api.request(`/v1/drafts/${afterTrip.id}/clear`, { method: 'POST', token,
      body: { requestId: randomUUID(), revision: afterTrip.revision } });
    assert.equal(clearedNext.status, 200, JSON.stringify(clearedNext.data));
    assert.notEqual(clearedNext.data.draft.id, afterTrip.id);
    const { rows: [workspace] } = await db.owner.query(
      'SELECT draft_id, current_trip_id FROM dispatch.workspaces WHERE account_id = $1', [account]);
    assert.equal(workspace.current_trip_id, current.id, '清空草稿不得改动已确认的正式单指针');
    assert.equal(workspace.draft_id, clearedNext.data.draft.id);

    await db.owner.query('UPDATE dispatch.accounts SET disabled_at = now() WHERE id = $1', [account]);
    const disabled = await api.request(`/v1/drafts/${clearedNext.data.draft.id}/clear`, { method: 'POST', token,
      body: { requestId: randomUUID(), revision: clearedNext.data.draft.revision } });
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
      assert.match(JSON.stringify(turn.events), /图片内容本趟都已记过，未重复录入/);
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

const namedImageLine = (product, quantity = '1') => ({ ...screenshotLine(product, '袋'), customer: '金润', quantity });

test('7.1 Round 1 merge distinguishes an existing catalog row from a filled placeholder in the same image', () => {
  const before = emptyTrip(randomUUID);
  const fish = namedImageLine('鱼饼');
  const merge = (draft, operations, catalog) => mergeOrder(draft, { operations }, new Set(), undefined, true, randomUUID(), catalog);
  const sameImage = merge(before, [fish, fish]);
  assert.equal(sameImage.draft.customers[0].items.length, 1);
  assert.equal(sameImage.conflicts.length, 1);
  assert.deepEqual(sameImage.skippedDuplicates, []);

  const variant = { productId: '092', productCode: '092', variantId: '092/1', variantCode: '1',
    product: '夹心鱼饼', brand: '', specification: '2.5kg',
    packaging: '2.5kg', unit: '袋', status: 'active', priceCents: 3800, aliases: ['鱼饼'] };
  Object.assign(sameImage.draft.customers[0].items[0], { product: variant.product, specification: variant.specification,
    catalogProductId: variant.productId, catalogVariantId: variant.variantId, price: '38.00' });
  const continued = merge(sameImage.draft, [{ ...fish, price: '38' }, namedImageLine('虾滑')], [variant]);
  assert.equal(continued.skippedDuplicates.length, 1);
  assert.deepEqual(continued.draft.customers[0].items.map(row => row.product), ['夹心鱼饼', '虾滑']);
  const repeated = merge(sameImage.draft, [fish, fish], [variant]);
  assert.equal(repeated.skippedDuplicates.length, 1);
  assert.equal(repeated.conflicts.length, 1);
  for (const change of [{ quantity: '2' }, { price: '49' }]) {
    const conflict = merge(sameImage.draft, [{ ...fish, ...change }], [variant]);
    assert.equal(conflict.conflicts[0].product, '夹心鱼饼');
    assert.deepEqual(conflict.skippedDuplicates, []);
  }
});

async function submitTurn(api, token, body) {
  const submitted = await api.request('/v1/agent/turns', { method: 'POST', token, body });
  assert.equal(submitted.status, 202, JSON.stringify(submitted.data));
  const turn = await waitForAgent(api, token, submitted.data.turnId);
  assert.equal(turn.status, 'completed', JSON.stringify(turn.events.filter(event => event.kind === 'end')));
  return { id: submitted.data.turnId, turn,
    questions: turn.events.find(event => event.kind === 'questions')?.payload.questions ?? [] };
}

async function sendImage(api, token, draft, index) {
  const material = await upload(api, token, draft, imageBytes(index), `金润${index}.png`);
  return submitTurn(api, token, agentInput(draft, '', [material]));
}

async function previewImageDraft(api, token, draft) {
  const preview = await api.request('/v1/trips/preview', { method: 'POST', token,
    body: { requestId: randomUUID(), draftId: draft.id, revision: draft.revision } });
  assert.equal(preview.status, 200, JSON.stringify(preview.data));
  return preview.data.preview;
}

test('7.1 Round 1 skips a catalog-renamed overlap without charging the fish cake twice', { timeout: 60_000 }, async t => {
  const db = await isolatedDatabase(t);
  const fish = namedImageLine('鱼饼');
  const api = await start(db, { imageModel: async image => ({ operations: image.content.equals(imageBytes(30))
    ? [fish] : [fish, namedImageLine('虾味火锅饺')] }) });
  try {
    const token = await login(api, 'a');
    await createParty(api, token, '金润');
    const catalogLine = (productCode, product, priceCents, aliases = []) => ({ productCode, variantCode: '1', category: '冻品',
      product, brand: '', specification: '2.5kg', packaging: '2.5kg', flavorOrGrade: null,
      unit: '袋', priceCents, status: 'active', aliases });
    await new CatalogStore(db.owner).importCsv('dev:a', exportCatalogCsv([
      catalogLine('092', '夹心鱼饼', 3800, ['鱼饼']), catalogLine('093', '虾味火锅饺', 1200),
    ]));
    await sendImage(api, token, await read(api, token), 30);
    const seed = await read(api, token);
    const [row] = seed.customers[0].items;
    assert.deepEqual([row.product, row.price], ['夹心鱼饼', '38.00']);
    assert.ok(row.catalogProductId);

    const overlap = await sendImage(api, token, seed, 31);
    assert.deepEqual(overlap.questions, []);
    assert.match(changeLines(overlap.turn).join(' '), /已自动跳过 1 条截图重复行（如 鱼饼）/);
    const after = await read(api, token);
    assert.deepEqual(after.customers[0].items.map(item => [item.product, item.quantity, item.price]), [
      ['夹心鱼饼', '1', '38.00'], ['虾味火锅饺', '1', '12.00'],
    ]);
    assert.equal((await previewImageDraft(api, token, after)).totalCents, 5000);
  } finally {
    await api.stop();
  }
});

test('7.1 Round 1 asks about two identical lines from independent messages in one image', { timeout: 60_000 }, async t => {
  const db = await isolatedDatabase(t);
  const api = await start(db, { imageModel: async () => ({ operations: [namedImageLine('鱼饼'), namedImageLine('鱼饼')] }) });
  try {
    const token = await login(api, 'a');
    await createParty(api, token, '金润');
    const { turn, questions } = await sendImage(api, token, await read(api, token), 32);
    assert.equal(questions.length, 1);
    assert.match(questions[0].text, /鱼饼/);
    assert.deepEqual(questions[0].options, ['加上 1 袋', '保留原明细']);
    assert.doesNotMatch(changeLines(turn).join(' '), /已自动跳过/);
  } finally {
    await api.stop();
  }
});

test('7.1 Round 1 keeps every unanswered conflict after selecting retain, replace or add', { timeout: 60_000 }, async t => {
  const db = await isolatedDatabase(t);
  const api = await start(db, {
    imageModel: async image => {
      if (image.content.equals(imageBytes(33))) return { operations: [namedImageLine('鱼饼'), namedImageLine('虾味火锅饺')] };
      return { operations: image.content.equals(imageBytes(34))
        ? [namedImageLine('鱼饼', '2'), namedImageLine('虾味火锅饺', '3'), namedImageLine('鸡块')]
        : [namedImageLine('鱼饼', '2'), namedImageLine('虾味火锅饺', '5'), namedImageLine('虾滑')] };
    },
    agentModel: async messages => {
      const { text, customers } = JSON.parse(messages.at(-1).content);
      const [, product, action, quantity] = /^(鱼饼|虾味火锅饺) (改成|加上) (\d+) 袋$/.exec(text);
      const row = customers[0].items.find(item => item.product === product);
      const next = action === '加上' ? Number(row.quantity) + Number(quantity) : Number(quantity);
      return { role: 'assistant', content: null, tool_calls: [{ id: 'quantity', type: 'function', function: {
        name: 'edit_draft', arguments: JSON.stringify({ operations: [{ action: 'update', target: row.target, quantity: String(next) }] }),
      } }] };
    },
  });
  try {
    const token = await login(api, 'a');
    await createParty(api, token, '金润');
    const answer = async (parent, text) => submitTurn(api, token, { ...agentInput(await read(api, token), text),
      direct: { intent: 'draft', turnId: parent.id, answer: text } });
    const assertQuestions = ({ questions }) => {
      assert.equal(questions.length, 2, JSON.stringify(questions));
      const options = questions.flatMap(question => question.options);
      assert.equal(options.length, 6);
      assert.equal(new Set(options).size, options.length);
      assert.ok(options.every(option => option.length <= 100));
    };

    await sendImage(api, token, await read(api, token), 33);
    const conflicted = await sendImage(api, token, await read(api, token), 34);
    assertQuestions(conflicted);
    const retained = await answer(conflicted, '保留「鱼饼」原明细');
    assert.deepEqual(retained.questions, [conflicted.questions[1]]);
    assert.equal(retained.turn.events.find(event => event.kind === 'end').payload.text, '已保留 金润原明细。');
    assert.deepEqual((await answer(retained, '虾味火锅饺 加上 3 袋')).questions, []);

    const further = await sendImage(api, token, await read(api, token), 35);
    assertQuestions(further);
    const changed = await answer(further, '鱼饼 改成 2 袋');
    assert.deepEqual(changed.questions, [further.questions[1]]);
    assert.deepEqual((await answer(changed, '保留「虾味火锅饺」原明细')).questions, []);
    const items = (await read(api, token)).customers[0].items;
    assert.deepEqual(items.map(item => [item.product, item.quantity]),
      [['鱼饼', '2'], ['虾味火锅饺', '4'], ['鸡块', '1'], ['虾滑', '1']]);
  } finally {
    await api.stop();
  }
});

test('7.1 Round 1 disambiguates across shops and keeps long conflict options unique and valid UTF-8', () => {
  const fish = { customer: '甲店', product: '鱼饼', brand: '', specification: '', unit: '袋', quantity: '2',
    existingRow: { quantity: '1', unit: '袋' } };
  const questions = imageConflictQuestions([fish, { ...fish, customer: '乙店' },
    ...[1, 2, 3].map(index => ({ ...fish, product: '鱼'.repeat(89) + '𠀀'.repeat(33) + index }))]);
  assert.deepEqual(questions.slice(0, 2).map(question => question.options.at(-1)),
    ['保留「甲店·鱼饼」原明细', '保留「乙店·鱼饼」原明细']);
  const options = questions.flatMap(question => question.options);
  assert.equal(options.length, new Set(options).size);
  assert.ok(options.every(option => option.length <= 100 && Buffer.from(option).toString() === option));
});

test('7.1 Round 1 grounds prefixed image quantity edits in the selected product', () => {
  const draft = mergeOrder(emptyTrip(randomUUID), { operations: [namedImageLine('虾味火锅饺'), namedImageLine('加州鱼饼')] },
    new Set(), undefined, true).draft;
  const questions = imageConflictQuestions(draft.customers[0].items.map(existingRow => ({
    ...existingRow, customer: '金润', quantity: '2', existingRow,
  })));
  const previous = { text: '金润 虾味火锅饺 加州鱼饼', payload: { questions } };
  for (const [option, quantity] of [[questions[1].options[0], '2'], [questions[1].options[1], '3']]) {
    const edit = prepareEdits(draft, { operations: [{ action: 'update', target: 2, quantity }] }, [], option, previous);
    assert.equal(edit.draft?.customers[0].items[1].quantity, quantity);
    const other = prepareEdits(draft, { operations: [{ action: 'update', target: 1, quantity }] }, [], option, previous);
    assert.equal(other.draft, undefined);
  }
});

test('7.1 Round 1 withholds an image-only price on a continued screenshot for an empty catalog', { timeout: 60_000 }, async t => {
  const db = await isolatedDatabase(t);
  const fish = namedImageLine('鱼饼');
  const api = await start(db, { imageModel: async image => ({ operations: image.content.equals(imageBytes(36))
    ? [fish] : [fish, { ...namedImageLine('虾滑'), price: '49' }] }) });
  try {
    const token = await login(api, 'a');
    await createParty(api, token, '金润');
    await sendImage(api, token, await read(api, token), 36);
    const seed = await read(api, token);
    seed.customers[0].items[0].price = '38';
    const priced = await putCustomers(api, token, seed, seed.customers);
    const continued = await sendImage(api, token, priced, 37);
    assert.deepEqual(continued.questions, []);
    const draft = await read(api, token);
    const fresh = draft.customers[0].items.find(item => item.product === '虾滑');
    assert.deepEqual([fresh.price, fresh.priceSource, fresh.priceHint],
      [null, null, '图片疑似标价 ¥49（未自动填入，请核对）']);
    const tools = await toolEvents(db, continued.id, await accountId(db));
    assert.ok(tools.some(tool => tool.result.decisions?.some(decision => decision.ruleId === 'catalog.image_price_withheld')));
    assert.equal((await previewImageDraft(api, token, draft)).totalCents, 3800);
  } finally {
    await api.stop();
  }
});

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

test('7.1 Round 1 undo restores only source screenshots belonging to the current account and draft',
  { timeout: 60_000 }, async t => {
    const db = await isolatedDatabase(t);
    const api = await start(db, { imageModel: async () => ({ operations: [screenshotLine('虾滑')] }) });
    try {
      const token = await login(api, 'a');
      const other = await login(api, 'b');
      const foreignAccount = await upload(api, other, await read(api, other), imageBytes(40), '他人图片.png');
      const partyId = await createParty(api, token, '金润');
      const before = await read(api, token);
      const oldDraft = await putCustomers(api, token, before, [{ id: randomUUID(), customer: '金润', partyId,
        items: [{ id: randomUUID(), product: '鱼饼', brand: '', specification: '', unit: '袋', price: '38', quantity: '1' }] }]);
      const foreignDraft = await upload(api, token, oldDraft, imageBytes(41), '上一趟图片.png');
      const preview = await previewImageDraft(api, token, oldDraft);
      const post = (path, fields) => api.request(path, { method: 'POST', token, body: { requestId: randomUUID(), ...fields } });
      assert.equal((await post('/v1/trips/confirm', { previewId: preview.previewId })).status, 200);
      assert.equal((await post('/v1/trips/next-draft', { draftId: oldDraft.id })).status, 200);
      const next = await read(api, token);
      const source = await upload(api, token, next, imageBytes(42), '本趟来源图.png');
      const imported = await post('/v1/image-orders', { draftId: next.id, revision: next.revision, materialId: source });
      assert.equal(imported.status, 200, JSON.stringify(imported.data));
      const { draft } = imported.data;
      const [unnamed] = draft.customers;
      assert.equal(unnamed.customer, '');
      assert.deepEqual(unnamed.sourceMaterialIds, [source]);
      const deleted = await putCustomers(api, token, draft, [{ id: randomUUID(), customer: '', items: [
        { id: randomUUID(), product: '', brand: '', specification: '', unit: '箱', price: null, quantity: '' },
      ] }]);
      assert.equal(deleted.customers.some(customer => customer.id === unnamed.id), false);
      const undo = await putCustomers(api, token, deleted, [{
        ...unnamed, sourceMaterialIds: [foreignDraft, ...unnamed.sourceMaterialIds, foreignAccount, randomUUID()],
      }]);
      assert.deepEqual(undo.customers[0].sourceMaterialIds, unnamed.sourceMaterialIds);
      assert.deepEqual(undo.customers[0].items, unnamed.items);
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

test('7.1 Round 2 P0-1 asks instead of skipping when an image repeats a manually entered row', { timeout: 60_000 }, async t => {
  const db = await isolatedDatabase(t);
  const api = await start(db, {
    imageModel: async () => ({ operations: [namedImageLine('鱼饼', '1'), namedImageLine('鸡块', '2')] }),
  });
  try {
    const token = await login(api, 'a');
    const partyId = await createParty(api, token, '金润');
    const seed = await read(api, token);
    const manual = await putCustomers(api, token, seed, [{
      id: randomUUID(), customer: '金润', partyId,
      items: [{ id: randomUUID(), product: '鱼饼', brand: '', specification: '', unit: '袋', quantity: '1', price: '38' }],
    }]);
    const { turn, questions } = await sendImage(api, token, manual, 51);
    assert.doesNotMatch(changeLines(turn).join(' '), /已自动跳过/, '手工录入行不能按续截重复自动跳过');
    assert.equal(questions.length, 1, JSON.stringify(questions));
    assert.deepEqual(questions[0].options, ['加上 1 袋', '保留原明细']);

    const after = await read(api, token);
    const jinrun = after.customers.find(customer => customer.customer === '金润');
    assert.deepEqual(jinrun.items.map(item => [item.product, item.quantity]), [['鱼饼', '1'], ['鸡块', '2']]);
    assert.equal(jinrun.pendingConflicts?.length, 1);

    const resolved = await api.request(`/v1/drafts/${after.id}/conflicts/${jinrun.pendingConflicts[0].id}/resolve`, {
      method: 'POST', token, body: { requestId: randomUUID(), revision: after.revision, action: 'add' },
    });
    assert.equal(resolved.status, 200, JSON.stringify(resolved.data));
    const finalCustomer = resolved.data.draft.customers.find(customer => customer.customer === '金润');
    assert.deepEqual(finalCustomer.items.map(item => [item.product, item.quantity]), [['鱼饼', '2'], ['鸡块', '2']]);
    assert.equal(finalCustomer.pendingConflicts, undefined);
  } finally {
    await api.stop();
  }
});

test('7.1 Round 2 P0-2 keeps unresolved image conflicts across price edits, blocks preview, and resolves deterministically',
  { timeout: 60_000 }, async t => {
    const db = await isolatedDatabase(t);
    const api = await start(db, {
      imageModel: async image => ({ operations: image.content.equals(imageBytes(52))
        ? [namedImageLine('鱼饼', '1')]
        : [namedImageLine('鱼饼', '3'), namedImageLine('鸡块', '2')] }),
    });
    try {
      const token = await login(api, 'a');
      await createParty(api, token, '金润');
      await sendImage(api, token, await read(api, token), 52);
      const seeded = await read(api, token);
      await sendImage(api, token, seeded, 53);
      const conflicted = await read(api, token);
      const [customer] = conflicted.customers;
      assert.equal(customer.pendingConflicts?.length, 1);

      // 打开订单本只补鸡块单价并保存（修订号递增）。
      const pricedCustomers = conflicted.customers.map(entry => ({
        ...entry,
        items: entry.items.map(item => item.product === '鸡块' ? { ...item, price: '25' } : item),
      }));
      const priced = await putCustomers(api, token, conflicted, pricedCustomers);
      assert.equal(priced.revision, conflicted.revision + 1);
      assert.equal(priced.customers[0].pendingConflicts?.length, 1, '补价后未处理的图片冲突必须保留');

      const blockedPreview = await api.request('/v1/trips/preview', {
        method: 'POST', token, body: { requestId: randomUUID(), draftId: priced.id, revision: priced.revision },
      });
      assert.equal(blockedPreview.status, 400, JSON.stringify(blockedPreview.data));
      assert.equal(blockedPreview.data.error, 'invalid_draft');
      assert.match(blockedPreview.data.message, /图片数量冲突未确认/);

      const conflictId = priced.customers[0].pendingConflicts[0].id;
      const resolved = await api.request(`/v1/drafts/${priced.id}/conflicts/${conflictId}/resolve`, {
        method: 'POST', token, body: { requestId: randomUUID(), revision: priced.revision, action: 'replace' },
      });
      assert.equal(resolved.status, 200, JSON.stringify(resolved.data));
      const clean = resolved.data.draft;
      assert.equal(clean.customers[0].pendingConflicts, undefined);
      assert.deepEqual(clean.customers[0].items.map(item => [item.product, item.quantity, item.price]), [
        ['鱼饼', '3', null], ['鸡块', '2', '25'],
      ]);
      const preview = await previewImageDraft(api, token, clean);
      assert.equal(preview.customers[0].items[0].quantity, '3');
    } finally {
      await api.stop();
    }
  });

test('7.1 Round 2 P0-3 rejects spec numbers inside prefixed image conflict options from being written as quantity', () => {
  const draft = mergeOrder(emptyTrip(randomUUID), { operations: [
    { action: 'add', customer: '金润', product: '鱼饼', brand: '', specification: '500g', unit: '袋', quantity: '1', price: '' },
    { action: 'add', customer: '金润', product: '鸡块', brand: '', specification: '1kg', unit: '袋', quantity: '1', price: '' },
  ] }, new Set(), undefined, true, randomUUID()).draft;
  const questions = imageConflictQuestions([
    { ...draft.customers[0].items[0], customer: '金润', quantity: '3', existingRow: draft.customers[0].items[0] },
    { ...draft.customers[0].items[1], customer: '金润', quantity: '4', existingRow: draft.customers[0].items[1] },
  ]);
  const option = questions[0].options[0];
  assert.equal(option, '鱼饼 500g 改成 3 袋');
  const previous = { text: '金润 鱼饼 500g', payload: { questions } };
  const wrongSpecAsQty = prepareEdits(draft, { operations: [{ action: 'update', target: 1, quantity: '500' }] },
    [], option, previous);
  assert.equal(wrongSpecAsQty.draft, undefined, '按钮里的规格数字 500 不能作为数量放行');
  assert.ok(wrongSpecAsQty.decisions?.some(decision => decision.ruleId === 'edit.ungrounded_update_value'));
  const validQty = prepareEdits(draft, { operations: [{ action: 'update', target: 1, quantity: '3' }] },
    [], option, previous);
  assert.equal(validQty.draft?.customers[0].items[0].quantity, '3');
});

test('7.4-1 Phase 1 multi-image isolation keeps healthy images saved when 3rd fails, records traces, and leaves 3rd unorganized',
  { timeout: 120_000 }, async t => {
    const db = await isolatedDatabase(t);
    const shops = ['宏伟', '3店', '丽湾海景', '一生平安惠亿家'];
    const imageModel = async (image, hooks) => {
      const marker = /#(\d+)\s*$/.exec(image.content.toString('latin1'));
      const index = Number(marker?.[1] ?? 0);
      if (index === 2) {
        hooks?.trace?.({ tool: 'extract_image', model: 'fixture-image', promptVersion: 's7d-image-v5',
          outcome: 'invalid_schema', elapsedMs: 12, attempt: 1, inputTokens: 100, outputTokens: 20 });
        hooks?.trace?.({ tool: 'extract_image', model: 'fixture-image', promptVersion: 's7d-image-v5',
          outcome: 'invalid_schema', elapsedMs: 15, attempt: 2, inputTokens: 100, outputTokens: 22 });
        throw new HttpError(502, 'image_model_failed', '图片识别暂未完成。图片已保留，可以重试或手动填写。');
      }
      if (index === 3) await pause(120);
      hooks?.trace?.({ tool: 'extract_image', model: 'fixture-image', promptVersion: 's7d-image-v5',
        outcome: 'received_json', elapsedMs: 10, attempt: 1, inputTokens: 100, outputTokens: 30 });
      return {
        operations: [{
          action: 'add', customer: shops[index], product: `货品${index + 1}`, brand: '',
          specification: '500g', unit: '箱', quantity: '2', price: '',
        }],
        question: '',
      };
    };
    const api = await start(db, { imageModel });
    try {
      const token = await login(api, 'a');
      const draft = await read(api, token);
      const materials = [];
      for (let i = 0; i < 4; i += 1) {
        materials.push(await upload(api, token, draft, imageBytes(i), `${shops[i]}.png`));
      }
      const submitted = await api.request('/v1/agent/turns', { method: 'POST', token,
        body: { ...agentInput(draft, ''), materialIds: materials } });
      assert.equal(submitted.status, 202, JSON.stringify(submitted.data));
      const turn = await waitForAgent(api, token, submitted.data.turnId);
      assert.equal(turn.status, 'completed', JSON.stringify(turn.events));

      const after = await read(api, token);
      assert.deepEqual(after.customers.map(c => c.customer), ['宏伟', '3店', '一生平安惠亿家']);

      const endEvent = turn.events.find(event => event.kind === 'end');
      assert.match(endEvent.payload.text, /本轮共整理 3 家/);
      assert.match(endEvent.payload.text, /宏伟（图1 · 1样）/);
      assert.match(endEvent.payload.text, /3店（图2 · 1样）/);
      assert.match(endEvent.payload.text, /一生平安惠亿家（图4 · 1样）/);
      assert.deepEqual(endEvent.payload.roundReceipt, {
        customerCount: 3,
        sourceHeader: '图 4 张',
        failedImageCount: 1,
        items: [
          { customerId: after.customers[0].id, customer: '宏伟', unnamed: false, sourceText: '图1', added: 1 },
          { customerId: after.customers[1].id, customer: '3店', unnamed: false, sourceText: '图2', added: 1 },
          { customerId: after.customers[2].id, customer: '一生平安惠亿家', unnamed: false, sourceText: '图4', added: 1 },
        ],
      });

      const questionEvent = [...turn.events].reverse().find(event => event.kind === 'questions');
      assert.ok(questionEvent?.payload.questions.some(q =>
        q.text === '第 3 张图暂未识别成功，已保留在底部缩略图，可点选后重发。'), JSON.stringify(questionEvent));

      const latestStep = id => [...turn.events].reverse().find(event => event.kind === 'step' && event.payload.id === id)?.payload;
      assert.equal(latestStep('image-0')?.state, 'done');
      assert.equal(latestStep('image-1')?.state, 'done');
      assert.equal(latestStep('image-2')?.state, 'failed');
      assert.equal(latestStep('image-3')?.state, 'done');
      assert.equal(latestStep('merge')?.state, 'needs_input');

      const listed = (await api.request('/v1/materials', { token })).data.materials;
      const byId = new Map(listed.map(item => [item.id, item]));
      assert.equal(byId.get(materials[0]).organized, true);
      assert.equal(byId.get(materials[1]).organized, true);
      assert.equal(byId.get(materials[2]).organized, false, '失败的第 3 张图应保持 organized = false 留在底部缩略图');
      assert.equal(byId.get(materials[3]).organized, true);

      const account = await accountId(db);
      const { rows: dbEvents } = await db.owner.query(
        'SELECT kind, payload FROM dispatch.agent_events WHERE account_id = $1 AND turn_id = $2 ORDER BY seq',
        [account, submitted.data.turnId]);
      const modelEvents = dbEvents.filter(row => row.kind === 'model');
      assert.ok(modelEvents.some(row => row.payload.attempt === 1 && row.payload.outcome === 'invalid_schema'));
      assert.ok(modelEvents.some(row => row.payload.attempt === 2 && row.payload.outcome === 'invalid_schema'));
      const toolEvents = dbEvents.filter(row => row.kind === 'tool' && row.payload.name === 'import_image');
      assert.ok(toolEvents.some(row => row.payload.arguments?.materialId === materials[2]
        && row.payload.result?.outcome === 'error' && row.payload.result?.errorCode === 'image_model_failed'),
      JSON.stringify(toolEvents));
    } finally {
      await api.stop();
    }
  });

test('7.4-1 Phase 2 multi-image isolation keeps 4th image when 3rd fails with invalid_image_result',
  { timeout: 120_000 }, async t => {
    const db = await isolatedDatabase(t);
    const shops = ['宏伟', '3店', '丽湾海景', '一生平安惠亿家'];
    const imageModel = async image => {
      const marker = /#(\d+)\s*$/.exec(image.content.toString('latin1'));
      const index = Number(marker?.[1] ?? 10) - 10;
      if (index === 2) {
        return {
          operations: [{
            action: 'update', customer: shops[index], product: '水饺', brand: '',
            specification: '', unit: '箱', quantity: '1', price: '',
          }],
          question: '',
        };
      }
      return {
        operations: [{
          action: 'add', customer: shops[index], product: `货品${index + 1}`, brand: '',
          specification: '', unit: '箱', quantity: '1', price: '',
        }],
        question: '',
      };
    };
    const api = await start(db, { imageModel });
    try {
      const token = await login(api, 'a');
      const draft = await read(api, token);
      const materials = [];
      for (let i = 0; i < 4; i += 1) {
        materials.push(await upload(api, token, draft, imageBytes(10 + i), `${shops[i]}.png`));
      }
      const submitted = await api.request('/v1/agent/turns', { method: 'POST', token,
        body: { ...agentInput(draft, ''), materialIds: materials } });
      assert.equal(submitted.status, 202, JSON.stringify(submitted.data));
      const turn = await waitForAgent(api, token, submitted.data.turnId);
      assert.equal(turn.status, 'completed', JSON.stringify(turn.events));

      const after = await read(api, token);
      assert.deepEqual(after.customers.map(c => c.customer), ['宏伟', '3店', '一生平安惠亿家'],
        '第 3 张在 Phase 2 报 invalid_image_result 时，第 4 张不得被连坐丢弃');

      const questionEvent = [...turn.events].reverse().find(event => event.kind === 'questions');
      assert.ok(questionEvent?.payload.questions.some(q =>
        q.text === '第 3 张图暂未识别成功，已保留在底部缩略图，可点选后重发。'), JSON.stringify(questionEvent));

      const latestStep = id => [...turn.events].reverse().find(event => event.kind === 'step' && event.payload.id === id)?.payload;
      assert.equal(latestStep('image-2')?.state, 'failed');
      assert.equal(latestStep('merge')?.state, 'needs_input');

      const listed = (await api.request('/v1/materials', { token })).data.materials;
      const byId = new Map(listed.map(item => [item.id, item]));
      assert.equal(byId.get(materials[0]).organized, true);
      assert.equal(byId.get(materials[1]).organized, true);
      assert.equal(byId.get(materials[2]).organized, false);
      assert.equal(byId.get(materials[3]).organized, true);

      const account = await accountId(db);
      const { rows: toolRows } = await db.owner.query(
        `SELECT payload FROM dispatch.agent_events WHERE account_id = $1 AND turn_id = $2
          AND kind = 'tool' AND payload->>'name' = 'import_image' ORDER BY seq`,
        [account, submitted.data.turnId]);
      assert.ok(toolRows.some(row => row.payload.arguments?.materialId === materials[2]
        && row.payload.result?.outcome === 'error' && row.payload.result?.errorCode === 'invalid_image_result'),
      JSON.stringify(toolRows));
    } finally {
      await api.stop();
    }
  });

test('7.4-1 all-failed multi-image and single-image turns remain failed, while mixed text+failed-images completes with text saved',
  { timeout: 120_000 }, async t => {
    const db = await isolatedDatabase(t);
    let mode = 'all-fail';
    const imageModel = async image => {
      const marker = /#(\d+)\s*$/.exec(image.content.toString('latin1'));
      const index = Number(marker?.[1] ?? 0);
      if (mode === 'all-fail') {
        if (index % 2 === 0) {
          throw new HttpError(502, 'image_model_failed', '图片识别暂未完成。图片已保留，可以重试或手动填写。');
        }
        return { operations: [{ action: 'update', customer: '坏图', product: '水饺', unit: '箱', quantity: '1' }] };
      }
      if (mode === 'single-phase1') {
        throw new HttpError(502, 'image_model_failed', '图片识别暂未完成。图片已保留，可以重试或手动填写。');
      }
      if (mode === 'single-phase2') {
        return { operations: [{ action: 'delete', customer: '坏图', product: '水饺' }] };
      }
      throw new HttpError(502, 'image_model_failed', '图片识别暂未完成。图片已保留，可以重试或手动填写。');
    };
    const agentModel = async () => ({
      content: null,
      tool_calls: [{
        id: 'tc-text-1', type: 'function',
        function: {
          name: 'edit_draft',
          arguments: JSON.stringify({
            operations: [{ action: 'add', customer: '老王', product: '春卷', unit: '箱', quantity: '2' }],
          }),
        },
      }],
    });
    const intentModel = async () => ({ draft: true, query: false, preview: false, answering: false });
    const api = await start(db, { imageModel, agentModel, intentModel });
    try {
      const token = await login(api, 'a');
      const draft = await read(api, token);

      // 1. 4 images all fail (2 in Phase 1 + 2 in Phase 2), no text -> failed
      mode = 'all-fail';
      const batch4 = [];
      for (let i = 0; i < 4; i += 1) {
        batch4.push(await upload(api, token, draft, imageBytes(20 + i), `全败${i}.png`));
      }
      const turnAllFail = await api.request('/v1/agent/turns', { method: 'POST', token,
        body: { ...agentInput(draft, ''), materialIds: batch4 } });
      assert.equal(turnAllFail.status, 202);
      const doneAllFail = await waitForAgent(api, token, turnAllFail.data.turnId);
      assert.equal(doneAllFail.status, 'failed', JSON.stringify(doneAllFail.events));
      assert.equal(doneAllFail.events.find(e => e.kind === 'end')?.payload.errorCode, 'image_model_failed');
      assert.equal((await read(api, token)).revision, draft.revision);

      // 2. Single image fails in Phase 1 -> failed
      mode = 'single-phase1';
      const single1 = await upload(api, token, draft, imageBytes(30), '单图1.png');
      const tSingle1 = await api.request('/v1/agent/turns', { method: 'POST', token,
        body: { ...agentInput(draft, ''), materialIds: [single1] } });
      assert.equal(tSingle1.status, 202);
      const doneSingle1 = await waitForAgent(api, token, tSingle1.data.turnId);
      assert.equal(doneSingle1.status, 'failed');
      assert.equal(doneSingle1.events.find(e => e.kind === 'end')?.payload.errorCode, 'image_model_failed');

      // 3. Single image fails in Phase 2 -> failed
      mode = 'single-phase2';
      const single2 = await upload(api, token, draft, imageBytes(31), '单图2.png');
      const tSingle2 = await api.request('/v1/agent/turns', { method: 'POST', token,
        body: { ...agentInput(draft, ''), materialIds: [single2] } });
      assert.equal(tSingle2.status, 202);
      const doneSingle2 = await waitForAgent(api, token, tSingle2.data.turnId);
      assert.equal(doneSingle2.status, 'failed');
      assert.equal(doneSingle2.events.find(e => e.kind === 'end')?.payload.errorCode, 'invalid_image_result');

      // 4. 2 images fail + accompanying text succeeds -> completed with text saved and failed image prompt
      mode = 'mixed-text-wins';
      const mix1 = await upload(api, token, draft, imageBytes(32), '图文1.png');
      const mix2 = await upload(api, token, draft, imageBytes(33), '图文2.png');
      const tMixed = await api.request('/v1/agent/turns', { method: 'POST', token,
        body: { ...agentInput(draft, '老王两箱春卷'), materialIds: [mix1, mix2] } });
      assert.equal(tMixed.status, 202);
      const doneMixed = await waitForAgent(api, token, tMixed.data.turnId);
      assert.equal(doneMixed.status, 'completed', JSON.stringify(doneMixed.events));
      const afterMixed = await read(api, token);
      assert.deepEqual(afterMixed.customers.map(c => [c.customer, c.items.map(i => i.product)]), [['老王', ['春卷']]]);
      const mixedQuestions = [...doneMixed.events].reverse().find(e => e.kind === 'questions');
      assert.ok(mixedQuestions?.payload.questions.some(q =>
        q.text === '第 1、2 张图暂未识别成功，已保留在底部缩略图，可点选后重发。'), JSON.stringify(mixedQuestions));
    } finally {
      await api.stop();
    }
  });
