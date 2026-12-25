/**
 * Taiwan open-data sources, shared by the production edge function (api/taiwan/data.ts)
 * and the Vite dev server (vite.config.ts) so both serve identical payloads.
 *
 * Power, reservoirs, weather, forecast and typhoon tracks use official files that need no key.
 * Earthquakes need a CWA key and AQI needs a MOENV key.
 */
import { RESERVOIR_STATIONS } from './_reservoir-stations';
import { loadAlerts, loadCameras, loadRadar } from './_map-feeds';

export interface TaiwanKeys {
    cwaKey?: string;
    moenvKey?: string;
}

type Json = Record<string, any>;

const CWA_FILES = 'https://cwaopendata.s3.ap-northeast-1.amazonaws.com';
const CWA_API = 'https://opendata.cwa.gov.tw/api/v1/rest/datastore';
const TAIPOWER_FILES = 'https://service.taipower.com.tw/data/opendata/apply/file';
const WRA_RESERVOIR = 'https://opendata.wra.gov.tw/api/v2/2be9044c-6e44-4856-aad5-dd108c2e6679?format=JSON';
const MOENV_API = 'https://data.moenv.gov.tw/api/v2';
// Shared public key with a daily quota; often exhausted. Set MOENV_API_KEY for reliable AQI.
const MOENV_SHARED_KEY = 'e8dd42e6-9b8b-43f8-991e-b3dee723a52d';

const TIMEOUT_MS = 10_000;
const CACHE_TTL = 5 * 60 * 1000;
/** Alerts and radar must be fresh; the camera list rarely changes. */
const CACHE_TTL_BY_TYPE = new Map([
    ['alerts', 60 * 1000],
    ['radar', 2 * 60 * 1000],
    ['cctv', 24 * 60 * 60 * 1000],
]);

export function cacheTtlMs(type: string): number {
    return CACHE_TTL_BY_TYPE.get(type) ?? CACHE_TTL;
}
/** CWA refreshes tracks every 6h while a cyclone exists, then leaves the last file in place. */
const TYPHOON_STALE_MS = 12 * 60 * 60 * 1000;

const cache = new Map<string, { data: Json; ts: number }>();
/** Requests under way, so simultaneous visitors share one upstream call. */
const inFlight = new Map<string, Promise<Json>>();

