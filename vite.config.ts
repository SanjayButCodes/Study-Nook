import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import {defineConfig, loadEnv, type Plugin} from 'vite';

function geminiDevPlugin(env: Record<string, string>): Plugin {
  return {
    name: 'study-nook-gemini-dev-api',
    apply: 'serve',
    configureServer(server) {
      server.middlewares.use('/api/gemini', async (request, response) => {
        try {
          const apiKey = process.env.GEMINI_API_KEY || env.GEMINI_API_KEY;
          if (apiKey) process.env.GEMINI_API_KEY = apiKey;
          const { default: handler } = await server.ssrLoadModule('/api/gemini.ts');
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
          await handler(request, proxyResponse);
        } catch {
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
