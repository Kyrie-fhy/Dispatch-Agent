import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { disambiguateCatalogMatch, matchCatalogChoice, matchCatalogItem, resolveCatalogAutoPrice } from '../miniprogram/core/catalog';
import { resolveCustomerMention } from '../miniprogram/core/memory';
import { ItemInput, nullablePrice } from '../miniprogram/core/orders';
import { clipSourceTextExcerpt, CustomerDraft, emptyTrip, mergePendingConflicts, mergeSourceMaterialIds, PendingImageConflict, TripDraft } from '../miniprogram/core/trips';
import { ActivationCodes } from './activation';
import { isUngroundedUnitMismatch, loadCatalog } from './catalog';
import { setAccount, transaction } from './database';
import { itemIdentityChanged, reconcileManualItem, SaveDraftInput } from './draft-input';
import { businessSession, disabledAccount, lockAccountActivity, missingDraft, readAccount, readParties, readWorkspace, workspaceDraft, writeAccount } from './account-workspace';
import { checkDraft } from './agent/store';
import { HttpError } from './http-error';
import { readCustomerPrices, readDirectory, readHistoricalSales } from './memory';
import { readCommand, validRevision } from './request-input';
import { isPlaceholder } from './text-orders';

export function reconcilePendingConflicts(customer: CustomerDraft, prior?: CustomerDraft): PendingImageConflict[] | undefined {
  const existing = prior?.pendingConflicts;
  if (!existing?.length) return undefined;
  const currentItems = new Map(customer.items.map(item => [item.id, item]));
  const priorItems = new Map((prior?.items ?? []).map(item => [item.id, item]));
  const kept = existing.filter(conflict => {
    const line = currentItems.get(conflict.lineId);
    const oldLine = priorItems.get(conflict.lineId);
    return Boolean(line && oldLine
      && line.quantity === oldLine.quantity
      && line.unit === oldLine.unit
      && line.specification === oldLine.specification);
  });
  return kept.length ? kept : undefined;
}

const developmentAccounts = new Set(['a', 'b']);
const sessionLifetimeSeconds = 60 * 60 * 8;
const maxManualDiffChanges = 48;
const manualDiffFields = ['customer', 'product', 'brand', 'specification', 'unit', 'quantity', 'price'] as const;

type ManualDiffFieldChange = { field: typeof manualDiffFields[number]; before: string | null; after: string | null };
type ManualDiffChange =
  | { kind: 'edited'; lineId: string; draftCustomerId: string; customer: string; product: string;
    fields: ManualDiffFieldChange[]; beforePriceSource?: string | null; afterPriceSource?: string | null }
  | { kind: 'deleted'; lineId: string; draftCustomerId: string; customer: string; product: string; quantity: string; unit: string }
  | { kind: 'added'; lineId: string; draftCustomerId: string; customer: string; product: string; quantity: string; unit: string; price: string | null };

function clipDiffText(value: string, max = 80): string {
  return Array.from(value).slice(0, max).join('')
    .replace(/\0/g, '')
    .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '');
}

