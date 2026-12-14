import { deliverySummary } from '../core/delivery-execution';
import { ItemInput, money, OrderLine, ReferencePrice, validTextPrice, yuanToCents } from '../core/orders';
import { localDay } from '../core/settlement';
import { spokenNumbers } from '../core/spoken-numbers';
import { CustomerOrder, DeliveryStatus, latest, TripState, TripVersion } from '../core/trips';

const fields = [
  { key: 'product', label: '货品', type: 'text', max: 100 },
  { key: 'brand', label: '品牌', type: 'text', max: 100 },
  { key: 'specification', label: '规格', type: 'text', max: 100 },
  { key: 'unit', label: '单位', type: 'text', max: 20 },
  { key: 'quantity', label: '数量', type: 'number', max: 12 },
  { key: 'price', label: '单价（元）', type: 'digit', max: 14 },
] as const;

export function formLines(items: ItemInput[]) {
  return items.map(item => ({ id: item.id, pendingPrice: !item.price?.trim(),
    fields: fields.map(field => ({ ...field, value: item[field.key] ?? '' })) }));
}

export function productLabel(item: Pick<ItemInput, 'product' | 'brand' | 'specification'>) {
  return [[item.brand, item.product].filter(Boolean).join(' '), item.specification].filter(Boolean).join(' · ');
}

export function lineNameOnly(item: Pick<ItemInput, 'product'>) {
  return (item.product ?? '').trim() || '未命名货品';
}

export function lineMetaLabel(item: Pick<ItemInput, 'brand' | 'specification'>) {
  return [item.brand ?? '', item.specification ?? ''].map(value => value.trim()).filter(Boolean).join(' · ');
}

export function amountLabel(cents: number, pendingPrices: number, label: string) {
  return pendingPrices ? `已算金额 ¥${money(cents)} · 含 ${pendingPrices} 项待补价` : `${label} ¥${money(cents)}`;
}

export function priceSourceLabel(source: ItemInput['priceSource']): string {
  if (source === 'customer_history' || source === 'customer_price') return '熟客价';
  if (source === 'catalog') return '原价';
  if (source === 'manual') return '手改价';
  return '';
}

// 把「库内仅记 ¥6.00（未标箱价）」与跨层提示换成配送员能直接读懂的大白话。
function plainCatalogRun(text: string): string {
  return text.split(' / ').map(segment => {
    const item = segment.trim();
    if (!item) return '';
    const missingUnit = /^库内仅记\s*¥([\d.]+)（未标([^）]+)）$/.exec(item);
    if (missingUnit) {
      const price = `¥${missingUnit[1]}`;
      const unit = missingUnit[2];
      if (unit === '计价单位') return `库里只记 ${price}，没写单位`;
      return `库里只有散价 ${price}，没${unit.replace(/价$/, '')}价`;
    }
    const printedUnit = /^库内仅记\s+([^\s¥]+)\s+¥([\d.]+)/.exec(item);
    if (printedUnit) return `库里只有 ${printedUnit[1]} ¥${printedUnit[2]}`;
    return item.replace(/^库内仅记\s*/, '库里只记 ');
  }).filter(Boolean).join(' / ');
}

function plainHint(text: string): string {
  const parts = text.split(' · ').map(part => part.trim()).filter(Boolean);
  const rendered: string[] = [];
  for (let index = 0; index < parts.length; index++) {
    const current = parts[index];
    if (/^原报(?:整件|散件)「[^」]+」$/.test(current) && index + 1 < parts.length && /^库内仅记/.test(parts[index + 1])) {
      rendered.push(`${current}，${plainCatalogRun(parts[index + 1])}`);
      index += 1;
      continue;
    }
    rendered.push(plainCatalogRun(current));
  }
  return rendered.join(' · ').replace(/¥(\d+)\.00(?!\d)/g, '¥$1');
}

