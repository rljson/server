// @license
// Copyright (c) 2025 Rljson
//
// Use of this source code is governed by terms that can be
// found in the LICENSE file in the root of this package.

import { Bs, BsMulti, BsMultiBs, BsPeer, BsPeerBridge } from '@rljson/bs';
import { Connector, Db, MissingRows, stateBeaconEvent } from '@rljson/db';
import { Io, IoMulti, IoMultiIo, IoPeer, IoPeerBridge } from '@rljson/io';
import {
  ClientId,
  ConnectorPayload,
  HeldPayload,
  Route,
  SyncConfig,
  syncEvents,
} from '@rljson/rljson';

import {
  BackpressureOptions,
  ServeGate,
  withBackpressure,
} from './backpressure.ts';
import { BaseNode } from './base-node.ts';
import { HeldReporter } from './held-reporter.ts';
import { noopLogger, ServerLogger } from './logger.ts';
import { PeerFirstBs } from './peer-first-bs.ts';
import { PeerFirstIo } from './peer-first-io.ts';
import { peerReadEvents, PeerReads, PeerReadsOptions } from './peer-reads.ts';
import { AnnounceOptions, GateAnswer, gateEvent } from './upload.ts';
import {
  connectorDuplexSocket,
  normalizeSocketBundle,
  SocketLike,
  SocketNamespaceBundle,
} from './socket-bundle.ts';

/**
 * Options for the Client constructor.
 */
export interface ClientOptions {
  /** Logger instance for monitoring (defaults to NoopLogger). */
  logger?: ServerLogger;

  /**
   * Sync protocol configuration. When provided, the Connector created
   * by the client will use enriched payloads (sequence numbers, causal
   * ordering, ACK support, client identity).
   */
  syncConfig?: SyncConfig;

  /**
   * Stable client identity. When provided, this identity is passed
   * to the Connector. When omitted but `syncConfig.includeClientIdentity`
   * is true, a new identity is auto-generated.
   */
  clientIdentity?: ClientId;

  /**
   * Timeout in milliseconds for peer initialization during init().
   * If an Io or Bs peer does not respond within this window, init()
   * rejects. Defaults to 30 000 (30 s). Set to 0 to disable the timeout.
   */
  peerInitTimeoutMs?: number;

  /**
   * Whether this client OWNS the local stores it was handed, and may close
   * them on `tearDown()`. Default `true` — the behaviour every existing caller
   * already gets.
   *
   * Set `false` when the stores belong to something else and merely pass
   * through. A hub's cloud bridge is exactly that: it hands the relay the
   * server's own Io so the bridge mirrors what the hub holds, and that Io goes
   * on serving the LAN after the bridge stops. Closing it is not a tidier
   * teardown — it takes the node's store away from the node, and the next
   * thing to touch it fails with `Local Io must be initialized and open`.
   *
   * Observed exactly that way: an election burst restarted the bridge, the
   * stop closed the hub's Io, and both routes then refused to start. Nothing
   * reported a closed store, because from the Io's side being closed is not an
   * error — it is a state somebody asked for.
   */
  ownsStores?: boolean;

  /**
   * Flow control for the reads this client SERVES — the hub pulling from this
   * machine's local stores through the upstream bridges. Omit for the
   * defaults, the same as the hub's.
   */
  backpressure?: BackpressureOptions;

  /**
   * How many of the hub's requests this client serves at the same time, rows
   * and blobs together. When omitted: `SL_CLIENT_MAX_SERVES` from the
   * environment if it is a positive number, else 4, the hub's own limit.
   */
  maxConcurrentServes?: number;

  /**
   * The node this client belongs to. The client tells its hub on connect and
   * after every reconnect (`peerReadEvents.hello`), so the hub knows which
   * node a connection is: it names the node as `src` on the refs it relays,
   * and can tell remote nodes from its own. Defaults to `peerReads.nodeId`.
   */
  nodeId?: string;

  /**
   * Read announced data from the node that sent it before asking the hub.
   * Off when omitted.
   *
   * The client then tells the hub its node id, so the hub names it as `src`
   * on the refs it relays; it remembers the `src` of the refs it receives;
   * and its reads through the hub ask those nodes first. Whatever they
   * cannot answer in time goes to the hub as before. Recording the sources
   * needs a route.
   */
  peerReads?: PeerReadsOptions;

