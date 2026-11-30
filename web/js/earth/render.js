// Draws Earth (docs/EARTH.md). From the bottom up:
//   1. the sea, and the far lands: the world beyond the charts, as coarse hexes;
//   2. the near lands: the outlines of the lands around each chart, cut by the chart's fog (fog.js);
//   3. the charts: each drawn by the engine's own map renderer (render/map.js drawStatic, the same terrain art, rivers,
//      borders and region names as an edition), cut by its fog, so its hexes fade out away from the editions' land;
//   4. the editions' names, while they are small on screen.
// Those four are painted into an offscreen cache covering the view plus a margin: a pan blits it, a zoom blits it
// scaled and repaints once the camera settles (as main.js does for an edition). Every frame then adds the hover and
// selection marks and the city banners (render/banners.js), chart by chart.
import { drawBanners } from "../render/banners.js";
import { drawOverlay, drawStatic, hexPath, isAnimating } from "../render/map.js";
import { LABEL_FONT } from "../world.js";
import { chartFog } from "./fog.js";

const CACHE_MARGIN = 160; // css px of map painted beyond each edge of the view
const PAN_LEAD = 0.6;
const SEA = "#0a2036";
const FAR_RGB = "74, 99, 124";
const NEAR_FILL = "#465a6d";
const NEAR_EDGE = "rgba(176, 198, 218, 0.4)";
/** The hex radius the banners' zoom steps are worked out for, whatever a chart's own (render/banners.js). */
const BANNER_RADIUS_KM = 25;
const THUMB_BELOW_RPX = 0.9; // css px of hex radius under which a chart is painted from its thumbnail
/** An edition narrower than this on screen (css px) carries its name, and only its capital's banner. */
export const NAME_UNTIL_PX = 420;
const FAR_PICTURE_PX = 9; // device px to a far hex in the picture of them all (paintFar)

const overlaps = (vp, x, y, w, h) => x < vp.x1 && x + w > vp.x0 && y < vp.y1 && y + h > vp.y0;

/**
 * The painter of the static layers: paint(ctx, vp, opts) fills ctx's whole canvas with the view `vp`
 * ({x0, y0, x1, y1} in plane km, `s` css px per km, `dpr`, `cssW`, `cssH`). opts.labels = false leaves out every
 * name (the minimap). `fogs` gives each chart's fog.
 */
