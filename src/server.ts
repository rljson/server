// @license
// Copyright (c) 2025 Rljson
//
// Use of this source code is governed by terms that can be
// found in the LICENSE file in the root of this package.

import { Bs, BsMem, BsMulti, BsMultiBs, BsPeer, BsServer } from '@rljson/bs';
import {
  Db,
  DbEvents,
  MissingRow,
  MissingRows,
  stateBeaconEvent,
} from '@rljson/db';
import {
  Io,
  IoMem,
  IoMulti,
  IoMultiIo,
  IoPeer,
  IoServer,
  Socket,
  SocketMock,
} from '@rljson/io';
import { Json } from '@rljson/json';
import {
  AckPayload,
  ConnectorPayload,
  GapFillRequest,
  GapFillResponse,
  HeldPayload,
  isRefStamp,
  RefStamp,
  Route,
  RouteHolders,
  SyncConfig,
  SyncEventNames,
  syncEvents,
  timeId,
} from '@rljson/rljson';

import {
  BackpressureOptions,
  ServeGate,
  withBackpressure,
} from './backpressure.ts';
import { BaseNode } from './base-node.ts';
import { RefStamper, StampOptions } from './ref-stamper.ts';
import { noopLogger, ServerLogger } from './logger.ts';
import { peerReadEvents } from './peer-reads.ts';
import { liveView } from './live-view.ts';
import {
  GateAnswer,
  gateEvent,
  guardUploads,
  UploadLimits,
  uploadLimits,
  UploadOptions,
} from './upload.ts';
import {
  normalizeSocketBundle,
  SocketLike,
  SocketNamespaceBundle,
} from './socket-bundle.ts';

/**
 * How many ref-log entries one gap-fill response carries.
 *
 * **The number that decides how much a single outbound packet weighs.** A full
 * ref log is 1000 entries (`refLogSize`'s default) and serialises to 124 kB — or
 * 154 kB when each entry carries one predecessor, which an ordinary linear
 * history does. socket.io stringifies every packet it sends, once per receiver,
 * so a whole-log answer is a 150 kB string built synchronously on the event loop.
 *
 * 200 keeps one message around 25-30 kB: comfortably under the 64 kB at which
 * this became worth instrumenting, and few enough messages that a full catch-up
 * is five packets rather than five thousand.
 */
export const GAP_FILL_BATCH_SIZE = 200;


export type SocketWithClientId = Socket & { __clientId?: string };

/** What a server holds of one head: its latest ref, as its producer sent it. */
interface HeldHead {
  /** The latest ref. */
  ref: string;

  /**
   * Origin of whoever produced {@link ref}.
   *
   * The bootstrap used to announce itself as `__server__`, which is true about
   * the messenger and useless about the message: a client receiving its own
   * state back could not tell, applied it over a newer local edit, and
   * destroyed that edit. `@rljson/fs-agent` works around it by remembering the
   * last ref it sent, which only recognises the most recent one.
   *
   * Naming the originator lets the receiving connector's own self-filter do the
   * job properly, for every ref rather than the latest.
   */
  origin?: string;

  /**
   * What {@link ref} declared it descends from, as its producer sent it.
   *
   * The heartbeat is the only thing that reaches a client which lost a
   * message, and without ancestry it cannot answer the one question such a
   * client has to ask: *is the hub ahead of me, or is it holding a state I
   * already left?* Refs are content hashes, so both look like "a ref I have
   * seen before" — and guessing wrong either loses a deletion or brings a
   * deleted file back. Forwarding the producer's own predecessors lets the
   * receiver decide from the history instead of from the hash.
   */
  predecessors?: string[];

  /** The stamp {@link ref} was relayed with. */
  stamp?: RefStamp;

  /** The count of distinct states at which {@link ref} became the head's ref. */
  seq: number;
}

/**
 * Options for the Server constructor.
 */
export interface ServerOptions {
  /** Logger instance for monitoring (defaults to NoopLogger). */
  logger?: ServerLogger;

  /**
   * Interval in milliseconds for evicting stale multicast ref entries.
   * Uses a two-generation sweep: refs older than two intervals are discarded.
   * Defaults to 60 000 (60 s). Set to 0 to disable automatic eviction.
   */
  refEvictionIntervalMs?: number;
  /**
   * Interval in ms of the **state beacon**: the state this hub holds, sent to
   * every client on {@link stateBeaconEvent} — `r`, `o`, `c`, `seq` and `p`,
   * exactly as a bootstrap carries them. Defaults to 0 (off).
   *
   * Not the bootstrap heartbeat, on purpose. A heartbeat is delivered through
   * the connector into every agent's apply path, and a periodic one was
   * measured net-harmful three times for that reason. The beacon goes on an
   * event the connector does not listen to, so nothing is applied because of
   * it: it only lets a client NOTICE that it disagrees with the hub for good —
   * which is what `@rljson/fs-agent`'s anti-entropy needs, and all it needs.
   */
  stateBeaconMs?: number;
  /**
   * Names the head a ref belongs to, for a route that carries several
   * independent histories.
   *
   * The server holds the latest ref of every head: a ref replaces the one of
   * its own head and no other, and the bootstrap, its heartbeat and the state
   * beacon say every head held, the oldest first. Each announcement carries
   * the count of distinct states at which its head last changed, so a repeat
   * still reads as one, and the holders of its own head: the nodes that hold
   * a ref of that head, each with the newest one it holds.
   *
   * Omitted, every ref of the route belongs to one head — the route's latest
   * ref, as before.
   *
   * It must not throw, and should name a small, bounded set: the server keeps
   * every head until it is torn down and repeats each on every bootstrap,
   * heartbeat and beacon.
   */
  headOf?: (ref: string) => string;
  /**
   * Per-consumer flow control for served reads. Omit for the defaults; the
   * hub's off-heap send queue is what this bounds.
   */
  backpressure?: BackpressureOptions;
  /**
   * How many consumers may be served at the same time. Bounds the hub's
   * serving peak across all of them; the per-consumer mark cannot.
   */
  maxConcurrentServes?: number;

  /**
   * Timeout in milliseconds for peer initialization during addSocket().
   * If a peer does not respond within this window, addSocket() rejects.
   * Defaults to 30 000 (30 s). Set to 0 to disable the timeout.
   */
  peerInitTimeoutMs?: number;

  /**
   * Sync protocol configuration. When provided, the server activates
   * ACK aggregation, gap-fill response, and enriched payload forwarding.
   */
  syncConfig?: SyncConfig;

  /**
   * Maximum number of recent payloads to retain in the ref log
   * for gap-fill responses. Defaults to 1000.
   */
  refLogSize?: number;

  /**
   * Timeout in milliseconds for collecting individual client ACKs
   * before emitting the aggregated AckPayload back to the sender.
   * Defaults to the SyncConfig's ackTimeoutMs (or 10 000 ms).
   */
  ackTimeoutMs?: number;

  /**
   * When true, the server's IoMulti and BsMulti will NOT include a local
   * in-memory cache (IoMem / BsMem). The server will only read data from
   * connected client peers. Useful when the server should act as a pure
   * relay without caching any data locally.
   * Defaults to false (local cache enabled).
   */
  disableLocalCache?: boolean;

  /**
   * Interval in milliseconds for application-level health checks.
   * The server pings each connected client and prunes those that
   * do not respond within {@link healthCheckTimeoutMs}.
   * Defaults to 30 000 (30 s). Set to 0 to disable health checks.
   */
  healthCheckIntervalMs?: number;

  /**
   * Timeout in milliseconds to wait for a health check pong.
   * Clients that do not respond within this window are pruned.
   * Defaults to 10 000 (10 s).
   */
  healthCheckTimeoutMs?: number;

  /**
   * How many CONSECUTIVE health rounds a client may miss before it is pruned.
   * Defaults to 3.
   *
   * One missed pong means very little. The hub blocks its own event loop
   * whenever it serves a large read, and while it is blocked it neither sends
   * pings nor reads the pongs that are already sitting in its socket buffers.
   * Pruning on a single miss therefore punishes clients for the hub's own
   * stalls — which is exactly how a ten-node lab collapsed to two live
   * connections (field report 2026-09-07). A client that is genuinely wedged
   * misses every round and is still pruned, just a few rounds later.
   */
  healthCheckMaxStrikes?: number;

  /**
   * Optional hook invoked (awaited) for every new ref received by the server,
   * BEFORE the ref is multicast to other clients.
   *
   * Intended for archival use cases (e.g. EventHub writing the ref to a
   * persistent log) where archival must complete before fan-out.
   *
   * The `tenantId` field is the value pinned on `socket.data.tenantId` by an
   * external auth middleware on the sender's socket, or `undefined` if none
   * was set. The `sourceNodeId` is the server-internal client id for the
   * sender socket.
   *
   * The `syncGroupId` field is {@link ServerOptions.syncGroupId}; absent on a
   * server that serves no sync group.
   *
   * Errors thrown by the hook are logged and DROP the ref (it is neither
   * archived nor multicast). This is intentional: archival failure must not
   * silently lose data downstream.
   */
  onRefArrived?: (ctx: {
    tenantId?: string;
    syncGroupId?: string;
    route: string;
    ref: string;
    sourceNodeId: string;
    /**
     * The ref's stamp: the one this server gave it, or — on a server that
     * does not stamp — the one its payload carried. Absent when neither.
     */
    stamp?: RefStamp;
  }) => Promise<void> | void;

  /**
   * Stamp every ref this server relays, so the fleet shares one order that
   * no clock decides — see `RefStamp` in `@rljson/rljson`.
   *
   * Off when omitted: the server relays exactly as before and writes no
   * stamp. A payload that already carries a stamp is forwarded with it on
   * either kind of server; a stamping server never replaces one.
   *
   * The sender of a ref is told its stamp on `${route}:stamp`, because the
   * relay forwards a ref to everybody but its sender.
   */
  stamp?: StampOptions;

  /**
   * The event model of {@link Server.db}. Every read and write a client makes
   * on the hub's stores passes its hooks, with the context `{ peer }`, `peer`
   * being the hub's id of that client. Default: a new event model without
   * hooks, which lets everything pass.
   */
  events?: DbEvents;

  /**
   * Switches uploads on. Every write of a client is then held to the limits,
   * and a table the server has keeps its definition. A ref a client
   * announces is relayed only once the server's own store holds every row
   * under it; the sender is answered on `gateEvent(route)` with a
   * {@link GateAnswer}: `held`, or the rows still `missing`. Off when
   * omitted. Needs the local cache.
   */
  upload?: UploadOptions;

  /**
   * The sync group this server serves: a set of clients that share the
   * route's data with each other and with nobody else. A server serves one
   * sync group at most; a second sync group gets a server, and stores, of its
   * own.
   *
   * It names the server in its traffic logs and in the context of
   * {@link ServerOptions.onRefArrived}. Omitted, both stay as before.
   */
  syncGroupId?: string;
}

// .............................................................................
/**
 * Options of {@link Server.addSocket}.
 */
export interface AddSocketOptions {
  /**
   * Who the connection acts for, as the transport verified it. Every read and
   * write the client makes on the hub's stores carries it in the context of
   * the hooks of {@link Server.db}: `{ peer, subject }`. Omitted, the context
   * is `{ peer }`, as before.
   */
  subject?: Json;
}

// .............................................................................
/**
 * Stores a server should cascade reads to, supplied by their owner.
 *
 * Named rather than inline so the two doc linters can agree: one wants every
 * member of an inline object documented, the other rejects the dotted names
 * that would take.
 */
export interface PeerStores {
  /** Rows this server should fall through to. */
  io?: Io;
  /** Blobs this server should fall through to. */
  bs?: Bs;
}

export class Server extends BaseNode {
  // Map of connected clients
  // socket => Push: Send new Refs through Route
  // io => Pull: Read from Clients Io
  private _clients: Map<
    string,
    {
      ioUp: SocketWithClientId;
      ioDown: SocketWithClientId;
      bsUp: SocketWithClientId;
      bsDown: SocketWithClientId;
      io: IoPeer;
      bs: BsPeer;
    }
  > = new Map();

