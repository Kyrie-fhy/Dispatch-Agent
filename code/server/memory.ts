import { randomUUID } from 'node:crypto';
import { Pool, PoolClient } from 'pg';
import type {
  AgentMemoryResponse, AliasListResponse, CreateCustomerResponse, CustomerChoiceResponse,
  CustomerDetailResponse, CustomersListResponse,
} from '../miniprogram/core/api-types';
import {
  collectHistoricalSales, CustomerAlias, CustomerDirectory, type CustomerPriceRecord, DraftPriceCustomer, draftCustomersForPriceSuggestions,
  HistoricalSheet, lookupHistoricalPrice, normalizeMemoryText, ProductMention, resolveCustomerMention,
  suggestDraftCustomerMentions, suggestDraftPrices,
} from '../miniprogram/core/memory';
import { isObject, money } from '../miniprogram/core/orders';
import { missingDraft, readAccount, readParties, readWorkspace, requireActiveAccount, workspaceDraft, writeAccount } from './account-workspace';
import { checkDraft } from './agent/store';
import { clearCatalogIdentity, itemIdentityChanged, readSaveDraft } from './draft-input';
import { HttpError } from './http-error';
import { readCommand, readId, readPreviewInput, uuidPattern, validSheetKey } from './request-input';
import { catalogPriceUpdate, isUngroundedUnitMismatch, loadCatalog, suggestCatalogChoices, summarizeCatalog, type CatalogPriceUpdate } from './catalog';
import { catalogKey, customerPriceKey, disambiguateCatalogMatch, matchCatalogItem, resolveCatalogAutoPrice } from './catalog-core/catalog';
import { sameOrSimilarProduct } from './text-orders';
import { mergePendingConflicts, mergeSourceMaterialIds, type CustomerDraft } from '../miniprogram/core/trips';

export interface AliasCommand {
  requestId: string;
  alias: string;
}

export interface BindCustomerAliasInput extends AliasCommand {
  customerId: string;
  allowRebind?: boolean;
  allowCanonicalConflict?: boolean;
}

export type CustomerChoiceResult = CustomerChoiceResponse;

type CustomerChoice = 'existing' | 'new' | 'unlink';
type ParsedCustomerChoice = {
  requestId: string;
  draftId: string;
  revision: number;
  draftCustomerId: string;
  choice: CustomerChoice;
  customerId?: string;
  remember?: boolean;
  spoken?: string;
  merge?: 'append' | 'keep_existing';
};
type ParsedPriceAdoptLine = {
  draftCustomerId: string;
  lineId: string;
  unitPriceCents: number;
  variant?: { brand: string; spec: string };
};

function invalidCustomerChoice() {
  return new HttpError(400, 'invalid_customer_choice', '请选择有效的客户处理方式');
}

function readCustomerChoice(value: unknown): ParsedCustomerChoice {
  const basis = readPreviewInput(value);
  const body = value as Record<string, unknown>;
  const draftCustomerId = body.draftCustomerId;
  const merge = body.merge;
  if (!validSheetKey(draftCustomerId)) throw invalidCustomerChoice();
  if (body.choice === 'existing') {
    if (merge !== undefined && merge !== 'append' && merge !== 'keep_existing') throw invalidCustomerChoice();
    return { ...basis, draftCustomerId, choice: 'existing', customerId: readId(body.customerId, '客户编号'),
      remember: body.remember === true, merge };
  }
  if (merge !== undefined) throw invalidCustomerChoice();
  if (body.choice === 'unlink') {
    const spoken = body.spoken;
    if (typeof spoken !== 'string' || spoken.length > 200 || !spoken.trim()) throw invalidCustomerChoice();
    return { ...basis, draftCustomerId, choice: 'unlink', spoken: spoken.trim() };
  }
  if (body.choice === 'new') return { ...basis, draftCustomerId, choice: 'new' };
  throw invalidCustomerChoice();
}

function invalidPriceAdopt() {
  return new HttpError(400, 'invalid_price_adopt', '请选择有效的沿用价格');
}

function priceSuggestionChanged() {
  return new HttpError(409, 'price_suggestion_changed', '这一行的上次价有变化，请刷新后再选。');
}

function priceNotSuggested() {
  return new HttpError(409, 'price_not_suggested', '这个价格不在历史成交价里，请刷新后再选。');
}

function readPriceAdoptInput(value: unknown) {
  const basis = readPreviewInput(value);
  const linesInput = (value as Record<string, unknown>).lines;
  if (!Array.isArray(linesInput) || linesInput.length < 1 || linesInput.length > 64) throw invalidPriceAdopt();
  const seen = new Set<string>();
  const lines = linesInput.map(raw => {
    if (!isObject(raw)) throw invalidPriceAdopt();
    const { draftCustomerId, lineId, unitPriceCents, variant } = raw;
    if (!validSheetKey(draftCustomerId) || !validSheetKey(lineId)) throw invalidPriceAdopt();
    if (typeof unitPriceCents !== 'number' || !Number.isSafeInteger(unitPriceCents) || unitPriceCents <= 0) {
      throw invalidPriceAdopt();
    }
    const key = `${draftCustomerId}\u0000${lineId}`;
    if (seen.has(key)) throw invalidPriceAdopt();
    seen.add(key);
    if (variant === undefined) return { draftCustomerId, lineId, unitPriceCents };
    if (!isObject(variant) || typeof variant.brand !== 'string' || typeof variant.spec !== 'string'
      || variant.brand.length > 200 || variant.spec.length > 200) throw invalidPriceAdopt();
    return { draftCustomerId, lineId, unitPriceCents, variant: { brand: variant.brand, spec: variant.spec } };
  });
  return { ...basis, lines } as { requestId: string; draftId: string; revision: number; lines: ParsedPriceAdoptLine[] };
}

