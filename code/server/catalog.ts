import { createHash, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import {
  catalogKey, matchCatalogChoice, matchCatalogItem, parseCatalogCsv, resolveCatalogAutoPrice,
  type CatalogMatch, type CatalogRow, type CatalogVariant,
} from './catalog-core/catalog';
import type { CatalogChoiceResponse, CatalogSearchResponse, CatalogSummaryResponse } from '../miniprogram/core/api-types';
import { nullablePrice } from '../miniprogram/core/orders';
import type { TripDraft } from '../miniprogram/core/trips';
import { readAccount, requireActiveAccount, workspaceDraft, writeAccount } from './account-workspace';
import { checkDraft } from './agent/store';
import {
  applyCatalogMatchesToDraft, applyNoCatalogTextGuards, catalogChoiceCandidates, catalogPriceUpdate,
  collectChangedDraftItems, selectNoCatalogInspectable, summarizeCatalog,
  type CatalogApplyResult,
} from './catalog-matching';
import { setAccount, transaction } from './database';
import { HttpError } from './http-error';
import { readCustomerPrices, readDirectory, readHistoricalSales } from './memory';
import { readId, readPreviewInput, uuidPattern, validSheetKey } from './request-input';

export { isUngroundedUnitMismatch, UNGROUNDED_UNIT_HINT } from './catalog-grounding';
export {
  catalogPriceUpdate, suggestCatalogChoices, summarizeCatalog,
  type CatalogPriceUpdate,
} from './catalog-matching';

export const brandAliasPrefix = 'brand:';

export async function loadCatalog(client: PoolClient, accountId: string, includeMetadata = false): Promise<CatalogVariant[]> {
  const { rows } = await client.query<CatalogVariant & { priceCents: string | number }>(`
    SELECT p.id AS "productId", p.product_code AS "productCode", p.category, p.product, p.brand,
           ${includeMetadata ? 'p.original_name AS "originalName", p.verification_status AS "verificationStatus", p.remarks,' : ''}
           v.id AS "variantId", v.variant_code AS "variantCode", v.packaging, v.flavor_or_grade AS "flavorOrGrade",
           v.canonical_spec AS specification, v.unit, v.price_cents AS "priceCents", v.status,
           ARRAY(SELECT a.alias FROM dispatch.catalog_aliases a WHERE a.account_id = p.account_id
             AND a.product_id = p.id AND NOT starts_with(a.normalized_alias, $2) ORDER BY a.normalized_alias) AS aliases,
           ARRAY(SELECT a.alias FROM dispatch.catalog_aliases a WHERE a.account_id = p.account_id
             AND a.product_id = p.id AND starts_with(a.normalized_alias, $2) ORDER BY a.normalized_alias) AS "brandAliases"
    FROM dispatch.catalog_products p JOIN dispatch.catalog_variants v
      ON v.account_id = p.account_id AND v.product_id = p.id
    WHERE p.account_id = $1 AND NOT p.archived AND NOT v.archived
    ORDER BY p.product_code, v.variant_code
  `, [accountId, brandAliasPrefix]);
  return rows.map(row => ({ ...row, priceCents: Number(row.priceCents) }));
}

export async function applyCatalogToDraft(client: PoolClient, accountId: string, draft: TripDraft, before: TripDraft,
  catalog?: readonly CatalogVariant[], sourceText?: string): Promise<CatalogApplyResult> {
  const { previously, changed } = collectChangedDraftItems(draft, before, sourceText);
  if (!changed.length) return { lines: [], changes: [] };
  const variants = catalog ?? await loadCatalog(client, accountId);
  const partyIds = [...new Set(changed.flatMap(({ customer }) => customer.partyId ? [customer.partyId] : []))];
  const customerPrices = await readCustomerPrices(client, accountId, partyIds);
  if (!variants.length && !customerPrices.length) {
    if (sourceText !== undefined) {
      const { isFreshTextPrice, textPricedSet, inspectable } = selectNoCatalogInspectable(changed, previously);
      if (!inspectable.length) return { lines: [], changes: [] };
      const directory = sourceText ? await readDirectory(client, accountId) : undefined;
      return applyNoCatalogTextGuards({
        draft, previously, changed, sourceText, directory, isFreshTextPrice, textPricedSet, inspectable,
      });
    }
    if (!changed.some(({ item }) => nullablePrice(item.price) !== null)) {
      return { lines: [], changes: [] };
    }
  }
  const sales = variants.length ? await readHistoricalSales(client, accountId, partyIds) : [];
  const directory = sourceText ? await readDirectory(client, accountId) : undefined;
  return applyCatalogMatchesToDraft({
    draft, previously, changed, variants, customerPrices, sales, directory, sourceText,
  });
}

export async function lockCatalog(client: PoolClient, accountId: string) {
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`dispatch.catalog:${accountId}`]);
}

