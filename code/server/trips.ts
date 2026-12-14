import { randomUUID } from 'node:crypto';
import { Pool, PoolClient } from 'pg';
import type { FormalTripResponse, WorkspaceResponse } from '../miniprogram/core/api-types';
import { DeliveryEdits, deliveryLines, deliverySummary } from '../miniprogram/core/delivery-execution';
import { normalizeMemoryText } from '../miniprogram/core/memory';
import { Account, Party } from '../miniprogram/core/settlement';
import {
  emptyTrip, latest, PickingLine, pickingList, previewTrip, resolveCustomerChoices, statusesFor,
  Trip, TripDraft, TripHistoryPage, TripPreview, TripVersion,
} from '../miniprogram/core/trips';
import { readAccount, readParties, readWorkspace, workspaceDraft, writeAccount } from './account-workspace';
import { HttpError } from './http-error';
import { readConfirmInput, readNextInput, readPreviewInput } from './request-input';

type OrderSummary = Pick<TripVersion, 'customers' | 'totalCents'>;

interface FormalTrip extends FormalTripResponse {
  trip: Trip;
  sheets: (Account & { deliveryCompleted: boolean })[];
  picking: PickingLine[];
  deliveryEdits: DeliveryEdits;
}

type TripRow = {
  sourcePreviewId: string;
  deliveryEdits: DeliveryEdits;
  statuses: Trip['statuses'];
  statusRevision: number;
};

type VersionRow = Omit<TripVersion, 'totalCents' | 'savedAt' | 'amendmentId'> & { totalCents: string; savedAt: Date; amendmentId: string | null };

function draftChanged(): HttpError {
  return new HttpError(409, 'draft_changed', '本趟订单有变动，请重新预览');
}

function missingTrip(): HttpError {
  return new HttpError(404, 'trip_not_found', '未找到正式送货单');
}

function checkDuplicateUnboundCustomers(
  customers: readonly { customer: string }[],
  choices: readonly (Party | null)[],
): void {
  const unboundNames = new Set<string>();
  for (let index = 0; index < customers.length; index++) {
    if (choices[index] !== null) continue;
    const name = customers[index].customer.trim();
    const key = normalizeMemoryText(name);
    if (!key) continue;
    if (unboundNames.has(key)) {
      throw new HttpError(400, 'invalid_draft', `本趟有两张同名未关联客户（${name}），请先合并到同一门店或区分店名后再预览`);
    }
    unboundNames.add(key);
  }
}

export class TripStore {
  constructor(private readonly pool: Pool) {}

  async workspace(accountId: string): Promise<WorkspaceResponse> {
    return readAccount(this.pool, accountId, async client => {
      const workspace = await readWorkspace(client, accountId);
      const parties = await readParties(client, accountId);
      const { rows: [current] } = await client.query<Pick<VersionRow, 'version' | 'totalCents'>>(`
        SELECT version, total_cents AS "totalCents"
        FROM dispatch.trip_versions WHERE account_id = $1 AND trip_id = $2
        ORDER BY version DESC LIMIT 1
      `, [accountId, workspace.currentTripId]);
      return {
        draft: workspaceDraft(workspace),
        draftConfirmed: workspace.id === workspace.currentTripId,
        parties,
        currentTrip: current && workspace.currentTripId
          ? { id: workspace.currentTripId, version: current.version, totalCents: Number(current.totalCents) } : null,
      };
    });
  }

  async trip(accountId: string, tripId: string): Promise<FormalTrip> {
    return readAccount(this.pool, accountId, client => this.readTrip(client, accountId, tripId));
  }

