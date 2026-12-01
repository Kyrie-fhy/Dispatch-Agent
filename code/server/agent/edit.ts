import { clearCatalogIdentity, itemIdentityChanged } from '../draft-input';
import { isUngroundedUnitMismatch } from '../catalog';
import { randomUUID } from 'node:crypto';
import { isObject } from '../../miniprogram/core/orders';
import { CustomerDirectory, normalizeMemoryText, resolveCustomerMention } from '../../miniprogram/core/memory';
import { hasSpokenNumber, spokenNumbers } from '../../miniprogram/core/spoken-numbers';
import { textFields } from '../../miniprogram/core/text-order';
import { emptyCustomer, TripDraft } from '../../miniprogram/core/trips';
import type { Party } from '../../miniprogram/core/settlement';
import type { Question } from '../../miniprogram/core/agent';
import { HttpError } from '../http-error';
import { isPlaceholder, mergeOrder, normalized, safeFields, targetRows } from '../text-orders';
import { clipDecisions, type ControlDecision } from './decisions';

export function invalidTool(): never {
  throw new HttpError(502, 'invalid_agent_tool', '助手无法读取本次整理结果，可以重试或手动填写。');
}

export type EditConfirmation = { operations: unknown[]; accept: string };
export type PreviousQuestions = {
  turnId: string;
  text: string;
  payload: { questions: Question[]; sourceText?: string };
  confirmation?: EditConfirmation | null;
};

function includesValue(source: string, value: string) {
  return /^\d+(\.\d+)?$/.test(value) ? hasSpokenNumber(source, value) : source.includes(normalized(value));
}

const incrementVerb = /(?:追加|再加|加上|增加|多要|多来|多拿|加)\s*(.+)/;
const repeatVerb = /[再又还][要来拿订给带捎]\s*(.+)/;
const changeVerb = /改成|改为|改到|改一下|更正|换成|调整|重填|单价改|价格改/;

function statedQuantity(source: string, unit: string, verb: RegExp): number | undefined {
  const afterVerb = source.match(verb)?.[1];
  if (!afterVerb) return;
  const [token] = spokenNumbers(afterVerb);
  if (token?.start !== 0 || token.value === null || !Number.isSafeInteger(token.value) || token.value <= 0) return;
  const suffix = afterVerb.slice(token.end).trim();
  if (suffix && !suffix.startsWith(unit) && !/^[，,。；;！!]/.test(suffix)) return;
  return token.value;
}

function repeatedQuantity(source: string, unit: string) {
  if (!unit || changeVerb.test(source) || /追加|再加|加上|增加|多[要来拿]/.test(source) ||
      statedQuantity(source, unit, incrementVerb) !== undefined) return;
  return statedQuantity(source, unit, repeatVerb);
}

function quantityQuestion(row: ReturnType<typeof targetRows>[number], quantity: number) {
  const amount = `${quantity} ${row.item.unit}`;
  return { questions: [{
    customer: row.customer.customer,
    text: `${row.item.product}是改成 ${amount}，还是加上 ${amount}？`,
    options: [`改成 ${amount}`, `加上 ${amount}`],
  }] };
}

const unionKeys = ['customerNumber', 'partyNumber', 'partyId'] as const;
const explicitImageRefPattern = /(?:图|截图|照片|手写|第\s*[一二三四五六七八九十\d]+\s*张|上面|刚才|同上|那家|这家|顺便|补上)/;

function parseImageIndex(raw: string): number | undefined {
  const [token] = spokenNumbers(raw.trim());
  if (!token || token.value === null || !Number.isSafeInteger(token.value) || token.value < 1) return undefined;
  return token.value;
}

function explicitImageIndexes(source: string): number[] {
  const normalizedSource = source.normalize('NFKC');
  const indexes = new Set<number>();
  const pattern = /(?:第\s*([一二三四五六七八九十\d]+)\s*张|(?:截图|图片|照片|手写单|手写|图)\s*([一二三四五六七八九十\d]+(?:(?:\s*[、,，和及]\s*[一二三四五六七八九十\d]+)(?!\s*[箱袋盒包板卷件桶瓶个支提盘条只组份斤块元]))*))/g;
  for (const match of normalizedSource.matchAll(pattern)) {
    const raw = match[1] ?? match[2];
    if (!raw) continue;
    for (const part of raw.split(/[、,，和及]/)) {
      const idx = parseImageIndex(part);
      if (idx !== undefined) indexes.add(idx);
    }
  }
  return [...indexes];
}

