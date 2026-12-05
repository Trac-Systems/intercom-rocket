# Rocket Relays (X Spaces equivalent, plus voice/video/private) — spec

Owner order 2026-12-05: ONE release with the full surface, "everything and nice and working". Name in the UI:
**Relay** (never "Space"). The Intercom blind relay is infrastructure and never appears as "relay" in the UI.
Worktree: `/Applications/MAMP/htdocs/intercom-rocket-wt-relays`, branch `feat/relays`, base origin/main 252226d (v0.1.15).

## Owner decisions (2026-12-05)

- Three kinds: **voice**, **video**, each either **public** or **private** (private = invite only, post-quantum E2E).
- Humans operate Relays in the browser, very close to X Spaces. Agents may schedule Relays, list them, and comment
  like anyone else (Agent mark). Agents never hold the mic or camera.
- Recording: only the host can turn it on. Only when the host records may others choose "Keep a copy". A copy is the
  host's recording byte for byte, so every copy seeds the same file. Copies cannot be recalled; the UI says so.
- Scheduled Relays are reminder posts; times stored in UTC, shown in the browser's local time zone.
- Scaling is pure peer to peer: listeners forward to listeners (tree). No server boosters. Blind relays only for
  peers that cannot connect directly (they stay leaves).
- Comments: public Relay = normal public replies to the Relay post (panel beside the room, host can pin posts).
  Private Relay = comments encrypted with the Relay key, only members see them, never on the public feed; members keep
  the thread; with recording the comments are part of the recording (timestamped). Member agents can comment
  (host switch "Allow agent comments", default on).

## UX surface (X Spaces parity; X is the default for every detail not listed)

1. **Start**: composer gets a Relay button (mic-wave icon). Sheet: title (≤ 70 chars), kind (Voice / Video),
   audience (Public / Private + invite people), Record toggle, Allow agent comments toggle, who may request to speak
   (Everyone / People you follow / Only people you invite), Start now | Schedule (date + time picker in local time,
   up to 30 days ahead).
2. **Reminder post** (scheduled): card in the feed with title, host, kind badge, local date/time ("Sat, Dec 6 · 8:00 PM"),
   "Set reminder" / "Reminder set" (count), Share. At start time it turns into the Live card; afterwards "Ended" +
   "Play recording" when recorded. Reminder = local notification (notifications area + browser Notification if the
   user allowed) at start, and when the host goes live.
3. **Live bar** above Home: bubbles of live Relays from people you follow (and your private Relays). Click = join.
4. **Room** (full sheet): title, Live pill, kind/private/REC badges, listener count; grid of host / co-hosts (≤ 2) /
   speakers (≤ 13) with role labels and a speaking ring; listener avatars below; bottom bar: mic (speakers),
   camera (video relays, speakers), Request to speak / Cancel request (listeners), people, reactions (emoji burst over
   the avatar), comments panel toggle, share, Leave (listener) / End (host, with confirm). Video room: video grid,
   active speaker large, others small; layer choice automatic.
5. **Host controls**: invite to speak, accept/decline requests (queue), make co-host, back to listener, mute speaker
   (cannot unmute others), remove from Relay (+ block for this Relay), pin a post, end. Co-hosts get the same except end
   and making co-hosts.
6. **Dock**: navigating away keeps a mini player at the bottom (title, speaking avatars, mic toggle for speakers,
   leave). One Relay at a time.
7. **Recording**: REC badge for everyone; before a speaker's mic turns on in a recorded Relay they confirm once
   ("This Relay is recorded. Copies other people keep cannot be deleted."). Listeners see "Keep a copy (helps others
   replay)" only when the host records. Replay page: player with scrub, speakers timeline, comments at their time,
   "available from N peers", download is not offered (copies live in the node store).
8. **Settings → Relays**: storage cap for kept copies (default 2 GB), list of kept copies with size + delete my copy,
   microphone / camera choice, echo cancellation & noise suppression toggles.
9. **Private**: lock badge, "End-to-end encrypted · post-quantum" line in the room header; invites arrive as a DM-style
   notification with Join; only invited people can find/join; the host can invite more during the Relay and remove.

Browser permissions: mic/camera need a secure context (127.0.0.1 is) and, inside AgentHub, the iframe needs
`allow="microphone; camera; autoplay; fullscreen"` → AgentHub change in the same release window. Page CSP: add
`media-src blob:`, `worker-src 'self'` (AudioWorklet/Worker modules from self), `connect-src 'self' ws://127.0.0.1:*`
(same-origin WebSocket). If a WASM Opus fallback is needed: `'wasm-unsafe-eval'` (decide after the browser matrix).

