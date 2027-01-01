import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import {defineConfig, loadEnv, type Plugin} from 'vite';

// Dev only (apply: 'serve'): mounts the same handler that Vercel runs for api/gemini.ts.
function geminiDevPlugin(env: Record<string, string>): Plugin {
  return {
    name: 'study-nook-gemini-dev-api',
    apply: 'serve',
    configureServer(server) {
      let cached: { loaded: unknown; handler: (request: unknown, response: unknown) => Promise<unknown> } | undefined;
      server.middlewares.use(async (request, response, next) => {
        if ((request.url ?? '').split('?')[0] !== '/api/gemini') return next();
        try {
          const loaded = await server.ssrLoadModule('/api/gemini.ts');
          // Hand the handler Vite's env (.env files plus process.env) so the key never has to be copied into process.env.
          if (cached?.loaded !== loaded) cached = { loaded, handler: loaded.createGeminiHandler(undefined, { env }) };
          const proxyResponse = {
            status(code: number) {
              response.statusCode = code;
              return proxyResponse;
            },
            setHeader(name: string, value: string) {
              response.setHeader(name, value);
            },
            json(body: unknown) {
              response.setHeader('Content-Type', 'application/json');
              response.end(JSON.stringify(body));
            },
            end() {
              response.end();
            },
          };
          await cached.handler(request, proxyResponse);
        } catch {
          // Never let a handler failure take the dev server down, even after the response has started.
          if (response.headersSent) {
            response.destroy();
            return;
          }
          response.statusCode = 500;
          response.setHeader('Content-Type', 'application/json');
          response.end(JSON.stringify({ error: { code: 500, status: 'INTERNAL_ERROR', message: 'Unable to handle Gemini request.' } }));
        }
      });
    },
  };
}

export default defineConfig(({mode}) => {
  const env = loadEnv(mode, '.', '');
  return {
    plugins: [geminiDevPlugin(env), react(), tailwindcss()],
    resolve: {
      alias: {
        '@': path.resolve(__dirname, '.'),
      },
    },
    server: {
      // HMR is disabled in AI Studio via DISABLE_HMR env var.
      // Do not modifyâfile watching is disabled to prevent flickering during agent edits.
      hmr: process.env.DISABLE_HMR !== 'true',
    },
  };
});