  /**
   * Stores attached by {@link attachPeerStores} rather than by a client
   * socket.
   *
   * Kept so {@link _pruneDeadPeers} can tell them from an orphan. That prune
   * drops every entry that is neither the local cache nor owned by a live
   * client, which is right for a peer left behind by a closed socket and
   * wrong for one an owner attached deliberately and still holds.
   *
   * Empty unless somebody calls `attachPeerStores`, so a server that never
   * does behaves exactly as it did before this existed.
   */
  private readonly _attachedIos = new Set<Io>();
  /** See {@link ownIo}. Rebuilt beside `_ioMulti`. */
  private _ownIoMulti!: IoMulti;
  /** See {@link ownBs}. Rebuilt beside `_bsMulti`. */
  private _ownBsMulti!: BsMulti;
  /** Stable views over the two above, so a holder never goes stale. */
  private _ownIoView?: Io;
  private _ownBsView?: Bs;
  private readonly _attachedBss = new Set<Bs>();

  private _ios: IoMultiIo[] = [];
  private _ioMulti: IoMulti;

  /**
   * The hub's stores as a Db: clients read and write through it, so the hooks
   * of its event model see every request. See {@link Server.db}.
   */
  private readonly _db: Db;

  /**
   * Lets clients read and write the server's Io: one IoServer per client,
   * so that the hooks learn which client asks, with the backpressure wrapper it
   * serves on, so `removeSocket` unregisters the very handlers `addSocket`
   * registered. Keyed by the client's raw `ioDown`.
   */
  private readonly _ioServers: Map<
    Socket,
    { ioServer: IoServer; gated: Socket }
  > = new Map();

  private _bss: BsMultiBs[] = [];
  private _bsMulti: BsMulti;

  // Storage => Let Clients read from Servers Bs
  private _bsServer: BsServer;

  // Two-generation ref dedup: refs in current or previous are considered seen.
  // On each eviction tick, previous is discarded and current becomes previous.
  /**
   * The backpressure wrapper registered for each client's `bsDown`, so
   * `removeSocket` unregisters the very handlers `addSocket` registered —
   * the same as {@link _ioServers} keeps for the row channel.
   *
   * **Blob serving was the one channel with no bound at all**, which is the
   * channel that moves the largest payloads in the system. Rows were gated
   * from the day the gate existed; blobs went out raw beside them, and the
   * asymmetry is invisible at a glance because both lines sit together in
   * `_refreshServers`.
   *
   * Measured on the cloud EventHub, 2026-09-29: 136 MB resident while idle,
   * 1 194 MB nine seconds later, of which 487 MB was ArrayBuffers that never
   * fell — ten concurrent blob reads, each materialised in full before a byte
   * reached a socket queue. The process died of `Ineffective mark-compacts`
   * with full collections reclaiming 1.5 MB of 1020 MB, because none of it was
   * garbage: it was all work in flight.
   */
  private _gatedBsDown: Map<Socket, Socket> = new Map();
  /** Flow-control settings applied to every consumer. */
  private readonly _backpressure: BackpressureOptions;
  /**
   * Shared by every consumer, so the COMBINED cost of serving is bounded. The
   * per-socket mark bounds what one peer leaves on the wire; this bounds how
   * much work is in flight at once, which is what the ~10 GB serving peak on
   * the fleet actually was.
   */
  private readonly _serveGate: ServeGate;
  private _multicastedRefsCurrent: Set<string> = new Set();
  private _multicastedRefsPrevious: Set<string> = new Set();
  /**
   * Highest sequence seen from each sender, so a repeated ref can be told
   * apart from an echo — see the multicast handler. FIFO-bounded: the key is a
   * connector's client id, which is stable for the life of a process, so this
   * grows with restarts rather than with traffic.
   */
  private _lastSeqByOrigin: Map<string, number> = new Map();
  private readonly _maxOriginSeqs = 10_000;
  /**
   * The node behind each connection, as its client said in its hello
   * (`peerReadEvents.hello`). Named as `src` on every ref relayed from that
   * connection, so a receiver can read the data from that node directly.
   */
  private readonly _sourceNodes = new Map<string, string>();
  /**
   * The hello and held listeners of each connection, to unregister them on
   * removal.
   */
  private readonly _helloListeners = new Map<
    string,
    {
      socket: Socket;
      listener: (payload: unknown) => void;
      held: (payload: unknown) => void;
    }
  >();
  /**
   * Which node holds which ref of this route: per node and head
   * ({@link ServerOptions.headOf}), the newest ref of that head it holds
   * completely, and the tenant of the connection that said so. A node's heads
   * are kept in the order it was last named holder of them, newest last.
   *
   * A node enters as the sender of a relayed ref — it produced the state, so
   * its store holds it — or by a held payload on `syncEvents(route).held`,
   * and leaves when its last connection ends. Every client is sent the
   * holders of its own tenant and of the payload's head as `holders`, so a
   * reader knows which nodes it can read a ref's data from besides this hub.
   */
  private readonly _holders = new Map<
    string,
    Map<string, { ref: string; tenantId?: string }>
  >();
  private _refEvictionTimer?: ReturnType<typeof setInterval>;

  private _refreshPromise?: Promise<void>;
  private _pendingSockets: Array<{
    ioDown: SocketWithClientId;
    bsDown: SocketWithClientId;
  }> = [];

  private _logger: ServerLogger;
  private _peerInitTimeoutMs: number;

  // Cleanup callbacks for socket disconnect listeners (clientId → cleanup fn)
  private _disconnectCleanups: Map<string, () => void> = new Map();

  // Sync protocol state
  private _syncConfig: SyncConfig | undefined;
  private _events: SyncEventNames;
  private _refLog: ConnectorPayload[] = [];
  private _refLogSize: number;
  private _ackTimeoutMs: number;

  // Local cache toggle
  private _disableLocalCache: boolean;

  // Archival hook (EventHub etc.)
  private _onRefArrived?: ServerOptions['onRefArrived'];

  /** The upload limits; undefined while uploads are off. */
  private _upload?: UploadLimits;

  /** Finds what the local store lacks under an announced ref. */
  private _missingRows?: MissingRows;
  private readonly _stamper?: RefStamper;

  // Bootstrap state
  /** The ref relayed last, of any head; before any relay, the first one seeded. */
  private _latestRef: string | undefined;
  /** See {@link ServerOptions.headOf}. */
  private readonly _headOf: (ref: string) => string;
  /** Every head this server holds, by its name. */
  private readonly _heads = new Map<string, HeldHead>();

  /**
   * Identity this server announces under, stable for its lifetime.
   *
   * Receivers key their per-sender staleness on it. A restarted server is
   * legitimately a new sender — its first announcement is then the newest
   * thing that sender has said, which is exactly right.
   */
  private readonly _announceId = `__server__:${timeId()}`;

  /**
   * How many DISTINCT states this server has announced.
   *
   * Deliberately not a message counter. A heartbeat repeating the current
   * state carries the same number, so a receiver reads the repeat as "not
   * newest" and will not act destructively on it — which is what made a
   * periodic heartbeat unsafe. Only a genuinely new state advances it.
   */
  private _announceSeq = 0;

  /**
   * When a fresh connection's bootstrap is repeated, in ms after registration.
   *
   * A bootstrap is sent the moment a client registers, and that is often too
   * early: the socket connects before the client has built the object that
   * listens for it, so the announcement lands with nobody home and nothing
   * follows it. The client then holds whatever state it had — for a rejoining
   * node, the state it held before it left — until something else happens to
   * it. Measured: a reconnected node receiving NOTHING for its whole listening
   * window.
   *
   * A short, bounded schedule per connection, NOT a periodic broadcast. The
   * broadcast form was measured three times and is harmful: it puts a message
   * on every client every few seconds to serve the one client that needed it.
   * This costs three extra messages on one socket, once, and then stops.
   *
   * Repeats are safe because an announcement carries a count of distinct
   * states: a repeat of the same state reads as "not newest" and a receiver
   * will not act on it.
   */
  private static readonly _bootstrapRetryDelaysMs = [1_000, 3_000, 6_000];

  /** Pending bootstrap retries per client, so a disconnect cancels them. */
  private _bootstrapRetries = new Map<
    string,
    Array<ReturnType<typeof setTimeout>>
  >();
  private _bootstrapHeartbeatTimer?: ReturnType<typeof setInterval>;

  /** Interval of the state beacon, 0 when off. See {@link ServerOptions.stateBeaconMs}. */
  private readonly _stateBeaconMs: number;
  private _stateBeaconTimer?: ReturnType<typeof setInterval>;

  // Health check state
  private _healthCheckIntervalMs: number;
  private _healthCheckTimeoutMs: number;
  private _healthCheckTimer?: ReturnType<typeof setInterval>;
  private _healthCheckMaxStrikes: number;
  /** Consecutive missed health rounds, per client. */
  private readonly _healthStrikes = new Map<string, number>();

  private _tornDown = false;

  /** See {@link ServerOptions.syncGroupId}. */
  private readonly _syncGroupId?: string;

  /**
   * `{ syncGroupId }` on a server of a sync group, else empty: spread into
   * logs and hook contexts, so a server without one writes them as before.
   */
  private readonly _syncGroupTag: { syncGroupId?: string };

  /** The subject of each client that named one, see {@link AddSocketOptions}. */
  private readonly _subjects = new Map<string, Json>();

  constructor(
    private _route: Route,
    protected _localIo: Io,
  /**
   * A node whose route carries no blobs needs no blob store.
   *
   * The components/edits mongo sync is exactly that: documents are Io rows and
   * it never calls getBlob or setBlob. Until this was optional it still had to
   * be handed a Bs purely to satisfy the constructor, so every relay route
   * carried a blob directory that stayed empty — and the cloud EventHub would
   * have had to provision a volume for a route that cannot use one.
   *
   * Omitted means: this node contributes no local blob storage. It still joins
   * remote blob peers if its route has them, and a write with nowhere to go
   * fails loudly from BsMulti ("No writable Bs available") rather than
   * silently succeeding.
   */
    protected _localBs?: Bs,
    options?: ServerOptions,
  ) {
    //Call BaseNode constructor
    super(_localIo);

    this._logger = options?.logger ?? noopLogger;
    this._peerInitTimeoutMs = options?.peerInitTimeoutMs ?? 30_000;
    this._disableLocalCache = options?.disableLocalCache ?? false;
    this._healthCheckIntervalMs = options?.healthCheckIntervalMs ?? 30_000;
    this._healthCheckTimeoutMs = options?.healthCheckTimeoutMs ?? 10_000;
    this._healthCheckMaxStrikes = options?.healthCheckMaxStrikes ?? 3;
    this._onRefArrived = options?.onRefArrived;
    this._stamper = options?.stamp ? new RefStamper(options.stamp) : undefined;
    this._headOf = options?.headOf ?? (() => '');
    this._syncGroupId = options?.syncGroupId;
    this._syncGroupTag =
      this._syncGroupId === undefined ? {} : { syncGroupId: this._syncGroupId };

    // Sync protocol initialization
    this._syncConfig = options?.syncConfig;
    this._refLogSize = options?.refLogSize ?? 1000;
    this._ackTimeoutMs =
      options?.ackTimeoutMs ?? options?.syncConfig?.ackTimeoutMs ?? 10_000;
    // Always create event names — bootstrap needs them even without full syncConfig
    this._events = syncEvents(this._route.flat);

    this._logger.info('Server', 'Constructing server', {
      route: this._route.flat,
      ...this._syncGroupTag,
    });

    // Start two-generation ref eviction
    this._backpressure = options?.backpressure ?? {};
    this._serveGate =
      this._backpressure.gate ??
      new ServeGate(options?.maxConcurrentServes ?? 4);
    this._stateBeaconMs = options?.stateBeaconMs ?? 0;
    const evictionMs = options?.refEvictionIntervalMs ?? 60_000;
    /* v8 ignore if -- @preserve */
    if (evictionMs > 0) {
      this._refEvictionTimer = setInterval(() => {
        this._multicastedRefsPrevious = this._multicastedRefsCurrent;
        this._multicastedRefsCurrent = new Set();
      }, evictionMs);
      // Don't let the timer keep the process alive
      this._refEvictionTimer.unref();
    }

    // Only add local Io/Bs to the multi when local cache is enabled
    if (!this._disableLocalCache) {
      const ioMultiIoLocal = {
        io: this._localIo,
        dump: true,
        read: true,
        write: true,
        priority: 1,
      };
      this._ios.push(ioMultiIoLocal);
    }
    this._ioMulti = new IoMulti(this._ios);
    // Built here as well as in `_rebuildMultis`: nothing may have joined yet
    // when a bridge asks for `ownIo`, and a view over `undefined` throws.
    this._ownIoMulti = new IoMulti(this._ios);

    // Clients are served through a Db over the CURRENT multi: the view
    // follows every rebuild, so the Db never has to be replaced.
    this._db = new Db(liveView<Io>(() => this._ioMulti), {
      events: options?.events,
    });

    if (options?.upload) {
      if (this._disableLocalCache) {
        throw new Error(
          'Server: Uploads need the local cache: ' +
            'the server checks its own store before it relays a ref.',
        );
      }
      this._upload = uploadLimits(options.upload);
      this._missingRows = new MissingRows(this._localIo);
      guardUploads(this._db.events, this._upload);
    }

    if (!this._disableLocalCache && this._localBs !== undefined) {
      const bsMultiBsLocal = {
        bs: this._localBs,
        read: true,
        write: true,
        priority: 1,
      };
      this._bss.push(bsMultiBsLocal);
    }
    this._bsMulti = new BsMulti(this._bss);
    this._ownBsMulti = new BsMulti(this._bss);

    // Initialize BsServer
    this._bsServer = new BsServer(this._bsMulti);
  }