export async function bumpCatalogRevision(client: PoolClient, accountId: string) {
  const { rows: [account] } = await client.query<{ revision: number }>(`
    UPDATE dispatch.accounts SET catalog_revision = catalog_revision + 1 WHERE id = $1 RETURNING catalog_revision AS revision
  `, [accountId]);
  return account.revision;
}

export async function catalogImportAnchor(client: PoolClient, accountId: string, sha256: Buffer, source: string) {
  const { rows: [batch] } = await client.query<{ id: string }>(`
    INSERT INTO dispatch.catalog_imports (account_id, id, sha256, source)
    VALUES ($1, $2, $3, $4)
    ON CONFLICT (account_id, sha256) DO UPDATE SET imported_at = clock_timestamp()
      WHERE excluded.source = 'admin_csv'
    RETURNING id
  `, [accountId, randomUUID(), sha256, source]);
  if (batch) return batch.id;
  const { rows: [previous] } = await client.query<{ id: string }>(
    'SELECT id FROM dispatch.catalog_imports WHERE account_id = $1 AND sha256 = $2', [accountId, sha256]);
  return previous.id;
}

export async function saveCatalogRows(client: PoolClient, accountId: string, importId: string, rows: readonly CatalogRow[],
  replace = false) {
  const productIds = new Map<string, string>();
  const aliases = new Map<string, { productId: string; normalizedAlias: string; alias: string }>();
  for (const row of rows) {
    const { productCode, category, product, brand, originalName = '', verificationStatus = '', remarks = '' } = row;
    if (productIds.has(productCode)) continue;
    const { rows: [saved] } = await client.query<{ id: string }>(`
      INSERT INTO dispatch.catalog_products
        (account_id, id, product_code, category, product, brand, import_id, original_name, verification_status, remarks)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
      ON CONFLICT (account_id, product_code) DO UPDATE SET category = excluded.category,
        product = excluded.product, brand = excluded.brand, import_id = excluded.import_id, archived = false,
        original_name = excluded.original_name, verification_status = excluded.verification_status, remarks = excluded.remarks
      RETURNING id
    `, [accountId, randomUUID(), productCode, category, product, brand, importId, originalName, verificationStatus, remarks]);
    productIds.set(productCode, saved.id);
  }
  const variantIds = [];
  for (const row of rows) {
    const productId = productIds.get(row.productCode)!;
    const { rows: [saved] } = await client.query<{ id: string }>(`
      INSERT INTO dispatch.catalog_variants (account_id, id, product_id, variant_code, packaging,
        flavor_or_grade, canonical_spec, unit, price_cents, status, import_id)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
      ON CONFLICT (account_id, product_id, variant_code) DO UPDATE SET packaging = excluded.packaging,
        flavor_or_grade = excluded.flavor_or_grade, canonical_spec = excluded.canonical_spec, unit = excluded.unit,
        price_cents = excluded.price_cents, status = excluded.status, import_id = excluded.import_id, archived = false
      RETURNING id
    `, [accountId, randomUUID(), productId, row.variantCode, row.packaging, row.flavorOrGrade,
      row.specification, row.unit, row.priceCents, row.status, importId]);
    variantIds.push(saved.id);
    for (const [prefix, values] of [['product:', row.aliases], [brandAliasPrefix, row.brandAliases ?? []]] as const) {
      for (const alias of values) {
        const normalizedAlias = prefix + catalogKey(alias);
        aliases.set(JSON.stringify([productId, normalizedAlias]), { productId, normalizedAlias, alias });
      }
    }
  }
  if (replace) await client.query('DELETE FROM dispatch.catalog_aliases WHERE account_id = $1', [accountId]);
  if (aliases.size) {
    await client.query(`
      INSERT INTO dispatch.catalog_aliases (account_id, product_id, normalized_alias, alias)
      SELECT $1, a."productId", a."normalizedAlias", a.alias
      FROM jsonb_to_recordset($2::jsonb) AS a("productId" uuid, "normalizedAlias" text, alias text)
      ON CONFLICT (account_id, product_id, normalized_alias) DO UPDATE SET alias = excluded.alias
    `, [accountId, JSON.stringify([...aliases.values()])]);
  }
  if (replace) {
    await client.query('UPDATE dispatch.catalog_variants SET archived = true WHERE account_id = $1 AND import_id <> $2 AND NOT archived',
      [accountId, importId]);
    await client.query('UPDATE dispatch.catalog_products SET archived = true WHERE account_id = $1 AND import_id <> $2 AND NOT archived',
      [accountId, importId]);
  }
  return variantIds;
}