  async history(accountId: string, before: string | null, limit: number): Promise<TripHistoryPage> {
    return readAccount(this.pool, accountId, async client => {
      const workspace = await readWorkspace(client, accountId);
      const { rows } = await client.query<{
        id: string; issuedAt: Date; customers: TripVersion['customers']; deliveryEdits: DeliveryEdits; delivered: number;
      }>(`
        SELECT t.id, first.saved_at AS "issuedAt", head.customers, t.delivery_edits AS "deliveryEdits",
          (SELECT count(*)::int FROM dispatch.sheets s
           WHERE s.account_id = t.account_id AND s.trip_id = t.id AND s.delivery_completed) AS delivered
        FROM dispatch.trips t
        JOIN dispatch.trip_versions first ON first.account_id = t.account_id AND first.trip_id = t.id AND first.version = 1
        CROSS JOIN LATERAL (
          SELECT customers FROM dispatch.trip_versions
          WHERE account_id = t.account_id AND trip_id = t.id ORDER BY version DESC LIMIT 1
        ) head
        WHERE t.account_id = $1 AND ($2::uuid IS NULL OR (first.saved_at, t.id) < (
          SELECT saved_at, trip_id FROM dispatch.trip_versions
          WHERE account_id = $1 AND trip_id = $2 AND version = 1
        ))
        ORDER BY first.saved_at DESC, t.id DESC LIMIT $3`, [accountId, before, limit + 1]);
      const trips = rows.slice(0, limit).map(row => {
        const lines = row.customers.flatMap(customer => deliveryLines(customer, row.deliveryEdits));
        return { id: row.id, issuedAt: row.issuedAt.toISOString(), customers: row.customers.length, lines: lines.length,
          ...deliverySummary(lines), delivered: row.delivered, current: row.id === workspace.id && row.id === workspace.currentTripId };
      });
      return { trips, nextBefore: rows.length > limit ? trips[trips.length - 1].id : null };
    });
  }

  async preview(accountId: string, { requestId, draftId, revision }: ReturnType<typeof readPreviewInput>, signal?: AbortSignal): Promise<TripPreview> {
    return writeAccount(this.pool, accountId, requestId, { action: 'preview-trip', draftId, revision }, async (client, workspace) => {
      signal?.throwIfAborted();
      if (workspace.id !== draftId || workspace.revision !== revision) throw draftChanged();
      if (workspace.currentTripId === draftId) {
        throw new HttpError(409, 'draft_confirmed', '本趟已确认，请查看正式单');
      }

      const { rows: [existing] } = await client.query<{ preview: TripPreview }>(`
        SELECT preview FROM dispatch.trip_previews
        WHERE account_id = $1 AND draft_id = $2 AND draft_revision = $3
      `, [accountId, draftId, revision]);
      if (existing) return existing.preview;

      const draft = workspaceDraft(workspace);
      const parties = await readParties(client, accountId);
      let summary: OrderSummary;
      let choices: (Party | null)[];
      try {
        summary = previewTrip(draft, true);
        choices = resolveCustomerChoices(draft, parties);
      } catch (error) {
        const message = error instanceof Error ? error.message : '请检查本趟订单内容';
        throw new HttpError(400, 'invalid_draft', message);
      }
      checkDuplicateUnboundCustomers(summary.customers, choices);
      const preview = { previewId: randomUUID(), draftId, revision, ...summary, choices };
      await client.query(`
        INSERT INTO dispatch.trip_previews (account_id, id, draft_id, draft_revision, preview)
        VALUES ($1, $2, $3, $4, $5)
      `, [accountId, preview.previewId, draftId, revision, JSON.stringify(preview)]);
      signal?.throwIfAborted();
      return preview;
    });
  }

  async confirm(accountId: string, { requestId, previewId }: ReturnType<typeof readConfirmInput>): Promise<FormalTrip> {
    return writeAccount(this.pool, accountId, requestId, { action: 'confirm-trip', previewId }, async (client, workspace) => {
      const { rows: [stored] } = await client.query<{ preview: TripPreview }>(
        'SELECT preview FROM dispatch.trip_previews WHERE account_id = $1 AND id = $2', [accountId, previewId]);
      if (!stored) throw new HttpError(404, 'preview_not_found', '未找到预览，请重新生成');
      const { preview } = stored;
      const { draftId: tripId } = preview;
      const existing = await this.tripRow(client, accountId, tripId);
      if (existing?.sourcePreviewId === previewId) return this.readTrip(client, accountId, tripId, existing);
      if (existing || workspace.id !== tripId || workspace.revision !== preview.revision) throw draftChanged();

      await this.createTrip(client, accountId, preview);
      return this.readTrip(client, accountId, tripId);
    });
  }

  async nextDraft(accountId: string, { requestId, draftId }: ReturnType<typeof readNextInput>): Promise<TripDraft> {
    return writeAccount(this.pool, accountId, requestId, { action: 'next-draft', draftId }, async (client, workspace) => {
      if (workspace.id !== draftId || workspace.currentTripId !== draftId) {
        throw new HttpError(409, 'draft_open', '请先确认本趟订单，再开始下一趟');
      }
      const draft = workspaceDraft({ ...emptyTrip(randomUUID), currentTripId: workspace.currentTripId });
      await client.query(`
        UPDATE dispatch.workspaces SET draft_id = $2, draft_revision = $3, draft_customers = $4
        WHERE account_id = $1
      `, [accountId, draft.id, draft.revision, JSON.stringify(draft.customers)]);
      return draft;
    });
  }

