// @license
// Copyright (c) 2025 Rljson
//
// Use of this source code is governed by terms that can be
// found in the LICENSE file in the root of this package.

import { NetworkManager, NodeIdentity } from '@rljson/network';
import type {
  NetworkConfig,
  NetworkManagerOptions,
  NetworkTopology,
  NodeRole,
  RoleChangedEvent,
} from '@rljson/network';
import { Json } from '@rljson/json';
import { Route } from '@rljson/rljson';

import { HubRoutes, HubRoutesOptions, HubRouteStores } from './hub-routes.ts';
import { noopLogger, ServerLogger } from './logger.ts';
import {
  PeerReadBounds,
  RouteMember,
  RouteMemberContext,
  RoutePeerReads,
  RouteSyncGroup,
} from './route-member.ts';
import { normalizeSocketBundle, SocketLike } from './socket-bundle.ts';

// #############################################################################
/**
 * What a connection to a node's port says about itself in its handshake.
 */
export interface PortHandshake {
  /** The routes it names: one for a route client or a peer. */
  treeKeys?: string[];

  /** Whether it is a peer, reading this node's local stores. */
  peerRead?: boolean;

  /**
   * The sync group a hub connection subscribes to. A peer names it to reach
   * the member of that sync group; peer reads are not checked.
   */
  syncGroupId?: string;

  /**
   * Who a hub connection acts for. The node trusts it as the transport hands
   * it over: the transport has to verify it, e.g. as a signed token.
   */
  subject?: Json;
}

// #############################################################################
/**
 * A decision on a connection or a subscription, with the reason of a refusal.
 */
export interface PortVerdict {
  /** Whether the connection may go on. */
  allowed: boolean;

  /** Why it may not; passed on to the connecting side. */
  reason?: string;
}

// #############################################################################
/**
 * The full check of a connection to a node's port, see
 * {@link PortTransport.acceptVerdicts}. It answers a boolean — always, for a
 * connection outside of sync groups on a node without them — or else a
 * {@link PortVerdict}, possibly as a promise.
 */
export type PortCheck = (
  handshake: PortHandshake,
) => boolean | PortVerdict | Promise<PortVerdict>;

// #############################################################################
/**
 * The connecting side's sign that a hub refused a subscription to a sync
 * group in its handshake. An app's `connectHub` throws it when the connect
 * error carries such a refusal (see {@link PortTransport.acceptVerdicts});
 * the node then reports the refusal on `sync-group-refused` and stops
 * starting the member again, see {@link Node.restartMember}. Any other
 * connect error is retried as before.
 */
export class SubscriptionRefusedError extends Error {
  /**
   * Creates the error.
   * @param reason - Why the hub refused, as its connect error says.
   */
  constructor(readonly reason: string) {
    super(`Subscription refused: ${reason}`);
    this.name = 'SubscriptionRefusedError';
  }
}

// #############################################################################
/**
 * A node's port: one server, open in every role, for hub connections and
 * peer connections — and the target of the network's probes.
 */
export interface PortTransport {
  /**
   * Sets the check every connection must pass before it is accepted. A
   * refused connection gets a connect error, so its client retries.
   *
   * The node calls it only on a transport without {@link acceptVerdicts}.
   * The check then decides synchronously, and leaves the subscription check
   * of a sync group to the node: when the connection arrives, the node asks
   * `authorizeSubscription`, and a refusal is sent on
   * `syncGroupEvents.refused` before the connection is disconnected.
   * @param check - True to accept.
   */
  accept(check: (handshake: PortHandshake) => boolean): void;

  /**
   * Optional: sets the full check, for a transport that can wait for a
   * verdict and refuse a subscription in its handshake, with the reason. A
   * node calls it instead of {@link accept} when the transport has it.
   *
   * The transport awaits an answer that is a promise and accepts only `true`
   * or a verdict with `allowed: true`. A verdict that refuses is a refusal of
   * the subscription: the transport passes its `reason` on in its connect
   * error, marked so the connecting side can tell it from an ordinary
   * connect error and throw a {@link SubscriptionRefusedError} — e.g. as the
   * message and `data` of the error a Socket.IO middleware hands to `next`.
   * `false` refuses no subscription: the node is not hub, and the client
   * retries. The node still decides again when the connection arrives.
   * @param check - The check.
   */
  acceptVerdicts?(check: PortCheck): void;

  /**
   * Sets the handler of every accepted connection.
   * @param handler - Gets the connection and its handshake.
   */
  onConnection(
    handler: (socket: SocketLike, handshake: PortHandshake) => void,
  ): void;

  /** Closes the port and every connection on it. */
  close(): Promise<void>;
}

// #############################################################################
/**
 * Opens a node's port.
 * @param port - The port.
 */
export type CreatePortTransport = (port: number) => Promise<PortTransport>;

// #############################################################################
/**
 * What a node says when it opens a connection to another node's port.
 */
export interface ConnectRouteOptions {
  /** The route's tree key. */
  treeKey: string;

  /** Aborts when the connection is no longer wanted. */
  signal: AbortSignal;

  /**
   * The sync group the connection subscribes to — or, for a peer, the sync
   * group of the member it reads from. For the handshake as `syncGroupId`;
   * absent outside of sync groups.
   */
  syncGroupId?: string;

  /**
   * Who a hub connection acts for, for the handshake as `subject`. Only a
   * hub connection of a sync group carries it; the transport has to make it
   * trustworthy, e.g. as a signed token.
   */
  subject?: Json;
}

// #############################################################################
/**
 * Opens a connection to another node's port for one route.
 * @param address - `ip:port`.
 * @param options - The route, its sync group, and a signal that aborts when
 *   the connection is no longer wanted.
 */
export type ConnectRoute = (
  address: string,
  options: ConnectRouteOptions,
) => Promise<SocketLike>;

// #############################################################################
/**
 * The events a node sends on a connection of a sync group.
 */
export const syncGroupEvents = {
  /**
   * The node refuses the connection's subscription, with a
   * {@link SyncGroupRefusal}, and disconnects it right after.
   */
  refused: 'syncGroup:refused',
} as const;

// #############################################################################
/**
 * Why a node refused or cut a subscription to a sync group.
 */
export interface SyncGroupRefusal {
  /** Why. */
  reason: string;

  /** The sync group, if the connection named one. */
  syncGroupId?: string;

  /** The route, if the connection named exactly one. */
  treeKey?: string;
}

// #############################################################################
/**
 * A subscription {@link Node.recheckSubscriptions} cut.
 */
export interface SyncGroupCut {
  /** The sync group. */
  syncGroupId: string;

