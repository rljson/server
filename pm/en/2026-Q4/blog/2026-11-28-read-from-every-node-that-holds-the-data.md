<!--
@license
Copyright (c) rljson

Use of this source code is governed by terms that can be
found in the LICENSE file in the root of this package.
-->

# Read from every node that holds the data

## Motivation

- A node that catches up used to read what it lacked from the node that
  sent the change, and from the hub otherwise. A node that starts over, or
  one that joins late, knows no sender: it read everything from the hub.
- The hub carried that traffic and the memory for it, and a site grows by
  exactly such nodes.
- The data is there: every node that synced a route holds its rows and
  blocks. Nobody knew which node held which state.

## Strategy

- The hub names, per route, which node holds which state: the holders.
- A client tells its hub when it holds a ref completely.
- `PeerReads` asks recent senders first, then the holders of the current
  ref, the holders of older refs, the other nodes of the site, and the hub
  last.
- Bulk reads spread over the peers instead of racing them, within bounds.
- A peer that failed is asked again as soon as it shows it is up.

## The hub names the holders

- Per route and per tenant, the hub keeps the newest ref each node holds:
  the sender of every relayed ref, and every node whose client sends
  `syncEvents(route).held`. `server.holders` shows them.
- It sends each client its own tenant's holders as `holders` on relayed
  refs, the bootstrap, the heartbeat and the state beacon.
- The ref log keeps no holders: a gap-fill replays old payloads, and their
  holders would be stale. A node is forgotten with its last connection.

## A client says what it holds

- With a node id, a client checks after each ref it receives whether its
  local store holds every row under it (`MissingRows` of `@rljson/db`).
- `HeldReporter` sends `held` once that is true and checks again while data
  arrives (`heldRecheckMs`, default 1, 2, 5, 10, 30 and 60 s), and once
  more after a reconnect.

## Every node of the site is a source

- `PeerReads` ranks its sources: recent senders, holders of the current
  ref, holders of older refs, then `siteNodes`. `setHolders`, `sources` and
  `holders` show what it knows.
- A `Node` gives its members the other nodes of its topology
  (`RoutePeerReads.siteNodes`), neither itself nor the hub. A worker asks
  its parent for a copy (`__worker:siteNodes`, `siteNodesRefreshMs`).
- Rows by their hashes and blocks go to one peer at a time, the least busy
  first, the next on a miss: each block is sent once. `maxBusyPeers` (4)
  and `maxReadsPerPeer` (2) bound them; a read without room waits within
  its timeout rather than going to the hub. Small reads still race.
- `stats` counts `waits`, `bySource` (per node `reads`, `rows`, `bytes`)
  and `hub`, which `PeerFirstIo` and `PeerFirstBs` credit through
  `creditHub` when no peer could answer.

## A failed peer comes back at once

- A connection that fails puts a peer aside for `downMs` (30 s). A peer
  whose route was still starting refused the first connection and was then
  skipped for every read of what it sent next.
- A node that sends a ref, or that the hub names holder of the current ref
  it did not hold before, is asked again at once. One that keeps its old
  ref stays aside.
- With that, no caller can reach a down node any more: the guard in
  `_link` went, and the doc says who decides.

## Dependency updates

- `@rljson/db` brings `MissingRows`: the rows under a ref a store lacks.
- `@rljson/rljson` brings `RouteHolders`, `HeldPayload`,
  `ConnectorPayload.holders` and `syncEvents(route).held`.

## Result

- Measured on a site of three nodes: a node that started over caught up
  18 MB in 5.8 s, all of it from the other nodes; the hub sent it nothing
  and stayed below 240 MB. A late joiner's first reads went to a peer.
- 861 tests, coverage at 100 %.

## Open Points

- How much less memory the hub needs than without peer reads was not
  measured: on three nodes and 34 MB the difference is within noise.
- `PeerReads` stays off unless a `Node` is given bounds.
