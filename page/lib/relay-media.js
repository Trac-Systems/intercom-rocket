const HEADER = 12;
// Voice, 360p and 720p camera frames stay within the size every Rocket version accepts; the newer layers
// (1080p camera, shared screen and sound) may be larger and are never sent to older versions.
const LEGACY_FRAME = 192 * 1024 - 36;
const MAX_FRAME = 512 * 1024 - 36;
const MAX_SOCKET_BUFFER = 1024 * 1024;
const AUDIO = 0;
const LOW = 1;
const HIGH = 2;
const FULL = 4;
const SHARE_AUDIO = 8;
const SHARE_LOW = 16;
const SHARE_HIGH = 32;
const SHARE_FULL = 64;
const LAYERS = [AUDIO, LOW, HIGH, FULL, SHARE_AUDIO, SHARE_LOW, SHARE_HIGH, SHARE_FULL];
const SHARE_VIDEO = SHARE_LOW | SHARE_HIGH | SHARE_FULL;
const KEY = 1;
const AVC = 2;
const tierOf = layer => layer & (LOW | SHARE_LOW) ? 1 : layer & (HIGH | SHARE_HIGH) ? 2 : 3;
const frameLimit = layer => layer <= HIGH ? LEGACY_FRAME : MAX_FRAME;
/** Playback and canvas id of a person's shared screen or sound, next to their camera and voice under their key. */
const shareId = key => key + '#share';
// Timestamps waiting to pair with decoder outputs, per audio decoder (the decode queue itself stays under 48).
const SENT_MAX = 64;
const AUDIO_DECODE = { codec: 'opus', sampleRate: 48_000, numberOfChannels: 1 };
// Shared sound is music or a game: stereo, no voice processing, no DTX.
const SHARE_AUDIO_CODEC = { codec: 'opus', sampleRate: 48_000, numberOfChannels: 2 };
const SHARE_AUDIO_ENCODE = { ...SHARE_AUDIO_CODEC, bitrate: 128_000, opus: { format: 'opus', frameDuration: 20_000, usedtx: false } };
// H.264 in hardware where the computer has it (High profile, level 4.0 = 1080p30), else VP8.
const AVC_CODEC = 'avc1.640028';
// No DTX: Chrome's Opus encoder and decoder label packets by counting 20 ms frames, so every packet that is
// skipped (silence, loss) would shift the timestamps of everything after it. Each packet carries its own capture time.
const AUDIO_ENCODE = { ...AUDIO_DECODE, bitrate: 32_000, opus: { format: 'opus', frameDuration: 20_000, usedtx: false } };
const PACKET_MS = 20;
// Each camera and shared screen goes out in up to three sizes; every viewer gets the best one its connection carries.
// 360p and 720p camera stay VP8 for viewers on older Rocket versions.
const VIDEO_ENCODE = [
  { layer: LOW, width: 640, height: 360, bitrate: 400_000, vp8: true },
  { layer: HIGH, width: 1280, height: 720, bitrate: 1_200_000, vp8: true },
  { layer: FULL, width: 1920, height: 1080, bitrate: 2_500_000 },
];
const SHARE_ENCODE = [
  { layer: SHARE_LOW, width: 640, height: 360, bitrate: 450_000 },
  { layer: SHARE_HIGH, width: 1280, height: 720, bitrate: 1_500_000 },
  { layer: SHARE_FULL, width: 1920, height: 1080, bitrate: 4_000_000 },
];
const SPEAKER_ROLES = new Set(['host', 'cohost', 'speaker']);
const WORKLET = new URL('./relay-audio-worklet.js', import.meta.url);

const clock = () => performance.timeOrigin + performance.now();
const socketOpen = socket => socket?.readyState === WebSocket.OPEN;
const problem = (code, message) => Object.assign(new Error(message), { code });

function emitter() {
  const handlers = new Map();
  return {
    on(name, fn) {
      if (!handlers.has(name)) handlers.set(name, new Set());
      handlers.get(name).add(fn);
      return () => handlers.get(name)?.delete(fn);
    },
    emit(name, value) { for (const fn of handlers.get(name) ?? []) fn(value); },
  };
}

function report(events, error, code = 'media') {
  events.emit('error', { code: error?.code ?? code, message: error?.message ?? 'Relay media is unavailable' });
}

function mediaError(error, kind) {
  if (!globalThis.isSecureContext) return problem('insecure', 'Media capture requires a secure Rocket origin');
  const policy = document.permissionsPolicy ?? document.featurePolicy;
  const feature = { mic: 'microphone', camera: 'camera', sound: 'microphone', share: 'display-capture' }[kind] ?? 'camera';
  const allowed = policy?.allowsFeature(feature);
  if (globalThis.top !== globalThis && allowed === false) {
    return problem('frame_blocked', 'This frame does not allow access to the ' + feature);
  }
  if (['NotFoundError', 'DevicesNotFoundError', 'OverconstrainedError'].includes(error?.name)) {
    return problem('nodevice', 'No matching ' + feature + ' is available');
  }
  return problem('denied', 'Access to the ' + feature + ' was denied or unavailable');
}

function readFrame(data) {
  if (!(data instanceof ArrayBuffer) || data.byteLength <= HEADER || data.byteLength > MAX_FRAME + 36) return null;
  const header = new DataView(data, 0, HEADER);
  const stream = header.getUint8(1);
  const layer = header.getUint8(2);
  const flags = header.getUint8(3);
  if (header.getUint8(0) !== 1 || stream >= 16 || !LAYERS.includes(layer) || data.byteLength > frameLimit(layer) + 36) return null;
  return { stream, layer, keyframe: Boolean(flags & KEY), avc: Boolean(flags & AVC), tsMs: header.getUint32(8, true),
    payload: new Uint8Array(data, HEADER) };
}

function writeChunk(stream, layer, seq, chunk, timestamp = chunk.timestamp, avc = false) {
  const data = new ArrayBuffer(HEADER + chunk.byteLength);
  const header = new DataView(data);
  header.setUint8(0, 1);
  header.setUint8(1, stream);
  header.setUint8(2, layer);
  header.setUint8(3, (chunk.type === 'key' ? KEY : 0) | (avc ? AVC : 0));
  header.setUint32(4, seq, true);
  header.setUint32(8, Math.round(timestamp / 1000) >>> 0, true);
  chunk.copyTo(new Uint8Array(data, HEADER));
  return data;
}

function socketUrl(path, query) {
  const prefix = new URL('api/v1/', location.href);
  const url = new URL(path, prefix);
  if (url.origin !== location.origin || url.pathname !== '/api/v1/relay/ws') {
    throw problem('invalid_socket', 'Invalid Relay socket address');
  }
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.search = new URLSearchParams(query);
  return url;
}

async function supports(Codec, config) {
  try { return (await Codec?.isConfigSupported(config))?.supported === true; }
  catch { return false; }
}

function drawVideo(canvas, image, width, height) {
  if (!canvas || !width || !height) return;
  if (canvas.width !== width) canvas.width = width;
  if (canvas.height !== height) canvas.height = height;
  canvas.getContext('2d')?.drawImage(image, 0, 0, width, height);
}

class Playback {
  audio = new Map();
  video = new Map();
  canvases = new Map();
  slots = [];
  localSlot = -1;
  delay = 300;
  transit = 0;
  writtenAudio = 0;
  readAudio = 0;
  videoFrames = {};
  audioFrames = {};
  videoAt = {};
  // When this computer could not decode pictures fast enough (a full decoder queue): the engine asks for smaller ones.
  overloads = [];
  // Encoded pictures waiting for their sound (lip sync), per picture id.
  videoWait = new Map();
  // How long pictures wait for their sound, ms (smoothed), per picture id: diagnostics and tests.
  videoHold = {};

