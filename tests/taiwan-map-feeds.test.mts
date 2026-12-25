import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { loadAlerts, normalizeRadar, parseCameras, parseCap, parseFeedTime } from '../api/taiwan/_map-feeds.ts';
import { loadTaiwanData } from '../api/taiwan/_sources.ts';
import { alertPoints, alertTowns, summarizeAreas, type HazardAlert } from '../src/services/taiwan/map-feeds.ts';

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

const info = (color: string, area: string) => `<info><event>強風</event><severity>Severe</severity>
  <expires>2026-12-26T23:00:00+08:00</expires><headline>陸上強風特報</headline>
  <parameter><valueName>alert_color</valueName><value>${color}</value></parameter>${area}</info>`;
const cap = (body: string, status = 'Actual', msgType = 'Alert') =>
  `<?xml version="1.0"?><alert xmlns="urn:oasis:names:tc:emergency:cap:1.2"><identifier>A1</identifier><status>${status}</status><msgType>${msgType}</msgType>${body}</alert>`;
const town = (name: string) => `<area><areaDesc>${name}</areaDesc></area>`;

describe('NCDR alerts', () => {
  it('splits a warning into one alert per level', () => {
    const alerts = parseCap(cap(info('橙色', town('澎湖縣望安鄉')) + info('黃色', town('新竹縣尖石鄉') + town('新竹縣五峰鄉'))));
    assert.deepEqual(alerts.map(a => [a.id, a.level, a.areas]), [
      ['A1#0', 'orange', ['澎湖縣望安鄉']],
      ['A1#1', 'yellow', ['新竹縣尖石鄉', '新竹縣五峰鄉']],
    ]);
  });

  it('reads circles as lon/lat and skips tests and cancellations', () => {
    const body = info('紅色', '<area><areaDesc>台14甲線</areaDesc><circle>24.1067,121.1988 10.0</circle></area>');
    assert.deepEqual(parseCap(cap(body))[0]?.points, [[121.1988, 24.1067]]);
    assert.deepEqual(parseCap(cap(body, 'Exercise')), []);
    assert.deepEqual(parseCap(cap(body, 'Actual', 'Cancel')), []);
  });

  it('parses the feed clock around noon and midnight', () => {
    assert.equal(parseFeedTime('2026/12/26 上午 12:05:00'), '2026-12-26T00:05:00+08:00');
    assert.equal(parseFeedTime('2026/12/26 下午 12:05:00'), '2026-12-26T12:05:00+08:00');
    assert.equal(parseFeedTime('2026/1/6 下午 05:00:00'), '2026-01-06T17:00:00+08:00');
    assert.equal(parseFeedTime('soon'), '');
  });

  it('keeps an alert whose details fail, drops expired ones, and only follows NCDR links', async () => {
    const requested: string[] = [];
    const entry = (id: string, expires: string, href: string) => ({
      id, title: '降雨', updated: '2026-12-25T10:00:00+08:00', status: 'Actual', msgType: 'Alert', expires,
      summary: { '#text': '大雨' }, author: { name: '中央氣象署' }, link: { '@href': href },
    });
    globalThis.fetch = (async (url: string) => {
      requested.push(String(url));
      if (!String(url).includes('JSONAtomFeeds')) return new Response('', { status: 500 });
      return new Response(JSON.stringify({ updated: 'x', entry: [
        entry('live', '2026/12/26 下午 05:00:00', 'https://alerts.ncdr.nat.gov.tw/Capstorage/a.cap'),
        entry('old', '2026/12/25 上午 10:00:00', 'https://alerts.ncdr.nat.gov.tw/Capstorage/b.cap'),
        entry('foreign', '2026/12/26 下午 05:00:00', 'https://evil.example/c.cap'),
      ] }));
    }) as typeof fetch;
    const { alerts } = await loadAlerts(Date.parse('2026-12-26T00:00:00+08:00'));
    assert.deepEqual(alerts.map((a: HazardAlert) => a.id), ['live', 'foreign']);
    assert.ok(!requested.some(u => u.includes('evil.example')));
  });

  it('retries once when NCDR says requests are too close together', async () => {
    let calls = 0;
    globalThis.fetch = (async () => (++calls === 1
      ? new Response('{"Warning":"限制存取間隔時間為3秒"}', { status: 429 })
      : new Response('{"updated":"x"}'))) as typeof fetch;
    assert.deepEqual(await loadAlerts(Date.now(), 1), { alerts: [] });
    assert.equal(calls, 2);
  });

  it('shares one upstream request between simultaneous visitors', async () => {
    let calls = 0;
    globalThis.fetch = (async () => { calls++; return new Response('{"updated":"x"}'); }) as typeof fetch;
    const [a, b] = await Promise.all([loadTaiwanData('alerts'), loadTaiwanData('alerts')]);
    assert.equal(calls, 1);
    assert.deepEqual(a, b);
  });

  it('treats a missing feed list as no alerts but a broken feed as an error', async () => {
    globalThis.fetch = (async () => new Response('{"updated":"x"}')) as typeof fetch;
    assert.deepEqual(await loadAlerts(), { alerts: [] });
    globalThis.fetch = (async () => new Response('<html>')) as typeof fetch;
    await assert.rejects(loadAlerts(), /non-JSON/);
  });
});