  private async createTrip(client: PoolClient, accountId: string, preview: TripPreview): Promise<void> {
    const { draftId, previewId, customers, totalCents } = preview;
    checkDuplicateUnboundCustomers(customers, preview.choices);
    const statuses = statusesFor(customers, 'pending');
    await client.query(`
      INSERT INTO dispatch.trips (account_id, id, source_preview_id, statuses)
      VALUES ($1, $2, $3, $4)
    `, [accountId, draftId, previewId, JSON.stringify(statuses)]);
    await client.query(`
      INSERT INTO dispatch.trip_versions (account_id, trip_id, version, customers, total_cents)
      VALUES ($1, $2, 1, $3, $4)
    `, [accountId, draftId, JSON.stringify(customers), totalCents]);

    const existingParties = await readParties(client, accountId);
    const partiesByName = new Map<string, Party[]>();
    for (const party of existingParties) {
      const key = normalizeMemoryText(party.name);
      if (!key) continue;
      const list = partiesByName.get(key);
      if (list) list.push(party);
      else partiesByName.set(key, [party]);
    }
    const usedPartyIds = new Set<string>(preview.choices.flatMap(choice => choice ? [choice.id] : []));
    const newParties: Party[] = [];
    const linkedIds = customers.map((customer, index) => {
      const existing = preview.choices[index];
      if (existing) return existing.id;
      const key = normalizeMemoryText(customer.customer);
      const matches = key ? partiesByName.get(key) : undefined;
      if (matches?.length === 1 && !usedPartyIds.has(matches[0].id)) {
        usedPartyIds.add(matches[0].id);
        return matches[0].id;
      }
      const party = { id: randomUUID(), name: customer.customer };
      usedPartyIds.add(party.id);
      newParties.push(party);
      return party.id;
    });
    if (newParties.length) {
      await client.query(`
        INSERT INTO dispatch.parties (account_id, id, name)
        SELECT $1, id, name FROM unnest($2::uuid[], $3::text[]) AS new_party(id, name)
      `, [accountId, newParties.map(party => party.id), newParties.map(party => party.name)]);
    }
    await client.query(`
      INSERT INTO dispatch.sheets (account_id, trip_id, id, party_id)
      SELECT $1, $2, id, party_id FROM unnest($3::text[], $4::uuid[]) AS sheet(id, party_id)
    `, [accountId, draftId, customers.map(customer => customer.id), linkedIds]);
    await client.query('UPDATE dispatch.workspaces SET current_trip_id = $2 WHERE account_id = $1', [accountId, draftId]);
  }

  private async tripRow(client: PoolClient, accountId: string, tripId: string): Promise<TripRow | undefined> {
    const { rows: [row] } = await client.query<TripRow>(`
      SELECT source_preview_id AS "sourcePreviewId", delivery_edits AS "deliveryEdits", statuses, status_revision AS "statusRevision"
      FROM dispatch.trips WHERE account_id = $1 AND id = $2
    `, [accountId, tripId]);
    return row;
  }

  async readTrip(client: PoolClient, accountId: string, tripId: string, known?: TripRow): Promise<FormalTrip> {
    const row = known ?? await this.tripRow(client, accountId, tripId);
    if (!row) throw missingTrip();
    const { rows } = await client.query<VersionRow>(`
      SELECT version, customers, total_cents AS "totalCents", saved_at AS "savedAt", amendment_id AS "amendmentId"
      FROM dispatch.trip_versions WHERE account_id = $1 AND trip_id = $2 ORDER BY version
    `, [accountId, tripId]);
    if (!rows.length) throw new Error('正式单缺少版本快照');
    const versions = rows.map(row => ({
      version: row.version, customers: row.customers, totalCents: Number(row.totalCents), savedAt: row.savedAt.toISOString(),
      ...(row.amendmentId ? { amendmentId: row.amendmentId } : {}),
    }));
    const trip: Trip = { id: tripId, origin: 's2', versions, statuses: row.statuses, statusRevision: row.statusRevision };
    const { rows: sheets } = await client.query<FormalTrip['sheets'][number]>(`
      SELECT trip_id AS "tripId", id AS "sheetId", party_id AS "partyId", reviewed, delivery_completed AS "deliveryCompleted"
      FROM dispatch.sheets WHERE account_id = $1 AND trip_id = $2 ORDER BY id
    `, [accountId, tripId]);
    return { trip, sheets, deliveryEdits: row.deliveryEdits, picking: pickingList(latest(trip).customers) };
  }
}