  constructor(events) { this.events = events; }

  /** What this listener hears: { voices, sound } slider values 0..2 each, sent to the mix as gains (sliderGain). */
  setVolume(volume) {
    this.listenVolume = { voices: sliderGain(volume?.voices ?? 1), sound: sliderGain(volume?.sound ?? 1) };
    this.mix?.port.postMessage({ volume: this.listenVolume });
  }

  start() {
    if (this.starting) return this.starting;
    const Context = globalThis.AudioContext ?? globalThis.webkitAudioContext;
    if (!Context) return Promise.resolve();
    try {
      this.ctx = new Context({ sampleRate: 48_000, latencyHint: 'interactive' });
      this.ctx.resume().catch(error => report(this.events, error, 'autoplay'));
      this.starting = this.ctx.audioWorklet.addModule(WORKLET).then(() => {
        if (this.closed) return;
        this.mix = new AudioWorkletNode(this.ctx, 'rocket-relay-mix', { numberOfInputs: 0, outputChannelCount: [2] });
        this.mix.connect(this.ctx.destination);
        this.mix.port.onmessage = ({ data }) => {
          this.delay = data.delay;
          this.readAudio = data.received;
          this.audioStats = data.stats;
          this.anchors = data.anchors ?? {};
          this.anchorsAt = performance.now();
          this.loudness = data.loudness;
          this.heard = data.heard;
          const localKey = this.slots[this.localSlot];
          if (localKey && this.localLevel && performance.now() - this.localLevel.at < 160) {
            data.levels[localKey] = this.localLevel.value;
          }
          this.events.emit('levels', data.levels);
        };
        if (this.listenVolume) this.mix.port.postMessage({ volume: this.listenVolume });
        this.target(this.role);
      }).catch(error => { if (!this.closed) report(this.events, error, 'audio_worklet'); });
    } catch (error) {
      report(this.events, error, 'audio_worklet');
      this.starting = Promise.resolve();
    }
    return this.starting;
  }

  target(role) {
    this.role = role;
    // Floors for the adaptive buffer: people on stage talk to each other, listeners can wait a little longer.
    const target = SPEAKER_ROLES.has(role) ? 80 : 250;
    this.delay = target;
    this.mix?.port.postMessage({ target });
  }

  setSlots(slots, localSlot) {
    if (!Array.isArray(slots) || slots.length > 16) return;
    for (const key of this.slots) if (key && !slots.includes(key)) this.resetKey(key);
    this.slots = slots;
    if (Number.isInteger(localSlot)) this.localSlot = localSlot;
  }

  resetKey(key) {
    for (const id of [key, shareId(key)]) {
      this.videoWait.delete(id);
      // Per-speaker diagnostics go with the slot: a long Relay with many speakers keeps only the current ones.
      delete this.videoHold[id]; delete this.videoAt[id]; delete this.videoFrames[id]; delete this.audioFrames[id];
      closeCodec(this.audio.get(id));
      closeCodec(this.video.get(id)?.decoder);
      this.audio.delete(id);
      this.video.delete(id);
      this.mix?.port.postMessage({ remove: id });
    }
  }

  attachVideo(key, canvas) {
    if (canvas) this.canvases.set(key, canvas);
    else {
      this.canvases.delete(key);
      closeCodec(this.video.get(key)?.decoder);
      this.video.delete(key);
    }
  }

  receive(data, replay = false) {
    const frame = readFrame(data);
    const key = this.slots[frame?.stream];
    if (!key || this.closed) return;
    const now = clock();
    const age = ((now >>> 0) - frame.tsMs) | 0;
    // On a common clock, the estimate includes network and sender batching.
    if (!replay && age >= 0 && age < 3000) this.transit = this.transit * 0.85 + age * 0.15;
    frame.timestamp = Math.round((now - age) * 1000);
    if (frame.layer === AUDIO) this.receiveAudio(key, frame);
    else if (frame.layer === SHARE_AUDIO) this.receiveAudio(shareId(key), frame, true);
    else {
      const id = frame.layer & SHARE_VIDEO ? shareId(key) : key;
      if (this.canvases.has(id)) this.syncVideo(id, frame);
    }
  }

  /**
   * Lip sync: hold a picture until the sound with the same sender time plays (the sound waits in its jitter buffer,
   * on stage 80 ms and more, listeners 250 ms and more). Pictures without sound (camera with the mic off, a share
   * without sound) show at once. Frames wait encoded, in order, at most 1.5 s.
   */
  syncVideo(id, frame) {
    const waiting = this.videoWait.get(id);
    const due = this.videoDue(id, frame.tsMs);
    const now = performance.now();
    if (!waiting?.length && due - now < 8) {
      this.videoHold[id] = Math.round((this.videoHold[id] ?? 0) * 0.9);
      return this.receiveVideo(id, frame);
    }
    if (!waiting) this.videoWait.set(id, [{ frame, due, at: now }]);
    else {
      waiting.push({ frame, due, at: now });
      if (waiting.length > 90) this.receiveVideo(id, waiting.shift().frame);
    }
    this.scheduleVideo();
  }

  /** performance.now() at which the sound for this sender time plays, or now when that stream has no sound. */
  videoDue(id, tsMs) {
    const now = performance.now();
    const anchor = this.anchors?.[id];
    const out = this.ctx?.getOutputTimestamp?.();
    if (!anchor || !out?.performanceTime || now - (this.anchorsAt ?? 0) > 1000) return now;
    const [anchorTs, anchorAt] = anchor;
    const playsAt = out.performanceTime + (anchorAt - out.contextTime) * 1000 + (((tsMs - anchorTs) | 0));
    // Frames come about 15 ms before their decoded picture is drawn.
    return Math.min(now + 1500, Math.max(now, playsAt - 15));
  }

  scheduleVideo() {
    if (this.videoTimer || this.closed) return;
    let next = Infinity;
    for (const waiting of this.videoWait.values()) if (waiting.length) next = Math.min(next, waiting[0].due);
    if (next === Infinity) return;
    this.videoTimer = setTimeout(() => {
      this.videoTimer = null;
      const now = performance.now();
      for (const [id, waiting] of this.videoWait) {
        while (waiting.length && waiting[0].due <= now + 4) {
          const { frame, at } = waiting.shift();
          this.videoHold[id] = Math.round((this.videoHold[id] ?? 0) * 0.9 + (now - at) * 0.1);
          this.receiveVideo(id, frame);
        }
      }
      this.scheduleVideo();
    }, Math.max(0, next - performance.now()));
  }

