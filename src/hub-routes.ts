// @license
// Copyright (c) 2025 Rljson
//
// Use of this source code is governed by terms that can be
// found in the LICENSE file in the root of this package.

import { Bs, BsMem } from '@rljson/bs';
import { Io, IoMem } from '@rljson/io';
import { Json } from '@rljson/json';
import { Route } from '@rljson/rljson';

import { noopLogger, ServerLogger } from './logger.ts';
import { Server, ServerOptions, SocketWithClientId } from './server.ts';
import { normalizeSocketBundle, SocketLike } from './socket-bundle.ts';

// #############################################################################
/**
 * The stores of one route's hub server.
 */
export interface HubRouteStores {
  /** Rows the hub relays and caches. */
  io: Io;

  /** Blobs; omit on a route that carries none. */
  bs?: Bs;
}

// #############################################################################
/**
 * Options of {@link HubRoutes}.
 */
export interface HubRoutesOptions {
  /** Routes whose servers exist from the start, by tree key. */
  treeKeys?: string[];

  /**
   * Creates the stores of one route's server outside of sync groups, ready to
   * use — tables a route needs from the start included. Called once per
   * route; never for a server of a sync group.
   * @param treeKey - The route's tree key.
   */
  createStores: (treeKey: string) => Promise<HubRouteStores>;

  /**
   * Creates the stores of one route's server of one sync group, ready to use.
   * Called once per route of every sync group: a sync group never shares
   * stores with another one, nor with the routes outside of sync groups.
   * Without it, the hub refuses to create a server of a sync group.
   * @param treeKey - The route's tree key.
   * @param syncGroupId - The sync group.
   */
  createSyncGroupStores?: (
    treeKey: string,
    syncGroupId: string,
  ) => Promise<HubRouteStores>;

  /**
   * Server options of one route. The logger defaults to the one of these
   * options. A server of a sync group gets its `syncGroupId` on top.
   * @param treeKey - The route's tree key.
   * @param syncGroupId - The sync group; only passed for a server of one.
   */
  serverOptions?: (treeKey: string, syncGroupId?: string) => ServerOptions;

  /** Logger for route creation and socket routing. */
  logger?: ServerLogger;
}

// #############################################################################
/**
 * What a connection brings to {@link HubRoutes.addSocket} besides its routes.
 */
export interface HubSocketOptions {
  /**
   * The sync group the connection subscribes to. It reaches the servers of
   * that sync group only, and names exactly one route. Omitted, the
   * connection reaches the routes outside of sync groups, as before.
   */
  syncGroupId?: string;

  /**
   * Who the connection acts for, handed on to {@link Server.addSocket}: the
   * hooks of the server's `db` see it in their context.
   */
  subject?: Json;
}

// #############################################################################
/**
 * A hub for many routes: one {@link Server} per route, each with its own
 * stores, and every connection routed to the route it names.
 *
 * A connection names its route by its tree key. A route nobody configured is
 * created on its first connection, once, however many connect at the same
 * time. A connection that names no route, or several, is a legacy client: it
 * is added to every route that exists at that moment.
 *
 * One route, one server — never one socket in two servers: two servers would
 * both answer that socket's reads, and their cascades would pull in clients
 * of unrelated routes.
 *
 * **Sync groups.** A connection that names a sync group reaches that sync
 * group's server of its route, and nothing else: every sync group gets a
 * server per route, with stores of its own from `createSyncGroupStores`,
 * created on its first connection. Sync groups are separated by their
 * servers, never inside one server.
 */
export class HubRoutes {
  private readonly _servers = new Map<string, Server>();
  /** The servers of every sync group: sync group → tree key → server. */
  private readonly _syncGroups = new Map<string, Map<string, Server>>();
  private readonly _creating = new Map<string, Promise<Server>>();
  private readonly _logger: ServerLogger;
  private _legacySockets = 0;
  private _tornDown = false;

  // ...........................................................................
  /**
   * Creates the hub. Call {@link init} before routing connections.
   * @param _options - Routes, stores and server options.
   */
  constructor(private readonly _options: HubRoutesOptions) {
    this._logger = _options.logger ?? noopLogger;
  }

  // ...........................................................................
  /**
   * A hub over in-memory stores, for tests and docs.
   * @param options - Overrides.
   * @returns The hub, not yet initialized.
   */
  static example(options: Partial<HubRoutesOptions> = {}): HubRoutes {
    const createStores = async () => {
      const io = new IoMem();
      await io.init();
      await io.isReady();
      return { io, bs: new BsMem() };
    };
    return new HubRoutes({
      createStores,
      createSyncGroupStores: createStores,
      ...options,
    });
  }

