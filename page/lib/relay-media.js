const HEADER = 12;
const MAX_FRAME = 192 * 1024 - 36;
const MAX_SOCKET_BUFFER = 256 * 1024;
const AUDIO = 0;
const LOW = 1;
const HIGH = 2;
const KEY = 1;
const AUDIO_DECODE = { codec: 'opus', sampleRate: 48_000, numberOfChannels: 1 };
// No DTX: Chrome's Opus encoder and decoder label packets by counting 20 ms frames, so every packet that is
// skipped (silence, loss) would shift the timestamps of everything after it. Each packet carries its own capture time.
const AUDIO_ENCODE = { ...AUDIO_DECODE, bitrate: 32_000, opus: { format: 'opus', frameDuration: 20_000, usedtx: false } };
const PACKET_MS = 20;
const VIDEO_ENCODE = [
  { layer: LOW, width: 640, height: 360, bitrate: 400_000 },
  { layer: HIGH, width: 1280, height: 720, bitrate: 1_200_000 },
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
  const feature = kind === 'mic' ? 'microphone' : 'camera';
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
  if (header.getUint8(0) !== 1 || stream >= 16 || layer > HIGH) return null;
  return { stream, layer, keyframe: Boolean(header.getUint8(3) & KEY), tsMs: header.getUint32(8, true),
    payload: new Uint8Array(data, HEADER) };
}

function writeChunk(stream, layer, seq, chunk, timestamp = chunk.timestamp) {
  const data = new ArrayBuffer(HEADER + chunk.byteLength);
  const header = new DataView(data);
  header.setUint8(0, 1);
  header.setUint8(1, stream);
  header.setUint8(2, layer);
  header.setUint8(3, chunk.type === 'key' ? KEY : 0);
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
  videoAt = {};

  constructor(events) { this.events = events; }

  start() {
    if (this.starting) return this.starting;
    const Context = globalThis.AudioContext ?? globalThis.webkitAudioContext;
    if (!Context) return Promise.resolve();
    try {
      this.ctx = new Context({ sampleRate: 48_000, latencyHint: 'interactive' });
      this.ctx.resume().catch(error => report(this.events, error, 'autoplay'));
      this.starting = this.ctx.audioWorklet.addModule(WORKLET).then(() => {
        if (this.closed) return;
        this.mix = new AudioWorkletNode(this.ctx, 'rocket-relay-mix', { numberOfInputs: 0, outputChannelCount: [1] });
        this.mix.connect(this.ctx.destination);
        this.mix.port.onmessage = ({ data }) => {
          this.delay = data.delay;
          this.readAudio = data.received;
          this.audioStats = data.stats;
          const localKey = this.slots[this.localSlot];
          if (localKey && this.localLevel && performance.now() - this.localLevel.at < 160) {
            data.levels[localKey] = this.localLevel.value;
          }
          this.events.emit('levels', data.levels);
        };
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
    closeCodec(this.audio.get(key));
    closeCodec(this.video.get(key)?.decoder);
    this.audio.delete(key);
    this.video.delete(key);
    this.mix?.port.postMessage({ remove: key });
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
    else if (this.canvases.has(key)) this.receiveVideo(key, frame);
  }

  receiveAudio(key, frame) {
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
            this.mix.port.postMessage({ key, samples, tsMs }, [samples.buffer]);
          } finally { audio.close(); }
        },
      });
      decoder.sent = sent;
      try { decoder.configure(AUDIO_DECODE); }
      catch (error) {
        closeCodec(decoder);
        report(this.events, error, 'audio_decode');
        return;
      }
      this.audio.set(key, decoder);
    }
    if (decoder.decodeQueueSize < 48) {
      decoder.sent.push(frame.tsMs);
      decoder.decode(new EncodedAudioChunk({ type: 'key', timestamp: frame.timestamp, data: frame.payload }));
    }
  }

  receiveVideo(key, frame) {
    if (!globalThis.VideoDecoder) return;
    let track = this.video.get(key);
    if (track?.layer === HIGH && frame.layer === LOW && performance.now() - track.last < 350) return;
    if (!track || track.layer !== frame.layer || track.waiting || track.decoder.state === 'closed') {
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
      try { decoder.configure({ codec: 'vp8', optimizeForLatency: true }); }
      catch (error) {
        closeCodec(decoder);
        report(this.events, error, 'video_decode');
        return;
      }
      track = { layer: frame.layer, decoder };
      this.video.set(key, track);
    }
    if (track.decoder.decodeQueueSize >= 10) {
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
    this.reset();
    this.mix?.disconnect();
    this.mix?.port.close();
    this.ctx?.close().catch(() => {});
  }
}

