/* The layout editor's 3D view: the plan as a lit floor with low walls, seen from above at a slight tilt.
   three.js is served by the hub itself (public/vendor, pinned and checked by a test) and loaded only here.
   Drawing happens on demand, never in a loop, so an idle editor costs nothing. */
import * as T from './vendor/three-0.187.0/three.module.js';
import { CAT, partsOf, liftOf } from './furniture.js';
import { UL } from './utilities.js';

const WALL_H = 0.9;   // metres; low, so walls never hide the room behind them
const WALL_T = 0.12;
const FURN_Y = WALL_H / 1.2; // catalogue heights are drawn against walls 1.2 tall
const FINISH = ['wood', 'dark', 'metal', 'white', 'fabric', 'cushion', 'linen', 'throw', 'leaf', 'pot', 'rug', 'top', 'water', 'green', 'screen'];
const STEP = new T.CircleGeometry(0.5, 14), STEP_MS = 170, SHOW_MS = 4000, FADE_MS = 2000;
const UNIT = { box: new T.BoxGeometry(1, 1, 1), c: new T.CylinderGeometry(0.5, 0.5, 1, 24), s: new T.SphereGeometry(0.5, 18, 12) };

// CSS colours (light-dark included) resolved to what the page actually shows.
function cssColour(name) {
  const probe = document.createElement('i');
  probe.style.setProperty('color', `var(${name})`);
  probe.hidden = true;
  document.body.append(probe);
  const c = getComputedStyle(probe).color;
  probe.remove();
  return new T.Color().setStyle(c.replace(/ \/ [\d.]+\)/, ')'), T.SRGBColorSpace);
}