  receiveAudio(key, frame, stereo = false) {
    if (!this.mix || !globalThis.AudioDecoder) return;
    let decoder = this.audio.get(key);
    if (!decoder || decoder.state === 'closed') {
      // The decoder labels its output by counting frames from the first packet, so a lost packet would shift every
      // later timestamp. Opus gives one output per packet: pair outputs with the sent timestamps, in order.
      const sent = [];
      decoder = new AudioDecoder({
        error: error => {
          // Outputs no longer pair with inputs after an error: start a new decoder on the next packet.
          if (this.audio.get(key) === decoder) this.audio.delete(key);
          report(this.events, error, 'audio_decode');
        },
        output: audio => {
          const tsMs = sent.shift();
          try {
            if (tsMs === undefined || this.closed || !this.mix || this.ctx.state !== 'running' ||
                this.writtenAudio - this.readAudio >= 160) return;
            const samples = new Float32Array(audio.numberOfFrames);
            audio.copyTo(samples, { planeIndex: 0, format: 'f32-planar' });
            this.writtenAudio++;
            if (stereo && audio.numberOfChannels > 1) {
              const right = new Float32Array(audio.numberOfFrames);
              audio.copyTo(right, { planeIndex: 1, format: 'f32-planar' });
              this.mix.port.postMessage({ key, samples, right, tsMs }, [samples.buffer, right.buffer]);
            } else this.mix.port.postMessage({ key, samples, tsMs }, [samples.buffer]);
          } finally { audio.close(); }
        },
      });
      decoder.sent = sent;
      try { decoder.configure(stereo ? SHARE_AUDIO_CODEC : AUDIO_DECODE); }
      catch (error) {
        closeCodec(decoder);
        report(this.events, error, 'audio_decode');
        return;
      }
      this.audio.set(key, decoder);
    }
    // Outputs fell this far behind the inputs (the pairing list is capped at SENT_MAX): start a new decoder instead.
    if (decoder.sent.length >= SENT_MAX) {
      closeCodec(decoder);
      if (this.audio.get(key) === decoder) this.audio.delete(key);
      return;
    }
    if (decoder.decodeQueueSize < 48) {
      this.audioFrames[key] = (this.audioFrames[key] ?? 0) + 1;
      decoder.sent.push(frame.tsMs);
      decoder.decode(new EncodedAudioChunk({ type: 'key', timestamp: frame.timestamp, data: frame.payload }));
    }
  }

  receiveVideo(key, frame) {
    if (!globalThis.VideoDecoder) return;
    let track = this.video.get(key);
    // The node passes the best size each link carries; while a larger size still arrives, ignore smaller ones.
    if (track && tierOf(frame.layer) < tierOf(track.layer) && performance.now() - track.last < 350) return;
    if (!track || track.layer !== frame.layer || track.avc !== frame.avc || track.waiting || track.decoder.state === 'closed') {
      if (!frame.keyframe) return;
      closeCodec(track?.decoder);
      const decoder = new VideoDecoder({
        error: error => report(this.events, error, 'video_decode'),
        output: video => {
          try {
            this.videoFrames[key] = (this.videoFrames[key] ?? 0) + 1;
            this.videoAt[key] = performance.now();
            drawVideo(this.canvases.get(key), video, video.displayWidth, video.displayHeight);
          } finally { video.close(); }
        },
      });
      try { decoder.configure({ codec: frame.avc ? AVC_CODEC : 'vp8', optimizeForLatency: true }); }
      catch (error) {
        closeCodec(decoder);
        report(this.events, error, 'video_decode');
        return;
      }
      track = { layer: frame.layer, avc: frame.avc, decoder };
      this.video.set(key, track);
    }
    if (track.decoder.decodeQueueSize >= 10) {
      if (!track.waiting) {
        this.overloads.push(performance.now());
        if (this.overloads.length > 32) this.overloads.shift();
      }
      track.waiting = true;
      return;
    }
    track.last = performance.now();
    track.decoder.decode(new EncodedVideoChunk({ type: frame.keyframe ? 'key' : 'delta',
      timestamp: frame.timestamp, data: frame.payload }));
  }

  reset() {
    for (const key of this.slots) if (key) this.resetKey(key);
    this.mix?.port.postMessage({ reset: true });
  }

  close() {
    this.closed = true;
    clearTimeout(this.videoTimer);
    this.videoWait.clear();
    this.reset();
    this.mix?.disconnect();
    this.mix?.port.close();
    this.ctx?.close().catch(() => {});
  }
}

/**
 * A volume slider value 0..2 as a gain that sounds right: loudness is heard on a log scale, so 50% is about half as
 * loud (-10 dB) and 200% about twice as loud (+10 dB), instead of a linear 50% that only takes 6 dB off.
 */
export function sliderGain(value) {
  const v = Number(value);
  return Number.isFinite(v) && v > 0 ? Math.min(2, v) ** (10 / 6) : 0;
}

/** This person's volume 0..2 for what everyone hears: applied inside the capture node after leveling (ramped per packet). */
function captureVolume(capture, volume) {
  const set = v => capture.port.postMessage({ volume: sliderGain(v) });
  set(volume);
  return set;
}

function closeCodec(codec) { if (codec && codec.state !== 'closed') codec.close(); }

async function microphone(playback, stream, send, fail, volume = 1) {
  await playback.start();
  if (!playback.mix || !globalThis.AudioEncoder || !globalThis.AudioData) {
    throw problem('unsupported', 'This browser cannot encode Opus microphone audio');
  }
  const opts = await supports(globalThis.AudioEncoder, AUDIO_ENCODE) ? AUDIO_ENCODE :
    { ...AUDIO_DECODE, bitrate: 32_000 };
  if (!await supports(globalThis.AudioEncoder, opts)) throw problem('unsupported', 'This browser cannot encode Opus');
  // One Opus packet per 20 ms input: pair each output with the capture time of its input, in order.
  const captured = [];
  const encoder = new AudioEncoder({ error: fail, output: chunk => {
    const timestamp = captured.shift();
    if (timestamp !== undefined) send(AUDIO, chunk, timestamp);
  } });
  encoder.configure(opts);
  const capture = new AudioWorkletNode(playback.ctx, 'rocket-relay-capture', { outputChannelCount: [1] });
  const source = playback.ctx.createMediaStreamSource(stream);
  const volumeTo = captureVolume(capture, volume);
  let origin = clock() - playback.ctx.currentTime * 1000;
  let drifted = 0;
  capture.port.onmessage = ({ data: { samples, at } }) => {
    capture.port.postMessage(null);
    // The audio clock and the wall clock drift apart slowly; re-align after a sustained difference.
    const lag = clock() - (origin + at * 1000 + PACKET_MS);
    drifted = lag > 600 || lag < -150 ? drifted + 1 : 0;
    if (drifted >= 50) {
      origin = clock() - at * 1000 - PACKET_MS;
      drifted = 0;
    }
    if (encoder.state !== 'configured' || encoder.encodeQueueSize >= 6) return;
    let power = 0;
    for (const sample of samples) power += sample * sample;
    playback.localLevel = { at: performance.now(), value: Math.min(1, Math.sqrt(power / samples.length) * 4) };
    const data = new AudioData({ format: 'f32', sampleRate: 48_000, numberOfChannels: 1,
      numberOfFrames: samples.length, timestamp: Math.round((origin + at * 1000) * 1000), data: samples });
    if (captured.length >= 64) captured.shift();
    captured.push(data.timestamp);
    try { encoder.encode(data); } finally { data.close(); }
  };
  source.connect(capture).connect(playback.ctx.destination);
  return { close() { capture.port.close(); source.disconnect(); capture.disconnect(); closeCodec(encoder); },
    volume: volumeTo };
}