function closeCodec(codec) { if (codec && codec.state !== 'closed') codec.close(); }

async function microphone(playback, stream, send, fail) {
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
  return { close() { capture.port.close(); source.disconnect(); capture.disconnect(); closeCodec(encoder); } };
}

async function camera(stream, send, fail, preview) {
  if (!globalThis.VideoEncoder || !globalThis.VideoFrame) throw problem('unsupported', 'This browser cannot encode VP8 video');
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.srcObject = stream;
  const encoders = [];
  let active = true;
  let callback;
  let interval;
  let lastKey = -Infinity;
  let forceKey = true;
  const close = () => {
    active = false;
    if (callback !== undefined) video.cancelVideoFrameCallback?.(callback);
    clearInterval(interval);
    video.pause();
    video.srcObject = null;
    for (const encoder of encoders) closeCodec(encoder);
  };
  try {
    for (const { layer, ...dimensions } of VIDEO_ENCODE) {
      const config = { ...dimensions, codec: 'vp8', framerate: 30, latencyMode: 'realtime' };
      if (!await supports(globalThis.VideoEncoder, config)) throw problem('unsupported', 'This browser cannot encode VP8 video');
      const encoder = new VideoEncoder({ error: fail, output: chunk => send(layer, chunk) });
      encoders.push(encoder);
      encoder.configure(config);
    }
    await video.play();
  } catch (error) { close(); throw error; }
  function encode() {
    if (!active || video.readyState < 2 || encoders.some(encoder => encoder.state !== 'configured')) return;
    if (encoders.some(encoder => encoder.encodeQueueSize >= 4)) return;
    preview(video);
    const now = clock();
    const keyFrame = forceKey || now - lastKey >= 2000;
    if (keyFrame) { lastKey = now; forceKey = false; }
    const frame = new VideoFrame(video, { timestamp: Math.round(now * 1000) });
    try { for (const encoder of encoders) encoder.encode(frame, { keyFrame }); }
    finally { frame.close(); }
  }
  if (video.requestVideoFrameCallback) {
    const next = () => {
      encode();
      if (active) callback = video.requestVideoFrameCallback(next);
    };
    callback = video.requestVideoFrameCallback(next);
  } else interval = setInterval(encode, 1000 / 30);
  return { close, requestKey() { forceKey = true; } };
}

function parseText(data) {
  if (typeof data !== 'string') return null;
  try { return JSON.parse(data); } catch { return null; }
}

