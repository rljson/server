// @license
// Copyright (c) 2025 Rljson
//
// Use of this source code is governed by terms that can be
// found in the LICENSE file in the root of this package.

import { BlobBlock, BlobProperties, BsPeer } from '@rljson/bs';
import { Io, IoPeer } from '@rljson/io';
import { Rljson, Route, RouteHolders } from '@rljson/rljson';

import { noopLogger, ServerLogger } from './logger.ts';
import { normalizeSocketBundle, SocketLike } from './socket-bundle.ts';

/** A row read: a table and a where clause, as for `Io.readRows`. */
export type ReadRowsRequest = Parameters<Io['readRows']>[0];

/** A batch read: a table and row hashes, as for `Io.readRowsByHashes`. */
export type ReadByHashesRequest = Parameters<
  NonNullable<Io['readRowsByHashes']>
>[0];

// #############################################################################
/**
 * The events a hub and its clients exchange about which node a connection
 * belongs to.
 */
export const peerReadEvents = {
  /**
   * Sent by a client to its hub, with `{ nodeId }`: the node this connection
   * belongs to. The hub names that node as the source of the refs it relays
   * from this connection.
   */
  hello: '__peer:hello',

  /**
   * Sent by a hub to a new connection, without arguments: asks its client
   * for a hello. A hello the client sent before the hub listened — a route
   * the hub was still creating — would otherwise be lost.
   */
  who: '__peer:who',
} as const;

// #############################################################################
/**
 * Opens a connection to a peer.
 *
 * Resolves `undefined` when the node cannot be reached — no address, the hub
 * itself, a node from another site. Should give up when `signal` aborts.
 * @param nodeId - The node to connect to.
 * @param signal - Aborts when the connection took too long.
 * @returns The connected socket, or undefined.
 */
export type ConnectPeer = (
  nodeId: string,
  signal: AbortSignal,
) => Promise<SocketLike | undefined>;

// #############################################################################
/**
 * Options of {@link PeerReads}.
 */
export interface PeerReadsOptions {
  /**
   * This node's id. A client sends it to its hub, so the hub can name this
   * node as the source of the refs it relays.
   */
  nodeId: string;

  /** Opens a connection to a peer. */
  connect: ConnectPeer;

  /**
   * Longest a row read or a blob lookup waits for the peers before the caller
   * asks the hub. Default 1000 ms.
   */
  timeoutMs?: number;

  /**
   * Longest one block may take on a peer. A block is up to 4 MB, which takes
   * longer than a row. Default 10 000 ms.
   */
  blobTimeoutMs?: number;

  /** Longest opening a connection to a peer may take. Default 3000 ms. */
  connectTimeoutMs?: number;

  /**
   * How long a node stays a source after the last ref it sent. Default
   * 60 000 ms.
   */
  sourceTtlMs?: number;

  /**
   * How many sources a small read asks at once — rows by a where clause, a
   * blob's block list or properties, an existence check. Default 2.
   */
  maxSourcesPerRead?: number;

  /**
   * How many peers bulk reads — rows by their hashes, blocks — keep busy at
   * once. Default 4.
   */
  maxBusyPeers?: number;

  /** How many bulk reads one peer serves at once. Default 2. */
  maxReadsPerPeer?: number;

  /**
   * The other nodes of this node's site, asked after the holders and before
   * the hub. Called on every read, so it may change. None when omitted.
   */
  siteNodes?: () => readonly string[];

  /** How many peer connections stay open at once. Default 8. */
  maxConnections?: number;

  /** A peer connection unused for this long is closed. Default 60 000 ms. */
  idleMs?: number;

  /**
   * A peer that failed — refused, timed out, broke off — is skipped for this
   * long, unless it shows sooner that it is up: by sending a ref, or by
   * holding the current ref when the hub names it. Default 30 000 ms.
   */
  downMs?: number;

  /** Logger for connection and failure events. */
  logger?: ServerLogger;

  /**
   * The route whose relayed refs name the sources. A client takes its own
   * route when this is omitted; give it when the client has none because
   * an agent owns the route's connector.
   */
  route?: Route;
}

// #############################################################################
/**
 * What peer reads achieved so far.
 */
export interface PeerReadStats {
  /** Reads a peer answered. */
  hits: number;

  /**
   * Bulk reads that waited for a peer, because every peer that could answer
   * was serving as many as it may.
   */
  waits: number;