  /**
   * Initializes Io and Bs multis on the server.
   */
  async init() {
    this._logger.info('Server', 'Initializing server');

    try {
      // Initialize IoServer
      await this._ioMulti.init();
      await this._ioMulti.isReady();

      // Initialize BsServer
      await this._bsMulti.init();

      // Opened alongside, or `ownIo` hands out a store that reports itself
      // closed and every holder refuses it.
      await this._ownIoMulti.init();
      await this._ownIoMulti.isReady();
      await this._ownBsMulti.init();

      await this.ready();

      this._logger.info('Server', 'Server initialized successfully');
    } catch (error) {
      /* v8 ignore start -- @preserve */
      this._logger.error('Server', 'Failed to initialize server', error);
      throw error;
    }
    /* v8 ignore stop -- @preserve */
  }

  /**
   * Resolves once the Io implementation is ready.
   */
  async ready() {
    /* v8 ignore next -- @preserve */ await this._ioMulti.isReady();
  }

  /**
   * Adds a client socket, rebuilds multis, and refreshes servers.
   * @param socket - Client socket to register.
   * @param options - Who the connection acts for.
   * @returns The server instance.
   */
  async addSocket(socket: SocketLike, options?: AddSocketOptions) {
    const sockets = normalizeSocketBundle(socket);
    // attach a stable id to each socket
    const clientId = `client_${this._clients.size}_${Math.random()
      .toString(36)
      .slice(2)}`;
    if (options?.subject !== undefined) {
      this._subjects.set(clientId, options.subject);
    }

    this._logger.info('Server', 'Adding client socket', { clientId });

    // add clientId to socket (shorthand)
    const ioUp = sockets.ioUp as SocketWithClientId;
    const ioDown = sockets.ioDown as SocketWithClientId;
    const bsUp = sockets.bsUp as SocketWithClientId;
    const bsDown = sockets.bsDown as SocketWithClientId;

    (ioUp as any).__clientId = clientId;
    (ioDown as any).__clientId = clientId;
    (bsUp as any).__clientId = clientId;
    (bsDown as any).__clientId = clientId;

    // Before any await: a client says hello as soon as it is connected, and
    // a hello that arrives before the listener is lost. Asking for it covers
    // the hello a client sent before this server existed.
    this._listenForHello(clientId, ioUp);
    try {
      ioDown.emit(peerReadEvents.who);
    } catch {
      // A socket that cannot carry the question — an in-process mock that
      // answers Io calls only — just stays without a node.
    }

    // F1: Register a disconnect watcher on ioUp BEFORE any of the awaits
    // below (peer creation, _queueRefresh). Socket.io — and every Socket
    // implementation used here — does not replay a 'disconnect' event
    // that fires while we are suspended on one of those awaits, so a
    // handler registered only once setup finishes (as this used to do,
    // via _registerDisconnectHandler near the very end) can miss it
    // entirely. When that happens the client's IoPeer/BsPeer still get
    // queued into _ios/_bss below, with nothing left watching the socket
    // to ever remove them — a permanently stranded dead peer.
    //
    // `clientId` is not in `_clients` yet at this point, so the real
    // disconnect handler's removeSocket(clientId) call would just no-op
    // if used here directly. Instead, remember that a disconnect
    // happened; the post-setup check further down finishes the cleanup
    // once the client actually exists to remove. Once setup succeeds,
    // this watcher is swapped for the real handler.
    let diedDuringSetup = false;
    const earlyDisconnect = () => {
      diedDuringSetup = true;
    };
    ioUp.on('disconnect', earlyDisconnect);

    try {
      const ioPeer = await this._createIoPeer(socket, clientId);
      const bsPeer = await this._createBsPeer(socket, clientId);

      this._registerClient(
        clientId,
        { ioUp, ioDown, bsUp, bsDown },
        ioPeer,
        bsPeer,
      );
      this._pendingSockets.push({ ioDown, bsDown });
      this._queueIoPeer(ioPeer);
      this._queueBsPeer(bsPeer);
    } catch (error) {
      /* v8 ignore start -- @preserve */
      ioUp.off('disconnect', earlyDisconnect);
      this._logger.error('Server', 'Failed to add client socket', error, {
        clientId,
      });
      throw error;
      /* v8 ignore stop -- @preserve */
    }

    try {
      await this._queueRefresh();
    } catch (refreshError) {
      // F1/F3: _queueRefresh() rejecting must not leave this client
      // half-registered. It is already sitting in _clients/_ios/_bss
      // (registered just above) with no disconnect handler watching it,
      // and its {ioDown, bsDown} pair is still in _pendingSockets even
      // though _refreshServers() never got to drain it. Left alone, the
      // next successful refresh (e.g. triggered by removeSocket's own
      // rebuild below, or a later addSocket) would register CRUD
      // listeners for a socket whose client we are about to tear back
      // down — a duplicate-listener leak on retry. Drop the stale
      // pending entry first, then remove the client the normal way, now
      // that it actually exists to remove.
      this._pendingSockets = this._pendingSockets.filter(
        (pending) => pending.ioDown !== ioDown,
      );
      ioUp.off('disconnect', earlyDisconnect);
      this._logger.error(
        'Server',
        'Queued refresh failed during addSocket — rolling back client',
        refreshError,
        { clientId },
      );
      await this.removeSocket(clientId);

      throw refreshError;
    }

    // Setup succeeded — swap the early watcher for the real disconnect
    // handler now that the client is fully registered.
    ioUp.off('disconnect', earlyDisconnect);
    this._registerDisconnectHandler(clientId, ioUp);

    // remove all existing listeners and re-establish multicast
    this._removeAllListeners();
    this._multicastRefs();

    // Bootstrap: send latest ref to the new client, then a few more times in
    // case it arrived before the client was listening.
    this._sendBootstrap(ioDown, clientId);
    this._scheduleBootstrapRetries(clientId, ioDown);

    // Start heartbeat timer if configured and not already running
    this._startBootstrapHeartbeat();
    this._startStateBeacon();

    // Start application-level health checks
    this._startHealthChecks();

    // F1: the socket may already be gone — either the early watcher above
    // caught a 'disconnect' event mid-setup, or (belt-and-suspenders, in
    // case a Socket implementation's event and its `connected` flag can
    // momentarily disagree) it simply is not connected right now even
    // though no event fired. Either way, do not leave a dead client
    // registered for the next health-check cycle to eventually find —
    // clean it up immediately.
    if (diedDuringSetup || ioUp.connected === false) {
      this._logger.warn(
        'Server',
        'Socket disconnected during addSocket setup — removing client',
        { clientId },
      );
      await this.removeSocket(clientId);
    } else {
      this._logger.info('Server', 'Client socket added successfully', {
        clientId,
        totalClients: this._clients.size,
      });
    }

    return this;
  }

  // ...........................................................................
  /**
   * Cascade reads to stores this server does not own.
   *
   * A read the local cache cannot answer falls through to them, and what comes
   * back is written into the local cache on the way — the ordinary
   * `IoMulti`/`BsMulti` behaviour, which is why nothing here is new machinery.
   * They are read-only and sit at the same priority as a socket peer, so a
   * local hit always wins.
   *
   * The case this exists for is a hub bridged to a cloud EventHub. The bridge
   * holds a `Client` whose stores cascade to the cloud; attaching them here is
   * what lets the hub answer its LAN clients for data only the cloud has, and
   * cache it once rather than per client. Without it the bridge had to run a
   * full sync agent to pull that data in — a second agent over a folder some
   * other process already owned.
   *
   * **A server that never calls this is unchanged.** The attached sets stay
   * empty, `_ios`/`_bss` hold exactly what they held before, and the multis
   * are built from the same list. That is the whole safety argument, and it is
   * structural rather than a promise.
   * @param stores - The stores to cascade to. Either may be omitted.
   * @returns Detaches them again and rebuilds. Idempotent.
   */
  async attachPeerStores(stores: PeerStores): Promise<() => Promise<void>> {
    const { io, bs } = stores;

    // Refused, loudly, rather than accepted and left to recurse at read time.
    // A caller that hands back this server's OWN cascade builds a store that
    // contains itself: the read goes multi → member → multi → … and dies with
    // "Maximum call stack size exceeded", on the first LAN read the hub cannot
    // answer locally rather than here. A hub bridged to a cloud did exactly
    // that, because `Server.io` returns the multi and it looked like a store.
    if (io !== undefined && io === this._ioMulti) {
      throw new Error(
        'attachPeerStores: refusing this server\'s own Io cascade — it would ' +
          'contain itself. Attach the peer alone (see `Client.peerStores`), ' +
          'not a multi built over this store.',
      );
    }
    if (bs !== undefined && bs === this._bsMulti) {
      throw new Error(
        'attachPeerStores: refusing this server\'s own Bs cascade — it would ' +
          'contain itself. Attach the peer alone (see `Client.peerStores`), ' +
          'not a multi built over this store.',
      );
    }
    if (io) {
      this._attachedIos.add(io);
      // Priority 3, BELOW the LAN client peers at 2.
      //
      // `IoMulti` races the readables within one priority group and waits for
      // all of them to settle, so a cloud store at 2 puts every LAN read on
      // the far side of a WAN hop — and a read the LAN could answer in
      // milliseconds instead takes as long as the cloud does, or times out.
      // Measured on the lab, on every node at once:
      //
      //   syncFromDb: attempt 1/4 failed for ref=P_cngmlr…:
      //   Timeout after 10000ms
      //
      // Files that were sitting on a peer two metres away never arrived,
      // because the hub was waiting on a continent. At 3 the cloud is asked
      // only once the LAN has genuinely missed, which is what "answer my
      // clients for data only the cloud holds" was always supposed to mean.
      this._ios.push({ io, dump: false, read: true, write: false, priority: 3 });
    }
    if (bs) {
      this._attachedBss.add(bs);
      // Below the LAN peers, for the reason above.
      this._bss.push({ bs, read: true, write: false, priority: 3 });
    }
    if (io || bs) await this._rebuildMultis();

    let detached = false;
    return async (): Promise<void> => {
      if (detached) return;
      detached = true;
      if (io) {
        this._attachedIos.delete(io);
        this._ios = this._ios.filter((entry) => entry.io !== io);
      }
      if (bs) {
        this._attachedBss.delete(bs);
        this._bss = this._bss.filter((entry) => entry.bs !== bs);
      }
      if (io || bs) await this._rebuildMultis();
    };
  }