export function catalogHintText(priceHint: string | null | undefined, discontinued: boolean): string {
  let text = (priceHint ?? '').trim();
  if (!text) return '';
  if (discontinued) text = text.replace(/已下架，请核实库存[。.]?\s*/g, '').trim();
  if (!text) return '';
  return plainHint(text);
}

// 参考价只拆成可点按钮；配送员亲手点按后才填本地输入框，绝不自动提交。
// 优先使用服务端下发的结构化 referencePrices；仅旧草稿缺失该字段时回退 priceHint 正则解析。
export function catalogReferencePrices(
  priceHint: string | null | undefined,
  referencePrices?: readonly ReferencePrice[] | null,
): { value: string; label: string }[] {
  const amountValue = (raw: string) => {
    const value = raw.trim().replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');
    return /^\d+(?:\.\d+)?$/.test(value) && Number(value) > 0 ? value : '';
  };
  const formatEntries = (entries: readonly { value: string; unit?: string }[]) => {
    const valid = entries.filter(entry => entry.value);
    const withUnit = valid.length > 1;
    const prices: { value: string; label: string }[] = [];
    for (const entry of valid) {
      const label = withUnit && entry.unit ? `用 ¥${entry.value}（${entry.unit}）` : `用 ¥${entry.value}`;
      if (!prices.some(item => item.value === entry.value && item.label === label)) prices.push({ value: entry.value, label });
    }
    return prices.slice(0, 4);
  };
  if (Array.isArray(referencePrices)) {
    return formatEntries(referencePrices.map(entry => ({
      value: typeof entry?.price === 'string' ? amountValue(entry.price) : '',
      unit: typeof entry?.unit === 'string' ? entry.unit.trim() || undefined : undefined,
    })));
  }
  const text = (priceHint ?? '').replace(/已下架，请核实库存[。.]?\s*/g, '').trim();
  if (!text) return [];
  const found: { value: string; unit?: string }[] = [];
  for (const rawClause of text.split(' · ')) {
    const clause = rawClause.trim();
    const start = /^库内仅记\s*(.+)$/.exec(clause);
    if (!start) continue;
    for (const rawSegment of start[1].split(' / ')) {
      const segment = rawSegment.trim();
      const priced = /^([^\s¥]+)\s*¥([\d.]+)/.exec(segment);
      if (priced) { found.push({ value: amountValue(priced[2]), unit: priced[1] }); continue; }
      const bare = /^¥([\d.]+)/.exec(segment);
      if (bare) found.push({ value: amountValue(bare[1]) });
    }
  }
  return formatEntries(found);
}

export function editLines(items: ItemInput[], id: string, field: string, value: string): ItemInput[] {
  if (!fields.some(entry => entry.key === field)) return items;
  return items.map(item => item.id === id ? { ...item, [field]: value } : item);
}

export const deliveryLabel: Record<DeliveryStatus, string> = { pending: '未配送', delivered: '已送达', unrecorded: '未记录' };

export function lineView(line: OrderLine) {
  const discontinued = line.catalogStatus === 'discontinued';
  const metaLabel = lineMetaLabel(line);
  const catalogHint = catalogHintText(line.priceHint, discontinued);
  return { ...line, productLabel: productLabel(line), nameOnly: lineNameOnly(line), metaLabel,
    priceLabel: line.price === null ? '待补价' : `¥${line.price}`,
    amount: line.amountCents === null ? '待补价' : money(line.amountCents),
    amountLabel: line.amountCents === null ? '待补价' : `¥${money(line.amountCents)}`,
    priceSourceLabel: priceSourceLabel(line.priceSource), discontinued,
    priceHint: line.priceHint ?? '', catalogHint,
    secondaryText: [metaLabel, catalogHint].filter(Boolean).join(' · ') };
}

function customerView(customer: CustomerOrder) {
  const { totalCents, pendingPrices } = deliverySummary(customer.items);
  return { ...customer, items: customer.items.map(lineView), total: money(customer.totalCents),
    totalLabel: amountLabel(totalCents, pendingPrices, '订单金额') };
}

