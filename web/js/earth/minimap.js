// Earth's minimap: the whole plane in small, and a frame around what the map shows. A click or a drag jumps there.
// Zoomed in on a city the frame would be a dot, so it never gets smaller than a few pixels.
export function createEarthMinimap({ canvas, scene, cam, painter, onJump }) {
  const WIDE = 230, TALL = 152; // as an edition's minimap (ui/minimap.js)
  const k = Math.min(WIDE / scene.plane.width, TALL / scene.plane.height);
  const cssW = Math.round(scene.plane.width * k), cssH = Math.round(scene.plane.height * k);
  const dpr = window.devicePixelRatio || 1;
  canvas.width = Math.round(cssW * dpr);
  canvas.height = Math.round(cssH * dpr);
  canvas.style.width = `${cssW}px`;
  canvas.style.height = `${cssH}px`;
  const base = document.createElement("canvas");
  base.width = canvas.width;
  base.height = canvas.height;
  painter.paint(base.getContext("2d"), {
    x0: 0, y0: 0, x1: scene.plane.width, y1: scene.plane.height, s: k, dpr, cssW, cssH,
  }, { labels: false });

  let dragging = false;
  const jump = (e) => {
    const r = canvas.getBoundingClientRect();
    onJump((e.clientX - r.left) / k, (e.clientY - r.top) / k);
  };
  canvas.addEventListener("pointerdown", (e) => {
    dragging = true;
    canvas.setPointerCapture(e.pointerId);
    jump(e);
  });
  canvas.addEventListener("pointermove", (e) => dragging && jump(e));
  canvas.addEventListener("pointerup", () => (dragging = false));
  canvas.addEventListener("pointercancel", () => (dragging = false));

  let sig = "";
  return {
    /** Called every frame: repaints only when the view moved. */
    draw() {
      const v = cam.view();
      const next = `${v.x0},${v.y0},${v.x1},${v.y1}`;
      if (next === sig) return;
      sig = next;
      const ctx = canvas.getContext("2d");
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.drawImage(base, 0, 0);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      const MIN = 7;
      let w = (v.x1 - v.x0) * k, h = (v.y1 - v.y0) * k;
      const cx = ((v.x0 + v.x1) / 2) * k, cy = ((v.y0 + v.y1) / 2) * k;
      w = Math.max(MIN, w);
      h = Math.max(MIN, h);
      ctx.strokeStyle = "rgba(10, 8, 4, 0.7)";
      ctx.lineWidth = 3;
      ctx.strokeRect(cx - w / 2, cy - h / 2, w, h);
      ctx.strokeStyle = "#ffe9a8";
      ctx.lineWidth = 1.5;
      ctx.strokeRect(cx - w / 2, cy - h / 2, w, h);
    },
  };
}