  // ...........................................................................
  /** Creates the servers of the configured routes, one after the other. */
  async init(): Promise<void> {
    for (const treeKey of new Set(this._options.treeKeys ?? [])) {
      await this.ensure(treeKey);
    }
  }

  // ...........................................................................
  /** The server of every route outside of sync groups, by tree key. */
  get servers(): ReadonlyMap<string, Server> {
    return this._servers;
  }

  // ...........................................................................
  /** The sync groups that have a server, in the order they got their first. */
  get syncGroupIds(): string[] {
    return [...this._syncGroups.keys()];
  }

  // ...........................................................................
  /**
   * The servers of one sync group.
   * @param syncGroupId - The sync group.
   * @returns Its servers by tree key; empty while it has none.
   */
  syncGroupServers(syncGroupId: string): ReadonlyMap<string, Server> {
    return this._syncGroups.get(syncGroupId) ?? new Map();
  }

  // ...........................................................................
  /**
   * The server of one route.
   * @param treeKey - The route's tree key.
   * @param syncGroupId - The sync group, for the route's server of one.
   * @returns The server, or undefined while the route does not exist.
   */
  server(treeKey: string, syncGroupId?: string): Server | undefined {
    if (syncGroupId === undefined) return this._servers.get(treeKey);
    return this._syncGroups.get(syncGroupId)?.get(treeKey);
  }

  // ...........................................................................
  /** Connections added to every route because they named none, or several. */
  get legacySockets(): number {
    return this._legacySockets;
  }

  // ...........................................................................
  /**
   * The nodes connected to any route, as their clients named them in their
   * hello, without duplicates.
   */
  get connectedNodes(): string[] {
    const nodes = new Set<string>();
    for (const server of this._allServers()) {
      for (const nodeId of server.connectedNodes) nodes.add(nodeId);
    }
    return [...nodes];
  }

  // ...........................................................................
  /** Whether {@link tearDown} was called. */
  get isTornDown(): boolean {
    return this._tornDown;
  }

  // ...........................................................................
  /**
   * The server of a route, created the first time it is asked for — once,
   * even when several callers ask at the same time.
   * @param treeKey - The route's tree key.
   * @param syncGroupId - The sync group, for the route's server of one.
   * @returns The route's server.
   */
  ensure(treeKey: string, syncGroupId?: string): Promise<Server> {
    if (this._tornDown) {
      return Promise.reject(new Error('HubRoutes is torn down'));
    }
    const existing = this.server(treeKey, syncGroupId);
    if (existing) return Promise.resolve(existing);
    const key = HubRoutes._creatingKey(treeKey, syncGroupId);
    let creating = this._creating.get(key);
    if (!creating) {
      creating = this._create(treeKey, syncGroupId).finally(() =>
        this._creating.delete(key),
      );
      this._creating.set(key, creating);
    }
    return creating;
  }

  // ...........................................................................
  /**
   * Routes a connection to the route it names. A legacy connection joins
   * every route there is; when one of them fails, it still joins the others,
   * and the first failure is thrown. A connection of a sync group joins that
   * sync group's server of its one route.
   * @param socket - The connection.
   * @param treeKeys - The routes it named in its handshake.
   * @param options - Its sync group and subject.
   */
  async addSocket(
    socket: SocketLike,
    treeKeys: readonly string[] | undefined,
    options: HubSocketOptions = {},
  ): Promise<void> {
    const { syncGroupId, subject } = options;
    const add = (server: Server) =>
      subject === undefined
        ? server.addSocket(socket)
        : server.addSocket(socket, { subject });

    if (syncGroupId !== undefined) {
      // Never a legacy join: that would reach the routes of every client.
      if (treeKeys?.length !== 1) {
        throw new Error(
          `A connection of sync group ${syncGroupId} names exactly one route`,
        );
      }
      await add(await this.ensure(treeKeys[0], syncGroupId));
      return;
    }

    if (treeKeys?.length === 1) {
      await add(await this.ensure(treeKeys[0]));
      return;
    }

    // A legacy client: every route it could mean.
    this._legacySockets++;
    normalizeSocketBundle(socket).ioUp.on('disconnect', () => {
      this._legacySockets--;
    });
    this._logger.warn('HubRoutes', 'Connection names no single route', {
      treeKeys: treeKeys ?? [],
      routes: [...this._servers.keys()],
    });
    // Every route, even when one of them fails: the others still serve it.
    const added = await Promise.allSettled(
      [...this._servers.values()].map(add),
    );
    const failed = added.find((result) => result.status === 'rejected');
    if (failed) throw (failed as PromiseRejectedResult).reason;
  }

