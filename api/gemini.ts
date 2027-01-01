import { isIP } from "node:net";
import { GoogleGenAI } from "@google/genai";

const MAX_BODY_BYTES = 4 * 1024 * 1024;
const MAX_CONTENT_BYTES = 3 * 1024 * 1024;
const MAX_TEXT_BYTES = 256 * 1024;
const MAX_TOOLS_BYTES = 64 * 1024;
const UPSTREAM_TIMEOUT_MS = 55_000;
const ALLOWED_MODELS = new Set(["gemini-2.5-flash", "gemini-2.5-flash-tts"]);
const FIXED_ORIGINS = new Set([
  "https://study-nook-eight.vercel.app",
  "http://localhost:3000",
  "http://localhost:3456",
  "https://localhost",
  "http://localhost",
  "capacitor://localhost",
]);

// Vercel reads this to cap the function duration (valid on every plan); it must stay above UPSTREAM_TIMEOUT_MS.
export const config = { maxDuration: 60 };

type HeaderValue = string | string[] | undefined;

export interface ProxyRequest {
  method?: string;
  headers: Record<string, HeaderValue>;
  socket?: { remoteAddress?: string };
  body?: unknown;
  [Symbol.asyncIterator]?: () => AsyncIterator<Uint8Array | string>;
}

export interface ProxyResponse {
  status(code: number): ProxyResponse;
  setHeader(name: string, value: string): void;
  json(body: unknown): void;
  end(): void;
}

interface GenerateInput {
  apiKey: string;
  model: string;
  contents: Array<Record<string, unknown>>;
  config: Record<string, unknown>;
  signal: AbortSignal;
}

type Generate = (input: GenerateInput) => Promise<any>;

const isRecord = (value: unknown): value is Record<string, any> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

// Tolerates a trailing slash, upper case and a default port in ALLOWED_ORIGINS; anything that is not a
// plain scheme://host[:port] origin (for example "*") is ignored.
function normalizeOrigin(value: string): string | undefined {
  const origin = value
    .trim()
    .replace(/\/+$/, "")
    .toLowerCase()
    .replace(/^(https:\/\/[^/]+):443$/, "$1")
    .replace(/^(http:\/\/[^/]+):80$/, "$1");
  return /^[a-z][a-z0-9+.-]*:\/\/(?:[a-z0-9.-]+|\[[0-9a-f:.]+\])(?::\d{1,5})?$/.test(origin) ? origin : undefined;
}

export function isOriginAllowed(origin: string | undefined, env: Record<string, string | undefined> = process.env): boolean {
  // A missing Origin is allowed on purpose: browsers always send one on POST requests, so this only lets
  // non-browser clients through, and those can forge the header anyway. The check stops other websites from
  // spending the quota via visitors' browsers; the rate limit and a Google Cloud quota cap bound everything else.
  if (!origin) return true;
  const configuredOrigins = (env.ALLOWED_ORIGINS || "").split(",").map(normalizeOrigin);
  return FIXED_ORIGINS.has(origin) || configuredOrigins.includes(origin);
}

export function createRateLimiter(limit = 20, windowMs = 60_000, now = () => Date.now(), maxKeys = 10_000) {
  // Keys are re-inserted on every allowed request, so Map order is the order of each key's newest
  // timestamp and expired keys are always at the front.
  const requests = new Map<string, number[]>();

  const check = (key: string): { allowed: boolean; retryAfter: number } => {
    const currentTime = now();
    for (const [oldKey, timestamps] of requests) {
      if (currentTime - timestamps[timestamps.length - 1] < windowMs) break;
      requests.delete(oldKey);
    }
    const active = (requests.get(key) || []).filter((timestamp) => currentTime - timestamp < windowMs);
    if (active.length >= limit) {
      return { allowed: false, retryAfter: Math.max(1, Math.ceil((windowMs - (currentTime - active[0])) / 1000)) };
    }
    active.push(currentTime);
    requests.delete(key);
    requests.set(key, active);
    // Best effort: when more live keys than maxKeys arrive, forget the least recently active ones.
    while (requests.size > maxKeys) requests.delete(requests.keys().next().value as string);
    return { allowed: true, retryAfter: 0 };
  };
  return Object.defineProperty(check, "size", { get: () => requests.size }) as typeof check & { readonly size: number };
}