export class CatalogStore {
  constructor(private readonly pool: Pool) {}

  summary(accountId: string): Promise<CatalogSummaryResponse> {
    return readAccount(this.pool, accountId, async client => summarizeCatalog(await loadCatalog(client, accountId)));
  }

  search(accountId: string, query: string): Promise<CatalogSearchResponse> {
    return readAccount(this.pool, accountId, async client => {
      await requireActiveAccount(client, accountId);
      const catalog = await loadCatalog(client, accountId);
      const term = catalogKey(query);
      const matches = term ? catalog.filter(variant =>
        [variant.product, variant.brand, variant.specification, ...variant.aliases, ...(variant.brandAliases ?? [])]
          .some(text => catalogKey(text).includes(term)))
        : catalog.filter(variant => variant.status === 'active' && variant.unit !== null);
      return { variants: matches.sort((a, b) => Number(b.status === 'active') - Number(a.status === 'active')
        || Number(b.unit !== null) - Number(a.unit !== null)).slice(0, 30)
        .map(({ productId, variantId, product, brand, specification, unit, priceCents, status }) =>
          ({ productId, variantId, product, brand, specification, unit, priceCents, status })) };
    });
  }

  async importCsv(account: string, csv: string | Buffer) {
    const sha256 = createHash('sha256').update(csv).digest();
    const rows = parseCatalogCsv(typeof csv === 'string' ? csv : new TextDecoder('utf-8', { fatal: true }).decode(csv));
    if (!rows.length) throw new Error('货品 CSV 至少需要一条货品规格');
    return transaction(this.pool, async client => {
      const { rows: [target] } = await client.query<{ id: string }>(uuidPattern.test(account)
        ? 'SELECT id FROM dispatch.accounts WHERE id = $1'
        : "SELECT id FROM dispatch.accounts WHERE identity_provider = 'development' AND identity_subject = $1",
      [account.replace(/^dev:/, '')]);
      if (!target) throw new Error('未找到目标账号，请先创建账号');
      const accountId = target.id;
      await setAccount(client, accountId);
      await lockCatalog(client, accountId);
      const batch = { accountId, sha256: sha256.toString('hex'),
        productCount: new Set(rows.map(row => row.productCode)).size, variantCount: rows.length,
        activeVariantCount: rows.filter(row => row.status === 'active').length,
        discontinuedVariantCount: rows.filter(row => row.status === 'discontinued').length,
        missingUnitVariantCount: rows.filter(row => row.unit === null).length };
      const { rows: [previous] } = await client.query<{ id: string }>(
        'SELECT id FROM dispatch.catalog_imports WHERE account_id = $1 AND sha256 = $2', [accountId, sha256]);
      if (previous) return { ...batch, importId: previous.id, replayed: true };
      // Draft writes lock the same workspace before consuming a catalog snapshot.
      await client.query('SELECT 1 FROM dispatch.workspaces WHERE account_id = $1 FOR UPDATE', [accountId]);
      const importId = randomUUID();
      await client.query('INSERT INTO dispatch.catalog_imports (account_id, id, sha256) VALUES ($1, $2, $3)',
        [accountId, importId, sha256]);
      await saveCatalogRows(client, accountId, importId, rows, true);
      await bumpCatalogRevision(client, accountId);
      return { ...batch, importId, replayed: false };
    });
  }

