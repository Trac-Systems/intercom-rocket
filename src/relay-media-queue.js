import { HIGH, KEY, SHARE_AUDIO, isAudio, isVideo, layerAt, tierOf, trackOf } from './relay-media-wire.js';

export const AUDIO_QUEUE_MS = 1000;
const MAX_PENDING_BYTES = 1536 * 1024;
// A video layer counts as available while its frames keep coming and one of its key frames has been seen.
const PRESENT_MS = 2500;
const KEY_REQUEST_MS = 500;
const TOP_TIER = 3;
// A new link starts at 720p and climbs to 1080p after a calm stretch: a 1080p key frame first thing could take
// longer than a home connection carries in the time the other side waits before it gives the link up.
const START_TIER = 2;

/**
 * Frames waiting for one link. The subscribed layers say which quality tiers the other side wants (one bit per
 * family and tier, see relay-media-wire.js). For each wanted tier the queue passes the best layer that is available
 * at or below it, so a viewer that wants 1080p gets 720p from a sender without a 1080p layer. A congested link steps
 * down one tier (and back up after a calm stretch); voice and shared sound are never held back by video.
 */
export class RelaySendQueue {
  items = [];
  bytes = 0;
  open = new Set();
  seen = new Map();
  lagged = false;
  cap = START_TIER;
  sentTier = [];

  constructor(keyframe, layer = HIGH) {
    this.keyframe = keyframe;
    this.preferred = layer;
    this.layer = this.#effective();
  }

  setLayer(layer) {
    this.preferred = layer;
    this.#apply();
  }

  /** The subscribed layers with every video tier capped at the current tier. */
  #effective() {
    let layer = this.preferred & SHARE_AUDIO;
    for (let bit = 1; bit <= this.preferred; bit <<= 1) {
      if (!(this.preferred & bit) || !isVideo(bit)) continue;
      layer |= layerAt(bit, Math.min(tierOf(bit), this.cap));
    }
    return layer;
  }

  #apply() {
    const layer = this.#effective();
    if (this.layer === layer) return;
    this.layer = layer;
    for (const entry of this.items) if (!isAudio(entry.frame.layer)) this.#forget(entry);
    this.items = this.items.filter(entry => entry.queued);
    this.resetVideo();
  }

  resetVideo() {
    this.open.clear();
    this.waitForKey = true;
    if (this.layer) this.keyframe();
  }

  #present(frame, layer, now) {
    const seen = this.seen.get(trackOf({ stream: frame.stream, layer }));
    return !!seen?.key && now - seen.at < PRESENT_MS;
  }

  /** Whether this video frame is the best available layer for one of the wanted tiers of its family. */
  #wanted(frame, now) {
    const tier = tierOf(frame.layer);
    for (let wanted = 1; wanted <= TOP_TIER; wanted++) {
      if (!(this.layer & layerAt(frame.layer, wanted))) continue;
      let best = 0;
      for (let t = wanted; t >= 1 && !best; t--) if (this.#present(frame, layerAt(frame.layer, t), now)) best = t;
      if (best === tier) return true;
    }
    return false;
  }

  #note(frame, now) {
    const track = trackOf(frame);
    let seen = this.seen.get(track);
    if (!seen || now - seen.at >= PRESENT_MS) seen = { key: false };
    seen.at = now;
    if (frame.flags & KEY) seen.key = true;
    this.seen.set(track, seen);
    if (this.seen.size > 256) this.seen.delete(this.seen.keys().next().value);
  }

  push(entry, now) {
    this.now = now;
    this.trim(now);
    const { frame, wire } = entry;
    if (frame.layer === SHARE_AUDIO && !(this.layer & SHARE_AUDIO)) return;
    if (!isAudio(frame.layer)) {
      this.#note(frame, now);
      const track = trackOf(frame);
      if (!this.#wanted(frame, now)) {
        this.open.delete(track);
        return;
      }
      if (frame.flags & KEY) this.open.add(track);
      else if (!this.open.has(track)) {
        // A layer that just became the best one starts at its next key frame: ask for it.
        if (now - (this.keyAt ?? 0) >= KEY_REQUEST_MS) {
          this.keyAt = now;
          this.keyframe();
        }
        return;
      }
      this.sentTier[tierOf(frame.layer)] = now;
    }
    this.bytes += wire.length;
    this.items.push({ ...entry, at: now, queued: true });
    if (this.bytes > MAX_PENDING_BYTES) this.congested();
    while (this.bytes > MAX_PENDING_BYTES) {
      const dropped = this.shift();
      if (!isAudio(dropped.frame.layer)) this.#discardVideo(new Set([trackOf(dropped.frame)]));
    }
  }

  congested() {
    if (this.lagged) return;
    this.lagged = true;
    const before = this.layer;
    // One tier below the best tier that was actually going out (a 1080p wish without a 1080p sender is 720p).
    const now = this.now ?? Date.now();
    let top = 0;
    for (let t = TOP_TIER; t >= 1 && !top; t--) if (now - (this.sentTier[t] ?? -Infinity) < PRESENT_MS) top = t;
    this.cap = Math.max(1, Math.min(this.cap, top || this.cap) - 1);
    this.layer = this.#effective();
    this.waitForKey = true;
    this.open.clear();
    for (const entry of this.items) if (!isAudio(entry.frame.layer)) this.#forget(entry);
    this.items = this.items.filter(entry => entry.queued);
    if (this.layer || before) this.keyframe();
  }

  /** After a calm stretch: clear the lag mark, or step one tier back up. */
  recovered() {
    if (!this.lagged && this.cap < TOP_TIER) this.cap++;
    this.lagged = false;
    this.#apply();
  }

  /** Lagging, or running below the top tier: the owner calls recovered() after each calm stretch. */
  get limited() { return this.lagged || this.cap < TOP_TIER; }

  trim(now) {
    // Drop old audio and abandon the GOP when a video frame misses its deadline.
    const oldest = this.items[0];
    if (!oldest || now - oldest.at < 300) return;
    const overdue = this.items.filter(entry => !isAudio(entry.frame.layer) && now - entry.at >= 300);
    if (overdue.length) {
      this.congested();
      this.#discardVideo(new Set(overdue.map(entry => trackOf(entry.frame))));
    }
    let dropped = false;
    for (const entry of this.items) {
      if (isAudio(entry.frame.layer) && now - entry.at >= AUDIO_QUEUE_MS) {
        this.#forget(entry);
        dropped = true;
      }
    }
    if (dropped) this.items = this.items.filter(entry => entry.queued);
  }

  #discardVideo(tracks) {
    for (const track of tracks) this.open.delete(track);
    this.waitForKey = true;
    for (const entry of this.items) if (tracks.has(trackOf(entry.frame))) this.#forget(entry);
    this.items = this.items.filter(entry => entry.queued);
    if (this.layer) this.keyframe();
  }

  shift() {
    const entry = this.items.shift();
    if (entry) this.#forget(entry);
    return entry;
  }

  take(index) {
    if (index === 0) return this.shift();
    const [entry] = this.items.splice(index, 1);
    if (entry) this.#forget(entry);
    return entry;
  }

  #forget(entry) {
    this.bytes -= entry.wire.length;
    entry.queued = false;
  }
}
