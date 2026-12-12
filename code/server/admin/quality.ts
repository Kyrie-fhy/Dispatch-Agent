import type { Pool, PoolClient } from 'pg';
import { normalizeMemoryText } from '../../miniprogram/core/memory';
import { isObject } from '../../miniprogram/core/orders';
import { readAccount, readWorkspace } from '../account-workspace';
import { setAccount, transaction } from '../database';
import { HttpError } from '../http-error';
import { readDirectory } from '../memory';
import { TripStore } from '../trips';
import { type Input, inputText, invalidInput, requireId } from './http';
import { readEvalCaseSnapshot, requireAccount, scopeDocument, turnTimeline } from './store';

export const mistakeCategories = ['货品认错', '漏行多行', '价格没配上', '客户认错', '语音听错', '其他'] as const;

function reviewWindow(withManualEdited = false) {
  const manualCol = withManualEdited ? `,
    (EXISTS (SELECT 1 FROM dispatch.agent_events m
      WHERE m.account_id = $1 AND m.draft_id = t.draft_id AND m.kind = 'manual_diff' AND m.payload->>'lastTurnId' = t.id::text)
    OR EXISTS (SELECT 1 FROM dispatch.agent_events c
      WHERE c.account_id = $1 AND c.draft_id = t.draft_id AND c.kind = 'card' AND c.payload->>'action' = 'catalog-choice'
        AND c.created_at >= t.created_at AND (next_turn.created_at IS NULL OR c.created_at < next_turn.created_at)
    )) AS manual_edited` : '';
  const nextJoin = withManualEdited ? `
  LEFT JOIN LATERAL (
    SELECT nt.created_at FROM dispatch.agent_turns nt
    WHERE nt.account_id = t.account_id AND nt.draft_id = t.draft_id AND (nt.created_at, nt.id) > (t.created_at, t.id)
    ORDER BY nt.created_at ASC, nt.id ASC LIMIT 1
  ) next_turn ON true` : '';
  return `
WITH turns AS (
  SELECT * FROM dispatch.agent_turns
  WHERE account_id = $1 AND ($2::int IS NULL OR created_at >= now() - $2::int * interval '1 day')
), events AS (
  SELECT e.turn_id, e.seq, e.kind, e.payload FROM dispatch.agent_events e JOIN turns t ON t.id = e.turn_id
  WHERE e.account_id = $1
), priced_lines AS (
  SELECT DISTINCT ON (e.turn_id, line->>'draftCustomerId', line->>'lineId') e.turn_id, line
  FROM events e
  CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(e.payload#>'{result,catalog}') = 'array'
    THEN e.payload#>'{result,catalog}' ELSE '[]'::jsonb END) line
  WHERE e.kind = 'tool' AND line ? 'price' AND line ? 'lineId'
  ORDER BY e.turn_id, line->>'draftCustomerId', line->>'lineId', e.seq DESC
), flags AS (
  SELECT t.*,
    EXISTS (SELECT 1 FROM events e WHERE e.turn_id = t.id AND e.kind = 'questions') AS question,
    (EXISTS (SELECT 1 FROM priced_lines p WHERE p.turn_id = t.id AND p.line->'price' = 'null'::jsonb)
      OR EXISTS (SELECT 1 FROM events e WHERE e.turn_id = t.id AND (
        (e.kind = 'tool' AND coalesce(e.payload#>>'{result,pendingPrices}', '') ~ '^[1-9][0-9]*$')
        OR (e.kind = 'step' AND coalesce(e.payload->>'result', '') ~ '(^|[^0-9])[1-9][0-9]* 处待补价')
        OR (e.kind = 'delivery_proposal' AND jsonb_typeof(e.payload->'pendingPriceNames') = 'array'
          AND e.payload->'pendingPriceNames' <> '[]'::jsonb)
        OR (e.kind IN ('change', 'questions') AND e.payload::text ~ '待补价|待填价|未配价|缺价|缺少单价')
      ))) AS unpriced${manualCol}
  FROM turns t${nextJoin}
)
`;
}