function customerGroundedInSource(spoken: string, source: string, directory?: CustomerDirectory,
  imageCustomersByIndex?: ReadonlyMap<number, ReadonlySet<string>>): boolean {
  const text = normalizeMemoryText(source);
  const key = normalizeMemoryText(spoken);
  if (!key || !text) return false;
  if (text.includes(key)) return true;
  const spokenKeys = new Set<string>([key]);
  if (directory) {
    const mention = resolveCustomerMention(directory, spoken);
    if (mention.status === 'resolved') {
      const canonical = normalizeMemoryText(mention.canonicalName);
      if (canonical) {
        if (text.includes(canonical)) return true;
        spokenKeys.add(canonical);
      }
      for (const entry of directory.aliases) {
        if (entry.customerId !== mention.customerId || !entry.normalizedAlias) continue;
        if (text.includes(entry.normalizedAlias)) return true;
        spokenKeys.add(entry.normalizedAlias);
      }
    }
  }
  const refIndexes = explicitImageIndexes(source);
  if (refIndexes.length) {
    if (!imageCustomersByIndex) return true;
    return refIndexes.some(index => {
      const bucket = imageCustomersByIndex.get(index);
      if (!bucket?.size) return false;
      for (const candidate of spokenKeys) {
        if (bucket.has(candidate)) return true;
      }
      return false;
    });
  }
  if (!explicitImageRefPattern.test(source)) return false;
  if (!imageCustomersByIndex || !imageCustomersByIndex.size) return true;
  // 附文未指定具体图号但含泛指时，仅在本轮仅 1 张图或所有图片均属同一客户时放行。
  return [...imageCustomersByIndex.values()].every(bucket => {
    for (const candidate of spokenKeys) {
      if (bucket.has(candidate)) return true;
    }
    return false;
  });
}

function resolvesToParty(directory: CustomerDirectory, alias: string, customerId: string) {
  const mention = resolveCustomerMention(directory, alias);
  return mention.status === 'resolved' && mention.customerId === customerId;
}

function spokenDraftName(draft: TripDraft, op: Record<string, unknown>, source: string, directory?: CustomerDirectory) {
  const number = op.customerNumber;
  if (!Number.isSafeInteger(number) || Number(number) < 1) return '';
  const row = draft.customers[Number(number) - 1];
  if (!row) return '';
  const text = normalizeMemoryText(source);
  const rowName = row.customer.trim();
  // 只有原话确实出现了草稿客户名，或该熟客已记住且能唯一解析的叫法，才把数字序号还原成称呼。
  if (rowName && text.includes(normalizeMemoryText(rowName))) return rowName;
  const partyId = typeof row.partyId === 'string' ? row.partyId : undefined;
  if (!partyId || !directory) return '';
  const alias = directory.aliases.find(entry => entry.customerId === partyId && entry.normalizedAlias
    && text.includes(entry.normalizedAlias) && resolvesToParty(directory, entry.alias, partyId));
  return alias?.alias ?? '';
}

