const assert = require('node:assert/strict');
const { createHash, randomUUID } = require('node:crypto');
const { test } = require('node:test');
const { HttpError } = require('../../code/server-dist/server/http-error');
const { isolatedDatabase, start, login, read, agentInput, waitForAgent } = require('./harness-cases.test.cjs');

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+lRJ0AAAAASUVORK5CYII=',
  'base64');
const imageBytes = index => Buffer.concat([png, Buffer.from(`#r8p1-${index}`)]);

async function upload(api, token, draft, bytes, name) {
  const begun = await api.request('/v1/materials', {
    method: 'POST',
    token,
    body: {
      draftId: draft.id,
      revision: draft.revision,
      requestId: randomUUID(),
      name,
      size: bytes.length,
      digest: createHash('sha256').update(bytes).digest('hex'),
    },
  });
  assert.equal(begun.status, 201, JSON.stringify(begun.data));
  const id = begun.data.material.id;
  const uploaded = await api.request(`/v1/materials/${id}/chunks`, { method: 'PUT', token, chunk: bytes, offset: 0 });
  assert.equal(uploaded.status, 200, JSON.stringify(uploaded.data));
  return id;
}

test('7.4-fix R8-P1-1 summarizes mixed skipped+failed multi-image turns per image without contradictory all-skipped copy', { timeout: 60_000 },
  async t => {
    const db = await isolatedDatabase(t);
    const seedOp = {
      action: 'add', customer: '金润', product: '春卷', brand: '', specification: '500g',
      unit: '袋', quantity: '2', price: '',
    };
    const imageModel = async (image, hooks) => {
      hooks?.trace?.({ model: 'fixture-image', promptVersion: 'test', outcome: 'received_json', elapsedMs: 0 });
      const text = image.content.toString('latin1');
      if (text.endsWith('#r8p1-2')) {
        throw new HttpError(502, 'image_model_failed', '第 2 张图片识别超时，请重试。');
      }
      return { operations: [seedOp] };
    };
    const api = await start(db, { imageModel });
    try {
      const token = await login(api, 'a');
      const initial = await read(api, token);

      // 1. 先录入第 1 张图明细
      const seedId = await upload(api, token, initial, imageBytes(0), '首张.png');
      const seedTurnRes = await api.request('/v1/agent/turns', {
        method: 'POST',
        token,
        body: { ...agentInput(initial, ''), materialIds: [seedId] },
      });
      assert.equal(seedTurnRes.status, 202, JSON.stringify(seedTurnRes.data));
      const seedTurn = await waitForAgent(api, token, seedTurnRes.data.turnId);
      assert.equal(seedTurn.status, 'completed', JSON.stringify(seedTurn.events));
      const afterSeed = await read(api, token);
      assert.equal(afterSeed.revision > initial.revision, true);

      // 2. 正向保底：2 张图均成功且全部重复时，无追问且正常输出「图片内容本趟都已记过，未重复录入。」
      const allDup1 = await upload(api, token, afterSeed, imageBytes(3), '全重复1.png');
      const allDup2 = await upload(api, token, afterSeed, imageBytes(4), '全重复2.png');
      const allDupRes = await api.request('/v1/agent/turns', {
        method: 'POST',
        token,
        body: { ...agentInput(afterSeed, ''), materialIds: [allDup1, allDup2] },
      });
      assert.equal(allDupRes.status, 202, JSON.stringify(allDupRes.data));
      const allDupTurn = await waitForAgent(api, token, allDupRes.data.turnId);
      assert.equal(allDupTurn.status, 'completed', JSON.stringify(allDupTurn.events));
      assert.equal(allDupTurn.events.some(e => e.kind === 'questions' && e.payload.questions.length), false);

      const allDupMerge = [...allDupTurn.events].reverse().find(e => e.kind === 'step' && e.payload.id === 'merge');
      assert.equal(allDupMerge?.payload.result, '图片内容本趟都已记过，未重复录入', JSON.stringify(allDupMerge));

      const allDupEnd = [...allDupTurn.events].reverse().find(e => e.kind === 'end');
      assert.equal(allDupEnd?.payload?.text, '图片内容本趟都已记过，未重复录入。', JSON.stringify(allDupEnd));

      const afterAllDup = await read(api, token);
      assert.equal(afterAllDup.revision, afterSeed.revision, '全重复回合不应递增草稿修订号');

      // 3. 混合多图回归：同回合发 2 张图（第 1 张全重复、第 2 张模型识别失败）
      const dupId1 = await upload(api, token, afterAllDup, imageBytes(1), '重复图1.png');
      const failId2 = await upload(api, token, afterAllDup, imageBytes(2), '失败图2.png');
      const mixedRes = await api.request('/v1/agent/turns', {
        method: 'POST',
        token,
        body: { ...agentInput(afterAllDup, ''), materialIds: [dupId1, failId2] },
      });
      assert.equal(mixedRes.status, 202, JSON.stringify(mixedRes.data));
      const mixedTurn = await waitForAgent(api, token, mixedRes.data.turnId);
      assert.equal(mixedTurn.status, 'completed', JSON.stringify(mixedTurn.events));

      const afterMixed = await read(api, token);
      assert.equal(afterMixed.revision, afterAllDup.revision, '混合重复+失败回合不应递增草稿修订号');

      const questionEvent = [...mixedTurn.events].reverse().find(e => e.kind === 'questions');
      assert.ok(
        questionEvent?.payload.questions.some(q => q.text === '第 2 张图暂未识别成功，已保留在底部缩略图，可点选后重发。'),
        JSON.stringify(questionEvent),
      );

      const mergeStep = [...mixedTurn.events].reverse().find(e => e.kind === 'step' && e.payload.id === 'merge');
      assert.equal(mergeStep?.payload.state, 'needs_input', JSON.stringify(mergeStep));
      assert.ok(mergeStep?.payload.result?.includes('第 1 张图内容本趟已记过，未重复录入'), JSON.stringify(mergeStep));
      assert.ok(mergeStep?.payload.result?.includes('1 张图暂未识别成功'), JSON.stringify(mergeStep));

      const endEvent = [...mixedTurn.events].reverse().find(e => e.kind === 'end');
      const expectedMixedSummary = '第 1 张图内容本趟已记过，第 2 张图暂未识别成功，请重发失败图片。';
      assert.equal(endEvent?.payload?.text, expectedMixedSummary, JSON.stringify(endEvent));
      assert.equal(
        JSON.stringify(mixedTurn.events).includes('图片内容本趟都已记过，未重复录入'),
        false,
        `有失败图时绝不得出现矛盾的「图片内容本趟都已记过，未重复录入」: ${JSON.stringify(mixedTurn.events)}`,
      );
    } finally {
      await api.stop();
    }
  });
