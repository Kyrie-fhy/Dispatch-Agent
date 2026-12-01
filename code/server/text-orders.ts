import { createHash, randomUUID } from 'node:crypto';
import { Pool, PoolClient } from 'pg';
import { matchCatalogItem, type CatalogVariant } from '../miniprogram/core/catalog';
import { resolveCustomerMention } from '../miniprogram/core/memory';
import { emptyItem, isObject, ItemInput, yuanToCents } from '../miniprogram/core/orders';
import { textFields, textOrderLimit, validTextField } from '../miniprogram/core/text-order';
import { clipSourceTextExcerpt, CustomerDraft, mergeSourceMaterialIds, TripDraft } from '../miniprogram/core/trips';
import { missingDraft, readAccount, readAccountResult, readParties, readWorkspace, Workspace, workspaceDraft, writeAccount } from './account-workspace';
import { applyCatalogToDraft, loadCatalog } from './catalog';
import { clearCatalogIdentity, itemIdentityChanged } from './draft-input';
import { readDirectory } from './memory';
import { HttpError } from './http-error';
import { readOrderImage } from './materials';
import { readId, readPreviewInput, validRevision } from './request-input';
import { ImageModel, ModelTrace, TextModel } from './text-model';

type Input = ReturnType<typeof readTextOrder> | ReturnType<typeof readImageOrder>;
type Fields = Omit<ItemInput, 'id'>;
const productFields = ['product', 'brand', 'specification', 'unit'] as const;
const contextLimit = 12_000;

export function normalized(value: string) {
  return value.normalize('NFKC').trim().replace(/\s+/g, ' ');
}

export function readable(value: unknown, limit: number): value is string {
  return typeof value === 'string' && value.length <= limit && !value.includes('\0') && Buffer.from(value).toString() === value;
}

function readOrderBasis(value: unknown) {
  const input = readPreviewInput(value);
  if (!validRevision(input.revision, true)) throw new HttpError(409, 'draft_revision_limit', '本趟订单修改次数已达上限');
  return input;
}

export function readTextOrder(value: unknown) {
  const input = readOrderBasis(value);
  const { text } = value as Record<string, unknown>;
  if (!readable(text, textOrderLimit) || !text.trim()) {
    throw new HttpError(400, 'invalid_order_text', `请输入 1 至 ${textOrderLimit} 字的录单文字`);
  }
  return { ...input, text: text.trim() };
}

export function readImageOrder(value: unknown) {
  const input = readOrderBasis(value);
  return { ...input, materialId: readId((value as Record<string, unknown>).materialId, '图片编号') };
}

export function targetRows(draft: TripDraft) {
  return draft.customers.flatMap(customer => customer.items.map(item => ({ customer, item })));
}

function fieldsOf(item: ItemInput): Fields {
  const { product, brand, specification, unit, quantity, price } = item;
  return { product, brand, specification, unit, quantity, price };
}

export function isPlaceholder(item: ItemInput) {
  return (!item.unit || item.unit === '箱') && textFields.every(field => field === 'unit' || !item[field]?.trim());
}

export function sameOrSimilarProduct(item: ItemInput, candidate: Partial<Fields>) {
  const product = normalized(candidate.product ?? '');
  if (!product || normalized(item.product) !== product) return false;
  return (['unit', 'brand', 'specification'] as const).every(field => {
    const existing = normalized(item[field] ?? '');
    const incoming = normalized(candidate[field] ?? '');
    return !incoming || existing === incoming || (field === 'unit' && !existing);
  });
}

export function safeFields(op: Record<string, unknown>, invalidModel: () => never) {
  const fields: Partial<Fields> = {};
  for (const key of textFields) {
    if (!(key in op)) continue;
    const value = op[key];
    if (value === null && (key === 'brand' || key === 'specification' || key === 'price')) continue;
    if (!readable(value, 200)) invalidModel();
    const field = value.trim();
    if (field && !validTextField(key, field)) invalidModel();
    if (field) fields[key] = field;
  }
  return fields;
}

const imageStringFields = ['customer', 'product', 'brand', 'specification', 'unit'] as const;

