import { randomUUID } from 'node:crypto';
import { Pool, type PoolClient } from 'pg';
import type { CustomerLink, PlanStep, Question, RoundReceiptItem, RoundReceiptSummary, StepState } from '../../miniprogram/core/agent';
import { isObject, nullablePrice } from '../../miniprogram/core/orders';
import { normalizeMemoryText, resolveCustomerMention, type CustomerDirectory } from '../../miniprogram/core/memory';
import { spokenNumbers } from '../../miniprogram/core/spoken-numbers';
import { textOrderQuestions } from '../../miniprogram/core/text-order';
import { mergePendingConflicts, mergeSourceMaterialIds, previewTrip, resolveCustomerChoices, type TripDraft } from '../../miniprogram/core/trips';
import { readAccount, readParties, readWorkspace, workspaceDraft, writeAccount } from '../account-workspace';
import { applyCatalogToDraft, loadCatalog } from '../catalog';
import { readSaveDraft } from '../draft-input';
import { reconcilePendingConflicts } from '../drafts';
import { HttpError } from '../http-error';
import { overlappingItems, readDirectory } from '../memory';
import type { ModelTrace } from '../text-model';
import { isPlaceholder, normalized, readImageOrder, readable, targetRows, TextOrders,
  type ProductConflict, type SkippedDuplicate } from '../text-orders';
import { TripStore } from '../trips';
import { clipDecisions, type ControlDecision } from './decisions';
import { invalidTool, prepareEdits, PreviousQuestions } from './edit';
import { AgentMessage, AgentModel, AgentModelTrace, AgentReply, agentPrompt, agentPromptVersion, otherPrompt, summarizeToolCalls } from './model';
import { AgentStore, checkDraft, event, Input, saveChange, TurnKey } from './store';
import type { Intent, IntentModel } from './intent';
import { runDelivery } from './delivery';
import type { DeliveryModel } from './delivery-model';

type RecognizedImage = Awaited<ReturnType<TextOrders['recognizeImage']>>;
type FailedImage = { imageIndex: number; materialId: string; error: HttpError; phase: 'recognize' | 'import' };
type ImportedImageSummary = { imageIndex: number; customer: string; added: number; unnamed: boolean };
type CustomerTouch = { customerId: string; customer: string; added: number; unnamed: boolean };
type CustomerMerge = { fromId: string; toId: string };
type RoundCustomerEntry = { customerId: string; customer: string; imageIndexes: number[]; fromText: boolean;
  added: number; unnamed: boolean };
type Run = { key: TurnKey; input: Input; revision: number; signal: AbortSignal; previous?: PreviousQuestions;
  checkSession: () => Promise<unknown>; readRevision?: number; used: number; lines: string[]; questions: Question[];
  customerLinks: CustomerLink[]; justImportedFromImages: ImportedImageSummary[];
  roundCustomers: Map<string, RoundCustomerEntry>; latestCustomerNames: Map<string, string> };

const isolatablePhase1Codes = new Set(['image_model_failed', 'invalid_image_result', 'image_model_unavailable']);
const isolatablePhase2Codes = new Set(['invalid_image_result', 'image_model_failed']);

function failedImageQuestion(failed: readonly FailedImage[]): Question | undefined {
  if (!failed.length) return undefined;
  const indexes = [...new Set(failed.map(entry => entry.imageIndex))].sort((a, b) => a - b);
  return {
    customer: '',
    text: `第 ${indexes.join('、')} 张图暂未识别成功，已保留在底部缩略图，可点选后重发。`,
    options: [],
  };
}

function diffAddedByCustomer(before: TripDraft, after: TripDraft): CustomerTouch[] {
  const beforeItemIds = new Set(targetRows(before).filter(({ item }) => !isPlaceholder(item)).map(({ item }) => item.id));
  const touched: CustomerTouch[] = [];
  for (const customer of after.customers) {
    const added = customer.items.filter(item => !isPlaceholder(item) && !beforeItemIds.has(item.id)).length;
    if (added <= 0) continue;
    const name = customer.customer.trim();
    touched.push({ customerId: customer.id, customer: name, added, unnamed: !name });
  }
  return touched;
}

function formatRoundSources(imageIndexes: number[], fromText: boolean, separator = '、'): string {
  const parts: string[] = [];
  if (imageIndexes.length) {
    const sorted = [...new Set(imageIndexes)].sort((a, b) => a - b);
    parts.push(`图${sorted.join('、')}`);
  }
  if (fromText) parts.push('文字');
  return parts.join(separator);
}

function buildRoundReceipt(entries: readonly RoundCustomerEntry[], imageCount: number, hasText: boolean,
  textDraft: boolean, textModified: boolean, latestNames: ReadonlyMap<string, string>, failedImageCount = 0):
  { text: string; summary: RoundReceiptSummary } | null {
  if (!entries.length) return null;
  const imageHead = failedImageCount > 0 ? `图 ${imageCount} 张（${failedImageCount} 张未识别）` : `图 ${imageCount} 张`;
  const sourceHeader = !hasText || !textDraft
    ? (failedImageCount > 0 ? `图 ${imageCount} 张，${failedImageCount} 张未识别` : `图 ${imageCount} 张`)
    : textModified
      ? `${imageHead} + 文字`
      : `${imageHead}，文字部分待确认`;
  const baseImageHeader = `图 ${imageCount} 张`;
  const structuredSourceHeader = !hasText || !textDraft
    ? baseImageHeader
    : textModified
      ? `${baseImageHeader} + 文字`
      : `${baseImageHeader} · 文字待确认`;
  const textItems: string[] = [];
  const items: RoundReceiptItem[] = [];
  for (const entry of entries) {
    const latest = latestNames.get(entry.customerId);
    const name = latest !== undefined ? latest : entry.customer;
    const unnamed = !name;
    const parts = [formatRoundSources(entry.imageIndexes, entry.fromText), `${entry.added}样`,
      ...(unnamed ? ['待补店名'] : [])];
    textItems.push(`${name || '未命名客户'}（${parts.join(' · ')}）`);
    items.push({
      customerId: entry.customerId,
      customer: name,
      unnamed,
      sourceText: formatRoundSources(entry.imageIndexes, entry.fromText, ' + '),
      added: entry.added,
    });
  }
  return {
    text: `本轮共整理 ${entries.length} 家（${sourceHeader}）：${textItems.join('、')}`,
    summary: {
      customerCount: entries.length,
      sourceHeader: structuredSourceHeader,
      failedImageCount,
      items,
    },
  };
}

function recordRoundTouches(run: Run, touches: readonly CustomerTouch[],
  source: { imageIndex?: number; fromText?: boolean }, merges?: readonly CustomerMerge[]) {
  for (const { fromId, toId } of merges ?? []) {
    const from = run.roundCustomers.get(fromId);
    if (!from || fromId === toId) continue;
    run.roundCustomers.delete(fromId);
    const existing = run.roundCustomers.get(toId);
    if (existing) {
      for (const idx of from.imageIndexes) {
        if (!existing.imageIndexes.includes(idx)) existing.imageIndexes.push(idx);
      }
      existing.fromText = existing.fromText || from.fromText;
      existing.added += from.added;
    } else {
      run.roundCustomers.set(toId, { ...from, customerId: toId });
    }
  }
  for (const touch of touches) {
    const existing = run.roundCustomers.get(touch.customerId);
    if (existing) {
      if (source.imageIndex !== undefined && !existing.imageIndexes.includes(source.imageIndex)) {
        existing.imageIndexes.push(source.imageIndex);
      }
      if (source.fromText) existing.fromText = true;
      existing.added += touch.added;
      existing.customer = touch.customer;
      existing.unnamed = touch.unnamed;
    } else {
      run.roundCustomers.set(touch.customerId, {
        customerId: touch.customerId,
        customer: touch.customer,
        imageIndexes: source.imageIndex !== undefined ? [source.imageIndex] : [],
        fromText: Boolean(source.fromText),
        added: touch.added,
        unnamed: touch.unnamed,
      });
    }
  }
}

function recordLatestNames(run: Run, draft: TripDraft) {
  run.latestCustomerNames.clear();
  for (const customer of draft.customers) {
    run.latestCustomerNames.set(customer.id, customer.customer.trim());
  }
}