  /**
   * When a received ref the local store does not hold completely yet is
   * checked again, in ms after the last check. Default 1, 2, 5, 10, 30 and
   * 60 seconds.
   *
   * A client with a node id tells its hub which refs its node holds: after
   * each ref it receives — relayed, bootstrap or state beacon — it checks its
   * local store for every row under it (`MissingRows`), and sends
   * `syncEvents(route).held` once nothing is missing. The hub then names the
   * node among the holders of the route.
   */
  heldRecheckMs?: readonly number[];
}

/**
 * The serving limit a client starts with when the caller passes none.
 *
 * An application embeds `Client` in several places and none of them exposes
 * this option, so after a release every workstation would sit at 4 with no way
 * to change it short of a new build. `SL_CLIENT_MAX_SERVES` is that way —
 * set per machine, like the other `SL_*` switches. Anything that is not a
 * positive number falls back to 4 rather than to "unlimited" or "none".
 * @param env - The environment to read.
 * @returns The limit.
 */
export const clientMaxServes = (
  env: Record<string, string | undefined> = process.env,
): number => {
  const n = Number(env['SL_CLIENT_MAX_SERVES']);
  return Number.isInteger(n) && n > 0 ? n : 4;
};

export class Client extends BaseNode {
  private _ioMultiIos: IoMultiIo[] = [];
  private _ioMulti?: IoMulti;
  /**
   * The downstream peers alone — this client's view of the SERVER, with none
   * of its own local layer in front.
   *
   * Kept because {@link peerStores} is the only safe thing to hand to another
   * store's cascade. `io`/`bs` return the multis, and a multi built over a
   * borrowed local store cannot be added as a member of that same store's
   * cascade: the read recurses through itself. A hub bridged to a cloud did
   * exactly that and every route died with "Maximum call stack size
   * exceeded".
   */
  private _ioPeer?: Io;

  private _bsPeer?: Bs;
  private _bsMultiBss: BsMultiBs[] = [];
  private _bsMulti?: BsMulti;

  private _db?: Db;
  private _connector?: Connector;

  private _logger: ServerLogger;
  private _syncConfig?: SyncConfig;
  private _clientIdentity?: ClientId;
  /** Whether `tearDown` may close the local stores. See `ClientOptions`. */
  private _ownsStores = true;
  private _peerInitTimeoutMs: number;
  private _backpressure: BackpressureOptions;
  /**
   * Bounds what serving the hub costs THIS machine (ONE-441).
   *
   * The hub has had this since it peaked at ~10 GB serving ten backfills at
   * once; the client had nothing. Every request the hub sent up the bridge ran
   * at once, each materialising its rows in a workplace's heap, so a hub that
   * pulls harder — relieved by its own gate — would simply move the peak onto
   * the workstation. One gate for rows and blobs, for the hub's reason: they
   * come out of the same heap.
   */
  private _serveGate: ServeGate;

  /** Reads from the senders of refs; undefined while peer reads are off. */
  private _peerReads?: PeerReads;

  /** The route whose relayed refs name the sources of peer reads. */
  private _peerReadsRoute?: Route;

  /** The node this client belongs to, told to the hub. */
  private _nodeId?: string;

  /** See {@link ClientOptions.heldRecheckMs}. */
  private _heldRecheckMs?: readonly number[];

  // Connection state
  private _isConnected: boolean = true;
  private _disconnectCallbacks: Array<(reason: string) => void> = [];
  private _reconnectCallbacks: Array<() => void> = [];
  private _connectionCleanup?: () => void;

  // ...........................................................................
  /**
   * Creates a Client instance
   * @param _socketToServer - Socket or namespace bundle to connect to server
   * @param _localIo - Local Io for local storage
   * @param _localBs - Local Bs for local blob storage. Omit on a route that
   *   carries no blobs — the components/edits mongo sync never touches one.
   * @param _route - Optional route for automatic Db and Connector creation
   * @param options - Optional configuration including logger for monitoring
   */
  constructor(
    private _socketToServer: SocketLike,
    protected _localIo: Io,
    protected _localBs?: Bs,
    private _route?: Route,
    options?: ClientOptions,
  ) {
    //Call BaseNode constructor
    super(_localIo);

    this._logger = options?.logger ?? noopLogger;
    this._syncConfig = options?.syncConfig;
    this._clientIdentity = options?.clientIdentity;
    this._ownsStores = options?.ownsStores ?? true;
    this._peerInitTimeoutMs = options?.peerInitTimeoutMs ?? 30_000;
    this._backpressure = options?.backpressure ?? {};
    this._serveGate = new ServeGate(
      options?.maxConcurrentServes ?? clientMaxServes(),
    );
    this._nodeId = options?.nodeId ?? options?.peerReads?.nodeId;
    this._heldRecheckMs = options?.heldRecheckMs;
    if (options?.peerReads) {
      this._peerReadsRoute = options.peerReads.route;
      this._peerReads = new PeerReads({
        logger: this._logger,
        ...options.peerReads,
      });
    }

    this._logger.info('Client', 'Constructing client', {
      hasRoute: !!this._route,
      route: this._route?.flat,
    });
  }

