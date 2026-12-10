/* The furniture catalogue, shared by the hub (which checks every saved piece against it) and the editor.
   A part is [width, height, depth, x, y, z, material?, shape?] in metres around the piece's centre, front
   facing -z. Heights are drawn against walls 1.2 tall (the scene squashes them to its own wall height).
   Shapes: none = box, 'c' upright cylinder, 'cz' cylinder lying along z, 's' sphere. */
const leg = (x, z, h = 0.42) => [0.06, h, 0.06, x, h / 2, z];

export const CAT = {
  sofa: { g: 0, name: 'Sofa', c: 'fabric', parts: [[2.2, 0.2, 0.9, 0, 0.14, 0], [2.2, 0.34, 0.2, 0, 0.4, 0.35], [0.18, 0.3, 0.9, -1.01, 0.3, 0], [0.18, 0.3, 0.9, 1.01, 0.3, 0], [0.98, 0.09, 0.66, -0.5, 0.285, -0.08, 'cushion'], [0.98, 0.09, 0.66, 0.5, 0.285, -0.08, 'cushion'], [0.42, 0.26, 0.1, -0.6, 0.45, 0.22, 'throw']] },
  tv: { g: 0, name: 'TV unit', c: 'wood', parts: [[1.8, 0.3, 0.4, 0, 0.15, 0], [1.3, 0.74, 0.04, 0, 0.68, -0.05, 'dark'], [1.24, 0.68, 0.01, 0, 0.68, -0.076, 'screen'], [0.3, 0.04, 0.14, 0, 0.32, -0.05, 'dark']] },
  rug: { g: 0, name: 'Rug', c: 'rug', flat: true, parts: [[2, 0.015, 1.4, 0, 0.008, 0], [1.7, 0.017, 1.1, 0, 0.01, 0, 'throw']] },
  table: { g: 0, name: 'Table', c: 'wood', parts: [[1.6, 0.05, 0.9, 0, 0.45, 0], leg(-0.72, -0.38), leg(0.72, -0.38), leg(-0.72, 0.38), leg(0.72, 0.38)] },
  chair: { g: 0, name: 'Chair', c: 'wood', parts: [[0.45, 0.05, 0.45, 0, 0.27, 0], [0.45, 0.3, 0.05, 0, 0.44, 0.2], [0.4, 0.04, 0.4, 0, 0.31, -0.01, 'cushion'], leg(-0.18, -0.18, 0.25), leg(0.18, -0.18, 0.25), leg(-0.18, 0.18, 0.25), leg(0.18, 0.18, 0.25)] },
  desk: { g: 0, name: 'Desk', c: 'wood', parts: [[1.4, 0.05, 0.7, 0, 0.45, 0], [0.05, 0.42, 0.7, -0.67, 0.21, 0], [0.05, 0.42, 0.7, 0.67, 0.21, 0]] },
  bed: { g: 0, name: 'Bed', c: 'wood', parts: [[1.64, 0.14, 2.04, 0, 0.1, 0], [1.56, 0.14, 1.94, 0, 0.24, -0.02, 'linen'], [1.6, 0.06, 1.2, 0, 0.33, -0.36, 'throw'], [1.64, 0.5, 0.08, 0, 0.33, 0.98], [0.6, 0.08, 0.3, -0.4, 0.35, 0.74, 'linen'], [0.6, 0.08, 0.3, 0.4, 0.35, 0.74, 'linen']] },
  wardrobe: { g: 0, name: 'Wardrobe', c: 'wood', parts: [[1.8, 1.1, 0.6, 0, 0.55, 0], [0.01, 1.02, 0.01, 0, 0.56, -0.302, 'dark']] },
  counter: { g: 0, name: 'Counter', c: 'white', parts: [[2.6, 0.46, 0.58, 0, 0.23, 0], [2.64, 0.04, 0.62, 0, 0.48, 0, 'top'], [0.5, 0.02, 0.36, 0.6, 0.505, 0, 'metal']] },
  bath: { g: 0, name: 'Bathtub', c: 'white', parts: [[0.8, 0.35, 1.7, 0, 0.175, 0], [0.64, 0.02, 1.5, 0, 0.34, 0, 'water']] },
  plant: { g: 0, name: 'Plant', c: 'leaf', parts: [[0.3, 0.25, 0.3, 0, 0.125, 0, 'pot', 'c'], [0.52, 0.5, 0.52, 0, 0.5, 0, 'leaf', 's'], [0.34, 0.36, 0.34, 0.08, 0.72, 0.04, 'leaf', 's']] },
  bookshelf: { g: 0, name: 'Bookshelf', c: 'wood', parts: [[0.8, 1, 0.04, 0, 0.5, 0.13], [0.04, 1, 0.3, -0.38, 0.5, 0], [0.04, 1, 0.3, 0.38, 0.5, 0], [0.76, 0.03, 0.28, 0, 0.015, 0], [0.76, 0.03, 0.28, 0, 0.34, 0], [0.76, 0.03, 0.28, 0, 0.67, 0], [0.76, 0.03, 0.28, 0, 0.985, 0], [0.32, 0.24, 0.2, -0.18, 0.475, -0.01, 'fabric'], [0.5, 0.24, 0.2, -0.08, 0.805, -0.01, 'leaf']] },
  shoes: { g: 0, name: 'Shoe cabinet', c: 'wood', parts: [[1, 0.5, 0.35, 0, 0.25, 0], [1.02, 0.03, 0.37, 0, 0.515, 0, 'top']] },
  shelf: { g: 0, name: 'Wall shelf', c: 'wood', m: ['wall'], wy: 0.7, parts: [[0.9, 0.03, 0.25, 0, 0.015, 0], [0.14, 0.14, 0.14, -0.2, 0.1, 0, 'pot', 'c'], [0.24, 0.16, 0.18, 0.2, 0.11, 0, 'throw']] },
  fridge: { g: 1, name: 'Fridge', c: 'metal', parts: [[0.7, 1.1, 0.7, 0, 0.55, 0], [0.7, 0.006, 0.01, 0, 0.72, -0.352, 'dark']] },
  washer: { g: 1, name: 'Washing machine', c: 'white', parts: [[0.6, 0.5, 0.6, 0, 0.25, 0], [0.36, 0.02, 0.36, 0, 0.24, -0.31, 'dark', 'cz']] },
  dryer: { g: 1, name: 'Dryer', c: 'white', m: ['floor', 'wall'], wy: 0.5, parts: [[0.6, 0.5, 0.6, 0, 0.25, 0], [0.36, 0.02, 0.36, 0, 0.24, -0.31, 'dark', 'cz']] },
  dishwasher: { g: 1, name: 'Dishwasher', c: 'white', parts: [[0.6, 0.42, 0.6, 0, 0.21, 0], [0.4, 0.03, 0.03, 0, 0.36, -0.31, 'metal']] },
  coffee: { g: 1, name: 'Coffee machine', c: 'dark', m: ['top', 'floor'], parts: [[0.28, 0.2, 0.36, 0, 0.1, 0], [0.24, 0.02, 0.32, 0, 0.21, 0, 'metal']] },
  microwave: { g: 1, name: 'Microwave', c: 'white', m: ['top', 'wall'], wy: 0.72, parts: [[0.5, 0.15, 0.38, 0, 0.075, 0], [0.3, 0.11, 0.01, -0.06, 0.075, -0.193, 'dark']] },
  aircon: { g: 1, name: 'Aircon unit', c: 'white', m: ['wall', 'ceiling'], wy: 0.98, parts: [[0.9, 0.14, 0.24, 0, 0.07, 0], [0.8, 0.02, 0.02, 0, 0.02, -0.12, 'metal']], pc: [[0.85, 0.12, 0.85, 0, 0.06, 0], [0.6, 0.01, 0.6, 0, 0, 0, 'metal']] },
  heater: { g: 1, name: 'Water heater', c: 'white', m: ['wall', 'ceiling'], wy: 0.7, parts: [[0.4, 0.34, 0.3, 0, 0.17, 0]] },
  fan: { g: 1, name: 'Ceiling fan', c: 'wood', m: ['ceiling'], parts: [[1.2, 0.02, 0.12, 0, 0.02, 0], [0.12, 0.02, 1.2, 0, 0.02, 0], [0.06, 0.12, 0.06, 0, 0.09, 0, 'metal', 'c']] },
  purifier: { g: 1, name: 'Air purifier', c: 'white', parts: [[0.3, 0.35, 0.3, 0, 0.175, 0, 'white', 'c'], [0.24, 0.02, 0.24, 0, 0.36, 0, 'dark', 'c']] },
  router: { g: 2, name: 'Wi-Fi router', c: 'dark', m: ['wall', 'ceiling', 'top', 'floor'], wy: 0.72, parts: [[0.24, 0.05, 0.24, 0, 0.025, 0], [0.02, 0.14, 0.02, -0.09, 0.12, 0.09], [0.02, 0.14, 0.02, 0.09, 0.12, 0.09]], pw: [[0.22, 0.22, 0.05, 0, 0.11, 0]] },
  ap: { g: 2, name: 'Wi-Fi access point', c: 'white', m: ['ceiling', 'wall'], wy: 0.95, parts: [[0.22, 0.04, 0.22, 0, 0.02, 0, 'white', 'c']], pw: [[0.22, 0.22, 0.04, 0, 0.1, 0, 'white', 'cz']] },
  wtv: { g: 2, name: 'Wall TV', c: 'dark', m: ['wall'], wy: 0.5, parts: [[1.3, 0.74, 0.05, 0, 0.37, 0], [1.24, 0.68, 0.01, 0, 0.37, -0.026, 'screen']] },
  kiosk: { g: 2, name: 'irori screen', c: 'dark', m: ['wall', 'top'], wy: 0.62, parts: [[0.5, 0.3, 0.04, 0, 0.15, 0], [0.46, 0.26, 0.01, 0, 0.15, -0.021, 'screen']] },
  speaker: { g: 2, name: 'Smart speaker', c: 'fabric', m: ['top', 'ceiling', 'wall'], wy: 0.75, parts: [[0.12, 0.14, 0.12, 0, 0.07, 0, 'fabric', 'c']] },
  bin: { g: 3, name: 'Bin', c: 'metal', parts: [[0.32, 0.35, 0.32, 0, 0.175, 0, 'metal', 'c'], [0.33, 0.02, 0.33, 0, 0.36, 0, 'dark', 'c']] },
  recycle: { g: 3, name: 'Recycling bin', c: 'green', parts: [[0.45, 0.38, 0.35, 0, 0.19, 0], [0.46, 0.03, 0.36, 0, 0.395, 0, 'dark']] },
  vacuum: { g: 3, name: 'Robot vacuum dock', c: 'dark', parts: [[0.34, 0.04, 0.34, 0, 0.02, 0], [0.3, 0.12, 0.08, 0, 0.06, -0.13], [0.3, 0.08, 0.3, 0, 0.06, 0.02, 'white', 'c']] },
};
export const GROUPS = ['Furniture', 'Appliances', 'Network and screens', 'Bins and cleaning'];
export const MOUNTS = { floor: 'On the floor', top: 'On a counter', wall: 'On a wall', ceiling: 'On the ceiling' };
export const CEIL = 1.17; // the underside of the ceiling, on the same 1.2 scale as the parts