const emptyIntent: Intent = { draft: false, query: false, preview: false, answering: false };
const draftTools = ['edit_draft', 'ask_user'] as const;
const imageConcurrency = 3;

// 图片越多，识别越久；2 张以内保持 60 秒，之后每多一张加 10 秒，最多 120 秒。
export function turnTimeoutMs(imageCount: number) {
  return Math.min(120_000, 60_000 + Math.max(0, imageCount - 2) * 10_000);
}

function customerOption(number: number, name: string) {
  return `客户 ${number}（${name}）`;
}

function matchesConfirmation(question: Question, confirmation: NonNullable<PreviousQuestions['confirmation']>) {
  return question.options.length === 2 && question.options.includes(confirmation.accept) &&
    question.options.includes(confirmation.accept === '改' ? '不改' : '保留');
}

function plan(intent: Intent, imageCount: number, answering: boolean, received: string): PlanStep[] {
  const steps = [{ id: 'intent', text: received }];
  const add = (id: string, text: string) => { steps.push({ id, text }); };
  if (intent.draft && !answering) add('read', '看本趟订单');
  for (let i = 0; i < imageCount; i++) add(`image-${i}`, `识别第 ${i + 1} 张图`);
  if (imageCount) add('merge', '记入订单本');
  if (intent.draft) add('edit', answering ? '按你的回答改订单' : '整理进订单本');
  if (intent.draft || imageCount) add('check', answering ? '核对剩下的问题' : '核对缺项');
  if (intent.draft) add('summary', '汇报');
  if (intent.query) {
    add('query', '查取货清单');
    add('answer', '回答');
  }
  if (intent.preview) {
    add('verify', '核对必填项');
    add('preview', '算金额生成预览');
    add('confirm', '等你确认出单');
    add('issued', '出单完成');
  }
  if (steps.length === 1) add('other', '回答或请你说清楚');
  return steps;
}

function issueQuestions(issues: unknown[] = []): Question[] {
  return issues.flatMap(issue => typeof issue === 'string' ? [{ customer: '', text: issue, options: [] }]
    : isObject(issue) && typeof issue.message === 'string' ? [{ customer: '', text: issue.message, options: [] }] : []);
}

export function imageConflictQuestions(conflicts: readonly ProductConflict[]): Question[] {
  const labels = conflicts.map(conflict => [conflict.brand, conflict.product, conflict.specification].filter(Boolean).join(' '));
  const usedOptions = new Set<string>();
  return conflicts.map((conflict, index) => {
    const label = labels[index];
    const existingUnit = conflict.existingRow.unit || conflict.unit;
    const incomingUnit = conflict.unit || conflict.existingRow.unit;
    const existingDesc = conflict.existingRow.quantity
      ? `${conflict.existingRow.quantity}${existingUnit ? ` ${existingUnit}` : ''}` : '未填数量';
    const incomingDesc = conflict.quantity
      ? `${conflict.quantity}${incomingUnit ? ` ${incomingUnit}` : ''}` : '未填数量';
    const validQty = /^[1-9]\d*$/.test(conflict.quantity) && Boolean(incomingUnit);
    const sameQty = conflict.quantity === conflict.existingRow.quantity;
    const multi = conflicts.length > 1;
    const replaceOption = `改成 ${conflict.quantity} ${incomingUnit}`;
    const addOption = `加上 ${conflict.quantity} ${incomingUnit}`;
    const quantityOptions = validQty
      ? (sameQty ? [addOption] : [replaceOption, addOption])
      : [];
    const longestQuantity = quantityOptions.reduce((max, option) => Math.max(max, option.length), 0);
    const canChange = quantityOptions.length > 0 && longestQuantity <= (multi ? 84 : 100);
    const prefixLimit = canChange ? Math.min(93, 99 - longestQuantity) : 93;
    const name = labels.some((other, i) => other === label && conflicts[i].customer !== conflict.customer)
      ? `${conflict.customer}·${label}` : label;
    const clippedName = (limit: number) => name.slice(0, limit).replace(/[\uD800-\uDBFF]$/, '').trimEnd();
    const optionsFor = (prefix: string) => [
      ...(canChange ? quantityOptions.map(option => multi ? `${prefix} ${option}` : option) : []),
      multi ? `保留「${prefix}」原明细` : '保留原明细',
    ];
    let options = optionsFor(clippedName(prefixLimit));
    for (let number = index + 1; options.some(option => usedOptions.has(option)); number++) {
      const suffix = `（${number}）`;
      options = optionsFor(clippedName(prefixLimit - suffix.length) + suffix);
    }
    for (const option of options) usedOptions.add(option);
    if (canChange) {
      return { customer: conflict.customer,
        text: `「${conflict.customer} · ${label}」订单本里已有 ${existingDesc}，新图是 ${incomingDesc}，要怎么处理？`,
        options };
    }
    return { customer: conflict.customer,
      text: `「${conflict.customer} · ${label}」订单本里已有 ${existingDesc}，新图信息不完整或有差异（${incomingDesc}），请核对后直接修改或保留原明细。`,
      options };
  });
}

export function skippedDuplicateHint(skipped: readonly SkippedDuplicate[]): string {
  if (!skipped.length) return '';
  return `已自动跳过 ${skipped.length} 条截图重复行（如 ${skipped[0].product}）`;
}

function imageSkippedDecisions(skipped: readonly SkippedDuplicate[] = []): ControlDecision[] {
  return skipped.map(row => ({
    ruleId: 'edit.image_exact_duplicate_skipped',
    decision: 'modify',
    layer: 'edit',
    reason: '续截图片与订单本已有明细完全一致，已自动跳过不阻断新货录入',
    target: `${row.customer} ${row.product}`.trim(),
  }));
}

function imageConflictDecisions(conflicts: readonly ProductConflict[] = []): ControlDecision[] {
  return conflicts.map(row => ({
    ruleId: 'edit.duplicate_product_ambiguity',
    decision: 'confirm',
    layer: 'edit',
    reason: '续截图片存在同款异数或信息不全，已仅拦截冲突行待人工确认',
    target: `${row.customer} ${row.product}`.trim(),
  }));
}

function withDeadline<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const timeout = () => reject(signal.reason);
    signal.addEventListener('abort', timeout, { once: true });
    if (signal.aborted) timeout();
    void promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', timeout));
  });
}

function readQuestions(args: Record<string, unknown>): Question[] {
  if (!Array.isArray(args.questions) || args.questions.length < 1 || args.questions.length > 64) invalidTool();
  return args.questions.map((value: unknown) => {
    if (!isObject(value) || !readable(value.customer, 200) || !readable(value.text, 300) || !value.text.trim()
        || !Array.isArray(value.options) || value.options.length > 12 ||
        value.options.some(option => !readable(option, 100) || !option.trim())) invalidTool();
    return { customer: value.customer.trim(), text: value.text.trim(), options: [...new Set<string>(value.options)] };
  });
}

function summarizeQuestions(questions: readonly Question[]) {
  return questions.map(({ customer, text, options }) => ({
    customer: customer.slice(0, 200), text: text.slice(0, 300),
    options: options.slice(0, 12).map(option => option.slice(0, 100)),
  }));
}

function summarizeOperations(value: unknown) {
  if (!Array.isArray(value)) return value;
  const text = JSON.stringify(value);
  return text.length <= 2_000 ? value : { truncated: true, count: value.length, json: text.slice(0, 2_000) };
}

const rawImageFields = ['customer', 'product', 'brand', 'specification', 'unit', 'quantity', 'price'] as const;
const maxRawImageOperations = 64;

function clipSafeText(value: string, max: number): string {
  return Array.from(value)
    .slice(0, max)
    .join('')
    .replace(/\0/g, '')
    .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '');
}

type RawImageOperationSummary = Partial<Record<typeof rawImageFields[number], string>>;
type RawImageExtractionSummary = {
  operationCount: number;
  truncated: boolean;
  question?: string;
  operations: RawImageOperationSummary[];
};