  /**
   * Initializes Io and Bs multis and their peer bridges.
   * @returns The initialized Io implementation.
   */
  async init() {
    this._logger.info('Client', 'Initializing client');

    try {
      await this._setupIo();
      await this._setupBs();

      if (this._route) {
        this._setupDbAndConnector();
      }

      this._registerConnectionHandlers();

      await this.ready();

      this._logger.info('Client', 'Client initialized successfully', {
        hasRoute: !!this._route,
        hasDb: !!this._db,
        hasConnector: !!this._connector,
      });

      return this._ioMulti;
    } catch (error) {
      /* v8 ignore start -- @preserve */
      this._logger.error('Client', 'Failed to initialize client', error);
      throw error;
    }
    /* v8 ignore stop -- @preserve */
  }

  /**
   * Resolves once the Io implementation is ready.
   */
  async ready() {
    /* v8 ignore next -- @preserve */ if (this._ioMulti) {
      await this._ioMulti.isReady();
    }
  }

  /**
   * Closes client resources and clears internal state.
   */
  async tearDown() {
    this._logger.info('Client', 'Tearing down client');

    // Clean up connection handlers
    if (this._connectionCleanup) {
      this._connectionCleanup();
      this._connectionCleanup = undefined;
    }
    this._disconnectCallbacks = [];
    this._reconnectCallbacks = [];

    await this._peerReads?.close();

    // Close Io — but only when these stores are ours to close.
    //
    // A borrowed local Io belongs to whatever handed it over and keeps working
    // after this client is gone. Closing it does not tidy up; it takes the
    // store away from its owner, and the next thing to touch it fails with
    // `Local Io must be initialized and open`.
    /* v8 ignore else -- @preserve */
    if (this._ownsStores && this._ioMulti && this._ioMulti.isOpen) {
      this._ioMulti.close();
    }

    // Tear down connector (removes socket listeners and Db observers)
    this._connector?.tearDown();

    // Clear Bs layers (BsMulti has no close() yet — clear references so GC
    // can reclaim the inner BsPeer and BsPeerBridge instances).
    this._bsMultiBss = [];

    this._ioMultiIos = [];
    this._ioMulti = undefined;
    this._bsMulti = undefined;
    this._db = undefined;
    this._connector = undefined;

    this._logger.info('Client', 'Client torn down successfully');
  }

  /**
   * Returns the Io implementation.
   */
  get io(): Io | undefined {
    return this._ioMulti;
  }

  /**
   * Returns the Bs implementation.
   */
  get bs(): Bs | undefined {
    return this._bsMulti;
  }

  /**
   * Returns the Db instance (available when route was provided).
   */
  get db(): Db | undefined {
    return this._db;
  }

  /**
   * Returns the Connector instance (available when route was provided).
   */
  get connector(): Connector | undefined {
    return this._connector;
  }

  /**
   * This client's view of the SERVER, without its own local layer.
   *
   * {@link io} and {@link bs} return multis: local first, then these. That is
   * right for reading, and wrong for handing to somebody else's cascade — a
   * client whose local layer is a BORROWED store cannot have its multi added
   * as a member of that same store's cascade, because the read then recurses
   * through itself. A hub bridged to a cloud EventHub did exactly that and
   * every route died with "Maximum call stack size exceeded".
   *
   * These are the peers alone, so attaching them is acyclic: the other
   * store's cascade reaches this socket and stops.
   *
   * Empty before the peers exist — a client with no sockets, or one built
   * without a blob store.
   * @returns The downstream peers.
   */
  get peerStores(): { io?: Io; bs?: Bs } {
    return {
      ...(this._ioPeer === undefined ? {} : { io: this._ioPeer }),
      ...(this._bsPeer === undefined ? {} : { bs: this._bsPeer }),
    };
  }

  /**
   * Reads from the senders of refs — their sources, connections and stats.
   * Undefined while peer reads are off.
   */
  get peerReads(): PeerReads | undefined {
    return this._peerReads;
  }

