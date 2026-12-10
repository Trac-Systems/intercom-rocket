const MAX_STREAMS = 16;
const PACKET_SAMPLES = 960; // 20 ms at 48 kHz

/**
 * Loudness leveling for what a speaker sends. A mic and shared sound (a video, music, a game) arrive at very different
 * loudness: finished music is often 10-20 dB louder than a voice. Each outgoing sound is moved slowly toward the same
 * loudness before the encoder, then this person's own "everyone hears" volume is applied on top.
 * Per 20 ms packet: a 150 Hz high-pass detector (bass weighs less, as heard), silence and quiet tails ignored, a 3 s
 * average (0.4 s while it first settles), and a gain that moves at most a few dB per second, so nothing pumps.
 */
const LEVEL_TARGET_DB = -24; // RMS after the detector's high-pass, about -24 LUFS for speech and most music
const LEVEL_GATE_DB = -50; // packets below this are silence: the gain holds
const LEVEL_RELATIVE_DB = 20; // packets this far below the running loudness (pauses, fades) do not pull it down
const LEVEL_SETTLE_S = 1.5; // the first 1.5 s of sound settle fast
const SOFT_KNEE = 0.89; // about -1 dBFS: peaks above it are rounded off instead of clipping in the encoder
const dbOf = power => 10 * Math.log10(power);

class Leveler {
  constructor({ minDb, maxDb, startDb }) {
    this.minDb = minDb;
    this.maxDb = maxDb;
    this.gainDb = startDb;
    this.gain = 10 ** (startDb / 20);
    this.loudness = null; // running mean square (power), null until sound arrives
    this.heard = 0; // seconds of gated sound so far
    this.hp = 0;
    this.last = 0;
    this.volume = 1;
    this.appliedVolume = 1;
    const rc = 1 / (2 * Math.PI * 150);
    this.alpha = rc / (rc + 1 / sampleRate);
  }

  /** The detector input for one sample (mono): returns the high-passed value. */
  detect(x) {
    this.hp = this.alpha * (this.hp + x - this.last);
    this.last = x;
    return this.hp;
  }

  /** After a packet: its high-passed mean square and length in samples. Returns [gainFrom, gainTo] (linear, volume included). */
  update(power, samples) {
    const seconds = samples / sampleRate;
    const from = this.gain * this.appliedVolume;
    const db = power > 0 ? dbOf(power) : -Infinity;
    if (db > LEVEL_GATE_DB && (this.loudness === null || db > dbOf(this.loudness) - LEVEL_RELATIVE_DB)) {
      const settling = this.heard < LEVEL_SETTLE_S;
      const tau = settling ? 0.4 : 3;
      const k = 1 - Math.exp(-seconds / tau);
      this.loudness = this.loudness === null ? power : this.loudness + k * (power - this.loudness);
      this.heard += seconds;
      const want = Math.min(this.maxDb, Math.max(this.minDb, LEVEL_TARGET_DB - dbOf(this.loudness)));
      // Down faster than up: a sudden loud part is tamed within a second, a quiet one comes up gently.
      const rate = settling ? 30 : want < this.gainDb ? 6 : 2;
      const step = rate * seconds;
      this.gainDb += Math.max(-step, Math.min(step, want - this.gainDb));
      this.gain = 10 ** (this.gainDb / 20);
    }
    this.appliedVolume = this.volume;
    return [from, this.gain * this.appliedVolume];
  }
}

/** Rounds off peaks above the knee (rare: only boosted voices or hot shared sound) so the encoder never clips. */
function soft(x) {
  const a = x < 0 ? -x : x;
  if (a <= SOFT_KNEE) return x;
  const over = (a - SOFT_KNEE) / (1 - SOFT_KNEE);
  const y = SOFT_KNEE + (1 - SOFT_KNEE) * Math.tanh(over);
  return x < 0 ? -y : y;
}

/** Applies the leveler to one finished packet (one or two channels), in place, with a ramp from the last gain. */
function levelPacket(leveler, channels) {
  const [first, second] = channels;
  const n = first.length;
  let power = 0;
  for (let i = 0; i < n; i++) {
    const v = leveler.detect(second ? (first[i] + second[i]) / 2 : first[i]);
    power += v * v;
  }
  const [from, to] = leveler.update(power / n, n);
  for (const channel of channels) {
    for (let i = 0; i < n; i++) channel[i] = soft(channel[i] * (from + (to - from) * (i + 1) / n));
  }
}

