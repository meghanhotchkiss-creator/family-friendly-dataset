/**
 * Search over the travel graph, and the static serving that puts a page on it.
 *
 * The graph was loaded for months before anything could read it over HTTP, so
 * these tests care most about the cases that make a search feel broken: a code
 * that loses to a substring match, an empty graph, and a path that tries to
 * walk out of the web directory into the database.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { openDb } from '../../scout/db/index.ts';
import type { Db } from '../../scout/db/index.ts';
import { migrate } from '../../scout/db/migrate.ts';
import { ensureRegions, upsertCountry, upsertCity, upsertAirport, upsertAdminRegion, upsertRunway } from '../../scout/db/repo-core.ts';
import { search, airportDetail, countryDetail, graphStats } from '../../scout/travel/search.ts';
import { createApi, listen } from '../../scout/api/server.ts';
import type { Route } from '../../scout/api/server.ts';

function graph(): Db {
  const db = openDb(':memory:');
  migrate(db);
  ensureRegions(db);
  const gb = upsertCountry(db, { iso2: 'GB', iso3: 'GBR', name: 'United Kingdom', regionCode: 'EU', currency: 'GBP' });
  upsertAdminRegion(db, { code: 'GB-ENG', localCode: 'ENG', name: 'England', continent: 'EU',
                          countryIso2: 'GB', countryId: gb, wikipediaLink: null });
  const london = upsertCity(db, { name: 'London', countryId: gb, admin1: 'ENG',
                                  lat: 51.5, lon: -0.12, population: 8961989, timezone: 'Europe/London' });
  upsertAirport(db, {
    id: 'airport:lhr', iata: 'LHR', icao: 'EGLL', name: 'London Heathrow Airport',
    cityId: london, countryId: gb, regionCode: 'EU', lat: 51.4706, lon: -0.4619, kind: 'large',
    ident: 'EGLL', isoRegion: 'GB-ENG', admin1: 'England', airportType: 'large_airport',
    elevationFt: 83, scheduledService: true,
  } as never);
  // A decoy whose NAME contains the query, to prove a code match outranks it.
  upsertAirport(db, {
    id: 'airport:ident-xlhr', iata: null, icao: null, name: 'Lhrberg Airstrip',
    cityId: null, countryId: gb, regionCode: 'EU', lat: 52, lon: -1, kind: 'small',
    ident: 'XLHR', airportType: 'small_airport', scheduledService: false,
  } as never);
  upsertRunway(db, { sourceId: '1', airportIdent: 'EGLL', airportId: 'airport:lhr',
    lengthFt: 12799, widthFt: 164, surface: 'ASP', lighted: true, closed: false,
    leIdent: '09L', heIdent: '27R' });
  upsertRunway(db, { sourceId: '2', airportIdent: 'EGLL', airportId: 'airport:lhr',
    lengthFt: 20000, widthFt: 164, surface: 'ASP', lighted: true, closed: true,
    leIdent: '05', heIdent: '23' });
  return db;
}

test('an exact code match outranks a name that merely contains the query', () => {
  const db = graph();
  try {
    const r = search(db, 'LHR');
    const airports = r.hits.filter((h) => h.kind === 'airport');
    assert.equal(airports.length, 2, 'both the code match and the decoy should be found');
    assert.equal(airports[0]?.code, 'LHR', 'Heathrow must come first, not Lhrberg Airstrip');
  } finally { db.close(); }
});

test('results are grouped most specific first', () => {
  const db = graph();
  try {
    const kinds = search(db, 'London').hits.map((h) => h.kind);
    // An airport before the city it serves: searching a place usually means
    // "how do I get there", and the city row is the coarser answer.
    assert.ok(kinds.indexOf('airport') < kinds.indexOf('city'), kinds.join(','));
  } finally { db.close(); }
});

test('a coordinate says how precisely it locates the thing', () => {
  const db = graph();
  try {
    const hits = search(db, 'London').hits;
    assert.equal(hits.find((h) => h.kind === 'airport')?.precision, 'venue');
    assert.equal(hits.find((h) => h.kind === 'city')?.precision, 'city');
    // A region is an area, so it claims no point at all rather than a centroid.
    const region = search(db, 'England').hits.find((h) => h.kind === 'admin_region');
    assert.equal(region?.lat, null);
    assert.equal(region?.precision, null);
  } finally { db.close(); }
});

test('an empty query returns nothing rather than everything', () => {
  const db = graph();
  try {
    for (const q of ['', '   ']) {
      const r = search(db, q);
      assert.deepEqual(r.hits, []);
      assert.equal(r.truncated, false);
    }
  } finally { db.close(); }
});

test('airport detail carries runways, and the longest excludes a closed one', () => {
  const db = graph();
  try {
    const a = airportDetail(db, 'lhr');   // lowercase: codes are matched case-insensitively
    assert.ok(a);
    assert.equal(a.name, 'London Heathrow Airport');
    assert.equal(a.adminRegion?.name, 'England');
    assert.equal(a.country?.name, 'United Kingdom');
    assert.equal(a.runways.length, 2);
    // The 20,000ft runway is closed, so it cannot be the longest usable one.
    assert.equal(a.longestRunwayFt, 12799);
  } finally { db.close(); }
});

test('an airport can be found by IATA, ICAO or ident', () => {
  const db = graph();
  try {
    for (const code of ['LHR', 'EGLL']) {
      assert.equal(airportDetail(db, code)?.id, 'airport:lhr', `${code} should resolve`);
    }
    assert.equal(airportDetail(db, 'XLHR')?.name, 'Lhrberg Airstrip');
    assert.equal(airportDetail(db, 'NOPE'), null);
    assert.equal(airportDetail(db, '   '), null);
  } finally { db.close(); }
});

test('country detail counts its airports and lists its regions', () => {
  const db = graph();
  try {
    const c = countryDetail(db, 'GB');
    assert.ok(c);
    assert.equal(c.name, 'United Kingdom');
    assert.equal(c.airports.total, 2);
    assert.equal(c.airports.scheduled, 1);
    assert.deepEqual(c.adminRegions.map((r) => r.name), ['England']);
    assert.equal(countryDetail(db, 'GBR')?.iso2, 'GB', 'ISO-3 should resolve too');
    assert.equal(countryDetail(db, 'ZZ'), null);
  } finally { db.close(); }
});

test('an empty graph answers emptily instead of failing', () => {
  const db = openDb(':memory:');
  try {
    migrate(db);
    assert.deepEqual(search(db, 'anything').hits, []);
    assert.equal(airportDetail(db, 'LHR'), null);
    assert.equal(countryDetail(db, 'GB'), null);
    assert.equal(graphStats(db).airports, 0);
  } finally { db.close(); }
});

test('the API serves the page and refuses a path that escapes the web directory', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'scout-web-'));
  writeFileSync(join(dir, 'index.html'), '<!doctype html><title>page</title>');
  // A secret next to the web root: reachable only if the guard is broken.
  mkdirSync(join(dir, 'sub'), { recursive: true });
  writeFileSync(join(dir, 'sub', 'app.js'), 'export const x = 1;');
  writeFileSync(join(dir, '..', 'scout-web-secret.html'), '<!doctype html>SECRET');

  const server = createApi(
    [{ method: 'GET', path: '/api/ping', description: 'ping', handler: () => ({ status: 200, body: { ok: true } }) }],
    { staticDir: dir },
  );
  const port = await listen(server, 0);
  const at = async (p: string): Promise<Response> => fetch(`http://127.0.0.1:${port}${p}`);
  try {
    const index = await at('/');
    assert.equal(index.status, 200);
    assert.match(index.headers.get('content-type') ?? '', /text\/html/);
    assert.match(await index.text(), /<title>page<\/title>/);

    const js = await at('/sub/app.js');
    assert.equal(js.status, 200);
    assert.match(js.headers.get('content-type') ?? '', /javascript/);

    // Routes still win over files, and JSON is still JSON.
    const ping = await at('/api/ping');
    assert.equal(ping.status, 200);
    assert.match(ping.headers.get('content-type') ?? '', /application\/json/);

    for (const escape of ['/../scout-web-secret.html', '/sub/../../scout-web-secret.html']) {
      const r = await at(escape);
      assert.notEqual(r.status, 200, `${escape} must not be served`);
      assert.doesNotMatch(await r.text(), /SECRET/);
    }
    // An extension the server does not serve stays unserved.
    assert.equal((await at('/index.php')).status, 404);
  } finally {
    server.close();
  }
});

test('a route is private unless it says otherwise', async () => {
  const { publicRoutes } = await import('../../scout/api/server.ts');
  const handler = () => ({ status: 200, body: null });
  const routes: Route[] = [
    { visibility: 'public', method: 'GET', path: '/api/search', description: 'd', handler },
    { method: 'GET', path: '/api/command-center', description: 'd', handler },
    { method: 'POST', path: '/signal', description: 'd', handler },
  ];
  const open = publicRoutes(routes).map((r) => r.path);

  // The operational endpoints report quarantine counts and unbuilt roadmap
  // items, and /signal writes. Neither should reach the internet because
  // someone forgot to mark them.
  assert.deepEqual(open, ['/api/search']);
});

test('every route the CLI serves publicly is one that only reads', async () => {
  // A public POST on a published read-only graph would let anyone write to it.
  const source = readFileSync(new URL('../../scout/cli/api-serve.ts', import.meta.url), 'utf8');
  const publicBlocks = source.split("visibility: 'public'").slice(1);
  assert.ok(publicBlocks.length >= 4, `expected several public routes, found ${publicBlocks.length}`);
  for (const block of publicBlocks) {
    const method = /method:\s*'(\w+)'/.exec(block)?.[1];
    assert.equal(method, 'GET', `a public route declares ${method}, which is not read-only`);
  }
});