  /**
   * Returns the route (if provided).
   */
  get route(): Route | undefined {
    return this._route;
  }

  /**
   * Returns the logger instance.
   */
  get logger(): ServerLogger {
    return this._logger;
  }

  /**
   * Whether the client is currently connected to the server.
   * Tracks socket-level connection state via `disconnect` and `connect` events.
   */
  get isConnected(): boolean {
    return this._isConnected;
  }

  /**
   * Registers a callback that fires when the socket disconnects.
   * The callback receives the disconnect reason string.
   * @param callback - Invoked with the disconnect reason
   */
  onDisconnect(callback: (reason: string) => void): void {
    this._disconnectCallbacks.push(callback);
  }

  /**
   * Registers a callback that fires when the socket reconnects
   * after a previous disconnect.
   * @param callback - Invoked on reconnection
   */
  onReconnect(callback: () => void): void {
    this._reconnectCallbacks.push(callback);
  }

  /**
   * Announces a ref to a server that has uploads switched on, and waits for
   * its answer: `held` once the server holds everything under the ref and
   * relayed it, otherwise the rows it still lacks. Announcing the same ref
   * again, after sending what was missing, is allowed.
   *
   * Write the rows first, through {@link peerStores}`.io`.
   * @param ref - The ref.
   * @param options - How long to wait.
   * @returns The server's answer.
   */
  async announce(
    ref: string,
    options: AnnounceOptions = {},
  ): Promise<GateAnswer> {
    const connector = this._connector;
    if (!connector) {
      throw new Error('Client.announce: The client was created without a route.');
    }

    const timeoutMs = options.timeoutMs ?? 30_000;
    const down = normalizeSocketBundle(this._socketToServer).ioDown;
    const event = gateEvent(this._route!.flat);

    return new Promise<GateAnswer>((resolve, reject) => {
      const onAnswer = (answer: GateAnswer) => {
        if (answer?.r !== ref) return;
        clearTimeout(timer);
        down.off(event, onAnswer);
        resolve(answer);
      };
      const timer = setTimeout(() => {
        down.off(event, onAnswer);
        reject(
          new Error(
            `Client.announce: The server did not answer "${ref}" within ` +
              `${timeoutMs} ms. Are uploads switched on there?`,
          ),
        );
      }, timeoutMs);

      down.on(event, onAnswer);
      connector.invalidateSent(ref);
      connector.send(ref);
    });
  }

  /**
   * Creates Db and Connector from the route and IoMulti.
   * Called during init() when a route was provided.
   */
  private _setupDbAndConnector() {
    this._logger.info('Client', 'Setting up Db and Connector', {
      route: this._route!.flat,
    });

    this._db = new Db(this._ioMulti!);
    const socket = normalizeSocketBundle(this._socketToServer);
    this._connector = new Connector(
      this._db,
      this._route!,
      connectorDuplexSocket(socket.ioUp, socket.ioDown),
      this._syncConfig,
      this._clientIdentity,
    );

    this._logger.info('Client', 'Db and Connector created');
  }

  /**
   * Registers socket-level disconnect/connect listeners.
   * Logs state transitions and invokes registered callbacks.
   * The `connect` callback only fires on RE-connections (not the initial connect).
   */
  private _registerConnectionHandlers() {
    const sockets = normalizeSocketBundle(this._socketToServer);
    const socket = sockets.ioUp;

    const disconnectHandler = (...args: unknown[]) => {
      const reason = typeof args[0] === 'string' ? args[0] : 'unknown';
      this._isConnected = false;
      this._logger.warn('Client', 'Disconnected from server', { reason });
      for (const cb of this._disconnectCallbacks) {
        /* v8 ignore start -- @preserve */
        try {
          cb(reason);
        } catch {
          // Ignore callback errors — one faulty callback must not break others
        }
        /* v8 ignore stop -- @preserve */
      }
    };

    const reconnectHandler = () => {
      /* v8 ignore else -- @preserve */
      if (!this._isConnected) {
        this._isConnected = true;
        this._logger.info('Client', 'Reconnected to server');
        for (const cb of this._reconnectCallbacks) {
          /* v8 ignore start -- @preserve */
          try {
            cb();
          } catch {
            // Ignore callback errors
          }
          /* v8 ignore stop -- @preserve */
        }
      }
    };

    socket.on('disconnect', disconnectHandler);
    socket.on('connect', reconnectHandler);

    // Health check auto-responder: echo server pings back immediately
    const healthHandler = (payload: { nonce: string }) => {
      sockets.ioUp.emit('__health:pong', { nonce: payload.nonce });
    };
    sockets.ioDown.on('__health:ping', healthHandler);

    const stopPeerReads = this._registerPeerReadHandlers(sockets);

    this._connectionCleanup = () => {
      socket.off('disconnect', disconnectHandler);
      socket.off('connect', reconnectHandler);
      sockets.ioDown.off('__health:ping', healthHandler);
      stopPeerReads();
    };
  }

