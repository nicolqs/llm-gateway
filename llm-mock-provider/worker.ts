import { createMockProvider } from "./app.ts";

// 100 tokens a second, 60 tokens unless max_tokens says otherwise.
const { app } = createMockProvider(1, { tokensPerSec: 100, outputTokens: 60 });

export default { fetch: (request: Request) => app.fetch(request) };