  // ...........................................................................
  /**
   * Adds a socket to the multicast ring WITHOUT creating IoPeer/BsPeer.
   * Use this when the hub needs to participate in the multicast (send and
   * receive refs) but the server should NOT try to read data from this socket
   * via IoPeer/BsPeer RPC — because no IoPeerBridge/BsPeerBridge is set up
   * on the other end.
   * Typical use case: hub creates a loopback socket pair so its own
   * Connector can send/receive refs, but the server's IoMulti already has
   * the hub's data in its local cache (IoMem/BsMem at priority 1).
   * @param socket - Socket to register for broadcast only.
   * @returns The server instance.
   */
  async addBroadcastSocket(socket: SocketLike) {
    const sockets = normalizeSocketBundle(socket);
    const clientId = `broadcast_${this._clients.size}_${Math.random()
      .toString(36)
      .slice(2)}`;

    this._logger.info('Server', 'Adding broadcast-only socket', { clientId });

    const ioUp = sockets.ioUp as SocketWithClientId;
    const ioDown = sockets.ioDown as SocketWithClientId;
    const bsUp = sockets.bsUp as SocketWithClientId;
    const bsDown = sockets.bsDown as SocketWithClientId;

    (ioUp as any).__clientId = clientId;
    (ioDown as any).__clientId = clientId;
    (bsUp as any).__clientId = clientId;
    (bsDown as any).__clientId = clientId;

    // Register client entry with null peers — multicast only uses sockets
    this._clients.set(clientId, {
      ioUp,
      ioDown,
      bsUp,
      bsDown,
      io: null as unknown as IoPeer,
      bs: null as unknown as BsPeer,
    });

    // No IoPeer/BsPeer creation — the hub reads from IoMulti directly.
    // No _pendingSockets / _queueRefresh — no IoServer/BsServer registration
    // needed because the hub doesn't send IoPeer RPC on the loopback.

    this._removeAllListeners();
    this._multicastRefs();

    this._registerDisconnectHandler(clientId, ioUp);

    this._sendBootstrap(ioDown, clientId);
    this._scheduleBootstrapRetries(clientId, ioDown);
    this._startBootstrapHeartbeat();
    this._startStateBeacon();
    this._startHealthChecks();

    this._logger.info('Server', 'Broadcast-only socket added', {
      clientId,
      totalClients: this._clients.size,
    });

    return this;
  }

  // ...........................................................................
  /**
   * Removes all listeners from all connected clients.
   */
  private _removeAllListeners() {
    for (const { ioUp } of this._clients.values()) {
      ioUp.removeAllListeners(this._route.flat);
      ioUp.removeAllListeners(this._events.gapFillReq);
      ioUp.removeAllListeners(this._events.ackClient);
    }
  }

  // ...........................................................................
  /**
   * Records the node a connection belongs to when its client says hello.
   * @param clientId - The connection.
   * @param ioUp - Its upstream socket, where the hello arrives.
   */
  private _listenForHello(clientId: string, ioUp: Socket) {
    const listener = (payload: unknown) => {
      const nodeId = (payload as { nodeId?: unknown } | undefined)?.nodeId;
      if (typeof nodeId !== 'string' || nodeId.length === 0) return;
      const previous = this._sourceNodes.get(clientId);
      this._sourceNodes.set(clientId, nodeId);
      if (previous !== undefined && previous !== nodeId) {
        this._dropHolderIfGone(previous);
      }
      this._logger.info('Server', 'Client named its node', { clientId, nodeId });
    };
    const held = (payload: unknown) => {
      const ref = (payload as Partial<HeldPayload> | undefined)?.r;
      if (typeof ref !== 'string' || ref.length === 0) return;
      this._noteHolder(clientId, ref, Server._tenantOf(ioUp));
    };
    ioUp.on(peerReadEvents.hello, listener);
    ioUp.on(this._events.held, held);
    this._helloListeners.set(clientId, { socket: ioUp, listener, held });
  }

  // ...........................................................................
  /**
   * Forgets the node of a connection and stops listening for its hello. The
   * node stops being a holder unless another connection belongs to it.
   * @param clientId - The connection.
   */
  private _forgetHello(clientId: string) {
    const hello = this._helloListeners.get(clientId);
    if (hello) {
      hello.socket.off(peerReadEvents.hello, hello.listener);
      hello.socket.off(this._events.held, hello.held);
      this._helloListeners.delete(clientId);
    }
    const nodeId = this._sourceNodes.get(clientId);
    this._sourceNodes.delete(clientId);
    if (nodeId !== undefined) this._dropHolderIfGone(nodeId);
  }

  // ...........................................................................
  /**
   * Records that the node of a connection holds a ref, in place of the ref of
   * the same head it held before. Nothing happens while the connection has
   * not said which node it is.
   * @param clientId - The connection.
   * @param ref - The ref the node holds completely.
   * @param tenantId - The tenant pinned on the connection, if any.
   */
  private _noteHolder(clientId: string, ref: string, tenantId?: string) {
    const nodeId = this._sourceNodes.get(clientId);
    if (nodeId === undefined) return;
    let heads = this._holders.get(nodeId);
    if (heads === undefined) {
      heads = new Map();
      this._holders.set(nodeId, heads);
    }
    const name = this._headOf(ref);
    // Named last, kept last: `holders` reads the newest from the end.
    heads.delete(name);
    heads.set(name, {
      ref,
      ...(tenantId === undefined ? {} : { tenantId }),
    });
  }

  // ...........................................................................
  /**
   * Removes a node from the holders once no connection belongs to it.
   * @param nodeId - The node.
   */
  private _dropHolderIfGone(nodeId: string) {
    for (const other of this._sourceNodes.values()) {
      if (other === nodeId) return;
    }
    this._holders.delete(nodeId);
  }

  // ...........................................................................
  /**
   * A payload as one client is sent it: with the holders of its tenant and of
   * the payload's head, or without any `holders` when none are known — also
   * one a sender put there.
   * @param payload - The payload.
   * @param clientId - The receiving connection.
   * @returns The payload to emit.
   */
  private _withHolders(
    payload: ConnectorPayload,
    clientId: string,
  ): ConnectorPayload {
    const tenantId = Server._tenantOf(this._clients.get(clientId)?.ioUp);
    const name = this._headOf(payload.r);
    const holders: RouteHolders = {};
    let any = false;
    for (const [nodeId, heads] of this._holders) {
      const entry = heads.get(name);
      if (entry === undefined || entry.tenantId !== tenantId) continue;
      holders[nodeId] = entry.ref;
      any = true;
    }
    return any
      ? { ...payload, holders }
      : Server._withoutHolders(payload);
  }

  // ...........................................................................
  /**
   * A payload without `holders`: only this hub may name them.
   * @param payload - The payload.
   * @returns It unchanged when it has none, else a copy without them.
   */
  private static _withoutHolders(payload: ConnectorPayload): ConnectorPayload {
    if (payload.holders === undefined) return payload;
    const withoutHolders = { ...payload };
    delete withoutHolders.holders;
    return withoutHolders;
  }

  // ...........................................................................
  /**
   * The tenant pinned on a socket (`socket.data.tenantId`), if any.
   * @param socket - The socket, if there is one.
   * @returns The tenant id.
   */
  private static _tenantOf(socket?: Socket): string | undefined {
    return (socket as { data?: { tenantId?: string } } | undefined)?.data
      ?.tenantId;
  }

  // ...........................................................................
  /**
   * Names the node a ref came from as `src`, or removes a `src` the sender
   * put there: only this hub knows which node a connection belongs to.
   * @param payload - The payload as received.
   * @param clientId - The connection it came from.
   * @returns The payload to relay.
   */
  private _withSource(
    payload: ConnectorPayload,
    clientId: string,
  ): ConnectorPayload {
    const nodeId = this._sourceNodes.get(clientId);
    if (nodeId !== undefined) return { ...payload, src: nodeId };
    if (payload.src === undefined) return payload;
    const withoutSource = { ...payload };
    delete withoutSource.src;
    return withoutSource;
  }

