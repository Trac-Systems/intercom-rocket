export const startFanout = kind => kind === 'video' ? 1 : 4;
export const maxFanout = kind => kind === 'video' ? 4 : 8;

export function mediaCapacity(kind, member, streamKbps = kind === 'video' ? 1600 : 128) {
  if (!member || member.relayed || member.weak) return 0;
  const measured = member.uploadLimited !== false && member.upKbps > 0 ? Math.floor(member.upKbps * 0.6 / streamKbps) : Infinity;
  const current = Number.isInteger(member.fanout) ? member.fanout : startFanout(kind);
  return Math.max(0, Math.min(current, measured, maxFanout(kind)));
}

/**
 * Preserve existing edges with capacity. Fill vacancies by depth and upload. A node that knows the newer layers
 * (shared screens and sound, 1080p) gets a parent that also knows them (or the root) whenever one has room: an older
 * forwarder would pass it voice and camera only.
 */
export function assignTree({ root, members, previous = new Map(), failed = new Map(), refused = new Set(), kind, streamKbps }) {
  const capacities = new Map([...members].map(([key, member]) => [key, mediaCapacity(kind, member, streamKbps)]));
  const capacity = key => capacities.get(key) ?? 0;
  const newer = key => members.get(key)?.layers === true;
  // Forwarders before leaves, and among forwarders those that know the newer layers go higher, so they can carry them
  // to each other; older children sit under them fine (they get the first layers). Once everyone has updated, this is
  // the plain capacity order.
  const forwards = key => capacity(key) > 0;
  const order = (a, b) => forwards(b) - forwards(a) || newer(b) - newer(a) || capacity(b) - capacity(a) || a.localeCompare(b);
  const fits = (child, parent) => parent === root || !newer(child) || newer(parent);
  const listeners = [...members.keys()].filter(key => key !== root && !members.get(key).direct).sort(order);
  const depth = new Map([[root, 0]]);
  const assigned = new Map();
  const used = new Map();
  // avoid: keep away from the parent this child lost. When nothing else has room (a small room: the host is the only
  // parent), the same parent again is better than no sound; not after forged frames (refused).
  const eligible = (child, parent, leaveSpare = false, strict = true, avoid = true) => {
    const slots = capacity(parent);
    const reserve = leaveSpare && slots > 1 ? 1 : 0;
    return depth.has(parent) && (!avoid || parent !== failed.get(child)) && (used.get(parent) ?? 0) < slots - reserve &&
      (!strict || fits(child, parent));
  };
  const put = (child, parent) => {
    depth.set(child, depth.get(parent) + 1);
    used.set(parent, (used.get(parent) ?? 0) + 1);
    assigned.set(child, { parent, standby: null });
  };
  for (const [key, member] of members) {
    if (key === root || !member.direct) continue;
    depth.set(key, 1);
    assigned.set(key, { parent: root, standby: null });
  }
  const pending = new Set(listeners);
  const preserve = () => {
    for (const child of pending) {
      const old = previous.get(child);
      if (!old) continue;
      const parent = old.parent === failed.get(child) ? old.standby : old.parent;
      if (!eligible(child, parent)) continue;
      put(child, parent);
      pending.delete(child);
    }
  };
  // Parent links may appear after their children in the ranked input.
  for (let remaining = Infinity; pending.size < remaining;) {
    remaining = pending.size;
    preserve();
  }
  const candidateFor = (child, leaveSpare, strict = true, avoid = true) => {
    let parent;
    for (const candidate of depth.keys()) {
      if (!eligible(child, candidate, leaveSpare, strict, avoid)) continue;
      if (!parent || depth.get(candidate) < depth.get(parent) ||
          depth.get(candidate) === depth.get(parent) && order(candidate, parent) < 0) parent = candidate;
    }
    return parent;
  };
  const place = (avoid = true) => {
    for (const child of pending) {
      const parent = candidateFor(child, true) ?? candidateFor(child, false) ?? candidateFor(child, false, false) ??
        (avoid || refused.has(child) ? undefined : candidateFor(child, false, false, false));
      if (!parent) continue;
      put(child, parent);
      pending.delete(child);
      preserve();
    }
  };
  place();
  // Children placed later may have room for one that found none; then, as a last resort, the parent it lost.
  if (pending.size) place();
  if (pending.size) place(false);
  const standbyUse = new Map();
  const warmLinks = new Map();
  for (const child of listeners) {
    const edge = assigned.get(child);
    if (!edge) continue;
    const available = candidate => candidate !== child && candidate !== edge.parent && candidate !== failed.get(child) &&
      (warmLinks.get(candidate) ?? 0) < capacity(candidate) * 2 && (depth.get(candidate) < depth.get(child) ||
        // Stable key order prevents cycles between standby paths at the same depth.
        depth.get(child) === depth.get(candidate) && candidate < child);
    const spare = candidate => capacity(candidate) - (used.get(candidate) ?? 0) -
      (standbyUse.get(candidate)?.get(edge.parent) ?? 0) > 0;
    const old = previous.get(child)?.standby;
    let standby = available(old) && spare(old) && fits(child, old) ? old : null;
    for (const strict of [true, false]) {
      if (standby) break;
      for (const candidate of depth.keys()) {
        if (!available(candidate) || !spare(candidate) || strict && !fits(child, candidate)) continue;
        if (!standby || depth.get(candidate) < depth.get(standby) ||
            depth.get(candidate) === depth.get(standby) && order(candidate, standby) < 0) standby = candidate;
      }
    }
    if (!standby) {
      // High occupancy can exhaust spare slots. Keep a warm path while the
      // root frees a slot or computes a replacement after a loss.
      for (const candidate of depth.keys()) {
        if (available(candidate) && (!standby || depth.get(candidate) > depth.get(standby))) standby = candidate;
      }
    }
    if (standby) {
      if (!standbyUse.has(standby)) standbyUse.set(standby, new Map());
      const reservations = standbyUse.get(standby);
      reservations.set(edge.parent, (reservations.get(edge.parent) ?? 0) + 1);
      warmLinks.set(standby, (warmLinks.get(standby) ?? 0) + 1);
      edge.standby = standby;
    }
  }
  return assigned;
}
