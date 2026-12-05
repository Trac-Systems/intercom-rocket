export const startFanout = kind => kind === 'video' ? 1 : 4;
export const maxFanout = kind => kind === 'video' ? 4 : 8;

export function mediaCapacity(kind, member, streamKbps = kind === 'video' ? 1600 : 128) {
  if (!member || member.relayed || member.weak) return 0;
  const measured = member.upKbps > 0 ? Math.floor(member.upKbps * 0.6 / streamKbps) : Infinity;
  const current = Number.isInteger(member.fanout) ? member.fanout : startFanout(kind);
  return Math.max(0, Math.min(current, measured, maxFanout(kind)));
}

/** Preserve existing edges with capacity. Fill vacancies by depth and upload. */
export function assignTree({ root, members, previous = new Map(), failed = new Map(), kind, streamKbps }) {
  const capacity = key => mediaCapacity(kind, members.get(key), streamKbps);
  const order = (a, b) => capacity(b) - capacity(a) || a.localeCompare(b);
  const listeners = [...members.keys()].filter(key => key !== root && !members.get(key).direct).sort(order);
  const depth = new Map([[root, 0]]);
  const assigned = new Map();
  const used = new Map();
  const eligible = (child, parent) => depth.has(parent) && parent !== failed.get(child) &&
    (used.get(parent) ?? 0) < capacity(parent);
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
  for (const child of pending) {
    let parent;
    for (const candidate of depth.keys()) {
      if (!eligible(child, candidate)) continue;
      if (!parent || depth.get(candidate) < depth.get(parent) ||
          depth.get(candidate) === depth.get(parent) && order(candidate, parent) < 0) parent = candidate;
    }
    if (!parent) continue;
    put(child, parent);
    pending.delete(child);
    preserve();
  }
  const standbyUse = new Map();
  for (const child of listeners) {
    const edge = assigned.get(child);
    if (!edge) continue;
    const available = candidate => candidate !== child && candidate !== edge.parent && candidate !== failed.get(child) &&
      capacity(candidate) > 0 && (depth.get(candidate) < depth.get(child) ||
        // A direct child may use an earlier sibling, but never its descendant.
        depth.get(child) === 1 && depth.get(candidate) === 1 && candidate < child);
    const old = previous.get(child)?.standby;
    let standby = available(old) ? old : null;
    if (!standby) {
      for (const candidate of depth.keys()) {
        if (!available(candidate)) continue;
        // Switching away from a single failed parent must fit at the backup.
        const count = standbyUse.get(candidate)?.get(edge.parent) ?? 0;
        const free = capacity(candidate) - (used.get(candidate) ?? 0) - count;
        if (free <= 0) continue;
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
      edge.standby = standby;
    }
  }
  return assigned;
}
