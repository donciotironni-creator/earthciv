// Tests for Earth's scene (web/js/earth/scene.js): the charts and editions as the page uses them, and what is at a
// point of the map. First on a scene of a few hexes, then on the files in web/data/earth/ themselves.
//
// tests/test_earth.py runs this file as part of the usual test command. To run it alone:
//   node --test tests/js/earthScene.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { buildScene, citiesOfRegion, landAt, pickAt, refOf, regionBox, regionOf, rounded } from "../../web/js/earth/scene.js";

const R = 25;
const W = Math.sqrt(3) * R, H = 1.5 * R;

function world(cols, rows, ownerOf, states) {
  const n = cols * rows;
  const owner = Array.from({ length: n }, (_, i) => ownerOf(i % cols, Math.floor(i / cols)));
  return {
    version: 2, grid: { radius: R, cols, rows }, width: (cols - 1) * W, height: (rows - 1) * H, margin: 0,
    owner, elev: owner.map((o) => (o === -1 ? -50 : 100)), water: owner.map((o) => (o === -1 ? 1 : 0)),
    relief: new Array(n).fill(0), cover: new Array(n).fill(0), states, rivers: [],
  };
}

// One chart joining "aa" (two regions, west) and "bb" (one region, east), with sea along the top and a neighbour's
// land along the bottom; a far hex of a country without an edition; an outline of another near the chart.
function tinyScene() {
  const chartWorld = world(10, 8, (c, r) => (r === 0 ? -1 : r === 7 ? -2 : c < 3 ? 0 : c < 5 ? 1 : 2), [
    { abbr: "W1", name: "West One" }, { abbr: "W2", name: "West Two" }, { abbr: "E1", name: "East One" },
  ]);
  const cities = [
    { id: "big", ed: "bb", name: "Big", full: "Big City", states: ["E1"], metro: true, capital: true, x: 7 * W, y: 3 * H, cell: 3 * 10 + 7, population: 900000 },
    { id: "mid", ed: "aa", name: "Mid", full: "Mid Town", states: ["W1"], metro: true, capital: true, x: 1 * W, y: 2 * H, cell: 2 * 10 + 1, population: 500000 },
    { id: "low", ed: "aa", name: "Low", full: "Low Town", states: ["W2"], metro: false, capital: false, x: 3 * W, y: 4 * H, cell: 4 * 10 + 3, population: 90000 },
  ];
  const earth = {
    version: 1, plane: { width: 9000, height: 5000, lat_ts: 38, x0: -4500, y0: -2500 },
    editions: [
      { id: "aa", name: "Aaland", emblem: "🅰️", chart: "t", regions: [0, 2], hexes: 30, box: [1000, 2000, 1200, 2300], centre: [1100, 2150], year: 2025, terms: {} },
      { id: "bb", name: "Beeland", emblem: "🅱️", chart: "t", regions: [2, 1], hexes: 30, box: [1200, 2000, 1400, 2300], centre: [1300, 2150], year: 2024, terms: {} },
    ],
    charts: [{ id: "t", name: "Test", file: "t.json", x: 1000, y: 2000, width: chartWorld.width, height: chartWorld.height, grid: chartWorld.grid, editions: ["aa", "bb"] }],
    countries: { MX: "Mexico", CD: "Dem. Rep. Congo" },
    far: { grid: { radius: 75, cols: 80, rows: 50 }, countries: ["CD"], cells: [30 * 80 + 60], strength: [9], country: [0] },
  };
  const near = [{ id: "MX", pts: [1000, 2230, 1500, 2230, 1500, 2700, 1000, 2700] }]; // under the chart's bottom row too
  return buildScene(earth, [{ entry: earth.charts[0], body: { cities, near }, world: chartWorld }]);
}