export function createRelayEngine({ api }) {
  const events = emitter();
  const state = { relayId: null, mic: false, camera: false, status: 'ended' };
  const tracks = {};
  const device = {};
  const captureRevision = { mic: 0, camera: 0 };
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

  const tool = (name, args) => {
    const next = membership.then(() => api.tool(name, args));
    membership = next.catch(() => {});
    return next;
  };

  function updateStatus(next = {}) {
    peerStatus = { ...peerStatus, ...next };
    state.status = peerStatus.state ?? state.status;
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
    if (kind === 'camera' && playback) {
      const canvas = playback.canvases.get(playback.slots[playback.localSlot]);
      canvas?.getContext('2d')?.clearRect(0, 0, canvas.width, canvas.height);
    }
  }

  function leave() {
    const id = state.relayId;
    generation++;
    clearTimeout(retry);
    clearInterval(statusTimer);
    stopCapture('mic');
    stopCapture('camera');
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
    const [audio, video] = await Promise.all([
      supports(globalThis.AudioDecoder, AUDIO_DECODE), supports(globalThis.VideoDecoder, { codec: 'vp8' }),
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
        ws.send(JSON.stringify({ type: 'hello', relay: id, caps: { audio, video, codecs: [
          ...(audio ? ['opus'] : []), ...(video ? ['vp8'] : []),
        ] } }));
        tracks.camera?.encoder.requestKey();
        resolve();
      };
      ws.onmessage = ({ data }) => {
        if (serial !== generation || socket !== ws) return;
        if (typeof data !== 'string') return playback.receive(data);
        const event = parseText(data);
        if (!event) return;
        if (event.type === 'level') {
          if (event.status) updateStatus(event.status);
          if (event.keyreq) tracks.camera?.encoder.requestKey();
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
    playback = new Playback(events);
    for (const [key, canvas] of previewCanvases) playback.attachVideo(key, canvas);
    playback.start(); // Call resume in the Join gesture, before doing anything asynchronous.
    updateStatus({ state: 'connecting', peers: 0 });
    statusTimer = setInterval(() => updateStatus(), 500);
    api.tool('relay_settings').then(settings => { if (serial === generation) prefs = settings; }).catch(() => {});
    try { await connect(id, 0, serial); }
    catch (error) {
      if (serial === generation) { report(events, error); leave(); }
      throw error;
    }
  }

  async function capture(kind, on) {
    if (!on) return stopCapture(kind);
    if (state[kind]) return;
    const serial = generation;
    if (joined && !SPEAKER_ROLES.has(joined.me?.role)) {
      await refreshRole(state.relayId, serial).catch(() => {});
    }
    if (serial !== generation) return;
    if (!SPEAKER_ROLES.has(joined?.me?.role) || kind === 'camera' && joined?.kind !== 'video') {
      throw problem('forbidden', 'Speaker role is required');
    }
    const revision = ++captureRevision[kind];
    const currentPlayback = playback;
    const support = navigator.mediaDevices;
    if (!support?.getUserMedia) throw mediaError(undefined, kind);
    const chosen = device[kind] ?? prefs[kind];
    const deviceId = chosen ? { exact: chosen } : undefined;
    const options = kind === 'mic' ? { audio: { deviceId, channelCount: 1,
      echoCancellation: prefs.echoCancellation ?? true, noiseSuppression: prefs.noiseSuppression ?? true,
      autoGainControl: prefs.autoGainControl ?? true } } : { video: { deviceId, width: { ideal: 1280, max: 1280 },
      height: { ideal: 720, max: 720 }, frameRate: { ideal: 30, max: 30 }, resizeMode: 'crop-and-scale' } };
    let stream;
    try { stream = await support.getUserMedia(options); }
    catch (error) {
      // A camera that cannot be scaled to 720p: take its nearest mode and let the encoder scale.
      if (kind !== 'camera' || error?.name !== 'OverconstrainedError') throw mediaError(error, kind);
      try { stream = await support.getUserMedia({ video: { deviceId, width: { ideal: 1280 }, height: { ideal: 720 },
        frameRate: { ideal: 30 } } }); }
      catch (retryError) { throw mediaError(retryError, kind); }
    }
    let encoder;
    try {
      const send = (layer, chunk, timestamp) => {
        if (currentPlayback !== playback || revision !== captureRevision[kind] || currentPlayback.localSlot < 0 ||
            !socketOpen(socket) || chunk.byteLength + HEADER > MAX_FRAME) return;
        if (socket.bufferedAmount + chunk.byteLength + HEADER > MAX_SOCKET_BUFFER) {
          if (layer) tracks.camera?.encoder.requestKey();
          return;
        }
        socket.send(writeChunk(currentPlayback.localSlot, layer, sequence++, chunk, timestamp));
      };
      const fail = error => {
        if (revision !== captureRevision[kind]) return;
        stopCapture(kind);
        report(events, error, kind === 'mic' ? 'audio_encode' : 'video_encode');
      };
      if (revision !== captureRevision[kind]) return;
      const preview = video => {
        const { canvases, slots, localSlot } = currentPlayback;
        drawVideo(canvases.get(slots[localSlot]), video, video.videoWidth, video.videoHeight);
      };
      encoder = kind === 'mic' ? await microphone(currentPlayback, stream, send, fail) : await camera(stream, send, fail, preview);
      if (revision !== captureRevision[kind]) return;
      tracks[kind] = { stream, encoder };
      for (const track of stream.getTracks()) track.addEventListener('ended', () => {
        if (revision === captureRevision[kind]) stopCapture(kind);
      });
      state[kind] = true;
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
    const player = createPlayer(api, id, () => { if (state.relayId) leave(); });
    activeReplay = player;
    return player;
  }

  // Counters for diagnostics and tests: audio buffer events and decoded video frames per speaker.
  const stats = () => ({ audio: { ...playback?.audioStats }, videoFrames: { ...playback?.videoFrames },
    delayMs: Math.round(playback?.delay ?? 0) });

  return { join, leave, setMic: on => capture('mic', on), setCamera: on => capture('camera', on), devices, useDevice,
    attachVideo, on: events.on, state, replay, stats };
}

function createPlayer(api, id, leaveLive) {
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

  return { play, pause, seek, on: events.on, get durationMs() { return durationMs; },
    /** People whose video drew a frame in the last 2.5 s (a recording has no camera presence). */
    videoActive() {
      const now = performance.now();
      return Object.entries(playback?.videoAt ?? {}).filter(([, at]) => now - at < 2500).map(([key]) => key);
    },
    attachVideo(key, canvas) {
      if (canvas) canvases.set(key, canvas);
      else canvases.delete(key);
      playback?.attachVideo(key, canvas);
    },
  };
}
