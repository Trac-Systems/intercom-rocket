import { AUDIO, HIGH, KEY, LOW } from './relay-media-wire.js';

export const AUDIO_QUEUE_MS = 1000;
const MAX_PENDING_BYTES = 512 * 1024;

export class RelaySendQueue {
  items = [];
  bytes = 0;
  waiting = new Set();
  lagged = false;

  constructor(keyframe, layer = HIGH) {
    this.keyframe = keyframe;
    this.preferred = layer;
    this.layer = layer;
  }

  setLayer(layer) {
    this.preferred = layer;
    this.#select(layer);
  }

  #select(layer) {
    if (this.layer === layer) return;
    this.layer = layer;
    for (const entry of this.items) {
      if (entry.frame.layer !== AUDIO && !(entry.frame.layer & layer)) this.#forget(entry);
    }
    this.items = this.items.filter(entry => entry.queued);
    this.resetVideo();
  }

  resetVideo() {
    this.waiting.clear();
    this.waitForKey = true;
    if (this.layer) this.keyframe();
  }

  push(entry, now) {
    this.trim(now);
    const { frame, wire } = entry;
    if (frame.layer !== AUDIO && !(frame.layer & this.layer)) return;
    if (frame.layer !== AUDIO) {
      const track = frame.stream * 4 + frame.layer;
      if (frame.flags & KEY) this.waiting.add(track);
      else if ((this.waitForKey || this.lagged) && !this.waiting.has(track)) return;
    }
    this.bytes += wire.length;
    this.items.push({ ...entry, at: now, queued: true });
    if (this.bytes > MAX_PENDING_BYTES) this.congested();
    while (this.bytes > MAX_PENDING_BYTES) this.shift();
  }

  congested() {
    if (this.lagged) return;
    this.lagged = true;
    if (this.layer & HIGH) this.#select(LOW);
    else this.keyframe();
    this.waitForKey = true;
    this.waiting.clear();
    for (const entry of this.items) {
      if (entry.frame.layer !== AUDIO) this.#forget(entry);
    }
    this.items = this.items.filter(entry => entry.queued);
  }

  recovered() {
    this.lagged = false;
    this.#select(this.preferred);
  }

  trim(now) {
    // Drop old audio and abandon the GOP when a video frame misses its deadline.
    const oldest = this.items[0];
    if (!oldest || now - oldest.at < 300) return;
    if (this.items.some(entry => entry.frame.layer !== AUDIO && now - entry.at >= 300)) this.congested();
    let dropped = false;
    for (const entry of this.items) {
      if (now - entry.at >= (entry.frame.layer === AUDIO ? AUDIO_QUEUE_MS : 300)) {
        if (entry.frame.layer !== AUDIO) this.waiting.delete(entry.frame.stream * 4 + entry.frame.layer);
        this.#forget(entry);
        dropped = true;
      }
    }
    if (dropped) this.items = this.items.filter(entry => entry.queued);
  }

  shift() {
    const entry = this.items.shift();
    if (entry) this.#forget(entry);
    return entry;
  }

  #forget(entry) {
    this.bytes -= entry.wire.length;
    entry.queued = false;
  }
}
