<!--
@license
Copyright (c) 2025 Rljson

Use of this source code is governed by terms that can be
found in the LICENSE file in the root of this package.
-->

# @rljson/server

@rljson/server provides a lightweight client/server layer for Rljson storage. It wires Io (row/table data) and Bs (blob storage) over sockets so clients can read from server storage while still keeping their own local storage.

## Prerequisites

- Node.js v22.14.0 or newer
- A socket runtime (examples use Socket.IO)
- `Io`/`Bs` implementations (in-memory examples use `IoMem` and `BsMem`)

## Design pillars

- **Local-first, read-through**: Writes stay on the caller; reads walk priorities (local first, then peers via server).
- **Pull by reference**: Only references (hashes) travel over the wire; data is pulled on demand through `IoMulti`/`BsMulti`.
- **Server as proxy**: The server aggregates and multicasts refs, but does not duplicate client data unless you intentionally store it there.
- **Single abstraction surface**: `Client.io`/`Client.bs` and `Server.io`/`Server.bs` expose merged multis so you do not handle peers manually.

## What it does (quick overview)

- **Server** hosts Io + Bs and exposes them over sockets.
- **Client** combines local Io/Bs with server Io/Bs into unified interfaces.

### Bs is optional

A route that carries no blobs needs no blob store, and both constructors take
`Bs` as an **optional** positional parameter:

```ts
// A relay route — documents are Io rows, no blobs anywhere.
const server = new Server(route, new IoMem());
const client = new Client(socket, new IoMem(), undefined, route);
```

Omitting it means this node contributes no *local* blob storage. It still joins
remote blob peers if its route has them, and a write with nowhere to go fails
loudly — `BsMulti` throws `No writable Bs available` rather than silently
accepting content that was never stored.

The motivating case is the components/edits mongo sync, which never calls
`getBlob` or `setBlob`. Before this, it had to be handed a `Bs` purely to
satisfy the constructor, so every relay route carried a blob directory that
stayed empty for the life of the process.
- **Sockets** are provided by your runtime (e.g., Socket.IO) and wrapped by `SocketIoBridge`.

## Install

```sh
pnpm add @rljson/server
```

## Quick start (Socket.IO example)

Server setup:

```ts
import { createServer } from 'node:http';
import { Server as SocketIoServer } from 'socket.io';
import { BsMem } from '@rljson/bs';
import { IoMem } from '@rljson/io';
import { Route } from '@rljson/rljson';
import { Server, SocketIoBridge } from '@rljson/server';

const httpServer = createServer();
const socketIo = new SocketIoServer(httpServer);

const route = Route.fromFlat('my.app');
const server = new Server(route, new IoMem(), new BsMem());
await server.init();

// Or with logging enabled:
// import { ConsoleLogger } from '@rljson/server';
// const server = new Server(route, new IoMem(), new BsMem(), { logger: new ConsoleLogger() });

socketIo.on('connection', async (socket) => {
   await server.addSocket(new SocketIoBridge(socket));
});

httpServer.listen(0);
```

Client setup:

```ts
import { io as socketIoClient } from 'socket.io-client';
import { BsMem } from '@rljson/bs';
import { IoMem } from '@rljson/io';
import { Route } from '@rljson/rljson';
import { Client, SocketIoBridge } from '@rljson/server';

const socket = socketIoClient('http://localhost:3000', { forceNew: true });

// Pass the same route as the server to automatically create Db and Connector
const route = Route.fromFlat('my.app');
const client = new Client(new SocketIoBridge(socket), new IoMem(), new BsMem(), route);
await client.init();

// Or with logging enabled:
// import { ConsoleLogger } from '@rljson/server';
// const client = new Client(socket, io, bs, route, { logger: new ConsoleLogger() });

// client.db and client.connector are ready to use
// client.db.get/insert now cascade local ➜ server automatically
```

## Basic usage

### Server

```ts
import { BsMem } from '@rljson/bs';
import { IoMem } from '@rljson/io';
import { Route } from '@rljson/rljson';

import { Server } from '@rljson/server';

const route = Route.fromFlat('my.app.route');
const serverIo = new IoMem();
await serverIo.init();
await serverIo.isReady();

const serverBs = new BsMem();
const server = new Server(route, serverIo, serverBs);
await server.init();

// When a socket connects:
// await server.addSocket(new SocketIoBridge(serverSocket));
```

### Client API

```ts
import { BsMem } from '@rljson/bs';
import { IoMem } from '@rljson/io';
import { Route } from '@rljson/rljson';

import { Client } from '@rljson/server';

const localIo = new IoMem();
await localIo.init();
await localIo.isReady();

const localBs = new BsMem();

// With route: Db and Connector are created automatically
const route = Route.fromFlat('my.app.route');
const client = new Client(new SocketIoBridge(clientSocket), localIo, localBs, route);
await client.init();

// Unified interfaces
const io = client.io;          // IoMulti (local + server)
const bs = client.bs;          // BsMulti (local + server)
const db = client.db;          // Db (wraps IoMulti)
const connector = client.connector; // Connector (wired to route + socket)
```

The `route` parameter is optional. Without it, the client only sets up `io` and `bs`, and `db`/`connector` will be `undefined`.

## How the layering works

Both client and server use a **multi-layer** approach:

- **Local layer** (priority 1): always read/write to local Io/Bs
- **Peer layer** (priority 2): read-only from server Io/Bs

This is implemented with `IoMulti` and `BsMulti` internally, but the public API exposes them as `Io` and `Bs`.

## API highlights

### Client

- `init()` – builds Io/Bs multis, starts peer bridges, and (if route was provided) creates Db and Connector
- `ready()` – resolves once Io is ready
- `tearDown()` – closes and clears local state
- `io` – Io interface (multi-layer)
- `bs` – Bs interface (multi-layer)
- `db` – Db instance wrapping IoMulti (available when route was provided)
- `connector` – Connector wired to the route and socket (available when route was provided)
- `route` – the Route passed to the constructor
- `logger` – the `ServerLogger` instance (defaults to `noopLogger`)
- `isConnected` – whether the socket is currently connected (tracks `disconnect`/`connect` events)
- `onDisconnect(callback)` – registers a callback that fires when the socket disconnects (receives the reason string)
- `onReconnect(callback)` – registers a callback that fires when the socket reconnects after a previous disconnect

### Server API

