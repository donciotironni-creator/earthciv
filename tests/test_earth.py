"""Tests for Earth, the map that joins every edition (pipeline/earth.py builds web/data/earth/, web/js/earth/ draws
it; docs/EARTH.md).

* The files in web/data/earth/ are built from the editions as they are now.
* A chart that joins editions keeps every hex of its first edition, finds the others' hexes again on its lattice,
  and leaves no land unowned between two of them.
* The page is every edition and none of them: it loads no edition's manifest and compares no figures across them.
* The view's own rules (the fog, the scene) are tested in tests/js/earth*.test.mjs, which this file runs through Node.
"""

import json
import math
import os
import re
import shutil
import subprocess
import unittest
from collections import Counter
from pathlib import Path

from pipeline import earth
from pipeline.core.hexgrid import SQRT3, HexGrid
from pipeline.core.projections import LambertConformalConic, frame

ROOT = Path(__file__).resolve().parents[1]
WEB = ROOT / "web"
DATA = WEB / "data"
PACK = DATA / "earth"
NODE_NEEDED = 20  # node:test with ES modules and top-level await


def load(path):
    return json.loads(Path(path).read_text(encoding="utf-8"))


def read(*parts):
    return WEB.joinpath(*parts).read_text(encoding="utf-8")


def find_node():
    """A Node.js new enough for the JavaScript tests: `node` on PATH, else the newest one nvm installed."""
    candidates = [Path(p) for p in [shutil.which("node")] if p]
    nvm = Path(os.environ.get("NVM_DIR") or Path.home() / ".nvm") / "versions" / "node"
    if nvm.is_dir():
        numbered = lambda p: [int(n) for n in re.findall(r"\d+", p.parts[-3])]
        candidates += sorted(nvm.glob("v*/bin/node"), key=numbered, reverse=True)
    for node in candidates:
        try:
            out = subprocess.run([str(node), "--version"], capture_output=True, text=True, timeout=20).stdout
        except (OSError, subprocess.SubprocessError):
            continue
        m = re.match(r"v(\d+)\.", out.strip())
        if m and int(m.group(1)) >= NODE_NEEDED:
            return node
    return None


class Pack:
    """web/data/earth/ as it is in the repository, read once."""

    _loaded = None

    @classmethod
    def get(cls):
        if cls._loaded is None:
            doc = load(PACK / "earth.json")
            charts = {}
            for entry in doc["charts"]:
                body = load(PACK / entry["file"])
                world = body.get("world") or load(DATA / entry["world"])
                charts[entry["id"]] = {"entry": entry, "body": body, "world": world,
                                       "grid": HexGrid(world["grid"]["radius"], world["grid"]["cols"], world["grid"]["rows"])}
            editions = {e["id"]: load(DATA / e["id"] / "world.json") for e in doc["editions"]}
            cities = {e["id"]: load(DATA / e["id"] / "cities.json") for e in doc["editions"]}
            cls._loaded = (doc, charts, editions, cities)
        return cls._loaded


class EarthPackTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.doc, cls.charts, cls.worlds, cls.cities = Pack.get()

    def test_the_files_are_built_from_the_editions_as_they_are(self):
        # A change to an edition's map, cities or manifest, or to the world's outlines, needs the join run again.
        self.assertTrue(earth.up_to_date(), "web/data/earth/ is older than the editions it joins: "
                        "run  uv run python -m pipeline.earth  and commit web/data/earth/")
        self.assertEqual(sorted(p.name for p in PACK.glob("*.json")), sorted(["earth.json", *(c["file"] for c in self.doc["charts"])]))

    def test_every_edition_is_on_the_map_in_the_menus_order(self):
        index = load(DATA / "editions.json")["editions"]
        self.assertEqual([e["id"] for e in self.doc["editions"]], [e["id"] for e in index])
        for ed, listed in zip(self.doc["editions"], index):
            with self.subTest(edition=ed["id"]):
                self.assertEqual((ed["name"], ed["emblem"]), (listed["name"], listed["emblem"]))
                chart = self.charts[ed["chart"]]
                self.assertIn(ed["id"], chart["entry"]["editions"])
                # Its regions are its own edition's, in their order, at their place in the chart's list.
                lo, count = ed["regions"]
                own = self.worlds[ed["id"]]["states"]
                self.assertEqual(count, len(own))
                self.assertEqual([s["name"] for s in chart["world"]["states"][lo:lo + count]], [s["name"] for s in own])
                self.assertEqual(ed["hexes"], sum(lo <= o < lo + count for o in chart["world"]["owner"]))
                self.assertEqual(ed["year"], load(DATA / ed["id"] / "nation.json")["year"])
                self.assertTrue(ed["terms"]["region"]["one"] and ed["terms"]["region"]["many"])

    def test_the_regions_of_a_chart_are_its_editions_one_after_another(self):
        for cid, chart in self.charts.items():
            with self.subTest(chart=cid):
                spans = sorted(tuple(e["regions"]) for e in self.doc["editions"] if e["chart"] == cid)
                at = 0
                for lo, count in spans:
                    self.assertEqual(lo, at)
                    at += count
                self.assertEqual(at, len(chart["world"]["states"]))
                owners = set(chart["world"]["owner"])
                self.assertLessEqual(owners, set(range(-2, at)))

    def test_the_charts_lie_apart_on_the_plane(self):
        plane = self.doc["plane"]
        boxes = []
        for chart in self.charts.values():
            e = chart["entry"]
            self.assertGreaterEqual(e["x"], 0)
            self.assertGreaterEqual(e["y"], 0)
            self.assertLessEqual(e["x"] + e["width"], plane["width"])
            self.assertLessEqual(e["y"] + e["height"], plane["height"])
            boxes.append((e["x"], e["y"], e["x"] + e["width"], e["y"] + e["height"]))
        for i, a in enumerate(boxes):
            for b in boxes[i + 1:]:
                self.assertFalse(a[0] < b[2] and b[0] < a[2] and a[1] < b[3] and b[1] < a[3], "two charts overlap")
        for ed in self.doc["editions"]:
            e = self.charts[ed["chart"]]["entry"]
            x0, y0, x1, y1 = ed["box"]
            self.assertTrue(e["x"] <= x0 < x1 <= e["x"] + e["width"] and e["y"] <= y0 < y1 <= e["y"] + e["height"], ed["id"])
            self.assertTrue(x0 < ed["centre"][0] < x1 and y0 < ed["centre"][1] < y1, ed["id"])

    def test_an_edition_alone_is_drawn_from_its_own_map(self):
        # Malaysia shares no border with another edition: its chart is its own world.json, not a copy of it.
        alone = [c for c in self.charts.values() if len(c["entry"]["editions"]) == 1]
        self.assertTrue(alone)
        for chart in alone:
            eid = chart["entry"]["editions"][0]
            self.assertEqual(chart["entry"]["world"], f"{eid}/world.json")
            self.assertNotIn("world", chart["body"])
            self.assertEqual(chart["entry"]["grid"], self.worlds[eid]["grid"])