  /** The route. */
  treeKey: string;

  /** Who the connection acted for. */
  subject: Json;

  /** Why it was cut. */
  reason: string;
}

// #############################################################################
/**
 * Sync group mode of a node's hub service: every hub connection names a sync
 * group and a subject, and reaches only that sync group's servers.
 */
export interface SyncGroupsConfig {
  /**
   * Decides whether a subject may subscribe to a route of a sync group. Asked
   * when a connection is checked — at its handshake and again when it arrives
   * — and on every {@link Node.recheckSubscriptions}: keep it cheap and free
   * of side effects. A refusal without a reason is sent as
   * `subscription refused`; a check that throws refuses with
   * `subscription check failed`.
   * Refusing a route the app does not serve keeps a subject from making the
   * hub create servers for invented routes.
   * @param subject - Who the connection acts for, as its handshake says.
   * @param syncGroupId - The sync group it subscribes to.
   * @param treeKey - The route it names.
   */
  authorizeSubscription: (
    subject: Json,
    syncGroupId: string,
    treeKey: string,
  ) => boolean | PortVerdict | Promise<boolean | PortVerdict>;

  /**
   * Creates the stores of one route's server of one sync group, ready to use.
   * Called once per route of every sync group, on its first connection. Every
   * server of a sync group gets its stores from here, never from the hub's
   * `createStores`: a sync group never shares stores with another one, nor
   * with the routes outside of sync groups.
   * @param treeKey - The route's tree key.
   * @param syncGroupId - The sync group.
   */
  createStores: (
    treeKey: string,
    syncGroupId: string,
  ) => Promise<HubRouteStores>;
}

// #############################################################################
/**
 * What a {@link Node} needs from its app: the transport.
 */
export interface NodeDeps {
  /** Opens this node's port. */
  createPortTransport: CreatePortTransport;

  /**
   * Opens a route client's connection to the hub. The handshake names the
   * route: `{ treeKeys: [treeKey] }`. Only members that connect through the
   * node need it — a `ClientRoute` does; a member that dials its hub on its
   * own does not. Without it, a member asking for one is refused.
   */
  connectHub?: ConnectRoute;

  /**
   * Opens a connection to a peer for peer reads. The handshake names the
   * route and says it is a peer: `{ treeKeys: [treeKey], peerRead: true }`.
   * Without it, this node serves peers but reads only from its hub.
   */
  connectPeer?: ConnectRoute;

  /** Options of the network manager (probes, discovery layers). */
  networkManagerOptions?: NetworkManagerOptions;
}

// #############################################################################
/**
 * Configuration of a {@link Node}.
 */
export interface NodeConfig {
  /** Network domain: which nodes find each other. */
  domain: string;

  /** This node's port, in every role. */
  port: number;

  /**
   * Network configuration. The probe listener stays off: the port is this
   * node's own server in every role, and it answers the probes.
   */
  network?: Partial<NetworkConfig>;

  /** Where the node id is kept. */
  identityDir?: string;

  /** Logger of the node, its hub and its members. */
  logger?: ServerLogger;

  /**
   * Sync group mode of the hub service. With it, a hub connection without a
   * sync group or a subject is refused, and every other one only once
   * `authorizeSubscription` allows it. Without it, a hub connection that
   * names a sync group is refused.
   *
   * Sync groups separate the hub's servers; they are no access control yet.
   * Peer reads are not checked in either mode — whoever reaches the port
   * reads any member's local stores — and the node does not verify the
   * subject: the transport has to.
   */
  syncGroups?: SyncGroupsConfig;

  /**
   * The hub service every node runs: the routes it starts with, their
   * stores, their server options. It takes route clients only while this node
   * is hub. The servers of sync groups get their stores from
   * {@link SyncGroupsConfig.createStores}.
   */
  hub: Omit<HubRoutesOptions, 'logger' | 'createSyncGroupStores'>;

  /** The routes this node takes part in, one member each. */
  members?: RouteMember[];

  /**
   * Peer reads: members read announced data from the node that sent it
   * before asking the hub. Off when omitted, or without `connectPeer`.
   */
  peerReads?: PeerReadBounds;

  /**
   * After becoming hub, how long to wait for another node to connect before
   * stepping down when other nodes exist. Default 20 000 ms; 0 is off.
   */
  hubSelfCheckMs?: number;

  /**
   * How often to check that the members talk to the elected hub, in case an
   * event was missed. Default 30 000 ms; 0 is off.
   */
  driftCheckMs?: number;

  /** How long topology changes settle before members move. Default 1500 ms. */
  reconnectDelayMs?: number;

  /** Wait before starting a member again whose start failed. Default 3000 ms. */
  retryMs?: number;

  /**
   * How long a node that knows no peer and has no hub waits before it acts
   * as its own hub. The network elects nobody without peers to probe, so a
   * machine on its own would otherwise never sync with itself. It yields as
   * soon as a peer appears or the network names a hub. Default 12 000 ms;
   * 0 is off.
   */
  aloneHubMs?: number;
}

// #############################################################################
/** The hub the members moved to. */
export interface NodeHubChangedEvent {
  /** The hub before, as `ip:port`. */
  previous?: string;

  /** The hub now, as `ip:port`. */
  current: string;
}

// #############################################################################
/** Events of a {@link Node}. */
export interface NodeEvents {
  /** The node's role changed — the moment to raise a hub's stamps. */
  'role-changed': (event: RoleChangedEvent) => void;

  /** The members are moving to another hub. */
  'hub-changed': (event: NodeHubChangedEvent) => void;

  /** Every member started on the current hub. */
  ready: () => void;

  /** The node stopped. */
  stopped: () => void;

  /**
   * The hub refused or cut a sync group subscription of a member: on its live
   * connection, or in the handshake, when the member's start failed with a
   * {@link SubscriptionRefusedError}. A member refused in the handshake is
   * not started again on its own before the hub changes, see
   * {@link Node.restartMember}.
   */
  'sync-group-refused': (refusal: SyncGroupRefusal) => void;
}

/** Names of the events of a {@link Node}. */
export type NodeEventName = keyof NodeEvents;

type NodeListener = NodeEvents[NodeEventName];

// #############################################################################
/**
 * A node of an rljson network: the same on every machine, whatever its role.
 *
 * - **One port, always open.** It takes hub connections while this node is
 *   hub, peer connections in every role, and answers the network's probes.
 * - **A hub service** for every route: one server per route, created on
 *   demand ({@link HubRoutes}). It never moves; only who connects to it does.
 * - **Route members**: per route this node takes part in, a client of the
 *   elected hub — over loopback while this node is hub — with local stores it
 *   serves to peers. When the hub moves, the members move with it.
 *
 * The network manager elects the hub. The node follows: on every role, hub or
 * topology change, after a short settling time, and on a periodic drift
 * check in case an event was missed.
 */
