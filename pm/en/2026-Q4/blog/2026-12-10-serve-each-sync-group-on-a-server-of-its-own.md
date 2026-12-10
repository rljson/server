<!--
@license
Copyright (c) rljson

Use of this source code is governed by terms that can be
found in the LICENSE file in the root of this package.
-->

# Serve each sync group on a server of its own

## Motivation

- A sync group is a set of clients that share the data of a route with each
  other and with nobody else. A hub has to keep sync groups apart and decide
  who may join one.
- `tenantId` filters the multicast inside one `Server`, but the rest of the
  server is shared by all its clients: the gap fill replays the whole ref
  log, the heads of bootstrap, heartbeat and beacon are one map, the ACK
  counts every client, and a read cascades through every client's `IoPeer`.
  A filter inside one server cannot close all these gaps.

## Strategy

- Give every sync group a `Server` of its own per route, with stores of its
  own, instead of filtering inside one server.
- Let the handshake name the sync group and a subject, and let the host
  decide with `authorizeSubscription(subject, syncGroupId, treeKey)`.
- Send the reason of every refusal back to the connecting side.
- Let the host check again later, when memberships changed.
- Keep the legacy route map and the `tenantId` path as they were.

```mermaid
flowchart LR
  C[Connection: syncGroupId, subject, treeKey] --> P{Port check}
  P -- refused --> R[connect error / syncGroup:refused]
  P -- allowed --> H[HubRoutes]
  H --> S1[Server team-a / route]
  H --> S2[Server team-b / route]
```

## Sync group mode on the node

- `NodeConfig.syncGroups` switches the hub service into sync group mode.
- Every hub connection names `syncGroupId`, `subject` and exactly one route
  in its handshake; without them it is refused.
- `authorizeSubscription` answers a boolean or `{ allowed, reason? }`,
  possibly as a promise. A refusal without a reason is sent as
  `subscription refused`, a check that throws as `subscription check failed`.
- It gets the route as its third argument: the host refuses routes it does
  not serve, so a subject cannot make the hub create servers for invented
  routes.
- Without `syncGroups`, a connection that names a sync group is refused with
  `sync groups are not enabled`; all else works as before.

## Refusals carry their reason

- The port check answers a `PortVerdict { allowed, reason? }` for sync group
  connections and a boolean as before for all others.
- A transport that awaits the verdict refuses with the reason in its connect
  error. The node decides again when a connection arrives, because a
  transport may let a verdict through as truthy.
- A connection refused after it arrived gets `syncGroup:refused` with the
  reason, then it is disconnected. The member side emits
  `'sync-group-refused'`.

## One server per sync group and route

- `HubRoutes` keys servers by sync group and tree key:
  `addSocket(socket, [treeKey], { syncGroupId, subject })` creates the
  server on demand with `createStores(treeKey, syncGroupId)`.
- `server(treeKey, syncGroupId)`, `syncGroupServers` and `syncGroupIds`
  look them up; `removeSocket(socket, treeKey, syncGroupId?)` takes a
  connection off its server.
- Members subscribe one connection per sync group: `ClientRoute` and
  `WorkerRoute` take `syncGroup: { syncGroupId, subject }`, and a node keys
  them by `Node.memberKey(treeKey, syncGroupId)`.

## Subject and sync group in hooks and logs

- `server.addSocket(socket, { subject })` serves the client on
  `db.ioFor({ peer, subject })`, so the hooks of `server.db.events` know
  who the client acts for.
- `ServerOptions.syncGroupId` reaches the context of `onRefArrived` and the
  traffic logs.

## Check again later

- `node.recheckSubscriptions()` asks `authorizeSubscription` again, in
  parallel, for every sync group connection — those still being set up
  included.
- It cuts the refused ones: off their server, refusal sent, disconnected,
  and returns what it cut. `subscriptionCount` counts the kept ones.
- A revocation takes effect when the host calls `recheckSubscriptions()`.
  The node keeps a connection from the moment it arrives, so one still
  being set up is cut as well and never served.

## Result

- Sync groups share no state on a hub; the legacy path is unchanged.
- The peer mesh test over real Socket.IO took over 5 s under the load of the
  full suite on Windows, also on main; it has 20 s now.
- The dev dependencies are on their newest versions.

## Open Points

- Peer reads are not checked: `PeerReadServer` serves every peer that names
  a route, in sync group mode as well.
- The subject is trusted as the handshake carries it; the transport has to
  verify it, e.g. as a signed token.
- One connection subscribes to one sync group only.
- Connections are not measured per sync group or subject.
- The servers of a sync group live until the hub service is torn down;
  refusing unknown routes bounds them, releasing them is still open.