function cleanImagePrice(raw: string): string {
  const cleaned = raw
    .normalize('NFKC')
    .trim()
    .replace(/^[¥￥]\s*/, '')
    .replace(/\s*(?:元\s*(?:\/\s*[\p{L}]{1,8})?|\/\s*[\p{L}]{1,8}|元)$/u, '')
    .trim();
  return cleaned && validTextField('price', cleaned) ? cleaned : '';
}

// 图片通道前置安全归一：宽容 null、数字与冗余备注键，清洗标价符号，非正整数数量仅置空保行而不造数。
export function normalizeImageOperation(rawOp: unknown): Record<string, unknown> | null {
  if (!isObject(rawOp)) return null;
  let action: 'add';
  if (rawOp.action === 'add') {
    action = 'add';
  } else if (rawOp.action === undefined || rawOp.action === null) {
    const hasCoreField = ['customer', ...textFields].some(key => rawOp[key] !== undefined && rawOp[key] !== null);
    if (!hasCoreField) return null;
    action = 'add';
  } else {
    return null;
  }

  const normalizedOp: Record<string, unknown> = { action };
  if (rawOp.target !== undefined && rawOp.target !== null) {
    normalizedOp.target = rawOp.target;
  }

  for (const key of imageStringFields) {
    const value = rawOp[key];
    if (value === undefined || value === null) continue;
    if (!readable(value, 200)) return null;
    const trimmed = value.trim();
    if (trimmed) normalizedOp[key] = trimmed;
  }

  if ('price' in rawOp && rawOp.price !== undefined && rawOp.price !== null) {
    const value = rawOp.price;
    if (typeof value === 'number') {
      if (Number.isFinite(value) && value > 0) {
        const text = String(value);
        normalizedOp.price = validTextField('price', text) ? text : '';
      } else {
        normalizedOp.price = '';
      }
    } else if (typeof value === 'string') {
      if (!readable(value, 200)) return null;
      normalizedOp.price = cleanImagePrice(value);
    } else {
      return null;
    }
  }

  if ('quantity' in rawOp && rawOp.quantity !== undefined && rawOp.quantity !== null) {
    const value = rawOp.quantity;
    if (typeof value === 'number') {
      if (Number.isFinite(value) && value > 0) {
        const text = String(value);
        normalizedOp.quantity = validTextField('quantity', text) ? text : '';
      } else {
        normalizedOp.quantity = '';
      }
    } else if (typeof value === 'string') {
      if (!readable(value, 200)) return null;
      const trimmed = value.normalize('NFKC').trim();
      normalizedOp.quantity = trimmed && validTextField('quantity', trimmed) ? trimmed : '';
    } else {
      return null;
    }
  }

  return normalizedOp;
}

export type ProductConflict = { customer: string; product: string; brand: string; specification: string; unit: string;
  quantity: string; existingRow: Pick<ItemInput, 'id' | 'product' | 'brand' | 'specification' | 'unit' | 'quantity'> };

export type SkippedDuplicate = { customer: string; product: string; brand: string; specification: string;
  unit: string; quantity: string };

export type ImageSaveMeta = { conflicts: readonly ProductConflict[]; skippedDuplicates: readonly SkippedDuplicate[] };

const normalizedOrEmpty = (value: string | null | undefined) => normalized(value ?? '');

// 续截图片的同款判定：只有数量、单位齐全且一致，且品牌/规格/报价无冲突时才视为同一行。
// 任一关键字段缺失或不同都进入冲突分流，交给人工确认，避免静默吞掉真实增量。
export function isExactImageDuplicate(existing: ItemInput, incoming: Partial<Fields>): boolean {
  if (!incoming.product || normalized(existing.product) !== normalized(incoming.product)) return false;
  const existingQuantity = normalizedOrEmpty(existing.quantity);
  const incomingQuantity = normalizedOrEmpty(incoming.quantity);
  const existingUnit = normalizedOrEmpty(existing.unit);
  const incomingUnit = normalizedOrEmpty(incoming.unit);
  if (!existingQuantity || !incomingQuantity || existingQuantity !== incomingQuantity) return false;
  if (!existingUnit || !incomingUnit || existingUnit !== incomingUnit) return false;
  const brand = normalizedOrEmpty(incoming.brand);
  if (brand && normalizedOrEmpty(existing.brand) !== brand) return false;
  const specification = normalizedOrEmpty(incoming.specification);
  if (specification && normalizedOrEmpty(existing.specification) !== specification) return false;
  const price = normalizedOrEmpty(incoming.price);
  if (price && yuanToCents(normalizedOrEmpty(existing.price)) !== yuanToCents(price)) return false;
  return true;
}