export class Node {
  private readonly _logger: ServerLogger;
  private readonly _networkManager: NetworkManager;
  private readonly _members = new Map<string, RouteMember>();
  private _hub?: HubRoutes;
  private _transport?: PortTransport;
  private _nodeId?: string;
  private _running = false;
  private _hubAddress?: string;
  /** The hub the members are being moved to, while a move runs. */
  private _movingTo?: string;
  private _reconciling: Promise<void> = Promise.resolve();
  private _reconcileTimer?: ReturnType<typeof setTimeout>;
  private _driftTimer?: ReturnType<typeof setInterval>;
  private _selfCheckTimer?: ReturnType<typeof setTimeout>;
  private _aloneTimer?: ReturnType<typeof setTimeout>;
  /** Since when this node knows no peer and no hub; undefined otherwise. */
  private _aloneSince?: number;
  /** Whether it has been alone for `aloneHubMs` and acts as its own hub. */
  private _actingAlone = false;
  private readonly _retryTimers = new Map<
    string,
    ReturnType<typeof setTimeout>
  >();
  /** Members whose start on the current hub failed so far. */
  private readonly _failing = new Set<string>();
  /** The hub each member was last started on, until it is stopped. */
  private readonly _startedOn = new Map<string, string>();
  private readonly _listeners = new Map<string, Set<NodeListener>>();
  /** The live hub connections of sync groups, see {@link recheckSubscriptions}. */
  private readonly _subscriptions = new Set<Subscription>();

  // ...........................................................................
  /**
   * Creates a node. Nothing runs before {@link start}.
   * @param _config - Domain, port, hub, members, peer reads.
   * @param _deps - The transport.
   */
  constructor(
    private readonly _config: NodeConfig,
    private readonly _deps: NodeDeps,
  ) {
    this._logger = _config.logger ?? noopLogger;
    for (const member of _config.members ?? []) this._keepMember(member);
    const network = _config.network ?? {};
    const networkConfig: NetworkConfig = {
      // Anything else the app puts there travels on to the network manager.
      ...network,
      domain: _config.domain,
      port: _config.port,
      identityDir: _config.identityDir,
      broadcast: network.broadcast ?? { enabled: true, port: 41234 },
      cloud: network.cloud ?? { enabled: false, endpoint: '' },
      static: network.static ?? {},
      probing: { enabled: true, ...network.probing, listen: false },
    };
    this._networkManager = new NetworkManager(
      networkConfig,
      _deps.networkManagerOptions,
    );
  }

  // ...........................................................................
  // Lifecycle
  // ...........................................................................

  /**
   * Starts the node: identity, hub service, port, network — then the members
   * follow the elected hub.
   */
  async start(): Promise<void> {
    if (this._running) return;

    const identity = await NodeIdentity.create({
      domain: this._config.domain,
      port: this._config.port,
      identityDir: this._config.identityDir,
    });
    this._nodeId = identity.nodeId;

    await this._openPort();

    this._running = true;
    this._aloneSince = undefined;
    this._actingAlone = false;
    this._networkManager.on('role-changed', this._onRoleChanged);
    this._networkManager.on('hub-changed', this._onTopologyEvent);
    this._networkManager.on('topology-changed', this._onTopologyEvent);
    await this._networkManager.start();

    const driftCheckMs = this._config.driftCheckMs ?? 30_000;
    if (driftCheckMs > 0) {
      this._driftTimer = setInterval(() => {
        if (this._targetHubAddress() !== this._hubAddress) {
          this._logger.warn('Node', 'Members drifted from the hub', {
            connectedTo: this._hubAddress,
            elected: this._targetHubAddress(),
          });
          void this._queueReconcile();
        }
      }, driftCheckMs);
      this._driftTimer.unref?.();
    }

    // A hub already known now is followed before start() returns. A move
    // that fails is logged and tried again after `retryMs`; it does not fail
    // the start.
    await this._queueReconcile().catch(() =>
      this._scheduleReconcile(this._config.retryMs ?? 3000),
    );
    this._trackAlone();
  }

  // ...........................................................................
  /**
   * Stops the node: members, port, hub service, network.
   */
  async stop(): Promise<void> {
    if (!this._running) return;
    this._running = false;
    clearTimeout(this._reconcileTimer);
    clearInterval(this._driftTimer);
    clearTimeout(this._aloneTimer);
    this._clearSelfCheck();
    this._clearRetries();
    this._networkManager.off('role-changed', this._onRoleChanged);
    this._networkManager.off('hub-changed', this._onTopologyEvent);
    this._networkManager.off('topology-changed', this._onTopologyEvent);
    await this._reconciling;

    for (const member of this._members.values()) {
      try {
        await member.close();
      } catch (error) {
        this._logger.error('Node', 'Member close failed', error, {
          treeKey: member.treeKey,
        });
      }
    }
    await this._closePort();
    await this._networkManager.stop();
    this._hubAddress = undefined;
    this._emit('stopped');
  }

  // ...........................................................................
  // State
  // ...........................................................................

  /** This node's id; undefined before the first start. */
  get nodeId(): string | undefined {
    return this._nodeId;
  }

  /**
   * This node's role: as the network decided it — or `'hub'` while it acts
   * as its own hub, alone (see {@link NodeConfig.aloneHubMs}).
   */
  get role(): NodeRole {
    const topology = this._networkManager.getTopology();
    return this._isAloneHub(topology) ? 'hub' : topology.myRole;
  }

  /** The network topology right now. */
  get topology(): NetworkTopology {
    return this._networkManager.getTopology();
  }

  /** The network manager. */
  get networkManager(): NetworkManager {
    return this._networkManager;
  }

  /**
   * The hub service: every route's server. Undefined before the first start;
   * while the port is closed, a torn-down one without servers.
   */
  get hubRoutes(): HubRoutes | undefined {
    return this._hub;
  }

  /** The hub the members connect to, as `ip:port`. */
  get hubAddress(): string | undefined {
    return this._hubAddress;
  }

  /**
   * The members, by tree key — a member of a sync group by
   * {@link Node.memberKey}.
   */
  get members(): ReadonlyMap<string, RouteMember> {
    return this._members;
  }

  /**
   * How many hub connections of sync groups this node keeps right now — those
   * still being set up included.
   */
  get subscriptionCount(): number {
    return this._subscriptions.size;
  }

  /** Whether the node runs. */
  get isRunning(): boolean {
    return this._running;
  }

