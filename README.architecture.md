<!--
@license
Copyright (c) 2025 Rljson

Use of this source code is governed by terms that can be
found in the LICENSE file in the root of this package.
-->

# Architecture

## Overview

The `@rljson/server` package implements a distributed, local-first data architecture that enables multiple clients to share data through a central server while maintaining local storage priority. The system uses a multi-layer approach where local data always takes precedence over server data.

### System map (ASCII)

```text
     [ Client A ]                     [ Client B ]
  ┌────────────────┐               ┌────────────────┐
  │  IoMulti       │               │  IoMulti       │
  │  BsMulti       │               │  BsMulti       │
  │  (local first) │               │  (local first) │
  └───────┬────────┘               └────────┬───────┘
    │  IoPeer/BsPeer (pull from server) │
    │                                   │
  ┌───────▼────────┐   multicast refs   ┌──────▼────────┐
  │    Server      │◄──────────────────►│    Server     │
  │  IoMulti       │                    │  BsMulti      │
  │  (local+peers) │                    │  (local+peers)│
  └───────┬────────┘                    └────────┬──────┘
    │  IoPeerBridge/BsPeerBridge (pull to clients)
    │
  ┌───────▼────────┐
  │ Client C (etc) │
  └────────────────┘
```

- **Refs broadcast**: Clients emit hashes; server multicasts to others.
- **Data pulls**: Readers query by ref; multis cascade local ➜ server ➜ peers.
- **No push of payloads**: Only hashes traverse sockets by default.

### Request flow (pull by reference)

```text
Client B: db.get(route, {_hash: ref})
    ↓ priority walk
1) Local Io (miss)
2) IoPeer → Server IoMulti
       a) Server Local Io (miss?)
       b) IoPeer[Client A] (hit)
    ↑ data flows back A → Server → B
```

### Layer cheat sheet

- **Priority 1**: Local Io/Bs (read+write)
- **Priority 2+**: Peers (read-only), ordered insertion
- **Servers**: IoServer/BsServer expose multis to clients
- **Bridges**: IoPeerBridge/BsPeerBridge let server pull from clients
- **Peers**: IoPeer/BsPeer let clients pull from server

### Socket namespace separation (why)

- **Isolation of channels**: Io (tables) and Bs (blobs) have different payload shapes and backpressure behavior. Separate namespaces prevent cross-talk and let us tune each channel independently.
- **Avoid coupling and event collisions**: Socket.IO treats event names within a namespace; isolating `io` and `bs` avoids accidental handler overlap and makes tracing simpler.
- **Directional clarity**: We split up/down per layer (`ioUp/ioDown`, `bsUp/bsDown`) so bridges can enforce read-only vs. read/write roles and keep the API symmetrical for server and client wiring.
- **Transport flexibility**: In environments that support multiple transports or QoS settings, namespaces can be mapped to different priorities or even different sockets without changing higher-level code.

In default setups you can reuse a single socket for all four channels; the code normalizes that into a bundle. When you need stricter isolation (e.g., large blob streams vs. small Io refs), use distinct namespaces/sockets to avoid head-of-line blocking and to keep logging/metrics per channel.

#### Connector channel duplexing (split namespaces)

The sync `Connector` uses a **single** `Socket` for both directions: it _emits_ refs/acks/gap-fill upstream and _listens_ for refs/acks/bootstrap downstream. The `Server`, however, receives a client's refs on that client's `ioUp` namespace and fans forwarded refs + bootstrap back out on the client's **`ioDown`** namespace.

With a single multiplexed socket (`ioUp === ioDown`) this is transparent. When the namespaces are genuinely split (e.g. an EventHub exposing four Socket.IO namespaces per client), binding the Connector to `ioUp` alone would make it listen on the wrong channel and never see the server's downstream traffic. `Client` therefore wires the Connector through `connectorDuplexSocket(ioUp, ioDown)`, which routes `emit` upstream and `on`/`off`/`removeAllListeners` downstream. The adapter returns the socket unchanged when `ioUp === ioDown`, so single-socket setups are entirely unaffected.

### Design Pillars

- **Local-first reads, local-only writes**: All mutations stay on the caller; reads walk the priority ladder (local first, then peers through the server).
- **Pull by reference**: References (hashes) travel over the wire; data is fetched on-demand through `IoMulti`/`BsMulti`.
- **Server as proxy/aggregator**: The server multicasts refs and aggregates peers but does not duplicate client data unless explicitly imported there.
- **Unified surface area**: Public APIs expose merged multis (`Client.io/bs`, `Server.io/bs`) so callers never assemble peer lists manually.

## Core Components

### 0. Node (the whole of a node)

`Node` is the same on every machine, whatever its role:

```text
┌──────────────────────────── Node ─────────────────────────────┐
│ NetworkManager   discovery, election, resolvePeerAddress       │
│                                                                │
│ port (PortTransport) ── open in every role, probe target       │
│   ├─ route client  (treeKeys)        → hub service, while hub  │
│   └─ peer          (treeKeys, peerRead) → member of the route  │
│                                                                │
│ hub service (HubRoutes)   one Server per route, on demand      │
│                                                                │
│ members (RouteMember)     per route this node takes part in    │
│   ├─ ClientRoute   in process: Client + agent + PeerReadServer │
│   └─ WorkerRoute   in a worker: peers served via ChannelSocket │
└────────────────────────────────────────────────────────────────┘
```

1. **The hub service never moves.** Every node runs it on its port from the
   start; the gate (`PortTransport.accept`) lets route clients in only while
   the network says this node is hub. A client that dials a node that is not
   hub gets a connect error and retries, rather than syncing with nobody.
2. **Members follow the hub.** On a role, hub or topology change — after
   `reconnectDelayMs`, one move at a time — every member stops and starts on
   the elected hub's address: `127.0.0.1:<port>` while this node is hub. A
   member whose start fails is started again after `retryMs` — unless the
   hub refused its sync group subscription (see Sync groups); a drift check
   (`driftCheckMs`) catches a missed event; a move to a hub that moved on is
   aborted, members still connecting give up at once.
3. **The store owner serves.** A peer connection goes to the member of its
   route, which answers from its own local stores. A `WorkerRoute`'s stores
   live in the worker, so the parent's `PeerReadServer` reads them over the
   worker's channel (`ChannelSocket`, `IoPeer`/`BsPeer`) — never through a
   second opening of the worker's database.
4. **The hub knows who is connected.** Every client says hello with its node
   id (`peerReadEvents.hello`; the hub also asks with `who`). The hub names
   that node as `src` on relayed refs, and its self-check counts only other
   nodes — its own members connect over loopback.
5. **Hooks for the app.** `role-changed` (raise stamps on taking office),
   `hub-changed` (members moved), `ready`, `stopped`; `hubRoutes.server(treeKey)`
   gives the route's `Server` (its own stores, peer-store attachment) to a
   bridge.

#### Sync groups

A sync group is a set of clients that share a route's data with each other
and with nobody else.

```text
port check — PortTransport.acceptVerdicts(check) if the transport has it,
             else PortTransport.accept(check) with the synchronous part only
  peer                         → true (not checked)
  not hub                      → false
  no syncGroups configured     → true, or { allowed: false, 'sync groups are not enabled' }
  syncGroups configured        → no group / no subject / not one route → refused
                                 else authorizeSubscription(subject, syncGroupId, treeKey)
                                 (accept only: true here, asked on arrival)
                │ allowed
                ▼
on arrival: the same check again, awaited for a sync group connection
                │ allowed
                ▼
HubRoutes.addSocket(socket, [treeKey], { syncGroupId, subject })
  └─ server (syncGroupId, treeKey) ── stores from syncGroups.createStores,
       │                               ServerOptions.syncGroupId
       └─ IoServer on server.db.ioFor({ peer, subject })
```

1. **One server per sync group and route, never a filter inside a server.**
   `tenantId` filters the multicast inside one `Server`, but the server's
   other state is shared across its clients: the gap fill replays the whole
   ref log, the heads behind bootstrap, heartbeat and beacon are one map, the
   ACK counts every client, and a read cascades through every client's
   `IoPeer` in `_ioMulti`. A sync group therefore gets a `Server` of its own
   for each route (`HubRoutes`, keyed by sync group and tree key), with
   stores from `SyncGroupsConfig.createStores(treeKey, syncGroupId)` —
   `HubRoutesOptions.createSyncGroupStores` for a hub on its own. That
   factory is required in sync group mode, and the hub's own
   `createStores(treeKey)` is never asked for a server of a sync group: a
   factory that does not know sync groups would hand every sync group of a
   route the same stores without a word. The legacy map and the `tenantId`
   path stay as they were.
2. **The verdict travels with the refusal.** `PortTransport.accept` keeps
   its boolean check, so a transport written before sync groups still
   compiles and works; it gets the synchronous part of the check only. A
   transport with the optional `acceptVerdicts` gets the full `PortCheck`:
   a boolean outside of sync groups, a `PortVerdict { allowed, reason? }`,
   possibly a promise, for sync group connections. It awaits the verdict and
   refuses in the handshake with the reason in its connect error, marked so
   the connecting side throws `SubscriptionRefusedError`. The node decides
   again when a connection arrives — always for a transport with `accept`
   only; a refusal there, and every cut of `recheckSubscriptions()`, sends
   `syncGroupEvents.refused` with the reason before the disconnect.
