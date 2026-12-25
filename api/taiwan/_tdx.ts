/**
 * TDX (Transport Data eXchange) client, shared by api/taiwan/tdx.ts and the Vite dev server.
 *
 * Free TDX accounts get 5 requests per minute, so each data type costs one request, results are
 * cached, and names and coordinates come from the bundled reference tables.
 */
import { AIRLINE_NAMES, AIRPORT_NAMES, FREEWAY_SECTIONS, THSR_STATIONS, TRA_STATIONS } from './_tdx-reference';

type Json = Record<string, any>;

export interface TdxCredentials {
    clientId?: string;
    clientSecret?: string;
}

const TOKEN_URL = 'https://tdx.transportdata.tw/auth/realms/TDXConnect/protocol/openid-connect/token';
const API = 'https://tdx.transportdata.tw/api/basic';
const TIMEOUT_MS = 15_000;
const MINUTE = 60_000;
/** Older data is worse than none for live traffic. */
const MAX_STALE_MS = 15 * MINUTE;
const FLIGHT_AIRPORTS = ['TPE', 'TSA', 'KHH'];

const cache = new Map<string, { data: Json; ts: number }>();
const inFlight = new Map<string, Promise<Json>>();
let token: { value: string; expires: number } | null = null;
let blockedUntil = 0;

const asArray = (value: any): Json[] => (Array.isArray(value) ? value : []);

/** 'YYYY-MM-DDTHH:MM' in Taiwan, the format TDX uses, so times compare as strings. */
const taipeiTime = (ms: number): string => new Date(ms + 8 * 60 * MINUTE).toISOString().slice(0, 16);

async function getToken({ clientId, clientSecret }: TdxCredentials): Promise<string> {
    if (token && Date.now() < token.expires) return token.value;
    if (!clientId || !clientSecret) throw new Error('TDX_CLIENT_ID / TDX_CLIENT_SECRET not configured');
    const res = await fetch(TOKEN_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'client_credentials', client_id: clientId, client_secret: clientSecret }).toString(),
        signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`TDX sign-in HTTP ${res.status}`);
    const data = await res.json() as Json;
    if (!data.access_token) throw new Error('TDX sign-in returned no token');
    token = { value: data.access_token, expires: Date.now() + ((Number(data.expires_in) || 3600) - 300) * 1000 };
    return token.value;
}

