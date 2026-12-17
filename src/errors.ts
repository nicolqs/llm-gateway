export interface ErrorBody {
  error: { message: string; type: string; code: string; param?: string; metadata?: unknown };
}

export class GatewayError extends Error {
  status: number;
  type: string;
  code: string;
  param?: string;
  retryAfterSec?: number;
  metadata?: unknown;
  headers?: Record<string, string>;

  constructor(
    status: number,
    code: string,
    message: string,
    extra: { type?: string; param?: string; retryAfterSec?: number; metadata?: unknown; headers?: Record<string, string> } = {},
  ) {
    super(message);
    this.status = status;
    this.headers = extra.headers;
    this.code = code;
    this.type = extra.type ?? defaultType(status);
    this.param = extra.param;
    this.retryAfterSec = extra.retryAfterSec;
    this.metadata = extra.metadata;
  }

  body(): ErrorBody {
    return {
      error: {
        message: this.message,
        type: this.type,
        code: this.code,
        ...(this.param ? { param: this.param } : {}),
        ...(this.metadata !== undefined ? { metadata: this.metadata } : {}),
      },
    };
  }
}

function defaultType(status: number): string {
  if (status === 401) return "authentication_error";
  if (status === 403) return "permission_error";
  if (status === 404) return "not_found_error";
  if (status === 429) return "rate_limit_error";
  if (status >= 500) return "api_error";
  return "invalid_request_error";
}

export class UpstreamError extends Error {
  status: number;
  code: string;
  retryable: boolean;
  retryAfterMs?: number;
  endpointId: string;

  constructor(
    endpointId: string,
    status: number,
    code: string,
    message: string,
    extra: { retryable?: boolean; retryAfterMs?: number } = {},
  ) {
    super(message);
    this.endpointId = endpointId;
    this.status = status;
    this.code = code;
    this.retryable = extra.retryable ?? (status === 0 || status === 408 || status === 429 || status >= 500);
    this.retryAfterMs = extra.retryAfterMs;
  }
}
