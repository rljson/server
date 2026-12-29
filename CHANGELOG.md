# Changelog

## [Unreleased]

### Sync groups: transports keep compiling, stores per sync group, refusals stop retries

- **`PortTransport.accept(check)` takes the boolean check of 0.5.1 again**
  (`(handshake) => boolean`), so a transport that stores the check compiles
  as before. A transport that can wait for a verdict and refuse a
  subscription in its handshake implements the new optional
  **`acceptVerdicts(check: PortCheck)`**; a node gives it the full check and
  gives `accept` only the synchronous part — peers, hub role, and in sync
  group mode a sync group, a subject and one route. For a transport with
  `accept` only, `authorizeSubscription` is asked when the connection
  arrives, and a refusal is sent on `syncGroupEvents.refused` before the
  disconnect. `PortCheck` and `PortVerdict` stay exported.
- **`SyncGroupsConfig.createStores(treeKey, syncGroupId)` is required** and
  makes the stores of every server of a sync group. The hub's
  `createStores(treeKey)` is never asked for one any more, so a factory that
  knows nothing of sync groups can no longer hand all sync groups of a route
  the same stores. A `HubRoutes` on its own takes the new
  `createSyncGroupStores(treeKey, syncGroupId)` and refuses to create a server
  of a sync group without it. `HubRoutesOptions.createStores` is typed with
  the tree key only; a factory written for 0.6.0, with an optional second
  parameter, still fits. Without sync group mode every factory is called as
  before.
- **A refusal in the handshake is reported and not retried.** The new
  **`SubscriptionRefusedError(reason)`** is what an app's `connectHub` throws
  when the connect error carries a refusal of the subscription. A member
  whose start rejects with it emits `'sync-group-refused'`, as a refusal on a
  live connection does, and is no longer started again every `retryMs` —
  each retry asked `authorizeSubscription` again for as long as the node ran.
  The same holds for a start that failed after the hub refused the
  subscription on the connection the start opened. Such a member starts
  again when the hub changes or on the new **`node.restartMember(treeKey,
  syncGroupId?)`**. Ordinary connect errors are retried as before.
- **Sync groups are not access control yet**, and the docs now say so where
  sync groups are described: peer reads are not checked — whoever reaches a
  node's port reads any member's local stores — and the node does not
  verify the subject.
- The tests that use the public types of the node and the hub, and a new
  type test of those types as apps implement them, are type-checked by
  vitest (`tsconfig.typecheck.json`).

## [0.6.0]

### Sync groups: one server per sync group, with a subscription check

- **`NodeConfig.syncGroups`** switches the hub service into sync group mode.
  Every hub connection names a sync group and a subject in its handshake
  (`PortHandshake.syncGroupId`, `subject`) and exactly one route;
  `authorizeSubscription(subject, syncGroupId, treeKey)` decides whether it
  may subscribe to that route; the tree key lets an app refuse routes it does
  not serve, so a subject cannot make the hub create servers for invented
  routes. A connection without a sync group or a subject is refused.
  Without `syncGroups`, a hub connection that names a sync group is refused
  with `sync groups are not enabled`; everything else is unchanged.
- **Refusals carry their reason.** The port check answers a boolean as before
  outside of sync groups and a `PortVerdict { allowed, reason? }`, possibly a
  promise, for sync group connections; a transport refuses with the reason in
  its connect error. A connection refused after it arrived is sent
  `syncGroupEvents.refused` with the reason before it is disconnected.
- **`node.recheckSubscriptions()`** asks `authorizeSubscription` again, in
  parallel, for every sync group connection — those still being set up
  included — and cuts the refused ones: off their server, refusal sent,
  disconnected. A connection cut while it is set up is never served. It
  returns what it cut, in the order the connections arrived. The connecting
  node emits `'sync-group-refused'`.
- **`HubRoutes`** keeps a server per sync group and route, each with stores
  of its own: `addSocket(socket, treeKeys, { syncGroupId, subject })`,
  `createStores(treeKey, syncGroupId)`, `serverOptions(treeKey,
  syncGroupId)`, `server(treeKey, syncGroupId)`, `syncGroupServers`,
  `syncGroupIds` and `removeSocket(socket, treeKey, syncGroupId?)`.
- **`ServerOptions.syncGroupId`** names the server's sync group in the
  context of `onRefArrived` and in its traffic logs.
  **`server.addSocket(socket, { subject })`** serves the client with the
  hook context `{ peer, subject }`.
