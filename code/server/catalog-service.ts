import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type {
  CatalogDraftItem, CatalogFieldChange, CatalogItemPreviewResponse, CatalogItemSaveResponse,
  CatalogItemsResponse, CatalogManageItem, CatalogSaveWarning,
} from '../miniprogram/core/api-types';
import { isObject, money } from '../miniprogram/core/orders';
import { readAccount, readAccountResult, readWorkspace, requireActiveAccount } from './account-workspace';
import {
  brandAliasPrefix, bumpCatalogRevision, catalogImportAnchor, loadCatalog, lockCatalog, saveCatalogRows,
  summarizeCatalog,
} from './catalog';
import { catalogKey, normalizeCatalogSpec, type CatalogRow, type CatalogVariant } from './catalog-core/catalog';
import { setAccount, transaction } from './database';
import { HttpError } from './http-error';
import { readCommand, readId, validRevision } from './request-input';

const previewLifetimeMs = 10 * 60_000;
const priceJumpThresholdPct = 30;
const userManualAnchor = createHash('sha256').update('dispatch.user.catalog.manual.v1').digest();
const fallbackPreviewSecret = randomBytes(32).toString('hex');
const invalidChars = /[\0\uFFFD\uD800-\uDFFF]/u;

type PreviewTokenPayload = {
  accountId: string;
  variantId: string | null;
  payloadSha256: string;
  catalogRevision: number;
  expiresAt: number;
};

type ParsedDraftPayload = {
  variantId: string | null;
  expectedRevision?: number;
  row: CatalogRow;
  after: CatalogDraftItem;
  aliasesTouched: boolean;
  brandAliasesTouched: boolean;
  payloadSha256: string;
};

function badInput(message: string): never {
  throw new HttpError(400, 'invalid_catalog_input', message);
}

function readText(value: unknown, label: string, maxLength: number, required = false): string {
  if (typeof value !== 'string') badInput(`${label}格式不正确`);
  if (invalidChars.test(value)) badInput(`${label}包含无效字符`);
  const trimmed = value.trim();
  if (required && !trimmed) badInput(`请填写${label}`);
  if (trimmed.length > maxLength) badInput(`${label}不能超过 ${maxLength} 个字`);
  return trimmed;
}

function readAliases(value: unknown, fallback: string[], label: string): string[] {
  if (value === undefined) return fallback;
  if (!Array.isArray(value) || value.length > 100) badInput(`${label}最多支持 100 条`);
  const dedup = new Map<string, string>();
  for (const entry of value) {
    const text = readText(entry, label, 200, true);
    const key = catalogKey(text);
    if (!key || Buffer.byteLength(key) > 800) badInput(`${label}内容无效`);
    if (!dedup.has(key)) dedup.set(key, text);
  }
  return [...dedup.values()];
}

function toManageItem(variant: CatalogVariant): CatalogManageItem {
  return {
    productId: variant.productId,
    variantId: variant.variantId,
    productCode: variant.productCode,
    variantCode: variant.variantCode,
    category: variant.category,
    product: variant.product,
    brand: variant.brand,
    packaging: variant.packaging,
    flavorOrGrade: variant.flavorOrGrade,
    specification: variant.specification,
    unit: variant.unit,
    priceCents: variant.priceCents,
    status: variant.status,
    aliases: [...variant.aliases],
    brandAliases: [...(variant.brandAliases ?? [])],
  };
}

function specNormKey(value: string): string {
  return catalogKey(normalizeCatalogSpec(value));
}

function signPreview(secret: string, encoded: string): Buffer {
  return createHmac('sha256', secret).update('dispatch.user.catalog.preview.v1:').update(encoded).digest();
}