  /**
   * Tells the hub this client's node — now and after every reconnect — and
   * which refs it holds; with peer reads on, records the source of every ref
   * the hub relays and the holders the hub names.
   * @param sockets - The connection to the hub.
   * @returns Removes the handlers again.
   */
  private _registerPeerReadHandlers(
    sockets: SocketNamespaceBundle,
  ): () => void {
    const nodeId = this._nodeId;
    const peerReads = this._peerReads;
    const event = (this._peerReadsRoute ?? this._route)?.flat;

    // Which refs this node holds: only a hub that knows the node can use it.
    const missingRows = new MissingRows(this._localIo);
    const held =
      nodeId !== undefined && event !== undefined
        ? new HeldReporter(
            (ref) => missingRows.holds(ref),
            (ref) => {
              const payload: HeldPayload = { r: ref };
              sockets.ioUp.emit(syncEvents(event).held, payload);
            },
            this._heldRecheckMs,
            this._logger,
          )
        : undefined;

    const hello = () => {
      sockets.ioUp.emit(peerReadEvents.hello, { nodeId });
      held?.again();
    };
    if (nodeId !== undefined) {
      sockets.ioUp.on('connect', hello);
      sockets.ioDown.on(peerReadEvents.who, hello);
      hello();
    }

    // Every announcement of the route's state: the ref to check, the holders
    // the hub names.
    const onState = (payload: ConnectorPayload) => {
      const ref: unknown = payload?.r;
      if (typeof ref !== 'string' || ref.length === 0) return;
      const holders: unknown = payload.holders;
      if (holders !== null && typeof holders === 'object') {
        peerReads?.setHolders(payload.holders!, ref);
      }
      held?.check(ref);
    };
    const onRef = (payload: ConnectorPayload) => {
      const src: unknown = payload?.src;
      if (typeof src === 'string' && src.length > 0) peerReads?.noteSource(src);
      onState(payload);
    };

    const listened =
      event === undefined || (peerReads === undefined && held === undefined)
        ? []
        : [
            [event, onRef] as const,
            [syncEvents(event).bootstrap, onState] as const,
            [stateBeaconEvent(event), onState] as const,
          ];
    for (const [name, listener] of listened) sockets.ioDown.on(name, listener);

    return () => {
      sockets.ioUp.off('connect', hello);
      sockets.ioDown.off(peerReadEvents.who, hello);
      for (const [name, listener] of listened) {
        sockets.ioDown.off(name, listener);
      }
      held?.stop();
    };
  }

  /**
   * Builds the Io multi with local and peer layers.
   */
  private async _setupIo() {
    this._logger.info('Client.Io', 'Setting up Io multi');

    try {
      const sockets = normalizeSocketBundle(this._socketToServer);

      // Add LocalIo to MultiIo
      this._ioMultiIos.push({
        io: this._localIo,
        dump: true,
        read: true,
        write: true,
        priority: 1,
      });

      // Upstream: let the server pull from client local Io
      const ioPeerBridge = new IoPeerBridge(
        this._localIo,
        this._gatedUpstream(sockets.ioUp, 'Client.Io'),
      );
      ioPeerBridge.start();
      this._logger.info('Client.Io', 'Io peer bridge started (upstream)');

      // Downstream: pull from server
      const ioPeer = await this._createIoPeer(sockets.ioDown);
      this._ioPeer = ioPeer;

      this._ioMultiIos.push({
        // The peers ask inside the hub's slot, never beside it: see
        // PeerFirstIo.
        io: this._peerReads ? new PeerFirstIo(ioPeer, this._peerReads) : ioPeer,
        dump: false,
        read: true,
        write: false,
        priority: 2,
      });

      this._ioMulti = new IoMulti(this._ioMultiIos);
      await this._ioMulti.init();
      await this._ioMulti.isReady();

      this._logger.info('Client.Io', 'Io multi ready');
    } catch (error) {
      /* v8 ignore start -- @preserve */
      this._logger.error('Client.Io', 'Failed to set up Io', error);
      throw error;
    }
    /* v8 ignore stop -- @preserve */
  }