export function diffDraftLines(beforeCustomers: readonly CustomerDraft[], afterCustomers: readonly CustomerDraft[]) {
  type LineEntry = { customer: string; draftCustomerId: string; partyId: string | null | undefined; item: ItemInput };
  const indexLines = (customers: readonly CustomerDraft[]) => {
    const map = new Map<string, LineEntry>();
    for (const customer of customers) {
      for (const item of customer.items) {
        if (!isPlaceholder(item)) map.set(item.id, { customer: customer.customer, draftCustomerId: customer.id, partyId: customer.partyId, item });
      }
    }
    return map;
  };
  const beforeByLine = indexLines(beforeCustomers);
  const afterByLine = indexLines(afterCustomers);
  const changes: ManualDiffChange[] = [];
  const editedFields = new Set<string>();
  let editedCount = 0, deletedCount = 0, addedCount = 0, truncated = false;
  const push = (change: ManualDiffChange) => { if (changes.length < maxManualDiffChanges) changes.push(change); else truncated = true; };
  const fieldValue = (entry: LineEntry, field: typeof manualDiffFields[number]): string | null => {
    if (field === 'price') return nullablePrice(entry.item.price);
    const trimmed = (field === 'customer' ? entry.customer : entry.item[field]).trim();
    return trimmed ? trimmed : null;
  };
  for (const [lineId, before] of beforeByLine) {
    const after = afterByLine.get(lineId);
    if (!after) {
      deletedCount += 1;
      push({ kind: 'deleted', lineId, draftCustomerId: before.draftCustomerId,
        customer: clipDiffText(before.customer.trim()), product: clipDiffText(before.item.product.trim()),
        quantity: clipDiffText(before.item.quantity.trim()), unit: clipDiffText(before.item.unit.trim()) });
      continue;
    }
    const fields: ManualDiffFieldChange[] = [];
    for (const field of manualDiffFields) {
      const beforeVal = fieldValue(before, field), afterVal = fieldValue(after, field);
      if (beforeVal !== afterVal) {
        fields.push({ field, before: beforeVal === null ? null : clipDiffText(beforeVal), after: afterVal === null ? null : clipDiffText(afterVal) });
      }
    }
    if (fields.length) {
      editedCount += 1;
      for (const entry of fields) editedFields.add(entry.field);
      push({ kind: 'edited', lineId, draftCustomerId: after.draftCustomerId,
        customer: clipDiffText(after.customer.trim()), product: clipDiffText(after.item.product.trim()),
        fields, beforePriceSource: before.item.priceSource ?? null, afterPriceSource: after.item.priceSource ?? null });
    }
  }
  for (const [lineId, after] of afterByLine) {
    if (beforeByLine.has(lineId)) continue;
    addedCount += 1;
    const price = nullablePrice(after.item.price);
    push({ kind: 'added', lineId, draftCustomerId: after.draftCustomerId,
      customer: clipDiffText(after.customer.trim()), product: clipDiffText(after.item.product.trim()),
      quantity: clipDiffText(after.item.quantity.trim()), unit: clipDiffText(after.item.unit.trim()),
      price: price === null ? null : clipDiffText(price) });
  }
  return { editedCount, deletedCount, addedCount, editedFields: [...editedFields], truncated, changes };
}

function digest(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}

export class DraftStore {
  constructor(private readonly pool: Pool, private readonly requireActivation = false,
    private readonly activationCodes = new ActivationCodes()) {}

  async developmentSession(subject: string) {
    if (!developmentAccounts.has(subject)) {
      throw new HttpError(400, 'invalid_development_account', '请选择本地测试账号 a 或 b');
    }
    return this.startSession('development', subject);
  }

  async wechatSession(appId: string, openId: string, activationCode?: string) {
    return this.startSession('wechat', `${appId}:${openId}`, activationCode);
  }