const attention = "(status IN ('failed', 'interrupted') OR undone OR unpriced)";

export type TopRuleHit = { ruleId: string; decision: 'block' | 'confirm' | 'modify'; layer: string; count: number; turnCount: number };

async function readTopRules(client: PoolClient, accountId: string, days: number | null): Promise<TopRuleHit[]> {
  const { rows } = await client.query<TopRuleHit>(`
    WITH window_turns AS (
      SELECT id FROM dispatch.agent_turns
      WHERE account_id = $1 AND ($2::int IS NULL OR created_at >= now() - $2::int * interval '1 day')
    ), rule_hits AS (
      SELECT e.turn_id, d->>'ruleId' AS rule_id, d->>'decision' AS decision, coalesce(d->>'layer', '') AS layer
      FROM dispatch.agent_events e JOIN window_turns t ON t.id = e.turn_id
      CROSS JOIN LATERAL jsonb_array_elements(
        CASE WHEN jsonb_typeof(e.payload#>'{result,decisions}') = 'array' THEN e.payload#>'{result,decisions}' ELSE '[]'::jsonb END
      ) d
      WHERE e.account_id = $1 AND e.kind = 'tool' AND coalesce(d->>'ruleId', '') <> '' AND d->>'decision' IN ('block', 'confirm', 'modify')
    )
    SELECT rule_id AS "ruleId", decision, layer, count(*)::int AS count, count(DISTINCT turn_id)::int AS "turnCount"
    FROM rule_hits GROUP BY rule_id, decision, layer ORDER BY count DESC, rule_id ASC, decision ASC, layer ASC LIMIT 8
  `, [accountId, days]);
  return rows;
}

export function qualityTurns(pool: Pool, accountId: string, params: URLSearchParams) {
  const filter = params.get('filter') ?? 'attention';
  const filters = new Map([
    ['attention', attention], ['failed', "status IN ('failed', 'interrupted')"], ['unpriced', 'unpriced'],
    ['question', 'question'], ['undone', 'undone'], ['manual_edited', 'manual_edited'], ['all', 'true'],
  ]);
  const predicate = filters.get(filter);
  if (!predicate) invalidInput('质检筛选项无效');
  const days = params.get('days') ?? '7';
  if (days !== 'all' && (!/^\d{1,3}$/.test(days) || Number(days) < 1 || Number(days) > 365)) invalidInput('天数须在 1 到 365 天之间，或为 all');
  const windowDays = days === 'all' ? null : Number(days);
  return readAccount(pool, accountId, async client => {
    await requireAccount(client, accountId);
    const { rows } = await client.query<{
      id: string; scopeId: string; status: string; startRevision: number; endRevision: number; undone: boolean;
      createdAt: Date; unpriced: boolean; question: boolean; manualEdited: boolean; attention: boolean;
      mistakeStatus: 'open' | 'resolved' | null;
    }>(`${reviewWindow(true)}
      SELECT id, draft_id AS "scopeId", status, start_revision AS "startRevision", end_revision AS "endRevision",
        undone, created_at AS "createdAt", unpriced, question, manual_edited AS "manualEdited", ${attention} AS attention,
        (SELECT m.status FROM dispatch.mistake_cases m WHERE m.account_id = $1 AND m.turn_id = flags.id) AS "mistakeStatus"
      FROM flags WHERE ${predicate} ORDER BY created_at DESC, id DESC LIMIT 100
    `, [accountId, windowDays]);
    const timeline = await turnTimeline(client, accountId, rows);
    const turnIds = rows.map(row => row.id);
    const diffsByTurn = new Map<string, Record<string, unknown>[]>();
    if (turnIds.length) {
      const { rows: diffRows } = await client.query<{ turnId: string; createdAt: Date; payload: unknown }>(`
        SELECT "turnId", "createdAt", payload
        FROM (
          SELECT payload->>'lastTurnId' AS "turnId", created_at AS "createdAt", seq, payload,
            row_number() OVER (PARTITION BY payload->>'lastTurnId' ORDER BY created_at DESC, seq DESC) AS rn
          FROM dispatch.agent_events
          WHERE account_id = $1 AND kind = 'manual_diff'
            AND payload->>'lastTurnId' = ANY($2::text[])
        ) ranked
        WHERE rn <= 5
        ORDER BY "createdAt" ASC, seq ASC
      `, [accountId, turnIds]);
      for (const row of diffRows) {
        const list = diffsByTurn.get(row.turnId) ?? [];
        const payload = isObject(row.payload) ? row.payload : {};
        list.push({ ...payload, createdAt: row.createdAt.toISOString() });
        diffsByTurn.set(row.turnId, list);
      }
    }
    const topRules = await readTopRules(client, accountId, windowDays);
    return {
      turns: timeline.map(turn => ({ ...turn, manualDiffs: diffsByTurn.get(turn.id) ?? [] })),
      summary: { topRules },
    };
  });
}