function withoutSourceMeta(customers: CustomerDraft[]): CustomerDraft[] {
  return customers.map(({ sourceMaterialIds, sourceTextExcerpt, ...customer }) => customer);
}

function prepareOrder(draft: TripDraft, output: unknown, partyNames: Set<string>, text: string | undefined,
  agent: boolean, conflicts: ProductConflict[], skippedDuplicates: SkippedDuplicate[],
  materialId?: string, catalog?: readonly CatalogVariant[], excerptSource?: string): TripDraft | null {
  const image = text === undefined;
  const textExcerpt = !image ? clipSourceTextExcerpt(excerptSource ?? text ?? '', 120) : '';
  const attachSource = (owner: CustomerDraft) => {
    if (!image || !materialId) return;
    const merged = mergeSourceMaterialIds(owner.sourceMaterialIds, [materialId]);
    if (merged) owner.sourceMaterialIds = merged;
  };
  const partyChoice = (owner: CustomerDraft, name: string) => {
    if (agent) return owner.partyId === null || (name && !partyNames.size) ? null : undefined;
    return !name || partyNames.has(normalized(name)) ? undefined : null;
  };
  function invalidModel(): never {
    throw image
      ? new HttpError(502, 'invalid_image_result', '图片整理结果无法读取。图片已保留，可以重试或手动填写。')
      : new HttpError(502, 'invalid_text_result', '文字整理结果无法读取。原文仍在，可以重试或手动填写。');
  }
  function needsReview(message: string): never {
    throw new OrderReview(message);
  }
  if (!isObject(output) || !Array.isArray(output.operations)
      || !readable(output.question ?? '', 250)) invalidModel();
  if (image && output.operations.length > 64) needsReview('这张图片的明细超过 64 行，请分成几张图片再识别。');
  if (!image && output.operations.length > 64) invalidModel();
  const question = typeof output.question === 'string' ? output.question.trim() : '';
  if (question) needsReview(question);
  if (!output.operations.length) needsReview('没有找到可录入的明细。请补充客户和货品，或直接手动填写。');

  const next = structuredClone(draft);
  const targets = targetRows(next);
  let unnamedCustomer: CustomerDraft | undefined;
  // Resolve short supplements against the original rows, before applying any changes in this response.
  const original = targetRows(draft);
  const preExistingItemIds = new Set(original.map(({ item }) => item.id));
  const skippedItemIds = new Set<string>();
  const compact = (value: string) => normalized(value).toLowerCase().replace(/\s/g, '');
  const source = compact(text ?? '');
  const referenceScore = ({ customer, item }: typeof original[number]) =>
    [...new Set([customer.customer, ...productFields.map(field => item[field])].map(compact))]
      .filter(term => term && source.includes(term)).length;
  for (const rawOp of output.operations as unknown[]) {
    const op = image ? normalizeImageOperation(rawOp) : rawOp;
    if (!isObject(op) || (op.action !== 'add' && (image || op.action !== 'fill'))
        || Object.keys(op).some(key => !['action', 'target', 'customer', ...textFields].includes(key))) invalidModel();
    if (!readable(op.customer ?? '', 200)) invalidModel();
    const customer = typeof op.customer === 'string' ? op.customer.trim() : '';
    const fields = safeFields(op, invalidModel);

    if (op.action === 'fill') {
      if (!Number.isSafeInteger(op.target) || Number(op.target) < 1 || Number(op.target) > targets.length) {
        needsReview('无法定位要补充的明细。请写明客户和货品，或直接编辑。');
      }
      const row = targets[Number(op.target) - 1];
      if (isPlaceholder(row.item)) needsReview('请写明客户和货品，先录入一条明细。');
      if (customer && row.customer.customer.trim() && normalized(row.customer.customer) !== normalized(customer)) {
        needsReview('客户名称与本趟订单冲突，请手动核对。');
      }
      const selected = original[Number(op.target) - 1];
      const alternatives = original.filter(candidate => candidate !== selected && !isPlaceholder(candidate.item));
      const score = referenceScore(selected);
      if (alternatives.some(candidate => referenceScore(candidate) > score ||
          (referenceScore(candidate) === score && ((customer && candidate.customer.id !== selected.customer.id && !candidate.customer.customer.trim()) ||
          textFields.some(field => fields[field] && !candidate.item[field]?.trim()))))) {
        needsReview('有多条可能需要补充的明细，请写明客户和货品，或直接编辑。');
      }
      if (customer && !row.customer.customer.trim()) {
        if (next.customers.some(entry => entry !== row.customer && normalized(entry.customer) === normalized(customer))) {
          needsReview('订单本里已有同名客户，请手动核对明细归属。');
        }
        row.customer.customer = customer;
        row.customer.partyId = partyChoice(row.customer, customer);
      }
      for (const field of textFields) {
        const incoming = fields[field];
        if (!incoming) continue;
        const existing = row.item[field]?.trim();
        if (field === 'price' && (row.item.priceSource === 'catalog' || row.item.priceSource === 'customer_history')) {
          row.item.price = incoming;
          row.item.priceSource = 'spoken';
          continue;
        }
        if (existing && normalized(existing) !== normalized(incoming)) {
          needsReview('这段文字与本趟订单已填内容冲突，请在对应明细中手动核对。');
        }
        if (!existing) row.item[field] = incoming;
      }
      if (itemIdentityChanged(row.item, selected.item)) {
        clearCatalogIdentity(row.item);
        if (!fields.price && (row.item.priceSource === 'catalog' || row.item.priceSource === 'customer_history')) {
          row.item.price = null;
          row.item.priceSource = null;
        }
      }
    } else {
      if (op.target !== undefined && op.target !== null) invalidModel();
      const product = fields.product;
      if (!product && (!image || !fields.quantity)) needsReview(image
        ? '图片中的货品和数量都无法确认，请直接手动填写。' : '请说明要添加的货品名称，或直接手动填写。');
      const matches = customer ? next.customers.filter(entry => normalized(entry.customer) === normalized(customer)) : [];
      if (matches.length > 1) needsReview('订单本里有多个同名客户，请手动选择对应客户后添加明细。');
      let owner: CustomerDraft | undefined = matches[0] ?? (!customer ? unnamedCustomer : undefined);
      if (!owner) {
        owner = next.customers.find(entry => !entry.customer.trim() && !entry.partyId && entry.items.every(isPlaceholder));
        if (!owner) {
          owner = { id: randomUUID(), customer: '', items: [] };
          next.customers.push(owner);
        }
        owner.customer = customer;
        owner.partyId = partyChoice(owner, customer);
      }
      if (!customer) {
        unnamedCustomer = owner;
        if (!image && textExcerpt && !owner.sourceTextExcerpt) owner.sourceTextExcerpt = textExcerpt;
      }
      const match = image && catalog?.length && product
        ? matchCatalogItem({ ...emptyItem(''), unit: '', ...fields }, catalog) : undefined;
      const variant = match && 'variant' in match ? match.variant : undefined;
      const catalogFields = variant ? { ...fields, product: variant.product, brand: variant.brand,
        specification: variant.specification, unit: variant.unit ?? fields.unit ?? '' } : undefined;
      const matchesCatalog = (item: ItemInput) => Boolean(variant && catalogFields && preExistingItemIds.has(item.id)
        && item.catalogProductId === variant.productId && normalized(item.unit) === normalized(catalogFields.unit));
      const duplicate = owner.items.find(item => sameOrSimilarProduct(item, fields) || matchesCatalog(item));
      if (duplicate && product) {
        const customerLabel = owner.customer || '未填写客户';
        const comparable = catalogFields && matchesCatalog(duplicate) ? catalogFields : fields;
        if (!agent) {
          needsReview(`「${customerLabel} · ${product}」订单本里已有同款，请补充品牌/规格/单位，或直接修改现有明细。`);
        }
        // 只有原行确实来自历史截图时，图片通道的同款完全重复（续截重叠）才自动跳过，不阻断同图后续新货。
        if (image && preExistingItemIds.has(duplicate.id) && !skippedItemIds.has(duplicate.id)
          && Boolean(duplicate.sourceMaterialId) && duplicate.sourceMaterialId !== materialId
          && isExactImageDuplicate(duplicate, comparable)) {
          skippedItemIds.add(duplicate.id);
          attachSource(owner);
          skippedDuplicates.push({ customer: customerLabel, product, brand: fields.brand ?? '',
            specification: fields.specification ?? '', unit: fields.unit ?? '', quantity: fields.quantity ?? '' });
          continue;
        }
        // 文字通道同款，或图片通道同款异数/缺数/缺单位/异价/手工原行补单：只拦冲突行，其余新货继续入单。
        const { price, ...existingRow } = fieldsOf(duplicate);
        const conflictProduct = comparable.product ?? product;
        const conflictBrand = comparable.brand ?? '';
        const conflictSpec = comparable.specification ?? '';
        const conflictUnit = comparable.unit ?? '';
        const conflictQuantity = fields.quantity ?? '';
        conflicts.push({ customer: customerLabel, product: conflictProduct, brand: conflictBrand,
          specification: conflictSpec, unit: conflictUnit, quantity: conflictQuantity,
          existingRow: { id: duplicate.id, ...existingRow } });
        if (image) {
          attachSource(owner);
          const existingConflicts = owner.pendingConflicts ?? [];
          const tracked = existingConflicts.some(entry => entry.lineId === duplicate.id
            && entry.quantity === conflictQuantity && entry.unit === conflictUnit);
          if (!tracked && existingConflicts.length < 64) {
            owner.pendingConflicts = [...existingConflicts, {
              id: randomUUID(), lineId: duplicate.id, product: conflictProduct, brand: conflictBrand,
              specification: conflictSpec, unit: conflictUnit, quantity: conflictQuantity,
              existingQuantity: existingRow.quantity, existingUnit: existingRow.unit,
            }];
          }
        }
        continue;
      }
      const blank = owner.items.findIndex(isPlaceholder);
      const item: ItemInput = { ...emptyItem(blank < 0 ? randomUUID() : owner.items[blank].id), unit: '', price: null, ...fields,
        ...(image && materialId ? { sourceMaterialId: materialId } : {}) };
      if (blank < 0) owner.items.push(item);
      else {
        preExistingItemIds.delete(item.id);
        owner.items[blank] = item;
      }
      attachSource(owner);
    }
  }
  if (JSON.stringify(withoutSourceMeta(next.customers)) === JSON.stringify(withoutSourceMeta(draft.customers))) {
    if (conflicts.length || skippedDuplicates.length) return null;
    needsReview(image ? '图片没有新增可填写的内容，请核对订单本。' : '这段文字没有新增可填写的内容，请核对订单本。');
  }
  return { ...next, revision: draft.revision + 1 };
}