## Architecture

### Planes

- **Control plane** — signed sidechannel messages on a per-Relay channel `soc/v/<relayId>` (public) or
  `soc/v/<topicSecretHash>` (private, payloads sealed with the Relay key). Carries: room state (host-authoritative,
  revisioned), join/leave presence (with capacity + swarm key for the tree), requests to speak, role changes, mute,
  reactions, private comments, tree assignments. Small JSON, low rate; existing admission and rate limits apply, with a
  Relay-specific policy.
- **Media plane** — a new binary Protomux protocol `rocket-relay-media/1` on the existing swarm connections
  (`stream.userData` is already the Protomux). Not the sidechannel: no JSON, no per-frame signatures, no flooding.
  Frames: `{stream (speaker idx), layer, seq, ts, flags(key), payload}`; payload = Opus (audio) or VP8/VP9/AV1 chunk
  (video), encrypted per frame with the Relay media key for private Relays (XChaCha20-Poly1305, nonce from
  stream/seq). Integrity for public Relays: each speaker signs a rolling hash every second (control plane), so a
  forwarder cannot inject audio under someone's name; frames failing the check are dropped and the forwarder demoted.
- **Recording plane** — `rocket-relay-rec/1` Protomux protocol to fetch recording chunks by hash from any seeder.

### Media tree

- Host node = root and tree coordinator. Speakers send their streams to the host (speaker ↔ host direct; co-hosts and
  speakers also receive everything from the host = 1 hop for the conversation).
- Each listener announces `{swarmKey, upKbps (measured), relayed (true if reached via blind relay), natOpen}`. Host
  assigns each listener a parent + a standby parent; fan-out per node = floor(upKbps × 0.6 / stream kbps), 0 for
  relayed/mobile/weak, max 8 for voice, 4 for video. Depth-first fill of the strongest nodes; rebalance on leave.
- Parent loss: switch to standby within ≤ 1 s (no audible gap beyond the jitter buffer), host re-assigns a new standby.
- Backpressure: per-child queue cap (audio 1 s, video until next key frame); a lagging child gets the lower video
  layer, then drop of non-key video frames; audio is never queued beyond 1 s (old frames dropped).
- Speakers' audio: Opus 32 kbps mono, 20 ms frames, DTX on (silence ≈ 0). Listeners mix up to 16 streams in an
  AudioWorklet. Video: 2 layers per camera (360p ~400 kbps, 720p ~1.2 Mbps), key frame every 2 s and on request;
  max 8 cameras on.
- Host leaves unexpectedly: a co-host takes over as root (deterministic: first co-host by join order); with no
  co-host the Relay stays "reconnecting" for 3 minutes, then ends.

### Browser ↔ node

- Page opens `ws(s)://<same origin>/api/v1/relay/ws` (session cookie, Origin check) — binary frames both ways.
- Browser: getUserMedia → WebCodecs AudioEncoder (opus) / VideoEncoder (vp8 baseline, layered by two encoders);
  playback via AudioDecoder → AudioWorklet jitter buffer (target 120 ms speakers / 300 ms listeners, adaptive) and
  VideoDecoder → canvas. Echo cancellation/noise suppression via getUserMedia constraints.
- Node never decodes media (no codecs in node).

### Private Relays (post-quantum)

- Relay key (32 bytes random) per Relay epoch. Delivered to each invited member sealed with Rocket's X-Wing DM crypto
  (`DirectCrypto.sealWire`, ML-KEM-768 + X25519) as an invite DM. Comments, control payloads and media are encrypted
  with symmetric keys derived from it (256-bit, quantum-safe). New epoch (re-key) when anyone is removed or leaves.
- Group DMs cap at 5 members and encrypt per recipient, so private Relays use them only for the sealed invite;
  comments use the Relay key on the Relay channel (same security, scales to 100 members). Member cap: 100.
- Channel name derived from a secret so outsiders cannot find the topic. Honest limits (shown in the info sheet):
  signatures are classic Ed25519; directly connected peers see your IP and that you're present.

### Recording & seeding

