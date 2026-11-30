<!--
@license
Copyright (c) rljson

Use of this source code is governed by terms that can be
found in the LICENSE file in the root of this package.
-->

# Clients pass the event model of @rljson/db

## Motivation

- A hub served its clients through one `IoServer` sitting directly on its
  `IoMulti`. Every read and write a client made reached the stores past
  `Db`, so nothing that hangs itself into `Db` could see or stop it.
- `@rljson/db` now has one event model for that: hooks before reads and
  writes, observers after them. The hub should use it instead of keeping a
  path of its own, so that a hook decides the same at the hub as anywhere
  else.
- The server keeps its own job: the network, i.e. which ref goes to which
  client, and how much it serves at once.

## Strategy

- The hub gets a `Db` over its stores: `server.db`.
- Clients are served through that `Db` only; the direct path from their
  `IoServer` to `IoMulti` goes away.
- Each client gets an `IoServer` of its own, so the hooks learn which
  client asks.
- Without hooks nothing changes: the event model passes every request
  straight through.

## server.db over a live IoMulti

- `server.db` is a `Db` over `liveView(() => this._ioMulti)`. The multi is
  rebuilt whenever a client joins or leaves; the view follows it, so the
  `Db` is created once and never re-pointed.
- The old trick of swapping `_io` inside the `IoServer` after a rebuild is
  gone for rows; blobs keep it.
- `ServerOptions.events` hands in the event model (`DbEvents`). Without it,
  `server.db` creates one without hooks. Hooks can also be added later on
  `server.db.events`.

## One IoServer per client

- `_refreshServers` creates `new IoServer(server.db.ioFor({ peer }))` for
  each new client, `peer` being the hub's client id, and registers it on
  the client's backpressure wrapper.
- The `IoServer` and its wrapper are kept together per client, so
  `removeSocket` unregisters exactly the handlers it registered. A client
  rolled back before it was ever served has no `IoServer` to remove.
- A refusal reaches the client as an error through `IoPeer`; a filter
  removes rows from what the client reads or writes.
- The hub's own reads and writes through `server.io` and `server.ownIo` do
  not pass the hooks.

## Result

- A test hook filters what a client reads and refuses what it writes, over
  real Socket.IO namespaces; the hook sees `{ peer: <client id> }`. Without
  the change these tests fail.
- All existing tests pass unchanged; coverage stays at 100 percent.
- The constructor and the public API of `Server` are unchanged; `db` and
  `ServerOptions.events` are new.

## Dependency updates

- `@rljson/db`: `Db` takes `{ events, context }`, offers `db.events` and
  `db.ioFor(context)`; `DbEvents`, `MockHook` for the tests.

## Open Points

- `PeerReadServer`, which serves a node's local store to its peers
  read-only, still serves past the event model.
- Blobs (`BsServer`) are not covered by the event model of `@rljson/db`.
