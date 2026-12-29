import type { CacheManager, ReactiveCacheable } from "src/CacheManager.ts";
import { requireCacheTargetId } from "src/CacheTargets.ts";
import type { Entity } from "src/Entity.ts";
import { getEmInternalApi } from "src/EntityManager.ts";
import { getMetadata } from "src/EntityMetadata.ts";
import { isLoaded } from "src/loading/loadHints.ts";
import { EvaluationSlot } from "src/metrics/EntityMetrics.ts";
import { type LazyRelation, lazyField } from "src/newEntity.ts";
import { type Reacted, type ReactiveHint, convertToLoadHint } from "src/reactivity/reactiveHints.ts";
import { type AsyncMethod, type AsyncMethodM, AsyncMethodPopulateSecret } from "src/relations/hasAsyncMethod.ts";

/**
 * The opts for one reactive method on one entity type, i.e. `Author.booksWithTitle`.
 *
 * That type's entities share one opts object; see `lazyField`.
 */
interface ReactiveAsyncMethodOpts<T extends Entity, H extends ReactiveHint<T>, A extends unknown[], V> {
  readonly fieldName: string;
  readonly reactiveHint: H;
  readonly fn: (entity: Reacted<T, H>, ...args: A) => V;
  readonly evaluation: EvaluationSlot;
  readonly onInvalidate: ((entity: T) => void) | undefined;
  /** Holds our target id; see `LazyRelation.cacheTargetId`. */
  readonly lazy: LazyRelation<T>;
}

/** Creates an explicitly reactive method without memoizing results or running it during flush. */
export function hasReactiveAsyncMethod<T extends Entity, const H extends ReactiveHint<T>, A extends unknown[], V>(
  hint: H,
  fn: (entity: Reacted<T, H>, ...args: A) => V,
  opts?: { onInvalidate?: (entity: T) => void },
): AsyncMethod<T, A, V> {
  let methodOpts: ReactiveAsyncMethodOpts<T, H, A, V> | undefined;
  return lazyField((entity: T, fieldName, _field, lazy) => {
    methodOpts ??= {
      fieldName,
      reactiveHint: hint,
      fn,
      evaluation: new EvaluationSlot(`${getMetadata(entity).type}.${fieldName}`),
      onInvalidate: opts?.onInvalidate,
      lazy,
    };
    return new ReactiveAsyncMethodImpl(entity, methodOpts);
  });
}

export class ReactiveAsyncMethodImpl<T extends Entity, H extends ReactiveHint<T>, A extends unknown[], V>
  implements AsyncMethod<T, A, V>, ReactiveCacheable
{
  // `declare` avoids a slot on every instance. It also keeps CommonJS from reading `AsyncMethodM` too early, because
  // `hasAsyncMethod.ts` imports us (through `loadHints.ts`) before it creates the symbol.
  declare [AsyncMethodM]: undefined;
  readonly #opts: ReactiveAsyncMethodOpts<T, H, A, V>;
  // Stores `true` when loaded, `cacheManager.epoch` when unloaded, or `undefined` when unchecked.
  private loaded: true | number | undefined;
  // For pull caches (no `onInvalidate`), stores `CacheManager`'s version for `cacheTargetId` when we last synced
  // `loaded` (-1 before the first sync). Push caches stay registered in `CacheManager`.
  #cacheVersion = -1;
  private loadPromise: Promise<unknown> | undefined;

  constructor(
    readonly entity: T,
    opts: ReactiveAsyncMethodOpts<T, H, A, V>,
  ) {
    this.#opts = opts;
  }

  get fieldName(): string {
    return this.#opts.fieldName;
  }

  get reactiveHint(): H {
    return this.#opts.reactiveHint;
  }

  get cacheTargetId(): number {
    return requireCacheTargetId(this.#opts.lazy, this.fieldName);
  }

  /** Loads dependencies without invoking the calculation when called by populate. */
  async load(...args: A): Promise<V> {
    // Only populate passes the secret. A method argument can also have a `forceReload` property.
    const first = args[0];
    const isPopulate = first !== null && typeof first === "object" && AsyncMethodPopulateSecret in first;
    if (isPopulate && "forceReload" in first && first.forceReload) {
      try {
        await this.entity.em.populate(this.entity, { hint: this.loadHint, forceReload: true });
      } finally {
        // Even a failed reload can replace some dependencies. Let the application clear stale results.
        this.resetCache();
      }
    } else if (!this.isLoaded) {
      this.loadPromise ??= this.entity.em.populate(this.entity, this.loadHint);
      try {
        await this.loadPromise;
      } finally {
        this.loadPromise = undefined;
        this.loaded = undefined;
      }
    }
    return isPopulate ? (undefined as V) : this.call(...args);
  }

  /** Calculates a result; the caller manages any cached results. */
  call(...args: A): V {
    if (!this.isLoaded) throw new Error("hasReactiveAsyncMethod.call was called but not loaded");
    const { fn, evaluation } = this.#opts;
    const metrics = getEmInternalApi(this.entity.em).metrics;
    if (!metrics) return fn(this.entity as Reacted<T, H>, ...args);

    const totals = metrics.start(evaluation);
    const started = performance.now();
    let value: V;
    try {
      value = fn(this.entity as Reacted<T, H>, ...args);
    } catch (error) {
      metrics.finish(totals, started);
      throw error;
    }
    return metrics.finish(totals, started, value);
  }

  get isLoaded(): boolean {
    const cacheManager = this._syncCache();
    if (this.loaded === true) return true;
    if (this.loaded === cacheManager.epoch) return false;
    if (isLoaded(this.entity, this.loadHint)) {
      this.loaded = true;
      if (this.#opts.onInvalidate) cacheManager.register(this);
      return true;
    }
    this.loaded = cacheManager.epoch;
    return false;
  }

  /** Clears application state synchronously, before the next calculation or flush. */
  resetCache(): void {
    // Skip notifying when this method isn't loaded (e.g. reloading a dependency already reset it before `finally` ran).
    if (this.loaded !== true) return;
    this.loaded = undefined;
    this.#opts.onInvalidate?.(this.entity);
  }

  get loadHint() {
    const meta = getMetadata(this.entity);
    return (meta.config.__data.cachedReactiveLoadHints[this.fieldName] ??= convertToLoadHint(meta, this.reactiveHint));
  }

  /** Clears `loaded` on pull caches when `CacheManager` advances past `#cacheVersion`. */
  private _syncCache(): CacheManager {
    const { cacheManager } = getEmInternalApi(this.entity.em);
    // Push caches rely on `CacheManager.register` instead of version checks.
    // Otherwise, clearing `loaded` here while another `onInvalidate` callback reads us would make
    // `resetCache()`'s `if (this.loaded !== true) return;` guard skip our `onInvalidate`.
    if (!this.#opts.onInvalidate) {
      const version = cacheManager.versionOf(this.cacheTargetId);
      if (this.#cacheVersion !== version) {
        this.loaded = undefined;
        this.#cacheVersion = version;
      }
    }
    return cacheManager;
  }
}