export function summarizeRawImageExtraction(output: unknown): RawImageExtractionSummary | undefined {
  if (!isObject(output)) return undefined;
  const hasOperations = Array.isArray(output.operations);
  const rawQuestion = typeof output.question === 'string' ? output.question.trim() : '';
  if (!hasOperations && !rawQuestion) return undefined;
  const sourceOperations: unknown[] = Array.isArray(output.operations) ? output.operations : [];
  const operations: RawImageOperationSummary[] = [];
  for (const entry of sourceOperations.slice(0, maxRawImageOperations)) {
    if (!isObject(entry)) continue;
    const row: RawImageOperationSummary = {};
    for (const field of rawImageFields) {
      const value = entry[field];
      const trimmed = typeof value === 'string'
        ? value.trim()
        : (field === 'quantity' || field === 'price') && typeof value === 'number' && Number.isFinite(value)
          ? String(value) : '';
      if (trimmed) row[field] = clipSafeText(trimmed, 80);
    }
    if (Object.keys(row).length) operations.push(row);
  }
  const question = rawQuestion ? clipSafeText(rawQuestion, 200) : '';
  return {
    operationCount: sourceOperations.length,
    truncated: sourceOperations.length > maxRawImageOperations,
    ...(question ? { question } : {}),
    operations,
  };
}

function summarizeEditResult(result: Record<string, unknown>) {
  const decisions = Array.isArray(result.decisions) && result.decisions.length
    ? { decisions: result.decisions } : {};
  if ('confirmation' in result) {
    const confirmation = isObject(result.confirmation) ? result.confirmation : {};
    return { outcome: 'confirmation', accept: confirmation.accept,
      question: isObject(result.question) ? String(result.question.text ?? '') : '', ...decisions };
  }
  if (!('revision' in result) && Array.isArray(result.questions)) {
    return { outcome: 'questions', questions: summarizeQuestions(result.questions as Question[]), ...decisions };
  }
  if ('issues' in result) return { outcome: 'issues', issues: result.issues, ...decisions };
  return { outcome: 'applied', added: result.added, revision: result.revision, lines: result.lines,
    ...(Array.isArray(result.questions) ? { questions: summarizeQuestions(result.questions as Question[]), conflicts: result.conflicts } : {}),
    ...(result.catalog ? { catalog: result.catalog } : {}),
    ...decisions,
    customerLinks: Array.isArray(result.links) ? result.links.filter(isObject).map(link => ({
      spoken: link.spoken, canonicalName: link.canonicalName, matchedBy: link.matchedBy, merged: Boolean(link.merged),
    })) : [] };
}

export class AgentRuntime {
  readonly store: AgentStore;
  private readonly running = new Set<string>();

  constructor(private readonly pool: Pool, private readonly trips: TripStore, private readonly orders: TextOrders,
    private readonly model?: AgentModel, private readonly intentModel?: IntentModel, private readonly deliveryModel?: DeliveryModel) {
    this.store = new AgentStore(pool);
  }

  async submit(account: string, input: Input, checkSession: () => Promise<unknown>) {
    let reserved = false;
    try {
      const result = await this.store.start(account, input, () => {
        if (this.running.has(account) || this.running.size >= 4) {
          throw new HttpError(429, 'agent_busy', '助手正在处理订单，请稍后重试。');
        }
        this.running.add(account);
        reserved = true;
      });
      if (reserved) {
        const key = { id: result.turnId, account, draftId: input.draftId };
        setImmediate(() => {
          void this.run({ key, input, revision: input.revision, signal: AbortSignal.timeout(turnTimeoutMs(input.materialIds.length)),
            checkSession, used: 0, lines: [], questions: [], customerLinks: [],
            justImportedFromImages: [], roundCustomers: new Map(), latestCustomerNames: new Map() })
            .catch(() => console.error('录单助手无法写入回合状态'))
            .finally(() => this.running.delete(account));
        });
      }
      return result;
    } catch (error) {
      if (reserved) this.running.delete(account);
      throw error;
    }
  }