class OrderReview extends Error {}

export function mergeOrder(draft: TripDraft, output: unknown, partyNames: Set<string>, text?: string, agent = false,
  materialId?: string, catalog?: readonly CatalogVariant[], excerptSource?: string) {
  const conflicts: ProductConflict[] = [];
  const skippedDuplicates: SkippedDuplicate[] = [];
  try {
    const next = prepareOrder(draft, output, partyNames, text, agent, conflicts, skippedDuplicates, materialId, catalog, excerptSource);
    if (next) return { draft: next, issues: [], conflicts, skippedDuplicates, allSkipped: false };
    if (!conflicts.length && skippedDuplicates.length) {
      return { draft: null, issues: [], conflicts, skippedDuplicates, allSkipped: true };
    }
    const [conflict] = conflicts;
    return { draft: null, issues: [{ code: text === undefined ? 'image_needs_review' : 'text_needs_review',
      message: `「${conflict.customer} · ${conflict.product}」订单本里已有同款，请说明是再加一行还是修改已有数量。` }],
    conflicts, skippedDuplicates, allSkipped: false };
  } catch (error) {
    if (!(error instanceof OrderReview)) throw error;
    return { draft: null, issues: [{ code: text === undefined ? 'image_needs_review' : 'text_needs_review', message: error.message }],
      conflicts: [], skippedDuplicates: [], allSkipped: false };
  }
}

