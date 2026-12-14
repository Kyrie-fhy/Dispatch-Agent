import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { CustomerLink, Question, StepState } from '../../miniprogram/core/agent';
import { isObject } from '../../miniprogram/core/orders';
import type { TripDraft } from '../../miniprogram/core/trips';
import { readAccount, readWorkspace, workspaceDraft } from '../account-workspace';
import { applyCatalogToDraft } from '../catalog';
import { HttpError } from '../http-error';
import type { ModelTrace } from '../text-model';
import { isPlaceholder, readImageOrder, targetRows, TextOrders,
  type ProductConflict, type SkippedDuplicate } from '../text-orders';
import { clipDecisions, type ControlDecision } from './decisions';
import { invalidTool } from './edit';
import type { TurnKey } from './store';

export type RecognizedImage = Awaited<ReturnType<TextOrders['recognizeImage']>>;
export type FailedImage = { imageIndex: number; materialId: string; error: HttpError; phase: 'recognize' | 'import' };
export type ImportedImageSummary = { imageIndex: number; customer: string; added: number; unnamed: boolean };
export type CustomerTouch = { customerId: string; customer: string; added: number; unnamed: boolean };
export type CustomerMerge = { fromId: string; toId: string };

export type ImportImageToolResult =
  | { added: number; touched?: CustomerTouch[]; merges?: CustomerMerge[]; allSkipped?: boolean;
      skippedHint?: string; conflicts?: ProductConflict[] }
  | { issues: unknown[] };

export type ImagePipelineContext = {
  key: TurnKey;
  materialIds: readonly string[];
  intentDraft: boolean;
  getRevision: () => number;
  signal: AbortSignal;
  orders: Pick<TextOrders, 'recognizeImage'>;
  begin: (id: string) => Promise<void>;
  step: (id: string, state: StepState, result?: string) => Promise<void>;
  appendModelTrace: (trace: ModelTrace, materialId: string) => Promise<unknown>;
  traceToolError: (materialId: string, errorCode: string) => Promise<unknown>;
  importImage: (materialId: string, recognized: RecognizedImage) => Promise<ImportImageToolResult>;
  lines: string[];
  questions: Question[];
  justImportedFromImages: ImportedImageSummary[];
  recordRoundTouches: (touches: readonly CustomerTouch[],
    source: { imageIndex?: number; fromText?: boolean }, merges?: readonly CustomerMerge[]) => void;
};

export type ImagePipelineResult = {
  failedImages: FailedImage[];
  skippedImageIndices: number[];
};

export type ImportImageToolContext = {
  pool: Pool;
  orders: Pick<TextOrders, 'importImage'>;
  key: TurnKey;
  materialIds: readonly string[];
  materialId: unknown;
  recognized?: RecognizedImage;
  signal: AbortSignal;
  checkSession: () => Promise<unknown>;
  getRevision: () => number;
  setRevision: (revision: number) => void;
  recordLatestNames: (draft: TripDraft) => void;
  pushCustomerLinks: (links: readonly CustomerLink[]) => void;
  linkCustomers: (client: PoolClient, account: string, draft: TripDraft, previous: TripDraft) =>
    Promise<{ lines: string[]; links: CustomerLink[]; merges: CustomerMerge[]; decisions?: ControlDecision[] }>;
  saveDraftChange: (client: PoolClient, revision: number, lines: string[], links: CustomerLink[], digest?: string) => Promise<void>;
  appendModelTrace: (trace: ModelTrace, materialId: string) => Promise<unknown>;
  traceTool: (result: Record<string, unknown>) => Promise<unknown>;
  readBeforeDraft?: () => Promise<TripDraft>;
  applyCatalog?: typeof applyCatalogToDraft;
};

const isolatablePhase1Codes = new Set(['image_model_failed', 'invalid_image_result', 'image_model_unavailable']);
const isolatablePhase2Codes = new Set(['invalid_image_result', 'image_model_failed']);
const imageConcurrency = 3;

// 图片越多，识别越久；2 张以内保持 60 秒，之后每多一张加 10 秒，最多 120 秒。
export function turnTimeoutMs(imageCount: number) {
  return Math.min(120_000, 60_000 + Math.max(0, imageCount - 2) * 10_000);
}

export function withDeadline<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const timeout = () => reject(signal.reason);
    signal.addEventListener('abort', timeout, { once: true });
    if (signal.aborted) timeout();
    void promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', timeout));
  });
}