export type CostRates = { inputYuanPerMillion: number; outputYuanPerMillion: number; description: string };

export function configuredCostRates(env: NodeJS.ProcessEnv): CostRates {
  const readRate = (value: string | undefined, fallback: number) => {
    const result = Number(value);
    return value?.trim() && Number.isFinite(result) && result >= 0 ? result : fallback;
  };
  return {
    inputYuanPerMillion: readRate(env.DISPATCH_AI_INPUT_YUAN_PER_MILLION, 2),
    outputYuanPerMillion: readRate(env.DISPATCH_AI_OUTPUT_YUAN_PER_MILLION, 8),
    description: '按已记录模型事件的输入和输出 Token 估算。默认采用 DeepSeek Flash 高峰非缓存输入与输出价；可用 DISPATCH_AI_INPUT_YUAN_PER_MILLION 和 DISPATCH_AI_OUTPUT_YUAN_PER_MILLION 覆盖。估算不含缓存折扣和未记录用量。',
  };
}

export function dashboard(pool: Pool, accountId: string, rates: CostRates) {
  return readAccount(pool, accountId, async client => {
    const { rows: [account] } = await client.query<{ lastActiveAt: Date | null }>(
      'SELECT last_active_at AS "lastActiveAt" FROM dispatch.accounts WHERE id = $1', [accountId]);
    if (!account) throw new HttpError(404, 'account_not_found', '未找到配送员账号');
    const workspace = await readWorkspace(client, accountId);
    const doc = await scopeDocument(client, new TripStore(pool), accountId, workspace.id) as {
      type: string; customers: { customer: string; deliveryCompleted: boolean; lines: { blank?: boolean }[] }[];
      pendingPrices: number; dueCents: number;
    };
    if (!Number.isSafeInteger(doc.dueCents)) throw new HttpError(409, 'amount_out_of_range', '本趟金额超出可计算范围');
    const stores = doc.type === 'trip' ? doc.customers : doc.customers.filter(customer =>
      customer.customer.trim() || customer.lines.some(line => !line.blank));
    const deliveredCount = stores.filter(store => store.deliveryCompleted).length;
    const stage = doc.type === 'draft' ? 'draft' : deliveredCount === stores.length ? 'all_delivered' : 'delivering';
    const { rows: [totals] } = await client.query<{
      attentionTurnCount7d: number; missingUnitCount: number; openMistakeCount: number; turnCount: number;
      avgElapsedMs: number | null; inputTokens: number; outputTokens: number; matched: number; attempts: number;
    }>(`${reviewWindow(false)}
      SELECT (SELECT count(*)::int FROM flags WHERE ${attention}) AS "attentionTurnCount7d",
        (SELECT count(*)::int FROM dispatch.catalog_variants v JOIN dispatch.catalog_products p
          ON p.account_id = v.account_id AND p.id = v.product_id
          WHERE v.account_id = $1 AND v.unit IS NULL AND NOT v.archived AND NOT p.archived) AS "missingUnitCount",
        (SELECT count(*)::int FROM dispatch.mistake_cases WHERE account_id = $1 AND status = 'open') AS "openMistakeCount",
        (SELECT count(*)::int FROM turns) AS "turnCount",
        (SELECT avg((payload->>'elapsedMs')::float8) FROM events
          WHERE kind = 'end' AND jsonb_typeof(payload->'elapsedMs') = 'number') AS "avgElapsedMs",
        (SELECT coalesce(sum((payload->>'inputTokens')::float8), 0) FROM events
          WHERE kind = 'model' AND jsonb_typeof(payload->'inputTokens') = 'number') AS "inputTokens",
        (SELECT coalesce(sum((payload->>'outputTokens')::float8), 0) FROM events
          WHERE kind = 'model' AND jsonb_typeof(payload->'outputTokens') = 'number') AS "outputTokens",
        (SELECT count(*)::int FROM priced_lines WHERE line->>'priceSource' IN ('catalog', 'customer_history', 'customer_price')) AS matched,
        (SELECT count(*)::int FROM priced_lines
          WHERE line->>'priceSource' IS NULL OR line->>'priceSource' IN ('catalog', 'customer_history', 'customer_price')) AS attempts
    `, [accountId, 7]);
    const { attentionTurnCount7d, missingUnitCount, openMistakeCount, turnCount, avgElapsedMs,
      inputTokens, outputTokens, matched, attempts } = totals;
    const { rows: [diffStats] } = await client.query<{
      firstPassDenominator: number; firstPassCorrected: number; saveCount: number; editedLineCount: number;
      correctedLineCount: number; deletedLineCount: number; addedLineCount: number; topEditedFields: { field: string; count: number }[];
    }>(`
      WITH window_turns AS (
        SELECT id, draft_id, status, undone FROM dispatch.agent_turns
        WHERE account_id = $1 AND created_at >= now() - $2::int * interval '1 day'
      ), ai_adds AS (
        SELECT t.draft_id, (e.payload#>>'{result,added}')::int AS added
        FROM dispatch.agent_events e JOIN window_turns t ON t.id = e.turn_id
        WHERE e.account_id = $1 AND t.status = 'completed' AND NOT t.undone AND e.kind = 'tool'
          AND e.payload->>'name' IN ('import_image', 'edit_draft') AND e.payload#>>'{result,outcome}' = 'applied'
          AND coalesce(e.payload#>>'{result,added}', '') ~ '^[1-9][0-9]*$'
      ), diffs AS (
        SELECT e.draft_id, e.payload FROM dispatch.agent_events e
        WHERE e.account_id = $1 AND e.kind = 'manual_diff' AND e.created_at >= now() - $2::int * interval '1 day'
      ), diff_changes AS (
        SELECT d.draft_id, change->>'kind' AS kind, coalesce(change->>'lineId', '') AS line_id, change->'fields' AS fields,
          (change->>'kind' = 'deleted' OR (change->>'kind' = 'edited' AND EXISTS (
            SELECT 1 FROM jsonb_array_elements(
              CASE WHEN jsonb_typeof(change->'fields') = 'array' THEN change->'fields' ELSE '[]'::jsonb END
            ) f WHERE f->>'field' IN ('product', 'brand', 'specification', 'unit', 'quantity')
          ))) AS is_correction
        FROM diffs d CROSS JOIN LATERAL jsonb_array_elements(
          CASE WHEN jsonb_typeof(d.payload->'changes') = 'array' THEN d.payload->'changes' ELSE '[]'::jsonb END
        ) change WHERE coalesce(change->>'lineId', '') <> ''
      ), field_counts AS (
        SELECT f->>'field' AS field, count(*)::int AS count FROM diff_changes dc
        CROSS JOIN LATERAL jsonb_array_elements(
          CASE WHEN dc.kind = 'edited' AND jsonb_typeof(dc.fields) = 'array' THEN dc.fields ELSE '[]'::jsonb END
        ) f WHERE coalesce(f->>'field', '') <> '' GROUP BY f->>'field' ORDER BY count DESC, field ASC LIMIT 5
      )
      SELECT
        coalesce((SELECT sum(added)::int FROM ai_adds), 0) AS "firstPassDenominator",
        (SELECT count(DISTINCT (dc.draft_id::text || ':' || dc.line_id))::int FROM diff_changes dc
          WHERE dc.is_correction AND dc.draft_id IN (SELECT DISTINCT draft_id FROM ai_adds)) AS "firstPassCorrected",
        (SELECT count(*)::int FROM diffs) AS "saveCount",
        (SELECT count(DISTINCT (draft_id::text || ':' || line_id))::int FROM diff_changes WHERE kind = 'edited') AS "editedLineCount",
        (SELECT count(DISTINCT (draft_id::text || ':' || line_id))::int FROM diff_changes WHERE is_correction) AS "correctedLineCount",
        (SELECT count(DISTINCT (draft_id::text || ':' || line_id))::int FROM diff_changes WHERE kind = 'deleted') AS "deletedLineCount",
        (SELECT count(DISTINCT (draft_id::text || ':' || line_id))::int FROM diff_changes WHERE kind = 'added') AS "addedLineCount",
        coalesce((SELECT jsonb_agg(jsonb_build_object('field', field, 'count', count) ORDER BY count DESC, field ASC)
          FROM field_counts), '[]'::jsonb) AS "topEditedFields"
    `, [accountId, 7]);
    const topRules = await readTopRules(client, accountId, 7);
    const firstPassNumerator = diffStats.firstPassDenominator
      ? Math.max(0, diffStats.firstPassDenominator - diffStats.firstPassCorrected) : 0;
    return {
      pulse: { stage, storeCount: stores.length, deliveredCount, pendingPriceCount: doc.pendingPrices,
        knownAmountCents: doc.dueCents, lastActiveAt: account.lastActiveAt },
      todos: { missingUnitCount, attentionTurnCount7d, openMistakeCount },
      ai7d: { turnCount, avgElapsedMs, inputTokens, outputTokens,
        autoPriceHitRate: { numerator: matched, denominator: attempts, rate: attempts ? matched / attempts : null,
          description: '按每回合每明细最后一次自动配价记录，分子为库内价或熟客价，分母包含这些命中与自动配价后仍留空的明细。' },
        firstPassRate: { numerator: firstPassNumerator, denominator: diffStats.firstPassDenominator,
          rate: diffStats.firstPassDenominator ? firstPassNumerator / diffStats.firstPassDenominator : null,
          description: '近 7 天已完成 AI 录单新增行数作分母，扣减同草稿中被人工修改品名/品牌/规格/单位/数量或删行的去重行数；仅补填缺价不计入识别错误。' },
        manualDiff7d: { saveCount: diffStats.saveCount, editedLineCount: diffStats.editedLineCount,
          correctedLineCount: diffStats.correctedLineCount, deletedLineCount: diffStats.deletedLineCount,
          addedLineCount: diffStats.addedLineCount, topEditedFields: diffStats.topEditedFields },
        topRules,
        estimatedCostYuan: (inputTokens * rates.inputYuanPerMillion + outputTokens * rates.outputYuanPerMillion) / 1_000_000,
        costRates: rates },
    };
  });
}