test("each region says whose it is, and the line between two editions is a national border", () => {
  const scene = tinyScene();
  const chart = scene.charts[0];
  assert.deepEqual(chart.w.raw.states.map((s) => s.nation), ["aa", "aa", "bb"]);
  assert.deepEqual(chart.stateEdition.map((e) => e.id), ["aa", "aa", "bb"]);
  // Six rows of land. The edges between columns c - 1 and c, among the land rows: the same zigzag for the border
  // between aa's two regions (columns 2 | 3) and for the one between aa and bb (columns 4 | 5).
  const between = (lines, c) => {
    let n = 0;
    for (let k = 0; k < lines.length; k += 4) {
      const x = (lines[k] + lines[k + 2]) / 2, y = (lines[k + 1] + lines[k + 3]) / 2;
      if (x > (c - 0.75) * W && x < (c + 0.25) * W && y > 0.5 * H && y < 6.4 * H) n++;
    }
    return n;
  };
  assert.ok(between(chart.w.stateLines, 3) >= 11, "W1 | W2 is a region border");
  assert.equal(between(chart.w.nationLines, 3), 0);
  assert.equal(between(chart.w.nationLines, 5), between(chart.w.stateLines, 3), "aa | bb is a national border");
  assert.equal(between(chart.w.stateLines, 5), 0);
});

test("editions, cities and regions are found by their names in an address", () => {
  const scene = tinyScene();
  assert.equal(refOf("ca", "ca-535"), "ca.ca-535");
  assert.equal(scene.cityByRef.get("bb.big").name, "Big");
  assert.equal(scene.cityByRef.get("aa.low").edition.id, "aa");
  assert.deepEqual(scene.editionById.get("aa").cities.map((c) => c.id), ["mid", "low"]);
  assert.deepEqual(scene.charts[0].capitals.map((c) => c.id), ["mid", "big"], "each edition's capital");
  const region = regionOf(scene, "bb", "e1");
  assert.equal(region.index, 2);
  assert.equal(region.edition.id, "bb");
  assert.equal(regionOf(scene, "aa", "E1"), null, "E1 is not one of aa's regions");
  assert.equal(regionOf(scene, "zz", "W1"), null);
  assert.deepEqual(citiesOfRegion(scene.charts[0], 1).map((c) => c.id), ["low"]);
  // A region's box is in plane km: the chart's place on the plane is added.
  const box = regionBox(scene.charts[0], 2);
  assert.ok(box[0] > 1000 + 4 * W && box[2] < 1000 + 10.5 * W && box[1] > 2000, String(box));
});

test("what is at a point of the map", () => {
  const scene = tinyScene();
  const chart = scene.charts[0];
  // A hex of bb's land, with its city (row 3 is an odd row: its hexes sit half a hex to the right).
  let hit = pickAt(scene, 1000 + 7.5 * W, 2000 + 3 * H);
  assert.equal(hit.chart, chart);
  assert.equal(hit.edition.id, "bb");
  assert.equal(hit.city.id, "big");
  // The sea along the top of the chart.
  hit = pickAt(scene, 1000 + 5 * W, 2000);
  assert.equal(hit.owner, -1);
  assert.equal(hit.land, null);
  // The neighbour's land along the bottom is a hex without an owner; the outline under it names the country.
  hit = pickAt(scene, 1000 + 3 * W, 2000 + 7 * H - 5);
  assert.equal(hit.owner, -2);
  assert.equal(hit.land.id, "MX");
  // Off the chart: the outline near it, then a far hex, whose country has its full name, then open sea.
  assert.equal(pickAt(scene, 1250, 2650).land.name, "Mexico");
  const far = scene.far.grid;
  hit = pickAt(scene, far.cx(30 * 80 + 60), far.cy(30 * 80 + 60));
  assert.deepEqual([hit.land.id, hit.land.name, hit.land.near], ["CD", "Democratic Republic of the Congo", null]);
  assert.equal(pickAt(scene, 8000, 300), null);
  // Where the fog hides a chart's hexes, the land beneath shows instead.
  const hidden = (c, x, y, layer) => (layer === "hex" ? 0 : 1);
  assert.equal(pickAt(scene, 1000 + 3 * W, 2000 + 7 * H - 5, hidden).chart, null);
  assert.equal(landAt(scene, 1250, 2650, () => 0), null, "an outline the fog has taken is not there to click");
});