  // ...........................................................................
  // Port
  // ...........................................................................

  /** Whether the port and the hub service are open. */
  get isPortOpen(): boolean {
    return this._transport !== undefined;
  }

  /**
   * Takes the node off the network the way a crash looks from outside: its
   * port and its hub service close, so no probe, route client or peer
   * reaches it. Its members stay and follow whichever hub the network elects
   * next. For tests of a hub that went down.
   */
  async closePort(): Promise<void> {
    if (!this._running) return;
    await this._closePort();
  }

  /** Opens the port and the hub service again after {@link closePort}. */
  async openPort(): Promise<void> {
    if (!this._running || this._transport) return;
    await this._openPort();
  }

  // ...........................................................................
  // Members
  // ...........................................................................

  /**
   * Adds a route this node takes part in from now on. While the node runs and
   * knows its hub, the member starts on it right away.
   * @param member - The member.
   */
  async addMember(member: RouteMember): Promise<void> {
    this._keepMember(member);
    await this._serializeMove(async () => {
      const hubAddress = this._hubAddress;
      if (!this._running || hubAddress === undefined) return;
      // A move queued before this one has started it already: a second start
      // would only stop it and start it again.
      if (this._startedOn.get(Node._keyOf(member)) !== hubAddress) {
        await this._startMember(member, hubAddress);
      }
      this._followIfMoved(hubAddress);
    });
  }

  /**
   * Leaves a route: its member stops and is closed.
   * @param treeKey - The route's tree key.
   * @param syncGroupId - The member's sync group, for a member of one.
   * @returns Whether the node had a member for it.
   */
  async removeMember(treeKey: string, syncGroupId?: string): Promise<boolean> {
    const key = Node.memberKey(treeKey, syncGroupId);
    const member = this._members.get(key);
    if (!member) return false;
    this._members.delete(key);
    this._failing.delete(key);
    this._startedOn.delete(key);
    clearTimeout(this._retryTimers.get(key));
    this._retryTimers.delete(key);
    await this._serializeMove(async () => {
      try {
        await member.close();
      } catch (error) {
        this._logger.error('Node', 'Member close failed', error, { treeKey });
      }
    });
    return true;
  }

  /**
   * Starts a member again on the current hub — e.g. one the hub refused in
   * its handshake (see {@link SubscriptionRefusedError}), or whose
   * subscription was cut, once its subject may subscribe again. A member
   * already running is stopped first. A start that fails is retried or
   * reported as usual.
   * @param treeKey - The member's route.
   * @param syncGroupId - The member's sync group, for a member of one.
   * @returns Whether it started; false without such a member, while the
   *   node does not run, or while no hub is known.
   */
  async restartMember(treeKey: string, syncGroupId?: string): Promise<boolean> {
    const key = Node.memberKey(treeKey, syncGroupId);
    let started = false;
    await this._serializeMove(async () => {
      const member = this._members.get(key);
      const hubAddress = this._hubAddress;
      if (!member || !this._running || hubAddress === undefined) return;
      clearTimeout(this._retryTimers.get(key));
      this._retryTimers.delete(key);
      const wasFailing = this._failing.has(key);
      await this._stopMember(member);
      started = await this._startMember(member, hubAddress);
      // The last one that was missing: every member runs now.
      if (started && wasFailing && this._failing.size === 0) {
        this._emit('ready');
      }
    });
    return started;
  }

  // ...........................................................................
  // Sync groups
  // ...........................................................................

  /**
   * Asks `authorizeSubscription` again for every hub connection of a sync
   * group — those still being set up included — and cuts each one it refuses
   * now: the connection leaves its server, is sent the refusal on
   * `syncGroupEvents.refused` and is disconnected. One still being set up is
   * never served. The checks run in parallel. Without sync group mode there
   * is nothing to check.
   * @returns The subscriptions it cut, in the order they were kept.
   */
  async recheckSubscriptions(): Promise<SyncGroupCut[]> {
    const syncGroups = this._config.syncGroups;
    if (!syncGroups) return [];
    const subscriptions = [...this._subscriptions];
    const verdicts = await Promise.all(
      subscriptions.map(({ subject, syncGroupId, treeKey }) =>
        this._authorize(syncGroups, subject, syncGroupId, treeKey),
      ),
    );
    // Taken out at once, before the next await, so a connection being set up
    // sees it is cut. One gone meanwhile disconnected, or the port closed.
    const refused = subscriptions.flatMap((subscription, i) =>
      !verdicts[i].allowed && this._subscriptions.delete(subscription)
        ? [{ subscription, reason: verdicts[i].reason as string }]
        : [],
    );
    const cuts: SyncGroupCut[] = [];
    for (const { subscription, reason } of refused) {
      const { socket, treeKey, syncGroupId, subject, added } = subscription;
      this._logger.info('Node', 'Subscription cut', {
        syncGroupId,
        treeKey,
        reason,
      });
      // One not added yet is taken off by its own setup once that finishes.
      if (added) {
        await (this._hub as HubRoutes).removeSocket(
          socket,
          treeKey,
          syncGroupId,
        );
      }
      Node._refuse(socket, { reason, syncGroupId, treeKey });
      cuts.push({ syncGroupId, treeKey, subject, reason });
    }
    return cuts;
  }

  // ...........................................................................
  /**
   * The key of a member in {@link members}: its tree key, or — for a member of
   * a sync group — sync group and tree key together.
   * @param treeKey - The member's route.
   * @param syncGroupId - The member's sync group, if any.
   * @returns The key.
   */
  static memberKey(treeKey: string, syncGroupId?: string): string {
    return syncGroupId === undefined
      ? treeKey
      : JSON.stringify([syncGroupId, treeKey]);
  }

  // ...........................................................................
  // Events
  // ...........................................................................

  /**
   * Subscribes to an event.
   * @param event - The event.
   * @param listener - The listener.
   */
  on<E extends NodeEventName>(event: E, listener: NodeEvents[E]): void {
    let set = this._listeners.get(event);
    if (!set) {
      set = new Set();
      this._listeners.set(event, set);
    }
    set.add(listener as NodeListener);
  }

  /**
   * Unsubscribes from an event.
   * @param event - The event.
   * @param listener - The listener.
   */
  off<E extends NodeEventName>(event: E, listener: NodeEvents[E]): void {
    this._listeners.get(event)?.delete(listener as NodeListener);
  }

  // ######################
  // Private
  // ######################

