import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import fastifyStatic from '@fastify/static';
import type { FastifyPluginAsync, FastifyReply } from 'fastify';

// Resolved from this file, so it is the same directory whether the API runs
// from src/ (tsx) or dist/ (node).
export const ENGINE_WEB_ROOT = fileURLToPath(new URL('../web/dist/engine/', import.meta.url));

const PAGES = ['console', 'docs'];

/**
 * What a page may load: this engine and nothing else, and no other site may
 * put it in a frame. The console keeps a bearer token, so a script from
 * anywhere else must never run beside it. The build's own inline script (the
 * theme) is allowed by its hash. Styles stay open: the docs' highlighted code
 * carries inline ones.
 */
function contentSecurityPolicy(html: string): string {
  const inline = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(
    ([, script]) => `'sha256-${createHash('sha256').update(script!).digest('base64')}'`,
  );
  return [
    "default-src 'self'",
    `script-src ${["'self'", ...inline].join(' ')}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "font-src 'self' data:",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join('; ');
}

/**
 * Serves the web engine build (`pnpm --dir web build`) from the API process:
 * `/console/*` and `/docs/*`, with `/` redirecting to the console. Without a
 * build on disk it registers nothing, and the API is exactly the API.
 */
export const webStatic: FastifyPluginAsync<{ root?: string }> = async (
  app,
  { root = ENGINE_WEB_ROOT },
) => {
  if (!existsSync(root)) return;

  // Serving only Vite's assets/ prefix keeps the API's other paths untouched,
  // and a rebuild needs no restart.
  await app.register(fastifyStatic, {
    root: path.join(root, 'assets'),
    prefix: '/assets/',
    index: false,
  });

  app.get('/', (_request, reply) => reply.redirect('/console'));
  for (const page of PAGES) {
    const serve = async (_request: unknown, reply: FastifyReply) => {
      const html = await readFile(path.join(root, page, 'index.html'), 'utf8');
      return reply
        .headers({
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-cache',
          'content-security-policy': contentSecurityPolicy(html),
          'referrer-policy': 'no-referrer',
          'x-content-type-options': 'nosniff',
          'x-frame-options': 'DENY',
        })
        .send(html);
    };
    app.get(`/${page}`, serve);
    app.get(`/${page}/*`, serve);
  }
};