export const mountsOf = (t) => CAT[t].m ?? ['floor'];
export const partsOf = (f) => { const c = CAT[f.t]; return f.m === 'wall' && c.pw ? c.pw : f.m === 'ceiling' && c.pc ? c.pc : c.parts; };
const top = (P) => Math.max(...P.map((p) => p[4] + p[1] / 2));

// Half its width and depth on the floor, after turning.
export function extent(f) {
  const P = partsOf(f), hw = Math.max(...P.map((p) => Math.abs(p[3]) + p[0] / 2)), hd = Math.max(...P.map((p) => Math.abs(p[5]) + p[2] / 2));
  return f.r % 2 ? [hd, hw] : [hw, hd];
}

// How high its base sits: on the floor, on a wall at the piece's height, under the ceiling, or on the highest
// floor piece under it (a counter, table or desk).
export function liftOf(f, all) {
  if (f.m === 'ceiling') return CEIL - top(partsOf(f));
  if (f.m === 'wall') return CAT[f.t].wy ?? 0.6;
  if (f.m !== 'top') return 0;
  return all.reduce((h, g) => {
    if (g === f || g.m !== 'floor' || CAT[g.t].flat) return h;
    const [ex, ez] = extent(g);
    return Math.abs(f.x - g.x) <= ex && Math.abs(f.z - g.z) <= ez ? Math.max(h, top(partsOf(g))) : h;
  }, 0);
}