- **Members subscribe per sync group:** `ClientRoute` and `WorkerRoute` take
  `syncGroup: { syncGroupId, subject }`; it reaches the member context, the
  `connectHub` options and a worker's launch context, and peer reads name the
  sync group. A node keeps one member per route and sync group
  (`Node.memberKey`, `removeMember(treeKey, syncGroupId)`).
- Not yet: checks of peer reads, verifying the subject (the transport has to),
  several sync groups in one connection, measuring connections.
- **Known problem:** the type of `PortTransport.accept` changed to take a
  `PortCheck`, which broke the build of every transport that declares or
  stores the check as `(handshake) => boolean` (TS2322); the run time is not
  affected. Fixed in the next release.

### Built on the newest `@rljson` packages

- `@rljson/db`, `@rljson/io` and `@rljson/rljson` are the newest
  releases, all on `@rljson/rljson` 0.0.92, so an application that uses
  this package gets one copy of each.
- `pnpm run lint` type-checks first (`tsc --noEmit`): a type error fails
  the lint, and with it the commit check.

### Client requests pass the event model of `@rljson/db`

- **`server.db`:** clients read and write the hub's stores through a `Db`
  over the hub's `IoMulti`, no longer through an `IoServer` directly on the
  multi. Every request passes the hooks of `server.db.events` with the
  context `{ peer: <client id> }`: a hook can refuse it or filter its rows.
- **`ServerOptions.events`** hands in the event model; by default a new one
  without hooks lets everything pass, as before.
- One `IoServer` per client; the hub's own reads and writes (`io`, `ownIo`) and the
  network control are unchanged.
### Several heads on one route

- **`ServerOptions.headOf`** names the head a ref belongs to, for a route
  that carries several independent histories. The server holds the latest
  ref of every head. The bootstrap, its heartbeat and the state beacon say
  every head held, the one that changed last at the end, each with its own
  origin, predecessors, stamp and count of distinct states.
- A ref replaces the one of its own head only, and a ref that a later one
  of its own head replaced is relayed again when it returns.
- `seedLatestRef` seeds the head of its ref when no client has set it.
  `latestRef` is the ref relayed last, of any head.
- A relayed payload whose `r` is not a string is dropped, as a `held` one
  is: it never reaches `headOf`.
- **Holders per head:** every payload names the holders of its own head —
  the nodes that hold a ref of that head, each with the newest one it holds.
  What a node holds of one head says nothing about another. `holders` names
  per node the ref it was last named holder of.
- Without `headOf`, every ref belongs to one head, as before.

### Peer reads from every node of the site

- **The hub names the holders of its route:** per node, the newest ref it
  holds — the sender of every relayed ref, and every node whose client sends
  `syncEvents(route).held`. It sends each client its own tenant's holders as
  `holders` on relayed refs, the bootstrap, the heartbeat and the state beacon,
  keeps them out of the ref log, and forgets a node with its last connection.
  `server.holders` shows them.
- **A client says which refs its node holds:** with a node id, it checks its
  local store after each ref it receives (`MissingRows` of `@rljson/db`) and
  sends `held` once every row is there, checking again while data arrives
  (`heldRecheckMs`, default 1, 2, 5, 10, 30, 60 s) and once more after a
  reconnect.
- **`PeerReads` asks the holders and the site:** recent senders, holders of
  the current ref, holders of older refs, then `siteNodes`; `setHolders`,
  `sources`, `holders`. A `Node` gives its members the other nodes of its
  topology (`RoutePeerReads.siteNodes`, neither itself nor the hub); a
  worker keeps a copy it asks its parent for (`__worker:siteNodes`,
  `siteNodesRefreshMs`). `PeerReadBounds` leaves `siteNodes` out: bounds stay
  plain data.
- **Bulk reads spread instead of racing:** rows by their hashes and blocks go
  to one peer at a time, the least busy, the next on a miss, so each block is
  sent once; `maxBusyPeers` (4) and `maxReadsPerPeer` (2) bound them, and a
  read without room waits within its timeout. Small reads still race.
- **Stats per source and for the hub:** `stats` adds `waits`, `bySource`
  (per node `reads`, `rows`, `bytes`) and `hub`: what the hub answered because
  no peer could, counted by `PeerFirstIo` and `PeerFirstBs` through
  `creditHub`. `PeerReads.rowCount` counts the rows of an answer.
