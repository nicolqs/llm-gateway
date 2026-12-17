/** Fields that must never reach a log line, at the top level or one level down. */
export const REDACTED = new Set(["authorization", "apiKey", "messages", "content", "prompt"]);

export type Report = (event: string, fields: Record<string, unknown>) => void;

const LEVELS = { debug: 20, info: 30, warn: 40, error: 50 } as const;
type Level = keyof typeof LEVELS;

function redact(value: unknown, depth = 0): unknown {
  if (value instanceof Error) return { message: value.message, stack: value.stack };
  if (depth > 1 || typeof value !== "object" || value === null || Array.isArray(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, REDACTED.has(k) ? "[redacted]" : redact(v, depth + 1)]));
}

/** One JSON line per event. Workers Logs indexes the fields. */
export function createLogger(min: Level = "info", write: (line: string) => void = console.log) {
  const at = (level: Level) => (fields: object, msg: string) => {
    if (LEVELS[level] >= LEVELS[min]) write(JSON.stringify({ level, time: Date.now(), msg, ...(redact(fields) as object) }));
  };
  return { debug: at("debug"), info: at("info"), warn: at("warn"), error: at("error") };
}

export const logger = createLogger();
