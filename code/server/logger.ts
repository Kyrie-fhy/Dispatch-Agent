import { randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { performance } from 'node:perf_hooks';

export type LogLevel = 'info' | 'warn' | 'error';

export type HttpLogRecord = {
  ts: string;
  level: LogLevel;
  reqId: string;
  method: string;
  route: string;
  status: number;
  durationMs: number;
  errorCode?: string;
  errorName?: string;
  pgCode?: string;
  topFrame?: string;
};

export type HttpLoggerOptions = {
  env?: NodeJS.ProcessEnv;
  slowThresholdMs?: number;
  silent?: boolean;
  sink?: (line: string, record: HttpLogRecord) => void;
  now?: () => number;
  clock?: () => string;
  idGenerator?: () => string;
  cwd?: string;
};

export type RequestLogHandle = {
  reqId: string;
  setErrorCode(code: string): void;
  recordUnhandledError(error: unknown, flushNow?: boolean): void;
};

export type HttpLogger = {
  attach(request: IncomingMessage, response: ServerResponse): RequestLogHandle;
};

const uuidSegmentPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const safeSegmentPattern = /^[A-Za-z0-9._-]{1,64}$/;
const mobileLikePattern = /(?:^|\D)1[3-9]\d{9}(?:\D|$)/;
const tripStaticSegments = new Set(['preview', 'confirm', 'next-draft']);
const adminAccountIdResources = new Set(['customers', 'mistakes', 'scopes', 'turns', 'materials']);

export function isHttpLogSilent(env: NodeJS.ProcessEnv = process.env): boolean {
  const silent = env.DISPATCH_LOG_SILENT?.trim().toLowerCase();
  if (silent === '1' || silent === 'true' || silent === 'yes') return true;
  const flag = env.DISPATCH_HTTP_LOG?.trim().toLowerCase();
  if (flag === '0' || flag === 'false' || flag === 'off' || flag === 'silent') return true;
  if (flag === '1' || flag === 'true' || flag === 'on') return false;
  return Boolean(env.NODE_TEST_CONTEXT);
}

export function configuredSlowThresholdMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.DISPATCH_LOG_SLOW_MS?.trim();
  if (!raw) return 1500;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.round(parsed) : 1500;
}

export function normalizeRoute(rawUrl?: string): string {
  const base = (rawUrl ?? '/').split(/[?#]/, 1)[0] || '/';
  const normalizedPath = base.startsWith('/') ? base : `/${base}`;
  const segments = normalizedPath.split('/').filter(Boolean);
  if (segments.length === 0) return '/';

  if (segments[0] === 'v1') {
    if (segments[1] === 'drafts' && segments.length >= 3) {
      segments[2] = ':id';
      if (segments[3] === 'conflicts' && segments.length >= 5) segments[4] = ':id';
    } else if (segments[1] === 'trips' && segments.length >= 3 && !tripStaticSegments.has(segments[2])) {
      segments[2] = ':id';
      if (segments[3] === 'sheets' && segments.length >= 5) segments[4] = ':sheetId';
    } else if (segments[1] === 'materials' && segments.length >= 3) {
      segments[2] = ':id';
    } else if (segments[1] === 'customers' && segments.length >= 3) {
      segments[2] = ':id';
      if (segments[3] === 'prices' && segments.length >= 5) segments[4] = ':id';
    } else if (segments[1] === 'agent' && segments[2] === 'turns' && segments.length >= 4) {
      segments[3] = ':id';
    }
  } else if (segments[0] === 'admin' && segments[1] === 'api') {
    if (segments[2] === 'accounts' && segments.length >= 4) {
      segments[3] = ':id';
      if (segments[4] === 'catalog' && segments[5] === 'variants' && segments.length >= 7) {
        segments[6] = ':id';
      } else if (adminAccountIdResources.has(segments[4]) && segments.length >= 6) {
        segments[5] = ':id';
      }
    } else if (segments[2] === 'activation-codes' && segments.length >= 4) {
      segments[3] = ':id';
    }
  }

  const sanitized = segments.map(segment => {
    if (segment === ':id' || segment === ':sheetId') return segment;
    if (uuidSegmentPattern.test(segment)) return ':id';
    if (!safeSegmentPattern.test(segment) || mobileLikePattern.test(segment)) return ':redacted';
    return segment;
  });

  const route = `/${sanitized.join('/')}`;
  return route.length > 160 ? `${route.slice(0, 157)}...` : route;
}

export function extractErrorName(error: unknown): string {
  if (error instanceof Error && error.name) return error.name.slice(0, 64);
  return 'UnknownError';
}

export function extractPgCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code) ? code : undefined;
}