type ApplyHooks = {
  signal: AbortSignal;
  trace: (trace: ModelTrace) => void;
  prepare: (client: PoolClient, draft: TripDraft, before: TripDraft) => Promise<TripDraft>;
  saved: (client: PoolClient, draft: TripDraft, digest: string, meta?: ImageSaveMeta) => Promise<void>;
  recognized?: { digest: string; output: unknown };
};

type OrderIssues = { code: string; message: string }[];
type OrganizeDraft = { draft: TripDraft; conflicts: ProductConflict[]; skippedDuplicates: SkippedDuplicate[] };
type OrganizeIssues = { issues: OrderIssues; conflicts: ProductConflict[]; skippedDuplicates: SkippedDuplicate[];
  allSkipped: boolean };

function checkBasis(current: Workspace, input: Input) {
  if (current.id !== input.draftId) throw missingDraft();
  if (current.currentTripId === current.id) throw new HttpError(409, 'draft_confirmed', '本趟已确认，请开始下一趟');
  if (current.revision !== input.revision) throw new HttpError(409, 'draft_changed', 'materialId' in input
    ? '本趟订单有变动，请刷新后核对。图片已保留。' : '本趟订单有变动，请刷新后核对，原文仍在。');
}

async function checkDuplicate(client: PoolClient, account: string, draftId: string, digest: Buffer) {
  const result = await client.query('SELECT 1 FROM dispatch.text_order_inputs WHERE account_id=$1 AND draft_id=$2 AND text_digest=$3',
    [account, draftId, digest]);
  if (result.rowCount) throw new HttpError(409, 'duplicate_order_text', '这段文字已记入本趟订单本。请核对原明细，或发送新增内容。');
}

