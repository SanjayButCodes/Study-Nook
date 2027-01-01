import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createGeminiHandler,
  createRateLimiter,
  isOriginAllowed,
  sanitizeConfig,
  validateContents,
  type ProxyRequest,
  type ProxyResponse,
} from "../api/gemini.ts";

function makeResponse() {
  const headers: Record<string, string> = {};
  let statusCode = 200;
  let body: unknown;
  let ended = false;
  const response: ProxyResponse = {
    status(code) {
      statusCode = code;
      return response;
    },
    setHeader(name, value) {
      headers[name.toLowerCase()] = value;
    },
    json(value) {
      body = value;
    },
    end() {
      ended = true;
    },
  };
  return { response, headers, get statusCode() { return statusCode; }, get body() { return body; }, get ended() { return ended; } };
}

async function invoke(
  input: Partial<ProxyRequest>,
  options: Parameters<typeof createGeminiHandler>[1] = { env: { GEMINI_API_KEY: "FAKE_TEST_KEY_123" } },
  generate: Parameters<typeof createGeminiHandler>[0] = async () => ({}),
) {
  const result = makeResponse();
  const handler = createGeminiHandler(generate, options);
  await handler({ headers: {}, ...input } as ProxyRequest, result.response);
  return result;
}

const validBody = { model: "gemini-2.5-flash", contents: [{ role: "user", parts: [{ text: "hello" }] }] };

test("rejects non-POST methods", async () => {
  const result = await invoke({ method: "GET" });
  assert.equal(result.statusCode, 405);
});

test("allows fixed and configured origins, denies unlisted Vercel previews", async () => {
  assert.equal(isOriginAllowed("https://study-nook-eight.vercel.app", {}), true);
  assert.equal(isOriginAllowed("https://study-nook-git-feature.vercel.app", {}), false);
  assert.equal(isOriginAllowed("https://custom.example", { ALLOWED_ORIGINS: "https://custom.example" }), true);
  const result = await invoke({ method: "POST", headers: { origin: "https://evil.example" }, body: validBody });
  assert.equal(result.statusCode, 403);
  assert.equal(result.headers["access-control-allow-origin"], undefined);
});

test("answers allowed CORS preflight and varies by origin", async () => {
  const result = await invoke({ method: "OPTIONS", headers: { origin: "http://localhost:3456" } });
  assert.equal(result.statusCode, 204);
  assert.equal(result.ended, true);
  assert.equal(result.headers["access-control-allow-origin"], "http://localhost:3456");
  assert.equal(result.headers.vary, "Origin");
});

test("rejects oversized request bodies", async () => {
  const result = await invoke({ method: "POST", headers: { "content-length": String(5 * 1024 * 1024) }, body: validBody });
  assert.equal(result.statusCode, 413);
});

test("rejects models outside the allowlist", async () => {
  const result = await invoke({ method: "POST", body: { ...validBody, model: "gemini-1.5-pro" } });
  assert.equal(result.statusCode, 400);
  assert.equal((result.body as any).error.status, "INVALID_MODEL");
});

test("sanitizes config and only forwards function declarations as tools", () => {
  const config = sanitizeConfig({
    systemInstruction: "tutor",
    tools: [
      { googleSearch: {} },
      { functionDeclarations: [{ name: "doThing", parameters: { type: "OBJECT", extra: true }, extra: true }], extra: true },
    ],
    toolConfig: { functionCallingConfig: { mode: "AUTO", extra: true }, extra: true },
    responseModalities: ["AUDIO", "IMAGE"],
    extra: "drop me",
  });
  assert.deepEqual(config, {
    systemInstruction: "tutor",
    tools: [{ functionDeclarations: [{ name: "doThing", parameters: { type: "OBJECT" } }] }],
    toolConfig: { functionCallingConfig: { mode: "AUTO" } },
    responseModalities: ["AUDIO"],
  });
});

test("validates text and image/audio contents", () => {
  assert.deepEqual(validateContents(validBody.contents), validBody.contents);
  assert.ok(validateContents([{ parts: [{ inlineData: { mimeType: "image/png", data: "aGVsbG8=" } }] } ]));
  assert.ok(validateContents([{ parts: [{ inlineData: { mimeType: "audio/wav", data: "aGVsbG8=" } }] } ]));
  assert.equal(validateContents([{ role: "tool", parts: [{ text: "bad" }] }]), null);
  assert.equal(validateContents([{ parts: [{ inlineData: { mimeType: "text/plain", data: "aGVsbG8=" } }] }]), null);
  assert.equal(validateContents(Array.from({ length: 61 }, () => ({ parts: [{ text: "x" }] }))), null);
});

test("applies an in-memory per-key rate limit", async () => {
  let now = 1_000;
  const limiter = createRateLimiter(1, 60_000, () => now);
  assert.equal(limiter("127.0.0.1").allowed, true);
  assert.equal(limiter("127.0.0.1").allowed, false);
  now += 60_001;
  assert.equal(limiter("127.0.0.1").allowed, true);

  const result = await invoke({ method: "POST", body: validBody }, {
    env: { GEMINI_API_KEY: "FAKE_TEST_KEY_123" },
    rateLimit: () => ({ allowed: false, retryAfter: 17 }),
  });
  assert.equal(result.statusCode, 429);
  assert.equal(result.headers["retry-after"], "17");
});

test("returns the fixed missing-key response", async () => {
  const result = await invoke({ method: "POST", body: validBody }, { env: {} });
  assert.equal(result.statusCode, 500);
  assert.deepEqual(result.body, { error: { code: 500, status: "NOT_CONFIGURED", message: "AI is not configured on the server." } });
});

test("forwards upstream 429 and never exposes or logs the API key", async () => {
  const logged: number[] = [];
  const result = await invoke({ method: "POST", body: validBody }, {
    env: { GEMINI_API_KEY: "FAKE_TEST_KEY_123" },
    logStatus: (status) => logged.push(status),
  }, async () => {
    throw Object.assign(new Error(JSON.stringify({ error: { code: 429, message: "upstream rejected FAKE_TEST_KEY_123", status: "RESOURCE_EXHAUSTED" } })), { status: 429 });
  });
  assert.equal(result.statusCode, 429);
  assert.equal((result.body as any).error.status, "RESOURCE_EXHAUSTED");
  assert.equal((result.body as any).error.message, "upstream rejected [redacted]");
  assert.equal((result.body as any).error.message.includes("FAKE_TEST_KEY_123"), false);
  assert.deepEqual(logged, [429]);
  assert.equal(JSON.stringify({ body: result.body, logged }).includes("FAKE_TEST_KEY_123"), false);
});

test("maps generated text, function calls, and audio", async () => {
  let received: unknown;
  const result = await invoke({
    method: "POST",
    body: {
      model: "gemini-2.5-flash-tts",
      contents: [{ parts: [{ text: "say hello" }] }],
      config: { responseModalities: ["AUDIO"] },
    },
  }, { env: { GEMINI_API_KEY: "FAKE_TEST_KEY_123" } }, async (input) => {
    received = input;
    return {
      text: "hello",
      functionCalls: [{ name: "updateTodoList", args: { action: "add" } }],
      candidates: [{ content: { parts: [{ inlineData: { data: "YXVkaW8=" } }] } }],
    };
  });
  assert.equal(result.statusCode, 200);
  assert.deepEqual(result.body, {
    text: "hello",
    functionCalls: [{ name: "updateTodoList", args: { action: "add" } }],
    audioBase64: "YXVkaW8=",
  });
  assert.equal((received as any).apiKey, "FAKE_TEST_KEY_123");
});