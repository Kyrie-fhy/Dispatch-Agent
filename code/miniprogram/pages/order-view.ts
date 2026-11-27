import { deliverySummary } from '../core/delivery-execution';
import { ItemInput, money, OrderLine } from '../core/orders';
import { localDay } from '../core/settlement';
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

// 把「库内仅记 ¥6.00（未标箱价）」这类程序员提示换成配送员能直接读懂的大白话。
function plainHint(text: string): string {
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
  }).filter(Boolean).join(' / ').replace(/¥(\d+)\.00(?!\d)/g, '¥$1');
}

export function catalogHintText(priceHint: string | null | undefined, discontinued: boolean): string {
  let text = (priceHint ?? '').trim();
  if (!text) return '';
  if (discontinued) text = text.replace(/已下架，请核实库存[。.]?\s*/g, '').trim();
  if (!text) return '';
  return plainHint(text);
}

// 「库内仅记 …」里的参考价只拆成可点按钮；配送员亲手点按后才填本地输入框，绝不自动提交。
export function catalogReferencePrices(priceHint: string | null | undefined): { value: string; label: string }[] {
  const text = (priceHint ?? '').replace(/已下架，请核实库存[。.]?\s*/g, '').trim();
  if (!text) return [];
  const amountValue = (raw: string) => {
    const value = raw.replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');
    return /^\d+(?:\.\d+)?$/.test(value) && Number(value) > 0 ? value : '';
  };
  const found: { value: string; unit?: string }[] = [];
  let inCatalogRun = false;
  for (const raw of text.split(/ \/ | · /)) {
    const segment = raw.trim();
    if (!segment) continue;
    const start = /^库内仅记\s*(.+)$/.exec(segment);
    if (start) {
      inCatalogRun = true;
      const priced = /^([^\s¥]+)\s*¥([\d.]+)/.exec(start[1]);
      if (priced) { found.push({ value: amountValue(priced[2]), unit: priced[1] }); continue; }
      const bare = /^¥([\d.]+)/.exec(start[1]);
      if (bare) { found.push({ value: amountValue(bare[1]) }); continue; }
      inCatalogRun = false;
      continue;
    }
    if (!inCatalogRun) continue;
    const priced = /^([^\s¥]+)\s*¥([\d.]+)/.exec(segment);
    if (!priced) { inCatalogRun = false; continue; }
    found.push({ value: amountValue(priced[2]), unit: priced[1] });
  }
  const valid = found.filter(entry => entry.value);
  const withUnit = valid.length > 1;
  const prices: { value: string; label: string }[] = [];
  for (const entry of valid) {
    const label = withUnit && entry.unit ? `用 ¥${entry.value}（${entry.unit}）` : `用 ¥${entry.value}`;
    if (!prices.some(item => item.value === entry.value && item.label === label)) prices.push({ value: entry.value, label });
  }
  return prices.slice(0, 4);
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