  /**
   * Opens the hub service and the port; a port that cannot open closes the
   * hub service again.
   */
  private async _openPort(): Promise<void> {
    const syncGroups = this._config.syncGroups;
    const hub = new HubRoutes({
      ...this._config.hub,
      // The servers of sync groups get their stores from sync group mode
      // only, never from the hub's own factory.
      createSyncGroupStores: syncGroups
        ? (treeKey, syncGroupId) =>
            syncGroups.createStores(treeKey, syncGroupId)
        : undefined,
      logger: this._logger,
    });
    await hub.init();
    let transport: PortTransport;
    try {
      transport = await this._deps.createPortTransport(this._config.port);
    } catch (error) {
      await hub.tearDown();
      throw error;
    }
    this._hub = hub;
    this._transport = transport;
    if (transport.acceptVerdicts) {
      transport.acceptVerdicts((handshake) => this._check(handshake));
    } else {
      transport.accept((handshake) => this._acceptsNow(handshake));
    }
    transport.onConnection((socket, handshake) => {
      void this._onConnection(socket, handshake);
    });
  }

  // ...........................................................................
  /** Closes the port and the hub service, if open. */
  private async _closePort(): Promise<void> {
    const transport = this._transport;
    if (!transport) return;
    this._transport = undefined;
    this._subscriptions.clear();
    await transport.close();
    await (this._hub as HubRoutes).tearDown();
  }

  // ...........................................................................
  /**
   * Whether the port accepts a connection: peers always, route clients only
   * while this node is hub — and, where sync groups are concerned, only as
   * {@link _syncGroupVerdict} decides.
   * @param handshake - What the connection says about itself.
   * @returns True to accept, or the verdict on a sync group connection.
   */
  private _check(
    handshake: PortHandshake,
  ): boolean | PortVerdict | Promise<PortVerdict> {
    if (handshake.peerRead === true) return true;
    if (this.role !== 'hub') return false;
    return this._syncGroupVerdict(handshake);
  }

  // ...........................................................................
  /**
   * The synchronous check of a transport without
   * {@link PortTransport.acceptVerdicts}: {@link _check} without asking
   * `authorizeSubscription`, which is asked when the connection arrives.
   * @param handshake - What the connection says about itself.
   * @returns True to accept.
   */
  private _acceptsNow(handshake: PortHandshake): boolean {
    if (handshake.peerRead === true) return true;
    if (this.role !== 'hub') return false;
    return this._shapeVerdict(handshake) === true;
  }

  // ...........................................................................
  /**
   * Decides on a hub connection as far as sync groups are concerned.
   * @param handshake - What the connection says about itself.
   * @returns True for a connection outside of sync groups on a node without
   *   them, else the verdict.
   */
  private _syncGroupVerdict(
    handshake: PortHandshake,
  ): true | PortVerdict | Promise<PortVerdict> {
    const shape = this._shapeVerdict(handshake);
    const syncGroups = this._config.syncGroups;
    if (shape !== true || !syncGroups) return shape;
    return this._authorize(
      syncGroups,
      handshake.subject as Json,
      handshake.syncGroupId as string,
      (handshake.treeKeys as string[])[0],
    );
  }

  // ...........................................................................
  /**
   * What can be decided on a hub connection without asking the app: whether
   * it names a sync group in the right mode, a subject and one route.
   * @param handshake - What the connection says about itself.
   * @returns True when nothing speaks against it, else the refusal.
   */
  private _shapeVerdict(handshake: PortHandshake): true | PortVerdict {
    const { syncGroupId, subject, treeKeys } = handshake;
    const refused = (reason: string): PortVerdict => ({
      allowed: false,
      reason,
    });
    if (!this._config.syncGroups) {
      return syncGroupId === undefined
        ? true
        : refused('sync groups are not enabled');
    }
    if (syncGroupId === undefined) {
      return refused('a hub connection must name a sync group');
    }
    if (subject === undefined) {
      return refused('a hub connection must name a subject');
    }
    if (treeKeys?.length !== 1) {
      return refused('a sync group connection names exactly one route');
    }
    return true;
  }

  // ...........................................................................
  /**
   * Asks the app whether a subject may subscribe to a route of a sync group.
   * @param syncGroups - Sync group mode.
   * @param subject - Who the connection acts for.
   * @param syncGroupId - The sync group.
   * @param treeKey - The route.
   * @returns The verdict; a refusal always with a reason.
   */
  private async _authorize(
    syncGroups: SyncGroupsConfig,
    subject: Json,
    syncGroupId: string,
    treeKey: string,
  ): Promise<PortVerdict> {
    try {
      const answer = await syncGroups.authorizeSubscription(
        subject,
        syncGroupId,
        treeKey,
      );
      const verdict =
        typeof answer === 'boolean' ? { allowed: answer } : answer;
      if (verdict.allowed) return { allowed: true };
      return {
        allowed: false,
        reason: verdict.reason ?? 'subscription refused',
      };
    } catch (error) {
      this._logger.error('Node', 'Checking a subscription failed', error, {
        syncGroupId,
      });
      return { allowed: false, reason: 'subscription check failed' };
    }
  }

  // ...........................................................................
  /**
   * Hands an accepted connection to a member — a peer — or to the hub.
   * @param socket - The connection.
   * @param handshake - What it says about itself.
   */
  private async _onConnection(
    socket: SocketLike,
    handshake: PortHandshake,
  ): Promise<void> {
    if (handshake.peerRead) {
      const member = this._members.get(
        Node.memberKey(handshake.treeKeys?.[0] ?? '', handshake.syncGroupId),
      );
      if (!member) {
        Node._disconnect(socket);
        return;
      }
      try {
        await member.servePeer(socket);
      } catch (error) {
        this._logger.error('Node', 'Serving a peer failed', error, {
          treeKey: member.treeKey,
        });
        Node._disconnect(socket);
      }
      return;
    }

    // A transport that cannot refuse in its handshake still has this. Only a
    // sync group connection waits for its verdict: any other is decided at
    // once, as before sync groups existed.
    const hub = this._hub as HubRoutes;
    const check = this._check(handshake);
    // A sync group connection is kept from here on, before its first await, so
    // a recheck that runs while it is set up sees it — and may cut it.
    const subscription =
      check instanceof Promise
        ? this._keepSubscription(socket, handshake)
        : undefined;
    /** Cut by a recheck, which refused it already, or disconnected. */
    const gone = () =>
      subscription !== undefined && !this._subscriptions.has(subscription);
    const decided = check instanceof Promise ? await check : check;
    const verdict =
      typeof decided === 'boolean' ? { allowed: decided } : decided;
    if (gone()) return;
    if (!verdict.allowed) {
      if (subscription) this._subscriptions.delete(subscription);
      if (verdict.reason === undefined) Node._disconnect(socket);
      else {
        Node._refuse(socket, {
          reason: verdict.reason,
          ...Node._namedIn(handshake),
        });
      }
      return;
    }

    const { syncGroupId, subject, treeKeys } = handshake;
    try {
      if (syncGroupId === undefined) await hub.addSocket(socket, treeKeys);
      else await hub.addSocket(socket, treeKeys, { syncGroupId, subject });
    } catch (error) {
      if (subscription) this._subscriptions.delete(subscription);
      this._logger.error('Node', 'Adding a route client failed', error, {
        treeKeys,
      });
      Node._disconnect(socket);
      return;
    }
    if (!subscription) return;
    if (gone()) {
      // It must not stay served: take it off the server it just joined.
      await hub.removeSocket(socket, subscription.treeKey, syncGroupId);
      return;
    }
    subscription.added = true;
  }

