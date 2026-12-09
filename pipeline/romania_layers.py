"""Map layers of the Romania edition: infrastructure.json (roads, rail, airports, ports) and wonders.json (UNESCO World
Heritage). Called from pipeline/romania.py; docs/ROMANIA.md gives every rule. The worked example is
pipeline/malaysia_layers.py, whose file readers and site placing are reused.

* Roads and rail: Natural Earth v5.1.2 1:10m, as every edition (map art, not a survey).
* Airports: Eurostat `avia_paoa`, passengers by reporting airport, the latest year; positions from OurAirports by ICAO
  code. Boardings are Eurostat's departing passengers, not an estimate.
* Ports: Eurostat `mar_mg_aa_pwhd`, goods handled in the EU's main maritime ports. Constanța is Romania's only one;
  Danube river ports (Galați, Brăila, Giurgiu…) are in no port-level open table and are left out.
* Wonders: every property on UNESCO's list for Romania (the list page is parsed: names and inscription years), at the
  property's Wikidata point, or at its first Romanian component when the property's own point is abroad or missing.
"""

from __future__ import annotations

import csv
import html
import math
import re
from collections import defaultdict

import numpy as np

from . import romania_tempo as tempo
from . import romania_wikidata as wd
from .malaysia_layers import EARTH, OURAIRPORTS_URL, RAIL_TIERS, ROAD_CLASSES, Places, dbf_rows, shp_lines
from .romania_economy import eurostat

BBOX = (19.3, 43.0, 30.7, 48.9)  # as pipeline/romania.py
ROAD_LAST, RAIL_MAIN = 8, 5  # Natural Earth scale ranks, as Malaysia
HUB_PAX = {"L": 5_000_000, "M": 1_000_000}  # passengers carried a year; below M an airport is a small hub
HUBS = {"L": "Large hub (5M+ passengers)", "M": "Medium hub (1M+)", "S": "Small hub", "N": "Nonhub airport"}
# Eurostat's reporting airports in Romania: RO_ + ICAO code. Listed so that a new one in the table is noticed.
AIRPORTS = ["LRAR", "LRBC", "LRBM", "LRBS", "LRBV", "LRCK", "LRCL", "LRCS", "LRCV", "LRIA", "LROD", "LROP", "LRSB",
            "LRSM", "LRSV", "LRTC", "LRTM", "LRTR"]
PORTS = {"RO_0ROCND": ("constanta", "Port of Constanța", "coastal", 28.6417, 44.1667)}  # Eurostat code -> (id, name, type, lon, lat)
UNESCO_URL = "https://whc.unesco.org/en/statesparties/ro"
UNESCO_FILE = "unesco_ro.html"
UNESCO_SHORT = {  # UNESCO id -> the short name on the map
    "588": "Danube Delta", "596": "Fortified Churches", "597": "Horezu Monastery", "598": "Painted Churches",
    "902": "Sighișoara", "904": "Wooden Churches", "906": "Dacian Fortresses", "1133": "Primeval Beech Forests",
    "1473": "Brâncuși Ensemble", "1552": "Roșia Montană", "1718": "Roman Limes",
}
UNESCO_KIND = {"588": "natural", "1133": "natural"}  # the rest are cultural: landmark
# Positions for properties Wikidata has no Romanian point for: (lon, lat, what the point is). Checked by hand.
UNESCO_POINT = {}


