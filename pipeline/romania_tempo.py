"""A small client for INS TEMPO-Online (statistici.insse.ro:8077), the Romanian statistics institute's database.

TEMPO has no documented API. Its web app talks to two JSON endpoints, which community wrappers
(github.com/CIDS-UBB/pytempo, github.com/gov2-ro/tempo-ins-dump) also use:

    GET  tempo-ins/matrix/<CODE>   a table's dimensions and their options
    POST tempo-ins/pivot           a selection -> CSV (labels, then the value)

A selection ("encQuery") lists option ids per dimension, comma-joined, dimensions joined by ':' in dimensionsMap order.
Locality tables are asked for one county at a time, so each request stays well under the server's cell limit.
Every answer is cached under data/raw/romania/tempo/, so a rebuild never touches the network; delete a file (or pass
force) to refresh it. Locality labels start with the SIRUTA code ("1017 MUNICIPIUL ALBA IULIA"), the join key.
"""

from __future__ import annotations

import csv
import io
import json
import time
import urllib.request
from pathlib import Path

from .core.paths import RAW

BASE = "http://statistici.insse.ro:8077/tempo-ins/"
SITE = "http://statistici.insse.ro:8077/tempo-online/"
CACHE = RAW / "romania" / "tempo"
PAUSE_S = 0.4  # between live requests: INS answers 200 with an empty body when pushed too hard
UA = "rociv-data-pipeline/0.1 (open-data map of Romania)"


def _get(url: str, body: dict | None = None, timeout: int = 120) -> bytes:
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(url, data=data, headers={"User-Agent": UA, **(
        {"Content-Type": "application/json"} if data else {})})
    for attempt in range(6):
        try:
            with urllib.request.urlopen(req, timeout=timeout) as r:
                out = r.read()
            if out.strip():
                time.sleep(PAUSE_S)
                return out
        except OSError as e:  # timeouts and dropped connections: the server having a bad moment
            last = e
        time.sleep(2 * (attempt + 1) ** 2)
    raise RuntimeError(f"TEMPO did not answer {url}: {locals().get('last', 'empty body')}")


def meta(code: str, force: bool = False) -> dict:
    path = CACHE / f"meta_{code}.json"
    if force or not path.exists():
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(_get(BASE + f"matrix/{code}"))
    return json.loads(path.read_text(encoding="utf8"))


def _norm(label: str) -> str:
    return " ".join(label.split()).lower()


def _pivot(code: str, m: dict, selection: list[list[int]], cache: Path, force: bool) -> list[list[str]]:
    if force or not cache.exists():
        body = {"language": "ro", "encQuery": ":".join(",".join(map(str, ids)) for ids in selection),
                "matCode": code, "matMaxDim": m["details"]["matMaxDim"], "matUMSpec": m["details"]["matUMSpec"]}
        cache.parent.mkdir(parents=True, exist_ok=True)
        cache.write_bytes(_get(BASE + "pivot", body))
    rows = list(csv.reader(io.StringIO(cache.read_text(encoding="utf8")), skipinitialspace=True))
    return rows[1:]


def locality_table(code: str, pick: dict[int, list[str]] | None = None, years: list[int] | None = None,
                   force: bool = False) -> list[dict]:
    """Every row of a TEMPO table that has a county and a locality dimension.

    `pick` maps a dimension's position (0-based, in dimensionsMap order) to the option labels to ask for; any other
    non-territorial, non-year dimension takes its "Total" option (or every option if it has no total, like the unit).
    `years` defaults to every year. Returns dicts: siruta (str), county (label), year (int), dims (labels of the
    picked dimensions, by position) and value (float, or None where INS prints ':' or '-')."""
    m = meta(code, force)
    d = m["details"]
    dims = m["dimensionsMap"]
    jud, loc = d["nomJud"] - 1, d["nomLoc"] - 1
    if jud < 0 or loc < 0:
        raise ValueError(f"{code} has no county and locality dimensions")
    year_dim = next(i for i, dim in enumerate(dims) if dim["options"][0]["label"].strip().startswith("Anul"))
    pick = pick or {}
    fixed: list[list[int] | None] = []
    for i, dim in enumerate(dims):
        opts = dim["options"]
        if i in (jud, loc):
            fixed.append(None)
        elif i == year_dim:
            wanted = {f"anul {y}" for y in years} if years else None
            ids = [o["nomItemId"] for o in opts if wanted is None or _norm(o["label"]) in wanted]
            if years and len(ids) != len(years):
                have = [o["label"].strip() for o in opts]
                raise ValueError(f"{code}: years {years} not all in {have}")
            fixed.append(ids)
        elif i in pick:
            wanted = {_norm(x) for x in pick[i]}
            ids = [o["nomItemId"] for o in opts if _norm(o["label"]) in wanted]
            if len(ids) != len(wanted):
                raise ValueError(f"{code}: dim {i} ({dim['label']}) lacks {pick[i]}")
            fixed.append(ids)
        else:
            total = [o["nomItemId"] for o in opts if _norm(o["label"]) == "total"]
            fixed.append(total or [o["nomItemId"] for o in opts])
    counties = [o for o in dims[jud]["options"] if _norm(o["label"]) != "total"]
    out = []
    for c in counties:
        localities = [o["nomItemId"] for o in dims[loc]["options"] if o.get("parentId") == c["nomItemId"]]
        selection = [ids if ids is not None else ([c["nomItemId"]] if i == jud else localities)
                     for i, ids in enumerate(fixed)]
        tag = "-".join(str(y) for y in years) if years else "all"
        picked = "_".join(f"{i}{len(v)}" for i, v in sorted(pick.items()))
        rows = _pivot(code, m, selection, CACHE / code / f"{c['nomItemId']}_{tag}{'_' + picked if picked else ''}.csv",
                      force)
        for r in rows:
            label = r[loc].strip()
            siruta = label.split(" ", 1)[0]
            if not siruta.isdigit():
                continue
            raw = r[-1].strip()
            try:
                value = float(raw)
            except ValueError:
                value = None
            out.append({"siruta": siruta, "county": r[jud].strip(), "year": int(r[year_dim].split()[-1]),
                        "dims": {i: r[i].strip() for i in pick}, "value": value})
    return out


def source_url(code: str) -> str:
    """Where a person checks a TEMPO table by hand."""
    return f"{SITE}#/pages/tables/insse-table?matCode={code}"
