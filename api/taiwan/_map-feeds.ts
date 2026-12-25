/**
 * Map-oriented Taiwan feeds: NCDR hazard alerts, CWA radar and freeway cameras. None needs a key.
 */
import { XMLParser } from 'fast-xml-parser';

type Json = Record<string, any>;

const ALERT_FEED = 'https://alerts.ncdr.nat.gov.tw/JSONAtomFeeds.ashx';
const ALERT_FILES = 'https://alerts.ncdr.nat.gov.tw/Capstorage/';
const CWA_FILES = 'https://cwaopendata.s3.ap-northeast-1.amazonaws.com/';
const CCTV_LIST = 'https://tisvcloud.freeway.gov.tw/history/motc20/CCTV.xml';

const TIMEOUT_MS = 10_000;
/** NCDR answers 429 to feed requests less than 3 seconds apart. */
const ALERT_RETRY_MS = 3_200;
/** Newest alerts whose area details are fetched; the rest are still listed, without a map area. */
const MAX_DETAILS = 80;
const DETAIL_CONCURRENCY = 10;

const xml = new XMLParser({ ignoreAttributes: true, parseTagValue: false, trimValues: true });

const asArray = <T>(value: T | T[] | null | undefined | ''): T[] =>
    value === null || value === undefined || value === '' ? [] : Array.isArray(value) ? value : [value];
const str = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

