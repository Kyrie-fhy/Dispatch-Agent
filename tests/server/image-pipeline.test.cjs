const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');

const runtime = require('../../code/server-dist/server/agent/runtime');
const pipeline = require('../../code/server-dist/server/agent/image-pipeline');
const { HttpError } = require('../../code/server-dist/server/http-error');
const { emptyTrip } = require('../../code/server-dist/miniprogram/core/trips');

const DRAFT_ID = '11111111-1111-4111-8111-111111111111';
const MAT_1 = '22222222-2222-4222-8222-222222222221';
const MAT_2 = '22222222-2222-4222-8222-222222222222';
const MAT_3 = '22222222-2222-4222-8222-222222222223';
const MAT_4 = '22222222-2222-4222-8222-222222222224';
const MAT_5 = '22222222-2222-4222-8222-222222222225';

const makeKey = () => ({ id: '33333333-3333-4333-8333-333333333333', account: 'acc-1', draftId: DRAFT_ID });

const makeDraft = (revision = 1, customers = []) => ({
  ...emptyTrip(() => DRAFT_ID),
  revision,
  customers,
});

test('G8-B runtime re-exports image-pipeline pure helpers identically', () => {
  assert.equal(runtime.turnTimeoutMs, pipeline.turnTimeoutMs);
  assert.equal(runtime.imageConflictQuestions, pipeline.imageConflictQuestions);
  assert.equal(runtime.skippedDuplicateHint, pipeline.skippedDuplicateHint);
  assert.equal(runtime.summarizeRawImageExtraction, pipeline.summarizeRawImageExtraction);

  assert.equal(pipeline.turnTimeoutMs(0), 60_000);
  assert.equal(pipeline.turnTimeoutMs(2), 60_000);
  assert.equal(pipeline.turnTimeoutMs(5), 90_000);
  assert.equal(pipeline.turnTimeoutMs(9), 120_000);
  assert.equal(pipeline.skippedDuplicateHint([]), '');
  assert.equal(
    pipeline.skippedDuplicateHint([{ customer: '甲店', product: '鱼豆腐' }]),
    '已自动跳过 1 条截图重复行（如 鱼豆腐）'
  );
});

test('G8-B runImagePipeline bounds concurrency to 3 and imports results in original image order', async () => {
  const materialIds = [MAT_1, MAT_2, MAT_3, MAT_4, MAT_5];
  let active = 0;
  let maxActive = 0;
  const delays = { [MAT_1]: 40, [MAT_2]: 30, [MAT_3]: 10, [MAT_4]: 20, [MAT_5]: 5 };
  const importOrder = [];
  const stepEvents = [];

  const result = await pipeline.runImagePipeline({
    key: makeKey(),
    materialIds,
    intentDraft: false,
    getRevision: () => 1,
    signal: new AbortController().signal,
    orders: {
      recognizeImage: async (_account, image) => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise(resolve => setTimeout(resolve, delays[image.materialId]));
        active -= 1;
        return { output: { operations: [{ customer: '甲店', product: image.materialId, quantity: '1', unit: '箱' }] } };
      },
    },
    begin: async id => { stepEvents.push({ id, state: 'running' }); },
    step: async (id, state, text) => { stepEvents.push({ id, state, text }); },
    appendModelTrace: async () => {},
    traceToolError: async () => {},
    importImage: async materialId => {
      importOrder.push(materialId);
      return { added: 1, touched: [{ customerId: 'c1', customer: '甲店', added: 1, unnamed: false }] };
    },
    lines: [],
    questions: [],
    justImportedFromImages: [],
    recordRoundTouches: () => {},
  });

  assert.equal(maxActive, 3, '并发池上限必须为 3');
  assert.deepEqual(importOrder, materialIds, '串行入单必须按原图顺序回填');
  assert.deepEqual(result.failedImages, []);
  assert.deepEqual(result.skippedImageIndices, []);
  assert.ok(stepEvents.some(e => e.id === 'merge' && e.state === 'done'));
});