  private async startSession(provider: 'development' | 'wechat', subject: string, activationCode?: string) {
    const token = randomBytes(32).toString('base64url');
    const expiresAt = new Date(Date.now() + sessionLifetimeSeconds * 1000);
    const remarkName = await transaction(this.pool, async client => {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`dispatch.${provider}-subject:${subject}`]);
      const findAccount = async () => (await client.query<{
        id: string; activated_at: Date | null; disabled_at: Date | null; session_epoch: number; remark_name: string;
      }>(`SELECT id, activated_at, disabled_at, session_epoch, remark_name FROM dispatch.accounts
        WHERE identity_provider = $1 AND identity_subject = $2`, [provider, subject])).rows[0];
      let account = await findAccount();
      const accountId = account?.id ?? randomUUID();
      await lockAccountActivity(client, accountId);
      // Read the state again after the activity lock so a concurrent disable can never issue a session.
      if (account) account = await findAccount();
      if (account?.disabled_at) throw disabledAccount();
      let remark = account?.remark_name ?? '';
      if (!account?.activated_at) {
        const gated = provider === 'wechat' && this.requireActivation;
        if (gated && !activationCode?.trim()) {
          throw new HttpError(403, 'activation_required', '请输入管理员提供的开通码完成开通');
        }
        const redemption = gated ? await this.activationCodes.unusedForRedemption(client, subject, activationCode!) : null;
        remark = redemption?.remark_name ?? remark;
        if (account) {
          await client.query('UPDATE dispatch.accounts SET activated_at = clock_timestamp(), remark_name = $2 WHERE id = $1',
            [accountId, remark]);
        } else {
          await client.query(`INSERT INTO dispatch.accounts (id, identity_provider, identity_subject, remark_name, activated_at)
            VALUES ($1, $2, $3, $4, clock_timestamp())`, [accountId, provider, subject, remark]);
        }
        if (redemption) {
          await client.query(`UPDATE dispatch.activation_codes SET redeemed_at = clock_timestamp(), redeemed_account_id = $2
            WHERE id = $1`, [redemption.id, accountId]);
        }
      }
      await setAccount(client, accountId);
      const draft = emptyTrip(randomUUID);
      await client.query(`INSERT INTO dispatch.workspaces (account_id, draft_id, draft_customers)
        VALUES ($1, $2, $3) ON CONFLICT (account_id) DO NOTHING`,
      [accountId, draft.id, JSON.stringify(workspaceDraft({ ...draft, currentTripId: null }).customers)]);
      await client.query('DELETE FROM dispatch.sessions WHERE account_id = $1 AND expires_at <= now()', [accountId]);
      await client.query(`INSERT INTO dispatch.sessions (token_digest, account_id, expires_at, session_epoch)
        VALUES ($1, $2, $3, $4)`, [digest(token), accountId, expiresAt, account?.session_epoch ?? 0]);
      return remark;
    });
    const session = { token, expiresAt: expiresAt.toISOString() };
    return provider === 'wechat' ? { ...session, remarkName } : session;
  }

  async accountFor(token: string, appId?: string): Promise<string> {
    const { rows: [session] } = await this.pool.query<{
      account_id: string; session_epoch: number; disabled_at: Date | null; active_due: boolean;
    }>(`
      SELECT s.account_id, s.session_epoch, a.disabled_at,
        (a.last_active_at IS NULL OR a.last_active_at < now() - interval '60 seconds') AS active_due
      FROM dispatch.sessions s JOIN dispatch.accounts a ON a.id = s.account_id
      WHERE s.token_digest = $1 AND s.expires_at > now() AND a.identity_provider = $2
        AND ($3::text IS NULL OR starts_with(a.identity_subject, $3))
        AND (s.session_epoch = a.session_epoch OR a.disabled_at IS NOT NULL)
    `, [digest(token), appId ? 'wechat' : 'development', appId ? `${appId}:` : null]);
    if (!session) throw new HttpError(401, 'session_required', '请重新登录');
    if (session.disabled_at) throw disabledAccount();
    const scope = businessSession.getStore();
    if (scope) Object.assign(scope, { accountId: session.account_id, epoch: session.session_epoch });
    if (session.active_due) {
      void this.pool.query(`
        WITH due AS (
          SELECT id FROM dispatch.accounts WHERE id = $1 AND session_epoch = $2 AND disabled_at IS NULL
            AND (last_active_at IS NULL OR last_active_at < now() - interval '60 seconds') FOR UPDATE SKIP LOCKED
        )
        UPDATE dispatch.accounts a SET last_active_at = now() FROM due WHERE a.id = due.id
      `, [session.account_id, session.session_epoch]).catch(() => {
        console.error('无法更新配送员最近活跃时间');
      });
    }
    return session.account_id;
  }

  async revoke(token: string): Promise<void> {
    await this.pool.query('DELETE FROM dispatch.sessions WHERE token_digest = $1', [digest(token)]);
  }

  async draft(accountId: string, draftId: string): Promise<TripDraft> {
    return readAccount(this.pool, accountId, async client => {
      const workspace = await readWorkspace(client, accountId);
      if (workspace.id !== draftId) throw missingDraft();
      return workspaceDraft(workspace);
    });
  }

  async checkVoiceDraft(accountId: string, draftId: string, revision: number): Promise<void> {
    await readAccount(this.pool, accountId, async client => {
      const workspace = await readWorkspace(client, accountId);
      if (workspace.id !== draftId) throw missingDraft();
      if (workspace.currentTripId === draftId) throw new HttpError(409, 'draft_confirmed', '本趟已确认，请开始下一趟');
      if (workspace.revision !== revision) throw new HttpError(409, 'draft_changed', '本趟订单有变动，请刷新后重新录音。');
    });
  }

  async save(accountId: string, input: SaveDraftInput): Promise<TripDraft> {
    const { draft, requestId, repriceLineIds, repriceVariants } = input;
    return writeAccount(this.pool, accountId, requestId,
      { action: 'save-draft', draft, ...(repriceLineIds?.length ? { repriceLineIds } : {}),
        ...(repriceVariants && Object.keys(repriceVariants).length ? { repriceVariants } : {}) }, async (client, current) => {
      if (current.id !== draft.id) throw missingDraft();
      if (current.currentTripId === draft.id) {
        throw new HttpError(409, 'draft_confirmed', '本趟已确认，请开始下一趟');
      }
      if (current.revision !== draft.revision) {
        throw new HttpError(409, 'draft_changed', '本趟订单有变动，请核对后再保存');
      }
      const existingIds = draft.customers.flatMap(customer => customer.partyId ? [customer.partyId] : []);
      if (existingIds.length) {
        const parties = new Set((await readParties(client, accountId)).map(party => party.id));
        if (existingIds.some(partyId => !parties.has(partyId))) {
          throw new HttpError(400, 'invalid_customer', '未找到所选客户，请重新选择');
        }
      }
      const oldLines = new Map(current.customers.flatMap(customer => customer.items.map(item =>
        [item.id, { item, partyId: customer.partyId, customerId: customer.id }] as const)));
      const sourceMaterialIdsById = new Map(current.customers.map(customer => [customer.id, customer.sourceMaterialIds]));
      const priorCustomersById = new Map(current.customers.map(customer => [customer.id, customer]));
      const restoredMaterialIds = [...new Set([
        ...draft.customers.flatMap(customer => sourceMaterialIdsById.has(customer.id) ? [] : customer.sourceMaterialIds ?? []),
        ...draft.customers.flatMap(customer => customer.items.flatMap(item =>
          oldLines.has(item.id) || !item.sourceMaterialId ? [] : [item.sourceMaterialId])),
      ])];
      const allowedMaterials = new Set(restoredMaterialIds.length ? (await client.query<{ id: string }>(
        'SELECT id FROM dispatch.materials WHERE account_id = $1 AND draft_id = $2 AND id = ANY($3::uuid[])',
        [accountId, draft.id, restoredMaterialIds])).rows.map(({ id }) => id) : []);
      const customers = draft.customers.map(customer => {
        const { sourceMaterialIds: requested, sourceTextExcerpt: requestedExcerpt, pendingConflicts: requestedConflicts, ...fields } = customer;
        // 已有客户继承服务端记录，撤销重建的客户只能恢复本草稿的材料。
        const sourceMaterialIds = mergeSourceMaterialIds(sourceMaterialIdsById.has(customer.id)
          ? sourceMaterialIdsById.get(customer.id) : requested?.filter(id => allowedMaterials.has(id)));
        const priorCustomer = priorCustomersById.get(customer.id);
        // 已有客户继承服务端原文摘要（防客户端篡改）；撤销重建的未命名客户允许恢复已校验摘要。
        const sourceTextExcerpt = priorCustomer
          ? priorCustomer.sourceTextExcerpt
          : !fields.customer.trim() && requestedExcerpt
            ? clipSourceTextExcerpt(requestedExcerpt, 120) || undefined
            : undefined;
        const items = fields.items.map(item => {
          const prior = oldLines.get(item.id);
          const nextItem = reconcileManualItem(item, prior?.item, prior?.partyId === customer.partyId && prior?.customerId === customer.id);
          if (!prior && item.sourceMaterialId && allowedMaterials.has(item.sourceMaterialId)) {
            nextItem.sourceMaterialId = item.sourceMaterialId;
          }
          // 撤销删除恢复无价行时保留未核验单位拦截态，防止先删再撤销后选店套用熟客价。
          if (!prior && nullablePrice(nextItem.price) === null && isUngroundedUnitMismatch(item)) {
            nextItem.catalogStatus = item.catalogStatus;
            nextItem.priceHint = item.priceHint;
          }
          return nextItem;
        });
        const keptConflicts = reconcilePendingConflicts({ ...fields, items }, priorCustomer);
        // 已有行冲突严格由服务端继承；撤销删除恢复的新行在客户拥有已核验截图材料且数量/单位一致时允许还原原冲突。
        const itemsById = new Map(items.map(item => [item.id, item]));
        const restoredConflicts = sourceMaterialIds?.length && requestedConflicts?.length
          ? requestedConflicts.filter(conflict => {
              if (oldLines.has(conflict.lineId)) return false;
              const restoredLine = itemsById.get(conflict.lineId);
              return Boolean(restoredLine
                && conflict.existingQuantity === restoredLine.quantity
                && conflict.existingUnit === restoredLine.unit);
            })
          : undefined;
        const pendingConflicts = mergePendingConflicts(keptConflicts, restoredConflicts);
        return { ...fields, ...(sourceMaterialIds ? { sourceMaterialIds } : {}),
          ...(sourceTextExcerpt ? { sourceTextExcerpt } : {}),
          ...(pendingConflicts ? { pendingConflicts } : {}), items };
      });
      // 客户名从空补齐或变更且未指定 partyId 时，唯一命中熟客且同趟不冲突则自动绑定并纳入熟客价重查。
      const autoLinkCandidates = customers.filter(customer => {
        const priorCustomer = priorCustomersById.get(customer.id);
        return Boolean(priorCustomer && customer.partyId === undefined
          && customer.customer.trim() && priorCustomer.customer.trim() !== customer.customer.trim());
      });
      const autoLinkedIds = new Set<string>();
      if (autoLinkCandidates.length) {
        const directory = await readDirectory(client, accountId);
        const boundPartyIds = new Set(customers.flatMap(customer => typeof customer.partyId === 'string' ? [customer.partyId] : []));
        for (const customer of autoLinkCandidates) {
          const mention = resolveCustomerMention(directory, customer.customer);
          if (mention.status === 'resolved' && !boundPartyIds.has(mention.customerId)) {
            customer.partyId = mention.customerId;
            customer.customer = mention.canonicalName;
            boundPartyIds.add(mention.customerId);
            autoLinkedIds.add(customer.id);
          }
        }
      }
      // 改单位/规格后仍未手填单价的老明细，服务端再查一次货品库、熟客价与成交价，
      // 唯一对上规格就自动带价；仍对不上则刷新最新的参考价提示。
      // 撤销删除恢复的行在服务端已不存在，只能凭客户端明确点名的 repriceLineIds 重查，
      // 且仍要求单价为空，新建手动行不因普通保存被自动配价。
      // 补齐店名并自动关联熟客时，同步对该客户非手改/非原话单价的行重查熟客价。
      const repriceSet = new Set(repriceLineIds ?? []);
      const requery = customers.flatMap(customer => customer.items.flatMap((item, index) => {
        const prior = oldLines.get(item.id);
        if (!prior) {
          return repriceSet.has(item.id) && nullablePrice(item.price) === null && !isUngroundedUnitMismatch(item)
            ? [{ customer, index, autoLinked: false }] : [];
        }
        if (itemIdentityChanged(item, prior.item) && nullablePrice(item.price) === null) {
          return [{ customer, index, autoLinked: false }];
        }
        if (autoLinkedIds.has(customer.id) && item.product.trim()
          && !isUngroundedUnitMismatch(item)
          && (item.priceSource === 'catalog' || item.priceSource === 'customer_history'
            || item.priceSource === 'customer_price'
            || (nullablePrice(item.price) === null && !item.priceSource))) {
          return [{ customer, index, autoLinked: true }];
        }
        return [];
      }));
      if (requery.length) {
        const catalog = await loadCatalog(client, accountId);
        const partyIds = [...new Set(requery.flatMap(({ customer }) => customer.partyId ? [customer.partyId] : []))];
        const customerPrices = await readCustomerPrices(client, accountId, partyIds);
        if (catalog.length || customerPrices.length) {
          const sales = catalog.length ? await readHistoricalSales(client, accountId, partyIds) : [];
          for (const { customer, index, autoLinked } of requery) {
            const item = customer.items[index];
            const prior = oldLines.get(item.id);
            const baseMatch = matchCatalogItem(item, catalog);
            const match = autoLinked
              ? disambiguateCatalogMatch(item, baseMatch, customer.partyId, sales, customerPrices)
              : baseMatch;
            // 撤销恢复时客户端可提名手选过的规格，但只能在服务端当前候选中核验后使用。
            const requested = !prior && repriceVariants ? repriceVariants[item.id] : undefined;
            const selected = requested ? catalog.find(variant => variant.variantId === requested) : undefined;
            const allowed = Boolean(selected) && (('variant' in match && match.variant.variantId === selected!.variantId)
              || (match.status === 'ambiguous' && match.candidates.some(candidate => candidate.variantId === selected!.variantId)));
            const next = resolveCatalogAutoPrice(item,
              allowed && selected ? matchCatalogChoice(item, selected) : match,
              customer.partyId, sales, customerPrices);
            if (!autoLinked || item.catalogVariantId || next.priceSource === 'customer_price'
              || (match.status === 'active' && match.customerDisambiguated)) {
              customer.items[index] = next;
            }
          }
        }
      }
      const saved = workspaceDraft({ ...draft, customers, revision: current.revision + 1, currentTripId: current.currentTripId });
      await client.query(`UPDATE dispatch.workspaces SET draft_revision = $2, draft_customers = $3
        WHERE account_id = $1`, [accountId, saved.revision, JSON.stringify(saved.customers)]);
      const diff = diffDraftLines(current.customers, saved.customers);
      if (diff.changes.length) {
        const { rows: [lastTurn] } = await client.query<{ id: string; end_revision: number }>(`
          SELECT id, end_revision FROM dispatch.agent_turns
          WHERE account_id = $1 AND draft_id = $2 AND status = 'completed' AND NOT undone
          ORDER BY created_at DESC, id DESC LIMIT 1
        `, [accountId, draft.id]);
        await client.query(`INSERT INTO dispatch.agent_events (account_id, draft_id, turn_id, kind, payload)
          VALUES ($1, $2, NULL, 'manual_diff', $3)`, [accountId, draft.id, JSON.stringify({
          fromRevision: current.revision,
          toRevision: saved.revision,
          lastTurnId: lastTurn?.id ?? null,
          ...diff,
        })]);
      }
      return saved;
    });
  }

  async clear(accountId: string, draftId: string, value: unknown): Promise<TripDraft> {
    const body = readCommand(value);
    const { requestId, revision } = body;
    if (!validRevision(revision, true)) throw new HttpError(400, 'invalid_draft', '请提供有效的本趟订单版本');
    return writeAccount(this.pool, accountId, requestId, { action: 'clear-draft', draftId, revision }, async (client, current) => {
      checkDraft(current, draftId, revision);
      const { rowCount } = await client.query(
        "SELECT 1 FROM dispatch.agent_turns WHERE account_id = $1 AND status = 'running'", [accountId]);
      if (rowCount) throw new HttpError(429, 'agent_busy', '助手正在处理上一条消息，请稍后再清空。');
      const clearedCustomers = current.customers.filter(customer => customer.customer.trim()
        || customer.items.some(item => !isPlaceholder(item))).length;
      const clearedItems = current.customers.reduce((sum, customer) =>
        sum + customer.items.filter(item => !isPlaceholder(item)).length, 0);
      // 换发全新 draft_id：旧草稿的对话、材料与事件全部留在库中供后台只读回查，
      // 助手页按新草稿查询自然拿到空对话，旧材料也不再属于当前趟。
      const next = emptyTrip(randomUUID);
      await client.query(`UPDATE dispatch.workspaces SET draft_id = $2, draft_revision = $3, draft_customers = $4
        WHERE account_id = $1`, [accountId, next.id, next.revision, JSON.stringify(next.customers)]);
      // 只释放旧草稿的去重记录，清空后同一张图、同一段文字可以重新录入。
      await client.query('DELETE FROM dispatch.image_order_inputs WHERE account_id = $1 AND draft_id = $2', [accountId, draftId]);
      await client.query('DELETE FROM dispatch.text_order_inputs WHERE account_id = $1 AND draft_id = $2', [accountId, draftId]);
      await client.query(`INSERT INTO dispatch.agent_events (account_id, draft_id, kind, payload)
        VALUES ($1, $2, 'card', $3)`,
      [accountId, draftId, JSON.stringify({ action: 'clear-draft', clearedCustomers, clearedItems, nextDraftId: next.id })]);
      return { id: next.id, revision: next.revision, customers: next.customers };
    });
  }

  async resolveConflict(accountId: string, draftId: string, conflictId: string, value: unknown): Promise<TripDraft> {
    const body = readCommand(value);
    const { requestId, revision, action } = body;
    if (!validRevision(revision, true)) throw new HttpError(400, 'invalid_draft', '请提供有效的本趟订单版本');
    if (action !== 'replace' && action !== 'add' && action !== 'keep') {
      throw new HttpError(400, 'invalid_conflict_action', '请选择有效的冲突处理方式');
    }
    return writeAccount(this.pool, accountId, requestId,
      { action: 'resolve-conflict', draftId, revision, conflictId, mode: action }, async (client, current) => {
        checkDraft(current, draftId, revision, true);
        const customers = structuredClone(current.customers);
        let found: { customer: CustomerDraft; conflict: PendingImageConflict } | undefined;
        for (const customer of customers) {
          const conflict = customer.pendingConflicts?.find(entry => entry.id === conflictId);
          if (conflict) {
            found = { customer, conflict };
            break;
          }
        }
        if (!found) throw new HttpError(404, 'conflict_not_found', '该图片冲突已处理或不存在');
        const { customer, conflict } = found;
        const line = customer.items.find(item => item.id === conflict.lineId);
        if (line && action !== 'keep') {
          if (!/^[1-9]\d*$/.test(conflict.quantity) || !Number.isSafeInteger(Number(conflict.quantity))) {
            throw new HttpError(400, 'invalid_conflict_action', '新图数量无效，请手动修改或保留原明细');
          }
          const incomingQty = Number(conflict.quantity);
          if (action === 'replace') {
            line.quantity = String(incomingQty);
          } else {
            if (!/^[1-9]\d*$/.test(line.quantity) || !Number.isSafeInteger(Number(line.quantity))) {
              throw new HttpError(400, 'invalid_conflict_action', '原明细数量无效，请直接修改数量');
            }
            const total = Number(line.quantity) + incomingQty;
            if (!Number.isSafeInteger(total)) throw new HttpError(400, 'invalid_conflict_action', '数量超出可计算范围');
            line.quantity = String(total);
          }
          if (!line.unit.trim() && conflict.unit.trim()) line.unit = conflict.unit.trim();
        }
        const remaining = (customer.pendingConflicts ?? [])
          .filter(entry => entry.id !== conflictId)
          .map(entry => line && action !== 'keep' && entry.lineId === line.id
            ? { ...entry, existingQuantity: line.quantity, existingUnit: line.unit } : entry);
        if (remaining.length) customer.pendingConflicts = remaining;
        else delete customer.pendingConflicts;
        const saved = workspaceDraft({ id: draftId, revision: current.revision + 1, customers, currentTripId: current.currentTripId });
        await client.query('UPDATE dispatch.workspaces SET draft_revision = $2, draft_customers = $3 WHERE account_id = $1',
          [accountId, saved.revision, JSON.stringify(saved.customers)]);
        return saved;
      });
  }
}