def register_inputs(source):
    source("natural_earth_transport", "Natural Earth v5.1.2 roads and railroads", "Natural Earth",
           "https://www.naturalearthdata.com/", "Public domain", "v5.1.2 (1:10m)", ["Roads and rail on the map"],
           "Roads and railroads at 1:10m as map art, read from the shapefiles of the pinned release.", {
               f"ne_{layer}.{ext}": f"{EARTH}/10m_cultural/ne_10m_{layer}.{ext}"
               for layer in ("roads", "railroads") for ext in ("shp", "dbf")})
    source("ourairports", "OurAirports", "OurAirports (David Megginson)", "https://ourairports.com/data/",
           "Public domain", "As retrieved", ["Airport positions by ICAO code"],
           "Airport reference points; the passenger figures come from Eurostat.", {"ourairports.csv": OURAIRPORTS_URL})
    source("eurostat_airports", "Air passenger transport by reporting airport (avia_paoa)", "Eurostat",
           "https://ec.europa.eu/eurostat/databrowser/view/avia_paoa/default/table", "Eurostat re-use policy (CC BY 4.0)",
           "Latest year", ["Airports and their hub classes"],
           "Passengers carried (arrivals plus departures) and departing passengers by reporting airport, annual, as "
           "transmitted by the Romanian Civil Aeronautical Authority. Eurostat covers airports with more than 15,000 "
           "passengers a year that reported; Brașov-Ghimbav (opened 2023) and Constanța have no recent figures.", {})
    source("eurostat_ports", "Gross weight of goods handled in main ports (mar_mg_aa_pwhd)", "Eurostat",
           "https://ec.europa.eu/eurostat/databrowser/view/mar_mg_aa_pwhd/default/table",
           "Eurostat re-use policy (CC BY 4.0)", "Latest year", ["Ports"],
           "Goods loaded and unloaded in the EU's main maritime ports, in thousand tonnes a year. Constanța is the "
           "only Romanian port in it; inland Danube ports are not covered.", {})
    source("unesco_whc", "UNESCO World Heritage List: Romania", "UNESCO World Heritage Centre", UNESCO_URL,
           "Public listing", "As retrieved", ["World Heritage wonders"],
           "Romania's inscribed properties and their inscription years, read from UNESCO's page for the country; "
           "positions from Wikidata (P757, the World Heritage id).", {UNESCO_FILE: UNESCO_URL})
    source("wikidata_unesco", "Wikidata: World Heritage items in Romania", "Wikidata contributors",
           "https://www.wikidata.org/wiki/Property:P757", "CC0", "Query result at build time",
           ["Positions of World Heritage wonders"],
           "Items in Romania with a World Heritage Site id (P757): the properties and their component parts, with "
           "coordinates.", {"wd_unesco.csv": wd.UNESCO})


# -------------------------------------------------------------------------------------- infrastructure.json
def road_rail_links(source_dir, grid, xy, owners):
    """{"roads": [[a, b, class]], "rail": [[a, b, tier]]}: Natural Earth lines as links between land hex centres."""
    from .build.infrastructure import links_of, sample_cells

    def keep(x, y):
        cell = grid.cell_at(x, y)
        return cell >= 0 and owners[cell] >= 0

    out = {}
    for layer, filename, main, last in (("roads", "roads", None, ROAD_LAST), ("rail", "railroads", RAIL_MAIN, 99)):
        edges = {}
        for row, shape in zip(dbf_rows(source_dir / f"ne_{filename}.dbf"), shp_lines(source_dir / f"ne_{filename}.shp")):
            rank = int(row["scalerank"] or 0)
            if shape is None or rank > last or row.get("type") == "Ferry Route":
                continue
            (x0, y0, x1, y1) = shape[0]
            if x1 < BBOX[0] or x0 > BBOX[2] or y1 < BBOX[1] or y0 > BBOX[3]:
                continue
            # Roads: class 0 is what Natural Earth flags an expressway (Romania's motorways); rail: tier 0 by rank
            tier = int(row.get("expressway") != "1") if layer == "roads" else int(rank > main)
            for line in shape[1]:
                lon, lat = zip(*line)
                px, py = xy(np.array(lon), np.array(lat))
                for run in sample_cells(grid, list(zip(px.tolist(), py.tolist())), keep):
                    for a, b in links_of(grid, run):
                        if owners[a] >= 0 and owners[b] >= 0:
                            edges[(a, b)] = min(edges.get((a, b), tier), tier)
        out[layer] = [[a, b, tier] for (a, b), tier in sorted(edges.items())]
    return out


def _by_time(d, key):
    out = defaultdict(dict)
    for k, v in d["values"].items():
        k = dict(zip(d["ids"], k))
        if v is not None:
            out[k[key]][int(k["time"])] = v
    return out