type Snapshot = Awaited<ReturnType<typeof readEvalCaseSnapshot>>;

function embeddedJson(value: string): unknown {
  if (!/^[\[{]/.test(value.trim())) return undefined;
  try { return JSON.parse(value); } catch { return undefined; }
}

function customerFields(value: unknown, names: Set<string>) {
  if (Array.isArray(value)) {
    for (const item of value) customerFields(item, names);
  } else if (isObject(value)) {
    if (value.field === 'customer') {
      if (typeof value.before === 'string' && value.before.trim()) names.add(value.before.trim());
      if (typeof value.after === 'string' && value.after.trim()) names.add(value.after.trim());
    }
    for (const [key, item] of Object.entries(value)) {
      if (typeof item === 'string' && /^(customer|customerName|canonicalName|spokenCustomer|partyName)$/.test(key) && item.trim()) {
        names.add(item.trim());
      } else if (typeof item === 'object') customerFields(item, names);
      else if (typeof item === 'string' && key === 'arguments') customerFields(embeddedJson(item), names);
    }
  }
}

function namePattern(term: string) {
  const rendered = Array.from(term, char => {
    if (char === ' ') return '\\s+';
    const literal = char.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return /^[!-~]$/.test(char) ? '[' + literal + String.fromCharCode(char.charCodeAt(0) + 0xfee0) + ']' : literal;
  }).join('');
  const alphanumerics = '[a-z0-9ａ-ｚ０-９]';
  const before = /^[a-z0-9]/.test(term) ? '(?<!' + alphanumerics + ')' : '';
  const after = /[a-z0-9]$/.test(term) ? '(?!' + alphanumerics + ')' : '';
  return before + rendered + after;
}

export async function caseRedactor(client: PoolClient, accountId: string, snapshot: Snapshot, extraSource?: unknown) {
  const { customers, aliases } = await readDirectory(client, accountId);
  const names = new Set(customers.map(customer => customer.name.trim()).filter(Boolean));
  customerFields(snapshot, names);
  if (extraSource !== undefined) customerFields(extraSource, names);
  const canonical = new Map([...names].map((name, index) => [name, `门店甲${index + 1}`]));
  const replacements = new Map(canonical);
  const aliasesByParty = new Map(customers.map(customer => [customer.id, canonical.get(customer.name.trim())]));
  const nameAliases = [...aliases.map(alias => ({ name: alias.alias, id: aliasesByParty.get(alias.customerId) })),
    ...snapshot.observed.customerLinks.map(link => ({
      name: typeof link.spoken === 'string' ? link.spoken : '',
      id: typeof link.canonicalName === 'string' ? canonical.get(link.canonicalName.trim()) : undefined,
    }))];
  const exportedAliases = snapshot.environment.aliases;
  const exportedParties = snapshot.environment.parties;
  if (Array.isArray(exportedAliases) && Array.isArray(exportedParties)) {
    const exportedNames = new Map(exportedParties.map(party => [party.key, canonical.get(party.name)]));
    for (const alias of exportedAliases) nameAliases.push({ name: alias.alias, id: exportedNames.get(alias.partyKey) });
  }
  for (const { name, id } of nameAliases) {
    if (name.trim() && !replacements.has(name.trim())) {
      replacements.set(name.trim(), `${id ?? '门店'}简称${replacements.size + 1}`);
    }
  }
  const normalizedNames = new Map<string, string>();
  for (const [name, replacement] of replacements) {
    const normalized = normalizeMemoryText(name);
    if (normalized && !normalizedNames.has(normalized)) normalizedNames.set(normalized, replacement);
  }
  const terms = [...normalizedNames.keys()].sort((a, b) => b.length - a.length);
  const pattern = terms.length ? new RegExp(terms.map(namePattern).join('|'), 'giu') : null;
  const phones = new Map<string, string>();
  const redact = (text: string) => {
    const withoutNames = pattern ? text.replace(pattern, value => normalizedNames.get(normalizeMemoryText(value)) ?? value) : text;
    return withoutNames.replace(/(?<![0-9０-９])(?:[+＋]?[8８][6６][\s-]?)?[1１][3-9３-９][0-9０-９](?:[\s-]?[0-9０-９]){8}(?![0-9０-９])/gu, value => {
      const digits = normalizeMemoryText(value).replace(/\D/g, '').slice(-11);
      if (!phones.has(digits)) phones.set(digits, `联系电话${phones.size + 1}`);
      return phones.get(digits)!;
    }).replace(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi, '[邮箱已隐藏]');
  };
  const schemaValues = /^(id|key|partyKey|linkedPartyKey|partyId|lineId|sheetId|variantId|productId|materialId|draftCustomerId|lastTurnId|status|mode|source|medium|role|promptVersion|priceSource|catalogStatus|issuedAt|exportedAt|catalogVariantKey|catalogProductKey)$/;
  const safeDecisionField = (key: string | undefined, value: string) =>
    (key === 'ruleId' && /^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/.test(value))
    || (key === 'decision' && /^(modify|confirm|block)$/.test(value))
    || (key === 'layer' && /^(edit|customer_link|catalog|delivery|voice)$/.test(value))
    || ((key === 'field' || key === 'editedFields') && /^(customer|product|brand|specification|unit|quantity|price)$/.test(value))
    || (key === 'kind' && /^(edited|deleted|added)$/.test(value))
    || ((key === 'beforePriceSource' || key === 'afterPriceSource') && /^(spoken|customer_price|customer_history|catalog|manual)$/.test(value));
  function sanitize(value: unknown, key?: string): unknown {
    if (Array.isArray(value)) return value.map(item => sanitize(item, key));
    if (isObject(value)) return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, sanitize(item, name)]));
    if (typeof value === 'number' && /^(phone|telephone|mobile)$/i.test(key ?? '')) return redact(String(value));
    if (typeof value !== 'string' || schemaValues.test(key ?? '') || safeDecisionField(key, value)) return value;
    const embedded = key === 'arguments' ? embeddedJson(value) : undefined;
    return embedded === undefined ? redact(value) : JSON.stringify(sanitize(embedded));
  }
  return (value: unknown) => sanitize(value);
}