function sanitizeSchema(value: unknown, depth = 0): Record<string, unknown> | undefined {
  if (!isRecord(value) || depth > 10) return undefined;
  const output: Record<string, unknown> = {};
  const allowedTypes = new Set(["OBJECT", "ARRAY", "STRING", "NUMBER", "INTEGER", "BOOLEAN"]);
  if (typeof value.type === "string" && allowedTypes.has(value.type)) output.type = value.type;
  if (typeof value.format === "string") output.format = value.format.slice(0, 100);
  if (typeof value.description === "string") output.description = value.description.slice(0, 2000);
  if (typeof value.nullable === "boolean") output.nullable = value.nullable;
  if (Array.isArray(value.enum)) {
    output.enum = value.enum.slice(0, 100).filter((item: unknown) =>
      typeof item === "string" || typeof item === "number" || typeof item === "boolean",
    );
  }
  if (isRecord(value.properties)) {
    const properties: Record<string, unknown> = {};
    for (const [name, schema] of Object.entries(value.properties).slice(0, 100)) {
      // Assigning properties.__proto__ would swap the prototype of the sanitised object.
      if (name === "__proto__") continue;
      const sanitized = sanitizeSchema(schema, depth + 1);
      if (sanitized) properties[name.slice(0, 128)] = sanitized;
    }
    output.properties = properties;
  }
  if (Array.isArray(value.required)) {
    output.required = value.required.filter((item: unknown): item is string => typeof item === "string").slice(0, 100);
  }
  if (value.items !== undefined) {
    const items = sanitizeSchema(value.items, depth + 1);
    if (items) output.items = items;
  }
  for (const key of ["minItems", "maxItems", "minLength", "maxLength", "minimum", "maximum"]) {
    if (typeof value[key] === "number" && Number.isFinite(value[key])) output[key] = value[key];
  }
  return output;
}

export function sanitizeConfig(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) return {};
  const output: Record<string, unknown> = {};
  if (typeof value.systemInstruction === "string") {
    output.systemInstruction = value.systemInstruction.slice(0, 20_000);
  }

  if (Array.isArray(value.tools)) {
    const tools: Array<{ functionDeclarations: Array<Record<string, unknown>> }> = [];
    let declarationCount = 0;
    let toolBytes = 0;
    for (const tool of value.tools.slice(0, 8)) {
      if (!isRecord(tool) || !Array.isArray(tool.functionDeclarations)) continue;
      const functionDeclarations: Array<Record<string, unknown>> = [];
      for (const declaration of tool.functionDeclarations) {
        if (declarationCount >= 32 || !isRecord(declaration)) break;
        if (typeof declaration.name !== "string" || !/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(declaration.name)) continue;
        const sanitized: Record<string, unknown> = { name: declaration.name };
        if (typeof declaration.description === "string") sanitized.description = declaration.description.slice(0, 2000);
        if (declaration.parameters !== undefined) {
          const parameters = sanitizeSchema(declaration.parameters);
          if (parameters) sanitized.parameters = parameters;
        }
        const size = Buffer.byteLength(JSON.stringify(sanitized), "utf8");
        if (size > 8_192 || toolBytes + size > MAX_TOOLS_BYTES) continue;
        toolBytes += size;
        functionDeclarations.push(sanitized);
        declarationCount++;
      }
      if (functionDeclarations.length) tools.push({ functionDeclarations });
    }
    if (tools.length) output.tools = tools;
  }

  if (isRecord(value.toolConfig) && isRecord(value.toolConfig.functionCallingConfig)) {
    const mode = value.toolConfig.functionCallingConfig.mode;
    if (mode === "AUTO" || mode === "ANY" || mode === "NONE") {
      output.toolConfig = { functionCallingConfig: { mode } };
    }
  }

  if (Array.isArray(value.responseModalities)) {
    const modalities = [...new Set(value.responseModalities.filter((item: unknown) => item === "AUDIO" || item === "TEXT") as string[])];
    if (modalities.length) output.responseModalities = modalities;
  }

  const voiceName = value.speechConfig?.voiceConfig?.prebuiltVoiceConfig?.voiceName;
  if (typeof voiceName === "string" && voiceName.length <= 100) {
    output.speechConfig = { voiceConfig: { prebuiltVoiceConfig: { voiceName } } };
  }

  return output;
}

