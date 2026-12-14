import type { AgentEvent, AgentStatus, AgentTurn, DeliveryProgress } from './agent';
import type { DeliveryEdits, DeliveryLine, deliverySummary } from './delivery-execution';
import type { Material } from './materials';
import type { CustomerAlias, CustomerMention, DraftPriceSuggestion } from './memory';
import type { ItemInput } from './orders';
import type { Account, customerDebts, deliveredBalance, Party, Receipt, Sheet } from './settlement';
import type { DeliveryStatus, PickingLine, Trip, TripDraft, TripHistoryPage, TripPreview } from './trips';

export interface ReferencePrice {
  price: string;
  unit?: string;
}

export interface WechatSessionResponse {
  token: string;
  remarkName?: string;
}

export interface WorkspaceResponse {
  draft: TripDraft;
  draftConfirmed: boolean;
  parties: Party[];
  currentTrip: { id: string; version: number; totalCents: number } | null;
}

export interface FormalTripResponse {
  trip: Trip;
  picking: PickingLine[];
  deliveryEdits?: DeliveryEdits;
  sheets?: (Account & { deliveryCompleted?: boolean })[];
}

export interface DraftResponse {
  draft: TripDraft;
}

export interface TripPreviewResponse {
  preview: TripPreview;
}

export interface ServerSheet extends Sheet {
  customer: string;
  reviewed: boolean;
  version: number;
  statusRevision: number;
  amounts: ReturnType<typeof deliveredBalance>;
  orderCents: number;
  lines: (DeliveryLine & { status: DeliveryStatus })[];
  execution: ReturnType<typeof deliverySummary>;
  deliveryCompleted: boolean;
}

export interface ServerLedger {
  debts: ReturnType<typeof customerDebts>;
  receipts: Receipt[];
  remainingCents: number;
  otherRemainingCents: number;
}

export interface SheetDetailResponse {
  sheet: ServerSheet;
}

export interface SheetLedgerResponse {
  ledger: ServerLedger;
}

export interface CustomerRef {
  id: string;
  name: string;
}

export interface CustomerSummary {
  id: string;
  name: string;
  aliasCount: number;
  regularPriceCount: number;
  lastDeliveredAt: string | null;
}

export interface CustomersListResponse {
  customers: CustomerSummary[];
}

export interface CreateCustomerResponse {
  customer: CustomerRef;
  aliases: CustomerAlias[];
}

export interface CustomerAliasItem {
  alias: string;
  normalizedAlias: string;
}

export interface CustomerRegularPriceItem {
  id: string;
  catalogVariantId: string | null;
  product: string;
  brand: string;
  specification: string;
  unit: string;
  priceCents: number;
  updatedAt: string;
  catalogPriceCents: number | null;
  catalogStatus: 'active' | 'discontinued' | null;
}

export interface CustomerHistoryPriceItem {
  productName: string;
  brand: string;
  spec: string;
  unit: string;
  unitPriceCents: number;
  issuedAt: string;
  catalogVariantId: string | null;
}

export interface CustomerDetailResponse {
  customer: CustomerRef;
  aliases: CustomerAliasItem[];
  regularPrices: CustomerRegularPriceItem[];
  recentHistory: CustomerHistoryPriceItem[];
}

export interface AliasListItem {
  alias: string;
  normalizedAlias: string;
  customerId: string;
  canonicalName: string;
}

export interface AliasListResponse {
  aliases: AliasListItem[];
}

export interface CatalogSummaryResponse {
  productCount: number;
  variantCount: number;
  activeVariantCount: number;
  discontinuedVariantCount: number;
  missingUnitVariantCount: number;
}

export interface CatalogCandidateItem {
  productId: string;
  variantId: string;
  product: string;
  brand: string;
  specification: string;
  unit: string | null;
  priceCents: number;
  status: 'active' | 'discontinued';
}

export interface CatalogSearchResponse {
  variants: CatalogCandidateItem[];
}

export interface CatalogManageItem {
  productId: string;
  variantId: string;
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
  brandAliases: string[];
}

export interface CatalogItemsResponse {
  catalogRevision: number;
  summary: CatalogSummaryResponse;
  categories: string[];
  total: number;
  hasMore: boolean;
  items: CatalogManageItem[];
}

export interface CatalogFieldChange {
  field: string;
  label: string;
  before: string;
  after: string;
}

export type CatalogSaveWarningCode =
  | 'price_jump'
  | 'customer_prices_affected'
  | 'ambiguous_duplicate'
  | 'broad_alias'
  | 'shared_product_fields';

export interface CatalogSaveWarning {
  code: CatalogSaveWarningCode;
  level: 'warn';
  message: string;
  affectedCount?: number;
  changePercent?: number;
}

export interface CatalogDraftItem {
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
  brandAliases: string[];
}

export interface CatalogItemPreviewResponse {
  mode: 'create' | 'update';
  catalogRevision: number;
  previewToken: string;
  expiresAt: string;
  before: CatalogManageItem | null;
  after: CatalogDraftItem;
  changes: CatalogFieldChange[];
  warnings: CatalogSaveWarning[];
}

export interface CatalogItemSaveResponse {
  catalogRevision: number;
  item: CatalogManageItem;
  summary: CatalogSummaryResponse;
}

export interface CatalogPriceItem {
  draftCustomerId: string;
  lineId: string;
  variantId: string;
  priceCents: number;
  unit: string | null;
  status: 'active' | 'discontinued';
}

export interface CatalogChoiceItem {
  draftCustomerId: string;
  lineId: string;
  status: 'ambiguous';
  priceHint: string | null;
  candidates: CatalogCandidateItem[];
}

export interface CatalogPriceUpdateItem {
  draftCustomerId: string;
  lineId: string;
  product: string;
  beforePrice: string | null;
  beforeSource: ItemInput['priceSource'];
  price: string | null;
  priceSource: ItemInput['priceSource'];
  text: string;
}

export interface CatalogChoiceResponse {
  revision: number;
  item: ItemInput;
  priceUpdates: CatalogPriceUpdateItem[];
}

export interface CustomerChoiceResponse {
  revision: number;
  remembered: boolean | null;
  rememberIssue?: 'name_conflict';
  priceUpdates?: CatalogPriceUpdateItem[];
}

export interface AgentConversationResponse {
  draftId?: string;
  revision?: number;
  draft: TripDraft;
  draftConfirmed: boolean;
  confirmedPreviewId?: string | null;
  turns: AgentTurn[];
  delivery?: DeliveryProgress | null;
}

export interface AgentTurnStartResponse {
  turnId: string;
}

export interface AgentPollResponse {
  status: AgentStatus;
  events: AgentEvent[];
}

export interface TripTurnsResponse {
  tripId: string;
  turns: AgentTurn[];
}

export interface AgentMemoryResponse {
  draftId: string;
  revision: number;
  confirmed: boolean;
  customers: CustomerRef[];
  aliases?: CustomerAlias[];
  mentions: { draftCustomerId: string; resolution: CustomerMention }[];
  prices: DraftPriceSuggestion[];
  catalogSummary?: CatalogSummaryResponse;
  catalogChoices?: CatalogChoiceItem[];
  catalogPrices?: CatalogPriceItem[];
}

export interface MaterialResponse {
  material: Material;
}

export interface MaterialsListResponse {
  materials: Material[];
}

export interface VoiceCorrectionItem {
  from: string;
  to: string;
}

export interface VoiceTranscriptionResponse {
  draftId: string;
  revision: number;
  text: string;
  rawText?: string;
  corrections?: VoiceCorrectionItem[];
}

export type { TripHistoryPage };