export function createPainter(scene) {
  const fogs = new Map(scene.charts.map((chart) => [chart, chartFog(chart)]));
  const scratches = new WeakMap(); // target canvas → a canvas of its size to cut a layer on

  function scratchFor(canvas) {
    let sc = scratches.get(canvas);
    if (!sc) scratches.set(canvas, (sc = document.createElement("canvas")));
    if (sc.width !== canvas.width || sc.height !== canvas.height) {
      sc.width = canvas.width;
      sc.height = canvas.height;
    }
    return sc;
  }

  // A chart in small: one pixel per hex, in the hex's colour. Painted in place of the hexes themselves while they are
  // under a pixel across (the minimap; Malaysia's 6 km hexes with the whole world in view), where the engine's art
  // has nothing to show and was never meant to run.
  const thumbs = new WeakMap();
  function thumbOf(chart) {
    let cv = thumbs.get(chart);
    if (cv) return cv;
    const { grid, rgb } = chart.w;
    cv = document.createElement("canvas");
    cv.width = grid.cols;
    cv.height = grid.rows;
    const g = cv.getContext("2d");
    const img = g.createImageData(grid.cols, grid.rows);
    for (let i = 0; i < grid.size; i++) {
      const c = rgb[i];
      img.data[i * 4] = c[0];
      img.data[i * 4 + 1] = c[1];
      img.data[i * 4 + 2] = c[2];
      img.data[i * 4 + 3] = 255;
    }
    g.putImageData(img, 0, 0);
    thumbs.set(chart, cv);
    return cv;
  }

  const plane = (ctx, vp) => ctx.setTransform(vp.dpr * vp.s, 0, 0, vp.dpr * vp.s, -vp.x0 * vp.dpr * vp.s, -vp.y0 * vp.dpr * vp.s);
  const pixels = (ctx) => ctx.setTransform(1, 0, 0, 1, 0, 0);

  // Keep what is on `ctx` only where `mask` (a fog mask, covering the plane rectangle of `fog`) is opaque.
  function cut(ctx, vp, fog, mask) {
    const k = vp.dpr * vp.s;
    const texel = fog.w / mask.width;
    // Only the part of the mask over the view, a texel more on each side: the whole mask blown up to a close zoom
    // would be tens of thousands of pixels wide.
    const tx0 = Math.max(0, Math.floor((vp.x0 - fog.x) / texel) - 1), ty0 = Math.max(0, Math.floor((vp.y0 - fog.y) / texel) - 1);
    const tx1 = Math.min(mask.width, Math.ceil((vp.x1 - fog.x) / texel) + 1), ty1 = Math.min(mask.height, Math.ceil((vp.y1 - fog.y) / texel) + 1);
    pixels(ctx);
    const W = ctx.canvas.width, H = ctx.canvas.height;
    if (tx1 <= tx0 || ty1 <= ty0) {
      ctx.clearRect(0, 0, W, H);
      return;
    }
    const X0 = (fog.x + tx0 * texel - vp.x0) * k, Y0 = (fog.y + ty0 * texel - vp.y0) * k;
    const X1 = (fog.x + tx1 * texel - vp.x0) * k, Y1 = (fog.y + ty1 * texel - vp.y0) * k;
    ctx.globalCompositeOperation = "destination-in";
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(mask, tx0, ty0, tx1 - tx0, ty1 - ty0, X0, Y0, X1 - X0, Y1 - Y0);
    ctx.globalCompositeOperation = "source-over";
    // Outside the mask nothing shows. (Said outright: browsers have differed on what "destination-in" does there.)
    if (X0 > 0) ctx.clearRect(0, 0, X0, H);
    if (X1 < W) ctx.clearRect(X1, 0, W - X1, H);
    if (Y0 > 0) ctx.clearRect(0, 0, W, Y0);
    if (Y1 < H) ctx.clearRect(0, Y1, W, H - Y1);
  }

  // The far lands as hexes, one path per strength: each hex a little smaller than its cell, so they read as tiles.
  function farPaths(r0, r1, c0, c1) {
    const { grid, at, strength } = scene.far;
    const paths = [];
    const K = grid.corners.map(([x, y]) => [x * 0.93, y * 0.93]);
    for (let r = r0; r <= r1; r++) {
      for (let c = c0; c <= c1; c++) {
        const cell = r * grid.cols + c;
        const k = at.get(cell);
        if (k == null) continue;
        const p = (paths[strength[k]] ??= new Path2D());
        const x = grid.cx(cell), y = grid.cy(cell);
        p.moveTo(x + K[0][0], y + K[0][1]);
        for (let d = 1; d < 6; d++) p.lineTo(x + K[d][0], y + K[d][1]);
        p.closePath();
      }
    }
    return paths;
  }
  function fillFar(ctx, paths) {
    paths.forEach((p, level) => {
      ctx.fillStyle = `rgba(${FAR_RGB}, ${(0.12 + 0.62 * (level / 9)).toFixed(3)})`;
      ctx.fill(p);
    });
  }
  // With the whole world in view that is seven thousand hexes a repaint: there they come from one picture of them,
  // made once at FAR_PICTURE_PX css px to a hex and only ever drawn smaller.
  let farPicture = null;
  function farPictureOf() {
    if (farPicture) return farPicture;
    const { grid } = scene.far;
    const k = FAR_PICTURE_PX / grid.W;
    const cv = document.createElement("canvas");
    cv.width = Math.ceil(scene.plane.width * k);
    cv.height = Math.ceil(scene.plane.height * k);
    const g = cv.getContext("2d");
    g.setTransform(k, 0, 0, k, 0, 0);
    fillFar(g, farPaths(0, grid.rows - 1, 0, grid.cols - 1));
    farPicture = { cv, k };
    return farPicture;
  }
  function paintFar(ctx, vp) {
    const { grid } = scene.far;
    plane(ctx, vp);
    if (vp.s * vp.dpr <= FAR_PICTURE_PX / grid.W) {
      const { cv } = farPictureOf();
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = "high";
      ctx.drawImage(cv, 0, 0, scene.plane.width, scene.plane.height);
      return;
    }
    const { r0, r1, c0, c1 } = grid.range(vp.x0, vp.y0, vp.x1, vp.y1);
    fillFar(ctx, farPaths(r0, r1, c0, c1));
  }

  function paintNear(ctx, vp, chart) {
    const path = new Path2D();
    let any = false;
    for (const piece of chart.near) {
      const b = piece.box;
      if (b[0] > vp.x1 || b[2] < vp.x0 || b[1] > vp.y1 || b[3] < vp.y0) continue;
      const pts = piece.pts;
      path.moveTo(pts[0], pts[1]);
      for (let i = 2; i < pts.length; i += 2) path.lineTo(pts[i], pts[i + 1]);
      path.closePath();
      any = true;
    }
    if (!any) return false;
    plane(ctx, vp);
    ctx.fillStyle = NEAR_FILL;
    ctx.fill(path);
    ctx.lineJoin = "round";
    ctx.strokeStyle = NEAR_EDGE;
    ctx.lineWidth = 1 / vp.s;
    ctx.stroke(path);
    return true;
  }

  // An edition's name across its land, in the region names' lettering, while the edition is small on screen. Once
  // its regions' own names are readable it has faded out.
  function paintNames(ctx, vp) {
    ctx.setTransform(vp.dpr, 0, 0, vp.dpr, 0, 0);
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.lineJoin = "round";
    for (const ed of scene.editions) {
      const wide = (ed.box[2] - ed.box[0]) * vp.s;
      const alpha = 1 - Math.min(1, Math.max(0, (wide - NAME_UNTIL_PX + 90) / 260));
      if (alpha < 0.03 || wide < 46) continue;
      const text = ed.name.toUpperCase();
      const px = Math.max(10, Math.min(30, (wide * 0.92) / (text.length * 1.08)));
      const sx = (ed.centre[0] - vp.x0) * vp.s, sy = (ed.centre[1] - vp.y0) * vp.s;
      if (sx < -300 || sy < -60 || sx > vp.cssW + 300 || sy > vp.cssH + 60) continue;
      ctx.font = `bold ${px.toFixed(1)}px ${LABEL_FONT}`;
      const spaced = "letterSpacing" in ctx;
      const gap = px * 0.22;
      if (spaced) ctx.letterSpacing = `${gap.toFixed(1)}px`;
      ctx.lineWidth = Math.max(2.5, px * 0.16);
      ctx.strokeStyle = `rgba(14, 12, 8, ${0.62 * alpha})`;
      ctx.fillStyle = `rgba(255, 244, 214, ${0.95 * alpha})`;
      ctx.strokeText(text, sx + (spaced ? gap / 2 : 0), sy);
      ctx.fillText(text, sx + (spaced ? gap / 2 : 0), sy);
      if (spaced) ctx.letterSpacing = "0px";
    }
  }

  function paint(ctx, vp, { labels = true, timings = null } = {}) {
    let mark = timings ? performance.now() : 0;
    const lap = (name) => {
      if (!timings) return;
      const t = performance.now();
      timings[name] = (timings[name] || 0) + t - mark;
      mark = t;
    };
    pixels(ctx);
    ctx.globalCompositeOperation = "source-over";
    ctx.globalAlpha = 1;
    // Deep inside a chart, where its hexes show at full strength over the whole view, there is nothing else to
    // paint: the engine's renderer draws straight onto the target, as on an edition's page.
    const inside = scene.charts.find((chart) => fogs.get(chart).solid(vp.x0, vp.y0, vp.x1, vp.y1) && chart.w.grid.R * vp.s >= THUMB_BELOW_RPX);
    if (inside) {
      drawStatic(ctx, { ...vp, x0: vp.x0 - inside.x, y0: vp.y0 - inside.y, x1: vp.x1 - inside.x, y1: vp.y1 - inside.y }, inside.w, {
        lens: null, showResources: false, edgeFog: false, labels,
      });
      lap(`hexes:${inside.id}`);
      if (labels) paintNames(ctx, vp);
      pixels(ctx);
      return;
    }
    ctx.fillStyle = SEA;
    ctx.fillRect(0, 0, ctx.canvas.width, ctx.canvas.height);
    paintFar(ctx, vp);
    lap("far");
    const scratch = scratchFor(ctx.canvas);
    const sx = scratch.getContext("2d");
    const layer = () => {
      pixels(ctx);
      ctx.drawImage(scratch, 0, 0);
    };
    for (const chart of scene.charts) {
      const fog = fogs.get(chart);
      if (!chart.near.length || !overlaps(vp, fog.x, fog.y, fog.w, fog.h)) continue;
      pixels(sx);
      sx.globalCompositeOperation = "source-over";
      sx.clearRect(0, 0, scratch.width, scratch.height);
      if (!paintNear(sx, vp, chart)) continue;
      lap("near");
      cut(sx, vp, fog, fog.near);
      lap("cut");
      layer();
      lap("layer");
    }
    for (const chart of scene.charts) {
      if (!overlaps(vp, chart.x, chart.y, chart.width, chart.height)) continue;
      sx.globalCompositeOperation = "source-over";
      sx.globalAlpha = 1;
      const { grid } = chart.w;
      if (grid.R * vp.s < THUMB_BELOW_RPX) {
        pixels(sx);
        sx.clearRect(0, 0, scratch.width, scratch.height);
        plane(sx, vp);
        sx.imageSmoothingEnabled = true;
        // Odd rows sit half a hex to the right: the picture is set a quarter of a hex over, between the two.
        sx.drawImage(thumbOf(chart), chart.x - grid.W / 4, chart.y - grid.H / 2, grid.cols * grid.W, grid.rows * grid.H);
      } else {
        drawStatic(sx, { ...vp, x0: vp.x0 - chart.x, y0: vp.y0 - chart.y, x1: vp.x1 - chart.x, y1: vp.y1 - chart.y }, chart.w, {
          lens: null, showResources: false, edgeFog: false, labels,
        });
      }
      lap(`hexes:${chart.id}`);
      cut(sx, vp, fogs.get(chart), fogs.get(chart).hex);
      lap("cut");
      layer();
      lap("layer");
    }
    if (labels) paintNames(ctx, vp);
    pixels(ctx);
    lap("names");
  }

  return { paint, fogs, strength: (chart, x, y, layer) => fogs.get(chart).strength(x, y, layer) };
}

