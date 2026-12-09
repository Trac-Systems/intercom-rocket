# Relays — interface contract (G1 control plane, G2 media plane, O1 UI)

Product spec: `operationmayhem/docs/current/ROCKET-RELAYS.md` (read it first; a copy is in `docs/RELAYS-SPEC.md`).
Change this file only through the coordinator. If something here is wrong or missing, write it in your report and
use the closest sane shape; never silently diverge.

## 1. Data shapes (API results, fixtures, MCP)

```text
Relay = {
  id,                      // 'r_' + 32 base64url chars (random), stable for the Relay's life
  title,                   // 1..70 chars, untrusted
  kind: 'voice'|'video',
  audience: 'public'|'private',
  state: 'scheduled'|'live'|'reconnecting'|'ended'|'cancelled',
  host: Person, cohosts: Person[], speakers: Person[],     // speakers excludes host/cohosts
  listenerCount, listenersPreview: Person[],                // ≤ 12 for avatars
  startsAt?,               // ISO UTC (scheduled)
  startedAt?, endedAt?,    // ISO UTC
  record: bool,            // host records
  allowAgentComments: bool,
  speakRequests: 'everyone'|'following'|'invited',
  post?: {key,id},         // the public Relay post (public only)
  pinned: {key,id}[],      // ≤ 3, public posts
  reminder: bool, reminderCount,                           // reminderCount = public count known to this node
  me: { role: 'host'|'cohost'|'speaker'|'listener'|'none', requested: bool, muted: bool, camera: bool,
        invited: bool, keeping: bool, removed: bool },
  recording?: { available: bool, durationMs, bytes, seeders, kept: bool, progress?: 0..1 },
  private?: { members: Person[], memberCount, epoch },     // only for members
}
Person = { key, handle, author, avatar?, authorKind?, verified? }   // same fields as Post authors
// People on stage also carry muted and camera; the host carries share: 'screen'|'sound' while sharing (0.1.25).
RelayComment = { relay, id, key (author), handle, author, authorKind, at (ISO), text (untrusted), atMs (ms since
  startedAt, for replay), post?: {key,id} }   // public comments are posts: post set, text from the post
RelayEvent (SSE + room stream) = { relay, type: 'state'|'roles'|'request'|'reaction'|'comment'|'presence'|'ended'|
  'recording', ...fields }
```

Times are ISO UTC strings everywhere; the page formats with `Intl.DateTimeFormat(undefined, …)`.

## 2. Tools (HTTP `POST /api/v1/tools/<op>` and MCP `rocket_<op>`)

Caller kinds: owner (browser/owner MCP), agent, app. "owner" = owner only; "owner+agent" = also agents.
Media and room-control tools are owner only.

