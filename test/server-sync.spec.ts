// @license
// Copyright (c) 2025 Rljson
//
// Use of this source code is governed by terms that can be
// found in the LICENSE file in the root of this package.

import { BsMem } from '@rljson/bs';
import { IoMem, SocketMock } from '@rljson/io';
import {
  AckPayload,
  ConnectorPayload,
  GapFillRequest,
  GapFillResponse,
  Route,
  SyncConfig,
  syncEvents,
} from '@rljson/rljson';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { Client } from '../src/client';
import { BufferedLogger } from '../src/logger';
import { stateBeaconEvent } from '@rljson/db';

import { Server, ServerOptions } from '../src/server';

// .............................................................................
// Helpers
// .............................................................................

/** Creates a standard test server with sync protocol enabled. */
const createSyncServer = async (
  route: Route,
  syncConfig: SyncConfig,
  opts?: Partial<ServerOptions>,
) => {
  const io = new IoMem();
  await io.init();
  const bs = new BsMem();
  const logger = new BufferedLogger();

  const server = new Server(route, io, bs, {
    logger,
    syncConfig,
    refEvictionIntervalMs: 0,
    ...opts,
  });
  await server.init();
  return { server, io, bs, logger };
};

/** Adds a SocketMock client to the server and returns the socket. */
const addClient = async (server: Server) => {
  const socket = new SocketMock();
  socket.connect();
  await server.addSocket(socket);
  return socket;
};