  /** Per node, what it answered. */
  bySource: Record<string, PeerReadSourceStats>;

  /**
   * What the hub answered because no peer could, as the reads that fall back
   * to it count it ({@link PeerReads.creditHub}). With `bySource` it says how
   * much of a catch-up the peers carried.
   */
  hub: PeerReadSourceStats;

  /** Reads at least one source was asked for, and none answered. */
  misses: number;

  /**
   * Times a peer failed — refused, timed out or broke off — and was set
   * aside for `downMs`. Reads in flight on it when it failed count once.
   */
  failures: number;
}

// .............................................................................
/** What one peer answered. */
export interface PeerReadSourceStats {
  /** Reads it answered. */
  reads: number;

  /** Rows it sent. */
  rows: number;

  /** Bytes of blocks it sent. */
  bytes: number;
}

// .............................................................................
/** An open connection to one peer. */
interface PeerLink {
  readonly nodeId: string;
  readonly io: IoPeer;
  readonly bs: BsPeer;
  readonly disconnect: () => void;
  readonly isConnected: () => boolean;
  /**
   * Calls `listener` the moment the connection ends, so a read in flight ends
   * with it instead of waiting out its timeout: with {@link PeerLost} when
   * the peer went away, with {@link PeerRetired} when this side closed the
   * link. At once when it has ended already.
   *
   * A listener, removed again, rather than a promise every read races: a
   * race against a promise that outlives it stays registered on it, and
   * holds the read's answer — a block of up to 4 MB — for as long as the
   * link lives.
   * @returns Removes the listener.
   */
  readonly onEnd: (listener: (error: Error) => void) => () => void;
  /** Whether this side closed the link (idle, pool full, close). */
  retired: boolean;
  idleTimer?: ReturnType<typeof setTimeout>;
  lastUsed: number;
}

/** The outcome of asking one peer. */
type Attempt<T> =
  | { kind: 'hit'; nodeId: string; value: T }
  | { kind: 'miss' }
  | { kind: 'failed' };

// #############################################################################
/**
 * Reads data directly from the peers that sent it, before the hub is asked.
 *
 * An optimization, never a duty: every read answers `undefined` when no peer
 * could help — no source known, the source gone, slow or without the data —
 * and the caller then asks the hub as before. A read never throws and never
 * waits longer than {@link PeerReadsOptions.timeoutMs}.
 *
 * A peer answers from its own local store only and never forwards the
 * question, so a request costs one hop.
 *
 * Which peers are asked, in this order: the nodes that recently sent refs to
 * this client ({@link noteSource}), newest first; the holders of the route's
 * current ref, then those of older refs, as the hub names them
 * ({@link setHolders}); the other nodes of the site
 * ({@link PeerReadsOptions.siteNodes}). A read carries no ref, so the sources
 * are a hint. A wrong hint costs a quick "don't have it"; a peer that fails is
 * skipped for {@link PeerReadsOptions.downMs}, or until it sends a ref or the
 * hub names it holder of the current ref it did not hold before.
 *
 * How they are asked: a small read asks the first few at once and takes the
 * first answer. A bulk read — rows by their hashes, a block — asks one peer,
 * the least busy in that order, and the next one on a miss, so a catch-up is
 * spread over the peers and each block is sent once. A bulk read waits for
 * room while each peer it may ask serves
 * {@link PeerReadsOptions.maxReadsPerPeer} already, or
 * {@link PeerReadsOptions.maxBusyPeers} peers are busy; the hub is asked when
 * every peer missed or the read's time is over.
 */
export class PeerReads {
  private readonly _options: Required<
    Omit<PeerReadsOptions, 'logger' | 'route' | 'siteNodes'>
  >;
  private readonly _siteNodes: () => readonly string[];
  private readonly _logger: ServerLogger;

  /** Source node → when it last sent a ref. Insertion order is recency. */
  private readonly _sources = new Map<string, number>();

  /** Node → until when it is skipped. */
  private readonly _down = new Map<string, number>();

  /** Per node, the newest ref it holds, as the hub last named them. */
  private _holders: RouteHolders = {};

  /** The ref the hub last named the holders with: the route's current state. */
  private _currentRef?: string;

  /** Bulk reads in flight per node. */
  private readonly _inFlight = new Map<string, number>();

  /** Bulk reads waiting for room, woken when a read ends. */
  private _waiting: Array<() => void> = [];