  private async run(run: Run) {
    const { key, input, signal } = run;
    const title = input.direct ? '已收到你的选择' : '看懂你的意思';
    let steps = [{ id: 'intent', text: title }];
    let planned = false;
    const runningSteps = new Set<string>(['intent']);
    const terminal = new Set<string>();
    const step = async (id: string, state: StepState, result?: string) => {
      if (state === 'running') runningSteps.add(id);
      else {
        terminal.add(id);
        runningSteps.delete(id);
      }
      await this.store.append(key, 'step', { id, state, result });
    };
    const begin = async (id: string) => {
      signal.throwIfAborted();
      await run.checkSession();
      await step(id, 'running');
    };
    const skipPreview = async (reason: string, afterVerify = false) => {
      for (const id of afterVerify ? ['preview', 'confirm', 'issued'] : ['verify', 'preview', 'confirm', 'issued']) {
        await step(id, 'skipped', id === 'preview' ? reason : undefined);
      }
    };
    try {
      await run.checkSession();
      if (input.voiceMeta && (input.voiceMeta.rawText !== input.text || input.voiceMeta.corrections.length)) {
        await this.store.append(key, 'voice_correction', { ...input.voiceMeta, text: input.text });
      }
      const context = await this.store.context(key, run.revision);
      if (context.delivery) {
        await runDelivery(this.store, this.trips, this.deliveryModel, key, input, context.previous, signal, run.checkSession);
        return;
      }
      const previous = context.previous;
      const directAnswer = input.direct?.intent === 'draft' ? input.direct.answer : undefined;
      const matchedQuestions = directAnswer && previous
        ? previous.payload.questions.filter(question => question.options.includes(directAnswer)) : [];
      const matchedQuestion = matchedQuestions.length === 1 ? matchedQuestions[0] : undefined;
      const imageConflictAnswer = Boolean(matchedQuestion?.options.some(
        option => option === '保留原明细' || /^保留「[\s\S]+」原明细$/.test(option)));
      const keepImageLine = imageConflictAnswer && directAnswer !== undefined
        && (directAnswer === '保留原明细' || /^保留「[\s\S]+」原明细$/.test(directAnswer));
      const confirmation = previous?.confirmation;
      const selectedConfirmation = directAnswer && confirmation && previous.payload.questions.some(
        question => matchesConfirmation(question, confirmation) && question.options.includes(directAnswer));
      let intent = input.direct ? { ...emptyIntent, [input.direct.intent]: true }
        : !input.text ? emptyIntent : await this.identify(run, context);
      // 图文同发时，伴随文字若既不是查单也不是预览却被意图分类判为全假（如无店名纯货品清单），
      // 兜底进入草稿整理流程，避免纯文本订单被静默跳过。
      if (!input.direct && input.materialIds.length > 0 && input.text.trim()
        && !intent.draft && !intent.query && !intent.preview) {
        intent = { ...intent, draft: true };
      }
      const answering = Boolean(directAnswer || (intent.answering && intent.draft && previous?.payload.questions.length));
      if (answering) run.previous = previous;
      steps = plan(intent, input.materialIds.length, answering, title);
      await this.store.append(key, 'plan', { steps });
      planned = true;
      await step('intent', 'running');

      await step('intent', 'done');
      let replyText = '';
      if (steps.some(item => item.id === 'other')) {
        await begin('other');
        const reply = await this.complete(run, otherPrompt, { text: input.text }, []);
        if (reply.tool_calls?.length) invalidTool();
        replyText = readable(reply.content, 400) && reply.content.trim() ? reply.content.trim() : '请说清楚这次要做什么。';
        const unclear = /^(?:请(?:你)?(?:说清楚|说具体|说明|补充)|(?:我)?没(?:听|看)懂|不太明白)/.test(replyText);
        if (unclear) await step('intent', 'needs_input', '需要你说清楚。');
        await step('other', unclear ? 'needs_input' : 'done');
      }

      if (steps.some(item => item.id === 'read')) {
        await begin('read');
        const draft = await this.readDraft(run);
        await step('read', 'done', `${draft.customers.reduce((sum, customer) => sum + customer.items.length, 0)} 行明细`);
      }

      const materialCount = input.materialIds.length;
      const outcomes: ({ id: string; imageIndex: number; recognized: RecognizedImage } | undefined)[] = new Array(materialCount);
      const imageQuestions: Question[][] = input.materialIds.map(() => []);
      const phase1Failures: (FailedImage | undefined)[] = new Array(materialCount);
      const controller = new AbortController();
      const abortImages = () => controller.abort();
      signal.addEventListener('abort', abortImages, { once: true });
      if (signal.aborted) controller.abort();
      let fatal: unknown;
      const failImages = (error: unknown) => {
        if (fatal === undefined) fatal = error;
        controller.abort();
      };
      // 有界并发池：最多 3 路同时识别，结果仍按原始图片顺序回填。
      let cursor = 0;
      const recognize = async () => {
        for (;;) {
          if (controller.signal.aborted) return;
          const index = cursor++;
          if (index >= materialCount) return;
          const id = input.materialIds[index];
          const stepId = `image-${index}`;
          const traces: ModelTrace[] = [];
          try {
            await begin(stepId);
            const image = readImageOrder({ draftId: key.draftId, revision: run.revision, materialId: id, requestId: randomUUID() });
            const recognized = await withDeadline(this.orders.recognizeImage(key.account, image,
              { signal: controller.signal, trace: value => traces.push(value) }), controller.signal);
            outcomes[index] = { id, imageIndex: index + 1, recognized };
            await step(stepId, 'done');
          } catch (error) {
            if (error instanceof HttpError && ['duplicate_order_image', 'unsupported_order_image'].includes(error.code)) {
              imageQuestions[index].push({ customer: '', text: error.message, options: [] });
              try {
                await step(stepId, 'needs_input', error.message);
              } catch (stepError) {
                failImages(stepError);
              }
            } else if (materialCount >= 2 && !signal.aborted && error instanceof HttpError
              && isolatablePhase1Codes.has(error.code)) {
              // 多图回合单张识别失败时仅隔离该图，不中止其余并发识别，并如实记录 tool 错误与 step 失败态。
              phase1Failures[index] = { imageIndex: index + 1, materialId: id, error, phase: 'recognize' };
              try {
                await this.traceTool(run, 'import_image', { materialId: id }, { outcome: 'error', errorCode: error.code });
                await step(stepId, 'failed', error.message);
              } catch (stepError) {
                failImages(stepError);
              }
            } else {
              failImages(error);
            }
          } finally {
            // 并发取消后已启动的识别仍要把 trace 落库，再结束 worker。
            try {
              for (const trace of traces) await this.store.append(key, 'model', { ...trace, materialId: id });
            } catch (traceError) {
              // trace 写入失败也要通过 failImages 中止并发池，等所有已启动 worker 收尾后再抛首个致命错误。
              failImages(traceError);
            }
          }
        }
      };
      try {
        await Promise.all(Array.from({ length: Math.min(imageConcurrency, materialCount) }, recognize));
      } finally {
        signal.removeEventListener('abort', abortImages);
      }
      if (fatal !== undefined) throw fatal;
      const failedImages = phase1Failures.filter((item): item is FailedImage => item !== undefined);
      if (materialCount >= 2 && failedImages.length === materialCount && !intent.draft) {
        throw failedImages[0].error;
      }
      for (const questions of imageQuestions) run.questions.push(...questions);
      const images = outcomes.filter((image): image is { id: string; imageIndex: number; recognized: RecognizedImage } => image !== undefined);
      const skippedImageIndices: number[] = [];
      if (input.materialIds.length) {
        await begin('merge');
        const imageConflicts: ProductConflict[] = [];
        for (const image of images) {
          let result: Awaited<ReturnType<AgentRuntime['tool']>>;
          try {
            result = await this.tool(run, 'import_image', { materialId: image.id }, image.recognized);
          } catch (error) {
            if (materialCount >= 2 && !signal.aborted && error instanceof HttpError && isolatablePhase2Codes.has(error.code)) {
              failedImages.push({ imageIndex: image.imageIndex, materialId: image.id, error, phase: 'import' });
              await step(`image-${image.imageIndex - 1}`, 'failed', error.message);
              continue;
            }
            throw error;
          }
          if ('added' in result && typeof result.added === 'number') {
            if ('touched' in result && Array.isArray(result.touched) && result.touched.length) {
              for (const touch of result.touched as CustomerTouch[]) {
                run.justImportedFromImages.push({
                  imageIndex: image.imageIndex,
                  customer: touch.customer,
                  added: touch.added,
                  unnamed: touch.unnamed,
                });
              }
              recordRoundTouches(run, result.touched as CustomerTouch[],
                { imageIndex: image.imageIndex }, 'merges' in result ? result.merges as CustomerMerge[] : undefined);
            }
            if (result.added > 0) {
              run.lines.push(`图片新增 ${result.added} 行`);
              if ('skippedHint' in result && typeof result.skippedHint === 'string' && result.skippedHint) {
                run.lines.push(result.skippedHint);
              }
            } else if ('allSkipped' in result && result.allSkipped) {
              skippedImageIndices.push(image.imageIndex);
            } else if ('skippedHint' in result && typeof result.skippedHint === 'string' && result.skippedHint) {
              run.lines.push(result.skippedHint);
            }
            if ('conflicts' in result && result.conflicts) {
              imageConflicts.push(...result.conflicts);
            }
          } else if ('issues' in result) run.questions.push(...issueQuestions(result.issues));
        }
        failedImages.sort((a, b) => a.imageIndex - b.imageIndex);
        if (materialCount >= 2 && failedImages.length === materialCount && !intent.draft) {
          throw failedImages[0].error;
        }
        if (skippedImageIndices.length > 0) {
          skippedImageIndices.sort((a, b) => a - b);
          if (failedImages.length === 0 && !run.lines.length && skippedImageIndices.length === materialCount) {
            run.lines.push('图片内容本趟都已记过，未重复录入');
          } else {
            run.lines.push(`第 ${skippedImageIndices.join('、')} 张图内容本趟已记过，未重复录入`);
          }
        }
        run.questions.push(...imageConflictQuestions(imageConflicts));
        const failedQuestion = failedImageQuestion(failedImages);
        if (failedQuestion) run.questions.push(failedQuestion);
        const mergeLines = [
          ...run.lines,
          ...(failedImages.length ? [`${failedImages.length} 张图暂未识别成功`] : []),
        ];
        await step('merge', run.questions.length ? 'needs_input' : 'done', mergeLines.join('；') || '没有新增明细');
      }

      let textModifiedDraft = false;
      if (intent.draft) {
        await begin('edit');
        const beforeEdit = run.revision;
        const beforeEditQuestions = run.questions.length;
        if (keepImageLine) {
          const customer = directAnswer !== '保留原明细' && matchedQuestion?.customer;
          const keepText = customer ? `已保留 ${customer}原明细` : '已保留原明细';
          await this.dismissPendingConflict(run, matchedQuestion, keepText);
          run.lines.push(keepText);
        } else if (selectedConfirmation && confirmation && previous) {
          if (directAnswer === confirmation.accept) {
            await this.applyEdit(run, confirmation.operations, previous.text, true);
          }
        } else {
          const draft = await this.readDraft(run);
          if (!directAnswer || !await this.selectCustomer(run, draft, directAnswer)) {
            await this.organize(run, draft);
          }
        }
        textModifiedDraft = run.revision !== beforeEdit;
        const editQuestions = run.questions.length - beforeEditQuestions;
        const needsInput = editQuestions > 0 && beforeEdit === run.revision;
        await step('edit', needsInput ? 'needs_input' : 'done',
          needsInput ? `${editQuestions} 处需要你确认` : run.lines.length ? run.lines.join('；') : '订单本没有变化');
      }

      let questionSource: string | undefined;
      if (intent.draft || input.materialIds.length) {
        await begin('check');
        if (run.customerLinks.length) {
          const recognized = new Set(run.customerLinks.flatMap(link => [link.spoken, link.canonicalName]));
          run.questions = run.questions.filter(question =>
            !(recognized.has(question.customer) && question.options.includes('新建客户')));
        }
        if (run.revision !== input.revision) run.questions.push(...await this.requiredQuestions(run));
        if (imageConflictAnswer && previous) {
          const resolved = keepImageLine || run.revision !== input.revision;
          const remaining = previous.payload.questions.filter(question =>
            question.options.length && (!resolved || question !== matchedQuestion));
          if (remaining.length) {
            questionSource = previous.payload.sourceText ?? previous.text;
            run.questions.push(...remaining);
          }
        }
        if (!answering && previous) {
          const carried = previous.payload.questions.filter(question => !confirmation || !matchesConfirmation(question, confirmation));
          if (carried.length) {
            const original = previous.payload.sourceText ?? previous.text;
            questionSource = run.questions.length && input.text ? `${original}\n${input.text}` : original;
            run.questions.push(...carried);
          }
        }
        run.questions = [...new Map(run.questions.map(question => [JSON.stringify(question), question])).values()];
        const draft = await this.readDraft(run);
        await step('check', run.questions.length ? 'needs_input' : 'done',
          [run.questions.length ? `${run.questions.length} 处待确认` : '', `${draft.pendingPrices} 处待补价`].filter(Boolean).join(' · '));
      }
      const isMultiOrMixed = input.materialIds.length >= 2
        || (input.materialIds.length >= 1 && Boolean(input.text.trim()));
      const builtReceipt = isMultiOrMixed && run.roundCustomers.size > 0
        ? buildRoundReceipt([...run.roundCustomers.values()], input.materialIds.length,
          Boolean(input.text.trim()), intent.draft, textModifiedDraft, run.latestCustomerNames, failedImages.length)
        : null;
      const roundReceipt = builtReceipt?.text ?? '';
      const roundReceiptData = builtReceipt?.summary;
      if (roundReceipt) run.lines.unshift(roundReceipt);
      if (intent.draft) {
        await begin('summary');
        await step('summary', 'done', run.lines.length ? run.lines.join('；') : '订单本没有变化');
      }
      if (intent.query) {
        await begin('query');
        const trip = await this.trips.workspace(key.account);
        const picking = trip.draftConfirmed && trip.currentTrip?.id ?
          (await this.trips.trip(key.account, trip.currentTrip.id)).picking : [];
        await step('query', 'done', picking.length ? `找到 ${picking.length} 种货品` : '这趟还没出单');
        await begin('answer');
        replyText = picking.length ? picking.map(line => `${[line.brand, line.product, line.specification].filter(Boolean).join(' ')} · ${line.quantity} ${line.unit}`).join('\n')
          : '这趟还没出单，确认出单后会生成取货清单。';
        await step('answer', 'done');
      }
      if (intent.preview) {
        if (run.questions.length) await skipPreview('先确认上面的问题');
        else {
          await begin('verify');
          const draft = await this.readDraft(run);
          if (draft.confirmed) run.questions.push({ customer: '', text: '本趟已出单，请去取货或送货。', options: [] });
          else if (draft.questions.length) {
            run.questions.push(...await this.requiredQuestions(run));
            if (!run.questions.length) run.questions.push(...draft.questions.flatMap(q =>
              q.issues.map(text => ({ customer: q.name, text, options: [] }))));
          }
          await step('verify', run.questions.length ? 'needs_input' : 'done', run.questions.length ? '请先补齐必填项' : undefined);
          if (run.questions.length) await skipPreview('补齐后请重新生成预览', true);
          else {
            await begin('preview');
            const result = await this.tool(run, 'preview_trip', {});
            if ('issues' in result) run.questions.push(...issueQuestions(result.issues));
            await step('preview', run.questions.length ? 'needs_input' : 'done', 'pendingPrices' in result ?
              `${result.pendingPrices} 处待补价` : undefined);
            if (run.questions.length) {
              await step('confirm', 'skipped');
              await step('issued', 'skipped');
            } else {
              await step('confirm', 'needs_input', '请核对明细和金额。');
            }
          }
        }
      }
      if (run.questions.length) await this.store.append(key, 'questions', { questions: run.questions, sourceText: questionSource });
      const allImagesOnlySkipped = failedImages.length === 0 && skippedImageIndices.length === materialCount
        && skippedImageIndices.length > 0 && !input.text && input.materialIds.length > 0
        && run.revision === input.revision;
      const onlyKeptExisting = keepImageLine && run.lines.length === 1;
      const failedIndicesText = failedImages.map(item => item.imageIndex).join('、');
      const summary = roundReceipt ? `${roundReceipt}。`
        : allImagesOnlySkipped ? '图片内容本趟都已记过，未重复录入。'
        : onlyKeptExisting ? `${run.lines[0]}。`
        : run.revision !== input.revision && run.lines.length ? '订单本已更新。'
        : failedImages.length > 0 && run.revision === input.revision
          ? (skippedImageIndices.length > 0
            ? `第 ${skippedImageIndices.join('、')} 张图内容本趟已记过，第 ${failedIndicesText} 张图暂未识别成功，请重发失败图片。`
            : `第 ${failedIndicesText} 张图暂未识别成功，请重发失败图片。`)
        : '订单本没有变化。';
      await this.store.finish(key, 'completed', [replyText, summary].filter(Boolean).join('\n'), undefined, roundReceiptData);
    } catch (error) {
      const code = signal.aborted ? 'agent_timeout' : error instanceof HttpError ? error.code : 'agent_failed';
      const message = signal.aborted ? '这轮处理超时，可以重试。' :
        error instanceof HttpError ? error.message : '这一轮没有处理完，可以重试。';
      if (!planned) await this.store.append(key, 'plan', { steps });
      for (const id of [...runningSteps]) await step(id, 'failed', message);
      for (const item of steps) if (!terminal.has(item.id)) await step(item.id, 'skipped');
      await this.store.finish(key, 'failed', message, code);
    }
  }

