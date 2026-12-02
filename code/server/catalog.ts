import { createHash, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import {
  catalogKey, disambiguateCatalogMatch, matchCatalogChoice, matchCatalogItem, modifierStems, normalizeCatalogSpec,
  parseCatalogCsv, parseSpecTokens, quotedLinePrices, resolveCatalogAutoPrice, sameUnitTier,
  type CatalogMatch, type CatalogRow, type CatalogVariant,
} from '../miniprogram/core/catalog';
import { money, nullablePrice, yuanToCents, type ItemInput } from '../miniprogram/core/orders';
import { toPinyinTokens } from '../miniprogram/core/pinyin';
import { spokenNumbers } from '../miniprogram/core/spoken-numbers';
import type { CustomerDraft, TripDraft } from '../miniprogram/core/trips';
import { readAccount, requireActiveAccount, workspaceDraft, writeAccount } from './account-workspace';
import { clipDecisions, type ControlDecision } from './agent/decisions';
import { checkDraft } from './agent/store';
import { setAccount, transaction } from './database';
import { itemIdentityChanged } from './draft-input';
import { HttpError } from './http-error';
import { readCustomerPrices, readDirectory, readHistoricalSales } from './memory';
import { readId, readPreviewInput, uuidPattern, validSheetKey } from './request-input';

export type CatalogPriceUpdate = {
  draftCustomerId: string;
  lineId: string;
  product: string;
  beforePrice: string | null;
  beforeSource: ItemInput['priceSource'];
  price: string | null;
  priceSource: ItemInput['priceSource'];
  text: string;
};

export function catalogPriceUpdate(customer: CustomerDraft, before: ItemInput, item: ItemInput): CatalogPriceUpdate | null {
  if (nullablePrice(before.price) === item.price && (before.priceSource ?? null) === item.priceSource) return null;
  const labels = { catalog: '库内价', customer_history: '熟客价', customer_price: '熟客价', spoken: '原话价', manual: '手改价' };
  const describe = (line: ItemInput) => line.price ? `${line.priceSource ? labels[line.priceSource] + ' ' : ''}¥${line.price}` : '待补价';
  return {
    draftCustomerId: customer.id, lineId: item.id, product: item.product,
    beforePrice: nullablePrice(before.price), beforeSource: before.priceSource ?? null,
    price: item.price, priceSource: item.priceSource ?? null,
    text: `${item.product}：${describe(before)} → ${describe(item)}`,
  };
}

export const brandAliasPrefix = 'brand:';
export const UNGROUNDED_UNIT_HINT = '原话未提到该计价单位，请核对单位后再配价';

export function isUngroundedUnitMismatch(
  item: Pick<ItemInput, 'catalogStatus' | 'catalogVariantId' | 'priceHint'>,
): boolean {
  return (item.catalogStatus === 'unit_mismatch' || item.catalogStatus === 'ambiguous')
    && !item.catalogVariantId
    && Boolean(item.priceHint?.includes(UNGROUNDED_UNIT_HINT));
}

function sameDraftItem(left: ItemInput, right: ItemInput): boolean {
  return left.id === right.id
    && left.product === right.product
    && left.brand === right.brand
    && left.specification === right.specification
    && left.unit === right.unit
    && left.quantity === right.quantity
    && nullablePrice(left.price) === nullablePrice(right.price)
    && (left.priceSource ?? null) === (right.priceSource ?? null)
    && (left.catalogProductId ?? null) === (right.catalogProductId ?? null)
    && (left.catalogVariantId ?? null) === (right.catalogVariantId ?? null)
    && (left.catalogStatus ?? null) === (right.catalogStatus ?? null)
    && (left.priceHint ?? null) === (right.priceHint ?? null)
    && (left.sourceMaterialId ?? null) === (right.sourceMaterialId ?? null);
}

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

export function summarizeCatalog(catalog: readonly CatalogVariant[]) {
  return {
    productCount: new Set(catalog.map(variant => variant.productId)).size,
    variantCount: catalog.length,
    activeVariantCount: catalog.filter(variant => variant.status === 'active').length,
    discontinuedVariantCount: catalog.filter(variant => variant.status === 'discontinued').length,
    missingUnitVariantCount: catalog.filter(variant => variant.unit === null).length,
  };
}

function catalogChoiceCandidates(match: CatalogMatch): CatalogVariant[] {
  if (match.status !== 'ambiguous') return [];
  if (match.matchMethod !== 'similar') return match.candidates;
  // Keep the full candidate pool for memory checks and limit the choices shown on the card.
  const products = new Map<string, CatalogVariant[]>();
  for (const variant of match.candidates) {
    const variants = products.get(variant.productId);
    if (variants) variants.push(variant);
    else if (products.size < 3) products.set(variant.productId, [variant]);
  }
  return [...products.values()].flatMap(variants => variants.slice(0, products.size === 1 ? 6 : 1));
}

export function suggestCatalogChoices(draft: TripDraft, catalog: readonly CatalogVariant[]) {
  if (!catalog.length) return [];
  return draft.customers.flatMap(customer => customer.items.flatMap(item => {
    if (!item.product.trim()) return [];
    const match = matchCatalogItem(item, catalog);
    if (match.status !== 'ambiguous') return [];
    return [{ draftCustomerId: customer.id, lineId: item.id, status: match.status, priceHint: match.hint ?? null,
      candidates: catalogChoiceCandidates(match).map(({ productId, variantId, product, brand, specification, unit, priceCents, status }) =>
        ({ productId, variantId, product, brand, specification, unit, priceCents, status })) }];
  }));
}

function pinyinMentions(source: string) {
  const characters = Array.from(source);
  const sounds = characters.map(char => toPinyinTokens(char)[0]);
  const mentions = new Map<string, string | undefined>();
  return (term: string) => {
    if (!term) return undefined;
    if (source.includes(term)) return term;
    if (mentions.has(term)) return mentions.get(term);
    const tokens = toPinyinTokens(term);
    const offset = (term.match(/\p{Script=Han}/gu)?.length ?? 0) >= 2 && tokens.length === Array.from(term).length
      ? sounds.findIndex((sound, index) => sound === tokens[0] && tokens.every((token, i) => token === sounds[index + i]))
      : -1;
    const mention = offset < 0 ? undefined : characters.slice(offset, offset + tokens.length).join('');
    mentions.set(term, mention);
    return mention;
  };
}

const explicitSalesUnitPattern = /(?:^|[^\d.])(?:\d+|[一二两三四五六七八九十百千万半]+)\s*(?:箱|件|袋|包|盒|板|卷|斤|条|个|瓶|桶|提|排|串|罐|听|支|根|块|片|份|组|套)/;
const explicitWeightUnitPattern = /(?:^|[^\d.])(?:\d+|[一二两三四五六七八九十百千万半]+)\s*(?:公斤|kg)(?![a-z])/i;
const salesUnitsList = ['箱', '件', '袋', '包', '盒', '板', '卷', '斤', '条', '个', '瓶', '桶', '提', '排', '串', '罐', '听', '支', '根', '块', '片', '份', '组', '套', '盘', '只'] as const;
const weightUnitsSet = new Set(['公斤', '千克', 'kg']);

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

type CustomerOwner = 'self' | 'other' | 'both' | 'none';
type CustomerSpan = { start: number; end: number; owner: 'self' | 'other' };
type CustomerGroup = { start: number; end: number; owner: 'self' | 'other' | 'both' };
type ScopedSegment = {
  text: string;
  owner: CustomerOwner;
  explicitOwner: CustomerOwner;
  hasContent: boolean;
};

function mergeCustomerOwner(a: CustomerOwner, b: CustomerOwner): CustomerOwner {
  if (a === 'none') return b;
  if (b === 'none' || a === b) return a;
  return 'both';
}

function hasOrderContent(segment: string, allKnownProductTerms: readonly string[]): boolean {
  if (explicitSalesUnitPattern.test(segment) || explicitWeightUnitPattern.test(segment)) return true;
  if (!allKnownProductTerms.length) return false;
  const key = catalogKey(segment);
  return allKnownProductTerms.some(term => key.includes(term));
}

function findCustomerSpans(
  text: string,
  customerMentions: readonly string[],
  otherCustomerMentions: readonly string[],
): CustomerSpan[] {
  if (!customerMentions.length && !otherCustomerMentions.length) return [];
  const lower = text.normalize('NFKC').toLowerCase();
  const expand = (terms: readonly string[]) => [...new Set(
    terms.flatMap(term => {
      const norm = term.normalize('NFKC').trim().toLowerCase();
      if (!norm) return [];
      const compact = norm.replace(/\s+/g, '');
      return compact && compact !== norm ? [norm, compact] : [norm];
    }),
  )];
  const selfTerms = expand(customerMentions);
  const selfSet = new Set(selfTerms);
  const otherTerms = expand(otherCustomerMentions).filter(term => !selfSet.has(term));
  const raw: CustomerSpan[] = [];
  const scan = (terms: readonly string[], owner: 'self' | 'other') => {
    for (const term of terms) {
      let from = 0;
      while (from < lower.length) {
        const at = lower.indexOf(term, from);
        if (at < 0) break;
        raw.push({ start: at, end: at + term.length, owner });
        from = at + term.length;
      }
    }
  };
  scan(selfTerms, 'self');
  scan(otherTerms, 'other');
  if (!raw.length) return [];
  raw.sort((a, b) => a.start - b.start || (b.end - b.start) - (a.end - a.start) || (a.owner === 'self' ? -1 : 1));
  const kept: CustomerSpan[] = [];
  for (const span of raw) {
    if (kept.some(prev => span.start < prev.end && prev.start < span.end)) continue;
    kept.push(span);
  }
  return kept;
}

function splitClauseByCustomers(
  clause: string,
  customerMentions: readonly string[],
  otherCustomerMentions: readonly string[],
  allKnownProductTerms: readonly string[],
): ScopedSegment[] {
  const normalizedClause = clause.normalize('NFKC');
  const spans = findCustomerSpans(normalizedClause, customerMentions, otherCustomerMentions);
  if (!spans.length) {
    return [{
      text: normalizedClause,
      owner: 'none',
      explicitOwner: 'none',
      hasContent: hasOrderContent(normalizedClause, allKnownProductTerms),
    }];
  }

  // 相邻客户之间没有任何货品或数量表述时（如「甲店和乙店各要春卷 2 袋」），合并为共同归属。
  const groups: CustomerGroup[] = [];
  for (const span of spans) {
    const prev = groups[groups.length - 1];
    if (prev && !hasOrderContent(normalizedClause.slice(prev.end, span.start), allKnownProductTerms)) {
      prev.end = span.end;
      prev.owner = mergeCustomerOwner(prev.owner, span.owner) as CustomerGroup['owner'];
    } else {
      groups.push({ start: span.start, end: span.end, owner: span.owner });
    }
  }

  const first = groups[0];
  const last = groups[groups.length - 1];
  const beforeFirst = normalizedClause.slice(0, first.start);
  const afterLast = normalizedClause.slice(last.end);
  const beforeFirstHasContent = hasOrderContent(beforeFirst, allKnownProductTerms);
  const afterLastHasContent = hasOrderContent(afterLast, allKnownProductTerms);

  if (beforeFirstHasContent && !afterLastHasContent) {
    return groups.map((group, index) => {
      const start = index === 0 ? 0 : groups[index - 1].end;
      const end = index === groups.length - 1 ? normalizedClause.length : group.end;
      const text = normalizedClause.slice(start, end);
      return {
        text,
        owner: group.owner,
        explicitOwner: group.owner,
        hasContent: hasOrderContent(text, allKnownProductTerms),
      };
    });
  }

  const segments: ScopedSegment[] = [];
  if (beforeFirstHasContent) {
    segments.push({ text: beforeFirst, owner: 'none', explicitOwner: 'none', hasContent: true });
  }
  for (let i = 0; i < groups.length; i++) {
    const start = i === 0 && !beforeFirstHasContent ? 0 : groups[i].start;
    const end = i === groups.length - 1 ? normalizedClause.length : groups[i + 1].start;
    const text = normalizedClause.slice(start, end);
    segments.push({
      text,
      owner: groups[i].owner,
      explicitOwner: groups[i].owner,
      hasContent: hasOrderContent(text, allKnownProductTerms),
    });
  }
  return segments;
}

type TokenizedSentence = {
  precededBySemicolon: boolean;
  segments: ScopedSegment[];
};

function tokenizeSentencesByCustomer(
  rawSource: string,
  customerMentions: readonly string[],
  otherCustomerMentions: readonly string[],
  allKnownProductTerms: readonly string[],
): TokenizedSentence[] {
  const rawParts = rawSource.split(/([。；;\n！？!?]+)/);
  const sentenceEntries: { text: string; precededBySemicolon: boolean }[] = [];
  let pendingSep = '';
  for (let idx = 0; idx < rawParts.length; idx++) {
    if (idx % 2 === 1) {
      pendingSep += rawParts[idx];
      continue;
    }
    const text = rawParts[idx].trim();
    if (!text) continue;
    const precededBySemicolon = sentenceEntries.length > 0
      && /[；;]/.test(pendingSep)
      && !/[。\n！？!?]/.test(pendingSep);
    sentenceEntries.push({ text, precededBySemicolon });
    pendingSep = '';
  }
  let activeOwner: CustomerOwner = 'none';
  return sentenceEntries.map(({ text: sentence, precededBySemicolon }) => {
    let pendingBare = false;
    const rawClauses = sentence.split(/[，,、]+/).map(part => part.trim()).filter(Boolean);
    const flat = rawClauses.flatMap(clause =>
      splitClauseByCustomers(clause, customerMentions, otherCustomerMentions, allKnownProductTerms));
    const segments = flat.map(segment => {
      let owner: CustomerOwner;
      if (segment.explicitOwner !== 'none') {
        owner = pendingBare ? mergeCustomerOwner(activeOwner, segment.explicitOwner) : segment.explicitOwner;
        activeOwner = owner;
        pendingBare = !segment.hasContent;
      } else {
        owner = activeOwner;
        if (segment.hasContent) pendingBare = false;
      }
      return { ...segment, owner };
    });
    return { precededBySemicolon, segments };
  });
}

function selectCustomerScoped<T extends { owner: CustomerOwner }>(items: readonly T[]): T[] {
  const own = items.filter(item => item.owner === 'self' || item.owner === 'both');
  if (own.length) return own;
  return items.filter(item => item.owner !== 'other');
}

function customerFallbackScopes(
  rawSource: string,
  customerMentions: readonly string[],
  otherCustomerMentions: readonly string[],
  allKnownProductTerms: readonly string[],
): string[] {
  if (!otherCustomerMentions.length) return [rawSource];
  const segments = tokenizeSentencesByCustomer(rawSource, customerMentions, otherCustomerMentions, allKnownProductTerms)
    .flatMap(sentence => sentence.segments);
  return selectCustomerScoped(segments).map(segment => segment.text);
}

type SpecClauseScope = {
  specQualifiedSelfMentions?: readonly string[];
  selfSpecTokens?: readonly string[];
  otherSpecGroups?: readonly (readonly string[])[];
  hasDifferentSpecPeer?: boolean;
};

function sameProductForSpec(
  a: Pick<ItemInput, 'product' | 'brand'>,
  b: Pick<ItemInput, 'product' | 'brand'>,
): boolean {
  const prodA = catalogKey(a.product);
  const prodB = catalogKey(b.product);
  if (!prodA || !prodB) return false;
  if (prodA === prodB) return true;
  const fullA = catalogKey(a.brand + a.product);
  const fullB = catalogKey(b.brand + b.product);
  return fullA === prodB || fullB === prodA || (Boolean(fullA) && fullA === fullB);
}

function specTokenList(specification: string): string[] {
  const normalized = normalizeCatalogSpec(specification);
  if (!normalized) return [];
  const parsed = parseSpecTokens(normalized);
  if (parsed.tokens.length) return parsed.tokens;
  const key = catalogKey(normalized);
  return key ? [key] : [];
}

function specTermsOf(specification: string): string[] {
  const normalized = normalizeCatalogSpec(specification);
  if (!normalized) return [];
  const parsed = parseSpecTokens(normalized);
  return [...new Set([normalized, ...parsed.tokens].map(term => term.trim()).filter(Boolean))];
}

function buildSpecQualifiedMentions(baseMentions: readonly string[], specTerms: readonly string[]): string[] {
  if (!baseMentions.length || !specTerms.length) return [];
  const bases = [...new Set(baseMentions.map(term => term.trim()).filter(Boolean))];
  const specs = [...new Set(specTerms.map(term => term.trim()).filter(Boolean))];
  const result: string[] = [];
  for (const base of bases) {
    const baseKey = catalogKey(normalizeCatalogSpec(base));
    for (const spec of specs) {
      const specKeyVal = catalogKey(normalizeCatalogSpec(spec));
      if (!specKeyVal) continue;
      if (baseKey.includes(specKeyVal)) {
        result.push(base);
        continue;
      }
      result.push(`${base}${spec}`, `${base} ${spec}`, `${spec}${base}`, `${spec} ${base}`);
    }
  }
  return [...new Set(result)];
}

function matchesSpecTerm(text: string, specTerm: string): boolean {
  const term = catalogKey(normalizeCatalogSpec(specTerm));
  if (!term) return false;
  const normalized = catalogKey(normalizeCatalogSpec(text));
  if (!normalized) return false;
  if (/^\d/.test(term)) {
    const pattern = new RegExp(`(?<![\\d.])${escapeRegExp(term)}${/[a-z]$/i.test(term) ? '(?![a-z])' : ''}`, 'i');
    return pattern.test(normalized);
  }
  return modifierStems(term).some(stem => normalized.includes(stem));
}

function createSpecMatcher(
  selfSpecTokens: readonly string[],
  otherSpecGroups: readonly (readonly string[])[],
) {
  const selfTokens = [...new Set(selfSpecTokens.map(token => catalogKey(normalizeCatalogSpec(token))).filter(Boolean))];
  const selfTokenSet = new Set(selfTokens);
  const normalizedOtherGroups = otherSpecGroups
    .map(group => [...new Set(group.map(token => catalogKey(normalizeCatalogSpec(token))).filter(Boolean))])
    .filter(group => group.length > 0);
  const otherTokenSet = new Set(normalizedOtherGroups.flat());
  const selfDistinctTokens = selfTokens.filter(token => !otherTokenSet.has(token));
  const otherDistinctTokens = [...otherTokenSet].filter(token => !selfTokenSet.has(token));

  const hitsSelfSpec = (text: string): boolean => {
    if (!selfTokens.length) return false;
    if (selfTokens.every(token => matchesSpecTerm(text, token))) return true;
    return selfDistinctTokens.length > 0 && selfDistinctTokens.some(token => matchesSpecTerm(text, token));
  };

  const hitsOtherSpec = (text: string): boolean => {
    if (!normalizedOtherGroups.length) return false;
    return normalizedOtherGroups.some(group => {
      if (group.every(token => matchesSpecTerm(text, token))) return true;
      const distinct = group.filter(token => !selfTokenSet.has(token));
      return distinct.length > 0 && distinct.some(token => matchesSpecTerm(text, token));
    });
  };

  const filterBySpec = (clauses: readonly string[]): string[] => {
    if (!normalizedOtherGroups.length || !clauses.length) return [...clauses];
    if (selfTokens.length) {
      const selfHits = clauses.filter(hitsSelfSpec);
      if (selfHits.length) return selfHits;
    }
    return clauses.filter(text => !hitsOtherSpec(text));
  };

  return { hitsSelfSpec, hitsOtherSpec, filterBySpec, selfDistinctTokens, otherDistinctTokens };
}

function matchingProductClauses(
  rawSource: string,
  productMentions: readonly string[],
  otherMentions: readonly string[] = [],
  qualifiedSelfMentions: readonly string[] = [],
  customerMentions: readonly string[] = [],
  otherCustomerMentions: readonly string[] = [],
  specScope?: SpecClauseScope,
): string[] {
  const selfTerms = [...new Set(productMentions.map(catalogKey).filter(Boolean))];
  const qualifiedTerms = [...new Set(qualifiedSelfMentions.map(catalogKey).filter(Boolean))];
  const specQualifiedMentions = specScope?.hasDifferentSpecPeer ? (specScope.specQualifiedSelfMentions ?? []) : [];
  const specQualifiedTerms = [...new Set(specQualifiedMentions.map(catalogKey).filter(Boolean))];
  const otherTerms = [...new Set(otherMentions.map(catalogKey).filter(Boolean))];
  const allKnownTerms = [...new Set([...selfTerms, ...otherTerms])];
  if (!selfTerms.length) return [];

  const tokenized = tokenizeSentencesByCustomer(rawSource, customerMentions, otherCustomerMentions, allKnownTerms);
  const specMatcher = createSpecMatcher(specScope?.selfSpecTokens ?? [], specScope?.otherSpecGroups ?? []);
  const selfDistinctSpecTokens = specScope?.hasDifferentSpecPeer ? specMatcher.selfDistinctTokens : [];
  const otherDistinctSpecTokens = specScope?.hasDifferentSpecPeer ? specMatcher.otherDistinctTokens : [];

  const collect = (targetTerms: readonly string[]) => {
    const results: { text: string; owner: CustomerOwner }[] = [];
    for (let s = 0; s < tokenized.length; s++) {
      const { segments } = tokenized[s];
      for (let i = 0; i < segments.length; i++) {
        const key = catalogKey(segments[i].text);
        if (!targetTerms.some(term => key.includes(term))) continue;
        // 若首段明确属于同名其他规格（如「甲店海欣春卷500g 1件，1kg 2袋」中为 1kg 行匹配到首段品名），
        // 向后提取同一客户下省略品名、带本规格的续句（含同客户分号续句）作为独立作用域，避免借入前段其他规格的数量单位。
        if (specScope?.hasDifferentSpecPeer && specMatcher.hitsOtherSpec(segments[i].text)
          && !specMatcher.hitsSelfSpec(segments[i].text)) {
          let blocked = false;
          const scanSpecContinuations = (list: readonly ScopedSegment[], startIndex: number) => {
            let j = startIndex;
            while (j < list.length) {
              if (list[j].explicitOwner !== 'none' && list[j].owner !== segments[i].owner) {
                blocked = true;
                break;
              }
              const nextKey = catalogKey(list[j].text);
              if (allKnownTerms.some(term => nextKey.includes(term))) {
                blocked = true;
                break;
              }
              if (specMatcher.hitsSelfSpec(list[j].text)) {
                const specGroup = [list[j].text];
                let k = j + 1;
                while (k < list.length) {
                  if (list[k].explicitOwner !== 'none' && list[k].owner !== segments[i].owner) break;
                  const contKey = catalogKey(list[k].text);
                  if (allKnownTerms.some(term => contKey.includes(term))) break;
                  if (specScope.otherSpecGroups?.length && specMatcher.hitsOtherSpec(list[k].text)
                    && !specMatcher.hitsSelfSpec(list[k].text)) break;
                  specGroup.push(list[k].text);
                  k++;
                }
                results.push({
                  text: narrowClauseForItem(
                    specGroup.join('，'), productMentions, otherMentions, qualifiedSelfMentions, specQualifiedMentions,
                    selfDistinctSpecTokens, otherDistinctSpecTokens,
                  ),
                  owner: list[j].owner,
                });
                j = k;
                continue;
              }
              j++;
            }
          };
          scanSpecContinuations(segments, i + 1);
          for (let ns = s + 1; !blocked && ns < tokenized.length && tokenized[ns].precededBySemicolon; ns++) {
            scanSpecContinuations(tokenized[ns].segments, 0);
          }
          continue;
        }
        // 同一句内紧随其后、未提及任何货品名且未切换客户的逗号续句（如「，3箱每箱80元，再要同款3袋每袋20元」）归属本货品作用域。
        const group = [segments[i].text];
        for (let j = i + 1; j < segments.length; j++) {
          if (segments[j].explicitOwner !== 'none' && segments[j].owner !== segments[i].owner) break;
          const nextKey = catalogKey(segments[j].text);
          if (allKnownTerms.some(term => nextKey.includes(term))) break;
          if (specScope?.otherSpecGroups?.length && specMatcher.hitsOtherSpec(segments[j].text)
            && !specMatcher.hitsSelfSpec(segments[j].text)) break;
          group.push(segments[j].text);
        }
        results.push({
          text: narrowClauseForItem(
            group.join('，'), productMentions, otherMentions, qualifiedSelfMentions, specQualifiedMentions,
            selfDistinctSpecTokens, otherDistinctSpecTokens,
          ),
          owner: segments[i].owner,
        });
      }
    }
    return specMatcher.filterBySpec(selectCustomerScoped(results).map(entry => entry.text));
  };

  if (specQualifiedTerms.length) {
    const specHits = collect(specQualifiedTerms);
    if (specHits.length) return specHits;
  }
  if (qualifiedTerms.length) {
    const qualifiedHits = collect(qualifiedTerms);
    if (qualifiedHits.length) return qualifiedHits;
  }
  return collect(selfTerms);
}

function mergeMentionSpans(spans: readonly { start: number; end: number }[]): { start: number; end: number }[] {
  const sorted = [...spans].sort((a, b) => a.start - b.start || b.end - a.end);
  const kept: { start: number; end: number }[] = [];
  for (const span of sorted) {
    if (kept.some(prev => span.start >= prev.start && span.end <= prev.end)) continue;
    kept.push(span);
  }
  return kept;
}

function findMentionSpans(text: string, terms: readonly string[]): { start: number; end: number }[] {
  const lower = text.normalize('NFKC').toLowerCase();
  const unique = [...new Set(terms.map(term => term.normalize('NFKC').trim().toLowerCase()).filter(Boolean))]
    .sort((a, b) => b.length - a.length);
  const spans: { start: number; end: number }[] = [];
  for (const term of unique) {
    let from = 0;
    while (from < lower.length) {
      const at = lower.indexOf(term, from);
      if (at < 0) break;
      spans.push({ start: at, end: at + term.length });
      from = at + term.length;
    }
  }
  return mergeMentionSpans(spans);
}

function findSpecTokenSpans(text: string, tokens: readonly string[]): { start: number; end: number }[] {
  const lower = text.normalize('NFKC').toLowerCase();
  const unique = [...new Set(tokens.map(token => catalogKey(normalizeCatalogSpec(token))).filter(Boolean))]
    .sort((a, b) => b.length - a.length);
  const spans: { start: number; end: number }[] = [];
  for (const term of unique) {
    if (/^\d/.test(term)) {
      const suffixGuard = /[a-z]$/i.test(term) ? '(?![a-z])' : /\d$/.test(term) ? '(?!\\d)' : '';
      const pattern = new RegExp(`(?<![\\d.])${escapeRegExp(term)}${suffixGuard}`, 'gi');
      for (const hit of lower.matchAll(pattern)) {
        if (hit.index !== undefined) spans.push({ start: hit.index, end: hit.index + hit[0].length });
      }
      continue;
    }
    for (const stem of modifierStems(term)) {
      let from = 0;
      while (from < lower.length) {
        const at = lower.indexOf(stem, from);
        if (at < 0) break;
        spans.push({ start: at, end: at + stem.length });
        from = at + stem.length;
      }
    }
  }
  return mergeMentionSpans(spans);
}

function narrowClauseForItem(
  clause: string,
  selfMentions: readonly string[],
  otherMentions: readonly string[],
  qualifiedSelfMentions: readonly string[] = [],
  specQualifiedSelfMentions: readonly string[] = [],
  selfDistinctSpecTokens: readonly string[] = [],
  otherDistinctSpecTokens: readonly string[] = [],
): string {
  if (!otherMentions.length && !otherDistinctSpecTokens.length) return clause;
  const specSpans = specQualifiedSelfMentions.length ? findMentionSpans(clause, specQualifiedSelfMentions) : [];
  const selfSpecTokenSpans = !specSpans.length && selfDistinctSpecTokens.length
    ? findSpecTokenSpans(clause, selfDistinctSpecTokens) : [];
  const qualifiedSpans = !specSpans.length && !selfSpecTokenSpans.length && qualifiedSelfMentions.length
    ? findMentionSpans(clause, qualifiedSelfMentions) : [];
  const baseSelfSpans = specSpans.length ? specSpans
    : selfSpecTokenSpans.length ? selfSpecTokenSpans
      : qualifiedSpans.length ? qualifiedSpans : findMentionSpans(clause, selfMentions);
  if (!baseSelfSpans.length) return clause;
  const rawOtherSpans = mergeMentionSpans([
    ...findMentionSpans(clause, otherMentions),
    ...(otherDistinctSpecTokens.length ? findSpecTokenSpans(clause, otherDistinctSpecTokens) : []),
  ]);
  const nonSubsumedSelf = baseSelfSpans.filter(self =>
    !rawOtherSpans.some(other =>
      other.start <= self.start && other.end >= self.end && (other.end - other.start) > (self.end - self.start)));
  const selfSpans = nonSubsumedSelf.length ? nonSubsumedSelf : baseSelfSpans;
  const otherSpans = rawOtherSpans.filter(other =>
    !selfSpans.some(self => other.start < self.end && self.start < other.end));
  if (!otherSpans.length) return clause;

  const hasQtyUnit = (segment: string) =>
    explicitSalesUnitPattern.test(segment) || explicitWeightUnitPattern.test(segment);

  const slices: string[] = [];
  for (const self of selfSpans) {
    const prevOther = [...otherSpans].reverse().find(other => other.end <= self.start);
    const nextOther = otherSpans.find(other => other.start >= self.end);
    const leftBound = prevOther ? prevOther.end : 0;
    const rightBound = nextOther ? nextOther.start : clause.length;
    const beforeSelf = clause.slice(leftBound, self.start);
    const afterSelf = clause.slice(self.end, rightBound);
    let sliceStart = leftBound;
    let sliceEnd = rightBound;
    if (nextOther) {
      const afterNextEnd = otherSpans.find(other => other.start >= nextOther.end)?.start ?? clause.length;
      const afterNext = clause.slice(nextOther.end, afterNextEnd);
      if (hasQtyUnit(beforeSelf) || (!hasQtyUnit(afterNext) && hasQtyUnit(afterSelf))) {
        sliceEnd = self.end;
      }
    }
    if (prevOther) {
      const prevLeft = [...otherSpans].reverse().find(other => other.end <= prevOther.start)?.end ?? 0;
      const beforePrev = clause.slice(prevLeft, prevOther.start);
      if (!hasQtyUnit(beforePrev) && hasQtyUnit(afterSelf)) {
        sliceStart = self.start;
      }
    }
    slices.push(clause.slice(sliceStart, sliceEnd));
  }
  return slices.join(' ');
}

const editTargetVerbs = '改成|改为|改到|改至|换成|换为|换到|换至|变更为|变更成|变更到|变更至|变为|变成|调整为|调整成|调整到|调整至|调成|调为|调到|调至';

function stripNonQuantityUnitContexts(scope: string, specText: string, unitAlternation: string): string {
  let cleaned = scope;
  const trimmedSpec = specText.trim();
  if (trimmedSpec) {
    cleaned = cleaned.replace(new RegExp(escapeRegExp(trimmedSpec), 'gi'), ' ');
  }
  // 剔除包装换算规格（如 30个/板、20盒/箱、500g/袋），防止规格单位冒充数量单位。
  cleaned = cleaned.replace(
    /(?:\d+(?:\.\d+)?)\s*(?:kg|g|ml|l|[箱件袋包盒板卷个只支条片块根斤两])\s*[/／]\s*(?:公斤|千克|kg|[箱件袋包盒板卷桶瓶提排组套盘])/gi,
    ' ',
  );
  // 剔除单价报价中的单位表述（如 每包 6 元、6元/包、6块一包、60块钱一袋、¥6/包），严禁报价单位冒充数量单位。
  cleaned = cleaned.replace(new RegExp(`每\\s*(?:${unitAlternation})(?![a-z])`, 'gi'), ' ');
  cleaned = cleaned.replace(
    new RegExp(`(?:\\d+(?:\\.\\d+)?|[一二两俩三仨四五六七八九十百千万]+)\\s*(?:元|块)钱?\\s*(?:[/／一1]|每)\\s*(?:${unitAlternation})(?![a-z])`, 'gi'),
    ' ',
  );
  cleaned = cleaned.replace(
    new RegExp(`(?:[¥￥]\\s*)?\\d+(?:\\.\\d+)?\\s*[/／]\\s*(?:${unitAlternation})(?![a-z])`, 'gi'),
    ' ',
  );
  // 剔除否定把/将/从/由字改单中的目标单位（如 不要把3件改成3袋、不要给我把3件改成3袋、不要给王记餐饮把3件改成3袋、别帮我把3件换成3袋、不用从3件改到3袋），
  // 仅剥离被否定的改单目标并保留原受事（如 3件），确保原单位仍可放行、被否定目标绝不解除拦截。
  const strongNegation = '(?:不要|不用|别再|不再|不能|不可|不得|不是|并非|别|勿)';
  const negatedUnitVerbs = `${editTargetVerbs}|按|以|用|算|是`;
  const negatedBridge = '(?:(?:再|又|还|先|去|来|乱|胡乱|随便|直接|擅自|私自|老是|总是|一直|给我们|帮我们|替我们|跟我们|给我|帮我|替我|跟我|替他|给客户|替客户)\\s*)*';
  const negatedBaPrefix = `(?:${strongNegation}\\s*[^\\d，,、。;；!！?？\\r\\n把将从由]{0,12}?|(?<!不)不\\s*(?:(?:给|帮|替|跟|为|对)[^\\d，,、。;；!！?？\\r\\n把将从由]{1,10}?|${negatedBridge}))`;
  cleaned = cleaned.replace(
    new RegExp(
      `(?:单位\\s*)?${negatedBaPrefix}(?:把|将|从|由)\\s*([^，,、。;；!！?？\\r\\n]{0,16}?)\\s*(?:${editTargetVerbs})\\s*(?:(?:数量|单位)\\s*(?:是|为)?)?\\s*(?:(?:\\d+(?:\\.\\d+)?|[一二两俩三仨四五六七八九十百千万半几]+)\\s*[整大中小散]?\\s*)?(?:${unitAlternation})(?![a-z])`,
      'gi',
    ),
    ' $1 ',
  );
  // 规则 2a：带必选改单/计价动词的子句内受控桥接否定（不跨数字与标点），覆盖任意对象/店名插入（如 不要给甲店改成3袋、别帮王记餐饮换成3袋、不给甲店改成3袋），
  // 同时避免单字「不」跨任意产品修饰词误伤「不辣春卷改成3袋」。
  const negatedVerbPrefix = `(?:${strongNegation}\\s*[^\\d，,、。;；!！?？\\r\\n]{0,12}?|(?<!不)不\\s*(?:(?:给|帮|替|跟|为|对)[^\\d，,、。;；!！?？\\r\\n]{1,10}?|${negatedBridge}))`;
  cleaned = cleaned.replace(
    new RegExp(
      `(?:单位\\s*)?${negatedVerbPrefix}(?:${negatedUnitVerbs})\\s*(?:(?:数量|单位)\\s*(?:是|为)?)?\\s*(?:(?:\\d+(?:\\.\\d+)?|[一二两俩三仨四五六七八九十百千万半几]+)\\s*[整大中小散]?\\s*)?(?:${unitAlternation})(?![a-z])`,
      'gi',
    ),
    ' ',
  );
  // 规则 2b：无动词直接否定单位（如 单位不是袋、不要袋、非袋），保持严格邻接，绝不误伤「不要辣3袋」。
  cleaned = cleaned.replace(
    new RegExp(
      `(?:单位\\s*)?(?:${strongNegation}|非|(?<!不)不)\\s*${negatedBridge}(?:${unitAlternation})(?![a-z])`,
      'gi',
    ),
    ' ',
  );
  return cleaned;
}

function extractScopeUnits(
  scopes: readonly string[],
  specText: string,
  unitKey: string,
  hasPrevious = false,
): string[] {
  if (!scopes.length) return [];
  const customUnit = unitKey && !salesUnitsList.includes(unitKey as typeof salesUnitsList[number]) && !weightUnitsSet.has(unitKey)
    ? [unitKey] : [];
  const salesTokens = [...salesUnitsList, ...customUnit].sort((a, b) => b.length - a.length);
  const allAlternation = ['公斤', '千克', 'kg', ...salesTokens].map(escapeRegExp).join('|');
  const salesAlternation = salesTokens.map(escapeRegExp).join('|');
  const weightAlternation = '公斤|千克|kg';

  const qtyPattern = (alternation: string) => new RegExp(
    `(?:^|[^\\d.])(?:\\d+(?:\\.\\d+)?|[一二两俩三仨四五六七八九十百千万半几]+)\\s*[整大中小散]?\\s*(${alternation})(?![a-z])`,
    'gi',
  );
  const negatedGuard = '(?<!(?:不要|不用|别|不是|并非|非|不)\\s*(?:再\\s*)?)';
  const editPattern = (alternation: string) => new RegExp(
    `(?:${negatedGuard}(?:${editTargetVerbs}|按)|单位(?:是|为|${negatedGuard}(?:${editTargetVerbs}))?)\\s*(${alternation})(?![a-z])`,
    'gi',
  );
  const editTargetPattern = (alternation: string) => new RegExp(
    `(?<!(?:单价|价格|价钱|卖价|售价|不要|不用|别|不是|并非|非|不)\\s*(?:再\\s*)?)(?:${editTargetVerbs})\\s*(?:(?:数量|单位)\\s*(?:是|为)?)?\\s*(?:(?:\\d+(?:\\.\\d+)?|[一二两俩三仨四五六七八九十百千万半几]+)\\s*[整大中小散]?\\s*)?(${alternation})(?![a-z])`,
    'gi',
  );

  const salesFound = new Set<string>();
  const weightFound = new Set<string>();
  const targetSalesFound = new Set<string>();
  const targetWeightFound = new Set<string>();
  const standaloneSales = new Set(salesTokens.map(catalogKey));

  for (const scope of scopes) {
    const cleaned = stripNonQuantityUnitContexts(scope, specText, allAlternation);
    if (hasPrevious) {
      for (const hit of cleaned.matchAll(editTargetPattern(salesAlternation))) {
        if (hit[1]) targetSalesFound.add(catalogKey(hit[1]));
      }
      for (const hit of cleaned.matchAll(editTargetPattern(weightAlternation))) {
        if (hit[1]) targetWeightFound.add(catalogKey(hit[1]));
      }
    }
    const key = catalogKey(cleaned);
    if (standaloneSales.has(key)) salesFound.add(key);
    else if (weightUnitsSet.has(key)) weightFound.add(key);
    for (const hit of cleaned.matchAll(qtyPattern(salesAlternation))) {
      if (hit[1]) salesFound.add(catalogKey(hit[1]));
    }
    for (const hit of cleaned.matchAll(editPattern(salesAlternation))) {
      if (hit[1]) salesFound.add(catalogKey(hit[1]));
    }
    for (const hit of cleaned.matchAll(qtyPattern(weightAlternation))) {
      if (hit[1]) weightFound.add(catalogKey(hit[1]));
    }
    for (const hit of cleaned.matchAll(editPattern(weightAlternation))) {
      if (hit[1]) weightFound.add(catalogKey(hit[1]));
    }
  }

  // 改单同时提到旧单位与新单位（如「从 2 袋改成 1 件」「把 2 袋换成 1 件」）时，只以改单目标单位为准，严禁用被替换的旧单位放行跨层新报价。
  if (hasPrevious && (targetSalesFound.size || targetWeightFound.size)) {
    if (unitKey !== '块' && targetSalesFound.has('块') && targetSalesFound.size > 1) {
      targetSalesFound.delete('块');
    }
    if (targetSalesFound.size && !weightUnitsSet.has(unitKey)) return [...targetSalesFound];
    return [...new Set([...targetSalesFound, ...targetWeightFound])];
  }

  // 当分句已有其他售卖单位（如「1 包 6 块」「2 箱 80 块」）且当前计价单位非「块」时，把「块」识别为口语金额词而非计数单位。
  if (unitKey !== '块' && salesFound.has('块') && salesFound.size > 1) {
    salesFound.delete('块');
  }
  // 分句中已有明确售卖单位（如「2箱鱼丸1kg」）时，未入规格的重量词视为包装重，不误作计价单位。
  if (salesFound.size && !weightUnitsSet.has(unitKey)) return [...salesFound];
  return [...new Set([...salesFound, ...weightFound])];
}

function sourceMentionsExplicitUnit(rawSource: string, productMentions: readonly string[], specText: string, singleItem: boolean,
  otherMentions: readonly string[] = [], qualifiedSelfMentions: readonly string[] = [],
  customerMentions: readonly string[] = [], otherCustomerMentions: readonly string[] = [],
  specScope?: SpecClauseScope) {
  const matched = matchingProductClauses(
    rawSource, productMentions, otherMentions, qualifiedSelfMentions, customerMentions, otherCustomerMentions, specScope,
  );
  const allKnownTerms = [...new Set([...productMentions, ...otherMentions].map(catalogKey).filter(Boolean))];
  const fallbackScopes = singleItem
    ? createSpecMatcher(specScope?.selfSpecTokens ?? [], specScope?.otherSpecGroups ?? []).filterBySpec(
      customerFallbackScopes(rawSource, customerMentions, otherCustomerMentions, allKnownTerms),
    )
    : [];
  const scopes = matched.length ? matched : fallbackScopes;
  const escapedSpec = escapeRegExp(specText.trim());
  return scopes.some(scope => {
    if (explicitSalesUnitPattern.test(scope)) return true;
    if (!explicitWeightUnitPattern.test(scope)) return false;
    const withoutSpec = escapedSpec ? scope.replace(new RegExp(escapedSpec, 'gi'), '') : scope;
    return explicitWeightUnitPattern.test(withoutSpec);
  });
}

function evaluateUnitGrounding(
  item: ItemInput,
  previous: ItemInput | undefined,
  rawSource: string,
  productMentions: readonly string[],
  specText: string,
  singleItem: boolean,
  otherMentions: readonly string[] = [],
  qualifiedSelfMentions: readonly string[] = [],
  customerMentions: readonly string[] = [],
  otherCustomerMentions: readonly string[] = [],
  specScope?: SpecClauseScope,
) {
  const matchedScopes = matchingProductClauses(
    rawSource, productMentions, otherMentions, qualifiedSelfMentions, customerMentions, otherCustomerMentions, specScope,
  );
  const unitKey = catalogKey(item.unit);
  const hasPrevious = Boolean(previous);
  const matchedUnits = unitKey ? extractScopeUnits(matchedScopes, specText, unitKey, hasPrevious) : [];
  const allKnownTerms = [...new Set([...productMentions, ...otherMentions].map(catalogKey).filter(Boolean))];
  const fallbackScopes = singleItem
    ? createSpecMatcher(specScope?.selfSpecTokens ?? [], specScope?.otherSpecGroups ?? []).filterBySpec(
      customerFallbackScopes(rawSource, customerMentions, otherCustomerMentions, allKnownTerms),
    )
    : [];
  const scopeUnits = !unitKey ? []
    : matchedUnits.length ? matchedUnits
      : singleItem ? extractScopeUnits(fallbackScopes, specText, unitKey, hasPrevious) : [];
  const hasConflictingScopeUnit = scopeUnits.length > 0 && !scopeUnits.some(unit =>
    unit === unitKey || (weightUnitsSet.has(unit) && weightUnitsSet.has(unitKey)) || sameUnitTier(unit, unitKey));
  const priorUnitValid = Boolean(
    previous && item.unit === previous.unit && !isUngroundedUnitMismatch(previous) && !hasConflictingScopeUnit,
  );
  const literalUnitGrounded = !unitKey || priorUnitValid || scopeUnits.some(unit =>
    unit === unitKey || (weightUnitsSet.has(unit) && weightUnitsSet.has(unitKey)));
  const crossTierUnits = !unitKey || literalUnitGrounded
    ? []
    : scopeUnits.filter(unit => !sameUnitTier(unit, unitKey));
  const sameTierUnits = !unitKey || literalUnitGrounded || crossTierUnits.length > 0
    ? []
    : scopeUnits.filter(unit => unit !== unitKey && sameUnitTier(unit, unitKey));
  const groundedUnits = !unitKey
    ? []
    : literalUnitGrounded
      ? scopeUnits.filter(unit => unit !== unitKey && sameUnitTier(unit, unitKey))
      : sameTierUnits.length === 1
        ? sameTierUnits
        : [];
  const unitGrounded = !unitKey || literalUnitGrounded || (crossTierUnits.length === 0 && sameTierUnits.length === 1);
  // 模型提前归一单位时（字面未出现、仅命中唯一同层原报单位），用原话实报单位送入查表，由 matchSynonymUnit 校验散件唯一性。
  const effectiveUnit = !literalUnitGrounded && unitGrounded && sameTierUnits.length === 1
    ? sameTierUnits[0]
    : item.unit;
  return { unitGrounded, groundedUnits, effectiveUnit, scopeUnits };
}

function groundedCatalogDetails(item: ItemInput, previous: ItemInput | undefined, source: string,
  catalog: readonly CatalogVariant[], mention: ReturnType<typeof pinyinMentions>, rawSource: string, singleItem: boolean,
  otherMentions: readonly string[] = [], customerMentions: readonly string[] = [],
  otherCustomerMentions: readonly string[] = [],
  peerSpecEntries: readonly { product: string; brand: string; specification: string }[] = []) {
  const brand = catalogKey(item.brand);
  const specification = catalogKey(normalizeCatalogSpec(item.specification));
  const productName = catalogKey(item.product);
  const brandMentioned = (name: string) => Boolean(name && source.includes(name));
  const brandFamilyMentioned = (target: string, product: string) => {
    const mentioned = (name: string) => brandMentioned(name) || (product && mention(name + product));
    return mentioned(target) || catalog.some(variant => {
      const names = [variant.brand, ...(variant.brandAliases ?? [])].map(catalogKey).filter(Boolean);
      return names.includes(target) && names.some(mentioned);
    });
  };
  const catalogBrandKeys = [...new Set(catalog.flatMap(variant =>
    [variant.brand, ...(variant.brandAliases ?? [])]).map(catalogKey).filter(Boolean))]
    .sort((a, b) => b.length - a.length);
  function catalogBrandPrefixGrounded(target: string) {
    return catalogBrandKeys.some(key => target.length > key.length && target.startsWith(key)
      && brandMentioned(key) && modifierStems(target.slice(key.length)).some(stem => brandMentioned(stem)));
  }
  const hasBrand = !brand || item.brand === previous?.brand || brandFamilyMentioned(brand,
    productName.startsWith(brand) ? productName.slice(brand.length) : productName)
    || catalogBrandPrefixGrounded(brand);
  // Strip an ungrounded catalog brand prefix glued onto product (e.g. "秋丰鸭血" when source only says "鸭血").
  let product = item.product;
  if (product && product !== previous?.product) {
    const catalogBrands = [...new Set(catalog.flatMap(variant => [variant.brand, ...(variant.brandAliases ?? [])])
      .filter(Boolean))].sort((a, b) => b.length - a.length);
    for (const candidateBrand of catalogBrands) {
      const candidateKey = catalogKey(candidateBrand);
      if (!candidateKey || !productName.startsWith(candidateKey)
        || brandFamilyMentioned(candidateKey, productName.slice(candidateKey.length))) continue;
      const stripped = product.trim().replace(new RegExp(`^${candidateBrand.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*`, 'i'), '').trim();
      if (stripped && stripped.length < product.trim().length && mention(catalogKey(stripped))) {
        product = stripped;
        break;
      }
    }
  }
  // A package such as 500g must not match the tail of 1500g or 1.500g. Each spec
  // token is checked separately so a grounded series word survives while an invented weight does not.
  const spec = parseSpecTokens(item.specification);
  const escapedSpec = specification.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const fullSpecGrounded = new RegExp((/^\d/.test(specification) ? '(?<![\\d.])' : '') + escapedSpec).test(source);
  const groundedSpec = spec.tokens.filter(token => /^\d/.test(token)
    ? new RegExp('(?<![\\d.])' + token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).test(source)
    : modifierStems(token).some(stem => source.includes(stem)));
  const nextSpecification = !specification || item.specification === previous?.specification
    ? item.specification
    : !spec.tokens.length
      ? (fullSpecGrounded ? item.specification : '')
      : groundedSpec.length === spec.tokens.length
        ? item.specification
        : groundedSpec.join('·');
  const hasSpec = !specification || item.specification === previous?.specification || Boolean(nextSpecification);
  const spokenProduct = mention(catalogKey(product));
  const spokenBrandProduct = hasBrand && brand && product && !productName.startsWith(brand)
    ? mention(brand + catalogKey(product)) : undefined;
  const productKey = catalogKey(product);
  const catalogAliasMentions = catalog
    .filter(variant => catalogKey(variant.product) === productKey
      || (brand && catalogKey(variant.brand + variant.product) === productKey))
    .flatMap(variant => variant.aliases)
    .flatMap(alias => {
      const found = mention(catalogKey(alias));
      return found ? [alias, found] : [];
    });
  const productMentions = [product, spokenProduct ?? '', spokenBrandProduct ?? '', previous?.product ?? '', ...catalogAliasMentions];
  const qualifiedSelfMentions = [
    hasBrand && item.brand && product ? `${item.brand}${product}` : '',
    hasBrand && item.brand && product ? `${item.brand} ${product}` : '',
    spokenBrandProduct ?? '',
  ].filter(Boolean);
  const effectiveSpec = hasSpec ? nextSpecification : '';
  const selfSpecKey = catalogKey(normalizeCatalogSpec(effectiveSpec));
  const selfSpecTokens = specTokenList(effectiveSpec);
  const selfSpecTerms = specTermsOf(effectiveSpec);
  const selfIdentity = { product, brand: hasBrand ? item.brand : '' };
  const differentSpecPeers = peerSpecEntries.filter(peer =>
    sameProductForSpec(selfIdentity, peer) && catalogKey(normalizeCatalogSpec(peer.specification)) !== selfSpecKey);
  const hasDifferentSpecPeer = differentSpecPeers.length > 0;
  const otherSpecGroups = differentSpecPeers.map(peer => specTokenList(peer.specification)).filter(group => group.length > 0);
  const specQualifiedSelfMentions = hasDifferentSpecPeer && selfSpecTerms.length
    ? buildSpecQualifiedMentions([...qualifiedSelfMentions, ...productMentions], selfSpecTerms)
    : [];
  const specScope: SpecClauseScope = {
    specQualifiedSelfMentions,
    selfSpecTokens,
    otherSpecGroups,
    hasDifferentSpecPeer,
  };
  const unitKey = catalogKey(item.unit);
  const { unitGrounded, groundedUnits, effectiveUnit, scopeUnits } = evaluateUnitGrounding(
    item, previous, rawSource, productMentions, effectiveSpec, singleItem, otherMentions, qualifiedSelfMentions,
    customerMentions, otherCustomerMentions, specScope,
  );
  const omittedSpokenUnit = !unitKey && (!(previous?.product.trim()) || item.unit !== previous.unit)
    && sourceMentionsExplicitUnit(
      rawSource, productMentions, effectiveSpec, singleItem, otherMentions, qualifiedSelfMentions,
      customerMentions, otherCustomerMentions, specScope,
    );
  return {
    item: { ...item, product, brand: hasBrand ? item.brand : '', specification: effectiveSpec, unit: effectiveUnit },
    unitGrounded, groundedUnits, scopeUnits, omittedSpokenUnit, spokenProduct, spokenBrandProduct,
  };
}

function isPurePriceReply(sourceText: string | undefined, price: string): boolean {
  if (!sourceText) return false;
  const normalized = sourceText.normalize('NFKC').trim();
  if (!normalized) return false;
  const numbers = spokenNumbers(normalized);
  if (numbers.length !== 1 || numbers[0].value === null) return false;
  const cents = yuanToCents(String(numbers[0].value));
  if (!Number.isSafeInteger(cents) || cents <= 0 || cents !== yuanToCents(price)) return false;
  const rest = (normalized.slice(0, numbers[0].start) + normalized.slice(numbers[0].end))
    .replace(/[\s,，。.;；!！?？:：¥￥元块]/g, '');
  return rest.length === 0;
}

function isSameDraftCustomer(a: CustomerDraft, b: CustomerDraft): boolean {
  return a === b || a.id === b.id
    || Boolean(a.partyId && b.partyId && a.partyId === b.partyId)
    || Boolean(!a.partyId && !b.partyId && catalogKey(a.customer) && catalogKey(a.customer) === catalogKey(b.customer));
}

function collectCustomerMentions(
  customer: CustomerDraft,
  previousCustomer: string | undefined,
  directory: Awaited<ReturnType<typeof readDirectory>> | undefined,
): string[] {
  const partyName = customer.partyId
    ? directory?.customers.find(entry => entry.id === customer.partyId)?.name ?? ''
    : '';
  const aliases = customer.partyId
    ? directory?.aliases.filter(alias => alias.customerId === customer.partyId).map(alias => alias.alias) ?? []
    : [];
  return [...new Set([customer.customer, previousCustomer ?? '', partyName, ...aliases]
    .map(term => term.trim()).filter(Boolean))];
}

function collectOtherCustomerMentions(
  customer: CustomerDraft,
  selfMentions: readonly string[],
  draftCustomers: readonly CustomerDraft[],
  previously: ReadonlyMap<string, { readonly customer: string }>,
  directory: Awaited<ReturnType<typeof readDirectory>> | undefined,
): string[] {
  const selfKeys = new Set(selfMentions.map(catalogKey).filter(Boolean));
  return [...new Set(
    draftCustomers
      .filter(other => !isSameDraftCustomer(customer, other))
      .flatMap(other => {
        const previousNames = other.items.map(line => previously.get(line.id)?.customer ?? '');
        return [
          ...collectCustomerMentions(other, undefined, directory),
          ...previousNames.map(term => term.trim()).filter(Boolean),
        ];
      })
      .filter(term => !selfKeys.has(catalogKey(term))),
  )];
}

export async function applyCatalogToDraft(client: PoolClient, accountId: string, draft: TripDraft, before: TripDraft,
  catalog?: readonly CatalogVariant[], sourceText?: string) {
  const lines: string[] = [];
  const decisions: ControlDecision[] = [];
  const appendConfirmedUnit = (customer: CustomerDraft, previous: ItemInput | undefined, finalItem: ItemInput) => {
    if (previous && isUngroundedUnitMismatch(previous) && !isUngroundedUnitMismatch(finalItem)
      && finalItem.unit === previous.unit) {
      lines.push(`${customer.customer} ${finalItem.product} 确认单位：${finalItem.unit}`.trim());
    }
  };
  const changes: { draftCustomerId: string; lineId: string; product: string; status: ItemInput['catalogStatus'];
    priceSource: ItemInput['priceSource'];
    price: string | null; priceHint: string | null;
    matchMethod?: CatalogMatch['matchMethod']; spokenName?: string;
    input: Pick<ItemInput, 'product' | 'brand' | 'specification' | 'unit'> }[] = [];
  const previously = new Map(before.customers.flatMap(customer =>
    customer.items.map(item => [item.id, { item, partyId: customer.partyId, customer: customer.customer }] as const)));
  const changed = draft.customers.flatMap(customer => customer.items.flatMap((item, index) => {
    if (!item.product.trim() && (sourceText !== undefined || nullablePrice(item.price) === null)) return [];
    const prior = previously.get(item.id);
    if (prior?.partyId === customer.partyId && prior?.item && JSON.stringify(prior.item) === JSON.stringify(item)) return [];
    return [{ customer, item, index }];
  }));
  if (!changed.length) return { lines, changes };
  const variants = catalog ?? await loadCatalog(client, accountId);
  const partyIds = [...new Set(changed.flatMap(({ customer }) => customer.partyId ? [customer.partyId] : []))];
  const customerPrices = await readCustomerPrices(client, accountId, partyIds);
  if (!variants.length && !customerPrices.length) {
    if (sourceText !== undefined) {
      const isFreshTextPrice = (item: ItemInput) => {
        const incoming = nullablePrice(item.price);
        if (incoming === null) return false;
        const prior = previously.get(item.id)?.item;
        if (prior) return nullablePrice(prior.price) !== incoming || prior.unit !== item.unit || prior.product !== item.product;
        return item.priceSource == null;
      };
      const textPricedSet = new Set(changed.filter(({ item }) => {
        if (isFreshTextPrice(item)) return true;
        const prior = previously.get(item.id)?.item;
        return Boolean(prior && nullablePrice(item.price) !== null && item.unit.trim());
      }).map(row => row.item));
      const inspectable = changed.filter(({ item }) =>
        textPricedSet.has(item) || (nullablePrice(item.price) === null && Boolean(item.product.trim() && item.unit.trim())));
      if (!inspectable.length) return { lines, changes };
      const directory = sourceText ? await readDirectory(client, accountId) : undefined;
      const rawNormalized = normalizeCatalogSpec(sourceText);
      const normalizedKey = catalogKey(rawNormalized);
      const noCatalogMention = pinyinMentions(normalizedKey);
      const singleNoCatalogItem = changed.length === 1;
      const allDraftItems = draft.customers.flatMap(customer => customer.items.filter(item => item.product.trim()));
      const noCatalogBaseTerms = (entry: ItemInput) => {
        const prior = previously.get(entry.id)?.item;
        const spoken = noCatalogMention(catalogKey(entry.product));
        return [
          entry.brand && entry.product ? `${entry.brand}${entry.product}` : '',
          entry.brand && entry.product ? `${entry.brand} ${entry.product}` : '',
          entry.product, spoken ?? '', prior?.product ?? '',
        ].filter(Boolean);
      };
      const peerTermsFor = (target: ItemInput, differentSpecPeers: readonly ItemInput[]) => [
        ...changed.filter(row => row.item !== target).flatMap(row => noCatalogBaseTerms(row.item)),
        ...differentSpecPeers.flatMap(peer => buildSpecQualifiedMentions(noCatalogBaseTerms(peer), specTermsOf(peer.specification))),
      ];
      const groundingByItem = new Map(inspectable.map(({ customer, item }) => {
        const previousEntry = previously.get(item.id);
        const previous = previousEntry?.item;
        const spokenProd = noCatalogMention(catalogKey(item.product));
        const selfMentions = [item.product, spokenProd ?? '', previous?.product ?? ''].filter(Boolean);
        const qualifiedSelf = item.brand && item.product ? [`${item.brand}${item.product}`, `${item.brand} ${item.product}`] : [];
        const selfSpecText = normalizeCatalogSpec(item.specification);
        const selfSpecKey = catalogKey(selfSpecText);
        const selfSpecTokens = specTokenList(selfSpecText);
        const selfSpecTerms = specTermsOf(selfSpecText);
        const differentSpecPeers = allDraftItems.filter(peer =>
          peer !== item && sameProductForSpec(item, peer) && catalogKey(normalizeCatalogSpec(peer.specification)) !== selfSpecKey);
        const hasDifferentSpecPeer = differentSpecPeers.length > 0;
        const otherSpecGroups = differentSpecPeers.map(peer => specTokenList(peer.specification)).filter(group => group.length > 0);
        const specQualifiedSelf = hasDifferentSpecPeer && selfSpecTerms.length
          ? buildSpecQualifiedMentions([...qualifiedSelf, ...selfMentions], selfSpecTerms)
          : [];
        const customerMentions = collectCustomerMentions(customer, previousEntry?.customer, directory);
        const otherCustomerMentions = collectOtherCustomerMentions(
          customer, customerMentions, draft.customers, previously, directory,
        );
        return [item, evaluateUnitGrounding(
          item, previous, rawNormalized, selfMentions, selfSpecText,
          singleNoCatalogItem, peerTermsFor(item, differentSpecPeers), qualifiedSelf, customerMentions, otherCustomerMentions,
          { specQualifiedSelfMentions: specQualifiedSelf, selfSpecTokens, otherSpecGroups, hasDifferentSpecPeer },
        )] as const;
      }));
      const allTargets = draft.customers.flatMap(customer => customer.items.filter(item => item.product.trim()).map(item => {
        const previous = previously.get(item.id);
        const aliases = directory?.aliases.filter(alias => alias.customerId === customer.partyId) ?? [];
        const grounding = groundingByItem.get(item);
        const quoteUnits = grounding?.unitGrounded && grounding.groundedUnits.length
          ? [...new Set([item.unit, ...grounding.groundedUnits].filter(Boolean))]
          : [];
        return { item, quote: {
          products: [item.product, previous?.item.product ?? ''],
          customers: [customer.customer, previous?.customer ?? '', ...aliases.map(alias => alias.alias)],
          specifications: [item.specification, item.brand],
          unit: item.unit,
          ...(quoteUnits.length ? { units: quoteUnits } : {}),
          requireProductMention: !previous?.item.product.trim(),
        } };
      }));
      const quotes = allTargets.map(row => row.quote);
      const quoteByItem = new Map(allTargets.map(row => [row.item, row.quote]));
      for (const { customer, item, index } of inspectable) {
        const previous = previously.get(item.id)?.item;
        const { unitGrounded, scopeUnits } = groundingByItem.get(item)!;
        if (!textPricedSet.has(item)) {
          if (!unitGrounded && (scopeUnits.length > 0 || Boolean(previous && isUngroundedUnitMismatch(previous)))) {
            const blockedItem: ItemInput = {
              ...item,
              price: null,
              priceSource: null,
              catalogStatus: 'unit_mismatch' as const,
              priceHint: UNGROUNDED_UNIT_HINT,
            };
            customer.items[index] = previous && sameDraftItem(previous, blockedItem)
              ? structuredClone(previous) : blockedItem;
            const target = `${customer.customer} ${item.product}`.trim();
            decisions.push({
              ruleId: 'catalog.unit_mismatch_price_cleared',
              decision: 'block',
              layer: 'catalog',
              reason: UNGROUNDED_UNIT_HINT,
              ...(target ? { target } : {}),
            });
          } else if (unitGrounded && isUngroundedUnitMismatch(item)) {
            const { catalogStatus: _status, priceHint: _hint, ...cleared } = item;
            customer.items[index] = cleared;
          }
          appendConfirmedUnit(customer, previous, customer.items[index]);
          continue;
        }
        const freshTextPrice = isFreshTextPrice(item);
        const incomingPrice = nullablePrice(item.price)!;
        if (!freshTextPrice && unitGrounded) {
          appendConfirmedUnit(customer, previous, customer.items[index]);
          continue;
        }
        const quote = quoteByItem.get(item);
        const quoted = quote && unitGrounded ? quotedLinePrices(sourceText, quote, quotes) : [];
        const purePriceReply = Boolean(unitGrounded && previous && nullablePrice(previous.price) === null
          && changed.length === 1 && !itemIdentityChanged(item, previous) && isPurePriceReply(sourceText, incomingPrice));
        if (quoted.includes(yuanToCents(incomingPrice)) || purePriceReply) {
          if (isUngroundedUnitMismatch(item)) {
            const { catalogStatus: _status, priceHint: _hint, ...cleared } = item;
            customer.items[index] = { ...cleared, priceSource: 'spoken' };
          } else {
            customer.items[index] = { ...item, priceSource: 'spoken' };
          }
          appendConfirmedUnit(customer, previous, customer.items[index]);
          continue;
        }
        const protectPrevious = unitGrounded && previous && !itemIdentityChanged(item, previous)
          && (previous.priceSource == null || previous.priceSource === 'manual' || previous.priceSource === 'spoken');
        const clearedItem: ItemInput = { ...item, price: protectPrevious ? previous.price : null,
          priceSource: protectPrevious ? previous.priceSource : null,
          ...(!unitGrounded && !protectPrevious ? { catalogStatus: 'unit_mismatch' as const, priceHint: UNGROUNDED_UNIT_HINT } : {}) };
        customer.items[index] = previous && sameDraftItem(previous, clearedItem)
          ? structuredClone(previous) : clearedItem;
        appendConfirmedUnit(customer, previous, customer.items[index]);
        if (!protectPrevious) {
          const target = `${customer.customer} ${item.product}`.trim();
          decisions.push({
            ruleId: 'catalog.ungrounded_text_price_cleared',
            decision: 'block',
            layer: 'catalog',
            reason: !unitGrounded
              ? `${UNGROUNDED_UNIT_HINT}，已清空单价 ¥${incomingPrice}`
              : `原话未明确报出单价 ¥${incomingPrice}，已留空待补`,
            ...(target ? { target } : {}),
          });
        }
      }
      return { lines, changes, ...(decisions.length ? { decisions: clipDecisions(decisions) } : {}) };
    }
    if (!changed.some(({ item }) => nullablePrice(item.price) !== null)) {
      return { lines, changes };
    }
  }
  const sales = variants.length ? await readHistoricalSales(client, accountId, partyIds) : [];
  const directory = sourceText ? await readDirectory(client, accountId) : undefined;
  const rawNormalizedSource = sourceText === undefined ? undefined : normalizeCatalogSpec(sourceText);
  const normalizedSource = rawNormalizedSource === undefined ? undefined : catalogKey(rawNormalizedSource);
  const mention = normalizedSource === undefined ? undefined : pinyinMentions(normalizedSource);
  const changedItems = new Set(changed.map(row => row.item));
  const singleChangedItem = changed.length === 1;
  const unitSynonymUnits = (hint: string | null | undefined) => {
    const units: string[] = [];
    for (const match of hint?.matchAll(/原报「([^」]+)」已按「([^」]+)」匹配/g) ?? []) units.push(match[1], match[2]);
    return units;
  };
  const allCatalogDraftItems = draft.customers.flatMap(customer =>
    customer.items.filter(item => item.product.trim() || changedItems.has(item)));
  const itemMentionInfo = new Map(allCatalogDraftItems.map(item => {
    const previous = previously.get(item.id)?.item;
    const spoken = mention ? mention(catalogKey(item.product)) : undefined;
    const productKey = catalogKey(item.product);
    const aliasTerms = mention ? variants
      .filter(variant => catalogKey(variant.product) === productKey)
      .flatMap(variant => variant.aliases)
      .flatMap(alias => {
        const found = mention(catalogKey(alias));
        return found ? [alias, found] : [];
      }) : [];
    const baseTerms = [
      item.brand && item.product ? `${item.brand}${item.product}` : '',
      item.brand && item.product ? `${item.brand} ${item.product}` : '',
      item.product, spoken ?? '', previous?.product ?? '', ...aliasTerms,
    ].filter(Boolean);
    const specKeyVal = catalogKey(normalizeCatalogSpec(item.specification));
    const specQualified = buildSpecQualifiedMentions(baseTerms, specTermsOf(item.specification));
    return [item, { baseTerms, specKeyVal, specQualified }] as const;
  }));
  const targets = draft.customers.flatMap(customer => customer.items.filter(item => item.product.trim() || changedItems.has(item)).map(item => {
    const previous = previously.get(item.id);
    const aliases = directory?.aliases.filter(alias => alias.customerId === customer.partyId) ?? [];
    const selfSpecKey = itemMentionInfo.get(item)?.specKeyVal ?? '';
    const otherMentions = changedItems.has(item)
      ? [
        ...changed.filter(row => row.item !== item).flatMap(row => itemMentionInfo.get(row.item)?.baseTerms ?? []),
        ...allCatalogDraftItems
          .filter(peer => peer !== item && sameProductForSpec(item, peer)
            && (itemMentionInfo.get(peer)?.specKeyVal ?? '') !== selfSpecKey)
          .flatMap(peer => itemMentionInfo.get(peer)?.specQualified ?? []),
      ]
      : [];
    const peerSpecEntries = changedItems.has(item)
      ? allCatalogDraftItems
        .filter(peer => peer !== item)
        .map(peer => ({ product: peer.product, brand: peer.brand, specification: peer.specification }))
      : [];
    const customerMentions = changedItems.has(item)
      ? collectCustomerMentions(customer, previous?.customer, directory)
      : [];
    const otherCustomerMentions = changedItems.has(item)
      ? collectOtherCustomerMentions(customer, customerMentions, draft.customers, previously, directory)
      : [];
    const grounded = normalizedSource !== undefined && rawNormalizedSource !== undefined && mention && changedItems.has(item)
      ? groundedCatalogDetails(
        item, previous?.item, normalizedSource, variants, mention, rawNormalizedSource, singleChangedItem,
        otherMentions, customerMentions, otherCustomerMentions, peerSpecEntries,
      )
      : { item, unitGrounded: true, groundedUnits: [] as string[], scopeUnits: [] as string[], omittedSpokenUnit: false, spokenProduct: undefined, spokenBrandProduct: undefined };
    const input = grounded.item;
    const strippedDetail = changedItems.has(item) && (input.product !== item.product
      || input.brand !== item.brand || input.specification !== item.specification);
    const catalogMatch = matchCatalogItem(input, variants);
    const rawMatch = customer.partyId && grounded.unitGrounded && !grounded.omittedSpokenUnit
      ? disambiguateCatalogMatch(input, catalogMatch, customer.partyId, sales, customerPrices)
      : catalogMatch;
    const match: CatalogMatch = !grounded.unitGrounded
      ? 'variant' in rawMatch
        ? { status: 'unit_mismatch', candidates: [rawMatch.variant], matchMethod: rawMatch.matchMethod,
          hint: UNGROUNDED_UNIT_HINT }
        : rawMatch.status === 'unit_mismatch'
          ? { ...rawMatch, hint: UNGROUNDED_UNIT_HINT }
          : rawMatch.status === 'ambiguous'
            ? { ...rawMatch, hint: [UNGROUNDED_UNIT_HINT, rawMatch.hint].filter(Boolean).join(' · ') }
            : rawMatch
      : rawMatch;
    const matchedVariants = 'variant' in match ? [match.variant] : match.candidates;
    // 同层单位归一后，原话里按原报单位或库内等价单位报的价都算这一行，绝不放行跨层或未核验单位报价。
    const activeUnit = match.status === 'active' && match.unitSynonym ? (match.variant.unit ?? input.unit) : input.unit;
    const samePreviousUnit = !previous?.item || catalogKey(previous.item.unit) === catalogKey(input.unit);
    const inheritedSynonymUnits = [
      ...unitSynonymUnits(item.priceHint),
      ...(samePreviousUnit ? unitSynonymUnits(previous?.item.priceHint) : []),
    ].filter(unit => sameUnitTier(unit, activeUnit));
    const quoteUnits = grounded.unitGrounded ? [...new Set([
      ...('unitSynonym' in match && match.unitSynonym ? [input.unit, match.unitSynonym.from, match.unitSynonym.to] : []),
      ...grounded.groundedUnits,
      ...inheritedSynonymUnits,
    ].map(unit => unit.trim()).filter(Boolean))] : [];
    return { item, input, strippedDetail, match, unitGrounded: grounded.unitGrounded, scopeUnits: grounded.scopeUnits,
      spokenProduct: grounded.spokenProduct, spokenBrandProduct: grounded.spokenBrandProduct, quote: {
      products: [input.product, grounded.spokenProduct ?? '', previous?.item.product ?? '', ...matchedVariants.flatMap(variant => variant.aliases)],
      customers: [customer.customer, previous?.customer ?? '', ...aliases.map(alias => alias.alias)],
      specifications: [input.specification, input.brand,
        ...('variant' in match && match.variant.flavorOrGrade ? [match.variant.flavorOrGrade] : [])],
      unit: match.status === 'active' && match.customerDisambiguated && !catalogKey(input.unit)
        ? match.variant.unit ?? input.unit : input.unit,
      ...(quoteUnits.length ? { units: quoteUnits } : {}),
      requireProductMention: !previous?.item.product.trim(),
    } };
  }));
  const quotes = targets.map(row => row.quote);
  const byItem = new Map(targets.map(row => [row.item, row]));
  for (const { customer, item, index } of changed) {
    const { input, strippedDetail, match, unitGrounded, scopeUnits, quote, spokenProduct, spokenBrandProduct } = byItem.get(item)!;
    const previous = previously.get(item.id)?.item;
    if (strippedDetail) {
      decisions.push({
        ruleId: 'catalog.stripped_ungrounded_detail',
        decision: 'modify',
        layer: 'catalog',
        reason: '剥离原话未提及的品牌或规格信息',
        ...(item.product.trim() ? { target: item.product.trim() } : {}),
      });
    }
    const incomingPrice = nullablePrice(input.price);
    const priceChanged = nullablePrice(previous?.price ?? null) !== incomingPrice;
    // 无货品库时，文字改价可能仍带着旧的熟客价来源，须按原话重新核价。
    const freshPrice = incomingPrice !== null && ((input.priceSource === 'customer_price' && priceChanged)
      || (input.priceSource == null || input.priceSource === 'spoken')
        && (priceChanged || previous?.unit !== input.unit || (input.priceSource === 'spoken' && previous?.priceSource !== 'spoken')));
    const quoted = sourceText && unitGrounded ? quotedLinePrices(sourceText, quote, quotes) : [];
    const imagePrice = sourceText === undefined && freshPrice;
    const purePriceReply = Boolean(freshPrice && unitGrounded && previous && nullablePrice(previous.price) === null
      && changed.length === 1 && !itemIdentityChanged(input, previous) && isPurePriceReply(sourceText, incomingPrice));
    let candidate = input;
    if (imagePrice) {
      candidate = { ...input, price: null, priceSource: null };
    } else if (!unitGrounded) {
      candidate = { ...input, price: null, priceSource: null };
      if (freshPrice) {
        const target = `${customer.customer} ${input.product || item.product}`.trim();
        decisions.push({
          ruleId: 'catalog.ungrounded_text_price_cleared',
          decision: 'block',
          layer: 'catalog',
          reason: `${UNGROUNDED_UNIT_HINT}，已清空单价 ¥${incomingPrice}`,
          ...(target ? { target } : {}),
        });
      }
    } else if (freshPrice && (quoted.includes(yuanToCents(incomingPrice)) || purePriceReply)) {
      candidate = { ...input, priceSource: 'spoken' };
    } else if (freshPrice) {
      const protectPrevious = unitGrounded && previous && !itemIdentityChanged(input, previous)
        && (previous.priceSource == null || previous.priceSource === 'manual' || previous.priceSource === 'spoken');
      candidate = { ...input, price: protectPrevious ? previous.price : null,
        priceSource: protectPrevious ? previous.priceSource : null };
      if (!protectPrevious) {
        const target = `${customer.customer} ${input.product || item.product}`.trim();
        decisions.push({
          ruleId: 'catalog.ungrounded_text_price_cleared',
          decision: 'block',
          layer: 'catalog',
          reason: `原话未明确报出单价 ¥${incomingPrice}，已留空待补`,
          ...(target ? { target } : {}),
        });
      }
    }
    const next = resolveCatalogAutoPrice(candidate, match, customer.partyId, sales, unitGrounded ? customerPrices : []);
    if (!unitGrounded
      && (incomingPrice !== null || scopeUnits.length > 0 || Boolean(previous && isUngroundedUnitMismatch(previous)))
      && (next.catalogStatus === 'unmatched' || next.catalogStatus === 'external')) {
      next.catalogStatus = 'unit_mismatch';
      next.priceHint = UNGROUNDED_UNIT_HINT;
    }
    const lineTarget = `${customer.customer} ${next.product || item.product}`.trim();
    if (match.status === 'active' && match.customerDisambiguated) {
      decisions.push({
        ruleId: 'catalog.customer_memory_disambiguated',
        decision: 'modify',
        layer: 'catalog',
        reason: '按熟客历史常买规格自动消歧并带出单价',
        target: lineTarget,
      });
    } else if (match.status === 'active' && match.autoMatchedNote) {
      decisions.push({
        ruleId: 'catalog.unique_similar_matched',
        decision: 'modify',
        layer: 'catalog',
        reason: match.autoMatchedNote,
        target: lineTarget,
      });
    } else if ((match.status === 'unit_mismatch' || next.catalogStatus === 'unit_mismatch') && next.price === null) {
      decisions.push({
        ruleId: 'catalog.unit_mismatch_price_cleared',
        decision: 'block',
        layer: 'catalog',
        reason: (match.status === 'unit_mismatch' ? match.hint : next.priceHint) || '计价单位与货品库不一致，单价留空待补',
        ...(lineTarget ? { target: lineTarget } : {}),
      });
    } else if ((match.status === 'ambiguous' || match.status === 'discontinued') && next.price === null) {
      decisions.push({
        ruleId: 'catalog.ambiguous_or_discontinued',
        decision: 'block',
        layer: 'catalog',
        reason: match.status === 'discontinued' ? '命中已下架货品，单价留空待核实' : '命中库内同名多款货品，单价留空待选款',
        ...(lineTarget ? { target: lineTarget } : {}),
      });
    }
    if (imagePrice && next.price === null && yuanToCents(incomingPrice) > 0) {
      next.priceHint = [next.priceHint, `图片疑似标价 ¥${incomingPrice}（未自动填入，请核对）`].filter(Boolean).join(' · ');
      decisions.push({
        ruleId: 'catalog.image_price_withheld',
        decision: 'block',
        layer: 'catalog',
        reason: `图片疑似标价 ¥${incomingPrice}，未自动落价待核对`,
        ...(lineTarget ? { target: lineTarget } : {}),
      });
    }
    if (quoted.length > 1 && (next.priceSource === 'catalog' || next.priceSource === 'customer_history'
      || next.priceSource === 'customer_price')) {
      next.price = null;
      next.priceSource = null;
      next.priceHint = [next.priceHint, '原话有多个单价，请核对'].filter(Boolean).join(' · ');
      decisions.push({
        ruleId: 'catalog.multi_quote_price_cleared',
        decision: 'block',
        layer: 'catalog',
        reason: '原话有多个单价冲突，已清空自动配价待核对',
        ...(lineTarget ? { target: lineTarget } : {}),
      });
    }
    const unchanged = Boolean(previous && sameDraftItem(previous, next));
    const finalItem = unchanged ? structuredClone(previous!) : next;
    customer.items[index] = finalItem;
    appendConfirmedUnit(customer, previous, finalItem);
    if (unchanged) continue;
    const update = catalogPriceUpdate(customer, previous ?? { ...item, price: null, priceSource: null }, next);
    const spokenName = spokenBrandProduct && spokenBrandProduct !== catalogKey(input.brand + input.product)
      ? spokenBrandProduct : spokenProduct && spokenProduct !== catalogKey(input.product) ? spokenProduct : undefined;
    if (!update && !spokenName && JSON.stringify(next) === JSON.stringify(item)) continue;
    const aligned = [next.product, next.brand, next.specification].join(' ') !== [item.product, item.brand, item.specification].join(' ');
    if (aligned || spokenName) lines.push(`${customer.customer} ${spokenName ?? [item.brand, item.product].filter(Boolean).join(' ')} → ${[next.brand, next.product, next.specification].filter(Boolean).join(' ')}`.trim());
    if (update) lines.push(update.text);
    if (next.priceHint) lines.push(`${next.product}：${next.priceHint}`);
    changes.push({ draftCustomerId: customer.id, lineId: item.id, product: next.product,
      status: next.catalogStatus, priceSource: next.priceSource, price: next.price, priceHint: next.priceHint ?? null,
      ...(match.matchMethod ? { matchMethod: match.matchMethod } : {}), ...(spokenName ? { spokenName } : {}),
      input: { product: input.product, brand: input.brand, specification: input.specification, unit: input.unit } });
  }
  return { lines, changes, ...(decisions.length ? { decisions: clipDecisions(decisions) } : {}) };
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

  summary(accountId: string) {
    return readAccount(this.pool, accountId, async client => summarizeCatalog(await loadCatalog(client, accountId)));
  }

  search(accountId: string, query: string) {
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

  chooseDraftCatalog(accountId: string, value: unknown) {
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
