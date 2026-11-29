/** Shared response helpers so every API route ships the same safety headers. */

export const SECURITY_HEADERS: Record<string, string> = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
};

export const JSON_HEADERS: Record<string, string> = {
  'Content-Type': 'application/json; charset=utf-8',
  ...SECURITY_HEADERS,
  'Cache-Control': 'no-store',
};

/**
 * Stable, machine-readable error identifiers.
 *
 * The human-readable `error` string is for people and may be reworded; clients
 * should branch on `code`.
 */
export type ApiErrorCode =
  | 'invalid_request'
  | 'body_too_large'
  | 'rate_limited'
  | 'no_valid_urls'
  | 'too_many_urls'
  | 'url_not_allowed'
  | 'capture_failed'
  | 'not_found'
  | 'service_unavailable'
  | 'internal_error';

export function jsonResponse(
  body: unknown,
  init: { status?: number; headers?: Record<string, string> } = {},
): Response {
  return new Response(JSON.stringify(body), {
    status: init.status ?? 200,
    headers: { ...JSON_HEADERS, ...init.headers },
  });
}

export interface ApiErrorBody {
  success: false;
  code: ApiErrorCode;
  error: string;
  data: Record<string, unknown>;
}

export interface ErrorResponseOptions {
  status: number;
  code: ApiErrorCode;
  /** Human-readable message. */
  error: string;
  data?: Record<string, unknown>;
  headers?: Record<string, string>;
}

export function errorResponse(options: ErrorResponseOptions): Response {
  const { status, code, error, data = {}, headers = {} } = options;
  return jsonResponse({ success: false, code, error, data } satisfies ApiErrorBody, {
    status,
    headers,
  });
}
