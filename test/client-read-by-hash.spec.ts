// @license
// Copyright (c) 2025 Rljson
//
// Use of this source code is governed by terms that can be
// found in the LICENSE file in the root of this package.

import { BsMem } from '@rljson/bs';
import { createSocketPair, IoMem } from '@rljson/io';
import { exampleTableCfg, Route } from '@rljson/rljson';

import { afterEach, describe, expect, it } from 'vitest';

import { Client } from '../src/client';
import { Server } from '../src/server';

const TABLE = 'notes';
const route = Route.fromFlat('readByHash');

const memIo = async (): Promise<IoMem> => {
  const io = new IoMem();
  await io.init();
  await io.isReady();
  return io;
};

const rowsOf = async (io: IoMem): Promise<{ _hash: string; a: string }[]> => {
  const dumped = (await io.dumpTable({ table: TABLE })) as Record<
    string,
    { _data: { _hash: string; a: string }[] }
  >;
  return dumped[TABLE]!._data;
};

const hashesOf = async (io: IoMem): Promise<string[]> =>
  (await rowsOf(io)).map((row) => row._hash);

const hashOf = async (io: IoMem, a: string): Promise<string> =>
  (await rowsOf(io)).find((row) => row.a === a)!._hash;

let tearDowns: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const tearDown of tearDowns.reverse()) await tearDown();
  tearDowns = [];
});

/**
 * A server whose own store holds three rows, and a client connected to it.
 * @param clientKnowsTable - Whether the client's own store has the table.
 * @returns The server's store, the client's store and the client.
 */
const setup = async (clientKnowsTable: boolean) => {
  const serverIo = await memIo();
  await serverIo.createOrExtendTable({
    tableCfg: exampleTableCfg({ key: TABLE }),
  });
  await serverIo.write({
    data: {
      [TABLE]: {
        _data: [
          { a: 'one', b: 1 },
          { a: 'two', b: 2 },
          { a: 'three', b: 3 },
        ],
        _hash: '',
        _type: 'components',
      },
    },
  });
  const server = new Server(route, serverIo, new BsMem());
  await server.init();

  const clientIo = await memIo();
  if (clientKnowsTable) {
    await clientIo.createOrExtendTable({
      tableCfg: exampleTableCfg({ key: TABLE }),
    });
  }

  const [serverSide, clientSide] = createSocketPair();
  serverSide.connect();
  await server.addSocket(serverSide);
  const client = new Client(clientSide, clientIo, new BsMem(), route);
  await client.init();

  tearDowns.push(() => server.tearDown());
  tearDowns.push(() => client.tearDown());
  return { serverIo, clientIo, client };
};

describe('Client reads rows by hash through the hub', () => {
  it('reads rows only the server holds', async () => {
    const { serverIo, client } = await setup(true);
    const result = await client.io!.readRowsByHashes!({
      table: TABLE,
      hashes: [await hashOf(serverIo, 'one'), await hashOf(serverIo, 'three')],
    });

    expect(result[TABLE]!._data.map((row) => row['a']).sort()).toEqual([
      'one',
      'three',
    ]);
  });

  it('keeps what it read in its own store', async () => {
    const { serverIo, clientIo, client } = await setup(true);
    const hashes = await hashesOf(serverIo);

    await client.io!.readRowsByHashes!({ table: TABLE, hashes });

    expect((await hashesOf(clientIo)).sort()).toEqual([...hashes].sort());
  });

  it('reads rows of a table its own store lacks', async () => {
    const { serverIo, client } = await setup(false);
    const hashes = await hashesOf(serverIo);

    const result = await client.io!.readRowsByHashes!({
      table: TABLE,
      hashes,
    });

    expect(result[TABLE]!._data).toHaveLength(3);
  });

  it('reads the server alone through peerStores', async () => {
    const { serverIo, client } = await setup(false);
    const hashes = await hashesOf(serverIo);

    const result = await client.peerStores.io!.readRowsByHashes!({
      table: TABLE,
      hashes,
    });

    expect(result[TABLE]!._data).toHaveLength(3);
  });

  it('reads rows by a where query', async () => {
    const { client } = await setup(false);

    const result = await client.io!.readRows({
      table: TABLE,
      where: { b: 2 },
    });

    expect(result[TABLE]!._data.map((row) => row['a'])).toEqual(['two']);
  });

  it('reads the table definitions of the server', async () => {
    const { client } = await setup(false);

    const cfgs = await client.peerStores.io!.rawTableCfgs();

    expect(cfgs.map((cfg) => cfg.key)).toContain(TABLE);
  });
});