3. **Members subscribe one connection per sync group.** `RouteMember.syncGroup`
   carries `{ syncGroupId, subject }` into the member context and the
   `connectHub` options; the node keys members by `Node.memberKey(treeKey,
   syncGroupId)`, so one node can take part in a route in several sync
   groups. A member's peer reads name its sync group, so a peer reaches the
   member of the same sync group.
   **A refused member waits.** A start that the hub refused — in the
   handshake (`member.start` rejects with `SubscriptionRefusedError`) or on
   the connection the start opened (`syncGroupEvents.refused` arrived before
   the start failed) — emits `sync-group-refused` and is not retried after
   `retryMs`: every retry would ask `authorizeSubscription` again, for as
   long as the node runs, and be refused again. The member starts again on
   the next hub change, or on `node.restartMember()`. Ordinary connect
   errors are retried as before.
4. **Recheck.** The node keeps every sync group connection with its subject
   from the moment it arrives — before the arrival check and the hub's
   `addSocket`, the two awaits of its setup — and drops it on its
   `disconnect` (one already disconnected at once: Socket.IO does not replay
   it). `recheckSubscriptions()` asks `authorizeSubscription` for all of
   them in parallel, then takes the refused ones out in one step, removes
   those already on their server (`HubRoutes.removeSocket`), sends the
   refusal and disconnects them. After each await the setup looks whether
   it is still kept; a connection cut or disconnected meanwhile stops there
   and, if the hub had added it, is taken off its server. So a revocation
   cannot slip between the arrival check and the recheck.
5. **The check sees the route.** `authorizeSubscription` gets the tree key
   as its third argument, so an app can refuse routes it does not serve: a
   subject cannot make the hub create servers for invented routes.

**Open (not in this package yet) — sync groups are not access control yet.**
They separate the hub's servers; they do not keep anybody from reading:

- Peer reads are not checked: `servePeer` answers in every role and state,
  so whoever reaches a node's port reads any member's local stores with
  `peerRead: true`, a tree key and a `syncGroupId` — in sync group mode as
  well.
- The subject is not verified: the node trusts what the handshake carries.
  The transport has to verify it, e.g. as a signed token.
- One connection subscribes to one sync group; bundling several sync groups
  into one connection is not supported.
- Connections are not measured per sync group or subject.
- The servers of a sync group live until the hub service is torn down; a
  sync group without connections is not released. Refusing unknown routes
  in `authorizeSubscription` bounds them; releasing them is still open.
- A revocation takes effect when the app calls `recheckSubscriptions()`,
  not by itself.

`ChannelSocket` is an `@rljson/io` `Socket` over a message channel — a child
process, `process` in the child, a worker port. Events with a callback are
acknowledged, `Uint8Array`s arrive as Buffers (spawn with
`serialization: 'advanced'`), a tag keeps several sockets and other traffic
apart on one channel.

### 1. Client

The `Client` class provides a unified interface for data access by combining local storage with server storage.

**Key Responsibilities:**

- Manage local Io (data tables) and Bs (blob storage)
- Create bidirectional communication with server
- Merge local and server data layers into single interfaces (IoMulti, BsMulti)

**Data Flow Architecture:**

```text
┌─────────────────────────────────────────┐
│           Client Instance               │
├─────────────────────────────────────────┤
│                                         │
│  ┌───────────────────────────────────┐ │
│  │       IoMulti (Priority)          │ │
│  ├───────────────────────────────────┤ │
│  │ 1. Local Io    (read/write/dump) │ │  ← Priority 1: Local First
│  │ 2. IoPeer      (read only)        │ │  ← Priority 2: Server Read
│  └───────────────────────────────────┘ │
│           ▲              ▲              │
│           │              │              │
│    IoPeerBridge     IoPeer              │
│    (upstream)      (downstream)         │
│           │              │              │
└───────────┼──────────────┼──────────────┘
            │              │
            ▼              ▼
    ┌───────────────────────────┐
    │     Socket to Server      │
    └───────────────────────────┘
```

**Upstream (Client → Server):**

- `IoPeerBridge`: Exposes client's local Io to server for reading
- `BsPeerBridge`: Exposes client's local Bs to server for reading
- Server can pull data from connected clients

**Downstream (Server → Client):**

- `IoPeer`: Allows client to read from server's Io
- `BsPeer`: Allows client to read from server's Bs
- Client can pull data from server

### 2. Server

The `Server` class acts as a central coordination point that:

- Manages connections to multiple clients
- Aggregates data from all clients into unified interfaces
- Broadcasts notifications between clients
- Provides read access to its own local storage

**Relay mode (`disableLocalCache: true`):** When the `disableLocalCache` option is set, the server omits the local IoMem/BsMem from its IoMulti/BsMulti stacks. In this mode the server reads all data exclusively from connected client peers, acting as a pure relay without caching any data locally. This is useful for memory-constrained deployments where the server should not retain copies of client data.

**Stamping (`stamp`):** With `ServerOptions.stamp`, a `RefStamper` gives each relayed ref a `RefStamp` `(domain, epoch, hub, n)` before anything else sees the ref, so the `onRefArrived` hook, the ref log (and with it every gap-fill), the forwarded payloads, the bootstrap and the state beacon carry the same one. A payload that arrives with a stamp keeps it, and a ref relayed again keeps the stamp it got while the stamper remembers it (`REF_STAMPER_MEMORY`, 10 000 refs). The fan-out skips the sender, so the server tells it on `${route}:stamp` — also when it suppresses a duplicate announcement, unless the payload is its own forward (`__origin`). The epoch is one more than the higher of the epoch in `stateFile` and `minEpoch`, written at construction; a carried stamp of this domain from the same epoch or a later one moves the stamper above it and restarts `n`. `raiseStampEpoch(minEpoch)` applies the same rule to an epoch the node heard as a client, for a server started before its node took office. Without `stamp`, a carried stamp is passed on unchanged and no `:stamp` notice is sent.

**Data Flow Architecture:**

```text
┌────────────────────────────────────────────────────┐
│              Server Instance                       │
├────────────────────────────────────────────────────┤
│                                                    │
│  ┌──────────────────────────────────────────────┐ │
│  │       IoMulti (Priority)                     │ │
│  ├──────────────────────────────────────────────┤ │
│  │ 1. Local Io         (read/write/dump)       │ │  ← Priority 1
│  │ 2. IoPeer[Client A] (read only)             │ │  ← Priority 2
│  │ 3. IoPeer[Client B] (read only)             │ │  ← Priority 2
│  │ 4. IoPeer[Client C] (read only)             │ │  ← Priority 2
│  └──────────────────────────────────────────────┘ │
│           │                                        │
│           ▼                                        │
│  ┌──────────────────────────────────────────────┐ │
│  │  server.db (Db over IoMulti, DbEvents hooks) │ │
│  │  IoServer per client: db.ioFor({ peer })     │ │
│  └──────────────────────────────────────────────┘ │
│                                                    │
│  Connected Clients:                                │
│  ┌──────────────────────────────────────────────┐ │
│  │ Client A → IoPeer A, Socket A                │ │
│  │ Client B → IoPeer B, Socket B                │ │
│  │ Client C → IoPeer C, Socket C                │ │
│  └──────────────────────────────────────────────┘ │
└────────────────────────────────────────────────────┘
```

**Lifecycle and controls:**

- `addSocket()` attaches a stable `__clientId`, builds `IoPeer`/`BsPeer` (guarded by `peerInitTimeoutMs`), queues them, rebuilds multis once, refreshes servers in a batch, and registers an auto-disconnect handler.
- `removeSocket(clientId)` removes a client’s listeners and peers, rebuilds multis, and re-establishes multicast for remaining clients.
- `tearDown()` stops the eviction timer, removes all listeners/disconnect handlers, clears clients, closes IoMulti, and resets all internal state.
- Multicast uses `__origin` markers plus a **two-generation ref set** (`_multicastedRefsCurrent` / `_multicastedRefsPrevious`) to avoid echo loops and duplicate ref forwarding. Refs are evicted on a configurable interval (`refEvictionIntervalMs`, default 60 s) to prevent unbounded memory growth.
- Pending sockets are refreshed together so multiple joins trigger a single multi rebuild.
- Clients are served through `server.db`, a `Db` of `@rljson/db` over a live view of the current `IoMulti`. Each client gets its own `IoServer` on `db.ioFor({ peer: clientId })` — `{ peer, subject }` for a client added with a subject (`addSocket(socket, { subject })`) — so the hooks of `server.db.events` (`ServerOptions.events`) see every read and write of a client and know which client it is. The view follows every multi rebuild, so the `Db` and the `IoServer`s are never re-pointed. The hub's own reads and writes (`server.io`, `server.ownIo`) bypass the hooks.
- All lifecycle events, errors, and traffic are logged via the injected `ServerLogger` (defaults to `NoopLogger`).
- Traffic logging captures inbound refs from clients and outbound multicasts with `from`/`to` client IDs.
- Disconnected sockets are auto-detected: a `'disconnect'` listener triggers `removeSocket()`, cleaning up dead peers and rebuilding multis.

### 3. Multi-Layer Priority System

Both Client and Server use `IoMulti` and `BsMulti` to merge multiple data sources:

**Priority Rules:**

- **Priority 1 (Local)**: Read/Write/Dump enabled, always checked first
- **Priority 2 (Peer)**: Read-only, fallback when data not found locally

**Example Flow:**