export function validateContents(value: unknown): Array<Record<string, unknown>> | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > 60) return null;
  const contents: Array<Record<string, unknown>> = [];
  let textBytes = 0;

  for (const item of value) {
    if (!isRecord(item)) return null;
    if (item.role !== undefined && item.role !== "user" && item.role !== "model") return null;
    if (!Array.isArray(item.parts) || item.parts.length === 0 || item.parts.length > 60) return null;
    const parts: Array<Record<string, unknown>> = [];
    for (const part of item.parts) {
      if (!isRecord(part)) return null;
      if (typeof part.text === "string") {
        // Tokens are what cost money, and only images legitimately need megabytes.
        textBytes += Buffer.byteLength(part.text, "utf8");
        if (textBytes > MAX_TEXT_BYTES) return null;
        parts.push({ text: part.text });
      } else if (isRecord(part.inlineData)) {
        const { mimeType, data } = part.inlineData;
        if (typeof mimeType !== "string" || !/^(image|audio)\/[a-z0-9.+-]+$/i.test(mimeType)) return null;
        if (typeof data !== "string" || data.length === 0 || data.length > MAX_CONTENT_BYTES || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(data)) return null;
        parts.push({ inlineData: { mimeType, data } });
      } else {
        return null;
      }
    }
    contents.push({ ...(item.role ? { role: item.role } : {}), parts });
  }

  if (Buffer.byteLength(JSON.stringify(contents), "utf8") > MAX_CONTENT_BYTES) return null;
  return contents;
}

type BodyResult = { value?: unknown; tooLarge?: boolean; invalid?: boolean };

// Vercel hands over req.body as an object (JSON), string (text/plain) or Buffer (octet-stream).
function readParsedBody(body: unknown): BodyResult {
  try {
    if (typeof body === "string" || body instanceof Uint8Array) {
      const bytes = typeof body === "string" ? Buffer.byteLength(body, "utf8") : body.byteLength;
      if (bytes > MAX_BODY_BYTES) return { tooLarge: true };
      const text = typeof body === "string" ? body : Buffer.from(body.buffer, body.byteOffset, body.byteLength).toString("utf8");
      return { value: JSON.parse(text) };
    }
    if (isRecord(body)) {
      if (Buffer.byteLength(JSON.stringify(body), "utf8") > MAX_BODY_BYTES) return { tooLarge: true };
      return { value: body };
    }
  } catch {
    // Malformed JSON or a value that cannot be serialised.
  }
  return { invalid: true };
}

async function readBody(request: ProxyRequest): Promise<BodyResult> {
  let body: unknown;
  try {
    // Vercel parses lazily, so merely reading req.body throws on malformed JSON.
    body = request.body;
  } catch {
    return { invalid: true };
  }
  if (body !== undefined) return readParsedBody(body);

  if (!request[Symbol.asyncIterator]) return { invalid: true };
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of request as AsyncIterable<Uint8Array | string>) {
      const buffer = typeof chunk === "string" ? Buffer.from(chunk) : Buffer.from(chunk);
      size += buffer.length;
      if (size > MAX_BODY_BYTES) return { tooLarge: true };
      chunks.push(buffer);
    }
    return { value: JSON.parse(Buffer.concat(chunks).toString("utf8")) };
  } catch {
    return { invalid: true };
  }
}

const isJsonContentType = (value: HeaderValue): boolean =>
  /^application\/json\s*(?:;|$)/i.test((Array.isArray(value) ? value[0] : value) ?? "");

const firstHop = (value: HeaderValue): string | undefined =>
  (Array.isArray(value) ? value[0] : value)?.split(",")[0]?.trim() || undefined;

const lastHop = (value: HeaderValue): string | undefined => {
  const hops = (Array.isArray(value) ? value.join(",") : value)?.split(",");
  return hops?.[hops.length - 1]?.trim() || undefined;
};

// Clients that can rotate addresses inside one IPv6 /64 must not get a fresh bucket per address.
function ipv6Prefix(address: string): string {
  const [head, tail] = address.split("%")[0].toLowerCase().split("::");
  const headGroups = head ? head.split(":") : [];
  const tailGroups = tail ? tail.split(":") : [];
  const padding = Array(Math.max(0, 8 - headGroups.length - tailGroups.length)).fill("0");
  const groups = tail === undefined ? headGroups : [...headGroups, ...padding, ...tailGroups];
  return groups.slice(0, 4).map((group) => parseInt(group, 16).toString(16)).join(":");
}