test('G8-B 7.4-1 Phase 1 isolates single failing image, persists retry traces with materialId, and hides internal events from visibleEvents', async () => {
  const modelTraces = [];
  const toolErrors = [];
  const stepLog = [];
  const lines = [];
  const questions = [];
  const imported = [];

  const res = await pipeline.runImagePipeline({
    key: makeKey(),
    materialIds: [MAT_1, MAT_2, MAT_3],
    intentDraft: false,
    getRevision: () => 2,
    signal: new AbortController().signal,
    orders: {
      recognizeImage: async (_account, image, hooks) => {
        if (image.materialId === MAT_2) {
          hooks.trace({ model: 'vision', promptVersion: 's7d-image-v5', attempt: 1, outcome: 'invalid_json', elapsedMs: 50, inputTokens: 10, outputTokens: 5 });
          hooks.trace({ model: 'vision', promptVersion: 's7d-image-v5', attempt: 2, outcome: 'invalid_json', elapsedMs: 60, inputTokens: 10, outputTokens: 6 });
          throw new HttpError(502, 'invalid_image_result', '第 2 张图识别格式异常');
        }
        hooks.trace({ model: 'vision', promptVersion: 's7d-image-v5', attempt: 1, outcome: 'received_json', elapsedMs: 40, inputTokens: 12, outputTokens: 8 });
        return { output: { operations: [{ customer: '甲店', product: image.materialId, quantity: '1', unit: '箱' }] } };
      },
    },
    begin: async () => {},
    step: async (id, state, result) => { stepLog.push({ id, state, result }); },
    appendModelTrace: async (trace, materialId) => { modelTraces.push({ kind: 'model', payload: { ...trace, materialId } }); },
    traceToolError: async (materialId, errorCode) => { toolErrors.push({ kind: 'tool', payload: { name: 'import_image', arguments: { materialId }, result: { outcome: 'error', errorCode } } }); },
    importImage: async materialId => {
      imported.push(materialId);
      return { added: 1, touched: [{ customerId: 'c1', customer: '甲店', added: 1, unnamed: false }] };
    },
    lines,
    questions,
    justImportedFromImages: [],
    recordRoundTouches: () => {},
  });

  assert.deepEqual(imported, [MAT_1, MAT_3], '其余健康图片必须正常入单');
  assert.equal(res.failedImages.length, 1);
  assert.equal(res.failedImages[0].imageIndex, 2);
  assert.equal(res.failedImages[0].phase, 'recognize');

  // Retry double billing: 2 traces for MAT_2 + 1 each for MAT_1, MAT_3, all carrying materialId
  const m2Traces = modelTraces.filter(t => t.payload.materialId === MAT_2);
  assert.equal(m2Traces.length, 2, '重试两次必须双次记账');
  assert.deepEqual(m2Traces.map(t => t.payload.attempt), [1, 2]);
  assert.equal(toolErrors.length, 1);
  assert.equal(toolErrors[0].payload.arguments.materialId, MAT_2);
  assert.equal(toolErrors[0].payload.result.errorCode, 'invalid_image_result');
  assert.ok(stepLog.some(s => s.id === 'image-1' && s.state === 'failed'));
  assert.ok(questions.some(q => q.text.includes('第 2 张图暂未识别成功')));

  // visibleEvents zero-leak check: store.ts whitelist excludes internal 'model' & 'tool' events
  const storeSource = fs.readFileSync(path.resolve(__dirname, '../../code/server/agent/store.ts'), 'utf8');
  const match = /AND kind IN \(([^)]+)\)/.exec(storeSource);
  assert.ok(match, 'store.ts 应保留 visibleEvents 白名单过滤');
  const allowedKinds = new Set([...match[1].matchAll(/'([^']+)'/g)].map(m => m[1]));
  assert.equal(allowedKinds.has('model'), false, 'model 内部事件不得暴露给客户端 visibleEvents');
  assert.equal(allowedKinds.has('tool'), false, 'tool 内部事件不得暴露给客户端 visibleEvents');
  assert.equal(allowedKinds.has('manual_diff'), false, 'manual_diff 内部事件不得暴露给客户端 visibleEvents');
  for (const ev of [...modelTraces, ...toolErrors]) {
    assert.equal(allowedKinds.has(ev.kind), false, `内部观测 ${ev.kind} 不得进入 visibleEvents`);
  }
});

