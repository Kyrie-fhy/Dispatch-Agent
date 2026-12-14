import {
  catalogKey, disambiguateCatalogMatch, matchCatalogItem, normalizeCatalogSpec, quotedLinePrices,
  resolveCatalogAutoPrice, sameUnitTier,
  type CatalogMatch, type CatalogVariant,
} from './catalog-core/catalog';
import type { CatalogChoiceItem, CatalogPriceUpdateItem, CatalogSummaryResponse, ReferencePrice } from '../miniprogram/core/api-types';
import type { CustomerDirectory, CustomerPriceRecord, HistoricalSale } from '../miniprogram/core/memory';
import { nullablePrice, yuanToCents, type ItemInput } from '../miniprogram/core/orders';
import type { CustomerDraft, TripDraft } from '../miniprogram/core/trips';
import { clipDecisions, type ControlDecision } from './agent/decisions';
import {
  buildSpecQualifiedMentions, collectCustomerMentions, collectOtherCustomerMentions, evaluateUnitGrounding,
  groundedCatalogDetails, isPurePriceReply, isUngroundedUnitMismatch, pinyinMentions, sameProductForSpec,
  specTermsOf, specTokenList, UNGROUNDED_UNIT_HINT,
} from './catalog-grounding';
import { itemIdentityChanged } from './draft-input';

export type CatalogPriceUpdate = CatalogPriceUpdateItem;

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

function sameReferencePrices(left?: readonly ReferencePrice[] | null, right?: readonly ReferencePrice[] | null): boolean {
  const a = left ?? [];
  const b = right ?? [];
  if (a.length !== b.length) return false;
  return a.every((entry, index) => entry.price === b[index].price && (entry.unit ?? '') === (b[index].unit ?? ''));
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
    && sameReferencePrices(left.referencePrices, right.referencePrices)
    && (left.sourceMaterialId ?? null) === (right.sourceMaterialId ?? null);
}

export function summarizeCatalog(catalog: readonly CatalogVariant[]): CatalogSummaryResponse {
  return {
    productCount: new Set(catalog.map(variant => variant.productId)).size,
    variantCount: catalog.length,
    activeVariantCount: catalog.filter(variant => variant.status === 'active').length,
    discontinuedVariantCount: catalog.filter(variant => variant.status === 'discontinued').length,
    missingUnitVariantCount: catalog.filter(variant => variant.unit === null).length,
  };
}