/** Shared sound (a tab, the screen or a sound input): stereo Opus, 128 kbps, no voice processing. */
async function sharedSound(playback, stream, send, fail, volume = 1) {
  await playback.start();
  if (!playback.ctx || !globalThis.AudioEncoder || !globalThis.AudioData) {
    throw problem('unsupported', 'This browser cannot encode shared sound');
  }
  if (!await supports(globalThis.AudioEncoder, SHARE_AUDIO_ENCODE)) throw problem('unsupported', 'This browser cannot encode stereo Opus');
  const captured = [];
  const encoder = new AudioEncoder({ error: fail, output: chunk => {
    const timestamp = captured.shift();
    if (timestamp !== undefined) send(SHARE_AUDIO, chunk, timestamp);
  } });
  encoder.configure(SHARE_AUDIO_ENCODE);
  const capture = new AudioWorkletNode(playback.ctx, 'rocket-relay-capture-stereo', { channelCount: 2, channelCountMode: 'explicit',
    outputChannelCount: [1] });
  const source = playback.ctx.createMediaStreamSource(stream);
  const volumeTo = captureVolume(capture, volume);
  const origin = clock() - playback.ctx.currentTime * 1000;
  let paused = false;
  capture.port.onmessage = ({ data: { samples, right, at } }) => {
    capture.port.postMessage(null);
    if (paused || encoder.state !== 'configured' || encoder.encodeQueueSize >= 6) return;
    const planes = new Float32Array(samples.length * 2);
    planes.set(samples);
    planes.set(right, samples.length);
    const data = new AudioData({ format: 'f32-planar', sampleRate: 48_000, numberOfChannels: 2,
      numberOfFrames: samples.length, timestamp: Math.round((origin + at * 1000) * 1000), data: planes });
    if (captured.length >= 64) captured.shift();
    captured.push(data.timestamp);
    try { encoder.encode(data); } finally { data.close(); }
  };
  source.connect(capture).connect(playback.ctx.destination);
  return { close() { capture.port.close(); source.disconnect(); capture.disconnect(); closeCodec(encoder); }, requestKey() {},
    volume: volumeTo,
    /** Muted: nothing is sent, the share keeps running. */
    pause(on) { paused = !!on; } };
}

/** The size of a source scaled down (never up) to fit a box, in even pixels. */
function fit(width, height, box) {
  const scale = Math.min(1, box.width / width, box.height / height);
  return { width: Math.max(2, Math.round(width * scale / 2) * 2), height: Math.max(2, Math.round(height * scale / 2) * 2) };
}

/** H.264 config for this size if the computer encodes it (in hardware first), else VP8. */
async function videoConfig(size, plan) {
  const base = { ...size, bitrate: plan.bitrate, framerate: 30, latencyMode: 'realtime' };
  if (!plan.vp8) {
    for (const hardwareAcceleration of ['prefer-hardware', 'no-preference']) {
      const avc = { ...base, codec: AVC_CODEC, avc: { format: 'annexb' }, hardwareAcceleration };
      if (await supports(globalThis.VideoEncoder, avc)) return avc;
    }
  }
  const vp8 = { ...base, codec: 'vp8' };
  if (await supports(globalThis.VideoEncoder, vp8)) return vp8;
  throw problem('unsupported', 'This browser cannot encode video');
}

/**
 * Camera or shared screen: one encoder per size (360p, 720p, 1080p), each fitted to the source's shape and never
 * larger than the source. A size the computer cannot keep up with is dropped; the smaller ones keep going.
 */
/**
 * compose(video): what to encode for this frame, the video itself or a canvas drawn from it (the host's camera in a
 * corner of the shared screen). The preview shows the same picture.
 */
async function videoCapture(stream, send, fail, preview, plans, previewEvery = 1, compose = video => video) {
  if (!globalThis.VideoEncoder || !globalThis.VideoFrame) throw problem('unsupported', 'This browser cannot encode video');
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.srcObject = stream;
  let encoders = [];
  let active = true;
  let callback;
  let interval;
  let lastKey = -Infinity;
  let forceKey = true;
  let source = '';
  let configuring = null;
  let frames = 0;
  let lastFrame = 0;
  let redraw = false;
  let wasLive = false;
  let paused = false;
  const dropped = new Set();
  const closeEncoders = () => { for (const { encoder } of encoders) closeCodec(encoder); encoders = []; };
  const close = () => {
    active = false;
    if (callback !== undefined) video.cancelVideoFrameCallback?.(callback);
    clearInterval(interval);
    video.pause();
    video.srcObject = null;
    closeEncoders();
  };
  // (Re)build the encoders for the source's current size: a shared window can change shape at any time.
  async function configure(width, height) {
    const sizes = [];
    for (const plan of plans) {
      if (dropped.has(plan.layer)) continue;
      const size = fit(width, height, plan);
      // A larger size that comes out the same as the one below it adds nothing.
      if (sizes.length && size.width === sizes.at(-1).size.width && size.height === sizes.at(-1).size.height) continue;
      sizes.push({ plan, size });
    }
    const configs = await Promise.all(sizes.map(({ plan, size }) => videoConfig(size, plan)));
    if (!active) return;
    closeEncoders();
    encoders = sizes.map(({ plan }, i) => {
      const avc = configs[i].codec === AVC_CODEC;
      const entry = { layer: plan.layer, skipped: 0, since: performance.now() };
      entry.encoder = new VideoEncoder({ error: fail, output: chunk => send(plan.layer, chunk, chunk.timestamp, avc) });
      entry.encoder.configure(configs[i]);
      return entry;
    });
    forceKey = true;
  }
  try {
    await video.play();
    source = video.videoWidth + 'x' + video.videoHeight;
    await configure(video.videoWidth || 1280, video.videoHeight || 720);
  } catch (error) { close(); throw error; }
  function encode() {
    if (!active || video.readyState < 2 || configuring) return;
    const size = video.videoWidth + 'x' + video.videoHeight;
    if (size !== source && video.videoWidth && video.videoHeight) {
      source = size;
      configuring = configure(video.videoWidth, video.videoHeight).catch(fail).finally(() => { configuring = null; });
      return;
    }
    if (!encoders.length || encoders.some(({ encoder }) => encoder.state !== 'configured')) return;
    lastFrame = performance.now();
    const image = compose(video);
    if (++frames % previewEvery === 0 || redraw) { redraw = false; preview(image); }
    if (paused) return;
    const now = clock();
    const keyFrame = forceKey || now - lastKey >= 2000;
    if (keyFrame) { lastKey = now; forceKey = false; }
    const frame = new VideoFrame(image, { timestamp: Math.round(now * 1000) });
    try {
      for (const entry of encoders) {
        // A busy encoder skips this frame (a missed key frame is asked again); one that stays busy is dropped.
        if (entry.encoder.encodeQueueSize >= 4) {
          if (keyFrame) forceKey = true;
          if (++entry.skipped > 45 && entry !== encoders[0] && performance.now() - entry.since < 5000) {
            dropped.add(entry.layer);
            closeCodec(entry.encoder);
            encoders = encoders.filter(other => other !== entry);
          }
          continue;
        }
        if (performance.now() - entry.since >= 5000) { entry.since = performance.now(); entry.skipped = 0; }
        entry.encoder.encode(frame, { keyFrame });
      }
    } finally { frame.close(); }
  }
  if (video.requestVideoFrameCallback) {
    const next = () => {
      encode();
      if (active) callback = video.requestVideoFrameCallback(next);
    };
    callback = video.requestVideoFrameCallback(next);
    // A shared screen sends new frames only when something on it changes. On a still screen the camera in its
    // corner (drawn here, not on the screen) must keep moving, and late viewers need a key frame: keep 30 fps while
    // the camera is drawn in, else at least one frame a second.
    if (compose.live) {
      interval = setInterval(() => {
        // The camera moving in or out of the corner shows at once, in the preview too.
        const live = compose.live();
        if (live !== wasLive) { wasLive = live; redraw = true; encode(); }
        else if (performance.now() - lastFrame >= (live ? 36 : 1000)) encode();
      }, 12);
    }
  } else interval = setInterval(encode, 1000 / 30);
  return { close, requestKey() { forceKey = true; },
    /** Muted: the preview goes on, nothing is encoded; the next frame after it is a key frame. */
    pause(on) { if (paused && !on) forceKey = true; paused = !!on; } };
}

