<!--
@license
Copyright (c) rljson

Use of this source code is governed by terms that can be
found in the LICENSE file in the root of this package.
-->

# Take uploads in bounded batches

## Motivation

- What a client writes stays on the client until the server reads it. For
  large data that a program sends once and then disconnects, that is not
  enough: the server should hold everything before others hear of it.
- A client that may write into the store of the server can also harm it, by
  sending too much at once or by changing a table definition.

## Strategy

- Make it an option, off by default. Without it, nothing changes.
- Limit every write, and refuse what goes above the limit.
- Relay a ref only once the store holds every row under it.
- Tell the sender what is still missing, so it can continue after an
  interruption.

```mermaid
sequenceDiagram
  participant C as Client
  participant S as Server
  C->>S: write rows, in batches
  C->>S: announce(ref)
  S->>S: look for missing rows
  S-->>C: the rows still missing
  C->>S: write them, announce(ref)
  S-->>C: held
  S->>S: relay the ref to the other clients
```

## The option `upload`

- `ServerOptions.upload` takes `maxBatchBytes`, `maxBatchRows` and
  `maxRowBytes`. An empty object uses the defaults.
- `guardUploads` refuses a write above a limit, rows of the table
  `tableCfgs`, and another definition for a table the store has.
- The guard also refuses names of tables and columns that are not plain
  lowerCamelCase, because a store writes them into SQL.
- `uploadLimits` returns the limits in use, so a sender can plan its batches.

## The gate

- An announced ref is relayed only when the local store holds everything
  under it. `MissingRows` of `@rljson/db` finds what is missing.
- The sender gets a `GateAnswer`: `held`, the rows still `missing`, or the
  `error` of `onRefArrived`.
- An error of the store is answered too, and the ref can be announced again.
- `Client.announce(ref)` sends a ref and resolves with that answer.

## Reading back

- A client reads the rows of the server by hash, by a query and by table
  definition, also for tables its own store does not have. Tests hold this
  behaviour now.

## Result

- A program can send large data in small steps, stop at any time, continue,
  and know at the end that the server holds all of it.
- Servers without the option behave as before.
- With the option, a ref whose rows stay on the client is not relayed any more,
  for any client.

## Open Points

- The server does not check who is uploading. The option should stay off
  where a server can be reached by others.
- When two clients announce different versions, the later one counts. There
  is no rule yet for which version is the newest.