  private async linkCustomers(client: PoolClient, account: string, draft: TripDraft, start: TripDraft,
    directory?: CustomerDirectory) {
    const before = new Map(start.customers.map(customer => [customer.id, customer]));
    const changed = draft.customers.filter(customer => {
      const original = before.get(customer.id);
      return customer.partyId === undefined && customer.customer.trim()
        && (original?.customer !== customer.customer || original.partyId !== undefined);
    });
    const lines: string[] = [];
    const links: CustomerLink[] = [];
    const merges: CustomerMerge[] = [];
    const decisions: ControlDecision[] = [];
    if (!changed.length) return { lines, links, merges };
    const resolved = directory ?? await readDirectory(client, account);
    for (const customer of changed) {
      const spoken = customer.customer.trim();
      const mention = resolveCustomerMention(resolved, spoken);
      if (mention.status !== 'resolved') {
        lines.push(`${spoken}：待选店`);
        decisions.push({
          ruleId: 'customer.unresolved_mention',
          decision: 'confirm',
          layer: 'customer_link',
          reason: '未能唯一匹配到熟客档案，需人工选店或新建客户',
          target: spoken,
        });
        continue;
      }
      const sibling = draft.customers.find(entry => entry !== customer && entry.partyId === mention.customerId);
      if (sibling && overlappingItems(sibling, customer).length) {
        lines.push(`${spoken} → ${mention.canonicalName}：有相似明细，待核对合并`);
        decisions.push({
          ruleId: 'customer.merge_overlap_blocked',
          decision: 'confirm',
          layer: 'customer_link',
          reason: '命中同一熟客但存在同款或相似明细，暂不静默合并',
          target: `${spoken} → ${mention.canonicalName}`,
        });
        continue;
      }
      if (sibling) {
        sibling.items.push(...customer.items);
        const sourceMaterialIds = mergeSourceMaterialIds(sibling.sourceMaterialIds, customer.sourceMaterialIds);
        if (sourceMaterialIds) sibling.sourceMaterialIds = sourceMaterialIds;
        else delete sibling.sourceMaterialIds;
        if (!sibling.sourceTextExcerpt && customer.sourceTextExcerpt) {
          sibling.sourceTextExcerpt = customer.sourceTextExcerpt;
        }
        const pendingConflicts = mergePendingConflicts(sibling.pendingConflicts, customer.pendingConflicts);
        if (pendingConflicts) sibling.pendingConflicts = pendingConflicts;
        else delete sibling.pendingConflicts;
        draft.customers = draft.customers.filter(entry => entry !== customer);
        merges.push({ fromId: customer.id, toId: sibling.id });
        lines.push(`${spoken} → ${mention.canonicalName}（并入同一家）`);
      } else {
        customer.customer = mention.canonicalName;
        customer.partyId = mention.customerId;
        lines.push(mention.matchedBy === 'alias'
          ? `${spoken} → ${mention.canonicalName}（记住的叫法）`
          : `${mention.canonicalName}：认出熟客`);
      }
      links.push({ draftCustomerId: sibling?.id ?? customer.id, spoken, customerId: mention.customerId,
        canonicalName: mention.canonicalName, matchedBy: mention.matchedBy, merged: Boolean(sibling) });
    }
    return { lines, links, merges, ...(decisions.length ? { decisions: clipDecisions(decisions) } : {}) };
  }