- **A failed peer is asked again as soon as it shows it is up:** a node that
  sends a ref, or that the hub names holder of the current ref it did not
  hold before, is no longer skipped for the rest of `downMs`. A connection
  refused while the peer's route was still starting kept every read of what
  it then sent on the hub.

## [0.2.1]

### The rljson DNA 0.4.0: docs language first, no prompts hook

- `@rljson/dna-rljson` 0.4.0, on dna-gg 2.0: the guides and templates of the
  DNA live in `doc/en/`, `doc/de/` and `doc/fa/`. The Claude Code hook that
  would keep every prompt in a project management repo is gone, with
  `.claude/hooks` and `.claude/settings.json`. New are the architecture guide
  and the `/gg-review-architecture` skill.
- The own documentation follows: `doc/<file>` to `doc/en/<file>`, the blog
  posts to `pm/<lang>/2026-Q4/blog/`. The links point to the new places.

## [0.2.0]

### Peer reads move blocks — breaking

- **`PeerFirstBs` reads block by block:** each block from a peer that holds
  it, otherwise from the hub, so a read goes on from the hub where a peer
  broke off, and a peer serves any block it holds, whichever blob it came
  with. It writes blocks and blob lists to the hub (`setBlock`,
  `setBlobBlocks`).
- **`PeerReads` asks peers for block lists and blocks** (`getBlobBlocks`,
  `getBlock`, `blockExists`). `getBlob`, `blobSource` and `PeerBlobSource` are
  gone; `blobTimeoutMs` bounds one block.
- **`PeerReadServer` serves the block reads,** counts them in `blobReads` and
  refuses `setBlock` and `setBlobBlocks`.
- **The hub relays blocks** through `@rljson/bs`: no message carries more than
  one block of a blob, and the hub keeps the blocks it relays.
- **A peer read no longer holds what it read until the link closes.** Each
  read raced the link's `ended` promise, which outlives it, and every race
  stayed registered on it with its answer — a block of up to 4 MB. A machine
  receiving a 400 MB file held 447 MB of ArrayBuffers until the idle link
  closed a minute later; a 4 GB file would have held 4 GB. A read now listens
  for the end of the link only while it is open (`PeerLink.onEnd`).

### `Node` is the whole of a node — breaking

`Node` handled one route, kept its data in memory, ran a `Server` only while
hub and handed a hub's agent the `Server` itself. Products with several routes,
disk stores and agents in their own processes could not use it, and built
their own node beside it. `Node` now covers that:

- **One port in every role** (`createPortTransport`): probe target, route
  clients while hub (refused with a connect error otherwise), peers always.
- **A hub service for every route** (`HubRoutes`): one `Server` per route with
  its own stores and options, created on demand, legacy connections in every
  route.
- **Route members** (`RouteMember`) follow the elected hub — over loopback
  while this node is hub: `ClientRoute` in process, `WorkerRoute` in a worker
  whose stores are served to peers over its channel (`ChannelSocket`,
  `serveWorkerRoute`).
- **Following the hub:** settling time, one move at a time, retries of a
  failed member start, a drift check, aborting a move to a hub that moved on.
  `ready` comes once every member runs — after the move, or after the retry
  that started the last one missing.
- **A worker that exits no longer takes its node down.** Its `ChannelSocket`
  sent a close into the closed channel, which a process channel raises as an
  unhandled `'error'` event. It sends nothing into a closed channel now, and a
  send that fails on its way ends the socket instead.
- **A member added during a move starts once.** The move starts it with the
  others; `addMember` no longer starts it a second time on the same hub.
- **A worker reports what it served:** `serveWorkerRoute(…).stats`
  (`rowReads`, `blobReads`), for a worker that reports its own state.
- **`connectHub` is optional:** only members that connect through the node
  (`ClientRoute`) need it; a node whose members dial their hub themselves
  leaves it out.
- **Routes come and go at runtime:** `addMember`, `removeMember`.
- **A node alone** — no peer, no hub — acts as its own hub after `aloneHubMs`
  (12 s) and yields to the first peer or elected hub; the network elects
  nobody without peers to probe.
- **`closePort()` / `openPort()`** take a node off the network the way a crash
  looks from outside, for tests of a hub that went down.