  // ...........................................................................
  /**
   * Keeps a sync group connection for {@link recheckSubscriptions} until it
   * disconnects — one that is gone already only for a moment.
   * @param socket - The connection.
   * @param handshake - What it subscribes to, for whom.
   * @returns The subscription; not added to the hub yet.
   */
  private _keepSubscription(
    socket: SocketLike,
    handshake: PortHandshake,
  ): Subscription {
    const subscription: Subscription = {
      socket,
      treeKey: (handshake.treeKeys as string[])[0],
      syncGroupId: handshake.syncGroupId as string,
      subject: handshake.subject as Json,
      added: false,
    };
    this._subscriptions.add(subscription);
    const { ioUp } = normalizeSocketBundle(socket);
    ioUp.on('disconnect', () => {
      this._subscriptions.delete(subscription);
    });
    // A disconnect before the listener is not replayed.
    if (ioUp.connected === false) this._subscriptions.delete(subscription);
    return subscription;
  }

  // ...........................................................................
  /**
   * Adds a member to {@link members}, refusing a second one of its route and
   * sync group.
   * @param member - The member.
   */
  private _keepMember(member: RouteMember): void {
    const key = Node._keyOf(member);
    if (this._members.has(key)) {
      const syncGroupId = member.syncGroup?.syncGroupId;
      throw new Error(
        `Two members for route ${member.treeKey}` +
          (syncGroupId === undefined ? '' : ` in sync group ${syncGroupId}`),
      );
    }
    this._members.set(key, member);
  }

  // ...........................................................................
  /**
   * The role changed: tell the app, check the new hub, move the members.
   * @param event - The change.
   */
  private readonly _onRoleChanged = (event: RoleChangedEvent): void => {
    this._logger.info('Node', `Role ${event.previous} → ${event.current}`);
    this._emit('role-changed', event);
    this._clearSelfCheck();
    if (event.current === 'hub') this._startSelfCheck();
    this._scheduleReconcile();
  };

  // ...........................................................................
  /** The hub or the topology changed: move the members once it settled. */
  private readonly _onTopologyEvent = (): void => {
    this._trackAlone();
    this._scheduleReconcile();
  };

  // ...........................................................................
  /**
   * Notes when this node starts being alone — no peer, no hub — and moves
   * the members once it has been alone for `aloneHubMs`.
   */
  private _trackAlone(): void {
    const aloneHubMs = this._config.aloneHubMs ?? 12_000;
    const topology = this._networkManager.getTopology();
    if (aloneHubMs <= 0 || !this._isAlone(topology)) {
      this._aloneSince = undefined;
      this._actingAlone = false;
      clearTimeout(this._aloneTimer);
      return;
    }
    if (this._aloneSince !== undefined) return;
    this._aloneSince = Date.now();
    clearTimeout(this._aloneTimer);
    // The timer decides, not a clock comparison: a timer may fire a
    // millisecond before the measured time has passed.
    this._aloneTimer = setTimeout(() => {
      this._actingAlone = true;
      this._logger.info('Node', 'No peer and no hub: acting as its own hub', {
        aloneMs: aloneHubMs,
      });
      void this._queueReconcile();
    }, aloneHubMs);
    this._aloneTimer.unref?.();
  }

  // ...........................................................................
  /**
   * Whether this node knows no peer and the network names no hub.
   * @param topology - The topology.
   * @returns True while alone.
   */
  private _isAlone(topology: NetworkTopology): boolean {
    if (topology.myRole === 'hub' || topology.myRole === 'client') return false;
    return Object.keys(topology.nodes).every((id) => id === this._nodeId);
  }

  // ...........................................................................
  /**
   * Whether this node acts as its own hub: alone for `aloneHubMs` at least.
   * @param topology - The topology.
   * @returns True while it does.
   */
  private _isAloneHub(topology: NetworkTopology): boolean {
    return this._actingAlone && this._isAlone(topology);
  }

  // ...........................................................................
  /**
   * Moves the members after a settling time; a new call restarts the wait.
   * @param delayMs - The settling time.
   */
  private _scheduleReconcile(
    delayMs = this._config.reconnectDelayMs ?? 1500,
  ): void {
    clearTimeout(this._reconcileTimer);
    this._reconcileTimer = setTimeout(() => {
      this._reconcileTimer = undefined;
      this._abortStaleMove();
      void this._queueReconcile();
    }, delayMs);
  }

  // ...........................................................................
  /**
   * The hub moved again while members are still being moved to the last
   * one: stop them now — a member still connecting gives up at once — rather
   * than wait for each connect to fail on its own.
   */
  private _abortStaleMove(): void {
    const target = this._targetHubAddress();
    const movingTo = this._movingTo;
    if (movingTo === undefined || target === undefined || target === movingTo) {
      return;
    }
    this._logger.info('Node', 'The hub moved again during a move', {
      movingTo,
      elected: target,
    });
    for (const member of this._members.values()) {
      void this._stopMember(member);
    }
  }

  // ...........................................................................
  /**
   * Moves the members, after any move still running.
   * @returns Settles when this move is done.
   */
  private _queueReconcile(): Promise<void> {
    return this._serializeMove(() => this._reconcile());
  }

  // ...........................................................................
  /**
   * Runs a change of the members after every move and change before it.
   * @param change - The change.
   * @returns Settles when the change is done.
   */
  private _serializeMove(change: () => Promise<void>): Promise<void> {
    const next = this._reconciling.then(change);
    this._reconciling = next.catch((error) => {
      this._logger.error('Node', 'Changing the members failed', error);
    });
    return next;
  }

