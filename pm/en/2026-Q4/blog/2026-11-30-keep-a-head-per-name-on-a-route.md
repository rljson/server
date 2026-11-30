<!--
@license
Copyright (c) rljson

Use of this source code is governed by terms that can be
found in the LICENSE file in the root of this package.
-->

# Keep a head per name on a route

## Motivation

- A hub keeps the latest ref of a route and repeats it in its bootstrap,
  its heartbeat and its state beacon. A node that missed a send, or joins
  late, is healed by that ref alone.
- Some routes carry several independent histories, one per name. The hub
  kept only the ref announced last, so it healed and joined one of them;
  the others waited until somebody changed them.

## Strategy

- Let the host name the head a ref belongs to, and keep the latest ref of
  every head.
- Say every head held on the bootstrap, the heartbeat and the beacon.
- Keep the holders of peer reads per head: what a node holds of one head
  says nothing about another.
- Without the option, a route has one head, as before.

## ServerOptions.headOf

- `headOf(ref)` names the head a ref belongs to. The server holds the
  latest ref of every head of a route.
- A ref replaces the one of its own head only. A ref that a later one of
  its own head replaced is relayed again when it returns.
- A relayed payload whose `r` is not a string is dropped before `headOf`
  sees it, as a `held` without one is.
- `seedLatestRef` seeds the head of its ref when no client has set it.
  `latestRef` is the ref relayed last, of any head.

## Every head on the bootstrap, heartbeat and beacon

- The bootstrap, its heartbeat and the state beacon say every head held,
  the one that changed last at the end.
- Each head comes with its own origin, predecessors, stamp and count of
  distinct states, so a client judges each one on its own.
- A client that joins late, or comes back from a partition, hears the head
  of every name, not only the one announced last.

## Holders per head

- The holders of peer reads were kept per node: the newest ref a node
  holds. With several heads on a route, that ref belonged to one head only,
  and the payload of another head named holders that held nothing of it.
- They are kept per node and head now. Every payload names the holders of
  its own head, each with the newest ref of that head it holds.
- `holders` names per node the ref it was last named holder of.

## Result

- A route with `headOf` keeps, repeats and heals every head on it; a route
  without it behaves as before.
- The tests pass at 100 % coverage.

## Open Points

- `HeldReporter` follows one ref per route: on a route with several heads,
  a node may not be named holder of every head, and a read of such a head
  goes to the other sources, the hub last.
- A client's `PeerReads` keeps the holders of the payload it heard last,
  so it knows only those of the head announced last; the holders of the
  other heads are asked as nodes of the site.
- The server keeps every head it has heard of until it is torn down;
  `headOf` should name a small, bounded set.
