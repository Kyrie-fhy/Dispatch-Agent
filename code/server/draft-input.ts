import { catalogStatuses, isDraft, isObject, itemPriceSources, ItemInput, nullablePrice, validTextPrice, type ReferencePrice } from '../miniprogram/core/orders';
import { isTripDraft, TripDraft } from '../miniprogram/core/trips';
import { HttpError } from './http-error';

import { readCommand, readReviewInput, uuidPattern, validRevision, validSheetKey } from './request-input';

function cleanText(value: string, limit: number): boolean {
  return value.length <= limit && !value.includes('\0') && Buffer.from(value).toString() === value;
}

function optionalItemFields(value: unknown) {
  if (!isObject(value)) return value;
  return { ...value, brand: value.brand ?? '', specification: value.specification ?? '', price: value.price ?? null };
}

function itemFields({ id, product, brand, specification, unit, quantity, price }: ItemInput): ItemInput {
  return { id, product, brand, specification, unit, quantity, price };
}

const catalogFields = ['catalogProductId', 'catalogVariantId', 'catalogStatus', 'priceSource', 'priceHint', 'referencePrices', 'sourceMaterialId'] as const;

function parseReferencePrices(value: unknown): ReferencePrice[] | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (!Array.isArray(value) || value.length > 8) return undefined;
  const parsed: ReferencePrice[] = [];
  for (const entry of value) {
    if (!isObject(entry)) return undefined;
    if (typeof entry.price !== 'string' || !validTextPrice(entry.price.trim())) return undefined;
    const price = entry.price.trim();
    if (entry.unit !== undefined) {
      if (typeof entry.unit !== 'string' || !entry.unit.trim() || !cleanText(entry.unit, 40)) return undefined;
      parsed.push({ price, unit: entry.unit.trim() });
    } else {
      parsed.push({ price });
    }
  }
  return parsed;
}

function draftItemFields(item: ItemInput): ItemInput {
  const validId = (id: string | null | undefined) => id == null || (typeof id === 'string' && uuidPattern.test(id));
  const referencePrices = parseReferencePrices(item.referencePrices);
  if (!validId(item.catalogProductId) || !validId(item.catalogVariantId) || !validId(item.sourceMaterialId)
    || (item.catalogStatus != null && !catalogStatuses.includes(item.catalogStatus))
    || (item.priceSource != null && !itemPriceSources.includes(item.priceSource))
    || (item.priceHint != null && (typeof item.priceHint !== 'string' || !cleanText(item.priceHint, 4000)))
    || (item.referencePrices !== undefined && referencePrices === undefined)) {
    throw new HttpError(400, 'invalid_catalog_metadata', '本趟订单的货品规格或价格来源不正确');
  }
  return Object.assign(itemFields(item), Object.fromEntries(
    catalogFields.filter(key => item[key] !== undefined)
      .map(key => [key, key === 'referencePrices' ? referencePrices : item[key]])));
}

export function itemIdentityChanged(item: ItemInput, prior: ItemInput) {
  return (['product', 'brand', 'specification', 'unit'] as const).some(key => item[key] !== prior[key]);
}

export function clearCatalogIdentity(item: ItemInput) {
  delete item.catalogProductId;
  delete item.catalogVariantId;
  delete item.catalogStatus;
  delete item.priceHint;
  delete item.referencePrices;
}

export function reconcileManualItem(item: ItemInput, previous?: ItemInput, sameCustomer = true): ItemInput {
  // Catalog metadata on a manual save comes from the server's previous copy of the row.
  const next = itemFields(item);
  const sameIdentity = previous && !itemIdentityChanged(item, previous);
  const unitChanged = Boolean(previous && item.unit !== previous.unit);
  if (sameIdentity) {
    for (const key of catalogFields) {
      if (previous[key] !== undefined) Object.assign(next, { [key]: previous[key] });
    }
  }
  const price = nullablePrice(item.price);
  if (price !== nullablePrice(previous?.price ?? null)) {
    next.priceSource = price === null ? null : 'manual';
  } else if (unitChanged
    || (previous?.priceSource === 'customer_history' || previous?.priceSource === 'customer_price') && (!sameIdentity || !sameCustomer)
    || previous?.priceSource === 'catalog' && !sameIdentity) {
    // 计价单位变更且未同步填新单价时，无论原价是手改、原话还是自动价一律清空重查，防止「袋改箱仍按袋价算」。
    next.price = null;
    next.priceSource = null;
  } else if (!sameIdentity && previous?.priceSource !== undefined) {
    next.priceSource = previous.priceSource;
  }
  return next;
}

export interface SaveDraftInput {
  draft: TripDraft;
  requestId: string;
  // 撤销删除时由服务端重新查价的安全清单；客户端元数据一律不直接采信。
  repriceLineIds?: string[];
  // 恢复已删除行时，客户端只能提名原规格 ID；服务端仍须核验它属于当前候选。
  repriceVariants?: Record<string, string>;
}