```text
Client A reads table "cars":
1. Check local IoMem (priority 1) → Not found
2. Check IoPeer to server (priority 2) → Found!
3. Return data from server

Client A writes to table "cars":
1. Write to local IoMem (priority 1) only
2. IoPeer is read-only, no write to server
3. Local data now takes precedence
```

### 3a. Peer reads (the hub as fallback, not as the only source)

Without peer reads the hub serves every byte: a client pulls an announced
ref's data from the hub, and the hub pulls it from whoever has it. With peer
reads a client asks the node that sent the ref first.

```text
                 ┌──────── hub ────────┐
   ref ──────────►  relays { r, src }  ├──────────► B
   (from A)      └─────────▲───────────┘            │
                           │ 3. fallback: full      │ 2. peer read, one hop,
                           │    cascade             │    bounded (timeoutMs)
                           │                        ▼
                           └──────────────────────  A (PeerReadServer:
                                                       local stores only)
```

| Part             | Where      | Role                                                                     |
| ---------------- | ---------- | ------------------------------------------------------------------------ |
| hello            | Client→hub | `peerReadEvents.hello` with the node id, on connect and every reconnect  |
| `src`            | hub        | set on every relayed ref from a known connection; a sender's own is removed |
| `holders`        | hub        | per route and tenant: node → head → newest ref of that head it holds; each payload names its own head's |
| `held`           | Client→hub | sent once `MissingRows` finds every row under a received ref locally (`HeldReporter`) |
| `PeerReads`      | client     | sources in order (senders, holders, site), small reads race, bulk reads spread within bounds |
| `PeerFirstIo/Bs` | client     | wrap the hub's Io/Bs inside its multi slot: peers first, then the hub     |
| `PeerReadServer` | every node | serves the local Io/Bs read-only via `IoServer`/`BsServer`, gated          |
| `Node`           | every node | `servePeer` in every role; resolves a source to an address via network   |

Three rules carry the design:

1. **The peers live inside the hub's slot.** `IoMulti` judges an absence by
   whether any member failed: a fetch by hash that found nothing while a
   member threw is reported as an error, not as "not found". A peer member of
   its own would turn every slow peer into such a failure. Inside the hub's
   slot a peer can only make a read faster — its failure is invisible, and the
   hub's answer is returned unchanged.
2. **A peer answers from its local stores only.** Serving a multi would let a
   question travel on from peer to peer; serving the local stores makes every
   request one hop, so nothing cascades and nothing floods.
3. **Only the hub names the source.** It knows which node a connection belongs
   to (the hello); a `src` or `holders` in an incoming payload is overwritten
   or removed.
4. **A block is sent once.** A bulk read — rows by hashes, a block — asks one
   peer at a time, the least busy, and waits for room rather than racing a
   second peer: racing a 4 MB block across two sources sends it twice. The
   hub's ref log keeps no `holders`: a gap-fill replays old payloads, and
   their holders would be stale.

Bounds: a read waits at most `timeoutMs` for the peers (blob chunks
`blobTimeoutMs`); a peer that times out, refuses or breaks off is skipped for
`downMs`, or until it sends a ref or the hub names it holder of the current
ref it did not hold before; a connection that ends mid-read ends the read at
once; a blob stream that loses its peer finishes from the hub at the same
offset.

### 4. BaseNode (shared helper)

`Client` and `Server` both extend `BaseNode`, which enforces an open local Io and provides Db helpers:

- `createTables()` seeds table definitions on the local Io (optionally with insert history).
- `import()` loads rljson payloads into the local Db, keeping writes local-first.
- A guard throws if the supplied local Io is not initialized/open, catching miswired setups early.

## Synchronization Patterns

### Overview: Pull-Based Reference Architecture

The system implements a **pull-based architecture** where data is retrieved on-demand using references (hashes). No data is automatically pushed between clients or to the server. Instead:

1. **Client stores data locally** (write to priority 1 layer)
2. **Client exposes data via IoPeerBridge/BsPeerBridge** (read-only upstream)
3. **Other clients retrieve data by reference** (pull from priority 2 layer)
4. **Server acts as proxy**, pulling from connected clients on-demand

### Key principle: references flow, data is pulled

```text
Reference Flow: Client A → Server → Client B
Data Flow:     Client A ← Server ← Client B (pulled on-demand)
```

### IoMulti and BsMulti Architecture

Both Client and Server use multi-layer storage to aggregate data from multiple sources:

**IoMulti (Data Tables):**

- Priority 1: Local Io (read/write/dump)
- Priority 2+: IoPeer instances (read-only) to other participants

**BsMulti (Blob Storage):**

- Priority 1: Local Bs (read/write)
- Priority 2+: BsPeer instances (read-only) to other blob stores

**Multi-Layer Query Flow:**

```text
Query: db.get(route, { _hash: "abc123" })
       │
       ▼
1. Check Local Io (priority 1)
   ├─ Found? → Return data ✓
   └─ Not found? → Continue to priority 2
       │
       ▼
2. Check IoPeer to Server (priority 2)
   ├─ Server checks its Local Io (priority 1)
   │  └─ Not found? → Continue to server's priority 2
   │      │
   │      ▼
   │  Server queries IoPeer[Client A] (server priority 2)
   │      └─ Found in Client A! → Return via chain ✓
   │
   └─ Data flows back: Client A → Server → Client B
```

## Data Synchronization Patterns

### Pattern 1: Io Data Sync (Regular Tables)

Io data represents regular relational tables (Cake, Cell, etc.) stored in the Io layer.

#### Scenario: Client A inserts data, Client B retrieves it

```text
┌──────────┐                  ┌──────────┐                  ┌──────────┐
│Client A  │                  │  Server  │                  │Client B  │
└────┬─────┘                  └────┬─────┘                  └────┬─────┘
     │                             │                             │
     │ 1. db.insert(route, data)   │                             │
     ├──────────────────────►      │                             │
     │    (writes to local Io)     │                             │
     │    Returns: [{ _hash }]     │                             │
     │                             │                             │
     │ 2. Broadcast ref to server  │                             │
     │    socket.emit(route, ref)  │                             │
     ├────────────────────────────►│                             │
     │                             │                             │
     │                             │ 3. Multicast ref to Client B│
     │                             ├─────────────────────────────►
     │                             │    (with __origin marker)   │
     │                             │                             │
     │                             │ 4. Client B: db.get(route, {_hash: ref})
     │                             │◄────────────────────────────┤
     │                             │                             │
     │ 5. Server pulls from A      │                             │
     │◄────────────────────────────┤                             │
     │    via IoPeerBridge         │                             │
     │                             │                             │
     │────────────────────────────►│                             │
     │    Returns data             │                             │
     │                             │                             │
     │                             │ 6. Server returns to B      │
     │                             ├─────────────────────────────►
     │                             │    Data pulled through chain│
```

**Implementation Details:**

```typescript
// Client A: Insert data (writes locally)
const insertResults = await dbA.insert(route, [cakeData]);
const dataRef = insertResults[0]._hash;

// Client A: Broadcast reference (optional for notifications)
clientA.socket.emit(route.flat, dataRef);

// Client B: Retrieve by reference (pulls data)
const result = await dbB.get(route, { _hash: dataRef });
// Query flows: Client B → IoPeer → Server → IoPeer[A] → Client A
// Data returns: Client A → Server → Client B
```

**Key Characteristics:**

- ✅ Data never leaves Client A's local storage
- ✅ Server does NOT store the data (acts as proxy)
- ✅ Client B pulls data on-demand via reference
- ✅ Works for: Cake tables, Cell tables, custom content types

### Pattern 2: Bs Data Sync (Blob Storage)

Bs data represents binary blobs (files, images, videos) stored in the Bs layer.

#### Scenario: Client A stores blob, Client B retrieves it

```text
┌──────────┐                  ┌──────────┐                  ┌──────────┐
│Client A  │                  │  Server  │                  │Client B  │
└────┬─────┘                  └────┬─────┘                  └────┬─────┘
     │                             │                             │
     │ 1. bsA.put(blob)            │                             │
     ├──────────────────────►      │                             │
     │    (writes to local Bs)     │                             │
     │    Returns: blobHash        │                             │
     │                             │                             │
     │ 2. Store ref in Io table    │                             │
     │    db.insert(route, {       │                             │
     │      blobRef: blobHash      │                             │
     │    })                       │                             │
     │                             │                             │
     │ 3. Client B gets ref        │                             │
     │                             │◄────────────────────────────┤
     │                             │    db.get(route, where)     │
     │                             │                             │
     │                             │ 4. Client B pulls blob      │
     │                             │◄────────────────────────────┤
     │                             │    bsB.get(blobHash)        │
     │                             │                             │
     │ 5. Server pulls from A      │                             │
     │◄────────────────────────────┤                             │
     │    via BsPeerBridge         │                             │
     │                             │                             │
     │────────────────────────────►│                             │
     │    Returns blob data        │                             │
     │                             │                             │
     │                             │ 6. Server returns to B      │
     │                             ├─────────────────────────────►
     │                             │    Blob data pulled through │
```

**Implementation Details:**

```typescript
// Client A: Store blob locally
const blobData = new Uint8Array([1, 2, 3, 4]);
const blobHash = await clientA.bs!.put(blobData);

// Client A: Store blob reference in Io table
await dbA.insert(route, [{
  fileName: "example.bin",
  blobRef: blobHash,
  size: blobData.length
}]);

// Client B: Retrieve blob reference from Io
const fileRecord = await dbB.get(route, { fileName: "example.bin" });
const blobHash = fileRecord.rljson.files._data[0].blobRef;

// Client B: Pull blob by hash
const blob = await clientB.bs!.get(blobHash);
// Query flows: Client B → BsPeer → Server → BsPeer[A] → Client A
// Blob returns: Client A → Server → Client B
```