export function encodeCatalogPreviewToken(secret: string, payload: PreviewTokenPayload): string {
  const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${encoded}.${signPreview(secret, encoded).toString('base64url')}`;
}

export function verifyCatalogPreviewToken(secret: string, token: unknown, accountId: string): PreviewTokenPayload {
  const invalid = () => new HttpError(400, 'invalid_catalog_preview', '预览凭证无效或已失效，请重新预览确认');
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{1,512}\.[A-Za-z0-9_-]{43}$/.test(token)) throw invalid();
  const [encoded, mac] = token.split('.');
  const supplied = Buffer.from(mac, 'base64url');
  const expected = signPreview(secret, encoded);
  if (supplied.length !== expected.length || !timingSafeEqual(expected, supplied)) throw invalid();
  let parsed: PreviewTokenPayload;
  try {
    parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as PreviewTokenPayload;
  } catch {
    throw invalid();
  }
  if (!parsed || parsed.accountId !== accountId || typeof parsed.payloadSha256 !== 'string'
    || !validRevision(parsed.catalogRevision) || typeof parsed.expiresAt !== 'number') {
    throw invalid();
  }
  return parsed;
}

export function normalizeCatalogDraftPayload(body: unknown, base?: CatalogVariant): ParsedDraftPayload {
  if (!isObject(body)) badInput('请提供货品信息');
  const variantId = body.variantId === undefined || body.variantId === null || body.variantId === ''
    ? null
    : readId(body.variantId, '货品规格编号');
  const creating = !variantId;
  if (!creating && !base) throw new HttpError(404, 'catalog_item_not_found', '未找到本账号的货品规格');
  const expectedRevision = body.expectedRevision === undefined ? undefined : body.expectedRevision;
  if (expectedRevision !== undefined && !validRevision(expectedRevision)) badInput('货品库版本号无效');

  const pickText = (field: 'category' | 'product' | 'brand' | 'packaging', label: string, required = false) =>
    readText(body[field] === undefined ? (base?.[field] ?? '') : body[field], label, 200, required);

  const product = pickText('product', '品名', true);
  const brand = pickText('brand', '品牌');
  const category = pickText('category', '分类');
  const packaging = normalizeCatalogSpec(pickText('packaging', '包装规格'));
  const rawFlavor = body.flavorOrGrade === undefined ? (base?.flavorOrGrade ?? '') : (body.flavorOrGrade ?? '');
  const flavorOrGrade = (rawFlavor === '' ? '' : normalizeCatalogSpec(readText(rawFlavor, '售卖规格', 200))) || null;
  const specification = body.specification !== undefined
    ? normalizeCatalogSpec(readText(body.specification, '规格', 200))
    : (!creating && body.packaging === undefined && body.flavorOrGrade === undefined
      ? base!.specification
      : [packaging, flavorOrGrade].filter(Boolean).join('·'));
  if (specification.length > 200 || packaging.length > 200 || (flavorOrGrade?.length ?? 0) > 200) {
    badInput('规格不能超过 200 个字');
  }

  const rawPrice = body.priceCents === undefined && !creating ? base!.priceCents : body.priceCents;
  if (typeof rawPrice !== 'number' || !Number.isSafeInteger(rawPrice) || rawPrice <= 0) {
    badInput('挂牌价须为大于零的有效金额');
  }
  const status = body.status === undefined ? (creating ? 'active' : base!.status) : body.status;
  if (status !== 'active' && status !== 'discontinued') badInput('销售状态须为在售或已下架');

  let unit: string | null;
  if (body.unit === undefined) {
    unit = creating ? null : base!.unit;
  } else if (body.unit === null) {
    unit = null;
  } else {
    const trimmed = readText(body.unit, '计价单位', 200, false);
    unit = trimmed ? catalogKey(trimmed) : null;
  }
  if (creating && !unit) badInput('请填写计价单位（如 箱、袋、件）');
  if (!creating && body.unit !== undefined && !unit) badInput('计价单位不能为空');
  if (unit !== null && (unit.length > 200 || !unit)) badInput('计价单位无效');

  const aliases = readAliases(body.aliases, base?.aliases ?? [], '常用叫法');
  const brandAliases = readAliases(body.brandAliases, base?.brandAliases ?? [], '品牌叫法');

  const after: CatalogDraftItem = {
    category, product, brand, packaging, flavorOrGrade, specification, unit,
    priceCents: rawPrice, status, aliases, brandAliases,
  };
  const payloadSha256 = createHash('sha256').update(JSON.stringify({ variantId, after })).digest('hex');

  const productCode = base?.productCode ?? `M-${randomUUID()}`;
  const variantCode = creating ? `V-${randomUUID()}` : base!.variantCode;
  const row: CatalogRow = {
    productCode, variantCode, category, product, brand, packaging, flavorOrGrade, specification,
    unit, priceCents: rawPrice, status, aliases, brandAliases,
    originalName: base?.originalName ?? '',
    verificationStatus: base?.verificationStatus ?? '',
    remarks: base?.remarks ?? '',
  };
  return {
    variantId,
    expectedRevision: typeof expectedRevision === 'number' ? expectedRevision : undefined,
    row, after,
    aliasesTouched: body.aliases !== undefined,
    brandAliasesTouched: body.brandAliases !== undefined,
    payloadSha256,
  };
}

export function buildCatalogFieldChanges(before: CatalogManageItem | null, after: CatalogDraftItem): CatalogFieldChange[] {
  const statusText = (value: 'active' | 'discontinued') => (value === 'active' ? '在售' : '已下架');
  const aliasText = (list: readonly string[]) => (list.length ? list.join('、') : '无');
  const unitText = (unit: string | null) => unit ?? '未填';
  const priceText = (cents: number) => `¥${money(cents)}`;

  if (!before) {
    const list: CatalogFieldChange[] = [
      { field: 'product', label: '品名', before: '', after: after.product },
      { field: 'unit', label: '计价单位', before: '', after: unitText(after.unit) },
      { field: 'priceCents', label: '挂牌价', before: '', after: priceText(after.priceCents) },
    ];
    if (after.brand) list.push({ field: 'brand', label: '品牌', before: '', after: after.brand });
    if (after.specification) list.push({ field: 'specification', label: '规格', before: '', after: after.specification });
    if (after.category) list.push({ field: 'category', label: '分类', before: '', after: after.category });
    if (after.aliases.length) list.push({ field: 'aliases', label: '常用叫法', before: '', after: aliasText(after.aliases) });
    if (after.status !== 'active') list.push({ field: 'status', label: '状态', before: '', after: statusText(after.status) });
    return list;
  }

  const changes: CatalogFieldChange[] = [];
  const pushIf = (field: string, label: string, prev: string, next: string) => {
    if (prev !== next) changes.push({ field, label, before: prev || '无', after: next || '无' });
  };
  pushIf('product', '品名', before.product, after.product);
  pushIf('brand', '品牌', before.brand, after.brand);
  pushIf('category', '分类', before.category, after.category);
  pushIf('specification', '规格', before.specification, after.specification);
  pushIf('unit', '计价单位', unitText(before.unit), unitText(after.unit));
  if (before.priceCents !== after.priceCents) {
    changes.push({ field: 'priceCents', label: '挂牌价', before: priceText(before.priceCents), after: priceText(after.priceCents) });
  }
  if (before.status !== after.status) {
    changes.push({ field: 'status', label: '销售状态', before: statusText(before.status), after: statusText(after.status) });
  }
  if (JSON.stringify(before.aliases) !== JSON.stringify(after.aliases)) {
    changes.push({ field: 'aliases', label: '常用叫法', before: aliasText(before.aliases), after: aliasText(after.aliases) });
  }
  return changes;
}

export function evaluateCatalogWarnings(
  before: CatalogManageItem | null,
  after: CatalogDraftItem,
  catalog: readonly CatalogVariant[],
  affectedCustomerPriceCount: number,
): CatalogSaveWarning[] {
  const warnings: CatalogSaveWarning[] = [];

  // 1. 价格突变预警：涨跌幅严格超过 ±30%（整数运算避开浮点误差）
  if (before && before.priceCents !== after.priceCents) {
    const delta = after.priceCents - before.priceCents;
    if (Math.abs(delta) * 100 > before.priceCents * priceJumpThresholdPct) {
      const pct = Math.round((delta / before.priceCents) * 100);
      const sign = pct > 0 ? '+' : '';
      warnings.push({
        code: 'price_jump',
        level: 'warn',
        changePercent: pct,
        message: `挂牌价从 ¥${money(before.priceCents)} 改为 ¥${money(after.priceCents)}（${sign}${pct}%），涨跌幅超过 ${priceJumpThresholdPct}%，请确认未输错`,
      });
    }
  }

  // 2. 熟客价受影响预警
  if (before && affectedCustomerPriceCount > 0) {
    const unitOrSpecChanged = before.unit !== after.unit || before.specification !== after.specification;
    const discontinuing = before.status === 'active' && after.status === 'discontinued';
    if (unitOrSpecChanged) {
      warnings.push({
        code: 'customer_prices_affected',
        level: 'warn',
        affectedCount: affectedCustomerPriceCount,
        message: `有 ${affectedCustomerPriceCount} 家熟客记过该规格专属价，修改规格或计价单位后原熟客价将不再生效`,
      });
    } else if (discontinuing) {
      warnings.push({
        code: 'customer_prices_affected',
        level: 'warn',
        affectedCount: affectedCustomerPriceCount,
        message: `有 ${affectedCustomerPriceCount} 家熟客记过该规格专属价，下架后将不再自动配价`,
      });
    }
  }

  // 3. 潜在同名同规格冲突预警
  if (after.status === 'active') {
    const targetProd = catalogKey(after.product);
    const targetBrand = catalogKey(after.brand);
    const targetSpec = specNormKey(after.specification);
    const duplicate = catalog.find(other => other.variantId !== before?.variantId && other.status === 'active'
      && catalogKey(other.product) === targetProd
      && catalogKey(other.brand) === targetBrand
      && specNormKey(other.specification) === targetSpec);
    if (duplicate) {
      warnings.push({
        code: 'ambiguous_duplicate',
        level: 'warn',
        message: '货品库中已有同名同规格在售货品，保存后录单可能需要手动选款',
      });
    }
  }

  // 4. 别名过泛或撞车预警（仅检查新增或变动的别名，避免编辑无关字段时反复误报）
  const previousAliasKeys = new Set((before?.aliases ?? []).map(alias => catalogKey(alias)));
  const addedAliases = after.aliases.filter(alias => !previousAliasKeys.has(catalogKey(alias)));
  if (addedAliases.length) {
    const otherActiveKeys = new Set<string>();
    for (const other of catalog) {
      if (other.productId === before?.productId || other.status !== 'active') continue;
      otherActiveKeys.add(catalogKey(other.product));
      for (const alias of other.aliases) otherActiveKeys.add(catalogKey(alias));
    }
    const risky = addedAliases.filter(alias => {
      const key = catalogKey(alias);
      return key.length <= 2 || otherActiveKeys.has(key);
    });
    if (risky.length) {
      warnings.push({
        code: 'broad_alias',
        level: 'warn',
        message: `常用叫法「${risky.slice(0, 3).join('、')}」过短或与其他在售货品重名，可能影响自动识别`,
      });
    }
  }

  // 5. 同商品多规格共享产品级字段提示
  if (before) {
    const siblings = catalog.filter(other => other.productId === before.productId && other.variantId !== before.variantId);
    const productFieldChanged = before.product !== after.product || before.brand !== after.brand
      || before.category !== after.category || JSON.stringify(before.aliases) !== JSON.stringify(after.aliases);
    if (siblings.length > 0 && productFieldChanged) {
      warnings.push({
        code: 'shared_product_fields',
        level: 'warn',
        affectedCount: siblings.length,
        message: `该商品还有另外 ${siblings.length} 个规格，修改品名、品牌、分类或常用叫法会同步更新这些规格`,
      });
    }
  }

  return warnings;
}

async function readCatalogRevision(client: PoolClient, accountId: string): Promise<number> {
  const { rows: [account] } = await client.query<{ revision: number }>(
    'SELECT catalog_revision AS revision FROM dispatch.accounts WHERE id = $1', [accountId]);
  if (!account) throw new HttpError(404, 'account_not_found', '未找到账号信息');
  return account.revision;
}

export class CatalogSelfService {
  private readonly secret: string;

  constructor(private readonly pool: Pool, previewSecret?: string) {
    this.secret = previewSecret || process.env.DISPATCH_CATALOG_PREVIEW_SECRET?.trim() || fallbackPreviewSecret;
  }

  listItems(accountId: string, params: {
    q?: string; status?: string; category?: string; limit?: number; offset?: number;
  }): Promise<CatalogItemsResponse> {
    const statusFilter = params.status ?? 'all';
    if (!['all', 'active', 'discontinued', 'missing_unit'].includes(statusFilter)) {
      badInput('筛选状态参数无效');
    }
    const limit = Math.min(200, Math.max(1, Number.isInteger(params.limit) ? params.limit! : 50));
    const offset = Math.max(0, Number.isInteger(params.offset) ? params.offset! : 0);
    const term = catalogKey(params.q ?? '');
    const category = (params.category ?? '').trim();

    return readAccount(this.pool, accountId, async client => {
      await requireActiveAccount(client, accountId);
      const catalogRevision = await readCatalogRevision(client, accountId);
      const catalog = await loadCatalog(client, accountId, true);
      const summary = summarizeCatalog(catalog);
      const categories = [...new Set(catalog.map(row => row.category).filter(Boolean))]
        .sort((a, b) => a.localeCompare(b, 'zh-CN'));

      const filtered = catalog.filter(row => {
        if (statusFilter === 'active' && row.status !== 'active') return false;
        if (statusFilter === 'discontinued' && row.status !== 'discontinued') return false;
        if (statusFilter === 'missing_unit' && row.unit !== null) return false;
        if (category && row.category !== category) return false;
        if (term) {
          const hit = [row.product, row.brand, row.specification, row.category, ...row.aliases, ...(row.brandAliases ?? [])]
            .some(text => catalogKey(text).includes(term));
          if (!hit) return false;
        }
        return true;
      }).sort((a, b) => Number(b.status === 'active') - Number(a.status === 'active')
        || a.product.localeCompare(b.product, 'zh-CN')
        || a.specification.localeCompare(b.specification, 'zh-CN'));

      const page = filtered.slice(offset, offset + limit).map(toManageItem);
      return {
        catalogRevision, summary, categories,
        total: filtered.length,
        hasMore: offset + page.length < filtered.length,
        items: page,
      };
    });
  }

  previewItem(accountId: string, body: unknown): Promise<CatalogItemPreviewResponse> {
    return readAccount(this.pool, accountId, async client => {
      await requireActiveAccount(client, accountId);
      const catalogRevision = await readCatalogRevision(client, accountId);
      const catalog = await loadCatalog(client, accountId, true);
      const requestedVariantId = isObject(body) && typeof body.variantId === 'string' && body.variantId.trim()
        ? readId(body.variantId, '货品规格编号') : null;
      const base = requestedVariantId ? catalog.find(item => item.variantId === requestedVariantId) : undefined;
      const parsed = normalizeCatalogDraftPayload(body, base);
      if (parsed.expectedRevision !== undefined && parsed.expectedRevision !== catalogRevision) {
        throw new HttpError(409, 'catalog_changed', '货品库已更新，请刷新后再修改');
      }

      const before = base ? toManageItem(base) : null;
      let affectedCustomerPriceCount = 0;
      if (before && (before.unit !== parsed.after.unit || before.specification !== parsed.after.specification
        || (before.status === 'active' && parsed.after.status === 'discontinued'))) {
        const { rows: [counted] } = await client.query<{ count: number }>(`
          SELECT COUNT(DISTINCT customer_id)::int AS count
          FROM dispatch.customer_prices
          WHERE account_id = $1 AND catalog_variant_id = $2
        `, [accountId, before.variantId]);
        affectedCustomerPriceCount = counted?.count ?? 0;
      }

      const changes = buildCatalogFieldChanges(before, parsed.after);
      const warnings = evaluateCatalogWarnings(before, parsed.after, catalog, affectedCustomerPriceCount);
      const expiresAt = Date.now() + previewLifetimeMs;
      const previewToken = encodeCatalogPreviewToken(this.secret, {
        accountId, variantId: parsed.variantId, payloadSha256: parsed.payloadSha256, catalogRevision, expiresAt,
      });

      return {
        mode: before ? 'update' : 'create',
        catalogRevision,
        previewToken,
        expiresAt: new Date(expiresAt).toISOString(),
        before,
        after: parsed.after,
        changes,
        warnings,
      };
    });
  }

  confirmItem(accountId: string, body: unknown): Promise<CatalogItemSaveResponse> {
    if (!isObject(body)) badInput('请提供确认保存参数');
    const { requestId } = readCommand(body);
    const preview = verifyCatalogPreviewToken(this.secret, body.previewToken, accountId);
    const { requestId: _ignoredRequestId, previewToken: _ignoredToken, ...submittedFields } = body;
    const submittedDigest = createHash('sha256').update(JSON.stringify(submittedFields)).digest('hex');

    return transaction(this.pool, async client => {
      await setAccount(client, accountId);
      await requireActiveAccount(client, accountId);
      await lockCatalog(client, accountId);
      await readWorkspace(client, accountId, true);

      const { inputDigest, previous } = await readAccountResult<CatalogItemSaveResponse>(client, accountId, requestId,
        { action: 'user-catalog-save', variantId: preview.variantId, payloadSha256: preview.payloadSha256, submittedDigest });
      if (previous) return previous.result;

      if (preview.expiresAt <= Date.now()) {
        throw new HttpError(400, 'invalid_catalog_preview', '预览已过期，请重新预览确认');
      }
      const currentRevision = await readCatalogRevision(client, accountId);
      if (preview.catalogRevision !== currentRevision) {
        throw new HttpError(409, 'catalog_changed', '货品库已更新，请重新预览后再确认');
      }

      const catalog = await loadCatalog(client, accountId, true);
      const base = preview.variantId ? catalog.find(item => item.variantId === preview.variantId) : undefined;
      const parsed = normalizeCatalogDraftPayload(body, base);
      if (parsed.variantId !== preview.variantId || parsed.payloadSha256 !== preview.payloadSha256) {
        throw new HttpError(400, 'invalid_catalog_preview', '提交内容与预览不一致，请重新预览确认');
      }

      const importId = await catalogImportAnchor(client, accountId, userManualAnchor, 'user_manual');
      if (base && (parsed.aliasesTouched || parsed.brandAliasesTouched)) {
        await client.query(`DELETE FROM dispatch.catalog_aliases WHERE account_id = $1 AND product_id = $2
          AND (($3 AND NOT starts_with(normalized_alias, $5)) OR ($4 AND starts_with(normalized_alias, $5)))`,
        [accountId, base.productId, parsed.aliasesTouched, parsed.brandAliasesTouched, brandAliasPrefix]);
      }

      const [savedVariantId] = await saveCatalogRows(client, accountId, importId, [parsed.row]);
      const catalogRevision = await bumpCatalogRevision(client, accountId);
      const updated = await loadCatalog(client, accountId, true);
      const item = toManageItem(updated.find(entry => entry.variantId === savedVariantId)!);
      const result: CatalogItemSaveResponse = { catalogRevision, item, summary: summarizeCatalog(updated) };

      await client.query(`INSERT INTO dispatch.request_results (account_id, request_id, input_digest, result)
        VALUES ($1, $2, $3, $4)`, [accountId, requestId, inputDigest, JSON.stringify(result)]);
      return result;
    });
  }
}