  // ...........................................................................
  /**
   * Broadcasts incoming payloads from any client to all other connected clients.
   * Enriched with ref log, ACK aggregation, and gap-fill support when
   * syncConfig is provided.
   */
  private _multicastRefs = () => {
    for (const [
      clientIdA,
      { ioUp: socketA, ioDown: downA },
    ] of this._clients.entries()) {
      socketA.on(this._route.flat, async (payload: ConnectorPayload) => {
        const ref: unknown = (payload as Partial<ConnectorPayload> | undefined)
          ?.r;
        // A ref names a state; anything else announces nothing, and `headOf`
        // is promised a string. Dropped, as a `held` without one is.
        if (typeof ref !== 'string' || ref.length === 0) return;
        const senderTenantId = (socketA as any).data?.tenantId as
          | string
          | undefined;

        this._logger.traffic('in', 'Server.Multicast', this._route.flat, {
          ref,
          from: clientIdA,
          tenantId: senderTenantId,
          ...this._syncGroupTag,
        });

        // The sender produced this state, so its node holds it — also when
        // the ref is a re-announcement this hub does not relay again.
        if (!(payload as { __origin?: string }).__origin) {
          this._noteHolder(clientIdA, ref, senderTenantId);
        }

        // Avoid rebroadcasting the same ref multiple times (two-generation check)
        // A ref is a content hash: it names a STATE, not an event. The same
        // ref therefore recurs legitimately, and re-announcing the state you
        // are in is the only way a peer that joined — or rejoined — after your
        // first announcement can ever learn it.
        //
        // Suppressing by ref value alone cannot tell that from an echo. It
        // held such a re-announcement back for as long as the ref sat in these
        // sets (two eviction generations, a minute each by default), so on a
        // quiet cluster a node that missed the first announcement stayed on its
        // old state for minutes. The ten-node fleet saw exactly that: senders
        // logging their new head, every receiver still logging the previous
        // root.
        //
        // The per-sender sequence tells the two apart, and it is the rule
        // @rljson/db already applies on the receiving side ("a repeated ref
        // from a sender that has moved on is not an echo"). A sender without a
        // sequence gives us nothing to judge by, so for those the old
        // suppression stands rather than becoming a broadcast storm.
        const senderId = (payload as { c?: string })?.c;
        const senderSeq = (payload as { seq?: number })?.seq;
        const senderMovedOn =
          senderId !== undefined &&
          senderSeq !== undefined &&
          senderSeq > (this._lastSeqByOrigin.get(senderId) ?? -1);

        if (
          !senderMovedOn &&
          (this._multicastedRefsCurrent.has(ref) ||
            this._multicastedRefsPrevious.has(ref))
        ) {
          this._logger.warn('Server.Multicast', 'Duplicate ref suppressed', {
            ref,
            from: clientIdA,
          });
          // Not relayed again, but its sender may never have heard its stamp:
          // a sender re-announces exactly when it lacks one. A payload this
          // server forwarded itself is an echo, not a sender.
          const known = this._stamper?.stampOf(ref);
          if (known && !(payload as { __origin?: string }).__origin) {
            downA.emit(this._events.stamp, { r: ref, stamp: known });
          }
          // Relayed before, so it passed the gate then.
          if (!(payload as { __origin?: string }).__origin) {
            this._answerGate(downA, { r: ref, held: true });
          }
          return;
        }
        if (senderId !== undefined && senderSeq !== undefined) {
          this._lastSeqByOrigin.set(senderId, senderSeq);
          if (this._lastSeqByOrigin.size > this._maxOriginSeqs) {
            const oldest = this._lastSeqByOrigin.keys().next().value as string;
            this._lastSeqByOrigin.delete(oldest);
          }
        }

        // The gate: with uploads on, a ref is relayed only once the local
        // store holds everything under it. The sender is told what is
        // missing and announces again after sending it.
        if (this._missingRows) {
          let missing: MissingRow[];
          try {
            missing = await this._missingRows.of(
              ref,
              this._upload!.maxBatchRows,
            );
          } catch (err) {
            this._logger.error(
              'Server.Multicast',
              'The store cannot be read; ref held back',
              err,
              { ref, from: clientIdA },
            );
            this._answerGate(downA, {
              r: ref,
              held: false,
              error: String(err),
            });
            return;
          }
          if (missing.length > 0) {
            this._logger.warn('Server.Multicast', 'Incomplete ref held back', {
              ref,
              from: clientIdA,
              missing: missing.length,
            });
            this._answerGate(downA, { r: ref, held: false, missing });
            return;
          }
          // The same ref may have passed the gate while this one waited.
          if (
            this._multicastedRefsCurrent.has(ref) ||
            this._multicastedRefsPrevious.has(ref)
          ) {
            this._answerGate(downA, { r: ref, held: true });
            return;
          }
        }

        this._multicastedRefsCurrent.add(ref);

        // Retire the ref this one supersedes.
        //
        // Refs are content hashes, so a tree that returns to a state it held
        // earlier re-derives that state's exact ref — and this dedup set would
        // discard the return trip as a duplicate forever. A client that
        // creates a file and then deletes it does exactly that, and its
        // deletion reached no peer at all.
        //
        // Suppression is meant to stop a ref echoing around the mesh while it
        // is current, which the just-added `ref` still does. The one it
        // replaces no longer describes anything, so letting it through again
        // is news, not an echo. A ref replaces the one of its own head only.
        const name = this._headOf(ref);
        const held = this._heads.get(name);
        if (held && held.ref !== ref) {
          this._multicastedRefsCurrent.delete(held.ref);
          this._multicastedRefsPrevious.delete(held.ref);
        }

        // Track the head for bootstrap, and WHO produced it — see
        // `HeldHead.origin`.
        const same = held?.ref === ref;
        if (!same) this._announceSeq++;
        const predecessors = (payload as { p?: unknown })?.p;
        const head: HeldHead = {
          ref,
          origin: (payload as { o?: string })?.o,
          predecessors: Array.isArray(predecessors)
            ? predecessors.filter((r): r is string => typeof r === 'string')
            : undefined,
          stamp: same ? held.stamp : undefined,
          seq: same ? held.seq : this._announceSeq,
        };
        this._heads.set(name, head);
        this._latestRef = ref;

        const p = payload as any;

        // If payload already has an origin, it was forwarded by the wire and should not be re-forwarded.
        /* v8 ignore if -- @preserve */
        if (p && p.__origin) {
          this._logger.warn(
            'Server.Multicast',
            'Loop prevention: payload already has origin',
            { ref, origin: p.__origin, from: clientIdA },
          );
          return;
        }

        // The stamp, before anything sees the ref, so the archive hook, the
        // ref log and every receiver get the same one. A server that does not
        // stamp still passes a carried stamp on.
        const stamp = this._stamper
          ? this._stamper.stampFor(ref, payload.stamp)
          : isRefStamp(payload.stamp)
            ? payload.stamp
            : undefined;
        const sourced = Server._withoutHolders(
          this._withSource(payload, clientIdA),
        );
        const relayed: ConnectorPayload = stamp
          ? { ...sourced, stamp }
          : sourced;
        if (stamp) head.stamp = stamp;
        if (this._stamper && stamp) {
          // Fan-out skips the sender, so it is told its stamp here.
          downA.emit(this._events.stamp, { r: ref, stamp });
        }

        // Archival hook — must succeed before fan-out
        if (this._onRefArrived) {
          try {
            await this._onRefArrived({
              tenantId: senderTenantId,
              ...this._syncGroupTag,
              route: this._route.flat,
              ref,
              sourceNodeId: clientIdA,
              ...(stamp ? { stamp } : {}),
            });
          } catch (err) {
            this._logger.error(
              'Server.Multicast',
              'onRefArrived hook failed; dropping ref',
              err,
              {
                ref,
                from: clientIdA,
                tenantId: senderTenantId,
                ...this._syncGroupTag,
              },
            );
            // Not relayed: announced again, it must not count as a duplicate
            if (this._upload) {
              this._multicastedRefsCurrent.delete(ref);
              this._multicastedRefsPrevious.delete(ref);
            }
            this._answerGate(downA, {
              r: ref,
              held: false,
              error: String(err),
            });
            return;
          }
        }

        // Append to ref log (ring buffer) for gap-fill
        if (this._syncConfig) {
          this._appendToRefLog(relayed);
        }

        // Count receivers (all OTHER clients with matching tenant scope)
        let receiverCount = 0;

        // Set up ACK collection BEFORE broadcasting (so synchronous
        // ackClient events from receivers are captured).
        let ackCollector: (() => void) | undefined;
        if (this._syncConfig?.requireAck) {
          ackCollector = this._setupAckCollection(clientIdA, ref);
        }

        // Broadcast to all OTHER clients (filter out the sender).
        // When the sender's socket has a tenantId pinned, restrict delivery
        // to sockets with the SAME tenantId — cross-tenant delivery is
        // impossible by construction. Sockets without a tenantId only
        // receive from senders without a tenantId.
        for (const [
          clientIdB,
          { ioUp: socketUpB, ioDown: socketB },
        ] of this._clients.entries()) {
          if (clientIdA === clientIdB) continue;
          const receiverTenantId = (socketUpB as any).data?.tenantId as
            | string
            | undefined;
          if (receiverTenantId !== senderTenantId) continue;

          // clone and mark the forwarded payload with the origin to prevent loops
          // Holders per receiver: each is sent its own tenant's. The ref log
          // keeps `relayed` without them, since they would be stale by the
          // time a gap-fill replays it.
          const forwarded = Object.assign(
            {},
            this._withHolders(relayed, clientIdB),
            { __origin: clientIdA },
          );

          this._logger.traffic('out', 'Server.Multicast', this._route.flat, {
            ref,
            from: clientIdA,
            to: clientIdB,
            tenantId: senderTenantId,
            ...this._syncGroupTag,
          });

          socketB.emit(this._route.flat, forwarded);
          receiverCount++;
        }

        // If no receivers and ACK was set up, trigger immediate finish
        if (ackCollector && receiverCount === 0) {
          ackCollector();
        }

        this._answerGate(downA, { r: ref, held: true });
      });

      // Register gap-fill listener for this client
      if (this._syncConfig?.causalOrdering) {
        this._registerGapFillListener(clientIdA, socketA);
      }
    }
  };

  /**
   * Answers the sender of an announced ref, while uploads are on.
   * @param down - The sender's socket.
   * @param answer - The answer.
   */
  private _answerGate(down: SocketWithClientId, answer: GateAnswer) {
    if (!this._upload) return;
    down.emit(gateEvent(this._route.flat), answer);
  }

  get route() {
    return this._route;
  }

  /** The sync group this server serves, see {@link ServerOptions.syncGroupId}. */
  get syncGroupId(): string | undefined {
    return this._syncGroupId;
  }

  /**
   * The nodes connected to this server, as their clients named them in their
   * hello (`peerReadEvents.hello`), without duplicates. A connection that said
   * no hello is not counted.
   */
  get connectedNodes(): string[] {
    return [...new Set(this._sourceNodes.values())];
  }

  /**
   * Which node holds which ref of this route, over every tenant and head: per
   * node, the ref it was last named holder of. Each client is sent only its
   * own tenant's of the payload's head, as `holders` on what this server
   * sends it.
   */
  get holders(): RouteHolders {
    const holders: RouteHolders = {};
    for (const [nodeId, heads] of this._holders) {
      // Newest last: the last one written stays.
      for (const { ref } of heads.values()) holders[nodeId] = ref;
    }
    return holders;
  }

  /**
   * Returns the logger instance.
   */
  get logger(): ServerLogger {
    return this._logger;
  }

  /**
   * Returns the Io implementation.
   */
  get io(): Io {
    /* v8 ignore next -- @preserve */ return this._ioMulti;
  }

  /**
   * The Db the clients read and write the hub's stores through.
   *
   * Hooks registered on `db.events` run before every read and write a client
   * makes here and may allow, refuse or filter it; the context of each event
   * names the client as `{ peer }`. The hub's own reads and writes through
   * {@link io} do not pass them.
   * @returns The Db over the hub's stores.
   */
  get db(): Db {
    return this._db;
  }

  /**
   * Returns the Bs implementation.
   */
  get bs(): Bs {
    /* v8 ignore next -- @preserve */ return this._bsMulti;
  }

  /**
   * What this hub holds ITSELF — its own store and its LAN clients, never the
   * stores it cascades to.
   *
   * This is what a cloud bridge must publish. `io` is the whole cascade, and
   * once the bridge has attached the cloud to it, serving the cloud FROM it
   * is a loop: the cloud asks the hub, the hub asks the cloud.
   *
   * It is also LIVE. `io` is replaced on every client join and leave, so a
   * bridge that captured it at start-up served the cloud from the hub as it
   * was before its own clients connected — and answered "no such row" for
   * everything those clients hold. Measured: a file that had crossed the
   * EventHub could not be fetched from the hub that announced it, until some
   * unrelated read happened to pull the row into the hub's local store and
   * cache it there. This view is a stable object over a moving target, so a
   * holder never goes stale.
   * @returns A live, cascade-free view of this hub's own store.
   */
  get ownIo(): Io {
    this._ownIoView ??= liveView<Io>(() => this._ownIoMulti);
    return this._ownIoView;
  }

  /**
   * The blob half of {@link ownIo}.
   * @returns A live, cascade-free view of this hub's own blobs.
   */
  get ownBs(): Bs {
    this._ownBsView ??= liveView<Bs>(() => this._ownBsMulti);
    return this._ownBsView;
  }

  /**
   * Returns the connected clients map.
   */
  get clients() {
    return this._clients;
  }

  /**
   * Number of IoPeer entries currently in the Io read cascade (`_ios`),
   * i.e. `_ios.length` minus the local cache slot (when local caching is
   * enabled). Reflects reality after any pruning, which can legitimately
   * differ from the number of connected clients — that gap is exactly
   * what {@link isLocalCacheDisabled} and the peer-count invariant (see
   * `_checkPeerInvariant`) are there to catch. Exists so tests can assert
   * on cascade membership after connect/disconnect churn without
   * reaching into the private `_ios` array.
   */
  get ioPeerCount(): number {
    return this._ios.length - (this._disableLocalCache ? 0 : 1);
  }

  /**
   * Stable identifiers for every entry currently in the Io read cascade
   * (`_ios`), in cascade order: the local cache first (as `'local'`, when
   * enabled), then one entry per peer, identified by the `clientId` of
   * the client it belongs to. Peer entries are looked up by identity
   * against `_clients` rather than using IoMulti's own positional ids
   * (`io-0`, `io-1`, …), which are reassigned on every rebuild and would
   * not survive being compared across churn. An entry that is neither
   * the local cache nor traceable to a current client is an orphan —
   * exactly what `_pruneDeadPeers` removes on the next rebuild; it
   * surfaces here as `'orphan'` so a test can observe it before that
   * happens.
   */
  get readableIds(): string[] {
    return this._ios.map((entry) => {
      if (entry.io === this._localIo) return 'local';
      for (const [clientId, client] of this._clients.entries()) {
        if (client.io === entry.io) return clientId;
      }
      return 'orphan';
    });
  }

  /**
   * Returns the sync configuration, if any.
   */
  get syncConfig(): SyncConfig | undefined {
    return this._syncConfig;
  }

  /**
   * Returns the typed sync event names.
   */
  get events(): SyncEventNames {
    return this._events;
  }

