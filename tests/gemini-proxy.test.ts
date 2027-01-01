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

test("rate limiter sweeps expired keys and bounds how many keys it tracks", () => {
  let now = 0;
  const limiter = createRateLimiter(1, 1_000, () => now, 3);
  for (const key of ["a", "b", "c"]) assert.equal(limiter(key).allowed, true);
  assert.equal(limiter.size, 3);
  assert.equal(limiter("d").allowed, true);
  assert.equal(limiter.size, 3, "the least recently active key is forgotten");
  assert.equal(limiter("c").allowed, false, "live keys are still limited");
  assert.equal(limiter("a").allowed, true, "the forgotten key starts a fresh window");
  now += 1_001;
  assert.equal(limiter("e").allowed, true);
  assert.equal(limiter.size, 1, "expired keys are swept");
});

test("rate limiter reports how long until the oldest request leaves the window", () => {
  let now = 0;
  const limiter = createRateLimiter(2, 60_000, () => now);
  limiter("k");
  now += 20_000;
  limiter("k");
  now += 10_000;
  assert.deepEqual(limiter("k"), { allowed: false, retryAfter: 30 });
  now += 30_000;
  assert.equal(limiter("k").allowed, true);
});

test("keys the rate limit on the platform client IP, not on a client-supplied x-forwarded-for hop", async () => {
  const keys: string[] = [];
  const options = {
    env: { GEMINI_API_KEY: "FAKE_TEST_KEY_123" },
    rateLimit: (key: string) => {
      keys.push(key);
      return { allowed: true, retryAfter: 0 };
    },
  };
  const post = (headers: Record<string, string>, socket?: { remoteAddress?: string }) =>
    invoke({ method: "POST", headers, socket, body: validBody }, options);

  await post({ "x-forwarded-for": "6.6.6.6, 203.0.113.7" });
  await post({ "x-vercel-forwarded-for": "198.51.100.4", "x-real-ip": "198.51.100.5", "x-forwarded-for": "6.6.6.6" });
  await post({ "x-real-ip": "198.51.100.5", "x-forwarded-for": "6.6.6.6" });
  await post({ "x-forwarded-for": "not-an-ip, also-not-an-ip" }, { remoteAddress: "192.0.2.1" });
  await post({ "x-vercel-forwarded-for": "x".repeat(8_000) });
  assert.deepEqual(keys, ["203.0.113.7", "198.51.100.4", "198.51.100.5", "192.0.2.1", "unknown"]);
});

test("rate-limits IPv6 clients per /64 and unwraps IPv4-mapped addresses", async () => {
  const keys: string[] = [];
  const options = {
    env: { GEMINI_API_KEY: "FAKE_TEST_KEY_123" },
    rateLimit: (key: string) => {
      keys.push(key);
      return { allowed: true, retryAfter: 0 };
    },
  };
  for (const ip of [
    "2001:db8:abcd:12::1",
    "2001:0DB8:abcd:0012:ffff:ffff:ffff:ffff",
    "2001:db8:abcd:13::1",
    "2001:db8::",
    "::1",
    "fe80::1%en0",
    "::ffff:203.0.113.9",
  ]) {
    await invoke({ method: "POST", headers: { "x-vercel-forwarded-for": ip }, body: validBody }, options);
  }
  assert.deepEqual(keys, [
    "2001:db8:abcd:12",
    "2001:db8:abcd:12",
    "2001:db8:abcd:13",
    "2001:db8:0:0",
    "0:0:0:0",
    "fe80:0:0:0",
    "203.0.113.9",
  ]);
});

test("rate-limits before parsing so invalid requests are not free", async () => {
  const options = {
    env: { GEMINI_API_KEY: "FAKE_TEST_KEY_123" },
    rateLimit: createRateLimiter(1, 60_000, () => 0),
  };
  const headers = { "x-vercel-forwarded-for": "203.0.113.1" };
  assert.equal((await invoke({ method: "POST", headers, body: {} }, options)).statusCode, 400);
  const second = await invoke({ method: "POST", headers, body: validBody }, options);
  assert.equal(second.statusCode, 429);
  assert.equal(second.headers["retry-after"], "60");
});