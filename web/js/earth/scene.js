// Earth's scene: the charts (hex worlds), the editions on them and the lands around them, read from web/data/earth/
// (pipeline/earth.py; docs/EARTH.md says how they are made). Everything is in plane km, y down. No drawing here.
//
//   scene.charts[]    a hex world placed at (x, y) on the plane: one edition's own world.json, or several editions
//                     joined on one lattice. `w` is the world as the engine draws it (world.js prepareWorld).
//   scene.editions[]  each edition: its chart, its regions' places in the chart's list, its land's box, its cities.
//   scene.far         the rest of the world as coarse hexes; a chart's `near` the outlines of the lands around it.
import { FULL_NAMES } from "../ext/ports/worldMap.js";
import { makeGrid } from "../hex.js";
import { applyLens, prepareWorld } from "../world.js";

async function getJson(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${url.pathname}: HTTP ${r.status}`);
  return r.json();
}

/** A city's or a region's name in an address: the edition's id, a dot, then its own id ("ca.ca-535", "us.TX"). */
export const refOf = (editionId, id) => `${editionId}.${id}`;

export async function loadScene(dataUrl) {
  const earth = await getJson(new URL("earth/earth.json", dataUrl));
  const parts = await Promise.all(earth.charts.map(async (entry) => {
    const [body, own] = await Promise.all([
      getJson(new URL(`earth/${entry.file}`, dataUrl)),
      entry.world ? getJson(new URL(entry.world, dataUrl)) : null,
    ]);
    return { entry, body, world: body.world || own };
  }));
  return buildScene(earth, parts);
}

/** The scene from earth.json and each chart's {entry, body, world}. Split from loadScene() so tests can build one. */
export function buildScene(earth, parts) {
  const editions = earth.editions.map((e) => ({ ...e, chartId: e.chart, chart: null, cities: [], capital: null }));
  const editionById = new Map(editions.map((e) => [e.id, e]));
  const cityByRef = new Map();
  const charts = parts.map(({ entry, body, world }) => {
    const mine = editions.filter((e) => e.chartId === entry.id);
    // Each region says whose it is: the border between two editions' regions is drawn as a national border.
    const stateEdition = new Array(world.states.length).fill(null);
    for (const ed of mine) {
      const [lo, count] = ed.regions;
      for (let k = lo; k < lo + count; k++) {
        stateEdition[k] = ed;
        world.states[k] = { ...world.states[k], nation: ed.id };
      }
    }
    const cities = body.cities;
    const w = prepareWorld(world, cities, {});
    applyLens(w, null);
    const chart = {
      id: entry.id, name: entry.name, x: entry.x, y: entry.y, width: entry.width, height: entry.height, w, cities,
      editions: mine, stateEdition, near: (body.near || []).map(landPiece), src: body.src || null,
    };
    for (const ed of mine) ed.chart = chart;
    for (const city of cities) {
      const ed = editionById.get(city.ed);
      city.edition = ed;
      city.chart = chart;
      city.ref = refOf(city.ed, city.id);
      cityByRef.set(city.ref, city);
      ed.cities.push(city);
      if (city.capital && !ed.capital) ed.capital = city;
    }
    chart.capitals = mine.map((ed) => ed.capital).filter(Boolean);
    return chart;
  });
  const grid = makeGrid(earth.far.grid);
  const far = {
    grid, cells: earth.far.cells, strength: earth.far.strength,
    country: earth.far.country.map((k) => earth.far.countries[k]),
    at: new Map(earth.far.cells.map((cell, k) => [cell, k])),
  };
  return {
    plane: { ...earth.plane }, editions, editionById, charts, far, cityByRef,
    // The countries' names in full, as the world map's cards give them (the outlines abbreviate some).
    countries: Object.fromEntries(Object.entries(earth.countries).map(([id, name]) => [id, FULL_NAMES[id] || name])),
    version: earth.version,
  };
}

/**
 * A closed ring with its corners cut, twice (Chaikin): the world's outlines are drawn for a map of the whole world,
 * and next to hexes a few km across their straight runs and sharp corners look like a mistake. Rounded, they read as
 * what they are, land seen from far off.
 */
export function rounded(pts, times = 2) {
  let ring = pts;
  for (let t = 0; t < times && ring.length >= 6; t++) {
    const out = new Array(ring.length * 2);
    for (let i = 0, k = 0; i < ring.length; i += 2) {
      const j = (i + 2) % ring.length;
      const ax = ring[i], ay = ring[i + 1], bx = ring[j], by = ring[j + 1];
      out[k++] = ax * 0.75 + bx * 0.25;
      out[k++] = ay * 0.75 + by * 0.25;
      out[k++] = ax * 0.25 + bx * 0.75;
      out[k++] = ay * 0.25 + by * 0.75;
    }
    ring = out;
  }
  return ring;
}

function landPiece(p) {
  p = { id: p.id, pts: rounded(p.pts) };
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (let i = 0; i < p.pts.length; i += 2) {
    const x = p.pts[i], y = p.pts[i + 1];
    if (x < x0) x0 = x;
    if (x > x1) x1 = x;
    if (y < y0) y0 = y;
    if (y > y1) y1 = y;
  }
  return { id: p.id, pts: p.pts, box: [x0, y0, x1, y1] };
}

function inRing(x, y, pts) {
  let inside = false;
  for (let i = 0, j = pts.length - 2; i < pts.length; j = i, i += 2) {
    const xi = pts[i], yi = pts[i + 1], xj = pts[j], yj = pts[j + 1];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/**
 * The country drawn at a plane point, outside the editions' own land: {id, name, near: chart | null}, or null over
 * the sea. `near` is the chart whose outlines show it; without one it is one of the far hexes.
 * visible(chart, x, y) → 0…1 says how strongly a chart's outlines show at a plane point (fog.js).
 */
export function landAt(scene, x, y, visible = null) {
  for (const chart of scene.charts) {
    if (visible && visible(chart, x, y, "near") < 0.12) continue;
    for (const p of chart.near) {
      const b = p.box;
      if (x < b[0] || x > b[2] || y < b[1] || y > b[3]) continue;
      if (inRing(x, y, p.pts)) return { id: p.id, name: scene.countries[p.id] || p.id, near: chart };
    }
  }
  const k = scene.far.at.get(scene.far.grid.cellAt(x, y));
  if (k == null) return null;
  const id = scene.far.country[k];
  return { id, name: scene.countries[id] || id, near: null };
}

/**
 * What is at a plane point: {chart, cell, owner, edition, city} on a chart's hexes (owner < 0: sea or a neighbour's
 * land, with `land` naming the neighbour), {land} on the lands around the charts, or null over open sea.
 * visible(chart, x, y, "hex" | "near") → 0…1, as in landAt().
 */
export function pickAt(scene, x, y, visible = null) {
  for (const chart of scene.charts) {
    const lx = x - chart.x, ly = y - chart.y;
    if (lx < 0 || ly < 0 || lx > chart.width || ly > chart.height) continue;
    const cell = chart.w.grid.cellAt(lx, ly);
    if (cell < 0 || (visible && visible(chart, x, y, "hex") < 0.3)) continue;
    const owner = chart.w.raw.owner[cell];
    const hit = {
      chart, cell, owner, edition: owner >= 0 ? chart.stateEdition[owner] : null,
      city: chart.w.cityByCell.get(cell) || null, land: null,
    };
    if (owner < 0 && !chart.w.water[cell]) hit.land = landAt(scene, x, y);
    return hit;
  }
  const land = landAt(scene, x, y, visible);
  return land ? { chart: null, cell: -1, owner: -1, edition: null, city: null, land } : null;
}

/** A region of an edition by its abbreviation ("TX", "ON"), as {chart, index, edition}, or null. */
export function regionOf(scene, editionId, abbr) {
  const ed = scene.editionById.get(editionId);
  if (!ed) return null;
  const [lo, count] = ed.regions;
  const want = String(abbr || "").toUpperCase();
  for (let k = lo; k < lo + count; k++) {
    if (String(ed.chart.w.raw.states[k].abbr || "").toUpperCase() === want) return { chart: ed.chart, index: k, edition: ed };
  }
  return null;
}

/** The box of a region's hexes in plane km, or null for a region without hexes. */
export function regionBox(chart, index) {
  chart.regionBoxes ??= new Map();
  if (chart.regionBoxes.has(index)) return chart.regionBoxes.get(index);
  const g = chart.w.grid, owner = chart.w.raw.owner;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (let i = 0; i < g.size; i++) {
    if (owner[i] !== index) continue;
    const x = g.cx(i), y = g.cy(i);
    if (x < x0) x0 = x;
    if (x > x1) x1 = x;
    if (y < y0) y0 = y;
    if (y > y1) y1 = y;
  }
  const box = Number.isFinite(x0) ? [chart.x + x0 - g.R, chart.y + y0 - g.R, chart.x + x1 + g.R, chart.y + y1 + g.R] : null;
  chart.regionBoxes.set(index, box);
  return box;
}

/** The cities of one region, largest first. */
export function citiesOfRegion(chart, index) {
  const owner = chart.w.raw.owner;
  return chart.cities.filter((c) => owner[c.cell] === index);
}