def airport_rows(source_dir, where):
    """Airports with a passenger figure in the latest year Eurostat has for Otopeni, placed by ICAO code."""
    def series(measure):
        return _by_time(eurostat("avia_paoa", freq="A", unit="PAS", tra_meas=measure, schedule="TOTAL",
                                 tra_cov="TOTAL", rep_airp=[f"RO_{c}" for c in AIRPORTS]), "rep_airp")
    carried, departing = series("PAS_CRD"), series("PAS_CRD_DEP")
    year = max(carried["RO_LROP"])
    points = {}
    with (source_dir / "ourairports.csv").open(encoding="utf-8-sig", newline="") as f:
        for r in csv.DictReader(f):
            if r["iso_country"] == "RO" and r["ident"] in AIRPORTS:
                points[r["ident"]] = r
    rows, missing = [], []
    for icao in AIRPORTS:
        total = carried[f"RO_{icao}"].get(year)
        p = points.get(icao)
        if p is None:
            raise ValueError(f"no OurAirports position for {icao}")
        if not total:
            missing.append(p["name"])
            continue
        at = where.place(float(p["longitude_deg"]), float(p["latitude_deg"]), settle=False)
        if at is None:
            raise ValueError(f"{p['name']} has no land hex within reach")
        hub = "L" if total >= HUB_PAX["L"] else "M" if total >= HUB_PAX["M"] else "S"
        dep = departing[f"RO_{icao}"]
        rows.append(dict(id=p["iata_code"] or icao, name=p["name"], city=p["municipality"] or None, hub=hub,
                         enplanements=round(dep[year]) if dep.get(year) else None,
                         enplanements_prev=round(dep[year - 1]) if dep.get(year - 1) else None,
                         passengers=round(total), year=year, **at))
    rows.sort(key=lambda r: -r["passengers"])
    return rows, year, missing


def port_rows(where):
    d = _by_time(eurostat("mar_mg_aa_pwhd", freq="A", unit="THS_T", direct="TOTAL"), "rep_mar")
    ro = {k: v for k, v in d.items() if k.startswith("RO")}
    unknown = set(ro) - set(PORTS)
    if unknown:
        raise ValueError(f"new Romanian ports in mar_mg_aa_pwhd: {sorted(unknown)}; add them to PORTS")
    rows = []
    for code, (id, name, kind, lon, lat) in PORTS.items():
        year = max(ro[code])
        at = where.place(lon, lat)
        rows.append(dict(id=id, name=name, type=kind, rank=len(rows) + 1, tons=round(ro[code][year] * 1000), year=year,
                         placed_at="port point", **at))
    return rows


def infrastructure_doc(source_dir, grid, xy, owners, where):
    links = road_rail_links(source_dir, grid, xy, owners)
    airports, year, missing = airport_rows(source_dir, where)
    ports = port_rows(where)
    print(f"    infrastructure: {len(links['roads'])} road links, {len(links['rail'])} rail links, "
          f"{len(airports)} airports ({year}; no figure: {missing}), ports: {[(p['name'], p['tons']) for p in ports]}")
    rules = {
        "roads": f"Natural Earth 1:10m roads at scale rank {ROAD_LAST} or less, sampled every 4 km and snapped to "
                 "hex-centre links. Class 0 (main highways) is what Natural Earth flags as an expressway, class 1 the rest; "
                 "ferry routes are left out. "
                 "Natural Earth is map art, not a survey: motorways opened since its release, and smaller national "
                 "roads, are missing.",
        "rail": f"Natural Earth 1:10m railroads, sampled every 4 km and snapped to hex-centre links; tier 0 (main "
                f"line) is scale rank {RAIL_MAIN} or less, as in the other editions.",
        "ports": f"Romania's ports in Eurostat's main-ports table (goods handled, {ports[0]['year']}): only Constanța. "
                 "The Danube ports (Galați, Brăila, Giurgiu and others) are in no open port-level table and are not "
                 "shown.",
        "airports": f"Every Romanian airport with a passenger figure for {year} in Eurostat (avia_paoa), placed by ICAO "
                    "code with OurAirports. Boardings are departing passengers as reported, not an estimate. Hub "
                    f"classes by passengers carried: large {HUB_PAX['L']:,}+, medium {HUB_PAX['M']:,}+, small the rest."
                    + (f" No {year} figure, so not shown: {', '.join(missing)}." if missing else ""),
    }
    return dict(version=1, vintage={"roads": "Natural Earth v5.1.2 (1:10m)", "rail": "Natural Earth v5.1.2 (1:10m)",
                                    "ports": f"Eurostat, goods handled {ports[0]['year']}",
                                    "airports": f"Eurostat, passengers {year}"},
                sources=["natural_earth_transport", "ourairports", "eurostat_airports", "eurostat_ports"],
                road_classes=ROAD_CLASSES, rail_tiers=RAIL_TIERS, rules=rules, hubs=HUBS, ports=ports,
                airports=airports, **links)


