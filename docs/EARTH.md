# Earth: every edition on one map

An edition is one country on a map of its own. Earth puts every edition on the same map, where the country is in the
world: the United States and Canada joined along their border, Malaysia across the Pacific, and the rest of the
world around them, drawn fainter because nobody has made it an edition yet. You scroll from one country into the
next, as on a strategy game's world map.

It opens at `?map=earth`. The map menu lists it on every page ("Earth: all editions"), and so does the world map's
list of editions.

## What it shows, and what it leaves to the editions

- **The same map as the editions draw**: terrain, rivers, coasts, region borders and names, city tiles and city
  banners, by the same code (`web/js/render/`). The border between two editions is drawn as a national border.
- **A card for whatever is picked**: a city (its population with its year, its region), a region (its cities), an
  edition, or a country without an edition. A city's and a region's card link into the edition, opened on that place.
- **A search over every edition's cities and regions**, one button per edition that flies to it, and a minimap of
  the whole plane.
- **No figures side by side.** The editions' numbers come from different statistical offices and years (populations
  alone are for 2025 in two editions and 2026 in the third). Earth shows no lens, no report and no ranking, so it
  never compares them. A city's population is the one figure it shows, with its year. Everything else is one click
  away, in the edition.

## How the editions are joined

`pipeline/earth.py` builds `web/data/earth/` from the editions' published files and the world's outlines. It needs
no raw inputs and no network, and takes a few seconds:

```sh
uv run python -m pipeline.earth            # rebuild web/data/earth/
uv run python -m pipeline.earth --check    # say whether it is up to date, and change nothing
```

Run it after anything it reads has changed: an edition's `world.json`, `cities.json`, `nation.json` or `edition.json`,
`editions.json`, or `world-outlines.json`. `earth.json` records the SHA-256 of each of those files, and
`tests/test_earth.py` fails while they differ from the files in the repository.

### Charts

A **chart** is a hex lattice with the land of one or more editions on it.

- An edition that borders no other edition is a chart by itself: its own lattice and its own `world.json`, read as
  it is. Malaysia's 6 km hexes stay 6 km hexes.
- Editions that share a land border share a chart, so that the border is one line of hexes and not two lattices
  meeting at an angle. `JOINED` in `pipeline/earth.py` lists them: the United States and Canada are the chart `na`.

A joined chart is the **first edition's own lattice, grown** to hold the others:

1. Columns are added on the left and rows on top, an even number of rows, so every hex of the first edition keeps
   its place and its neighbours. Each hex the first edition owns is copied as it is: same terrain, same region.
   The U.S. half of the chart is the U.S. edition's map, hex for hex.
2. Every other hex looks up the joined edition's map at its own centre (through the two projections, see below).
   Where that map has the joined edition's land, the hex takes that hex's terrain and region.
3. Along the border the two lattices never agree on every hex. A hex the first edition's map calls a neighbour's
   land goes to the joined edition when it owns ground within 15 km of the hex's centre (six points around the
   centre are tried). Where its map has water there instead, a lake or an inlet the first edition's coarser view of
   its neighbours missed, the hex is water.
4. Elsewhere inside the first edition's map, its sea and its other neighbours stay as it has them. Outside it, the
   chart shows what the joined edition's map shows, and open sea where no map reaches.
5. Sea beside land is coast, whichever map each came from.

Cities of the first edition keep their hexes. A joined edition's city takes the hex at its true position when that
hex is its own country's and free, else the nearest such hex (its own region's first), up to three hexes away; of
Canada's 152 cities, 119 are on the hex at their position and none is more than two away. Each edition's rivers are
drawn where the chart's hexes are that edition's.

`tests/test_earth.py` checks all of this on the built files: the first edition's hexes unchanged, every hex equal to
the hex it says it comes from, no land left unowned between two editions, every city on a hex of its own country.

### The projection north of the 49th parallel

The U.S. edition is drawn in an Albers equal-area conic that suits the lower 48 states. Albers keeps areas true by
squeezing the far north flat: at 70°N a shape is 1.9 times as wide as it is tall, and at 80°N five times. Canada
reaches 83°N.