const PIP_SIZES = { s: 0.2, m: 0.28, l: 0.4 };

/** Draws the shared screen with the host's camera in a corner (pip = { corner: 'tl'|'tr'|'bl'|'br', size: 's'|'m'|'l' }). */
function pipComposer(camera, pip) {
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  const face = document.createElement('video');
  face.muted = true;
  face.playsInline = true;
  let current = null;
  const compose = screen => {
    const stream = camera();
    if (!stream || !ctx) {
      if (current) { face.srcObject = null; current = null; }
      return screen;
    }
    if (current !== stream) {
      current = stream;
      face.srcObject = stream;
      face.play().catch(() => {});
    }
    const w = screen.videoWidth;
    const h = screen.videoHeight;
    if (canvas.width !== w) canvas.width = w;
    if (canvas.height !== h) canvas.height = h;
    ctx.drawImage(screen, 0, 0, w, h);
    if (face.readyState >= 2 && face.videoWidth) {
      const { corner, size } = pip();
      const cw = Math.round(w * (PIP_SIZES[size] ?? PIP_SIZES.m));
      const ch = Math.round(cw * face.videoHeight / face.videoWidth);
      const margin = Math.round(Math.min(w, h) * 0.025);
      const x = corner?.[1] === 'l' ? margin : w - cw - margin;
      const y = corner?.[0] === 't' ? margin : h - ch - margin;
      const r = Math.round(cw * 0.05);
      ctx.save();
      ctx.beginPath();
      ctx.roundRect?.(x, y, cw, ch, r) ?? ctx.rect(x, y, cw, ch);
      ctx.clip();
      ctx.drawImage(face, x, y, cw, ch);
      ctx.restore();
      ctx.lineWidth = Math.max(2, Math.round(w / 640));
      ctx.strokeStyle = 'rgba(255,255,255,.55)';
      ctx.beginPath();
      ctx.roundRect?.(x, y, cw, ch, r) ?? ctx.rect(x, y, cw, ch);
      ctx.stroke();
    }
    return canvas;
  };
  compose.close = () => { face.srcObject = null; };
  /** True while the camera is drawn in: the screen alone may not change for a long time. */
  compose.live = () => !!camera();
  return compose;
}

function parseText(data) {
  if (typeof data !== 'string') return null;
  try { return JSON.parse(data); } catch { return null; }
}

