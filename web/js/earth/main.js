// Earth: every EarthCiv edition on one map (?map=earth; boot.js opens it; docs/EARTH.md).
//
// An edition's page (main.js) draws one country and everything known about it. This page draws all of them where they
// are in the world, joined along their borders, with the same terrain, rivers, borders, region names and city banners,
// and opens the selected city, region or country on the shared map. Its card reads local figures from that edition.
//
// The page's own parts: scene.js (the data), fog.js (how far the hexes show around an edition's land), render.js
// (drawing), minimap.js. The top row is the same as on every other map: ext/ports adds the map menu's entries and
// the World button, and opens the world view and the community maps above this page as it does above an edition.
import { createEmitter, createHashState, createModes } from "../app/api.js";
import { DATA_URL, EDITIONS } from "../app/edition-index.js";
import { EARTH, declareCanonical } from "../app/home.js";
import { initSearch } from "../app/search.js";
import { Camera } from "../camera.js";
import { esc, int, popShort } from "../format.js";
import { icon } from "../ui/icon.js";
import { EARTH_LABEL, EARTH_VALUE, editionIcon, fitMenu, flagEmoji, drawsFlags, menuLabel } from "../ui/mapPicker.js";
import { initMobile } from "../ui/mobile.js";
import { hideTooltip, showHtmlTooltip } from "../ui/tooltip.js";
import { placeFacts } from "./details.js";
import { createEarthMinimap } from "./minimap.js";
import { NAME_UNTIL_PX, createPainter, createRenderer } from "./render.js";
import { citiesOfRegion, loadScene, pickAt, refOf, regionBox, regionOf } from "./scene.js";

const TITLE = "EarthCiv — Earth: every edition on one map";
const DESCRIPTION = "Every EarthCiv edition on one hex map. Cross borders and explore cities and regions without leaving the map.";
const TOPBAR_H = 40;
const CARD_W = 344; // the card's width and margin (css/earth.css)
const DOUBLE_MS = 260;
const TOUCH_SLOP = 10;
const FLICK_MS = 100;
const PAN_SPEED = 750; // px per second while an arrow key is held
const MAX_TOUCH_DPR = 2;
const SELECT_ANIM_MS = 33;
const WORLD_HASH_URL = (iso) => `${new URL(".", location.href).pathname}#country=${encodeURIComponent(iso)}`;

const isMobile = () => matchMedia("(max-width: 700px)").matches;
const coarsePointer = () => matchMedia("(pointer: coarse)").matches;

function loadCss(href) {
  if (document.querySelector(`link[data-earth-css]`)) return;
  const link = document.createElement("link");
  link.rel = "stylesheet";
  link.href = new URL(href, import.meta.url).href;
  link.dataset.earthCss = "1";
  document.head.append(link);
}

// The longitude the viewer is probably at, from the device's time zone (nothing leaves the browser).
function homeLongitude() {
  try {
    return Math.max(-165, Math.min(165, -new Date().getTimezoneOffset() / 4));
  } catch {
    return 0;
  }
}