class JoinedChartTest(unittest.TestCase):
    """The United States and Canada on one lattice: the U.S. edition's, grown north."""

    @classmethod
    def setUpClass(cls):
        cls.doc, charts, cls.worlds, cls.cities = Pack.get()
        joined = [c for c in charts.values() if len(c["entry"]["editions"]) > 1]
        assert joined, "no chart joins editions"
        cls.chart = joined[0]
        cls.world, cls.grid, cls.src = cls.chart["world"], cls.chart["grid"], cls.chart["body"]["src"]
        cls.ids = cls.chart["entry"]["editions"]
        cls.base = cls.worlds[cls.ids[0]]
        cls.base_grid = HexGrid(cls.base["grid"]["radius"], cls.base["grid"]["cols"], cls.base["grid"]["rows"])
        cls.first = {e["id"]: e["regions"][0] for e in cls.doc["editions"]}
        cls.span = {e["id"]: tuple(e["regions"]) for e in cls.doc["editions"]}
        # Where the base edition's lattice sits in the chart's: the same for every hex.
        i = next(k for k, e in enumerate(cls.src["edition"]) if e == 0)
        col, row = cls.grid.col_row(i)
        bcol, brow = cls.base_grid.col_row(cls.src["cell"][i])
        cls.shift = (col - bcol, row - brow)

    def edition_of(self, owner):
        return next((eid for eid, (lo, count) in self.span.items() if lo <= owner < lo + count), None)

    def test_the_first_edition_keeps_every_hex(self):
        add_cols, add_rows = self.shift
        self.assertEqual(add_rows % 2, 0, "an odd number of rows on top would shift the base hexes by half a hex")
        self.assertEqual(self.grid.radius, self.base_grid.radius)
        kept = 0
        for j, owner in enumerate(self.base["owner"]):
            if owner < 0:
                continue
            col, row = self.base_grid.col_row(j)
            i = self.grid.index(col + add_cols, row + add_rows)
            self.assertEqual((self.src["edition"][i], self.src["cell"][i]), (0, j))
            self.assertEqual(self.world["owner"][i], owner)  # the first edition's regions come first in the list
            for key in ("elev", "elev_max", "water", "relief", "cover"):
                self.assertEqual(self.world[key][i], self.base[key][j], key)
            for key, values in self.base["pct"].items():
                self.assertEqual(self.world["pct"][key][i], values[j], key)
            kept += 1
        self.assertEqual(kept, sum(o >= 0 for o in self.base["owner"]))
        # The lattice's projection, as the terrain art reads it, is the base edition's moved with the lattice.
        step_x, step_y = SQRT3 * self.grid.radius, 1.5 * self.grid.radius
        spec = load(DATA / self.ids[0] / "edition.json")["projection"]
        self.assertAlmostEqual(self.world["projection"]["min_x"], spec["west_km"] - add_cols * step_x, places=6)
        self.assertAlmostEqual(self.world["projection"]["max_y"], spec["north_km"] + add_rows * step_y, places=6)
        self.assertEqual(self.world["projection"]["margin"], 0)

    def test_every_hex_is_the_hex_it_says_it_comes_from(self):
        for i, (k, j) in enumerate(zip(self.src["edition"], self.src["cell"])):
            if k < 0:  # in no edition's map: open sea
                self.assertEqual((self.world["owner"][i], self.world["water"][i] > 0), (-1, True))
                continue
            source = self.worlds[self.ids[k]]
            owner = self.world["owner"][i]
            if owner >= 0:
                self.assertEqual(self.edition_of(owner), self.ids[k])
            if source["owner"][j] >= 0:
                self.assertEqual(owner, self.first[self.ids[k]] + source["owner"][j])
            for key in ("elev", "relief", "cover"):
                self.assertEqual(self.world[key][i], source[key][j], key)
            # Sea beside land is coast whichever map the two came from; nothing else about water changes.
            self.assertIn((source["water"][j], self.world["water"][i]), {(0, 0), (1, 1), (1, 2), (2, 2), (3, 3)})

    def test_the_editions_meet_along_a_border(self):
        pairs = Counter()
        orphans = 0
        for i, owner in enumerate(self.world["owner"]):
            around = [self.world["owner"][m] for m in self.grid.neighbours(i)]
            if owner >= 0:
                for o in around:
                    if o >= 0 and self.edition_of(o) != self.edition_of(owner):
                        pairs[tuple(sorted((self.edition_of(owner), self.edition_of(o))))] += 1
            elif owner == -2 and not self.world["water"][i]:
                # Land that no edition owns, with two editions' land beside it: a gap in their border.
                if len({self.edition_of(o) for o in around if o >= 0}) > 1:
                    orphans += 1
        self.assertGreater(sum(pairs.values()), 200, "the editions do not touch")
        self.assertEqual(orphans, 0, "hexes of land left unowned between two editions: the border rules in "
                         "pipeline/earth.py joined_chart() need a case for them")

    def test_a_joined_edition_keeps_its_land(self):
        # North of the cap the lattice's projection enlarges what it shows (by 9% at 60°N, 24% at 70°N), so a joined
        # edition has somewhat more hexes here than on its own map, never fewer, and not half as many again.
        for eid in self.ids[1:]:
            own = sum(o >= 0 for o in self.worlds[eid]["owner"])
            here = next(e["hexes"] for e in self.doc["editions"] if e["id"] == eid)
            self.assertTrue(own <= here <= own * 1.5, f"{eid}: {own} hexes of its own, {here} on the chart")
            # Each of its regions is there.
            lo, count = self.span[eid]
            self.assertEqual({o for o in self.world["owner"] if lo <= o < lo + count}, set(range(lo, lo + count)))

    def test_every_city_is_on_a_hex_of_its_own_country(self):
        placed = Counter(c["ed"] for c in self.chart["body"]["cities"])
        for eid in self.ids:
            self.assertEqual(placed[eid], sum(c.get("cell") is not None for c in self.cities[eid]), eid)
        add_cols, add_rows = self.shift
        own_cell = {eid: {c["id"]: c["cell"] for c in self.cities[eid]} for eid in self.ids}
        reach = 3 * SQRT3 * self.grid.radius + self.grid.radius
        for city in self.chart["body"]["cities"]:
            self.assertEqual(self.edition_of(self.world["owner"][city["cell"]]), city["ed"], city["name"])
            cx, cy = self.grid.center(*self.grid.col_row(city["cell"]))
            if city["ed"] == self.ids[0]:
                col, row = self.base_grid.col_row(own_cell[city["ed"]][city["id"]])
                self.assertEqual(city["cell"], self.grid.index(col + add_cols, row + add_rows), city["name"])
            else:
                self.assertLessEqual(math.hypot(cx - city["x"], cy - city["y"]), reach, city["name"])
        pops = [c["population"] for c in self.chart["body"]["cities"]]
        self.assertEqual(pops, sorted(pops, reverse=True), "the banners take the cities largest first")
        self.assertEqual(sorted(c["ed"] for c in self.chart["body"]["cities"] if c["capital"]), sorted(self.ids))

    def test_rivers_stay_on_the_chart_and_on_their_own_editions_hexes(self):
        self.assertGreater(len(self.world["rivers"]), 100)
        for river in self.world["rivers"]:
            pts = river["pts"]
            self.assertGreaterEqual(len(pts), 4)
            for a in range(0, len(pts), 2):
                self.assertGreaterEqual(self.grid.cell_at(pts[a], pts[a + 1]), 0, river["name"])