export function createRelayEngine({ api }) {
  const events = emitter();
  // share: false | 'screen' | 'sound'. shareParts: what the share carries, true = on, false = muted, null = none.
  // pip: the host's camera in a corner of the shared screen (one video for everyone); pipActive while it is drawn there.
  // shareSound: the sound input mixed into a screen share (its id), or null.
  // volume: what everyone hears of this person's mic and shared sound, 0..2 (1 = as captured).
  // listen: what this person hears of others' voices and shared sound, 0..2.
  const state = { relayId: null, mic: false, camera: false, share: false, shareParts: null, shareSound: null, volume: { mic: 1, sound: 1 },
    listen: { voices: 1, sound: 1 },
    pip: { on: true, corner: 'br', size: 'm' }, pipActive: false, status: 'ended' };
  const tracks = {};
  const device = {};
  const captureRevision = { mic: 0, camera: 0, share: 0 };
  const previewCanvases = new Map();
  let membership = Promise.resolve();
  let joined;
  let socket;
  let playback;
  let prefs = {};
  let sequence = 0;
  let retry;
  let generation = 0;
  let statusTimer;
  let activeReplay;
  let peerStatus = {};
  // The largest picture size this computer keeps up with: steps down after its decoder falls behind twice within
  // 10 s, climbs back one size after a calm stretch that doubles each time a climb fails (30 s up to 4 min).
  const SIZES = ['low', 'high', 'full'];
  const view = { size: 'full', changedAt: 0, calmMs: 30_000, climbedAt: -Infinity, sent: 'full' };

  /**
   * The largest picture size worth receiving for the tiles on screen: a camera tile 400 px wide needs 360p, not
   * 1080p (decoding 1080p for it costs a slow computer most of its time). Without any tile: no limit.
   */
  function shownSize() {
    const own = playback?.slots[playback.localSlot];
    let width = 0;
    let height = 0;
    let shown = false;
    for (const [key, canvas] of previewCanvases) {
      if (own && (key === own || key === shareId(own))) continue;
      if (!canvas?.isConnected) continue;
      // A camera canvas stays hidden until its video arrives: then its tile tells the size.
      let box = canvas.getBoundingClientRect();
      if (!box.width && canvas.parentElement) box = canvas.parentElement.getBoundingClientRect();
      shown = true;
      width = Math.max(width, box.width);
      height = Math.max(height, box.height);
    }
    if (!shown) return 'full';
    const scale = Math.min(2, globalThis.devicePixelRatio || 1);
    width *= scale;
    height *= scale;
    return width <= 720 && height <= 420 ? 'low' : width <= 1340 && height <= 760 ? 'high' : 'full';
  }

  /** The size asked of the node: what this computer keeps up with, and no larger than what is shown. */
  const askedSize = () => SIZES[Math.min(SIZES.indexOf(view.size), SIZES.indexOf(shownSize()))];

  function checkSize() {
    if (!playback || !socketOpen(socket)) return;
    sendSize();
    const now = performance.now();
    const recent = playback.overloads.filter(at => now - at < 10_000);
    const index = SIZES.indexOf(view.size);
    let next = index;
    if (recent.length >= 2 && index > 0) {
      next = index - 1;
      if (now - view.climbedAt < 60_000) view.calmMs = Math.min(view.calmMs * 2, 240_000);
    } else if (index < SIZES.length - 1 && now - view.changedAt >= view.calmMs &&
        !playback.overloads.some(at => now - at < view.calmMs)) {
      next = index + 1;
      view.climbedAt = now;
    }
    if (next === index) return;
    view.size = SIZES[next];
    view.changedAt = now;
    playback.overloads = [];
    sendSize();
  }

  function sendSize() {
    const asked = askedSize();
    if (asked === view.sent || !socketOpen(socket)) return;
    view.sent = asked;
    socket.send(JSON.stringify({ type: 'size', max: asked }));
  }


  const tool = (name, args) => {
    const next = membership.then(() => api.tool(name, args));
    membership = next.catch(() => {});
    return next;
  };

  let everLive = false;
  function updateStatus(next = {}) {
    peerStatus = { ...peerStatus, ...next };
    state.status = peerStatus.state ?? state.status;
    // Until the first sound path is up the room is connecting, not reconnecting (every join showed "Reconnecting").
    if (state.status === 'live') everLive = true;
    else if (state.status === 'reconnecting' && !everLive) state.status = 'connecting';
    events.emit('status', { state: state.status, latencyMs: Math.round((playback?.delay ?? 0) + (playback?.transit ?? 0)),
      peers: peerStatus.peers ?? 0, relayed: peerStatus.relayed ?? false });
  }

  function stopCapture(kind) {
    captureRevision[kind]++;
    const track = tracks[kind];
    delete tracks[kind];
    track?.encoder.close();
    for (const mediaTrack of track?.stream.getTracks() ?? []) mediaTrack.stop();
    state[kind] = false;
    if (kind === 'mic' && playback) playback.localLevel = null;
    if (kind !== 'mic' && playback) {
      const key = playback.slots[playback.localSlot];
      const canvas = playback.canvases.get(kind === 'share' ? shareId(key) : key);
      canvas?.getContext('2d')?.clearRect(0, 0, canvas.width, canvas.height);
    }
    if (kind === 'share') { state.shareParts = null; state.shareSound = null; }
    if (kind !== 'mic') syncPip();
    if (kind === 'share' && track) events.emit('share', false);
  }

  const pipActive = () => state.pip.on && !!tracks.camera && state.shareParts?.picture === true;

  /** The camera goes into the shared screen's corner: its own stream pauses (no second copy of the same face). */
  function syncPip() {
    const active = pipActive();
    tracks.camera?.encoder.pause?.(active);
    if (active === state.pipActive) return;
    state.pipActive = active;
    events.emit('share', state.share);
  }

  /** Host: turn the shared picture or sound off and on without stopping the share. */
  function setShareParts(next = {}) {
    if (!state.shareParts) return;
    for (const part of ['picture', 'sound']) {
      if (typeof next[part] !== 'boolean' || state.shareParts[part] === null) continue;
      state.shareParts = { ...state.shareParts, [part]: next[part] };
      tracks.share?.encoder.parts?.[part === 'picture' ? 'video' : 'sound']?.pause(!next[part]);
    }
    syncPip();
    events.emit('share', state.share);
  }

  /**
   * Host: during a screen share, send the sound of a sound input (a game's sound through a loopback device, a mixer)
   * in place of the shared screen's own sound. Windows on a Mac share no sound, so this is how a game gets heard.
   */
  async function setShareSound(id) {
    const track = tracks.share;
    if (!track || state.share !== 'screen' || (id || null) === state.shareSound) return;
    const revision = captureRevision.share;
    const input = id ? await shareStream({ device: id }) : null;
    if (revision !== captureRevision.share || tracks.share !== track) {
      for (const media of input?.getTracks() ?? []) media.stop();
      return;
    }
    const { parts } = track.encoder;
    let sound = null;
    try {
      if (input) sound = await track.makeSound(input);
    } catch (error) {
      for (const media of input.getTracks()) media.stop();
      throw error;
    }
    if (revision !== captureRevision.share || tracks.share !== track) {
      sound?.close();
      for (const media of input?.getTracks() ?? []) media.stop();
      return;
    }
    parts.sound?.close();
    for (const media of track.stream.getAudioTracks()) { media.stop(); track.stream.removeTrack(media); }
    for (const media of input?.getAudioTracks() ?? []) track.stream.addTrack(media);
    if (sound) parts.sound = sound;
    else delete parts.sound;
    state.shareSound = id || null;
    state.shareParts = { ...state.shareParts, sound: sound ? true : null };
    events.emit('share', state.share);
  }

  /** Speaker: how loud the mic and the shared sound go out to everyone ({ mic?, sound? }, 0..2). Kept across restarts. */
  function setVolume(next = {}) {
    const volume = { ...state.volume };
    for (const part of ['mic', 'sound']) {
      const v = Number(next[part]);
      if (Number.isFinite(v)) volume[part] = Math.min(2, Math.max(0, v));
    }
    state.volume = volume;
    tracks.mic?.encoder.volume?.(volume.mic);
    tracks.share?.encoder.parts?.sound?.volume?.(volume.sound);
    events.emit('share', state.share);
  }

  /** Anyone: how loud others' voices and shared sound (a stream's game or video) are for me only ({ voices?, sound? }, 0..2). */
  function setListenVolume(next = {}) {
    const listen = { ...state.listen };
    for (const part of ['voices', 'sound']) {
      const v = Number(next[part]);
      if (Number.isFinite(v)) listen[part] = Math.min(2, Math.max(0, v));
    }
    state.listen = listen;
    playback?.setVolume(listen);
    activeReplay?.setVolume?.(listen);
    events.emit('share', state.share);
  }

  /** Host: where the camera sits in the shared screen. on: false sends it as its own video instead. */
  function setPip(next = {}) {
    const pip = { ...state.pip };
    if (typeof next.on === 'boolean') pip.on = next.on;
    if (['tl', 'tr', 'bl', 'br'].includes(next.corner)) pip.corner = next.corner;
    if (Object.hasOwn(PIP_SIZES, next.size)) pip.size = next.size;
    state.pip = pip;
    syncPip();
    events.emit('share', state.share);
  }

  function leave() {
    const id = state.relayId;
    generation++;
    clearTimeout(retry);
    clearInterval(statusTimer);
    stopCapture('mic');
    stopCapture('camera');
    stopCapture('share');
    socket?.close();
    socket = null;
    playback?.close();
    playback = null;
    state.relayId = null;
    joined = undefined;
    peerStatus = {};
    updateStatus({ state: 'ended' });
    if (id) return tool('relay_leave', { id }).catch(error => report(events, error));
  }

  function updateRole(me) {
    if (!me || !joined || !playback) return;
    joined.me = { ...joined.me, ...me };
    playback.target(joined.me.role);
    if (!SPEAKER_ROLES.has(joined.me.role) || joined.me.muted) stopCapture('mic');
    if (!SPEAKER_ROLES.has(joined.me.role)) stopCapture('camera');
    if (joined.me.role !== 'host') stopCapture('share');
  }

  async function refreshRole(id, serial) {
    const { relay } = await api.tool('relay_show', { id });
    if (serial === generation) updateRole(relay.me);
  }

  async function connect(id, attempt, serial) {
    if (serial !== generation) return;
    const result = await tool('relay_join', { id });
    if (serial !== generation) return;
    joined = result.relay;
    playback.target(joined.me?.role);
    const [audio, video, avc] = await Promise.all([
      supports(globalThis.AudioDecoder, AUDIO_DECODE), supports(globalThis.VideoDecoder, { codec: 'vp8' }),
      supports(globalThis.VideoDecoder, { codec: AVC_CODEC }),
    ]);
    if (serial !== generation) return;
    if (!audio && !attempt) report(events, problem('unsupported', 'This browser cannot decode Opus Relay audio'));
    const ws = new WebSocket(socketUrl(result.media.ws, { token: result.media.token }));
    socket = ws;
    ws.binaryType = 'arraybuffer';
    let opened = false;
    let ended = false;
    let expire;
    await new Promise((resolve, reject) => {
      expire = setTimeout(() => {
        ws.close();
        reject(problem('media_socket', 'Timed out opening the Relay'));
      }, 5000);
      ws.onopen = () => {
        clearTimeout(expire);
        if (serial !== generation) { ws.close(); return resolve(); }
        opened = true;
        // share: this page plays shared screens and sound, and 1080p (the node then asks for the newer layers).
        view.sent = askedSize();
        ws.send(JSON.stringify({ type: 'hello', relay: id, caps: { audio, video, share: true, max: view.sent, codecs: [
          ...(audio ? ['opus'] : []), ...(video ? ['vp8'] : []), ...(avc ? ['h264'] : []),
        ] } }));
        tracks.camera?.encoder.requestKey();
        tracks.share?.encoder.requestKey();
        resolve();
      };
      ws.onmessage = ({ data }) => {
        if (serial !== generation || socket !== ws) return;
        if (typeof data !== 'string') return playback.receive(data);
        const event = parseText(data);
        if (!event) return;
        if (event.type === 'level') {
          if (event.status) updateStatus(event.status);
          if (event.keyreq) { tracks.camera?.encoder.requestKey(); tracks.share?.encoder.requestKey(); }
          return;
        }
        if (event.relay !== id) return;
        if (event.media?.streams) {
          playback.setSlots(event.media.streams, event.media.localStream);
          if (event.type === 'state' && Object.keys(event).length === 3) return;
        }
        const me = event.me ?? (typeof event.state === 'object' ? event.state?.me : undefined);
        if (me) updateRole(me);
        else if (event.type === 'roles') refreshRole(id, serial).catch(() => {});
        if (event.type === 'ended') {
          ended = true;
          leave();
        }
        events.emit('event', event);
      };
      ws.onerror = () => {};
      ws.onclose = () => {
        clearTimeout(expire);
        if (!opened) return reject(problem('media_socket', 'Could not open the Relay'));
        if (serial !== generation || ended || socket !== ws) return;
        playback.reset();
        playback.localSlot = -1;
        reconnect(id, 1, serial);
      };
    });
  }

  function reconnect(id, attempt, serial) {
    if (generation !== serial) return;
    updateStatus({ state: 'reconnecting', peers: 0 });
    retry = setTimeout(async () => {
      try { await connect(id, attempt, serial); }
      catch (error) {
        if (generation !== serial) return;
        if (['forbidden', 'not_found', 'conflict'].includes(error.code)) {
          report(events, error);
          leave();
        } else reconnect(id, attempt + 1, serial);
      }
    }, Math.min(5000, 200 * 2 ** (attempt - 1)));
  }

  async function join(id) {
    activeReplay?.pause();
    if (state.relayId) leave();
    const serial = ++generation;
    state.relayId = id;
    everLive = false;
    playback = new Playback(events);
    playback.setVolume(state.listen);
    for (const [key, canvas] of previewCanvases) playback.attachVideo(key, canvas);
    playback.start(); // Call resume in the Join gesture, before doing anything asynchronous.
    updateStatus({ state: 'connecting', peers: 0 });
    statusTimer = setInterval(() => { updateStatus(); checkSize(); }, 500);
    api.tool('relay_settings').then(settings => { if (serial === generation) prefs = settings; }).catch(() => {});
    try { await connect(id, 0, serial); }
    catch (error) {
      if (serial === generation) { report(events, error); leave(); }
      throw error;
    }
  }

  /** The stream to share: the screen, a window or a tab (with its sound), only a tab's sound, or a sound input. */
  async function shareStream(source) {
    const support = navigator.mediaDevices;
    if (source?.device) {
      if (!support?.getUserMedia) throw mediaError(undefined, 'sound');
      try {
        return await support.getUserMedia({ audio: { deviceId: { exact: source.device }, channelCount: { ideal: 2 },
          echoCancellation: false, noiseSuppression: false, autoGainControl: false } });
      } catch (error) { throw mediaError(error, 'sound'); }
    }
    if (!support?.getDisplayMedia) throw problem('unsupported', 'This browser cannot share a screen');
    const sound = { echoCancellation: false, noiseSuppression: false, autoGainControl: false, suppressLocalAudioPlayback: false };
    let stream;
    try {
      stream = await support.getDisplayMedia({
        video: source === 'sound' ? true : { width: { max: 1920 }, height: { max: 1080 }, frameRate: { max: 30 } },
        audio: sound, systemAudio: 'include', selfBrowserSurface: 'exclude', surfaceSwitching: 'include',
        ...(source === 'sound' && { preferCurrentTab: false }),
      });
    } catch (error) {
      if (error?.name === 'NotAllowedError' && globalThis.isSecureContext &&
          (document.permissionsPolicy ?? document.featurePolicy)?.allowsFeature('display-capture') !== false) {
        throw problem('cancelled', 'Sharing was cancelled');
      }
      throw mediaError(error, 'share');
    }
    if (source === 'sound') {
      for (const track of stream.getVideoTracks()) { track.stop(); stream.removeTrack(track); }
      if (!stream.getAudioTracks().length) throw problem('nosound', 'The shared tab or screen has no sound');
    }
    return stream;
  }

  async function capture(kind, on, source) {
    if (!on) return stopCapture(kind);
    if (state[kind] && kind !== 'share') return;
    const serial = generation;
    if (joined && !SPEAKER_ROLES.has(joined.me?.role)) {
      await refreshRole(state.relayId, serial).catch(() => {});
    }
    if (serial !== generation) return;
    if (kind === 'share' ? joined?.me?.role !== 'host' || source === 'screen' && joined?.kind !== 'video'
      : !SPEAKER_ROLES.has(joined?.me?.role) || kind === 'camera' && joined?.kind !== 'video') {
      throw problem('forbidden', kind === 'share' ? 'Only the host can share' : 'Speaker role is required');
    }
    let revision;
    const currentPlayback = playback;
    let stream;
    if (kind === 'share') {
      // The current share keeps going while the picker is open; a new one replaces it.
      const before = captureRevision.share;
      stream = await shareStream(source);
      if (before !== captureRevision.share || serial !== generation || currentPlayback !== playback) {
        for (const track of stream.getTracks()) track.stop();
        return;
      }
      if (state.share) stopCapture('share');
      revision = ++captureRevision.share;
    } else {
      revision = ++captureRevision[kind];
      const support = navigator.mediaDevices;
      if (!support?.getUserMedia) throw mediaError(undefined, kind);
      const chosen = device[kind] ?? prefs[kind];
      const deviceId = chosen ? { exact: chosen } : undefined;
      const options = kind === 'mic' ? { audio: { deviceId, channelCount: 1,
        echoCancellation: prefs.echoCancellation ?? true, noiseSuppression: prefs.noiseSuppression ?? true,
        autoGainControl: prefs.autoGainControl ?? true } } : { video: { deviceId, width: { ideal: 1920, max: 1920 },
        height: { ideal: 1080, max: 1080 }, frameRate: { ideal: 30, max: 30 }, resizeMode: 'crop-and-scale' } };
      try { stream = await support.getUserMedia(options); }
      catch (error) {
        // A camera that cannot be scaled to its best size: take its nearest mode and let the encoder scale.
        if (kind !== 'camera' || error?.name !== 'OverconstrainedError') throw mediaError(error, kind);
        try { stream = await support.getUserMedia({ video: { deviceId, width: { ideal: 1920 }, height: { ideal: 1080 },
          frameRate: { ideal: 30 } } }); }
        catch (retryError) { throw mediaError(retryError, kind); }
      }
    }
    let encoder;
    try {
      const send = (layer, chunk, timestamp, avc = false) => {
        if (currentPlayback !== playback || revision !== captureRevision[kind] || currentPlayback.localSlot < 0 ||
            !socketOpen(socket) || chunk.byteLength + HEADER > frameLimit(layer)) return;
        if (socket.bufferedAmount + chunk.byteLength + HEADER > MAX_SOCKET_BUFFER) {
          if (layer !== AUDIO && layer !== SHARE_AUDIO) tracks[kind]?.encoder.requestKey();
          return;
        }
        socket.send(writeChunk(currentPlayback.localSlot, layer, sequence++, chunk, timestamp, avc));
      };
      const fail = error => {
        if (revision !== captureRevision[kind]) return;
        stopCapture(kind);
        report(events, error, kind === 'mic' ? 'audio_encode' : kind === 'share' ? 'share_encode' : 'video_encode');
      };
      if (revision !== captureRevision[kind]) return;
      const preview = id => image => {
        drawVideo(currentPlayback.canvases.get(id()), image, image.videoWidth || image.width, image.videoHeight || image.height);
      };
      const ownKey = () => currentPlayback.slots[currentPlayback.localSlot];
      if (kind === 'mic') encoder = await microphone(currentPlayback, stream, send, fail, state.volume.mic);
      else if (kind === 'camera') encoder = await videoCapture(stream, send, fail, preview(ownKey), VIDEO_ENCODE);
      else {
        const parts = {};
        const compose = pipComposer(() => (pipActive() ? tracks.camera?.stream : null), () => state.pip);
        encoder = {
          parts,
          close() { parts.sound?.close(); parts.video?.close(); compose.close(); },
          requestKey() { parts.sound?.requestKey(); parts.video?.requestKey(); },
        };
        try {
          if (stream.getAudioTracks().length) parts.sound = await sharedSound(currentPlayback, new MediaStream(stream.getAudioTracks()), send, fail, state.volume.sound);
          if (stream.getVideoTracks().length) {
            parts.video = await videoCapture(new MediaStream(stream.getVideoTracks()), send, fail,
              preview(() => shareId(ownKey())), SHARE_ENCODE, 2, compose);
          }
        } catch (error) { encoder.close(); encoder = null; throw error; }
      }
      if (revision !== captureRevision[kind]) return;
      tracks[kind] = { stream, encoder };
      if (kind === 'share') tracks.share.makeSound = input => sharedSound(currentPlayback, input, send, fail, state.volume.sound);
      // A share ends with its video (Chrome's "Stop sharing"); sound-only shares end with their sound.
      const ending = kind === 'share' && stream.getVideoTracks().length ? stream.getVideoTracks() : stream.getTracks();
      for (const track of ending) track.addEventListener('ended', () => {
        if (revision === captureRevision[kind]) stopCapture(kind);
      });
      state[kind] = kind === 'share' ? (stream.getVideoTracks().length ? 'screen' : 'sound') : true;
      if (kind === 'share') {
        state.shareParts = { picture: stream.getVideoTracks().length ? true : null, sound: stream.getAudioTracks().length ? true : null };
      }
      syncPip();
      if (kind !== 'mic') events.emit('share', state.share);
    } finally {
      if (!state[kind] || tracks[kind]?.stream !== stream) {
        encoder?.close();
        for (const track of stream.getTracks()) track.stop();
      }
    }
  }


  async function devices() {
    const list = await globalThis.navigator?.mediaDevices?.enumerateDevices() ?? [];
    const select = kind => list.filter(entry => entry.kind === kind).map(entry => ({ id: entry.deviceId, label: entry.label }));
    return { mics: select('audioinput'), cameras: select('videoinput') };
  }

  function useDevice(next) {
    for (const kind of ['mic', 'camera']) {
      if (!Object.hasOwn(next, kind) || device[kind] === next[kind]) continue;
      device[kind] = next[kind];
      if (!state[kind]) continue;
      stopCapture(kind);
      capture(kind, true).catch(error => report(events, error));
    }
  }

  function attachVideo(key, canvas) {
    if (canvas) previewCanvases.set(key, canvas);
    else previewCanvases.delete(key);
    playback?.attachVideo(key, canvas);
  }

  function replay(id) {
    activeReplay?.pause();
    const player = createPlayer(api, id, () => { if (state.relayId) leave(); }, () => state.listen);
    activeReplay = player;
    return player;
  }

  // Counters for diagnostics and tests: audio buffer events and decoded video frames per speaker.
  const stats = () => ({ audio: { ...playback?.audioStats }, videoFrames: { ...playback?.videoFrames }, audioFrames: { ...playback?.audioFrames },
    audioStreams: [...(playback?.audio.keys() ?? [])], size: view.size, asked: view.sent, loudness: { ...playback?.loudness }, videoHold: { ...playback?.videoHold }, heard: { ...playback?.heard }, delayMs: Math.round(playback?.delay ?? 0) });

  return { join, leave, setMic: on => capture('mic', on), setCamera: on => capture('camera', on),
    /** Host only. source: 'screen' (screen, window or tab, with its sound), 'sound' (only a tab's or the screen's
     * sound) or { device } (a sound input such as a loopback device). setShare(false) stops sharing. */
    setShare: (on, source = 'screen') => capture('share', on, source),
    setShareParts, setPip,
    /** Host, during a screen share: setShareSound(inputId) sends that sound input's sound with the picture. */
    setShareSound,
    /** Speaker: setVolume({ mic, sound }) sets how loud the mic and the shared sound go out to everyone, 0..2. */
    setVolume,
    /** Anyone: setListenVolume({ voices, sound }) sets how loud others are for me only, 0..2. */
    setListenVolume,
    devices, useDevice, attachVideo,
    /** Draw a person's shared screen; detach with attachShare(key, null). */
    attachShare: (key, canvas) => attachVideo(shareId(key), canvas),
    on: events.on, state, replay, stats };
}