export class TextOrders {
  private readonly running = new Set<string>();

  constructor(private readonly pool: Pool, private readonly model?: TextModel, private readonly imageModel?: ImageModel) {}

  async apply(account: string, input: Input, checkSession: () => Promise<unknown>): Promise<{ draft: TripDraft }> {
    const result = await this.organize(account, input, checkSession);
    if ('draft' in result) return { draft: result.draft };
    if (result.allSkipped) {
      throw new HttpError(422, 'image_needs_review', '图片内容本趟都已记过，未重复录入。');
    }
    const [issue] = result.issues;
    throw new HttpError(422, issue.code, issue.message);
  }

  importImage(account: string, input: ReturnType<typeof readImageOrder>, checkSession: () => Promise<unknown>, hooks: ApplyHooks) {
    return this.organize(account, input, checkSession, hooks);
  }

  async recognizeImage(account: string, input: ReturnType<typeof readImageOrder>, hooks: Pick<ApplyHooks, 'signal' | 'trace'>) {
    const picture = await readAccount(this.pool, account, async client => {
      checkBasis(await readWorkspace(client, account), input);
      return readOrderImage(client, account, input.draftId, input.materialId);
    });
    if (!this.imageModel) throw new HttpError(503, 'image_model_unavailable', '图片识别暂未开启。图片已保留，可以先手动填写。');
    return { digest: picture.digest, output: await this.imageModel({ content: picture.content, mime: picture.mime }, hooks) };
  }

