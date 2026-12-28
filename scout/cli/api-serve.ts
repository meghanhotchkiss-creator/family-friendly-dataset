/**
 * npm run api:serve -- the Recommendation API and health/status endpoints.
 *
 * All the cross-subsystem wiring lives here, so scout/api/server.ts stays a
 * plain HTTP shell and every handler is a thin adapter over one track's
 * exported function.
 */

import { openDb } from '../db/index.ts';
import { createApi, listen, publicRoutes, replyFromResult, type Route } from '../api/server.ts';
import { systemHealth, healthSummaryLine, isHealthy } from '../api/health.ts';
import { commandCenter } from '../api/command-center.ts';
import { recommend } from '../intelligence/scoring.ts';
import { parseIntent } from '../intelligence/intent.ts';
import { recordSignal, buildUserGraph } from '../intelligence/user-graph.ts';
import { listResolutions } from '../intelligence/truth-engine.ts';
import { collectHealth, healthVerdict } from './radar-health.ts';
import { getPlace } from '../db/repo-places.ts';
import { attributionNotice, listRegistered, loadSpecs } from '../sourcemesh/registry.ts';
import { search, airportDetail, countryDetail, graphStats } from '../travel/search.ts';
import { err, ok } from '../contracts/index.ts';
import type { SignalKind, SignalContext } from '../contracts/index.ts';
import { nowIso } from '../runtime/clock.ts';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const db = openDb();
const port = Number(process.env.PORT ?? process.argv.find((a) => a.startsWith('--port='))?.slice(7) ?? 8787);

// Registered source id -> display name, so attribution lines can be matched
// back to the spec that produced them.
const sourceNames = new Map(listRegistered(db).map((s) => [s.sourceId, s.name]));

