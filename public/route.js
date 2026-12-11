/* The way through the drawn house: room to room through its doors. No DOM here, so the hub's tests use it too. */

export const centre = (r) => ({ x: (r.x1 + r.x2) / 2, z: (r.z1 + r.z2) / 2 });
export const inside = (r, p, m = 0) => p.x >= r.x1 - m && p.x <= r.x2 + m && p.z >= r.z1 - m && p.z <= r.z2 + m;
const area = (r) => (r.x2 - r.x1) * (r.z2 - r.z1);
export const roomAt = (Lay, p) => Lay.rooms.filter((r) => inside(r, p)).sort((a, b) => area(a) - area(b))[0] ?? null;
const dist = (a, b) => Math.hypot(a.x - b.x, a.z - b.z);
export function doorPoint(Lay, d) {
  const w = Lay.walls.find((x) => x.id === d.wall);
  return w && { x: w.x1 + (w.x2 - w.x1) * d.t, z: w.z1 + (w.z2 - w.z1) * d.t };
}
export function segDist(p, a, b) {
  const dx = b.x - a.x, dz = b.z - a.z, l2 = dx * dx + dz * dz;
  const t = l2 ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.z - a.z) * dz) / l2)) : 0;
  return Math.hypot(p.x - (a.x + t * dx), p.z - (a.z + t * dz));
}
// Room to room through doors, fewest doors first. Doors join the rooms on either side of them.
export function routeTo(Lay, fromId, to) {
  const from = Lay.rooms.find((r) => r.id === fromId), end = { x: to.x, z: to.z }, goal = roomAt(Lay, end);
  if (!from) return null;
  const links = Lay.doors.map((d) => ({ p: doorPoint(Lay, d) })).filter((d) => d.p)
    .map((d) => ({ ...d, rooms: Lay.rooms.filter((r) => inside(r, d.p, 0.35)) })).filter((d) => d.rooms.length >= 2);
  const prev = new Map([[from, null]]), queue = [from];
  while (queue.length && goal && !prev.has(goal)) {
    const r = queue.shift();
    for (const d of links) if (d.rooms.includes(r)) for (const n of d.rooms) if (!prev.has(n)) { prev.set(n, { r, d }); queue.push(n); }
  }
  const hops = [];
  for (let r = goal; r && r !== from && prev.get(r); r = prev.get(r).r) hops.unshift({ room: r, p: prev.get(r).d.p });
  const ok = !goal || goal === from || prev.has(goal);
  const line = [centre(from), ...(ok ? hops.map((h) => h.p) : []), end];
  const steps = [`Start in the ${from.name}.`, ...(ok ? hops.map((h) => `Go through the door into the ${h.room.name}.`) : [])];
  steps.push(to.where ? `${to.name}: ${to.where.replace(/[.\s]+$/, '')}.` : `${to.name} is ${goal ? `in the ${goal.name}` : 'outside the drawn rooms'}.`);
  return { pts: line, steps, ok, m: line.reduce((t, q, i) => (i ? t + dist(q, line[i - 1]) : 0), 0) };
}
