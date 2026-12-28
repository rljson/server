// @license
// Copyright (c) 2025 Rljson
//
// Use of this source code is governed by terms that can be
// found in the LICENSE file in the root of this package.

import { BsMem } from '@rljson/bs';
import { hsh } from '@rljson/hash';
import { createSocketPair, Io, IoMem } from '@rljson/io';
import { exampleTableCfg, Route, TableCfg } from '@rljson/rljson';

import { afterEach, describe, expect, it } from 'vitest';

import { Client } from '../src/client';
import { Server, ServerOptions } from '../src/server';
import { gateEvent, uploadLimits } from '../src/upload';

// .............................................................................
const route = Route.fromFlat('uploads');

const notesCfg = exampleTableCfg({ key: 'notes' });

const parentsCfg: TableCfg = {
  ...exampleTableCfg({ key: 'parents' }),
  columns: [
    { key: '_hash', titleLong: 'Hash', titleShort: 'Hash', type: 'string' },
    { key: 'a', titleLong: 'Column A', titleShort: 'A', type: 'string' },
    {
      key: 'child',
      titleLong: 'Child',
      titleShort: 'Child',
      type: 'string',
      ref: { type: 'components', tableKey: 'notes' },
    },
  ],
};

const note = hsh({ a: 'note', b: 1 });
const parent = hsh({ a: 'parent', child: note._hash });

const rows = (table: string, data: object[]) => ({
  [table]: { _data: data, _type: 'components' },
});

const memIo = async (): Promise<IoMem> => {
  const io = new IoMem();
  await io.init();
  await io.isReady();
  return io;
};

let tearDowns: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  for (const tearDown of tearDowns.reverse()) await tearDown();
  tearDowns = [];
});

/**
 * A server, a client that uploads and an observer that records the refs the
 * server relays.
 * @param options - The server's options.
 * @returns The parts.
 */
const setup = async (options: ServerOptions = { upload: {} }) => {
  const serverIo = await memIo();
  const server = new Server(route, serverIo, new BsMem(), options);
  await server.init();
  tearDowns.push(() => server.tearDown());

  const [serverSide, clientSide] = createSocketPair();
  serverSide.connect();
  await server.addSocket(serverSide);
  const client = new Client(clientSide, await memIo(), new BsMem(), route);
  await client.init();
  tearDowns.push(() => client.tearDown());

  const [observerServerSide, observerSide] = createSocketPair();
  observerServerSide.connect();
  await server.addSocket(observerServerSide);
  const relayed: string[] = [];
  observerSide.on(route.flat, (payload: { r: string }) =>
    relayed.push(payload.r),
  );

  const hub: Io = client.peerStores.io!;
  return { server, serverIo, client, hub, relayed };
};

// .............................................................................
describe('uploadLimits', () => {
  it('fills in the defaults', () => {
    expect(uploadLimits()).toEqual({
      maxBatchBytes: 900_000,
      maxBatchRows: 1000,
      maxRowBytes: 900_000,
    });
  });

  it('keeps the limits given', () => {
    expect(uploadLimits({ maxBatchRows: 5 }).maxBatchRows).toBe(5);
  });
});