So the joined chart uses that projection up to 49.5°N, north of every U.S. hex, and continues the same cone
conformally beyond it (`CappedAlbers` in `pipeline/core/projections.py`). The meridians stay the same straight
lines, so the two parts meet without a seam, and north of the cap shapes stay true while sizes grow slowly:

| Latitude | 45°N | 50°N | 60°N | 70°N | 80°N |
| --- | --- | --- | --- | --- | --- |
| Map km per true km | 1.00 | 1.02 | 1.09 | 1.24 | 1.59 |

A 25 km hex of the chart therefore covers a little less ground in the Arctic than in Ontario, and Canada has about
a quarter more hexes on Earth (7,196) than in its own edition (5,665), which uses the Canada Atlas Lambert
projection. A hex of Canada on Earth is not a hex of the Canada edition: it shows the terrain of the edition's hex
at its centre.

### Each edition's projection

To find one edition's hex from another's, the build needs to know where each map's km are on the globe. Every
edition's manifest declares it ([EDITIONS.md](EDITIONS.md#projection)): the projection and the place of the map's
top-left corner in it. `pipeline/core/projections.py` implements the three in use (spherical Albers, Lambert
conformal conic and Lambert azimuthal equal-area on an ellipsoid) in plain Python. `tests/test_projections.py`
checks them against values from pyproj, and checks each manifest against its edition's own map: through the declared
projection, the edition's hexes must lie on its country in the world's outlines, and better than with the map moved
60 km any way.

### The plane

The charts sit on one plane in km: an equirectangular world, true to scale along 38°N, centred on Greenwich, from
60°S to 84°N. Each chart is placed so that the middle of its land is where the plane has it. Inside a chart
everything is in the chart's own projection, undistorted; between two charts, distances and bearings are those of
the plane.

### The lands around

The rest of the world comes from `world-outlines.json`, the world map's outlines:

- **Near lands**: within 2,200 km of a chart's own land, countries are drawn as outlines in the chart's projection,
  so that Mexico continues from the hexes of northern Mexico that the U.S. edition already has.
- **Far lands**: everything else is 75 km hexes on the plane, each with a strength from 1 to 9. A far hex appears
  2,000 km from every edition's land and is at full strength 3,600 km away, and keeps clear of where the charts and
  their near lands are drawn. Between the two there is sea: a land 2,000 km from the nearest edition is in neither.

### The fog

The browser decides how much of each chart to show (`web/js/earth/fog.js`), from the distance of every point to the
editions' own land:

- A chart's hexes show at full strength on that land and on the water it encloses (Hudson Bay, the Great Lakes:
  water narrower than 960 km between two shores counts as inside), and fade out a short way beyond. How far depends
  on the chart: an edition's map ends 120 to 400 km off its coast, and the hexes are gone before the nearest such
  edge (at most 420 km out), so the edge of a map is never seen as a straight line.
- The near lands fade between 420 and 1,900 km.

## The files

```
web/data/earth/
  earth.json    the plane, the editions, the charts' places, the far lands, and what the files were built from
  na.json       a joined chart: its world (as an edition's world.json), its cities, its near lands, where hexes come from
  my.json       an edition's own chart: its cities and near lands (its world is web/data/my/world.json)
```

`earth.json`:

```jsonc
{
  "version": 1,
  "built_from": {"version": 1, "editions.json": "<sha256>", "us/world.json": "<sha256>", "...": "..."},
  "plane": {"width": 31544.3, "height": 17699.0, "lat_ts": 38.0, "x0": -15772.1, "y0": -11027.3},
                               // km; (x + x0) / (R cos lat_ts) is a longitude, -(y + y0) / R a latitude, in radians
  "fog": {"near_km": 2200.0},  // how far from an edition's land the near lands are drawn
  "editions": [{
    "id": "ca", "name": "Canada", "emblem": "🇨🇦", "chart": "na",
    "regions": [49, 13],        // its regions' place in the chart's list of regions: first, count
    "hexes": 7196,
    "box": [x0, y0, x1, y1],    // its land's box, plane km
    "centre": [x, y],           // the middle of its hexes, where its name is drawn
    "year": 2025,               // its nation.json's year: the year of its cities' populations
    "the": "Canada",            // its manifest's nation.the
    "terms": {"region": {"one": "Province or territory", "many": "Provinces & territories"}, "area": {"one": "city", "many": "cities"}}
                                // its manifest's words; a region's "extra" names the one that is not a region in name (DC)
  }],
  "charts": [{
    "id": "na", "name": "North America", "file": "na.json", "x": 4585.2, "y": 500.0,   // its corner on the plane
    "width": 6356.9, "height": 7951.7, "grid": {"radius": 25.0, "cols": 148, "rows": 214},
    "editions": ["us", "ca"],
    "world": "my/world.json"    // only on an edition's own chart: its world.json, relative to web/data/
  }],
  "countries": {"MX": "Mexico"},   // the name of every country among the near and far lands
  "far": {
    "grid": {"radius": 75.0, "cols": 244, "rows": 159},   // a hex lattice over the plane
    "countries": ["AF", "..."],
    "cells": [int], "strength": [1..9], "country": [index into countries]   // one entry per far hex
  }
}
```