// A wall piece moves flat against the nearest wall within 1.5 m, its back to the wall. False: no wall near.
export function wallSnap(f, walls) {
  if (f.m !== 'wall') return true;
  let b = null;
  for (const w of walls) {
    const dx = w.x2 - w.x1, dz = w.z2 - w.z1, l2 = dx * dx + dz * dz;
    if (l2 < 0.01) continue;
    const t = Math.max(0, Math.min(1, ((f.x - w.x1) * dx + (f.z - w.z1) * dz) / l2)), px = w.x1 + t * dx, pz = w.z1 + t * dz, d = Math.hypot(f.x - px, f.z - pz);
    if (!b || d < b.d) b = { d, px, pz, dx, dz };
  }
  if (!b || b.d > 1.5) return false;
  const l = Math.hypot(b.dx, b.dz), nx = -b.dz / l, nz = b.dx / l, sd = (f.x - b.px) * nx + (f.z - b.pz) * nz >= 0 ? 1 : -1;
  const dep = Math.max(...partsOf(f).map((p) => Math.abs(p[5]) + p[2] / 2)) + 0.06;
  f.x = Math.round((b.px + nx * sd * dep) * 100) / 100;
  f.z = Math.round((b.pz + nz * sd * dep) * 100) / 100;
  f.r = Math.abs(b.dx) >= Math.abs(b.dz) ? (nz * sd > 0 ? 2 : 0) : (nx * sd > 0 ? 1 : 3); // its front (-z) faces the room
  return true;
}