**Key Characteristics:**

- ✅ Blobs stored separately from Io tables
- ✅ Io tables store blob references (hashes)
- ✅ BsMulti provides same priority-based access as IoMulti
- ✅ Hot-swapping: Downloaded blobs can be cached locally
- ✅ Deduplication: Same blob hash = same content

### Pattern 3: Tree Data Sync (Tree Structures)

Tree data represents hierarchical structures converted from JavaScript objects using `treeFromObject()`.

#### Scenario: Client A creates tree, Client B retrieves entire tree

```text
┌──────────┐                  ┌──────────┐                  ┌──────────┐
│Client A  │                  │  Server  │                  │Client B  │
└────┬─────┘                  └────┬─────┘                  └────┬─────┘
     │                             │                             │
     │ 1. Create tree from object  │                             │
     │    const trees =            │                             │
     │      treeFromObject({       │                             │
     │        x: 10,               │                             │
     │        y: { z: 20 }         │                             │
     │      })                     │                             │
     │                             │                             │
     │ 2. Import tree data         │                             │
     │    clientA.import({         │                             │
     │      treeName: {            │                             │
     │        _type: 'trees',      │                             │
     │        _data: trees         │                             │
     │      }                      │                             │
     │    })                       │                             │
     │    (writes to local Io)     │                             │
     │                             │                             │
     │ 3. Get root ref             │                             │
     │    rootHash =               │                             │
     │      trees[trees.length-1]  │                             │
     │        ._hash               │                             │
     │                             │                             │
     │ 4. Broadcast root ref       │                             │
     │    socket.emit(route,       │                             │
     │      rootHash)              │                             │
     ├────────────────────────────►│                             │
     │                             │                             │
     │                             │ 5. Multicast to Client B    │
     │                             ├─────────────────────────────►
     │                             │                             │
     │                             │ 6. Client B: get by root    │
     │                             │◄────────────────────────────┤
     │                             │    db.get(route, {          │
     │                             │      _hash: rootHash        │
     │                             │    })                       │
     │                             │                             │
     │ 7. Server pulls tree nodes  │                             │
     │◄────────────────────────────┤                             │
     │    via IoPeerBridge         │                             │
     │    (pulls ALL related nodes)│                             │
     │                             │                             │
     │────────────────────────────►│                             │
     │    Returns tree nodes[]     │                             │
     │                             │                             │
     │                             │ 8. Server returns to B      │
     │                             ├─────────────────────────────►
     │                             │    Full tree structure      │
```

**Implementation Details:**

```typescript
// Client A: Convert object to tree structure
const treeObject = { x: 10, y: { z: 20 } };
const trees = treeFromObject(treeObject);
// trees = [
//   { id: 'x', meta: { value: 10 }, ... },
//   { id: 'y', isParent: true, children: ['z'], ... },
//   { id: 'z', meta: { value: 20 }, ... },
//   { id: 'root', isParent: true, children: ['x', 'y'], ... }  ← Root
// ]

// Client A: Get root reference (last tree in array)
const rootTreeHash = trees[trees.length - 1]._hash;

// Client A: Create trees table and import
const treeCfg = createTreesTableCfg('myTree');
await clientA.createTables({ withInsertHistory: [treeCfg] });
await clientA.import({
  myTree: { _type: 'trees', _data: trees }
});

// Client B: Setup same table definition
await clientB.createTables({ withInsertHistory: [treeCfg] });

// Client B: Pull entire tree by root hash
const result = await dbB.get(Route.fromFlat('myTree'), {
  _hash: rootTreeHash
});
// Returns ALL tree nodes (x, y, z, root) in result.rljson.myTree._data
// Query flows: Client B → IoPeer → Server → IoPeer[A] → Client A
// Tree flows: Client A → Server → Client B (all related nodes)
```

**Key Characteristics:**

- ✅ `treeFromObject()` converts JS objects to Tree[] arrays
- ✅ Root node is LAST element in trees array
- ✅ Query by root hash returns ALL related nodes (entire subtree)
- ✅ Trees table uses `createTreesTableCfg()` configuration
- ✅ Pull pattern: Server does NOT store tree (proxies to Client A)
- ✅ Efficient: Single query retrieves complete tree structure

**Tree Structure Details:**

```typescript
interface Tree {
  id: string;              // Unique identifier
  _hash: string;           // Content hash (reference)
  isParent?: boolean;      // Has children?
  children?: string[];     // Child node IDs
  meta?: {
    value?: any;           // Leaf value (for non-parent nodes)
    [key: string]: any;    // Additional metadata
  };
}
```

## Data Distribution Patterns

### Pattern 1: Client-to-Client via Server (Pull Pattern)

When Client A creates/modifies data that other clients need to access:

```text
┌──────────┐                  ┌──────────┐                  ┌──────────┐
│Client A  │                  │  Server  │                  │Client B  │
└────┬─────┘                  └────┬─────┘                  └────┬─────┘
     │                             │                             │
     │ 1. insert(route, data)      │                             │
     ├──────────────────────►      │                             │
     │    (writes to local Io)     │                             │
     │                             │                             │
     │                             │ 2. Client B get(route, ref) │
     │                             │◄────────────────────────────┤
     │                             │    (via IoPeer)             │
     │                             │                             │
     │ 3. Server's IoMulti cascade │                             │
     │◄────────────────────────────┤                             │
     │    (automatic via priority) │                             │
     │    Reads from Client A      │                             │
     │    via IoPeerBridge         │                             │
     │                             │                             │
     │────────────────────────────►│                             │
     │    Returns data             │                             │
     │                             │                             │
     │                             ├─────────────────────────────►
     │                             │ 4. Data flows back to B     │
     │                             │    (Client A → Server → B)  │
```text

### Pattern 2: Notification Broadcasting

For real-time updates, the server multicasts references between clients:

```text
┌──────────┐                  ┌──────────┐                  ┌──────────┐
│Client A  │                  │  Server  │                  │Client B  │
└────┬─────┘                  └────┬─────┘                  └────┬─────┘
     │                             │                             │
     │ 1. socket.emit(route, ref)  │                             │
     ├──────────────────────►      │                             │
     │                             │                             │
     │                             │ 2. Multicast to others      │
     │                             │    (adds __origin marker)   │
     │                             ├─────────────────────────────►
     │                             │                             │
     │                             │                             │
     │                             │ 3. Client B receives ref    │
     │                             │    and can fetch data       │
```text

**Multicast Logic:**

- Server listens on route for all connected clients
- When Client A emits on route, server forwards to all OTHER clients
- `__origin` marker prevents infinite loops
- Deduplication via `_multicastedRefs` Set
- **References are broadcast, data is pulled on-demand**

### Pattern 4: Server as Data Proxy (Not Storage)

Important: The server does NOT store client data by default.

**Incorrect Pattern (Push):**

```typescript
// ❌ WRONG: Server should NOT import client data
await server.import(clientData);  // Server becomes storage layer
```

**Correct Pattern (Pull):**

```typescript
// ✅ CORRECT: Client stores, server proxies on-demand
await clientA.import(data);       // Client A stores locally
// Server reads from Client A via IoPeerBridge only when Client B requests it
const result = await dbB.get(route, { _hash: ref });
// Server pulls from Client A dynamically
```

**When Server SHOULD Store Data:**

- ✅ Shared configuration data all clients need
- ✅ Reference data (lookup tables, constants)
- ✅ Bootstrapping data for new clients
- ❌ NOT for client-specific operational data

### Pattern 5: Reference Passing Between Clients

The most efficient pattern for distributed access:

```text
1. Client A creates data → Returns references (hashes)
2. Client A broadcasts references (not data) to server
3. Server multicasts references to Client B
4. Client B receives references
5. Client B queries by reference when needed
6. Server pulls actual data from Client A on-demand
7. Data flows: Client A → Server → Client B (only when requested)
```

**Benefits:**

- ✅ Minimal network traffic (only refs broadcast)
- ✅ Data pulled only when needed
- ✅ No stale data (always pull latest from source)
- ✅ Source of truth remains at Client A

## Complete Integration Examples

### Example 1: Io Data (Cake Table) - Complete Flow

```typescript
// Setup: All parties create table definitions
const cakeCfg = {
  name: 'carCake',
  cfg: { _type: 'cake', columns: ['brand', 'model'] }
};

await server.createTables({ withInsertHistory: [cakeCfg] });
await clientA.createTables({ withInsertHistory: [cakeCfg] });
await clientB.createTables({ withInsertHistory: [cakeCfg] });

// When route was passed to Client constructor, Db is available directly:
const dbA = clientA.db!;
const dbB = clientB.db!;

// Client A: Insert data (stores locally)
const route = Route.fromFlat('carCake');
const insertResult = await dbA.insert(route, [{
  brand: 'Tesla',
  model: 'Model S'
}]);
const carRef = insertResult[0]._hash;

// Client A: Broadcast reference
clientA.socket.emit(route.flat, carRef);

// Client B: Listen for reference
clientB.socket.on(route.flat, async (ref) => {
  // Pull data by reference
  const result = await dbB.get(route, { _hash: ref });
  console.log(result.rljson.carCake._data[0]);
  // { brand: 'Tesla', model: 'Model S', _hash: '...' }
});
```