  private readonly _links = new Map<string, PeerLink>();
  private readonly _opening = new Map<string, Promise<PeerLink | undefined>>();
  private readonly _hubStats: PeerReadSourceStats = {
    reads: 0,
    rows: 0,
    bytes: 0,
  };
  private readonly _stats: Omit<PeerReadStats, 'bySource' | 'hub'> = {
    hits: 0,
    waits: 0,
    misses: 0,
    failures: 0,
  };
  private readonly _bySource = new Map<string, PeerReadSourceStats>();
  private _closed = false;

  // ...........................................................................
  /**
   * Creates the peer reads of one node.
   * @param options - Identity, connect function and bounds.
   */
  constructor(options: PeerReadsOptions) {
    this._logger = options.logger ?? noopLogger;
    this._siteNodes = options.siteNodes ?? (() => []);
    this._options = {
      nodeId: options.nodeId,
      connect: options.connect,
      timeoutMs: options.timeoutMs ?? 1000,
      blobTimeoutMs: options.blobTimeoutMs ?? 10_000,
      connectTimeoutMs: options.connectTimeoutMs ?? 3000,
      sourceTtlMs: options.sourceTtlMs ?? 60_000,
      maxSourcesPerRead: options.maxSourcesPerRead ?? 2,
      maxBusyPeers: options.maxBusyPeers ?? 4,
      maxReadsPerPeer: options.maxReadsPerPeer ?? 2,
      maxConnections: options.maxConnections ?? 8,
      idleMs: options.idleMs ?? 60_000,
      downMs: options.downMs ?? 30_000,
    };
  }

  // ...........................................................................
  /**
   * Creates peer reads whose peers can never be reached, for tests and docs.
   * @param options - Overrides.
   * @returns The peer reads.
   */
  static example(options: Partial<PeerReadsOptions> = {}): PeerReads {
    return new PeerReads({
      nodeId: 'node-example',
      connect: async () => undefined,
      ...options,
    });
  }

  // ...........................................................................
  /** This node's id. */
  get nodeId(): string {
    return this._options.nodeId;
  }

  // ...........................................................................
  /** What peer reads achieved so far. */
  get stats(): PeerReadStats {
    const bySource: Record<string, PeerReadSourceStats> = {};
    for (const [nodeId, source] of this._bySource) {
      bySource[nodeId] = { ...source };
    }
    return { ...this._stats, bySource, hub: { ...this._hubStats } };
  }

  // ...........................................................................
  /**
   * The nodes a read would ask right now, in the order it asks them: recent
   * senders, holders of the current ref, holders of older refs, the other
   * nodes of the site. Without this node and the peers that are down.
   */
  get sources(): string[] {
    return this._rankedSources();
  }

  // ...........................................................................
  /** The holders as the hub last named them. */
  get holders(): RouteHolders {
    return { ...this._holders };
  }

  // ...........................................................................
  /** The nodes with an open connection. */
  get connectedPeers(): string[] {
    return [...this._links.keys()];
  }

  // ...........................................................................
  /** Whether {@link close} was called. */
  get isClosed(): boolean {
    return this._closed;
  }

  // ...........................................................................
  /**
   * Records that a node sent a ref: it becomes a source for the next reads,
   * and a connection to it is opened ahead of them — also when it is down.
   * @param nodeId - The node that sent the ref.
   */
  noteSource(nodeId: string): void {
    if (this._closed || nodeId === this._options.nodeId) return;
    this._sources.delete(nodeId);
    this._sources.set(nodeId, Date.now());
    // A node that just sent a ref is up and runs the route. A connection that
    // failed before — while its route was still starting, say — must not keep
    // it aside for the reads of what it sent.
    this._down.delete(nodeId);
    void this._link(nodeId);
  }

  // ...........................................................................
  /**
   * Counts a read the hub answered because no peer could. Called by the
   * reads that fall back to the hub, so the stats can say how much the peers
   * carried.
   * @param rows - Rows the hub sent.
   * @param bytes - Bytes of blocks the hub sent.
   */
  creditHub(rows = 0, bytes = 0): void {
    this._hubStats.reads++;
    this._hubStats.rows += rows;
    this._hubStats.bytes += bytes;
  }

