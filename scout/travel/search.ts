/**
 * Search over the travel graph.
 *
 * The graph held 250 countries, 3,985 administrative regions and 85,925
 * airports and none of it was reachable over HTTP: the API served health,
 * recommendations and attribution, and nothing that let anyone read the data
 * itself. These are the queries that make the asset visible.
 *
 * Every row that leaves here carries where it came from. A coordinate that is
 * a city centroid says so rather than passing itself off as a venue, because
 * the difference decides whether "2km away" means anything.
 */

import type { Db } from '../db/index.ts';

/** What kind of thing a search hit is. Ordered by how specific it is. */
export const HIT_KINDS = ['airport', 'city', 'admin_region', 'country'] as const;
export type HitKind = (typeof HIT_KINDS)[number];

export interface SearchHit {
  kind: HitKind;
  id: string;
  name: string;
  /** Human-readable place in the hierarchy: "England, United Kingdom". */
  context: string;
  /** IATA/ICAO/ident for an airport, ISO code for a country or region. */
  code: string | null;
  lat: number | null;
  lon: number | null;
  /** How exactly the coordinate locates the thing, where that is known. */
  precision: 'venue' | 'city' | null;
}

export interface SearchResult {
  query: string;
  hits: SearchHit[];
  /** Hits found before the limit was applied, per kind. */
  counts: Record<HitKind, number>;
  truncated: boolean;
}