### Example 2: Bs Data (Blob) - Complete Flow

```typescript
// Setup: All parties initialize blob storage (BsMulti)
// Already done via client.init() and server.init()

// Client A: Store blob locally
const imageData = new Uint8Array([255, 216, 255, ...]);  // JPEG bytes
const blobHash = await clientA.bs!.put(imageData);

// Client A: Store blob reference in Io table
const fileRoute = Route.fromFlat('images');
const insertResult = await dbA.insert(fileRoute, [{
  fileName: 'photo.jpg',
  blobRef: blobHash,
  size: imageData.length,
  mimeType: 'image/jpeg'
}]);
const fileRecordRef = insertResult[0]._hash;

// Client A: Broadcast file record reference
clientA.socket.emit(fileRoute.flat, fileRecordRef);

// Client B: Receive reference and pull blob
clientB.socket.on(fileRoute.flat, async (ref) => {
  // 1. Get file metadata from Io
  const fileRecord = await dbB.get(fileRoute, { _hash: ref });
  const blobHash = fileRecord.rljson.images._data[0].blobRef;

  // 2. Pull actual blob from Bs
  const imageData = await clientB.bs!.get(blobHash);
  console.log(`Downloaded ${imageData.length} bytes`);

  // 3. Optional: Cache locally (hot-swap)
  await clientB.bs!.put(imageData);  // Now in Client B's local Bs
});
```

### Example 3: Tree Data - Complete Flow

```typescript
// Setup: Create trees table configuration
const treeCfg = createTreesTableCfg('projectTree');
await server.createTables({ withInsertHistory: [treeCfg] });
await clientA.createTables({ withInsertHistory: [treeCfg] });
await clientB.createTables({ withInsertHistory: [treeCfg] });

// When route was passed to Client constructor, Db is available directly:
const dbA = clientA.db!;
const dbB = clientB.db!;

// Client A: Create tree from object
const projectData = {
  name: 'MyApp',
  version: '1.0.0',
  dependencies: {
    react: '18.0.0',
    typescript: '5.0.0'
  },
  scripts: {
    build: 'tsc',
    test: 'vitest'
  }
};

const trees = treeFromObject(projectData);
const rootHash = trees[trees.length - 1]._hash;

// Client A: Import tree (stores locally)
await clientA.import({
  projectTree: { _type: 'trees', _data: trees }
});

// Client A: Broadcast root reference
const treeRoute = Route.fromFlat('projectTree');
clientA.socket.emit(treeRoute.flat, rootHash);

// Client B: Receive reference and pull entire tree
clientB.socket.on(treeRoute.flat, async (rootRef) => {
  // Pull entire tree by root hash
  const result = await dbB.get(treeRoute, { _hash: rootRef });
  const treeNodes = result.rljson.projectTree._data;

  console.log(`Received ${treeNodes.length} tree nodes`);
  // Includes: name, version, dependencies, react, typescript,
  //           scripts, build, test, root

  // Navigate tree structure
  const root = treeNodes.find(n => n._hash === rootRef);
  console.log(`Root children: ${root.children}`);
});
```

## Performance Considerations

### IoMulti/BsMulti Query Optimization

**Priority-based short-circuiting:**

```typescript
// Query: get(route, where)
// 1. Check priority 1 (local) → Found? Return immediately ✓
// 2. Check priority 2 (IoPeer) → Found? Return immediately ✓
// 3. Check priority 3 (additional peers) → And so on...
```

**Best Practices:**

- ✅ Cache frequently accessed data locally (hot-swapping)
- ✅ Use specific queries ({ _hash: ref }) instead of broad scans
- ✅ Minimize priority 2+ queries by pre-loading critical data
- ❌ Avoid scanning large tables without where clauses

### Blob Storage Optimization

**Deduplication:**

- Same content = same hash
- Multiple references to same blob = single storage

**Streaming (Future):**

- Large blobs can be streamed via `getStream()`
- Partial retrieval via `get(hash, range)`

### Tree Query Optimization

**Single Query for Entire Tree:**

- Query root hash returns ALL related nodes
- No need for recursive queries
- Efficient for hierarchical data

**Tree Caching:**

```typescript
// After first pull, tree is available locally
await dbB.get(route, { _hash: rootRef });  // Pulls from Client A
await dbB.get(route, { _hash: rootRef });  // Reads from local cache
```

## Consistency Model (Db layer)

The `Db` class operates on top of `IoMulti`, providing distributed data access:

```text
┌────────────────────────────────────────┐
│          Client A                      │
│  ┌──────────────────────────────────┐ │
│  │  Db (dbA)                        │ │
│  │    ↓                             │ │
│  │  IoMulti                         │ │
│  │    ├─ Local Io (priority 1)     │ │
│  │    └─ IoPeer → Server (priority 2)│ │
│  └──────────────────────────────────┘ │
└────────────────────────────────────────┘

┌────────────────────────────────────────┐
│          Server                        │
│  ┌──────────────────────────────────┐ │
│  │  IoMulti                         │ │
│  │    ├─ Local Io (priority 1)     │ │
│  │    ├─ IoPeer[A] (priority 2)    │ │
│  │    └─ IoPeer[B] (priority 2)    │ │
│  └──────────────────────────────────┘ │
└────────────────────────────────────────┘

┌────────────────────────────────────────┐
│          Client B                      │
│  ┌──────────────────────────────────┐ │
│  │  Db (dbB)                        │ │
│  │    ↓                             │ │
│  │  IoMulti                         │ │
│  │    ├─ Local Io (priority 1)     │ │
│  │    └─ IoPeer → Server (priority 2)│ │
│  └──────────────────────────────────┘ │
└────────────────────────────────────────┘
```

**Operations:**

**db.insert(route, data):**

