import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { loadConfigFromFile, resolveConfig, type Plugin } from "vite";

const configFile = fileURLToPath(new URL("../vite.config.ts", import.meta.url));
const root = fileURLToPath(new URL("..", import.meta.url));
const PLUGIN = "study-nook-gemini-dev-api";

async function flatten(options: unknown): Promise<Plugin[]> {
  const value = await options;
  if (Array.isArray(value)) return (await Promise.all(value.map(flatten))).flat();
  return value ? [value as Plugin] : [];
}

async function devPlugin(): Promise<Plugin> {
  const loaded = await loadConfigFromFile({ command: "serve", mode: "development" }, configFile, root, "silent");
  const plugin = (await flatten(loaded?.config.plugins)).find((item) => item.name === PLUGIN);
  assert.ok(plugin, "the plugin is registered in the dev config");
  return plugin;
}

type Middleware = (request: any, response: any, next: () => void) => Promise<void>;

function mount(plugin: Plugin, ssrLoadModule: (id: string) => Promise<any>): Middleware {
  let middleware: Middleware | undefined;
  (plugin.configureServer as any)({
    middlewares: {
      use(fn: Middleware) {
        middleware = fn;
      },
    },
    ssrLoadModule,
  });
  assert.ok(middleware, "the plugin registers a middleware");
  return middleware;
}

function fakeResponse(headersSent = false) {
  const response = {
    statusCode: 200,
    headers: {} as Record<string, string>,
    body: undefined as string | undefined,
    headersSent,
    destroyed: false,
    setHeader(name: string, value: string) {
      response.headers[name.toLowerCase()] = value;
    },
    end(chunk?: string) {
      response.body = chunk;
    },
    destroy() {
      response.destroyed = true;
    },
  };
  return response;
}

const ok = { createGeminiHandler: () => async (_request: unknown, response: any) => response.status(204).end() };

test("the Gemini dev middleware exists only for the dev server, never in a production build", async () => {
  assert.equal((await devPlugin()).apply, "serve");
  const build = await resolveConfig({ configFile, root, logLevel: "silent" }, "build", "production");
  assert.equal(build.plugins.some((item) => item.name === PLUGIN), false);
  const serve = await resolveConfig({ configFile, root, logLevel: "silent" }, "serve", "development");
  assert.equal(serve.plugins.some((item) => item.name === PLUGIN), true);
});

test("handles exactly /api/gemini and passes everything else on", async () => {
  let loads = 0;
  const middleware = mount(await devPlugin(), async () => {
    loads++;
    return ok;
  });
  for (const url of ["/", "/api/geminiX", "/api/gemini/", "/api/gemini/foo", "/API/GEMINI", "/api/gemini.json", "//api/gemini", "/src/api/gemini", undefined]) {
    let passedOn = false;
    await middleware({ url }, fakeResponse(), () => {
      passedOn = true;
    });
    assert.equal(passedOn, true, String(url));
  }
  assert.equal(loads, 0, "unrelated requests never load the handler");
  for (const url of ["/api/gemini", "/api/gemini?x=1"]) {
    const response = fakeResponse();
    let passedOn = false;
    await middleware({ url }, response, () => {
      passedOn = true;
    });
    assert.equal(passedOn, false, url);
    assert.equal(response.statusCode, 204, url);
  }
});

test("gives the handler Vite's env instead of mutating process.env, and creates it once per module instance", async () => {
  const before = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = "FAKE_TEST_KEY_123";
  try {
    const plugin = await devPlugin();
    const created: any[] = [];
    const makeModule = () => ({
      createGeminiHandler: (_generate: unknown, dependencies: any) => {
        created.push(dependencies);
        return async (_request: unknown, response: any) => response.status(204).end();
      },
    });
    let current = makeModule();
    const middleware = mount(plugin, async () => current);
    for (let i = 0; i < 3; i++) await middleware({ url: "/api/gemini" }, fakeResponse(), () => {});
    assert.equal(created.length, 1, "rate-limit state survives between requests");
    assert.equal(created[0].env.GEMINI_API_KEY, "FAKE_TEST_KEY_123");
    current = makeModule(); // Vite returns a new module instance after an edit
    await middleware({ url: "/api/gemini" }, fakeResponse(), () => {});
    assert.equal(created.length, 2);
  } finally {
    if (before === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = before;
  }
});

test("relays status, headers and JSON from the handler", async () => {
  const middleware = mount(await devPlugin(), async () => ({
    createGeminiHandler: () => async (_request: unknown, response: any) => {
      response.setHeader("X-Test", "1");
      response.status(429).json({ error: "slow" });
    },
  }));
  const response = fakeResponse();
  await middleware({ url: "/api/gemini" }, response, () => {});
  assert.equal(response.statusCode, 429);
  assert.equal(response.headers["x-test"], "1");
  assert.equal(response.headers["content-type"], "application/json");
  assert.equal(response.body, JSON.stringify({ error: "slow" }));
});

test("handler and module failures answer a fixed 500 and never crash the dev server", async () => {
  const plugin = await devPlugin();
  const failing = { createGeminiHandler: () => async () => { throw new Error("boom FAKE_TEST_KEY_123"); } };
  const expected = { error: { code: 500, status: "INTERNAL_ERROR", message: "Unable to handle Gemini request." } };

  const failed = fakeResponse();
  await mount(plugin, async () => failing)({ url: "/api/gemini" }, failed, () => {});
  assert.equal(failed.statusCode, 500);
  assert.deepEqual(JSON.parse(failed.body!), expected);

  const unloadable = fakeResponse();
  await mount(plugin, async () => { throw new Error("syntax error in api/gemini.ts"); })({ url: "/api/gemini" }, unloadable, () => {});
  assert.equal(unloadable.statusCode, 500);
  assert.deepEqual(JSON.parse(unloadable.body!), expected);

  const started = fakeResponse(true);
  await mount(plugin, async () => failing)({ url: "/api/gemini" }, started, () => {});
  assert.equal(started.destroyed, true, "a response that already started is dropped, not written to again");
  assert.equal(started.body, undefined);
});