  /**
   * Returns the configured maximum ref log size.
   */
  get refLogSize(): number {
    return this._refLogSize;
  }

  /**
   * Returns the current ref log contents (for diagnostics / testing).
   */
  get refLog(): readonly ConnectorPayload[] {
    return this._refLog;
  }

  /**
   * Returns whether the local cache is disabled.
   */
  get isLocalCacheDisabled(): boolean {
    return this._disableLocalCache;
  }

  /**
   * Continues the stamps above an epoch this server's node heard as a client.
   *
   * A server stamps in the epoch it took on construction. A node that starts
   * its server at boot and takes office later calls this when it does, with
   * the highest epoch its client heard meanwhile, so the stamps it gives
   * order after every stamp the fleet has seen. Nothing changes when the
   * server is already above that epoch.
   * @param minEpoch - The highest epoch to continue above
   * @returns The epoch the server stamps in now; `undefined` on a server that
   *   does not stamp
   */
  raiseStampEpoch(minEpoch: number): number | undefined {
    return this._stamper?.raiseEpoch(minEpoch);
  }

  /**
   * The ref relayed last, of any head; before any relay, the first one
   * seeded (for diagnostics).
   */
  get latestRef(): string | undefined {
    return this._latestRef;
  }

  /**
   * Seeds the head of a ref from an external source (e.g. a previous role's
   * Connector or Server), so that the bootstrap says it as soon as clients
   * connect, before any new write. A head a client has set keeps its ref.
   * @param ref - The ref to seed as the latest known state of its head.
   */
  seedLatestRef(ref: string): void {
    // Only seed a head no client push has already set.
    // During hub transitions a fast client may push before the new hub
    // finishes its own storeInDb + seedLatestRef.  Overwriting with the
    // seed would clobber the client's more-recent tree.
    const name = this._headOf(ref);
    if (!this._heads.has(name)) {
      this._announceSeq++;
      this._heads.set(name, { ref, seq: this._announceSeq });
      this._latestRef ??= ref;
    }
    // Always mark the seeded ref as already-multicast so that stale
    // client re-sends of the same ref are deduplicated.
    this._multicastedRefsCurrent.add(ref);
    this._logger.info('Server', `Seeded latestRef: ${ref.slice(0, 12)}…`);
  }

  // ...........................................................................
  // Sync protocol private methods
  // ...........................................................................

  /**
   * Appends a payload to the bounded ref log (ring buffer).
   * Drops the oldest entry when the log exceeds `_refLogSize`.
   * @param payload - The ConnectorPayload to append.
   */
  private _appendToRefLog(payload: ConnectorPayload) {
    this._refLog.push(payload);
    if (this._refLog.length > this._refLogSize) {
      this._refLog.shift();
    }
  }

  // ...........................................................................
  // Bootstrap methods
  // ...........................................................................

  /**
   * Repeats a fresh connection's bootstrap a few times, then stops.
   *
   * See {@link Server._bootstrapRetryDelaysMs} for why this is a per-connection
   * schedule rather than a periodic broadcast.
   * @param clientId - The client, so a disconnect can cancel the schedule.
   * @param ioDown - The socket to announce on.
   */
  private _scheduleBootstrapRetries(
    clientId: string,
    ioDown: SocketWithClientId,
  ) {
    this._cancelBootstrapRetries(clientId);
    const timers = Server._bootstrapRetryDelaysMs.map((ms) => {
      const t = setTimeout(() => {
        // Read the heads at fire time: by now they may have advanced, and
        // the newer states are the more useful thing to announce.
        this._sendBootstrap(ioDown, clientId);
      }, ms);
      t.unref?.();
      return t;
    });
    this._bootstrapRetries.set(clientId, timers);
  }

  /**
   * Cancels a client's pending bootstrap repeats.
   * @param clientId - The client whose schedule to drop.
   */
  private _cancelBootstrapRetries(clientId: string) {
    const timers = this._bootstrapRetries.get(clientId);
    if (!timers) return;
    for (const t of timers) clearTimeout(t);
    this._bootstrapRetries.delete(clientId);
  }

  /**
   * The announcement for a ref, addressed on behalf of whoever produced it.
   *
   * The origin is the CLIENT that produced this state, not the server relaying
   * it. `__server__` was true about the messenger and useless about the
   * message: a client sent its own state back could not tell, applied it over a
   * newer local edit, and destroyed that edit. Naming the originator lets the
   * receiving connector's self-filter do the job for every ref, rather than
   * only the most recent one — which is all an agent-side workaround can
   * manage.
   *
   * Falls back to the server for a ref the server itself seeded, so the field
   * is never absent and a receiver always has something to compare against.
   * @param head - The head being announced.
   * @returns The payload both bootstrap paths send.
   */
  private _bootstrapPayload(head: HeldHead): ConnectorPayload {
    const payload: ConnectorPayload = {
      o: head.origin ?? '__server__',
      r: head.ref,
      c: this._announceId,
      seq: head.seq,
    };
    // Only when the producer declared any: an absent field and an empty one
    // mean the same thing to a receiver, and the absent one keeps a seeded
    // or ancestry-free announcement byte-identical to what it always was.
    if (head.predecessors?.length) {
      payload.p = [...head.predecessors];
    }
    if (head.stamp) {
      payload.stamp = head.stamp;
    }
    return payload;
  }

  /**
   * Every head this server holds, the one that changed last at the end — a
   * receiver that keeps the newest announcement keeps the newest state.
   * @returns The heads, oldest first.
   */
  private _heldHeads(): HeldHead[] {
    return [...this._heads.values()].sort((a, b) => a.seq - b.seq);
  }

  /**
   * Sends every head to one client as its bootstrap, the one that changed
   * last at the end. Sends nothing while no head is held.
   * @param ioDown - The downstream socket to send the bootstrap on.
   * @param clientId - The client, whose tenant's holders go with each head.
   */
  private _sendBootstrap(ioDown: SocketWithClientId, clientId: string) {
    for (const head of this._heldHeads()) {
      this._logger.info('Server.Bootstrap', 'Sending bootstrap ref', {
        ref: head.ref,
        to: ioDown.__clientId,
      });
      ioDown.emit(
        this._events.bootstrap,
        this._withHolders(this._bootstrapPayload(head), clientId),
      );
    }
  }

  /**
   * Broadcasts every head to all connected clients as a heartbeat.
   * Each client's dedup pipeline will filter out refs it already has.
   */
  private _broadcastBootstrapHeartbeat() {
    for (const head of this._heldHeads()) {
      const payload = this._bootstrapPayload(head);
      this._logger.info('Server.Bootstrap', 'Heartbeat broadcast', {
        ref: head.ref,
        clientCount: this._clients.size,
      });
      for (const [clientId, { ioDown }] of this._clients) {
        ioDown.emit(
          this._events.bootstrap,
          this._withHolders(payload, clientId),
        );
      }
    }
  }

  // ...........................................................................
  // Health checks
  // ...........................................................................

  /**
   * Starts the periodic health check timer if not already running.
   * Each cycle sends a ping to every non-broadcast client and waits
   * for a pong. Clients that do not respond are pruned.
   */
  private _startHealthChecks() {
    if (this._healthCheckTimer || this._healthCheckIntervalMs <= 0) return;

    this._healthCheckTimer = setInterval(() => {
      this._runHealthCheck();
    }, this._healthCheckIntervalMs);
    this._healthCheckTimer.unref();
  }

  /**
   * Sends a health ping to each connected (non-broadcast) client.
   * If a client does not respond within `_healthCheckTimeoutMs`,
   * the server force-disconnects and removes it.
   */
  private _runHealthCheck() {
    const targets = [...this._clients.entries()].filter(
      ([clientId]) => !clientId.startsWith('broadcast_'),
    );
    /* v8 ignore next -- @preserve nothing to ask, no timers to burn */
    if (targets.length === 0) return;

    // How long the hub's OWN event loop was blocked during this round. A
    // health check measures whether a client answers in time, but the clock it
    // measures with stops whenever the hub blocks — and a hub serving a large
    // read blocks for seconds. Without this, the hub bills its own stall to
    // every client at once and disconnects the lot.
    const round = { lastTick: Date.now(), maxGap: 0 };
    const tickMs = Math.max(10, Math.floor(this._healthCheckTimeoutMs / 10));
    const ticker = setInterval(() => {
      const now = Date.now();
      round.maxGap = Math.max(round.maxGap, now - round.lastTick);
      round.lastTick = now;
    }, tickMs);
    ticker.unref?.();
    const stopTicker = setTimeout(
      () => clearInterval(ticker),
      this._healthCheckTimeoutMs * 2,
    );
    stopTicker.unref?.();

    /** The longest the hub went unresponsive during this round. */
    const hubStalledFor = (): number =>
      Math.max(round.maxGap, Date.now() - round.lastTick);

    for (const [clientId, { ioUp, ioDown }] of targets) {
      const nonce = Math.random().toString(36).slice(2);
      let resolved = false;

      const handler = (payload: { nonce: string }) => {
        if (payload?.nonce !== nonce) return;
        resolved = true;
        ioUp.off('__health:pong', handler);
        clearTimeout(timer);
        // Answering clears the record — only CONSECUTIVE misses count.
        this._healthStrikes.delete(clientId);
      };

      ioUp.on('__health:pong', handler);

      const timer = setTimeout(() => {
        // The timers phase runs BEFORE the poll phase. If the hub blocked its
        // own event loop during this window — which it does on every large
        // serve — the pongs that arrived meanwhile are still unread bytes in a
        // socket buffer, and judging here condemns healthy clients for the
        // hub's stall. setImmediate lands in the check phase, after poll, so
        // whatever was already on the wire has been dispatched by then.
        setImmediate(() => {
          if (resolved) return;
          ioUp.off('__health:pong', handler);

          // The hub spent more than half this client's window not running at
          // all. Whatever that proves, it is not that the client is unhealthy,
          // so the round does not count against it.
          const stalled = hubStalledFor();
          if (stalled > this._healthCheckTimeoutMs / 2) {
            this._logger.warn(
              'Server.Health',
              'Hub stalled during health round — not counted',
              { clientId, stalledMs: stalled, windowMs: this._healthCheckTimeoutMs },
            );
            return;
          }

          const strikes = (this._healthStrikes.get(clientId) ?? 0) + 1;
          this._healthStrikes.set(clientId, strikes);

          // A client that is genuinely wedged misses every round and is still
          // pruned. A client caught by one stall is not.
          if (strikes < this._healthCheckMaxStrikes) {
            this._logger.warn('Server.Health', 'Client missed a health round', {
              clientId,
              strikes,
              of: this._healthCheckMaxStrikes,
            });
            return;
          }

          this._logger.warn(
            'Server.Health',
            'Client failed health check — pruning',
            { clientId, strikes },
          );
          this._healthStrikes.delete(clientId);

          // Force-disconnect so the client's transport reconnects
          /* v8 ignore if -- @preserve */
          if ('disconnect' in ioUp) {
            (
              ioUp as unknown as { disconnect: (close?: boolean) => void }
            ).disconnect(true);
          }

          this.removeSocket(clientId);
        });
      }, this._healthCheckTimeoutMs);

      ioDown.emit('__health:ping', { nonce });
    }
  }

  /** Starts the state beacon if configured and not already running. */
  private _startStateBeacon() {
    if (this._stateBeaconMs <= 0 || this._stateBeaconTimer) return;
    const event = stateBeaconEvent(this._route.flat);
    this._stateBeaconTimer = setInterval(() => {
      for (const head of this._heldHeads()) {
        const payload = this._bootstrapPayload(head);
        for (const [clientId, { ioDown }] of this._clients) {
          ioDown.emit(event, this._withHolders(payload, clientId));
        }
      }
    }, this._stateBeaconMs);
    this._stateBeaconTimer.unref();
    this._logger.info('Server.Beacon', 'State beacon started', {
      intervalMs: this._stateBeaconMs,
    });
  }

