import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  loadTaiwanData,
  normalizeGeneration,
  normalizeReservoirs,
  normalizeSupply,
  normalizeTyphoons,
  normalizeUV,
} from '../api/taiwan/_sources.ts';
import tdxHandler from '../api/taiwan/tdx.ts';
import { parseFlights, parseHighway, parseTHSR } from '../api/taiwan/_tdx.ts';
import { formatWindDirection } from '../src/services/taiwan/wind.ts';

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });

describe('Taiwan source normalisation', () => {
  it('drops subtotals and storage charging from Taipower units', () => {
    const row = (type: string, name: string, cap: string, gen: string) =>
      ({ '機組類型': type, '機組名稱': name, '裝置容量(MW)': cap, '淨發電量(MW)': gen });
    const units = normalizeGeneration({ aaData: [
      row('燃氣', '大潭CC#1', '1,742.7', '679.5'),
      row('風力', '沃四風(註10)', '-', '266.5'),
      row('風力', '小計(註5)', '4187.1(6.807%)', '4335.4(15.204%)'),
      row('儲能負載(Energy Storage System Load)</b>', '明潭#1', '-', '-120.0'),
    ] });
    assert.deepEqual(units, [
      { type: '燃氣', unit: '大潭CC#1', capacity: 1742.7, generation: 679.5 },
      { type: '風力', unit: '沃四風', capacity: 0, generation: 266.5 },
    ]);
  });

  it('converts Taipower supply figures from 萬瓩 to MW', () => {
    const s = normalizeSupply({ records: [
      { curr_load: '2851.5' },
      { fore_peak_resv_capacity: '437.2', fore_peak_resv_rate: '15.45', fore_peak_resv_indicator: 'G' },
      { real_hr_maxi_sply_capacity: '3274.3' },
    ] });
    assert.deepEqual(s, { currentLoad: 28515, supplyCapacity: 32743, reserveCapacity: 4372, reserveMargin: 15.45, indicator: 'G' });
    assert.throws(() => normalizeSupply({ records: [] }));
  });

  it('uses the latest reservoir reading that has a storage value', () => {
    const r = (t: string, v: string) => ({ reservoiridentifier: '10201', observationtime: t, effectivewaterstoragecapacity: v, waterlevel: '240' });
    const [res, ...rest] = normalizeReservoirs([
      r('2026-12-25T02:00:00', '10263'), r('2026-12-25T01:00:00', '5000'), r('2026-12-25T03:00:00', ''),
      { ...r('2026-12-25T03:00:00', '1'), reservoiridentifier: 'unknown' },
    ]);
    assert.equal(rest.length, 0);
    assert.equal(res.StationName, '石門水庫');
    assert.equal(res.PercentageOfStorage, 50);
  });

  it('skips stations without a UV reading', () => {
    const s = (StationName: string, UVIndex: string) => ({ StationName, WeatherElement: { UVIndex }, GeoInfo: { CountyName: 'X' } });
    assert.deepEqual(normalizeUV([s('A', '0'), s('B', '-99'), s('C', '7.2')]).map(x => [x.sitename, x.uvi]), [['A', '0'], ['C', '7.2']]);
  });

  it('ignores typhoon tracks CWA has stopped updating', () => {
    const track = (DateTime: string) => ({ cwaopendata: { Dataset: { TropicalCyclones: { TropicalCyclone: {
      CwaTyphoonName: '查帕卡',
      AnalysisData: { Fix: [{ DateTime, CoordinateLongitude: '125', CoordinateLatitude: '20', MaxWindSpeed: '35', Pressure: '960' }] },
    } } } } });
    const now = Date.parse('2026-11-11T14:00:00+08:00');
    assert.equal(normalizeTyphoons(track('2026-11-11T08:00:00+08:00'), now)[0]?.name, '查帕卡');
    assert.deepEqual(normalizeTyphoons(track('2026-11-09T08:00:00+08:00'), now), []);
    assert.throws(() => normalizeTyphoons({}));
  });
});

describe('Wind direction', () => {
  it('names the direction and handles CWA special codes', () => {
    assert.equal(formatWindDirection('10.0', 7.4), '北風');
    assert.equal(formatWindDirection('350', 3), '北風');
    assert.equal(formatWindDirection('60.0', 3), '東北風');
    assert.equal(formatWindDirection('990', 3), '風向不定');
    assert.equal(formatWindDirection('-99', 3), '');
    assert.equal(formatWindDirection('0', 0), '靜風');
  });
});