# ------------------------------------------------------------------------------------------- wonders.json
def unesco_list(source_dir):
    """[(UNESCO id, name, first inscription year)] from UNESCO's page for Romania."""
    s = (source_dir / UNESCO_FILE).read_text(encoding="utf8")
    seg = s[s.index("Properties inscribed"):]
    seg = seg[:seg.index("Tentative")]  # cultural and natural lists; the tentative list follows
    out = []
    for m in re.finditer(r'href="/en/list/(\d+)[^"]*"[^>]*>(.*?)</a>\s*\((\d{4})', seg, re.S):
        out.append((m.group(1), html.unescape(re.sub(r"<[^>]+>", "", m.group(2))).strip(), int(m.group(3))))
    if not out:
        raise ValueError("no properties found on UNESCO's page: has its layout changed?")
    return out


def unesco_points(where):
    """{UNESCO id: (lon, lat, label)}: the property's own Romanian point, else its first Romanian component's."""
    own, parts = {}, defaultdict(list)
    for r in wd.rows("wd_unesco.csv"):
        if r["lon"] is None:
            continue
        whs = r["whs"].strip()  # "1552rev", "598bis", "1133ter-050": the property's number, then its revisions and parts
        base = re.match(r"\d+", whs).group()
        if "-" not in whs:
            own.setdefault(base, (r["lon"], r["lat"], r["label"] or r["qid"]))
        else:
            parts[base].append((whs, r["lon"], r["lat"], r["label"] or r["qid"]))
    out = {}
    for base in set(own) | set(parts):
        p = own.get(base)
        if p and where.place(p[0], p[1]) is not None and _in_romania(where, p[0], p[1]):
            out[base] = p
            continue
        for _, lon, lat, label in sorted(parts.get(base, [])):
            if _in_romania(where, lon, lat):
                out[base] = (lon, lat, label)
                break
    return out


def _in_romania(where, lon, lat):
    x, y = (float(v) for v in where.xy(lon, lat))
    cell = where.grid.cell_at(x, y)
    return cell >= 0 and where.owners[cell] >= 0


def wonders_doc(source_dir, where):
    listed = unesco_list(source_dir)
    points = unesco_points(where)
    out, at_part = [], []
    for k, (whs, name, year) in enumerate(sorted(listed, key=lambda w: w[1]), 1):
        p = UNESCO_POINT.get(whs) or points.get(whs)
        if p is None:
            raise ValueError(f"no Romanian point for UNESCO {whs} {name}: add one to UNESCO_POINT")
        at = where.place(p[0], p[1])
        if p[2] != name:
            at_part.append(f"{UNESCO_SHORT[whs]} at {p[2]}")
        out.append(dict(id=f"unesco-{whs}", name=name, short=UNESCO_SHORT[whs], kind=UNESCO_KIND.get(whs, "landmark"),
                        rule="world_heritage", rank=k, metrics={"inscribed": year}, **at, cells=None, curated=False))
    print(f"    wonders: {len(out)} World Heritage properties; drawn at a point of: {at_part}")
    latest = max(y for _, _, y in listed)
    return {
        "version": 1, "vintage": {"world_heritage": f"UNESCO World Heritage List, inscriptions to {latest}"},
        "sources": ["unesco_whc", "wikidata_unesco"], "national": {},
        "rules": [{"id": "world_heritage", "kind": "landmark", "kinds": ["natural", "landmark"], "year": latest,
                   "listed": "UNESCO World Heritage Site",
                   "text": f"Every Romanian property on UNESCO's World Heritage List ({len(out)}), one point each. A "
                           "property made of many sites (the painted churches, the fortified churches, the wooden "
                           "churches, the beech forests, the Roman frontier) is drawn at its own Wikidata point or at "
                           "one of its Romanian parts. Ordered by name, not ranked."}],
        "wonders": out}


def write_layers(write, source_dir, grid, xy, owners, states, county, counties, places):
    where = Places(grid, xy, owners, states, county, counties, places)
    write("infrastructure", infrastructure_doc(source_dir, grid, xy, owners, where))
    write("wonders", wonders_doc(source_dir, where))
    return where