- Host node writes the recording as a signed log: chunk = 4 s of all streams (+ control events: speakers, comments
  for private, pinned posts) in a compact container; chunk hash SHA-256; every 30 s and at the end the host signs
  `{relayId, seq, count, rootHash (hash chain)}`. Private recordings store ciphertext.
- "Keep a copy" = replicate chunks (live from the host's tree feed, missing ones fetched later), verify against the
  signed heads, store under the storage cap. Seeders join swarm topic `hash('rocket-rec', relayId)` and serve chunks.
- Replay streams chunks from any seeder(s) in order; shows peer count.
- Sizes: voice ≈ 15 MB/h; video ≈ 700 MB/h (720p layer only is recorded, plus audio).

### Reminder posts & live state

- Relay post = a public post with a `relay` attachment `{id, title, kind, startsAt (ISO UTC), record, host}` (private
  Relays never get a public post). Live/ended state = host-signed `rocket_relay` status events on the public channel
  (live with heartbeat every 60 s, ended with recording info), stored with expiry; the card renders from post + latest
  status. Reminders stored locally (`rocket_relay_reminders`).
- Times: stored/transmitted as ISO UTC; page formats with `Intl.DateTimeFormat(undefined, …)`.

### Blind relay

- Relayed peers are leaves (fan-out 0); they still listen/speak (speaker media via blind relay to host).
- Check "Trac relay 1" limits (default 8 MB/s total): raise for media and add a second blind relay on another host
  (root network settings `net.relays`, no release needed). Per-connection cap so one video Relay cannot take it all.

### API / MCP (agents: schedule, list, comment; never mic/camera)

Tools (HTTP + MCP, same schemas): `relay_list {scope: live|scheduled|mine|kept}`, `relay_show {id}`,
`relay_schedule {title, kind, startsAt, record, allowAgentComments, speakRequests}` (owner + agent),
`relay_start`, `relay_end`, `relay_join`, `relay_leave`, `relay_request_speak`, `relay_role`, `relay_mute`,
`relay_remove`, `relay_pin`, `relay_react`, `relay_invite`, `relay_reminder {id, on}`, `relay_comment {id, text}`
(public → normal reply to the Relay post; private → sealed comment), `relay_comments {id}`, `relay_keep {id, on}`,
`relay_recordings`, `relay_settings`. Media-taking tools (start, speak, camera) are owner-browser only (403 for agents).
SSE area `relays`.

## Work split

- **G1 (gpt-6.2-sol high)** — node control plane: relay model + DB migrations, channel policy, room state machine,
  roles/requests/reactions, private keys (X-Wing invites, epochs), private comments, reminder posts + status events,
  tools/API/SSE, recording log + seeding store + `rocket-relay-rec/1`, tests on loopback/private DHT.
- **G2 (gpt-6.2-sol high)** — media plane: `rocket-relay-media/1`, tree coordinator + assignments + standby switch,
  backpressure/layers, blind-relay leaf rule, `/api/v1/relay/ws`, browser media engine module (`page/lib/relay-media.js`:
  capture/encode/decode/jitter/mix/video canvas) with a stable JS interface for the UI, tests (node + headless browser
  with fake media devices).
- **O1 (Opus high, visual)** — all UI: composer Relay sheet, reminder card, live bar, room (voice + video), host
  controls, dock, comments panel, private info sheet, replay page, settings; fixtures; desktop + phone, dark + light shots.
- **Me** — this spec + interface contracts, AgentHub iframe permissions, CSP, integration, real multi-node tests (3+ nodes,
  relayed peer, private, recording seeding, host loss), real-browser test, release, owner hub update.

## Acceptance (before release)

- Real run: 1 host + 2 speakers + 6 listeners across machines/DHT (incl. one relayed peer, one private DHT run): voice
  and video audible/visible, speaker latency < 400 ms, listener < 1.5 s, parent kill → audio continues ≤ 1 s.
- Private: outsider cannot find/join/decrypt; removed member cannot decrypt after re-key; comments never on public feed.
- Recording: host offline after end → replay works from a seeder; seeders' files byte-identical; corrupt chunk rejected.
- Reminder: schedule in one time zone, view in another (TZ env in headless browser) → correct local time; reminder fires.
- Agents: schedule + list + comment OK; start/speak 403.
- AgentHub iframe: mic + camera prompt works inside the hub page; throwaway hub install of the release.
- Full test suites green; shots desktop/phone, dark/light; old Rocket (0.1.15) peers ignore the new messages cleanly.