- Writes to local Io only (via IoMulti's priority 1 layer)
- Returns `InsertHistoryRow[]` with refs
- Data remains local until server reads it via IoPeerBridge

**db.get(route, where):**

- Searches local Io first (priority 1)
- Falls back to server (priority 2) if not found locally
- Server's IoMulti includes data from all connected clients
- Returns `Container` with rljson, tree, and cell data

## Consistency Model

### Local-First Guarantees

1. **Writes are local**: All write operations go to local storage only
2. **Reads are prioritized**: Local data is always checked first
3. **Server as fallback**: Server data accessed when not available locally
4. **Hot-swapping**: When data is read from server, it can be cached locally

### Data Visibility and Access Patterns

**What Client A can see:**

- ✅ Its own local Io data (priority 1)
- ✅ Its own local Bs blobs (priority 1)
- ✅ Server's local data (priority 2) if server has any
- ✅ Other clients' data via server (priority 2) - **pulled automatically on-demand**
  - When Client A queries by reference, server checks its cache (priority 1)
  - If not in server cache, server automatically pulls from Client B (priority 2)
  - This happens transparently through IoMulti's priority system

**What Client A cannot see:**

- ❌ Data without a valid reference (hash) to query by
- ❌ Data from disconnected clients (no IoPeer connection)
- ❌ Data that hasn't been imported/inserted anywhere in the network

**What Server can see:**

- ✅ Its own local Io data (priority 1)
- ✅ All connected clients' data (priority 2+) via IoPeerBridge
- ✅ **Server acts as aggregator** - sees union of all client data

### Data Flow Guarantees

**Io Data (Tables):**

- Writes: Always to local Io only
- Reads: Priority 1 (local) → Priority 2 (server/peers)
- Consistency: Eventually consistent via pull
- References: Content-addressed by hash

**Bs Data (Blobs):**

- Writes: Always to local Bs only
- Reads: Priority 1 (local) → Priority 2 (server/peers)
- Deduplication: Same hash = same content
- References: Content-addressed by hash

**Tree Data:**

- Storage: In Io layer as special 'trees' type
- Queries: By root hash → returns all related nodes
- Structure: Hierarchical parent-child relationships
- References: Root hash identifies entire tree

### Synchronization

**No automatic sync**: The system does not automatically replicate writes between clients.

**Pull-based sync patterns:**

1. **Via References**: Client A broadcasts ref → Client B pulls data by ref
2. **Via Server Proxy**: Client B queries → Server pulls from Client A on-demand
3. **Via IoPeerBridge/BsPeerBridge**: Exposing local storage to server for reading

**Key Differences from Push-based Sync:**

| Aspect          | Pull-based (rljson)         | Push-based (traditional)  |
| --------------- | --------------------------- | ------------------------- |
| Data movement   | On-demand via query         | Automatic replication     |
| Network traffic | Minimal (refs only)         | High (all data)           |
| Staleness       | Always fresh (pulls latest) | Possible (stale replicas) |
| Storage         | Single source of truth      | Multiple copies           |
| Bandwidth       | Low (pull when needed)      | High (push all changes)   |
| Consistency     | Eventually consistent       | Strong/eventual           |

## Architecture Comparison: Io vs Bs vs Tree

| Feature            | Io Data                   | Bs Data                   | Tree Data                 |
| ------------------ | ------------------------- | ------------------------- | ------------------------- |
| **Storage Layer**  | IoMulti (Io + IoPeer[])   | BsMulti (Bs + BsPeer[])   | IoMulti (special type)    |
| **Data Type**      | Tables, rows, columns     | Binary blobs              | Hierarchical nodes        |
| **Content Type**   | 'cake', 'cell', custom    | Raw bytes                 | 'trees'                   |
| **Query Method**   | `db.get(route, where)`    | `bs.get(hash)`            | `db.get(route, {_hash})`  |
| **Reference Type** | Row hash (_hash)          | Blob hash                 | Root node hash (_hash)    |
| **Write Target**   | Priority 1 (local Io)     | Priority 1 (local Bs)     | Priority 1 (local Io)     |
| **Read Priority**  | 1: Local, 2: Server+Peers | 1: Local, 2: Server+Peers | 1: Local, 2: Server+Peers |
| **Deduplication**  | By content hash           | By content hash           | By content hash           |
| **Query Result**   | Matching rows             | Single blob               | All related nodes         |
| **Table Config**   | `createTableCfg()`        | N/A                       | `createTreesTableCfg()`   |
| **Sync Pattern**   | Pull by ref               | Pull by ref               | Pull by root ref          |
| **Use Cases**      | Structured data           | Files, images, videos     | JSON objects, configs     |

## Real-World Scenarios

### Scenario 1: Collaborative Document Editing

```text
Team working on shared documents:
- Each client has local document storage (Io data)
- Document edits create new versions (content-addressed)
- Editor broadcasts document ref to team
- Team members pull latest version by ref on-demand
- Server never stores documents (only proxies)
- Tree data represents document structure (headings, sections)
```

### Scenario 2: Media Sharing Application

```text
Users sharing photos/videos:
- Photos stored in local Bs (Client A)
- Photo metadata in Io table (title, tags, blobRef)
- User A uploads → stores locally, broadcasts ref
- User B sees notification → pulls blob by ref
- User B caches blob locally (hot-swap)
- Server proxies blob from A to B (doesn't store)
```

### Scenario 3: Configuration Management

```text
Application configuration distribution:
- Config as JSON object → converted to Tree
- Config stored on admin client (Client A)
- Root ref broadcast to all clients
- Clients pull config tree by root ref on-demand
- Changes create new tree → new root ref
- Clients update by pulling new root ref
```

## Lifecycle

### Client Initialization

```typescript
// With route: Db and Connector are created automatically during init()
const client = new Client(socket, localIo, localBs, route);
await client.init(); // Sets up IoMulti, BsMulti, Db, and Connector
await client.ready(); // Waits for IoMulti to be ready

const db = client.db!;             // Db wrapping IoMulti
const connector = client.connector!; // Connector wired to route + socket

// With logging:
import { BufferedLogger } from '@rljson/server';
const logger = new BufferedLogger();
const client = new Client(socket, localIo, localBs, route, { logger });
await client.init();
// logger.entries now contains lifecycle events:
//   Constructing client, Initializing client, Setting up Io multi,
//   Io peer bridge started, Io multi ready, Setting up Bs multi, ...

// Without route (legacy): only IoMulti and BsMulti are created
const client = new Client(socket, localIo, localBs);
await client.init();
const db = new Db(client.io!); // Caller creates Db manually
```

### Server Initialization

```typescript
const server = new Server(route, serverIo, serverBs);
await server.init(); // Sets up IoMulti and BsMulti

// When clients connect:
await server.addSocket(socket); // Rebuilds multis with new IoPeer
```

### Adding a Client

When `server.addSocket(socket)` is called:

1. **Create IoPeer/BsPeer**: Establish connection to client
2. **Queue peers**: Add to `_ios` and `_bss` arrays
3. **Rebuild multis**: Recreate IoMulti/BsMulti with all peers
4. **Refresh servers**: Update IoServer/BsServer with new multis
5. **Setup multicast**: Register listeners for route broadcasting

Each step is logged at `info` level. Errors in any step are logged at `error` level and re-thrown.

### Socket / peer lifecycle

The Server sits at the middle of a distributed sync hub: it keeps a cascade
of `IoPeer`/`BsPeer` entries in `_ios`/`_bss` (one per connected client, read
priority 2, behind the local cache at priority 1) and hands that cascade to
`IoMulti`/`BsMulti`. If that cascade ever accumulates a dead/stale peer — a
client whose socket dropped without the Server noticing — every read that
falls through to it pays the full peer-request timeout (30s) before the next
readable answers. The mechanisms below (introduced alongside the
`@rljson/io@0.0.73` / `@rljson/bs@0.0.25` dependency bump, which shipped the
library-side halves of this hardening — see "Dependency versions" below)
keep the cascade honest.

**`addSocket()` registration order.** The disconnect watcher on `ioUp` is
registered **before** the first `await` in `addSocket()` (i.e. before
`IoPeer`/`BsPeer` creation), not after setup finishes. Socket.io — and every
`Socket` implementation this package ships — does not replay a `'disconnect'`
event that fires while `addSocket()` is suspended on one of those awaits,
so a handler registered only at the end can miss a disconnect that happens
mid-setup entirely, permanently stranding a peer in `_ios`/`_bss` with
nothing left watching its socket. Concretely:

1. A lightweight watcher is attached to `ioUp` first thing. Because the
   client is not registered in `_clients` yet, it cannot call
   `removeSocket()` directly (that would just no-op) — it only records that
   a disconnect happened.
2. Peer creation, registration, and `_queueRefresh()` proceed as before.
3. If `_queueRefresh()` **rejects**, the client is rolled all the way back:
   its `{ioDown, bsDown}` pair is dropped from `_pendingSockets` (so a later
   successful refresh cannot resurrect CRUD listeners for a socket whose
   client no longer exists), the early watcher is removed, and
   `removeSocket()` cleans up the client/peer entries already registered —
   `addSocket()` then rejects with the original error. Without this, a
   failed refresh left a half-registered client behind: present in
   `_clients`/`_ios` but never wired to a disconnect handler.
4. On success, the early watcher is swapped for the real disconnect handler
   (`_registerDisconnectHandler`), and — belt-and-suspenders — `addSocket()`
   checks whether the socket died during setup (either the watcher caught a
   `'disconnect'` event, or `ioUp.connected` now reads `false` even though no
   event fired) and immediately removes the client if so, rather than
   waiting for the next health-check cycle to find it.

**Health-check prune contract.** The existing ping/pong health check
(`_runHealthCheck`, opt-in via `healthCheckIntervalMs`) is unchanged: each
cycle pings every non-broadcast client and calls `removeSocket()` on any
that fail to pong within `healthCheckTimeoutMs`. `removeSocket()` fully
rebuilds the cascade, so a pruned zombie is not just skipped on the next
read — it is gone.

**Defensive sweep + invariant (`_pruneDeadPeers` / `_checkPeerInvariant`).**
Every rebuild (`_rebuildMultis`, called from both `addSocket()` and
`removeSocket()`) starts by dropping any `_ios`/`_bss` entry whose `isOpen`
is explicitly `false`, or that is not the local cache entry and does not
belong to any client currently in `_clients` (an orphan). This is a
bookkeeping safety net independent of whichever path normally removes a
client — it catches drift regardless of cause. After sweeping, a private
invariant check compares `_ios.length` against
`(non-broadcast client count) + (disableLocalCache ? 0 : 1)` and logs (does
not throw — this is a production safety net, not a hard guard) if they
disagree.

**Robust rebuild (closed-member pre-filter).** `IoMulti.init()` throws if
*any* member's `isOpen` is `false` (see `@rljson/io`) — before the sweep
above ran on every rebuild, a single dead peer left in `_ios` would strand
the **entire** cascade: `_rebuildMultis()` (and therefore every future
`addSocket()`/`removeSocket()` call) would throw trying to construct the
next `IoMulti`, even for a brand-new, perfectly healthy client. The sweep
removes closed members before `new IoMulti(...)`/`new BsMulti(...)` are
ever called, so a peer going dark no longer takes the whole read cascade
down with it. (`BsMulti.init()` does not have this failure mode — it
tolerates closed members at construction time — but `_bss` is swept
identically for consistency and so `ioPeerCount`/invariant bookkeeping stays
accurate on both sides.)

**`removeSocket()` listener cleanup.** After filtering the departing
client's peer out of `_ios`/`_bss`, `removeSocket()` now also calls
the `removeSocket()` of the client's own `IoServer` (with the backpressure
wrapper it was registered on) and
`this._bsServer.removeSocket(client.bsDown)`. Before `@rljson/io@0.0.73` /
`@rljson/bs@0.0.25`, these calls only forgot the socket in `IoServer`'s /
`BsServer`'s own bookkeeping — the CRUD listeners registered in
`_addTransportLayer` were anonymous arrows with no retained reference, so
`socket.off()` could never target them and they kept firing on the socket
forever. The updated libraries retain `{event, handler}` pairs per socket so
`removeSocket()` can really unregister them; idempotent for broadcast
clients (`client.io`/`client.bs` are `null` — see `addBroadcastSocket` —
so there is nothing to unregister) and for sockets that were never
registered in the first place.