const mistakeColumns = `turn_id AS "turnId", category, expected_outcome AS "expectedOutcome", note, status,
  created_at AS "createdAt", updated_at AS "updatedAt", case_json AS "caseJson",
  left(case_json#>>'{task,text}', 160) AS "userTextPreview",
  coalesce(case_json#>'{task,hasImages}' = 'true'::jsonb, false) AS "hasImages"`;

type Mistake = { turnId: string; category: string; expectedOutcome: string; note: string; status: 'open' | 'resolved';
  createdAt: Date; updatedAt: Date; caseJson: Snapshot; userTextPreview: string; hasImages: boolean };

function categoryOf(value: unknown) {
  if (typeof value !== 'string' || !mistakeCategories.some(category => category === value)) invalidInput('请选择有效的错题分类');
  return value;
}

async function findMistake(client: PoolClient, accountId: string, turnId: string) {
  return (await client.query<Mistake>(`
    SELECT ${mistakeColumns} FROM dispatch.mistake_cases WHERE account_id = $1 AND turn_id = $2
  `, [accountId, turnId])).rows[0];
}

async function mistakeWrite<T>(pool: Pool, accountId: string, turnId: string, work: (client: PoolClient) => Promise<T>) {
  return transaction(pool, async client => {
    await setAccount(client, accountId);
    await requireAccount(client, accountId);
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`dispatch.mistake:${accountId}:${turnId}`]);
    return work(client);
  });
}

