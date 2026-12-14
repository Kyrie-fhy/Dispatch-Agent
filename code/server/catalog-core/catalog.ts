import { lookupDeliveredPrice, normalizeMemoryText, type CustomerPriceRecord, type HistoricalSale } from '../../miniprogram/core/memory';
import { spokenNumbers } from '../../miniprogram/core/spoken-numbers';
import { money, nullablePrice, yuanToCents, type ItemInput, type ReferencePrice } from '../../miniprogram/core/orders';
import { pinyinSimilarity, toFuzzyPinyinTokens, toPinyinTokens } from './pinyin';
import { bulkUnits, pieceUnits, sameUnitTier, unitTier, type UnitTier } from '../../miniprogram/core/units';

export { bulkUnits, pieceUnits, sameUnitTier, unitTier, type UnitTier };

export const catalogCsvColumns = [
  '总商品号', '规格序号', '分类', '原商品名', '品牌', '标准品名', '包装规格', '售卖规格', '计价单位',
  '挂牌价(元)', '销售状态', '详情核实状态', '备注/纠偏线索',
] as const;

export interface CatalogRow {
  productCode: string;
  variantCode: string;
  category: string;
  product: string;
  brand: string;
  packaging: string;
  flavorOrGrade: string | null;
  specification: string;
  unit: string | null;
  priceCents: number;
  status: 'active' | 'discontinued';
  aliases: string[];
  brandAliases?: string[];
  originalName?: string;
  verificationStatus?: string;
  remarks?: string;
}

export interface CatalogVariant extends CatalogRow {
  productId: string;
  variantId: string;
}

export function catalogKey(value: string | null | undefined): string {
  return normalizeMemoryText(value?.normalize('NFKC')).replace(/\s+/g, '').replace(/[‐‑–—－]/g, '-');
}

export function normalizeCatalogSpec(value: string): string {
  return value.trim().normalize('NFKC').replace(/\s*\(\s*(?:原写|原标|原记|详情页标)[^()]*\)/g, '').trim()
    .replace(/(\d)\s*(千克|公斤|克|kg|g|ml|l)(?![a-z])/gi,
      (_, number: string, unit: string) => number + ({ 千克: 'kg', 公斤: 'kg', 克: 'g' }[unit] ?? unit.toLowerCase()))
    .replace(/[‐‑–—－]/g, '-');
}

function csvCells(csv: string): string[][] {
  const rows: string[][] = [];
  let fields: string[] = [];
  let value = '';
  let quoted = false;
  let closed = false;
  const finish = () => {
    fields.push(value);
    value = '';
    closed = false;
  };
  const endRow = () => {
    const present = fields.length > 0 || Boolean(value.trim()) || closed;
    finish();
    if (present) rows.push(fields);
    fields = [];
  };
  for (let offset = 0; offset < csv.length; offset++) {
    const char = csv[offset];
    if (quoted) {
      if (char !== '"') value += char;
      else if (csv[offset + 1] === '"') { value += '"'; offset++; }
      else { quoted = false; closed = true; }
    } else if (char === '"') {
      if (closed || value) throw new Error('CSV 引号格式不正确');
      quoted = true;
    } else if (char === ',') finish();
    else if (char === '\r' || char === '\n') {
      endRow();
      if (char === '\r' && csv[offset + 1] === '\n') offset++;
    } else {
      if (closed) throw new Error('CSV 引号后须为分隔符或换行');
      value += char;
    }
  }
  if (quoted) throw new Error('CSV 引号未闭合');
  endRow();
  return rows;
}

function catalogAliasClues(remarks: string) {
  const clues: { label: string; value: string }[] = [];
  const cue = /(?:(?:品牌|厂牌)(?:似为|全称|名称|名|为|是)?|包装(?:上)?(?:的)?(?:全称|名称|品名|(?:实际|实|上)?印(?:有|着)?|标(?:注|为)?|写(?:着|为)?)|(?:建议|可)?(?:添加|加|补充|补|增加|新增|设为|记为|用作)(?:一个)?别名|别名(?:为|是)?|原(?:商品)?名(?:原)?(?:写|标|为|叫|是)(?:作|为)?|原(?:写|标|记|称|叫|作)(?:为|作)?|(?:实际|实为|应为|更正为|纠正为|正确(?:品名|名称)为|应写作|误写为|俗称|又称|也叫|简称(?:为)?))/g;
  const quotedPattern = /「[^」]*」|『[^』]*』|“[^”]*”|"[^"]*"|《[^》]*》|‘[^’]*’|'[^']*'/g;
  const searchable = remarks.replace(quotedPattern, value => ' '.repeat(value.length));
  let match: RegExpExecArray | null;
  while ((match = cue.exec(searchable))) {
    const remainder = remarks.slice(match.index + match[0].length).trim();
    const tail = remainder.replace(/^[:：=]\s*/, '');
    const quoted = tail.match(/^[「『“"《‘']([^」』”"》’']+)[」』”"》’']/);
    if (/^(品牌|厂牌)$/.test(match[0]) && !quoted && !/^[:：=]/.test(remainder)) continue;
    const raw = quoted?.[1] ?? tail.split(/[；;，,。\r\n（(]|(?:并非|而非|应为|实为|实际|建议|原写|原名|包装)/)[0].trim();
    if (raw && !/^[-\d.]+(?:[a-z%]+)?$/i.test(raw)) clues.push({ label: match[0], value: raw });
  }
  return clues;
}