/** Port messages to a capture node: null = a credit (one packet consumed); { volume } = this person's volume (gain). */
function captureMessage(node, data) {
  if (data && typeof data.volume === 'number') node.leveler.volume = data.volume;
  else node.credits = Math.min(8, node.credits + 1);
}

class RelayCapture extends AudioWorkletProcessor {
  packet = new Float32Array(PACKET_SAMPLES);
  offset = 0;
  credits = 8;
  // A voice: up to 12 dB louder or quieter (the browser's own gain control already does most of it).
  leveler = new Leveler({ minDb: -12, maxDb: 12, startDb: 0 });

  constructor() {
    super();
    this.port.onmessage = event => captureMessage(this, event?.data);
  }

  process([channels]) {
    if (!channels?.length) return true;
    for (let i = 0; i < channels[0].length; i++) {
      let sample = 0;
      for (const channel of channels) sample += channel[i];
      this.packet[this.offset++] = sample / channels.length;
      if (this.offset === PACKET_SAMPLES) {
        if (this.credits > 0) {
          this.credits--;
          levelPacket(this.leveler, [this.packet]);
          this.port.postMessage({ samples: this.packet, at: currentTime - (PACKET_SAMPLES - i) / sampleRate },
            [this.packet.buffer]);
          this.packet = new Float32Array(PACKET_SAMPLES);
        }
        this.offset = 0;
      }
    }
    return true;
  }
}

/** Shared sound: both channels kept, 20 ms packets. */
class RelayCaptureStereo extends AudioWorkletProcessor {
  left = new Float32Array(PACKET_SAMPLES);
  right = new Float32Array(PACKET_SAMPLES);
  offset = 0;
  credits = 8;
  // Shared sound: mostly brought down (finished music is loud); starts 12 dB down so the first moments never blast.
  leveler = new Leveler({ minDb: -24, maxDb: 6, startDb: -12 });

  constructor() {
    super();
    this.port.onmessage = event => captureMessage(this, event?.data);
  }

  process([channels]) {
    if (!channels?.length) return true;
    const [left, right = left] = channels;
    for (let i = 0; i < left.length; i++) {
      this.left[this.offset] = left[i];
      this.right[this.offset++] = right[i];
      if (this.offset === PACKET_SAMPLES) {
        if (this.credits > 0) {
          this.credits--;
          levelPacket(this.leveler, [this.left, this.right]);
          this.port.postMessage({ samples: this.left, right: this.right, at: currentTime - (PACKET_SAMPLES - i) / sampleRate },
            [this.left.buffer, this.right.buffer]);
          this.left = new Float32Array(PACKET_SAMPLES);
          this.right = new Float32Array(PACKET_SAMPLES);
        }
        this.offset = 0;
      }
    }
    return true;
  }
}

const RAMP = 96; // 2 ms fades at the edges of a gap
const WINDOW = 150; // 3 s of 20 ms packets for the jitter estimate
const QUIET = 0.004; // packet RMS treated as silence when shrinking the buffer
// Sound that never goes quiet (shared music, a game) cannot shrink by skipping silence. When it holds this much more
// than it needs, one 20 ms packet is skipped with short fades, at most every LOUD_EVERY packets (a 10% catch-up).
const LOUD_EXCESS = 120;
const LOUD_EVERY = 10;

// Adaptive playout buffer. Each speaker's packets carry the sender's capture time. The buffer measures how late
// packets arrive compared with the fastest recent one and holds back enough to cover 98% of them; a late packet
// moves that speaker's playout point once (instead of being dropped), and spare delay is removed by skipping silent
// packets, so speech is never cut.
class RelayMix extends AudioWorkletProcessor {
  streams = new Map();
  target = 300;
  count = 0;
  received = 0;
  stats = { late: 0, gaps: 0, dropped: 0, trimmed: 0 };

  // What this listener hears: people's voices and shared sound (a stream's game or video), 0..2 each.
  volume = { voices: 1, sound: 1 };

  constructor() {
    super();
    this.port.onmessage = ({ data }) => {
      if (data.target !== undefined) this.target = data.target;
      else if (data.volume) this.volume = { ...this.volume, ...data.volume };
      else if (data.reset) this.streams.clear();
      else if (data.remove) this.streams.delete(data.remove);
      else {
        this.received++;
        this.insert(data);
      }
    };
  }