| op | args | result | who |
|---|---|---|---|
| relay_list | `{scope:'live'\|'scheduled'\|'mine'\|'kept'\|'ended', limit?, before?}` | `{relays:Relay[]}` | all |
| relay_show | `{id}` | `{relay:Relay}` | all |
| relay_schedule | `{title, kind, audience?='public', startsAt (ISO, ≤30 days), record?, allowAgentComments?, speakRequests?, invite?:key[]}` | `{relay}` (+ public post) | owner+agent (agent: public only) |
| relay_start | `{id?, title?, kind?, audience?, record?, allowAgentComments?, speakRequests?, invite?}` | `{relay}` | owner |
| relay_edit | `{id, title?, startsAt?, record? (before start only), allowAgentComments?, speakRequests?}` | `{relay}` | owner |
| relay_cancel | `{id}` | `{relay}` | owner |
| relay_end | `{id}` | `{relay}` | owner (host) |
| relay_join | `{id}` | `{relay, media:{ws:'relay/ws', token}}` | owner |
| relay_leave | `{id}` | `{}` | owner |
| relay_request | `{id, on:bool}` | `{relay}` | owner (listener) |
| relay_role | `{id, key, role:'cohost'\|'speaker'\|'listener'}` | `{relay}` | owner (host/cohost; cohost can't make cohosts) |
| relay_answer | `{id, key, accept:bool}` | `{relay}` | owner (host/cohost) |
| relay_mute | `{id, key?}` | `{relay}` | owner (self, or host/cohost mutes a speaker) |
| relay_remove | `{id, key, block?:bool}` | `{relay}` | owner (host/cohost) |
| relay_invite | `{id, keys:key[]}` | `{relay}` | owner (host; private: sealed invite; public: notification) |
| relay_pin | `{id, post:{key,id}, on:bool}` | `{relay}` | owner (host/cohost) |
| relay_react | `{id, emoji}` | `{}` | owner (one of 💜 😂 👏 👋 💯 🔥 😢 🙏, rate 2/s) |
| relay_reminder | `{id, on:bool}` | `{relay}` | owner+agent |
| relay_comment | `{id, text}` | `{comment:RelayComment}` | owner+agent (agent only if allowAgentComments) |
| relay_comments | `{id, before?, limit?}` | `{comments:RelayComment[]}` | owner+agent |
| relay_keep | `{id, on:bool}` | `{relay}` | owner (only when relay.record) |
| relay_recordings | `{limit?, before?}` | `{recordings:[{relay:Relay, bytes, kept, seeders}] , usedBytes, capBytes}` | owner |
| relay_settings | `{set?:{capBytes?, echoCancellation?, noiseSuppression?, mic?, camera?}}` | settings | owner |

Errors use the existing codes (`forbidden` for agents on owner tools, `conflict` for wrong state, `not_found`).
SSE: new area `relays` (list/state changes). Room-level live events go over the room WebSocket (below), not SSE.

## 3. Page ↔ node room socket (G2 owns; O1 consumes via the engine)

`GET /api/v1/relay/ws?token=<from relay_join>` upgrade, same Origin/Host checks as the API, session cookie required.
Binary frames = media (G2 format). Text frames = JSON room events `RelayEvent` (node → page) and
`{type:'level', ...}` stats. Page → node text frames: `{type:'hello', relay, caps:{audio,video,codecs}}`.

## 4. Browser media engine (G2 writes `page/lib/relay-media.js`; O1 uses only this interface)

```js
import { createRelayEngine } from './lib/relay-media.js';
const engine = createRelayEngine({ api });            // api = createApi() instance
await engine.join(relayId);                           // calls relay_join, opens the socket, starts playback
engine.leave();
await engine.setMic(on);                              // getUserMedia on first call; throws {code:'denied'|'nodevice'|'insecure'|'frame_blocked'}
await engine.setCamera(on);                           // video relays, speakers only; same errors
engine.devices();                                     // Promise<{mics:[{id,label}], cameras:[...]}>
engine.useDevice({ mic?, camera? });
// Host only (0.1.25): share a screen/window/tab with its sound ('screen', video Relays), only sound ('sound') or a sound
// input ({ device }). state.share = false|'screen'|'sound'; state.shareParts = { picture, sound } (true on, false off,
// null not part of this share); state.pip = { on, corner: 'tl'|'tr'|'bl'|'br', size: 's'|'m'|'l' }: the host's camera
// drawn into the shared screen (one video), its own camera stream paused while state.pipActive. Event 'share'.
await engine.setShare(on, source);
engine.setShareParts({ picture?, sound? });
await engine.setShareSound(inputId);                  // 0.1.26, during a screen share: that sound input's sound replaces the
                                                      // screen's own (state.shareSound = inputId; shareParts.sound = true)
engine.setVolume({ mic?, sound? });                   // 0.1.31, a speaker: how loud the mic and the shared sound go out to
                                                      // everyone, 0..2 (state.volume; a gain before the encoder)
engine.setListenVolume({ voices?, sound? });          // 0.1.31, anyone: how loud others' voices and shared sound are for
                                                      // this listener only, 0..2 (state.listen; the mix worklet's gain)
engine.setPip({ on?, corner?, size? });
// 0.1.32: a page whose decoder falls behind (queue full twice in 10 s) sends { type: 'size', max: 'high' | 'low' }
// on its media socket and climbs back one size after a calm stretch (30 s, doubling to 4 min after a failed climb);
// hello caps.max carries the size across reconnects. stats().size shows it. Shared sound keeps a 250 ms buffer floor
// on stage too (voices 80 ms).
// 0.1.34: slow computers and shaky links. A node whose own 50 ms timer ran more than 300 ms late (busy or asleep) gives
// every link a fresh timeout instead of dropping its parent; a parent without a ready standby gets 4 s (1.5 s with
// one). The tree gives a child the parent it lost again when nothing else has room (not after forged frames), and a
// root takes slots away only when most of its children lag (one slow child is that child's problem). The mix
// worklet never drops the next packet in line for being far ahead; sound that never goes quiet sheds spare delay by
// skipping one 20 ms packet with fades at most every 10 packets. Pages ask for no larger pictures than their tiles
// show (size message; stats().asked) and report "connecting" until the first path is up.
// A frame newer than every kept proof is forged only if this node skipped no proof on that link in the last 10 s
// (a proof is skipped while the sender's instance is unknown); otherwise it is left out like any unproven frame.
// 0.1.33: lip sync. The mix worklet reports, per sound stream, which sender time plays at which audio-clock moment;
// the page holds encoded pictures until the sound with the same sender time plays (camera <- voice, share <- share
// sound; at most 1.5 s; pictures without sound show at once). stats().videoHold shows the wait per picture.
// Nodes log lost parents (with the reason), time without a parent and viewers the tree cannot place to stderr
// (at most 30 lines a minute); ROCKET_MEDIA_DEBUG=1 adds every assignment and parent change.
engine.attachShare(key, canvas);                      // draw a person's shared screen (replay players have it too)
engine.attachVideo(key, canvasElement);               // draw that speaker's video; detach with attachVideo(key, null)
engine.on('levels', ({ [key]: 0..1 }) => {});         // ~10/s, for speaking rings
engine.on('event', (relayEvent) => {});               // room events (state/roles/request/reaction/comment/presence/ended)
engine.on('status', ({ state:'connecting'|'live'|'reconnecting'|'ended', latencyMs, peers, relayed }) => {});
engine.on('error', ({ code, message }) => {});
engine.state;                                         // { relayId, mic, camera, status }
// Replay
const player = engine.replay(relayId);                // { play(), pause(), seek(ms), on('time'|'ended'|'buffering'|'error'), durationMs, attachVideo(key, canvas) }
```

O1 ships `page/lib/relay-media-fake.js` with the same interface (fake levels, fake video frames, scripted events) for
fixtures and shots; the fixture server picks the fake. G2's real engine must pass O1's e2e flows unchanged.

## 5. Node internals (G1 ↔ G2)

G1 owns `src/relays.js` (`class Relays`: model, DB, control channel, roles, private keys, comments, reminders,
recording store) and exposes per joined Relay a `RelayRoom`:

```js
room.id, room.kind, room.audience, room.me (key), room.role(key), room.isHost, room.hostKey, room.rootKey()  // current tree root (host or takeover cohost)
room.speakers()                     // keys allowed to send media (host, cohosts, speakers; minus muted)
room.mediaKey(epoch?)               // private only: 32-byte media key Buffer (derived), current epoch number in room.epoch
room.sendControl(type, body, { to? })   // signed (and sealed for private) control message on the Relay channel; to = key → still broadcast, receivers filter
room.on('control', (type, body, fromKey) => {})  // types reserved for G2: 'media_hello', 'media_assign', 'media_sig', 'media_keyreq'
room.on('roles', () => {}); room.on('ended', () => {}); room.on('epoch', (n) => {})
room.recordSink                     // host only when recording: { write(frameBuffer) } — G2 pushes every forwarded media frame; G1 chunks/signs/stores
room.recordSource(relayId)          // async iterator of media frames in order (replay; from local copy or seeders)
```

G2 owns `src/relay-media.js` (`class RelayMedia`: Protomux `rocket-relay-media/1`, tree, forwarding, ws bridge) and is
constructed by Rocket with `{ transport (SidechannelTransport: swarm + mux), relays (G1), log }`. G2 may add a minimal,
documented accessor to `packages/net` (e.g. `transport.swarm`, `transport.connections()`, `connection.relayed`) — keep it
in Rocket-owned code, no dependency patches, no edits to vendored Intercom files.

## 6. Ownership of files (avoid conflicts)

- G1: `src/relays.js`, `src/relay-*.js` except `src/relay-media*.js`, DB migrations in `src/database.js` (append only),
  tool definitions + handlers for `relay_*` in `src/tools.js` (append a block), `src/rocket.js` wiring (one block),
  `docs/API.md` Relays section, tests `test/relays*.test.js`.
- G2: `src/relay-media*.js`, `packages/net/src/*` minimal accessors, `src/server.js` ws upgrade (one block),
  `page/lib/relay-media.js`, `page/lib/relay-*worklet*.js`, tests `test/relay-media*.test.js`, `page/test/relay-media*`,
  `page/e2e/relay-media*.mjs`.
- O1: `page/views/relay*.js`, `page/lib/relay-media-fake.js`, `page/lib/relay-format.js`, edits to `page/app.js`,
  `page/views/feeds.js`/`post.js` (Relay card, live bar, composer button), `page/styles.css` (append a Relays section),
  `page/dev/*` fixtures, `page/e2e/relay*.mjs` (not relay-media*), `page/index.html` CSP.
- Coordinator: this file, integration, `agenthub.json`, release.

## 7. Layers (0.1.25)

Layer byte: 0 voice (Opus mono 32 kbps), 1 camera 360p, 2 camera 720p (both VP8, max 192 KiB per frame, as in 0.1.24),
4 camera 1080p, 8 shared sound (Opus stereo 128 kbps), 16/32/64 shared screen 360p/720p/1080p. The newer layers may
be H.264 (flag 2 on the frame) and up to 512 KiB per frame. Only the host may send the shared layers; a muted
microphone stops only layer 0. A subscription names one top size per camera and screen; each forwarder passes the
best size it has at or below that, steps one size down when a link lags and back up after calm stretches. Nodes that
know the newer layers send SUBSCRIBE [2, 1] when a link opens; older nodes ignore it and are only ever sent layers 0-2
(a 1080p wish becomes 720p for them). The tree puts forwarders that know the newer layers above those that do not.
Recordings keep voice, shared sound and the 720p camera and screen layers.
Since 0.1.30: a new link starts at 720p and climbs one size per calm stretch; a link carrying 1080p or a shared screen
counts as gone after 4 s of silence (other links 1.5 s), because a large key frame can hold the parent's pings back
on a home connection; a fresh link to the parent that timed out is taken again; a frame whose proof is not usable
yet (proof before the sender's presence, or replaced) is skipped, while a frame a kept proof should cover but does not
match still drops that parent at once.