  // ...........................................................................
  /**
   * Takes the holders of the route as the hub named them: per node, the
   * newest ref it holds. Replaces what was known, and opens connections to
   * the holders of the current ref ahead of the reads — also to one that is
   * down, when it holds the current ref and did not hold it before.
   * @param holders - The holders, from a payload's `holders`.
   * @param ref - The ref the payload announced: the route's current state.
   */
  setHolders(holders: RouteHolders, ref?: string): void {
    if (this._closed) return;
    const valid: RouteHolders = {};
    for (const [nodeId, held] of Object.entries(holders)) {
      if (typeof held === 'string' && held.length > 0) valid[nodeId] = held;
    }
    // A holder that reached the current ref since it was last named has been
    // at work: its route runs, so a failure from before no longer counts. One
    // that still holds what it held stays aside until `downMs` is over.
    for (const [nodeId, held] of Object.entries(valid)) {
      if (held === ref && this._holders[nodeId] !== held) {
        this._down.delete(nodeId);
      }
    }
    this._holders = valid;
    this._currentRef = ref;

    let opened = 0;
    for (const nodeId of this._rankedSources()) {
      if (opened === this._options.maxBusyPeers) break;
      if (valid[nodeId] !== ref) continue;
      void this._link(nodeId);
      opened++;
    }
  }

  // ...........................................................................
  /**
   * Reads rows from the sources.
   * @param request - Table and where clause, as for `Io.readRows`.
   * @returns The first answer with rows, or undefined.
   */
  async readRows(request: ReadRowsRequest): Promise<Rljson | undefined> {
    const hit = await this._first(
      (link) => link.io.readRows(request),
      (result) => PeerReads.rowCount(result, request.table) > 0,
      this._options.timeoutMs,
    );
    if (hit) {
      this._credit(hit.nodeId, PeerReads.rowCount(hit.value, request.table));
    }
    return hit?.value;
  }

  // ...........................................................................
  /**
   * Reads rows by their hashes from one source at a time: a bulk read.
   * @param request - Table and hashes, as for `Io.readRowsByHashes`.
   * @returns The first answer with rows — possibly not all of them — or
   *   undefined.
   */
  async readRowsByHashes(
    request: ReadByHashesRequest,
  ): Promise<Rljson | undefined> {
    const hit = await this._spread(
      (link) => link.io.readRowsByHashes(request),
      (result) => PeerReads.rowCount(result, request.table) > 0,
      this._options.timeoutMs,
    );
    if (hit) {
      this._credit(hit.nodeId, PeerReads.rowCount(hit.value, request.table));
    }
    return hit?.value;
  }

  // ...........................................................................
  /**
   * Reads the blocks of a blob from the sources.
   * @param blobId - The blob.
   * @returns The blocks, in order, or undefined.
   */
  async getBlobBlocks(blobId: string): Promise<BlobBlock[] | undefined> {
    const hit = await this._first(
      (link) => link.bs.getBlobBlocks(blobId),
      () => true,
      this._options.timeoutMs,
    );
    if (hit) this._credit(hit.nodeId);
    return hit?.value;
  }

  // ...........................................................................
  /**
   * Reads one block from one source at a time: a bulk read. Any source
   * holding it serves it, whichever blob it was sent with: blocks are
   * content-addressed.
   * @param blockId - The block.
   * @returns Its bytes, checked against its id, or undefined.
   */
  async getBlock(blockId: string): Promise<Buffer | undefined> {
    const hit = await this._spread(
      (link) => link.bs.getBlock(blockId),
      () => true,
      this._options.blobTimeoutMs,
    );
    if (hit) this._credit(hit.nodeId, 0, hit.value.length);
    return hit?.value;
  }

  // ...........................................................................
  /**
   * Asks the sources whether they hold a block.
   * @param blockId - The block.
   * @returns True when a source holds it, false when none could say so.
   */
  async blockExists(blockId: string): Promise<boolean> {
    const hit = await this._first(
      (link) => link.bs.blockExists(blockId),
      (exists) => exists,
      this._options.timeoutMs,
    );
    return hit !== undefined;
  }

  // ...........................................................................
  /**
   * Reads a blob's properties from the sources.
   * @param blobId - The blob.
   * @returns The properties, or undefined.
   */
  async getBlobProperties(blobId: string): Promise<BlobProperties | undefined> {
    const hit = await this._first(
      (link) => link.bs.getBlobProperties(blobId),
      () => true,
      this._options.timeoutMs,
    );
    if (hit) this._credit(hit.nodeId);
    return hit?.value;
  }