test("an outline's corners are cut round", () => {
  const square = [0, 0, 100, 0, 100, 100, 0, 100];
  const once = rounded(square, 1);
  assert.equal(once.length, 16);
  assert.deepEqual(once.slice(0, 4), [25, 0, 75, 0]);
  const twice = rounded(square);
  assert.equal(twice.length, 32);
  for (let i = 0; i < twice.length; i += 2) {
    assert.ok(twice[i] >= 0 && twice[i] <= 100 && twice[i + 1] >= 0 && twice[i + 1] <= 100);
    assert.ok(!((twice[i] === 0 || twice[i] === 100) && (twice[i + 1] === 0 || twice[i + 1] === 100)), "no corner is left");
  }
  assert.deepEqual(rounded([0, 0, 10, 0]), [0, 0, 10, 0], "too short to be a ring: left alone");
});

// --- the files in web/data/earth/ -----------------------------------------------------------------------------------

const DATA = new URL("../../web/data/", import.meta.url);
const read = (name) => JSON.parse(readFileSync(new URL(name, DATA), "utf8"));

test("the built files make a scene with every edition on it", () => {
  const earth = read("earth/earth.json");
  const parts = earth.charts.map((entry) => {
    const body = read(`earth/${entry.file}`);
    return { entry, body, world: body.world || read(entry.world) };
  });
  const scene = buildScene(earth, parts);
  const index = read("editions.json").editions;
  assert.deepEqual(scene.editions.map((e) => e.id), index.map((e) => e.id));
  for (const ed of scene.editions) {
    assert.ok(ed.chart, `${ed.id} has a chart`);
    assert.ok(ed.capital, `${ed.id} has a capital`);
    assert.equal(ed.cities.length, read(`${ed.id}/cities.json`).filter((c) => c.cell != null).length);
  }
  // Toronto is in Ontario, Canada; the hex under it says so, and so does a hex in Kansas of the United States.
  const toronto = scene.cityByRef.get("ca.ca-535");
  assert.equal(toronto.name, "Toronto");
  const g = toronto.chart.w.grid;
  let hit = pickAt(scene, toronto.chart.x + g.cx(toronto.cell), toronto.chart.y + g.cy(toronto.cell));
  assert.equal(hit.edition.id, "ca");
  assert.equal(hit.chart.w.raw.states[hit.owner].name, "Ontario");
  assert.equal(hit.city, toronto);
  const kansas = regionOf(scene, "us", "KS");
  const box = regionBox(kansas.chart, kansas.index);
  hit = pickAt(scene, (box[0] + box[2]) / 2, (box[1] + box[3]) / 2);
  assert.equal(hit.edition.id, "us");
  assert.equal(hit.chart, toronto.chart, "the United States and Canada share a chart");
  // Their border is drawn as a national border, and each has its regions' borders inside.
  assert.ok(toronto.chart.w.nationLines.length > 4 * 300);
  assert.ok(toronto.chart.w.stateLines.length > 4 * 1000);
  // Malaysia is a chart of its own, far to the east on the plane.
  const my = scene.editionById.get("my");
  assert.notEqual(my.chart, toronto.chart);
  assert.ok(my.chart.x > toronto.chart.x + toronto.chart.width + 5000);
  assert.equal(my.capital.name, "Kuala Lumpur");
  // A country without an edition: Mexico near the chart, France among the far hexes.
  assert.ok(toronto.chart.near.some((p) => p.id === "MX"));
  assert.ok(scene.far.country.includes("FR"));
});