export function tripView(version: Pick<TripVersion, 'customers' | 'totalCents'>) {
  const pendingPrices = version.customers.reduce((total, customer) => total + deliverySummary(customer.items).pendingPrices, 0);
  return { customers: version.customers.map(customerView), total: money(version.totalCents),
    totalLabel: amountLabel(version.totalCents, pendingPrices, '整趟订单金额') };
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : '操作失败，请重试';
}

export function partyOptions(state: TripState) {
  const trips = new Map(state.trips.map(trip => [trip.id, trip]));
  const recentByParty = new Map<string, { time: number; summary: string }>();
  for (const account of state.ledger.accounts) {
    const trip = trips.get(account.tripId)!;
    const time = Date.parse(trip.versions[0].savedAt);
    if ((recentByParty.get(account.partyId)?.time ?? -Infinity) > time) continue;
    const line = latest(trip).customers.find(entry => entry.id === account.sheetId)!.items[0];
    recentByParty.set(account.partyId, { time, summary: ` · ${localDay(new Date(time))} ${line.brand} ${line.product}` });
  }
  return state.ledger.parties.map((party, index) => {
    const recent = recentByParty.get(party.id)?.summary ?? '';
    return { ...party, number: index + 1, label: `${party.name} · 客户 ${index + 1}${recent}` };
  });
}

// 语音只把「听到的金额」整理成可回填的单价文本；是否提交始终由配送员点「保存价格」决定。
function spokenPriceText(value: number | null): string | null {
  if (value === null || !Number.isFinite(value) || value <= 0) return null;
  const cents = Math.round(value * 100);
  if (!Number.isSafeInteger(cents) || cents <= 0) return null;
  const price = money(cents).replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');
  return validTextPrice(price) && yuanToCents(price) === cents ? price : null;
}

const spokenMeasures = '[箱袋盒包板卷件桶瓶个支提盘条只组份斤]|公斤|千克';
const spokenClauseBreak = /[，,。;；!！?？\r\n、]+/;

function spokenPriceClue(text: string, token: { start: number; end: number }): boolean {
  const quoted = text.slice(token.start, token.end);
  if (/[元块¥￥]/.test(quoted)) return true;
  const local = text.slice(0, token.start).split(spokenClauseBreak).pop() ?? '';
  return new RegExp(`(?:每|单价|价格|[\\/／¥￥])\\s*(?:${spokenMeasures})?\\s*$`).test(local);
}

function spokenQuantityToken(text: string, token: { start: number; end: number }): boolean {
  if (spokenPriceClue(text, token)) return false;
  return new RegExp(`^\\s*(?:${spokenMeasures})`).test(text.slice(token.end));
}

// 「两箱，每箱 120 元」取价不能把前面的数量 2 当成单价；明确标价的数字优先。
export function parseSingleSpokenPrice(text: string): string | null {
  const normalized = text.normalize('NFKC');
  const tokens = spokenNumbers(normalized).filter(token => spokenPriceText(token.value));
  const chosen = tokens.find(token => spokenPriceClue(normalized, token))
    ?? tokens.find(token => !spokenQuantityToken(normalized, token));
  return chosen ? spokenPriceText(chosen.value) : null;
}

function normalizedSpokenText(value: string): string {
  return value.normalize('NFKC').toLowerCase().replace(/\s+/g, '');
}

// 品名里的连续汉字片段，长度至少 2，用来兜住「叫法比货品名多几个字」的连报。
function hanFragments(value: string): string[] {
  const fragments = new Set<string>();
  for (const run of value.match(/[\u4e00-\u9fa5]+/g) ?? []) {
    for (let start = 0; start < run.length - 1; start++) {
      for (let end = start + 2; end <= run.length; end++) fragments.add(run.slice(start, end));
    }
  }
  return [...fragments];
}