  private async dismissPendingConflict(run: Run, question: Question | undefined, line: string) {
    if (!question) return;
    const { account, draftId } = run.key;
    const matched = /^「([^·]+) · ([^」]+)」/.exec(question.text);
    const targetCustomer = normalized(question.customer || matched?.[1] || '');
    const targetProduct = normalized(matched?.[2] || '');
    const revision = await writeAccount(this.pool, account, randomUUID(),
      { action: 'agent-keep-conflict', turnId: run.key.id, revision: run.revision }, async (client, workspace) => {
        run.signal.throwIfAborted();
        checkDraft(workspace, draftId, run.revision, true);
        const draft = workspaceDraft(workspace);
        let removed = false;
        for (const customer of draft.customers) {
          const conflicts = customer.pendingConflicts;
          if (!conflicts?.length) continue;
          const customerName = normalized(customer.customer || '未填写客户');
          if (targetCustomer && customerName !== targetCustomer) continue;
          const index = conflicts.findIndex(conflict => {
            if (!targetProduct) return true;
            const label = normalized([conflict.brand, conflict.product, conflict.specification].filter(Boolean).join(' '));
            return label === targetProduct || normalized(conflict.product) === targetProduct;
          });
          if (index < 0) continue;
          conflicts.splice(index, 1);
          if (!conflicts.length) delete customer.pendingConflicts;
          removed = true;
          break;
        }
        if (!removed) return undefined;
        const nextRevision = run.revision + 1;
        await client.query('UPDATE dispatch.workspaces SET draft_revision = $2, draft_customers = $3 WHERE account_id = $1',
          [account, nextRevision, JSON.stringify(draft.customers)]);
        await this.saveDraftChange(client, run, nextRevision, [line], []);
        return nextRevision;
      });
    if (revision !== undefined) run.revision = revision;
  }

  private async saveDraftChange(client: PoolClient, run: Run, revision: number, lines: string[], links: CustomerLink[], digest?: string) {
    await saveChange(client, run.key, revision, lines, run.signal, digest);
    if (links.length) await event(client, run.key, 'customer_links', { links });
    run.signal.throwIfAborted();
  }

  private async selectCustomer(run: Run, draft: Awaited<ReturnType<AgentRuntime['readDraft']>>, answer: string) {
    const matches = draft.customers.filter(customer => customer.customerChoice === 'unresolved' &&
      run.previous?.payload.questions.some(question => question.customer === customer.customer && question.options.includes(answer)) &&
      (answer === '新建客户' || customer.customerOptions.some(option => answer === customerOption(option.partyNumber, option.name))));
    if (matches.length !== 1) return false;
    await this.applyEdit(run, [{ action: 'set_customer', customerNumber: matches[0].customerNumber }], answer);
    return true;
  }

  private async organize(run: Run, draft: Awaited<ReturnType<AgentRuntime['readDraft']>>) {
    const { key, input } = run;
    const customers = draft.customers.filter(customer => customer.customer || customer.items.length);
    const text = input.text.normalize('NFKC');
    const numbers = spokenNumbers(text).map(({ start, end, value }) => ({ original: text.slice(start, end), value, after: text.slice(end, end + 4) }));
    const reply = await this.complete(run, agentPrompt, { text: input.text, numbers, customers, pendingPrices: draft.pendingPrices,
      ...(run.justImportedFromImages.length ? { justImportedFromImages: run.justImportedFromImages } : {}),
      previous: run.previous ? { text: run.previous.payload.sourceText ?? run.previous.text, questions: run.previous.payload.questions } : null }, draftTools);
    const mergedOperations: unknown[] = [];
    const editQuestions: Question[] = [];
    const askUserCalls: Question[][] = [];
    let hasEditDraft = false;
    for (const call of reply.tool_calls ?? []) {
      const name = call?.function?.name;
      if (!draftTools.some(tool => tool === name) || typeof call.id !== 'string') invalidTool();
      let args: unknown;
      try { args = JSON.parse(call.function.arguments); } catch { invalidTool(); }
      if (!isObject(args)) invalidTool();
      if (name === 'edit_draft') {
        if (!Array.isArray(args.operations) || !args.operations.length) invalidTool();
        hasEditDraft = true;
        mergedOperations.push(...args.operations);
        if (Array.isArray(args.questions) && args.questions.length) editQuestions.push(...readQuestions(args));
      } else {
        askUserCalls.push(readQuestions(args));
      }
    }
    if (hasEditDraft) {
      await this.applyEdit(run, mergedOperations);
      if (editQuestions.length) run.questions.push(...editQuestions);
    }
    for (const questions of askUserCalls) {
      this.reserveTool(run);
      run.questions.push(...questions);
      await this.store.append(key, 'tool', { name: 'ask_user', promptVersion: agentPromptVersion,
        arguments: { questions: summarizeQuestions(questions) },
        result: { outcome: 'questions', questionCount: questions.length } });
    }
    if (!reply.tool_calls?.length) {
      run.questions.push({ customer: '', text: '请说清楚客户、货品和要录入或修改的内容。', options: [] });
    }
  }

  private async identify(run: Run, context: Awaited<ReturnType<AgentStore['context']>>) {
    const started = Date.now();
    const traces: AgentModelTrace[] = [];
    let intents: Intent | undefined;
    const customers = context.draft.customers.flatMap(customer => {
      const items = customer.items.filter(item => !isPlaceholder(item));
      return customer.customer || items.length ? [{ customer: customer.customer, items }] : [];
    });
    const inputSummary = {
      customerCount: customers.length,
      itemCount: customers.reduce((sum, customer) => sum + customer.items.length, 0),
      questionCount: context.previous?.payload.questions.length ?? 0,
      hasLastSummary: Boolean(context.lastSummary),
    };
    try {
      if (!this.intentModel) throw new HttpError(503, 'agent_model_unavailable', '助手暂未开启，可以手动填写。');
      intents = await withDeadline(this.intentModel(run.input.text, {
        customers, questions: context.previous?.payload.questions ?? [], lastSummary: context.lastSummary,
      }, run.signal, value => { traces.push(value); }), run.signal);
      intents = { ...intents, answering: Boolean(intents.draft && intents.answering && context.previous?.payload.questions.length) };
      return intents;
    } finally {
      if (!traces.length) {
        await this.recordModel(run, started, undefined, { phase: 'intent', intents, inputSummary });
      } else {
        for (const [index, trace] of traces.entries()) {
          const last = index === traces.length - 1;
          await this.recordModel(run, started, trace, { phase: 'intent', ...(last ? { intents } : {}), inputSummary });
        }
      }
    }
  }

  private async complete(run: Run, prompt: string, input: object, allowed: readonly string[]) {
    const started = Date.now();
    const traces: AgentModelTrace[] = [];
    let reply: AgentReply | undefined;
    const fields = input as Record<string, unknown>;
    const summaryCustomers = Array.isArray(fields.customers) ? fields.customers : undefined;
    const inputSummary = summaryCustomers ? {
      customerCount: summaryCustomers.length,
      itemCount: summaryCustomers.reduce((sum: number, customer) => sum + (isObject(customer) && Array.isArray(customer.items) ? customer.items.length : 0), 0),
      pendingPrices: typeof fields.pendingPrices === 'number' ? fields.pendingPrices : 0,
      spokenNumbers: Array.isArray(fields.numbers) ? fields.numbers : [],
      hasPreviousQuestions: isObject(fields.previous) && Array.isArray(fields.previous.questions) && fields.previous.questions.length > 0,
      ...(Array.isArray(fields.justImportedFromImages) && fields.justImportedFromImages.length
        ? { justImportedImageCount: fields.justImportedFromImages.length } : {}),
    } : undefined;
    try {
      if (!this.model) throw new HttpError(503, 'agent_model_unavailable', '助手暂未开启，可以手动填写。');
      const messages: AgentMessage[] = [{ role: 'system', content: prompt },
        { role: 'user', content: JSON.stringify(input) }];
      reply = await withDeadline(this.model(messages, run.signal, value => { traces.push(value); }, allowed), run.signal);
      return reply;
    } finally {
      // 测试桩和部分模型实现不会回填 trace，这里用回复里的原始工具调用补齐内部记录。
      const phase = allowed.length ? 'edit' : 'other';
      if (!traces.length) {
        const toolCalls = reply?.tool_calls?.length ? summarizeToolCalls(reply.tool_calls) : undefined;
        await this.recordModel(run, started, undefined, { phase,
          ...(inputSummary ? { inputSummary } : {}), ...(toolCalls ? { toolCalls } : {}) });
      } else {
        for (const [index, trace] of traces.entries()) {
          const last = index === traces.length - 1;
          const toolCalls = trace.toolCalls?.length ? trace.toolCalls
            : last && reply?.tool_calls?.length ? summarizeToolCalls(reply.tool_calls) : undefined;
          await this.recordModel(run, started, trace, { phase,
            ...(inputSummary ? { inputSummary } : {}), ...(toolCalls ? { toolCalls } : {}) });
        }
      }
    }
  }