describe('alert areas on the map', () => {
  const shapes = JSON.parse(readFileSync(new URL('../public/data/taiwan-towns.json', import.meta.url), 'utf8'));
  const alert = (level: HazardAlert['level'], areas: string[], points: [number, number][] = []): HazardAlert => ({
    id: level, event: '', headline: level, description: '', instruction: '', sender: '', level, effective: '', expires: '', url: '', areas, points,
  });

  it('matches townships and whole counties, using the highest level', () => {
    const towns = alertTowns([alert('yellow', ['台東縣']), alert('red', ['臺東縣成功鎮'])], shapes);
    assert.equal(towns.length, 16);
    const chenggong = towns.find(t => t.properties.name === '臺東縣成功鎮');
    assert.equal(chenggong?.properties.level, 'red');
    assert.deepEqual(chenggong?.properties.alerts.map(a => a.level), ['red', 'yellow']);
    assert.deepEqual(alertTowns([alert('red', ['台14甲線'])], shapes), []);
  });

  it('places point alerts and shortens long area lists', () => {
    assert.deepEqual(alertPoints([alert('red', ['台14甲線'], [[121, 24]])]).map(p => [p.name, p.position]), [['台14甲線', [121, 24]]]);
    assert.equal(summarizeAreas(['新竹縣尖石鄉', '新竹縣五峰鄉', '宜蘭縣大同鄉']), '新竹縣 2 處、宜蘭縣大同鄉');
  });
});

describe('radar and cameras', () => {
  it('reads radar bounds and rejects an unexpected image host', () => {
    const raw = (image: string) => ({ cwaopendata: { dataset: {
      datasetInfo: { parameterSet: { LongitudeRange: '118.0-124.0', LatitudeRange: '20.5-26.5' } },
      resource: { ProductURL: image }, DateTime: '2026-12-26T00:00:00+08:00',
    } } });
    const { radar } = normalizeRadar(raw('https://cwaopendata.s3.ap-northeast-1.amazonaws.com/Observation/O-A0058-006.png'));
    assert.deepEqual(radar.bounds, [118, 20.5, 124, 26.5]);
    assert.throws(() => normalizeRadar(raw('https://evil.example/x.png')), /not recognised/);
  });

  it('keeps only freeway bureau cameras, over https', () => {
    const camera = (id: string, url: string) => `<CCTV><CCTVID>${id}</CCTVID><VideoStreamURL>${url}</VideoStreamURL>
      <PositionLon>121.7</PositionLon><PositionLat>25.1</PositionLat><RoadName>國道1號</RoadName><RoadDirection>S</RoadDirection></CCTV>`;
    const cameras = parseCameras(`<CCTVList><CCTVs>${camera('a', 'http://cctvs.freeway.gov.tw/v?camera=1')}${camera('b', 'https://evil.example/v')}</CCTVs></CCTVList>`);
    assert.deepEqual(cameras.map(c => [c.id, c.url, c.direction]), [['a', 'https://cctvs.freeway.gov.tw/v?camera=1', '南下']]);
  });
});