export function createScene(canvas, labelBox = null, { grid = true, wallOpacity = 0.55 } = {}) {
  let renderer;
  try { renderer = new T.WebGLRenderer({ canvas, antialias: true, alpha: true }); } catch { return null; }
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  const scene = new T.Scene(), camera = new T.PerspectiveCamera(24, 1, 0.1, 600);
  const view = { x: 5, z: 4, h: 18, tilt: 0.32, yaw: 0 }; // tilt: radians from straight down; yaw: turn around the house
  let C, M;
  function colours() {
    C = { ink: cssColour('--ink'), mute: cssColour('--mute'), lamp: cssColour('--lamp'), alert: cssColour('--alert'), floor: cssColour('--solid'), bg: cssColour('--bg') };
    const dark = C.ink.getHSL({}).l > 0.5;
    M = {
      floor: new T.MeshStandardMaterial({ color: C.floor, roughness: 0.95 }),
      floorSel: new T.MeshStandardMaterial({ color: C.floor.clone().lerp(C.lamp, 0.35), roughness: 0.95 }),
      floorLit: new T.MeshStandardMaterial({ color: C.floor.clone().lerp(C.lamp, 0.3), emissive: C.lamp, emissiveIntensity: dark ? 0.16 : 0.06, roughness: 0.95 }), // a light is on in there
      wall: new T.MeshStandardMaterial({ color: C.ink, roughness: 0.7, transparent: true, opacity: wallOpacity, depthWrite: false }),
      wallSel: new T.MeshStandardMaterial({ color: C.lamp, roughness: 0.6 }),
      door: new T.MeshStandardMaterial({ color: C.lamp, roughness: 0.5 }),
      ghost: new T.MeshBasicMaterial({ color: C.lamp, transparent: true, opacity: 0.22, depthWrite: false }),
      line: new T.LineBasicMaterial({ color: C.lamp }),
      dot: new T.MeshBasicMaterial({ color: C.lamp }), hov: new T.MeshBasicMaterial({ color: C.ink, transparent: true, opacity: 0.5 }), cal: new T.MeshBasicMaterial({ color: C.alert }),
    };
    for (const k of Object.keys(UL)) M[`u-${k}`] = cssColour(UL[k].c);
    for (const k of FINISH) M[k] = new T.MeshStandardMaterial({ color: cssColour(`--m-${k}`), roughness: k === 'metal' || k === 'screen' ? 0.35 : 0.8, metalness: k === 'metal' ? 0.35 : 0 });
    scene.clear();
    scene.add(new T.HemisphereLight(0xffffff, 0x444444, dark ? 1.4 : 1.1));
    const sun = new T.DirectionalLight(0xffffff, dark ? 1.1 : 0.9);
    sun.position.set(-8, 20, -6);
    scene.add(sun);
    if (grid) {
      const g = new T.GridHelper(200, 200, C.mute, C.mute);
      g.position.set(50, -0.01, 50);
      g.material.transparent = true; g.material.opacity = 0.18;
      scene.add(g);
    }
    M.way = new T.MeshBasicMaterial({ color: C.lamp, transparent: true, opacity: 0.9, depthWrite: false });
    scene.add(layer, walks, way);
  }
  const layer = new T.Group(), walks = new T.Group(), way = new T.Group(); // walks: footsteps, kept across redraws; way: the route asked for
  const box = (w, h, d, x, y, z, mat, ry = 0) => { const m = new T.Mesh(new T.BoxGeometry(w, h, d), mat); m.position.set(x, y, z); m.rotation.y = ry; layer.add(m); return m; };
  const dot = (p, mat, r = 0.09) => { const m = new T.Mesh(new T.CylinderGeometry(r, r, 0.02, 20), mat); m.position.set(p.x, 0.06, p.z); layer.add(m); };
  let texture = null, textureFor = null;

  // One piece of furniture from its catalogue parts, on shared unit shapes (nothing to free afterwards).
  function piece(f, all, selected) {
    const g = new T.Group();
    for (const [w, h, d, x, y, z, mat, shape] of partsOf(f)) {
      const m = new T.Mesh(shape ? UNIT[shape[0]] : UNIT.box, M[mat ?? CAT[f.t].c]);
      m.scale.set(w, shape === 'cz' ? d : h, shape === 'cz' ? h : d);
      if (shape === 'cz') m.rotation.x = Math.PI / 2;
      m.position.set(x, y, z);
      g.add(m);
    }
    g.position.set(f.x, 0.04 + liftOf(f, all) * FURN_Y, f.z);
    g.rotation.y = -f.r * Math.PI / 2;
    g.scale.y = FURN_Y;
    layer.add(g);
    if (selected) { const b = new T.Box3Helper(new T.Box3().setFromObject(g).expandByScalar(0.03), C.lamp); b.userData.own = true; layer.add(b); }
  }

  function clearLayer() {
    for (const o of layer.children) { if (!o.userData.shared) o.geometry?.dispose(); if (o.userData.own) o.material.dispose(); }
    layer.clear();
  }

  // Everything the editor shows, rebuilt whole: plans are small, and this keeps state in one place (the layout).
  function draw(L, { sel = null, image = null, imgSize = null, chain = null, hover = null, rect = null, cal = [], tool = '', lit = null, names = true, utils = null } = {}) {
    clearLayer();
    if (image && L.plan && imgSize) {
      if (textureFor !== image) { texture?.dispose(); texture = new T.TextureLoader().load(`/api/layout/image?v=${Number(image)}`, () => render()); texture.colorSpace = T.SRGBColorSpace; textureFor = image; }
      const w = imgSize[0] * L.plan.scale, d = imgSize[1] * L.plan.scale;
      const pic = new T.Mesh(new T.PlaneGeometry(w, d), new T.MeshBasicMaterial({ map: texture, transparent: true, opacity: L.plan.opacity, depthWrite: false }));
      pic.userData.own = true;
      pic.rotation.x = -Math.PI / 2;
      pic.position.set(L.plan.x + w / 2, 0.005, L.plan.z + d / 2);
      layer.add(pic);
    }
    for (const r of L.rooms) box(r.x2 - r.x1 - 0.02, 0.04, r.z2 - r.z1 - 0.02, (r.x1 + r.x2) / 2, 0.02, (r.z1 + r.z2) / 2, sel === r.id ? M.floorSel : lit?.has(r.area) ? M.floorLit : M.floor);
    for (const w of L.walls) {
      const l = Math.hypot(w.x2 - w.x1, w.z2 - w.z1), ux = (w.x2 - w.x1) / l, uz = (w.z2 - w.z1) / l, ry = -Math.atan2(uz, ux);
      const seg = (a, b, mat, h = WALL_H) => { if (b - a > 0.01) box(b - a + (mat === M.door ? 0 : WALL_T), h, mat === M.door ? 0.04 : WALL_T, w.x1 + ux * (a + b) / 2, h / 2, w.z1 + uz * (a + b) / 2, mat, ry); };
      let from = 0;
      for (const d of L.doors.filter((x) => x.wall === w.id).sort((a, b) => a.t - b.t)) {
        const c = d.t * l, a = Math.max(0, c - d.w / 2), b = Math.min(l, c + d.w / 2);
        seg(from, a, sel === w.id ? M.wallSel : M.wall);
        seg(a, b, sel === d.id ? M.wallSel : M.door, 0.06); // the opening, a lamp-coloured threshold
        from = b;
      }
      seg(from, l, sel === w.id ? M.wallSel : M.wall);
    }
    for (const f of L.furn) piece(f, L.furn, sel === f.id);
    if (utils) utilities(L, utils, sel);
    if (chain && hover) layer.add(new T.Line(new T.BufferGeometry().setFromPoints([new T.Vector3(chain.x, 0.08, chain.z), new T.Vector3(hover.x, 0.08, hover.z)]), M.line));
    if (rect) { const x1 = Math.min(rect.a.x, rect.b.x), z1 = Math.min(rect.a.z, rect.b.z); box(Math.abs(rect.b.x - rect.a.x), 0.05, Math.abs(rect.b.z - rect.a.z), x1 + Math.abs(rect.b.x - rect.a.x) / 2, 0.05, z1 + Math.abs(rect.b.z - rect.a.z) / 2, M.ghost); }
    if (chain) dot(chain, M.dot);
    if (hover && (tool === 'walls' || tool === 'rooms')) dot(hover, M.hov, 0.07);
    for (const c of cal) dot(c, M.cal, 0.12);
    labels(L, chain, hover, names);
    render();
  }

  // Room names and the length being drawn, as page text placed over the canvas (crisp, and read by screen readers).
  let lastLabels = [];
  function labels(L, chain, hover, names) {
    lastLabels = (names ? L.rooms : []).map((r) => ({ x: (r.x1 + r.x2) / 2, z: (r.z1 + r.z2) / 2, text: r.name, cls: 'rl' }));
    if (chain && hover) lastLabels.push({ x: (chain.x + hover.x) / 2, z: (chain.z + hover.z) / 2, text: `${(Math.round(Math.hypot(hover.x - chain.x, hover.z - chain.z) * 100) / 100).toLocaleString()} m`, cls: 'll' });
  }
  function placeLabels() {
    if (!labelBox) return;
    const w = canvas.clientWidth, h = canvas.clientHeight;
    labelBox.replaceChildren(...[...lastLabels, ...(wayTo ? [{ x: wayTo.end.x, z: wayTo.end.z, text: wayTo.name, cls: 'tag' }] : pinAt?.name ? [{ x: pinAt.x, z: pinAt.z, text: pinAt.name, cls: 'tag' }] : []), ...trails.map((t) => ({ x: t.end.x, z: t.end.z, text: t.name, cls: 'tag', o: t.tagOpacity }))].map((l) => {
      const v = new T.Vector3(l.x, 0.1, l.z).project(camera), el = document.createElement('span');
      el.className = l.cls;
      el.textContent = l.text;
      el.style.setProperty('translate', `${((v.x + 1) / 2) * w}px ${((1 - v.y) / 2) * h}px`);
      if (l.o !== undefined) el.style.setProperty('opacity', l.o);
      return el;
    }));
  }

  // Footsteps along a path, left and right in turn, appearing one by one, then fading, with a name tag at the end.
  // With reduced motion they appear all at once and go all at once.
  const trails = [];
  function footsteps(pts, group, material) {
    const steps = [];
    let side = 1;
    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1], b = pts[i], l = Math.hypot(b.x - a.x, b.z - a.z), ux = (b.x - a.x) / l, uz = (b.z - a.z) / l;
      if (!(l > 0.01)) continue;
      for (let d = steps.length ? 0.15 : 0.3; d < l - 0.15; d += 0.3) {
        const m = new T.Mesh(STEP, material());
        m.rotation.order = 'YXZ'; m.rotation.set(-Math.PI / 2, Math.atan2(-ux, -uz), 0);
        m.scale.set(0.09, 0.16, 1);
        m.position.set(a.x + ux * d - uz * 0.07 * side, 0.06, a.z + uz * d + ux * 0.07 * side);
        side = -side;
        steps.push(m);
        group.add(m);
      }
    }
    return steps;
  }
  function walk(pts, name, still = false) {
    const steps = footsteps(pts, walks, () => new T.MeshBasicMaterial({ color: C.ink, transparent: true, opacity: 0, depthWrite: false }));
    trails.push({ steps, name, end: pts.at(-1), t0: performance.now(), still, tagOpacity: 0 });
  }
  // Moves the footsteps on; false once none are left.
  function tick(now = performance.now()) {
    for (const t of [...trails]) {
      const age = now - t.t0, gap = t.still ? 0 : STEP_MS, last = (t.steps.length - 1) * gap;
      const fade = (born) => (t.still ? (age < SHOW_MS + FADE_MS ? 1 : 0) : Math.max(0, Math.min(1, (age - born) / 120, 1 - (age - born - SHOW_MS) / FADE_MS)));
      t.steps.forEach((m, i) => { m.material.opacity = 0.75 * fade(i * gap); });
      t.tagOpacity = age < last ? Math.min(1, age / 120) : fade(last); // the name waits where they're going, from the first step
      if (age > last + SHOW_MS + FADE_MS) {
        for (const m of t.steps) { m.material.dispose(); walks.remove(m); }
        trails.splice(trails.indexOf(t), 1);
      }
    }
    render();
    return trails.length > 0;
  }

  // The way to somewhere: lamp-coloured footsteps that stay until another way is asked for, or none.
  // A pin: an upkeep item's spot, a lamp-coloured post with a head, named when there's no way to it.
  let wayTo = null, pinAt = null;
  const POST = new T.CylinderGeometry(0.025, 0.025, 0.6, 10), HEAD = new T.SphereGeometry(0.1, 16, 12);
  function route(w, pin = null) {
    way.clear(); // the steps and the pin share geometries and one material: nothing to free
    wayTo = w?.pts?.length > 1 ? { end: w.pts.at(-1), name: w.name, pts: w.pts } : null;
    pinAt = pin;
    if (wayTo) footsteps(w.pts, way, () => M.way);
    if (pin) {
      const post = new T.Mesh(POST, M.dot), head = new T.Mesh(HEAD, M.dot);
      post.position.set(pin.x, 0.3, pin.z); head.position.set(pin.x, 0.62, pin.z);
      way.add(post, head);
    }
    render();
  }

  // The utility line or point under a tap, measured on the screen so lines high on a wall are easy to hit.
  function pick(e, L, kinds) {
    aim(); camera.updateMatrixWorld();
    const r = canvas.getBoundingClientRect(), px = e.clientX - r.left, py = e.clientY - r.top;
    const at = (x, y, z) => { const v = new T.Vector3(x, y, z).project(camera); return { x: ((v.x + 1) / 2) * r.width, z: ((1 - v.y) / 2) * r.height }; };
    const p = { x: px, z: py }, h = (k) => 0.04 + UL[k].y * FURN_Y;
    const pt = L.points.filter((q) => kinds.has(q.L)).map((q) => ({ id: q.id, d: Math.hypot(at(q.x, h(q.L), q.z).x - px, at(q.x, h(q.L), q.z).z - py) })).sort((a, b) => a.d - b.d)[0];
    if (pt && pt.d < 18) return pt.id;
    let best = null;
    for (const u of L.runs) if (kinds.has(u.L)) {
      const q = u.pts.map(([x, z]) => at(x, h(u.L), z));
      for (let i = 1; i < q.length; i++) {
        const a = q[i - 1], b = q[i], dx = b.x - a.x, dz = b.z - a.z, l2 = dx * dx + dz * dz;
        const t = l2 ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.z - a.z) * dz) / l2)) : 0, d = Math.hypot(p.x - a.x - t * dx, p.z - a.z - t * dz);
        if (d < 14 && (!best || d < best.d)) best = { id: u.id, d };
      }
    }
    return best?.id ?? null;
  }

  // Utility lines and points, drawn through walls and floors (x-ray) at each kind's height. Estimates are faint.
  const ROD = new T.CylinderGeometry(1, 1, 1, 8), BALL = new T.SphereGeometry(1, 14, 10), up = new T.Vector3(0, 1, 0);
  function utilities(L, kinds, sel) {
    const mat = (k, faint) => { const m = new T.MeshBasicMaterial({ color: M[`u-${k}`], transparent: true, opacity: faint ? 0.45 : 0.95, depthTest: false, depthWrite: false }); return m; };
    const add = (mesh) => { mesh.renderOrder = 5; mesh.userData.own = true; mesh.userData.shared = true; layer.add(mesh); };
    for (const u of L.runs) {
      if (!kinds.has(u.L)) continue;
      const y = 0.04 + UL[u.L].y * FURN_Y, r = sel === u.id ? 0.06 : 0.035, m = mat(u.L, u.src === 'estimated' && sel !== u.id);
      for (let i = 1; i < u.pts.length; i++) {
        const a = new T.Vector3(u.pts[i - 1][0], y, u.pts[i - 1][1]), b = new T.Vector3(u.pts[i][0], y, u.pts[i][1]), l = a.distanceTo(b);
        if (l < 0.01) continue;
        const rod = new T.Mesh(ROD, m);
        rod.scale.set(r, l + r, r);
        rod.position.copy(a).add(b).multiplyScalar(0.5);
        rod.quaternion.setFromUnitVectors(up, b.clone().sub(a).normalize());
        add(rod);
      }
    }
    for (const p of L.points) {
      if (!kinds.has(p.L)) continue;
      const ball = new T.Mesh(BALL, mat(p.L, false));
      ball.scale.setScalar(sel === p.id ? 0.16 : p.shut ? 0.12 : 0.09);
      ball.position.set(p.x, 0.04 + UL[p.L].y * FURN_Y, p.z);
      add(ball);
      if (sel === p.id || p.shut) { // shut-offs wear a ring; the selected one a lamp-coloured one
        const ring = new T.Mesh(new T.TorusGeometry(0.17, 0.018, 6, 28), mat(p.L, false));
        if (sel === p.id) ring.material.color = C.lamp;
        ring.rotation.x = -Math.PI / 2; ring.position.copy(ball.position); ring.renderOrder = 5; ring.userData.own = true; layer.add(ring);
      }
    }
  }

  function aim() {
    const out = view.h * Math.sin(view.tilt);
    camera.position.set(view.x + out * Math.sin(view.yaw), view.h * Math.cos(view.tilt), view.z + out * Math.cos(view.yaw));
    camera.lookAt(view.x, 0, view.z);
  }
  function render() { aim(); renderer.render(scene, camera); placeLabels(); }
  function resize() {
    const w = canvas.clientWidth, h = canvas.clientHeight;
    renderer.setSize(w, h, false);
    camera.aspect = w / Math.max(1, h);
    camera.updateProjectionMatrix();
    render();
  }

  // The point on the floor under the pointer.
  const ray = new T.Raycaster(), floor = new T.Plane(new T.Vector3(0, 1, 0), 0), hit = new T.Vector3();
  function world(e) {
    const r = canvas.getBoundingClientRect();
    ray.setFromCamera(new T.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1), camera);
    return ray.ray.intersectPlane(floor, hit) ? { x: hit.x, z: hit.z } : { x: view.x, z: view.z };
  }
  // Zoom towards a point: it stays under the pointer.
  function zoom(f, e) {
    const before = world(e);
    view.h = Math.min(200, Math.max(4, view.h * f));
    aim(); camera.updateMatrixWorld();
    const after = world(e);
    view.x += before.x - after.x; view.z += before.z - after.z;
    render();
  }
  function pan(dx, dz) { view.x -= dx; view.z -= dz; render(); }
  // Turn around the house and lean in or out; tilt stays between nearly flat-on and a low side view.
  function orbit(dYaw, dTilt = 0) { view.yaw += dYaw; view.tilt = Math.min(1.15, Math.max(0.15, view.tilt + dTilt)); render(); }
  // Frame a box, leaving room for the editor's toolbar and side panel unless told there are none.
  function fit([x1, z1, x2, z2], pad = 1, panels = true) {
    const w = canvas.clientWidth, h = canvas.clientHeight, wide = panels && w > 760;
    if (!panels) { // turning around the middle: frame the house's widest span from any side
      const vf = 2 * Math.tan((camera.fov * Math.PI) / 360), span = Math.hypot(x2 - x1, z2 - z1) + pad * 2;
      Object.assign(view, { x: (x1 + x2) / 2, z: (z1 + z2) / 2, h: Math.min(200, Math.max(6, span / (vf * Math.min(1, camera.aspect)))) });
      return render();
    }
    const usableW = w - (wide ? 380 : 20), usableH = h - (wide ? 100 : h * 0.38 + 90);
    const vf = 2 * Math.tan((camera.fov * Math.PI) / 360);
    const needW = (x2 - x1 + pad * 2) / (vf * camera.aspect * (usableW / w)), needH = (z2 - z1 + pad * 2) / (vf * (usableH / h));
    view.h = Math.min(200, Math.max(8, needW, needH));
    view.x = (x1 + x2) / 2 + (wide ? (380 / 2 / w) * view.h * vf * camera.aspect : 0);
    view.z = (z1 + z2) / 2 - (wide ? (100 / 2 / h) * view.h * vf : (90 / 2 - (h * 0.38) / 2) / h * view.h * vf);
    render();
  }

  colours();
  const themeWatch = matchMedia('(prefers-color-scheme: dark)');
  const recolour = () => { colours(); route(wayTo, pinAt); };
  themeWatch.addEventListener('change', recolour);

  function dispose() { themeWatch.removeEventListener('change', recolour); clearLayer(); texture?.dispose(); renderer.dispose(); labelBox.replaceChildren(); }

  // Where a floor point shows on the screen: lets the browser checks tap a spot on the plan.
  canvas.toScreen = (x, z) => { aim(); camera.updateMatrixWorld(); const v = new T.Vector3(x, 0, z).project(camera), r = canvas.getBoundingClientRect(); return [r.left + ((v.x + 1) / 2) * r.width, r.top + ((1 - v.y) / 2) * r.height]; };

  return { draw, walk, tick, route, pick, world, zoom, pan, orbit, fit, resize, recolour, dispose, view };
}