async function fetchText(url: string, label: string, retryMs = 0): Promise<string> {
    const request = () => fetch(url, {
        headers: { 'User-Agent': 'TaiwanMonitor/1.0' },
        signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    let res = await request();
    if (res.status === 429 && retryMs > 0) {
        await new Promise(resolve => setTimeout(resolve, retryMs));
        res = await request();
    }
    if (!res.ok) throw new Error(`${label} HTTP ${res.status}`);
    return (await res.text()).replace(/^\uFEFF/, '');
}

function parseJson(text: string, label: string): Json {
    try {
        return JSON.parse(text);
    } catch {
        throw new Error(`${label} returned non-JSON`);
    }
}

// ─── NCDR alerts ──────────────────────────────────────────────────────────────

export type AlertLevel = 'red' | 'orange' | 'yellow' | 'unknown';

export interface HazardAlert {
    id: string;
    event: string;
    headline: string;
    description: string;
    instruction: string;
    sender: string;
    level: AlertLevel;
    effective: string;
    expires: string;
    url: string;
    /** Township or county names, e.g. 新竹縣尖石鄉. */
    areas: string[];
    /** [lon, lat] centres, for alerts located by point rather than by township. */
    points: [number, number][];
}

/** The feed writes "2026/12/26 上午 10:00:00" in Taiwan time. Returns '' when unreadable. */
export function parseFeedTime(value: unknown): string {
    const m = str(value).match(/^(\d{4})\/(\d{1,2})\/(\d{1,2})\s*(上午|下午)\s*(\d{1,2}):(\d{2}):(\d{2})$/);
    if (!m) return '';
    const hour = (Number(m[5]) % 12) + (m[4] === '下午' ? 12 : 0);
    const pad = (n: string | number | undefined) => String(n).padStart(2, '0');
    return `${m[1]}-${pad(m[2])}-${pad(m[3])}T${pad(hour)}:${m[6]}:${m[7]}+08:00`;
}

function alertLevel(info: Json): AlertLevel {
    const color = str(asArray<Json>(info.parameter).find(p => p?.valueName === 'alert_color')?.value);
    if (color.includes('紅')) return 'red';
    if (color.includes('橙') || color.includes('橘')) return 'orange';
    if (color.includes('黃')) return 'yellow';
    if (info.severity === 'Extreme') return 'red';
    if (info.severity === 'Severe') return 'orange';
    return info.severity === 'Moderate' || info.severity === 'Minor' ? 'yellow' : 'unknown';
}

/** One alert per CAP <info> block: a warning can cover different areas at different levels. */
export function parseCap(text: string): HazardAlert[] {
    const alert = xml.parse(text)?.alert;
    if (!alert || alert.status !== 'Actual' || alert.msgType === 'Cancel') return [];
    return asArray<Json>(alert.info).map((info, i) => {
        const areas = asArray<Json>(info.area);
        const points = areas.flatMap(a => asArray<string>(a.circle)).flatMap((circle): [number, number][] => {
            const [lat, lon] = str(circle).split(/[\s,]+/).map(Number);
            return Number.isFinite(lat) && Number.isFinite(lon) ? [[lon!, lat!]] : [];
        });
        return {
            id: `${str(alert.identifier)}#${i}`,
            event: str(info.event),
            headline: str(info.headline) || str(info.event),
            description: str(info.description),
            instruction: str(info.instruction),
            sender: str(info.senderName),
            level: alertLevel(info),
            effective: str(info.effective),
            expires: str(info.expires),
            url: str(info.web),
            areas: [...new Set(areas.map(a => str(a.areaDesc)).filter(Boolean))],
            points,
        };
    });
}

function alertFromFeed(entry: Json): HazardAlert {
    const summary = str(entry.summary?.['#text'] ?? entry.summary);
    return {
        id: str(entry.id),
        event: str(entry.title),
        headline: str(entry.title),
        description: summary,
        instruction: '',
        sender: str(entry.author?.name),
        level: 'unknown',
        effective: parseFeedTime(entry.effective),
        expires: parseFeedTime(entry.expires),
        url: '',
        areas: [],
        points: [],
    };
}

/** CAP files never change once issued, so each is fetched once per server instance. */
const capCache = new Map<string, HazardAlert[]>();

async function loadCap(entry: Json): Promise<HazardAlert[]> {
    const id = str(entry.id);
    const cached = capCache.get(id);
    if (cached) return cached;
    const href = str(entry.link?.['@href']);
    if (!href.startsWith(ALERT_FILES)) return [alertFromFeed(entry)];
    try {
        const alerts = parseCap(await fetchText(href, 'NCDR alert'));
        capCache.set(id, alerts);
        return alerts;
    } catch {
        return [alertFromFeed(entry)];
    }
}

export async function loadAlerts(now = Date.now(), retryMs = ALERT_RETRY_MS): Promise<Json> {
    const feed = parseJson(await fetchText(ALERT_FEED, 'NCDR feed', retryMs), 'NCDR feed');
    if (!feed.updated) throw new Error('NCDR feed format not recognised');
    const entries = asArray<Json>(feed.entry)
        .filter(e => e.status === 'Actual' && e.msgType !== 'Cancel')
        .sort((a, b) => (Date.parse(b.updated) || 0) - (Date.parse(a.updated) || 0));

    const current = new Set(entries.map(e => str(e.id)));
    for (const id of capCache.keys()) if (!current.has(id)) capCache.delete(id);

    const detailed: HazardAlert[][] = [];
    for (let i = 0; i < Math.min(entries.length, MAX_DETAILS); i += DETAIL_CONCURRENCY) {
        detailed.push(...await Promise.all(entries.slice(i, Math.min(i + DETAIL_CONCURRENCY, MAX_DETAILS)).map(loadCap)));
    }
    const alerts = [...detailed.flat(), ...entries.slice(MAX_DETAILS).map(alertFromFeed)]
        .filter(a => !(Date.parse(a.expires) <= now));
    return { alerts };
}

// ─── CWA radar ────────────────────────────────────────────────────────────────

export function normalizeRadar(raw: Json): Json {
    const dataset = raw?.cwaopendata?.dataset;
    const params = dataset?.datasetInfo?.parameterSet;
    const range = (value: unknown) => str(value).split('-').map(Number);
    const [west, east] = range(params?.LongitudeRange);
    const [south, north] = range(params?.LatitudeRange);
    const image = str(dataset?.resource?.ProductURL);
    const time = str(dataset?.DateTime);
    if (![west, south, east, north].every(Number.isFinite) || !image.startsWith(CWA_FILES) || !Date.parse(time)) {
        throw new Error('CWA radar format not recognised');
    }
    // The file name never changes, so the time keeps browsers from showing an old image
    return { radar: { time, image: `${image}?t=${Date.parse(time)}`, bounds: [west, south, east, north] } };
}

export async function loadRadar(): Promise<Json> {
    return normalizeRadar(parseJson(await fetchText(`${CWA_FILES}Observation/O-A0058-006.json`, 'CWA radar'), 'CWA radar'));
}

// ─── Freeway cameras ──────────────────────────────────────────────────────────

const DIRECTIONS: Record<string, string> = { N: '北上', S: '南下', E: '東向', W: '西向' };

export function parseCameras(text: string): Json[] {
    return asArray<Json>(xml.parse(text)?.CCTVList?.CCTVs?.CCTV)
        .map(c => ({
            id: str(c.CCTVID),
            url: str(c.VideoStreamURL).replace(/^http:/, 'https:'),
            lon: Number(c.PositionLon),
            lat: Number(c.PositionLat),
            road: str(c.RoadName),
            direction: DIRECTIONS[str(c.RoadDirection)] ?? '',
            mile: str(c.LocationMile),
            section: [str(c.RoadSection?.Start), str(c.RoadSection?.End)].filter(Boolean).join(' → '),
        }))
        .filter(c => c.id && c.lon > 0 && c.lat > 0 && /^https:\/\/cctv[a-z0-9]*\.freeway\.gov\.tw\//.test(c.url));
}

export async function loadCameras(): Promise<Json> {
    const cameras = parseCameras(await fetchText(CCTV_LIST, 'Freeway cameras'));
    if (cameras.length === 0) throw new Error('Freeway cameras returned no records');
    return { cameras };
}