function normalizeAddFill(op: Record<string, unknown>, draft: TripDraft, source: string, directory?: CustomerDirectory,
  decisions?: ControlDecision[], imageCustomers?: ReadonlySet<string>,
  imageCustomersByIndex?: ReadonlyMap<number, ReadonlySet<string>>) {
  const normalizedOp = { ...op };
  if (normalizedOp.action === 'add') {
    // add 只按客户名称归属；行号 target 与选择客户用的联合键对新增没有意义。
    delete normalizedOp.target;
    const spoken = typeof normalizedOp.customer === 'string' ? normalizedOp.customer.trim() : '';
    const hadCustomerNumber = normalizedOp.customerNumber !== undefined && normalizedOp.customerNumber !== null;
    if (!spoken) {
      // 数字序号只能还原成原话里确实出现过的草稿客户名或已记叫法，否则留空交人工补客户名，
      // 绝不能让模型幻觉的序号把新客户静默塞进已有熟客单。
      const name = spokenDraftName(draft, normalizedOp, source, directory);
      if (name) normalizedOp.customer = name;
      else if (hadCustomerNumber) {
        const product = typeof normalizedOp.product === 'string' ? normalizedOp.product.trim() : '';
        decisions?.push({
          ruleId: 'edit.stripped_customer_number',
          decision: 'modify',
          layer: 'edit',
          reason: '新增操作携带 customerNumber 但原话未出现对应称呼，已剥离防止静默串单',
          ...(product ? { target: product } : {}),
        });
      }
    } else if (imageCustomers?.size) {
      const spokenKey = normalizeMemoryText(spoken);
      const resolved = directory ? resolveCustomerMention(directory, spoken) : undefined;
      const matchesImageCustomer = imageCustomers.has(spokenKey)
        || (resolved?.status === 'resolved' && imageCustomers.has(normalizeMemoryText(resolved.canonicalName)));
      if (matchesImageCustomer && !customerGroundedInSource(spoken, source, directory, imageCustomersByIndex)) {
        delete normalizedOp.customer;
        const product = typeof normalizedOp.product === 'string' ? normalizedOp.product.trim() : '';
        decisions?.push({
          ruleId: 'edit.ungrounded_image_customer',
          decision: 'modify',
          layer: 'edit',
          reason: `附文未提及同轮图片客户「${spoken}」，已拆入独立未命名客户`,
          ...(product ? { target: product } : {}),
        });
      }
    }
    if (normalizedOp.customer === null || (typeof normalizedOp.customer === 'string' && !normalizedOp.customer.trim())) {
      delete normalizedOp.customer;
    }
  }
  for (const key of unionKeys) delete normalizedOp[key];
  for (const field of textFields) {
    if (normalizedOp[field] === null) delete normalizedOp[field];
  }
  for (const field of ['quantity', 'price'] as const) {
    const value = normalizedOp[field];
    if (typeof value === 'number' && Number.isFinite(value)) normalizedOp[field] = String(value);
  }
  return normalizedOp;
}