function uniqueAliases(values: readonly string[]) {
  const seen = new Set<string>();
  return values.map(value => value.trim()).filter(value => {
    const key = catalogKey(value);
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function extractCatalogAliases(original: string, remarks: string): string[] {
  return uniqueAliases([original, ...catalogAliasClues(remarks).map(clue => clue.value)]);
}

const exportDetailsMarker = '[Dispatch Catalog v1] ';
const formulaPrefix = (value: string) => /^[=+\-@\t\r\n]/u.test(value.normalize('NFKC').replace(/^ +/u, ''))
  || /^[=+\-@]/u.test(value.normalize('NFKC').trimStart());

function safeCsvText(value: string) {
  return formulaPrefix(value) || value.startsWith("'") ? "'" + value : value;
}

function readCsvText(value: string, invalid: (reason: string) => never) {
  if (formulaPrefix(value)) invalid('文本单元格疑似含电子表格公式');
  if (value.startsWith("'") && (value.startsWith("''") || formulaPrefix(value.slice(1)))) return value.slice(1);
  return value.trim();
}

function saleFlavor(saleSpec: string) {
  const sale = normalizeCatalogSpec(saleSpec);
  return !sale || /^(?:单规格|未点开(?:\(.*\))?|\d*\s*[箱袋盒包板卷件桶瓶个支提盘条只组份](?:\s*[/／]\s*[箱袋盒包板卷件桶瓶个支提盘条只组份])?)$/.test(sale)
    ? null : sale;
}

export function exportCatalogCsv(rows: readonly CatalogRow[]) {
  const quote = (value: string) => '"' + value.replace(/"/g, '""') + '"';
  const records = rows.map(row => {
    // The standard remarks column carries metadata for lossless alias and manual-spec round trips.
    const saleSpec = row.flavorOrGrade ?? '';
    const details = JSON.stringify({ aliases: row.aliases, brandAliases: row.brandAliases ?? [],
      packaging: normalizeCatalogSpec(row.packaging), saleSpec: normalizeCatalogSpec(saleSpec),
      specification: row.specification, flavorOrGrade: row.flavorOrGrade });
    return [row.productCode, row.variantCode, row.category, row.originalName ?? '', row.brand, row.product,
      row.packaging, saleSpec, row.unit ?? '', money(row.priceCents),
      row.status === 'active' ? '在售' : '已下架', row.verificationStatus ?? '',
      (row.remarks ? row.remarks + '\n' : '') + exportDetailsMarker + details].map(value => quote(safeCsvText(value)));
  });
  return '\uFEFF' + [catalogCsvColumns, ...records].map(row => row.join(',')).join('\r\n') + '\r\n';
}

export function parseCatalogCsv(input: string, maxRows = Infinity): CatalogRow[] {
  if (/[\0\uFFFD\uD800-\uDFFF]/u.test(input)) throw new Error('CSV 须使用有效的 UTF-8 文本');
  const [header, ...records] = csvCells(input.replace(/^\uFEFF/, ''));
  if (!header || header.length !== catalogCsvColumns.length || !catalogCsvColumns.every((name, i) => name === header[i].trim())) {
    throw new Error('货品 CSV 表头须为标准 13 列');
  }
  if (records.length > maxRows) throw new Error(`货品 CSV 最多支持 ${maxRows} 条规格`);
  const seen = new Set<string>();
  const products = new Map<string, string>();
  return records.map((cells, index) => {
    const invalid = (reason: string): never => { throw new Error(`货品 CSV 第 ${index + 2} 行：${reason}`); };
    if (cells.length !== catalogCsvColumns.length) invalid('必须包含 13 列');
    const [productCode, variantCode, category, originalName, brand, product, rawSpec, saleSpec, rawUnit, price, status,
      verificationStatus, rawRemarks] = cells.map((cell, column) => column === 9 ? cell.trim() : readCsvText(cell, invalid));
    if (!productCode || !variantCode || !product) invalid('总商品号、规格序号和标准品名必填');
    if ([product, brand, rawSpec, saleSpec, rawUnit].some(field => field.length > 200)) invalid('规格字段过长');
    const key = JSON.stringify([productCode, variantCode]);
    if (seen.has(key)) invalid('总商品号与规格序号重复');
    seen.add(key);
    const marker = rawRemarks.lastIndexOf('\n' + exportDetailsMarker) + 1;
    const hasDetails = rawRemarks.startsWith(exportDetailsMarker, marker);
    const remarks = hasDetails ? rawRemarks.slice(0, Math.max(0, marker - 1)) : rawRemarks;
    const productIdentity = JSON.stringify([product, brand, category]);
    if (products.has(productCode) && products.get(productCode) !== productIdentity) invalid('同一总商品号的标准品名、品牌和分类须一致');
    products.set(productCode, productIdentity);
    const priceCents = yuanToCents(price);
    if (!Number.isSafeInteger(priceCents) || priceCents <= 0) invalid('挂牌价须为大于零且最多两位小数的金额');
    if (status !== '在售' && status !== '已下架') invalid('销售状态须为在售或已下架');
    const packaging = normalizeCatalogSpec(rawSpec);
    let flavorOrGrade = saleFlavor(saleSpec);
    let specification = [packaging, flavorOrGrade].filter(Boolean).join('·');
    let aliases = [originalName];
    let brandAliases: string[] = [];
    if (hasDetails) {
      try {
        const details = JSON.parse(rawRemarks.slice(marker + exportDetailsMarker.length));
        const validAliases = (value: unknown): value is string[] => Array.isArray(value)
          && value.every(alias => typeof alias === 'string' && !/[\0\uFFFD\uD800-\uDFFF]/u.test(alias));
        if (!validAliases(details.aliases) || !validAliases(details.brandAliases)
          || typeof details.specification !== 'string' || /[\0\uFFFD\uD800-\uDFFF]/u.test(details.specification)
          || (details.flavorOrGrade !== null && (typeof details.flavorOrGrade !== 'string'
            || /[\0\uFFFD\uD800-\uDFFF]/u.test(details.flavorOrGrade) || details.flavorOrGrade.length > 200))) {
          invalid('回导备注中的规格或别名格式无效');
        }
        ({ aliases, brandAliases } = details);
        if (packaging === details.packaging && normalizeCatalogSpec(saleSpec) === details.saleSpec) {
          ({ specification, flavorOrGrade } = details);
        }
      } catch { invalid('回导备注格式无效'); }
    } else {
      for (const { label, value } of catalogAliasClues(remarks)) {
        const isBrandClue = /^(?:品牌|厂牌)|^包装(?:上)?(?:的)?全称$/.test(label);
        const namesProduct = specKey(value).includes(specKey(product));
        (isBrandClue && !namesProduct ? brandAliases : aliases).push(value);
      }
    }
    if (specification.length > 200) invalid('标准规格过长');
    return {
      productCode, variantCode, category, product, brand, packaging, flavorOrGrade, specification,
      unit: rawUnit ? catalogKey(rawUnit) : null, priceCents, originalName, verificationStatus, remarks,
      status: status === '在售' ? 'active' : 'discontinued', aliases: uniqueAliases(aliases), brandAliases: uniqueAliases(brandAliases),
    };
  });
}

type MatchFields = Pick<ItemInput, 'product' | 'brand' | 'specification' | 'unit' | 'catalogProductId' | 'catalogVariantId' | 'catalogStatus' | 'priceHint'>;
export type CatalogMatch = (
  | { status: 'active'; variant: CatalogVariant; unitSynonym?: { from: string; to: string };
    autoMatchedNote?: string; customerDisambiguated?: boolean }
  | { status: 'discontinued'; variant: CatalogVariant }
  | { status: 'unit_mismatch'; candidates: CatalogVariant[]; hint: string; referencePrices?: ReferencePrice[]; selectedVariant?: CatalogVariant }
  | { status: 'ambiguous' | 'unmatched' | 'external'; candidates: CatalogVariant[]; hint?: string }
) & { matchMethod?: 'homophone' | 'similar' };

function specKey(value: string) { return catalogKey(normalizeCatalogSpec(value)); }

export function customerPriceKey(input: { product: string; brand?: string; specification?: string; unit: string }) {
  return {
    normalizedProduct: specKey(input.product),
    normalizedBrand: catalogKey(input.brand),
    normalizedSpec: specKey(input.specification ?? ''),
    normalizedUnit: catalogKey(input.unit),
  };
}

// A specification mixes hard facts (weight, volume, count, size) with soft text
// (flavor, grade, series or package wording). Only the hard facts may lock a price.
const numericSpec = /\d+(?:[.\/-]\d+)*(?:[a-zA-Z]+|(?:片装|个\/板|枚|寸|斤|克|千克|公斤|片|个|支|根|只|条|粒|颗|串|块|升|毫升))?/g;

export interface ParsedSpecTokens {
  fullDetail: string;
  hardSpecs: string[];
  textSpecs: string[];
  tokens: string[];
}

export function parseSpecTokens(value: string): ParsedSpecTokens {
  const hardSpecs: string[] = [];
  const textSpecs: string[] = [];
  const tokens: string[] = [];
  for (const fragment of normalizeCatalogSpec(value).split(/[\s·,，;；+]+/u)) {
    if (!fragment) continue;
    let remainder = fragment;
    for (const raw of fragment.match(numericSpec) ?? []) {
      const token = specKey(raw);
      if (token) {
        hardSpecs.push(token);
        tokens.push(token);
      }
      remainder = remainder.replace(raw, '');
    }
    const text = specKey(remainder.replace(/[\/／]+/g, ''));
    if (text && !/\d/.test(text)) {
      textSpecs.push(text);
      tokens.push(text);
    }
  }
  return {
    fullDetail: specKey(value), hardSpecs: [...new Set(hardSpecs)], textSpecs: [...new Set(textSpecs)],
    tokens: [...new Set(tokens)],
  };
}

export function modifierStems(token: string): string[] {
  const stems = [token];
  if (!/\d/.test(token)) {
    const stem = token.endsWith('包装') ? token.slice(0, -2) : token.endsWith('装') ? token.slice(0, -1) : '';
    if (stem && hanLength(stem) >= 2) stems.push(stem);
  }
  return stems;
}

function productNameVariants(name: string): string[] {
  const variants = new Set([name]);
  // "锁鲜装鱼豆腐" also compares as "锁鲜鱼豆腐" when 装 is a series modifier.
  const match = name.match(/^([\u4e00-\u9fff]{2,})装([\u4e00-\u9fff]{2,})$/u);
  if (match) variants.add(match[1] + match[2]);
  return [...variants];
}

function nameQueries(bases: readonly string[], groups: readonly (readonly string[])[]): string[] {
  const required = groups.filter(group => group.length);
  if (!required.length) return [...bases];
  const selections = required.reduce<string[][]>((rows, group) =>
    rows.flatMap(row => group.map(stem => [...row, stem])), [[]]);
  const queries = new Set<string>();
  for (const selection of selections) {
    const joined = selection.join('');
    for (const base of bases) {
      queries.add(joined + base);
      queries.add(base + joined);
    }
  }
  return [...queries];
}

function brandRestFor(brand: string, brands: ReadonlySet<string>, same: (a: string, b: string) => boolean): string | null {
  if (!brand) return '';
  let matched: string | null = null;
  for (const key of brands) {
    if (same(brand, key) || (brand.length > key.length && same(brand.slice(0, key.length), key))) {
      if (matched === null || key.length > matched.length) matched = key;
    }
  }
  return matched === null ? null : brand.slice(matched.length);
}

function hardSpecsMatch(keys: ReturnType<typeof variantKeys>, spec: ParsedSpecTokens): boolean {
  if (!spec.hardSpecs.length) return true;
  if (spec.fullDetail && keys.details.has(spec.fullDetail)) return true;
  return spec.hardSpecs.every(token => keys.hardDetails.has(token));
}

function variantKeys(variant: CatalogVariant) {
  const { brand, brandAliases = [], product, aliases, packaging, flavorOrGrade, specification } = variant;
  const brands = new Set([brand, ...brandAliases].map(catalogKey).filter(Boolean));
  const productKey = specKey(product);
  const names = new Set([product, ...aliases].map(specKey).filter(name => name && !brands.has(name)));
  for (const name of [...names]) {
    if (name !== productKey && [...brands].some(key => name.startsWith(key))) continue;
    for (const key of brands) if (!name.startsWith(key)) names.add(key + name);
  }
  const details = new Set([packaging, flavorOrGrade ?? '', specification,
    flavorOrGrade ? packaging + flavorOrGrade : ''].map(specKey).filter(Boolean));
  const hardDetails = new Set(details);
  for (const part of packaging.split(/[\/／]/)) {
    const key = specKey(part);
    if (key) hardDetails.add(key);
  }
  for (const hard of parseSpecTokens(packaging).hardSpecs) hardDetails.add(hard);
  const combined = new Set<string>();
  for (const name of names) for (const detail of details) {
    if (flavorOrGrade && detail === specKey(packaging)) continue;
    combined.add(name + detail);
    combined.add(name + '·' + detail);
    combined.add(detail + name);
  }
  return { names, details, hardDetails, combined, brands, flavorKey: flavorOrGrade ? specKey(flavorOrGrade) : '' };
}

function referencePriceList(candidates: readonly CatalogVariant[]): ReferencePrice[] {
  const entries: ReferencePrice[] = [];
  const seen = new Set<string>();
  for (const variant of candidates) {
    if (!Number.isSafeInteger(variant.priceCents) || variant.priceCents <= 0) continue;
    const price = money(variant.priceCents).replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');
    const unit = variant.unit?.trim() || undefined;
    const key = `${price}\u0000${unit ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    entries.push(unit ? { price, unit } : { price });
    if (entries.length >= 8) break;
  }
  return entries;
}

function unitMismatch(item: MatchFields, candidates: CatalogVariant[]): Extract<CatalogMatch, { status: 'unit_mismatch' }> {
  const unit = item.unit.trim();
  const prices = [...new Set(candidates.map(variant => variant.unit
    ? `${variant.unit} ¥${money(variant.priceCents)}`
    : `¥${money(variant.priceCents)}（未标${unit ? unit + '价' : '计价单位'}）`))];
  const base = `库内仅记 ${prices.join(' / ')}`;
  const referencePrices = referencePriceList(candidates);
  const extra = referencePrices.length ? { referencePrices } : {};
  const reportedTier = unitTier(unit);
  const candidateTiers = new Set(candidates.map(variant => variant.unit ? unitTier(variant.unit) : null));
  if (unit && reportedTier === 'bulk' && candidateTiers.size === 1 && candidateTiers.has('piece')) {
    return { status: 'unit_mismatch', candidates, hint: `原报整件「${unit}」 · ${base}`, ...extra };
  }
  if (unit && reportedTier === 'piece' && candidateTiers.size === 1 && candidateTiers.has('bulk')) {
    return { status: 'unit_mismatch', candidates, hint: `原报散件「${unit}」 · ${base}`, ...extra };
  }
  return { status: 'unit_mismatch', candidates, hint: base, ...extra };
}

export function matchCatalogChoice(item: MatchFields, variant: CatalogVariant): CatalogMatch {
  const unit = catalogKey(item.unit);
  if (variant.unit !== null && variant.unit === unit) return { status: variant.status, variant };
  return matchSynonymUnit(unit, [variant]) ?? { ...unitMismatch(item, [variant]), selectedVariant: variant };
}

function matchSynonymUnit(unit: string, candidates: readonly CatalogVariant[]): CatalogMatch | undefined {
  const tier = unitTier(unit);
  if (tier === 'exact') return;
  const mapped = candidates.filter(variant => variant.unit !== null && unitTier(variant.unit) === tier);
  if (mapped.length === 1 && mapped[0].status === 'active' && mapped[0].unit !== null) {
    return { status: 'active', variant: mapped[0], unitSynonym: { from: unit, to: mapped[0].unit } };
  }
}

const hanLength = (name: string) => name.match(/\p{Script=Han}/gu)?.length ?? 0;
const byCatalogOrder = (a: CatalogVariant, b: CatalogVariant) =>
  Number(a.status === 'discontinued') - Number(b.status === 'discontinued')
  || a.productCode.localeCompare(b.productCode) || a.variantCode.localeCompare(b.variantCode);
const genericSyllables = new Set(toFuzzyPinyinTokens('鱼虾肉丸卷包肠饺'));

const exactSame = (a: string, b: string) => a === b;

function containsSoundSequence(term: string, modifier: string): boolean {
  const wanted = toFuzzyPinyinTokens(modifier);
  if (!wanted.length) return true;
  const tokens = toFuzzyPinyinTokens(term);
  return tokens.some((_, start) => wanted.every((token, offset) => tokens[start + offset] === token));
}

function isContiguousSubarray(needle: readonly string[], haystack: readonly string[]): boolean {
  if (!needle.length || needle.length > haystack.length) return false;
  return haystack.some((_, start) => needle.every((token, offset) => haystack[start + offset] === token));
}

function isContiguousSuffix(needle: readonly string[], haystack: readonly string[]): boolean {
  const start = haystack.length - needle.length;
  return needle.length > 0 && start >= 0 && needle.every((token, offset) => token === haystack[start + offset]);
}

function isOrderedSubsequence(needle: readonly string[], haystack: readonly string[]): boolean {
  let index = 0;
  for (const token of haystack) {
    if (needle[index] === token) index++;
  }
  return index === needle.length;
}

function sameProductEnding(query: readonly string[], term: readonly string[]): boolean {
  return query.length > 0 && term.length > 0 && query[query.length - 1] === term[term.length - 1]
    && isOrderedSubsequence(query, term);
}

const specNumbers = (value: string) => value.match(/\d+(?:[./-]\d+)*/g) ?? [];

function fuzzyCatalogMatch(item: MatchFields, catalog: readonly CatalogVariant[]): CatalogMatch {
  const unmatched: CatalogMatch = { status: 'unmatched', candidates: [] };
  const name = specKey(item.product);
  if (item.catalogProductId || item.catalogVariantId || hanLength(name) < 2) return unmatched;
  const spec = parseSpecTokens(item.specification);
  const productHardSpecs = parseSpecTokens(item.product).hardSpecs;
  const brand = catalogKey(item.brand);
  const keysByVariant = catalog.map(variant => ({ variant, keys: variantKeys(variant) }));
  const sounds = new Map<string, string>();
  const soundKey = (value: string) => {
    let key = sounds.get(value);
    if (key === undefined) {
      // Name punctuation can be ignored, but a decimal point or range is part of a size.
      const numbers = value.match(/\d+(?:[./-]\d+)*/g) ?? [];
      key = JSON.stringify([hanLength(value), toPinyinTokens(value), numbers]);
      sounds.set(value, key);
    }
    return key;
  };
  const sameSound = (a: string, b: string) => a === b || soundKey(a) === soundKey(b);
  const brands = [...new Set(keysByVariant.flatMap(({ keys }) => [...keys.brands]))];
  if (!brand && brands.some(key => sameSound(name, key))) return unmatched;
  const scope = keysByVariant.filter(({ keys }) => hardSpecsMatch(keys, spec)
    && productHardSpecs.every(token => keys.hardDetails.has(token))
    && (!brand || brandRestFor(brand, keys.brands, sameSound) !== null));
  const variantModifiers = (keys: ReturnType<typeof variantKeys>) => {
    const rest = brand ? brandRestFor(brand, keys.brands, sameSound) ?? '' : '';
    const nameModifiers = spec.textSpecs.filter(token =>
      !keys.details.has(token) && !(keys.flavorKey && sameSound(token, keys.flavorKey)));
    const groups = [
      ...(rest ? [modifierStems(rest)] : []),
      ...nameModifiers.map(modifierStems),
    ];
    return { nameModifiers, groups, modifiers: groups.flat() };
  };
  const strict = scope.filter(({ keys }) => {
    const { groups } = variantModifiers(keys);
    return productNameVariants(name).some(base => nameQueries([base], groups).some(query =>
      [...keys.names].some(term => sameSound(query, term) || (brand && sameSound(brand + query, term)))));
  });
  if (strict.length) {
    const candidates = strict.map(({ variant }) => variant).sort(byCatalogOrder);
    return { ...classifyCatalogMatches(item, candidates), matchMethod: 'homophone' };
  }

  // Recognize the longest written or homophonic brand prefix before comparing product names.
  const prefixLengths = brands.filter(key => sameSound(name.slice(0, key.length), key)).map(key => key.length);
  const prefixLength = Math.max(0, ...prefixLengths);
  const prefix = name.slice(0, prefixLength);
  const product = name.slice(prefixLength);
  if (hanLength(product) < 2) return unmatched;
  const qualified = Boolean(prefix || brand);
  const unit = catalogKey(item.unit);
  const bases = productNameVariants(product);
  const ranked = scope.flatMap(({ variant, keys }) => {
    if (prefix && ![...keys.brands].some(key => sameSound(prefix, key))) return [];
    const { nameModifiers, groups, modifiers } = variantModifiers(keys);
    const terms = new Set([...keys.names].map(term => {
      if (term === specKey(variant.product)) return term;
      const qualifier = [...keys.brands].filter(key => term.startsWith(key)).sort((a, b) => b.length - a.length)[0];
      return qualifier ? term.slice(qualifier.length) : term;
    }));
    let score = 0;
    let highConfidenceHit = false;
    for (const base of bases) {
      for (const query of nameQueries([base], groups)) {
        const queryTokens = toFuzzyPinyinTokens(query);
        const queryNumbers = JSON.stringify(specNumbers(query));
        const distinctSounds = new Set(queryTokens.filter(token =>
          !genericSyllables.has(token) && !/^[a-z0-9]$/.test(token)));
        for (const term of terms) {
          if (modifiers.length && !modifiers.some(modifier => containsSoundSequence(term, modifier))) continue;
          const termTokens = toFuzzyPinyinTokens(term);
          if (!termTokens.some(token => distinctSounds.has(token))) continue;
          const sameNumbers = queryNumbers === JSON.stringify(specNumbers(term));
          let value = pinyinSimilarity(query, term);
          // A near match can suggest a choice even when its numeric details forbid automatic pricing.
          if (sameNumbers && value >= 0.84 && queryTokens[0] === termTokens[0]
            && sameProductEnding(queryTokens, termTokens)) highConfidenceHit = true;
          if (hanLength(query) >= 2 && nameModifiers.length === 0 && distinctSounds.size >= 1 && sameNumbers
            && queryTokens.length >= 2 && isContiguousSubarray(queryTokens, termTokens)
            && queryTokens.some(token => distinctSounds.has(token))) {
            if (qualified) {
              value = Math.max(value, 0.62);
            } else if (isContiguousSuffix(queryTokens, termTokens)) {
              value = Math.max(value, 0.78);
            } else {
              value = Math.max(value, 0.74);
            }
          }
          score = Math.max(score, value);
        }
      }
    }
    return score >= (qualified ? 0.55 : 0.72) ? [{ variant, score, highConfidenceHit }] : [];
  }).sort((a, b) => b.score - a.score || Number(b.variant.status === 'active') - Number(a.variant.status === 'active')
    || Number(b.variant.unit === unit) - Number(a.variant.unit === unit)
    || Number(sameUnitTier(b.variant.unit, unit)) - Number(sameUnitTier(a.variant.unit, unit))
    || byCatalogOrder(a.variant, b.variant));
  if (!ranked.length) return unmatched;
  const active = ranked.filter(({ variant }) => variant.status === 'active');
  const activeProducts = new Set(active.map(({ variant }) => variant.productId));
  // A second active product at 0.80 or above is already in ranked and prevents a unique result.
  // Bare suffix matches stay ambiguous choices so out-of-catalog goods (e.g. 牛肉丸 vs 素牛肉丸) are never auto-renamed or priced.
  if (activeProducts.size === 1 && active.some(entry => hanLength(product) >= 4 && entry.highConfidenceHit)) {
    const classified = classifyCatalogMatches(item, active.map(({ variant }) => variant));
    if (classified.status === 'active') {
      return { ...classified, matchMethod: 'similar', autoMatchedNote: `已按「${classified.variant.product}」自动匹配` };
    }
    if (classified.status === 'unit_mismatch') return { ...classified, matchMethod: 'similar' };
  }
  const candidates = ranked.map(({ variant }) => variant);
  return { status: 'ambiguous', candidates, matchMethod: 'similar',
    hint: '未完全对上，找到相近货品，请选定或按库外新货保留' };
}

export function matchCatalogItem(item: MatchFields, catalog: readonly CatalogVariant[]): CatalogMatch {
  if (item.catalogStatus === 'external') return { status: 'external', candidates: [] };
  const name = specKey(item.product);
  const brand = catalogKey(item.brand);
  const spec = parseSpecTokens(item.specification);
  if (!name) return { status: 'unmatched', candidates: [] };
  const candidates = catalog.filter(variant => {
    if (item.catalogProductId && variant.productId !== item.catalogProductId) return false;
    if (item.catalogVariantId && variant.variantId !== item.catalogVariantId) return false;
    const keys = variantKeys(variant);
    const rest = brandRestFor(brand, keys.brands, exactSame);
    if (rest === null || !hardSpecsMatch(keys, spec)) return false;
    const nameModifiers = spec.textSpecs.filter(token =>
      !keys.details.has(token) && !(keys.flavorKey && token === keys.flavorKey));
    const groups = [
      ...(rest ? [modifierStems(rest)] : []),
      ...nameModifiers.map(modifierStems),
    ];
    return nameQueries(productNameVariants(name), groups).some(query => keys.names.has(query) || keys.combined.has(query));
  }).sort(byCatalogOrder);
  return candidates.length ? classifyCatalogMatches(item, candidates) : fuzzyCatalogMatch(item, catalog);
}

function classifyCatalogMatches(item: MatchFields, candidates: CatalogVariant[]): CatalogMatch {
  if (item.catalogProductId && !item.catalogVariantId
    && (item.catalogStatus === 'unit_mismatch' || item.catalogStatus === 'discontinued')) {
    // A selection without a compatible unit identifies the product only.
    const mismatch = unitMismatch(item, candidates);
    const keepHint = item.priceHint || mismatch.hint;
    if (item.priceHint && !item.priceHint.includes('库内仅记')) {
      const { referencePrices: _ignored, ...rest } = mismatch;
      return { ...rest, hint: keepHint };
    }
    return { ...mismatch, hint: keepHint };
  }
  // A sales unit may distinguish packaging, but cannot choose between different products or flavors.
  if (new Set(candidates.map(variant => JSON.stringify([variant.productId, variant.flavorOrGrade]))).size > 1) {
    return { status: 'ambiguous', candidates, hint: '库内有多款货品或规格，请选定后核对单价' };
  }
  const unit = catalogKey(item.unit);
  const exact = candidates.filter(variant => variant.unit !== null && variant.unit === unit);
  if (exact.length === 1) return { status: exact[0].status, variant: exact[0] };
  if (exact.length > 1) return { status: 'ambiguous', candidates, hint: '库内有多个相同计价单位的规格，请选定' };
  return matchSynonymUnit(unit, candidates) ?? unitMismatch(item, candidates);
}

function lookupCustomerPrice(customerPrices: readonly CustomerPriceRecord[], customerId: string | null | undefined,
  target: Parameters<typeof customerPriceKey>[0], variantId: string | null) {
  if (!customerId) return;
  const key = customerPriceKey(target);
  const targetBulk = unitTier(key.normalizedUnit) === 'bulk';
  if (variantId) {
    // A catalog variant may keep its ID while the back office changes its selling unit or spec.
    // The saved price only applies when the current unit and spec still match the snapshot.
    const byVariant = customerPrices.filter(record => record.customerId === customerId && record.catalogVariantId === variantId
      && record.normalizedSpec === key.normalizedSpec);
    const exact = byVariant.find(record => record.normalizedUnit === key.normalizedUnit);
    if (exact) return exact;
    if (targetBulk) {
      const bulk = byVariant.find(record => unitTier(record.normalizedUnit) === 'bulk');
      if (bulk) return bulk;
    }
  }
  if (!key.normalizedUnit) return;
  // 四字段回退只允许借用未绑定任何规格的库外/无绑定熟客价，绝不跨规格 ID 盗用。
  const external = customerPrices.filter(record => record.customerId === customerId && record.catalogVariantId === null
    && record.normalizedProduct === key.normalizedProduct && record.normalizedBrand === key.normalizedBrand
    && record.normalizedSpec === key.normalizedSpec);
  const exact = external.find(record => record.normalizedUnit === key.normalizedUnit);
  if (exact) return exact;
  if (targetBulk) return external.find(record => unitTier(record.normalizedUnit) === 'bulk');
}

export function disambiguateCatalogMatch(item: MatchFields, match: CatalogMatch, customerId: string | null | undefined,
  sales: readonly HistoricalSale[] = [], customerPrices: readonly CustomerPriceRecord[] = []): CatalogMatch {
  if (!customerId) return match;
  const unit = catalogKey(item.unit);
  if (match.status !== 'ambiguous' && (match.status !== 'unit_mismatch' || unit)) return match;
  const hardSpecs = [...parseSpecTokens(item.product).hardSpecs, ...parseSpecTokens(item.specification).hardSpecs];
  let pool = match.candidates.filter((variant): variant is CatalogVariant & { unit: string } => {
    if (variant.status !== 'active' || variant.unit === null) return false;
    if (!hardSpecs.length) return true;
    const { hardDetails } = variantKeys(variant);
    return hardSpecs.every(token => hardDetails.has(token));
  });
  if (unit) {
    const exact = pool.filter(variant => variant.unit === unit);
    if (exact.length) {
      pool = exact;
    } else {
      const tier = unitTier(unit);
      if (tier === 'exact') return match;
      pool = pool.filter(variant => unitTier(variant.unit) === tier);
      if (tier === 'piece') {
        // 散件层同义单位互通要求单品在售散件规格唯一；同一商品有多条散件规格（如袋+盒）时不得借熟客消歧绕过。
        const pieceCountByProduct = new Map<string, number>();
        for (const variant of pool) {
          pieceCountByProduct.set(variant.productId, (pieceCountByProduct.get(variant.productId) ?? 0) + 1);
        }
        pool = pool.filter(variant => pieceCountByProduct.get(variant.productId) === 1);
      }
    }
  }
  if (!pool.length) return match;
  const byRegular = pool.filter(variant => lookupCustomerPrice(customerPrices, customerId, variant, variant.variantId));
  const byHistory = pool.map(variant => ({ variant, result: lookupDeliveredPrice(sales, customerId, {
    catalogVariantId: variant.variantId, productName: variant.product, brand: variant.brand,
    spec: variant.specification, unit: variant.unit,
  }) })).filter(entry => entry.result.status !== 'no_match');
  if (byHistory.length > 1 || byHistory[0]?.result.status === 'conflict') return match;
  const remembered = byRegular.length ? byRegular : byHistory.map(entry => entry.variant);
  if (remembered.length !== 1) return match;
  const [variant] = remembered;
  if (match.matchMethod === 'similar') {
    const query = toFuzzyPinyinTokens(specKey(item.product));
    if (![...variantKeys(variant).names].some(name => sameProductEnding(query, toFuzzyPinyinTokens(name)))) return match;
  }
  const unitSynonym = unit && variant.unit !== unit ? { from: unit, to: variant.unit } : undefined;
  return {
    status: 'active', variant,
    ...(unitSynonym ? { unitSynonym } : {}),
    ...(match.matchMethod ? { matchMethod: match.matchMethod } : {}),
    autoMatchedNote: '按熟客常买款匹配', customerDisambiguated: true,
  };
}

export function resolveCatalogAutoPrice(item: ItemInput, match: CatalogMatch, customerId?: string | null,
  sales: readonly HistoricalSale[] = [], customerPrices: readonly CustomerPriceRecord[] = []): ItemInput {
  const price = nullablePrice(item.price);
  // Older drafts did not record provenance, so preserve their non-empty prices as manual.
  const source = item.priceSource ?? (price === null ? null : 'manual');
  const protectedPrice = !(match.matchMethod === 'similar' && !('variant' in match))
    && price !== null && (source === 'spoken' || source === 'manual');
  const next: ItemInput = {
    ...item, price: protectedPrice ? price : null, priceSource: protectedPrice ? source : null,
    catalogProductId: null, catalogVariantId: null, catalogStatus: match.status, priceHint: null,
  };
  delete next.referencePrices;
  if (!('variant' in match)) {
    next.priceHint = match.hint ?? null;
    if (match.status === 'unit_mismatch') {
      if (match.referencePrices?.length) next.referencePrices = match.referencePrices;
      if (match.selectedVariant) {
        const { product, brand, specification, productId } = match.selectedVariant;
        Object.assign(next, { product, brand, specification, catalogProductId: productId });
      } else if (item.catalogProductId && match.candidates.some(variant => variant.productId === item.catalogProductId)) {
        next.catalogProductId = item.catalogProductId;
      }
      const discontinued = (next.catalogProductId && next.catalogProductId === item.catalogProductId
        && !item.catalogVariantId && item.catalogStatus === 'discontinued')
        || match.candidates.every(variant => variant.status === 'discontinued');
      if (discontinued) {
        next.catalogStatus = 'discontinued';
        if (!match.hint.startsWith('已下架')) next.priceHint = `已下架，请核实库存。 ${match.hint}`;
      }
      if (!discontinued && !protectedPrice) {
        const regular = lookupCustomerPrice(customerPrices, customerId, next, null)
          ?? (match.selectedVariant ? lookupCustomerPrice(customerPrices, customerId, item, null) : undefined);
        if (regular) {
          next.price = money(regular.priceCents);
          next.priceSource = 'customer_price';
        }
      }
    } else if (!protectedPrice && (match.status === 'unmatched' || match.status === 'external')) {
      const regular = lookupCustomerPrice(customerPrices, customerId, item, null);
      if (regular) {
        next.price = money(regular.priceCents);
        next.priceSource = 'customer_price';
      }
    }
    return next;
  }
  const { variant } = match;
  Object.assign(next, {
    product: variant.product, brand: variant.brand, specification: variant.specification, unit: variant.unit ?? item.unit,
    catalogProductId: variant.productId, catalogVariantId: variant.variantId,
  });
  if (match.status === 'discontinued') {
    next.priceHint = '已下架，请核实库存';
    return next;
  }
  if (match.unitSynonym) {
    next.priceHint = `原报「${match.unitSynonym.from}」已按「${match.unitSynonym.to}」匹配`;
  } else if (item.catalogVariantId === variant.variantId && item.unit === variant.unit) {
    next.priceHint = item.priceHint?.split(' · ').find(hint => /^原报「.+」已按「.+」匹配$/.test(hint)) ?? null;
  }
  if (match.autoMatchedNote) {
    next.priceHint = [...new Set([next.priceHint, match.autoMatchedNote].filter(Boolean))].join(' · ');
  }
  if (protectedPrice) return next;
  const regular = lookupCustomerPrice(customerPrices, customerId, { ...variant, unit: variant.unit ?? '' }, variant.variantId);
  if (regular) {
    next.price = money(regular.priceCents);
    next.priceSource = 'customer_price';
    return next;
  }
  const history = customerId ? lookupDeliveredPrice(sales, customerId, {
    catalogVariantId: variant.variantId, productName: variant.product, brand: variant.brand,
    spec: variant.specification, unit: variant.unit,
  }) : { status: 'no_match' as const };
  if (history.status === 'conflict') {
    next.priceHint = [next.priceHint, '最近一张已送达单据有多个成交价，请核对'].filter(Boolean).join(' · ');
  } else if (history.status === 'matched') {
    next.price = money(history.unitPriceCents);
    next.priceSource = 'customer_history';
  } else {
    next.price = money(variant.priceCents);
    next.priceSource = 'catalog';
  }
  return next;
}

export interface QuotedPriceLine {
  products: readonly string[];
  customers?: readonly string[];
  specifications?: readonly string[];
  unit: string;
  // 同义单位归一后，原话里按“每件”或“每箱”报的价都算这一行。
  units?: readonly string[];
  requireProductMention?: boolean;
}

export function quotedLinePrices(text: string, line: QuotedPriceLine,
  candidates: readonly QuotedPriceLine[] = [line]): number[] {
  const source = text.normalize('NFKC').toLowerCase();
  const boundary = /[。;；!！?？\r\n]/;
  const strongBoundary = /[。!！?？\r\n]/;
  const measures = '[箱袋盒包板卷件桶瓶个支提排串罐听根片盘条只组份套斤块]|公斤|千克|kg(?![a-z])';
  const quoteAdverbs = '(?:也就是|也就|就是|只是|仅仅|不过|才|就|只|仅|都|全)';
  const discountPrefix = '(?:(?:优惠后|折后|打折后|减免后|满减后|抹零后|实收|净收|实付|到手)\\s*)*';
  const priceVerbs = '(?:报价|计价|计算|计费|结算|结账|收费|定价|标价|开价|出价|折算|折合|实收|净收|实付|改成|改为|改到|改至|调成|调为|调到|调至|降成|降为|降到|降至|涨成|涨为|涨到|涨至|提成|提为|提到|提至|优惠到|优惠至|优惠为|折到|折至|是|算|定|收|卖|给|付|要|得|计|报|标|开|出|折|结|为)';
  const priceLabelConnector = `\\s*${discountPrefix}(?:${quoteAdverbs}\\s*)*(?:${priceVerbs}\\s*)*${discountPrefix}(?:${quoteAdverbs}\\s*)*[:：]?\\s*(?:大约|大概|约|差不多)?\\s*[¥￥]?\\s*`;
  const priceLabelEnd = `${priceLabelConnector}$`;
  const unitPriceSuffix = '(?:\\s*的?\\s*(?:单价|价格|价钱|价))?';
  const prepositionUnitSuffix = '(?:\\s*(?:的?\\s*(?:单价|价格|价钱|价)|来?(?:计价|计算|计费|结算|结账|收费|定价|报价|标价|开价|出价|折算|折合|算|卖|收|结|计|报|标|开|出|折|定|给|付|要)))?';
  const leadingUnit = new RegExp(
    `(?:每\\s*(${measures})${unitPriceSuffix}|(?:(?<!(?:不要|不用|别|不是|并非|非|不)\\s*(?:再\\s*)?)按|(?<!(?:不要|不用|别|不是|并非|非|不)\\s*(?:再\\s*)?|[可所])以)\\s*(?:每\\s*)?(${measures})${prepositionUnitSuffix})${priceLabelEnd}`,
  );
  const strongNegation = '(?:不要|不用|别再|不再|不能|不可|不得|不是|并非|别|勿)';
  const quoteNegBridge = '[^\\d，,、。;；!！?？\\r\\n]{0,12}?';
  const negatedQuotePrefix = `(?:${strongNegation}\\s*${quoteNegBridge}|(?<!不)不\\s*(?:(?:再|给|帮|替|跟|乱|随便|直接|擅自)[^\\d，,、。;；!！?？\\r\\n]{0,8}?)?|(?<!并)非\\s*(?:再\\s*)?)`;
  const negatedQuote = new RegExp(
    `(?:(?:不是|并非)${priceLabelEnd}`
    + `|${negatedQuotePrefix}(?:[按以]\\s*(?:每\\s*)?(?:${measures})${prepositionUnitSuffix}|每\\s*(?:${measures})${unitPriceSuffix}|按(?:\\s*每)?|单价|价格|价钱)${priceLabelEnd}`
    + `|(?:${strongNegation}\\s*${quoteNegBridge}|(?<!不)不\\s*(?:再|给|帮|替|跟|乱|随便|直接|擅自)[^\\d，,、。;；!！?？\\r\\n]{0,8}?)(?:${priceVerbs})\\s*${discountPrefix}(?:${quoteAdverbs}\\s*)*[:：]?\\s*(?:大约|大概|约|差不多)?\\s*[¥￥]?\\s*$`
    + `|(?:${strongNegation}\\s*${quoteNegBridge}|(?<!不)不\\s*(?:再\\s*)?)(?:给我|帮我|替我)\\s*${discountPrefix}(?:${quoteAdverbs}\\s*)*[:：]?\\s*(?:大约|大概|约|差不多)?\\s*[¥￥]?\\s*$)`,
  );
  const trailingUnit = new RegExp(
    `^\\s*(?:元|块)?钱?\\s*(?:[/／一1]|每(?!\\s*(?:${measures})${unitPriceSuffix}${priceLabelConnector}[0-9零〇一二两俩三仨四五六七八九十百千万]))\\s*(${measures})`,
  );
  const afterMeasure = new RegExp(`^\\s*(?:${measures})`);
  const quoteTail = new RegExp(`^\\s*(?:元|块)?钱?\\s*(?:(?:[/／一1]|每)\\s*(?:${measures}))?\\s*的?\\s*`);
  const appendBridge = '(?:(?:想|需|得|准备|打算|顺便|顺手|继续|帮我|给我|替我|多|再|另|还)\\s*)*';
  const clauseConjunction = new RegExp(
    `(?:(?:另|再|还|又|外|顺|多)\\s*${appendBridge}(?:加|要|来|拿|补|添|带|订|买|配|给|送|发|需要|想要)|加上|还有|另外|顺便|顺手|外加|以及|此外|并且|而且|然后|接着|同时)`,
  );
  const priceLabel = new RegExp(`(?:单价|价格|价钱)${priceLabelEnd}`);
  const strongTotalMarker = /(?:一共|总共|统共|拢共|合计|总计|共计|合共|共合|合起来|加起来|合在一起|加在一起|合并|总价|总金额|共收|共要|共需|共付|共卖|共算|共给|共得|总共算|一共算|总共合|一共合)/;
  const totalPrefix = '(?:一共|总共|统共|拢共|合计|总计|共计|合共|共合|合起来|加起来|合在一起|加在一起|合并|总价|总金额|共收|共要|共需|共付|共卖|共算|共给|共得|总共算|一共算|总共合|一共合|共)';
  const totalModifiers = '(?:也就是|也就|就是|只是|仅仅|不过|才|就|只|仅|全|都|优惠后|折后|打折后|减免后|满减后|抹零后|算下来|合下来|最后|最终|实收|净收|实付|到手)';
  const totalTail = `\\s*(?:一共|总共|统共|拢共|合计|总计|共计|合共|共合|合起来|加起来|合并|共)?\\s*(?:${totalModifiers}\\s*)*(?:是|为|收|算|付|卖|需要|需|要|得|计|给)?\\s*(?:${totalModifiers}\\s*)*[:：]?\\s*(?:大约|大概|约|差不多)?\\s*[¥￥]?\\s*$`;
  const totalLabel = new RegExp(`${totalPrefix}${totalTail}`);
  const totalWithQuantityLabel = new RegExp(
    `${totalPrefix}\\s*(?:\\d+(?:\\.\\d+)?|[一二两俩三仨四五六七八九十百千万半几]+)\\s*[整大中小散]?\\s*(?:${measures})\\s*(?:合起来|加起来|合在一起|加在一起|合并)?${totalTail}`,
  );
  const unitIsKuai = new Set([line.unit, ...(line.units ?? [])].map(catalogKey).filter(Boolean)).has('块');
  const prices = new Set<number>();
  for (const token of spokenNumbers(source)) {
    const rawQuoted = source.slice(token.start, token.end);
    const rawAfter = source.slice(token.end);
    // 口语「3块一块 / 60块一套 / 30元一kg」或「八十二一套」会被 spokenNumbers 贪婪吃进尾字「一/1」，此处按完整计量词表还原。
    const perUnitSplit = /^(.+?[元块]钱?)\s*([一1])$/.exec(rawQuoted);
    const chinesePerUnitSplit = !perUnitSplit && /[十百千万亿].*[一二三四五六七八九]一$/.test(rawQuoted) && afterMeasure.test(rawAfter);
    const splitPerUnit = Boolean(perUnitSplit && afterMeasure.test(rawAfter));
    const quoted = splitPerUnit ? perUnitSplit![1] : chinesePerUnitSplit ? rawQuoted.slice(0, -1) : rawQuoted;
    const after = splitPerUnit ? `${perUnitSplit![2]}${rawAfter}` : chinesePerUnitSplit ? `一${rawAfter}` : rawAfter;
    const tokenValue = (splitPerUnit || chinesePerUnitSplit) ? (spokenNumbers(quoted)[0]?.value ?? null) : token.value;
    if (tokenValue === null) continue;
    const cents = yuanToCents(String(tokenValue));
    if (!Number.isSafeInteger(cents) || cents <= 0) continue;
    const before = source.slice(0, token.start);
    const local = before.split(boundary).pop() ?? '';
    const leadingMatch = local.match(leadingUnit);
    const preUnit = leadingMatch?.[1] ?? leadingMatch?.[2];
    const perUnit = after.match(trailingUnit)?.[1];
    const hasPriceLabel = priceLabel.test(local);
    const clauseBefore = local.split(/[，,、]/).pop() ?? '';
    if (
      !preUnit && !perUnit && !hasPriceLabel
      && (totalLabel.test(local) || totalWithQuantityLabel.test(local) || strongTotalMarker.test(clauseBefore))
    ) continue;
    const matchesUnit = (row: QuotedPriceLine) => {
      const units = new Set([row.unit, ...(row.units ?? [])].map(catalogKey).filter(Boolean));
      return (!preUnit || units.has(catalogKey(preUnit))) && (!perUnit || units.has(catalogKey(perUnit)));
    };
    if (!matchesUnit(line)) continue;
    const currencyWord = /元/.test(quoted) || (/块/.test(quoted) && !unitIsKuai);
    const marked = currencyWord || /[¥￥]\s*$/.test(local) || preUnit || hasPriceLabel;
    if (!marked && !perUnit) continue;
    if (negatedQuote.test(local)) continue;

    const segment = local || (before.slice(0, -1).split(boundary).pop() ?? '');
    const localAfter = after.split(boundary)[0];
    const strongLocal = before.split(strongBoundary).pop() ?? '';
    const lastSemi = Math.max(strongLocal.lastIndexOf('；'), strongLocal.lastIndexOf(';'));
    const semiPreceding = lastSemi >= 0 ? strongLocal.slice(0, lastSemi) : '';
    const clauseAfter = localAfter.split(/[，,、]/)[0] ?? '';
    const afterQuote = clauseAfter.replace(quoteTail, '');
    const effectiveClauseAfter = afterQuote.split(clauseConjunction)[0] ?? '';
    const specSegment = normalizeCatalogSpec(segment).toLowerCase();
    const specAfter = normalizeCatalogSpec(localAfter).toLowerCase();
    const specClauseBefore = normalizeCatalogSpec(clauseBefore).toLowerCase();
    const effectiveSpecClauseAfter = effectiveClauseAfter ? normalizeCatalogSpec(effectiveClauseAfter).toLowerCase() : '';
    // Reuse the closest preceding mention, and allow a leading price when this clause names the row afterwards.
    const nearest = (terms: readonly string[], preceding: string, following: string) =>
      terms.reduce((score, raw) => {
        const term = raw.normalize('NFKC').trim().toLowerCase();
        if (!term) return score;
        const index = preceding.lastIndexOf(term);
        if (index >= 0) return Math.max(score, (index + term.length) * 1000 + term.length);
        const followingIndex = following.indexOf(term);
        return followingIndex < 0 ? score : Math.max(score, -100000 - followingIndex * 1000 + term.length);
      }, -Infinity);
    const nearestSpec = (terms: readonly string[], preceding: string, following: string) =>
      terms.reduce((score, raw) => {
        const term = normalizeCatalogSpec(raw).toLowerCase();
        if (!term) return score;
        if (/^\d/.test(term)) {
          const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          const suffixGuard = /[a-z]$/i.test(term) ? '(?![a-z])' : /\d$/.test(term) ? '(?!\\d)' : '';
          const pattern = new RegExp(`(?<![\\d.])${escaped}${suffixGuard}`, 'g');
          let lastEnd = -1;
          let hit: RegExpExecArray | null;
          while ((hit = pattern.exec(preceding))) {
            lastEnd = hit.index + hit[0].length;
          }
          if (lastEnd >= 0) return Math.max(score, lastEnd * 1000 + term.length);
          const followingIndex = following.search(new RegExp(`(?<![\\d.])${escaped}${suffixGuard}`));
          return followingIndex < 0 ? score : Math.max(score, -100000 - followingIndex * 1000 + term.length);
        }
        const index = preceding.lastIndexOf(term);
        if (index >= 0) return Math.max(score, (index + term.length) * 1000 + term.length);
        const followingIndex = following.indexOf(term);
        return followingIndex < 0 ? score : Math.max(score, -100000 - followingIndex * 1000 + term.length);
      }, -Infinity);
    const productTerms = (row: QuotedPriceLine) => {
      const numericSpecs = (row.specifications ?? [])
        .map(spec => normalizeCatalogSpec(spec).toLowerCase())
        .filter(spec => /^\d/.test(spec));
      if (!numericSpecs.length) return row.products;
      return row.products.map(raw => {
        let term = raw.normalize('NFKC').trim().toLowerCase();
        if (!term) return term;
        for (const spec of numericSpecs) {
          const escaped = spec.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          const suffixGuard = /[a-z]$/i.test(spec) ? '(?![a-z])' : /\d$/.test(spec) ? '(?!\\d)' : '';
          const stripped = normalizeCatalogSpec(term).toLowerCase()
            .replace(new RegExp(`(?<![\\d.])${escaped}${suffixGuard}`, 'g'), '')
            .replace(/[（(]\s*[)）]/g, '')
            .trim();
          if (stripped) term = stripped;
        }
        return term;
      });
    };
    const clauseProductScore = (row: QuotedPriceLine) => nearest(productTerms(row), clauseBefore, effectiveClauseAfter);
    const useClauseProduct = candidates.some(row => clauseProductScore(row) > -Infinity);
    const baseProductScore = (row: QuotedPriceLine) =>
      useClauseProduct ? clauseProductScore(row) : nearest(productTerms(row), segment, localAfter);
    const quotePriceStripper = new RegExp(`(?:\\d+(?:\\.\\d+)?)\\s*(?:元|块)钱?(?:\\s*(?:[/／一1]|每)\\s*(?:${measures}))?`, 'g');
    const extractHardSpecs = (textScope: string, rowUnits: ReadonlySet<string>) =>
      parseSpecTokens(textScope.replace(quotePriceStripper, ' ')).hardSpecs
        .filter(spec => !/^\d+(?:\.\d+)?$/.test(spec))
        .filter(spec => {
          const match = /^\d+(?:\.\d+)?(.+)$/.exec(spec);
          return !match || !rowUnits.has(catalogKey(match[1]));
        });
    const semiStop = new RegExp(
      `(?:\\d|[一二两俩三仨四五六七八九十百千万半几]+\\s*[整大中小散]?(?:${measures})|每\\s*(?:${measures})|按\\s*(?:每\\s*)?(?:${measures})|以\\s*(?:每\\s*)?(?:${measures})|单价|价格|价钱|[¥￥])`,
    );
    const stripLeadingActionWords = (raw: string) => raw
      .replace(/^(?:(?:另|再|还|又|外|顺|多)\s*(?:加|要|来|拿|补|添|带|订|买|配|给|送|发)|加上|还有|另外|顺便|顺手|外加|以及|此外|同款|继续|给我|帮我|替我|把|将|再|另|还|要|来|拿|补|添|加|给|送|发|买|订)+\s*/g, '')
      .replace(/[\s，,、:：]+$/g, '')
      .replace(/(?:(?:另|再|还|又|外|顺|多)\s*(?:加|要|来|拿|补|添|带|订|买|配|给|送|发)|加上|要|来|拿|补|添|加|买|订|的)+$/g, '')
      .replace(/[\s，,、:：]+$/g, '');
    const segmentLeadingFor = (row: QuotedPriceLine) => {
      const trimmed = segment.trimStart();
      let stopIndex = trimmed.search(semiStop);
      for (const rawTerm of productTerms(row)) {
        const term = rawTerm.normalize('NFKC').trim().toLowerCase();
        if (!term) continue;
        const idx = trimmed.indexOf(term);
        if (idx >= 0 && (stopIndex < 0 || idx < stopIndex)) stopIndex = idx;
      }
      const prefix = stopIndex < 0 ? trimmed : trimmed.slice(0, stopIndex);
      const raw = prefix.replace(/^[\s，,、:：]+|[\s，,、:：]+$/g, '');
      return { raw, stripped: stripLeadingActionWords(raw) };
    };
    const lastProductIndexIn = (row: QuotedPriceLine, textScope: string) =>
      productTerms(row).reduce((best, raw) => {
        const term = raw.normalize('NFKC').trim().toLowerCase();
        if (!term) return best;
        const idx = textScope.lastIndexOf(term);
        return idx > best ? idx : best;
      }, -1);
    const segmentAllowsRow = (row: QuotedPriceLine) => {
      const isSemiOmittedProduct = Boolean(semiPreceding) && baseProductScore(row) === -Infinity;
      const rowUnits = new Set([row.unit, ...(row.units ?? [])].map(u => catalogKey(normalizeCatalogSpec(u))).filter(Boolean));
      const prodIdx = lastProductIndexIn(row, segment);
      let rowSeg = segment;
      let rowAfter = localAfter;
      if (prodIdx >= 0) {
        const beforeProd = segment.slice(0, prodIdx);
        const lastComma = Math.max(beforeProd.lastIndexOf('，'), beforeProd.lastIndexOf(','), beforeProd.lastIndexOf('、'));
        rowSeg = lastComma >= 0 ? segment.slice(lastComma + 1) : segment;
        rowAfter = effectiveClauseAfter;
      } else if (effectiveClauseAfter && nearest(productTerms(row), '', effectiveClauseAfter) > -Infinity) {
        rowSeg = clauseBefore;
        rowAfter = effectiveClauseAfter;
      }
      const segmentHardSpecs = extractHardSpecs(`${rowSeg} ${rowAfter}`, rowUnits);
      const rowHardSpecs = (row.specifications ?? []).flatMap(spec => parseSpecTokens(spec).hardSpecs);
      if (segmentHardSpecs.length > 0 && (rowHardSpecs.length > 0 || isSemiOmittedProduct)) {
        const rowSpecSeg = normalizeCatalogSpec(rowSeg).toLowerCase();
        const rowSpecAfter = normalizeCatalogSpec(rowAfter).toLowerCase();
        if (nearestSpec(rowHardSpecs, rowSpecSeg, rowSpecAfter) === -Infinity) return false;
      }
      const rowHasCustomer = (row.customers ?? []).some(c => c.trim().length > 0);
      const customerMissingInSegment = rowHasCustomer && nearest(row.customers ?? [], segment, effectiveClauseAfter) === -Infinity;
      if (isSemiOmittedProduct || customerMissingInSegment) {
        const { raw: leadRaw, stripped: leadStripped } = segmentLeadingFor(row);
        if (leadStripped) {
          const allowedTerms = [
            ...(row.customers ?? []),
            ...(row.specifications ?? []).flatMap(spec => {
              const key = catalogKey(normalizeCatalogSpec(spec));
              return key ? modifierStems(key) : [];
            }),
          ].map(term => catalogKey(term)).filter(Boolean).sort((a, b) => b.length - a.length);
          if (!allowedTerms.length) return false;
          const fullyCovered = (textLead: string) => {
            let rem = catalogKey(textLead);
            if (!rem) return true;
            for (const term of allowedTerms) {
              if (rem.includes(term)) rem = rem.split(term).join('');
            }
            return rem.length === 0;
          };
          if (!fullyCovered(leadStripped) && !fullyCovered(leadRaw)) return false;
        }
      }
      return true;
    };
    const segmentCustomerScore = (row: QuotedPriceLine) => nearest(row.customers ?? [], segment, effectiveClauseAfter);
    const semiCustomerScore = (row: QuotedPriceLine) => nearest(row.customers ?? [], semiPreceding, '');
    const semiSwitchesCustomer = Boolean(semiPreceding) && candidates.some(row => {
      const segScore = segmentCustomerScore(row);
      if (segScore === -Infinity) return false;
      const prevScore = semiCustomerScore(row);
      return prevScore === -Infinity || candidates.some(other => semiCustomerScore(other) > prevScore);
    });
    const useSemiProduct = Boolean(semiPreceding) && !semiSwitchesCustomer
      && candidates.every(row => baseProductScore(row) === -Infinity);
    if (!segmentAllowsRow(line)) continue;
    const productScore = (row: QuotedPriceLine) =>
      !segmentAllowsRow(row) ? -Infinity
        : useSemiProduct ? nearest(productTerms(row), semiPreceding, '') : baseProductScore(row);
    const product = productScore(line);
    if (line.requireProductMention && product === -Infinity) continue;
    // An incompatible unit cannot move a quote onto a different named product, closer customer, or closer specification.
    if (candidates.some(row => productScore(row) > product)) continue;
    const sameProduct = candidates.filter(row => productScore(row) === product);
    const clauseCustomerScore = (row: QuotedPriceLine) => nearest(row.customers ?? [], clauseBefore, effectiveClauseAfter);
    const useClauseCustomer = sameProduct.some(row => clauseCustomerScore(row) > -Infinity);
    const clauseSpecScore = (row: QuotedPriceLine) =>
      nearestSpec(row.specifications ?? [], specClauseBefore, effectiveSpecClauseAfter);
    const useClauseSpec = sameProduct.some(row => clauseSpecScore(row) > -Infinity);
    const scores = (row: QuotedPriceLine) => [
      useClauseCustomer ? clauseCustomerScore(row) : nearest(row.customers ?? [], before, localAfter),
      useClauseSpec ? clauseSpecScore(row) : nearestSpec(row.specifications ?? [], specSegment, specAfter),
    ];
    const [customer, spec] = scores(line);
    if (sameProduct.some(row => {
      if (row === line) return false;
      const [otherCustomer, otherSpec] = scores(row);
      return otherCustomer > customer || (otherCustomer === customer && otherSpec > spec);
    })) continue;
    const possible = sameProduct.filter(matchesUnit);
    const competing = possible.some(row => {
      if (row === line) return false;
      const [otherCustomer, otherSpec] = scores(row);
      return otherCustomer > customer || (otherCustomer === customer && otherSpec >= spec);
    });
    if (!competing) prices.add(cents);
  }
  return [...prices];
}

export function hasQuotedLinePrice(text: string, cents: number, line: QuotedPriceLine,
  candidates?: readonly QuotedPriceLine[]): boolean {
  return quotedLinePrices(text, line, candidates).includes(cents);
}
