// @license
// Copyright (c) 2025 Rljson
//
// Use of this source code is governed by terms that can be
// found in the LICENSE file in the root of this package.

import { createSocketPair } from '@rljson/io';
import { Json } from '@rljson/json';
import { ConnectorPayload } from '@rljson/rljson';

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { HubRoutes } from '../src/hub-routes.ts';
import { BufferedLogger } from '../src/logger.ts';
import {
  Node,
  NodeConfig,
  NodeDeps,
  PortHandshake,
  PortTransport,
  PortVerdict,
  SubscriptionRefusedError,
  SyncGroupRefusal,
  SyncGroupsConfig,
  syncGroupEvents,
} from '../src/node.ts';
import {
  ClientRoute,
  RouteMember,
  RouteMemberContext,
  RouteSyncGroup,
} from '../src/route-member.ts';
import { normalizeSocketBundle, SocketLike } from '../src/socket-bundle.ts';

import { FakeCloud, InProcessPorts } from './helpers/node-network.ts';

/** In-memory stores for the servers of sync groups. */
const groupStores = HubRoutes.example()['_options'].createSyncGroupStores!;

/**
 * Sync group mode with in-memory stores, or the ones given.
 * @param authorizeSubscription - The subscription check.
 * @param createStores - The store factory of sync groups.
 * @returns The mode.
 */
const syncGroupMode = (
  authorizeSubscription: SyncGroupsConfig['authorizeSubscription'],
  createStores: SyncGroupsConfig['createStores'] = groupStores,
): SyncGroupsConfig => ({ authorizeSubscription, createStores });

// .............................................................................
// Node: one port in every role, a hub service for every route, and route
// members that follow the elected hub. Ports in memory, the network manager
// real, discovery through a fake cloud that decides the hub.
// .............................................................................

/** A member doing what the test says, recording what it was given. */
class ScriptedMember implements RouteMember {
  readonly contexts: RouteMemberContext[] = [];
  readonly served: SocketLike[] = [];
  failStarts = 0;
  /** Starts that fail as the hub refused them in the handshake. */
  refuseStarts = 0;
  failStop = false;
  failClose = false;
  failServe = false;
  starts = 0;
  stops = 0;
  /** While set, a start waits for it. */
  hold?: Promise<void>;

  constructor(
    readonly treeKey = 'aTree',
    readonly syncGroup?: RouteSyncGroup,
  ) {}

  async start(context: RouteMemberContext) {
    this.starts++;
    this.contexts.push(context);
    await this.hold;
    if (this.refuseStarts > 0) {
      this.refuseStarts--;
      throw new SubscriptionRefusedError('revoked');
    }
    if (this.failStarts > 0) {
      this.failStarts--;
      throw new Error('start failed');
    }
  }

  async stop() {
    this.stops++;
    if (this.failStop) throw new Error('stop failed');
  }

  async servePeer(socket: SocketLike) {
    if (this.failServe) throw new Error('serve failed');
    this.served.push(socket);
  }

  async close() {
    if (this.failClose) throw new Error('close failed');
  }
}