test('G8-B 7.4-1 aborts pool on fatal error and throws on all-failed multi-image turn without draft text', async () => {
  // 1. Non-isolatable error aborts pool & rethrows
  const persistedTraces = [];
  await assert.rejects(() => pipeline.runImagePipeline({
    key: makeKey(),
    materialIds: [MAT_1, MAT_2],
    intentDraft: false,
    getRevision: () => 1,
    signal: new AbortController().signal,
    orders: {
      recognizeImage: async (_account, image, hooks) => {
        hooks.trace({ model: 'vision', promptVersion: 'v5', attempt: 1, outcome: 'error', elapsedMs: 10, inputTokens: 1, outputTokens: 0 });
        if (image.materialId === MAT_1) throw new HttpError(401, 'session_expired', '登录已失效');
        await new Promise(resolve => setTimeout(resolve, 20));
        return { output: { operations: [] } };
      },
    },
    begin: async () => {},
    step: async () => {},
    appendModelTrace: async (trace, materialId) => { persistedTraces.push({ trace, materialId }); },
    traceToolError: async () => {},
    importImage: async () => ({ added: 0 }),
    lines: [],
    questions: [],
    justImportedFromImages: [],
    recordRoundTouches: () => {},
  }), err => err instanceof HttpError && err.code === 'session_expired');
  assert.ok(persistedTraces.some(t => t.materialId === MAT_1), '致命错误前已启动 worker 的 trace 必须落库');

  // 2. All isolatable failures with intentDraft = false throws first error
  await assert.rejects(() => pipeline.runImagePipeline({
    key: makeKey(),
    materialIds: [MAT_1, MAT_2],
    intentDraft: false,
    getRevision: () => 1,
    signal: new AbortController().signal,
    orders: {
      recognizeImage: async () => { throw new HttpError(502, 'image_model_failed', '识图失败'); },
    },
    begin: async () => {},
    step: async () => {},
    appendModelTrace: async () => {},
    traceToolError: async () => {},
    importImage: async () => ({ added: 0 }),
    lines: [],
    questions: [],
    justImportedFromImages: [],
    recordRoundTouches: () => {},
  }), err => err instanceof HttpError && err.code === 'image_model_failed');

  // 3. All isolatable failures with intentDraft = true (mixed text+image) does NOT throw
  const questions = [];
  const mixedRes = await pipeline.runImagePipeline({
    key: makeKey(),
    materialIds: [MAT_1, MAT_2],
    intentDraft: true,
    getRevision: () => 1,
    signal: new AbortController().signal,
    orders: {
      recognizeImage: async () => { throw new HttpError(502, 'image_model_failed', '识图失败'); },
    },
    begin: async () => {},
    step: async () => {},
    appendModelTrace: async () => {},
    traceToolError: async () => {},
    importImage: async () => ({ added: 0 }),
    lines: [],
    questions,
    justImportedFromImages: [],
    recordRoundTouches: () => {},
  });
  assert.equal(mixedRes.failedImages.length, 2);
  assert.ok(questions.some(q => q.text.includes('第 1、2 张图暂未识别成功')));
});

test('G8-B 7.4-1 Phase 2 isolates single import failure and preserves remaining healthy images', async () => {
  const stepLog = [];
  const questions = [];
  const res = await pipeline.runImagePipeline({
    key: makeKey(),
    materialIds: [MAT_1, MAT_2],
    intentDraft: false,
    getRevision: () => 1,
    signal: new AbortController().signal,
    orders: {
      recognizeImage: async (_a, img) => ({ output: { operations: [{ customer: '甲店', product: img.materialId }] } }),
    },
    begin: async () => {},
    step: async (id, state, result) => { stepLog.push({ id, state, result }); },
    appendModelTrace: async () => {},
    traceToolError: async () => {},
    importImage: async materialId => {
      if (materialId === MAT_1) throw new HttpError(422, 'invalid_image_result', '入单结构异常');
      return { added: 2, touched: [{ customerId: 'c1', customer: '甲店', added: 2, unnamed: false }] };
    },
    lines: [],
    questions,
    justImportedFromImages: [],
    recordRoundTouches: () => {},
  });

  assert.equal(res.failedImages.length, 1);
  assert.equal(res.failedImages[0].imageIndex, 1);
  assert.equal(res.failedImages[0].phase, 'import');
  assert.ok(stepLog.some(s => s.id === 'image-0' && s.state === 'failed'));
  assert.ok(questions.some(q => q.text.includes('第 1 张图暂未识别成功')));
});