  private recordModel(run: Run, started: number, trace: AgentModelTrace | undefined, fields: object) {
    return this.store.append(run.key, 'model', { ...(trace ?? {
      model: 'fixture', promptVersion: agentPromptVersion, elapsedMs: Date.now() - started,
      outcome: run.signal.aborted ? 'timeout' : 'no_provider_trace',
    }), ...fields });
  }

  private reserveTool(run: Run) {
    run.signal.throwIfAborted();
    // 每张图至少需要一次 import_image；图片回合按图片数放宽上限，留 6 次给改草稿和预览，
    // 纯文字回合仍严格维持 8 次。
    const toolLimit = Math.max(8, run.input.materialIds.length + 6);
    if (++run.used > toolLimit) throw new HttpError(409, 'agent_tool_limit', '这一轮要处理的内容较多，可以分开再发。');
  }

  private async applyEdit(run: Run, operations: unknown, source = run.input.text, confirmed = false) {
    const result = await this.tool(run, 'edit_draft', { operations, source, confirmed });
    if ('confirmation' in result && result.confirmation && result.question) {
      await this.store.append(run.key, 'edit_confirmation', result.confirmation);
      run.questions.push(result.question);
    } else if ('issues' in result) run.questions.push(...issueQuestions(result.issues));
    else {
      if ('touched' in result && Array.isArray(result.touched) && result.touched.length
        || ('merges' in result && Array.isArray(result.merges) && result.merges.length)) {
        recordRoundTouches(run,
          'touched' in result && Array.isArray(result.touched) ? result.touched as CustomerTouch[] : [],
          { fromText: true },
          'merges' in result && Array.isArray(result.merges) ? result.merges as CustomerMerge[] : undefined);
      }
      if ('questions' in result && result.questions) run.questions.push(...result.questions);
      if ('lines' in result && result.lines) run.lines.push(...result.lines);
    }
  }

  private requiredQuestions(run: Run): Promise<Question[]> {
    const { account, draftId } = run.key;
    return readAccount(this.pool, account, async client => {
      const workspace = await readWorkspace(client, account);
      checkDraft(workspace, draftId, run.revision);
      const draft = workspaceDraft(workspace);
      return textOrderQuestions(draft).map(({ id, name, issues }) => {
        const customer = draft.customers.find(entry => entry.id === id);
        const choosing = Boolean(customer?.customer.trim() && customer.partyId === undefined);
        const text = issues.map(issue => choosing && issue === '请选择已有客户或明确新建'
          ? '是哪家熟客？请在下方选店，或新建客户。' : issue).join('；');
        return { customer: name, text, options: [] };
      });
    });
  }

  private readDraft(run: Run) {
    const { account, draftId } = run.key;
    return readAccount(this.pool, account, async client => {
      const current = await readWorkspace(client, account);
      if (current.id !== draftId || current.revision !== run.revision) checkDraft(current, draftId, run.revision);
      const parties = await readParties(client, account);
      const draft = workspaceDraft(current);
      run.readRevision = draft.revision;
      const numbered = new Map(targetRows(draft).map(({ item }, index) => [item.id, index + 1]));
      const questions = textOrderQuestions(draft);
      if (!questions.length) {
        try { previewTrip(draft, true); resolveCustomerChoices(draft, parties); }
        catch (error) { questions.push({ id: '', name: '', issues: [(error as Error).message] }); }
      }
      return { revision: draft.revision, confirmed: current.currentTripId === draftId, questions,
        pendingPrices: targetRows(draft).filter(({ item }) => !isPlaceholder(item) && !nullablePrice(item.price)).length,
        customers: draft.customers.map((customer, index) => ({
          customerNumber: index + 1, customer: customer.customer,
          customerChoice: !customer.customer.trim() ? 'blank' : customer.partyId === null ? 'new'
            : customer.partyId === undefined ? 'unresolved' : 'linked',
          customerOptions: customer.partyId === undefined
            ? parties.flatMap((party, i) => normalized(party.name) === normalized(customer.customer)
              ? [{ partyNumber: i + 1, name: party.name }] : [])
            : [],
          items: customer.items.filter(item => !isPlaceholder(item))
            .map(({ id, ...fields }) => ({ ...fields, target: numbered.get(id) })),
        })) };
    });
  }

  private traceTool(run: Run, name: 'preview_trip' | 'edit_draft' | 'import_image',
    args: Record<string, unknown>, result: Record<string, unknown>) {
    return this.store.append(run.key, 'tool', {
      name, promptVersion: agentPromptVersion,
      arguments: name === 'preview_trip' ? { draftId: run.key.draftId, revision: run.revision }
        : name === 'edit_draft' ? { confirmed: Boolean(args.confirmed), operations: summarizeOperations(args.operations) }
        : { materialId: args.materialId },
      result,
    });
  }