function fillEmptyVariant(item: { brand: string; specification: string }, brand: string, spec: string) {
  if (!item.brand.trim() && brand.trim()) item.brand = brand.trim();
  if (!item.specification.trim() && spec.trim()) item.specification = spec.trim();
}

function readCustomerAlias(alias: unknown) {
  const normalizedAlias = typeof alias === 'string' ? normalizeMemoryText(alias) : '';
  if (!validSheetKey(alias) || !normalizedAlias) {
    throw new HttpError(400, 'invalid_customer_alias', '请输入有效的客户简称');
  }
  return { alias, normalizedAlias };
}

function customerNotFound() {
  return new HttpError(404, 'customer_not_found', '未找到本账号的客户');
}

async function readCustomer(client: PoolClient, accountId: string, customerId: string) {
  const { rows: [customer] } = await client.query<{ id: string; name: string }>(
    'SELECT id, name FROM dispatch.parties WHERE account_id = $1 AND id = $2', [accountId, customerId]);
  if (!customer) throw customerNotFound();
  return customer;
}

function invalidCustomerPrice() {
  return new HttpError(400, 'invalid_customer_price', '请提供有效的货品名称、计价单位和整数分单价');
}

function readExternalPriceItem({ product, unit, brand = '', specification = '' }: Record<string, unknown>) {
  if (!validSheetKey(product) || !validSheetKey(unit) || (brand !== '' && !validSheetKey(brand))
    || (specification !== '' && !validSheetKey(specification))) throw invalidCustomerPrice();
  return { product, brand, specification, unit };
}

function readCatalogPriceSnapshot(body: Record<string, unknown>) {
  const fields = [
    ['product', 'expectedProduct', 'normalizedProduct'],
    ['brand', 'expectedBrand', 'normalizedBrand'],
    ['specification', 'expectedSpecification', 'normalizedSpec'],
    ['unit', 'expectedUnit', 'normalizedUnit'],
  ] as const;
  return fields.flatMap(([field, expected, key]) => [body[expected], body[field]].flatMap(value => {
    if (value === undefined) return [];
    if (value !== '' && !validSheetKey(value)) throw invalidCustomerPrice();
    return [[key, customerPriceKey({ product: '', unit: '', [field]: value })[key]] as const];
  }));
}

async function saveCustomerPrice(client: PoolClient, accountId: string, customerId: string, catalogVariantId: string | null,
  key: ReturnType<typeof customerPriceKey>, unitPriceCents: number) {
  const conflict = catalogVariantId
    ? `(account_id, customer_id, catalog_variant_id) WHERE catalog_variant_id IS NOT NULL
       DO UPDATE SET normalized_product = excluded.normalized_product, normalized_brand = excluded.normalized_brand,
                     normalized_spec = excluded.normalized_spec, normalized_unit = excluded.normalized_unit,`
    : `(account_id, customer_id, normalized_product, normalized_brand, normalized_spec, normalized_unit)
       WHERE catalog_variant_id IS NULL DO UPDATE SET`;
  const { rows: [saved] } = await client.query<{ id: string; updatedAt: Date }>(`
    INSERT INTO dispatch.customer_prices (account_id, id, customer_id, catalog_variant_id,
      normalized_product, normalized_brand, normalized_spec, normalized_unit, price_cents)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
    ON CONFLICT ${conflict} price_cents = excluded.price_cents, updated_at = clock_timestamp()
    RETURNING id, updated_at AS "updatedAt"
  `, [accountId, randomUUID(), customerId, catalogVariantId,
    key.normalizedProduct, key.normalizedBrand, key.normalizedSpec, key.normalizedUnit, unitPriceCents]);
  return saved;
}

async function readAliases(client: PoolClient, accountId: string): Promise<CustomerAlias[]> {
  const { rows } = await client.query<CustomerAlias>(`
    SELECT customer_id AS "customerId", alias, normalized_alias AS "normalizedAlias"
    FROM dispatch.customer_aliases WHERE account_id = $1 ORDER BY normalized_alias
  `, [accountId]);
  return rows;
}

export async function readDirectory(client: PoolClient, accountId: string): Promise<CustomerDirectory> {
  const customers = await readParties(client, accountId);
  const aliases = await readAliases(client, accountId);
  return { customers, aliases };
}

export function overlappingItems(existing: CustomerDraft, incoming: CustomerDraft) {
  return incoming.items.filter(candidate => existing.items.some(item => sameOrSimilarProduct(item, candidate)));
}

type AliasWrite = {
  alias: string;
  normalizedAlias: string;
  customerId: string;
  allowRebind: boolean;
  allowCanonicalConflict: boolean;
};

async function findAlias(client: PoolClient, accountId: string, normalizedAlias: string) {
  const { rows: [existing] } = await client.query<CustomerAlias>(`
    SELECT customer_id AS "customerId", alias, normalized_alias AS "normalizedAlias"
    FROM dispatch.customer_aliases WHERE account_id = $1 AND normalized_alias = $2
  `, [accountId, normalizedAlias]);
  return existing;
}