  // ...........................................................................
  /**
   * Asks the sources whether they hold a blob.
   * @param blobId - The blob.
   * @returns True when a source holds it, false when none could say so.
   */
  async blobExists(blobId: string): Promise<boolean> {
    const hit = await this._first(
      (link) => link.bs.blobExists(blobId),
      (exists) => exists,
      this._options.timeoutMs,
    );
    return hit !== undefined;
  }

  // ...........................................................................
  /**
   * Closes every peer connection. Reads after this answer undefined.
   */
  async close(): Promise<void> {
    this._closed = true;
    for (const link of [...this._links.values()]) {
      this._drop(link);
    }
    this._sources.clear();
    this._holders = {};
    this._currentRef = undefined;
    this._wakeWaiting();
  }

  // ######################
  // Private
  // ######################

  /**
   * Asks the current sources at once and takes the first answer that counts
   * as a hit. Gives up after `timeoutMs`.
   * @param read - The request to one peer.
   * @param isHit - Whether an answer helps the caller.
   * @param timeoutMs - The bound of the whole read.
   * @returns The hit, or undefined.
   */
  private async _first<T>(
    read: (link: PeerLink) => Promise<T>,
    isHit: (value: T) => boolean,
    timeoutMs: number,
  ): Promise<{ nodeId: string; value: T } | undefined> {
    const sources = this._currentSources();
    if (sources.length === 0) return undefined;

    const hit = await new Promise<{ nodeId: string; value: T } | undefined>(
      (resolve) => {
        let open = sources.length;
        const timer = setTimeout(() => resolve(undefined), timeoutMs);
        const settle = (result?: { nodeId: string; value: T }) => {
          clearTimeout(timer);
          resolve(result);
        };
        for (const nodeId of sources) {
          void this._attempt(nodeId, read, isHit, timeoutMs).then((outcome) => {
            if (outcome.kind === 'hit') {
              settle({ nodeId: outcome.nodeId, value: outcome.value });
            } else if (--open === 0) {
              settle();
            }
          });
        }
      },
    );

    if (hit) this._stats.hits++;
    else this._stats.misses++;
    return hit;
  }

  // ...........................................................................
  /**
   * Asks one peer. Never rejects.
   * @param nodeId - The peer.
   * @param read - The request.
   * @param isHit - Whether the answer helps.
   * @param timeoutMs - How long the peer may take.
   * @returns What came of it.
   */
  private async _attempt<T>(
    nodeId: string,
    read: (link: PeerLink) => Promise<T>,
    isHit: (value: T) => boolean,
    timeoutMs: number,
  ): Promise<Attempt<T>> {
    const link = await this._link(nodeId);
    if (!link) return { kind: 'failed' };
    this._touch(link);

    try {
      const value = await PeerReads._untilEnded(
        link,
        PeerReads._bounded(read(link), timeoutMs),
      );
      return isHit(value) ? { kind: 'hit', nodeId, value } : { kind: 'miss' };
    } catch (error) {
      // "Not here" travels as an error too — a missing table, a missing blob.
      // A link this side closed is no fault of the peer. Only a peer that
      // broke off or went quiet is a failure.
      if (error instanceof PeerRetired) return { kind: 'miss' };
      if (
        error instanceof PeerTimeout ||
        error instanceof PeerLost ||
        !link.isConnected()
      ) {
        this._fail(nodeId, error);
        return { kind: 'failed' };
      }
      return { kind: 'miss' };
    }
  }

  // ...........................................................................
  /**
   * Asks one source at a time, the least busy in {@link sources} order, the
   * next one after a miss or a failure, until one answers or `timeoutMs` is
   * over. Waits for room while every source not asked yet has none.
   * @param read - The request to one peer.
   * @param isHit - Whether an answer helps the caller.
   * @param timeoutMs - The bound of the whole read.
   * @returns The hit, or undefined.
   */
  private async _spread<T>(
    read: (link: PeerLink) => Promise<T>,
    isHit: (value: T) => boolean,
    timeoutMs: number,
  ): Promise<{ nodeId: string; value: T } | undefined> {
    const deadline = Date.now() + timeoutMs;
    const tried = new Set<string>();
    let waited = false;

    for (;;) {
      const nodeId = this._withRoom(tried);
      if (nodeId === undefined) {
        const untried = this._rankedSources().some((n) => !tried.has(n));
        if (!untried) {
          if (tried.size > 0) this._stats.misses++;
          return undefined;
        }
        if (!waited) {
          waited = true;
          this._stats.waits++;
        }
        if (!(await this._roomOrTimeout(deadline))) {
          this._stats.misses++;
          return undefined;
        }
        continue;
      }
      tried.add(nodeId);

      this._inFlight.set(nodeId, (this._inFlight.get(nodeId) ?? 0) + 1);
      const outcome = await this._attempt(
        nodeId,
        read,
        isHit,
        Math.max(1, deadline - Date.now()),
      ).finally(() => {
        const left = this._inFlight.get(nodeId)! - 1;
        if (left > 0) this._inFlight.set(nodeId, left);
        else this._inFlight.delete(nodeId);
        this._wakeWaiting();
      });

      if (outcome.kind === 'hit') {
        this._stats.hits++;
        return { nodeId: outcome.nodeId, value: outcome.value };
      }
      if (Date.now() >= deadline) {
        this._stats.misses++;
        return undefined;
      }
    }
  }