export function listMistakes(pool: Pool, accountId: string, params: URLSearchParams) {
  const status = params.get('status') ?? 'open';
  if (status !== 'all' && status !== 'open' && status !== 'resolved') invalidInput('错题状态筛选项无效');
  return readAccount(pool, accountId, async client => {
    await requireAccount(client, accountId);
    const { rows } = await client.query<Mistake>(`
      SELECT ${mistakeColumns} FROM dispatch.mistake_cases
      WHERE account_id = $1 AND ($2 = 'all' OR status = $2) ORDER BY created_at DESC, turn_id DESC
    `, [accountId, status]);
    return { mistakes: rows };
  });
}

export function createMistake(pool: Pool, accountId: string, body: Input) {
  const turnId = requireId(body.turnId, '回合编号');
  return mistakeWrite(pool, accountId, turnId, async client => {
    const previous = await findMistake(client, accountId, turnId);
    if (previous) return previous;
    const category = categoryOf(body.category);
    const expectedOutcome = inputText(body.expectedOutcome, '预期结果', 4000, true);
    const note = inputText(body.note ?? '', '备注', 4000);
    if (body.includeCatalog !== undefined && typeof body.includeCatalog !== 'boolean') invalidInput('includeCatalog 须为布尔值');
    // The draft, formal snapshots, customer aliases and catalog use this same lock during updates.
    await readWorkspace(client, accountId, true);
    const { rows: [turn] } = await client.query<{ status: string }>(
      'SELECT status FROM dispatch.agent_turns WHERE account_id = $1 AND id = $2', [accountId, turnId]);
    if (!turn) throw new HttpError(404, 'turn_not_found', '未找到这条消息');
    if (turn.status === 'running') throw new HttpError(409, 'turn_running', '这一轮仍在处理中，请结束后再记录错题');
    const snapshot = await readEvalCaseSnapshot(client, accountId, turnId, body.includeCatalog === true);
    const { rows: [endEvent] } = await client.query<{ payload: unknown }>(
      `SELECT payload FROM dispatch.agent_events
       WHERE account_id = $1 AND turn_id = $2 AND kind = 'end' ORDER BY seq DESC LIMIT 1`,
      [accountId, turnId]);
    const sanitize = await caseRedactor(client, accountId, snapshot, endEvent?.payload);
    const { rows: [record] } = await client.query<Mistake>(`
      INSERT INTO dispatch.mistake_cases (account_id, turn_id, category, expected_outcome, note, case_json)
      VALUES ($1, $2, $3, $4, $5, $6) RETURNING ${mistakeColumns}
    `, [accountId, turnId, category, expectedOutcome, note, JSON.stringify(sanitize(snapshot))]);
    return record;
  });
}

