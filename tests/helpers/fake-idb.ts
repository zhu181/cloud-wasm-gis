/**
 * An in-memory `IDBFactory`, enough for `src/project/store.ts`.
 *
 * Not a polyfill: it implements exactly the surface that module uses — `open`
 * with `onupgradeneeded`, `createObjectStore`, one `transaction` over one or
 * two stores, and `get`/`put`/`delete`/`getAllKeys`/`clear` on them. Key paths
 * are honoured (`"id"` here), and a transaction fires `oncomplete` from a
 * **macrotask** once no request is pending — which is the property that makes
 * it usable: the store's transaction body `await`s its requests, so its whole
 * await chain drains in microtasks before the completion check runs.
 *
 * `installFakeIdb()` replaces `globalThis.indexedDB` with a fresh instance per
 * call, so each test starts with an empty database.
 */

import { vi } from "vite-plus/test";

/**
 * The real timer, captured at import time: a test that installs fake timers
 * must still be able to let a transaction complete, because the store's
 * transaction body `await`s its requests and completion has to happen on a
 * macrotask after them.
 */
const realSetTimeout = globalThis.setTimeout;
const scheduleMacrotask: (run: () => void) => void =
  typeof realSetTimeout === "function"
    ? (run) => {
        realSetTimeout(run, 0);
      }
    : (run) => {
        queueMicrotask(run);
      };

interface Store {
  name: string;
  keyPath: string | null;
  rows: Map<unknown, unknown>;
}

class FakeRequest<T> {
  onsuccess: ((event: { target: FakeRequest<T> }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  result: T | undefined;
  error: Error | null = null;
  /**
   * Called inside the request's own dispatch, before any user callback — so
   * transaction bookkeeping cannot be lost by a caller that reassigns
   * `onsuccess` (the store does exactly that when it wraps the request).
   */
  onSettled: (() => void) | null = null;

  /** `run === null` disables the automatic dispatch (see `FakeOpenRequest`). */
  private readonly run: (() => T) | null;

  constructor(run: (() => T) | null) {
    this.run = run;
    if (run === null) return;
    queueMicrotask(() => {
      try {
        this.result = this.run!();
      } catch (error) {
        this.error = error instanceof Error ? error : new Error(String(error));
        this.onSettled?.();
        this.onerror?.(error);
        return;
      }
      this.onSettled?.();
      this.onsuccess?.({ target: this });
    });
  }
}

class FakeDatabase {
  readonly stores = new Map<string, Store>();
  closed = false;

  get objectStoreNames(): { contains(name: string): boolean } {
    return { contains: (name: string) => this.stores.has(name) };
  }

  createObjectStore(name: string, options?: { keyPath?: string }): void {
    this.stores.set(name, { name, keyPath: options?.keyPath ?? null, rows: new Map() });
  }

  transaction(names: string | string[], _mode?: IDBTransactionMode): FakeTransaction {
    const storeNames = typeof names === "string" ? [names] : names;
    for (const name of storeNames) {
      if (!this.stores.has(name)) throw new Error(`no object store named ${name}`);
    }
    return new FakeTransaction(this);
  }

  close(): void {
    this.closed = true;
  }
}

class FakeTransaction {
  oncomplete: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onabort: (() => void) | null = null;
  aborted = false;
  private pending = 0;
  private done = false;

  private readonly db: FakeDatabase;

  constructor(db: FakeDatabase) {
    this.db = db;
  }

  objectStore(name: string): FakeRequestStore {
    const store = this.db.stores.get(name);
    if (store === undefined) throw new Error(`no object store named ${name}`);
    return new FakeRequestStore(store, this);
  }

  abort(): void {
    if (this.done) return;
    this.done = true;
    this.aborted = true;
    this.onabort?.();
  }

  /** A request is in flight; the transaction cannot complete until it settles. */
  begin(): void {
    this.pending += 1;
  }

  /** A request settled; once the queue is empty (next macrotask), complete. */
  settle(): void {
    this.pending -= 1;
    scheduleMacrotask(() => this.checkComplete());
  }

  private checkComplete(): void {
    if (this.done || this.pending > 0) return;
    this.done = true;
    this.oncomplete?.();
  }
}

class FakeRequestStore {
  private readonly store: Store;
  private readonly tx: FakeTransaction;

  constructor(store: Store, tx: FakeTransaction) {
    this.store = store;
    this.tx = tx;
  }

  private request<T>(run: () => T): FakeRequest<T> {
    this.tx.begin();
    const request = new FakeRequest(run);
    request.onSettled = () => this.tx.settle();
    return request;
  }

  get(key: unknown): FakeRequest<unknown> {
    return this.request(() => this.store.rows.get(key));
  }

  /** `put(value)` uses the key path; `put(value, key)` is an out-of-line key. */
  put(value: unknown, explicitKey?: unknown): FakeRequest<unknown> {
    return this.request(() => {
      const key =
        explicitKey !== undefined
          ? explicitKey
          : this.store.keyPath === null
            ? undefined
            : (value as Record<string, unknown>)[this.store.keyPath];
      this.store.rows.set(key, value);
      return key;
    });
  }

  delete(key: unknown): FakeRequest<undefined> {
    return this.request(() => {
      this.store.rows.delete(key);
      return undefined;
    });
  }

  clear(): FakeRequest<undefined> {
    return this.request(() => {
      this.store.rows.clear();
      return undefined;
    });
  }

  getAllKeys(): FakeRequest<unknown[]> {
    return this.request(() => [...this.store.rows.keys()]);
  }
}

class FakeOpenRequest extends FakeRequest<FakeDatabase> {
  onupgradeneeded: ((event: unknown) => void) | null = null;
  onblocked: (() => void) | null = null;
  private readonly db: FakeDatabase;

  /** `db` is the database this name already has (a real `open` reuses it). */
  constructor(db: FakeDatabase) {
    // No automatic dispatch: the base class's microtask would fire `success`
    // before `upgradeneeded` created the stores.
    super(null);
    this.db = db;
    // `upgradeneeded` fires before `success`, as in a browser.
    queueMicrotask(() => {
      // `request.result` must already be the database when `upgradeneeded`
      // runs: the upgrade handler creates its stores through it.
      this.result = this.db;
      if (this.db.stores.size === 0) this.onupgradeneeded?.({ target: this });
      this.onsuccess?.({ target: this });
    });
  }
}

/** Swap in a fresh, empty in-memory IDB. */
export function installFakeIdb(): void {
  // Like a browser: one database per name, kept across `open` calls.
  const databases = new Map<string, FakeDatabase>();
  vi.stubGlobal("indexedDB", {
    open(name: string): FakeOpenRequest {
      let database = databases.get(name);
      if (database === undefined) {
        database = new FakeDatabase();
        databases.set(name, database);
      }
      return new FakeOpenRequest(database);
    },
  });
}
