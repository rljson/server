<!--
@license
Copyright (c) rljson

Use of this source code is governed by terms that can be
found in the LICENSE file in the root of this package.
-->

# Keep transports compiling and sync groups apart

## Motivation

- 0.6.0 brought the sync group mode. A review after the release found four
  weak spots: one broke builds, one could mix data, one could retry
  forever, and one made the mode look stronger than it is.
- At run time nothing broke without `syncGroups`, but an app that
  implements `PortTransport` could no longer compile, and an app that
  switched the mode on could hand every sync group the same stores.
- This release repairs all four and makes the repo notice a type break of
  its public interfaces next time.

## Strategy

- Give `accept` back the type of 0.5.1 and move the verdict check to an
  optional method of its own.
- Make the store factory of sync groups a required part of
  `SyncGroupsConfig`, so a factory that knows nothing of sync groups is
  never asked for one.
- Tell a refusal from an ordinary connect error, report it and stop
  retrying.
- Say plainly where sync groups are described that they are not access
  control yet.
- Type-check the tests that use the public types.

## Transports keep compiling

- `PortTransport.accept(check: (handshake) => boolean)` is back exactly as
  in 0.5.1. A transport that stores the check compiles again.
- A transport that can wait for a verdict and send its reason in the
  connect error implements the new optional `acceptVerdicts(check:
  PortCheck)`. The node gives it the full check.
- A transport with `accept` only gets the synchronous part: peers, the hub
  role and, in sync group mode, a sync group, a subject and one route.
  `authorizeSubscription` is then asked on arrival; a refusal goes out on
  `syncGroupEvents.refused` before the disconnect.
- `tsconfig.json` checks `src/` only, so the test helper that had to change
  with 0.6.0 went unnoticed. `tsconfig.typecheck.json` and vitest's
  `typecheck` now check the tests that use the public types, and
  `test/public-types.test-d.ts` implements them as an app would.

## Stores per sync group

- `SyncGroupsConfig.createStores(treeKey, syncGroupId)` is required and
  makes the stores of every server of a sync group.
- The hub's `createStores(treeKey)` is never asked for a sync group. A
  `HubRoutes` on its own takes `createSyncGroupStores` and refuses to
  create a sync group server without it.
- Without sync group mode every factory is called as in 0.5.1.

## Refusals stop the retries

- The new `SubscriptionRefusedError(reason)` is what an app's `connectHub`
  throws when the connect error carries a refusal.
- A member whose start rejects with it emits `sync-group-refused`, like a
  refusal on a live connection, and is not started again every `retryMs`.
  Before, each retry asked `authorizeSubscription` again for as long as
  the node ran.
- The same holds for a start that fails after the hub refused the
  subscription on the connection that start opened.
- Such a member starts again when the hub changes or on the new
  `node.restartMember(treeKey, syncGroupId?)`. Ordinary connect errors are
  retried as before.

## Dependency updates

- Only dev dependencies moved (`@types/node`, `eslint-plugin-jsdoc`).

## Open Points

- Peer reads are still not checked, and the node does not verify the
  subject. README.public now says this first.
- `@rljson/io` reopens a connection the hub cut during a start, so a
  transport with `accept` only may ask the check twice per start.
- After a cut on a live connection a member stays started on a dead
  connection until the hub changes or `restartMember` is called.
- The other test files are not type-checked yet: about 200 old type errors.