const num = (v: unknown): number | null => {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

export function search(db: Db, rawQuery: string, limit = 25): SearchResult {
  const q = rawQuery.trim();
  const counts: Record<HitKind, number> = { airport: 0, city: 0, admin_region: 0, country: 0 };
  if (q.length === 0) return { query: q, hits: [], counts, truncated: false };

  const like = `%${q}%`;
  const prefix = `${q}%`;
  const hits: SearchHit[] = [];

  // Airports: code match beats name match, and a scheduled-service airport
  // beats an airstrip, because that is what someone searching a code wants.
  for (const r of db.all<Record<string, unknown>>(
    `SELECT a.id, a.name, a.iata, a.icao, a.ident, a.lat, a.lon, a.admin1, a.airport_type,
            a.scheduled_service, c.name AS country
       FROM airports a LEFT JOIN countries c ON c.id = a.country_id
      WHERE UPPER(a.iata) = UPPER(?) OR UPPER(a.icao) = UPPER(?) OR UPPER(a.ident) = UPPER(?)
         OR a.name LIKE ? COLLATE NOCASE
      ORDER BY CASE WHEN UPPER(COALESCE(a.iata, a.icao, a.ident)) = UPPER(?) THEN 0
                    WHEN a.name LIKE ? COLLATE NOCASE THEN 1 ELSE 2 END,
               a.scheduled_service DESC,
               CASE a.airport_type WHEN 'large_airport' THEN 0 WHEN 'medium_airport' THEN 1 ELSE 2 END,
               a.name
      LIMIT ?`,
    q, q, q, like, q, prefix, limit,
  )) {
    hits.push({
      kind: 'airport',
      id: String(r.id),
      name: String(r.name),
      context: [r.admin1, r.country].filter(Boolean).join(', '),
      code: (r.iata as string) ?? (r.icao as string) ?? (r.ident as string) ?? null,
      lat: num(r.lat), lon: num(r.lon),
      // An airport coordinate from OurAirports is the field itself.
      precision: 'venue',
    });
  }

  for (const r of db.all<Record<string, unknown>>(
    `SELECT ci.id, ci.name, ci.admin1, ci.lat, ci.lon, ci.population, co.name AS country
       FROM cities ci LEFT JOIN countries co ON co.id = ci.country_id
      WHERE ci.name LIKE ? COLLATE NOCASE
      ORDER BY CASE WHEN ci.name LIKE ? COLLATE NOCASE THEN 0 ELSE 1 END,
               COALESCE(ci.population, 0) DESC, ci.name
      LIMIT ?`,
    like, prefix, limit,
  )) {
    hits.push({
      kind: 'city',
      id: String(r.id),
      name: String(r.name),
      context: [r.admin1, r.country].filter(Boolean).join(', '),
      code: null,
      lat: num(r.lat), lon: num(r.lon),
      precision: 'city',
    });
  }

  for (const r of db.all<Record<string, unknown>>(
    `SELECT ar.id, ar.code, ar.name, ar.continent, co.name AS country
       FROM admin_regions ar LEFT JOIN countries co ON co.iso2 = ar.country_iso2
      WHERE ar.name LIKE ? COLLATE NOCASE OR UPPER(ar.code) = UPPER(?)
      ORDER BY CASE WHEN UPPER(ar.code) = UPPER(?) THEN 0
                    WHEN ar.name LIKE ? COLLATE NOCASE THEN 1 ELSE 2 END, ar.name
      LIMIT ?`,
    like, q, q, prefix, limit,
  )) {
    hits.push({
      kind: 'admin_region',
      id: String(r.id),
      name: String(r.name),
      context: String(r.country ?? r.continent ?? ''),
      code: String(r.code),
      // An administrative region has an extent, not a point.
      lat: null, lon: null, precision: null,
    });
  }

  for (const r of db.all<Record<string, unknown>>(
    `SELECT id, iso2, iso3, name, region_code
       FROM countries
      WHERE name LIKE ? COLLATE NOCASE OR UPPER(iso2) = UPPER(?) OR UPPER(iso3) = UPPER(?)
      ORDER BY CASE WHEN UPPER(iso2) = UPPER(?) OR UPPER(iso3) = UPPER(?) THEN 0
                    WHEN name LIKE ? COLLATE NOCASE THEN 1 ELSE 2 END, name
      LIMIT ?`,
    like, q, q, q, q, prefix, limit,
  )) {
    hits.push({
      kind: 'country',
      id: String(r.id),
      name: String(r.name),
      context: String(r.region_code ?? ''),
      code: String(r.iso2),
      lat: null, lon: null, precision: null,
    });
  }

  for (const hit of hits) counts[hit.kind] += 1;
  const ordered = HIT_KINDS.flatMap((kind) => hits.filter((h) => h.kind === kind));
  return {
    query: q,
    hits: ordered.slice(0, limit),
    counts,
    truncated: ordered.length > limit,
  };
}

export interface AirportDetail {
  id: string;
  ident: string | null;
  iata: string | null;
  icao: string | null;
  name: string;
  type: string | null;
  kind: string;
  lat: number | null;
  lon: number | null;
  elevationFt: number | null;
  scheduledService: boolean | null;
  country: { iso2: string; name: string; regionCode: string } | null;
  adminRegion: { code: string; name: string } | null;
  city: string | null;
  links: { home: string | null; wikipedia: string | null };
  runways: {
    length_ft: number | null; width_ft: number | null; surface: string | null;
    lighted: boolean | null; closed: boolean | null; le_ident: string | null; he_ident: string | null;
  }[];
  frequencies: { type: string | null; description: string | null; mhz: number | null }[];
  navaids: { ident: string; name: string; type: string | null; khz: number | null }[];
  /** The longest usable runway, which is what decides what can land. */
  longestRunwayFt: number | null;
}

/** One airport by IATA, ICAO or OurAirports ident, with everything attached to it. */
export function airportDetail(db: Db, code: string): AirportDetail | null {
  const key = code.trim();
  if (!key) return null;
  const a = db.get<Record<string, unknown>>(
    `SELECT a.*, co.iso2, co.name AS country_name, co.region_code, ci.name AS city_name
       FROM airports a
       LEFT JOIN countries co ON co.id = a.country_id
       LEFT JOIN cities ci ON ci.id = a.city_id
      WHERE UPPER(a.iata) = UPPER(?) OR UPPER(a.icao) = UPPER(?) OR UPPER(a.ident) = UPPER(?)
      ORDER BY CASE WHEN UPPER(a.iata) = UPPER(?) THEN 0 ELSE 1 END
      LIMIT 1`,
    key, key, key, key,
  );
  if (!a) return null;

  const region = a.iso_region
    ? db.get<{ code: string; name: string }>(
        'SELECT code, name FROM admin_regions WHERE code = ?', String(a.iso_region))
    : undefined;

  const runways = db.all<Record<string, unknown>>(
    `SELECT length_ft, width_ft, surface, lighted, closed, le_ident, he_ident
       FROM runways WHERE airport_id = ? ORDER BY COALESCE(length_ft, 0) DESC`, String(a.id),
  ).map((r) => ({
    length_ft: num(r.length_ft), width_ft: num(r.width_ft),
    surface: (r.surface as string) ?? null,
    lighted: r.lighted === null ? null : Number(r.lighted) === 1,
    closed: r.closed === null ? null : Number(r.closed) === 1,
    le_ident: (r.le_ident as string) ?? null, he_ident: (r.he_ident as string) ?? null,
  }));

  const frequencies = db.all<Record<string, unknown>>(
    `SELECT frequency_type, description, frequency_mhz
       FROM airport_frequencies WHERE airport_id = ? ORDER BY frequency_type`, String(a.id),
  ).map((r) => ({
    type: (r.frequency_type as string) ?? null,
    description: (r.description as string) ?? null,
    mhz: num(r.frequency_mhz),
  }));

  const navaids = db.all<Record<string, unknown>>(
    `SELECT navaid_ident, name, navaid_type, frequency_khz
       FROM navaids WHERE airport_id = ? ORDER BY navaid_ident`, String(a.id),
  ).map((r) => ({
    ident: String(r.navaid_ident), name: String(r.name),
    type: (r.navaid_type as string) ?? null, khz: num(r.frequency_khz),
  }));

  // Only an open runway counts: a closed one cannot take anything.
  const open = runways.filter((r) => r.closed !== true && r.length_ft !== null);

  return {
    id: String(a.id),
    ident: (a.ident as string) ?? null,
    iata: (a.iata as string) ?? null,
    icao: (a.icao as string) ?? null,
    name: String(a.name),
    type: (a.airport_type as string) ?? null,
    kind: String(a.kind),
    lat: num(a.lat), lon: num(a.lon),
    elevationFt: num(a.elevation_ft),
    scheduledService: a.scheduled_service === null ? null : Number(a.scheduled_service) === 1,
    country: a.iso2
      ? { iso2: String(a.iso2), name: String(a.country_name), regionCode: String(a.region_code) }
      : null,
    adminRegion: region ? { code: region.code, name: region.name } : null,
    city: (a.city_name as string) ?? null,
    links: { home: (a.home_link as string) ?? null, wikipedia: (a.wikipedia_link as string) ?? null },
    runways, frequencies, navaids,
    longestRunwayFt: open.length > 0 ? Math.max(...open.map((r) => r.length_ft ?? 0)) : null,
  };
}

export interface CountryDetail {
  iso2: string;
  iso3: string;
  name: string;
  regionCode: string;
  currency: string | null;
  adminRegions: { code: string; name: string }[];
  airports: { total: number; scheduled: number; byType: Record<string, number> };
  busiestAirports: { code: string | null; name: string; type: string | null; city: string | null }[];
}

export function countryDetail(db: Db, iso: string): CountryDetail | null {
  const key = iso.trim();
  if (!key) return null;
  const c = db.get<Record<string, unknown>>(
    'SELECT * FROM countries WHERE UPPER(iso2) = UPPER(?) OR UPPER(iso3) = UPPER(?)', key, key);
  if (!c) return null;

  const byType: Record<string, number> = {};
  for (const r of db.all<{ airport_type: string; n: number }>(
    'SELECT COALESCE(airport_type, \'unknown\') airport_type, COUNT(*) n FROM airports WHERE country_id = ? GROUP BY 1',
    String(c.id),
  )) byType[r.airport_type] = Number(r.n);

  return {
    iso2: String(c.iso2), iso3: String(c.iso3), name: String(c.name),
    regionCode: String(c.region_code), currency: (c.currency as string) ?? null,
    adminRegions: db.all<{ code: string; name: string }>(
      'SELECT code, name FROM admin_regions WHERE country_iso2 = ? ORDER BY name', String(c.iso2)),
    airports: {
      total: Object.values(byType).reduce((a, b) => a + b, 0),
      scheduled: Number(db.get<{ n: number }>(
        'SELECT COUNT(*) n FROM airports WHERE country_id = ? AND scheduled_service = 1', String(c.id))?.n ?? 0),
      byType,
    },
    busiestAirports: db.all<Record<string, unknown>>(
      `SELECT a.iata, a.icao, a.ident, a.name, a.airport_type, ci.name AS city
         FROM airports a LEFT JOIN cities ci ON ci.id = a.city_id
        WHERE a.country_id = ?
        ORDER BY CASE a.airport_type WHEN 'large_airport' THEN 0 WHEN 'medium_airport' THEN 1 ELSE 2 END,
                 a.scheduled_service DESC, a.name
        LIMIT 10`, String(c.id),
    ).map((r) => ({
      code: (r.iata as string) ?? (r.icao as string) ?? (r.ident as string) ?? null,
      name: String(r.name), type: (r.airport_type as string) ?? null,
      city: (r.city as string) ?? null,
    })),
  };
}

/** What the graph currently holds, for the front end to show rather than claim. */
export function graphStats(db: Db): Record<string, number> {
  const count = (t: string): number =>
    Number(db.get<{ n: number }>(`SELECT COUNT(*) n FROM ${t}`)?.n ?? 0);
  return {
    countries: count('countries'), adminRegions: count('admin_regions'),
    cities: count('cities'), airports: count('airports'),
    runways: count('runways'), frequencies: count('airport_frequencies'),
    navaids: count('navaids'),
  };
}