class LandsTest(unittest.TestCase):
    """The lands around the charts: outlines near an edition's land, coarse hexes for the rest of the world."""

    @classmethod
    def setUpClass(cls):
        cls.doc, cls.charts, _, _ = Pack.get()

    def test_far_hexes_keep_clear_of_the_charts(self):
        far = self.doc["far"]
        grid = HexGrid(far["grid"]["radius"], far["grid"]["cols"], far["grid"]["rows"])
        self.assertEqual(far["cells"], sorted(set(far["cells"])))
        self.assertEqual(len(far["cells"]), len(far["strength"]))
        self.assertEqual(len(far["cells"]), len(far["country"]))
        self.assertTrue(all(1 <= s <= 9 for s in far["strength"]))
        self.assertTrue(all(0 <= k < len(far["countries"]) for k in far["country"]))
        self.assertGreater(len(far["cells"]), 3000)  # most of the world has no edition yet
        for cell in far["cells"]:
            x, y = grid.center(*grid.col_row(cell))
            for chart in self.charts.values():
                e = chart["entry"]
                dx = max(e["x"] - x, 0, x - (e["x"] + e["width"]))
                dy = max(e["y"] - y, 0, y - (e["y"] + e["height"]))
                self.assertGreater(math.hypot(dx, dy), earth.FAR_CLEAR_KM)

    def test_every_land_has_a_name(self):
        names = self.doc["countries"]
        for iso in self.doc["far"]["countries"]:
            self.assertIn(iso, names)
        for chart in self.charts.values():
            self.assertTrue(chart["body"]["near"])
            for piece in chart["body"]["near"]:
                self.assertIn(piece["id"], names)
                self.assertEqual(len(piece["pts"]) % 2, 0)
                # A real shape, not one of the two-point islets the world's outlines carry: at least three different
                # points around some area.
                pts = list(zip(piece["pts"][0::2], piece["pts"][1::2]))
                self.assertGreaterEqual(len(set(pts)), 3)
                self.assertNotEqual(pts[0], pts[-1])
                self.assertGreaterEqual(earth.ring_area(pts), earth.NEAR_MIN_KM2)

    def test_the_neighbours_are_drawn_near_their_charts(self):
        near = {cid: {p["id"] for p in chart["body"]["near"]} for cid, chart in self.charts.items()}
        self.assertLessEqual({"MX", "GL", "CU"}, near["na"])
        self.assertLessEqual({"ID", "TH", "SG", "BN", "PH"}, near["my"])
        self.assertNotIn("FR", near["na"] | near["my"])  # far off: one of the far hexes
        self.assertIn("FR", self.doc["far"]["countries"])

    def test_the_fog_and_the_data_agree_on_how_far_outlines_are_drawn(self):
        # The browser fades the outlines out before the distance the data draws them to, so no cut edge shows.
        fog = read("js", "earth", "fog.js")
        m = re.search(r"export const NEAR_KM = \[(\d+), (\d+)\];", fog)
        self.assertIsNotNone(m, "NEAR_KM not found in web/js/earth/fog.js")
        self.assertLess(int(m.group(2)), earth.NEAR_KM)
        self.assertEqual(self.doc["fog"]["near_km"], earth.NEAR_KM)
        self.assertLess(earth.FAR_FROM_KM, earth.FAR_FULL_KM)
        self.assertGreater(earth.FAR_FROM_KM, int(m.group(2)), "a land would show both as an outline and as far hexes")