const routes: Route[] = [
  {
    method: 'GET', path: '/health', description: 'platform health across all subsystems',
    handler: () => {
      const health = systemHealth(db);
      return { status: isHealthy(health) ? 200 : 503, body: health };
    },
  },
  {
    method: 'GET', path: '/health/summary', description: 'one-line health summary',
    handler: () => {
      const health = systemHealth(db);
      return { status: isHealthy(health) ? 200 : 503, body: { summary: healthSummaryLine(health), status: health.status } };
    },
  },
  {
    method: 'GET', path: '/api/command-center', description: 'one operational endpoint: system, providers, data, watch graph, components, blockers',
    handler: () => {
      const cc = commandCenter(db);
      const critical = cc.blockers.filter((b) => b.severity === 'CRITICAL').length;
      return { status: critical > 0 ? 503 : 200, body: cc };
    },
  },
  {
    method: 'GET', path: '/radar/health', description: 'radar scan and verification health',
    handler: () => {
      const health = collectHealth(db);
      const verdict = healthVerdict(health);
      return { status: verdict.healthy ? 200 : 503, body: { verdict, health } };
    },
  },
  {
    method: 'GET', path: '/recommend', description: 'ranked recommendations with explanations',
    handler: (req) => {
      const userId = req.query.user;
      const cityId = req.query.city;
      if (!userId || !cityId) {
        return replyFromResult(err('invalid_input', 'user and city query parameters are required'));
      }
      return replyFromResult(
        recommend(db, {
          userId,
          cityId,
          intent: req.query.intent ?? '',
          limit: req.query.limit ? Number(req.query.limit) : 10,
          exclude: req.query.exclude ? req.query.exclude.split(',').filter(Boolean) : [],
        }),
      );
    },
  },
  {
    method: 'GET', path: '/intent', description: 'parse a free-text intent',
    handler: (req) => ({ status: 200, body: parseIntent(req.query.q ?? '') }),
  },
  {
    method: 'POST', path: '/signal', description: 'record a user signal and relearn preferences',
    handler: (req) => {
      const body = (req.body ?? {}) as {
        userId?: string; placeId?: string; kind?: SignalKind;
        rating?: number | null; context?: SignalContext;
      };
      if (!body.userId || !body.placeId || !body.kind) {
        return replyFromResult(err('invalid_input', 'userId, placeId and kind are required'));
      }
      const recorded = recordSignal(db, {
        userId: body.userId, placeId: body.placeId, kind: body.kind,
        rating: body.rating ?? null, context: body.context ?? {},
      });
      if (!recorded.ok) return replyFromResult(recorded);
      const graph = buildUserGraph(db, body.userId);
      if (!graph.ok) return replyFromResult(graph);
      return {
        status: 201,
        body: { signalId: recorded.value, preferences: graph.value.preferences.length, at: nowIso() },
      };
    },
  },
  {
    method: 'GET', path: '/place', description: 'one place with its truth-layer provenance',
    handler: (req) => {
      const id = req.query.id;
      if (!id) return replyFromResult(err('invalid_input', 'id query parameter is required'));
      const place = getPlace(db, id);
      if (!place) return replyFromResult(err('not_found', `no place ${id}`));
      return replyFromResult(
        ok({
          place,
          provenance: listResolutions(db, id).map((r) => ({
            field: r.field, value: r.value, confidence: r.confidence.value,
            rationale: r.rationale, resolvedAt: r.resolvedAt,
          })),
          // Named, not inlined: the notice is the same for every response, and
          // a consumer that republishes this owes it.
          attribution: '/attribution',
        }),
      );
    },
  },
  {
    visibility: 'public', method: 'GET', path: '/api/search',
    description: 'search airports, cities, administrative regions and countries',
    handler: (req) => {
      const q = (req.query.q ?? '').trim();
      if (!q) {
        return { status: 400, body: { error: 'invalid_input', message: 'pass ?q= to search' } };
      }
      const limit = Math.min(Math.max(Number(req.query.limit ?? 25) || 25, 1), 100);
      return { status: 200, body: search(db, q, limit) };
    },
  },
  {
    visibility: 'public', method: 'GET', path: '/api/airport',
    description: 'one airport by IATA, ICAO or ident, with runways, frequencies and navaids',
    handler: (req) => {
      const code = (req.query.code ?? '').trim();
      if (!code) {
        return { status: 400, body: { error: 'invalid_input', message: 'pass ?code= (IATA, ICAO or ident)' } };
      }
      const found = airportDetail(db, code);
      return found
        ? { status: 200, body: found }
        : { status: 404, body: { error: 'not_found', message: `no airport matches ${code}` } };
    },
  },
  {
    visibility: 'public', method: 'GET', path: '/api/country',
    description: 'one country with its administrative regions and airport counts',
    handler: (req) => {
      const iso = (req.query.iso ?? '').trim();
      if (!iso) {
        return { status: 400, body: { error: 'invalid_input', message: 'pass ?iso= (ISO-2 or ISO-3)' } };
      }
      const found = countryDetail(db, iso);
      return found
        ? { status: 200, body: found }
        : { status: 404, body: { error: 'not_found', message: `no country matches ${iso}` } };
    },
  },
  {
    visibility: 'public', method: 'GET', path: '/api/stats',
    description: 'what the travel graph currently holds',
    handler: () => {
      // The `_demo-*` specs are deliberately broken teaching examples that ship
      // no data. Crediting one as a source tells a visitor we serve data we do
      // not, so the public credits list only names specs that really load.
      const shipped = new Set(loadSpecs().map((spec) => spec.id));
      const notice = attributionNotice(db);
      const keep = (lines: string[]): string[] =>
        lines.filter((line) => [...shipped].some((id) => sourceNames.get(id) !== undefined
          && line.startsWith(sourceNames.get(id) as string)));
      return {
        status: 200,
        body: {
          at: nowIso(),
          counts: graphStats(db),
          attribution: { required: keep(notice.required), notRedistributable: keep(notice.notRedistributable) },
        },
      };
    },
  },
  {
    visibility: 'public', method: 'GET', path: '/attribution', description: 'the credit every consumer of this data owes, and to whom',
    handler: () => {
      // The licences are not decoration. ODbL and CC BY both require the notice
      // to travel with the data, and until now it existed only in a CLI command
      // nobody serving the API would ever run.
      const notice = attributionNotice(db);
      return replyFromResult(
        ok({
          required: notice.required,
          notRedistributable: notice.notRedistributable,
          sources: listRegistered(db).map((s) => ({
            sourceId: s.sourceId, name: s.name, license: s.license,
            attribution: s.attribution, shareAlike: s.shareAlike,
            redistribution: s.redistribution, cacheDays: s.cacheDays,
          })),
        }),
      );
    },
  },
];

// The page and the API it calls are served by one process on one port, so
// there is no second thing to start and no cross-origin story to get wrong.
const webDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'web');

/**
 * SCOUT_PUBLIC_ONLY drops every route that is not marked public, for a
 * deployment anyone can reach. What remains is the travel graph, the
 * attribution the licences require, and a liveness check thin enough to be
 * worth serving to the world -- the full health payload names providers and
 * open incidents, so it stays behind the flag.
 */
const publicOnly = ['1', 'true', 'yes'].includes((process.env.SCOUT_PUBLIC_ONLY ?? '').toLowerCase());
const served: Route[] = publicOnly
  ? [
      ...publicRoutes(routes),
      {
        visibility: 'public', method: 'GET', path: '/health',
        description: 'liveness only',
        handler: () => {
          const health = systemHealth(db);
          return { status: isHealthy(health) ? 200 : 503, body: { status: health.status } };
        },
      },
    ]
  : routes;

const server = createApi(served, { staticDir: webDir });
const bound = await listen(server, port);
console.log(`scout api listening on http://127.0.0.1:${bound}`);
console.log(healthSummaryLine(systemHealth(db)));
console.log(publicOnly ? '  SCOUT_PUBLIC_ONLY: serving the public routes only' : '  serving all routes, including operational ones');
for (const route of served) console.log(`  ${route.method.padEnd(4)} ${route.path.padEnd(18)} ${route.description}`);