function rateLimitKey(address: string | undefined): string | undefined {
  const ip = address?.replace(/^::ffff:/i, "");
  if (!ip) return undefined;
  const family = isIP(ip);
  if (family === 4) return ip;
  return family === 6 ? ipv6Prefix(ip) : undefined;
}

// x-vercel-forwarded-for is set by Vercel and survives a proxy placed in front of it; x-real-ip and
// x-forwarded-for carry the same value on Vercel. The last x-forwarded-for hop is the one appended by the
// nearest proxy, so a client-supplied leftmost value is ignored. Other hosts must sanitise these headers.
function requestIp(request: ProxyRequest): string {
  const candidates = [
    firstHop(request.headers["x-vercel-forwarded-for"]),
    firstHop(request.headers["x-real-ip"]),
    lastHop(request.headers["x-forwarded-for"]),
    request.socket?.remoteAddress,
  ];
  for (const candidate of candidates) {
    const key = rateLimitKey(candidate);
    if (key) return key;
  }
  return "unknown";
}

// google.rpc.Code names that Google APIs return in error.status.
const GRPC_HTTP_STATUS: Record<string, number> = {
  INVALID_ARGUMENT: 400,
  FAILED_PRECONDITION: 400,
  OUT_OF_RANGE: 400,
  UNAUTHENTICATED: 401,
  PERMISSION_DENIED: 403,
  NOT_FOUND: 404,
  RESOURCE_EXHAUSTED: 429,
  INTERNAL: 500,
  UNIMPLEMENTED: 501,
  UNAVAILABLE: 503,
  DEADLINE_EXCEEDED: 504,
};

const asHttpStatus = (value: unknown): number | undefined => {
  const status = typeof value === "string" && /^\d{3}$/.test(value.trim()) ? Number(value) : value;
  return typeof status === "number" && Number.isInteger(status) && status >= 400 && status <= 599 ? status : undefined;
};

// The SDK throws ApiError whose message is Google's JSON error body; other paths expose error.error directly.
function embeddedError(error: any): Record<string, any> | undefined {
  for (const candidate of [error?.message, error?.error?.message]) {
    if (typeof candidate !== "string") continue;
    try {
      const parsed = JSON.parse(candidate);
      if (isRecord(parsed?.error)) return parsed.error;
    } catch {
      // Not JSON.
    }
  }
  return undefined;
}

const redact = (text: string, apiKey: string) => text.split(apiKey).join("[redacted]").replace(/AIza[0-9A-Za-z_-]{20,}/g, "[redacted]");

// Keeps Google's real HTTP status (429 stays 429) and never lets the key reach the client.
function describeUpstreamError(error: any, apiKey: string) {
  const embedded = embeddedError(error);
  const statusName = [error?.status, error?.error?.status, embedded?.status].find(
    (value): value is string => typeof value === "string" && /^[A-Z][A-Z_]+$/.test(value),
  );
  const timedOut = error?.name === "TimeoutError" || error?.name === "AbortError";
  const status =
    asHttpStatus(error?.status) ??
    asHttpStatus(error?.code) ??
    asHttpStatus(error?.error?.code) ??
    asHttpStatus(embedded?.code) ??
    (statusName ? GRPC_HTTP_STATUS[statusName] : undefined) ??
    (timedOut ? 504 : 502);
  const rawMessage = embedded?.message ?? error?.error?.message ?? error?.message;
  const message = timedOut
    ? "The AI service took too long to respond."
    : typeof rawMessage === "string" && rawMessage
      ? rawMessage
      : "The AI service could not complete the request.";
  return {
    status,
    body: {
      code: status,
      status: redact(statusName ?? (status === 504 ? "DEADLINE_EXCEEDED" : "UPSTREAM_ERROR"), apiKey),
      message: redact(message, apiKey).slice(0, 2000),
    },
  };
}

function toClientResponse(result: any) {
  const audio = result?.candidates?.[0]?.content?.parts?.find?.((part: any) => typeof part?.inlineData?.data === "string");
  return {
    text: typeof result?.text === "string" ? result.text : null,
    functionCalls: Array.isArray(result?.functionCalls) ? result.functionCalls : null,
    audioBase64: audio?.inlineData.data ?? null,
  };
}

async function generateWithGoogleGenAI(input: GenerateInput) {
  const ai = new GoogleGenAI({ apiKey: input.apiKey });
  return ai.models.generateContent({
    model: input.model,
    contents: input.contents as any,
    config: { ...input.config, abortSignal: input.signal } as any,
  });
}