// .............................................................................
describe('Server sync protocol', () => {
  let server: Server;

  afterEach(async () => {
    if (server && !server.isTornDown) {
      await server.tearDown();
    }
  });

  // =========================================================================
  describe('SyncConfig passthrough', () => {
    it('should expose syncConfig when provided', async () => {
      const route = Route.fromFlat('syncCfgTest');
      const syncConfig: SyncConfig = { requireAck: true, causalOrdering: true };
      const result = await createSyncServer(route, syncConfig);
      server = result.server;

      expect(server.syncConfig).toEqual(syncConfig);
      expect(server.events).toBeDefined();
      expect(server.events.ref).toBe(route.flat);
      expect(server.events.ack).toBe(`${route.flat}:ack`);
      expect(server.events.ackClient).toBe(`${route.flat}:ack:client`);
      expect(server.events.gapFillReq).toBe(`${route.flat}:gapfill:req`);
      expect(server.events.gapFillRes).toBe(`${route.flat}:gapfill:res`);
    });

    it('should have undefined syncConfig but still have events when not provided', async () => {
      const route = Route.fromFlat('noSyncCfg');
      const io = new IoMem();
      await io.init();
      const bs = new BsMem();
      server = new Server(route, io, bs, { refEvictionIntervalMs: 0 });
      await server.init();

      expect(server.syncConfig).toBeUndefined();
      // events is always defined (needed for bootstrap)
      expect(server.events).toBeDefined();
      expect(server.events.ref).toBe(route.flat);
    });
  });

  // =========================================================================
  describe('Ref log (ring buffer)', () => {
    it('should append payloads to ref log on multicast', async () => {
      const route = Route.fromFlat('refLogTest');
      const result = await createSyncServer(route, { requireAck: true });
      server = result.server;

      const socketA = await addClient(server);
      await addClient(server);
      const payload: ConnectorPayload = { o: 'origin-A', r: 'ref-1' };
      socketA.emit(route.flat, payload);

      expect(server.refLog).toHaveLength(1);
      expect(server.refLog[0].r).toBe('ref-1');

      // Send another
      const payload2: ConnectorPayload = { o: 'origin-A', r: 'ref-2' };
      socketA.emit(route.flat, payload2);
      expect(server.refLog).toHaveLength(2);
    });

    it('should respect refLogSize limit', async () => {
      const route = Route.fromFlat('refLogLimit');
      const result = await createSyncServer(
        route,
        { requireAck: true },
        { refLogSize: 3 },
      );
      server = result.server;

      const socketA = await addClient(server);
      await addClient(server);

      // Send 5 payloads — only last 3 should remain
      for (let i = 1; i <= 5; i++) {
        socketA.emit(route.flat, { o: 'origin-A', r: `ref-${i}` });
      }

      expect(server.refLog).toHaveLength(3);
      expect(server.refLog[0].r).toBe('ref-3');
      expect(server.refLog[1].r).toBe('ref-4');
      expect(server.refLog[2].r).toBe('ref-5');
    });

    it('should not populate ref log without syncConfig', async () => {
      const route = Route.fromFlat('noRefLog');
      const io = new IoMem();
      await io.init();
      const bs = new BsMem();
      server = new Server(route, io, bs, { refEvictionIntervalMs: 0 });
      await server.init();

      const socketA = await addClient(server);
      await addClient(server);

      socketA.emit(route.flat, { o: 'origin-A', r: 'ref-1' });

      expect(server.refLog).toHaveLength(0);
    });

    it('should clear ref log on tearDown', async () => {
      const route = Route.fromFlat('refLogTeardown');
      const result = await createSyncServer(route, { requireAck: true });
      server = result.server;

      const socketA = await addClient(server);
      await addClient(server);

      socketA.emit(route.flat, { o: 'origin-A', r: 'ref-1' });
      expect(server.refLog).toHaveLength(1);

      await server.tearDown();
      expect(server.refLog).toHaveLength(0);
    });
  });

  // =========================================================================
  describe('ACK aggregation', () => {
    it('should emit immediate ACK when no receivers', async () => {
      const route = Route.fromFlat('ackNoReceivers');
      const events = syncEvents(route.flat);
      const result = await createSyncServer(route, { requireAck: true });
      server = result.server;

      const socketA = await addClient(server);

      // Only one client — no receivers
      const acks: AckPayload[] = [];
      socketA.on(events.ack, (ack: AckPayload) => acks.push(ack));

      socketA.emit(route.flat, { o: 'origin-A', r: 'ref-solo' });

      expect(acks).toHaveLength(1);
      expect(acks[0]).toEqual({
        r: 'ref-solo',
        ok: true,
        receivedBy: 0,
        totalClients: 0,
      });
    });

    it('should emit full ACK when all receivers acknowledge', async () => {
      vi.useFakeTimers();

      const route = Route.fromFlat('ackFull');
      const events = syncEvents(route.flat);
      const result = await createSyncServer(route, { requireAck: true });
      server = result.server;

      const socketA = await addClient(server);
      const socketB = await addClient(server);
      const socketC = await addClient(server);

      const acks: AckPayload[] = [];
      socketA.on(events.ack, (ack: AckPayload) => acks.push(ack));

      // Client B and C will respond with ackClient
      socketB.on(route.flat, () => {
        socketB.emit(events.ackClient, { r: 'ref-ack-full' });
      });
      socketC.on(route.flat, () => {
        socketC.emit(events.ackClient, { r: 'ref-ack-full' });
      });

      socketA.emit(route.flat, { o: 'origin-A', r: 'ref-ack-full' });

      expect(acks).toHaveLength(1);
      expect(acks[0]).toEqual({
        r: 'ref-ack-full',
        ok: true,
        receivedBy: 2,
        totalClients: 2,
      });

      vi.useRealTimers();
    });

    it('should emit partial ACK on timeout', async () => {
      vi.useFakeTimers();

      const route = Route.fromFlat('ackTimeout');
      const events = syncEvents(route.flat);
      const result = await createSyncServer(
        route,
        { requireAck: true },
        { ackTimeoutMs: 100 },
      );
      server = result.server;

      const socketA = await addClient(server);
      const socketB = await addClient(server);
      await addClient(server); // socketC — does not ack

      const acks: AckPayload[] = [];
      socketA.on(events.ack, (ack: AckPayload) => acks.push(ack));

      // Only client B responds, C does not
      socketB.on(route.flat, () => {
        socketB.emit(events.ackClient, { r: 'ref-partial' });
      });

      socketA.emit(route.flat, { o: 'origin-A', r: 'ref-partial' });

      // B responded immediately so 1 ack received, but C didn't
      expect(acks).toHaveLength(0); // not complete yet

      // Advance past timeout
      vi.advanceTimersByTime(110);

      expect(acks).toHaveLength(1);
      expect(acks[0]).toEqual({
        r: 'ref-partial',
        ok: false,
        receivedBy: 1,
        totalClients: 2,
      });

      vi.useRealTimers();
    });

    it('should ignore ackClient for wrong ref', async () => {
      vi.useFakeTimers();

      const route = Route.fromFlat('ackWrongRef');
      const events = syncEvents(route.flat);
      const result = await createSyncServer(
        route,
        { requireAck: true },
        { ackTimeoutMs: 100 },
      );
      server = result.server;

      const socketA = await addClient(server);
      const socketB = await addClient(server);

      const acks: AckPayload[] = [];
      socketA.on(events.ack, (ack: AckPayload) => acks.push(ack));

      // Client B responds with wrong ref
      socketB.on(route.flat, () => {
        socketB.emit(events.ackClient, { r: 'wrong-ref' });
      });

      socketA.emit(route.flat, { o: 'origin-A', r: 'ref-right' });

      // Wrong ref doesn't count — timeout should fire
      vi.advanceTimersByTime(110);

      expect(acks).toHaveLength(1);
      expect(acks[0].ok).toBe(false);
      expect(acks[0].receivedBy).toBe(0);

      vi.useRealTimers();
    });

    it('should not emit ACK without requireAck', async () => {
      const route = Route.fromFlat('noAck');
      const events = syncEvents(route.flat);
      const result = await createSyncServer(route, {
        causalOrdering: true,
      });
      server = result.server;

      const socketA = await addClient(server);
      await addClient(server);

      const acks: AckPayload[] = [];
      socketA.on(events.ack, (ack: AckPayload) => acks.push(ack));

      socketA.emit(route.flat, { o: 'origin-A', r: 'ref-no-ack' });

      expect(acks).toHaveLength(0);
    });

    it('should ignore duplicate finish (timeout after all-ACK)', async () => {
      vi.useFakeTimers();

      const route = Route.fromFlat('doubleFinish');
      const events = syncEvents(route.flat);
      const result = await createSyncServer(
        route,
        { requireAck: true },
        { ackTimeoutMs: 100 },
      );
      server = result.server;

      const socketA = await addClient(server);
      const socketB = await addClient(server);

      const acks: AckPayload[] = [];
      socketA.on(events.ack, (ack: AckPayload) => acks.push(ack));

      // Client B immediately acknowledges
      socketB.on(route.flat, (p: ConnectorPayload) => {
        socketB.emit(events.ackClient, { r: p.r });
      });

      socketA.emit(route.flat, { o: 'oA', r: 'ref-double' });

      // ACK should have been emitted immediately (all clients ACK'd)
      expect(acks).toHaveLength(1);
      expect(acks[0].ok).toBe(true);

      // Now advance past timeout — should NOT emit a second ACK
      vi.advanceTimersByTime(110);
      expect(acks).toHaveLength(1); // still only 1

      vi.useRealTimers();
    });
  });

  // =========================================================================
  describe('Gap-fill responder', () => {
    it('should respond with matching refs from ref log', async () => {
      const route = Route.fromFlat('gapFillTest');
      const events = syncEvents(route.flat);
      const result = await createSyncServer(route, { causalOrdering: true });
      server = result.server;

      const socketA = await addClient(server);
      const socketB = await addClient(server);

      // Populate ref log with sequenced payloads
      socketA.emit(route.flat, {
        o: 'origin-A',
        r: 'ref-1',
        seq: 1,
        c: 'client-A',
      });
      socketA.emit(route.flat, {
        o: 'origin-A',
        r: 'ref-2',
        seq: 2,
        c: 'client-A',
      });
      socketA.emit(route.flat, {
        o: 'origin-A',
        r: 'ref-3',
        seq: 3,
        c: 'client-A',
      });

      expect(server.refLog).toHaveLength(3);

      // Client B requests gap-fill for refs after seq 1
      const responses: GapFillResponse[] = [];
      socketB.on(events.gapFillRes, (res: GapFillResponse) =>
        responses.push(res),
      );

      const req: GapFillRequest = { route: route.flat, afterSeq: 1 };
      socketB.emit(events.gapFillReq, req);

      expect(responses).toHaveLength(1);
      expect(responses[0].refs).toHaveLength(2);
      expect(responses[0].refs[0].r).toBe('ref-2');
      expect(responses[0].refs[1].r).toBe('ref-3');
      expect(responses[0].route).toBe(route.flat);
    });

    it('should return empty refs when nothing matches', async () => {
      const route = Route.fromFlat('gapFillEmpty');
      const events = syncEvents(route.flat);
      const result = await createSyncServer(route, { causalOrdering: true });
      server = result.server;

      const socketA = await addClient(server);

      // No payloads in ref log yet
      const responses: GapFillResponse[] = [];
      socketA.on(events.gapFillRes, (res: GapFillResponse) =>
        responses.push(res),
      );

      const req: GapFillRequest = { route: route.flat, afterSeq: 0 };
      socketA.emit(events.gapFillReq, req);

      expect(responses).toHaveLength(1);
      expect(responses[0].refs).toHaveLength(0);
    });

    it('should not register gap-fill listener without causalOrdering', async () => {
      const route = Route.fromFlat('noGapFill');
      const events = syncEvents(route.flat);
      const result = await createSyncServer(route, { requireAck: true });
      server = result.server;

      const socketA = await addClient(server);

      const responses: GapFillResponse[] = [];
      socketA.on(events.gapFillRes, (res: GapFillResponse) =>
        responses.push(res),
      );

      const req: GapFillRequest = { route: route.flat, afterSeq: 0 };
      socketA.emit(events.gapFillReq, req);

      // No listener registered — no response
      expect(responses).toHaveLength(0);
    });

    it('should only return refs with seq > afterSeq', async () => {
      const route = Route.fromFlat('gapFillFilter');
      const events = syncEvents(route.flat);
      const result = await createSyncServer(route, { causalOrdering: true });
      server = result.server;

      const socketA = await addClient(server);
      const socketB = await addClient(server);

      // Mix of sequenced and unsequenced payloads
      socketA.emit(route.flat, { o: 'oA', r: 'no-seq-1' }); // no seq
      socketA.emit(route.flat, { o: 'oA', r: 'seq-5', seq: 5, c: 'cA' });
      socketA.emit(route.flat, { o: 'oA', r: 'seq-10', seq: 10, c: 'cA' });
      socketA.emit(route.flat, { o: 'oA', r: 'no-seq-2' }); // no seq

      const responses: GapFillResponse[] = [];
      socketB.on(events.gapFillRes, (res: GapFillResponse) =>
        responses.push(res),
      );

      socketB.emit(events.gapFillReq, { route: route.flat, afterSeq: 5 });

      expect(responses).toHaveLength(1);
      // Only seq:10 should match (seq > 5), unsequenced entries filtered out
      expect(responses[0].refs).toHaveLength(1);
      expect(responses[0].refs[0].r).toBe('seq-10');
    });
  });

  // =========================================================================
  describe('Enriched payload forwarding', () => {
    it('should forward all sync fields transparently', async () => {
      const route = Route.fromFlat('forwardTest');
      const result = await createSyncServer(route, {
        causalOrdering: true,
        requireAck: true,
        includeClientIdentity: true,
      });
      server = result.server;

      const socketA = await addClient(server);
      const socketB = await addClient(server);

      const received: ConnectorPayload[] = [];
      socketB.on(route.flat, (p: ConnectorPayload) => received.push(p));

      const fullPayload: ConnectorPayload = {
        o: 'origin-A',
        r: 'ref-enriched',
        c: 'client-id-abc',
        t: 1700000000000,
        seq: 42,
        p: ['1700000000001:PrEd'],
      };

      socketA.emit(route.flat, fullPayload);

      expect(received).toHaveLength(1);
      expect(received[0].r).toBe('ref-enriched');
      expect(received[0].c).toBe('client-id-abc');
      expect(received[0].t).toBe(1700000000000);
      expect(received[0].seq).toBe(42);
      expect(received[0].p).toEqual(['1700000000001:PrEd']);
      // __origin is added for loop prevention
      expect((received[0] as any).__origin).toBeDefined();
    });
  });

  // =========================================================================
  describe('Combined sync features', () => {
    it('should support ACK + gap-fill + ref log together', async () => {
      vi.useFakeTimers();

      const route = Route.fromFlat('combined');
      const events = syncEvents(route.flat);
      const result = await createSyncServer(route, {
        causalOrdering: true,
        requireAck: true,
        includeClientIdentity: true,
      });
      server = result.server;

      const socketA = await addClient(server);
      const socketB = await addClient(server);

      // ACK tracking
      const acks: AckPayload[] = [];
      socketA.on(events.ack, (ack: AckPayload) => acks.push(ack));

      // Client B auto-acknowledges
      socketB.on(route.flat, (p: ConnectorPayload) => {
        socketB.emit(events.ackClient, { r: p.r });
      });

      // Send sequenced payload
      socketA.emit(route.flat, {
        o: 'oA',
        r: 'ref-combined-1',
        seq: 1,
        c: 'clientA',
        t: Date.now(),
      });

      // Should have ACK (all receivers acknowledged)
      expect(acks).toHaveLength(1);
      expect(acks[0].ok).toBe(true);

      // Ref log should have entry
      expect(server.refLog).toHaveLength(1);
      expect(server.refLog[0].seq).toBe(1);

      // Gap-fill should work
      const gapResponses: GapFillResponse[] = [];
      socketB.on(events.gapFillRes, (res: GapFillResponse) =>
        gapResponses.push(res),
      );

      socketB.emit(events.gapFillReq, { route: route.flat, afterSeq: 0 });
      expect(gapResponses).toHaveLength(1);
      expect(gapResponses[0].refs).toHaveLength(1);

      vi.useRealTimers();
    });
  });

  // =========================================================================
  describe('Client SyncConfig passthrough', () => {
    it('should pass syncConfig to Connector when route is provided', async () => {
      const route = Route.fromFlat('clientSync');
      const syncConfig: SyncConfig = {
        causalOrdering: true,
        requireAck: true,
        includeClientIdentity: true,
      };

      const io = new IoMem();
      await io.init();
      const bs = new BsMem();

      const socket = new SocketMock();
      socket.connect();

      const client = new Client(socket, io, bs, route, {
        syncConfig,
        clientIdentity: 'custom-client-id',
      });
      await client.init();

      expect(client.connector).toBeDefined();
      expect(client.connector!.syncConfig).toEqual(syncConfig);
      expect(client.connector!.clientIdentity).toBe('custom-client-id');

      await client.tearDown();
    });

    it('should not set syncConfig on Connector when not provided', async () => {
      const route = Route.fromFlat('clientNoSync');

      const io = new IoMem();
      await io.init();
      const bs = new BsMem();

      const socket = new SocketMock();
      socket.connect();

      const client = new Client(socket, io, bs, route);
      await client.init();

      expect(client.connector).toBeDefined();
      expect(client.connector!.syncConfig).toBeUndefined();
      expect(client.connector!.clientIdentity).toBeUndefined();

      await client.tearDown();
    });
  });

  // =========================================================================
  describe('Default ackTimeoutMs', () => {
    it('should use SyncConfig ackTimeoutMs when ackTimeoutMs not in ServerOptions', async () => {
      vi.useFakeTimers();

      const route = Route.fromFlat('defaultAckTimeout');
      const events = syncEvents(route.flat);
      const result = await createSyncServer(route, {
        requireAck: true,
        ackTimeoutMs: 50,
      });
      server = result.server;

      const socketA = await addClient(server);
      await addClient(server); // socketB — does not ack

      const acks: AckPayload[] = [];
      socketA.on(events.ack, (ack: AckPayload) => acks.push(ack));

      socketA.emit(route.flat, { o: 'oA', r: 'ref-timeout-cfg' });

      // Timeout inherited from SyncConfig (50ms)
      vi.advanceTimersByTime(60);

      expect(acks).toHaveLength(1);
      expect(acks[0].ok).toBe(false);

      vi.useRealTimers();
    });

    it('should prefer ServerOptions ackTimeoutMs over SyncConfig', async () => {
      vi.useFakeTimers();

      const route = Route.fromFlat('overrideAckTimeout');
      const events = syncEvents(route.flat);
      const result = await createSyncServer(
        route,
        { requireAck: true, ackTimeoutMs: 5000 },
        { ackTimeoutMs: 50 },
      );
      server = result.server;

      const socketA = await addClient(server);
      await addClient(server); // socketB — does not ack

      const acks: AckPayload[] = [];
      socketA.on(events.ack, (ack: AckPayload) => acks.push(ack));

      socketA.emit(route.flat, { o: 'oA', r: 'ref-override' });

      // ServerOptions ackTimeoutMs (50ms) takes precedence
      vi.advanceTimersByTime(60);

      expect(acks).toHaveLength(1);
      expect(acks[0].ok).toBe(false);

      vi.useRealTimers();
    });
  });

  // =========================================================================
  describe('Client tearDown calls connector.tearDown()', () => {
    it('should call connector.tearDown() during client tearDown', async () => {
      const route = Route.fromFlat('teardownConnector');

      const io = new IoMem();
      await io.init();
      const bs = new BsMem();

      const socket = new SocketMock();
      socket.connect();

      const client = new Client(socket, io, bs, route);
      await client.init();

      const connector = client.connector!;
      expect(connector).toBeDefined();
      expect(connector.isListening).toBe(true);

      await client.tearDown();

      // Connector should have been torn down
      expect(connector.isListening).toBe(false);
      expect(client.connector).toBeUndefined();
    });

    it('should handle tearDown gracefully when no connector exists', async () => {
      const io = new IoMem();
      await io.init();
      const bs = new BsMem();

      const socket = new SocketMock();
      socket.connect();

      // Create client without route — no connector
      const client = new Client(socket, io, bs);
      await client.init();

      expect(client.connector).toBeUndefined();

      // Should not throw
      await client.tearDown();
    });
  });

  // =========================================================================
  describe('Bootstrap (late joiner catch-up)', () => {
    it('should send latest ref to a new client on addSocket', async () => {
      const route = Route.fromFlat('bootstrapTest');
      const syncConfig: SyncConfig = {
        causalOrdering: true,
        requireAck: true,
      };
      const result = await createSyncServer(route, syncConfig);
      server = result.server;
      const events = syncEvents(route.flat);

      // Add first client and send a ref
      const socketA = await addClient(server);
      const refPayload: ConnectorPayload = { o: 'originA', r: 'ref-abc' };
      socketA.emit(route.flat, refPayload);

      // Server should now track latestRef
      expect(server.latestRef).toBe('ref-abc');

      // Add second client — should receive bootstrap
      const socketB = new SocketMock();
      socketB.connect();

      const bootstrapReceived: ConnectorPayload[] = [];
      socketB.on(events.bootstrap, (p: ConnectorPayload) => {
        bootstrapReceived.push(p);
      });

      await server.addSocket(socketB);

      expect(bootstrapReceived).toHaveLength(1);
      expect(bootstrapReceived[0].r).toBe('ref-abc');
      // The client that PRODUCED this state, not the server relaying it.
      //
      // `__server__` was true about the messenger and useless about the
      // message: a client sent its own state back could not tell, applied it
      // over a newer local edit, and destroyed that edit. Naming the originator
      // lets the receiver's own self-filter do the job — for every ref, rather
      // than only the most recent one, which is all the agent-side workaround
      // could manage.
      expect(bootstrapReceived[0].o).toBe('originA');
      // An announcement carries who is announcing and how many distinct
      // states they have announced, so a receiver can tell a repeat from
      // something new without inspecting the content.
      expect(bootstrapReceived[0].c).toMatch(/^__server__:/);
      expect(bootstrapReceived[0].seq).toBe(1);
    });

    // The heartbeat is what reaches a client that lost a message, and it has
    // to say where the hub's state came from. Without the producer's ancestry
    // a client cannot tell "the hub is ahead of me" from "the hub holds a
    // state I already left" — both are a content hash it has seen before.
    it('carries the ancestry its producer declared', async () => {
      const route = Route.fromFlat('bootstrapAncestry');
      const result = await createSyncServer(route, { causalOrdering: true });
      server = result.server;
      const events = syncEvents(route.flat);

      const socketA = await addClient(server);
      socketA.emit(route.flat, {
        o: 'originA',
        r: 'ref-2',
        c: 'client-A',
        seq: 1,
        p: ['ref-1', 42 as unknown as string],
      } as ConnectorPayload);

      const seen: ConnectorPayload[] = [];
      const socketB = new SocketMock();
      socketB.connect();
      socketB.on(events.bootstrap, (p: ConnectorPayload) => seen.push(p));
      await server.addSocket(socketB);

      // Only what is a ref survives: a malformed entry is not ancestry.
      expect(seen[0].p).toEqual(['ref-1']);

      // A later state that declares nothing must not inherit the old claim.
      socketA.emit(route.flat, {
        o: 'originA',
        r: 'ref-3',
        c: 'client-A',
        seq: 2,
      } as ConnectorPayload);
      const socketC = new SocketMock();
      socketC.connect();
      const later: ConnectorPayload[] = [];
      socketC.on(events.bootstrap, (p: ConnectorPayload) => later.push(p));
      await server.addSocket(socketC);

      expect(later[0].r).toBe('ref-3');
      expect(later[0]).not.toHaveProperty('p');
    });

    it('announces a seeded ref without ancestry', async () => {
      const route = Route.fromFlat('bootstrapSeededAncestry');
      const result = await createSyncServer(route, { causalOrdering: true });
      server = result.server;
      const events = syncEvents(route.flat);
      server.seedLatestRef('seeded');

      const seen: ConnectorPayload[] = [];
      const socketB = new SocketMock();
      socketB.connect();
      socketB.on(events.bootstrap, (p: ConnectorPayload) => seen.push(p));
      await server.addSocket(socketB);

      expect(seen[0].r).toBe('seeded');
      expect(seen[0]).not.toHaveProperty('p');
    });

    // A ref the SERVER seeded has no originating client, so it still announces
    // itself. The fallback matters: without it the origin would be undefined
    // and a receiver's self-filter could not compare against anything.
    it('falls back to the server for a ref no client produced', async () => {
      const seededRoute = Route.fromFlat('seededBootstrap');
      const { server } = await createSyncServer(seededRoute, {});
      const seededEvents = syncEvents(seededRoute.flat);
      server.seedLatestRef('seeded-ref');

      const socketC = new SocketMock() as unknown as SocketWithClientId;
      socketC.__clientId = 'C';
      const seen: ConnectorPayload[] = [];
      socketC.on(seededEvents.bootstrap, (p: ConnectorPayload) => {
        seen.push(p);
      });

      await server.addSocket(socketC);

      expect(seen).toHaveLength(1);
      expect(seen[0].o).toBe('__server__');
    });

    // The number counts DISTINCT STATES, not messages. A repeat has to carry
    // the same number, or a receiver reads every heartbeat as news and acts
    // destructively on a picture that may already be superseded — which is
    // what made a periodic heartbeat unsafe to switch on.
    it('repeats an announcement without advancing its sequence', async () => {
      const route = Route.fromFlat('bootstrapRepeat');
      const result = await createSyncServer(route, { causalOrdering: true });
      server = result.server;
      const events = syncEvents(route.flat);

      const socketA = await addClient(server);
      socketA.emit(route.flat, { o: 'originA', r: 'ref-1' } as ConnectorPayload);

      const seen: ConnectorPayload[] = [];
      const socketB = new SocketMock();
      socketB.connect();
      socketB.on(events.bootstrap, (p: ConnectorPayload) => seen.push(p));
      await server.addSocket(socketB);

      const socketC = new SocketMock();
      socketC.connect();
      socketC.on(events.bootstrap, (p: ConnectorPayload) => seen.push(p));
      await server.addSocket(socketC);

      // Two announcements of the same state — same number.
      expect(seen.map((p) => p.seq)).toEqual([1, 1]);

      // A genuinely new state advances it.
      socketA.emit(route.flat, { o: 'originA', r: 'ref-2' } as ConnectorPayload);
      const socketD = new SocketMock();
      socketD.connect();
      socketD.on(events.bootstrap, (p: ConnectorPayload) => seen.push(p));
      await server.addSocket(socketD);

      expect(seen.at(-1)?.seq).toBe(2);
      expect(seen.at(-1)?.r).toBe('ref-2');
    });

    it('announces under one identity for its lifetime', async () => {
      const route = Route.fromFlat('bootstrapIdentity');
      const result = await createSyncServer(route, { causalOrdering: true });
      server = result.server;
      const events = syncEvents(route.flat);

      const socketA = await addClient(server);
      socketA.emit(route.flat, { o: 'originA', r: 'ref-1' } as ConnectorPayload);

      const ids: Array<string | undefined> = [];
      for (let i = 0; i < 2; i++) {
        const sock = new SocketMock();
        sock.connect();
        sock.on(events.bootstrap, (p: ConnectorPayload) => ids.push(p.c));
        await server.addSocket(sock);
      }

      expect(ids[0]).toBeDefined();
      expect(ids[1]).toBe(ids[0]);
    });

    // The measured failure this exists for: a client whose socket connects
    // before it has built the object that listens for the announcement. The
    // first bootstrap lands with nobody home, and without a repeat nothing
    // ever follows it — a rejoining node then keeps the state it left with.
    it('repeats a new connection bootstrap, then stops', async () => {
      vi.useFakeTimers();
      try {
        const route = Route.fromFlat('bootstrapRetry');
        const result = await createSyncServer(route, { causalOrdering: true });
        server = result.server;
        const events = syncEvents(route.flat);

        const socketA = await addClient(server);
        socketA.emit(route.flat, {
          o: 'originA',
          r: 'ref-abc',
        } as ConnectorPayload);

        const seen: ConnectorPayload[] = [];
        const socketB = new SocketMock();
        socketB.connect();
        socketB.on(events.bootstrap, (p: ConnectorPayload) => seen.push(p));
        await server.addSocket(socketB);

        expect(seen).toHaveLength(1); // the immediate one

        await vi.advanceTimersByTimeAsync(10_000);
        // Repeated a bounded number of times…
        expect(seen.length).toBeGreaterThan(1);
        const afterSchedule = seen.length;

        // …and then it stops. This is not a heartbeat: a periodic broadcast
        // was measured three times and is harmful.
        await vi.advanceTimersByTimeAsync(60_000);
        expect(seen).toHaveLength(afterSchedule);

        // Every repeat carries the same distinct-state count, so a receiver
        // reads them as "not newest" and will not act on them.
        expect(new Set(seen.map((p) => p.seq)).size).toBe(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it('stops repeating once the client disconnects', async () => {
      vi.useFakeTimers();
      try {
        const route = Route.fromFlat('bootstrapRetryGone');
        const result = await createSyncServer(route, { causalOrdering: true });
        server = result.server;
        const events = syncEvents(route.flat);

        const socketA = await addClient(server);
        socketA.emit(route.flat, {
          o: 'originA',
          r: 'ref-abc',
        } as ConnectorPayload);

        const seen: ConnectorPayload[] = [];
        const socketB = new SocketMock();
        socketB.connect();
        socketB.on(events.bootstrap, (p: ConnectorPayload) => seen.push(p));
        await server.addSocket(socketB);
        const atRegistration = seen.length;

        const clientId = [...(server as unknown as {
          _clients: Map<string, unknown>;
        })._clients.keys()].at(-1) as string;
        await server.removeSocket(clientId);

        await vi.advanceTimersByTimeAsync(10_000);
        expect(seen).toHaveLength(atRegistration);
      } finally {
        vi.useRealTimers();
      }
    });

    it('should not send bootstrap when no ref has been seen', async () => {
      const route = Route.fromFlat('bootstrapEmpty');
      const result = await createSyncServer(route, {});
      server = result.server;
      const events = syncEvents(route.flat);

      expect(server.latestRef).toBeUndefined();

      const socketA = new SocketMock();
      socketA.connect();

      const bootstrapReceived: ConnectorPayload[] = [];
      socketA.on(events.bootstrap, (p: ConnectorPayload) => {
        bootstrapReceived.push(p);
      });

      await server.addSocket(socketA);

      // No ref seen yet — no bootstrap
      expect(bootstrapReceived).toHaveLength(0);
    });

    it('should track the most recent ref as latestRef', async () => {
      const route = Route.fromFlat('bootstrapLatest');
      const syncConfig: SyncConfig = { causalOrdering: true };
      const result = await createSyncServer(route, syncConfig);
      server = result.server;

      const socketA = await addClient(server);

      socketA.emit(route.flat, { o: 'originA', r: 'ref-1' });
      expect(server.latestRef).toBe('ref-1');

      socketA.emit(route.flat, { o: 'originA', r: 'ref-2' });
      expect(server.latestRef).toBe('ref-2');

      socketA.emit(route.flat, { o: 'originA', r: 'ref-3' });
      expect(server.latestRef).toBe('ref-3');
    });

    it('should broadcast heartbeat to all clients when configured', async () => {
      const route = Route.fromFlat('bootstrapHeartbeat');
      const syncConfig: SyncConfig = { bootstrapHeartbeatMs: 50 };
      const result = await createSyncServer(route, syncConfig);
      server = result.server;
      const events = syncEvents(route.flat);

      // Add client and send a ref
      const socketA = await addClient(server);
      socketA.emit(route.flat, { o: 'originA', r: 'heartbeat-ref' });

      // Add second client
      const socketB = await addClient(server);

      const heartbeatsA: ConnectorPayload[] = [];
      const heartbeatsB: ConnectorPayload[] = [];
      socketA.on(events.bootstrap, (p: ConnectorPayload) =>
        heartbeatsA.push(p),
      );
      socketB.on(events.bootstrap, (p: ConnectorPayload) =>
        heartbeatsB.push(p),
      );

      // Wait for at least one heartbeat interval
      await new Promise((resolve) => setTimeout(resolve, 120));

      // Both clients should have received heartbeat(s)
      expect(heartbeatsA.length).toBeGreaterThanOrEqual(1);
      expect(heartbeatsB.length).toBeGreaterThanOrEqual(1);
      expect(heartbeatsA[0].r).toBe('heartbeat-ref');
      expect(heartbeatsB[0].r).toBe('heartbeat-ref');
    });

    // The state beacon: what the hub holds, on an event the connector does
    // not listen to. It lets a client notice a lasting disagreement without
    // putting anything into its apply path — which is what made a periodic
    // heartbeat harmful.
    describe('state beacon', () => {
      it('is off unless configured', async () => {
        const route = Route.fromFlat('beaconOff');
        server = (await createSyncServer(route, { causalOrdering: true }))
          .server;
        const socketA = await addClient(server);
        socketA.emit(route.flat, { o: 'originA', r: 'some-ref' });
        const beacons: ConnectorPayload[] = [];
        socketA.on(stateBeaconEvent(route.flat), (p: ConnectorPayload) =>
          beacons.push(p),
        );
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(beacons).toHaveLength(0);
      });

      it('sends the hub state, with its ancestry, to every client', async () => {
        const route = Route.fromFlat('beaconOn');
        server = (
          await createSyncServer(
            route,
            { causalOrdering: true },
            { stateBeaconMs: 30 },
          )
        ).server;
        const events = syncEvents(route.flat);
        const socketA = await addClient(server);
        const socketB = await addClient(server);

        const beaconsB: ConnectorPayload[] = [];
        const bootstrapsB: ConnectorPayload[] = [];
        socketB.on(stateBeaconEvent(route.flat), (p: ConnectorPayload) =>
          beaconsB.push(p),
        );
        socketB.on(events.bootstrap, (p: ConnectorPayload) =>
          bootstrapsB.push(p),
        );

        // Nothing to announce before a state exists.
        await new Promise((resolve) => setTimeout(resolve, 80));
        expect(beaconsB).toHaveLength(0);

        socketA.emit(route.flat, {
          o: 'originA',
          r: 'ref-2',
          c: 'client-A',
          seq: 1,
          p: ['ref-1'],
        } as ConnectorPayload);
        await new Promise((resolve) => setTimeout(resolve, 100));

        expect(beaconsB.length).toBeGreaterThanOrEqual(1);
        expect(beaconsB[0]).toMatchObject({
          o: 'originA',
          r: 'ref-2',
          p: ['ref-1'],
        });
        expect(beaconsB[0].c).toMatch(/^__server__:/);
        // …and never on the bootstrap channel the connector acts on.
        expect(bootstrapsB).toHaveLength(0);
      });

      it('stops on tearDown', async () => {
        const route = Route.fromFlat('beaconTearDown');
        server = (
          await createSyncServer(
            route,
            { causalOrdering: true },
            { stateBeaconMs: 20 },
          )
        ).server;
        const socketA = await addClient(server);
        socketA.emit(route.flat, { o: 'originA', r: 'ref' });
        const beacons: ConnectorPayload[] = [];
        socketA.on(stateBeaconEvent(route.flat), (p: ConnectorPayload) =>
          beacons.push(p),
        );
        await server.tearDown();
        await new Promise((resolve) => setTimeout(resolve, 80));
        expect(beacons).toHaveLength(0);
      });
    });

    it('should not start heartbeat when bootstrapHeartbeatMs is not set', async () => {
      const route = Route.fromFlat('noHeartbeat');
      const syncConfig: SyncConfig = { causalOrdering: true };
      const result = await createSyncServer(route, syncConfig);
      server = result.server;
      const events = syncEvents(route.flat);

      const socketA = await addClient(server);
      socketA.emit(route.flat, { o: 'originA', r: 'some-ref' });

      const heartbeats: ConnectorPayload[] = [];
      socketA.on(events.bootstrap, (p: ConnectorPayload) => heartbeats.push(p));

      // Wait — no heartbeat should fire
      await new Promise((resolve) => setTimeout(resolve, 100));

      expect(heartbeats).toHaveLength(0);
    });

    it('should clear latestRef and stop heartbeat on tearDown', async () => {
      const route = Route.fromFlat('bootstrapTearDown');
      const syncConfig: SyncConfig = { bootstrapHeartbeatMs: 50 };
      const result = await createSyncServer(route, syncConfig);
      server = result.server;

      const socketA = await addClient(server);
      socketA.emit(route.flat, { o: 'originA', r: 'pre-teardown' });

      expect(server.latestRef).toBe('pre-teardown');

      await server.tearDown();

      expect(server.latestRef).toBeUndefined();
    });

    it('should work without syncConfig (bootstrap always active)', async () => {
      const route = Route.fromFlat('bootstrapNoSync');
      const io = new IoMem();
      await io.init();
      const bs = new BsMem();
      server = new Server(route, io, bs, { refEvictionIntervalMs: 0 });
      await server.init();
      const events = syncEvents(route.flat);

      // Add first client and send a ref
      const socketA = await addClient(server);
      socketA.emit(route.flat, { o: 'originA', r: 'no-sync-ref' });

      expect(server.latestRef).toBe('no-sync-ref');

      // Add second client — should receive bootstrap even without syncConfig
      const socketB = new SocketMock();
      socketB.connect();

      const bootstrapReceived: ConnectorPayload[] = [];
      socketB.on(events.bootstrap, (p: ConnectorPayload) => {
        bootstrapReceived.push(p);
      });

      await server.addSocket(socketB);

      expect(bootstrapReceived).toHaveLength(1);
      expect(bootstrapReceived[0].r).toBe('no-sync-ref');
    });

    it('should not overwrite latestRef when a client has already pushed', async () => {
      const route = Route.fromFlat('seedGuard');
      const result = await createSyncServer(route, {});
      server = result.server;

      // Client pushes before seedLatestRef is called
      const socketA = await addClient(server);
      socketA.emit(route.flat, { o: 'originA', r: 'client-push-ref' });

      expect(server.latestRef).toBe('client-push-ref');

      // Hub calls seedLatestRef with its own (older) extract
      server.seedLatestRef('seed-ref');

      // The client push should NOT be overwritten
      expect(server.latestRef).toBe('client-push-ref');
    });

    it('should set latestRef via seed when no client has pushed', async () => {
      const route = Route.fromFlat('seedFresh');
      const result = await createSyncServer(route, {});
      server = result.server;

      expect(server.latestRef).toBeUndefined();

      server.seedLatestRef('seed-ref');

      expect(server.latestRef).toBe('seed-ref');
    });
  });

  // =========================================================================
  describe('refLogSize getter', () => {
    it('should expose the default refLogSize', async () => {
      const route = Route.fromFlat('refLogSizeDefault');
      const result = await createSyncServer(route, { requireAck: true });
      server = result.server;

      expect(server.refLogSize).toBe(1000);
    });

    it('should expose a custom refLogSize', async () => {
      const route = Route.fromFlat('refLogSizeCustom');
      const result = await createSyncServer(
        route,
        { requireAck: true },
        { refLogSize: 42 },
      );
      server = result.server;

      expect(server.refLogSize).toBe(42);
    });
  });

  // =========================================================================
  describe('disableLocalCache', () => {
    it('should default to false (local cache enabled)', async () => {
      const route = Route.fromFlat('localCacheDefault');
      const result = await createSyncServer(route, { requireAck: true });
      server = result.server;

      expect(server.isLocalCacheDisabled).toBe(false);
    });

    it('should disable local cache when option is true', async () => {
      const route = Route.fromFlat('localCacheDisabled');
      const io = new IoMem();
      await io.init();
      const bs = new BsMem();
      const logger = new BufferedLogger();

      server = new Server(route, io, bs, {
        logger,
        syncConfig: { requireAck: true },
        refEvictionIntervalMs: 0,
        disableLocalCache: true,
      });
      await server.init();

      expect(server.isLocalCacheDisabled).toBe(true);
    });

    it('should still relay refs between clients when local cache is disabled', async () => {
      const route = Route.fromFlat('localCacheRelay');
      const io = new IoMem();
      await io.init();
      const bs = new BsMem();

      server = new Server(route, io, bs, {
        syncConfig: { requireAck: true },
        refEvictionIntervalMs: 0,
        disableLocalCache: true,
      });
      await server.init();

      const socketA = await addClient(server);
      const socketB = await addClient(server);

      const received: ConnectorPayload[] = [];
      socketB.on(route.flat, (p: ConnectorPayload) => received.push(p));

      socketA.emit(route.flat, { o: 'origin-A', r: 'relay-ref' });

      expect(received).toHaveLength(1);
      expect(received[0].r).toBe('relay-ref');
    });

    it('should still populate ref log when local cache is disabled', async () => {
      const route = Route.fromFlat('localCacheRefLog');
      const io = new IoMem();
      await io.init();
      const bs = new BsMem();

      server = new Server(route, io, bs, {
        syncConfig: { requireAck: true },
        refEvictionIntervalMs: 0,
        disableLocalCache: true,
      });
      await server.init();

      const socketA = await addClient(server);
      await addClient(server);

      socketA.emit(route.flat, { o: 'origin-A', r: 'ref-1' });
      socketA.emit(route.flat, { o: 'origin-A', r: 'ref-2' });

      expect(server.refLog).toHaveLength(2);
      expect(server.refLog[0].r).toBe('ref-1');
      expect(server.refLog[1].r).toBe('ref-2');
    });

    it('should still send bootstrap when local cache is disabled', async () => {
      const route = Route.fromFlat('localCacheBoot');
      const events = syncEvents(route.flat);
      const io = new IoMem();
      await io.init();
      const bs = new BsMem();

      server = new Server(route, io, bs, {
        syncConfig: { requireAck: true },
        refEvictionIntervalMs: 0,
        disableLocalCache: true,
      });
      await server.init();

      const socketA = await addClient(server);
      socketA.emit(route.flat, { o: 'origin-A', r: 'boot-ref' });

      // Add a second client — should get bootstrap
      const socketB = new SocketMock();
      socketB.connect();
      const bootstraps: ConnectorPayload[] = [];
      socketB.on(events.bootstrap, (p: ConnectorPayload) => bootstraps.push(p));
      await server.addSocket(socketB);

      expect(bootstraps).toHaveLength(1);
      expect(bootstraps[0].r).toBe('boot-ref');
    });
  });
});

// .............................................................................
// A route that carries several independent histories. The server holds the
// latest ref of each head and says every one of them: a client that missed
// one history's ref is told it as surely as the history that moved last.
describe('Server — several heads on one route', () => {
  let server: Server;

  afterEach(async () => {
    if (server && !server.isTornDown) {
      await server.tearDown();
    }
  });

  /** The head a ref names: what comes before its first `:`. */
  const headOf = (ref: string): string => ref.slice(0, Math.max(0, ref.indexOf(':')));

  /** A client that records what it hears on `event`, added to the server. */
  const listening = async (event: string): Promise<ConnectorPayload[]> => {
    const seen: ConnectorPayload[] = [];
    const socket = new SocketMock();
    socket.connect();
    socket.on(event, (p: ConnectorPayload) => seen.push(p));
    await server.addSocket(socket);
    return seen;
  };

  it('bootstraps a client with every head, the one that changed last at the end', async () => {
    const route = Route.fromFlat('severalHeads');
    server = (await createSyncServer(route, { causalOrdering: true }, { headOf })).server;
    const events = syncEvents(route.flat);
    const socketA = await addClient(server);
    socketA.emit(route.flat, { o: 'originA', r: 'a:1' } as ConnectorPayload);
    socketA.emit(route.flat, { o: 'originB', r: 'b:1' } as ConnectorPayload);
    // A ref replaces the one of its own head, and no other.
    socketA.emit(route.flat, { o: 'originA', r: 'a:2', p: ['a:1'] } as ConnectorPayload);

    const seen = await listening(events.bootstrap);
    expect(seen.map((p) => p.r)).toEqual(['b:1', 'a:2']);
    expect(seen.map((p) => p.o)).toEqual(['originB', 'originA']);
    expect(seen[0]).not.toHaveProperty('p');
    expect(seen[1].p).toEqual(['a:1']);
    expect(seen.map((p) => p.seq)).toEqual([2, 3]);
    expect(server.latestRef).toBe('a:2');
  });

  it('announces a repeated ref with the number its head last changed at, and its stamp', async () => {
    const route = Route.fromFlat('severalHeadsRepeat');
    server = (
      await createSyncServer(
        route,
        { causalOrdering: true },
        { headOf, stamp: { domain: 'd', hub: 'hub' } },
      )
    ).server;
    const events = syncEvents(route.flat);
    const socketA = await addClient(server);
    socketA.emit(route.flat, { o: 'originA', r: 'a:1', c: 'A', seq: 1 } as ConnectorPayload);
    socketA.emit(route.flat, { o: 'originA', r: 'b:1', c: 'A', seq: 2 } as ConnectorPayload);
    // The sender says a:1 again, having moved on: relayed, the same state.
    socketA.emit(route.flat, { o: 'originA', r: 'a:1', c: 'A', seq: 3 } as ConnectorPayload);

    const seen = await listening(events.bootstrap);
    expect(seen.map((p) => [p.r, p.seq])).toEqual([
      ['a:1', 1],
      ['b:1', 2],
    ]);
    expect(seen.map((p) => p.stamp?.n)).toEqual([1, 2]);
  });

  it('lets a ref return that replaced another of its own head, and only that', async () => {
    const route = Route.fromFlat('severalHeadsReturn');
    server = (await createSyncServer(route, { causalOrdering: true }, { headOf })).server;
    const socketA = await addClient(server);
    const relayed: ConnectorPayload[] = [];
    const socketB = await addClient(server);
    socketB.on(route.flat, (p: ConnectorPayload) => relayed.push(p));

    for (const r of ['a:1', 'b:1', 'a:2', 'a:1', 'b:1']) {
      socketA.emit(route.flat, { o: 'originA', r } as ConnectorPayload);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
    // a:1 is news again once a:2 replaced it; b:1 is still its head's state.
    expect(relayed.map((p) => p.r)).toEqual(['a:1', 'b:1', 'a:2', 'a:1']);
  });

  it('says every head on the state beacon and on the heartbeat', async () => {
    const route = Route.fromFlat('severalHeadsBeacon');
    server = (
      await createSyncServer(
        route,
        { causalOrdering: true, bootstrapHeartbeatMs: 30 },
        { headOf, stateBeaconMs: 30 },
      )
    ).server;
    const events = syncEvents(route.flat);
    const socketA = await addClient(server);
    const beacons: ConnectorPayload[] = [];
    const heartbeats: ConnectorPayload[] = [];
    socketA.on(stateBeaconEvent(route.flat), (p: ConnectorPayload) => beacons.push(p));
    socketA.on(events.bootstrap, (p: ConnectorPayload) => heartbeats.push(p));
    socketA.emit(route.flat, { o: 'originA', r: 'a:1' } as ConnectorPayload);
    socketA.emit(route.flat, { o: 'originA', r: 'b:1' } as ConnectorPayload);

    await vi.waitFor(() => {
      expect(new Set(beacons.map((p) => p.r))).toEqual(new Set(['a:1', 'b:1']));
      expect(new Set(heartbeats.map((p) => p.r))).toEqual(new Set(['a:1', 'b:1']));
    });
  });

  it('seeds a head no client set, and leaves one a client did', async () => {
    const route = Route.fromFlat('severalHeadsSeed');
    server = (await createSyncServer(route, { causalOrdering: true }, { headOf })).server;
    const events = syncEvents(route.flat);
    const socketA = await addClient(server);
    socketA.emit(route.flat, { o: 'originA', r: 'a:1' } as ConnectorPayload);

    server.seedLatestRef('a:0');
    server.seedLatestRef('b:0');

    const seen = await listening(events.bootstrap);
    expect(seen.map((p) => [p.r, p.o])).toEqual([
      ['a:1', 'originA'],
      ['b:0', '__server__'],
    ]);
    expect(server.latestRef).toBe('a:1');
  });

  it('holds one head per route without a headOf, whatever its refs look like', async () => {
    const route = Route.fromFlat('oneHead');
    server = (await createSyncServer(route, { causalOrdering: true })).server;
    const events = syncEvents(route.flat);
    const socketA = await addClient(server);
    socketA.emit(route.flat, { o: 'originA', r: 'a:1' } as ConnectorPayload);
    socketA.emit(route.flat, { o: 'originA', r: 'b:1' } as ConnectorPayload);

    const seen = await listening(events.bootstrap);
    expect(seen.map((p) => [p.r, p.seq])).toEqual([['b:1', 2]]);
  });
});