  // ...........................................................................
  /** Moves every member to the elected hub, if it moved. */
  private async _reconcile(): Promise<void> {
    if (!this._running) return;
    const target = this._targetHubAddress();
    if (target === undefined || target === this._hubAddress) return;

    const previous = this._hubAddress;
    this._hubAddress = target;
    this._clearRetries();
    this._logger.info('Node', 'Members move to the hub', {
      previous,
      current: target,
    });
    this._emit('hub-changed', { previous, current: target });

    this._movingTo = target;
    for (const member of this._members.values()) {
      await this._stopMember(member);
    }
    this._failing.clear();
    for (const member of this._members.values()) {
      await this._startMember(member, target);
    }
    this._movingTo = undefined;
    if (this._failing.size === 0) this._emit('ready');

    this._followIfMoved(target);
  }

  // ...........................................................................
  /**
   * The network may have moved on while members were starting, without a
   * word — an event that landed before anybody listened: move again.
   * @param hubAddress - The hub the members were started on.
   */
  private _followIfMoved(hubAddress: string): void {
    if (this._targetHubAddress() !== hubAddress) this._scheduleReconcile();
  }

  // ...........................................................................
  /**
   * The hub the members should connect to: this node over loopback while it
   * is hub, else the elected hub's address.
   * @returns `ip:port`, or undefined while no hub is known.
   */
  private _targetHubAddress(): string | undefined {
    const topology = this._networkManager.getTopology();
    if (topology.myRole === 'hub' || this._isAloneHub(topology)) {
      return `127.0.0.1:${this._config.port}`;
    }
    if (topology.myRole === 'client') return topology.hubAddress ?? undefined;
    return undefined;
  }

  // ...........................................................................
  /**
   * Starts a member on a hub; on failure, tries again after `retryMs` while
   * the hub stays the same — unless the hub refused the member's
   * subscription, in the handshake or on the connection the start opened:
   * asking again would only be refused again. Such a member waits for
   * another hub or {@link restartMember}.
   * @param member - The member.
   * @param hubAddress - The hub.
   * @returns Whether it started.
   */
  private async _startMember(
    member: RouteMember,
    hubAddress: string,
  ): Promise<boolean> {
    const key = Node._keyOf(member);
    this._startedOn.set(key, hubAddress);
    /** Whether the hub refused the subscription on this start's connection. */
    let refusedOnConnection = false;
    try {
      await member.start(
        this._memberContext(member, hubAddress, () => {
          refusedOnConnection = true;
        }),
      );
      this._failing.delete(key);
      return true;
    } catch (error) {
      this._failing.add(key);
      const refusedInHandshake = error instanceof SubscriptionRefusedError;
      if (refusedInHandshake) {
        this._reportRefusal({
          reason: error.reason,
          ...(member.syncGroup
            ? { syncGroupId: member.syncGroup.syncGroupId }
            : {}),
          treeKey: member.treeKey,
        });
      }
      if (refusedInHandshake || refusedOnConnection) {
        this._logger.info('Node', 'Member waits for another hub or a restart', {
          treeKey: member.treeKey,
          hubAddress,
        });
        return false;
      }
      this._logger.error('Node', 'Member start failed', error, {
        treeKey: member.treeKey,
        hubAddress,
      });
      const timer = setTimeout(() => {
        this._retryTimers.delete(key);
        if (!this._running || this._hubAddress !== hubAddress) return;
        void this._serializeMove(async () => {
          if (!this._running || this._hubAddress !== hubAddress) return;
          if (await this._startMember(member, hubAddress)) {
            this._logger.info('Node', 'Member started on retry', {
              treeKey: member.treeKey,
            });
            // The last one that was missing: every member runs now.
            if (this._failing.size === 0) this._emit('ready');
          }
        });
      }, this._config.retryMs ?? 3000);
      this._retryTimers.set(key, timer);
      return false;
    }
  }

  // ...........................................................................
  /**
   * Stops a member; a failure is logged, never thrown.
   * @param member - The member.
   */
  private async _stopMember(member: RouteMember): Promise<void> {
    this._startedOn.delete(Node._keyOf(member));
    try {
      await member.stop();
    } catch (error) {
      this._logger.error('Node', 'Member stop failed', error, {
        treeKey: member.treeKey,
      });
    }
  }

  // ...........................................................................
  /**
   * What a member gets to start with.
   * @param member - The member.
   * @param hubAddress - The hub.
   * @param onRefused - Called when the hub refuses the subscription on a
   *   connection opened with this context.
   * @returns The context.
   */
  private _memberContext(
    member: RouteMember,
    hubAddress: string,
    onRefused: () => void,
  ): RouteMemberContext {
    const { treeKey, syncGroup } = member;
    return {
      treeKey,
      route: Route.fromFlat(`/${treeKey}`),
      nodeId: this._nodeId as string,
      hubAddress,
      ...(syncGroup
        ? { syncGroupId: syncGroup.syncGroupId, subject: syncGroup.subject }
        : {}),
      connectHub: (signal) =>
        this._connectHub(hubAddress, treeKey, syncGroup, signal, onRefused),
      ...this._peerReads(treeKey, syncGroup?.syncGroupId),
      logger: this._logger,
    };
  }

  // ...........................................................................
  /**
   * Opens a member's connection to the hub. One of a sync group names it and
   * its subject in the handshake, and reports a refusal the hub sends later.
   * @param hubAddress - The hub.
   * @param treeKey - The member's route.
   * @param syncGroup - The member's sync group, if any.
   * @param signal - Aborts the attempt.
   * @param onRefused - Called when the hub refuses the subscription later.
   * @returns The connection.
   */
  private async _connectHub(
    hubAddress: string,
    treeKey: string,
    syncGroup: RouteSyncGroup | undefined,
    signal: AbortSignal,
    onRefused: () => void,
  ): Promise<SocketLike> {
    const connectHub = this._deps.connectHub;
    if (!connectHub) {
      throw new Error('This node opens no hub connections (connectHub)');
    }
    if (!syncGroup) return connectHub(hubAddress, { treeKey, signal });

    const { syncGroupId, subject } = syncGroup;
    const socket = await connectHub(hubAddress, {
      treeKey,
      signal,
      syncGroupId,
      subject,
    });
    normalizeSocketBundle(socket).ioDown.on(
      syncGroupEvents.refused,
      (refusal: SyncGroupRefusal) => {
        onRefused();
        this._reportRefusal(refusal);
      },
    );
    return socket;
  }

  // ...........................................................................
  /**
   * Tells the app that the hub refused or cut a subscription of a member.
   * @param refusal - Why, for which sync group and route.
   */
  private _reportRefusal(refusal: SyncGroupRefusal): void {
    this._logger.warn('Node', 'The hub refused a subscription', {
      ...refusal,
    });
    this._emit('sync-group-refused', refusal);
  }