async function tdxGet(path: string, credentials: TdxCredentials): Promise<any> {
    const wait = blockedUntil - Date.now();
    if (wait > 0) throw new Error(`TDX rate limit, retry in ${Math.ceil(wait / 1000)}s`);
    const res = await fetch(`${API}/${path}${path.includes('?') ? '&' : '?'}$format=JSON`, {
        headers: { Authorization: `Bearer ${await getToken(credentials)}` },
        signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (res.status === 429) {
        const seconds = Number(res.headers.get('retry-after') ?? res.headers.get('ratelimit-reset')) || 60;
        blockedUntil = Date.now() + seconds * 1000;
        throw new Error(`TDX rate limit, retry in ${seconds}s`);
    }
    if (res.status === 401) token = null;
    if (!res.ok) throw new Error(`TDX HTTP ${res.status}`);
    return res.json();
}

export function parseTRA(raw: Json): Json[] {
    return asArray(raw?.TrainLiveBoards).flatMap(lb => {
        const station = TRA_STATIONS[lb.StationID];
        if (!station) return [];
        return [{
            id: lb.TrainNo,
            line: 'TRA',
            type: lb.TrainTypeName?.Zh_tw || '火車',
            delay: lb.DelayTime ?? 0,
            station: station[0],
            direction: lb.Direction,
            status: lb.TrainStationStatus,
            lat: station[1],
            lon: station[2],
            updated: lb.UpdateTime,
        }];
    });
}

/**
 * TDX lists each train once per boarding station. Keep one entry per train, from its next boarding
 * station. After the last departure the list already holds the next day's trains, so keep them all.
 */
export function parseTHSR(raw: Json, now = Date.now()): Json[] {
    const rows = asArray(raw?.AvailableSeats)
        .filter(r => r.TrainNo && r.DepartureTime)
        .sort((a, b) => String(a.DepartureTime).localeCompare(String(b.DepartureTime)));
    const time = taipeiTime(now).slice(11);
    const upcoming = rows.filter(r => r.DepartureTime >= time);
    const trains = new Map<string, Json>();
    for (const r of upcoming.length ? upcoming : rows) {
        if (trains.has(r.TrainNo)) continue;
        const station = THSR_STATIONS[r.StationID];
        trains.set(r.TrainNo, {
            id: r.TrainNo,
            direction: r.Direction ?? 0,
            departureTime: r.DepartureTime,
            originStation: r.StationName?.Zh_tw || '',
            destStation: r.EndingStationName?.Zh_tw || '',
            seatStatus: asArray(r.StopStations).map(s => ({
                station: s.StationName?.Zh_tw || '',
                stationId: s.StationID || '',
                standard: s.StandardSeatStatus ?? '',
                business: s.BusinessSeatStatus ?? '',
            })),
            lat: station?.[1] ?? 0,
            lon: station?.[2] ?? 0,
        });
    }
    return [...trains.values()];
}

/** Passenger flights from one hour ago to six hours ahead, soonest first. TDX returns three days. */
export function parseFlights(raw: any, now = Date.now()): Json[] {
    const from = taipeiTime(now - 60 * MINUTE);
    const to = taipeiTime(now + 6 * 60 * MINUTE);
    const airportName = (id: string) => AIRPORT_NAMES[id] || id || '';
    const flights = asArray(raw).flatMap(board => (['Arrival', 'Departure'] as const).flatMap(kind =>
        asArray(board[`FIDS${kind}`]).filter(f => !f.IsCargo && f.FlightNumber).map(f => ({
            flightNo: `${f.AirlineID ?? ''}${f.FlightNumber}`,
            airline: AIRLINE_NAMES[f.AirlineID] || f.AirlineID || '',
            airport: board.AirportID,
            direction: kind.toLowerCase(),
            origin: airportName(f.DepartureAirportID),
            destination: airportName(f.ArrivalAirportID),
            scheduledTime: f[`Schedule${kind}Time`] || '',
            actualTime: f[`Actual${kind}Time`] || '',
            estimatedTime: f[`Estimated${kind}Time`] || '',
            terminal: f.Terminal || '',
            gate: String(f.Gate ?? '').trim(),
            // "準時ON TIME": keep the Chinese part when there is one
            status: String(f[`${kind}Remark`] ?? '').replace(/([\u4e00-\u9fff])[A-Z][A-Z\s]*$/, '$1'),
        }))));
    const when = (f: Json): string => f.actualTime || f.estimatedTime || f.scheduledTime;
    return flights
        .filter(f => when(f) >= from && when(f) <= to)
        .sort((a, b) => when(a).localeCompare(when(b)));
}

/** TDX freeway levels: 1 = 80+ km/h, 2 = 60-79, 3 = 40-59, 4 = 20-39, 5 = under 20, -1 = closed. */
export function parseHighway(raw: Json): Json[] {
    const compass: Record<string, string> = { N: '北向', S: '南向', E: '東向', W: '西向' };
    return asArray(raw?.LiveTraffics).map(s => {
        const [name, direction] = FREEWAY_SECTIONS[s.SectionID] ?? ['', ''];
        return {
            sectionId: s.SectionID,
            sectionName: name,
            direction: compass[direction] ?? '',
            travelTime: s.TravelTime ?? 0,
            travelSpeed: s.TravelSpeed ?? 0,
            congestionLevel: Number(s.CongestionLevel) || 0,
        };
    });
}

const airportFilter = encodeURIComponent(FLIGHT_AIRPORTS.map(id => `AirportID eq '${id}'`).join(' or '));

const SOURCES = new Map<string, { ttl: number; path: string; parse: (raw: any) => Json }>([
    ['tra', { ttl: MINUTE, path: 'v3/Rail/TRA/TrainLiveBoard', parse: raw => ({ vehicles: parseTRA(raw) }) }],
    ['thsr', { ttl: 5 * MINUTE, path: 'v2/Rail/THSR/AvailableSeatStatusList', parse: raw => ({ trains: parseTHSR(raw) }) }],
    ['flights', { ttl: 3 * MINUTE, path: `v2/Air/FIDS/Airport?$filter=${airportFilter}`, parse: raw => ({ flights: parseFlights(raw) }) }],
    ['highway', { ttl: 2 * MINUTE, path: 'v2/Road/Traffic/Live/Freeway', parse: raw => ({ sections: parseHighway(raw) }) }],
]);

/** Never throws: serves recent data when TDX is unavailable, otherwise `{ error }`. */
export async function loadTdx(type: string, credentials: TdxCredentials): Promise<{ data: Json; maxAge: number }> {
    const source = SOURCES.get(type);
    if (!source) return { data: { error: `Unknown type: ${type}` }, maxAge: 0 };

    const cached = cache.get(type);
    if (cached && Date.now() - cached.ts < source.ttl) return { data: cached.data, maxAge: source.ttl / 1000 };

    try {
        // Simultaneous visitors share one request
        let pending = inFlight.get(type);
        if (!pending) {
            pending = tdxGet(source.path, credentials)
                .then(raw => ({ ...source.parse(raw), updatedAt: new Date().toISOString() }))
                .finally(() => inFlight.delete(type));
            inFlight.set(type, pending);
        }
        const data = await pending;
        cache.set(type, { data, ts: Date.now() });
        return { data, maxAge: source.ttl / 1000 };
    } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        console.warn(`[TDX] ${type}: ${message}`);
        if (cached && Date.now() - cached.ts < MAX_STALE_MS) return { data: cached.data, maxAge: 30 };
        return { data: { error: message }, maxAge: 0 };
    }
}