  /**
   * Starts the periodic bootstrap heartbeat timer if configured
   * and not already running.
   */
  private _startBootstrapHeartbeat() {
    const ms = this._syncConfig?.bootstrapHeartbeatMs;
    if (!ms || ms <= 0 || this._bootstrapHeartbeatTimer) return;

    this._bootstrapHeartbeatTimer = setInterval(() => {
      this._broadcastBootstrapHeartbeat();
    }, ms);
    // Don't let the timer keep the process alive
    this._bootstrapHeartbeatTimer.unref();

    this._logger.info('Server.Bootstrap', 'Heartbeat timer started', {
      intervalMs: ms,
    });
  }

  /**
   * Sets up ACK collection listeners before broadcast.
   * Returns a cleanup function that emits an immediate ACK
   * (used when there are no receivers).
   * @param senderClientId - The internal client ID of the sender.
   * @param ref - The ref being acknowledged.
   * @returns A function to call for immediate ACK (zero receivers).
   */
  private _setupAckCollection(senderClientId: string, ref: string): () => void {
    const senderEntry = this._clients.get(senderClientId);
    /* v8 ignore if -- @preserve */
    if (!senderEntry) return () => {};

    const totalClients = this._clients.size - 1; // exclude sender

    let acksReceived = 0;
    let finished = false;
    const ackHandlers: Map<string, (ack: { r: string }) => void> = new Map();

    const finish = (ok: boolean) => {
      /* v8 ignore if -- @preserve */
      if (finished) return;
      finished = true;
      clearTimeout(timeout);
      // Remove individual ACK listeners
      for (const [cId, handler] of ackHandlers.entries()) {
        const clientEntry = this._clients.get(cId);
        /* v8 ignore if -- @preserve */
        if (clientEntry) {
          clientEntry.ioUp.off(this._events.ackClient, handler);
        }
      }
      ackHandlers.clear();

      const ack: AckPayload = {
        r: ref,
        ok,
        receivedBy: acksReceived,
        totalClients,
      };
      senderEntry.ioDown.emit(this._events.ack, ack);
    };

    // Timeout fallback
    const timeout = setTimeout(() => {
      finish(false);
    }, this._ackTimeoutMs);

    // Listen for ackClient from each receiver
    for (const [clientId, { ioUp }] of this._clients.entries()) {
      if (clientId === senderClientId) continue;

      const handler = (clientAck: { r: string }) => {
        if (clientAck.r !== ref) return;
        acksReceived++;
        if (acksReceived >= totalClients) {
          finish(true);
        }
      };

      ioUp.on(this._events.ackClient, handler);
      ackHandlers.set(clientId, handler);
    }

    // Return a function for the zero-receivers case
    return () => {
      finish(true);
    };
  }

  /**
   * Registers a gap-fill request listener for a specific client socket.
   * @param clientId - The internal client ID.
   * @param socket - The upstream socket to listen on.
   */
  private _registerGapFillListener(
    clientId: string,
    socket: SocketWithClientId,
  ) {
    socket.on(this._events.gapFillReq, (req: GapFillRequest) => {
      this._logger.info('Server.GapFill', 'Gap-fill request received', {
        from: clientId,
        afterSeq: req.afterSeq,
      });

      const refs = this._refLog.filter(
        (p) => p.seq != null && p.seq > req.afterSeq,
      );

      // Respond on the same client's ioDown
      const clientEntry = this._clients.get(clientId);
      /* v8 ignore if -- @preserve */
      if (!clientEntry) return;

      // **Several messages, not one.** The whole answer still goes out; what
      // changes is that no single `emit` carries all of it.
      //
      // A full ref log — 1000 entries, the steady state of any long-lived hub —
      // weighs 124 kB on the wire, and 154 kB once entries carry one predecessor
      // each. socket.io serialises every outbound packet with `JSON.stringify`,
      // once per receiver, so one answer of that size is one 150 kB string
      // allocated synchronously. On 2026-09-29 the cloud EventHub did 858 of
      // them in 18.2 seconds and died of `FATAL ERROR: Reached heap limit` with
      // the heap at 990 MB — inside socket.io's encoder, where the serving gate
      // cannot reach, because that gate wraps `socket.on` and this is `emit`.
      //
      // Batching rather than paging, deliberately: the receiver's handler reads
      // `res.refs` and processes each entry independently, so N smaller
      // responses are already indistinguishable from one large one to every
      // client that exists. A cursor would need both ends to agree, and a plain
      // CAP would silently drop the newest refs — the mistake the EventHub's own
      // replay documents having made.
      for (let at = 0; at < refs.length; at += GAP_FILL_BATCH_SIZE) {
        const res: GapFillResponse = {
          route: req.route,
          refs: refs.slice(at, at + GAP_FILL_BATCH_SIZE),
        };
        clientEntry.ioDown.emit(this._events.gapFillRes, res);
      }
      // An empty log still gets one answer: a client that asked must not be left
      // waiting on a message that never comes.
      if (refs.length === 0) {
        clientEntry.ioDown.emit(this._events.gapFillRes, {
          route: req.route,
          refs: [],
        });
      }
    });
  }

  /**
   * Creates and initializes a downstream Io peer for a socket.
   * @param socket - Client socket to bind the peer to.
   * @param clientId - Client identifier for logging.
   */
  private async _createIoPeer(socket: SocketLike, clientId: string) {
    const sockets = normalizeSocketBundle(socket);
    this._logger.info('Server.Io', 'Creating Io peer', { clientId });
    try {
      const ioPeer = new IoPeer(sockets.ioUp);
      await this._withTimeout(ioPeer.init(), 'IoPeer.init()');
      await this._withTimeout(ioPeer.isReady(), 'IoPeer.isReady()');
      this._logger.info('Server.Io', 'Io peer created', { clientId });
      return ioPeer;
    } catch (error) {
      /* v8 ignore start -- @preserve */
      this._logger.error('Server.Io', 'Failed to create Io peer', error, {
        clientId,
      });
      throw error;
    }
    /* v8 ignore stop -- @preserve */
  }

  /**
   * Creates and initializes a downstream Bs peer for a socket.
   * @param socket - Client socket to bind the peer to.
   * @param clientId - Client identifier for logging.
   */
  private async _createBsPeer(socket: SocketLike, clientId: string) {
    const sockets = normalizeSocketBundle(socket);
    this._logger.info('Server.Bs', 'Creating Bs peer', { clientId });
    try {
      const bsPeer = new BsPeer(sockets.bsUp);
      await this._withTimeout(bsPeer.init(), 'BsPeer.init()');
      this._logger.info('Server.Bs', 'Bs peer created', { clientId });
      return bsPeer;
    } catch (error) {
      /* v8 ignore start -- @preserve */
      this._logger.error('Server.Bs', 'Failed to create Bs peer', error, {
        clientId,
      });
      throw error;
    }
    /* v8 ignore stop -- @preserve */
  }

  /**
   * Registers the client socket and peers.
   * @param clientId - Stable client identifier.
   * @param sockets - Directional sockets to register.
   * @param io - Io peer associated with the client.
   * @param bs - Bs peer associated with the client.
   */
  private _registerClient(
    clientId: string,
    sockets: SocketNamespaceBundle & { [k: string]: SocketWithClientId },
    io: IoPeer,
    bs: BsPeer,
  ) {
    this._clients.set(clientId, {
      ioUp: sockets.ioUp as SocketWithClientId,
      ioDown: sockets.ioDown as SocketWithClientId,
      bsUp: sockets.bsUp as SocketWithClientId,
      bsDown: sockets.bsDown as SocketWithClientId,
      io,
      bs,
    });
  }

  /**
   * Queues an Io peer for inclusion in the Io multi.
   * @param ioPeer - Io peer to add.
   */
  private _queueIoPeer(ioPeer: IoPeer) {
    this._ios.push({
      io: ioPeer,
      dump: false,
      read: true,
      write: false,
      priority: 2,
    });
  }

  /**
   * Queues a Bs peer for inclusion in the Bs multi.
   * @param bsPeer - Bs peer to add.
   */
  private _queueBsPeer(bsPeer: BsPeer) {
    this._bss.push({
      bs: bsPeer,
      read: true,
      write: false,
      priority: 2,
    });
  }

  /**
   * Drops dead or orphaned entries from `_ios`/`_bss` before they can be
   * fed into a fresh IoMulti/BsMulti, or silently inflate `ioPeerCount`.
   * An entry is dropped when either:
   *  - its `isOpen` is explicitly `false` — a peer whose socket has
   *    closed. `IoMulti.init()` THROWS on this (see `@rljson/io`), which
   *    would strand the entire cascade — including every future rebuild
   *    — behind that one dead member; `BsMulti.init()` tolerates it, but
   *    both cascades should stop offering a known-dead member either way.
   *  - it is not the local cache entry and does not belong to any client
   *    currently in `_clients` — an orphan, e.g. left behind by a bug or
   *    a duplicate registration.
   * Called on every rebuild (see `_rebuildMultis`), which is the single
   * choke point that guarantees `new IoMulti(...)` below never sees a
   * closed member. Logs and checks the peer-count invariant whenever
   * anything actually changes.
   */
  private _pruneDeadPeers(): void {
    const liveIos = new Set<Io>();
    const liveBss = new Set<Bs>();
    for (const client of this._clients.values()) {
      if (client.io) liveIos.add(client.io);
      if (client.bs) liveBss.add(client.bs);
    }

    const ioCountBefore = this._ios.length;
    this._ios = this._ios.filter((entry) => {
      if (entry.io === this._localIo) return true;
      if (entry.io.isOpen === false) return false;
      // Attached by an owner that still holds it — not an orphan.
      if (this._attachedIos.has(entry.io)) return true;
      return liveIos.has(entry.io);
    });

    const bsCountBefore = this._bss.length;
    this._bss = this._bss.filter((entry) => {
      // `undefined !== undefined` is never reached: with no local Bs nothing
      // was pushed for it, so no entry can match. The explicit check keeps a
      // future undefined-bearing entry from being mistaken for the local one.
      if (this._localBs !== undefined && entry.bs === this._localBs) return true;
      if ((entry.bs as { isOpen?: boolean }).isOpen === false) return false;
      // Attached by an owner that still holds it — not an orphan.
      if (this._attachedBss.has(entry.bs)) return true;
      return liveBss.has(entry.bs);
    });

    if (
      this._ios.length !== ioCountBefore ||
      this._bss.length !== bsCountBefore
    ) {
      this._logger.warn('Server', 'Pruned dead/orphaned peers', {
        ioRemoved: ioCountBefore - this._ios.length,
        bsRemoved: bsCountBefore - this._bss.length,
      });
    }

    this._checkPeerInvariant();
  }

  /**
   * Defensive invariant: the Io read cascade (`_ios`) should hold exactly
   * one entry per non-broadcast client plus, when local caching is
   * enabled, the local cache slot — no more, no less. Violations are
   * logged rather than thrown: this is a production safety net, not a
   * hard guard, so a drifted count degrades observability, not
   * availability. The violation branch is deliberately reachable (not
   * v8-ignored) so tests can prove it fires — see
   * server-peer-lifecycle.spec.ts.
   * @returns Whether the invariant currently holds.
   */
  private _checkPeerInvariant(): boolean {
    let nonBroadcastClients = 0;
    for (const clientId of this._clients.keys()) {
      if (!clientId.startsWith('broadcast_')) nonBroadcastClients++;
    }
    const expected = nonBroadcastClients + (this._disableLocalCache ? 0 : 1);
    const ok = this._ios.length === expected;

    if (!ok) {
      this._logger.error(
        'Server',
        'Io peer-count invariant violated',
        undefined,
        {
          actual: this._ios.length,
          expected,
          nonBroadcastClients,
          disableLocalCache: this._disableLocalCache,
        },
      );
    }

    return ok;
  }