  chooseDraftCatalog(accountId: string, value: unknown): Promise<CatalogChoiceResponse> {
    const basis = readPreviewInput(value);
    const { choice, draftCustomerId, lineId, variantId } = value as Record<string, unknown>;
    if ((choice !== 'variant' && choice !== 'external') || !validSheetKey(draftCustomerId) || !validSheetKey(lineId)
      || (choice === 'external' && variantId !== undefined)) {
      throw new HttpError(400, 'invalid_catalog_choice', '请选择库内规格或按库外新货保留');
    }
    const selected = choice === 'variant' ? readId(variantId, '货品规格编号') : undefined;
    return writeAccount(this.pool, accountId, basis.requestId,
      { action: 'agent-catalog-choice', ...basis, choice, draftCustomerId, lineId, variantId: selected }, async (client, workspace) => {
        checkDraft(workspace, basis.draftId, basis.revision, true);
        const running = await client.query("SELECT 1 FROM dispatch.agent_turns WHERE account_id = $1 AND status = 'running'", [accountId]);
        if (running.rowCount) throw new HttpError(429, 'agent_busy', '助手正在处理上一条消息，请稍后再选。');
        const draft = workspaceDraft(workspace);
        const customer = draft.customers.find(entry => entry.id === draftCustomerId);
        const index = customer?.items.findIndex(entry => entry.id === lineId) ?? -1;
        if (!customer || index < 0 || !customer.items[index].product.trim()) {
          throw new HttpError(404, 'draft_line_not_found', '未找到订单本里的这条明细');
        }
        const item = customer.items[index];
        const catalog = await loadCatalog(client, accountId);
        if (!catalog.length) throw new HttpError(409, 'catalog_choice_changed', '账号尚无可选货品，请刷新订单本');
        const available = matchCatalogItem(item, catalog);
        let match: CatalogMatch = { status: 'external', candidates: [] };
        if (selected) {
          const variant = catalogChoiceCandidates(available).find(candidate => candidate.variantId === selected);
          if (!variant) throw new HttpError(409, 'catalog_choice_changed', '候选规格已更新，请刷新后重新选择');
          match = matchCatalogChoice(item, variant);
        }
        const partyIds = customer.partyId ? [customer.partyId] : [];
        const sales = match.status === 'active' ? await readHistoricalSales(client, accountId, partyIds) : [];
        const customerPrices = await readCustomerPrices(client, accountId, partyIds);
        const next = resolveCatalogAutoPrice(item, match, customer.partyId, sales, customerPrices);
        if (match.status !== 'active' || !match.unitSynonym) next.unit = item.unit;
        customer.items[index] = next;
        const revision = basis.revision + 1;
        const update = catalogPriceUpdate(customer, item, next);
        const priceUpdates = update ? [update] : [];
        await client.query('UPDATE dispatch.workspaces SET draft_revision = $2, draft_customers = $3 WHERE account_id = $1',
          [accountId, revision, JSON.stringify(draft.customers)]);
        await client.query(`INSERT INTO dispatch.agent_events (account_id, draft_id, kind, payload)
          VALUES ($1, $2, 'card', $3)`, [accountId, basis.draftId, JSON.stringify({
          action: 'catalog-choice', choice, draftCustomerId, lineId, variantId: selected, priceUpdates,
        })]);
        return { revision, item: next, priceUpdates };
      });
  }
}
