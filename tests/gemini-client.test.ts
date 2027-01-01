import assert from "node:assert/strict";
import { afterEach, beforeEach, mock, test } from "node:test";
import { sanitizeConfig, validateContents } from "../api/gemini.ts";
import { callGemini, callGeminiTTS, normalizeApiBase } from "../src/services/gemini.ts";

const QUOTA = "I'm currently receiving too many requests (API Quota Exceeded). Please wait a minute and try again! \u{1F33F}";
const FAILED = "Failed to reach AI tutor. Please try again later.";
const MISSING_KEY = "System error: API Key is missing from the environment.";
const TOO_LARGE = "That image is too large to send. Please try a smaller one.";

const realFetch = globalThis.fetch;

beforeEach(() => {
  mock.method(console, "warn", () => {});
  mock.method(console, "error", () => {});
});

afterEach(() => {
  globalThis.fetch = realFetch;
  mock.restoreAll();
});

function stubFetch(respond: (url: string, init: any) => Response | Promise<Response>) {
  const calls: Array<{ url: string; init: any }> = [];
  globalThis.fetch = (async (url: unknown, init: any) => {
    calls.push({ url: String(url), init });
    return respond(String(url), init);
  }) as typeof fetch;
  return calls;
}

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const ok = (body: Partial<{ text: string | null; functionCalls: unknown[] | null; audioBase64: string | null }> = {}) =>
  json(200, { text: null, functionCalls: null, audioBase64: null, ...body });

test("normalizes VITE_API_BASE_URL", () => {
  for (const [input, expected] of [
    [undefined, ""],
    ["", ""],
    ["   ", ""],
    [42, ""],
    ["https://study-nook-eight.vercel.app", "https://study-nook-eight.vercel.app"],
    ["https://study-nook-eight.vercel.app/", "https://study-nook-eight.vercel.app"],
    ["https://study-nook-eight.vercel.app//", "https://study-nook-eight.vercel.app"],
    ["  https://study-nook-eight.vercel.app/ \n", "https://study-nook-eight.vercel.app"],
  ] as Array<[unknown, string]>) {
    assert.equal(normalizeApiBase(input), expected, JSON.stringify(input));
  }
});

test("chat requests go to /api/gemini and pass the server's sanitisers unchanged", async () => {
  const calls = stubFetch(() => ok({ text: "hi" }));
  const history = [
    { role: "user" as const, parts: [{ text: "a" }] },
    { role: "model" as const, parts: [{ text: "b" }] },
  ];
  await callGemini("What is 2+2?", "aGVsbG8=", "image/png", { progress: [1, 2, 3] }, history, undefined, "Sanjay");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "/api/gemini");
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[0].init.headers["Content-Type"], "application/json");
  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.model, "gemini-2.5-flash");
  assert.deepEqual(validateContents(body.contents), body.contents, "contents survive validation untouched");
  assert.deepEqual(sanitizeConfig(body.config), body.config, "config (system prompt, 7 tools, AUTO mode) survives sanitising untouched");
  assert.equal(body.config.tools[0].functionDeclarations.length, 7);
});

test("text-to-speech requests pass the server's sanitisers unchanged and return the audio", async () => {
  const calls = stubFetch(() => ok({ audioBase64: "QUJD" }));
  assert.equal(await callGeminiTTS("hello"), "QUJD");
  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.model, "gemini-2.5-flash-tts");
  assert.deepEqual(validateContents(body.contents), body.contents);
  assert.deepEqual(sanitizeConfig(body.config), body.config);
  stubFetch(() => ok());
  assert.equal(await callGeminiTTS("hello"), null);
});

test("keeps the return shape callers saw before the proxy (undefined, not null)", async () => {
  stubFetch(() => ok({ text: "hi" }));
  assert.deepEqual(await callGemini("x"), { text: "hi", functionCalls: undefined });
  const calls = [{ name: "addExam", args: { name: "JEE", date: "2027-01-01" } }];
  stubFetch(() => ok({ functionCalls: calls }));
  assert.deepEqual(await callGemini("x"), { text: undefined, functionCalls: calls });
  stubFetch(() => ok({ text: "" }));
  assert.equal((await callGemini("x")).text, "");
});

test("keeps the fallback strings for quota and failures", async () => {
  const cases: Array<[string, () => Response | Promise<Response>, string]> = [
    ["upstream 429", () => json(429, { error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "quota" } }), QUOTA],
    ["our own rate limit", () => json(429, { error: { code: 429, status: "RATE_LIMITED", message: "Too many requests." } }), QUOTA],
    ["plain-text 429 from the platform", () => new Response("Too Many Requests", { status: 429 }), QUOTA],
    ["500", () => json(500, { error: { code: 500, status: "UPSTREAM_ERROR", message: "boom" } }), FAILED],
    ["504 timeout", () => json(504, { error: { code: 504, status: "DEADLINE_EXCEEDED", message: "slow" } }), FAILED],
    ["502 with an HTML body", () => new Response("<html>Bad gateway</html>", { status: 502, headers: { "content-type": "text/html" } }), FAILED],
    ["403 origin not allowed", () => json(403, { error: { code: 403, status: "FORBIDDEN", message: "Origin is not allowed." } }), FAILED],
    ["200 with an HTML page (no /api on this host)", () => new Response("<!doctype html><html></html>", { status: 200, headers: { "content-type": "text/html" } }), FAILED],
    ["200 with JSON null", () => json(200, null), FAILED],
    ["200 with a JSON array", () => json(200, []), FAILED],
    ["network failure", () => Promise.reject(new TypeError("Failed to fetch")), FAILED],
    ["aborted request", () => Promise.reject(Object.assign(new Error("The operation was aborted"), { name: "AbortError" })), FAILED],
    ["server without GEMINI_API_KEY", () => json(500, { error: { code: 500, status: "NOT_CONFIGURED", message: "AI is not configured on the server." } }), MISSING_KEY],
    ["platform 413 (image over the body limit)", () => new Response("Request Entity Too Large", { status: 413 }), TOO_LARGE],
    ["our own 413", () => json(413, { error: { code: 413, status: "PAYLOAD_TOO_LARGE", message: "Request body is too large." } }), TOO_LARGE],
  ];
  for (const [label, respond, expected] of cases) {
    stubFetch(respond);
    assert.equal((await callGemini("x")).text, expected, label);
  }
});

test("text-to-speech failures resolve to null instead of throwing", async () => {
  for (const respond of [
    () => json(429, { error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "quota" } }),
    () => json(500, { error: { code: 500, status: "NOT_CONFIGURED", message: "x" } }),
    () => new Response("<html></html>", { status: 200, headers: { "content-type": "text/html" } }),
    () => Promise.reject(new TypeError("Failed to fetch")),
  ]) {
    stubFetch(respond);
    assert.equal(await callGeminiTTS("hello"), null);
  }
});