  /**
   * Rebuilds Io and Bs multis from queued peers.
   */
  private async _rebuildMultis() {
    // F2/F3: prune dead/orphaned peers BEFORE constructing the next
    // IoMulti/BsMulti — see `_pruneDeadPeers` for why this is the single
    // choke point that has to run first.
    this._pruneDeadPeers();

    this._logger.info('Server', 'Rebuilding multis', {
      ioCount: this._ios.length,
      bsCount: this._bss.length,
    });

    try {
      this._ioMulti = new IoMulti(this._ios);
      await this._ioMulti.init();
      await this._ioMulti.isReady();

      this._bsMulti = new BsMulti(this._bss);
      await this._bsMulti.init();

      // What this hub holds ITSELF: its own store and its LAN clients, never
      // the stores it cascades TO. See {@link ownIo}.
      this._ownIoMulti = new IoMulti(
        this._ios.filter((entry) => !this._attachedIos.has(entry.io)),
      );
      await this._ownIoMulti.init();
      this._ownBsMulti = new BsMulti(
        this._bss.filter((entry) => !this._attachedBss.has(entry.bs)),
      );
      await this._ownBsMulti.init();

      this._logger.info('Server', 'Multis rebuilt successfully');
    } catch (error) {
      /* v8 ignore start -- @preserve */
      this._logger.error('Server', 'Failed to rebuild multis', error);
      throw error;
    }
    /* v8 ignore stop -- @preserve */
  }

  /**
   * Recreates servers and reattaches sockets.
   */
  private async _refreshServers() {
    this._logger.info('Server', 'Refreshing servers', {
      pendingSockets: this._pendingSockets.length,
    });

    try {
      (this._bsServer as any)._bs = this._bsMulti;

      for (const pending of this._pendingSockets) {
        // Serve this consumer's reads under backpressure: a slow or flapping
        // peer during a large backfill used to accumulate an unbounded
        // off-heap send queue on the hub. The wrapper is remembered so
        // `removeSocket` can unregister the very handlers it registered.
        const clientId = (pending.ioDown as SocketWithClientId).__clientId;
        const gated = withBackpressure(pending.ioDown, {
          ...this._backpressure,
          gate: this._serveGate,
          // A throttled consumer is the difference between a hub with nothing
          // to do and a hub whose every handler is waiting in the gate. Say
          // which, and for whom.
          onThrottle: (waitedMs, queuedBytes) => {
            this._logger.warn('Server.Io', 'Consumer throttled', {
              clientId,
              waitedMs,
              queuedBytes,
              serving: this._serveGate.inFlight,
              queuedRequests: this._serveGate.waiting,
            });
            this._backpressure.onThrottle?.(waitedMs, queuedBytes);
          },
        });
        // A client without a subject keeps the context `{ peer }` exactly.
        const subject = this._subjects.get(clientId as string);
        const ioServer = new IoServer(
          this._db.ioFor(
            subject === undefined
              ? { peer: clientId }
              : { peer: clientId, subject },
          ),
        );
        this._ioServers.set(pending.ioDown, { ioServer, gated });
        await ioServer.addSocket(gated);

        // **The same gate, deliberately.** A separate gate per channel would
        // bound each and neither: the memory that kills a hub is the total of
        // what it is materialising, and rows and blobs come out of the same
        // heap. Sharing `_serveGate` makes `maxConcurrentServes` mean what it
        // says — how many serves this process runs at once, of any kind.
        const gatedBs = withBackpressure(pending.bsDown, {
          ...this._backpressure,
          gate: this._serveGate,
          onThrottle: (waitedMs, queuedBytes) => {
            this._logger.warn('Server.Bs', 'Consumer throttled', {
              clientId,
              waitedMs,
              queuedBytes,
              serving: this._serveGate.inFlight,
              queuedRequests: this._serveGate.waiting,
            });
            this._backpressure.onThrottle?.(waitedMs, queuedBytes);
          },
        });
        this._gatedBsDown.set(pending.bsDown, gatedBs);
        await this._bsServer.addSocket(gatedBs);
      }

      this._pendingSockets = [];

      this._logger.info('Server', 'Servers refreshed successfully');
    } catch (error) {
      /* v8 ignore start -- @preserve */
      this._logger.error('Server', 'Failed to refresh servers', error);
      throw error;
    }
    /* v8 ignore stop -- @preserve */
  }

  /**
   * Batches multi/server refreshes into a single queued task.
   */
  private _queueRefresh() {
    if (!this._refreshPromise) {
      this._logger.info('Server', 'Queuing refresh');

      this._refreshPromise = Promise.resolve()
        .then(async () => {
          await this._rebuildMultis();
          await this._refreshServers();
        })
        .catch(
          /* v8 ignore next -- @preserve */
          (error) => {
            this._logger.error('Server', 'Queued refresh failed', error);
            throw error;
          },
        )
        .finally(() => {
          this._refreshPromise = undefined;
        });
    }

    return this._refreshPromise;
  }

  // ...........................................................................
  /**
   * Removes a connected client by its internal client ID.
   * Cleans up listeners, peers, and rebuilds multis.
   * @param clientId - The client identifier (from server.clients keys).
   */
  async removeSocket(clientId: string): Promise<void> {
    this._healthStrikes.delete(clientId);
    this._forgetHello(clientId);
    this._subjects.delete(clientId);
    const client = this._clients.get(clientId);
    if (!client) return;

    this._logger.info('Server', 'Removing client socket', { clientId });

    // A client that has gone does not need to be announced to.
    this._cancelBootstrapRetries(clientId);

    // Remove multicast listener for this client
    client.ioUp.removeAllListeners(this._route.flat);

    // Remove disconnect handler. Absent when removeSocket() is called to
    // roll back a client whose _queueRefresh() rejected during addSocket
    // (F1) — that path never got as far as registering the real
    // disconnect handler in the first place.
    const cleanup = this._disconnectCleanups.get(clientId);
    if (cleanup) {
      cleanup();
      this._disconnectCleanups.delete(clientId);
    }

    // F4: Unregister this client's CRUD listeners from IoServer/BsServer.
    // Before io 0.0.73 / bs 0.0.25 these removeSocket() calls only forgot
    // the socket in internal bookkeeping — the CRUD handlers were
    // anonymous arrows with no retained reference, so they kept firing on
    // the down socket forever (a leak, and duplicate execution if the
    // socket is later shared with, or re-added to, another server — see
    // the two-Servers-one-socket coverage in server-peer-lifecycle.spec.ts).
    // Broadcast clients (see addBroadcastSocket) never had their down
    // sockets registered here in the first place — io/bs is null for
    // those — so there is nothing to unregister.
    if (client.io) {
      // Absent when the client is rolled back before it was ever served
      const served = this._ioServers.get(client.ioDown);
      served?.ioServer.removeSocket(served.gated);
      this._ioServers.delete(client.ioDown);
    }
    if (client.bs) {
      // The wrapper, not the raw socket: `removeSocket` has to unregister the
      // very handlers `addSocket` registered, exactly as on the io side.
      this._bsServer.removeSocket(
        this._gatedBsDown.get(client.bsDown) ?? client.bsDown,
      );
      this._gatedBsDown.delete(client.bsDown);
    }

    // Remove peers from multi arrays
    this._ios = this._ios.filter((entry) => entry.io !== client.io);
    this._bss = this._bss.filter((entry) => entry.bs !== client.bs);

    // Remove from clients map
    this._clients.delete(clientId);

    // Rebuild multis with remaining peers
    await this._rebuildMultis();

    // Refresh servers so IoServer/BsServer use updated multis
    // (pending sockets are empty here — we only refresh the internal references)
    await this._refreshServers();

    // Re-establish multicast for remaining clients
    this._removeAllListeners();
    this._multicastRefs();

    this._logger.info('Server', 'Client socket removed', {
      clientId,
      remainingClients: this._clients.size,
    });
  }

  // ...........................................................................
  /**
   * Gracefully shuts down the server: stops timers, removes listeners,
   * clears all client state, and closes storage layers.
   */
  async tearDown(): Promise<void> {
    this._logger.info('Server', 'Tearing down server');

    // Stop ref eviction timer
    if (this._refEvictionTimer) {
      clearInterval(this._refEvictionTimer);
      this._refEvictionTimer = undefined;
    }

    // Drop any pending per-connection bootstrap repeats
    for (const clientId of [...this._bootstrapRetries.keys()]) {
      this._cancelBootstrapRetries(clientId);
    }

    // Stop bootstrap heartbeat timer
    if (this._bootstrapHeartbeatTimer) {
      clearInterval(this._bootstrapHeartbeatTimer);
      this._bootstrapHeartbeatTimer = undefined;
    }
    if (this._stateBeaconTimer) {
      clearInterval(this._stateBeaconTimer);
      this._stateBeaconTimer = undefined;
    }

    // Stop health check timer
    if (this._healthCheckTimer) {
      clearInterval(this._healthCheckTimer);
      this._healthCheckTimer = undefined;
    }

    // Remove all multicast listeners
    this._removeAllListeners();

    // Remove disconnect handlers
    for (const cleanup of this._disconnectCleanups.values()) {
      cleanup();
    }
    this._disconnectCleanups.clear();

    // Clear all client-related data
    this._clients.clear();
    this._subjects.clear();
    this._pendingSockets = [];
    this._ioServers.clear();

    // Close IoMulti
    /* v8 ignore else -- @preserve */
    if (this._ioMulti && this._ioMulti.isOpen) {
      this._ioMulti.close();
    }

    // Clear multi arrays
    this._ios = [];
    this._bss = [];

    // Clear ref tracking
    this._multicastedRefsCurrent.clear();
    this._multicastedRefsPrevious.clear();

    // Clear ref log
    this._refLog = [];

    // Clear bootstrap state
    this._latestRef = undefined;
    this._heads.clear();

    this._tornDown = true;

    this._logger.info('Server', 'Server torn down successfully');
  }

  /**
   * Whether the server has been torn down.
   */
  get isTornDown(): boolean {
    return this._tornDown;
  }

  // ...........................................................................
  /**
   * Registers a listener that auto-removes the client on socket disconnect.
   * @param clientId - Client identifier.
   * @param socket - The upstream socket to listen on.
   */
  private _registerDisconnectHandler(
    clientId: string,
    socket: SocketWithClientId,
  ) {
    const handler = async () => {
      this._logger.info('Server', 'Client disconnected', { clientId });
      // F3: nothing awaits this handler's own returned promise — it runs
      // as an event callback. Without this try/catch, a rejection from
      // removeSocket() (e.g. a rebuild failure while tearing the client
      // down) would surface as an unhandled promise rejection instead of
      // a logged, recoverable error.
      try {
        await this.removeSocket(clientId);
      } catch (error) {
        this._logger.error(
          'Server',
          'removeSocket failed while handling disconnect',
          error,
          { clientId },
        );
      }
    };
    socket.on('disconnect', handler);
    this._disconnectCleanups.set(clientId, () => {
      socket.off('disconnect', handler);
    });
  }

  // ...........................................................................
  /**
   * Races a promise against a timeout. Resolves/rejects with the original
   * promise outcome if it settles first, or rejects with a timeout error.
   * @param promise - The promise to race.
   * @param label - Human-readable label for timeout error messages.
   */
  private _withTimeout<T>(promise: Promise<T>, label: string): Promise<T> {
    const ms = this._peerInitTimeoutMs;
    if (ms <= 0) return promise;

    let timer: ReturnType<typeof setTimeout>;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        /* v8 ignore next -- @preserve */
        () => reject(new Error(`Timeout after ${ms}ms: ${label}`)),
        ms,
      );
    });

    return Promise.race([promise, timeout]).finally(
      /* v8 ignore next -- @preserve */
      () => clearTimeout(timer),
    );
  }

  /** Example instance for test purposes */
  static async example(): Promise<Server> {
    const route = Route.fromFlat('example.route');

    const io = new IoMem();
    await io.init();
    await io.isReady();

    const bs = new BsMem();

    const socket = new SocketMock();
    socket.connect();

    return new Server(route, io, bs).addSocket(socket);
  }
}