function createPlayer(api, id, leaveLive, listen = () => null) {
  const events = emitter();
  const canvases = new Map();
  let durationMs = 0;
  let position = 0;
  let playing = false;
  let ended = false;
  let playback;
  let socket;
  let finish;
  let buffering;
  const setBuffering = active => {
    if (buffering !== active) events.emit('buffering', active);
    buffering = active;
  };
  api.tool('relay_show', { id }).then(({ relay }) => {
    durationMs = relay.recording?.durationMs ?? 0;
  }).catch(error => report(events, error, 'recording'));

  function pause() {
    playing = false;
    clearTimeout(finish);
    const old = socket;
    socket = null;
    old?.close();
    playback?.close();
    playback = null;
    setBuffering(false);
  }

  function play() {
    if (playing) return;
    if (ended) position = 0;
    ended = false;
    leaveLive();
    playing = true;
    playback = new Playback(events);
    if (listen()) playback.setVolume(listen());
    playback.start();
    for (const [key, canvas] of canvases) playback.attachVideo(key, canvas);
    setBuffering(true);
    const ws = new WebSocket(socketUrl('relay/ws', { replay: id, from: Math.round(position) }));
    socket = ws;
    ws.binaryType = 'arraybuffer';
    ws.onmessage = ({ data }) => {
      if (socket !== ws) return;
      if (typeof data !== 'string') {
        playback.receive(data, true);
        setBuffering(false);
        return;
      }
      const event = parseText(data);
      if (event?.media?.streams) playback.setSlots(event.media.streams);
      if (event?.error) { report(events, event.error, 'recording'); pause(); }
      if (Number.isFinite(event?.timeMs)) {
        position = event.timeMs;
        events.emit('time', position);
      }
      if (event?.type === 'ended') {
        ended = true;
        finish = setTimeout(() => {
          pause();
          position = durationMs || position;
          events.emit('time', position);
          events.emit('ended');
        }, Math.max(300, playback.delay) + 60);
      }
    };
    ws.onclose = () => {
      if (socket !== ws || ended) return;
      report(events, problem('recording', 'Recording playback disconnected'));
      setBuffering(false);
      pause();
    };
  }

  function seek(ms) {
    const wasPlaying = playing;
    pause();
    ended = false;
    position = Math.max(0, Math.min(durationMs || Infinity, Number(ms) || 0));
    events.emit('time', position);
    if (wasPlaying) play();
  }

  return { play, pause, seek, setVolume: volume => playback?.setVolume(volume), on: events.on, get durationMs() { return durationMs; },
    /** People whose video drew a frame in the last 2.5 s (a recording has no camera presence). */
    videoActive() {
      const now = performance.now();
      return Object.entries(playback?.videoAt ?? {}).filter(([key, at]) => !key.endsWith('#share') && now - at < 2500).map(([key]) => key);
    },
    attachVideo(key, canvas) {
      if (canvas) canvases.set(key, canvas);
      else canvases.delete(key);
      playback?.attachVideo(key, canvas);
    },
    attachShare(key, canvas) { this.attachVideo(shareId(key), canvas); },
    /** The person whose shared screen drew a frame in the last 2.5 s, or null. */
    shareActive() {
      const now = performance.now();
      const id = Object.entries(playback?.videoAt ?? {}).find(([id, at]) => id.endsWith('#share') && now - at < 2500)?.[0];
      return id ? id.slice(0, -'#share'.length) : null;
    },
  };
}
