// @license
// Copyright (c) 2025 Rljson
//
// Use of this source code is governed by terms that can be
// found in the LICENSE file in the root of this package.

import { IoMem } from '@rljson/io';

import { describe, expectTypeOf, it } from 'vitest';

import type {
  HubRoutesOptions,
  HubRouteStores,
  PortCheck,
  PortHandshake,
  PortTransport,
  SyncGroupsConfig,
} from '../src/index.ts';

// .............................................................................
// The public types as apps implement them. Checked by the compiler only
// (vitest typecheck, tsconfig.typecheck.json): a test here fails when a
// change of a type breaks the build of an app written against an earlier
// release.
// .............................................................................

/** Stores for a hub server. */
const stores = async (): Promise<HubRouteStores> => ({ io: new IoMem() });

describe('PortTransport', () => {
  it('takes a transport written before sync groups, with a boolean check', () => {
    // Kept as a transport of 0.5.1 kept it: a check that answers a boolean.
    let check: (handshake: PortHandshake) => boolean = () => true;
    const transport: PortTransport = {
      accept: (c) => (check = c),
      onConnection: () => undefined,
      close: async () => undefined,
    };

    expectTypeOf(transport.acceptVerdicts).toEqualTypeOf<
      ((check: PortCheck) => void) | undefined
    >();
    expectTypeOf(check).returns.toEqualTypeOf<boolean>();
  });

  it('takes a transport that awaits verdicts', () => {
    let check: PortCheck = () => true;
    const transport: PortTransport = {
      accept: (c) => (check = c),
      acceptVerdicts: (c) => (check = c),
      onConnection: () => undefined,
      close: async () => undefined,
    };

    expectTypeOf(transport).toHaveProperty('acceptVerdicts');
    expectTypeOf(check).returns.toExtend<
      boolean | { allowed: boolean } | Promise<{ allowed: boolean }>
    >();
  });
});

describe('HubRoutesOptions', () => {
  it('takes a store factory with the route only, or with the sync group of 0.6.0', () => {
    const before: HubRoutesOptions = {
      createStores: (treeKey: string) => (treeKey ? stores() : stores()),
    };
    const of060: HubRoutesOptions = {
      createStores: (_treeKey: string, syncGroupId?: string) =>
        syncGroupId === undefined ? stores() : stores(),
    };

    expectTypeOf(before.createStores).parameters.toEqualTypeOf<[string]>();
    expectTypeOf(of060.createSyncGroupStores).toEqualTypeOf<
      | ((treeKey: string, syncGroupId: string) => Promise<HubRouteStores>)
      | undefined
    >();
  });
});

describe('SyncGroupsConfig', () => {
  it('requires a store factory of its own', () => {
    // @ts-expect-error Sync group mode needs createStores.
    const withoutStores: SyncGroupsConfig = {
      authorizeSubscription: () => true,
    };
    const withStores: SyncGroupsConfig = {
      authorizeSubscription: () => true,
      createStores: (treeKey, syncGroupId) =>
        treeKey === syncGroupId ? stores() : stores(),
    };

    expectTypeOf(withoutStores).toEqualTypeOf<SyncGroupsConfig>();
    expectTypeOf(withStores.createStores).parameters.toEqualTypeOf<
      [string, string]
    >();
  });
});