export async function openEarth() {
  document.body.classList.add("earth");
  loadCss("../../css/earth.css?v=20261130b");
  document.title = TITLE;
  document.querySelector('meta[name="description"]')?.setAttribute("content", DESCRIPTION);
  declareCanonical(EARTH.id);

  // The map menu names this map at once; ext/ports adds the world map and the community maps when it has loaded.
  const picker = document.getElementById("country-picker");
  picker.replaceChildren(new Option(EARTH_LABEL, EARTH_VALUE), ...EDITIONS.map((e) => new Option(menuLabel(editionIcon(e), e.name), e.id)));
  picker.value = EARTH_VALUE;
  picker.disabled = true;
  fitMenu(picker);
  document.fonts?.ready?.then(() => fitMenu(picker));

  const scene = await loadScene(DATA_URL);
  const canvas = document.getElementById("map");
  const cam = new Camera(scene.plane.width, scene.plane.height);
  const state = { hover: null, sel: null, bannerBounds: null };
  const painter = createPainter(scene);
  const renderer = createRenderer({ canvas, scene, cam, state, painter });
  const events = createEmitter();
  const app = {};
  const modes = createModes(app);
  const visible = (chart, x, y, layer) => painter.strength(chart, x, y, layer);

  // A line that says what to do, until the visitor does something.
  const hint = document.createElement("div");
  hint.className = "earth-hint";
  hint.innerHTML = coarsePointer()
    ? `<b>Drag</b> to cross the border · <b>pinch</b> to zoom · <b>tap</b> a city`
    : `<b>Drag</b> to cross the border · <b>scroll</b> to zoom · <b>click</b> a city or a region`;
  document.body.append(hint);

  let queued = false;
  let lastFrame = 0;
  let animTimer = 0;
  let userMoved = false;
  let gestureZoom = false;
  let topbarH = TOPBAR_H;
  let lastUrlCamSig = "";
  let minimap = null;
  const paused = () => !!modes.mode; // the world view or a community map covers this page

  // --- frame loop --------------------------------------------------------------------------------------------------
  function frame(now) {
    queued = false;
    if (paused()) { lastFrame = 0; return; }
    const dt = lastFrame ? (now - lastFrame) / 1000 : 1 / 60;
    const moving = cam.step(dt);
    state.bannerBounds = { x0: 0, x1: cam.w - (cardShown() && !isMobile() ? CARD_W : 0), y0: topbarH, y1: cam.h - (isMobile() ? 64 : 0) };
    renderer.draw(moving, gestureZoom);
    minimap?.draw();
    lastFrame = moving ? now : 0;
    const f = cam.flight;
    const sig = f ? `f${f.x1},${f.y1},${f.s1}` : `${cam.x},${cam.y},${cam.scale}`;
    if (sig !== lastUrlCamSig) {
      lastUrlCamSig = sig;
      url.schedule();
    }
    if (moving) requestDraw();
    else if (renderer.animating() && !document.hidden && !animTimer) {
      animTimer = setTimeout(() => { animTimer = 0; requestDraw(); }, SELECT_ANIM_MS);
    }
  }
  function requestDraw() {
    if (queued) return;
    queued = true;
    requestAnimationFrame(frame);
  }

  // --- view --------------------------------------------------------------------------------------------------------
  // The box of every edition's land, with some of the sea and the lands around them.
  const allBox = (() => {
    const b = scene.editions.reduce((a, e) => [Math.min(a[0], e.box[0]), Math.min(a[1], e.box[1]), Math.max(a[2], e.box[2]), Math.max(a[3], e.box[3])],
      [Infinity, Infinity, -Infinity, -Infinity]);
    const m = Math.max(b[2] - b[0], b[3] - b[1]) * 0.035;
    return [b[0] - m, b[1] - m, b[2] + m, b[3] + m];
  })();
  // The longitude of a plane x (the plane is equirectangular, pipeline/earth.py), to choose the edition nearest a viewer.
  const kmPerDegree = (40030.2 / 360) * Math.cos((scene.plane.lat_ts * Math.PI) / 180);
  const lonOf = (x) => (x + scene.plane.x0) / kmPerDegree;

  /** The part of the screen the top bar and an open card leave to the map (css px). */
  function visibleArea(card = cardShown()) {
    if (isMobile()) return { x0: 0, y0: topbarH, x1: cam.w, y1: cam.h - (card ? cardEl.offsetHeight + 16 : 64) };
    return { x0: 0, y0: topbarH, x1: cam.w - (card ? CARD_W : 0), y1: cam.h };
  }
  /** Centre and scale that frame a plane box in `area`, with css-px padding. */
  function frameOf(box, area, pad = 36, maxScale = cam.maxScale) {
    const w = Math.max(40, area.x1 - area.x0 - 2 * pad), h = Math.max(40, area.y1 - area.y0 - 2 * pad);
    const s = Math.min(maxScale, w / Math.max(1, box[2] - box[0]), h / Math.max(1, box[3] - box[1]));
    const ax = (area.x0 + area.x1) / 2, ay = (area.y0 + area.y1) / 2;
    return { x: (box[0] + box[2]) / 2 - (ax - cam.w / 2) / s, y: (box[1] + box[3]) / 2 - (ay - cam.h / 2) / s, s };
  }
  /** The scale at which every edition fits: zoom levels in addresses are relative to it. */
  const fitScale = () => frameOf(allBox, visibleArea(false), 56).s;
  // The opening view: every edition, where a screen is wide enough to show them all at a readable size; on a phone
  // held upright, the edition nearest the viewer (its longitude comes from the time zone).
  function homeView() {
    const area = visibleArea(false);
    const all = frameOf(allBox, area, 56);
    const largest = Math.max(...scene.editions.map((e) => (e.box[2] - e.box[0]) * all.s));
    if (largest >= 150 || scene.editions.length < 2) return all;
    const lon = homeLongitude();
    const near = scene.editions.reduce((a, b) => (Math.abs(lonOf(a.centre[0]) - lon) <= Math.abs(lonOf(b.centre[0]) - lon) ? a : b));
    // ...with the editions it is joined to: the whole chart's land.
    const box = near.chart.editions.reduce((a, e) => [Math.min(a[0], e.box[0]), Math.min(a[1], e.box[1]), Math.max(a[2], e.box[2]), Math.max(a[3], e.box[3])], near.box);
    return frameOf(box, area, 18);
  }
  function home({ fly = false } = {}) {
    if (!(cam.w > 160 && cam.h > 160)) return false;
    const h = homeView();
    cam.minScale = Math.min(h.s, fitScale()) * 0.55;
    if (fly) cam.flyTo(h.x, h.y, h.s, 700);
    else {
      cam.stop();
      cam.x = h.x;
      cam.y = h.y;
      cam.scale = h.s;
    }
    userMoved = false;
    requestDraw();
    return true;
  }
  function flyToBox(box, { pad = 40, maxScale = cam.maxScale, card = cardShown() } = {}) {
    const f = frameOf(box, visibleArea(card), pad, maxScale);
    cam.flyTo(f.x, f.y, cam.clampScale(f.s), 750);
    userMoved = true;
    requestDraw();
  }
  function flyToPoint(x, y, s) {
    s = cam.clampScale(s);
    const a = visibleArea();
    cam.flyTo(x - ((a.x0 + a.x1) / 2 - cam.w / 2) / s, y - ((a.y0 + a.y1) / 2 - cam.h / 2) / s, s, 750);
    userMoved = true;
    requestDraw();
  }

  function resize() {
    fitMenu(picker);
    let dpr = window.devicePixelRatio || 1;
    if (coarsePointer()) dpr = Math.min(dpr, MAX_TOUCH_DPR);
    topbarH = document.getElementById("topbar")?.offsetHeight || TOPBAR_H;
    const cw = Math.max(1, innerWidth), ch = Math.max(1, innerHeight);
    renderer.resize(cw, ch, dpr);
    cam.resize(cw, ch);
    if (!userMoved || !(cam.scale > 0)) home();
    else cam.minScale = fitScale() * 0.55;
    requestDraw();
  }

  function moved() {
    userMoved = true;
    hideTooltip();
    hint.hidden = true;
    url.schedule();
  }

  function showAllEditions() {
    hint.hidden = true;
    select(null);
    flyToBox(allBox, { pad: 56 });
  }

  // --- the card ----------------------------------------------------------------------------------------------------
  const cardEl = document.createElement("aside");
  cardEl.id = "earth-card";
  cardEl.className = "panel earth-card";
  cardEl.hidden = true;
  cardEl.setAttribute("role", "region");
  cardEl.setAttribute("aria-label", "Details");
  document.body.append(cardEl);
  const cardShown = () => !cardEl.hidden;
  const announceEl = document.getElementById("announce");
  const announce = (text) => {
    if (!announceEl) return;
    announceEl.textContent = "";
    setTimeout(() => (announceEl.textContent = text), 30);
  };

  const emblemOf = (ed) => editionIcon(ed);
  // The edition of a country in the world's outlines: an edition's id is its country's code in lower case.
  const editionOfLand = (iso) => scene.editionById.get(String(iso || "").toLowerCase()) || null;
  const yearOf = (ed) => (ed.year ? ` <span class="ec-year">(${esc(ed.year)})</span>` : "");
  const regionName = (chart, index) => chart.w.raw.states[index].name;
  const regionTerm = (ed) => ed.terms?.region?.one || "Region";
  // "13 provinces & territories", "1 city": the edition's own words where it has them. A region that is not one in
  // name is counted apart: "48 states and DC".
  const count = (n, term, one, many) => {
    const extra = term?.extra && n > 1 ? 1 : 0;
    const k = n - extra;
    return `${int(k)} ${String(k === 1 ? term?.one || one : term?.many || many).toLowerCase()}${extra ? ` and ${term.extra}` : ""}`;
  };
  const openBtn = (href, label) => `<a class="ec-open" href="${esc(href)}">${esc(label)}<span aria-hidden="true">›</span></a>`;
  const nationLink = (ed) => `<button type="button" class="ec-link" data-nation="${esc(ed.id)}">${esc(ed.name)}</button>`;
  const regionLink = (ed, abbr, name) => `<button type="button" class="ec-link" data-region="${esc(refOf(ed.id, abbr))}">${esc(name)}</button>`;
  const fact = (label, value) => `<div><dt>${esc(label)}</dt><dd>${esc(value)}</dd></div>`;
  const factsPanel = `<details class="ec-details ec-stats">
    <summary>Local statistics</summary><div role="status"></div></details>`;
  const cityRow = (c) => `<button type="button" class="ec-row" data-city="${esc(c.ref)}">
    <span class="ec-row-name">${c.capital ? `<span class="ec-star" title="National capital" aria-label="National capital">★</span>` : ""}${esc(c.name)}</span>
    <span class="ec-row-pop">${popShort(c.population)}</span></button>`;
  const cityList = (cities, title) => (cities.length ? `<div class="ec-sub">${esc(title)}</div><div class="ec-rows">${cities.map(cityRow).join("")}</div>` : "");
  function regionList(ed) {
    const [first, count] = ed.regions;
    const regions = ed.chart.w.raw.states.slice(first, first + count).sort((a, b) => a.name.localeCompare(b.name));
    const rows = regions.map((region) =>
      `<button type="button" class="ec-row" data-region="${esc(refOf(ed.id, region.abbr))}"><span class="ec-row-name">${esc(region.name)}</span></button>`);
    return `<details class="ec-details"><summary>${esc(ed.terms?.region?.many || "Regions")}</summary>
      <div class="ec-rows">${rows.join("")}</div></details>`;
  }
  const head = (kicker, title, sub = "") => `
    <button type="button" class="icon-btn ec-close" data-close aria-label="Close">${icon("close", "✕", { size: 12 })}</button>
    <div class="ec-kicker">${kicker}</div>
    <h2 class="ec-title" tabindex="-1">${title}</h2>
    ${sub ? `<div class="ec-line">${sub}</div>` : ""}`;

  function cardHtml(sel) {
    if (sel.kind === "city") {
      const c = sel.city, ed = c.edition;
      const owner = c.chart.w.raw.owner[c.cell];
      const regions = (c.states?.length ? c.states : [c.chart.w.raw.states[owner]?.abbr]).filter(Boolean);
      const where = owner >= 0 ? regionName(c.chart, owner) : "";
      const regionLinks = regions.map((abbr) => {
        const region = regionOf(scene, ed.id, abbr);
        return region ? regionLink(ed, abbr, regionName(region.chart, region.index)) : esc(abbr);
      });
      return `${head(`<span class="ec-emblem" aria-hidden="true">${esc(emblemOf(ed))}</span>${nationLink(ed)}`,
        `${c.capital ? `<span class="ec-star" title="National capital" aria-label="National capital">★</span>` : ""}${esc(c.name)}`,
        esc(c.full && c.full !== c.name ? c.full : where))}
        <dl class="ec-facts">
          <div><dt>Population</dt><dd>${int(c.population)}${yearOf(ed)}</dd></div>
          ${regionLinks.length ? `<div><dt>${esc(regions.length > 1 ? ed.terms?.region?.many || "Regions" : regionTerm(ed))}</dt><dd>${regionLinks.join(", ")}</dd></div>` : ""}
          ${c.capital ? `<div><dt>Capital</dt><dd>of ${esc(ed.the || ed.name)}</dd></div>` : ""}
        </dl>
        ${factsPanel}`;
    }
    if (sel.kind === "region") {
      const ed = sel.chart.stateEdition[sel.index];
      const st = sel.chart.w.raw.states[sel.index];
      const cities = citiesOfRegion(sel.chart, sel.index);
      return `${head(`<span class="ec-emblem" aria-hidden="true">${esc(emblemOf(ed))}</span>${nationLink(ed)}`, esc(st.name),
        `${esc(regionTerm(ed))} of ${esc(ed.the || ed.name)}`)}
        ${factsPanel}
        ${cityList(cities.slice(0, 6), cities.length > 6 ? `Largest of its ${cities.length} cities on the map${ed.year ? `, ${ed.year}` : ""}` : `Its cities on the map${ed.year ? `, ${ed.year}` : ""}`)}`;
    }
    if (sel.kind === "nation") {
      const ed = sel.edition;
      return `${head("EarthCiv edition", `<span class="ec-emblem" aria-hidden="true">${esc(emblemOf(ed))}</span>${esc(ed.name)}`,
        `${esc(count(ed.regions[1], ed.terms?.region, "region", "regions"))} · ${esc(count(ed.cities.length, null, "city", "cities"))} on the map`)}
        ${factsPanel}${regionList(ed)}
        ${cityList(ed.cities.slice(0, 6), `Largest cities${ed.year ? `, ${ed.year}` : ""}`)}`;
    }
    // Land outside the hexes. It may still be an edition's own country: the parts its map leaves out (the U.S.
    // edition has no hexes for Alaska and Hawaii).
    const own = editionOfLand(sel.id);
    if (own) {
      return `${head(`<span class="ec-emblem" aria-hidden="true">${esc(emblemOf(own))}</span>${esc(own.name)}`, esc(sel.name),
        `This part of ${esc(own.the || own.name)} is beyond the edition's map, so it has no hexes here.`)}
        <button type="button" class="ec-open" data-nation="${esc(own.id)}">Explore ${esc(own.name)} on Earth<span aria-hidden="true">›</span></button>`;
    }
    const flag = /^[A-Z]{2}$/.test(sel.id) && drawsFlags() ? flagEmoji(sel.id) : "";
    return `${head("No EarthCiv edition yet", `${flag ? `<span class="ec-emblem" aria-hidden="true">${flag}</span>` : ""}${esc(sel.name)}`,
      "Drawn from the world's outlines: its hexes arrive with an edition.")}
      ${openBtn(WORLD_HASH_URL(sel.id), `See ${sel.name} on the world map`)}
      <p class="ec-note">The world map lists the community maps of ${esc(sel.name)}, if there are any, and how to add one.</p>`;
  }

  function renderCard() {
    const sel = state.sel;
    cardEl.hidden = !sel;
    document.body.classList.toggle("earth-card-open", !!sel);
    cardEl.innerHTML = sel ? cardHtml(sel) : "";
    const details = cardEl.querySelector(".ec-stats");
    if (!details) return;
    const status = details.querySelector("[role=status]");
    details.addEventListener("toggle", async () => {
      if (!details.open || details.dataset.loaded || status.getAttribute("aria-busy") === "true") return;
      const ed = sel.city?.edition || sel.edition || sel.chart.stateEdition[sel.index];
      const key = sel.kind === "city" ? String(sel.city.id)
        : sel.kind === "region" ? sel.chart.w.raw.states[sel.index].abbr : null;
      status.setAttribute("aria-busy", "true");
      status.textContent = "Loading statistics…";
      try {
        const rows = await placeFacts(ed, sel.kind, key);
        status.innerHTML = rows.length ? `<dl class="ec-facts">${rows.map(([label, value]) => fact(label, value)).join("")}</dl>`
          : "No additional statistics are available for this place.";
        details.dataset.loaded = "true";
      } catch {
        status.textContent = "Statistics are unavailable. Reopen to try again.";
      } finally {
        status.removeAttribute("aria-busy");
      }
    });
  }
  cardEl.addEventListener("click", (e) => {
    const t = e.target.closest("[data-close], [data-city], [data-region], [data-nation]");
    if (!t) return;
    if (t.dataset.city) select({ kind: "city", city: scene.cityByRef.get(t.dataset.city) }, { fly: true });
    else if (t.dataset.nation) openCountry(t.dataset.nation);
    else if (t.dataset.region) {
      const [ed, abbr] = t.dataset.region.split(".");
      const r = regionOf(scene, ed, abbr);
      if (r) select({ kind: "region", chart: r.chart, index: r.index }, { fly: true });
    } else select(null);
    if (e.detail === 0) cardEl.querySelector(".ec-title")?.focus({ preventScroll: true });
  });

  // --- selection -----------------------------------------------------------------------------------------------------
  const sameSel = (a, b) => (!a || !b ? a === b : a.kind === b.kind && a.city === b.city && a.chart === b.chart
    && a.index === b.index && a.edition === b.edition && a.id === b.id);
  function describe() {
    const sel = state.sel;
    const what = !sel ? "" : sel.kind === "city" ? `${sel.city.name} selected` : sel.kind === "region" ? `${regionName(sel.chart, sel.index)} selected`
      : sel.kind === "nation" ? `${sel.edition.name} selected` : `${sel.name} selected`;
    canvas.setAttribute("aria-label", ["Hex map of every EarthCiv edition", scene.editions.map((e) => e.name).join(", "), what].filter(Boolean).join(": "));
  }
  function select(sel, { fly = false } = {}) {
    if (sel && sel.kind === "city" && !sel.city) sel = null;
    const changed = !sameSel(sel, state.sel);
    state.sel = sel;
    hideTooltip();
    renderCard();
    describe();
    if (sel && fly) {
      if (sel.kind === "city") {
        const g = sel.city.chart.w.grid;
        flyToPoint(sel.city.chart.x + g.cx(sel.city.cell), sel.city.chart.y + g.cy(sel.city.cell), Math.max(cam.scale, 20 / g.R));
      } else if (sel.kind === "region") {
        const box = regionBox(sel.chart, sel.index);
        if (box) flyToBox(box, { pad: 70, maxScale: 55 / sel.chart.w.grid.R });
      } else if (sel.kind === "nation") flyToBox(sel.edition.box, { pad: 40 });
    }
    if (changed) {
      announce(!sel ? "Selection closed." : sel.kind === "city" ? `${sel.city.name}, ${sel.city.edition.name}, selected.`
        : sel.kind === "region" ? `${regionName(sel.chart, sel.index)} selected.` : sel.kind === "nation" ? `${sel.edition.name} selected.` : `${sel.name} selected.`);
      events.emit("select", sel);
    }
    requestDraw();
    url.schedule();
  }

  // --- URL state ---------------------------------------------------------------------------------------------------
  // #city=ca.ca-535, #state=us.TX (an edition's id, a dot, the city's or region's own), #nation=my, #land=MX, and
  // at=x,y,zoom as on an edition: plane km and log2 of the scale over the scale that fits every edition.
  const held = new Set();
  const url = createHashState({
    busy: () => cam.moving && !cam.flight && !held.size,
    read() {
      const sel = state.sel;
      return {
        lens: null,
        city: sel?.kind === "city" ? sel.city.ref : null,
        state: sel?.kind === "region" ? refOf(sel.chart.stateEdition[sel.index].id, sel.chart.w.raw.states[sel.index].abbr) : null,
        at: userMoved ? (cam.flight ? [cam.flight.x1, cam.flight.y1, Math.log2(cam.flight.s1 / fitScale())]
          : [cam.x, cam.y, Math.log2(cam.scale / fitScale())]) : null,
      };
    },
    apply(p, { initial }) {
      const city = p.city ? scene.cityByRef.get(p.city) : null;
      const [red, rabbr] = String(p.state || "").split(".");
      const region = !city && p.state ? regionOf(scene, red, rabbr) : null;
      if (city) select({ kind: "city", city }, { fly: !p.at });
      else if (region) select({ kind: "region", chart: region.chart, index: region.index }, { fly: !p.at });
      else if (state.sel?.kind === "city" || state.sel?.kind === "region") select(null);
      if (p.at) {
        const [x, y, z] = p.at;
        const s = cam.clampScale(fitScale() * 2 ** z);
        if (initial) {
          cam.stop();
          cam.x = x;
          cam.y = y;
          cam.scale = s;
          cam.clamp();
        } else cam.flyTo(x, y, s, 650);
        userMoved = true;
      } else if (!initial && !city && !region && !state.sel) home({ fly: true });
      requestDraw();
    },
  });
  url.register("nation", {
    get: () => (state.sel?.kind === "nation" ? state.sel.edition.id : null),
    set(v) {
      const ed = v ? scene.editionById.get(v) : null;
      if (ed) select({ kind: "nation", edition: ed }, { fly: !url.value("at") });
      else if (state.sel?.kind === "nation") select(null);
    },
  });
  url.register("land", {
    get: () => (state.sel?.kind === "land" ? state.sel.id : null),
    set(v) {
      const id = v && scene.countries[v] ? v : null;
      if (id) select({ kind: "land", id, name: scene.countries[id] });
      else if (state.sel?.kind === "land") select(null);
    },
  });

  // --- top bar -----------------------------------------------------------------------------------------------------
  function openCountry(id) {
    const edition = scene.editionById.get(id);
    if (!edition) return false;
    hint.hidden = true;
    if (modes.mode) modes.setMode(null);
    select({ kind: "nation", edition }, { fly: true });
    return true;
  }
  picker.addEventListener("change", () => {
    if (openCountry(picker.value)) picker.value = EARTH_VALUE;
  });
  picker.disabled = false;

  // The second row: one button per edition (flies to it and opens its card), then the whole map. On a phone the row
  // scrolls sideways, as an edition's figures do.
  const row = document.getElementById("yields");
  row.setAttribute("aria-label", "Editions on this map");
  row.innerHTML = `${scene.editions.map((ed) => `<button type="button" class="yield earth-chip" data-nation="${esc(ed.id)}" title="Show ${esc(ed.name)}">
      <span class="earth-chip-emblem" aria-hidden="true">${esc(emblemOf(ed))}</span>${esc(ed.name)}</button>`).join("")}
    <button type="button" class="yield earth-chip earth-chip-all" data-all title="Show every edition (0)">${icon("terrain", "🗺️", { size: 15 })}Whole map</button>`;
  row.addEventListener("click", (e) => {
    const b = e.target.closest("button");
    if (!b) return;
    if (b.dataset.nation) openCountry(b.dataset.nation);
    else showAllEditions();
  });
  const setBtn = (id, html) => {
    const b = document.getElementById(id);
    if (b) b.innerHTML = html;
    return b;
  };
  const shareBtn = setBtn("btn-share", `${icon("share", "🔗", { size: 15 })}<span class="lbl">Copy link</span>`);
  setBtn("btn-help", icon("help", "?", { size: 15 }));
  const searchIc = document.querySelector(".search-ic");
  if (searchIc) searchIc.innerHTML = icon("search", "🔍", { size: 14 });
  document.querySelector(".search-kbd")?.setAttribute("title", "Press / or Ctrl K to search");

  const toastEl = document.getElementById("toast");
  let toastTimer = 0;
  const toast = (msg) => {
    if (!toastEl) return;
    toastEl.textContent = msg;
    toastEl.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (toastEl.hidden = true), 1800);
  };
  if (shareBtn) {
    shareBtn.title = "Copy a link to this view";
    shareBtn.setAttribute("aria-label", "Copy a link to this view");
    shareBtn.removeAttribute("aria-haspopup");
    shareBtn.removeAttribute("aria-expanded");
    shareBtn.onclick = async () => {
      url.flush();
      try {
        await navigator.clipboard.writeText(location.href);
        toast("Link copied");
      } catch {
        toast("Copy the address from the address bar");
      }
    };
  }

  // Search: every edition's cities and regions. Each result's second line starts with whose it is, so a long name
  // that is cut short still says the country.
  const regions = [];
  for (const chart of scene.charts) {
    chart.w.raw.states.forEach((st, index) => {
      const ed = chart.stateEdition[index];
      if (ed) regions.push({ name: st.name, abbr: st.abbr, sub: `${ed.name} · ${regionTerm(ed)}`, chart, index });
    });
  }
  const allCities = scene.charts.flatMap((c) => c.cities).sort((a, b) => b.population - a.population)
    .map((city) => ({ city, name: city.name, full: `${city.edition.name} · ${city.full}`, population: city.population }));
  const search = initSearch({
    cities: allCities,
    states: regions,
    onPick(r) {
      if (r.kind === "city") select({ kind: "city", city: r.city.city }, { fly: true });
      else select({ kind: "region", chart: regions[r.index].chart, index: regions[r.index].index }, { fly: true });
    },
  });

  const help = initEarthHelp();
  document.getElementById("btn-help").onclick = () => help.toggle();

  // --- input -------------------------------------------------------------------------------------------------------
  const hitCity = (mx, my) => renderer.hits.find((h) => mx >= h.x && mx <= h.x + h.w && my >= h.y && my <= h.y + h.h)?.city || null;
  /** True while the edition is drawn small, under its name (render.js paintNames). */
  const small = (ed) => (ed.box[2] - ed.box[0]) * cam.scale < NAME_UNTIL_PX;
  const pick = (mx, my) => pickAt(scene, ...cam.toWorld(mx, my), visible);
  const nameOf = (table, id) => table.find((t) => t.id === id)?.name;

  function tipHtml(hit, banner) {
    if (banner) return `<b>${esc(banner.full || banner.name)}</b><br><span class="muted">${esc(banner.edition.name)} · click for its card</span>`;
    if (!hit) return "";
    if (hit.chart && hit.owner >= 0) {
      if (small(hit.edition)) return `<b>${esc(hit.edition.name)}</b><br><span class="muted">Click to fly there</span>`;
      const w = hit.chart.w, i = hit.cell;
      const lines = [];
      if (hit.city) lines.push(`<b>${esc(hit.city.name)}</b> <span class="muted">· ${popShort(hit.city.population)} people${hit.city.edition.year ? ` (${esc(hit.city.edition.year)})` : ""}</span>`);
      lines.push(`<b>${esc(regionName(hit.chart, hit.owner))}</b> <span class="muted">· ${esc(hit.edition.name)}</span>`);
      const cover = w.cover[i] > 0 ? nameOf(w.tables.cover, w.cover[i]) : null;
      const relief = w.relief[i] > 0 ? nameOf(w.tables.relief, w.relief[i]) : null;
      lines.push(`<span class="muted">${esc([cover, relief].filter(Boolean).join(" · ") || "Land")} · ${int(w.raw.elev[i])} m</span>`);
      return lines.join("<br>");
    }
    if (hit.land) {
      return `<b>${esc(hit.land.name)}</b><br><span class="muted">${editionOfLand(hit.land.id) ? "Beyond its edition's map" : "No EarthCiv edition yet"}</span>`;
    }
    return "";
  }

  function hover(mx, my) {
    const banner = hitCity(mx, my);
    const hit = pick(mx, my);
    const over = hit?.chart && hit.owner >= 0 ? { chart: hit.chart, cell: hit.cell } : null;
    if ((over?.chart !== state.hover?.chart) || (over?.cell !== state.hover?.cell)) {
      state.hover = over;
      requestDraw();
    }
    const html = tipHtml(hit, banner);
    if (html) showHtmlTooltip(mx, my, html);
    else hideTooltip();
    canvas.style.cursor = banner || over || hit?.land ? "pointer" : "";
  }

  function click(mx, my) {
    const banner = hitCity(mx, my);
    const hit = pick(mx, my);
    hint.hidden = true;
    if (banner) return select({ kind: "city", city: banner }, { fly: isMobile() });
    // While an edition is small enough on screen to carry its name, a click on its land means the edition, and the
    // map flies to it. Closer in, the click means the city on that hex, or the region under it.
    if (hit?.edition && small(hit.edition)) return select({ kind: "nation", edition: hit.edition }, { fly: true });
    if (hit?.city) return select({ kind: "city", city: hit.city }, { fly: isMobile() });
    if (hit?.chart && hit.owner >= 0) {
      const same = state.sel?.kind === "region" && state.sel.chart === hit.chart && state.sel.index === hit.owner;
      return same ? undefined : select({ kind: "region", chart: hit.chart, index: hit.owner }, { fly: isMobile() });
    }
    if (hit?.land) return select({ kind: "land", id: hit.land.id, name: hit.land.name });
    if (state.sel) select(null);
  }

  const pointers = new Map();
  let drag = null;
  let pinch = null;
  let lastTap = null;
  let pendingTap = 0;
  let flick = [];
  function flickVelocity(t) {
    const last = flick.at(-1);
    if (!last || t - last[0] > 60) return null;
    let first = flick.find((f) => last[0] - f[0] <= FLICK_MS);
    if (first === last && flick.length > 1) first = flick.at(-2);
    const dt = (last[0] - first[0]) / 1000;
    if (!(dt >= 0.008 && dt <= 0.2)) return null;
    return { vx: (last[1] - first[1]) / dt, vy: (last[2] - first[2]) / dt };
  }

  canvas.addEventListener("pointerdown", (e) => {
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    try { canvas.setPointerCapture(e.pointerId); } catch { /* synthetic events */ }
    const gliding = !!cam.glide && Math.hypot(cam.glide.vx, cam.glide.vy) > 150;
    cam.stop();
    if (document.activeElement?.id === "search-input") document.activeElement.blur();
    if (pointers.size === 1) {
      drag = { moved: 0, x0: e.clientX, y0: e.clientY, panning: false, catches: gliding };
      flick = [];
    } else if (pointers.size === 2) {
      drag = { moved: 99, panning: true };
      flick = [];
      const [a, b] = [...pointers.values()];
      pinch = { dist: Math.hypot(a.x - b.x, a.y - b.y), cx: (a.x + b.x) / 2, cy: (a.y + b.y) / 2 };
      hideTooltip();
    }
  });
  canvas.addEventListener("pointermove", (e) => {
    const p = pointers.get(e.pointerId);
    if (!p) {
      if (e.pointerType === "mouse") hover(e.clientX, e.clientY);
      return;
    }
    let dx = e.clientX - p.x, dy = e.clientY - p.y;
    p.x = e.clientX;
    p.y = e.clientY;
    if (pinch && pointers.size >= 2) {
      const [a, b] = [...pointers.values()];
      const dist = Math.hypot(a.x - b.x, a.y - b.y), cx = (a.x + b.x) / 2, cy = (a.y + b.y) / 2;
      if (pinch.dist > 0 && dist > 0) cam.zoomAt(cx, cy, dist / pinch.dist);
      gestureZoom = true;
      cam.panBy(cx - pinch.cx, cy - pinch.cy);
      pinch = { dist, cx, cy };
      moved();
      requestDraw();
      return;
    }
    if (!drag) return;
    drag.moved += Math.abs(dx) + Math.abs(dy);
    if (!drag.panning) {
      const touch = e.pointerType !== "mouse";
      if (touch ? Math.hypot(e.clientX - drag.x0, e.clientY - drag.y0) <= TOUCH_SLOP : drag.moved <= 4) return;
      drag.panning = true;
      canvas.classList.add("dragging");
      if (touch && drag.x0 != null) {
        dx = e.clientX - drag.x0;
        dy = e.clientY - drag.y0;
      }
    }
    cam.panBy(dx, dy);
    if (e.pointerType !== "mouse" && pointers.size === 1) {
      const all = typeof e.getCoalescedEvents === "function" ? e.getCoalescedEvents() : [];
      for (const c of all.length ? all : [e]) flick.push([c.timeStamp, c.clientX, c.clientY]);
      while (flick.length > 2 && e.timeStamp - flick[0][0] > FLICK_MS * 2) flick.shift();
    }
    moved();
    requestDraw();
  });
  canvas.addEventListener("pointerup", (e) => {
    pointers.delete(e.pointerId);
    if (pointers.size < 2 && pinch) {
      pinch = null;
      flick = [];
    }
    if (gestureZoom && pointers.size < 2) { gestureZoom = false; requestDraw(); }
    if (pointers.size > 0) return;
    canvas.classList.remove("dragging");
    const wasTap = drag && !drag.panning && !drag.catches;
    if (drag?.panning && e.pointerType !== "mouse") {
      const v = flickVelocity(e.timeStamp);
      if (v && cam.glideFrom(v.vx, v.vy)) requestDraw();
    }
    flick = [];
    drag = null;
    if (!wasTap) return;
    const mx = e.clientX, my = e.clientY;
    const now = performance.now();
    if (lastTap && now - lastTap.t < DOUBLE_MS && Math.hypot(mx - lastTap.x, my - lastTap.y) < 12) {
      // A double click or double tap zooms in and never selects.
      clearTimeout(pendingTap);
      lastTap = null;
      cam.zoomBy(mx, my, 2);
      moved();
      requestDraw();
      return;
    }
    lastTap = { t: now, x: mx, y: my };
    clearTimeout(pendingTap);
    pendingTap = setTimeout(() => click(mx, my), DOUBLE_MS);
    hideTooltip();
  });
  canvas.addEventListener("pointercancel", (e) => {
    pointers.delete(e.pointerId);
    pinch = null;
    if (gestureZoom) { gestureZoom = false; requestDraw(); }
    drag = null;
    canvas.classList.remove("dragging");
  });
  canvas.addEventListener("pointerleave", () => {
    if (pointers.size) return;
    if (state.hover) { state.hover = null; requestDraw(); }
    hideTooltip();
  });
  canvas.addEventListener("wheel", (e) => {
    e.preventDefault();
    const delta = e.deltaMode === 1 ? e.deltaY * 30 : e.deltaMode === 2 ? e.deltaY * 400 : e.deltaY;
    cam.zoomBy(e.clientX, e.clientY, Math.exp(-Math.max(-300, Math.min(300, delta)) * 0.0022));
    moved();
    requestDraw();
  }, { passive: false });
  canvas.addEventListener("dblclick", (e) => e.preventDefault());

  const PAN_KEYS = {
    ArrowLeft: [-1, 0], a: [-1, 0], ArrowRight: [1, 0], d: [1, 0], ArrowUp: [0, -1], w: [0, -1], ArrowDown: [0, 1], s: [0, 1],
  };
  const updatePan = () => {
    let x = 0, y = 0;
    for (const k of held) { x += PAN_KEYS[k][0]; y += PAN_KEYS[k][1]; }
    cam.pan.x = Math.sign(x) * PAN_SPEED;
    cam.pan.y = Math.sign(y) * PAN_SPEED;
    if (x || y) { moved(); requestDraw(); }
  };
  const typing = (t) => t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable);
  window.addEventListener("keydown", (e) => {
    if (e.defaultPrevented) return;
    const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
    if (k === "Escape") {
      // The world view and a community map close themselves first; then help, the search, the card.
      if (modes.escape()) return;
      if (help.isOpen) return help.close();
      if (search.isOpen) return search.close();
      if (state.sel) select(null);
      return;
    }
    if (paused()) return;
    if ((e.metaKey || e.ctrlKey) && !e.altKey && k === "k") {
      e.preventDefault();
      if (!help.isOpen) search.focus();
      return;
    }
    if (e.metaKey || e.ctrlKey || e.altKey || typing(e.target)) return;
    if (k === "?") { e.preventDefault(); help.toggle(); return; }
    if (help.isOpen) return;
    if (k === "/") {
      e.preventDefault();
      search.focus();
    } else if (PAN_KEYS[k]) {
      e.preventDefault();
      held.add(k);
      updatePan();
    } else if (k === "+" || k === "=") { cam.zoomBy(cam.w / 2, cam.h / 2, 1.5); moved(); requestDraw(); }
    else if (k === "-" || k === "_") { cam.zoomBy(cam.w / 2, cam.h / 2, 1 / 1.5); moved(); requestDraw(); }
    else if (k === "0" || k === "Home") showAllEditions();
  });
  window.addEventListener("keyup", (e) => {
    const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
    if (held.delete(k)) updatePan();
  });
  window.addEventListener("blur", () => { held.clear(); updatePan(); });
  window.addEventListener("resize", resize);
  document.addEventListener("visibilitychange", () => !document.hidden && resize());

  // --- the app object ext/ports and ui/mobile.js run against -------------------------------------------------------
  Object.assign(app, {
    earth: { ...EARTH, kind: `${scene.editions.length} editions joined`, openCountry, hasCountry: (id) => scene.editionById.has(id) },
    on: events.on, off: events.off, emit: events.emit,
    registerMode: modes.registerMode, setMode: modes.setMode, hasMode: modes.hasMode,
    hash: { register: url.register, update: url.schedule, soon: url.soon, flush: url.flush, value: url.value },
    ui: { toast, addTopButton: () => null },
    requestDraw,
    isMobile,
    home: showAllEditions,
    // for the console and the browser harness (web/dev/snap.js)
    scene, cam, state, select, help, perf: renderer.perf,
    pick: (mx, my) => pick(mx, my),
    pointOf: (x, y) => cam.toScreen(x, y),
    hitCity: (mx, my) => hitCity(mx, my),
    frame: (box) => flyToBox(box),
  });
  Object.defineProperties(app, {
    mode: { get: () => modes.mode, enumerable: true },
    modeParams: { get: () => modes.modeParams, enumerable: true },
  });
  window.__app = app;
  events.on("mode", ({ name }) => {
    hideTooltip();
    if (!name) requestDraw(); // back from the world view or a community map
  });

  // --- minimap, phone controls ---------------------------------------------------------------------------------------
  minimap = createEarthMinimap({
    canvas: document.getElementById("minimap"), scene, cam, painter,
    onJump(x, y) {
      userMoved = true;
      hint.hidden = true;
      cam.centerOn(x, y);
      requestDraw();
      url.schedule();
    },
  });
  const mmBtn = document.getElementById("btn-minimap");
  if (mmBtn) {
    mmBtn.innerHTML = icon("terrain", "🗺️", { size: 18 });
    mmBtn.onclick = () => {
      const on = !document.body.classList.contains("minimap-on");
      document.body.classList.toggle("minimap-on", on);
      mmBtn.setAttribute("aria-pressed", String(on));
      mmBtn.setAttribute("aria-label", on ? "Hide the minimap" : "Show the minimap");
    };
  }
  initMobile({ app });

  // --- go ----------------------------------------------------------------------------------------------------------
  resize();
  describe();
  url.applyCurrent(true);
  document.getElementById("loading")?.remove();
  // The world view, the community maps and the World button, as on an edition's page (a missing folder is fine).
  import("../ext/ports/index.js")
    .then((m) => m.install(app))
    .then(() => "ports", (err) => {
      console.error("could not load the world view", err);
      return null;
    })
    .then((name) => {
      app.extensions = name ? [name] : []; // as on an edition's page (ext/index.js): everything is in
      events.emit("extensions", app.extensions);
    });
}

// Keyboard and mouse help, in the frame an edition's uses (app/help.js).
function initEarthHelp() {
  const modal = document.getElementById("help");
  if (!modal) return { open() {}, toggle() {}, close() {}, get isOpen() { return false; } };
  const card = modal.querySelector(".help-card");
  const touch = matchMedia("(hover: none)").matches;
  const rows = touch ? [
    ["Move", [[["Drag"], "Move across the map, over any border"], [["Pinch"], "Zoom in and out"], [["Double-tap"], "Zoom in on a spot"], [["Flick"], "Let the map glide on"]]],
    ["Explore", [[["Tap a city"], "Open its card and local statistics on Earth"], [["Tap land"], "The region, or a country without an edition"], [["Search"], "Any city or region of any edition"]]],
  ] : [
    ["Move", [[["Drag", "←↑→↓", "WASD"], "Move across the map, over any border"], [["Scroll", "+", "–"], "Zoom in and out"], [["Double-click"], "Zoom in on a spot"], [["0"], "Show every edition"], [["Minimap"], "Click or drag to jump"]]],
    ["Explore", [[["Click city"], "Open its card and local statistics on Earth"], [["Click land"], "The region, or a country without an edition"], [["/"], "Search any city or region of any edition"]]],
    ["Panels", [[["?"], "This help"], [["Esc"], "Close help, the search, then the card"]]],
  ];
  card.innerHTML = `
    <button class="icon-btn help-close" data-close aria-label="Close help">${icon("close", "✕", { size: 13 })}</button>
    <h2 id="help-title">${icon("help", "?", { size: 22 })}<span>Controls</span></h2>
    <div class="help-cols">${rows.map(([title, list]) => `
      <section><h3>${title}</h3>${list.map(([keys, what]) => `
        <div class="help-row"><span class="keys">${keys.map((k) => `<kbd>${k}</kbd>`).join("")}</span><span>${what}</span></div>`).join("")}
      </section>`).join("")}</div>
    <p class="help-foot">Pick a country, region or city to explore it on Earth. Open Local statistics for figures
      from the selected place's edition. The link in the address bar reopens the selected place.</p>`;
  let restore = null;
  const close = () => {
    if (modal.hidden) return;
    modal.hidden = true;
    if (restore && document.contains(restore)) restore.focus();
    restore = null;
  };
  modal.addEventListener("click", (e) => {
    if (e.target === modal || e.target.closest("[data-close]")) close();
  });
  const open = () => {
    if (!modal.hidden) return;
    restore = document.activeElement;
    modal.hidden = false;
    card.querySelector("[data-close]").focus();
  };
  return { open, close, toggle: () => (modal.hidden ? open() : close()), get isOpen() { return !modal.hidden; } };
}
