# CLAUDE.md — @rljson/server

Server layer for the RLJSON ecosystem. Depends on `@rljson/rljson`, `@rljson/io`, `@rljson/bs`, `@rljson/db`, `@rljson/network`.

## Hub announcements (ONE-446)

- **The bootstrap payload carries `p`** (the producer's predecessors) and
  `@rljson/fs-agent`'s anti-entropy decides with it who is behind. Never drop
  or rewrite it: without it a client cannot tell "the hub is ahead" from "the
  hub holds a state I left", and guessing wrong resurrects deleted files.
- **The state beacon is not the heartbeat, and must not become one.** It goes
  on `stateBeaconEvent(route)` = `${route}:state`, which the connector does
  not listen to. Never send it on `events.bootstrap` or `events.ref`: a
  periodic announcement that enters the apply path was measured net-harmful.
- **`stateBeaconEvent` comes from `@rljson/db`**, next to the Connector that
  deliberately ignores it. Never spell the event name out here.
- **Every head is said on its own (ONE-538).** With `headOf`, the bootstrap,
  its heartbeat and the beacon send one payload per head, oldest first, each
  with that head's `o`, `p`, `stamp`, the `seq` its head last changed at and
  the holders of that head. Never fold heads into one payload, and never let
  a ref retire another head's ref or holder: a client that missed one head
  would not hear of it again.

## Client requests pass the event model of `@rljson/db`

- **Clients reach the hub's stores only through `server.db`.** Each client
  gets its own `IoServer` on `server.db.ioFor({ peer: clientId })`, or
  `{ peer, subject }` when `addSocket(socket, { subject })` named one —
  never a `subject` key without one. Never serve a client from `_ioMulti`
  directly: its requests would skip every hook of `server.db.events`.
- **`server.db` sits on a live view of `_ioMulti`.** Rebuilding the multis
  needs no re-pointing of the `Db` or the `IoServer`s.
- **The hub's own reads and writes stay outside the hooks** (`io`,
  `ownIo`), and so does the network control: which ref goes to which
  client.

## Uploads

- **Uploads ride on the client writes through `server.db`.** The limits and
  the table check are one write hook (`guardUploads`); never add a second
  write channel for uploads.
- **The gate runs before a ref joins the multicast set.** A held-back ref is
  not remembered, so its next announcement is not suppressed as a
  duplicate. Check the set again after the gate: the walk awaits.
- **Every announced ref gets one answer on `gateEvent(route)`** while
  uploads are on: `held`, `missing` or `error`. A path that drops a ref
  without an answer leaves `Client.announce` waiting until its timeout.

## Peer reads (ONE-454)

- **Peers stay inside the hub's slot.** `PeerFirstIo` / `PeerFirstBs` wrap the
  client's Io/Bs to the hub. Never add a peer as a member of its own to the
  client's multi: `IoMulti` reports a hash fetch that found nothing while a
  member failed as an error, so a slow peer would turn "not found" into a
  failure for the caller.
- **A peer read never throws and is bounded.** `PeerReads` answers `undefined`
  for anything a peer cannot give; only the hub's answer reaches the caller.
- **Peers serve their local stores only.** `PeerReadServer` gets the node's own
  Io/Bs, never a multi — a multi would let a question cascade from peer to
  peer. It stays read-only.
- **Only the hub sets `src`.** The hello listener is registered before the
  first await of `addSocket`; a `src` in an incoming payload is overwritten or
  removed.
- **Real Socket.IO in tests.** `test/helpers/peer-mesh.ts` builds a hub and
  clients with their own ports; `test/peer-reads-mesh.spec.ts` measures what
  the hub served. Assert both the data and the hub's count.

## Node (ONE-454)

- **One port, open in every role.** It is the probe target too, so `Node`
  forces `probing.listen: false`. Route clients pass the gate only while the
  node is hub; peers always.
- **The hub service never moves; members do.** A role change stops and starts
  members on the new hub's address — never tear the hub service down on a
  role change.
- **Members serialize their own `start`/`stop`.** `stop` aborts a pending hub
  connection at once. A `WorkerRoute` counts generations: anything an older
  generation brings up is stopped.
- **The store owner serves peers.** Never open a worker's stores a second time
  in the parent: serve them over the worker's channel.
- **Self-check counts other nodes only** (hello node ids); the hub's own
  members connect over loopback.
- **Real nodes in tests:** `test/node-mesh.spec.ts` runs real `Node`s over real
  Socket.IO (`test/helpers/node-network.ts`: `FakeCloud` decides the hub,
  `SocketIoPorts` counts what each port served route clients).

## Sync groups

- **A sync group gets servers of its own, never a filter inside one.**
  `HubRoutes` keys servers by sync group and tree key, each with stores from
  `createStores(treeKey, syncGroupId)`. Never separate sync groups inside one
  `Server` the way `tenantId` filters the multicast: the gap fill, the heads,
  the ACK count and the `_db` cascade are shared by every client of a server.
- **Without the new options nothing changes.** `createStores`,
  `serverOptions`, `hub.addSocket`, `connectHub` and `connectPeer` are called
  with exactly the arguments they got before; logs and hook contexts carry
  `syncGroupId` only on a server of a sync group. The `tenantId` path stays.
- **The port check answers a boolean outside of sync groups**, a
  `PortVerdict` (maybe a promise) for them. `_onConnection` awaits only a
  promise: a legacy connection is decided synchronously, as before.
- **A refusal carries its reason:** in the transport's connect error, or as
  `syncGroupEvents.refused` before a disconnect (arrival, recheck).
- **A subscription is kept before its first await.** `_onConnection` puts a
  sync group connection into `_subscriptions` (with its `disconnect`
  listener, and drops one already disconnected) before the arrival check,
  and looks after every await whether it is still there: a recheck or a
  disconnect may have taken it out. Never move the registration behind an
  await — a recheck in between would miss it and a revoked subject keep
  access. A recheck removes from the hub only what the hub added (`added`);
  the setup removes the rest itself.
- **`authorizeSubscription(subject, syncGroupId, treeKey)`** gets the route
  at the handshake, on arrival and in the recheck, which asks all in
  parallel and cuts in the order they were kept.
- **Not checked, by design for now:** peer reads, the subject itself (the
  transport verifies it). See README.architecture.md, Sync groups.

<!-- helix:claude_md:start -->

@.claude/CLAUDE_dna_gg.md
@.claude/CLAUDE_dna_rljson.md

<!-- helix:claude_md:end -->
