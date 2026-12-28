/**
 * Zero-dependency HTTP server for the Scout APIs.
 *
 * Deliberately knows nothing about the Truth Layer, Scout Mind or Sentinel: it
 * takes a route table, so the wiring lives in one place (scout/cli/api-serve.ts)
 * and this file stays testable without a database.
 */

import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse, Server } from 'node:http';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname, resolve, sep } from 'node:path';
import type { Result } from '../contracts/index.ts';
import { nowIso } from '../runtime/clock.ts';

export interface ApiRequest {
  method: string;
  path: string;
  query: Record<string, string>;
  body: unknown;
}

/** Files the API will serve, and what each is served as. */
const CONTENT_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.png': 'image/png',
  '.webmanifest': 'application/manifest+json',
};

export interface ApiReply {
  status: number;
  body: unknown;
  headers?: Record<string, string>;
}

export type ApiHandler = (req: ApiRequest) => ApiReply | Promise<ApiReply>;

/**
 * Who a route is for.
 *
 * `internal` is the default, so a route is private unless someone decided
 * otherwise. The operational endpoints report quarantine counts, which sources
 * are unconnected and which parts of the roadmap are unbuilt; that is useful
 * to an operator and nobody else, and defaulting to public would have shipped
 * it to the internet the first time this was deployed.
 */
export type Visibility = 'public' | 'internal';

export interface Route {
  visibility?: Visibility;
  method: 'GET' | 'POST';
  path: string;
  handler: ApiHandler;
  description: string;
}

/** Map a Result onto an HTTP reply using the one ErrorKind taxonomy. */
export function replyFromResult<T>(result: Result<T>, okStatus = 200): ApiReply {
  if (result.ok) return { status: okStatus, body: result.value };
  const status =
    result.error.kind === 'not_found' ? 404
    : result.error.kind === 'invalid_input' ? 400
    : result.error.kind === 'conflict' ? 409
    : result.error.kind === 'upstream_auth' ? 502
    : result.error.kind === 'upstream_rate_limited' ? 429
    : result.error.kind === 'timeout' ? 504
    : result.error.kind === 'not_configured' ? 501
    : result.error.kind === 'upstream_unavailable' ? 503
    : 500;
  return {
    status,
    body: { error: result.error.kind, message: result.error.message, detail: result.error.detail },
  };
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  if (chunks.length === 0) return null;
  const text = Buffer.concat(chunks).toString('utf8');
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

export interface ApiOptions {
  /**
   * Directory served for GET paths that match no route. Only the extensions in
   * CONTENT_TYPES are served, and a path that escapes the directory is
   * refused -- a `..` in a URL must not be able to read the database.
   */
  staticDir?: string;
}

/** Resolve a URL path inside the static directory, or null if it escapes it. */
function staticPathFor(dir: string, urlPath: string): string | null {
  const wanted = urlPath === '/' ? '/index.html' : urlPath;
  const extension = extname(wanted).toLowerCase();
  if (!CONTENT_TYPES[extension]) return null;
  const full = resolve(dir, '.' + wanted);
  const root = resolve(dir);
  // `startsWith` alone would let /srv/web-private past a /srv/web root.
  if (full !== root && !full.startsWith(root + sep)) return null;
  return existsSync(full) && statSync(full).isFile() ? full : null;
}

/**
 * The routes safe to serve to anyone. A route with no `visibility` is internal,
 * so forgetting to classify a new route keeps it private rather than
 * publishing it by accident.
 */
export function publicRoutes(routes: Route[]): Route[] {
  return routes.filter((r) => r.visibility === 'public');
}

export function createApi(routes: Route[], options: ApiOptions = {}): Server {
  return createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      const started = Date.now();
      const url = new URL(req.url ?? '/', 'http://localhost');
      const query: Record<string, string> = {};
      url.searchParams.forEach((v, k) => {
        query[k] = v;
      });

      const route = routes.find((r) => r.method === req.method && r.path === url.pathname);
      let reply: ApiReply;

      // A static file answers before the 404, so the API and the page it
      // serves live in one process and one port.
      if (!route && req.method === 'GET' && options.staticDir) {
        const file = staticPathFor(options.staticDir, url.pathname);
        if (file) {
          const body = readFileSync(file);
          res.writeHead(200, {
            'content-type': CONTENT_TYPES[extname(file).toLowerCase()] ?? 'application/octet-stream',
            'x-response-time-ms': String(Date.now() - started),
            'cache-control': 'no-cache',
          });
          res.end(body);
          return;
        }
      }

      if (!route) {
        reply =
          url.pathname === '/' && !options.staticDir
            ? {
                status: 200,
                body: {
                  service: 'scout',
                  at: nowIso(),
                  routes: routes.map((r) => ({
                    method: r.method, path: r.path, description: r.description,
                  })),
                },
              }
            : { status: 404, body: { error: 'not_found', message: `no route ${req.method} ${url.pathname}` } };
      } else {
        try {
          reply = await route.handler({
            method: req.method ?? 'GET',
            path: url.pathname,
            query,
            body: req.method === 'POST' ? await readBody(req) : null,
          });
        } catch (cause) {
          reply = {
            status: 500,
            body: { error: 'internal', message: cause instanceof Error ? cause.message : String(cause) },
          };
        }
      }

      const payload = JSON.stringify(reply.body ?? null, null, 2);
      res.writeHead(reply.status, {
        'content-type': 'application/json; charset=utf-8',
        'x-response-time-ms': String(Date.now() - started),
        ...(reply.headers ?? {}),
      });
      res.end(payload);
    })();
  });
}

export function listen(server: Server, port: number): Promise<number> {
  return new Promise((resolve) => {
    server.listen(port, () => {
      const address = server.address();
      resolve(typeof address === 'object' && address ? address.port : port);
    });
  });
}