// .............................................................................
describe('Server with uploads on', () => {
  describe('guards the writes of clients', () => {
    it('writes rows within the limits into its own store', async () => {
      const { hub, serverIo } = await setup();
      await hub.createOrExtendTable({ tableCfg: notesCfg });
      await hub.write({ data: rows('notes', [note]) as any });

      const stored = await serverIo.readRowsByHashes!({
        table: 'notes',
        hashes: [note._hash],
      });
      expect(stored['notes']!._data).toHaveLength(1);
    });

    it('refuses a write with too many bytes', async () => {
      const { hub } = await setup({ upload: { maxBatchBytes: 50 } });
      await hub.createOrExtendTable({ tableCfg: notesCfg });

      await expect(
        hub.write({ data: rows('notes', [note]) as any }),
      ).rejects.toThrow(/bytes, more than the 50 allowed/);
    });

    it('refuses a write with too many rows', async () => {
      const { hub } = await setup({ upload: { maxBatchRows: 1 } });
      await hub.createOrExtendTable({ tableCfg: notesCfg });
      const other = hsh({ a: 'other', b: 2 });

      await expect(
        hub.write({ data: rows('notes', [note, other]) as any }),
      ).rejects.toThrow(/The write has 2 rows, more than the 1 allowed/);
    });

    it('refuses a row with too many bytes, naming it', async () => {
      const { hub } = await setup({ upload: { maxRowBytes: 10 } });
      await hub.createOrExtendTable({ tableCfg: notesCfg });

      await expect(
        hub.write({ data: rows('notes', [note]) as any }),
      ).rejects.toThrow(`Row "${note._hash}" of table "notes" has`);
    });

    it('refuses table definitions written as rows', async () => {
      const { hub } = await setup();

      await expect(
        hub.write({
          data: { tableCfgs: { _data: [notesCfg], _type: 'tableCfgs' } } as any,
        }),
      ).rejects.toThrow(/created with createOrExtendTable/);
    });

    it('creates a table it lacks and keeps the same definition', async () => {
      const { hub, serverIo } = await setup();
      await hub.createOrExtendTable({ tableCfg: notesCfg });
      await hub.createOrExtendTable({ tableCfg: notesCfg });

      expect(await serverIo.tableExists('notes')).toBe(true);
    });

    it('accepts the current definition of a table that was extended', async () => {
      const { hub, serverIo } = await setup();
      const old = { ...notesCfg, columns: notesCfg.columns.slice(0, 2) };
      await serverIo.createOrExtendTable({ tableCfg: old });
      await serverIo.createOrExtendTable({ tableCfg: notesCfg });

      await hub.createOrExtendTable({ tableCfg: notesCfg });
    });

    it('refuses a different definition of a table it has', async () => {
      const { hub } = await setup();
      await hub.createOrExtendTable({ tableCfg: notesCfg });

      await expect(
        hub.createOrExtendTable({
          tableCfg: { ...notesCfg, isHead: false },
        }),
      ).rejects.toThrow('Table "notes" exists with a different definition');
    });
  });

  describe('refuses what a store would not survive', () => {
    it('names of tables that are no plain names', async () => {
      const { hub } = await setup();
      for (const key of ['my-table', 'e(a TEXT); --', 'constructor', '']) {
        await expect(
          hub.createOrExtendTable({ tableCfg: { ...notesCfg, key } }),
        ).rejects.toThrow(`"${key}" is not a valid name of a table`);
      }
    });

    it('names of columns that are no plain names', async () => {
      const { hub, serverIo } = await setup();
      const [first] = notesCfg.columns;
      for (const key of ['a b', 'toString', '_id']) {
        const columns = [...notesCfg.columns, { ...first, key }];
        await expect(
          hub.createOrExtendTable({ tableCfg: { ...notesCfg, columns } }),
        ).rejects.toThrow(
          `"${key}" is not a valid name of a column of "notes"`,
        );
      }
      expect(await serverIo.tableExists('notes')).toBe(false);
    });

    it('rows of a table that calls itself tableCfgs', async () => {
      const { hub, serverIo } = await setup();
      await hub.createOrExtendTable({ tableCfg: notesCfg });
      const unknown = hsh({ a: 'x', unknown: 1 });
      await expect(
        hub.write({
          data: { notes: { _type: 'tableCfgs', _data: [unknown] } } as any,
        }),
      ).rejects.toThrow('Table "notes" does not hold table definitions');
      expect(await serverIo.rowCount('notes')).toBe(0);
    });
  });

  describe('gates announced refs', () => {
    it('answers with the error when the store cannot be read', async () => {
      const { hub, client, relayed, serverIo } = await setup();
      await hub.createOrExtendTable({ tableCfg: notesCfg });
      await hub.write({ data: rows('notes', [note]) as any });
      const rawTableCfgs = serverIo.rawTableCfgs.bind(serverIo);
      serverIo.rawTableCfgs = () => Promise.reject(new Error('store down'));

      expect(await client.announce(note._hash)).toEqual({
        r: note._hash,
        held: false,
        error: 'Error: store down',
      });
      expect(relayed).toEqual([]);

      serverIo.rawTableCfgs = rawTableCfgs;
      expect((await client.announce(note._hash)).held).toBe(true);
    });

    it('tries onRefArrived again when the ref is announced again', async () => {
      let calls = 0;
      const { hub, client, relayed } = await setup({
        upload: {},
        onRefArrived: () => {
          if (++calls === 1) throw new Error('archive down');
        },
      });
      await hub.createOrExtendTable({ tableCfg: notesCfg });
      await hub.write({ data: rows('notes', [note]) as any });

      expect((await client.announce(note._hash)).held).toBe(false);
      expect((await client.announce(note._hash)).held).toBe(true);
      expect(calls).toBe(2);
      expect(relayed).toEqual([note._hash]);
    });

    it('holds back an incomplete ref and names what is missing', async () => {
      const { hub, client, relayed } = await setup();
      await hub.createOrExtendTable({ tableCfg: notesCfg });
      await hub.createOrExtendTable({ tableCfg: parentsCfg });
      await hub.write({ data: rows('parents', [parent]) as any });

      const answer = await client.announce(parent._hash);

      expect(answer).toEqual({
        r: parent._hash,
        held: false,
        missing: [{ table: 'notes', hash: note._hash }],
      });
      expect(relayed).toEqual([]);
    });

    it('relays the ref once everything is there and answers held', async () => {
      const { hub, client, relayed } = await setup();
      await hub.createOrExtendTable({ tableCfg: notesCfg });
      await hub.createOrExtendTable({ tableCfg: parentsCfg });
      await hub.write({ data: rows('parents', [parent]) as any });
      await client.announce(parent._hash);

      await hub.write({ data: rows('notes', [note]) as any });
      const answer = await client.announce(parent._hash);

      expect(answer).toEqual({ r: parent._hash, held: true });
      expect(relayed).toEqual([parent._hash]);
    });

    it('answers held for a ref relayed before', async () => {
      const { hub, client, relayed } = await setup();
      await hub.createOrExtendTable({ tableCfg: notesCfg });
      await hub.write({ data: rows('notes', [note]) as any });
      await client.announce(note._hash);

      const answer = await client.announce(note._hash);

      expect(answer).toEqual({ r: note._hash, held: true });
      expect(relayed).toEqual([note._hash]);
    });

    it('relays a ref announced twice at once only once', async () => {
      const { hub, client, relayed } = await setup();
      await hub.createOrExtendTable({ tableCfg: notesCfg });
      await hub.write({ data: rows('notes', [note]) as any });

      const answers = await Promise.all([
        client.announce(note._hash),
        client.announce(note._hash),
      ]);

      expect(answers.every((answer) => answer.held)).toBe(true);
      expect(relayed).toEqual([note._hash]);
    });

    it('answers with the error when onRefArrived drops the ref', async () => {
      const { hub, client, relayed } = await setup({
        upload: {},
        onRefArrived: () => {
          throw new Error('archive down');
        },
      });
      await hub.createOrExtendTable({ tableCfg: notesCfg });
      await hub.write({ data: rows('notes', [note]) as any });

      const answer = await client.announce(note._hash);

      expect(answer).toEqual({
        r: note._hash,
        held: false,
        error: 'Error: archive down',
      });
      expect(relayed).toEqual([]);
    });

    it('needs the local cache', async () => {
      const io = await memIo();
      expect(
        () =>
          new Server(route, io, new BsMem(), {
            upload: {},
            disableLocalCache: true,
          }),
      ).toThrow('Uploads need the local cache');
    });
  });
});

