import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  loadTaiwanData,
  normalizeGeneration,
  normalizeReservoirs,
  normalizeSupply,
  normalizeTyphoons,
} from '../api/taiwan/_sources.ts';
import tdxHandler from '../api/taiwan/tdx.ts';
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
    assert.match((await loadTaiwanData('uv', { moenvKey: 'x' })).error, /api_key 不存在/);
    assert.match((await loadTaiwanData('earthquake')).error, /CWA_API_KEY/);
    assert.match((await loadTaiwanData('constructor')).error, /Unknown type/);
  });

  it('keeps API keys out of browser code', () => {
    for (const f of ['src/services/taiwan/index.ts', 'src/services/taiwan/tdx.ts']) {
      assert.doesNotMatch(readFileSync(new URL(`../${f}`, import.meta.url), 'utf-8'), /API_KEY|CLIENT_SECRET|_key=/);
    }
  });
});

describe('TDX edge handler', () => {
  it('serves both TRA and THSR', async () => {
    process.env.TDX_CLIENT_ID = 'test-id';
    process.env.TDX_CLIENT_SECRET = 'test-secret';
    const station = { StationID: '1000', StationPosition: { PositionLon: 121.5, PositionLat: 25 }, StationName: { Zh_tw: '臺北', En: 'Taipei' } };
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('/token')) return json({ access_token: 't' });
      if (url.includes('TRA/Station')) return json({ Stations: [station] });
      if (url.includes('TrainLiveBoard')) return json({ TrainLiveBoards: [{ TrainNo: '123', StationID: '1000', TrainTypeName: { Zh_tw: '自強' }, DelayTime: 2 }] });
      if (url.includes('THSR/Station')) return json([station]);
      if (url.includes('AvailableSeatStatusList')) return json({ AvailableSeats: [{ TrainNo: '803', StopStations: [{ StationID: '1000', StationName: { Zh_tw: '臺北' } }] }] });
      throw new Error(`unexpected ${url}`);
    }) as typeof fetch;
    const get = async (type: string) => (await tdxHandler(new Request(`http://localhost/api/taiwan/tdx?type=${type}`))).json();
    const tra = await get('tra');
    assert.equal(tra.vehicles[0].id, '123');
    assert.equal(tra.vehicles[0].station, '臺北');
    assert.equal((await get('thsr')).trains[0].id, '803');
  });
});