def tiny_edition(eid, spec, cols, rows, owner_of, radius=25):
    """An edition a few hexes across: every hex land at 100 m, owned as owner_of(col, row) says."""
    grid = HexGrid(radius, cols, rows)
    owner = [owner_of(*grid.col_row(i)) for i in range(grid.size)]
    n = grid.size
    world = {
        "version": 2, "grid": grid.to_dict(), "width": round((cols - 1) * SQRT3 * radius, 1), "height": round((rows - 1) * 1.5 * radius, 1),
        "owner": owner, "elev": [100 if o != -1 else -50 for o in owner], "elev_max": [120] * n,
        "water": [1 if o == -1 else 0 for o in owner], "relief": [0] * n, "cover": [5 if o >= 0 else 0 for o in owner],
        "pct": {k: [0] * n for k in earth.PCT_KEYS},
        "tables": {"water": [{"id": 0, "name": "Land"}], "relief": [{"id": 0, "name": "Flat"}], "cover": [{"id": 5, "name": "Grassland", "color": "#9fb35a"}]},
        "states": [{"abbr": eid.upper(), "name": eid.title()}], "rivers": [],
    }
    return earth.Edition(id=eid, name=eid.title(), emblem="", manifest={"projection": spec}, world=world, cities=[],
                         year=2025, grid=grid, frame=frame(spec))