  // ...........................................................................
  /**
   * Waits until a bulk read ends, or until the deadline.
   * @param deadline - When to give up, in ms since the epoch.
   * @returns True when a read ended, false when the time is over.
   */
  private _roomOrTimeout(deadline: number): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        this._waiting = this._waiting.filter((w) => w !== wake);
        resolve(false);
      }, Math.max(0, deadline - Date.now()));
      const wake = () => {
        clearTimeout(timer);
        resolve(true);
      };
      this._waiting.push(wake);
    });
  }

  // ...........................................................................
  /** Wakes every bulk read waiting for room. */
  private _wakeWaiting(): void {
    const waiting = this._waiting;
    this._waiting = [];
    for (const wake of waiting) wake();
  }

  // ...........................................................................
  /**
   * The least busy source not tried yet that may take one more bulk read,
   * earlier in {@link sources} order on a tie.
   * @param tried - The sources this read asked already.
   * @returns The node, or undefined when none has room.
   */
  private _withRoom(tried: ReadonlySet<string>): string | undefined {
    const busyPeers = this._inFlight.size;
    let best: string | undefined;
    let bestLoad = Infinity;
    for (const nodeId of this._rankedSources()) {
      if (tried.has(nodeId)) continue;
      const load = this._inFlight.get(nodeId) ?? 0;
      if (load >= this._options.maxReadsPerPeer) continue;
      if (load === 0 && busyPeers >= this._options.maxBusyPeers) continue;
      if (load < bestLoad) {
        best = nodeId;
        bestLoad = load;
      }
    }
    return best;
  }

  // ...........................................................................
  /**
   * The sources a small read asks at once: the first few of {@link sources}.
   * @returns Node ids.
   */
  private _currentSources(): string[] {
    return this._rankedSources().slice(0, this._options.maxSourcesPerRead);
  }

  // ...........................................................................
  /**
   * Every source a read may ask, in order: recent senders newest first,
   * holders of the current ref, holders of older refs, the other nodes of
   * the site. Without this node, without duplicates, without peers that are
   * down.
   * @returns Node ids.
   */
  private _rankedSources(): string[] {
    if (this._closed) return [];
    const now = Date.now();
    const result: string[] = [];
    const seen = new Set<string>([this._options.nodeId]);
    const add = (nodeId: string) => {
      if (seen.has(nodeId)) return;
      seen.add(nodeId);
      if (!this._isDown(nodeId)) result.push(nodeId);
    };

    for (const [nodeId, at] of [...this._sources.entries()].reverse()) {
      if (now - at > this._options.sourceTtlMs) {
        this._sources.delete(nodeId);
        continue;
      }
      add(nodeId);
    }
    const holders = Object.entries(this._holders);
    for (const [nodeId, ref] of holders) {
      if (ref === this._currentRef) add(nodeId);
    }
    for (const [nodeId] of holders) add(nodeId);
    for (const nodeId of this._siteNodes()) add(nodeId);
    return result;
  }

  // ...........................................................................
  /**
   * Counts what a peer answered.
   * @param nodeId - The peer.
   * @param rows - Rows it sent.
   * @param bytes - Bytes of blocks it sent.
   */
  private _credit(nodeId: string, rows = 0, bytes = 0): void {
    const source = this._bySource.get(nodeId) ?? {
      reads: 0,
      rows: 0,
      bytes: 0,
    };
    source.reads++;
    source.rows += rows;
    source.bytes += bytes;
    this._bySource.set(nodeId, source);
  }

  // ...........................................................................
  /**
   * The open connection to a peer, opening it when needed.
   *
   * Callers decide whether a node may be asked: a read takes it from
   * {@link _rankedSources}, which leaves out nodes that are down and has none
   * after close; {@link setHolders} links ranked sources too, and
   * {@link noteSource} clears the down mark first, on purpose.
   * @param nodeId - The peer.
   * @returns The connection, or undefined when it cannot be had.
   */
  private _link(nodeId: string): Promise<PeerLink | undefined> {
    const open = this._links.get(nodeId);
    if (open) return Promise.resolve(open);

    const opening = this._opening.get(nodeId);
    if (opening) return opening;

    const next = this._open(nodeId).finally(() => this._opening.delete(nodeId));
    this._opening.set(nodeId, next);
    return next;
  }

  // ...........................................................................
  /**
   * Opens a connection to a peer, bounded by `connectTimeoutMs`.
   * @param nodeId - The peer.
   * @returns The connection, or undefined.
   */
  private async _open(nodeId: string): Promise<PeerLink | undefined> {
    const abort = new AbortController();
    let socket: SocketLike | undefined;
    let gaveUp = false;

    try {
      const connected = (async () => {
        socket = await this._options.connect(nodeId, abort.signal);
        if (!socket) return undefined;
        const sockets = normalizeSocketBundle(socket);
        // The peers' own request timeouts must lose to this class's bounds:
        // theirs end in a plain error, which would read as "not here".
        const requestTimeoutMs =
          2 * Math.max(this._options.timeoutMs, this._options.blobTimeoutMs);
        const io = new IoPeer(sockets.ioDown, requestTimeoutMs);
        const bs = new BsPeer(sockets.bsDown, { requestTimeoutMs });
        await io.init();
        await bs.init();
        return { io, bs, sockets };
      })();

      // A late connection that arrives after the bound is closed again.
      connected.then(
        (peer) => {
          if (gaveUp) PeerReads._disconnect(peer?.sockets);
        },
        () => undefined,
      );

      const peer = await PeerReads._bounded(
        connected,
        this._options.connectTimeoutMs,
      ).catch((error) => {
        gaveUp = true;
        abort.abort();
        throw error;
      });

      if (!peer) {
        // No way to reach this node. Asking again on every read would only
        // repeat the answer.
        this._markDown(nodeId);
        return undefined;
      }

      if (this._closed) {
        PeerReads._disconnect(peer.sockets);
        return undefined;
      }

      this._evictIfFull();

      // Every socket of the connection: with split namespaces, the blob
      // channel can drop on its own.
      const watched = [...new Set([peer.sockets.ioDown, peer.sockets.bsDown])];
      const endListeners = new Set<(error: Error) => void>();
      let endedWith: Error | undefined;
      const onDisconnect = () => {
        if (endedWith === undefined) {
          endedWith = link.retired ? new PeerRetired() : new PeerLost();
          for (const listener of [...endListeners]) listener(endedWith);
          endListeners.clear();
        }
        if (this._links.get(nodeId) === link) this._drop(link);
      };
      for (const watchedSocket of watched) {
        watchedSocket.on('disconnect', onDisconnect);
      }
      const link: PeerLink = {
        nodeId,
        io: peer.io,
        bs: peer.bs,
        lastUsed: Date.now(),
        disconnect: () => PeerReads._disconnect(peer.sockets),
        isConnected: () => watched.every((w) => w.connected),
        onEnd: (listener) => {
          if (endedWith !== undefined) {
            listener(endedWith);
            return () => undefined;
          }
          endListeners.add(listener);
          return () => endListeners.delete(listener);
        },
        retired: false,
      };
      this._links.set(nodeId, link);
      this._touch(link);
      this._logger.info('PeerReads', 'Connected to peer', { nodeId });
      return link;
    } catch (error) {
      PeerReads._disconnect(
        socket === undefined ? undefined : normalizeSocketBundle(socket),
      );
      this._fail(nodeId, error);
      return undefined;
    }
  }

  // ...........................................................................
  /**
   * Marks a link as used and restarts its idle timer.
   * @param link - The link.
   */
  private _touch(link: PeerLink): void {
    link.lastUsed = Date.now();
    clearTimeout(link.idleTimer);
    link.idleTimer = setTimeout(() => this._drop(link), this._options.idleMs);
    link.idleTimer.unref?.();
  }

  // ...........................................................................
  /** Closes the least recently used link when the pool is full. */
  private _evictIfFull(): void {
    if (this._links.size < this._options.maxConnections) return;
    let oldest: PeerLink | undefined;
    for (const link of this._links.values()) {
      if (!oldest || link.lastUsed < oldest.lastUsed) oldest = link;
    }
    /* v8 ignore else -- @preserve */
    if (oldest) this._drop(oldest);
  }

  // ...........................................................................
  /**
   * Closes a link and removes it from the pool.
   * @param link - The link.
   */
  private _drop(link: PeerLink): void {
    link.retired = true;
    clearTimeout(link.idleTimer);
    if (this._links.get(link.nodeId) === link) this._links.delete(link.nodeId);
    link.disconnect();
  }

  // ...........................................................................
  /**
   * Records a failed peer: counted, skipped for `downMs`, connection closed.
   * @param nodeId - The peer.
   * @param error - What went wrong.
   */
  private _fail(nodeId: string, error: unknown): void {
    // One break-off fails every read in flight on it: count the peer once.
    const alreadyDown = this._isDown(nodeId);
    this._markDown(nodeId);
    const link = this._links.get(nodeId);
    if (link) this._drop(link);
    if (alreadyDown) return;
    this._stats.failures++;
    this._logger.warn('PeerReads', 'Peer failed, asking the hub', {
      nodeId,
      error: error instanceof Error ? error.message : String(error),
    });
  }

  // ...........................................................................
  /**
   * Skips a node for `downMs`.
   * @param nodeId - The node.
   */
  private _markDown(nodeId: string): void {
    this._down.set(nodeId, Date.now() + this._options.downMs);
  }

  // ...........................................................................
  /**
   * Whether a node is skipped right now.
   * @param nodeId - The node.
   * @returns True while it is down.
   */
  private _isDown(nodeId: string): boolean {
    const until = this._down.get(nodeId);
    if (until === undefined) return false;
    if (Date.now() < until) return true;
    this._down.delete(nodeId);
    return false;
  }

  // ...........................................................................
  /**
   * Counts the rows of one table in an Rljson answer.
   * @param result - The answer.
   * @param table - The table.
   * @returns The number of rows.
   */
  static rowCount(result: Rljson, table: string): number {
    const data = (result?.[table] as { _data?: unknown[] } | undefined)?._data;
    return Array.isArray(data) ? data.length : 0;
  }

  // ...........................................................................
  /**
   * A read on a link, rejected the moment the link ends. Listens for the end
   * only while the read is open.
   * @param link - The link.
   * @param work - The read.
   * @returns The read's value.
   */
  private static _untilEnded<T>(link: PeerLink, work: Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const stop = link.onEnd(reject);
      work.then(resolve, reject).finally(stop);
    });
  }

  // ...........................................................................
  /**
   * Rejects with {@link PeerTimeout} when a promise takes too long.
   * @param promise - The promise.
   * @param timeoutMs - The bound.
   * @returns The promise's value.
   */
  private static _bounded<T>(
    promise: Promise<T>,
    timeoutMs: number,
  ): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new PeerTimeout(timeoutMs)), timeoutMs);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
  }

  // ...........................................................................
  /**
   * Disconnects every distinct socket of a bundle.
   * @param sockets - The bundle, if any.
   */
  private static _disconnect(
    sockets: ReturnType<typeof normalizeSocketBundle> | undefined,
  ): void {
    if (!sockets) return;
    for (const socket of new Set(Object.values(sockets))) {
      socket.disconnect();
    }
  }
}

// #############################################################################
/** A peer that did not answer in time. */
class PeerTimeout extends Error {
  // ...........................................................................
  /**
   * Creates the error.
   * @param timeoutMs - The bound that passed.
   */
  constructor(timeoutMs: number) {
    super(`Peer did not answer within ${timeoutMs} ms`);
  }
}

// #############################################################################
/** A peer whose connection ended while a read was in flight. */
class PeerLost extends Error {
  // ...........................................................................
  /** Creates the error. */
  constructor() {
    super('Peer connection lost');
  }
}

// #############################################################################
/** A link this side closed while a read was in flight. */
class PeerRetired extends Error {
  // ...........................................................................
  /** Creates the error. */
  constructor() {
    super('Peer connection closed by this node');
  }
}
