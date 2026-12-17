import type { Usage } from "../providers/types.ts";
import type { RoutingDecision } from "../routing/router.ts";
import type { AttemptRecord } from "./execute.ts";

export interface RequestRecord {
  requestId: string;
  accountId: string;
  apiKeyId: string;
  model: string;
  stream: boolean;
  endpointId?: string;
  provider?: string;
  status: "success" | "partial" | "failed" | "client_disconnect";
  errorCode?: string;
  finishReason?: string;
  usage?: Usage;
  chargeMicro?: number;
  providerCostMicro?: number;
  attempts: AttemptRecord[];
  routing?: RoutingDecision;
  startedAt: number;
  durationMs: number;
  /** Time from request start to first token written to the client. */
  ttftMs?: number;
  /** Part of ttftMs not spent waiting on a provider: admission, routing, retry backoff, and the write path. */
  gatewayOverheadMs?: number;
}

export type RequestSink = (record: RequestRecord) => void;
