import {
  catalogKey, modifierStems, normalizeCatalogSpec, parseSpecTokens, sameUnitTier,
  type CatalogVariant,
} from '../miniprogram/core/catalog';
import type { CustomerDirectory } from '../miniprogram/core/memory';
import { yuanToCents, type ItemInput } from '../miniprogram/core/orders';
import { toPinyinTokens } from '../miniprogram/core/pinyin';
import { spokenNumbers } from '../miniprogram/core/spoken-numbers';
import type { CustomerDraft } from '../miniprogram/core/trips';

export const UNGROUNDED_UNIT_HINT = '原话未提到该计价单位，请核对单位后再配价';

export function isUngroundedUnitMismatch(
  item: Pick<ItemInput, 'catalogStatus' | 'catalogVariantId' | 'priceHint'>,
): boolean {
  return (item.catalogStatus === 'unit_mismatch' || item.catalogStatus === 'ambiguous')
    && !item.catalogVariantId
    && Boolean(item.priceHint?.includes(UNGROUNDED_UNIT_HINT));
}

export function pinyinMentions(source: string) {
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

export type SpecClauseScope = {
  specQualifiedSelfMentions?: readonly string[];
  selfSpecTokens?: readonly string[];
  otherSpecGroups?: readonly (readonly string[])[];
  hasDifferentSpecPeer?: boolean;
};

export function sameProductForSpec(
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

export function specTokenList(specification: string): string[] {
  const normalized = normalizeCatalogSpec(specification);
  if (!normalized) return [];
  const parsed = parseSpecTokens(normalized);
  if (parsed.tokens.length) return parsed.tokens;
  const key = catalogKey(normalized);
  return key ? [key] : [];
}

export function specTermsOf(specification: string): string[] {
  const normalized = normalizeCatalogSpec(specification);
  if (!normalized) return [];
  const parsed = parseSpecTokens(normalized);
  return [...new Set([normalized, ...parsed.tokens].map(term => term.trim()).filter(Boolean))];
}

export function buildSpecQualifiedMentions(baseMentions: readonly string[], specTerms: readonly string[]): string[] {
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

export function evaluateUnitGrounding(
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

export function groundedCatalogDetails(item: ItemInput, previous: ItemInput | undefined, source: string,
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

export function isPurePriceReply(sourceText: string | undefined, price: string): boolean {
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

export function collectCustomerMentions(
  customer: CustomerDraft,
  previousCustomer: string | undefined,
  directory: CustomerDirectory | undefined,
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

export function collectOtherCustomerMentions(
  customer: CustomerDraft,
  selfMentions: readonly string[],
  draftCustomers: readonly CustomerDraft[],
  previously: ReadonlyMap<string, { readonly customer: string }>,
  directory: CustomerDirectory | undefined,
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
