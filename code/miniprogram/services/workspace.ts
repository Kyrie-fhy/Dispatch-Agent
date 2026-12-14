import type {
  AgentConversationResponse, AgentMemoryResponse, AgentPollResponse, AliasListResponse,
  CatalogItemPreviewResponse, CatalogItemSaveResponse, CatalogItemsResponse,
  CatalogSearchResponse, CatalogSummaryResponse, CreateCustomerResponse, CustomerDetailResponse,
  CustomersListResponse, FormalTripResponse, MaterialResponse, MaterialsListResponse,
  TripHistoryPage, TripTurnsResponse, VoiceTranscriptionResponse, WechatSessionResponse, WorkspaceResponse,
} from '../core/api-types';
import { isObject } from '../core/orders';
import { apiOrigin } from './workspace-config';

export type Workspace = WorkspaceResponse;
export type FormalTrip = FormalTripResponse;
export type { TripPreview } from '../core/trips';

export class WorkspaceError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}

export function workspaceRequest(method: 'POST', path: '/session/wechat', token?: string, data?: object,
  headers?: Record<string, string>, timeout?: number): Promise<WechatSessionResponse>;
export function workspaceRequest(method: 'GET', path: '/workspace', token?: string, data?: object,
  headers?: Record<string, string>, timeout?: number): Promise<WorkspaceResponse>;
export function workspaceRequest(method: 'GET', path: '/agent/conversation', token?: string, data?: object,
  headers?: Record<string, string>, timeout?: number): Promise<AgentConversationResponse>;
export function workspaceRequest(method: 'GET', path: `/agent/memory?draftId=${string}`, token?: string, data?: object,
  headers?: Record<string, string>, timeout?: number): Promise<AgentMemoryResponse>;
export function workspaceRequest(method: 'GET', path: `/agent/turns/${string}/events?after=${string}`, token?: string, data?: object,
  headers?: Record<string, string>, timeout?: number): Promise<AgentPollResponse>;
export function workspaceRequest(method: 'GET', path: '/customers', token?: string, data?: object,
  headers?: Record<string, string>, timeout?: number): Promise<CustomersListResponse>;
export function workspaceRequest(method: 'POST', path: '/customers', token?: string, data?: object,
  headers?: Record<string, string>, timeout?: number): Promise<CreateCustomerResponse>;
export function workspaceRequest(method: 'GET', path: `/customers/${string}`, token?: string, data?: object,
  headers?: Record<string, string>, timeout?: number): Promise<CustomerDetailResponse>;
export function workspaceRequest(method: 'GET', path: '/customer-aliases', token?: string, data?: object,
  headers?: Record<string, string>, timeout?: number): Promise<AliasListResponse>;
export function workspaceRequest(method: 'GET', path: '/catalog/summary', token?: string, data?: object,
  headers?: Record<string, string>, timeout?: number): Promise<CatalogSummaryResponse>;
export function workspaceRequest(method: 'GET', path: `/catalog/search?${string}`, token?: string, data?: object,
  headers?: Record<string, string>, timeout?: number): Promise<CatalogSearchResponse>;
export function workspaceRequest(method: 'GET', path: '/catalog/items' | `/catalog/items?${string}`, token?: string, data?: object,
  headers?: Record<string, string>, timeout?: number): Promise<CatalogItemsResponse>;
export function workspaceRequest(method: 'POST', path: '/catalog/items/preview', token?: string, data?: object,
  headers?: Record<string, string>, timeout?: number): Promise<CatalogItemPreviewResponse>;
export function workspaceRequest(method: 'POST', path: '/catalog/items/confirm', token?: string, data?: object,
  headers?: Record<string, string>, timeout?: number): Promise<CatalogItemSaveResponse>;
export function workspaceRequest(method: 'GET', path: `/trips?${string}`, token?: string, data?: object,
  headers?: Record<string, string>, timeout?: number): Promise<TripHistoryPage>;
export function workspaceRequest(method: 'GET', path: `/trips/${string}/turns`, token?: string, data?: object,
  headers?: Record<string, string>, timeout?: number): Promise<TripTurnsResponse>;
export function workspaceRequest(method: 'GET', path: `/trips/${string}`, token?: string, data?: object,
  headers?: Record<string, string>, timeout?: number): Promise<FormalTripResponse>;
export function workspaceRequest(method: 'GET', path: '/materials', token?: string, data?: object,
  headers?: Record<string, string>, timeout?: number): Promise<MaterialsListResponse>;
export function workspaceRequest(method: 'POST', path: '/materials', token?: string, data?: object,
  headers?: Record<string, string>, timeout?: number): Promise<MaterialResponse>;
export function workspaceRequest(method: 'GET', path: `/materials/${string}`, token?: string, data?: object,
  headers?: Record<string, string>, timeout?: number): Promise<MaterialResponse>;
export function workspaceRequest(method: 'PUT', path: `/materials/${string}/chunks`, token?: string, data?: object,
  headers?: Record<string, string>, timeout?: number): Promise<MaterialResponse>;
export function workspaceRequest(method: 'POST', path: '/agent/transcription' | `/drafts/${string}/transcription`,
  token?: string, data?: object, headers?: Record<string, string>, timeout?: number): Promise<VoiceTranscriptionResponse>;
export function workspaceRequest<T = unknown>(method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, token?: string, data?: object,
  headers?: Record<string, string>, timeout?: number): Promise<T>;
export function workspaceRequest<T>(method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, token = '', data?: object,
  headers?: Record<string, string>, timeout = 10_000): Promise<T> {
  return new Promise((resolve, reject) => {
    wx.request({
      url: `${apiOrigin}/v1${path}`, method, data, timeout,
      header: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
      success({ statusCode, data: result }) {
        if (statusCode >= 200 && statusCode < 300) { resolve(result as T); return; }
        const payload = isObject(result) ? result : {};
        reject(new WorkspaceError(statusCode, typeof payload.error === 'string' ? payload.error : '',
          typeof payload.message === 'string' ? payload.message : '服务暂时无法处理，请重试'));
      },
      fail() { reject(new Error('无法连接工作区服务，请检查网络后重试')); },
    });
  });
}

export function wechatCode(): Promise<string> {
  return new Promise((resolve, reject) => {
    const fail = () => reject(new Error('暂时无法取得微信登录凭证，请重试'));
    wx.login({ timeout: 10_000, success: result => result.code ? resolve(result.code) : fail(), fail });
  });
}

export async function revokeSession(token: string): Promise<void> {
  try { await workspaceRequest('DELETE', '/session', token); }
  catch (error) {
    if (!(error instanceof WorkspaceError && error.status === 401)) throw error;
  }
}