export function diffAddedByCustomer(before: TripDraft, after: TripDraft): CustomerTouch[] {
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

export function issueQuestions(issues: unknown[] = []): Question[] {
  return issues.flatMap(issue => typeof issue === 'string' ? [{ customer: '', text: issue, options: [] }]
    : isObject(issue) && typeof issue.message === 'string' ? [{ customer: '', text: issue.message, options: [] }] : []);
}

function failedImageQuestion(failed: readonly FailedImage[]): Question | undefined {
  if (!failed.length) return undefined;
  const indexes = [...new Set(failed.map(entry => entry.imageIndex))].sort((a, b) => a - b);
  return {
    customer: '',
    text: `第 ${indexes.join('、')} 张图暂未识别成功，已保留在底部缩略图，可点选后重发。`,
    options: [],
  };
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
export type RawImageExtractionSummary = {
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

export async function runImagePipeline(ctx: ImagePipelineContext): Promise<ImagePipelineResult> {
  const { key, materialIds, intentDraft, signal, begin, step } = ctx;
  const materialCount = materialIds.length;
  const outcomes: ({ id: string; imageIndex: number; recognized: RecognizedImage } | undefined)[] = new Array(materialCount);
  const imageQuestions: Question[][] = materialIds.map(() => []);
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
      const id = materialIds[index];
      const stepId = `image-${index}`;
      const traces: ModelTrace[] = [];
      try {
        await begin(stepId);
        const image = readImageOrder({ draftId: key.draftId, revision: ctx.getRevision(), materialId: id, requestId: randomUUID() });
        const recognized = await withDeadline(ctx.orders.recognizeImage(key.account, image,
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
            await ctx.traceToolError(id, error.code);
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
          for (const trace of traces) await ctx.appendModelTrace(trace, id);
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
  if (materialCount >= 2 && failedImages.length === materialCount && !intentDraft) {
    throw failedImages[0].error;
  }
  for (const questions of imageQuestions) ctx.questions.push(...questions);
  const images = outcomes.filter((image): image is { id: string; imageIndex: number; recognized: RecognizedImage } => image !== undefined);
  const skippedImageIndices: number[] = [];
  if (materialIds.length) {
    await begin('merge');
    const imageConflicts: ProductConflict[] = [];
    for (const image of images) {
      let result: ImportImageToolResult;
      try {
        result = await ctx.importImage(image.id, image.recognized);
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
          for (const touch of result.touched) {
            ctx.justImportedFromImages.push({
              imageIndex: image.imageIndex,
              customer: touch.customer,
              added: touch.added,
              unnamed: touch.unnamed,
            });
          }
          ctx.recordRoundTouches(result.touched, { imageIndex: image.imageIndex }, result.merges);
        }
        if (result.added > 0) {
          ctx.lines.push(`图片新增 ${result.added} 行`);
          if (result.skippedHint) {
            ctx.lines.push(result.skippedHint);
          }
        } else if (result.allSkipped) {
          skippedImageIndices.push(image.imageIndex);
        } else if (result.skippedHint) {
          ctx.lines.push(result.skippedHint);
        }
        if (result.conflicts) {
          imageConflicts.push(...result.conflicts);
        }
      } else if ('issues' in result) ctx.questions.push(...issueQuestions(result.issues));
    }
    failedImages.sort((a, b) => a.imageIndex - b.imageIndex);
    if (materialCount >= 2 && failedImages.length === materialCount && !intentDraft) {
      throw failedImages[0].error;
    }
    if (skippedImageIndices.length > 0) {
      skippedImageIndices.sort((a, b) => a - b);
      if (failedImages.length === 0 && !ctx.lines.length && skippedImageIndices.length === materialCount) {
        ctx.lines.push('图片内容本趟都已记过，未重复录入');
      } else {
        ctx.lines.push(`第 ${skippedImageIndices.join('、')} 张图内容本趟已记过，未重复录入`);
      }
    }
    ctx.questions.push(...imageConflictQuestions(imageConflicts));
    const failedQuestion = failedImageQuestion(failedImages);
    if (failedQuestion) ctx.questions.push(failedQuestion);
    const mergeLines = [
      ...ctx.lines,
      ...(failedImages.length ? [`${failedImages.length} 张图暂未识别成功`] : []),
    ];
    await step('merge', ctx.questions.length ? 'needs_input' : 'done', mergeLines.join('；') || '没有新增明细');
  }
  return { failedImages, skippedImageIndices };
}

export async function executeImportImageTool(ctx: ImportImageToolContext): Promise<ImportImageToolResult> {
  const { key, materialIds, materialId, recognized, signal } = ctx;
  const { account, draftId } = key;
  if (typeof materialId !== 'string' || !materialIds.includes(materialId)) invalidTool();
  const before = ctx.readBeforeDraft
    ? await ctx.readBeforeDraft()
    : await readAccount(ctx.pool, account, async client => workspaceDraft(await readWorkspace(client, account)));
  const lineCount = (draft: TripDraft) => targetRows(draft).filter(({ item }) => !isPlaceholder(item)).length;
  const rawExtraction = recognized ? summarizeRawImageExtraction(recognized.output) : undefined;
  const rawExtractionField = rawExtraction ? { rawExtraction } : {};
  const applyCatalog = ctx.applyCatalog ?? applyCatalogToDraft;
  try {
    const image = readImageOrder({ draftId, revision: ctx.getRevision(), materialId, requestId: randomUUID() });
    let linked: Awaited<ReturnType<ImportImageToolContext['linkCustomers']>> = { lines: [], links: [], merges: [] };
    let priced: Awaited<ReturnType<typeof applyCatalogToDraft>> | undefined;
    let touched: CustomerTouch[] = [];
    const fallbackTraces: ModelTrace[] = [];
    let result: Awaited<ReturnType<TextOrders['importImage']>>;
    let importFailed = false;
    try {
      result = await withDeadline(ctx.orders.importImage(account, image, ctx.checkSession, {
        signal, trace: value => fallbackTraces.push(value), recognized,
        prepare: async (client, draft, previous) => {
          linked = await ctx.linkCustomers(client, account, draft, previous);
          priced = await applyCatalog(client, account, draft, previous);
          touched = diffAddedByCustomer(previous, draft);
          return draft;
        },
        saved: (client, draft, digest, meta) => {
          const added = lineCount(draft) - lineCount(before);
          const hint = skippedDuplicateHint(meta?.skippedDuplicates ?? []);
          const lead = added > 0 ? `图片新增 ${added} 行`
            : meta?.conflicts.length ? `待确认 ${meta.conflicts.length} 处图片冲突` : '图片整理完成';
          return ctx.saveDraftChange(client, draft.revision,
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
          await ctx.appendModelTrace(trace, materialId);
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
      ctx.setRevision(result.draft.revision);
      ctx.recordLatestNames(result.draft);
      ctx.pushCustomerLinks(linked.links);
      const added = lineCount(result.draft) - lineCount(before);
      const skippedHint = skippedDuplicateHint(result.skippedDuplicates ?? []);
      await ctx.traceTool({ outcome: 'applied', added, revision: ctx.getRevision(),
        skippedDuplicates: result.skippedDuplicates?.length ?? 0, conflicts: result.conflicts?.length ?? 0,
        ...(priced?.changes.length ? { catalog: priced.changes } : {}),
        ...(decisions.length ? { decisions } : {}),
        ...rawExtractionField });
      return { added, touched, merges: linked.merges, ...(skippedHint ? { skippedHint } : {}),
        ...(result.conflicts?.length ? { conflicts: result.conflicts } : {}) };
    }
    const skippedHint = skippedDuplicateHint(result.skippedDuplicates ?? []);
    if (result.allSkipped) {
      await ctx.traceTool({ outcome: 'skipped',
        skippedDuplicates: result.skippedDuplicates?.length ?? 0,
        ...(decisions.length ? { decisions } : {}),
        ...rawExtractionField });
      return { added: 0, allSkipped: true, skippedHint: '图片内容本趟都已记过，未重复录入' };
    }
    if (result.conflicts?.length) {
      await ctx.traceTool({ outcome: 'issues', issues: result.issues,
        conflicts: result.conflicts.length, ...(decisions.length ? { decisions } : {}),
        ...rawExtractionField });
      return { added: 0, conflicts: result.conflicts,
        ...(skippedHint ? { skippedHint } : {}) };
    }
    await ctx.traceTool({ outcome: 'issues', issues: result.issues,
      ...(decisions.length ? { decisions } : {}),
      ...rawExtractionField });
    return { issues: result.issues };
  } catch (error) {
    if (error instanceof HttpError && ['duplicate_order_image', 'unsupported_order_image'].includes(error.code)) {
      const result = { issues: [{ code: error.code, message: error.message }] };
      await ctx.traceTool({ outcome: 'issues', issues: result.issues });
      return result;
    }
    throw error;
  }
}
