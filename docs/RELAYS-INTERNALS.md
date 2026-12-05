# Relay control plane integration

`RocketService.relays` owns the local Relay catalog, membership, control channel and recordings.
`relays.roomFor(id)` returns the one active `RelayRoom`, or null. A successful `relays.takeJoinToken(token)`
returns that room and consumes the grant. `takeJoinToken` is also exported from `src/relays.js` and accepts
an optional `Relays` instance. On socket upgrades, use the instance method after checking the session, Host
and Origin. A non-host room whose initial grant goes unclaimed leaves after 30 seconds. When the page closes
its room, the media bridge can call `relays.leave({id})`.

## Room events and media

`RelayRoom` implements section 5 of [the Relay contract](RELAYS-CONTRACT.md). `room.view()` returns the current
API view. `room.on('event', handler)` provides the room events for the socket. State and role changes include
`relayState`. Speak request changes also include `requests`. Reactions include `key` and `emoji`, presence
includes `key`, `action`, `media` and `listenerCount`, comments include `comment`, and recording updates
include `recording`. `room.on('left')` fires on every local room exit. `room.on('ended')` fires when it ends.

`room.setPresence(media)` sends opaque signed presence data of up to 512 JSON bytes. Current room members
emit `presence` with `(key, media, action)`. Reserved media messages use `room.sendControl` and the
`control` event from the contract. The body limit is 4 KiB of JSON. Tree assignments are accepted from the
current root. Media signatures are accepted from participants on stage. `room.speakers()` supplies the
unmuted stage keys and is empty while the room reconnects or its epoch changes.

Public rooms use `soc/v/<SHA-256 of relay ID>`. Post text and signed `rocket_relay` status use the existing
public lanes. Private room topics rotate with each fresh room secret. The private control, comments,
media and recording keys use separate HKDF contexts. Invites and new secrets use X-Wing through the DM
outbox. A connection proves possession before revealing the private room channel or recording protocol
ID. The proof uses HMAC tags bound to both authenticated swarm keys. The transport still uses
Intercom's signed sidechannel admission and Protomux framing. Directly connected peers can observe
their connection and the generic possession exchange.

The root sends signed room snapshots. Joined nodes accept a takeover when the current root's heartbeat
expires and the successor matches its signed delegation. Without a successor, the room reconnects for
three minutes and then closes. The Relay keeps one joined control channel locally.

## Recording

The recording writer accepts and stores G2's frame bytes unchanged. The host flushes chunks about every
four seconds. Each signed head commits to a contiguous range of chunk hashes, byte lengths and end
offsets. The signed chain applies to local and fetched data. The writer also stores stage changes,
pin changes and private comments with Relay-relative offsets.

G2 can write the same forwarded bytes to `room.copySink?.write(frame)` on a node that keeps a copy.
A recent matching frame can fill part of a chunk locally. The keep still checks the exact host chunk hash
and retrieves the canonical chunk from a seeder whenever bytes are missing. `room.recordSink` remains
the host's capture sink.

`relays.recordSource(id)` and `room.recordSource(id)` iterate verified frame buffers in order, from local
chunks or seeders. For a replay bridge that needs the private media epoch and timeline,
`relays.recordItems(id)` iterates `{frame,epoch}` and `{event,epoch}`. `relays.recordEvents(id)` iterates
the timeline alone. Use `relays.recordMediaKey(id,epoch)` for a stored private replay epoch. The live
`room.mediaKey(epoch?)` exposes the current epoch. Replay should authorize the local owner session
before calling these methods. Local kept data remains replayable to a removed member up to its last
verified local checkpoint.

The original recording host signs the log. On host loss, the verified portion remains available from
nodes that have it. The new room root does not append to that recording. An archive can contain
epochs a player lacks when it joined later or missed a key rotation while offline. The item stream marks those ranges
with a `gap` timeline event and continues with available frames.