export function extractTopFrame(error: unknown, cwd = process.cwd()): string | undefined {
  if (!(error instanceof Error) || typeof error.stack !== 'string') return undefined;
  const rawFrame = error.stack.split('\n').find(line => /^\s+at\s+/.test(line));
  if (!rawFrame) return undefined;

  let frame = rawFrame.trim().replace(/\s+/g, ' ').replace(/\\/g, '/');
  const normalizedCwd = cwd.replace(/\\/g, '/').replace(/\/+$/, '');
  if (normalizedCwd) {
    frame = frame.split(`${normalizedCwd}/`).join('');
    frame = frame.split(normalizedCwd).join('.');
  }
  frame = frame.replace(/file:\/\/\//g, '/');
  frame = frame.replace(/(?:\/[A-Za-z0-9._\s-]+)+\/(code\/|node_modules\/|tests\/|scripts\/)/g, '$1');
  frame = frame.replace(/(\(|at\s+)(?:[A-Za-z]:)?\/(?:[^/\s():]+\/)+([^/\s():]+:\d+:\d+)/g, '$1$2');
  frame = frame.replace(/\?[^\s):]+/g, '');
  frame = frame.replace(/(^|\D)1[3-9]\d{9}(?=\D|$)/g, '$1[redacted-phone]');
  return frame.length > 160 ? `${frame.slice(0, 157)}...` : frame;
}

function defaultSink(line: string, record: HttpLogRecord): void {
  if (record.level === 'error') {
    process.stderr.write(`${line}\n`);
  } else {
    process.stdout.write(`${line}\n`);
  }
}

export function createHttpLogger(options: HttpLoggerOptions = {}): HttpLogger {
  const env = options.env ?? process.env;
  const silent = options.silent ?? isHttpLogSilent(env);
  const slowThresholdMs = options.slowThresholdMs ?? configuredSlowThresholdMs(env);
  const sink = options.sink ?? defaultSink;
  const now = options.now ?? (() => performance.now());
  const clock = options.clock ?? (() => new Date().toISOString());
  const idGenerator = options.idGenerator ?? (() => randomBytes(4).toString('hex'));
  const cwd = options.cwd ?? process.cwd();

  return {
    attach(request: IncomingMessage, response: ServerResponse): RequestLogHandle {
      const reqId = idGenerator();
      const startedAt = now();
      const method = (request.method ?? 'UNKNOWN').toUpperCase().slice(0, 16);
      const route = normalizeRoute(request.url);
      let errorCode: string | undefined;
      let hasUnhandledError = false;
      let unhandledError: unknown;
      let emitted = false;

      const emit = (statusOverride?: number) => {
        if (emitted || silent) return;
        emitted = true;
        const durationMs = Math.max(0, Math.round(now() - startedAt));
        const status = statusOverride ?? response.statusCode ?? 0;
        const level: LogLevel = hasUnhandledError || status >= 500
          ? 'error'
          : durationMs > slowThresholdMs
            ? 'warn'
            : 'info';
        const record: HttpLogRecord = {
          ts: clock(),
          level,
          reqId,
          method,
          route,
          status,
          durationMs,
        };
        if (errorCode) record.errorCode = errorCode;
        if (hasUnhandledError) {
          record.errorName = extractErrorName(unhandledError);
          const pgCode = extractPgCode(unhandledError);
          if (pgCode) record.pgCode = pgCode;
          const topFrame = extractTopFrame(unhandledError, cwd);
          if (topFrame) record.topFrame = topFrame;
        }
        sink(JSON.stringify(record), record);
      };

      response.once('finish', () => emit());

      return {
        reqId,
        setErrorCode(code: string) {
          errorCode = code;
        },
        recordUnhandledError(error: unknown, flushNow = false) {
          hasUnhandledError = true;
          unhandledError = error;
          errorCode = 'server_error';
          if (flushNow) emit(500);
        },
      };
    },
  };
}