**The one-socket-one-Server assumption.** A given down-socket
(`ioDown`/`bsDown`) is meant to be registered with exactly one `Server`
instance's `IoServer`/`BsServer` at a time. Nothing at this layer *prevents*
two `Server`s from sharing one socket — `IoServer`/`BsServer` keep their CRUD
listeners in an instance-scoped map, so two servers on the same socket both
answer requests (whichever's listener settles the ack callback first wins;
`removeSocket()` on one only unregisters that one's listeners, never the
other's) rather than crashing or corrupting state. But it is still an
accident, not a supported topology: a hub app with more than one `Server`
role in flight (e.g. during a hub transition) is responsible for routing
each socket to exactly one `Server` at a time. That app-level routing
discipline is out of scope here — this package only guarantees the
library-side primitives stay well-behaved if it is ever violated
transiently.

**Test accessors.** `server.ioPeerCount` returns the number of `IoPeer`
entries currently in `_ios` (i.e. `_ios.length` minus the local cache slot,
when enabled) — the count as swept, not as merely requested.
`server.readableIds` returns a stable identifier per `_ios` entry in cascade
order (`'local'` for the local cache, the owning client's `clientId` for a
peer, `'orphan'` for an entry `_pruneDeadPeers` would remove on the next
rebuild), so a test can assert on cascade membership across connect/
disconnect churn without reaching into the private `_ios` array.

### Dependency versions

`@rljson/io@0.0.73` and `@rljson/bs@0.0.25` are the minimum versions this
package's peer-lifecycle hardening (above) relies on:
`IoMulti`/`BsMulti` skip closed readables at call time and record them as
errors instead of silently returning an empty result; `IoPeer`/`BsPeer` fail
fast on a known-closed socket instead of paying the full request timeout;
and `IoServer.removeSocket()`/`BsServer.removeSocket()` really unregister
their CRUD listeners (see "`removeSocket()` listener cleanup" above).

### Teardown

```typescript
await client.tearDown(); // Closes IoMulti, clears Db, Connector, and all state
```

## Testing Patterns

### Distributed Get Pattern (Server Data)

```typescript
// Use case: Server has shared reference data
await server.createTables({ withInsertHistory: tableCfgs });
await server.import(exampleData);

// Clients need table definitions
await clientA.createTables({ withInsertHistory: tableCfgs });
await clientB.createTables({ withInsertHistory: tableCfgs });

// Client A can read server data (priority 2)
const dataFromA = await dbA.get(route, where);

// Client B can read the same server data (priority 2)
const dataFromB = await dbB.get(route, where);

// Both see identical data from server
```

### Client-to-Client Pattern (Pull via Server)

```typescript
// Setup: All parties need table definitions
await server.createTables({ withInsertHistory: tableCfgs });
await clientA.createTables({ withInsertHistory: tableCfgs });
await clientB.createTables({ withInsertHistory: tableCfgs });

// Client A creates local data
await clientA.import(localData);

// Client A sees its local data (priority 1)
const dataFromA = await dbA.get(route, where);
const ref = dataFromA.rljson.tableName._data[0]._hash;

// Client B CAN see Client A's data by reference
// Server's IoMulti automatically cascades to Client A
const dataFromB = await dbB.get(route, { _hash: ref });
// Query: Client B → IoPeer → Server IoMulti → IoPeer[A] → Client A
// Data flows back: Client A → Server → Client B

expect(dataFromB.rljson.tableName._data[0]._hash).toBe(ref);
```

### Local-Only Pattern (No Reference Query)

```typescript
// Client A creates local data
await clientA.createTables({ withInsertHistory: tableCfgs });
await clientA.import(localData);

// Client B has no reference to query by
await clientB.createTables({ withInsertHistory: tableCfgs });

// Client B cannot discover Client A's data without a reference
// Broad queries won't automatically sync all data
await expect(dbB.get(route, {})).rejects.toThrow();
// Or returns empty result if table exists but no data locally
```

## Key Design Decisions

### Why Local-First?

- **Offline capability**: Clients work without server connection
- **Low latency**: Read/write operations are fast (no network)
- **Data ownership**: Clients control their own data
- **Flexible sync**: Sync on-demand, not automatically

### Why Read-Only Peers?

- **Simplicity**: No conflict resolution needed
- **Safety**: Prevents accidental cross-client writes
- **Clear semantics**: Local writes, remote reads
- **Scalability**: Server doesn't manage write transactions

### Why Priority-Based Multi?

- **Predictable behavior**: Always check local first
- **Flexibility**: Add multiple data sources
- **Performance**: Short-circuit on local hits
- **Composability**: Easy to add new layers

## Related Packages

- **@rljson/io**: Io, IoMulti, IoPeer, IoPeerBridge, IoServer
- **@rljson/bs**: Bs, BsMulti, BsPeer, BsPeerBridge, BsServer
- **@rljson/db**: Db operations (insert, get, join, etc.)
- **@rljson/rljson**: Data structures (Route, TableCfg, etc.)

## Observability

### Structured Logging

Both `Server` and `Client` accept an optional `ServerLogger` via their options parameter. The logger is called at every significant lifecycle point, error boundary, and network traffic event.

**Logger interface:**

```typescript
interface ServerLogger {
  info(source: string, message: string, data?: Record<string, unknown>): void;
  warn(source: string, message: string, data?: Record<string, unknown>): void;
  error(source: string, message: string, error?: unknown, data?: Record<string, unknown>): void;
  traffic(direction: 'in' | 'out', source: string, event: string, data?: Record<string, unknown>): void;
}
```

**What gets logged:**

| Phase           | Source                    | Level   | Events                                      |
| --------------- | ------------------------- | ------- | ------------------------------------------- |
| Construction    | `Server` / `Client`       | info    | Route, options                              |
| Initialization  | `Server` / `Client`       | info    | Start, success                              |
| Io/Bs setup     | `Client.Io` / `Client.Bs` | info    | Multi creation, peer bridges, peer creation |
| Peer creation   | `Server.Io` / `Server.Bs` | info    | Per-client peer setup                       |
| Multi rebuild   | `Server`                  | info    | Peer count, rebuild success                 |
| Server refresh  | `Server`                  | info    | Pending socket count, completion            |
| Multicast in    | `Server.Multicast`        | traffic | Ref, sender clientId                        |
| Multicast out   | `Server.Multicast`        | traffic | Ref, sender clientId, receiver clientId     |
| Duplicate ref   | `Server.Multicast`        | warn    | Ref, sender                                 |
| Loop prevention | `Server.Multicast`        | warn    | Ref, origin, sender                         |
| Any failure     | Various                   | error   | Error object, context data                  |
| TearDown        | `Client`                  | info    | Start, completion                           |
| Socket removal  | `Server`                  | info    | Removing, rebuilding multis, removal done   |
| Server tearDown | `Server`                  | info    | Tearing down, timer stop, completion        |
| Disconnect      | `Server`                  | info    | Client disconnected, auto-removal           |

**Built-in implementations:**

- `NoopLogger` — zero overhead, used by default
- `ConsoleLogger` — `console.log`/`warn`/`error` with formatted prefixes
- `BufferedLogger` — in-memory array with `byLevel()`, `bySource()`, `clear()` helpers
- `FilteredLogger` — wraps another logger, filters by `levels` and/or `sources`

**Production recommendation:** Use `FilteredLogger` wrapping your framework's logger, filtering to `['error', 'warn']` levels. Enable `traffic` level only for debugging multicast issues.

## Sync Protocol (opt-in hardening)

The server supports an optional sync protocol that provides production-grade guarantees on top of the basic multicast mechanism. Enabled by passing `syncConfig` in `ServerOptions`.

### Architecture

```text
     Client A (Connector)                Server                    Client B (Connector)
     ────────────────────                ──────                    ────────────────────
     send(ref) →
       enriches payload:
       {o, r, c?, t?, seq?, p?}
                            ────emit(route)───►
                                                ┌─ append to ref log
                                                ├─ setup ACK collection
                                                ├─ forward to Client B  ──emit(route)──►
                                                │                                        processIncoming()
                                                │                                        ◄──ackClient──
                                                ├─ collect ackClient
                                                ├─ emit aggregated ACK
                            ◄───ack────────────┘
```

### Wire format reference

All sync payloads are JSON objects. The types are defined in `@rljson/rljson` (Layer 0) and used unchanged across all layers.

#### ConnectorPayload (bidirectional, event: `${route}`)

The main wire message between Connector and Server. Two required fields provide backward compatibility; optional fields activate based on `SyncConfig` flags.

| Field   | Type                    | Required | Activated by            | Purpose                                              |
| ------- | ----------------------- | -------- | ----------------------- | ---------------------------------------------------- |
| `r`     | `string`                | ✅        | always                  | The ref (InsertHistory timeId) being announced       |
| `o`     | `string`                | ✅        | always                  | Ephemeral origin of the sender (self-echo filtering) |
| `c`     | `ClientId`              | ❌        | `includeClientIdentity` | Stable client identity (survives reconnections)      |
| `t`     | `number`                | ❌        | `includeClientIdentity` | Client-side wall-clock timestamp (ms since epoch)    |
| `seq`   | `number`                | ❌        | `causalOrdering`        | Monotonic counter per (client, route) pair           |
| `p`     | `InsertHistoryTimeId[]` | ❌        | `causalOrdering`        | Causal predecessor timeIds                           |
| `cksum` | `string`                | ❌        | —                       | Content checksum for ACK verification                |

Minimal payload (no SyncConfig): `{ o: "...", r: "..." }`

Full payload (all flags): `{ o, r, c, t, seq, p }`

#### AckPayload (Server → Client, event: `${route}:ack`)

| Field          | Type      | Required | Purpose                                                       |
| -------------- | --------- | -------- | ------------------------------------------------------------- |
| `r`            | `string`  | ✅        | The ref being acknowledged                                    |
| `ok`           | `boolean` | ✅        | `true` if all clients confirmed; `false` on timeout / partial |
| `receivedBy`   | `number`  | ❌        | Count of clients that confirmed receipt                       |
| `totalClients` | `number`  | ❌        | Total receiver clients at broadcast time                      |

#### GapFillRequest (Client → Server, event: `${route}:gapfill:req`)

| Field         | Type                  | Required | Purpose                                    |
| ------------- | --------------------- | -------- | ------------------------------------------ |
| `route`       | `string`              | ✅        | The route for which refs are missing       |
| `afterSeq`    | `number`              | ✅        | Last seq the client successfully processed |
| `afterTimeId` | `InsertHistoryTimeId` | ❌        | Alternative anchor if seq unavailable      |

#### GapFillResponse (Server → Client, event: `${route}:gapfill:res`)

| Field   | Type                 | Required | Purpose                                         |
| ------- | -------------------- | -------- | ----------------------------------------------- |
| `route` | `string`             | ✅        | The route this response corresponds to          |
| `refs`  | `ConnectorPayload[]` | ✅        | Ordered list of missing payloads (oldest first) |

#### Event name derivation

All event names are route-specific, derived by `syncEvents(route)` from `@rljson/rljson`:

| Property     | Derived name             | Direction       |
| ------------ | ------------------------ | --------------- |
| `ref`        | `"${route}"`             | Bidirectional   |
| `ack`        | `"${route}:ack"`         | Server → Client |
| `ackClient`  | `"${route}:ack:client"`  | Client → Server |
| `gapFillReq` | `"${route}:gapfill:req"` | Client → Server |
| `gapFillRes` | `"${route}:gapfill:res"` | Server → Client |
| `bootstrap`  | `"${route}:bootstrap"`   | Server → Client |

#### SyncConfig flag activation matrix

| SyncConfig flag         | Payload fields activated       | Events activated               |
| ----------------------- | ------------------------------ | ------------------------------ |
| _(none / default)_      | `o`, `r`                       | `${route}` only                |
| `causalOrdering`        | + `seq`, `p`                   | + `gapfill:req`, `gapfill:res` |
| `requireAck`            | _(no extra fields)_            | + `ack`, `ack:client`          |
| `includeClientIdentity` | + `c`, `t`                     | _(no extra events)_            |
| All flags combined      | `o`, `r`, `c`, `t`, `seq`, `p` | All 6 events                   |
| `maxDedupSetSize`       | _(Connector-only setting)_     | _(no events)_                  |
| `bootstrapHeartbeatMs`  | _(no extra fields)_            | + `bootstrap` (periodic)       |

#### ClientId format

A `ClientId` is a `"client_"` prefix followed by a 12-character nanoid (e.g. `client_V1StGXR8_Z5j`). Unlike the ephemeral `origin` (which changes per Connector instantiation), a `ClientId` persists across reconnections and should be stored by the application.

### Ref log (ring buffer)

The server maintains a bounded ring buffer of recent `ConnectorPayload` entries. When the buffer exceeds `refLogSize` (default: 1000), the oldest entry is dropped. The ref log serves as the data source for gap-fill responses.

### ACK aggregation

When `requireAck` is enabled:

1. **Before broadcast**: The server registers `ackClient` listeners on all receiver sockets.
2. **During broadcast**: Payloads are forwarded to all other clients.
3. **After broadcast**: The server waits for individual `ackClient` events from each receiver.
4. **On completion or timeout**: An aggregated `AckPayload` is emitted back to the sender on the `ack` event.

The ACK includes `receivedBy` (count of confirmed receivers) and `totalClients` (total receiver count). If all receivers confirm, `ok: true`; if timeout fires first, `ok: false`.

### Gap-fill responder

When `causalOrdering` is enabled:

1. The server listens for `gapfill:req` events from each client.
2. On request, it filters the ref log for payloads with `seq > afterSeq`.
3. The matching payloads are sent back on the `gapfill:res` event.

### Bootstrap (late joiner support)

The server keeps the latest ref of every head in `_heads`: one `HeldHead` per name that `ServerOptions.headOf` gives, a single head without it. `_multicastRefs` updates it on every relay, `seedLatestRef` for a head no client has set. This enables two mechanisms:

**Immediate bootstrap on connect:**

When `addSocket()` completes, the server calls `_sendBootstrap(ioDown, clientId)`, which emits one `ConnectorPayload` per head on the `${route}:bootstrap` event, the head that changed last at the end (`_heldHeads()`, by `seq`). The Connector's `_registerBootstrapHandler()` feeds each into `_processIncoming()`, triggering listen callbacks and applying dedup automatically.

**Periodic heartbeat (optional):**

When `bootstrapHeartbeatMs > 0` in `SyncConfig`, `_startBootstrapHeartbeat()` starts an interval timer that calls `_broadcastBootstrapHeartbeat()` to emit every head to all connected clients. The timer calls `.unref()` so it doesn't keep the process alive. `tearDown()` clears the timer.

```text
   addSocket(socketB)
       │
       ├─ setup IoPeer, BsPeer, multicast listeners
       ├─ _sendBootstrap(ioDown, clientId)  →  emit(bootstrap, payload) per head, oldest first
       └─ _startBootstrapHeartbeat()  →  setInterval(broadcastBootstrapHeartbeat, ms)
```

**What an announcement carries** (`_bootstrapPayload(head)`): `r` = the
head's ref, `o` = the origin of the client that produced it (`'__server__'`
when seeded), `c` = `_announceId`, `seq` = the head's `seq` (the count of
distinct states at which it last changed), `p` = its predecessors when the
producer declared any, and `stamp` when the hub stamped it. `p` is recorded
from the multicast payload, cleared when a later ref of the same head
declares none, and never set for a seeded ref. `_withHolders` adds the
holders of that head for the receiving client's tenant.