// .............................................................................
describe('Server with uploads off', () => {
  it('relays without answering on the gate event', async () => {
    const { client, relayed } = await setup({});
    const answers: unknown[] = [];
    const down = (client as any)._socketToServer;
    down.on(gateEvent(route.flat), (answer: unknown) => answers.push(answer));

    await expect(
      client.announce(note._hash, { timeoutMs: 20 }),
    ).rejects.toThrow(
      `The server did not answer "${note._hash}" within 20 ms. ` +
        'Are uploads switched on there?',
    );
    expect(relayed).toEqual([note._hash]);
    expect(answers).toEqual([]);
  });
});

// .............................................................................
describe('Client.announce', () => {
  it('needs a route', async () => {
    const [, clientSide] = createSocketPair();
    const client = new Client(clientSide, await memIo(), new BsMem());

    await expect(client.announce('ref')).rejects.toThrow(
      'The client was created without a route',
    );
  });

  it('ignores answers about other refs', async () => {
    const { hub, client, server } = await setup();
    await hub.createOrExtendTable({ tableCfg: notesCfg });
    await hub.write({ data: rows('notes', [note]) as any });
    const serverSide = (server as any)._clients.values().next().value.ioDown;

    const pending = client.announce(note._hash);
    serverSide.emit(gateEvent(route.flat), { r: 'other', held: true });

    expect(await pending).toEqual({ r: note._hash, held: true });
  });
});