class JoinTest(unittest.TestCase):
    """The join itself, on two editions of a few dozen hexes."""

    @classmethod
    def setUpClass(cls):
        albers = {"kind": "albers", "lat_1": 29.5, "lat_2": 45.5, "lat_0": 37.5, "lon_0": -96}
        x, y = earth.edition_projection(albers).forward(-100.0, 46.0)
        # The base: 8 × 6 hexes around 100°W 46°N. Its top row is land it does not own, its left column sea.
        cls.base = tiny_edition("aa", {**albers, "west_km": x - 150, "north_km": y + 95}, 8, 6,
                                lambda c, r: -1 if c == 0 else -2 if r == 0 else 0)
        # The other: 12 × 12 hexes of its own land to the north-west, in another projection, overlapping the base's top.
        lcc = {"kind": "lcc", "ellipsoid": "GRS80", "lat_1": 49, "lat_2": 77, "lat_0": 49, "lon_0": -95}
        x, y = LambertConformalConic(49, 77, 49, -95).forward(-101.0, 48.2)
        cls.other = tiny_edition("bb", {**lcc, "west_km": x - 240, "north_km": y + 200}, 12, 12, lambda c, r: 0)
        cls.chart = earth.joined_chart({"id": "t", "name": "T", "editions": ["aa", "bb"], "lat_cap": 49.5}, [cls.base, cls.other])

    def test_rows_are_added_in_pairs_and_the_base_hexes_keep_their_places(self):
        chart, base = self.chart, self.base
        src = chart.src
        i = next(k for k, e in enumerate(src["edition"]) if e == 0)
        col, row = chart.grid.col_row(i)
        bcol, brow = base.grid.col_row(src["cell"][i])
        add_cols, add_rows = col - bcol, row - brow
        self.assertGreater(add_cols, 0)  # the other edition reaches west of the base map
        self.assertGreater(add_rows, 0)  # ...and north of it
        self.assertEqual(add_rows % 2, 0)
        for j, owner in enumerate(base.world["owner"]):
            if owner < 0:
                continue
            c, r = base.grid.col_row(j)
            k = chart.grid.index(c + add_cols, r + add_rows)
            self.assertEqual((chart.owner[k], src["edition"][k], src["cell"][k]), (owner, 0, j))
            # The chart's frame puts the hex where the base edition's own frame does.
            lon, lat = base.frame.to_lonlat(*base.grid.center(c, r))
            x, y = chart.frame.to_map(lon, lat)
            cx, cy = chart.grid.center(c + add_cols, r + add_rows)
            self.assertAlmostEqual(x, cx, places=6)
            self.assertAlmostEqual(y, cy, places=6)

    def test_the_other_editions_land_is_found_on_the_lattice(self):
        chart = self.chart
        lo, count = chart.regions["bb"]
        self.assertEqual((chart.regions["aa"], (lo, count)), ((0, 1), (1, 1)))
        theirs = [i for i, o in enumerate(chart.owner) if o == lo]
        self.assertGreater(len(theirs), 60)
        for i in theirs:
            # Each such hex's centre is on a hex the other edition owns, the one the chart says it comes from.
            lon, lat = chart.frame.to_lonlat(*chart.centre(i))
            j = self.other.grid.cell_at(*self.other.frame.to_map(lon, lat))
            if chart.src["cell"][i] != j:  # a border hex claimed from the ring of points around its centre
                self.assertEqual(chart.src["edition"][i], 1)
                continue
            self.assertEqual(self.other.world["owner"][j], 0)
        self.assertEqual([s["nation"] for s in chart.states], ["aa", "bb"])

    def test_land_the_base_does_not_own_goes_to_the_edition_that_does(self):
        # The base map's top row is land it calls its neighbour's; the neighbour owns the ground there.
        chart = self.chart
        lo, _ = chart.regions["bb"]
        i = next(k for k, e in enumerate(chart.src["edition"]) if e == 0)
        col, row = chart.grid.col_row(i)
        bcol, brow = self.base.grid.col_row(chart.src["cell"][i])
        top = [chart.grid.index(c + col - bcol, row - brow) for c in range(1, self.base.grid.cols)]
        self.assertTrue(all(chart.owner[k] == lo for k in top), [chart.owner[k] for k in top])
        self.assertNotIn(-2, chart.owner)

    def test_outside_every_map_is_open_sea(self):
        chart = self.chart
        nowhere = [i for i, e in enumerate(chart.src["edition"]) if e < 0]
        self.assertTrue(nowhere)
        for i in nowhere:
            self.assertEqual(chart.owner[i], -1)
            self.assertIn(chart.world["water"][i], (earth.OCEAN, earth.COAST))


class HelpersTest(unittest.TestCase):
    def test_the_area_of_a_ring(self):
        self.assertEqual(earth.ring_area([(0, 0), (10, 0), (10, 5), (0, 5)]), 50)
        self.assertEqual(earth.ring_area([(0, 5), (10, 5), (10, 0), (0, 0)]), 50)  # either way round
        self.assertEqual(earth.ring_area([(0, 0), (4, 4), (0, 0)]), 0)  # a line there and back

    def test_runs_of_a_ring_carry_one_point_more_at_each_end(self):
        self.assertEqual(earth.runs([True] * 4), [[0, 1, 2, 3]])
        self.assertEqual(earth.runs([False, True, True, False, False]), [[0, 1, 2, 3]])
        self.assertEqual(earth.runs([True, False, False, True, True]), [[2, 3, 4, 0, 1]])  # a run across the ring's start
        self.assertEqual(earth.runs([False, True, False, True, False]), [[0, 1, 2], [2, 3, 4]])
        self.assertEqual(earth.runs([False] * 3), [])

    def test_long_outline_segments_get_points_in_between(self):
        ring = earth.densify([0, 0, 6, 0, 6, 1, 0, 1])
        self.assertEqual(ring[:5], [(0, 0), (1.5, 0.0), (3.0, 0.0), (4.5, 0.0), (6, 0)])
        self.assertTrue(all(max(abs(b[0] - a[0]), abs(b[1] - a[1])) <= earth.DENSIFY_DEG for a, b in zip(ring, ring[1:])))
        # A segment across the 180th meridian is left alone rather than run round the world.
        self.assertEqual(earth.densify([179, 0, -179, 0, -179, 1]), [(179, 0), (-179, 0), (-179, 1)])

    def test_a_city_takes_the_nearest_free_hex_of_its_country(self):
        grid = HexGrid(25, 6, 6)
        owner = [0 if c < 3 else 1 for c in (grid.col_row(i)[0] for i in range(grid.size))]
        mine = lambda o: o == 1
        x, y = grid.center(3, 2)
        self.assertEqual(earth.settle(grid, owner, x, y, mine, 1, set()), (grid.index(3, 2), 0))
        # Its own hex taken: a neighbouring hex of its country, one ring away.
        cell, rings = earth.settle(grid, owner, x, y, mine, 1, {grid.index(3, 2)})
        self.assertEqual(rings, 1)
        self.assertTrue(mine(owner[cell]))
        # On the other country's land: the nearest hex of its own.
        cell, rings = earth.settle(grid, owner, *grid.center(2, 2), mine, 1, set())
        self.assertEqual((owner[cell], rings), (1, 1))
        # Nowhere near its country.
        self.assertEqual(earth.settle(grid, [0] * grid.size, x, y, mine, 1, set()), (-1, -1))