describe('Node', () => {
  let dir: string;
  let cloud: FakeCloud;
  let ports: InProcessPorts;
  let nodes: Node[];
  let nextPort = 4100;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'node-'));
    cloud = new FakeCloud();
    ports = new InProcessPorts();
    nodes = [];
  });

  afterEach(async () => {
    for (const node of nodes) await node.stop();
    await rm(dir, { recursive: true, force: true });
  });

  /** Creates a node on the shared ports and cloud. */
  const createNode = (
    config: Partial<NodeConfig> = {},
    deps: Partial<NodeDeps> = {},
  ) => {
    const port = nextPort++;
    const node = new Node(
      {
        domain: 'test',
        port,
        identityDir: join(dir, String(port)),
        network: FakeCloud.network(),
        hub: HubRoutes.example()['_options'],
        members: [ClientRoute.example({ treeKey: 'aTree' })],
        reconnectDelayMs: 10,
        retryMs: 50,
        driftCheckMs: 0,
        hubSelfCheckMs: 0,
        ...config,
      },
      {
        createPortTransport: ports.createPortTransport,
        connectHub: ports.connectHub,
        connectPeer: ports.connectPeer,
        networkManagerOptions: cloud.networkManagerOptions,
        ...deps,
      },
    );
    nodes.push(node);
    return node;
  };

  /** The address of a node's port. */
  const addressOf = (node: Node) => `127.0.0.1:${node['_config'].port}`;

  /** Makes a node the hub and waits until the given nodes follow. */
  const electHub = async (hub: Node, followers: Node[]) => {
    cloud.assignedHub = hub.nodeId!;
    await vi.waitFor(
      () => {
        expect(hub.role).toBe('hub');
        for (const node of followers) {
          expect(node.hubAddress).toBe(addressOf(hub));
        }
      },
      { timeout: 3000 },
    );
  };

  /** The member of a node, as a ClientRoute. */
  const member = (node: Node, treeKey = 'aTree') =>
    node.members.get(treeKey) as ClientRoute;

  // ...........................................................................
  describe('construction', () => {
    it('refuses two members of one route', () => {
      expect(() =>
        createNode({
          members: [new ScriptedMember('x'), new ScriptedMember('x')],
        }),
      ).toThrow('Two members for route x');
      nodes.pop();
    });

    it('has no identity, hub or role before it starts', () => {
      const node = createNode();
      expect(node.nodeId).toBeUndefined();
      expect(node.hubRoutes).toBeUndefined();
      expect(node.hubAddress).toBeUndefined();
      expect(node.role).toBe('unassigned');
      expect(node.isRunning).toBe(false);
      expect([...node.members.keys()]).toEqual(['aTree']);
      expect(node.topology.domain).toBe('test');
      expect(node.networkManager).toBeDefined();
    });

    it('runs without members and with the default network settings', async () => {
      const node = createNode({ members: undefined, network: undefined });
      await node.start();
      expect(node.members.size).toBe(0);
      expect(node.isRunning).toBe(true);
    });
  });

  // ...........................................................................
  describe('start and stop', () => {
    it('opens its port and hub service, and closes both when it stops', async () => {
      const node = createNode({ hub: { ...HubRoutes.example()['_options'], treeKeys: ['aTree'] } });
      const stopped = vi.fn();
      node.on('stopped', stopped);
      await node.start();
      await node.start();

      expect(node.isRunning).toBe(true);
      expect(node.nodeId).toMatch(/.+/);
      expect([...node.hubRoutes!.servers.keys()]).toEqual(['aTree']);
      await expect(
        ports.connectPeer(addressOf(node), {
          treeKey: 'aTree',
          signal: new AbortController().signal,
        }),
      ).resolves.toBeDefined();

      const hub = node.hubRoutes!;
      await node.stop();
      await node.stop();

      expect(stopped).toHaveBeenCalledTimes(1);
      expect(node.isRunning).toBe(false);
      expect(hub.isTornDown).toBe(true);
      await expect(
        ports.connectPeer(addressOf(node), {
          treeKey: 'aTree',
          signal: new AbortController().signal,
        }),
      ).rejects.toThrow('ECONNREFUSED');
    });

    it('starts again after a stop, with the same identity', async () => {
      const node = createNode();
      await node.start();
      const id = node.nodeId;
      await node.stop();
      await node.start();
      expect(node.nodeId).toBe(id);
      expect(node.hubRoutes!.isTornDown).toBe(false);
    });

    it('fails to start when its port cannot open, and tears the hub service down', async () => {
      const node = createNode(
        {},
        {
          createPortTransport: async () => {
            throw new Error('EADDRINUSE');
          },
        },
      );
      await expect(node.start()).rejects.toThrow('EADDRINUSE');
      expect(node.isRunning).toBe(false);
    });

    it('runs with its default timings', async () => {
      const scripted = new ScriptedMember();
      scripted.failStarts = 1;
      const node = createNode({
        members: [scripted],
        reconnectDelayMs: undefined,
        retryMs: undefined,
        driftCheckMs: undefined,
        hubSelfCheckMs: undefined,
      });
      await node.start();
      cloud.assignedHub = node.nodeId!;

      await vi.waitFor(() => expect(scripted.starts).toBe(1), {
        timeout: 4000,
      });
      expect(node['_retryTimers'].size).toBe(1);
      expect(node['_selfCheckTimer']).toBeDefined();
      expect(node['_driftTimer']).toBeDefined();
    });

    it('starts even when its first move fails, logs it, and moves again later', async () => {
      const logger = new BufferedLogger();
      const scripted = new ScriptedMember();
      // The default retry: 3 s.
      const node = createNode({ logger, members: [scripted], retryMs: undefined });
      cloud.assignedHub = 'set-below';
      const getTopology = node.networkManager.getTopology.bind(
        node.networkManager,
      );
      let failFirstMove = false;
      vi.spyOn(node.networkManager, 'getTopology').mockImplementation(() => {
        if (failFirstMove) {
          failFirstMove = false;
          throw new Error('topology unreadable');
        }
        return getTopology();
      });
      const startNetwork = node.networkManager.start.bind(node.networkManager);
      vi.spyOn(node.networkManager, 'start').mockImplementation(async () => {
        await startNetwork();
        failFirstMove = true;
      });

      await node.start();

      expect(node.isRunning).toBe(true);
      expect(logger.byLevel('error')).toContainEqual(
        expect.objectContaining({ message: 'Changing the members failed' }),
      );
      cloud.assignedHub = node.nodeId!;
      await vi.waitFor(() => expect(scripted.starts).toBeGreaterThan(0), {
        timeout: 5000,
      });
    });

    it('drops a move that was queued before it stopped', async () => {
      const scripted = new ScriptedMember();
      const node = createNode({ members: [scripted] });
      await node.start();
      cloud.assignedHub = node.nodeId!;
      await vi.waitFor(() => expect(scripted.starts).toBe(1));
      // A move would start the member again: the hub seems elsewhere.
      node['_hubAddress'] = 'elsewhere:1';
      let release: () => void = () => undefined;
      node['_reconciling'] = new Promise<void>((resolve) => (release = resolve));

      const queued = node['_queueReconcile']();
      const stopping = node.stop();
      release();
      await stopping;
      await queued;

      expect(scripted.starts).toBe(1);
    });

    it('closes its members when it stops, and logs a member that fails to close', async () => {
      const logger = new BufferedLogger();
      const scripted = new ScriptedMember();
      scripted.failClose = true;
      const node = createNode({ logger, members: [scripted] });
      await node.start();

      await node.stop();

      expect(logger.byLevel('error')).toContainEqual(
        expect.objectContaining({ message: 'Member close failed' }),
      );
    });
  });

  // ...........................................................................
  describe('following the hub', () => {
    it('connects its members to itself over loopback when it is the hub', async () => {
      const a = createNode();
      const ready = vi.fn();
      const hubChanged = vi.fn();
      a.on('ready', ready);
      a.on('hub-changed', hubChanged);
      await a.start();

      await electHub(a, [a]);

      await vi.waitFor(() => expect(ready).toHaveBeenCalled());
      expect(hubChanged).toHaveBeenCalledWith({
        previous: undefined,
        current: addressOf(a),
      });
      expect(member(a).client).toBeDefined();
      expect(a.hubRoutes!.server('aTree')!.connectedNodes).toEqual([a.nodeId]);
    });

    it('moves the members of another node to the hub, and refs flow between them', async () => {
      const a = createNode();
      const b = createNode();
      await a.start();
      await b.start();

      await electHub(a, [a, b]);
      await vi.waitFor(() =>
        expect(a.hubRoutes!.server('aTree')!.connectedNodes.sort()).toEqual(
          [a.nodeId!, b.nodeId!].sort(),
        ),
      );

      const got: string[] = [];
      const bSocket = member(b)['_socket'] as unknown as {
        on: (e: string, l: (p: ConnectorPayload) => void) => void;
      };
      bSocket.on('/aTree', (p) => got.push(p.r));
      const aSocket = member(a)['_socket'] as unknown as {
        emit: (e: string, p: unknown) => void;
      };
      aSocket.emit('/aTree', { o: 'a', r: 'ref-1' });

      await vi.waitFor(() => expect(got).toEqual(['ref-1']));
    });

    it('moves every member when the hub moves, and tells the app about roles and hubs', async () => {
      const a = createNode();
      const b = createNode();
      const roles: string[] = [];
      const hubs: unknown[] = [];
      a.on('role-changed', (e) => roles.push(`a:${e.current}`));
      b.on('role-changed', (e) => roles.push(`b:${e.current}`));
      b.on('hub-changed', (e) => hubs.push(e));
      await a.start();
      await b.start();
      await electHub(a, [a, b]);

      await electHub(b, [a, b]);
      await vi.waitFor(() =>
        expect(b.hubRoutes!.server('aTree')!.connectedNodes.sort()).toEqual(
          [a.nodeId!, b.nodeId!].sort(),
        ),
      );

      expect(roles).toContain('a:hub');
      expect(roles).toContain('b:hub');
      expect(roles).toContain('a:client');
      // Before the cloud's choice arrives, a node may elect a hub of its own
      // for a moment: only the last moves are fixed.
      expect(hubs.at(-1)).toEqual({
        previous: addressOf(a),
        current: addressOf(b),
      });
      expect(hubs.at(0)).toEqual(
        expect.objectContaining({ previous: undefined }),
      );
    });

    it('leaves its members where they are while no hub is known', async () => {
      const scripted = new ScriptedMember();
      const node = createNode({ members: [scripted] });
      await node.start();
      cloud.assignedHub = 'a-node-nobody-knows';

      await vi.waitFor(() => expect(node.role).toBe('client'));
      await new Promise((resolve) => setTimeout(resolve, 100));

      expect(node.hubAddress).toBeUndefined();
      expect(scripted.starts).toBe(0);
    });

    it('starts a member again whose start failed, while the hub stays', async () => {
      const logger = new BufferedLogger();
      const scripted = new ScriptedMember();
      scripted.failStarts = 2;
      const ready = vi.fn();
      const node = createNode({ logger, members: [scripted] });
      node.on('ready', ready);
      await node.start();

      await electHub(node, [node]);

      await vi.waitFor(() => expect(scripted.starts).toBe(3));
      // Ready once the last missing member started, on its retry.
      await vi.waitFor(() => expect(ready).toHaveBeenCalledTimes(1));
      expect(logger.byLevel('error')).toHaveLength(2);
      expect(logger.byLevel('info')).toContainEqual(
        expect.objectContaining({ message: 'Member started on retry' }),
      );
    });

    it('is ready only once every failed member started again', async () => {
      const first = new ScriptedMember('aTree');
      const second = new ScriptedMember('bTree');
      first.failStarts = 1;
      second.failStarts = 2;
      const ready = vi.fn();
      // Retries far apart, so the state between two of them can be seen.
      const node = createNode({ members: [first, second], retryMs: 400 });
      node.on('ready', ready);
      await node.start();

      await electHub(node, [node]);

      // The first runs on its retry; the second still does not.
      await vi.waitFor(() => expect(first.starts).toBe(2));
      await vi.waitFor(() => expect(second.starts).toBe(2));
      expect(ready).not.toHaveBeenCalled();

      // The second runs on its next retry: now the node is ready.
      await vi.waitFor(() => expect(second.starts).toBe(3));
      await vi.waitFor(() => expect(ready).toHaveBeenCalledTimes(1));
    });

    it('does not start a member again once the hub moved on', async () => {
      const scripted = new ScriptedMember();
      scripted.failStarts = 1;
      const node = createNode({ members: [scripted], retryMs: 200 });
      await node.start();
      await electHub(node, [node]);
      await vi.waitFor(() => expect(scripted.starts).toBe(1));

      node['_hubAddress'] = 'moved:1';
      await new Promise((resolve) => setTimeout(resolve, 300));

      expect(scripted.starts).toBe(1);
    });

    it('drops a retry that comes due after the node stopped', async () => {
      const scripted = new ScriptedMember();
      scripted.failStarts = 1;
      const node = createNode({ members: [scripted], retryMs: 100 });
      await node.start();
      await electHub(node, [node]);
      await vi.waitFor(() => expect(scripted.starts).toBe(1));
      const timer = [...node['_retryTimers'].values()][0];

      node['_running'] = false;
      // The timer fires as if stop() had not cleared it yet.
      (timer as unknown as { _onTimeout: () => void })._onTimeout();
      node['_running'] = true;
      await node['_reconciling'];

      expect(scripted.starts).toBe(1);
    });

    it('skips a queued retry when the hub moved before it ran', async () => {
      const scripted = new ScriptedMember();
      scripted.failStarts = 1;
      const node = createNode({ members: [scripted], retryMs: 50 });
      await node.start();
      await electHub(node, [node]);
      await vi.waitFor(() => expect(scripted.starts).toBe(1));

      // Hold the queue so the retry is queued behind something that moves
      // the hub.
      let release: () => void = () => undefined;
      node['_reconciling'] = new Promise<void>((resolve) => (release = resolve));
      await new Promise((resolve) => setTimeout(resolve, 100));
      node['_hubAddress'] = 'moved:1';
      release();
      await new Promise((resolve) => setTimeout(resolve, 20));

      expect(scripted.starts).toBe(1);
    });

    it('logs a member that fails to stop, and still moves it', async () => {
      const logger = new BufferedLogger();
      const scripted = new ScriptedMember();
      scripted.failStop = true;
      const a = createNode({ logger, members: [scripted] });
      const b = createNode();
      await a.start();
      await b.start();
      await electHub(a, [a]);

      await electHub(b, [a]);

      expect(logger.byLevel('error')).toContainEqual(
        expect.objectContaining({ message: 'Member stop failed' }),
      );
      expect(scripted.contexts.at(-1)!.hubAddress).toBe(addressOf(b));
    });

    it('stops members still connecting to a hub that moved on, and follows the new one', async () => {
      const logger = new BufferedLogger();
      const a = createNode();
      const b = createNode();
      let stuckOn = '';
      const c = createNode(
        { logger },
        {
          connectHub: (address, options) =>
            address === stuckOn
              ? new Promise((_resolve, reject) =>
                  options.signal.addEventListener('abort', () =>
                    reject(new Error('aborted')),
                  ),
                )
              : ports.connectHub(address, options),
        },
      );
      await a.start();
      await b.start();
      await c.start();
      await electHub(b, [a, b, c]);
      // From now on, connecting to A never completes on its own.
      stuckOn = addressOf(a);
      await electHub(a, [a, b, c]);
      await vi.waitFor(() => expect(c['_movingTo']).toBe(addressOf(a)));

      await electHub(b, [a, b, c]);

      await vi.waitFor(() =>
        expect(b.hubRoutes!.server('aTree')!.connectedNodes).toContain(
          c.nodeId,
        ),
      );
      expect(logger.byLevel('info')).toContainEqual(
        expect.objectContaining({ message: 'The hub moved again during a move' }),
      );
    });

    it('moves again when the hub changed silently during a move', async () => {
      const other = createNode();
      await other.start();
      const scripted = new ScriptedMember();
      const node = createNode({ members: [scripted] });
      const realTopology = node.networkManager.getTopology.bind(
        node.networkManager,
      );
      let silentlyElsewhere = false;
      vi.spyOn(node.networkManager, 'getTopology').mockImplementation(() =>
        silentlyElsewhere
          ? {
              ...realTopology(),
              myRole: 'client',
              hubAddress: addressOf(other),
            }
          : realTopology(),
      );
      const start = scripted.start.bind(scripted);
      vi.spyOn(scripted, 'start').mockImplementation(async (context) => {
        await start(context);
        // The election settles elsewhere while the member starts — and no
        // event says so.
        silentlyElsewhere = true;
      });
      await node.start();
      cloud.assignedHub = node.nodeId!;

      await vi.waitFor(() =>
        expect(scripted.contexts.at(-1)?.hubAddress).toBe(addressOf(other)),
      );
    });

    it('moves again when the hub changed silently while a member was being added', async () => {
      const other = createNode();
      await other.start();
      const node = createNode({ members: [] });
      await node.start();
      await electHub(node, [node]);
      const realTopology = node.networkManager.getTopology.bind(
        node.networkManager,
      );
      let silentlyElsewhere = false;
      vi.spyOn(node.networkManager, 'getTopology').mockImplementation(() =>
        silentlyElsewhere
          ? { ...realTopology(), myRole: 'client', hubAddress: addressOf(other) }
          : realTopology(),
      );
      const added = new ScriptedMember('addedTree');
      const start = added.start.bind(added);
      vi.spyOn(added, 'start').mockImplementation(async (context) => {
        await start(context);
        silentlyElsewhere = true;
      });

      await node.addMember(added);

      await vi.waitFor(() =>
        expect(added.contexts.at(-1)?.hubAddress).toBe(addressOf(other)),
      );
    });

    it('moves members a missed event left behind, on its drift check', async () => {
      const logger = new BufferedLogger();
      const node = createNode({ logger, driftCheckMs: 30 });
      await node.start();
      await electHub(node, [node]);

      node['_hubAddress'] = 'stale:1';
      await vi.waitFor(() => expect(node.hubAddress).toBe(addressOf(node)));

      expect(logger.byLevel('warn')).toContainEqual(
        expect.objectContaining({ message: 'Members drifted from the hub' }),
      );
    });

    it('gives each member its route, identity, hub and logger', async () => {
      const logger = new BufferedLogger();
      const scripted = new ScriptedMember('bRoute');
      const node = createNode({ logger, members: [scripted] });
      await node.start();
      await electHub(node, [node]);
      await vi.waitFor(() =>
        expect(scripted.contexts.length).toBeGreaterThan(0),
      );

      const context = scripted.contexts.at(-1)!;
      expect(context.treeKey).toBe('bRoute');
      expect(context.route.flat).toBe('/bRoute');
      expect(context.nodeId).toBe(node.nodeId);
      expect(context.hubAddress).toBe(addressOf(node));
      expect(context.logger).toBe(logger);
      const socket = await context.connectHub(new AbortController().signal);
      expect(socket).toBeDefined();
      expect(ports.log.at(-1)!.handshake).toEqual({ treeKeys: ['bRoute'] });
    });

    it('refuses a hub connection on a node that opens none', async () => {
      // A member that dials its hub on its own needs no connectHub; one that
      // asks the node anyway gets a clear refusal.
      const scripted = new ScriptedMember('bRoute');
      const node = createNode(
        { members: [scripted] },
        { connectHub: undefined },
      );
      await node.start();
      await electHub(node, [node]);
      await vi.waitFor(() =>
        expect(scripted.contexts.length).toBeGreaterThan(0),
      );

      await expect(
        scripted.contexts.at(-1)!.connectHub(new AbortController().signal),
      ).rejects.toThrow('This node opens no hub connections (connectHub)');
    });
  });

  // ...........................................................................
  describe('alone', () => {
    it('acts as its own hub when it knows no peer and no hub for aloneHubMs', async () => {
      const logger = new BufferedLogger();
      const scripted = new ScriptedMember();
      const node = createNode({ logger, members: [scripted], aloneHubMs: 100 });
      await node.start();
      expect(node.role).not.toBe('hub');

      await vi.waitFor(() => expect(node.hubAddress).toBe(addressOf(node)), {
        timeout: 3000,
      });

      expect(node.role).toBe('hub');
      expect(scripted.contexts.at(-1)!.hubAddress).toBe(addressOf(node));
      expect(logger.byLevel('info')).toContainEqual(
        expect.objectContaining({
          message: 'No peer and no hub: acting as its own hub',
        }),
      );
      await expect(
        ports.connectHub(addressOf(node), {
          treeKey: 'aTree',
          signal: new AbortController().signal,
        }),
      ).resolves.toBeDefined();
    });

    it('stops acting as its own hub as soon as a peer appears', async () => {
      const a = createNode({ members: [], aloneHubMs: 100 });
      await a.start();
      await vi.waitFor(() => expect(a.role).toBe('hub'));

      const b = createNode({ members: [] });
      await b.start();

      await vi.waitFor(() => expect(a.role).not.toBe('hub'));
    });

    it('never acts alone while it knows a peer', async () => {
      const a = createNode({ members: [], aloneHubMs: 400 });
      const b = createNode({ members: [], aloneHubMs: 400 });
      await a.start();
      await b.start();
      await vi.waitFor(() =>
        expect(Object.keys(a.topology.nodes)).toHaveLength(2),
      );

      await new Promise((resolve) => setTimeout(resolve, 600));

      expect(a.role).not.toBe('hub');
      expect(a.hubAddress).toBeUndefined();
    });

    it('never acts alone with aloneHubMs 0', async () => {
      const node = createNode({ members: [], aloneHubMs: 0 });
      await node.start();

      await new Promise((resolve) => setTimeout(resolve, 100));

      expect(node.role).not.toBe('hub');
    });
  });

  // ...........................................................................
  describe('closing and opening its port', () => {
    it('drops off the network and comes back, with a fresh hub service', async () => {
      const node = createNode();
      await node.start();
      const firstHub = node.hubRoutes!;
      const signal = new AbortController().signal;
      expect(node.isPortOpen).toBe(true);

      await node.closePort();
      await node.closePort();

      expect(node.isPortOpen).toBe(false);
      expect(firstHub.isTornDown).toBe(true);
      await expect(
        ports.connectPeer(addressOf(node), { treeKey: 'aTree', signal }),
      ).rejects.toThrow('ECONNREFUSED');

      await node.openPort();
      await node.openPort();

      expect(node.isPortOpen).toBe(true);
      expect(node.hubRoutes).not.toBe(firstHub);
      await expect(
        ports.connectPeer(addressOf(node), { treeKey: 'aTree', signal }),
      ).resolves.toBeDefined();
    });

    it('stops with its port closed', async () => {
      const node = createNode();
      await node.start();
      await node.closePort();

      await node.stop();

      expect(node.isRunning).toBe(false);
    });

    it('neither closes nor opens a port while it is not running', async () => {
      const node = createNode();
      await node.closePort();
      await node.openPort();
      expect(node.isPortOpen).toBe(false);
    });
  });

  // ...........................................................................
  describe('members added and removed at runtime', () => {
    it('starts a member added while it runs on the current hub', async () => {
      const node = createNode({ members: [] });
      await node.start();
      await electHub(node, [node]);
      const added = new ScriptedMember('lateTree');

      await node.addMember(added);

      expect(added.contexts.at(-1)!.hubAddress).toBe(addressOf(node));
      expect(node.members.get('lateTree')).toBe(added);
    });

    it('starts a member added before the node started with its first move', async () => {
      const node = createNode({ members: [] });
      const added = new ScriptedMember('earlyTree');
      await node.addMember(added);
      expect(added.starts).toBe(0);

      await node.start();
      await electHub(node, [node]);

      await vi.waitFor(() => expect(added.starts).toBe(1));
    });

    it('starts a member added during a move once — the move starts it', async () => {
      // An application adds its routes one after the other; a move that runs in
      // between starts the new one, and a second start only stopped it and
      // spawned it again.
      const primary = new ScriptedMember('primary');
      const node = createNode({ members: [primary] });
      await node.start();
      await electHub(node, [node]);
      await vi.waitFor(() => expect(primary.starts).toBe(1));

      // The next move is held in the primary's start ...
      let release!: () => void;
      primary.hold = new Promise<void>((resolve) => (release = resolve));
      const other = createNode({ members: [] });
      await other.start();
      await electHub(other, [other, node]);
      await vi.waitFor(() => expect(primary.starts).toBe(2));

      // ... when the next route is added.
      const added = new ScriptedMember('addedTree');
      const adding = node.addMember(added);
      release();
      await adding;

      expect(added.starts).toBe(1);
      expect(added.contexts[0].hubAddress).toBe(addressOf(other));
    });

    it('refuses a second member for a route', async () => {
      const node = createNode();
      await expect(node.addMember(new ScriptedMember('aTree'))).rejects.toThrow(
        'Two members for route aTree',
      );
    });

    it('closes a removed member and stops serving its route', async () => {
      const scripted = new ScriptedMember('bTree');
      const close = vi.spyOn(scripted, 'close');
      const node = createNode({ members: [scripted] });
      await node.start();

      expect(await node.removeMember('bTree')).toBe(true);
      expect(await node.removeMember('bTree')).toBe(false);

      expect(close).toHaveBeenCalledTimes(1);
      expect(node.members.has('bTree')).toBe(false);
      await expect(
        ports.connectPeer(addressOf(node), {
          treeKey: 'bTree',
          signal: new AbortController().signal,
        }),
      ).resolves.toBeDefined();
      expect(scripted.served).toEqual([]);
    });

    it('cancels the retry of a removed member, and logs a failing close', async () => {
      const logger = new BufferedLogger();
      const scripted = new ScriptedMember();
      scripted.failStarts = 5;
      scripted.failClose = true;
      const node = createNode({ logger, members: [scripted], retryMs: 100 });
      await node.start();
      await electHub(node, [node]);
      await vi.waitFor(() => expect(scripted.starts).toBe(1));

      await node.removeMember('aTree');
      await new Promise((resolve) => setTimeout(resolve, 250));

      expect(scripted.starts).toBe(1);
      expect(logger.byLevel('error')).toContainEqual(
        expect.objectContaining({ message: 'Member close failed' }),
      );
    });

    it('keeps changing members after a change failed', async () => {
      const logger = new BufferedLogger();
      const node = createNode({ logger, members: [] });
      await node.start();

      await expect(
        node['_serializeMove'](async () => {
          throw new Error('broken change');
        }),
      ).rejects.toThrow('broken change');
      const added = new ScriptedMember('afterTree');
      await node.addMember(added);

      expect(node.members.has('afterTree')).toBe(true);
      expect(logger.byLevel('error')).toContainEqual(
        expect.objectContaining({ message: 'Changing the members failed' }),
      );
    });
  });

  // ...........................................................................
  describe('its port', () => {
    it('takes route clients only while it is hub, and peers in every role', async () => {
      const a = createNode();
      const b = createNode();
      await a.start();
      await b.start();
      await electHub(a, [a, b]);
      const signal = new AbortController().signal;

      await expect(
        ports.connectHub(addressOf(b), { treeKey: 'aTree', signal }),
      ).rejects.toThrow('refused');
      await expect(
        ports.connectPeer(addressOf(b), { treeKey: 'aTree', signal }),
      ).resolves.toBeDefined();
      await expect(
        ports.connectHub(addressOf(a), { treeKey: 'aTree', signal }),
      ).resolves.toBeDefined();
    });

    it('disconnects a route client a transport without a gate let through', async () => {
      let handler: (s: SocketLike, h: PortHandshake) => void = () => undefined;
      const transport: PortTransport = {
        accept: () => undefined,
        onConnection: (h) => (handler = h),
        close: async () => undefined,
      };
      const node = createNode({}, { createPortTransport: async () => transport });
      await node.start();
      const [serverSide] = createSocketPair();
      serverSide.connect();

      handler(serverSide, { treeKeys: ['aTree'] });

      expect(serverSide.connected).toBe(false);
    });

    it('hands a peer to the member of its route', async () => {
      const node = createNode();
      await node.start();

      await ports.connectPeer(addressOf(node), {
        treeKey: 'aTree',
        signal: new AbortController().signal,
      });

      await vi.waitFor(() =>
        expect(member(node).peerServer?.peerCount).toBe(1),
      );
    });

    it('disconnects a peer of a route it does not take part in, or that names none', async () => {
      let handler: (s: SocketLike, h: PortHandshake) => void = () => undefined;
      const node = createNode(
        {},
        {
          createPortTransport: async () => ({
            accept: () => undefined,
            onConnection: (h) => (handler = h),
            close: async () => undefined,
          }),
        },
      );
      await node.start();
      const [unknownRoute] = createSocketPair();
      const [noRoute] = createSocketPair();
      unknownRoute.connect();
      noRoute.connect();

      handler(unknownRoute, { treeKeys: ['otherTree'], peerRead: true });
      handler(noRoute, { peerRead: true });

      expect(unknownRoute.connected).toBe(false);
      expect(noRoute.connected).toBe(false);
    });

    it('disconnects a peer its member fails to serve, and logs it', async () => {
      const logger = new BufferedLogger();
      const scripted = new ScriptedMember();
      scripted.failServe = true;
      let handler: (s: SocketLike, h: PortHandshake) => void = () => undefined;
      const node = createNode(
        { logger, members: [scripted] },
        {
          createPortTransport: async () => ({
            accept: () => undefined,
            onConnection: (h) => (handler = h),
            close: async () => undefined,
          }),
        },
      );
      await node.start();
      const [serverSide] = createSocketPair();
      serverSide.connect();

      handler(serverSide, { treeKeys: ['aTree'], peerRead: true });

      await vi.waitFor(() => expect(serverSide.connected).toBe(false));
      expect(logger.byLevel('error')).toContainEqual(
        expect.objectContaining({ message: 'Serving a peer failed' }),
      );
    });

    it('disconnects a route client the hub fails to add, and logs it', async () => {
      const logger = new BufferedLogger();
      const node = createNode({
        logger,
        members: [],
        hub: {
          createStores: async () => {
            throw new Error('disk full');
          },
        },
      });
      await node.start();
      await electHub(node, []);

      await expect(
        ports.connectHub(addressOf(node), {
          treeKey: 'aTree',
          signal: new AbortController().signal,
        }),
      ).resolves.toBeDefined();

      await vi.waitFor(() =>
        expect(logger.byLevel('error')).toContainEqual(
          expect.objectContaining({ message: 'Adding a route client failed' }),
        ),
      );
    });
  });

  // ...........................................................................
  describe('peer reads', () => {
    it('lets members resolve sources through the network, never itself or the hub', async () => {
      const scripted = new ScriptedMember();
      const a = createNode({ peerReads: { timeoutMs: 100 } });
      const b = createNode({ peerReads: { timeoutMs: 100 } });
      const c = createNode({ members: [scripted], peerReads: { timeoutMs: 100 } });
      await a.start();
      await b.start();
      await c.start();
      await electHub(a, [a, b, c]);
      await vi.waitFor(() =>
        expect(scripted.contexts.length).toBeGreaterThan(0),
      );
      await vi.waitFor(() =>
        expect(c.networkManager.resolvePeerAddress(b.nodeId!)).not.toBeNull(),
      );
      const peerReads = scripted.contexts.at(-1)!.peerReads!;
      const signal = new AbortController().signal;

      expect(peerReads.bounds).toEqual({ timeoutMs: 100 });
      expect(peerReads.resolve(c.nodeId!)).toBeUndefined();
      expect(peerReads.resolve(a.nodeId!)).toBeUndefined();
      expect(peerReads.resolve('unknown')).toBeUndefined();
      expect(peerReads.resolve(b.nodeId!)).toBe(addressOf(b));
      expect(peerReads.siteNodes()).toEqual([b.nodeId!]);
      expect(await peerReads.connect('unknown', signal)).toBeUndefined();
      expect(await peerReads.connect(b.nodeId!, signal)).toBeDefined();
      expect(ports.log.at(-1)!.handshake).toEqual({
        treeKeys: ['aTree'],
        peerRead: true,
      });
    });

    it('gives members no peer reads without bounds or without a way to reach peers', async () => {
      const noBounds = new ScriptedMember();
      const noConnect = new ScriptedMember();
      const a = createNode({ members: [noBounds] });
      const b = createNode(
        { members: [noConnect], peerReads: { timeoutMs: 100 } },
        { connectPeer: undefined },
      );
      await a.start();
      await b.start();
      await electHub(a, [a, b]);
      await vi.waitFor(() => {
        expect(noBounds.contexts.length).toBeGreaterThan(0);
        expect(noConnect.contexts.length).toBeGreaterThan(0);
      });

      expect(noBounds.contexts.at(-1)!.peerReads).toBeUndefined();
      expect(noConnect.contexts.at(-1)!.peerReads).toBeUndefined();
    });
  });

  // ...........................................................................
  describe('hub self-check', () => {
    it('stays hub while another node is connected', async () => {
      const a = createNode({ hubSelfCheckMs: 100 });
      const b = createNode();
      await a.start();
      await b.start();
      await electHub(a, [a, b]);

      await new Promise((resolve) => setTimeout(resolve, 350));

      expect(a.role).toBe('hub');
      expect(a.networkManager.isExcludedFromElection(a.nodeId!)).toBe(false);
    });

    it('stays hub when it is alone', async () => {
      const a = createNode({ hubSelfCheckMs: 50 });
      await a.start();
      await electHub(a, [a]);

      await new Promise((resolve) => setTimeout(resolve, 200));

      expect(a.role).toBe('hub');
    });

    it('steps down when no other node reached it, and hands the hub to a reachable peer', async () => {
      const logger = new BufferedLogger();
      const a = createNode({ logger, hubSelfCheckMs: 100 });
      const b = createNode(
        {},
        {
          connectHub: async () => {
            throw new Error('firewall');
          },
        },
      );
      await a.start();
      await b.start();
      cloud.assignedHub = a.nodeId!;
      await vi.waitFor(() => expect(a.role).toBe('hub'));
      await vi.waitFor(() =>
        expect(Object.keys(a.topology.nodes)).toHaveLength(2),
      );
      await a.networkManager.getProbeScheduler().runOnce();

      await vi.waitFor(
        () =>
          expect(logger.byLevel('info')).toContainEqual(
            expect.objectContaining({ message: 'Handing the hub on' }),
          ),
        { timeout: 2000 },
      );

      expect(a.networkManager.isExcludedFromElection(a.nodeId!)).toBe(true);
      expect(a.topology.hubNodeId).toBe(b.nodeId);
    });

    it('hands the hub to the longest-running of several reachable peers', async () => {
      const a = createNode({ hubSelfCheckMs: 150 });
      const unreachable = { connectHub: async () => Promise.reject(new Error('firewall')) };
      const b = createNode({}, unreachable);
      const c = createNode({}, unreachable);
      await a.start();
      await b.start();
      await new Promise((resolve) => setTimeout(resolve, 20));
      await c.start();
      cloud.assignedHub = a.nodeId!;
      await vi.waitFor(() =>
        expect(Object.keys(a.topology.nodes)).toHaveLength(3),
      );
      await a.networkManager.getProbeScheduler().runOnce();

      await vi.waitFor(
        () => expect(a.topology.hubNodeId).not.toBe(a.nodeId),
        { timeout: 2000 },
      );

      const startedAt = (n: Node) => a.topology.nodes[n.nodeId!]!.startedAt;
      const earliest = [b, c].sort((x, y) => startedAt(x) - startedAt(y))[0];
      expect(a.topology.hubNodeId).toBe(earliest.nodeId);
    });

    it('steps down without a successor when no peer was reachable', async () => {
      const logger = new BufferedLogger();
      const a = createNode({ logger, hubSelfCheckMs: 100 });
      const b = createNode(
        {},
        {
          connectHub: async () => {
            throw new Error('firewall');
          },
        },
      );
      await a.start();
      await b.start();
      cloud.assignedHub = a.nodeId!;
      await vi.waitFor(() =>
        expect(Object.keys(a.topology.nodes)).toHaveLength(2),
      );

      await vi.waitFor(
        () =>
          expect(logger.byLevel('warn')).toContainEqual(
            expect.objectContaining({
              message: 'No reachable peer to hand the hub to',
            }),
          ),
        { timeout: 2000 },
      );
    });
  });

  // ...........................................................................
  describe('sync groups', () => {
    const alice = { user: 'alice' };
    const bob = { user: 'bob' };

    /** A member of a sync group over in-memory stores. */
    const groupMember = (subject: Json, syncGroupId = 'groupA') =>
      ClientRoute.example({
        treeKey: 'aTree',
        syncGroup: { syncGroupId, subject },
      });

    /** Allows the subjects named in `allowed`; refuses the others. */
    const allowing = (allowed: Set<string>) =>
      vi.fn(
        (subject: Json): boolean | PortVerdict =>
          allowed.has(subject.user as string) || {
            allowed: false,
            reason: 'revoked',
          },
      );

    /** A hub on a transport that lets every connection through. */
    const ungatedHub = async (config: Partial<NodeConfig>) => {
      let handler: (s: SocketLike, h: PortHandshake) => void = () => undefined;
      const node = createNode(
        { members: [], ...config },
        {
          createPortTransport: async () => ({
            accept: () => undefined,
            onConnection: (h) => (handler = h),
            close: async () => undefined,
          }),
        },
      );
      await node.start();
      await electHub(node, []);
      /** Lets a connection arrive; records the refusals it is sent. */
      const arrive = (handshake: PortHandshake, { connected = true } = {}) => {
        const [serverSide, clientSide] = createSocketPair();
        if (connected) {
          serverSide.connect();
          clientSide.connect();
        }
        const refusals: SyncGroupRefusal[] = [];
        clientSide.on(syncGroupEvents.refused, (r: SyncGroupRefusal) =>
          refusals.push(r),
        );
        handler(serverSide, handshake);
        return { serverSide, refusals };
      };
      return { node, arrive };
    };

    it('connects each member to the server of its sync group, with its subject', async () => {
      const authorizeSubscription = vi.fn(async () => true);
      const hub = createNode({
        syncGroups: syncGroupMode(authorizeSubscription),
        members: [groupMember(alice)],
      });
      const other = createNode({
        members: [groupMember(bob), groupMember(bob, 'groupB')],
      });
      await hub.start();
      await other.start();
      await electHub(hub, [hub, other]);

      const routes = hub.hubRoutes!;
      await vi.waitFor(() => {
        expect(routes.server('aTree', 'groupA')?.clients.size).toBe(2);
        expect(routes.server('aTree', 'groupB')?.clients.size).toBe(1);
      });
      expect(routes.servers.size).toBe(0);
      expect(hub.subscriptionCount).toBe(3);
      expect([...other.members.keys()]).toEqual([
        Node.memberKey('aTree', 'groupA'),
        Node.memberKey('aTree', 'groupB'),
      ]);
      expect(
        new Set(authorizeSubscription.mock.calls.map((c) => JSON.stringify(c))),
      ).toEqual(
        new Set([
          JSON.stringify([alice, 'groupA', 'aTree']),
          JSON.stringify([bob, 'groupA', 'aTree']),
          JSON.stringify([bob, 'groupB', 'aTree']),
        ]),
      );
      expect(
        ports.log.find((e) => e.handshake.syncGroupId === 'groupB')!.handshake,
      ).toEqual({ treeKeys: ['aTree'], syncGroupId: 'groupB', subject: bob });
    });

    it('gives a member of a sync group its sync group and subject, for its hub and its peers', async () => {
      const syncGroup = { syncGroupId: 'groupA', subject: alice };
      const scripted = new ScriptedMember('aTree', syncGroup);
      const syncGroups = syncGroupMode(() => true);
      const a = createNode({ syncGroups, peerReads: { timeoutMs: 100 } });
      const b = createNode({ peerReads: { timeoutMs: 100 } });
      const c = createNode({
        members: [scripted],
        peerReads: { timeoutMs: 100 },
      });
      await a.start();
      await b.start();
      await c.start();
      await electHub(a, [a, b, c]);
      await vi.waitFor(() =>
        expect(scripted.contexts.length).toBeGreaterThan(0),
      );
      await vi.waitFor(() =>
        expect(c.networkManager.resolvePeerAddress(b.nodeId!)).not.toBeNull(),
      );
      const context = scripted.contexts.at(-1)!;
      const signal = new AbortController().signal;

      expect([context.syncGroupId, context.subject]).toEqual(['groupA', alice]);
      await context.connectHub(signal);
      expect(ports.log.at(-1)!).toEqual({
        port: a['_config'].port,
        handshake: {
          treeKeys: ['aTree'],
          syncGroupId: 'groupA',
          subject: alice,
        },
        ok: true,
      });
      await context.peerReads!.connect(b.nodeId!, signal);
      expect(ports.log.at(-1)!.handshake).toEqual({
        treeKeys: ['aTree'],
        peerRead: true,
        syncGroupId: 'groupA',
      });
    });

    it('hands a peer that names a sync group to the member of that sync group', async () => {
      const node = createNode({
        members: [
          ClientRoute.example({ treeKey: 'aTree' }),
          groupMember(alice),
        ],
      });
      await node.start();

      await ports.connectPeer(addressOf(node), {
        treeKey: 'aTree',
        signal: new AbortController().signal,
        syncGroupId: 'groupA',
      });

      const inGroup = node.members.get(
        Node.memberKey('aTree', 'groupA'),
      ) as ClientRoute;
      await vi.waitFor(() => expect(inGroup.peerServer?.peerCount).toBe(1));
      expect(member(node).peerServer).toBeUndefined();
    });

    it('refuses a hub connection in its handshake, with the reason', async () => {
      const logger = new BufferedLogger();
      const authorizeSubscription = vi.fn(
        (subject: Json): boolean | PortVerdict | Promise<PortVerdict> => {
          switch (subject.user) {
            case 'alice':
              return true;
            case 'carol':
              return Promise.resolve({ allowed: true });
            case 'bob':
              return { allowed: false, reason: 'not in groupA' };
            case 'mallory':
              throw new Error('directory down');
            default:
              return false;
          }
        },
      );
      const node = createNode({
        logger,
        members: [],
        syncGroups: syncGroupMode(authorizeSubscription),
      });
      await node.start();
      await electHub(node, []);
      const address = addressOf(node);
      const group = { syncGroupId: 'groupA' };

      for (const [handshake, refusal] of [
        [{ treeKeys: ['aTree'] }, 'a hub connection must name a sync group'],
        [
          { treeKeys: ['aTree'], ...group },
          'a hub connection must name a subject',
        ],
        [
          { treeKeys: ['aTree', 'bTree'], ...group, subject: alice },
          'a sync group connection names exactly one route',
        ],
        [{ treeKeys: ['aTree'], ...group, subject: bob }, 'not in groupA'],
        [
          { treeKeys: ['aTree'], ...group, subject: { user: 'eve' } },
          'subscription refused',
        ],
        [
          { treeKeys: ['aTree'], ...group, subject: { user: 'mallory' } },
          'subscription check failed',
        ],
      ] as [PortHandshake, string][]) {
        // A transport with acceptVerdicts refuses the subscription itself.
        await expect(ports.connect(address, handshake)).rejects.toEqual(
          new SubscriptionRefusedError(refusal),
        );
      }
      for (const subject of [alice, { user: 'carol' }]) {
        await expect(
          ports.connect(address, { treeKeys: ['aTree'], ...group, subject }),
        ).resolves.toBeDefined();
      }
      // Peers are not checked.
      await expect(
        ports.connect(address, { treeKeys: ['aTree'], peerRead: true }),
      ).resolves.toBeDefined();
      expect(logger.byLevel('error')).toContainEqual(
        expect.objectContaining({
          message: 'Checking a subscription failed',
          data: { syncGroupId: 'groupA' },
        }),
      );
    });

    it('refuses a hub connection that names a sync group while sync groups are off', async () => {
      const node = createNode({ members: [] });
      await node.start();
      await electHub(node, []);
      const address = addressOf(node);

      await expect(
        ports.connect(address, {
          treeKeys: ['aTree'],
          syncGroupId: 'groupA',
          subject: alice,
        }),
      ).rejects.toEqual(
        new SubscriptionRefusedError('sync groups are not enabled'),
      );
      await expect(
        ports.connect(address, { treeKeys: ['aTree'] }),
      ).resolves.toBeDefined();
      expect(node.hubRoutes!.syncGroupIds).toEqual([]);
    });

    it('decides again when a connection arrives, and sends a refusal before it disconnects', async () => {
      const { node, arrive } = await ungatedHub({
        syncGroups: syncGroupMode(allowing(new Set(['alice']))),
      });

      const refusedLater = arrive({
        treeKeys: ['aTree'],
        syncGroupId: 'groupA',
        subject: bob,
      });
      const noSubject = arrive({ syncGroupId: 'groupA' });
      const noGroup = arrive({ treeKeys: ['aTree'] });

      // Decided at once, without waiting for anybody.
      expect(noSubject.serverSide.connected).toBe(false);
      expect(noSubject.refusals).toEqual([
        {
          reason: 'a hub connection must name a subject',
          syncGroupId: 'groupA',
        },
      ]);
      expect(noGroup.refusals).toEqual([
        { reason: 'a hub connection must name a sync group', treeKey: 'aTree' },
      ]);
      await vi.waitFor(() =>
        expect(refusedLater.serverSide.connected).toBe(false),
      );
      expect(refusedLater.refusals).toEqual([
        { reason: 'revoked', syncGroupId: 'groupA', treeKey: 'aTree' },
      ]);
      expect(node.hubRoutes!.syncGroupIds).toEqual([]);
    });

    it('refuses a connection that names a sync group on arrival while sync groups are off', async () => {
      const { arrive } = await ungatedHub({});

      const arrived = arrive({ treeKeys: ['aTree'], syncGroupId: 'groupA' });

      expect(arrived.serverSide.connected).toBe(false);
      expect(arrived.refusals).toEqual([
        {
          reason: 'sync groups are not enabled',
          syncGroupId: 'groupA',
          treeKey: 'aTree',
        },
      ]);
    });

    it('keeps an accepted connection until it disconnects', async () => {
      const { node, arrive } = await ungatedHub({
        syncGroups: syncGroupMode(allowing(new Set(['alice']))),
      });

      const accepted = arrive({
        treeKeys: ['aTree'],
        syncGroupId: 'groupA',
        subject: alice,
      });

      await vi.waitFor(() =>
        expect(node.hubRoutes!.server('aTree', 'groupA')?.clients.size).toBe(1),
      );
      expect(node.subscriptionCount).toBe(1);
      expect(accepted.refusals).toEqual([]);

      accepted.serverSide.disconnect();
      expect(node.subscriptionCount).toBe(0);
    });

    it('keeps no connection of a sync group the hub fails to add', async () => {
      const logger = new BufferedLogger();
      const node = createNode({
        logger,
        members: [],
        syncGroups: syncGroupMode(
          () => true,
          async () => {
            throw new Error('disk full');
          },
        ),
      });
      await node.start();
      await electHub(node, []);

      await ports.connect(addressOf(node), {
        treeKeys: ['aTree'],
        syncGroupId: 'groupA',
        subject: alice,
      });

      await vi.waitFor(() =>
        expect(logger.byLevel('error')).toContainEqual(
          expect.objectContaining({ message: 'Adding a route client failed' }),
        ),
      );
      expect(node.subscriptionCount).toBe(0);
    });

    it('rechecks every subscription at once, and cuts them in the order they were kept', async () => {
      let rechecking = false;
      const rechecks: ((verdict: PortVerdict) => void)[] = [];
      const { node, arrive } = await ungatedHub({
        syncGroups: {
          createStores: groupStores,
          authorizeSubscription: () =>
            !rechecking ||
            new Promise<PortVerdict>((resolve) => rechecks.push(resolve)),
        },
      });
      const group = { treeKeys: ['aTree'], syncGroupId: 'groupA' };
      arrive({ ...group, subject: alice });
      arrive({ ...group, subject: bob });
      await vi.waitFor(() =>
        expect(node.hubRoutes!.server('aTree', 'groupA')?.clients.size).toBe(2),
      );

      rechecking = true;
      const cuts = node.recheckSubscriptions();
      // Both are asked before either answers.
      await vi.waitFor(() => expect(rechecks).toHaveLength(2));
      rechecks[1]({ allowed: false, reason: 'second' });
      rechecks[0]({ allowed: false, reason: 'first' });

      expect(
        (await cuts).map(({ subject, reason }) => [subject, reason]),
      ).toEqual([
        [alice, 'first'],
        [bob, 'second'],
      ]);
      expect(node.hubRoutes!.server('aTree', 'groupA')!.clients.size).toBe(0);
    });

    describe('a connection while it is set up', () => {
      /** A promise the test settles. */
      const deferred = <T>() => {
        let resolve!: (value: T) => void;
        const promise = new Promise<T>((r) => (resolve = r));
        return { promise, resolve };
      };

      /** Lets every pending callback run. */
      const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

      /** A hub whose servers get their stores only once `stores` settles. */
      const slowStoresHub = async (allowed: Set<string>) => {
        const stores = deferred<void>();
        const createStores = vi.fn(async () => {
          await stores.promise;
          return groupStores('aTree', 'groupA');
        });
        const hub = await ungatedHub({
          syncGroups: syncGroupMode(allowing(allowed), createStores),
        });
        const removeSocket = vi.spyOn(hub.node.hubRoutes!, 'removeSocket');
        return { ...hub, stores, createStores, removeSocket };
      };

      it('is cut by a recheck while its arrival is checked, and never served', async () => {
        let rechecking = false;
        const arrivals: ((verdict: boolean | PortVerdict) => void)[] = [];
        const authorizeSubscription = vi.fn(
          (): PortVerdict | Promise<boolean | PortVerdict> =>
            rechecking
              ? { allowed: false, reason: 'revoked' }
              : new Promise((resolve) => arrivals.push(resolve)),
        );
        const { node, arrive } = await ungatedHub({
          syncGroups: syncGroupMode(authorizeSubscription),
        });
        const addSocket = vi.spyOn(node.hubRoutes!, 'addSocket');
        const group = { treeKeys: ['aTree'], syncGroupId: 'groupA' };
        const allowedLater = arrive({ ...group, subject: alice });
        const refusedLater = arrive({ ...group, subject: bob });
        expect(node.subscriptionCount).toBe(2);

        rechecking = true;
        const cut = { syncGroupId: 'groupA', treeKey: 'aTree' };
        expect(await node.recheckSubscriptions()).toEqual([
          { ...cut, subject: alice, reason: 'revoked' },
          { ...cut, subject: bob, reason: 'revoked' },
        ]);
        arrivals[0](true);
        arrivals[1]({ allowed: false, reason: 'not now' });
        await settle();

        expect(addSocket).not.toHaveBeenCalled();
        expect(node.subscriptionCount).toBe(0);
        for (const { serverSide, refusals } of [allowedLater, refusedLater]) {
          expect(serverSide.connected).toBe(false);
          expect(refusals).toEqual([{ ...cut, reason: 'revoked' }]);
        }
        expect(authorizeSubscription).toHaveBeenCalledWith(
          alice,
          'groupA',
          'aTree',
        );
      });

      it('is cut by a recheck while the hub adds it, and taken off its server', async () => {
        const allowed = new Set(['alice']);
        const { node, arrive, stores, createStores, removeSocket } =
          await slowStoresHub(allowed);
        const arrived = arrive({
          treeKeys: ['aTree'],
          syncGroupId: 'groupA',
          subject: alice,
        });
        await vi.waitFor(() => expect(createStores).toHaveBeenCalled());

        allowed.delete('alice');
        expect(await node.recheckSubscriptions()).toEqual([
          {
            syncGroupId: 'groupA',
            treeKey: 'aTree',
            subject: alice,
            reason: 'revoked',
          },
        ]);
        // Not on a server yet: nothing to take off.
        expect(removeSocket).not.toHaveBeenCalled();
        expect(arrived.serverSide.connected).toBe(false);
        expect(arrived.refusals).toEqual([
          { reason: 'revoked', syncGroupId: 'groupA', treeKey: 'aTree' },
        ]);

        stores.resolve();
        await vi.waitFor(() =>
          expect(removeSocket).toHaveBeenCalledWith(
            arrived.serverSide,
            'aTree',
            'groupA',
          ),
        );
        expect(node.hubRoutes!.server('aTree', 'groupA')!.clients.size).toBe(0);
        expect(node.subscriptionCount).toBe(0);
      });

      it('leaves nothing behind when it disconnects while the hub adds it', async () => {
        const { node, arrive, stores, createStores, removeSocket } =
          await slowStoresHub(new Set(['alice']));
        const arrived = arrive({
          treeKeys: ['aTree'],
          syncGroupId: 'groupA',
          subject: alice,
        });
        await vi.waitFor(() => expect(createStores).toHaveBeenCalled());
        expect(node.subscriptionCount).toBe(1);

        arrived.serverSide.disconnect();
        stores.resolve();

        await vi.waitFor(() => expect(removeSocket).toHaveBeenCalled());
        expect(node.hubRoutes!.server('aTree', 'groupA')!.clients.size).toBe(0);
        expect(node.subscriptionCount).toBe(0);
        expect(await node.recheckSubscriptions()).toEqual([]);
      });

      it('leaves nothing behind when it disconnected before it arrived', async () => {
        const { node, arrive } = await ungatedHub({
          syncGroups: syncGroupMode(allowing(new Set(['alice']))),
        });
        const addSocket = vi.spyOn(node.hubRoutes!, 'addSocket');

        arrive(
          { treeKeys: ['aTree'], syncGroupId: 'groupA', subject: alice },
          { connected: false },
        );
        expect(node.subscriptionCount).toBe(0);
        await settle();

        expect(addSocket).not.toHaveBeenCalled();
        expect(node.subscriptionCount).toBe(0);
      });
    });

    describe('on a transport with a boolean check only', () => {
      /** Ports whose transports have `accept` only, typed as before. */
      let legacyPorts: InProcessPorts;
      beforeEach(() => {
        legacyPorts = new InProcessPorts({ verdicts: false });
      });

      /** A node on the legacy ports. */
      const legacyNode = (config: Partial<NodeConfig> = {}) =>
        createNode(
          { members: [], ...config },
          {
            createPortTransport: legacyPorts.createPortTransport,
            connectHub: legacyPorts.connectHub,
            connectPeer: legacyPorts.connectPeer,
          },
        );

      /** Connects; records the refusals sent on the connection. */
      const connectRecording = async (address: string, h: PortHandshake) => {
        const clientSide = (await legacyPorts.connect(address, h)) as ReturnType<
          typeof createSocketPair
        >[1];
        const refusals: SyncGroupRefusal[] = [];
        clientSide.on(syncGroupEvents.refused, (r: SyncGroupRefusal) =>
          refusals.push(r),
        );
        return { clientSide, refusals };
      };

      it('decides the shape of a connection in the handshake, and the subscription on arrival', async () => {
        const authorizeSubscription = vi.fn(allowing(new Set(['alice'])));
        const node = legacyNode({
          syncGroups: syncGroupMode(authorizeSubscription),
        });
        await node.start();
        await electHub(node, []);
        const address = addressOf(node);
        const group = { treeKeys: ['aTree'], syncGroupId: 'groupA' };

        // What needs no app is refused in the handshake, without a reason.
        for (const handshake of [
          { treeKeys: ['aTree'] },
          group,
          { ...group, treeKeys: ['aTree', 'bTree'], subject: alice },
        ] as PortHandshake[]) {
          await expect(legacyPorts.connect(address, handshake)).rejects.toEqual(
            new Error(`refused ${address}`),
          );
        }
        expect(authorizeSubscription).not.toHaveBeenCalled();

        // The subscription passes the handshake and is decided on arrival.
        const refused = await connectRecording(address, {
          ...group,
          subject: bob,
        });
        const allowed = await connectRecording(address, {
          ...group,
          subject: alice,
        });
        await vi.waitFor(() =>
          expect(refused.refusals).toEqual([
            { reason: 'revoked', syncGroupId: 'groupA', treeKey: 'aTree' },
          ]),
        );
        await vi.waitFor(() =>
          expect(node.hubRoutes!.server('aTree', 'groupA')?.clients.size).toBe(
            1,
          ),
        );
        expect(allowed.refusals).toEqual([]);
        expect(authorizeSubscription.mock.calls).toEqual([
          [bob, 'groupA', 'aTree'],
          [alice, 'groupA', 'aTree'],
        ]);
        // Peers pass in every case.
        await expect(
          legacyPorts.connect(address, { treeKeys: ['aTree'], peerRead: true }),
        ).resolves.toBeDefined();
      });

      it('takes route clients outside of sync groups only while it is hub, without sync group mode', async () => {
        const node = legacyNode();
        await node.start();
        const address = addressOf(node);

        await expect(
          legacyPorts.connect(address, { treeKeys: ['aTree'] }),
        ).rejects.toThrow(`refused ${address}`);
        await electHub(node, []);
        await expect(
          legacyPorts.connect(address, { treeKeys: ['aTree'] }),
        ).resolves.toBeDefined();
        await expect(
          legacyPorts.connect(address, {
            treeKeys: ['aTree'],
            syncGroupId: 'groupA',
            subject: alice,
          }),
        ).rejects.toThrow(`refused ${address}`);
      });

      it('tells a member it was cut on arrival', async () => {
        const authorizeSubscription = vi.fn(allowing(new Set(['alice'])));
        const hub = legacyNode({
          syncGroups: syncGroupMode(authorizeSubscription),
        });
        const other = legacyNode({ members: [groupMember(bob)] });
        const refused = vi.fn();
        other.on('sync-group-refused', refused);
        await hub.start();
        await other.start();
        await electHub(hub, [other]);

        await vi.waitFor(() =>
          expect(refused).toHaveBeenCalledWith({
            reason: 'revoked',
            syncGroupId: 'groupA',
            treeKey: 'aTree',
          }),
        );
        expect(hub.hubRoutes!.server('aTree', 'groupA')?.clients.size ?? 0).toBe(
          0,
        );
        // Its start went through: it is not asked again on its own.
        await new Promise((resolve) => setTimeout(resolve, 250));
        expect(authorizeSubscription).toHaveBeenCalledTimes(1);
        expect(refused).toHaveBeenCalledTimes(1);
      });

      it('does not start a member again whose start failed after a refusal on its connection', async () => {
        // Decided a moment after arrival, once the member listens.
        const authorizeSubscription = vi.fn(
          () =>
            new Promise<PortVerdict>((resolve) =>
              setTimeout(() => resolve({ allowed: false, reason: 'revoked' }), 20),
            ),
        );
        /** A member whose start fails when its connection is cut. */
        class CutMember extends ScriptedMember {
          override async start(context: RouteMemberContext) {
            this.starts++;
            const socket = await context.connectHub(new AbortController().signal);
            await new Promise((resolve) =>
              normalizeSocketBundle(socket).ioDown.on(
                syncGroupEvents.refused,
                resolve,
              ),
            );
            throw new Error('connection lost');
          }
        }
        const cut = new CutMember('aTree', { syncGroupId: 'groupA', subject: bob });
        const hub = legacyNode({ syncGroups: syncGroupMode(authorizeSubscription) });
        const other = legacyNode({ members: [cut] });
        const refused = vi.fn();
        other.on('sync-group-refused', refused);
        await hub.start();
        await other.start();
        await electHub(hub, [other]);

        await vi.waitFor(() => expect(refused).toHaveBeenCalledTimes(1));
        // Starts before the hub was elected failed and were retried.
        const starts = cut.starts;
        await new Promise((resolve) => setTimeout(resolve, 250));

        expect(cut.starts).toBe(starts);
        expect(authorizeSubscription).toHaveBeenCalledTimes(1);
      });
    });

    describe('a refusal in the handshake', () => {
      it('is told to the app, and the member is not started again on its own', async () => {
        const logger = new BufferedLogger();
        const authorizeSubscription = vi.fn(allowing(new Set(['alice'])));
        const hub = createNode({
          syncGroups: syncGroupMode(authorizeSubscription),
          members: [],
        });
        const other = createNode({ logger, members: [groupMember(bob)] });
        const refused = vi.fn();
        const ready = vi.fn();
        other.on('sync-group-refused', refused);
        other.on('ready', ready);
        await hub.start();
        await other.start();
        await electHub(hub, [other]);

        await vi.waitFor(() =>
          expect(refused).toHaveBeenCalledWith({
            reason: 'revoked',
            syncGroupId: 'groupA',
            treeKey: 'aTree',
          }),
        );
        // Several retry periods: nobody asks the hub again.
        await new Promise((resolve) => setTimeout(resolve, 250));
        expect(authorizeSubscription).toHaveBeenCalledTimes(1);
        expect(refused).toHaveBeenCalledTimes(1);
        expect(ready).not.toHaveBeenCalled();
        expect(logger.byLevel('warn')).toContainEqual(
          expect.objectContaining({
            message: 'The hub refused a subscription',
            data: { reason: 'revoked', syncGroupId: 'groupA', treeKey: 'aTree' },
          }),
        );
        // Connects refused before the hub was elected are failures; the
        // refusal of the subscription is not.
        expect(
          logger
            .byLevel('error')
            .filter((entry) => entry.error instanceof SubscriptionRefusedError),
        ).toEqual([]);

        // Allowed now: an explicit restart subscribes it.
        authorizeSubscription.mockImplementation(allowing(new Set(['bob'])));
        expect(await other.restartMember('aTree', 'groupA')).toBe(true);
        expect(ready).toHaveBeenCalledTimes(1);
        await vi.waitFor(() =>
          expect(hub.hubRoutes!.server('aTree', 'groupA')?.clients.size).toBe(
            1,
          ),
        );
      });

      it('is reported for a member outside of sync groups, without a sync group', async () => {
        const scripted = new ScriptedMember();
        scripted.refuseStarts = 1;
        const node = createNode({ members: [scripted] });
        const refused = vi.fn();
        node.on('sync-group-refused', refused);
        await node.start();

        await electHub(node, [node]);

        await vi.waitFor(() =>
          expect(refused).toHaveBeenCalledWith({
            reason: 'revoked',
            treeKey: 'aTree',
          }),
        );
      });

      it('lets the member start again once the hub changed', async () => {
        const scripted = new ScriptedMember('aTree', {
          syncGroupId: 'groupA',
          subject: bob,
        });
        scripted.refuseStarts = 1;
        const node = createNode({ members: [scripted] });
        await node.start();
        await electHub(node, [node]);
        await vi.waitFor(() => expect(scripted.starts).toBe(1));
        await new Promise((resolve) => setTimeout(resolve, 150));
        expect(scripted.starts).toBe(1);

        // As if the members had been on another hub: the move starts it.
        node['_hubAddress'] = 'elsewhere:1';
        await node['_queueReconcile']();

        expect(scripted.starts).toBe(2);
        expect(node.hubAddress).toBe(addressOf(node));
      });
    });

        it('refuses a second member of a route in one sync group, and removes one by its sync group', async () => {
      expect(() =>
        createNode({ members: [groupMember(alice), groupMember(bob)] }),
      ).toThrow('Two members for route aTree in sync group groupA');

      const node = createNode({
        members: [
          ClientRoute.example({ treeKey: 'aTree' }),
          groupMember(alice),
        ],
      });
      expect(await node.removeMember('aTree', 'groupB')).toBe(false);
      expect(await node.removeMember('aTree', 'groupA')).toBe(true);
      expect([...node.members.keys()]).toEqual(['aTree']);
    });

    it('keys a member by its tree key, and one of a sync group by both', () => {
      expect(Node.memberKey('aTree')).toBe('aTree');
      expect(Node.memberKey('aTree', 'groupA')).toBe('["groupA","aTree"]');
    });
  });

  // ...........................................................................
  describe('restartMember()', () => {
    it('starts a member again on the current hub, and is ready once none is missing', async () => {
      const first = new ScriptedMember('aTree');
      const second = new ScriptedMember('bTree');
      first.refuseStarts = 2;
      second.refuseStarts = 1;
      const ready = vi.fn();
      const node = createNode({ members: [first, second] });
      node.on('ready', ready);
      await node.start();
      await electHub(node, [node]);
      await vi.waitFor(() => expect(second.starts).toBe(1));

      // Refused again: not started.
      expect(await node.restartMember('aTree')).toBe(false);
      // Started, but another one is still missing: not ready yet.
      expect(await node.restartMember('bTree')).toBe(true);
      expect(ready).not.toHaveBeenCalled();
      // The last one missing.
      expect(await node.restartMember('aTree')).toBe(true);
      expect(ready).toHaveBeenCalledTimes(1);
      // A member that runs already is stopped and started again, and nothing
      // else.
      const stops = first.stops;
      expect(await node.restartMember('aTree')).toBe(true);
      expect(ready).toHaveBeenCalledTimes(1);
      expect([first.starts, second.starts]).toEqual([4, 2]);
      expect(first.stops).toBe(stops + 1);
    });

    it('replaces a retry that is due', async () => {
      const scripted = new ScriptedMember();
      scripted.failStarts = 1;
      const node = createNode({ members: [scripted], retryMs: 100 });
      await node.start();
      await electHub(node, [node]);
      await vi.waitFor(() => expect(scripted.starts).toBe(1));

      expect(await node.restartMember('aTree')).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 200));

      expect(scripted.starts).toBe(2);
    });

    it('starts nothing without such a member, while no hub is known, or while stopped', async () => {
      const scripted = new ScriptedMember();
      const node = createNode({ members: [scripted] });

      expect(await node.restartMember('aTree')).toBe(false);
      await node.start();
      expect(node.hubAddress).toBeUndefined();
      expect(await node.restartMember('aTree')).toBe(false);
      await electHub(node, [node]);
      expect(await node.restartMember('aTree', 'groupA')).toBe(false);
      expect(scripted.starts).toBe(1);
    });
  });

  // ...........................................................................
  describe('recheckSubscriptions()', () => {
    const alice = { user: 'alice' };
    const bob = { user: 'bob' };
    const groupMember = (subject: Json) =>
      ClientRoute.example({
        treeKey: 'aTree',
        syncGroup: { syncGroupId: 'groupA', subject },
      });

    it('cuts every subscription that is refused now, and tells its member', async () => {
      const allowed = new Set(['alice', 'bob']);
      const otherLogger = new BufferedLogger();
      const hub = createNode({
        syncGroups: {
          createStores: groupStores,
          authorizeSubscription: (subject) =>
            allowed.has(subject.user as string) || {
              allowed: false,
              reason: 'revoked',
            },
        },
        members: [groupMember(alice)],
      });
      const other = createNode({
        logger: otherLogger,
        members: [groupMember(bob)],
      });
      await hub.start();
      await other.start();
      await electHub(hub, [hub, other]);
      const server = () => hub.hubRoutes!.server('aTree', 'groupA');
      await vi.waitFor(() => expect(server()?.clients.size).toBe(2));
      const refused = vi.fn();
      other.on('sync-group-refused', refused);

      expect(await hub.recheckSubscriptions()).toEqual([]);

      allowed.delete('bob');
      expect(await hub.recheckSubscriptions()).toEqual([
        {
          syncGroupId: 'groupA',
          treeKey: 'aTree',
          subject: bob,
          reason: 'revoked',
        },
      ]);
      expect(server()!.clients.size).toBe(1);
      expect(hub.subscriptionCount).toBe(1);
      await vi.waitFor(() =>
        expect(refused).toHaveBeenCalledWith({
          reason: 'revoked',
          syncGroupId: 'groupA',
          treeKey: 'aTree',
        }),
      );
      expect(otherLogger.byLevel('warn')).toContainEqual(
        expect.objectContaining({
          message: 'The hub refused a subscription',
          data: { reason: 'revoked', syncGroupId: 'groupA', treeKey: 'aTree' },
        }),
      );
    });

    it('skips a subscription that went away while it was checked', async () => {
      let closing = false;
      const hub = createNode({
        syncGroups: {
          createStores: groupStores,
          authorizeSubscription: async () => {
            if (!closing) return true;
            await hub.closePort();
            return { allowed: false, reason: 'revoked' };
          },
        },
        members: [groupMember(alice)],
      });
      await hub.start();
      await electHub(hub, [hub]);
      await vi.waitFor(() => expect(hub.subscriptionCount).toBe(1));

      closing = true;
      expect(await hub.recheckSubscriptions()).toEqual([]);
      expect(hub.subscriptionCount).toBe(0);
    });

    it('checks nothing without sync group mode', async () => {
      const node = createNode();
      await node.start();

      expect(await node.recheckSubscriptions()).toEqual([]);
    });
  });

  // ...........................................................................
  describe('events', () => {
    it('stops calling a listener that was removed, and survives one that throws', async () => {
      const logger = new BufferedLogger();
      const node = createNode({ logger });
      const removed = vi.fn();
      node.on('stopped', removed);
      node.off('stopped', removed);
      node.off('ready', removed);
      node.on('stopped', () => {
        throw new Error('listener broke');
      });
      await node.start();

      await node.stop();

      expect(removed).not.toHaveBeenCalled();
      expect(logger.byLevel('error')).toContainEqual(
        expect.objectContaining({ message: 'Listener of stopped failed' }),
      );
    });
  });
});