- `init()` – initializes server multis
- `ready()` – resolves when Io is ready
- `addSocket(socket)` – registers a client socket, sets up disconnect handling, and refreshes multis
- `removeSocket(clientId)` – removes a client, cleans up peers/listeners, and rebuilds multis
- `tearDown()` – gracefully shuts down: stops timers, clears all clients, closes storage
- `io` – Io interface used by server
- `bs` – Bs interface used by server
- `clients` – `Map` of connected clients (keyed by internal clientId)
- `isTornDown` – whether the server has been shut down
- `isLocalCacheDisabled` – whether local caching is disabled (pure relay mode)
- `logger` – the `ServerLogger` instance (defaults to `noopLogger`)
- `ioPeerCount` – number of `IoPeer` entries currently in the Io read cascade (excludes the local cache slot); reflects reality after dead/orphaned-peer pruning, useful for asserting cascade size after connect/disconnect churn
- `readableIds` – stable identifiers (`'local'`, a peer's `clientId`, or `'orphan'`) for every entry currently in the Io read cascade, in cascade order
- `raiseStampEpoch(minEpoch)` – continues the stamps above an epoch this server's node heard as a client; returns the epoch now in use, `undefined` when the server does not stamp (see [Stamps](#stamps-one-order-for-the-fleet-from-no-clock))

## Example

[src/example.ts](src/example.ts)

## Deeper dive

### Networking flow

1. **Client connects** using your socket runtime.
2. **Server registers** the socket with `addSocket()`.
3. **IoPeerBridge** allows the server to pull from client local Io (upstream).
4. **IoPeer** allows the client to pull from server Io (downstream).
5. `IoMulti` merges these layers into a single Io interface.

The same pattern is used for Bs (blob storage).

### Consistency model

- Local writes are immediate.
- Server data is read-only from the client perspective.
- Multi-layer priority ensures local data always wins.

### When to use this package

- You want **local-first** data access with server-backed reads.
- You want **Io and Bs** to share a consistent socket layer.
- You want a single abstraction for both **in-memory** and **networked** access.

## Notes

- `Client.io` and `Client.bs` are already merged interfaces. No need to access multis directly.
- `Server.addSocket()` batches refreshes to reduce rebuild overhead when multiple sockets connect.
- Multicast uses `__origin` markers plus a two-generation ref set to prevent echo loops. Stale refs are automatically evicted (configurable via `refEvictionIntervalMs`).
- Disconnected sockets are auto-detected and cleaned up — dead peers are removed and multis rebuilt.
- Peer initialization is guarded by a configurable timeout (`peerInitTimeoutMs`, default 30 s) on both server and client. On the server it prevents `addSocket()` from hanging on unresponsive clients; on the client it prevents `init()` from hanging when the server is unreachable.
- Logging is opt-in via `{ logger }` options. Use `ConsoleLogger` for development, `BufferedLogger` for testing, `FilteredLogger` for production. Default is `NoopLogger` (zero overhead).

## Reconnect handling

The `Client` class tracks socket connection state and provides hooks for upper layers to react to disconnects and reconnections.

### How it works

Socket.IO auto-reconnects at the transport level by default. When the connection drops and is restored:

1. The client-side Socket.IO socket emits `'disconnect'` then (later) `'connect'`.
2. The `Client` class listens for these events and updates `isConnected`.
3. Registered `onDisconnect` / `onReconnect` callbacks fire.
4. The server auto-detects the dropped socket (`removeSocket`) and re-registers the reconnected socket via a new `'connection'` event.
5. The server sends a bootstrap ref to the reconnected client, triggering a re-sync via the Connector's bootstrap handler.

### Usage

```ts
import { Client } from '@rljson/server';

const client = new Client(socket, io, bs, route, {
  logger: new ConsoleLogger(),
});
await client.init();

// Track connection state
console.log(client.isConnected); // true

// React to disconnects
client.onDisconnect((reason) => {
  console.warn(`Disconnected: ${reason}`);
  // Pause user-facing sync indicators, queue local changes, etc.
});

// React to reconnections
client.onReconnect(() => {
  console.info('Reconnected to server');
  // Resume sync, trigger re-fetch, update UI, etc.
});
```

### What survives a reconnect

| Layer             | Survives? | Details                                                           |
| ----------------- | --------- | ----------------------------------------------------------------- |
| Socket.IO         | ✅         | Auto-reconnects, reuses the same client-side socket object        |
| SocketIoBridge    | ✅         | Wraps the same socket — event listeners are preserved             |
| IoPeer / BsPeer   | ✅         | Listeners remain on the client socket; server re-creates its side |
| Connector         | ✅         | Listeners remain; server bootstrap re-syncs state                 |
| IoMulti / BsMulti | ✅         | Multi layers are unaffected; local Io/Bs always available         |

### Cleanup

All connection handlers are cleaned up automatically on `tearDown()`. After tearDown, no callbacks will fire.

## Logging

Both `Server` and `Client` support structured logging via an injectable `ServerLogger` interface. Logging is opt-in — by default a zero-overhead `NoopLogger` is used.

### Logger implementations

| Class            | Purpose                                                       |
| ---------------- | ------------------------------------------------------------- |
| `NoopLogger`     | Default. All methods are empty — zero overhead in production. |
| `ConsoleLogger`  | Logs to `console.log`/`warn`/`error`. Good for development.   |
| `BufferedLogger` | Stores entries in memory. Ideal for test assertions.          |
| `FilteredLogger` | Wraps another logger, filtering by level and/or source.       |

### Injecting a logger

```ts
import { Server, Client, ConsoleLogger, BufferedLogger, FilteredLogger } from '@rljson/server';

// Console logging (development)
const server = new Server(route, io, bs, { logger: new ConsoleLogger() });
const client = new Client(socket, io, bs, route, { logger: new ConsoleLogger() });

// Buffered logging (testing)
const logger = new BufferedLogger();
const server = new Server(route, io, bs, { logger });
// After operations:
logger.entries;           // All log entries
logger.byLevel('error');  // Only errors
logger.bySource('Server.Multicast'); // Only multicast entries
logger.clear();           // Reset

// Filtered logging (production — errors and warnings only)
const filtered = new FilteredLogger(new ConsoleLogger(), {
  levels: ['error', 'warn'],
});
const server = new Server(route, io, bs, { logger: filtered });

// Filtered by source (only multicast traffic)
const trafficOnly = new FilteredLogger(new ConsoleLogger(), {
  levels: ['traffic'],
  sources: ['Server.Multicast'],
});
```

### Log levels

| Level     | Method                                            | What it captures                                                              |
| --------- | ------------------------------------------------- | ----------------------------------------------------------------------------- |
| `info`    | `logger.info(source, message, data?)`             | Lifecycle events: construction, init, tearDown, peer creation, multi rebuilds |
| `warn`    | `logger.warn(source, message, data?)`             | Duplicate ref suppression, loop prevention                                    |
| `error`   | `logger.error(source, message, error?, data?)`    | Failures during init, peer creation, multicast, multi rebuilds                |
| `traffic` | `logger.traffic(direction, source, event, data?)` | Socket traffic: inbound refs from clients, outbound multicasts to clients     |

### Log sources

Each log entry includes a `source` field identifying the component:

| Source             | Component                                             |
| ------------------ | ----------------------------------------------------- |
| `Server`           | Server lifecycle (init, addSocket, rebuild, refresh)  |
| `Server.Io`        | Server Io peer creation                               |
| `Server.Bs`        | Server Bs peer creation                               |
| `Server.Multicast` | Ref broadcasting between clients                      |
| `Client`           | Client lifecycle (init, tearDown, Db/Connector setup) |
| `Client.Io`        | Client Io multi setup, peer bridge, peer creation     |
| `Client.Bs`        | Client Bs multi setup, peer bridge, peer creation     |

### Custom logger

Implement the `ServerLogger` interface to integrate with any logging framework:

```ts
import type { ServerLogger } from '@rljson/server';

const myLogger: ServerLogger = {
  info(source, message, data?) { /* your logging framework */ },
  warn(source, message, data?) { /* ... */ },
  error(source, message, error?, data?) { /* ... */ },
  traffic(direction, source, event, data?) { /* ... */ },
};
```

## Server options

`ServerOptions` configures production behavior:

```ts
const server = new Server(route, io, bs, {
  logger: new ConsoleLogger(),     // Structured logging (default: NoopLogger)
  refEvictionIntervalMs: 60_000,   // Ref dedup sweep interval (default: 60 s, 0 = disable)
  peerInitTimeoutMs: 30_000,       // Peer handshake timeout (default: 30 s, 0 = disable)
  disableLocalCache: true,         // Pure relay mode — no local Io/Bs cache (default: false)
});
```

| Option                  | Default    | Description                                                                                                                                                                               |
| ----------------------- | ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `logger`                | NoopLogger | Structured logger for lifecycle, traffic, and error events.                                                                                                                               |
| `refEvictionIntervalMs` | 60 000     | Two-generation sweep interval for multicast ref dedup. Refs older than two intervals are forgotten, preventing unbounded memory growth.                                                   |
| `peerInitTimeoutMs`     | 30 000     | Maximum time `addSocket()` waits for a peer to initialize. Prevents hanging on unresponsive clients.                                                                                      |
| `syncConfig`            | undefined  | Sync protocol configuration (see below). Enables ACK aggregation, gap-fill, and enriched payloads.                                                                                        |
| `refLogSize`            | 1 000      | Maximum number of recent payloads retained in the ref log for gap-fill responses.                                                                                                         |
| `ackTimeoutMs`          | 10 000     | Timeout for collecting individual client ACKs before emitting the aggregated ACK. Falls back to `syncConfig.ackTimeoutMs`.                                                                |
| `disableLocalCache`     | false      | When true, the server skips creating local IoMem/BsMem caches. The server acts as a pure relay, reading data only from connected client peers. Useful for memory-constrained deployments. |
| `onRefArrived`          | undefined  | Hook awaited for every new ref before multicast. Receives `{ tenantId?, route, ref, sourceNodeId }`. If it throws, the ref is dropped (neither archived nor forwarded). See [EventHub archival hook](#eventhub-archival-hook--tenant-keyed-multicast). |
| `headOf`                | undefined  | Names the head a ref belongs to, for a route that carries several independent histories; the server holds and repeats the latest ref of every head. See [Several heads on one route](#several-heads-on-one-route). |
| `stamp`                 | undefined  | `{ domain, hub, stateFile?, minEpoch? }`. Stamps every ref this server relays with a `RefStamp`, so the fleet shares one order that no clock decides. See [Stamps](#stamps-one-order-for-the-fleet-from-no-clock). |
| `events`                | new `DbEvents` | The event model of `server.db`. Its hooks see every read and write a client makes on the hub's stores. See [Hooks on client reads and writes](#hooks-on-client-reads-and-writes). |
| `syncGroupId`           | undefined  | The sync group this server serves. It is added to the context of `onRefArrived` and to the traffic logs. See [Sync groups](#sync-groups). |

### Hooks on client reads and writes

Clients read and write the hub's stores through `server.db`, a `Db` of
`@rljson/db` over the hub's `IoMulti`. Every request passes the hooks of its
event model, `server.db.events`, with the context `{ peer: <client id> }`:

```ts
import { DbEvents } from '@rljson/db';

const events = new DbEvents();
events.beforeWrite(() => ({ refuse: 'read only' }), { tables: ['cars'] });
events.beforeRead((event) => ({
  filter: (row) => row.owner === event.context.peer,
}));

const server = new Server(route, io, bs, { events });
```

- A client added with a subject — `server.addSocket(socket, { subject })` —
  is served with the context `{ peer, subject }`: the hooks learn who the
  client acts for. Without one the context stays `{ peer }`.
- A refused request reaches the client as an error; a filter removes rows
  from what the client reads or writes.
- Hooks can also be added later: `server.db.events.beforeRead(…)`.
- The hub's own reads and writes through `server.io` and `server.ownIo` do not pass
  the hooks. The network control — which ref goes to which client — stays
  with the server.

## Client options

`ClientOptions` configures the client:

```ts
const client = new Client(socket, io, bs, route, {
  logger: new ConsoleLogger(),     // Structured logging (default: NoopLogger)
  peerInitTimeoutMs: 30_000,       // Peer handshake timeout (default: 30 s, 0 = disable)
  syncConfig,                      // Sync protocol config (default: undefined)
  clientIdentity: 'my-client-id',  // Stable client identity (default: auto-generated)
  maxConcurrentServes: 4,          // Hub requests served at once (default: 4)
  backpressure: {},                // Flow control for served reads (default: the hub's)
  peerReads: { nodeId, connect },  // Read from the senders of refs first (default: off)
});
```

| Option                | Default    | Description                                                                                                                         |
| --------------------- | ---------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `maxConcurrentServes` | 4          | How many of the hub's requests this client serves at once, rows and blobs together. When omitted, `SL_CLIENT_MAX_SERVES` from the environment (a positive whole number), else 4 — the hub's own limit. |
| `backpressure`        | hub's      | Flow control for those served reads (`highWaterMark`, `maxWaitMs`, `pollMs`, `onThrottle`, `serveTimeoutMs`). A wait is logged as `Hub throttled`. |
| `logger`            | NoopLogger | Structured logger for lifecycle, traffic, and error events.                                                                         |
| `peerInitTimeoutMs` | 30 000     | Maximum time `init()` waits for Io/Bs peers to initialize. Prevents hanging when the server is unreachable. Set to 0 to disable.    |
| `syncConfig`        | undefined  | Sync protocol configuration (see below). Passed through to the Connector for enriched payloads.                                     |
| `clientIdentity`    | undefined  | Stable client identity passed to the Connector. Auto-generated when `syncConfig.includeClientIdentity` is true and this is omitted. |
| `nodeId`            | undefined  | The node this client belongs to; told to the hub on every connect (`peerReadEvents.hello`). Defaults to `peerReads.nodeId`. |
| `peerReads`         | off        | Read announced data from the node that sent it before asking the hub — see [Peer reads](#peer-reads). |

## Sync protocol

The sync protocol is **opt-in** and backward-compatible. When `syncConfig` is provided to the server (and/or client), the system activates enriched payload forwarding, ACK aggregation, and gap-fill support.

### Enabling sync

```ts
import { Server, Client, ConsoleLogger } from '@rljson/server';
import type { SyncConfig } from '@rljson/server';

const syncConfig: SyncConfig = {
  causalOrdering: true,        // Attach seq numbers, detect gaps, serve gap-fill
  requireAck: true,            // Collect client ACKs, emit aggregated AckPayload
  includeClientIdentity: true, // Attach stable ClientId and timestamp to payloads
  ackTimeoutMs: 5_000,         // Per-ref ACK timeout (default: 10 s)
  maxDedupSetSize: 10_000,     // Max refs per dedup generation (default: 10 000)
  bootstrapHeartbeatMs: 30_000, // Periodic bootstrap heartbeat interval (optional)
};

// Server — enables ref log, ACK aggregation, gap-fill responder
const server = new Server(route, io, bs, { syncConfig });
await server.init();

// Client — passes SyncConfig to the Connector for enriched payloads
const client = new Client(socket, localIo, localBs, route, { syncConfig });
await client.init();
```

### What each flag does

| Flag                    | Server effect                                    | Client (Connector) effect                                    |
| ----------------------- | ------------------------------------------------ | ------------------------------------------------------------ |
| `causalOrdering`        | Stores payloads in ref log; responds to gap-fill | Attaches `seq` + `p`; detects gaps; requests gap-fill        |
| `requireAck`            | Collects per-client ACKs; emits aggregated ACK   | Awaits ACK via `sendWithAck()`; emits client ACK             |
| `includeClientIdentity` | Forwards `c` and `t` transparently               | Attaches stable `ClientId` and wall-clock timestamp          |
| `ackTimeoutMs`          | Controls server-side ACK collection timeout      | Controls client-side ACK wait timeout                        |
| `maxDedupSetSize`       | —                                                | Caps dedup set size per generation (two-generation eviction) |
| `bootstrapHeartbeatMs`  | Sends latest ref to all clients periodically     | — (handled server-side only)                                 |

### ACK flow

```text
Client A ──emit(ref)──► Server ──forward──► Client B, C
                        Server ◄──ackClient── Client B
                        Server ◄──ackClient── Client C
Client A ◄──ack──────── Server (ok: true, receivedBy: 2, totalClients: 2)
```

If not all clients ACK within the timeout, the server emits a partial ACK (`ok: false`).

### Gap-fill flow

```text
Client B detects seq gap (expected 6, got 8)
Client B ──gapfill:req──► Server (afterSeq: 5)
Client B ◄──gapfill:res── Server (refs with seq 6, 7)
```

The server maintains a bounded ref log (ring buffer) of recent payloads. When a client detects a sequence gap, it requests the missing refs. The server filters the ref log and responds with matching entries.

### Bootstrap (late joiner support)

When a new client connects, the server immediately sends the **latest known ref** via the `${route}:bootstrap` event. This ensures late-joining clients catch up without waiting for the next write.

```text
Client A ──emit(ref)──► Server          (Server tracks latestRef)
         ... time passes ...
Client B ──addSocket──► Server
Client B ◄──bootstrap── Server          ({ o: '__server__', r: latestRef })
Client B ──db.get(ref)──► Server ► A     (pull data on demand)
```

For additional resilience, configure `bootstrapHeartbeatMs` in `SyncConfig` to periodically broadcast the latest ref to all clients. Each client's dedup pipeline automatically filters refs it has already seen.

```ts
const syncConfig: SyncConfig = {
  bootstrapHeartbeatMs: 30_000, // Send latest ref to all clients every 30s
};
```

**Key details:**

- Bootstrap payload names the client that **produced** the state as its
  origin (`o`), and falls back to `'__server__'` for a ref the server seeded
- It carries `c` (the server's announce id) and `seq` (a count of distinct
  states), so a repeat of the same state is recognisably not news
- It carries `p`, the predecessors its producer declared, when there were
  any. A client that lost a message needs them to tell "the hub is ahead of
  me" from "the hub holds a state I already left" — both are a content hash
  it has seen before. `@rljson/fs-agent`'s anti-entropy relies on this
- The Connector's `_processIncoming()` handles dedup automatically
- If no ref has been seen yet (empty server), no bootstrap is sent
- Heartbeat timer calls `.unref()` so it doesn't keep the process alive

### State beacon (noticing a lasting disagreement)

`stateBeaconMs` sends the same announcement — `r`, `o`, `c`, `seq`, `p` — to
every client on its own event, `stateBeaconEvent(route)` from `@rljson/db` (`${route}:state`).
Off by default.

```ts
const server = new Server(route, io, bs, {
  syncConfig: { causalOrdering: true, includeClientIdentity: true },
  stateBeaconMs: 30_000,
});
```

It is **not** the bootstrap heartbeat. The connector does not listen to this
event, so nothing is applied because of it; it only lets a client notice that
it and the hub disagree and keep disagreeing. That is what
`@rljson/fs-agent`'s anti-entropy needs — and a periodic heartbeat, which
goes through every client's apply path, was measured net-harmful for exactly
that reason.

- Nothing is sent before the hub holds a state
- The timer calls `.unref()` and is cleared by `tearDown()`

### Several heads on one route

A route can carry several independent histories, each with its own head.
`headOf` names the head a ref belongs to. The server then holds the latest
ref of every head: a ref replaces the one of its own head and no other.

```ts
const server = new Server(route, io, bs, {
  stateBeaconMs: 30_000,
  // Refs look like `<name>:<hash>`: one head per name.
  headOf: (ref) => ref.slice(0, Math.max(0, ref.indexOf(':'))),
});
```

The bootstrap, its heartbeat and the state beacon then say every head held,
the one that changed last at the end. Without `headOf` they would say only
the ref that came last, so a client that missed another head's ref would
not hear of it until that head moved again.

- Each announcement carries `o`, `p` and `stamp` of its own head, and as
  `seq` the count of distinct states at which that head last changed. A
  repeat of one head therefore still reads as a repeat.
- A ref that a later ref of its own head replaced is relayed again when it
  returns. A ref of another head does not retire it.
- The `holders` of a payload are those of its own head: the nodes that hold
  a ref of that head, each with the newest one it holds. `server.holders`
  names per node the ref it was last named holder of.
- `seedLatestRef(ref)` seeds the head of `ref` when no client has set that
  head yet.
- `latestRef` is the ref relayed last, of any head; before any relay, the
  first one seeded.
- `headOf` must not throw and should return a small, bounded set of names:
  the server keeps every head until it is torn down and repeats each on
  every bootstrap, heartbeat and beacon. A relayed payload whose `r` is not
  a string is dropped before it reaches `headOf`.
- Omitted, every ref belongs to one head: the behaviour without the option.

### Stamps (one order for the fleet, from no clock)

With `stamp` set, the server gives every ref it relays a `RefStamp`:
`(domain, epoch, hub, n)` from `@rljson/rljson`, ordered by
`compareRefStamp`. It is a fact about the order in which this hub relayed the
refs, so two machines whose clocks disagree still order the same two refs the
same way.

```typescript
const server = new Server(route, io, bs, {
  stamp: {
    domain: 'office',              // the network domain this hub serves
    hub: nodeId,                   // this hub's node id
    stateFile: '/var/lib/node/stamp.json', // NOT in a store wiped at start
    minEpoch: highestEpochSeenAsClient,    // optional
  },
});
```

- **Who stamps.** The first server that relays a ref. A payload that already
  carries a stamp keeps it, on any server. A stamping server never replaces a
  stamp, so a ref relayed through two servers carries one stamp: the first
  one's. A ref announced again gets the stamp it got the first time, while
  the server remembers it.
- **Who hears it.** Every receiver, because the stamp is on the forwarded
  payload. The ref log (and so every gap-fill) and the `onRefArrived` context
  carry it too. So do the bootstrap and the state beacon, for the latest ref.
  The sender is excluded from the fan-out, so it is told its stamp on
  `${route}:stamp` (`StampPayload` `{ r, stamp }`). `@rljson/db`'s
  `connector.onStamp` reads it. A sender that announces a ref again is told
  its stamp again, even though the duplicate is not relayed: a sender
  announces again exactly when it lacks the stamp.
- **The epoch.** It is taken on construction: one more than the higher of the
  epoch in `stateFile` and `minEpoch`, and written back at once, so a restart
  takes the next one. A carried stamp of the same domain from this epoch or a later
  one moves the server above it, so the stamps it gives always order after every
  stamp it has relayed. A `stateFile` that cannot be written fails the
  construction: restarting at an old epoch would hand out duplicate stamps.
- **Taking office later.** A node that starts its server before it becomes
  hub would stamp in the epoch it took at start, older than the stamps it
  heard as a client meanwhile. When it takes office it calls
  `server.raiseStampEpoch(heard)` with the highest epoch it heard, and the
  server continues above it. Nothing changes when the server already stamps
  above that epoch; a server that does not stamp returns `undefined`.
- **Without `stamp`** the server relays exactly as before. It writes no stamp
  and sends no `:stamp` notice, and it still passes a carried stamp on. An
  EventHub between domains is such a server.

### Sync event names

All sync events are route-specific, generated by `syncEvents(route)`:

| Event                  | Direction       | Purpose                                    |
| ---------------------- | --------------- | ------------------------------------------ |
| `${route}`             | Bidirectional   | Ref broadcast (existing)                   |
| `${route}:ack`         | Server → Client | Aggregated delivery acknowledgment         |
| `${route}:ack:client`  | Client → Server | Individual client receipt confirmation     |
| `${route}:gapfill:req` | Client → Server | Request missing refs after detected gap    |
| `${route}:gapfill:res` | Server → Client | Supply missing refs from ref log           |
| `${route}:bootstrap`   | Server → Client | Latest ref on connect / periodic heartbeat |
| `${route}:state`       | Server → Client | State beacon (`stateBeaconMs`); never processed by the connector |
| `${route}:stamp`       | Server → Client | The stamp the sender's own ref got (`StampPayload` `{ r, stamp }`); only from a stamping server |

### Wire format reference

All payloads are JSON objects transmitted via socket events. The two required fields (`o`, `r`) provide backward-compatible self-echo filtering and ref identification. All other fields activate only when the corresponding `SyncConfig` flags are set.

#### ConnectorPayload

The main message transmitted between Connector and Server. Sent on event `${route}`.

| Field   | Type                    | Required | Activated by            | Purpose                                              |
| ------- | ----------------------- | -------- | ----------------------- | ---------------------------------------------------- |
| `r`     | `string`                | ✅        | always                  | The ref (InsertHistory timeId) being announced       |
| `o`     | `string`                | ✅        | always                  | Ephemeral origin of the sender (self-echo filtering) |
| `c`     | `ClientId`              | ❌        | `includeClientIdentity` | Stable client identity (survives reconnections)      |
| `t`     | `number`                | ❌        | `includeClientIdentity` | Client-side wall-clock timestamp (ms since epoch)    |
| `seq`   | `number`                | ❌        | `causalOrdering`        | Monotonic counter per (client, route) pair           |
| `p`     | `InsertHistoryTimeId[]` | ❌        | `causalOrdering`        | Causal predecessor timeIds                           |
| `cksum` | `string`                | ❌        | —                       | Content checksum for ACK verification                |
| `stamp` | `RefStamp`              | ❌        | `ServerOptions.stamp`   | Where the first stamping hub placed the ref in its relay order; kept by every later server |
| `src`   | `string`                | ❌        | the sender's hello      | Node id of the connection the hub received the ref from; set by the hub only — see [Peer reads](#peer-reads) |

**Minimal** (backward-compatible, no SyncConfig):

```json
{ "o": "1700000000000:AbCd", "r": "1700000000001:EfGh" }
```

**Fully populated** (all SyncConfig flags enabled):

```json
{
  "o": "1700000000000:AbCd",
  "r": "1700000000001:EfGh",
  "c": "client_V1StGXR8_Z5j",
  "t": 1700000000001,
  "seq": 42,
  "p": ["1700000000000:XyZw"]
}
```

#### AckPayload

Server → Client acknowledgment. Sent on event `${route}:ack` after the server has collected individual client ACKs (or after a timeout).

| Field          | Type      | Required | Purpose                                                       |
| -------------- | --------- | -------- | ------------------------------------------------------------- |
| `r`            | `string`  | ✅        | The ref being acknowledged                                    |
| `ok`           | `boolean` | ✅        | `true` if all clients confirmed; `false` on timeout / partial |
| `receivedBy`   | `number`  | ❌        | Count of clients that confirmed receipt                       |
| `totalClients` | `number`  | ❌        | Total receiver clients at broadcast time                      |

**Full ACK example:**

```json
{ "r": "1700000000001:EfGh", "ok": true, "receivedBy": 3, "totalClients": 3 }
```

**Partial / timed-out ACK:**

```json
{ "r": "1700000000001:EfGh", "ok": false, "receivedBy": 1, "totalClients": 3 }
```

#### GapFillRequest

Client → Server request for missing refs. Sent on event `${route}:gapfill:req` when a Connector detects a sequence gap.

| Field         | Type                  | Required | Purpose                                                |
| ------------- | --------------------- | -------- | ------------------------------------------------------ |
| `route`       | `string`              | ✅        | The route for which refs are missing                   |
| `afterSeq`    | `number`              | ✅        | Last sequence number the client successfully processed |
| `afterTimeId` | `InsertHistoryTimeId` | ❌        | Alternative anchor if sequence numbers are unavailable |

```json
{ "route": "/sharedTree", "afterSeq": 5, "afterTimeId": "1700000000000:AbCd" }
```

#### GapFillResponse

Server → Client response containing missing refs. Sent on event `${route}:gapfill:res`, ordered chronologically (oldest first).

| Field   | Type                 | Required | Purpose                                         |
| ------- | -------------------- | -------- | ----------------------------------------------- |
| `route` | `string`             | ✅        | The route this response corresponds to          |
| `refs`  | `ConnectorPayload[]` | ✅        | Ordered list of missing payloads (oldest first) |

```json
{
  "route": "/sharedTree",
  "refs": [
    { "o": "1700000000000:AbCd", "r": "1700000000006:MnOp", "seq": 6 },
    { "o": "1700000000000:AbCd", "r": "1700000000007:QrSt", "seq": 7 }
  ]
}
```

#### SyncConfig flag → field activation summary

| SyncConfig flag         | Payload fields activated       | Events activated               |
| ----------------------- | ------------------------------ | ------------------------------ |
| _(none / default)_      | `o`, `r`                       | `${route}` only                |
| `causalOrdering`        | + `seq`, `p`                   | + `gapfill:req`, `gapfill:res` |
| `requireAck`            | _(no extra fields)_            | + `ack`, `ack:client`          |
| `includeClientIdentity` | + `c`, `t`                     | _(no extra events)_            |
| All flags combined      | `o`, `r`, `c`, `t`, `seq`, `p` | All 5 events                   |

#### ClientId format

A `ClientId` is a 12-character [nanoid](https://github.com/ai/nanoid) prefixed with `"client_"` for easy identification in logs:

```
client_V1StGXR8_Z5j
```

Unlike a Connector's ephemeral `origin` (which changes on every instantiation), a `ClientId` should be generated once and stored (e.g. in localStorage) so it persists across reconnections.

## EventHub archival hook & tenant-keyed multicast

The server has two additive features to support persistent cross-network relays (e.g. an EventHub running on a cloud platform). Both are zero-cost and backwards compatible when unused.

### `onRefArrived` archival hook

```ts
const server = new Server(route, io, bs, {
  onRefArrived: async ({ tenantId, route, ref, sourceNodeId }) => {
    await db.insert('eh_refs', { tenantId, route, ref, sourceNodeId });
  },
});
```

- Invoked (awaited) for every new ref BEFORE the multicast fan-out.
- Receives `{ tenantId?: string, syncGroupId?: string, route: string, ref: string, sourceNodeId: string }`.
  - `syncGroupId` is `ServerOptions.syncGroupId`; absent on a server that serves no sync group.
  - `tenantId` is the value pinned on `socket.data.tenantId` on the sender's socket by an external auth middleware (e.g. a Socket.IO namespace middleware). `undefined` if none was set.
  - `sourceNodeId` is the server-internal client id of the sender socket.
- **If the hook throws, the ref is dropped** — it is neither archived nor forwarded. This is intentional: archival failure must not silently lose data downstream.

### Tenant-keyed multicast

When sockets have `data.tenantId` set by an external auth middleware, the server scopes multicast to sockets sharing the same `tenantId`:

| Sender's `socket.data.tenantId` | Receivers that get the ref                |
| ------------------------------- | ------------------------------------------ |
| `"t1"`                          | only sockets with `data.tenantId === "t1"` |
| `undefined`                     | only sockets with `data.tenantId === undefined` |

Cross-tenant delivery is impossible by construction. Sockets without `data.tenantId` behave exactly as before, so non-tenant deployments are unaffected.

## Lifecycle management

### Graceful shutdown

```ts
// Server
await server.tearDown();
// Stops eviction timer, removes all listeners, clears clients, closes IoMulti.
console.log(server.isTornDown); // true

// Client
await client.tearDown();
// Calls connector.tearDown() (removes socket listeners),
// closes IoMulti, clears Bs references, resets Db/Connector.
```

### Removing a client

```ts
// Manual removal by clientId
const clientIds = Array.from(server.clients.keys());
await server.removeSocket(clientIds[0]);

// Automatic: clients are removed when their socket emits 'disconnect'
```

## Self-Organizing Node

`Node` is the whole of an rljson node — the same on every machine, whatever
its role. It brings together the network (`@rljson/network`: discovery, hub
election), a hub service for every route, and the routes this node takes part
in.

```text
Node
├── one port, open in every role   probes, hub connections, peer connections
├── hub service (HubRoutes)        one Server per route, created on demand;
│                                  takes route clients only while this node is hub
└── route members                  per route: a client of the elected hub —
                                   over loopback while this node is hub —
                                   with local stores it serves to peers
```

The hub service never moves; only who connects to it does. When the network
elects another hub, every member stops and starts again on the new hub's
address. The local stores stay.

### Quick start

```ts
import { ClientRoute, HubRoutes, Node } from '@rljson/server';

const node = new Node(
  {
    domain: 'office-sync',
    port: 3000,
    // The hub service: routes it starts with, stores and options per route
    hub: {
      treeKeys: ['fileTree'],
      createStores: async (treeKey) => ({ io: myRelayIo(treeKey), bs: myRelayBs(treeKey) }),
      serverOptions: (treeKey) => ({ syncConfig }),
    },
    // The routes this node takes part in
    members: [
      new ClientRoute({
        treeKey: 'fileTree',
        openStores: async () => ({ io: localIo, bs: localBs }),
        createAgent: async ({ client, socket, route }) => startMySync(client, socket, route),
      }),
    ],
    peerReads: { timeoutMs: 1000 },   // optional
  },
  {
    // The port: one HTTP + Socket.IO server, open in every role
    createPortTransport: async (port) => myPortTransport(port),
    // A route client's connection: handshake { treeKeys: [treeKey] }. Only
    // members that connect through the node need it (ClientRoute); without it
    // their start is refused.
    connectHub: (address, { treeKey, signal }) => dial(address, { treeKeys: [treeKey] }, signal),
    // A peer's connection: handshake { treeKeys: [treeKey], peerRead: true }
    connectPeer: (address, { treeKey, signal }) => dial(address, { treeKeys: [treeKey], peerRead: true }, signal),
  },
);

node.on('role-changed', ({ current }) => { /* e.g. raise stamps on becoming hub */ });
node.on('hub-changed', ({ current }) => { /* members moved to `current` */ });
await node.start();
```

### The port

`createPortTransport(port)` returns a `PortTransport`:

- `accept(check)` — the node's gate, `check: (handshake) => boolean`. Refuse a
  connection whose handshake fails it **before** accepting it (a Socket.IO
  middleware), so the client gets a connect error and retries. The node
  accepts peers always and route clients only while it is hub — a client that
  dials a node that is not hub fails fast instead of syncing with nobody.
- `acceptVerdicts?(check)` — optional, for a transport that can wait for a
  verdict and refuse a sync group subscription in its handshake, with the
  reason (see [Sync groups](#sync-groups)). A node calls it instead of
  `accept` when the transport has it.
- `onConnection(handler)` — every accepted connection with its handshake
  `{ treeKeys?, peerRead?, syncGroupId?, subject? }`.
- `close()`.

The port is the target of the network's probes too, so the node switches the
network's own probe listener off (`probing.listen: false`).

### Route members

A member is a `RouteMember`: `start(context)`, `stop()`, `servePeer(socket)`,
`close()`. Two come with the package:

- **`ClientRoute`** — in this process: a `Client` over local stores opened once,
  an optional agent on it, and a `PeerReadServer` over the same stores. The
  client is built without a route — the agent owns the route's connector — and
  says hello with the node id.
- **`WorkerRoute`** — in a worker (a child process): `launch(context)` starts
  it with the hub address, node id and a channel tag; it returns
  `{ channel, exited, stop() }`. The worker connects to the hub itself and calls
  `serveWorkerRoute({ channel: process, tag, io, bs })`: peers are served through
  the channel from the stores the worker owns, and the worker resolves peers
  through the parent; `stats` counts what it served. A worker that exits on
  its own is started again after
  `respawnMs`. Spawn it with `serialization: 'advanced'`, so Buffers cross the
  channel as such.

### Following the hub

- Members move on every role, hub or topology change, after
  `reconnectDelayMs` (1500 ms), one move at a time.
- A member whose start fails is started again after `retryMs` (3000 ms) while
  the hub stays the same — unless the hub refused its sync group subscription
  (see [Sync groups](#sync-groups)): such a member waits for another hub or
  `node.restartMember()`.
- A drift check (`driftCheckMs`, 30 000 ms) moves members an event left behind.
- **Alone** (`aloneHubMs`, 12 000 ms): the network elects nobody without
  peers to probe. A node that knows no peer and no hub for that long acts as
  its own hub — its members connect over loopback — and yields as soon as a
  peer appears or the network names a hub. A move that fails at start is
  tried again after `retryMs`.
- **Hub self-check** (`hubSelfCheckMs`, 20 000 ms): a hub that no other node
  reached while other nodes exist steps down — it excludes itself from the
  election and hands the hub to the longest-running peer the probes reached.
  Its own members do not count: they connect over loopback.

### API

| Property / Method      | Description                                                 |
| ---------------------- | ----------------------------------------------------------- |
| `node.start()`         | Identity, hub service, port, network; members follow the hub |
| `node.stop()`          | Members, port, hub service, network                         |
| `node.nodeId`          | This node's id (after the first start)                      |
| `node.role`            | `'hub'`, `'client'` or `'unassigned'`                       |
| `node.topology`        | The network topology right now                              |
| `node.hubRoutes`       | The hub service: every route's `Server` (`servers`, `server(treeKey)`) |
| `node.hubAddress`      | The hub the members connect to (`ip:port`)                  |
| `node.members`         | The members by tree key; a member of a sync group by `Node.memberKey(treeKey, syncGroupId)` |
| `node.closePort()`     | Drop off the network like a crash: port and hub service close |
| `node.openPort()`      | Open them again                                             |
| `node.addMember(m)`    | Take part in a route from now on; starts on the current hub |
| `node.removeMember(k, g?)` | Leave a route — of sync group `g`, if given: its member stops and is closed |
| `node.restartMember(k, g?)` | Start a member again on the current hub — e.g. one the hub refused, once its subject may subscribe; returns whether it started |
| `node.recheckSubscriptions()` | Sync group mode: ask `authorizeSubscription` again for every connection, those still being set up included, and cut the refused ones; returns the cuts |
| `node.subscriptionCount` | Hub connections of sync groups, those still being set up included |
| `node.networkManager`  | The network manager (manual hub assignment, exclusions)     |
| `node.on/off(event)`   | `'role-changed'`, `'hub-changed'`, `'ready'` (every member runs on the hub — after a move, or once the last failed start succeeded on its retry), `'stopped'`, `'sync-group-refused'` (the hub refused a member's sync group subscription, in the handshake or on its connection)   |

### HubRoutes

The hub service on its own: one `Server` per route, each with its own stores
(`createStores(treeKey)`) and options (`serverOptions(treeKey)`). A connection
names its route (`addSocket(socket, treeKeys)`); a route nobody configured is
created on its first connection, once, however many connect at the same time.
A connection that names no route, or several, is a legacy client and joins
every route that exists (`legacySockets` counts them). `connectedNodes` lists
the nodes connected to any route, as their clients said hello.

A connection of a sync group — `addSocket(socket, [treeKey], { syncGroupId,
subject })` — reaches that sync group's server of its route only, created on
demand with stores of its own (`createSyncGroupStores(treeKey, syncGroupId)`,
`serverOptions(treeKey, syncGroupId)`, `syncGroupId` set on the server). The
hub's `createStores(treeKey)` is never asked for a server of a sync group;
without `createSyncGroupStores` the hub refuses to create one. It names
exactly one route. `server(treeKey, syncGroupId)`,
`syncGroupServers(syncGroupId)` and `syncGroupIds` look them up;
`removeSocket(socket, treeKey, syncGroupId?)` takes a connection off its
server at once.

### Sync groups

A sync group is a set of clients that share a route's data with each other
and with nobody else. The hub separates sync groups by giving each one a
server per route, with stores of its own — never inside one server.

> **Sync groups are not access control yet.** They separate the hub's
> servers, and `authorizeSubscription` decides who subscribes to which. But
> **peer reads are not checked**: whoever reaches a node's port reads any
> member's local stores, with a handshake `{ peerRead: true, treeKeys:
> [treeKey], syncGroupId }` — in every role, in either mode. And the node
> **does not verify the subject**: it trusts it as the transport hands it
> over. Until both are checked, keep a node's port where only trusted nodes
> reach it, and let the transport verify the subject.

**Hub side.** `NodeConfig.syncGroups` switches the hub service into sync
group mode:

```ts
const node = new Node(
  {
    // …
    syncGroups: {
      // boolean | { allowed, reason? } | a promise of either
      authorizeSubscription: async (subject, syncGroupId, treeKey) =>
        (servedRoutes.has(treeKey) &&
          (await members(syncGroupId)).includes(subject.user as string)) || {
          allowed: false,
          reason: 'not a member of this sync group',
        },
      // Required: the stores of each sync group's server of a route. The
      // hub's own createStores(treeKey) is never used for them.
      createStores: async (treeKey, syncGroupId) => ({
        io: myRelayIo(`${syncGroupId}/${treeKey}`),
        bs: myRelayBs(`${syncGroupId}/${treeKey}`),
      }),
    },
  },
  deps,
);

// Later, when memberships changed:
const cut = await node.recheckSubscriptions(); // [{ syncGroupId, treeKey, subject, reason }]
```

- A hub connection must name a sync group and a subject in its handshake
  (`{ treeKeys: [treeKey], syncGroupId, subject }`), and exactly one route;
  `authorizeSubscription(subject, syncGroupId, treeKey)` decides on
  everything else. A refusal without a
  reason is sent as `subscription refused`, a check that throws as
  `subscription check failed`.
- **Refuse the routes you do not serve.** The hub creates a sync group's
  server of a route on its first connection; a check that ignores `treeKey`
  lets a subject make the hub create servers for invented routes. Servers of
  a sync group are not released yet.
- A revoked subscription stays until the app calls `recheckSubscriptions()`.
  It asks for every connection the node keeps, those still being set up
  included, all at once; a connection cut while it is set up is never
  served.
- **Every server of a sync group gets its stores from
  `syncGroups.createStores(treeKey, syncGroupId)`** — required in this mode,
  so a sync group never silently shares the stores of another one.
- Without `syncGroups`, a hub connection that names a sync group is refused
  with `sync groups are not enabled`; everything else works as before.
- Peer reads are not checked (see the note above).
- **The subject is trusted as the handshake carries it.** The transport has
  to verify it, e.g. as a signed token it checks in its middleware.
- The hooks of the sync group's `server.db` see the subject in their
  context: `{ peer, subject }`.

**How a refusal reaches the connecting side.** A transport with
`acceptVerdicts(check)` gets the node's full check (`PortCheck`): it answers a
`PortVerdict` `{ allowed, reason? }` for sync group connections, possibly as a
promise. The transport awaits it and refuses with the reason in its connect
error, marked as a refusal — in Socket.IO, an error with the reason as message
and `data` handed to `next` in the middleware, which the client receives as
its `connect_error`. `false` is no refusal of a subscription (the node is not
hub): the client retries.

```ts
// The port
const transport: PortTransport = {
  accept: (c) => (check = c), // used only by nodes without acceptVerdicts support
  acceptVerdicts: (c) => (check = c),
  onConnection: (h) => (handler = h),
  close,
};
io.use(async (socket, next) => {
  const answer = await check(handshakeOf(socket.handshake.auth));
  if (answer === true || (typeof answer === 'object' && answer.allowed)) next();
  else if (typeof answer === 'object') {
    next(Object.assign(new Error(answer.reason), { data: { refused: true } }));
  } else next(new Error('Not accepted'));
});

// connectHub
socket.once('connect_error', (error) =>
  reject(error.data?.refused ? new SubscriptionRefusedError(error.message) : error),
);
```

A transport with `accept(check)` only — typed `(handshake) => boolean`, as
before sync groups — gets a synchronous check: peers pass, route clients only
while the node is hub, and in sync group mode a connection passes when it
names a sync group, a subject and one route. `authorizeSubscription` is then
asked when the connection arrives. Whenever the node refuses an arrived
connection — there, or in `recheckSubscriptions()` — it sends
`syncGroupEvents.refused` (`'syncGroup:refused'`) with
`{ reason, syncGroupId?, treeKey? }` and disconnects it.

**Member side.** A member names its sync group:

```ts
new ClientRoute({
  treeKey: 'fileTree',
  syncGroup: { syncGroupId: 'team-a', subject: signedToken },
  openStores,
});
```

- `connectHub` gets `{ treeKey, signal, syncGroupId, subject }`; put both
  into the handshake. `connectPeer` gets the `syncGroupId`, so a peer reaches
  the member of the same sync group.
- One connection per sync group: a node keeps one member per route and sync
  group (`Node.memberKey(treeKey, syncGroupId)`).
- A `WorkerRoute` gets `syncGroupId` and `subject` in its launch context.
- When the hub refuses or cuts a member, the node logs it and emits
  `'sync-group-refused'` with the refusal — for a refusal on the connection,
  and for one in the handshake: the start of a member that rejects with a
  `SubscriptionRefusedError` (as `ClientRoute` does when `connectHub` throws
  it).
- **A refused member is not started again on its own.** Asking again would
  only be refused again, so the node does not retry a start the hub refused —
  in the handshake, or on the connection the start opened. The member starts
  again when the hub changes (every member moves then), or when the app calls
  `node.restartMember(treeKey, syncGroupId)`, e.g. after the subject got the
  right. Any other failed start is retried after `retryMs` as before. A
  `WorkerRoute` connects to the hub on its own: the node sees no refusal of
  its connection.

## Peer reads

The hub is the only node that serves data: every client pulls an announced
ref's data from it, and the hub pulls it from whoever has it. Peer reads take
that load off the hub. A client reads announced data from the node that **sent**
the ref first, and asks the hub only for what that node cannot give in time.

It is an optimization, never a duty. The hub stays the safe path: a peer that
is gone, slow, silent, unknown or without the data costs a read at most
`timeoutMs`, and the read then goes to the hub exactly as before.

### How it works

```text
A writes, announces ref ──► hub relays { r, src: 'node-A' } ──► B, C, D
B reads the ref's rows/blobs:
  1. local store                          (as before)
  2. A directly — peer read, one hop      (new; bounded by timeoutMs)
  3. the hub, with its full cascade       (as before; the safe fallback)
```

- **The source travels with the ref.** A client with peer reads tells its hub
  its node id on connect (`peerReadEvents.hello`). The hub names that node as
  `src` on every ref it relays from the connection, and removes a `src` a
  sender set itself.
- **The hub names the holders.** Per route it knows which node holds which
  ref: the sender of every relayed ref, and every node whose client says it
  holds one (`syncEvents(route).held`). It sends each client the holders of
  its own tenant as `holders` on relayed refs, the bootstrap, the heartbeat
  and the state beacon, and forgets a node with its last connection
  (`server.holders`). A late joiner so has its sources from the first read.
- **A client says what it holds.** A client with a node id checks its local
  store after each ref it receives — every row under the ref, through
  `MissingRows` of `@rljson/db` — and tells the hub `held` once nothing is
  missing, checking again while the data is still arriving
  (`heldRecheckMs`). No agent code is involved; blobs are not checked, a
  holder that lacks one answers "don't have it".
- **Sources are hints, in order.** A read carries no ref, so a client asks the
  nodes that recently sent it refs (within `sourceTtlMs`), then the holders
  of the current ref, the holders of older refs, and the other nodes of its
  site (`siteNodes`); the hub last. A wrong hint costs a quick "don't have
  it". `client.peerReads.sources` shows the order.
- **Small reads race, bulk reads spread.** A row read by a where clause, a
  blob's block list or properties ask the first `maxSourcesPerRead` at once.
  Rows by their hashes and blocks ask one peer — the least busy — and the next
  on a miss, so a catch-up is spread over the peers and each block is sent
  once. At most `maxBusyPeers` peers are busy and `maxReadsPerPeer` reads run
  on one; a read without room waits for it within its own timeout.
- **The peers sit inside the hub's slot.** `PeerFirstIo` / `PeerFirstBs` wrap
  the client's Io/Bs to the hub: peers first, then the hub, whose answer —
  rows, nothing, or an error — is returned unchanged. To the client's multi
  it is the same member as before, so a failing peer never turns "not found"
  into an error.
- **A peer answers from its local stores only.** `PeerReadServer` serves the
  node's own Io/Bs — the same `IoServer`/`BsServer` a hub uses — and never
  forwards a question, so nothing cascades. It is read-only: writes, table
  changes, deletes and closing are refused. It serves under backpressure and
  a serving gate (`maxConcurrentServes`, default `SL_CLIENT_MAX_SERVES` or 4).
- **A failing peer is skipped.** A timeout, a refused or broken connection
  counts as a failure; the peer is skipped for `downMs`, or until it sends a
  ref or the hub names it holder of the current ref it did not hold before —
  a connection refused while its route was still starting must not keep the
  reads of what it then sends away from it. A connection that
  ends mid-read ends the read at once. A blob is read block by block, each
  block from a peer that holds it, otherwise from the hub — blocks are
  content-addressed, so a stream that loses its peer goes on from the hub
  with the same bytes. A read holds nothing once it is answered.

### With a Node

Give the node bounds (`peerReads`) and a way to dial peers (`connectPeer`).
Its port already takes peer connections in every role and hands them to the
member of the route they name. Members get `context.peerReads`; a source
resolves to an address through `NetworkManager.resolvePeerAddress` — never
this node, never the hub, which is asked anyway.

```ts
const node = new Node(
  { domain, port, hub, members, peerReads: { timeoutMs: 1000 } },
  { createPortTransport, connectHub, connectPeer },
);
```

### With a Client

```ts
const client = new Client(socket, io, bs, route, {
  peerReads: {
    nodeId: 'node-B',                       // sent to the hub
    connect: async (nodeId, signal) => sock, // a socket to that node, or undefined
  },
});
await client.init();
client.peerReads?.stats; // { hits, waits, misses, failures, bySource, hub }
// bySource: per node { reads, rows, bytes } it answered
// hub: { reads, rows, bytes } the hub answered because no peer could
```

### Options

| Option              | Default  | Meaning                                                    |
| ------------------- | -------- | ---------------------------------------------------------- |
| `timeoutMs`         | 1 000    | Longest a row read or blob lookup waits for the peers       |
| `blobTimeoutMs`     | 10 000   | Longest one block (up to 4 MB) may take on a peer           |
| `connectTimeoutMs`  | 3 000    | Longest opening a peer connection may take                  |
| `sourceTtlMs`       | 60 000   | How long a node stays a source after its last ref           |
| `maxSourcesPerRead` | 2        | Sources a small read asks at once                           |
| `maxBusyPeers`      | 4        | Peers bulk reads keep busy at once                          |
| `maxReadsPerPeer`   | 2        | Bulk reads one peer serves at once                          |
| `siteNodes`         | none     | The site's other nodes, asked after the holders; a `Node` passes its topology |
| `maxConnections`    | 8        | Peer connections kept open; the least recently used goes    |
| `idleMs`            | 60 000   | A peer connection unused this long is closed                |
| `downMs`            | 30 000   | A failed peer is skipped this long, unless it sends a ref or holds a new current ref first |

The serving side is bounded per member (`ClientRoute`/`WorkerRoute` option
`serve`: `maxConcurrentServes`, `backpressure`).

## Architecture Overview

### Pull-Based Reference Architecture

@rljson/server implements a **pull-based architecture** where data is retrieved on-demand using content-addressed references (hashes), not automatically pushed between clients. This fundamentally differs from traditional sync systems:

### Key principle: references flow, data is pulled

```text
Reference Flow: Client A → Server → Client B (broadcast)
Data Flow:      Client A ← Server ← Client B (pulled on query)
```

### How It Works

1. **Client A stores data locally** (writes to priority 1 layer)

   ```ts
   const results = await db.insert(route, [data]);
   const ref = results[0]._hash;
   ```

2. **Client A broadcasts reference** (not the data)

   ```ts
   socket.emit(route.flat, ref);
   ```

3. **Client B receives reference** via multicast

   ```ts
   socket.on(route.flat, (ref) => { /* ... */ });
   ```

4. **Client B queries by reference**

   ```ts
   const result = await db.get(route, { _hash: ref });
   ```

5. **Server automatically pulls from Client A**
   - Client B's query goes to its IoMulti (priority 1: local, not found)
   - Falls back to IoPeer → Server (priority 2)
   - Server's IoMulti cascades: priority 1 (local cache), then priority 2 (IoPeer[Client A])
   - Data flows back: Client A → Server → Client B

**This cascade happens automatically** - no explicit pull operation needed.

### Three Storage Types

#### 1. Io Data (Tables)

- **What**: Relational tables (Cake, Cell, custom content types)
- **Storage**: IoMulti (local Io + IoPeer instances)
- **Query**: `db.get(route, { _hash: ref })`
- **Use Cases**: Structured data, records, metadata

#### 2. Bs Data (Blobs)

- **What**: Binary blobs (files, images, videos)
- **Storage**: BsMulti (local Bs + BsPeer instances)
- **Query**: `bs.get(blobHash)` after getting ref from Io table
- **Use Cases**: Large files, media content
- **Pattern**: Store blob → get hash → store hash in Io table → others query by hash

#### 3. Tree Data (Hierarchical)

- **What**: JSON objects converted to tree structures
- **Storage**: In Io layer with special 'trees' content type
- **Conversion**: `treeFromObject(jsObject)` creates Tree[] array
- **Root**: Last element in array (`trees[trees.length - 1]._hash`)
- **Query**: `db.get(route, { _hash: rootHash })` returns ALL related nodes
- **Use Cases**: Configuration objects, nested data structures

### Client-to-Client Communication

### Pattern: Insert on Client A, Get on Client B

```ts
// Setup: All parties create table definitions
await server.createTables({ withInsertHistory: [tableCfg] });
await clientA.createTables({ withInsertHistory: [tableCfg] });
await clientB.createTables({ withInsertHistory: [tableCfg] });

// Client A: Insert data locally
const result = await dbA.insert(route, [{ name: 'Tesla', model: 'Model S' }]);
const ref = result[0]._hash;

// Client A: Broadcast reference
clientA.socket.emit(route.flat, ref);

// Client B: Listen and pull data
clientB.socket.on(route.flat, async (ref) => {
  // This query automatically cascades through server to Client A
  const data = await dbB.get(route, { _hash: ref });
  console.log(data.rljson.cars._data[0]); // { name: 'Tesla', ... }
});
```

**Server never stores the car data** - it only proxies the query from Client B to Client A.

### Why Pull-Based?

| Aspect              | Pull-Based (@rljson/server)   | Push-Based (Traditional)     |
| ------------------- | ----------------------------- | ---------------------------- |
| **Network Traffic** | Minimal (only refs)           | High (all data replicated)   |
| **Data Freshness**  | Always latest (pull on query) | Can be stale (cached copies) |
| **Storage**         | Single source of truth        | Multiple copies to sync      |
| **Bandwidth**       | Low (on-demand only)          | High (push all changes)      |
| **Offline**         | Works fully offline           | Needs sync when reconnected  |
| **Conflicts**       | None (read from source)       | Requires resolution logic    |

### When to Use @rljson/server

✅ **Good fit:**

- Local-first applications with occasional sharing
- Collaborative tools where users own their data
- Media sharing apps (store locally, share by reference)
- Configuration management (pull config by root hash)
- Document collaboration (pull latest version by ref)

❌ **Not ideal for:**

- Real-time collaborative editing (character-by-character)
- Systems requiring strong consistency guarantees
- Centralized storage where server must have all data
- Automatic background sync without references

### Key Design Principles

1. **Local-First**: All writes go to local storage only
2. **Content-Addressed**: Everything referenced by hash
3. **Reference-Based Discovery**: Need a reference to query data
4. **Automatic Cascade**: IoMulti/BsMulti handle priority traversal
5. **Server as Proxy**: Server doesn't store client data, only routes queries
6. **Pull on Demand**: Data retrieved only when explicitly queried

### Next Steps

- See [README.architecture.md](README.architecture.md) for detailed architecture documentation
- See [test/server.spec.ts](test/server.spec.ts) for comprehensive integration examples
- See [src/example.ts](src/example.ts) for a basic usage example