export function catalogChoiceCandidates(match: CatalogMatch): CatalogVariant[] {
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

export function suggestCatalogChoices(draft: TripDraft, catalog: readonly CatalogVariant[]): CatalogChoiceItem[] {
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

export type CatalogDraftPrior = {
  readonly item: ItemInput;
  readonly partyId: CustomerDraft['partyId'];
  readonly customer: string;
};

export type CatalogChangedRow = {
  readonly customer: CustomerDraft;
  readonly item: ItemInput;
  readonly index: number;
};

export type CatalogDraftChange = {
  draftCustomerId: string;
  lineId: string;
  product: string;
  status: ItemInput['catalogStatus'];
  priceSource: ItemInput['priceSource'];
  price: string | null;
  priceHint: string | null;
  matchMethod?: CatalogMatch['matchMethod'];
  spokenName?: string;
  input: Pick<ItemInput, 'product' | 'brand' | 'specification' | 'unit'>;
};

export type CatalogApplyResult = {
  lines: string[];
  changes: CatalogDraftChange[];
  decisions?: ControlDecision[];
};

function appendConfirmedUnit(lines: string[], customer: CustomerDraft, previous: ItemInput | undefined, finalItem: ItemInput) {
  if (previous && isUngroundedUnitMismatch(previous) && !isUngroundedUnitMismatch(finalItem)
    && finalItem.unit === previous.unit) {
    lines.push(`${customer.customer} ${finalItem.product} 确认单位：${finalItem.unit}`.trim());
  }
}

export function collectChangedDraftItems(draft: TripDraft, before: TripDraft, sourceText?: string) {
  const previously = new Map<string, CatalogDraftPrior>(before.customers.flatMap(customer =>
    customer.items.map(item => [item.id, { item, partyId: customer.partyId, customer: customer.customer }] as const)));
  const changed: CatalogChangedRow[] = draft.customers.flatMap(customer => customer.items.flatMap((item, index) => {
    if (!item.product.trim() && (sourceText !== undefined || nullablePrice(item.price) === null)) return [];
    const prior = previously.get(item.id);
    if (prior?.partyId === customer.partyId && prior?.item && JSON.stringify(prior.item) === JSON.stringify(item)) return [];
    return [{ customer, item, index }];
  }));
  return { previously, changed };
}

export function selectNoCatalogInspectable(
  changed: readonly CatalogChangedRow[],
  previously: ReadonlyMap<string, CatalogDraftPrior>,
) {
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
  return { isFreshTextPrice, textPricedSet, inspectable };
}

export function applyNoCatalogTextGuards(params: {
  draft: TripDraft;
  previously: ReadonlyMap<string, CatalogDraftPrior>;
  changed: readonly CatalogChangedRow[];
  sourceText: string;
  directory: CustomerDirectory | undefined;
  isFreshTextPrice: (item: ItemInput) => boolean;
  textPricedSet: ReadonlySet<ItemInput>;
  inspectable: readonly CatalogChangedRow[];
}): CatalogApplyResult {
  const { draft, previously, changed, sourceText, directory, isFreshTextPrice, textPricedSet, inspectable } = params;
  const lines: string[] = [];
  const decisions: ControlDecision[] = [];
  const changes: CatalogDraftChange[] = [];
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
      appendConfirmedUnit(lines, customer, previous, customer.items[index]);
      continue;
    }
    const freshTextPrice = isFreshTextPrice(item);
    const incomingPrice = nullablePrice(item.price)!;
    if (!freshTextPrice && unitGrounded) {
      appendConfirmedUnit(lines, customer, previous, customer.items[index]);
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
      appendConfirmedUnit(lines, customer, previous, customer.items[index]);
      continue;
    }
    const protectPrevious = unitGrounded && previous && !itemIdentityChanged(item, previous)
      && (previous.priceSource == null || previous.priceSource === 'manual' || previous.priceSource === 'spoken');
    const clearedItem: ItemInput = { ...item, price: protectPrevious ? previous.price : null,
      priceSource: protectPrevious ? previous.priceSource : null,
      ...(!unitGrounded && !protectPrevious ? { catalogStatus: 'unit_mismatch' as const, priceHint: UNGROUNDED_UNIT_HINT } : {}) };
    customer.items[index] = previous && sameDraftItem(previous, clearedItem)
      ? structuredClone(previous) : clearedItem;
    appendConfirmedUnit(lines, customer, previous, customer.items[index]);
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

export function applyCatalogMatchesToDraft(params: {
  draft: TripDraft;
  previously: ReadonlyMap<string, CatalogDraftPrior>;
  changed: readonly CatalogChangedRow[];
  variants: readonly CatalogVariant[];
  customerPrices: readonly CustomerPriceRecord[];
  sales: readonly HistoricalSale[];
  directory: CustomerDirectory | undefined;
  sourceText: string | undefined;
}): CatalogApplyResult {
  const { draft, previously, changed, variants, customerPrices, sales, directory, sourceText } = params;
  const lines: string[] = [];
  const decisions: ControlDecision[] = [];
  const changes: CatalogDraftChange[] = [];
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
          ? (() => {
            const { referencePrices: _ignored, ...rest } = rawMatch;
            return { ...rest, hint: UNGROUNDED_UNIT_HINT };
          })()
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
      delete next.referencePrices;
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
    appendConfirmedUnit(lines, customer, previous, finalItem);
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
