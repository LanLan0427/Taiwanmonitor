/**
 * NCDR hazard alerts, CWA radar and freeway cameras for the Taiwan map.
 */
import type { Feature, FeatureCollection, MultiPolygon } from 'geojson';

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
  areas: string[];
  points: [number, number][];
}

export interface RadarFrame {
  time: string;
  image: string;
  bounds: [number, number, number, number];
}

export interface FreewayCamera {
  id: string;
  url: string;
  lon: number;
  lat: number;
  road: string;
  direction: string;
  mile: string;
  section: string;
}

type TownShapes = FeatureCollection<MultiPolygon, { county: string; town: string }>;

/** What an alert popup shows: one place and every alert in force there. */
export interface AlertPlace {
  name: string;
  level: AlertLevel;
  alerts: HazardAlert[];
}

export type AlertTown = Feature<MultiPolygon, AlertPlace>;
export type AlertPoint = AlertPlace & { position: [number, number] };

export const ALERT_LEVELS: Record<AlertLevel, { rank: number; rgb: [number, number, number]; label: string }> = {
  red: { rank: 3, rgb: [255, 59, 48], label: '紅色' },
  orange: { rank: 2, rgb: [255, 140, 0], label: '橙色' },
  yellow: { rank: 1, rgb: [255, 214, 10], label: '黃色' },
  unknown: { rank: 0, rgb: [160, 160, 160], label: '未分級' },
};

/** null means the source is unavailable, which is not the same as "no alerts". */
async function fetchFeed<T>(type: string, field: string): Promise<T | null> {
  try {
    const res = await fetch(`/api/taiwan/data?type=${type}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    if (data.error || !data[field]) throw new Error(data.error || 'payload incomplete');
    return data[field] as T;
  } catch (e) {
    console.warn(`[Taiwan] ${type} failed:`, e);
    return null;
  }
}

export const fetchHazardAlerts = () => fetchFeed<HazardAlert[]>('alerts', 'alerts');
export const fetchRadarFrame = () => fetchFeed<RadarFrame>('radar', 'radar');
export const fetchFreewayCameras = () => fetchFeed<FreewayCamera[]>('cctv', 'cameras');

let townShapes: Promise<TownShapes> | null = null;

export function fetchTownShapes(): Promise<TownShapes> {
  townShapes ??= fetch('/data/taiwan-towns.json')
    .then(res => {
      if (!res.ok) throw new Error(`Township shapes HTTP ${res.status}`);
      return res.json() as Promise<TownShapes>;
    })
    .catch(e => {
      townShapes = null; // allow a retry
      throw e;
    });
  return townShapes;
}

const highestLevel = (alerts: HazardAlert[]): AlertLevel =>
  alerts.reduce<AlertLevel>((top, a) => (ALERT_LEVELS[a.level].rank > ALERT_LEVELS[top].rank ? a.level : top), 'unknown');

/** Townships with at least one alert. An area may name a township or a whole county. */
export function alertTowns(alerts: HazardAlert[], shapes: TownShapes): AlertTown[] {
  const byArea = new Map<string, HazardAlert[]>();
  for (const alert of alerts) {
    for (const area of new Set(alert.areas.map(a => a.replace(/台/g, '臺')))) {
      byArea.set(area, [...(byArea.get(area) ?? []), alert]);
    }
  }
  return shapes.features.flatMap((shape): AlertTown[] => {
    const { county, town } = shape.properties;
    const found = [...new Set([...(byArea.get(county) ?? []), ...(byArea.get(county + town) ?? [])])];
    if (found.length === 0) return [];
    found.sort((a, b) => ALERT_LEVELS[b.level].rank - ALERT_LEVELS[a.level].rank);
    return [{ ...shape, properties: { name: county + town, level: highestLevel(found), alerts: found } }];
  });
}

export function alertPoints(alerts: HazardAlert[]): AlertPoint[] {
  return alerts.flatMap(a => a.points.map(position => ({
    position,
    name: a.areas[0] ?? a.event,
    level: a.level,
    alerts: [a],
  })));
}

/** "新竹縣 3 處、宜蘭縣大同鄉" instead of a hundred township names. */
export function summarizeAreas(areas: string[]): string {
  const counties = new Map<string, string[]>();
  for (const area of areas) {
    const county = area.match(/^..[縣市]/)?.[0] ?? area;
    counties.set(county, [...(counties.get(county) ?? []), area]);
  }
  return [...counties].map(([county, list]) => (list.length === 1 ? list[0] : `${county} ${list.length} 處`)).join('、');
}
