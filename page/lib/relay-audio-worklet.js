const MAX_STREAMS = 16;
const PACKET_SAMPLES = 960; // 20 ms at 48 kHz

class RelayCapture extends AudioWorkletProcessor {
  packet = new Float32Array(PACKET_SAMPLES);
  offset = 0;
  credits = 8;

  constructor() {
    super();
    this.port.onmessage = () => { this.credits = Math.min(8, this.credits + 1); };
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

class RelayMix extends AudioWorkletProcessor {
  streams = new Map();
  target = 300;
  count = 0;
  received = 0;

  constructor() {
    super();
    this.port.onmessage = ({ data }) => {
      if (data.target !== undefined) this.target = data.target;
      else if (data.reset) this.streams.clear();
      else if (data.remove) this.streams.delete(data.remove);
      else {
        this.received++;
        this.insert(data);
      }
    };
  }

  insert({ key, samples, tsMs }) {
    let stream = this.streams.get(key);
    if (!stream) {
      if (this.streams.size >= MAX_STREAMS) return;
      stream = { at: currentFrame, tsMs, base: currentFrame + this.target * sampleRate / 1000,
        baseTs: tsMs, jitter: 0, queue: [], power: 0 };
      this.streams.set(key, stream);
    }
    const arrived = (currentFrame - stream.at) * 1000 / sampleRate;
    const sent = (tsMs - stream.tsMs) | 0;
    stream.at = currentFrame;
    stream.tsMs = tsMs;
    stream.jitter += (Math.min(150, Math.abs(arrived - sent)) - stream.jitter) / 16;
    let start = Math.round(stream.base + ((tsMs - stream.baseTs) | 0) * sampleRate / 1000);
    // After an underrun or an extended silence, establish a new playout point.
    if (!stream.queue.length && (start < currentFrame || start > currentFrame + sampleRate * 0.6)) {
      const ms = Math.min(500, this.target + 2 * stream.jitter);
      stream.base = currentFrame + ms * sampleRate / 1000;
      stream.baseTs = tsMs;
      start = Math.round(stream.base);
    }
    if (start + samples.length <= currentFrame || start > currentFrame + sampleRate * 0.6 || stream.queue.length >= 40) return;
    stream.queue.push({ start, samples });
  }

  process(inputs, [[output]]) {
    if (!output) return true;
    const end = currentFrame + output.length;
    let active = 0;
    for (const [key, stream] of this.streams) {
      let present = false;
      for (const { start, samples } of stream.queue) {
        if (start >= end) break;
        const first = Math.max(start, currentFrame);
        const last = Math.min(start + samples.length, end);
        for (let at = first; at < last; at++) {
          const value = samples[at - start];
          output[at - currentFrame] += value;
          stream.power += value * value;
        }
        present ||= first < last;
      }
      while (stream.queue.length && stream.queue[0].start + stream.queue[0].samples.length <= end) stream.queue.shift();
      if (present) active++;
      if (end - stream.at > 10 * sampleRate && !stream.queue.length) this.streams.delete(key);
    }
    if (active) {
      const gain = 1 / Math.sqrt(active);
      for (let i = 0; i < output.length; i++) output[i] = Math.max(-1, Math.min(1, output[i] * gain));
    }
    this.count += output.length;
    if (this.count >= sampleRate / 10) {
      const levels = {};
      let delay = this.target;
      for (const [key, stream] of this.streams) {
        levels[key] = Math.min(1, Math.sqrt(stream.power / this.count) * 4);
        stream.power = 0;
        const queuedUntil = stream.queue.at(-1);
        if (queuedUntil) delay = Math.max(delay, (queuedUntil.start - end) * 1000 / sampleRate);
      }
      this.port.postMessage({ levels, delay, received: this.received });
      this.count = 0;
    }
    return true;
  }
}

registerProcessor('rocket-relay-capture', RelayCapture);
registerProcessor('rocket-relay-mix', RelayMix);