class EarthPageTest(unittest.TestCase):
    def test_earth_loads_no_editions_manifest(self):
        # Every edition is on the page and none is "the" edition: the modules that read a manifest get a bare one.
        loader = read("js", "app", "edition.js")
        self.assertIn("export const edition = OPENS_ON_EARTH ? { contract: 3, ...EARTH, files: [] } : await loadJSON(", loader)
        self.assertIn("export const EDITION_ID = OPENS_ON_EARTH ? EARTH.id :", loader)
        home = read("js", "app", "home.js")
        self.assertIn('new URLSearchParams(location.search).get("map") === EARTH.id', home)
        # From Earth an edition is a page of its own again: its address drops ?map=.
        m = re.search(r"export function editionUrl\(.*?\n\}", home, re.S)
        self.assertIn('target.searchParams.delete("map");', m.group(0))

    def test_earth_compares_no_figures_across_editions(self):
        # The editions' figures come from different years and offices. Earth shows where things are and how many
        # people live in a city, with the year, and opens the edition for everything else.
        for name in ("main.js", "render.js", "scene.js", "fog.js", "minimap.js"):
            src = read("js", "earth", name)
            with self.subTest(file=name):
                for part in ("ext/advisors", "ui/yieldReport", "ui/lenses", "ui/infoPanel", "ui/cityPanel", "ui/statePanel"):
                    self.assertNotRegex(src, rf'from "[^"]*{part}', f"{name} reads {part}")
                self.assertNotRegex(src, r"\.(gdp|median_income|unemployment|yields|jobs|growth)\b")
        main = read("js", "earth", "main.js")
        self.assertIn("yearOf(ed)", main)  # a city's population is shown with its year
        self.assertIn("editionAt(ed, `city=${encodeURIComponent(c.id)}`)", main)
        self.assertIn("editionAt(ed, `state=${encodeURIComponent(st.abbr)}`)", main)

    def test_the_border_between_two_editions_is_a_national_border(self):
        world = read("js", "world.js")
        self.assertIn("const nationOf = world.states.map((s) => s.nation ?? null);", world)
        self.assertIn("(nationOf[oj] === nationOf[o] ? stateLines : nationLines).push(...seg);", world)
        # An edition's own world.json names no nations, so its borders are drawn as before.
        for eid, w in Pack.get()[2].items():
            self.assertFalse(any("nation" in s for s in w["states"]), eid)

    def test_the_home_page_and_every_menu_lead_to_earth(self):
        ports = read("js", "ext", "ports", "index.js")
        self.assertIn("${editions.length > 1 ? earthTile(editions.length) : \"\"}${editions.map(tile).join(\"\")}", ports)
        self.assertIn('href="${esc(new URL(earthUrl()).search)}"', ports)  # a link, so it opens in a new tab too
        self.assertIn("const earth = !home && app.earth ? app.earth : null;", ports)
        css = read("css", "ports.css")
        self.assertIn("button.wv-tile {", css)

    def test_the_view_rules_in_javascript(self):
        node = find_node()
        if node is None:
            self.skipTest("needs Node.js %d or newer" % NODE_NEEDED)
        tests = sorted(str(p.relative_to(ROOT)) for p in (ROOT / "tests" / "js").glob("earth*.test.mjs"))
        self.assertTrue(tests)
        run = subprocess.run([str(node), "--test", *tests], cwd=ROOT, capture_output=True, text=True, timeout=300)
        self.assertEqual(run.returncode, 0, run.stdout + run.stderr)


if __name__ == "__main__":
    unittest.main()
