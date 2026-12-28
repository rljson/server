// @license
// Copyright (c) 2025 Rljson
//
// Use of this source code is governed by terms that can be
// found in the LICENSE file in the root of this package.

import { DbEvents, DbHookDecision, DbWriteEvent, MissingRow } from '@rljson/db';
import { hip } from '@rljson/hash';
import { isValidFieldName, TableCfg } from '@rljson/rljson';

// .............................................................................
/**
 * Switches uploads on for a server: limits on what a client writes into the
 * server's stores, and a ref relayed only once the server's own store holds
 * everything under it.
 */
export interface UploadOptions {
  /** The most bytes of one write, as JSON. Default 900 000. */
  maxBatchBytes?: number;

  /** The most rows of one write, over all its tables. Default 1000. */
  maxBatchRows?: number;

  /** The most bytes of a single row, as JSON. Default 900 000. */
  maxRowBytes?: number;
}

// .............................................................................
/** The upload limits, with every default filled in. */
export type UploadLimits = Required<UploadOptions>;

// .............................................................................
/**
 * Fills in the defaults of the upload limits.
 * @param options - The limits given.
 * @returns Every limit.
 */
export const uploadLimits = (options: UploadOptions = {}): UploadLimits => ({
  maxBatchBytes: options.maxBatchBytes ?? 900_000,
  maxBatchRows: options.maxBatchRows ?? 1000,
  maxRowBytes: options.maxRowBytes ?? 900_000,
});

// .............................................................................
/**
 * What a server answers a client that announced a ref, on
 * {@link gateEvent}.
 */
export interface GateAnswer {
  /** The ref announced. */
  r: string;

  /** Whether the server holds everything under the ref and relayed it. */
  held: boolean;

  /**
   * The rows the server still lacks, at most `maxBatchRows` of them. Absent
   * when the ref is held or was refused for another reason.
   */
  missing?: MissingRow[];

  /** Why the ref was not relayed although nothing is missing. */
  error?: string;
}

// .............................................................................
/** How a client waits for the answer to an announced ref. */
export interface AnnounceOptions {
  /** How long to wait for the answer, in ms. Default 30 000. */
  timeoutMs?: number;
}

// .............................................................................
/**
 * The event a server answers an announced ref on, while uploads are on.
 * @param route - The flat route.
 * @returns The event name.
 */
export const gateEvent = (route: string): string => `${route}:gate`;

// .............................................................................
const _bytes = (value: unknown): number =>
  Buffer.byteLength(JSON.stringify(value));

const _hashOf = (cfg: TableCfg): string =>
  hip(structuredClone(cfg), {
    updateExistingHashes: true,
    throwOnWrongHashes: false,
  })._hash as string;

// .............................................................................
/**
 * Checks a write against the limits: the size of the write, its number of
 * rows and the size of each row.
 * @param event - The write.
 * @param limits - The limits.
 * @returns The refusal, or nothing.
 */
const _checkWrite = (
  event: DbWriteEvent,
  limits: UploadLimits,
): DbHookDecision => {
  const data = event.data!;

  if ('tableCfgs' in data) {
    return {
      refuse: 'Table definitions are created with createOrExtendTable',
    };
  }

  const batchBytes = _bytes(data);
  if (batchBytes > limits.maxBatchBytes) {
    return {
      refuse:
        `The write has ${batchBytes} bytes, ` +
        `more than the ${limits.maxBatchBytes} allowed`,
    };
  }

  let rows = 0;
  for (const table of event.tables) {
    // A store checks no columns in a table that calls itself `tableCfgs`
    if (data[table]!._type === 'tableCfgs') {
      return {
        refuse: `Table "${table}" does not hold table definitions`,
      };
    }

    for (const row of data[table]!._data) {
      rows++;
      const rowBytes = _bytes(row);
      if (rowBytes > limits.maxRowBytes) {
        return {
          refuse:
            `Row "${row._hash}" of table "${table}" has ${rowBytes} bytes, ` +
            `more than the ${limits.maxRowBytes} allowed`,
        };
      }
    }
  }

  if (rows > limits.maxBatchRows) {
    return {
      refuse:
        `The write has ${rows} rows, ` +
        `more than the ${limits.maxBatchRows} allowed`,
    };
  }

  return undefined;
};

// .............................................................................
/**
 * Whether a client may name a table or a column like this. Stores put names
 * into SQL and use them as keys of objects, so a name is plain lowerCamelCase
 * and not that of something every object inherits, like `constructor`.
 * @param name - The name.
 * @returns True when it may.
 */
const _isAllowedName = (name: unknown): boolean =>
  typeof name === 'string' && isValidFieldName(name) && !(name in {});

// .............................................................................
/**
 * Checks a table definition: its names, and that a table the store has keeps
 * its definition.
 * @param event - The createOrExtendTable.
 * @returns The refusal, or nothing.
 */
const _checkTableCfg = async (event: DbWriteEvent): Promise<DbHookDecision> => {
  const cfg = event.tableCfg!;

  if (!_isAllowedName(cfg.key)) {
    return { refuse: `"${cfg.key}" is not a valid name of a table` };
  }
  for (const { key } of cfg.columns) {
    // `_hash` is the one column every table has
    if (key !== '_hash' && !_isAllowedName(key)) {
      return {
        refuse: `"${key}" is not a valid name of a column of "${cfg.key}"`,
      };
    }
  }

  const existing = (await event.io.rawTableCfgs()).filter(
    (other) => other.key === cfg.key,
  );
  if (existing.length === 0) return undefined;

  const hash = _hashOf(cfg);
  if (existing.some((other) => _hashOf(other) === hash)) return undefined;

  return {
    refuse: `Table "${cfg.key}" exists with a different definition`,
  };
};

// .............................................................................
/**
 * Guards every write that passes an event model with the upload limits.
 * A table that exists keeps its definition; a different one is refused.
 * @param events - The event model, e.g. the one of a server's `db`.
 * @param limits - The limits.
 * @returns A function that removes the guard again.
 */
export const guardUploads = (
  events: DbEvents,
  limits: UploadLimits,
): (() => void) =>
  events.beforeWrite(
    (event) =>
      event.operation === 'write'
        ? _checkWrite(event, limits)
        : _checkTableCfg(event),
    { name: 'upload' },
  );
