import { expect, test } from "vitest";
import { createLogger } from "../../src/obs/logger.ts";

test("secrets and prompt text are redacted from log lines; ids and usage are kept", () => {
  const lines: string[] = [];
  const log = createLogger("info", (line) => lines.push(line));
  log.debug({}, "below the level");
  log.info(
    {
      authorization: "Bearer sk-secret",
      req: { apiKey: "sk-upstream", messages: [{ role: "user", content: "my ssn" }], authorization: "Bearer x" },
      prompt: "hidden",
      requestId: "req_1",
      usage: { outputTokens: 3 },
    },
    "request",
  );
  const line = JSON.parse(lines[0]!);
  expect(line).toMatchObject({ authorization: "[redacted]", prompt: "[redacted]", requestId: "req_1", usage: { outputTokens: 3 } });
  expect(line.req).toEqual({ apiKey: "[redacted]", messages: "[redacted]", authorization: "[redacted]" });
  expect(lines[0]).not.toContain("sk-secret");
});