  // ...........................................................................
  // ...........................................................................
  /**
   * Removes a connection from the server it was added to, without waiting for
   * it to disconnect.
   * @param socket - The connection, as it was given to {@link addSocket}.
   * @param treeKey - Its route.
   * @param syncGroupId - Its sync group, if it named one.
   * @returns Whether the server had it.
   */
  async removeSocket(
    socket: SocketLike,
    treeKey: string,
    syncGroupId?: string,
  ): Promise<boolean> {
    const server = this.server(treeKey, syncGroupId);
    const clientId = (normalizeSocketBundle(socket).ioUp as SocketWithClientId)
      .__clientId;
    if (!server || clientId === undefined || !server.clients.has(clientId)) {
      return false;
    }
    await server.removeSocket(clientId);
    return true;
  }

  // ...........................................................................
  /** Tears down every route's server, those of the sync groups included. */
  async tearDown(): Promise<void> {
    this._tornDown = true;
    await Promise.allSettled([...this._creating.values()]);
    const servers = this._allServers();
    this._servers.clear();
    this._syncGroups.clear();
    await Promise.all(servers.map((server) => server.tearDown()));
  }

  // ######################
  // Private
  // ######################

  /**
   * Builds and initializes a route's server.
   * @param treeKey - The route's tree key.
   * @param syncGroupId - The sync group, for a server of one.
   * @returns The server.
   */
  private async _create(
    treeKey: string,
    syncGroupId?: string,
  ): Promise<Server> {
    // Called without a sync group exactly as before sync groups existed.
    const inGroup = syncGroupId !== undefined;
    const { io, bs } = inGroup
      ? await this._syncGroupStores(treeKey, syncGroupId)
      : await this._options.createStores(treeKey);
    const options =
      (inGroup
        ? this._options.serverOptions?.(treeKey, syncGroupId)
        : this._options.serverOptions?.(treeKey)) ?? {};
    const server = new Server(Route.fromFlat(`/${treeKey}`), io, bs, {
      logger: this._logger,
      ...options,
      ...(inGroup ? { syncGroupId } : {}),
    });
    await server.init();
    if (this._tornDown) {
      await server.tearDown();
      throw new Error('HubRoutes is torn down');
    }
    if (inGroup) {
      let group = this._syncGroups.get(syncGroupId);
      if (!group) {
        group = new Map();
        this._syncGroups.set(syncGroupId, group);
      }
      group.set(treeKey, server);
    } else {
      this._servers.set(treeKey, server);
    }
    this._logger.info('HubRoutes', 'Route created', {
      treeKey,
      blobs: bs !== undefined,
      ...(inGroup ? { syncGroupId } : {}),
    });
    return server;
  }

  // ...........................................................................
  /**
   * The stores of a route's server of a sync group — never those of the
   * hub's own `createStores`, which knows nothing of sync groups.
   * @param treeKey - The route's tree key.
   * @param syncGroupId - The sync group.
   * @returns The stores.
   */
  private _syncGroupStores(
    treeKey: string,
    syncGroupId: string,
  ): Promise<HubRouteStores> {
    const create = this._options.createSyncGroupStores;
    if (!create) {
      throw new Error(
        `No store factory for sync groups (createSyncGroupStores): ` +
          `cannot create route ${treeKey} of sync group ${syncGroupId}`,
      );
    }
    return create(treeKey, syncGroupId);
  }

  // ...........................................................................
  /**
   * Every server: the routes outside of sync groups and those of every sync
   * group.
   * @returns The servers.
   */
  private _allServers(): Server[] {
    const servers = [...this._servers.values()];
    for (const group of this._syncGroups.values()) {
      servers.push(...group.values());
    }
    return servers;
  }

  // ...........................................................................
  /**
   * The key a server is created under: its tree key outside of sync groups,
   * else sync group and tree key together.
   * @param treeKey - The route's tree key.
   * @param syncGroupId - The sync group, if any.
   * @returns The key.
   */
  private static _creatingKey(treeKey: string, syncGroupId?: string): string {
    return syncGroupId === undefined
      ? treeKey
      : JSON.stringify([syncGroupId, treeKey]);
  }
}