export function readSaveDraft(id: string, value: unknown): SaveDraftInput {
  const body = readCommand(value);
  const customersInput = Array.isArray(body.customers) ? body.customers.map(customer =>
    isObject(customer) && Array.isArray(customer.items) ? { ...customer, items: customer.items.map(optionalItemFields) } : customer)
    : body.customers;
  const draft = { id, revision: body.revision, customers: customersInput };
  if (!isTripDraft(draft) || !validRevision(draft.revision, true)) {
    throw new HttpError(400, 'invalid_draft', '本趟订单格式或版本不正确');
  }
  let repriceLineIds: string[] | undefined;
  if (body.repriceLineIds !== undefined) {
    if (!Array.isArray(body.repriceLineIds) || body.repriceLineIds.some(lineId => !validSheetKey(lineId))) {
      throw new HttpError(400, 'invalid_draft', '本趟订单格式或版本不正确');
    }
    repriceLineIds = [...new Set(body.repriceLineIds as string[])];
    if (repriceLineIds.length > 64) throw new HttpError(400, 'invalid_draft', '本趟订单格式或版本不正确');
  }
  let repriceVariants: Record<string, string> | undefined;
  if (body.repriceVariants !== undefined) {
    const value = body.repriceVariants;
    const entries = isObject(value) && !Array.isArray(value) ? Object.entries(value) : [];
    if (!isObject(value) || Array.isArray(value) || entries.length > 64
      || entries.some(([lineId, variantId]) => !validSheetKey(lineId)
        || typeof variantId !== 'string' || !uuidPattern.test(variantId))) {
      throw new HttpError(400, 'invalid_draft', '本趟订单格式或版本不正确');
    }
    if (entries.length) repriceVariants = Object.fromEntries(entries) as Record<string, string>;
  }

  const customers = draft.customers.map(customer => {
    if (typeof customer.partyId === 'string' && !uuidPattern.test(customer.partyId)) {
      throw new HttpError(400, 'invalid_customer', '请重新选择已有客户');
    }
    let sourceMaterialIds: string[] | undefined;
    if (customer.sourceMaterialIds !== undefined) {
      if (!Array.isArray(customer.sourceMaterialIds) || customer.sourceMaterialIds.length > 20
        || customer.sourceMaterialIds.some(id => typeof id !== 'string' || !uuidPattern.test(id))) {
        throw new HttpError(400, 'invalid_draft', '本趟订单的来源截图不正确');
      }
      sourceMaterialIds = [...new Set(customer.sourceMaterialIds)];
    }
    let sourceTextExcerpt: string | undefined;
    if (customer.sourceTextExcerpt !== undefined) {
      if (typeof customer.sourceTextExcerpt !== 'string' || !cleanText(customer.sourceTextExcerpt, 160)
        || /[\x00-\x1F\x7F]/.test(customer.sourceTextExcerpt)) {
        throw new HttpError(400, 'invalid_draft', '本趟订单的来源原文摘要不正确');
      }
      const trimmed = customer.sourceTextExcerpt.trim();
      if (trimmed) sourceTextExcerpt = trimmed;
    }
    let pendingConflicts: typeof customer.pendingConflicts;
    if (customer.pendingConflicts !== undefined) {
      for (const conflict of customer.pendingConflicts) {
        const textValues = [conflict.id, conflict.lineId, conflict.product, conflict.brand,
          conflict.specification, conflict.unit, conflict.quantity, conflict.existingQuantity, conflict.existingUnit];
        if (!validSheetKey(conflict.id) || !validSheetKey(conflict.lineId)
          || !conflict.product.trim()
          || (conflict.quantity.trim() && !/^[1-9]\d*$/.test(conflict.quantity.trim()))
          || (conflict.existingQuantity.trim() && !/^[1-9]\d*$/.test(conflict.existingQuantity.trim()))
          || textValues.some(entry => !cleanText(entry, 200) || /[\x00-\x1F\x7F]/.test(entry))) {
          throw new HttpError(400, 'invalid_draft', '本趟订单的待确认图片冲突格式不正确');
        }
      }
      if (customer.pendingConflicts.length) pendingConflicts = customer.pendingConflicts;
    }
    const fields = [customer.id, customer.customer];
    const items = customer.items.map(draftItemFields);
    for (const item of items) fields.push(...Object.values(itemFields(item)));
    if (!fields.every(value => value === null || cleanText(value, 200))) {
      throw new HttpError(400, 'invalid_draft', '本趟订单字段过长或包含无效字符');
    }
    return { id: customer.id, customer: customer.customer, items, ...(customer.partyId === undefined ? {} : { partyId: customer.partyId }),
      ...(sourceMaterialIds?.length ? { sourceMaterialIds } : {}),
      ...(sourceTextExcerpt ? { sourceTextExcerpt } : {}),
      ...(pendingConflicts?.length ? { pendingConflicts } : {}) };
  });
  return { draft: { id, revision: draft.revision, customers }, requestId: body.requestId,
    ...(repriceLineIds?.length ? { repriceLineIds } : {}),
    ...(repriceVariants ? { repriceVariants } : {}) };
}

export function readAmendmentInput(value: unknown) {
  const basis = readReviewInput(value);
  const { items, replacementStatuses = {} } = value as Record<string, unknown>;
  const draft = { id: 'amendment', revision: 0, customer: '', items: Array.isArray(items) ? items.map(optionalItemFields) : items };
  if (!isDraft(draft)) throw new HttpError(400, 'invalid_amendment', '更正须包含至少一条有效且编号唯一的货品明细');
  const lines = draft.items.map(itemFields);
  if (lines.some(line => Object.values(line).some(value => value !== null && !cleanText(value, 200)))) {
    throw new HttpError(400, 'invalid_amendment', '货品字段过长或包含无效字符');
  }
  if (!isObject(replacementStatuses)) throw new HttpError(400, 'invalid_amendment', '请选择有效的替换明细配送状态');
  const replacements = new Map<string, 'pending' | 'delivered'>();
  const lineIds = new Set(lines.map(line => line.id));
  for (const id of Object.keys(replacementStatuses).sort()) {
    const status = replacementStatuses[id];
    if (!validSheetKey(id) || !lineIds.has(id) || (status !== 'pending' && status !== 'delivered')) {
      throw new HttpError(400, 'invalid_amendment', '请选择有效的替换明细配送状态');
    }
    replacements.set(id, status);
  }
  return { ...basis, items: lines, replacementStatuses: Object.fromEntries(replacements) };
}