It exists for the receiver that lost a message. The heartbeat is the only
thing that reaches such a client, and without ancestry it cannot decide
whether the hub is ahead of it or holds a state it already left — refs are
content hashes, so both are "a ref I have seen before", and guessing wrong
either loses a deletion or brings a deleted file back.

**State beacon** (`ServerOptions.stateBeaconMs`, off by default):
`_startStateBeacon()` runs next to `_startBootstrapHeartbeat()` in `addSocket`
and `addBroadcastSocket`, and emits `_bootstrapPayload(head)` for every head on
`stateBeaconEvent(route)` (from `@rljson/db`) = `${route}:state` to every client's `ioDown`. Same
payload, different event — and that is the whole design: the connector never
subscribes to it, so a beacon can make a client *notice* a lasting
disagreement without entering its apply path, which is where the periodic
heartbeat did its damage. `tearDown()` clears the timer.

**Design decisions:**

- `_events` is always initialized (even without `syncConfig`) because bootstrap needs event names regardless of sync config
- Bootstrap uses a dedicated event (`${route}:bootstrap`) rather than the main `${route}` event to avoid interfering with multicast payload processing
- The `'__server__'` origin ensures no Connector treats bootstrap as a self-echo

### Event registration lifecycle

- `_multicastRefs()` sets up all sync listeners (ref, ackClient, gapFillReq) per client.
- `_removeAllListeners()` tears down all sync listeners (route, ackClient, gapFillReq).
- `addSocket()` and `removeSocket()` trigger rebuild of all listeners.
- `tearDown()` clears the ref log in addition to existing cleanup.

### Client-side integration

The `Client` class accepts `syncConfig`, `clientIdentity`, `peerInitTimeoutMs`, `maxConcurrentServes` and `backpressure` in `ClientOptions`.

- **`peerInitTimeoutMs`** (default 30 s, 0 = disable): Guards `IoPeer` and `BsPeer` initialization during `init()` with a `Promise.race`-based timeout. If the server is unreachable, `init()` rejects cleanly instead of hanging indefinitely. Uses the same `_withTimeout()` pattern as the server.
- **`syncConfig`** + **`clientIdentity`**: When a route is provided, these are passed through to the `Connector` constructor, activating enriched payloads (sequence numbers, causal ordering, client identity) on the client side.
- **`maxConcurrentServes`** + **`backpressure`** (ONE-441): the hub's brake, pointed the other way. A client also SERVES — the hub pulls from its local stores through the upstream `IoPeerBridge` (`ioUp`) and `BsPeerBridge` (`bsUp`). Both upstream sockets are wrapped with `withBackpressure` and share **one** `ServeGate` (default 4), for the hub's reason: rows and blobs come out of the same heap. Without it every request the hub sent up ran at once, so a hub relieved by its own gate would move its peak onto the workstation. A wait is logged on `Client.Io` / `Client.Bs` as `Hub throttled`.
- **`tearDown()`**: Calls `connector.tearDown()` to remove all socket listeners before clearing internal references. This prevents leaked listeners that would keep the socket alive after the client is disposed.

## Future Considerations

- **Write replication**: Automatically sync writes to server
- **Conflict resolution**: Handle concurrent writes
- **Change detection**: Notify on data changes
- **Batch operations**: Optimize bulk transfers
- **Compression**: Reduce network payload size
- **Authentication hooks**: Verify client identity in `addSocket()` — sync
  group mode decides who may subscribe, but trusts the subject the transport
  hands over (see [Sync groups](#sync-groups))
- **Connection health introspection**: Query connected client state, connection time, etc.
- **Backpressure / rate limiting**: Protect against misbehaving clients flooding multicast
- **Metrics / counters**: Numeric counters (connected clients, refs/sec) for monitoring dashboards
