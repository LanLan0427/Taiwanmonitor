import { createCircuitBreaker } from '../../utils/circuit-breaker';

export interface TDXVehicle {
    id: string;         // Train number
    line: string;       // TRA, HSR, etc.
    type: string;       // Local Train, Tze-Chiang, etc.
    delay: number;      // Minutes late
    station: string;    // Nearest station
    direction: number;  // 0: forward, 1: reverse
    status: number;     // 0: incoming, 1: stopped, 2: departed
    lat: number;
    lon: number;
    updated: string;
}

export interface THSRTrain {
    id: string;
    direction: number;
    departureTime: string; // HH:MM at originStation
    originStation: string;
    destStation: string;
    seatStatus: Array<{
        station: string;
        stationId: string;
        standard: string;  // 'O' = available, 'X' = full
        business: string;
    }>;
    lat: number;
    lon: number;
}

export interface TaiwanFlight {
    flightNo: string;
    airline: string;
    airport: string;       // TPE, TSA, KHH
    direction: string;     // arrival, departure
    origin: string;
    destination: string;
    scheduledTime: string;
    actualTime: string;
    estimatedTime: string;
    terminal: string;
    gate: string;
    status: string;
}

export interface HighwaySection {
    sectionId: string;
    sectionName: string;
    direction: string;
    travelTime: number;
    travelSpeed: number;
    congestionLevel: number;  // TDX level: 1 free-flowing to 5 jammed, -1 closed, 0 unknown
}

// ─── Circuit Breakers ─────────────────────────────────────────────

const tdxBreaker = createCircuitBreaker<TDXVehicle[]>({
    name: 'tdx',
    maxFailures: 3,
    cooldownMs: 15000,
    cacheTtlMs: 0, // the proxy caches; a second cache here would show old positions
});

const thsrBreaker = createCircuitBreaker<THSRTrain[]>({
    name: 'tdx-thsr',
    maxFailures: 3,
    cooldownMs: 15000,
    cacheTtlMs: 0, // the proxy caches; a second cache here would show old positions
});

const flightBreaker = createCircuitBreaker<TaiwanFlight[]>({
    name: 'tdx-flights',
    maxFailures: 3,
    cooldownMs: 15000,
    cacheTtlMs: 0, // the proxy caches; a second cache here would show old positions
});

const highwayBreaker = createCircuitBreaker<HighwaySection[]>({
    name: 'tdx-highway',
    maxFailures: 3,
    cooldownMs: 15000,
    cacheTtlMs: 0, // the proxy caches; a second cache here would show old positions
});

// ─── Fetch Functions ──────────────────────────────────────────────

async function fetchTdx<T>(type: string, field: string): Promise<T[]> {
    const res = await fetch(`/api/taiwan/tdx?type=${type}`);
    if (!res.ok) throw new Error(`TDX ${type} HTTP error ${res.status}`);
    const data = await res.json();
    if (data.error || !Array.isArray(data[field])) throw new Error(data.error || `TDX ${type} payload incomplete`);
    return data[field];
}

export async function fetchTRAVehicles(): Promise<TDXVehicle[]> {
    return tdxBreaker.execute(() => fetchTdx<TDXVehicle>('tra', 'vehicles'), []);
}

export async function fetchTHSRTrains(): Promise<THSRTrain[]> {
    return thsrBreaker.execute(() => fetchTdx<THSRTrain>('thsr', 'trains'), []);
}

export async function fetchTaiwanFlights(): Promise<TaiwanFlight[]> {
    return flightBreaker.execute(() => fetchTdx<TaiwanFlight>('flights', 'flights'), []);
}

export async function fetchHighwayTraffic(): Promise<HighwaySection[]> {
    return highwayBreaker.execute(() => fetchTdx<HighwaySection>('highway', 'sections'), []);
}