/**
 * The map on screen. `state`: {hover: {chart, cell} | null, sel: the selection (main.js), bannerBounds}. draw() paints
 * a frame and returns nothing; `hits` are the banners drawn in it ({x, y, w, h, city} in css px).
 */
export function createRenderer({ canvas, scene, cam, state, painter }) {
  const ctx = canvas.getContext("2d");
  const cache = { cv: document.createElement("canvas"), vp: null, key: null };
  const cctx = cache.cv.getContext("2d");
  const perf = { static: [], frame: [] };
  let dpr = 1;
  let hits = [];
  let selectionDrawn = null;

  const record = (list, ms) => {
    list.push(ms);
    if (list.length > 60) list.shift();
  };
  const cacheKey = () => `${dpr}|${cam.w}x${cam.h}`;

  function renderStatic(lead) {
    const t0 = performance.now();
    const s = cam.scale;
    const v = cam.view();
    const m = CACHE_MARGIN / s;
    const ox = lead ? lead[0] * PAN_LEAD * m : 0, oy = lead ? lead[1] * PAN_LEAD * m : 0;
    const vp = {
      x0: v.x0 - m + ox, y0: v.y0 - m + oy, x1: v.x1 + m + ox, y1: v.y1 + m + oy, s, dpr,
      cssW: cam.w + 2 * CACHE_MARGIN, cssH: cam.h + 2 * CACHE_MARGIN,
    };
    const W = Math.ceil(vp.cssW * dpr), H = Math.ceil(vp.cssH * dpr);
    if (cache.cv.width !== W || cache.cv.height !== H) {
      cache.cv.width = W;
      cache.cv.height = H;
    }
    perf.stages = {};
    painter.paint(cctx, vp, { timings: perf.stages });
    cache.vp = vp;
    cache.key = cacheKey();
    record(perf.static, performance.now() - t0);
  }

  // The chart's own camera: the same view, in the chart's km.
  const chartCam = (chart) => ({
    scale: cam.scale, w: cam.w, h: cam.h,
    toScreen: (x, y) => cam.toScreen(x + chart.x, y + chart.y),
  });
  const toChart = (chart) => {
    const s = cam.scale;
    ctx.setTransform(dpr * s, 0, 0, dpr * s, dpr * (cam.w / 2 - (cam.x - chart.x) * s), dpr * (cam.h / 2 - (cam.y - chart.y) * s));
  };
  const toPlane = () => {
    const s = cam.scale;
    ctx.setTransform(dpr * s, 0, 0, dpr * s, dpr * (cam.w / 2 - cam.x * s), dpr * (cam.h / 2 - cam.y * s));
  };

  /** The state the engine's overlay and banners read, for one chart. */
  function chartState(chart) {
    const sel = state.sel;
    return {
      selectedState: sel?.kind === "region" && sel.chart === chart ? sel.index : null,
      selectedCity: sel?.kind === "city" && sel.city.chart === chart ? sel.city : null,
      hoverCell: state.hover?.chart === chart ? state.hover.cell : -1,
    };
  }

  // A picked edition: its outer border in a soft gold line, every hex edge between its land and anything else but
  // the lakes inside it (water whose every shore is the edition's own: Lake Winnipeg, not Lake Ontario).
  const frontiers = new Map(); // edition → Path2D in its chart's km
  function frontierOf(ed) {
    let path = frontiers.get(ed);
    if (path) return path;
    path = new Path2D();
    const { grid, water } = ed.chart.w, owner = ed.chart.w.raw.owner;
    const [lo, count] = ed.regions;
    const mine = (i) => owner[i] >= lo && owner[i] < lo + count;
    // 1: water enclosed by the edition's land, 2: any other water already looked at.
    const lake = new Uint8Array(grid.size);
    for (let start = 0; start < grid.size; start++) {
      if (lake[start] || !water[start] || owner[start] >= 0) continue;
      const body = [start];
      let enclosed = true;
      lake[start] = 2;
      for (let k = 0; k < body.length; k++) {
        for (let d = 0; d < 6; d++) {
          const j = grid.neighbour(body[k], d);
          if (j < 0) enclosed = false; // it runs off the chart
          else if (water[j] && owner[j] < 0) {
            if (!lake[j]) {
              lake[j] = 2;
              body.push(j);
            }
          } else if (!mine(j)) enclosed = false; // another country's shore
        }
      }
      if (enclosed) for (const i of body) lake[i] = 1;
    }
    for (let i = 0; i < grid.size; i++) {
      if (!mine(i)) continue;
      const x = grid.cx(i), y = grid.cy(i);
      for (let d = 0; d < 6; d++) {
        const j = grid.neighbour(i, d);
        if (j >= 0 && (mine(j) || lake[j] === 1)) continue;
        const a = grid.corners[d], b = grid.corners[(d + 1) % 6];
        path.moveTo(x + a[0], y + a[1]);
        path.lineTo(x + b[0], y + b[1]);
      }
    }
    frontiers.set(ed, path);
    return path;
  }
  function drawNation(ed) {
    const s = cam.scale;
    toChart(ed.chart);
    const path = frontierOf(ed);
    ctx.lineJoin = "round";
    ctx.lineCap = "round";
    ctx.strokeStyle = "rgba(255, 206, 100, 0.28)";
    ctx.lineWidth = 7 / s;
    ctx.stroke(path);
    ctx.strokeStyle = "rgba(255, 236, 170, 0.95)";
    ctx.lineWidth = 1.8 / s;
    ctx.stroke(path);
  }

  // A picked country without an edition: its far hexes and the outlines near the charts, in gold.
  function drawLand(id) {
    const s = cam.scale;
    const v = cam.view();
    toPlane();
    const { grid, at, country } = scene.far;
    const { r0, r1, c0, c1 } = grid.range(v.x0, v.y0, v.x1, v.y1);
    const path = new Path2D();
    for (let r = r0; r <= r1; r++) {
      for (let c = c0; c <= c1; c++) {
        const cell = r * grid.cols + c;
        const k = at.get(cell);
        if (k == null || country[k] !== id) continue;
        const x = grid.cx(cell), y = grid.cy(cell);
        path.moveTo(x + grid.corners[0][0], y + grid.corners[0][1]);
        for (let d = 1; d < 6; d++) path.lineTo(x + grid.corners[d][0], y + grid.corners[d][1]);
        path.closePath();
      }
    }
    ctx.fillStyle = "rgba(236, 208, 142, 0.34)";
    ctx.fill(path);
    const outline = new Path2D();
    for (const chart of scene.charts) {
      for (const piece of chart.near) {
        if (piece.id !== id) continue;
        const b = piece.box;
        if (b[0] > v.x1 || b[2] < v.x0 || b[1] > v.y1 || b[3] < v.y0) continue;
        outline.moveTo(piece.pts[0], piece.pts[1]);
        for (let i = 2; i < piece.pts.length; i += 2) outline.lineTo(piece.pts[i], piece.pts[i + 1]);
        outline.closePath();
      }
    }
    ctx.fillStyle = "rgba(236, 208, 142, 0.16)";
    ctx.fill(outline);
    ctx.lineJoin = "round";
    ctx.strokeStyle = "rgba(255, 233, 168, 0.9)";
    ctx.lineWidth = 1.6 / s;
    ctx.stroke(outline);
  }

  // How many banners a chart may show besides its capitals': none while its editions are small enough on screen to
  // carry their names (paintNames), then about one per three plate-sized patches of their land in view, so a country
  // is never buried under its cities' plates.
  function bannerBudget(chart) {
    const unit = BANNER_RADIUS_KM * cam.scale < 8 ? 170 * 50 : 320 * 90;
    let area = 0, widest = 0;
    for (const ed of chart.editions) {
      const [x0, y0] = cam.toScreen(ed.box[0], ed.box[1]);
      const [x1, y1] = cam.toScreen(ed.box[2], ed.box[3]);
      widest = Math.max(widest, x1 - x0);
      area += Math.max(0, Math.min(cam.w, x1) - Math.max(0, x0)) * Math.max(0, Math.min(cam.h, y1) - Math.max(0, y0));
    }
    // Two editions' boxes overlap along their border: together they never count for more than the screen.
    area = Math.min(area, cam.w * cam.h);
    return widest < NAME_UNTIL_PX ? 0 : Math.max(1, Math.round((area / unit) * 0.36));
  }

  function draw(moving, gestureZoom = false) {
    const t0 = performance.now();
    const v = cam.view();
    const c = cache.vp;
    const sameKey = c && cache.key === cacheKey();
    const covers = sameKey && v.x0 >= c.x0 && v.y0 >= c.y0 && v.x1 <= c.x1 && v.y1 <= c.y1;
    const ratio = c ? cam.scale / c.s : 1;
    const settling = moving || gestureZoom;
    if (!covers || (!settling && Math.abs(ratio - 1) > 1e-3) || ratio > 2) {
      const pan = sameKey && cam.scale === c.s && !gestureZoom
        ? [v.x0 < c.x0 ? -1 : v.x1 > c.x1 ? 1 : 0, v.y0 < c.y0 ? -1 : v.y1 > c.y1 ? 1 : 0] : null;
      renderStatic(pan);
    }
    const vp = cache.vp;
    const k = cam.scale / vp.s;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = SEA;
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.imageSmoothingEnabled = true;
    const [dx, dy] = cam.toScreen(vp.x0, vp.y0);
    ctx.drawImage(cache.cv, dx, dy, vp.cssW * k, vp.cssH * k);

    // Marks: the picked region or city through the engine's overlay (one chart at a time: its border animation
    // keeps one clock), the hex under the pointer on any other chart, and a picked country without an edition.
    const sel = state.sel;
    const selChart = sel?.kind === "region" ? sel.chart : sel?.kind === "city" ? sel.city.chart : null;
    selectionDrawn = null;
    if (selChart) {
      toChart(selChart);
      selectionDrawn = chartState(selChart);
      drawOverlay(ctx, cam, selChart.w, selectionDrawn);
    }
    if (sel?.kind === "land") drawLand(sel.id);
    if (sel?.kind === "nation") drawNation(sel.edition);
    if (state.hover && state.hover.chart !== selChart && state.hover.cell >= 0) {
      toChart(state.hover.chart);
      hexPath(ctx, state.hover.chart.w.grid, state.hover.cell);
      ctx.strokeStyle = "rgba(255,240,200,.9)";
      ctx.lineWidth = 2 / cam.scale;
      ctx.stroke();
    }

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    hits = [];
    for (const chart of scene.charts) {
      const [x0, y0] = cam.toScreen(chart.x, chart.y);
      const [x1, y1] = cam.toScreen(chart.x + chart.width, chart.y + chart.height);
      if (x1 < -200 || y1 < -100 || x0 > cam.w + 200 || y0 > cam.h + 100) continue;
      const local = {
        ...chartState(chart), cities: chart.cities, bannerBounds: state.bannerBounds, bannerAlways: chart.capitals,
        bannerRadius: BANNER_RADIUS_KM, bannerBudget: bannerBudget(chart),
      };
      for (const hit of drawBanners(ctx, chartCam(chart), chart.w, local, null, null)) hits.push(hit);
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    record(perf.frame, performance.now() - t0);
  }

  return {
    draw,
    resize(width, height, ratio) {
      dpr = ratio;
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
    },
    invalidate() { cache.key = null; },
    /** True while the picked region's border still pulses (render/map.js), so the frame loop keeps running. */
    animating: () => !!selectionDrawn && isAnimating(selectionDrawn),
    get hits() { return hits; },
    get dpr() { return dpr; },
    perf,
  };
}