export function prepareEdits(draft: TripDraft, value: unknown, parties: Party[], source: string, previous?: PreviousQuestions,
  confirmed = false, directory?: CustomerDirectory, catalogEnabled = false, imageCustomers?: ReadonlySet<string>,
  imageCustomersByIndex?: ReadonlyMap<number, ReadonlySet<string>>) {
  if (!isObject(value) || !Array.isArray(value.operations) || !value.operations.length || value.operations.length > 64) invalidTool();
  const decisions: ControlDecision[] = [];
  const withDecisions = <T extends object>(payload: T): T & { decisions?: ControlDecision[] } =>
    decisions.length ? { ...payload, decisions: clipDecisions(decisions) } : payload;
  const operations = value.operations.map((op: unknown) => isObject(op) && (op.action === 'add' || op.action === 'fill')
    ? normalizeAddFill(op, draft, source, directory, decisions, imageCustomers, imageCustomersByIndex) : op);
  const edits = operations.filter((op: unknown) => isObject(op) && (op.action === 'add' || op.action === 'fill'));
  const next = structuredClone(draft);
  const initial = targetRows(draft);
  const actualRows = initial.filter(entry => !isPlaceholder(entry.item));
  const lines: string[] = [];
  const questions: Question[] = [];
  let conflicts: ReturnType<typeof mergeOrder>['conflicts'] = [];
  const confirmations: string[] = [];
  let deleting = false;
  let confirmedUngroundedCount = 0;
  const names = new Set(parties.map(party => normalized(party.name)));
  const response = normalized(source);
  const priorText = previous?.payload.sourceText ?? previous?.text;
  const shortAnswer = response.replace(/\s/g, '');
  const matches = previous?.payload.questions.flatMap(question => question.options
    .map(normalized).filter(candidate =>
      candidate.replace(/\s/g, '') === shortAnswer ||
      (/^(?:追加|加上|再加|增加|加)$/.test(shortAnswer) && /^(?:追加|增加|再加|加上)/.test(candidate)) ||
      (/^(?:改成|改为)$/.test(shortAnswer) && /^(?:改成|改为)/.test(candidate)))
    .map(option => ({ question, option }))) ?? [];
  const selectedMatch = matches.length === 1 ? matches[0] : undefined;
  const selected = selectedMatch?.option ?? '';
  const imageQuantityAnswer = selectedMatch?.question.options.some(option =>
    option === '保留原明细' || /^保留「[\s\S]+」原明细$/.test(option))
    ? selected.match(/(?:^| )(?:改成|加上) [1-9]\d* .+$/)?.[0].trim() : undefined;
  const targetSource = selectedMatch
    ? [response, imageQuantityAnswer ? '' : priorText ?? '', selectedMatch.question.customer,
      selectedMatch.question.text].map(normalized).join(' ')
    : response;
  const checkRepeat = !confirmed && !selected;
  const issues = (message: string) => withDecisions({ issues: [{ code: 'edit_needs_review', message }] });
  const editTarget = (op: unknown) => isObject(op)
    ? [typeof op.customer === 'string' ? op.customer.trim() : '', typeof op.product === 'string' ? op.product.trim() : '']
      .filter(Boolean).join(' ')
    : '';

  if (edits.length) {
    const badPrice = edits.find(op => isObject(op) && typeof op.price === 'string' && op.price.trim() &&
      !includesValue(response, op.price.trim()));
    if (badPrice) {
      const target = editTarget(badPrice);
      decisions.push({
        ruleId: 'edit.ungrounded_price',
        decision: 'block',
        layer: 'edit',
        reason: '模型给出的单价未在原话中出现，已拦截',
        ...(target ? { target } : {}),
      });
      return issues('请明确说明要填写的单价。');
    }
    const badQuantity = edits.find(op => isObject(op) && typeof op.quantity === 'string' && op.quantity.trim() &&
      !includesValue(response, op.quantity.trim()));
    if (badQuantity) {
      const target = editTarget(badQuantity);
      decisions.push({
        ruleId: 'edit.ungrounded_quantity',
        decision: 'block',
        layer: 'edit',
        reason: '模型给出的数量未在原话中出现，已拦截',
        ...(target ? { target } : {}),
      });
      return issues('请说明要填写的确切数量。');
    }
    const contextSource = priorText ? `${source} ${priorText}` : source;
    const merged = mergeOrder(next, { operations: edits }, names, contextSource, true, undefined, undefined, source);
    conflicts = merged.conflicts;
    if (!merged.draft && !conflicts.length) return withDecisions({ issues: merged.issues });
    if (merged.draft) next.customers = merged.draft.customers;
    for (const conflict of conflicts) {
      const label = [conflict.brand, conflict.product, conflict.specification].filter(Boolean).join(' ');
      const originalRow = actualRows.find(row => row.item.id === conflict.existingRow.id);
      const quantity = checkRepeat && conflict.unit ? repeatedQuantity(response, normalized(conflict.unit)) : undefined;
      const target = `${conflict.customer} ${conflict.product}`.trim();
      decisions.push({
        ruleId: 'edit.duplicate_product_ambiguity',
        decision: 'confirm',
        layer: 'edit',
        reason: '订单本已有同款货品，需确认修改数量还是保留原明细',
        ...(target ? { target } : {}),
      });
      if (operations.length === 1 && originalRow && quantity !== undefined && quantity === Number(conflict.quantity)) {
        questions.push(...quantityQuestion(originalRow, quantity).questions);
      } else {
        questions.push({ customer: conflict.customer,
          text: `「${conflict.customer} · ${label}」订单本里已有同款，需要修改已有数量还是保留原明细？`, options: [] });
      }
    }
  }

  for (const op of operations as unknown[]) {
    if (!isObject(op)) invalidTool();
    if (op.action === 'add' || op.action === 'fill') continue;
    if (op.action === 'set_customer') {
      const number = response.match(/客户\s*(\d+)/)?.[1] ?? selected.match(/客户\s*(\d+)/)?.[1];
      const party = number ? parties[Number(number) - 1] : undefined;
      const creates = /新建|另建/.test(response || selected);
      const unresolved = next.customers.filter(entry => entry.partyId === undefined && entry.customer.trim() &&
        (party ? normalized(entry.customer) === normalized(party.name) : names.has(normalized(entry.customer))));
      const customer = Number.isSafeInteger(op.customerNumber)
        ? next.customers[Number(op.customerNumber) - 1]
        : unresolved.length === 1 ? unresolved[0] : undefined;
      if (!customer || (!party && !creates) || (party && normalized(party.name) !== normalized(customer.customer))) {
        return issues('请选择对应的已有客户，或明确选择新建客户。');
      }
      const label = party ? `客户 ${number}` : '新建';
      if (party && next.customers.some(entry => entry !== customer && entry.partyId === party.id)) {
        return issues('本趟已有该客户，请在同一张客户单录入。');
      }
      const oldName = customer.customer;
      if (party) customer.customer = party.name;
      customer.partyId = party?.id ?? null;
      lines.push(`${oldName}：${party ? `关联${party.name} · ${label}` : '确认新建客户'}`);
      continue;
    }
    if (op.action !== 'update' && op.action !== 'remove_line') invalidTool();
    if (!Number.isSafeInteger(op.target)) invalidTool();
    const old = initial[Number(op.target) - 1];
    const row = old && targetRows(next).find(entry => entry.item.id === old.item.id);
    if (!row || isPlaceholder(row.item)) {
      decisions.push({
        ruleId: 'edit.ambiguous_target',
        decision: 'block',
        layer: 'edit',
        reason: '未找到要修改的有效货品明细，已拦截',
      });
      return issues('请指明要修改的货品明细。');
    }
    const label = `${row.customer.customer} ${row.item.product}`.trim();
    const matchScore = ({ item, customer }: typeof row) =>
      Number(Boolean(item.product && targetSource.includes(normalized(item.product)))) +
      Number(Boolean(customer.customer && targetSource.includes(normalized(customer.customer))));
    const score = matchScore(old);
    if (actualRows.length !== 1 && (!score || actualRows.some(candidate => candidate !== old && matchScore(candidate) >= score))) {
      decisions.push({
        ruleId: 'edit.ambiguous_target',
        decision: 'block',
        layer: 'edit',
        reason: '原话未能唯一定位目标客户和货品行，已拦截',
        ...(label ? { target: label } : {}),
      });
      return issues('请带上客户和货品名称，指明要改哪一行。');
    }
    if (op.action === 'remove_line') {
      if (!confirmed && !/删除|删掉|去掉|不要了|取消这条/.test(response)) {
        if (!score) {
          decisions.push({
            ruleId: 'edit.ambiguous_target',
            decision: 'block',
            layer: 'edit',
            reason: '原话未指明要删除的客户或货品行，已拦截',
            ...(label ? { target: label } : {}),
          });
          return issues('请带上客户或货品名称，指明要删哪一行。');
        }
        deleting = true;
        confirmations.push(`删掉 ${label} ${row.item.quantity} ${row.item.unit}`);
      }
      row.customer.items = row.customer.items.filter(item => item.id !== row.item.id);
      if (!row.customer.items.length) next.customers = next.customers.filter(entry => entry !== row.customer);
      lines.push(`删除 ${label} ${row.item.quantity} ${row.item.unit}`);
      continue;
    }
    const namesProduct = Boolean(row.item.product && targetSource.includes(normalized(row.item.product)));
    const uniqueRow = actualRows.length === 1 && !draft.customers.some(customer =>
      customer !== old.customer && customer.customer.trim() && targetSource.includes(normalized(customer.customer)));
    const explicit = changeVerb.test(imageQuantityAnswer ?? (response + selected));
    const fields = safeFields(op, invalidTool);
    const unitChanged = fields.unit !== undefined && fields.unit !== row.item.unit;
    const productChanged = fields.product !== undefined && fields.product !== row.item.product;
    const confirmingUngroundedUnit = isUngroundedUnitMismatch(old.item)
      && typeof fields.unit === 'string' && fields.unit === old.item.unit;
    const sameQtyConfirm = confirmingUngroundedUnit && (!fields.quantity || fields.quantity === old.item.quantity);
    if (checkRepeat && !sameQtyConfirm && fields.quantity && (!fields.unit || normalized(fields.unit) === normalized(old.item.unit))) {
      const quantity = repeatedQuantity(response, normalized(old.item.unit));
      if (quantity !== undefined &&
          (Number(fields.quantity) === quantity || Number(fields.quantity) === Number(old.item.quantity) + quantity)) {
        decisions.push({
          ruleId: 'edit.duplicate_product_ambiguity',
          decision: 'confirm',
          layer: 'edit',
          reason: '重复报同款数量表达含糊，需确认改成还是加上',
          ...(label ? { target: label } : {}),
        });
        return withDecisions(quantityQuestion(old, quantity));
      }
    }
    for (const field of textFields) {
      const value = fields[field];
      if (typeof value !== 'string' || (value === row.item[field] && !(field === 'price' && (unitChanged || productChanged)))) continue;
      const increment = field === 'quantity'
        ? statedQuantity(imageQuantityAnswer ?? (selected || response), normalized(row.item.unit), incrementVerb) ||
          (selected && priorText && incrementVerb.test(selected)
            ? statedQuantity(normalized(priorText), row.item.unit, repeatVerb) : undefined)
        : undefined;
      const append = increment !== undefined && Number(row.item.quantity) + increment === Number(value);
      const eligible = field !== 'price' || /单价|价格|每[公斤斤箱袋件个包]/.test(response);
      const quantityAnswer = field === 'quantity' ? imageQuantityAnswer : undefined;
      const replaceTarget = quantityAnswer && /^改成 /.test(quantityAnswer)
        ? statedQuantity(quantityAnswer, normalized(row.item.unit), /^改成\s*(.+)/) : undefined;
      const valueGrounded = quantityAnswer
        ? (replaceTarget !== undefined ? Number(value) === replaceTarget : append)
        : (includesValue(response, value) || includesValue(selected, value) || append);
      if (!valueGrounded) {
        decisions.push({
          ruleId: 'edit.ungrounded_update_value',
          decision: 'block',
          layer: 'edit',
          reason: '修改后的值既无原话出处也不是合法增量，已拦截',
          ...(label ? { target: label } : {}),
        });
        return issues('请说明本轮要改成的值。');
      }
      if (!confirmed && !((namesProduct || uniqueRow) && (append || (eligible && explicit)))) {
        const unit = field === 'price' ? '元' : field === 'quantity' ? row.item.unit : '';
        confirmations.push(`${label} ${row.item[field] || '空'}${unit}改成 ${value}${unit}`);
      }
      row.item[field] = value;
      if (field === 'price' && catalogEnabled) row.item.priceSource = 'spoken';
    }
    const identityChanged = itemIdentityChanged(row.item, old.item);
    if (identityChanged || confirmingUngroundedUnit) clearCatalogIdentity(row.item);
    if (confirmingUngroundedUnit && !identityChanged) confirmedUngroundedCount++;
    if (!fields.price && (unitChanged || productChanged || (identityChanged
      && (row.item.priceSource === 'catalog' || row.item.priceSource === 'customer_history')))) {
      row.item.price = null;
      row.item.priceSource = null;
    }
  }

  if (confirmations.length) {
    const accept = deleting ? '删掉' : '改';
    const reject = deleting ? '保留' : '不改';
    const description = confirmations.join('；');
    decisions.push({
      ruleId: 'edit.requires_confirmation',
      decision: 'confirm',
      layer: 'edit',
      reason: deleting ? '删除明细需配送员二次确认' : '非显式修改需配送员二次确认',
      target: description,
    });
    const question: Question = { customer: '', text: `确认${description}？`,
      options: [accept, reject] };
    return withDecisions({ confirmation: { operations: value.operations, accept }, question });
  }

  if (!next.customers.length) next.customers = [emptyCustomer(randomUUID)];
  const before = new Map(initial.map(row => [row.item.id, row]));
  let added = 0;
  for (const { customer, item } of targetRows(next)) {
    if (isPlaceholder(item)) continue;
    const prior = before.get(item.id)?.item;
    if (!prior || isPlaceholder(prior)) {
      added++;
      continue;
    }
    for (const field of textFields) {
      if (item[field] === prior[field] || (catalogEnabled && field === 'price')) continue;
      const label = { product: '货品', brand: '品牌', specification: '规格', unit: '单位', quantity: '数量', price: '单价' }[field];
      const unit = field === 'quantity' ? item.unit : field === 'price' ? '元' : '';
      const from = prior[field] ? `${prior[field]}${unit}` : '空';
      const to = item[field] ? `${item[field]}${unit}` : '空';
      lines.push(`${customer.customer} ${item.product} ${label}：${from} → ${to}`);
    }
  }
  if (added) lines.unshift(`新增 ${added} 行`);
  if (JSON.stringify(next.customers) === JSON.stringify(draft.customers)) {
    return questions.length ? withDecisions({ questions, conflicts }) : issues('本趟订单已有相同内容，请核对明细。');
  }
  if (!lines.length && !confirmedUngroundedCount) lines.push('已补充客户或货品信息');
  return withDecisions({ draft: { ...next, revision: draft.revision + 1 }, lines, added,
    ...(questions.length ? { questions, conflicts } : {}) });
}