test('G8-B 7.2-1 executeImportImageTool records rawExtraction on all 4 normal exits and preserves fallback traces & error mapping', async () => {
  const recognized = {
    output: {
      operations: [{ customer: '宏伟超市', product: '鱼豆腐', quantity: 2, unit: '箱', price: 82 }],
      question: '请确认规格',
    },
  };

  const runTool = async (importImpl, extra = {}) => {
    const traced = [];
    const modelTraces = [];
    let revision = 1;
    const result = await pipeline.executeImportImageTool({
      pool: null,
      orders: { importImage: importImpl },
      key: makeKey(),
      materialIds: [MAT_1],
      materialId: extra.materialId ?? MAT_1,
      recognized,
      signal: new AbortController().signal,
      checkSession: async () => {},
      getRevision: () => revision,
      setRevision: next => { revision = next; },
      recordLatestNames: () => {},
      pushCustomerLinks: () => {},
      linkCustomers: async () => ({ lines: [], links: [], merges: [] }),
      saveDraftChange: async () => {},
      appendModelTrace: async (trace, materialId) => { modelTraces.push({ trace, materialId }); },
      traceTool: async payload => { traced.push(payload); },
      readBeforeDraft: async () => makeDraft(1),
      applyCatalog: async () => ({ lines: [], changes: [] }),
    });
    return { result, traced, modelTraces, revision };
  };

  // Exit 1: applied
  const applied = await runTool(async (_a, _img, _cs, hooks) => {
    hooks.trace({ model: 'fallback-v', promptVersion: 'v5', attempt: 1, outcome: 'received_json', elapsedMs: 15, inputTokens: 5, outputTokens: 3 });
    const after = makeDraft(2, [{
      id: 'c1', customer: '宏伟超市',
      items: [{ id: 'i1', product: '鱼豆腐', brand: '', specification: '', quantity: '2', unit: '箱', price: '82' }],
    }]);
    await hooks.prepare({}, after, makeDraft(1));
    await hooks.saved({}, after, 'dig-1', { skippedDuplicates: [], conflicts: [] });
    return { draft: after, skippedDuplicates: [], conflicts: [] };
  });
  assert.equal(applied.revision, 2);
  assert.equal(applied.result.added, 1);
  assert.equal(applied.traced[0].outcome, 'applied');
  assert.equal(applied.traced[0].rawExtraction.operations[0].quantity, '2');
  assert.equal(applied.traced[0].rawExtraction.operations[0].price, '82');
  assert.equal(applied.modelTraces.length, 1);
  assert.equal(applied.modelTraces[0].materialId, MAT_1);

  // Exit 2: skipped
  const skipped = await runTool(async () => ({
    allSkipped: true,
    skippedDuplicates: [{ customer: '宏伟超市', product: '鱼豆腐' }],
    conflicts: [],
    issues: [],
  }));
  assert.equal(skipped.traced[0].outcome, 'skipped');
  assert.ok(skipped.traced[0].rawExtraction);

  // Exit 3: conflicts (no draft)
  const conflicts = await runTool(async () => ({
    allSkipped: false,
    skippedDuplicates: [],
    conflicts: [{
      customer: '宏伟超市', product: '鱼豆腐', brand: '', specification: '', unit: '箱', quantity: '3',
      existingRow: { quantity: '2', unit: '箱' },
    }],
    issues: [{ code: 'conflict', message: '数量冲突' }],
  }));
  assert.equal(conflicts.traced[0].outcome, 'issues');
  assert.equal(conflicts.traced[0].conflicts, 1);
  assert.ok(conflicts.traced[0].rawExtraction);

  // Exit 4: plain issues
  const issues = await runTool(async () => ({
    allSkipped: false,
    skippedDuplicates: [],
    conflicts: [],
    issues: [{ code: 'empty', message: '未识别到货品' }],
  }));
  assert.equal(issues.traced[0].outcome, 'issues');
  assert.ok(issues.traced[0].rawExtraction);

  // Duplicate / unsupported image maps to issues without throwing
  const dup = await runTool(async () => {
    throw new HttpError(409, 'duplicate_order_image', '这张图已经录过了');
  });
  assert.deepEqual(dup.result, { issues: [{ code: 'duplicate_order_image', message: '这张图已经录过了' }] });
  assert.equal(dup.traced[0].outcome, 'issues');

  // Invalid materialId throws 422 invalid_agent_tool
  await assert.rejects(() => runTool(async () => ({ issues: [] }), { materialId: 'not-in-turn' }),
    err => err instanceof HttpError && err.code === 'invalid_agent_tool');
});