  private async tool(run: Run, name: 'preview_trip' | 'edit_draft' | 'import_image',
    args: Record<string, unknown>, recognized?: RecognizedImage) {
    const { key, input, signal } = run;
    const { account, draftId } = key;
    this.reserveTool(run);
    await run.checkSession();
    try {
      if (name === 'preview_trip') {
        if (run.readRevision !== run.revision) {
          const result = { issues: ['请先核对当前版本的本趟订单和必填项。'] };
          await this.traceTool(run, name, args, { outcome: 'issues', issues: result.issues });
          return result;
        }
        const requestId = randomUUID();
        try {
          const preview = await this.trips.preview(account, { draftId, revision: run.revision, requestId }, signal);
          await this.store.append(key, 'preview', { preview });
          const pendingPrices = preview.customers.flatMap(customer => customer.items).filter(item => item.price === null).length;
          const result = { ready: true, pendingPrices };
          await this.traceTool(run, name, args, {
            outcome: 'preview', previewId: preview.previewId, totalCents: preview.totalCents, pendingPrices,
          });
          return result;
        } catch (error) {
          if (error instanceof HttpError && error.code === 'invalid_draft') {
            const result = { issues: [error.message] };
            await this.traceTool(run, name, args, { outcome: 'issues', issues: result.issues });
            return result;
          }
          throw error;
        }
      }
      if (name === 'edit_draft') {
        if (typeof args.source !== 'string' || !args.source) invalidTool();
        const requestId = randomUUID();
        let savedDraft: TripDraft | undefined;
        const result = await writeAccount(this.pool, account, requestId,
          { action: 'agent-edit', turnId: key.id, revision: run.revision }, async (client, workspace) => {
            signal.throwIfAborted();
            checkDraft(workspace, draftId, run.revision, true);
            const before = workspaceDraft(workspace);
            const directory = await readDirectory(client, account);
            const catalog = await loadCatalog(client, account);
            const imageCustomers = run.justImportedFromImages.length
              ? new Set([
                ...run.justImportedFromImages.map(entry => entry.customer.trim()).filter(Boolean),
                ...run.customerLinks.flatMap(link => [link.spoken.trim(), link.canonicalName.trim()]).filter(Boolean),
              ].map(normalizeMemoryText).filter(Boolean))
              : undefined;
            let imageCustomersByIndex: Map<number, Set<string>> | undefined;
            if (run.justImportedFromImages.length) {
              imageCustomersByIndex = new Map<number, Set<string>>();
              for (let i = 1; i <= input.materialIds.length; i++) {
                imageCustomersByIndex.set(i, new Set<string>());
              }
              const addIndexCustomer = (index: number, raw: string) => {
                const key = normalizeMemoryText(raw);
                if (!key) return;
                let bucket = imageCustomersByIndex!.get(index);
                if (!bucket) {
                  bucket = new Set<string>();
                  imageCustomersByIndex!.set(index, bucket);
                }
                bucket.add(key);
              };
              for (const entry of run.justImportedFromImages) {
                addIndexCustomer(entry.imageIndex, entry.customer);
              }
              for (const entry of run.roundCustomers.values()) {
                for (const index of entry.imageIndexes) {
                  addIndexCustomer(index, entry.customer);
                  const latest = run.latestCustomerNames.get(entry.customerId);
                  if (latest) addIndexCustomer(index, latest);
                }
              }
              for (const link of run.customerLinks) {
                const entry = run.roundCustomers.get(link.draftCustomerId);
                if (!entry) continue;
                for (const index of entry.imageIndexes) {
                  addIndexCustomer(index, link.spoken);
                  addIndexCustomer(index, link.canonicalName);
                }
              }
            }
            const prepared = prepareEdits(before, args, [...directory.customers], String(args.source), run.previous,
              args.confirmed === true, directory, Boolean(catalog.length), imageCustomers, imageCustomersByIndex);
            if (!('draft' in prepared) || !prepared.draft) return prepared;
            const linked = await this.linkCustomers(client, account, prepared.draft, before, directory);
            const priced = await applyCatalogToDraft(client, account, prepared.draft, before, catalog, String(args.source));
            const priorByCustomer = new Map(before.customers.map(customer => [customer.id, customer]));
            for (const customer of prepared.draft.customers) {
              const prior = priorByCustomer.get(customer.id);
              if (!prior?.pendingConflicts?.length) continue;
              const kept = reconcilePendingConflicts(customer, prior);
              if (kept) customer.pendingConflicts = kept;
              else delete customer.pendingConflicts;
            }
            const decisions = clipDecisions([
              ...(prepared.decisions ?? []),
              ...(linked.decisions ?? []),
              ...(priced.decisions ?? []),
            ]);
            if (JSON.stringify(prepared.draft.customers) === JSON.stringify(before.customers)) {
              return { issues: [{ code: 'edit_needs_review', message: '没有可写入的新内容，请核对货品或明确单价。' }],
                ...(decisions.length ? { decisions } : {}) };
            }
            const { draft } = readSaveDraft(draftId, { ...prepared.draft, revision: run.revision, requestId });
            const revision = run.revision + 1;
            const lines = [...prepared.lines!, ...linked.lines, ...priced.lines];
            const touched = diffAddedByCustomer(before, draft);
            await client.query('UPDATE dispatch.workspaces SET draft_revision = $2, draft_customers = $3 WHERE account_id = $1',
              [account, revision, JSON.stringify(draft.customers)]);
            await this.saveDraftChange(client, run, revision, lines, linked.links);
            savedDraft = draft;
            return { added: prepared.added, lines, revision, links: linked.links, touched, merges: linked.merges,
              ...(prepared.questions?.length ? { questions: prepared.questions, conflicts: prepared.conflicts } : {}),
              ...(priced.changes.length ? { catalog: priced.changes } : {}),
              ...(decisions.length ? { decisions } : {}) };
          });
        if ('revision' in result && result.revision !== undefined) run.revision = result.revision;
        if (savedDraft) recordLatestNames(run, savedDraft);
        if ('links' in result && result.links) run.customerLinks.push(...result.links);
        await this.traceTool(run, name, args, summarizeEditResult(result as Record<string, unknown>));
        return result;
      }
      const materialId = args.materialId;
      if (typeof materialId !== 'string' || !input.materialIds.includes(materialId)) invalidTool();
      const before = await readAccount(this.pool, account, async client => workspaceDraft(await readWorkspace(client, account)));
      const lineCount = (draft: typeof before) => targetRows(draft).filter(({ item }) => !isPlaceholder(item)).length;
      const rawExtraction = recognized ? summarizeRawImageExtraction(recognized.output) : undefined;
      const rawExtractionField = rawExtraction ? { rawExtraction } : {};
      try {
        const image = readImageOrder({ draftId, revision: run.revision, materialId, requestId: randomUUID() });
        let linked: Awaited<ReturnType<AgentRuntime['linkCustomers']>> = { lines: [], links: [], merges: [] };
        let priced: Awaited<ReturnType<typeof applyCatalogToDraft>> | undefined;
        let touched: CustomerTouch[] = [];
        const fallbackTraces: ModelTrace[] = [];
        let result: Awaited<ReturnType<TextOrders['importImage']>>;
        let importFailed = false;
        try {
          result = await withDeadline(this.orders.importImage(account, image, run.checkSession, {
            signal, trace: value => fallbackTraces.push(value), recognized,
            prepare: async (client, draft, previous) => {
              linked = await this.linkCustomers(client, account, draft, previous);
              priced = await applyCatalogToDraft(client, account, draft, previous);
              touched = diffAddedByCustomer(previous, draft);
              return draft;
            },
            saved: (client, draft, digest, meta) => {
              const added = lineCount(draft) - lineCount(before);
              const hint = skippedDuplicateHint(meta?.skippedDuplicates ?? []);
              const lead = added > 0 ? `图片新增 ${added} 行`
                : meta?.conflicts.length ? `待确认 ${meta.conflicts.length} 处图片冲突` : '图片整理完成';
              return this.saveDraftChange(client, run, draft.revision,
                [lead, ...(hint ? [hint] : []),
                  ...linked.lines, ...(priced?.lines ?? [])], linked.links, digest);
            },
          }), signal);
        } catch (error) {
          importFailed = true;
          throw error;
        } finally {
          for (const trace of fallbackTraces) {
            try {
              await this.store.append(key, 'model', { ...trace, materialId });
            } catch (traceError) {
              if (!importFailed) throw traceError;
            }
          }
        }
        const decisions = clipDecisions([
          ...imageSkippedDecisions(result.skippedDuplicates),
          ...imageConflictDecisions(result.conflicts),
          ...(linked.decisions ?? []),
          ...(priced?.decisions ?? []),
        ]);
        if ('draft' in result) {
          run.revision = result.draft.revision;
          recordLatestNames(run, result.draft);
          run.customerLinks.push(...linked.links);
          const added = lineCount(result.draft) - lineCount(before);
          const skippedHint = skippedDuplicateHint(result.skippedDuplicates ?? []);
          await this.traceTool(run, name, args, { outcome: 'applied', added, revision: run.revision,
            skippedDuplicates: result.skippedDuplicates?.length ?? 0, conflicts: result.conflicts?.length ?? 0,
            ...(priced?.changes.length ? { catalog: priced.changes } : {}),
            ...(decisions.length ? { decisions } : {}),
            ...rawExtractionField });
          return { added, touched, merges: linked.merges, ...(skippedHint ? { skippedHint } : {}),
            ...(result.conflicts?.length ? { conflicts: result.conflicts } : {}) };
        }
        const skippedHint = skippedDuplicateHint(result.skippedDuplicates ?? []);
        if (result.allSkipped) {
          await this.traceTool(run, name, args, { outcome: 'skipped',
            skippedDuplicates: result.skippedDuplicates?.length ?? 0,
            ...(decisions.length ? { decisions } : {}),
            ...rawExtractionField });
          return { added: 0, allSkipped: true, skippedHint: '图片内容本趟都已记过，未重复录入' };
        }
        if (result.conflicts?.length) {
          await this.traceTool(run, name, args, { outcome: 'issues', issues: result.issues,
            conflicts: result.conflicts.length, ...(decisions.length ? { decisions } : {}),
            ...rawExtractionField });
          return { added: 0, conflicts: result.conflicts,
            ...(skippedHint ? { skippedHint } : {}) };
        }
        await this.traceTool(run, name, args, { outcome: 'issues', issues: result.issues,
          ...(decisions.length ? { decisions } : {}),
          ...rawExtractionField });
        return { issues: result.issues };
      } catch (error) {
        if (error instanceof HttpError && ['duplicate_order_image', 'unsupported_order_image'].includes(error.code)) {
            const result = { issues: [{ code: error.code, message: error.message }] };
            await this.traceTool(run, name, args, { outcome: 'issues', issues: result.issues });
            return result;
        }
        throw error;
      }
    } catch (error) {
      try {
        await this.traceTool(run, name, args, {
          outcome: 'error', errorCode: error instanceof HttpError ? error.code : 'tool_failed',
        });
      } catch {
        // 诊断记录失败不能覆盖真正的业务异常。
      }
      throw error;
    }
  }
}