async function fetchJson(url: string, label: string): Promise<any> {
    const res = await fetch(url, {
        headers: { Accept: 'application/json', 'User-Agent': 'TaiwanMonitor/1.0' },
        signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`${label} HTTP ${res.status}`);
    const text = (await res.text()).replace(/^\uFEFF/, '');
    try {
        return JSON.parse(text);
    } catch {
        // MOENV reports key problems as plain text; blocked sites return HTML or nothing.
        const hint = text.trim() && !text.trim().startsWith('<') ? `: ${text.trim().slice(0, 80)}` : '';
        throw new Error(`${label} returned non-JSON${hint}`);
    }
}

const num = (value: unknown): number => parseFloat(String(value ?? '').replace(/,/g, ''));
const asArray = <T>(value: T | T[] | null | undefined): T[] =>
    value === null || value === undefined ? [] : Array.isArray(value) ? value : [value];

// ─── Taipower ─────────────────────────────────────────────────────────────────

/** Unit rows only: subtotals and storage charging (a load, not generation) are dropped. */
export function normalizeGeneration(raw: Json): Json[] {
    return asArray<Json>(raw?.aaData)
        .map(row => ({
            type: String(row['機組類型'] ?? '').replace(/<[^>]*>/g, '').trim(),
            unit: String(row['機組名稱'] ?? '').replace(/<[^>]*>/g, '').replace(/[(（]註\d+[)）]/g, '').trim(),
            capacity: num(row['裝置容量(MW)']) || 0,
            generation: num(row['淨發電量(MW)']) || 0,
        }))
        .filter(u => u.type && u.unit && !u.unit.startsWith('小計') && !u.type.startsWith('儲能負載'));
}

/** Official load and reserve figures. Source unit is 萬瓩 (10 MW). */
export function normalizeSupply(raw: Json): Json {
    const merged: Json = Object.assign({}, ...asArray<Json>(raw?.records));
    const supply = {
        currentLoad: num(merged.curr_load) * 10,
        supplyCapacity: num(merged.real_hr_maxi_sply_capacity) * 10,
        reserveCapacity: num(merged.fore_peak_resv_capacity) * 10,
        reserveMargin: num(merged.fore_peak_resv_rate),
        indicator: String(merged.fore_peak_resv_indicator || ''),
    };
    if (![supply.currentLoad, supply.supplyCapacity, supply.reserveCapacity, supply.reserveMargin].every(Number.isFinite)) {
        throw new Error('Taipower supply fields missing');
    }
    return supply;
}

async function loadPower(): Promise<Json> {
    const [generation, supply] = await Promise.all([
        fetchJson(`${TAIPOWER_FILES}/d006001/001.json`, 'Taipower generation'),
        fetchJson(`${TAIPOWER_FILES}/d006020/001.json`, 'Taipower supply'),
    ]);
    const units = normalizeGeneration(generation);
    if (units.length === 0) throw new Error('Taipower generation returned no units');
    return { units, supply: normalizeSupply(supply) };
}

async function loadOutage(): Promise<Json> {
    // No open-data replacement exists; this site currently answers automated requests with an empty 202.
    const raw = await fetchJson('https://www.taipower.com.tw/d006/loadGraph/loadGraph/data/powercut.json', 'Taipower outage');
    return { outages: raw?.records ?? raw };
}

// ─── WRA ──────────────────────────────────────────────────────────────────────

/** Latest reading that has a storage value, per reservoir with a known capacity. */
export function normalizeReservoirs(records: Json[]): Json[] {
    const latest = new Map<string, Json>();
    for (const r of asArray(records)) {
        if (!Number.isFinite(num(r.effectivewaterstoragecapacity))) continue;
        const id = String(r.reservoiridentifier);
        const seen = latest.get(id);
        if (!seen || String(r.observationtime) > String(seen.observationtime)) latest.set(id, r);
    }
    const out: Json[] = [];
    for (const [id, name, capacity, lon, lat] of RESERVOIR_STATIONS) {
        const r = latest.get(id);
        if (!r) continue;
        const storage = num(r.effectivewaterstoragecapacity);
        out.push({
            StationNo: id,
            StationName: name,
            Longitude: lon,
            Latitude: lat,
            Time: r.observationtime,
            WaterHeight: num(r.waterlevel) || 0,
            EffectiveStorage: storage,
            PercentageOfStorage: Math.min(100, (storage / capacity) * 100),
        });
    }
    return out;
}

async function loadReservoirs(): Promise<Json> {
    const reservoirs = normalizeReservoirs(await fetchJson(WRA_RESERVOIR, 'WRA reservoir'));
    if (reservoirs.length === 0) throw new Error('WRA reservoir returned no readings');
    return { reservoirs };
}

// ─── CWA ──────────────────────────────────────────────────────────────────────

async function fetchObservations(): Promise<Json[]> {
    const raw = await fetchJson(`${CWA_FILES}/Observation/O-A0003-001.json`, 'CWA weather');
    const stations = asArray(raw?.cwaopendata?.dataset?.Station);
    if (stations.length === 0) throw new Error('CWA weather returned no stations');
    return stations;
}

async function loadWeather(): Promise<Json> {
    return { stations: await fetchObservations() };
}

/** Stations with a UV sensor; CWA marks a missing reading with -99. */
export function normalizeUV(stations: Json[]): Json[] {
    return stations
        .filter(s => num(s.WeatherElement?.UVIndex) >= 0)
        .map(s => ({
            sitename: s.StationName,
            county: s.GeoInfo?.CountyName ?? '',
            uvi: String(s.WeatherElement.UVIndex),
            publishtime: s.ObsTime?.DateTime ?? '',
        }));
}

async function loadUV(): Promise<Json> {
    // MOENV's UV feed republishes these CWA readings, but was over a day behind when checked.
    const stations = normalizeUV(await fetchObservations());
    if (stations.length === 0) throw new Error('CWA UV returned no readings');
    return { stations };
}

async function loadForecast(): Promise<Json> {
    const raw = await fetchJson(`${CWA_FILES}/Forecast/F-C0032-001.json`, 'CWA forecast');
    const locations = asArray(raw?.cwaopendata?.dataset?.location);
    if (locations.length === 0) throw new Error('CWA forecast returned no locations');
    return { locations };
}

/** Cyclones whose latest analysed position is recent, nearest to Taiwan first. */
export function normalizeTyphoons(raw: Json, now = Date.now()): Json[] {
    const dataset = raw?.cwaopendata?.Dataset;
    if (!dataset) throw new Error('CWA typhoon format not recognised');
    const distance = (t: Json) => Math.hypot(t.lat - 23.7, t.lon - 121);
    return asArray<Json>(dataset.TropicalCyclones?.TropicalCyclone)
        .map(t => {
            const fixes = asArray<Json>(t.AnalysisData?.Fix);
            const fix = fixes.reduce<Json | null>(
                (a, b) => (!a || Date.parse(b.DateTime) > Date.parse(a.DateTime) ? b : a), null);
            return {
                name: String(t.CwaTyphoonName || t.TyphoonName || (t.CwaTdNo ? `熱帶性低氣壓 TD${t.CwaTdNo}` : '')),
                time: String(fix?.DateTime ?? ''),
                lat: num(fix?.CoordinateLatitude),
                lon: num(fix?.CoordinateLongitude),
                windSpeed: num(fix?.MaxWindSpeed) || 0,
                pressure: num(fix?.Pressure) || 0,
            };
        })
        .filter(t => now - Date.parse(t.time) <= TYPHOON_STALE_MS && Number.isFinite(t.lat) && Number.isFinite(t.lon))
        .sort((a, b) => distance(a) - distance(b));
}

async function loadTyphoon(): Promise<Json> {
    return { typhoons: normalizeTyphoons(await fetchJson(`${CWA_FILES}/Warning/W-C0034-005.json`, 'CWA typhoon')) };
}

async function loadEarthquakes(cwaKey?: string): Promise<Json> {
    // The key-free CWA catalogue is published monthly, so live reports need the API.
    if (!cwaKey) throw new Error('CWA_API_KEY not configured');
    const key = encodeURIComponent(cwaKey);
    const results = await Promise.allSettled([
        fetchJson(`${CWA_API}/E-A0015-001?Authorization=${key}&limit=10&format=JSON`, 'CWA earthquake'),
        fetchJson(`${CWA_API}/E-A0016-001?Authorization=${key}&limit=5&format=JSON`, 'CWA local earthquake'),
    ]);
    const earthquakes = results.flatMap(r => (r.status === 'fulfilled' ? asArray(r.value?.records?.Earthquake) : []));
    if (earthquakes.length === 0) {
        const failed = results.find((r): r is PromiseRejectedResult => r.status === 'rejected');
        throw failed?.reason ?? new Error('CWA earthquake returned no reports');
    }
    return { earthquakes };
}

// ─── MOENV ────────────────────────────────────────────────────────────────────

async function loadMoenv(dataset: string, sort: string, key: string): Promise<Json> {
    const raw = await fetchJson(
        `${MOENV_API}/${dataset}?api_key=${encodeURIComponent(key)}&limit=100&sort=${sort}%20desc&format=JSON`,
        `MOENV ${dataset}`,
    );
    const stations = Array.isArray(raw) ? raw : asArray(raw?.records);
    if (stations.length === 0) throw new Error(`MOENV ${dataset} returned no records`);
    return { stations };
}

// ─── Entry point ──────────────────────────────────────────────────────────────

/** Never throws: failures come back as `{ error }` and are not cached. */
export async function loadTaiwanData(type: string, keys: TaiwanKeys = {}): Promise<Json> {
    const cached = cache.get(type);
    if (cached && Date.now() - cached.ts < cacheTtlMs(type)) return cached.data;

    const pending = inFlight.get(type);
    if (pending) return pending;
    const request = loadFresh(type, keys).finally(() => inFlight.delete(type));
    inFlight.set(type, request);
    return request;
}

async function loadFresh(type: string, keys: TaiwanKeys): Promise<Json> {
    const loaders = new Map<string, () => Promise<Json>>([
        ['power', loadPower],
        ['outage', loadOutage],
        ['reservoir', loadReservoirs],
        ['weather', loadWeather],
        ['forecast', loadForecast],
        ['typhoon', loadTyphoon],
        ['earthquake', () => loadEarthquakes(keys.cwaKey)],
        ['aqi', () => loadMoenv('aqx_p_432', 'ImportDate', keys.moenvKey || MOENV_SHARED_KEY)],
        ['uv', loadUV],
        ['alerts', () => loadAlerts()],
        ['radar', loadRadar],
        ['cctv', loadCameras],
    ]);

    try {
        const loader = loaders.get(type);
        if (!loader) return { error: `Unknown type: ${type}` };
        const data = { ...(await loader()), updatedAt: new Date().toISOString() };
        cache.set(type, { data, ts: Date.now() });
        return data;
    } catch (e) {
        return { error: e instanceof Error ? e.message : String(e) };
    }
}