  ms(frames) { return frames * 1000 / sampleRate; }
  frames(ms) { return Math.round(ms * sampleRate / 1000); }

  // Shared sound (a game, a video) needs no talk-back speed: it keeps the listeners' longer floor on stage too, so a
  // speaker's busy computer does not break it up.
  floor(stream) { return stream.share ? Math.max(this.target, 250) : this.target; }

  desired(stream) {
    if (stream.transit.length < 8) return Math.max(this.floor(stream), 120);
    if (stream.packets % 10 === 0 || stream.need === undefined) {
      const sorted = Float64Array.from(stream.transit).sort();
      const fastest = sorted[0];
      const p98 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.98))];
      stream.fastest = fastest;
      stream.need = Math.min(1500, Math.max(this.floor(stream), p98 - fastest + 20));
    }
    return stream.need;
  }

  anchor(stream, rel, extra) {
    // Play this packet so that one arriving as fast as the fastest recent packet would have had `need` ms.
    const lead = Math.max(this.ms(128), this.desired(stream) - extra);
    stream.base = currentFrame + this.frames(lead);
    stream.baseRel = rel;
  }

  insert({ key, samples, right, tsMs }) {
    let stream = this.streams.get(key);
    if (!stream) {
      if (this.streams.size >= MAX_STREAMS) return;
      stream = { refTs: tsMs, transit: [], packets: 0, queue: [], power: 0, at: currentFrame, nextStart: undefined,
        slackMin: Infinity, windowAt: currentFrame, shrink: 0, share: key.endsWith('#share') };
      this.streams.set(key, stream);
    }
    stream.at = currentFrame;
    stream.packets++;
    let rel = (tsMs - stream.refTs) | 0;
    if (rel < -60_000 || rel > 3_600_000) {
      // A new sender clock (rejoin): start over.
      stream.refTs = tsMs;
      stream.transit = [];
      stream.base = undefined;
      rel = 0;
    }
    const transit = this.ms(currentFrame) - rel;
    stream.transit.push(transit);
    if (stream.transit.length > WINDOW) stream.transit.shift();
    const need = this.desired(stream);
    const extra = Math.max(0, transit - (stream.fastest ?? transit));
    const length = samples.length;
    if (stream.base === undefined) this.anchor(stream, rel, extra);
    let start = stream.base + this.frames(rel - stream.baseRel);
    // Timestamps are whole milliseconds: keep consecutive packets back to back.
    if (stream.nextStart !== undefined && Math.abs(start - stream.nextStart) <= 96) start = stream.nextStart;
    const idle = !stream.queue.length;
    if (start < currentFrame + 128) {
      if (start + length <= currentFrame - this.frames(2000) && !idle) {
        this.stats.dropped++;
        return;
      }
      // Late: move this speaker's playout point back once, with room for the measured jitter.
      this.stats.late++;
      this.anchor(stream, rel, extra);
      const tail = stream.queue.at(-1);
      if (tail && stream.base < tail.start + tail.samples.length) stream.base = tail.start + tail.samples.length;
      start = stream.base;
    } else if (start > currentFrame + this.frames(need + 400) && start !== stream.nextStart) {
      // Far ahead and not the next packet in line (the sender skipped ahead): re-anchor when it is safe. The next
      // packet in line is never dropped here: after a stall the buffer is too long for a while and shrinks below,
      // a few milliseconds at a time (dropping here cut out up to 2 s of music).
      if (!idle) { this.stats.dropped++; return; }
      this.anchor(stream, rel, extra);
      start = stream.base;
    }
    if (stream.queue.length >= 160) { this.stats.dropped++; return; }
    // Remove spare delay one silent 20 ms packet at a time.
    const slack = this.ms(start - currentFrame);
    stream.slackMin = Math.min(stream.slackMin, slack);
    if (currentFrame - stream.windowAt >= sampleRate * 2) {
      stream.shrink = stream.slackMin - need > 40 ? stream.slackMin - need - 20 : 0;
      stream.slackMin = Infinity;
      stream.windowAt = currentFrame;
    }
    stream.sinceLoud = (stream.sinceLoud ?? LOUD_EVERY) + 1;
    if (stream.shrink >= this.ms(length) && !idle) {
      let power = 0;
      for (const sample of samples) power += sample * sample;
      if (right) for (const sample of right) power += sample * sample;
      if (right) power /= 2;
      const quiet = Math.sqrt(power / length) < QUIET;
      if (quiet || stream.shrink >= LOUD_EXCESS && stream.sinceLoud >= LOUD_EVERY) {
        if (!quiet) {
          stream.sinceLoud = 0;
          // The packet before fades out, the one after fades in: no click where the sound was cut.
          const tail = stream.queue.at(-1);
          if (tail && tail.start + tail.samples.length === start) tail.fadeOut = true;
          stream.splice = true;
          this.stats.skipped = (this.stats.skipped ?? 0) + 1;
        }
        stream.base -= length;
        stream.shrink -= this.ms(length);
        stream.nextStart = start;
        this.stats.trimmed++;
        return;
      }
    }
    const fadeIn = stream.nextStart === undefined || start !== stream.nextStart || stream.splice === true;
    stream.splice = false;
    if (fadeIn && !idle) this.stats.gaps++;
    stream.nextStart = start + length;
    stream.queue.push({ start, samples, right, fadeIn });
    // Where this sender's clock lands on the audio clock: the page shows video frames at the same moment.
    stream.anchorTs = tsMs;
    stream.anchorAt = start / sampleRate;
  }

  process(inputs, [[output, outputRight]]) {
    if (!output) return true;
    const end = currentFrame + output.length;
    let active = 0;
    for (const [key, stream] of this.streams) {
      let present = false;
      const { queue } = stream;
      const level = key.endsWith('#share') ? this.volume.sound : this.volume.voices;
      for (let i = 0; i < queue.length; i++) {
        const { start, samples, right, fadeIn } = queue[i];
        if (start >= end) break;
        const first = Math.max(start, currentFrame);
        const last = Math.min(start + samples.length, end);
        const next = queue[i + 1];
        const fadeOut = queue[i].fadeOut === true || !next || next.start !== start + samples.length;
        for (let at = first; at < last; at++) {
          const index = at - start;
          let gain = 1;
          if (fadeIn && index < RAMP) gain *= index / RAMP;
          if (fadeOut && samples.length - index <= RAMP) gain *= (samples.length - index - 1) / RAMP;
          const value = samples[index] * gain;
          // Voices are mono: the same on both sides. Shared sound keeps its stereo.
          const other = right ? right[index] * gain : value;
          output[at - currentFrame] += value * level;
          if (outputRight) outputRight[at - currentFrame] += other * level;
          // power: what arrived (speaking rings); heard: after this listener's volume.
          stream.power += value * value;
          stream.heard = (stream.heard ?? 0) + value * value * level * level;
        }
        present ||= first < last;
      }
      while (queue.length && queue[0].start + queue[0].samples.length <= end) queue.shift();
      if (present) active++;
      if (end - stream.at > 10 * sampleRate && !queue.length) this.streams.delete(key);
    }
    if (active) {
      const gain = 1 / Math.sqrt(active);
      for (const channel of outputRight ? [output, outputRight] : [output]) {
        for (let i = 0; i < channel.length; i++) channel[i] = Math.max(-1, Math.min(1, channel[i] * gain));
      }
    }
    this.count += output.length;
    if (this.count >= sampleRate / 10) {
      const levels = {};
      const loudness = {};
      const heard = {};
      const anchors = {};
      let delay = this.target;
      for (const [key, stream] of this.streams) {
        loudness[key] = Math.sqrt(stream.power / this.count);
        if (stream.anchorAt !== undefined) anchors[key] = [stream.anchorTs, stream.anchorAt];
        heard[key] = Math.sqrt((stream.heard ?? 0) / this.count);
        stream.heard = 0;
        // Speaking rings are for people's voices, not their shared sound.
        if (!key.endsWith('#share')) levels[key] = Math.min(1, loudness[key] * 4);
        stream.power = 0;
        const queuedUntil = stream.queue.at(-1);
        if (queuedUntil) delay = Math.max(delay, (queuedUntil.start - end) * 1000 / sampleRate);
      }
      this.port.postMessage({ levels, loudness, heard, anchors, delay, received: this.received, stats: this.stats });
      this.count = 0;
    }
    return true;
  }
}

registerProcessor('rocket-relay-capture', RelayCapture);
registerProcessor('rocket-relay-capture-stereo', RelayCaptureStereo);
registerProcessor('rocket-relay-mix', RelayMix);