describe('Taiwan source failures', () => {
  it('reports blocked, plain-text and unconfigured sources as errors', async () => {
    globalThis.fetch = (async () => new Response('', { status: 202 })) as typeof fetch;
    assert.match((await loadTaiwanData('outage')).error, /non-JSON/);
    globalThis.fetch = (async () => new Response('api_key 不存在。')) as typeof fetch;
    assert.match((await loadTaiwanData('aqi', { moenvKey: 'x' })).error, /api_key 不存在/);
    assert.match((await loadTaiwanData('earthquake')).error, /CWA_API_KEY/);
    assert.match((await loadTaiwanData('constructor')).error, /Unknown type/);
  });

  it('keeps API keys out of browser code', () => {
    for (const f of ['src/services/taiwan/index.ts', 'src/services/taiwan/tdx.ts']) {
      assert.doesNotMatch(readFileSync(new URL(`../${f}`, import.meta.url), 'utf-8'), /API_KEY|CLIENT_SECRET|_key=/);
    }
  });
});

describe('TDX parsing', () => {
  it('lists each THSR train once, from its next boarding station', () => {
    const row = (TrainNo: string, StationID: string, DepartureTime: string) => ({
      TrainNo, StationID, DepartureTime, StationName: { Zh_tw: StationID }, EndingStationName: { Zh_tw: '左營' }, StopStations: [],
    });
    const raw = { AvailableSeats: [row('803', '1040', '10:50'), row('803', '1000', '10:00'), row('805', '1000', '11:00')] };
    const at = (time: string) => parseTHSR(raw, Date.parse(`2026-12-25T${time}:00+08:00`)).map(t => `${t.id}@${t.departureTime}`);
    assert.deepEqual(at('09:00'), ['803@10:00', '805@11:00']);
    assert.deepEqual(at('10:30'), ['803@10:50', '805@11:00']);
    assert.deepEqual(at('23:50'), ['803@10:00', '805@11:00']); // next day's list
  });

  it('keeps passenger flights near now, across midnight', () => {
    const f = (FlightNumber: string, ScheduleDepartureTime: string, extra = {}) =>
      ({ AirlineID: 'CI', FlightNumber, DepartureAirportID: 'TPE', ArrivalAirportID: 'NRT', ScheduleDepartureTime, DepartureRemark: '準時ON TIME', IsCargo: false, ...extra });
    const flights = parseFlights([{ AirportID: 'TPE', FIDSArrival: [], FIDSDeparture: [
      f('1', '2026-12-24T23:30'), f('3', '2026-12-26T00:30'), f('2', '2026-12-25T23:40'),
      f('4', '2026-12-26T00:10', { IsCargo: true }), f('5', '2026-12-26T09:00'),
    ] }], Date.parse('2026-12-25T23:50:00+08:00'));
    assert.deepEqual(flights.map(x => x.flightNo), ['CI2', 'CI3']);
    assert.equal(flights[0]?.airline, '中華航空');
    assert.equal(flights[0]?.status, '準時');
  });

  it('names freeway sections', () => {
    const [s] = parseHighway({ LiveTraffics: [{ SectionID: '0001', TravelTime: 53, TravelSpeed: 70, CongestionLevel: '2' }] });
    assert.equal(s?.sectionName, '國道1號(基隆端到基隆)');
    assert.equal(s?.direction, '南向');
    assert.equal(s?.congestionLevel, 2);
  });
});

describe('TDX edge handler', () => {
  it('uses one request per type, shares it, and respects the rate limit', async () => {
    process.env.TDX_CLIENT_ID = 'test-id';
    process.env.TDX_CLIENT_SECRET = 'test-secret';
    const calls: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('/token')) return json({ access_token: 't', expires_in: 86400 });
      calls.push(url);
      if (url.includes('TrainLiveBoard')) return json({ TrainLiveBoards: [{ TrainNo: '123', StationID: '1000', TrainTypeName: { Zh_tw: '自強' }, DelayTime: 2 }] });
      return new Response('{"message":"API rate limit exceeded"}', { status: 429, headers: { 'retry-after': '48' } });
    }) as typeof fetch;
    const get = (type: string) => tdxHandler(new Request(`http://localhost/api/taiwan/tdx?type=${type}`));

    const [first] = await Promise.all([get('tra'), get('tra')]);
    const tra = await first.json();
    assert.equal(tra.vehicles[0].id, '123');
    assert.equal(tra.vehicles[0].station, '臺北');
    assert.equal(calls.length, 1);

    const limited = await get('highway');
    assert.match((await limited.json()).error, /retry in 48s/);
    assert.equal(limited.headers.get('cache-control'), 'no-store');
    await get('flights'); // blocked locally, without another request
    assert.equal(calls.length, 2);
    assert.equal((await (await get('tra')).json()).vehicles.length, 1);
  });
});