- **Hub self-check** counts other nodes only — every client now says hello
  with its node id (`ClientOptions.nodeId`; the hub also asks, `who`).
- **Removed:** the single-route API — `route`, `serverOptions`,
  `clientOptions`, `createHubTransport`, `createClientTransport`,
  `createAgent`, `ReadyContext`, `restartAgent`, `node.server`,
  `node.client`, `node.io`, `node.bs`, `node.socket`, `servePeer`.
- `lateLogger(get)` writes to whichever logger `get` returns at each call.
- A node without a blob store answers peers' blob reads "not here" instead of
  leaving them unanswered.

### Peer reads: read announced data from its sender before the hub

The hub was the only node that served data. A client can now read an announced
ref's data from the node that sent it, and asks the hub only for what that node
cannot give within a bound. An optimization: off by default, and the hub stays
the safe path.

- **`ClientOptions.peerReads`** (`nodeId`, `connect`, bounds): the client tells
  its hub its node (`peerReadEvents.hello`), records the `src` of every relayed
  ref, and reads through `PeerFirstIo` / `PeerFirstBs` — peers first, then the
  hub, whose answer is returned unchanged. `client.peerReads.stats` counts hits,
  misses and failures.
- **The hub names the source.** `Server` sets `src` on every ref it relays from
  a connection whose client said hello, and removes a `src` a sender set.
- **`PeerReadServer`** answers peers from a node's local stores, read-only,
  under backpressure and a serving gate. A peer never forwards a question.
- **`Node`**: `config.peerReads` and `deps.connectPeer` turn it on;
  `node.servePeer(socket)` serves a peer in every role; sources resolve to
  addresses through `NetworkManager.resolvePeerAddress`, never to the hub.
- **Bounded failure.** A peer that times out, refuses or breaks off is skipped
  for `downMs`; a connection that ends mid-read ends the read at once; a blob
  stream that loses its peer finishes from the hub.
- **Tested over real Socket.IO**: a hub and up to six clients with their own
  ports (`test/peer-reads-mesh.spec.ts`) — sender reachable, refusing, silent,
  unknown or without the data; read-only serving; large blobs; a sender leaving
  mid-stream; every node writing in turn and all at once; a reconnect.

### CLAUDE.md keeps this repo's own rules

- The rules every rljson repo shares (coverage, pinning, docs, releases,
  reviews) come with the rljson DNA: `doc/guides/rljson-guide.md` and
  `doc/guides/for-ai/rljson-review-guide.md`. `CLAUDE.md` no longer repeats
  them and no longer describes the old `gg one` workflow.

## [0.0.79]

### Developed in gg tickets

