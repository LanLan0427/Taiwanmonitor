import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import storyHandler from '../api/story.js';
import { sha256Hex } from '../server/_shared/hash.ts';
import { searchGdeltDocuments } from '../server/worldmonitor/intelligence/v1/search-gdelt-documents.ts';

const saved = { ...process.env };
afterEach(() => { process.env = { ...saved }; });

function visitStory(userAgent: string, query = 'c=TW&t=ciianalysis') {
  const out: { headers: Record<string, string>; body: string } = { headers: {}, body: '' };
  const res = {
    writeHead(_status: number, headers: Record<string, string>) { Object.assign(out.headers, headers); },
    setHeader(name: string, value: string) { out.headers[name] = value; },
    status() { return this; },
    send(body: string) { out.body = body; },
    end() {},
  };
  storyHandler({ url: `/api/story?${query}`, headers: { host: 'evil.example', 'user-agent': userAgent } }, res);
  return out;
}

describe('story links ignore the Host header', () => {
  it('redirects visitors within the site they are on', () => {
    assert.equal(visitStory('Mozilla/5.0').headers.Location, '/?c=TW&t=ciianalysis');
    assert.equal(visitStory('Mozilla/5.0', 'c=TW&t=a%0d%0aSet-Cookie:x').headers.Location, '/?c=TW&t=a%0D%0ASet-Cookie%3Ax');
  });

  it('builds previews from the configured origin', () => {
    process.env.SITE_URL = 'https://monitor.example.com/';
    const { body } = visitStory('Twitterbot/1.0');
    assert.match(body, /content="https:\/\/monitor\.example\.com\/api\/og-story/);
    assert.doesNotMatch(body, /evil\.example/);

    delete process.env.SITE_URL;
    process.env.VERCEL_PROJECT_PRODUCTION_URL = 'fork.vercel.app';
    assert.match(visitStory('Twitterbot/1.0').body, /https:\/\/fork\.vercel\.app\/api\/story/);
  });
});

describe('CORS', () => {
  it('refuses localhost origins in production only', async () => {
    const load = (tag: string) => import(`../api/_cors.js?${tag}`);
    const request = new Request('https://site.example/api/x', { headers: { origin: 'http://localhost:3000' } });
    process.env.NODE_ENV = 'production';
    assert.equal((await load('production')).isDisallowedOrigin(request), true);
    process.env.NODE_ENV = 'development';
    assert.equal((await load('development')).isDisallowedOrigin(request), false);
  });
});

describe('cache keys', () => {
  it('uses SHA-256', async () => {
    assert.equal(await sha256Hex('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });

  it('rejects oversized GDELT queries before any request', async () => {
    const result = await searchGdeltDocuments({} as never, { query: 'x'.repeat(501), maxRecords: 0, timespan: '', toneFilter: '', sort: '' });
    assert.equal(result.error, 'Query too long');
  });
});