  // ...........................................................................
  /**
   * Peer reads of a member's route, while they are on.
   * @param treeKey - The route.
   * @param syncGroupId - The member's sync group: a peer serves the member of
   *   the same one.
   * @returns The member's peer reads, or nothing.
   */
  private _peerReads(
    treeKey: string,
    syncGroupId?: string,
  ): { peerReads?: RoutePeerReads } {
    const bounds = this._config.peerReads;
    const connectPeer = this._deps.connectPeer;
    if (!bounds || !connectPeer) return {};
    const resolve = (nodeId: string): string | undefined => {
      if (nodeId === this._nodeId) return undefined;
      // The hub is asked anyway: a second connection to it gains nothing.
      if (nodeId === this._networkManager.getTopology().hubNodeId) {
        return undefined;
      }
      return this._networkManager.resolvePeerAddress(nodeId) ?? undefined;
    };
    const siteNodes = (): string[] => {
      const topology = this._networkManager.getTopology();
      return Object.keys(topology.nodes).filter(
        (nodeId) => nodeId !== this._nodeId && nodeId !== topology.hubNodeId,
      );
    };
    return {
      peerReads: {
        bounds,
        resolve,
        siteNodes,
        connect: async (nodeId, signal) => {
          const address = resolve(nodeId);
          if (address === undefined) return undefined;
          return connectPeer(
            address,
            syncGroupId === undefined
              ? { treeKey, signal }
              : { treeKey, signal, syncGroupId },
          );
        },
      },
    };
  }

  // ...........................................................................
  /** Arms the hub self-check. */
  private _startSelfCheck(): void {
    const ms = this._config.hubSelfCheckMs ?? 20_000;
    if (ms <= 0) return;
    this._selfCheckTimer = setTimeout(() => {
      this._selfCheckTimer = undefined;
      this._runSelfCheck(ms);
    }, ms);
    this._selfCheckTimer.unref?.();
  }

  // ...........................................................................
  /** Disarms the hub self-check. */
  private _clearSelfCheck(): void {
    clearTimeout(this._selfCheckTimer);
    this._selfCheckTimer = undefined;
  }

  // ...........................................................................
  /**
   * A hub no other node reached while other nodes exist cannot take
   * connections — a firewall, a wrong network profile. It steps down: it
   * excludes itself from the election for a while and hands the hub to the
   * longest-running peer the probes reached.
   *
   * Only other nodes count. This node's own members connect over loopback,
   * so they would make every hub look reachable.
   * @param ms - The self-check interval.
   */
  private _runSelfCheck(ms: number): void {
    // The timer is cleared on every role change and on stop.
    /* v8 ignore if -- @preserve */
    if (!this._running || this.role !== 'hub') return;
    const others = (this._hub as HubRoutes).connectedNodes.filter(
      (nodeId) => nodeId !== this._nodeId,
    );
    const topology = this._networkManager.getTopology();
    const peers = Object.keys(topology.nodes).filter(
      (nodeId) => nodeId !== this._nodeId,
    );
    if (others.length > 0 || peers.length === 0) {
      this._startSelfCheck();
      return;
    }

    this._logger.warn('Node', 'Hub self-check failed: no node reached us', {
      peers: peers.length,
    });
    this._networkManager.excludeFromElection(this._nodeId as string, ms * 3);
    const reachable = new Set(
      this._networkManager
        .getProbeScheduler()
        .getProbes()
        .filter((probe) => probe.reachable)
        .map((probe) => probe.toNodeId),
    );
    const candidate = Object.values(topology.nodes)
      .filter((node) => reachable.has(node.nodeId))
      .sort((a, b) => a.startedAt - b.startedAt)[0];
    if (candidate) {
      this._logger.info('Node', 'Handing the hub on', {
        nodeId: candidate.nodeId,
      });
      this._networkManager.assignHub(candidate.nodeId);
    } else {
      this._logger.warn('Node', 'No reachable peer to hand the hub to');
    }
  }

  // ...........................................................................
  /** Cancels every pending member retry. */
  private _clearRetries(): void {
    for (const timer of this._retryTimers.values()) clearTimeout(timer);
    this._retryTimers.clear();
  }

  // ...........................................................................
  /**
   * Calls the listeners of an event.
   * @param event - The event.
   * @param args - Its arguments.
   */
  private _emit(event: NodeEventName, ...args: unknown[]): void {
    for (const listener of [...(this._listeners.get(event) ?? [])]) {
      try {
        (listener as (...a: unknown[]) => void)(...args);
      } catch (error) {
        this._logger.error('Node', `Listener of ${event} failed`, error);
      }
    }
  }

  // ...........................................................................
  /**
   * Disconnects every socket of a connection.
   * @param socket - The connection.
   */
  private static _disconnect(socket: SocketLike): void {
    for (const s of new Set(Object.values(normalizeSocketBundle(socket)))) {
      s.disconnect();
    }
  }

  // ...........................................................................
  /**
   * Sends a connection the refusal of its subscription, then disconnects it.
   * @param socket - The connection.
   * @param refusal - Why.
   */
  private static _refuse(socket: SocketLike, refusal: SyncGroupRefusal): void {
    normalizeSocketBundle(socket).ioDown.emit(syncGroupEvents.refused, refusal);
    Node._disconnect(socket);
  }

  // ...........................................................................
  /**
   * The sync group and route a handshake names, for a refusal.
   * @param handshake - The handshake.
   * @returns What it names of both.
   */
  private static _namedIn(
    handshake: PortHandshake,
  ): Pick<SyncGroupRefusal, 'syncGroupId' | 'treeKey'> {
    const { syncGroupId, treeKeys } = handshake;
    return {
      ...(syncGroupId === undefined ? {} : { syncGroupId }),
      ...(treeKeys?.length === 1 ? { treeKey: treeKeys[0] } : {}),
    };
  }

  // ...........................................................................
  /**
   * A member's key in {@link members}.
   * @param member - The member.
   * @returns See {@link memberKey}.
   */
  private static _keyOf(member: RouteMember): string {
    return Node.memberKey(member.treeKey, member.syncGroup?.syncGroupId);
  }
}

// .............................................................................
/** A live hub connection of a sync group. */
interface Subscription {
  /** The connection. */
  readonly socket: SocketLike;

  /** Its route. */
  readonly treeKey: string;

  /** Its sync group. */
  readonly syncGroupId: string;

  /** Who it acts for. */
  readonly subject: Json;

  /** Whether the hub added it to its server; false while it is set up. */
  added: boolean;
}