- **Developed in gg tickets.** The rljson DNA (`@rljson/dna-rljson`) is raised to gg's current workflow: the `/gg-*` skills, the development guide and the quick check.
- **Pull requests are checked by the quick check** (`gg one did commit`: every commit went through gg's local lint, tests and coverage). `Build and Test` runs on `main` after the merge.
- **No `pnpm.overrides` in `package.json`.** The 7 `@rljson` pins are gone, the remaining override moved to `pnpm-workspace.yaml`: pnpm 10 ignores the overrides gg writes to link a ticket's sibling checkouts while `package.json` has any.
- **Dependencies raised to their newest versions** (TypeScript 6 among them).

## [0.0.78]

### One hub per site, whoever restarts

`@rljson/network` 0.0.25. A node that rejoined a two-node site alone could
stay a second hub for good, and a hub that restarted alone could leave its
site with none, because its peers went on electing with the start time of the
process that was gone. 0.0.25 announces a restarted peer again, probes it where
it is now, signs its one-shot probes, and adds `probing.listen: false` for
hosts that keep their own server on the hub port of every node. Nothing in
this package changes; its suite runs against 0.0.25.

### gg's generated version test runs

`gg one do publish` writes a version file under `src/` together with a
keep-in-sync test named `*_version.test.ts`. vitest ran only `*.spec.ts`, so
that test never ran, the version file stayed uncovered, and the coverage gate
failed the release PR — as it did for `@rljson/network` 0.0.25. The include
now takes `*.test.ts` too.

### Releases go through gg

**What changed for contributors.** The CI no longer publishes:
`.github/workflows/publish.yml` is disabled, and a release happens only when
the owner runs `gg one do publish`, which merges first and uploads only what
`main` holds (`--merge-only` merges without a release). CLAUDE.md describes
the whole workflow through gg — `gg one do create ticket`, `gg one do
commit`, `gg one do push`, `gg one do publish`. The scripts gg replaces —
`create-branch.js`, `push-branch.js`, `wait-for-pr.js`, `publish-to-npm.js`,
`add-version-tag.js` — are removed.

**What was wrong.** The section that collected every release up to 0.0.68
was still headed `## [Unreleased]`, although everything in it shipped long
ago, and this entry adds a real `## [Unreleased]` above it. It is headed by
the releases it describes now.

## [0.0.77]

### A hub that takes office later stamps after what the fleet has seen

The epoch is taken when the server is constructed, and a node can start its
server long before it becomes hub — the One Client starts one on every node
at boot. Such a node stamped in an epoch older than the stamps it had heard
as a client, so its new refs could order before the ones the previous hub
relayed.

- **Added** `server.raiseStampEpoch(minEpoch)`: called when the node takes
  office, with the highest epoch it heard, the server continues above it and
  writes the new epoch to `stateFile`. It returns the epoch now in use, or
  `undefined` on a server that does not stamp, and changes nothing when the
  server already stamps above `minEpoch`.
- A carried stamp moves the server by the same rule as before; both now go
  through one method.

## [0.0.76]

### One order for the fleet, from no clock

**What now works that did not.** A hub can order the refs it relays without
asking any clock. With `ServerOptions.stamp`, every relayed ref gets a
`RefStamp` — `(domain, epoch, hub, n)` from `@rljson/rljson`, compared with
`compareRefStamp`. The first stamping hub that relays a ref sets it, and no
later one replaces it, so a ref that crosses a bridge keeps one stamp.

- **Every receiver hears it**, on the forwarded payload. So do the ref log (and
  with it every gap-fill), the `onRefArrived` context, the bootstrap and the
  state beacon.
- **The sender is told** on `${route}:stamp` (`StampPayload` `{ r, stamp }`),
  because the fan-out skips it. It is told again when it announces a ref the
  hub already relayed: the duplicate is not forwarded, but a sender announces
  again exactly when it lacks the stamp.
- **The epoch** is one more than the higher of the epoch in `stateFile` and
  `minEpoch`, written at construction, so a restart takes the next one. A
  carried stamp of this domain from this epoch or a later one moves the hub
  above it. A `stateFile` that cannot be written fails the construction: an old
  epoch would hand out duplicate stamps.
- **Off by default.** Without `stamp` the server relays exactly as before. It
  passes a carried stamp on unchanged and sends no `:stamp` notice.
- **Added** `ServerOptions.stamp` and the `StampOptions` type.

### Dependencies

`@rljson/rljson` 0.0.86, `@rljson/io` 0.0.85, `@rljson/db` 0.1.1,
`@rljson/network` 0.0.24.

## [0.0.75]

### The client gets the hub's brake (ONE-441)

**What now works that did not.** A `Client` bounds what serving the hub costs
its own machine. The hub pulls from a client's local stores through the
upstream bridges — `IoPeerBridge` on `ioUp`, `BsPeerBridge` on `bsUp` — and
both are now wrapped with `withBackpressure` and share **one** `ServeGate`, the
same construction the hub uses on `ioDown`/`bsDown`. New `ClientOptions`:
`maxConcurrentServes` (default 4, the hub's own) and `backpressure`. A wait is
logged on `Client.Io` / `Client.Bs` as `Hub throttled`, with what was serving
and what was queued.

**What was wrong.** The hub has bounded its serving since ten concurrent
backfills peaked it at ~10 GB; the client had nothing. Every request the hub
sent up ran at once, each materialising its rows in a workstation's heap. That
was harmless only as long as the hub did not pull hard — and the hub's own gate
is exactly what lets it pull harder. Without this, a relieved hub would have
moved its peak onto a workplace.

**Measured** in `test/client-backpressure.spec.ts`: ten simultaneous hub reads
against a client with a limit of 2 peak at 2 and are all answered; the control
without a real limit peaks at 10. Without the change, three of the four tests
fail.

**No change in `@rljson/io` or `@rljson/bs`.** The bridges stay as they are;
the brake sits in front of them, in this package, where the hub's already is.

**A switch an application can reach: `SL_CLIENT_MAX_SERVES`.** An application
embeds `Client` in several places and none of them passes
`maxConcurrentServes`, so every workstation would have sat at 4 after the
release with no way to change it short of a new build. When the option is
omitted the limit now comes from `SL_CLIENT_MAX_SERVES` (a positive whole
number), else 4; an explicit option still wins. Exported as `clientMaxServes`.

## [0.0.71]

### Changed

- **`@rljson/db` lifted to 0.0.48**, which bounds the RATE of gap-fill requests
  where 0.0.70 bounded their SIZE. Each half is sufficient on its own to survive
  the storm that killed the cloud EventHub; together a reconnect costs a couple
  of 25 kB messages instead of 858 x 150 kB.
- **Every `@rljson` dependency is mirrored in `pnpm.overrides`.** Only `rljson`
  was pinned there, so a dependent's own exact pin decided what actually got
  installed for everything else — the arrangement that left `@rljson/fs-agent`
  serving blobs through a nested `bs` 0.0.26 while its manifest said 0.0.27.
  `@rljson/dna-rljson` is deliberately NOT in the list: an override pins one
  exact version for the whole tree, which is right for packages that pin each
  other exactly and wrong for a `^`-ranged dev tool whose range the manifest
  leaves open on purpose.

## [0.0.70]

### A gap-fill response no longer arrives as one oversized packet

On 2026-09-29 the cloud EventHub died nine minutes after a deploy: **858
oversized `JSON.stringify` calls in 18.2 seconds**, heap to 990 MB,
`FATAL ERROR: Reached heap limit`, inside socket.io's **outbound** packet
encoder. It began four seconds after a second hub joined a route that already
had one.

The serving gate added in 0.0.69 cannot reach that: `withBackpressure` wraps
`socket.on` — inbound handlers — and this is `socket.emit` going out. So the
size of what is emitted is the only thing left to bound.

`_registerGapFillListener` answered every request with `_refLog.filter(...)` in a
single message. Measured, not assumed:

| ref log | predecessors/entry | wire size |
| --- | --- | --- |
| 500 | 0 | 62 kB |
| 1000 | 0 | **124 kB** |
| 500 | 1 | **77 kB** |
| 1000 | 1 | **154 kB** |
| 1000 | 3 | **203 kB** |

1000 is `refLogSize`'s default, so that is the steady state of any long-lived
hub, not a pathological case. socket.io stringifies every packet once per
receiver, so one answer of that size is a 150 kB string built synchronously on
the event loop.

- **Added** `GAP_FILL_BATCH_SIZE` (200). The whole answer still goes out; no
  single `emit` carries all of it. One message now weighs 25-30 kB.
- Batching rather than paging, deliberately: the receiver reads `res.refs` and
  processes each entry independently, so N smaller responses are already
  indistinguishable from one large one to every client that exists. A cursor
  would need both ends to agree; a plain cap would silently drop the newest
  refs, which is the mistake the EventHub's own replay documents having made.
- An empty log still gets exactly one answer, so a client that asked is never
  left waiting on a message that never comes.

The tests measure the wire bytes of each packet rather than trusting the shape,
and assert that every ref still arrives in sequence — losing the newest half of
a hub's history is the failure mode a bound invites.

### Still open, in `@rljson/db`

`_registerGapFillHandler` calls `_processIncoming(p)` for every ref in a
response, with `fromBootstrap` defaulting to false — so a gap-filled ref is
treated as a live announcement and can itself trigger another `gapFillReq`. The
bootstrap handler passes `fromBootstrap = true` specifically to prevent that;
gap-fill never did. That is the amplifier which turned a handful of reconnect
gaps into 858 responses, and it is a separate change in a separate package.

## [0.0.69]

### Blob serving is bounded

`_refreshServers` gated `ioDown` with `withBackpressure` and handed `bsDown` to
the blob server raw, two lines apart. Rows were bounded from the day the gate
existed; blobs — the channel that moves the largest payloads in the system — went
out beside them with no limit at all, and the asymmetry is invisible at a glance
because both lines sit together.

Measured on the cloud EventHub on 2026-09-29: 136 MB resident while idle,
1 194 MB nine seconds later, of which 487 MB was ArrayBuffers that never fell.
The process died of `Ineffective mark-compacts`, full collections reclaiming
1.5 MB of 1020 MB — none of it garbage, all of it work in flight.

- `bsDown` is now wrapped with `withBackpressure`, sharing the **same**
  `ServeGate` as `ioDown`. One gate deliberately: the memory that kills a hub is
  the total of what it is materialising, and rows and blobs come out of one heap,
  so `maxConcurrentServes` now means what it says — how many serves this process
  runs at once, of any kind.
- Throttling on the blob channel logs as `Server.Bs`.
- `removeSocket` unregisters the wrapper rather than the raw socket, so the blob
  CRUD listeners actually come off — the same bug the io side had.

Pairs with `@rljson/bs` 0.0.27, where a blob read becomes a series of ranged
pulls. Each pull passes this gate on its own, so the bound is now chunk-sized
rather than blob-sized.

## [0.0.68] and earlier — released before every version had a heading

### Changed

- **Dependencies lifted to the current releases**: `db` 0.0.47 (which carries
  the gap-fill fix), `io` 0.0.80, `rljson` 0.0.83 — the set the newest `io`
  itself declares. The `rljson` override moves with the dependency, so `bs`,
  which still declares 0.0.81, does not put a second copy in the tree.

### Changed

- **`@rljson` dependencies lifted to the published releases**: `db` 0.0.45,
  `io` 0.0.79, `network` 0.0.23. `db` and `io` move together — `db` declares
  `io` itself, so lifting only one leaves a package running against a version
  it never declared. `network` 0.0.20 was simply stale: the consuming app has
  been pinning 0.0.23 through its overrides for some time, so the server's own
  declaration described a stack nobody ran.

### Added
- **The heartbeat carries the ancestry of the state it announces** (`p`, ONE-446).
  The server records the predecessors a ref's producer declared, alongside its
  origin, and every bootstrap / heartbeat announcement includes them when there
  were any. A client that lost a message needs them to tell "the hub is ahead
  of me" from "the hub holds a state I already left" — refs are content hashes,
  so both look like a ref it has seen before. Cleared when a later ref declares
  none; never set for a seeded ref, whose announcement is unchanged.
- **State beacon** (`stateBeaconMs`, event name `stateBeaconEvent` from `@rljson/db`, ONE-446). The hub's
  state, sent periodically on `${route}:state` — an event the connector does
  not listen to, so nothing is applied because of it. It lets a client notice
  that it disagrees with the hub for good, without the side effects that made
  a periodic bootstrap heartbeat net-harmful. Off by default.

## [0.0.14] — 2026-03-20

### Fixed
- **Split-brain prevention**: Node now listens to `hub-changed` events from NetworkManager. When the hub changes but the node's role stays `client`, the node tears down the old connection and reconnects to the new hub. Previously, only `role-changed` was handled, so clients would remain connected to the old (stale) hub — causing split-brain where two nodes simultaneously acted as hub.
- **Socket disconnect on teardown**: `_tearDownCurrentRole()` now calls `disconnect()` on the client socket before clearing the reference. Previously, setting `_clientSocket = undefined` without disconnecting left orphaned Socket.IO connections that kept auto-reconnecting to the old hub.

### Added
- 3 new tests for hub-changed reconnect behavior (49 total Node tests)

### Validated
- E2E Reports 18 & 19: **38/41 passed, 0 failures, 3 skipped** (suite timeout) on 4-node Windows test lab (Node v24.14.0)
- Previous Report 17 showed 23/41 passed with split-brain (two simultaneous hubs) — now fully resolved

## [0.0.13]

### Added
- `Node` class for self-organizing topology (Epic 5.1–5.5)
- Hub/client role transitions driven by `@rljson/network` peer discovery
- Data preservation across role transitions — `IoMem`/`BsMem` owned by Node, reused across hub↔client switches
- Hub migration: data written as hub survives transition to client and back
- Injectable transport factories (`CreateHubTransport`/`CreateClientTransport`)
- Node events: `ready`, `role-changed`, `stopped`
- Agent lifecycle via `createAgent` factory — called on every `ready`, stopped on next transition or `node.stop()`
- `ReadyContext` passed to `ready` event with `role`, `client`, `server`, `socket`
- `node.socket` getter for client-side socket access
- Serialized role transitions — prevents race conditions between teardown and setup
- Error resilience at system boundaries: `createAgent`, `agentHandle.stop()`, and transport factories catch and log errors without crashing the node
- 46 behavioral tests covering lifecycle, role transitions, two-node integration, hub migration, agent lifecycle, error resilience, and edge cases

## [0.0.1]

Initial commit.