export function patchMistake(pool: Pool, accountId: string, turnId: string, body: Input) {
  const fields = Object.keys(body);
  if (!fields.length || fields.some(key => !['category', 'expectedOutcome', 'note', 'status'].includes(key))) {
    invalidInput('仅可更新错题分类、预期结果、备注和处理状态');
  }
  const category = body.category === undefined ? null : categoryOf(body.category);
  const expectedOutcome = body.expectedOutcome === undefined ? null : inputText(body.expectedOutcome, '预期结果', 4000, true);
  const note = body.note === undefined ? null : inputText(body.note, '备注', 4000);
  const status = body.status === undefined ? null : body.status;
  if (body.status !== undefined && status !== 'open' && status !== 'resolved') invalidInput('错题状态须为 open 或 resolved');
  return mistakeWrite(pool, accountId, turnId, async client => {
    const { rows: [record] } = await client.query<Mistake>(`
      UPDATE dispatch.mistake_cases SET category = coalesce($3, category), expected_outcome = coalesce($4, expected_outcome),
        note = coalesce($5, note), status = coalesce($6, status), updated_at = clock_timestamp()
      WHERE account_id = $1 AND turn_id = $2 RETURNING ${mistakeColumns}
    `, [accountId, turnId, category, expectedOutcome, note, status]);
    if (!record) throw new HttpError(404, 'mistake_not_found', '未找到这条错题');
    return record;
  });
}

export function exportMistake(pool: Pool, accountId: string, turnId: string) {
  return readAccount(pool, accountId, async client => {
    await requireAccount(client, accountId);
    const mistake = await findMistake(client, accountId, turnId);
    if (!mistake) throw new HttpError(404, 'mistake_not_found', '未找到这条错题');
    // Export uses the frozen fixture. Free-form annotations stay in the admin record.
    const { caseJson, category, status, createdAt, updatedAt } = mistake;
    return { ...caseJson, meta: { mistake: { category, status, createdAt, updatedAt } } };
  });
}
