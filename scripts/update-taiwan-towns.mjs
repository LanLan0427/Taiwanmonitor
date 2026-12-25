#!/usr/bin/env node
/**
 * Regenerates public/data/taiwan-towns.json, the township shapes used by the alert map layer.
 * Source: taiwan-atlas (MIT), derived from the Ministry of the Interior's open boundary data.
 *
 * Usage: node scripts/update-taiwan-towns.mjs
 */
import { writeFileSync } from 'node:fs';

const SOURCE = 'https://cdn.jsdelivr.net/npm/taiwan-atlas@2021.9.20/towns-10t.json';
const TOLERANCE = 0.0015; // degrees, about 150 m

const topology = await (await fetch(SOURCE)).json();
const { scale, translate } = topology.transform;

/** Douglas-Peucker. Runs on shared arcs, so neighbouring townships keep the same border. */
function simplify(points) {
  if (points.length < 3) return points;
  const [ax, ay] = points[0];
  const [bx, by] = points.at(-1);
  const length = Math.hypot(bx - ax, by - ay);
  let far = 0;
  let index = 0;
  for (let i = 1; i < points.length - 1; i++) {
    const [x, y] = points[i];
    const d = length ? Math.abs((bx - ax) * (ay - y) - (ax - x) * (by - ay)) / length : Math.hypot(x - ax, y - ay);
    if (d > far) { far = d; index = i; }
  }
  if (far <= TOLERANCE) return [points[0], points.at(-1)];
  return [...simplify(points.slice(0, index + 1)).slice(0, -1), ...simplify(points.slice(index))];
}

const decoded = topology.arcs.map(arc => {
  let x = 0;
  let y = 0;
  return arc.map(([dx, dy]) => [(x += dx) * scale[0] + translate[0], (y += dy) * scale[1] + translate[1]]);
});
const simplified = decoded.map(simplify);

const ring = (arcs, source) => arcs.flatMap((i, n) => {
  const points = i < 0 ? [...source[~i]].reverse() : source[i];
  return n ? points.slice(1) : points;
}).map(p => p.map(v => Number(v.toFixed(4))));

const features = topology.objects.towns.geometries.filter(g => g.arcs).map(g => {
  const polygons = g.type === 'Polygon' ? [g.arcs] : g.arcs;
  const build = source => polygons.map(p => p.map(r => ring(r, source)).filter(r => r.length >= 4)).filter(p => p.length);
  const coordinates = build(simplified);
  return {
    type: 'Feature',
    properties: { county: g.properties.COUNTYNAME.replace(/台/g, '臺'), town: g.properties.TOWNNAME },
    // Tiny islands can collapse when simplified; keep their original outline
    geometry: { type: 'MultiPolygon', coordinates: coordinates.length ? coordinates : build(decoded) },
  };
});

writeFileSync(new URL('../public/data/taiwan-towns.json', import.meta.url), JSON.stringify({ type: 'FeatureCollection', features }));
console.log(`${features.length} townships written`);