type SpokenRowMatch = { rowIndex: number; index: number; length: number };

// 下一分句只有在直接以数字或价格引导词开头时才允许续读，先出现两个无关汉字（如「鸡块」）就截断。
function clauseStartsPrice(value: string): boolean {
  const clause = value.trim();
  if (!clause) return false;
  if (/^[¥￥]/.test(clause)) return true;
  const first = spokenNumbers(clause)[0];
  if (first && first.start === 0 && spokenPriceText(first.value)) return true;
  let unrelated = 0;
  for (const char of clause) {
    if (!/\p{Script=Han}/u.test(char)) break;
    if ('每单价价格是算定改为'.includes(char)) return true;
    unrelated += 1;
    if (unrelated >= 2) return false;
  }
  return false;
}

// 连报单价：按品名在文本中的出现顺序切区间，只读取每个品名之后的分句，绝不跨行张冠李戴。
export function parseBatchSpokenPrices(text: string,
  rows: readonly { lineId: string; productName: string }[]): { lineId: string; price: string }[] {
  if (!rows.length) return [];
  const normalized = normalizedSpokenText(text);
  const names = rows.map(row => normalizedSpokenText(row.productName));
  const found: SpokenRowMatch[] = [];
  for (const [rowIndex, name] of names.entries()) {
    if (!name) continue;
    const exact = normalized.indexOf(name);
    if (exact >= 0) {
      found.push({ rowIndex, index: exact, length: name.length });
      continue;
    }
    let best: SpokenRowMatch | null = null;
    for (const fragment of hanFragments(name)) {
      // 片段必须只属于这一行，避免把 A 货品的报价填进 B 货品。
      if (names.some((other, otherIndex) => otherIndex !== rowIndex && other.includes(fragment))) continue;
      const at = normalized.indexOf(fragment);
      if (at < 0) continue;
      if (!best || at < best.index || (at === best.index && fragment.length > best.length)) {
        best = { rowIndex, index: at, length: fragment.length };
      }
    }
    if (best) found.push(best);
  }

  if (!found.length) {
    if (rows.length !== 1) return [];
    const price = parseSingleSpokenPrice(text);
    return price ? [{ lineId: rows[0].lineId, price }] : [];
  }

  // 品名互相覆盖（如「虾丸」与「虾丸粒」）时，宁可留空也不猜错行。
  const kept = found.filter((candidate, index) => !found.some((other, otherIndex) => {
    if (otherIndex === index) return false;
    const overlaps = other.index < candidate.index + candidate.length &&
      candidate.index < other.index + other.length;
    if (!overlaps) return false;
    if (candidate.index === other.index && candidate.length === other.length) return true;
    return other.length > candidate.length;
  }));
  kept.sort((left, right) => left.index - right.index || right.length - left.length);
  const prices = new Map<number, string>();
  for (const current of kept) {
    // 被歧义剔除的重名匹配也必须截断前面的取价区间，免得水饺一路吞到后面虾丸的报价。
    let end = normalized.length;
    for (const other of found) {
      if (other.index >= current.index + current.length && other.index < end) end = other.index;
    }
    const segment = normalized.slice(current.index + current.length, Math.max(current.index + current.length, end));
    // 只认紧接品名的第一分句；没有价格时最多再读一个以数字/价格引导词开头的分句。
    const clauses = segment.split(spokenClauseBreak);
    let pricedSegment = clauses[0] ?? '';
    if (!parseSingleSpokenPrice(pricedSegment)) {
      const next = clauses.slice(1).find(clause => clause.trim());
      pricedSegment = next && clauseStartsPrice(next) ? next : '';
    }
    const price = pricedSegment ? parseSingleSpokenPrice(pricedSegment) : null;
    if (price) prices.set(current.rowIndex, price);
  }
  return [...prices.entries()].map(([rowIndex, price]) => ({ lineId: rows[rowIndex].lineId, price }));
}
