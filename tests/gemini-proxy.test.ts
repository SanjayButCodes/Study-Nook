import assert from "node:assert/strict";
import { test } from "node:test";
import {
  config,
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
  // Copy descriptors so tests can pass getters and symbol keys; default to a JSON content type.
  const request = Object.defineProperties({}, Object.getOwnPropertyDescriptors(input)) as ProxyRequest;
  request.headers = { ...input.headers };
  if (!("content-type" in request.headers)) request.headers["content-type"] = "application/json";
  await handler(request, result.response);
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

for (const [name, body] of [
  ["object (Vercel JSON)", validBody],
  ["string (text body)", JSON.stringify(validBody)],
  ["Buffer", Buffer.from(JSON.stringify(validBody))],
  ["Uint8Array", new Uint8Array(Buffer.from(JSON.stringify(validBody)))],
] as Array<[string, unknown]>) {
  test(`accepts a ${name} request body`, async () => {
    let received: any;
    const result = await invoke({ method: "POST", body }, undefined, async (input) => {
      received = input;
      return { text: "ok" };
    });
    assert.equal(result.statusCode, 200);
    assert.equal(received.model, "gemini-2.5-flash");
    assert.deepEqual(received.contents, validBody.contents);
  });
}

test("answers malformed bodies with 400 JSON errors that keep the CORS headers", async () => {
  const origin = "https://study-nook-eight.vercel.app";
  const lazyBody: Partial<ProxyRequest> = { method: "POST", headers: { origin } };
  Object.defineProperty(lazyBody, "body", {
    enumerable: true,
    get() {
      throw new Error("Invalid body");
    },
  });
  const cases: Array<[string, Partial<ProxyRequest>]> = [
    ["malformed string", { method: "POST", headers: { origin }, body: "{oops" }],
    ["empty string", { method: "POST", headers: { origin }, body: "" }],
    ["JSON null string", { method: "POST", headers: { origin }, body: "null" }],
    ["top-level array", { method: "POST", headers: { origin }, body: [validBody] }],
    ["number", { method: "POST", headers: { origin }, body: 42 }],
    ["null", { method: "POST", headers: { origin }, body: null }],
    ["Buffer that is not JSON", { method: "POST", headers: { origin }, body: Buffer.from("not json") }],
    ["unserialisable object", { method: "POST", headers: { origin }, body: { n: 10n } }],
    ["body getter that throws", lazyBody],
  ];
  for (const [label, input] of cases) {
    const result = await invoke(input);
    assert.equal(result.statusCode, 400, label);
    assert.equal((result.body as any).error.status, "INVALID_REQUEST", label);
    assert.equal(result.headers["access-control-allow-origin"], origin, label);
  }
});

test("rejects oversized bodies of every shape with 413", async () => {
  const big = "x".repeat(4 * 1024 * 1024 + 1);
  for (const body of [big, Buffer.from(big), { model: "gemini-2.5-flash", padding: big }]) {
    assert.equal((await invoke({ method: "POST", body })).statusCode, 413);
  }
});

test("requires a JSON content type", async () => {
  for (const contentType of [undefined, "", "text/plain", "application/x-www-form-urlencoded", "application/jsonx", "multipart/form-data; boundary=x"]) {
    const result = await invoke({ method: "POST", headers: { "content-type": contentType }, body: validBody });
    assert.equal(result.statusCode, 415, String(contentType));
    assert.equal((result.body as any).error.status, "UNSUPPORTED_MEDIA_TYPE");
  }
  for (const contentType of ["application/json", "application/json; charset=utf-8", "Application/JSON"]) {
    assert.equal((await invoke({ method: "POST", headers: { "content-type": contentType }, body: validBody })).statusCode, 200, contentType);
  }
});

test("reads the raw stream when the platform did not parse the body", async () => {
  const json = Buffer.from(JSON.stringify({ ...validBody, contents: [{ role: "user", parts: [{ text: "h\u00e9llo \u20ac" }] }] }));
  const cut = json.indexOf(0xe2) + 1; // split inside the euro sign
  let received: any;
  const result = await invoke({
    method: "POST",
    async *[Symbol.asyncIterator]() {
      yield json.subarray(0, cut);
      yield json.subarray(cut, cut + 5);
      yield json.subarray(cut + 5).toString("utf8");
    },
  }, undefined, async (input) => {
    received = input;
    return { text: "ok" };
  });
  assert.equal(result.statusCode, 200);
  assert.equal(received.contents[0].parts[0].text, "h\u00e9llo \u20ac");
});

test("stops reading an oversized stream at the cap instead of buffering all of it", async () => {
  let pulled = 0;
  const chunk = Buffer.alloc(1024 * 1024, 0x20);
  const result = await invoke({
    method: "POST",
    async *[Symbol.asyncIterator]() {
      for (let i = 0; i < 100; i++) {
        pulled++;
        yield chunk;
      }
    },
  });
  assert.equal(result.statusCode, 413);
  assert.ok(pulled <= 5, `pulled ${pulled} chunks`);
});

test("answers broken or missing streams with 400", async () => {
  const broken = await invoke({
    method: "POST",
    async *[Symbol.asyncIterator]() {
      yield "{\"model\":";
      throw new Error("socket reset");
    },
  });
  assert.equal(broken.statusCode, 400);
  const invalid = await invoke({ method: "POST", async *[Symbol.asyncIterator]() { yield "{oops"; } });
  assert.equal(invalid.statusCode, 400);
  assert.equal((await invoke({ method: "POST" })).statusCode, 400);
});

test("normalises ALLOWED_ORIGINS entries but matches request origins exactly", () => {
  const env = {
    ALLOWED_ORIGINS: " https://Preview.Example/ ,https://other.example:443, http://lan.example:80,*,https://*.example, not-a-url,capacitor://custom,http://192.168.1.5:3000,https://evil.example/path",
  };
  for (const origin of ["https://preview.example", "https://other.example", "http://lan.example", "capacitor://custom", "http://192.168.1.5:3000"]) {
    assert.equal(isOriginAllowed(origin, env), true, origin);
  }
  for (const origin of ["https://Preview.Example", "https://preview.example/", "https://evil.example", "https://sub.example", "https://other.example:443", "null", "*"]) {
    assert.equal(isOriginAllowed(origin, env), false, origin);
  }
});

test("matches built-in origins exactly (no prefix, suffix, case or port tricks)", () => {
  assert.equal(isOriginAllowed("https://study-nook-eight.vercel.app", {}), true);
  for (const origin of [
    "https://study-nook-eight.vercel.app/",
    "https://study-nook-eight.vercel.app:443",
    "HTTPS://STUDY-NOOK-EIGHT.VERCEL.APP",
    "https://study-nook-eight.vercel.app.evil.example",
    "https://evil.example/https://study-nook-eight.vercel.app",
    "https://study-nook-eight.vercel.app@evil.example",
    "http://localhost:3001",
    "http://localhost:3000/",
    "http://127.0.0.1:3000",
    "null",
    "__proto__",
  ]) {
    assert.equal(isOriginAllowed(origin, {}), false, origin);
  }
});

test("a missing Origin header is allowed on purpose, for non-browser clients", async () => {
  assert.equal(isOriginAllowed(undefined, {}), true);
  const result = await invoke({ method: "POST", body: validBody });
  assert.equal(result.statusCode, 200);
  assert.equal(result.headers["access-control-allow-origin"], undefined);
  assert.equal((await invoke({ method: "POST", headers: { origin: "null" }, body: validBody })).statusCode, 403);
});

test("preflight advertises only what the client needs and caches for ten minutes", async () => {
  const result = await invoke({
    method: "OPTIONS",
    headers: { origin: "https://localhost", "access-control-request-method": "POST", "access-control-request-headers": "content-type" },
  });
  assert.equal(result.statusCode, 204);
  assert.equal(result.headers["access-control-allow-origin"], "https://localhost");
  assert.equal(result.headers["access-control-allow-methods"], "POST, OPTIONS");
  assert.equal(result.headers["access-control-allow-headers"], "Content-Type");
  assert.equal(result.headers["access-control-max-age"], "600");
  assert.equal(result.headers["access-control-allow-credentials"], undefined);
  assert.equal(result.headers.vary, "Origin");

  const denied = await invoke({ method: "OPTIONS", headers: { origin: "https://evil.example" } });
  assert.equal(denied.statusCode, 403);
  assert.equal(denied.headers["access-control-allow-origin"], undefined);
  assert.equal(denied.headers["access-control-max-age"], undefined);
});

test("every response is uncacheable and nosniff", async () => {
  for (const input of [
    { method: "GET" },
    { method: "OPTIONS", headers: { origin: "http://localhost:3000" } },
    { method: "POST", headers: { origin: "https://evil.example" }, body: validBody },
    { method: "POST", body: {} },
    { method: "POST", body: validBody },
  ]) {
    const result = await invoke(input);
    assert.equal(result.headers["cache-control"], "no-store", input.method);
    assert.equal(result.headers["x-content-type-options"], "nosniff", input.method);
    assert.equal(result.headers.vary, "Origin", input.method);
  }
});

test("trims the API key and treats a blank key as not configured", async () => {
  let received: any;
  const result = await invoke({ method: "POST", body: validBody }, { env: { GEMINI_API_KEY: "  FAKE_TEST_KEY_123\n" } }, async (input) => {
    received = input;
    return { text: "ok" };
  });
  assert.equal(result.statusCode, 200);
  assert.equal(received.apiKey, "FAKE_TEST_KEY_123");
  for (const key of [undefined, "", "   ", "\n"]) {
    const blank = await invoke({ method: "POST", body: validBody }, { env: { GEMINI_API_KEY: key } });
    assert.equal(blank.statusCode, 500);
    assert.equal((blank.body as any).error.status, "NOT_CONFIGURED");
  }
});

test("keeps Google's HTTP status however the SDK reports it", async () => {
  const google = (code: number, status: string, message = "m") => JSON.stringify({ error: { code, message, status } });
  const cases: Array<[string, unknown, number, string]> = [
    ["SDK ApiError", Object.assign(new Error(google(429, "RESOURCE_EXHAUSTED")), { name: "ApiError", status: 429 }), 429, "RESOURCE_EXHAUSTED"],
    ["numeric string status", Object.assign(new Error("slow down"), { status: "429" }), 429, "UPSTREAM_ERROR"],
    ["status name plus code", Object.assign(new Error("x"), { status: "RESOURCE_EXHAUSTED", code: 429 }), 429, "RESOURCE_EXHAUSTED"],
    ["status name only", Object.assign(new Error("x"), { status: "UNAVAILABLE" }), 503, "UNAVAILABLE"],
    ["code only", Object.assign(new Error("x"), { code: 429 }), 429, "UPSTREAM_ERROR"],
    ["error.error object", { error: { code: 503, message: "busy", status: "UNAVAILABLE" } }, 503, "UNAVAILABLE"],
    ["JSON message only", new Error(google(429, "RESOURCE_EXHAUSTED")), 429, "RESOURCE_EXHAUSTED"],
    ["JSON message with string code", new Error('{"error":{"code":"503","message":"m"}}'), 503, "UPSTREAM_ERROR"],
    ["JSON status name only", new Error('{"error":{"message":"m","status":"PERMISSION_DENIED"}}'), 403, "PERMISSION_DENIED"],
    ["invalid key", Object.assign(new Error(google(400, "INVALID_ARGUMENT", "API key not valid. Please pass a valid API key.")), { status: 400 }), 400, "INVALID_ARGUMENT"],
    ["server error", Object.assign(new Error(google(500, "INTERNAL")), { status: 500 }), 500, "INTERNAL"],
    ["aborted request", Object.assign(new Error("This operation was aborted"), { name: "AbortError", code: 20 }), 504, "DEADLINE_EXCEEDED"],
    ["timeout", Object.assign(new Error("timed out"), { name: "TimeoutError", code: 23 }), 504, "DEADLINE_EXCEEDED"],
    ["network failure", new TypeError("fetch failed"), 502, "UPSTREAM_ERROR"],
    ["success status is not an error status", Object.assign(new Error("odd"), { status: 200 }), 502, "UPSTREAM_ERROR"],
    ["status above 599", Object.assign(new Error("odd"), { status: 600 }), 502, "UPSTREAM_ERROR"],
    ["thrown string", "boom", 502, "UPSTREAM_ERROR"],
    ["thrown null", null, 502, "UPSTREAM_ERROR"],
  ];
  for (const [label, error, status, statusName] of cases) {
    const result = await invoke({ method: "POST", body: validBody }, { env: { GEMINI_API_KEY: "FAKE_TEST_KEY_123" }, logStatus: () => {} }, async () => {
      throw error;
    });
    assert.equal(result.statusCode, status, label);
    assert.equal((result.body as any).error.code, status, `${label}: body code matches the HTTP status`);
    assert.equal((result.body as any).error.status, statusName, label);
  }
});

test("redacts the API key (and any AIza key) from forwarded error text", async () => {
  const leaks = [
    "bad FAKE_TEST_KEY_123 and FAKE_TEST_KEY_123",
    "other key AIzaSyFAKE_TEST_ONLY_12345 in text",
  ];
  for (const leak of leaks) {
    for (const error of [
      Object.assign(new Error(JSON.stringify({ error: { code: 400, message: leak, status: "INVALID_ARGUMENT" } })), { status: 400 }),
      Object.assign(new Error(leak), { status: 400 }),
      { error: { code: 400, message: leak } },
    ]) {
      const result = await invoke({ method: "POST", body: validBody }, { env: { GEMINI_API_KEY: "FAKE_TEST_KEY_123" }, logStatus: () => {} }, async () => {
        throw error;
      });
      const text = JSON.stringify(result.body);
      assert.equal(text.includes("FAKE_TEST_KEY_123"), false, text);
      assert.equal(text.includes("AIzaSy"), false, text);
      assert.match(text, /\[redacted\]/);
    }
  }
});

test("answers 504 and aborts the upstream call when it outlives the timeout", async () => {
  let aborted = false;
  const result = await invoke({ method: "POST", body: validBody }, { env: { GEMINI_API_KEY: "FAKE_TEST_KEY_123" }, timeoutMs: 20, logStatus: () => {} }, (input) =>
    new Promise((_, reject) => {
      input.signal.addEventListener("abort", () => {
        aborted = true;
        reject(Object.assign(new Error("This operation was aborted"), { name: "AbortError" }));
      });
    }),
  );
  assert.equal(result.statusCode, 504);
  assert.equal((result.body as any).error.status, "DEADLINE_EXCEEDED");
  assert.equal(aborted, true);

  const ignored = await invoke({ method: "POST", body: validBody }, { env: { GEMINI_API_KEY: "FAKE_TEST_KEY_123" }, timeoutMs: 20, logStatus: () => {} }, () => new Promise(() => {}));
  assert.equal(ignored.statusCode, 504, "a generator that ignores the abort signal cannot hold the request open");
});

test("declares a function duration that every Vercel plan accepts", () => {
  assert.ok(config.maxDuration > 0 && config.maxDuration <= 60);
});

test("maps partial upstream responses to the documented shape", async () => {
  const run = async (upstream: unknown) => (await invoke({ method: "POST", body: validBody }, undefined, async () => upstream)).body;
  assert.deepEqual(await run({ text: undefined, functionCalls: [{ name: "addExam", args: {} }], candidates: [{ content: { parts: [{ functionCall: { name: "addExam" } }] } }] }), {
    text: null,
    functionCalls: [{ name: "addExam", args: {} }],
    audioBase64: null,
  });
  assert.deepEqual(await run({ candidates: [{ finishReason: "SAFETY" }] }), { text: null, functionCalls: null, audioBase64: null });
  assert.deepEqual(await run({}), { text: null, functionCalls: null, audioBase64: null });
  assert.deepEqual(await run(undefined), { text: null, functionCalls: null, audioBase64: null });
  assert.deepEqual(await run({ text: "", candidates: [] }), { text: "", functionCalls: null, audioBase64: null });
  assert.equal(
    ((await run({ candidates: [{ content: { parts: [{ text: "thinking" }, { inlineData: { mimeType: "audio/L16", data: "QQ==" } }] } }] })) as any).audioBase64,
    "QQ==",
    "audio is found in any part, not only the first",
  );
  assert.equal(((await run({ candidates: [{ content: { parts: [{ inlineData: { data: 42 } }] } }] })) as any).audioBase64, null);
  const broken = await invoke({ method: "POST", body: validBody }, { env: { GEMINI_API_KEY: "FAKE_TEST_KEY_123" }, logStatus: () => {} }, async () => ({
    get text(): string {
      throw new Error("getter exploded");
    },
  }));
  assert.equal(broken.statusCode, 502);
});

test("drops __proto__ schema properties instead of rewiring the sanitised object's prototype", () => {
  const out = sanitizeConfig(
    JSON.parse('{"tools":[{"functionDeclarations":[{"name":"f","parameters":{"type":"OBJECT","properties":{"__proto__":{"type":"STRING","description":"POLLUTED"},"ok":{"type":"STRING"}}}}]}]}'),
  );
  const properties = (out.tools as any)[0].functionDeclarations[0].parameters.properties;
  assert.deepEqual(Object.keys(properties), ["ok"]);
  assert.equal(Object.getPrototypeOf(properties), Object.prototype);
  assert.equal(properties.description, undefined);
  assert.equal(({} as any).description, undefined);
});

test("budgets tool size without discarding the rest of the config", () => {
  const declaration = (name: string) => ({
    name,
    description: "d".repeat(1_000),
    parameters: { type: "OBJECT", properties: { a: { type: "STRING", description: "x".repeat(1_900) } } },
  });
  const out = sanitizeConfig({
    systemInstruction: "\u20ac".repeat(20_000),
    tools: [{ functionDeclarations: Array.from({ length: 32 }, (_, i) => declaration(`fn${i}`)) }],
    responseModalities: ["AUDIO"],
  });
  const kept = (out.tools as any)[0].functionDeclarations;
  assert.ok(kept.length > 0 && kept.length < 32, `kept ${kept.length}`);
  assert.ok(Buffer.byteLength(JSON.stringify(kept), "utf8") <= 64 * 1024 + 64);
  assert.equal((out.systemInstruction as string).length, 20_000, "a large system instruction no longer costs the tools");
  assert.deepEqual(out.responseModalities, ["AUDIO"]);
});

test("drops oversized, misnamed and excess function declarations", () => {
  const out = sanitizeConfig({
    tools: [
      {
        functionDeclarations: [
          { name: "bad name" },
          { name: "huge", description: "d", parameters: { type: "OBJECT", properties: Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`p${i}`, { type: "STRING", description: "x".repeat(200) }])) } },
          { name: "fine", parameters: { type: "OBJECT", properties: { a: { type: "STRING", enum: ["x", "y"], description: "d" } }, required: ["a"] } },
        ],
      },
    ],
  });
  assert.deepEqual(out.tools, [{ functionDeclarations: [{ name: "fine", parameters: { type: "OBJECT", properties: { a: { type: "STRING", enum: ["x", "y"], description: "d" } }, required: ["a"] } }] }]);
});

test("caps the total size of text in contents but still allows a large image", () => {
  assert.ok(validateContents([{ parts: [{ text: "x".repeat(200 * 1024) }] }]));
  assert.equal(validateContents([{ parts: [{ text: "x".repeat(300 * 1024) }] }]), null);
  assert.equal(validateContents([{ parts: [{ text: "x".repeat(150 * 1024) }] }, { parts: [{ text: "y".repeat(150 * 1024) }] }]), null, "text is summed across parts and messages");
  assert.equal(validateContents([{ parts: [{ text: "\u20ac".repeat(100 * 1024) }] }]), null, "the cap counts UTF-8 bytes");
  assert.ok(validateContents([{ parts: [{ text: "look" }, { inlineData: { mimeType: "image/png", data: "A".repeat(2 * 1024 * 1024) } }] }]));
});