  private async organize(account: string, input: Input, checkSession: () => Promise<unknown>, hooks?: ApplyHooks)
    : Promise<OrganizeDraft | OrganizeIssues> {
    const image = 'materialId' in input;
    const basis = { draftId: input.draftId, revision: input.revision };
    const command = image
      ? { action: 'image-order', ...basis, materialId: input.materialId }
      : { action: 'text-order', ...basis, text: input.text };
    const textDigest = image ? null : createHash('sha256').update(normalized(input.text)).digest();
    if (this.running.has(account) || this.running.size >= 4) {
      throw new HttpError(429, image ? 'image_order_busy' : 'text_order_busy', image ? '正在整理录单材料，请稍后重试。' : '正在整理文字，请稍后重试。');
    }
    this.running.add(account);
    try {
      const snapshot = await readAccount(this.pool, account, async client => {
        const current = await readWorkspace(client, account);
        if (current.id !== input.draftId) throw missingDraft();
        const { previous } = await readAccountResult<OrganizeDraft>(client, account, input.requestId, command);
        if (previous && current.currentTripId !== current.id && previous.result.draft.revision === current.revision) {
          return { replay: previous.result } as const;
        }
        const draft = workspaceDraft(current);
        checkBasis(current, input);
        if (textDigest) await checkDuplicate(client, account, input.draftId, textDigest);
        const picture = image ? await readOrderImage(client, account, input.draftId, input.materialId) : null;
        const partyNames = new Set((await readParties(client, account)).map(party => normalized(party.name)));
        const catalog = image ? await loadCatalog(client, account) : undefined;
        return { draft, partyNames, picture, catalog } as const;
      });
      if (snapshot.replay) return snapshot.replay;
      let output: unknown;
      const { picture } = snapshot;
      if (image) {
        if (!this.imageModel || !picture) throw new HttpError(503, 'image_model_unavailable', '图片识别暂未开启。图片已保留，可以先手动填写。');
        if (hooks?.recognized) {
          if (hooks.recognized.digest !== picture.digest) throw new HttpError(409, 'material_changed', '图片已变化，请重新选择。');
          output = hooks.recognized.output;
        } else output = await this.imageModel({ content: picture.content, mime: picture.mime }, hooks);
      } else {
        if (!this.model) throw new HttpError(503, 'text_model_unavailable', '文字整理暂未开启。可以保留原文，先手动填写订单。');
        const current = targetRows(snapshot.draft).map(({ customer, item }, index) =>
          ({ target: index + 1, customer: customer.customer, ...fieldsOf(item), ...(isPlaceholder(item) ? { unit: '' } : {}) }));
        if (JSON.stringify(current).length > contextLimit) {
          throw new HttpError(422, 'text_context_too_large', '本趟订单明细较多，请手动补充，已记下的订单内容仍可使用。');
        }
        output = await this.model({ text: input.text, current });
      }
      const merged = mergeOrder(snapshot.draft, output, snapshot.partyNames, image ? undefined : input.text, Boolean(hooks),
        image ? input.materialId : undefined, snapshot.catalog);
      if (!merged.draft) {
        // 整图均为续截重复或仅剩冲突行时不写工作区、不递增 revision，原样回传分流结果。
        return { issues: merged.issues, conflicts: merged.conflicts,
          skippedDuplicates: merged.skippedDuplicates, allSkipped: merged.allSkipped };
      }
      const candidate = merged.draft;
      hooks?.signal.throwIfAborted();
      await checkSession();
      return await writeAccount(this.pool, account, input.requestId, command, async (client, latest) => {
        hooks?.signal.throwIfAborted();
        checkBasis(latest, input);
        if (textDigest) await checkDuplicate(client, account, input.draftId, textDigest);
        const before = workspaceDraft(latest);
        const draft = hooks ? await hooks.prepare(client, candidate, before) : candidate;
        if (!hooks) {
          const catalog = await loadCatalog(client, account);
          if (catalog.length) {
            const directory = await readDirectory(client, account);
            const previous = new Map(before.customers.map(customer => [customer.id, customer]));
            for (const customer of draft.customers) {
              if (!customer.customer || customer.partyId || previous.get(customer.id)?.customer === customer.customer) continue;
              const mention = resolveCustomerMention(directory, customer.customer);
              if (mention.status !== 'resolved') continue;
              if (draft.customers.some(sibling => sibling !== customer && sibling.partyId === mention.customerId)) {
                delete customer.partyId;
                continue;
              }
              customer.customer = mention.canonicalName;
              customer.partyId = mention.customerId;
            }
          }
          await applyCatalogToDraft(client, account, draft, before, catalog, image ? undefined : input.text);
        }
        await client.query('UPDATE dispatch.workspaces SET draft_revision = $2, draft_customers = $3 WHERE account_id = $1',
          [account, draft.revision, JSON.stringify(draft.customers)]);
        if (picture) {
          await client.query('INSERT INTO dispatch.image_order_inputs (account_id, draft_id, image_digest) VALUES ($1,$2,$3)',
            [account, draft.id, picture.digest]);
          await hooks?.saved(client, draft, picture.digest,
            { conflicts: merged.conflicts, skippedDuplicates: merged.skippedDuplicates });
        } else {
          await client.query('INSERT INTO dispatch.text_order_inputs (account_id, draft_id, text_digest) VALUES ($1,$2,$3)',
            [account, draft.id, textDigest]);
        }
        return { draft, conflicts: merged.conflicts, skippedDuplicates: merged.skippedDuplicates };
      });
    } finally {
      this.running.delete(account);
    }
  }
}