// Answers with a JSON 504 (with CORS headers) instead of letting the platform kill the function.
async function generateWithTimeout(generate: Generate, input: Omit<GenerateInput, "signal">, timeoutMs: number) {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(Object.assign(new Error("The AI service took too long to respond."), { name: "TimeoutError" }));
    }, timeoutMs);
  });
  try {
    return await Promise.race([generate({ ...input, signal: controller.signal }), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export function createGeminiHandler(
  generate: Generate = generateWithGoogleGenAI,
  dependencies: {
    env?: Record<string, string | undefined>;
    rateLimit?: (key: string) => { allowed: boolean; retryAfter: number };
    logStatus?: (status: number) => void;
    timeoutMs?: number;
  } = {},
) {
  const env = dependencies.env || process.env;
  const rateLimit = dependencies.rateLimit || createRateLimiter();
  const timeoutMs = dependencies.timeoutMs ?? UPSTREAM_TIMEOUT_MS;
  const logStatus = dependencies.logStatus || ((status: number) => console.warn("Gemini upstream status", status));

  return async (request: ProxyRequest, response: ProxyResponse) => {
    const origin = Array.isArray(request.headers.origin) ? request.headers.origin[0] : request.headers.origin;
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("Vary", "Origin");

    if (!isOriginAllowed(origin, env)) {
      return response.status(403).json({ error: { code: 403, status: "FORBIDDEN", message: "Origin is not allowed." } });
    }
    if (origin) response.setHeader("Access-Control-Allow-Origin", origin);

    if (request.method === "OPTIONS") {
      response.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
      response.setHeader("Access-Control-Allow-Headers", "Content-Type");
      response.setHeader("Access-Control-Max-Age", "600");
      return response.status(204).end();
    }
    if (request.method !== "POST") {
      response.setHeader("Allow", "POST, OPTIONS");
      return response.status(405).json({ error: { code: 405, status: "METHOD_NOT_ALLOWED", message: "Method not allowed." } });
    }

    // Limit before reading the body so malformed or oversized requests cannot be replayed for free.
    const limit = rateLimit(requestIp(request));
    if (!limit.allowed) {
      response.setHeader("Retry-After", String(limit.retryAfter));
      return response.status(429).json({ error: { code: 429, status: "RATE_LIMITED", message: "Too many requests. Please try again shortly." } });
    }

    if (!isJsonContentType(request.headers["content-type"])) {
      return response.status(415).json({ error: { code: 415, status: "UNSUPPORTED_MEDIA_TYPE", message: "Content-Type must be application/json." } });
    }
    const contentLength = Number(request.headers["content-length"]);
    if (Number.isFinite(contentLength) && contentLength > MAX_BODY_BYTES) {
      return response.status(413).json({ error: { code: 413, status: "PAYLOAD_TOO_LARGE", message: "Request body is too large." } });
    }
    const parsed = await readBody(request);
    if (parsed.tooLarge) {
      return response.status(413).json({ error: { code: 413, status: "PAYLOAD_TOO_LARGE", message: "Request body is too large." } });
    }
    if (parsed.invalid || !isRecord(parsed.value)) {
      return response.status(400).json({ error: { code: 400, status: "INVALID_REQUEST", message: "Request body must be valid JSON." } });
    }

    const { model } = parsed.value;
    if (typeof model !== "string" || !ALLOWED_MODELS.has(model)) {
      return response.status(400).json({ error: { code: 400, status: "INVALID_MODEL", message: "Requested model is not allowed." } });
    }
    const contents = validateContents(parsed.value.contents);
    if (!contents) {
      return response.status(400).json({ error: { code: 400, status: "INVALID_CONTENTS", message: "Request contents are invalid or too large." } });
    }

    // A key pasted with stray whitespace would break the x-goog-api-key header and defeat redaction.
    const apiKey = env.GEMINI_API_KEY?.trim();
    if (!apiKey) {
      return response.status(500).json({ error: { code: 500, status: "NOT_CONFIGURED", message: "AI is not configured on the server." } });
    }

    try {
      const result = await generateWithTimeout(generate, { apiKey, model, contents, config: sanitizeConfig(parsed.value.config) }, timeoutMs);
      return response.status(200).json(toClientResponse(result));
    } catch (error) {
      const { status, body } = describeUpstreamError(error, apiKey);
      logStatus(status);
      return response.status(status).json({ error: body });
    }
  };
}

const handler = createGeminiHandler();
export default handler;