A chart's file:

```jsonc
{
  "version": 1, "id": "na",
  "world": { /* world.json (DATA_CONTRACTS.md) without `county`; each of `states` has "nation": the edition's id;
                `projection` is the lattice's, as the terrain art reads it */ },
  "cities": [{"id": "ca-535", "ed": "ca", "name": "Toronto", "full": "Toronto · Census metropolitan area",
              "states": ["ON"], "metro": true, "capital": false, "x": 4220.1, "y": 5602.2, "cell": 22149,
              "population": 7108874}],   // every edition's, largest first; x, y in chart km
  "near": [{"id": "MX", "pts": [x0, y0, x1, y1, "..."]}],   // outlines, plane km
  "src": {"editions": ["us", "ca"], "edition": [int], "cell": [int]}
          // per hex: which edition it comes from (-1: none, open sea) and which of that edition's hexes
}
```

`src` is there for what comes next: with it, any per-hex figure of an edition (a lens) can be read on the chart
without building it again.

## The page

`web/js/boot.js` opens `web/js/earth/main.js` for `?map=earth`. No edition is loaded: `web/js/app/edition.js` hands
the engine's modules a bare manifest, so each uses its neutral wording.

| Module | What |
| --- | --- |
| `earth/scene.js` | The data as the page uses it: charts, editions, lands, and what is at a point of the map |
| `earth/fog.js` | The distance fields and the two masks |
| `earth/render.js` | The layers: sea and far lands, near lands, each chart through `render/map.js`, the editions' names; then marks and banners every frame |
| `earth/minimap.js` | The whole plane in small |
| `earth/main.js` | The page: camera, input, the card, the second row, search, the address |

The first row is every map's: `ext/ports` adds the map menu's entries and the World button, and opens the world view
and the community maps above Earth as it does above an edition.

The address keeps the view, as an edition's does: `#city=ca.ca-535` and `#state=us.TX` (the edition's id, a dot, the
city's or region's own id), `#nation=my`, `#land=MX`, and `at=x,y,zoom` in plane km.

The browser harness records Earth too ([HARNESS.md](HARNESS.md)):

```sh
uv run --group harness python -m harness record --edition earth --out out/shots
```

## Putting a new edition on Earth

1. Declare the map's projection in its `edition.json` ([EDITIONS.md](EDITIONS.md#projection)).
2. Run `uv run python -m pipeline.earth`. The edition appears as a chart of its own, at its place, with its near
   lands and its button.
3. If it shares a land border with an edition already there, add it to that chart in `JOINED`
   (`pipeline/earth.py`), after the chart's first edition, and run the build again. Read the counts it prints, and
   look at the border in the browser.

## Limits

- Alaska and Hawaii have no hexes: the U.S. edition's map leaves them out, so here they are outlines and far hexes.
- A joined edition's hexes are looked up, not rebuilt from its sources, so its coast can differ by a hex from its
  own edition's, and 33 of Canada's cities sit one or two hexes from their true position.
- A joined chart must be in its first edition's projection, which for now means an Albers map with a cap. Joining
  editions around a different first edition needs its projection continued the same way.
- The outlines of the near lands are the world map's, simplified to about 24 km, and drawn rounded: they are
  context, not a map. An island under 120 km² is left out (the outlines keep such islets as two or three points).
- The plane does not wrap around: the map ends at the 180th meridian.