  /**
   * Puts the hub's requests on an upstream channel under this client's
   * backpressure and serving gate — the hub's own brake, pointed the other
   * way.
   * @param socket - The upstream socket a peer bridge serves on.
   * @param channel - Log label: `Client.Io` or `Client.Bs`.
   * @returns The socket to hand the bridge.
   */
  private _gatedUpstream(
    socket: ReturnType<typeof normalizeSocketBundle>['ioUp'],
    channel: string,
  ): ReturnType<typeof normalizeSocketBundle>['ioUp'] {
    return withBackpressure(socket, {
      ...this._backpressure,
      gate: this._serveGate,
      // A throttled hub is the difference between a workstation with nothing
      // to serve and one whose every handler is waiting in the gate.
      onThrottle: (waitedMs, queuedBytes) => {
        this._logger.warn(channel, 'Hub throttled', {
          waitedMs,
          queuedBytes,
          serving: this._serveGate.inFlight,
          queuedRequests: this._serveGate.waiting,
        });
        this._backpressure.onThrottle?.(waitedMs, queuedBytes);
      },
    });
  }

  /**
   * Builds the Bs multi with local and peer layers.
   */
  private async _setupBs() {
    this._logger.info('Client.Bs', 'Setting up Bs multi');

    try {
      const sockets = normalizeSocketBundle(this._socketToServer);

      // Add LocalBs to MultiBs — when there is one. A route that carries no
      // blobs contributes no local store, and must not offer the server an
      // upstream bridge to a store that does not exist.
      if (this._localBs !== undefined) {
        this._bsMultiBss.push({
          bs: this._localBs,
          read: true,
          write: true,
          priority: 1,
        });

        // Upstream: let the server pull from client local Bs
        const bsPeerBridge = new BsPeerBridge(
          this._localBs,
          this._gatedUpstream(sockets.bsUp, 'Client.Bs'),
        );
        bsPeerBridge.start();
        this._logger.info('Client.Bs', 'Bs peer bridge started (upstream)');
      }

      // Downstream: pull from server
      const bsPeer = await this._createBsPeer(sockets.bsDown);
      this._bsPeer = bsPeer;

      this._bsMultiBss.push({
        bs: this._peerReads ? new PeerFirstBs(bsPeer, this._peerReads) : bsPeer,
        read: true,
        write: false,
        priority: 2,
      });

      this._bsMulti = new BsMulti(this._bsMultiBss);
      await this._bsMulti.init();

      this._logger.info('Client.Bs', 'Bs multi ready');
    } catch (error) {
      /* v8 ignore start -- @preserve */
      this._logger.error('Client.Bs', 'Failed to set up Bs', error);
      throw error;
    }
    /* v8 ignore stop -- @preserve */
  }

  /**
   * Creates and initializes a downstream Io peer.
   * @param socket - Downstream socket to the server Io namespace.
   */
  private async _createIoPeer(socket: SocketNamespaceBundle['ioDown']) {
    this._logger.info('Client.Io', 'Creating Io peer (downstream)');
    try {
      const ioPeer = new IoPeer(socket);
      await this._withTimeout(
        ioPeer.init().then(() => ioPeer.isReady()),
        'IoPeer init',
      );
      this._logger.info('Client.Io', 'Io peer created (downstream)');
      return ioPeer;
    } catch (error) {
      /* v8 ignore start -- @preserve */
      this._logger.error(
        'Client.Io',
        'Failed to create Io peer (downstream)',
        error,
      );
      throw error;
    }
    /* v8 ignore stop -- @preserve */
  }

  /**
   * Creates and initializes a downstream Bs peer.
   * @param socket - Downstream socket to the server Bs namespace.
   */
  private async _createBsPeer(socket: SocketNamespaceBundle['bsDown']) {
    this._logger.info('Client.Bs', 'Creating Bs peer (downstream)');
    try {
      const bsPeer = new BsPeer(socket);
      await this._withTimeout(bsPeer.init(), 'BsPeer init');
      this._logger.info('Client.Bs', 'Bs peer created (downstream)');
      return bsPeer;
    } catch (error) {
      /* v8 ignore start -- @preserve */
      this._logger.error(
        'Client.Bs',
        'Failed to create Bs peer (downstream)',
        error,
      );
      throw error;
    }
    /* v8 ignore stop -- @preserve */
  }

  /**
   * Returns the configured peer init timeout in milliseconds.
   */
  get peerInitTimeoutMs(): number {
    return this._peerInitTimeoutMs;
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
}