export async function writeAlias(client: PoolClient, accountId: string, input: AliasWrite,
  customers: readonly { id: string; name: string }[]): Promise<CustomerAlias> {
  const { alias, normalizedAlias, customerId, allowRebind, allowCanonicalConflict } = input;
  // Conflict detection stays entirely in JS and runs before any INSERT/UPDATE so callers can
  // ignore customer_name_conflict without leaving the transaction aborted.
  const existing = await findAlias(client, accountId, normalizedAlias);
  if (existing?.customerId === customerId) return existing;
  if (existing && !allowRebind) {
    throw new HttpError(409, 'customer_alias_conflict', '该简称已关联其他客户，请确认是否换绑');
  }
  if (!allowCanonicalConflict && customers.some(customer => customer.id !== customerId
    && normalizeMemoryText(customer.name) === normalizedAlias)) {
    throw new HttpError(409, 'customer_name_conflict', '该简称与其他客户的正式店名相同，请核对客户');
  }

  if (existing) {
    await client.query(`
      UPDATE dispatch.customer_aliases SET customer_id = $3, alias = $4, updated_at = clock_timestamp()
      WHERE account_id = $1 AND normalized_alias = $2
    `, [accountId, normalizedAlias, customerId, alias]);
  } else {
    await client.query(`
      INSERT INTO dispatch.customer_aliases (account_id, normalized_alias, customer_id, alias)
      VALUES ($1, $2, $3, $4)
    `, [accountId, normalizedAlias, customerId, alias]);
  }
  return { customerId, alias, normalizedAlias };
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

async function readDraft(client: PoolClient, accountId: string, draftId: string) {
  const workspace = await readWorkspace(client, accountId);
  if (workspace.id !== draftId) throw missingDraft();
  return workspace;
}

export async function readHistoricalSales(client: PoolClient, accountId: string, customerIds: readonly string[]) {
  if (!customerIds.length) return [];
  // The sheet carries party_id even when the version snapshot has no embedded partyId.
  const { rows } = await client.query<HistoricalSheet>(`
    SELECT s.trip_id AS "tripId", s.id AS "sheetId", s.party_id AS "customerId", s.reviewed, s.delivery_completed AS "deliveryCompleted",
           t.statuses, t.delivery_edits AS edits, sheet.customer,
           to_char(issued.saved_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "issuedAt"
    FROM dispatch.sheets s
    JOIN dispatch.trips t ON t.account_id = s.account_id AND t.id = s.trip_id
    JOIN dispatch.trip_versions issued ON issued.account_id = s.account_id
      AND issued.trip_id = s.trip_id AND issued.version = 1
    CROSS JOIN LATERAL (
      SELECT customers FROM dispatch.trip_versions
      WHERE account_id = s.account_id AND trip_id = s.trip_id ORDER BY version DESC LIMIT 1
    ) head
    CROSS JOIN LATERAL jsonb_array_elements(head.customers) AS sheet(customer)
    WHERE s.account_id = $1 AND s.party_id = ANY($2::uuid[]) AND sheet.customer->>'id' = s.id
  `, [accountId, customerIds]);
  return collectHistoricalSales(rows);
}

export async function readCustomerPrices(client: PoolClient, accountId: string,
  customerIds: readonly string[]): Promise<CustomerPriceRecord[]> {
  if (!customerIds.length) return [];
  const { rows } = await client.query<Omit<CustomerPriceRecord, 'priceCents' | 'updatedAt'> & {
    priceCents: string; updatedAt: Date;
  }>(`
    SELECT id, customer_id AS "customerId", catalog_variant_id AS "catalogVariantId",
           normalized_product AS "normalizedProduct", normalized_brand AS "normalizedBrand",
           normalized_spec AS "normalizedSpec", normalized_unit AS "normalizedUnit",
           price_cents AS "priceCents", updated_at AS "updatedAt"
    FROM dispatch.customer_prices
    WHERE account_id = $1 AND customer_id = ANY($2::uuid[])
    ORDER BY updated_at DESC, id
  `, [accountId, customerIds]);
  return rows.map(row => ({ ...row, priceCents: Number(row.priceCents), updatedAt: row.updatedAt.toISOString() }));
}

async function suggestPrices(client: PoolClient, accountId: string, customers: readonly DraftPriceCustomer[]) {
  const requestedIds = [...new Set(customers.flatMap(({ customerId, items }) =>
    customerId && uuidPattern.test(customerId) && items.some(item => item.unitPriceCents === null) ? [customerId] : []))];
  if (!requestedIds.length) {
    return suggestDraftPrices([], customers.map(customer => ({ ...customer, customerId: null })));
  }

  const { rows } = await client.query<{ id: string }>(
    'SELECT id FROM dispatch.parties WHERE account_id = $1 AND id = ANY($2::uuid[])', [accountId, requestedIds]);
  const knownIds = new Set(rows.map(row => row.id));
  const sales = await readHistoricalSales(client, accountId, [...knownIds]);
  return suggestDraftPrices(sales, customers.map(customer =>
    customer.customerId && knownIds.has(customer.customerId) ? customer : { ...customer, customerId: null }));
}

export class MemoryStore {
  constructor(private readonly pool: Pool) {}

  listCustomers(accountId: string): Promise<CustomersListResponse> {
    return readAccount(this.pool, accountId, async client => {
      await requireActiveAccount(client, accountId);
      const { rows } = await client.query<{
        id: string; name: string; aliasCount: number; regularPriceCount: number; lastDeliveredAt: Date | null;
      }>(`
        WITH aliases AS (
          SELECT customer_id, count(*)::int AS count FROM dispatch.customer_aliases
          WHERE account_id = $1 GROUP BY customer_id
        ), prices AS (
          SELECT customer_id, count(*)::int AS count FROM dispatch.customer_prices
          WHERE account_id = $1 GROUP BY customer_id
        ), delivered AS (
          SELECT s.party_id, max(issued.saved_at) AS last_delivered_at
          FROM dispatch.sheets s JOIN dispatch.trip_versions issued
            ON issued.account_id = s.account_id AND issued.trip_id = s.trip_id AND issued.version = 1
          WHERE s.account_id = $1 AND s.delivery_completed GROUP BY s.party_id
        )
        SELECT p.id, p.name, coalesce(aliases.count, 0) AS "aliasCount", coalesce(prices.count, 0) AS "regularPriceCount",
               delivered.last_delivered_at AS "lastDeliveredAt"
        FROM dispatch.parties p LEFT JOIN aliases ON aliases.customer_id = p.id
        LEFT JOIN prices ON prices.customer_id = p.id LEFT JOIN delivered ON delivered.party_id = p.id
        WHERE p.account_id = $1 ORDER BY delivered.last_delivered_at DESC NULLS LAST, p.name, p.id
      `, [accountId]);
      return { customers: rows.map(customer => ({ ...customer, lastDeliveredAt: customer.lastDeliveredAt?.toISOString() ?? null })) };
    });
  }

  createCustomer(accountId: string, value: unknown): Promise<CreateCustomerResponse> {
    const { requestId, name, aliases = [] } = readCommand(value);
    if (!validSheetKey(name) || !normalizeMemoryText(name)) {
      throw new HttpError(400, 'invalid_customer_name', '请输入有效的客户名称');
    }
    if (!Array.isArray(aliases) || aliases.length > 20) {
      throw new HttpError(400, 'invalid_customer_alias', '请提供有效的客户简称，最多 20 条');
    }
    const initialAliases = Array.from(aliases, readCustomerAlias);
    const normalizedName = normalizeMemoryText(name);
    return writeAccount(this.pool, accountId, requestId, { action: 'create-customer', name, aliases }, async client => {
      const customers = await readParties(client, accountId);
      if (customers.some(entry => normalizeMemoryText(entry.name) === normalizedName)) {
        throw new HttpError(409, 'customer_already_exists', '已有同名熟客，请直接打开维护');
      }
      const customer = { id: randomUUID(), name };
      await client.query('INSERT INTO dispatch.parties (account_id, id, name) VALUES ($1, $2, $3)', [accountId, customer.id, name]);
      const nextCustomers = [...customers, customer];
      const savedAliases: CustomerAlias[] = [];
      const seen = new Set([normalizedName]);
      for (const entry of initialAliases) {
        if (seen.has(entry.normalizedAlias)) continue;
        savedAliases.push(await writeAlias(client, accountId, {
          ...entry, customerId: customer.id, allowRebind: false, allowCanonicalConflict: false,
        }, nextCustomers));
        seen.add(entry.normalizedAlias);
      }
      return { customer, aliases: savedAliases };
    });
  }

  customerDetail(accountId: string, customerId: string): Promise<CustomerDetailResponse> {
    readId(customerId, '客户编号');
    return readAccount(this.pool, accountId, async client => {
      await requireActiveAccount(client, accountId);
      const customer = await readCustomer(client, accountId, customerId);
      const { rows: aliases } = await client.query<Pick<CustomerAlias, 'alias' | 'normalizedAlias'>>(`
        SELECT alias, normalized_alias AS "normalizedAlias" FROM dispatch.customer_aliases
        WHERE account_id = $1 AND customer_id = $2 ORDER BY normalized_alias
      `, [accountId, customerId]);
      const prices = await readCustomerPrices(client, accountId, [customerId]);
      const catalog = new Map((await loadCatalog(client, accountId)).map(variant => [variant.variantId, variant]));
      const regularPrices = prices.map(price => {
        const { id, catalogVariantId, priceCents, updatedAt } = price;
        const current = catalogVariantId ? catalog.get(catalogVariantId) : undefined;
        const key = current && customerPriceKey({ ...current, unit: current.unit ?? '' });
        const variant = key && key.normalizedProduct === price.normalizedProduct && key.normalizedBrand === price.normalizedBrand
          && key.normalizedSpec === price.normalizedSpec && key.normalizedUnit === price.normalizedUnit ? current : undefined;
        return { id, catalogVariantId, priceCents, updatedAt,
          product: variant?.product ?? price.normalizedProduct, brand: variant?.brand ?? price.normalizedBrand,
          specification: variant?.specification ?? price.normalizedSpec, unit: variant?.unit ?? price.normalizedUnit,
          catalogPriceCents: variant?.priceCents ?? null, catalogStatus: variant?.status ?? null };
      });
      const sales = (await readHistoricalSales(client, accountId, [customerId]))
        .filter(sale => sale.deliveryCompleted && (sale.receivedQuantity ?? 0) > 0 && sale.unitPriceCents !== null)
        .sort((a, b) => compareText(b.issuedAt, a.issuedAt) || compareText(b.tripId, a.tripId) || b.linePosition - a.linePosition);
      const seen = new Set<string>();
      const recentHistory = [];
      for (const { productName, brand, spec, unit, unitPriceCents, issuedAt, catalogVariantId = null } of sales) {
        if (unitPriceCents === null) continue;
        const key = catalogVariantId || JSON.stringify([productName, brand, spec, unit]);
        if (seen.has(key)) continue;
        seen.add(key);
        recentHistory.push({ productName, brand, spec, unit, unitPriceCents, issuedAt, catalogVariantId });
        if (recentHistory.length === 30) break;
      }
      return { customer, aliases, regularPrices, recentHistory };
    });
  }

  async addCustomerAlias(accountId: string, customerId: string, value: unknown) {
    readId(customerId, '客户编号');
    return { alias: await this.bindCustomerAlias(accountId, isObject(value) ? { ...value, customerId } : value) };
  }

  upsertCustomerPrice(accountId: string, customerId: string, value: unknown) {
    readId(customerId, '客户编号');
    const body = readCommand(value);
    const { requestId, unitPriceCents } = body;
    if (typeof unitPriceCents !== 'number' || !Number.isSafeInteger(unitPriceCents) || unitPriceCents < 1) {
      throw invalidCustomerPrice();
    }
    const target = body.catalogVariantId === undefined
      ? { catalogVariantId: null, item: readExternalPriceItem(body) }
      : { catalogVariantId: readId(body.catalogVariantId, '货品规格编号') };
    const snapshot = target.catalogVariantId === null ? [] : readCatalogPriceSnapshot(body);
    const command = { action: 'upsert-customer-price', customerId, ...target, unitPriceCents,
      ...(snapshot.length ? { snapshot } : {}) };
    return writeAccount(this.pool, accountId, requestId, command, async client => {
      await readCustomer(client, accountId, customerId);
      const { catalogVariantId } = target;
      let item;
      if (catalogVariantId === null) {
        item = target.item;
      } else {
        const variant = (await loadCatalog(client, accountId)).find(entry => entry.variantId === catalogVariantId);
        if (!variant) throw new HttpError(404, 'catalog_variant_not_found', '未找到本账号的货品规格');
        const current = customerPriceKey({ ...variant, unit: variant.unit ?? '' });
        if (snapshot.some(([key, expected]) => current[key] !== expected)) {
          throw new HttpError(409, 'catalog_variant_changed', '该货品在货品库中的规格或单位已变更，请按最新规格重新定价');
        }
        if (variant.unit === null) {
          throw new HttpError(400, 'missing_unit_for_customer_price', '该货品规格未标计价单位，请先补单位或按库外货品定价');
        }
        const { product, brand, specification, unit } = variant;
        item = { product, brand, specification, unit };
      }
      const key = customerPriceKey(item);
      if (!key.normalizedProduct || !key.normalizedUnit) throw invalidCustomerPrice();
      const { id, updatedAt } = await saveCustomerPrice(client, accountId, customerId, catalogVariantId, key, unitPriceCents);
      return { price: { id, customerId, catalogVariantId, ...item, priceCents: unitPriceCents, updatedAt: updatedAt.toISOString() } };
    });
  }

  deleteCustomerPrice(accountId: string, customerId: string, priceId: string, requestId: string) {
    readId(customerId, '客户编号');
    readId(priceId, '价格编号');
    readCommand({ requestId });
    return writeAccount(this.pool, accountId, requestId, { action: 'delete-customer-price', customerId, priceId }, async client => {
      await readCustomer(client, accountId, customerId);
      const { rowCount } = await client.query(`
        DELETE FROM dispatch.customer_prices WHERE account_id = $1 AND customer_id = $2 AND id = $3 RETURNING id
      `, [accountId, customerId, priceId]);
      return { removed: Boolean(rowCount), id: priceId };
    });
  }

  customerDirectory(accountId: string): Promise<CustomerDirectory> {
    return readAccount(this.pool, accountId, client => readDirectory(client, accountId));
  }

  listCustomerAliases(accountId: string): Promise<CustomerAlias[]> {
    return readAccount(this.pool, accountId, client => readAliases(client, accountId));
  }

  aliasList(accountId: string): Promise<AliasListResponse> {
    return readAccount(this.pool, accountId, async client => {
      const aliases = await readAliases(client, accountId);
      const customers = await readParties(client, accountId);
      const names = new Map(customers.map(customer => [customer.id, customer.name]));
      return { aliases: aliases.map(alias => ({
        alias: alias.alias, normalizedAlias: alias.normalizedAlias, customerId: alias.customerId,
        canonicalName: names.get(alias.customerId) ?? '',
      })).sort((left, right) => compareText(left.canonicalName, right.canonicalName)
        || compareText(left.normalizedAlias, right.normalizedAlias)) };
    });
  }

  async resolveCustomerMention(accountId: string, rawInput: string) {
    return resolveCustomerMention(await this.customerDirectory(accountId), rawInput);
  }

  suggestDraftCustomers(accountId: string, draftId: string) {
    return readAccount(this.pool, accountId, async client => {
      const draft = await readDraft(client, accountId, draftId);
      const directory = await readDirectory(client, accountId);
      return { draftId, revision: draft.revision, suggestions: suggestDraftCustomerMentions(draft.customers, directory) };
    });
  }

  agentMemory(accountId: string, draftId: string): Promise<AgentMemoryResponse> {
    return readAccount(this.pool, accountId, async client => {
      const workspace = await readDraft(client, accountId, draftId);
      const directory = await readDirectory(client, accountId);
      const draft = workspaceDraft(workspace);
      const confirmed = workspace.currentTripId === draftId;
      const catalog = await loadCatalog(client, accountId);
      const byVariant = new Map(catalog.map(variant => [variant.variantId, variant]));
      return {
        catalogSummary: summarizeCatalog(catalog),
        catalogChoices: confirmed ? [] : suggestCatalogChoices(draft, catalog),
        catalogPrices: confirmed ? [] : draft.customers.flatMap(customer => customer.items.flatMap(item => {
          const variant = item.catalogVariantId && byVariant.get(item.catalogVariantId);
          return variant ? [{ draftCustomerId: customer.id, lineId: item.id, variantId: variant.variantId,
            priceCents: variant.priceCents, unit: variant.unit, status: variant.status }] : [];
        })),
        draftId, revision: workspace.revision, confirmed,
        customers: directory.customers.map(({ id, name }) => ({ id, name })),
        aliases: directory.aliases.map(({ customerId, alias, normalizedAlias }) => ({ customerId, alias, normalizedAlias })),
        mentions: confirmed ? [] : suggestDraftCustomerMentions(draft.customers, directory),
        prices: confirmed ? [] : await suggestPrices(client, accountId, draftCustomersForPriceSuggestions(draft.customers)),
      };
    });
  }

  async chooseDraftCustomer(accountId: string, value: unknown): Promise<CustomerChoiceResult> {
    const input = readCustomerChoice(value);
    const { requestId, draftId, revision, draftCustomerId, choice } = input;
    const command = { action: 'agent-customer-choice', draftId, revision, draftCustomerId, choice,
      customerId: input.customerId, remember: input.remember, spoken: input.spoken, merge: input.merge };
    return writeAccount(this.pool, accountId, requestId, command, async (client, workspace) => {
      checkDraft(workspace, draftId, revision, true);
      const running = await client.query(
        "SELECT 1 FROM dispatch.agent_turns WHERE account_id = $1 AND status = 'running'", [accountId]);
      if (running.rowCount) throw new HttpError(429, 'agent_busy', '助手正在处理上一条消息，请稍后再选。');
      const draft = workspaceDraft(workspace);
      const customer = draft.customers.find(entry => entry.id === draftCustomerId);
      if (!customer) throw new HttpError(404, 'draft_customer_not_found', '未找到订单本里的这位客户');
      const customers = await readParties(client, accountId);
      const alreadyLinked = typeof customer.partyId === 'string';
      let remembered: boolean | null = null;
      let rememberIssue: 'name_conflict' | undefined;
      let pricedCustomer = customer;

      if (choice === 'existing') {
        if (alreadyLinked) throw new HttpError(409, 'customer_already_linked', '这位客户已关联熟客');
        const customerId = input.customerId!;
        const party = customers.find(entry => entry.id === customerId);
        if (!party) throw customerNotFound();
        const spoken = customer.customer.trim();
        const sibling = draft.customers.find(entry => entry !== customer && entry.partyId === party.id);
        const overlap = sibling ? overlappingItems(sibling, customer) : [];
        if (overlap.length && !input.merge) {
          const names = [...new Set(overlap.map(item => item.product.trim()))].slice(0, 3).join('、');
          throw new HttpError(409, 'customer_merge_review', `「${party.name}」已有同款或相似明细（${names}），请选择如何合并。`);
        }
        if (!overlap.length && input.merge) {
          throw new HttpError(409, 'draft_changed', '待合并的明细已变化，请核对订单本后重新选择。');
        }
        if (sibling) {
          const items = input.merge === 'keep_existing' ? customer.items.filter(item => !overlap.includes(item)) : customer.items;
          sibling.items.push(...items);
          const sourceMaterialIds = mergeSourceMaterialIds(sibling.sourceMaterialIds, customer.sourceMaterialIds);
          if (sourceMaterialIds) sibling.sourceMaterialIds = sourceMaterialIds;
          else delete sibling.sourceMaterialIds;
          const keptIds = new Set(sibling.items.map(item => item.id));
          const pendingConflicts = mergePendingConflicts(sibling.pendingConflicts, customer.pendingConflicts)
            ?.filter(conflict => keptIds.has(conflict.lineId));
          if (pendingConflicts?.length) sibling.pendingConflicts = pendingConflicts;
          else delete sibling.pendingConflicts;
          pricedCustomer = sibling;
          draft.customers = draft.customers.filter(entry => entry !== customer);
        } else {
          customer.customer = party.name;
          customer.partyId = party.id;
        }
        const normalizedAlias = normalizeMemoryText(spoken);
        const canonical = normalizedAlias === normalizeMemoryText(party.name);
        const staleAlias = input.remember && canonical ? await findAlias(client, accountId, normalizedAlias) : undefined;
        if (input.remember && normalizedAlias && (!canonical || (staleAlias && staleAlias.customerId !== party.id))) {
          try {
            await writeAlias(client, accountId, {
              alias: spoken, normalizedAlias, customerId: party.id,
              allowRebind: true, allowCanonicalConflict: false,
            }, customers);
            remembered = true;
          } catch (error) {
            if (!(error instanceof HttpError) || error.code !== 'customer_name_conflict') throw error;
            remembered = false;
            rememberIssue = 'name_conflict';
          }
        }
      } else if (choice === 'new') {
        if (alreadyLinked) throw new HttpError(409, 'customer_already_linked', '这位客户已关联熟客');
        if (!customer.customer.trim()) throw new HttpError(400, 'invalid_customer_choice', '请先填写客户名称');
        customer.partyId = null;
      } else {
        if (!alreadyLinked) throw new HttpError(409, 'customer_not_linked', '这位客户还没有关联熟客');
        customer.customer = input.spoken!;
        delete customer.partyId;
      }

      const priceUpdates: CatalogPriceUpdate[] = [];
      if (choice === 'existing' || choice === 'unlink') {
        const catalog = await loadCatalog(client, accountId);
        const sales = choice === 'existing' && catalog.length
          ? await readHistoricalSales(client, accountId, [input.customerId!]) : [];
        const customerPrices = choice === 'existing' ? await readCustomerPrices(client, accountId, [input.customerId!]) : [];
        pricedCustomer.items = pricedCustomer.items.map(item => {
          let updated = item;
          if (choice === 'existing' && !isUngroundedUnitMismatch(item)
            && (item.priceSource === 'catalog' || item.priceSource === 'customer_history'
              || item.priceSource === 'customer_price' || (!item.price && !item.priceSource))) {
            const match = disambiguateCatalogMatch(item, matchCatalogItem(item, catalog), input.customerId, sales, customerPrices);
            const next = resolveCatalogAutoPrice(item, match, input.customerId, sales, customerPrices);
            if (item.catalogVariantId || next.priceSource === 'customer_price'
              || (match.status === 'active' && match.customerDisambiguated)) updated = next;
          } else if (choice === 'unlink' && (item.priceSource === 'customer_history' || item.priceSource === 'customer_price')) {
            updated = resolveCatalogAutoPrice(item, matchCatalogItem(item, catalog));
          }
          const update = updated === item ? null : catalogPriceUpdate(pricedCustomer, item, updated);
          if (update) priceUpdates.push(update);
          return updated;
        });
      }

      const { draft: saved } = readSaveDraft(draftId, { ...draft, revision, requestId });
      const nextRevision = revision + 1;
      await client.query('UPDATE dispatch.workspaces SET draft_revision = $2, draft_customers = $3 WHERE account_id = $1',
        [accountId, nextRevision, JSON.stringify(saved.customers)]);
      await client.query(`INSERT INTO dispatch.agent_events (account_id, draft_id, kind, payload)
        VALUES ($1, $2, 'card', $3)`, [accountId, draftId,
        JSON.stringify({ action: 'customer-choice', choice, remembered, merge: input.merge,
          ...(priceUpdates.length ? { priceUpdates } : {}) })]);
      return { revision: nextRevision, remembered, ...(rememberIssue ? { rememberIssue } : {}),
        ...(priceUpdates.length ? { priceUpdates } : {}) };
    });
  }

  async setCustomerPrice(accountId: string, value: unknown) {
    const { requestId, draftId, revision } = readPreviewInput(value);
    const { draftCustomerId, lineId, unitPriceCents, rememberRegular = false, forgetRegular = false } = value as Record<string, unknown>;
    if (!validSheetKey(draftCustomerId) || !validSheetKey(lineId) || typeof unitPriceCents !== 'number'
      || !Number.isSafeInteger(unitPriceCents) || unitPriceCents < 1 || typeof rememberRegular !== 'boolean'
      || typeof forgetRegular !== 'boolean' || (rememberRegular && forgetRegular)) {
      throw new HttpError(400, 'invalid_customer_price', '请提供有效的单价和熟客价操作');
    }
    const command = { action: 'customer-price', draftId, revision, draftCustomerId, lineId,
      unitPriceCents, rememberRegular, forgetRegular };
    return writeAccount(this.pool, accountId, requestId, command, async (client, workspace) => {
      checkDraft(workspace, draftId, revision, true);
      const running = await client.query(
        "SELECT 1 FROM dispatch.agent_turns WHERE account_id = $1 AND status = 'running'", [accountId]);
      if (running.rowCount) throw new HttpError(429, 'agent_busy', '助手正在处理上一条消息，请稍后再改价。');
      const draft = workspaceDraft(workspace);
      const customer = draft.customers.find(entry => entry.id === draftCustomerId);
      const item = customer?.items.find(entry => entry.id === lineId);
      if (!customer || !item?.product.trim()) throw new HttpError(404, 'draft_line_not_found', '未找到订单本里的这条明细');
      if (rememberRegular && (typeof customer.partyId !== 'string'
        || !(await client.query('SELECT 1 FROM dispatch.parties WHERE account_id = $1 AND id = $2',
          [accountId, customer.partyId])).rowCount)) {
        throw new HttpError(409, 'customer_not_linked', '请先将这位客户关联为熟客，再记住熟客价');
      }
      const loadedVariant = (rememberRegular || forgetRegular) && item.catalogVariantId
        ? (await loadCatalog(client, accountId)).find(entry => entry.variantId === item.catalogVariantId) : undefined;
      const itemKey = customerPriceKey(item);
      // 后台可能沿用规格编号却改了单位或规格；只有草稿行与当前规格完全一致时才能把熟客价绑到该规格。
      const variantKey = loadedVariant ? customerPriceKey({ ...loadedVariant, unit: loadedVariant.unit ?? '' }) : undefined;
      const variant = loadedVariant && variantKey
        && itemKey.normalizedUnit === variantKey.normalizedUnit
        && itemKey.normalizedSpec === variantKey.normalizedSpec
        && itemKey.normalizedProduct === variantKey.normalizedProduct
        && itemKey.normalizedBrand === variantKey.normalizedBrand ? loadedVariant : undefined;
      const key = variant && variantKey ? variantKey : itemKey;
      const identity = [key.normalizedProduct, key.normalizedBrand, key.normalizedSpec, key.normalizedUnit];
      let forgotten = false;
      if (rememberRegular) {
        if (!key.normalizedUnit) throw new HttpError(400, 'missing_unit_for_customer_price', '请先填写计价单位，再记住熟客价');
        if (!key.normalizedProduct) throw new HttpError(400, 'invalid_customer_price', '请先填写有效的货品名称');
        await saveCustomerPrice(client, accountId, customer.partyId!, variant?.variantId ?? null, key, unitPriceCents);
      } else if (forgetRegular && typeof customer.partyId === 'string') {
        const result = await client.query(`
          DELETE FROM dispatch.customer_prices WHERE account_id = $1 AND customer_id = $2
            AND (catalog_variant_id = $3 OR (catalog_variant_id IS NULL AND normalized_product = $4
              AND normalized_brand = $5 AND normalized_spec = $6 AND normalized_unit = $7))
        `, [accountId, customer.partyId, variant?.variantId ?? null, ...identity]);
        forgotten = Boolean(result.rowCount);
      }

      const before = { ...item };
      item.price = money(unitPriceCents);
      const restoresCatalog = forgetRegular && variant?.status === 'active' && variant.unit === catalogKey(item.unit)
        && variant.priceCents === unitPriceCents;
      item.priceSource = rememberRegular ? 'customer_price'
        : restoresCatalog ? 'catalog' : 'manual';
      const previousHints = item.priceHint?.split(' · ') ?? [];
      const warnings = previousHints.filter(hint => /^原报「.+」已按「.+」匹配$/.test(hint));
      if ((variant?.status === 'discontinued' || item.catalogStatus === 'discontinued')
        || previousHints.some(hint => hint.startsWith('已下架'))) warnings.unshift('已下架，请核实库存');
      item.priceHint = warnings.join(' · ') || null;
      delete item.referencePrices;

      const { draft: saved } = readSaveDraft(draftId, { ...draft, revision, requestId });
      const nextRevision = revision + 1;
      const update = catalogPriceUpdate(customer, before, item);
      const priceUpdates = update ? [update] : [];
      const result = { revision: nextRevision, item, remembered: rememberRegular, ...(forgotten ? { forgotten: true } : {}),
        priceUpdates };
      await client.query('UPDATE dispatch.workspaces SET draft_revision = $2, draft_customers = $3 WHERE account_id = $1',
        [accountId, nextRevision, JSON.stringify(saved.customers)]);
      await client.query(`INSERT INTO dispatch.agent_events (account_id, draft_id, kind, payload)
        VALUES ($1, $2, 'card', $3)`, [accountId, draftId, JSON.stringify({
        action: 'customer-price', draftCustomerId, lineId, remembered: rememberRegular, ...(forgotten ? { forgotten: true } : {}),
        priceUpdates,
      })]);
      return result;
    });
  }

  async adoptDraftPrices(accountId: string, value: unknown): Promise<{ revision: number; adopted: number }> {
    const { requestId, draftId, revision, lines } = readPriceAdoptInput(value);
    const command = { action: 'agent-price-adopt', draftId, revision, lines };
    return writeAccount(this.pool, accountId, requestId, command, async (client, workspace) => {
      checkDraft(workspace, draftId, revision, true);
      const running = await client.query(
        "SELECT 1 FROM dispatch.agent_turns WHERE account_id = $1 AND status = 'running'", [accountId]);
      if (running.rowCount) throw new HttpError(429, 'agent_busy', '助手正在处理上一条消息，请稍后再选。');
      const draft = workspaceDraft(workspace);
      const suggestions = await suggestPrices(client, accountId, draftCustomersForPriceSuggestions(draft.customers));
      const byLine = new Map(suggestions.map(suggestion =>
        [`${suggestion.draftCustomerId}\u0000${suggestion.lineId}`, suggestion]));
      for (const line of lines) {
        const suggestion = byLine.get(`${line.draftCustomerId}\u0000${line.lineId}`);
        if (!suggestion || suggestion.status === 'unresolved_customer') throw priceSuggestionChanged();
        const customer = draft.customers.find(entry => entry.id === line.draftCustomerId);
        const item = customer?.items.find(entry => entry.id === line.lineId);
        if (!item) throw priceSuggestionChanged();
        const previous = { ...item };
        if (suggestion.status === 'exact_match' || suggestion.status === 'unique_variant_match') {
          const accepted = suggestion.unitPriceCents === line.unitPriceCents
            || suggestion.previousDistinctPrice?.unitPriceCents === line.unitPriceCents;
          if (!accepted || line.variant) throw priceNotSuggested();
          item.price = money(line.unitPriceCents);
          if (suggestion.status === 'unique_variant_match') {
            fillEmptyVariant(item, suggestion.brand, suggestion.spec);
          }
        } else if (suggestion.status === 'ambiguous_variants') {
          const variant = line.variant;
          const match = variant && suggestion.candidates.find(candidate =>
            candidate.brand === variant.brand && candidate.spec === variant.spec
            && candidate.unitPriceCents === line.unitPriceCents);
          if (!match) throw priceNotSuggested();
          item.price = money(line.unitPriceCents);
          fillEmptyVariant(item, match.brand, match.spec);
        } else {
          throw priceNotSuggested();
        }
        if (itemIdentityChanged(item, previous)) clearCatalogIdentity(item);
        item.priceSource = 'customer_history';
      }
      const { draft: saved } = readSaveDraft(draftId, { ...draft, revision, requestId });
      const nextRevision = revision + 1;
      await client.query('UPDATE dispatch.workspaces SET draft_revision = $2, draft_customers = $3 WHERE account_id = $1',
        [accountId, nextRevision, JSON.stringify(saved.customers)]);
      await client.query(`INSERT INTO dispatch.agent_events (account_id, draft_id, kind, payload)
        VALUES ($1, $2, 'card', $3)`, [accountId, draftId,
        JSON.stringify({ action: 'price-adopt', count: lines.length })]);
      return { revision: nextRevision, adopted: lines.length };
    });
  }

  async bindCustomerAlias(accountId: string, value: unknown): Promise<CustomerAlias> {
    const input = readCommand(value);
    const { requestId } = input;
    const { alias, normalizedAlias } = readCustomerAlias(input.alias);
    const customerId = readId(input.customerId, '客户编号');
    const allowRebind = input.allowRebind === true;
    const allowCanonicalConflict = input.allowCanonicalConflict === true;
    const command = { action: 'bind-customer-alias', alias, customerId, allowRebind, allowCanonicalConflict };
    return writeAccount(this.pool, accountId, requestId, command, async client => {
      const customers = await readParties(client, accountId);
      if (!customers.some(customer => customer.id === customerId)) throw customerNotFound();
      return writeAlias(client, accountId, { alias, normalizedAlias, customerId, allowRebind, allowCanonicalConflict }, customers);
    });
  }

  async unbindCustomerAlias(accountId: string, input: unknown): Promise<{ removed: CustomerAlias | null }> {
    const { requestId, alias: rawAlias } = readCommand(input);
    const { alias, normalizedAlias } = readCustomerAlias(rawAlias);
    return writeAccount(this.pool, accountId, requestId, { action: 'unbind-customer-alias', alias }, async client => {
      const { rows: [removed] } = await client.query<CustomerAlias>(`
        DELETE FROM dispatch.customer_aliases WHERE account_id = $1 AND normalized_alias = $2
        RETURNING customer_id AS "customerId", alias, normalized_alias AS "normalizedAlias"
      `, [accountId, normalizedAlias]);
      return { removed: removed ?? null };
    });
  }

  async lookupHistoricalPrice(accountId: string, customerId: string, product: ProductMention) {
    const id = readId(customerId, '客户编号');
    return readAccount(this.pool, accountId, async client =>
      lookupHistoricalPrice(await readHistoricalSales(client, accountId, [id]), id, product));
  }

  suggestCustomerPrices(accountId: string, customers: readonly DraftPriceCustomer[]) {
    return readAccount(this.pool, accountId, client => suggestPrices(client, accountId, customers));
  }

  suggestDraftPrices(accountId: string, draftId: string) {
    return readAccount(this.pool, accountId, async client => {
      const draft = await readDraft(client, accountId, draftId);
      const customers = draftCustomersForPriceSuggestions(draft.customers);
      return { draftId, revision: draft.revision, suggestions: await suggestPrices(client, accountId, customers) };
    });
  }
}
