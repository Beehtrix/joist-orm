import { ANY_WRITE_TARGET_ID, getCacheTargetCount } from "src/CacheTargets.ts";
import { type Entity } from "src/Entity.ts";
import { type EntityMetadata, type Field, getMetadata } from "src/EntityMetadata.ts";
import { fail } from "src/utils.ts";

const emptyTargetIds: readonly number[] = [];

/**
 * A push cache target with a schema-wide `cacheTargetId`, so `CacheManager` resets it only when a
 * trigger field that invalidates that target id changes.
 */
export interface ReactiveCacheable {
  fieldName: string;
  /**
   * This push cache's target id in `CacheManager.#cachesByTargetId` (not a trigger list).
   *
   * `LazyRelation.create` sets this from `CacheTargets`. It stays `undefined` only when `getProperties`
   * creates fake instances before boot finishes.
   */
  cacheTargetId?: number;
  resetCache(): void;
}

/**
 * Invalidates in-memory caches across an EntityManager.
 *
 * `setField` must invalidate caches synchronously before the next read, when intermediate relations
 * may be unloaded. Unlike `ReactionsManager` (async, **instance-level** at flush), `CacheManager`
 * uses **type-level** target id lists from `CacheTargets`:
 *
 * - `CacheTargets` assigns each **cache target** (derived field/ref/m2m, reactive property/method,
 *   or built-in collection) one schema-wide target id, reserving `ANY_WRITE_TARGET_ID` (0) for
 *   untrackable pull caches.
 * - Each **trigger field** carries `Field.downstreamCacheTargetIds`, listing the target ids to
 *   invalidate when that field changes.
 *
 * **Pull caches** compare their stored version against `#targetVersions[targetId]` on read, so they never
 * register in `#cachesByTargetId`. This covers built-in collections, custom and recursive relations,
 * properties, and reactive targets without `onInvalidate`.
 *
 * **Push caches** register in `#cachesByTargetId[targetId]` so Joist calls `resetCache()` synchronously
 * when a trigger field changes. Only `hasReactiveField` and `hasReactiveAsyncMethod` instances with an
 * `onInvalidate` callback use push registration. While a relation is changing, `CacheManager` waits to call
 * `resetCache()` until both sides are updated (see `beginDefer`).
 *
 * I.e. `Publisher.foo` has target id 5 and watches `Book.title`, so `Book.title.downstreamCacheTargetIds`
 * includes 5. Changing any book's title increments `#targetVersions[5]` and resets every registered
 * `Publisher.foo` in `#cachesByTargetId[5]` without loading the publisher.
 */
export class CacheManager {
  // Per-target version counters for pull caches (slot 0 is `ANY_WRITE_TARGET_ID`).
  // We increment these on every invalidation, even when `#activeTargets` is zero, so pull caches never miss a write.
  readonly #targetVersions = new Uint32Array(getCacheTargetCount());
  // Read-then-write: live push caches registered right now, indexed by target id.
  // I.e. `a1.numberOfBooks.get` registers in `#cachesByTargetId[5]`, then a later `newBook(...)` resets it.
  #cachesByTargetId: (Set<ReactiveCacheable> | undefined)[] = [];
  // Count of target ids with active push caches. When zero, writes skip `union()` and push lookups.
  #activeTargets = 0;
  // Joist increments this counter on every load and mutation (see `epoch`).
  #epoch = 0;
  // Write-then-read: target ids with an upstream mutation waiting for recalc at `em.flush()` (see `PendingRecalcTargets`).
  // Without this, a stored value read after a mutation (i.e. `newBook(...)` then `a1.numberOfBooks.get` while
  // `a1.books` is unloaded) would stay cached on the stale value until `em.flush()` runs `recalc()`.
  // `recordStaleRead` checks `#pendingRecalc.has(targetId)` to spot stale reads so `onAnyLoad()` resets them earlier.
  // Derived fields also check it via `isPendingRecalc()` to keep their stored value when clean.
  readonly #pendingRecalc = new PendingRecalcTargets();
  // Target ids for derived fields that returned a stale stored value (plus downstream target ids).
  // `onAnyLoad()` resets these targets once more data loads (see `recordStaleRead`).
  #staleTargetIds = new Set<number>();
  // Count of `beginDefer` calls still waiting for their `endDefer`. While above zero, `#reset` holds push caches back.
  #deferDepth = 0;
  // Target ids whose push caches `endDefer` will reset. `undefined` when there are none.
  #deferredTargetIds: Set<number> | undefined;

  /** Returns the current invalidation version for `targetId` (throws if `targetId` is out of range). */
  versionOf(targetId: number): number {
    // Typed arrays return `undefined` out of bounds instead of throwing. Fail loudly so an EntityManager
    // created before `CacheTargets.install` cannot treat `undefined` as a perpetually valid version.
    if (targetId < 0 || targetId >= this.#targetVersions.length) {
      fail(`Cache target id ${targetId} out of range (max ${this.#targetVersions.length})`);
    }
    return this.#targetVersions[targetId];
  }

  /**
   * Returns the current load and mutation counter.
   *
   * Joist increments this counter on every load and mutation. Derived and custom `isLoaded` getters store it
   * when they return `false`, instead of calling `register`, because `true -> false` and `false -> true` have
   * opposite triggers and lifetimes:
   *
   * - `isLoaded === true` uses target versions or `register` (`CacheTargets`): only mutations can make a loaded
   *   graph become unloaded (loading more data can never flip `true -> false`). `true` is also the long-lived
   *   steady state—if 1,000 loaded entities are in memory and an unrelated field changes or another entity loads,
   *   those 1,000 `true` caches should survive.
   * - `isLoaded === false` uses `epoch`: loads flip `false -> true` without calling `setField` (and hydrating an
   *   `Author` doesn't tell us which `m2o` references elsewhere in the schema just became loaded). Using `register`
   *   for `false` would register every unloaded instance into `#cachesByTargetId` and run resets on every load,
   *   even in read-only workloads. Because `false` is transient—mostly needed across a synchronous read/populate
   *   wave (like 10k children checking a shared parent before `await`)—a global integer gives O(1) caching with
   *   zero allocations and a single increment per load or mutation.
   */
  get epoch(): number {
    return this.#epoch;
  }

  /** Registers a push cache target under its `cacheTargetId` so Joist calls `resetCache()` when a trigger field changes. */
  register(target: ReactiveCacheable): void {
    const targetId = target.cacheTargetId ?? fail(`Missing cache target id for ${target.fieldName}`);
    const set = (this.#cachesByTargetId[targetId] ??= new Set());
    if (!set.size) this.#activeTargets++;
    set.add(target);
  }

  /**
   * Marks `targetId` and downstream targets of `storedField` as stale when a mutation since the last flush
   * might have changed `targetId`. `onAnyLoad()` then resets them once more data loads.
   *
   * Derived fields call this when they fall back to caching their stored value because their `loadHint` is unloaded.
   * Downstream caches that read that stored value can't tell it is stale, so `recordStaleRead` marks
   * `storedField.downstreamCacheTargetIds` as stale too.
   *
   * I.e. `a1` gains a book while `a1.books` is unloaded:
   *
   * - `a1.numberOfBooks.get` caches its stored value, 1, and records `Author.numberOfBooks` as stale.
   * - `a1.commentParentInfo.get` reads that 1 and caches `"books=1"`. It can't tell that `numberOfBooks` is stale,
   *   so `CacheManager.onAnyLoad()` resets `commentParentInfo` too via
   *   `Author.numberOfBooks.downstreamCacheTargetIds`.
   *
   * Once `a1.books` loads, both caches reset and recalculate with 2 books.
   */
  recordStaleRead(targetId: number, storedField: Field): void {
    if (!this.#pendingRecalc.has(targetId)) return;
    this.#staleTargetIds.add(targetId);
    if (storedField.downstreamCacheTargetIds) {
      for (const downstream of storedField.downstreamCacheTargetIds) this.#staleTargetIds.add(downstream);
    }
  }

  /** Returns whether any mutation since the last flush might have changed `targetId` (directly or transitively). */
  isPendingRecalc(targetId: number): boolean {
    return this.#pendingRecalc.has(targetId);
  }

  /**
   * Increments `epoch` so `isLoaded` getters re-check cached `false` results, and resets any stale target ids
   * from `recordStaleRead`.
   *
   * Call this after an entity or relation finishes loading.
   */
  onAnyLoad(): void {
    this.#epoch++;
    if (!this.#staleTargetIds.size) return;
    // Any-write caches (such as `hasProperty`) may have read a stale field.
    // Bump `ANY_WRITE_TARGET_ID` first so `onInvalidate` callbacks see fresh state.
    // Otherwise, a throwing callback would abort `#reset` before `ANY_WRITE_TARGET_ID` advances.
    this.invalidateAnyWrite();
    if (this.#activeTargets) {
      // Snapshot and clear before callbacks run so an `onInvalidate` hook that reads a still-stale field registers it again.
      const targetIds = [...this.#staleTargetIds];
      this.#staleTargetIds.clear();
      this.#reset(targetIds);
    } else {
      for (const targetId of this.#staleTargetIds) this.#targetVersions[targetId]++;
      this.#staleTargetIds.clear();
    }
  }

  /**
   * Clears stale-read tracking, increments `epoch`, and invalidates any ORM-managed fields updated during `em.flush()`
   * without calling `setField` (such as driver-assigned `id`s).
   *
   * Call after `em.flush()` clears `ReactionsManager`. Dropping `#staleTargetIds` avoids spurious resets on
   * false-positive stale reads (since flush recalculated every genuinely dirty field), and incrementing `epoch`
   * lets cached `isLoaded`/`isLoadedForRecalc` `false` checks re-evaluate now that no fields are pending recalculation
   * (i.e. a no-op flush after creating and deleting a book lets a downstream field see `favoriteBook` as fresh again).
   */
  onFlush(ormManagedChangedFields?: Iterable<Field>): void {
    this.#pendingRecalc.clear();
    this.#staleTargetIds.clear();
    if (ormManagedChangedFields) {
      this.invalidateAnyWrite();
      this.#invalidateBatch(ormManagedChangedFields, (field) => field.downstreamCacheTargetIds ?? emptyTargetIds);
    } else {
      this.#epoch++;
    }
  }

  /** Resets any-write caches and every cache that depends on the changed field. */
  invalidateField(field: Field): void {
    this.#pendingRecalc.add(field.downstreamCacheTargetIds);
    // Bump `ANY_WRITE_TARGET_ID` before resetting push caches (see `onAnyLoad`).
    this.invalidateAnyWrite();
    if (field.downstreamCacheTargetIds) this.#invalidateTargets(field.downstreamCacheTargetIds);
  }

  /**
   * Batched `invalidateField` for non-`setField` state changes (i.e. `em.assignNewIds` assigning `id`, or
   * `em.flush` assigning `id` and flipping `isNewEntity`).
   *
   * Trackable built-in collections stay cached because assigning an id or saving an entity does not change membership.
   *
   * Reactive targets (`hasReactiveProperty`, `hasReactiveAsyncMethod`, `hasReactiveField`, etc.) are
   * intentionally NOT unconditionally reset here: their contract is to only invalidate for fields declared
   * in their reactive hint. Callbacks that read `id`/`idMaybe` must include `"id"` in their hint (so
   * `fields` containing `Entity.id` resets them); callbacks that depend on `isNewEntity` should use
   * `hasProperty` instead of `hasReactiveProperty`.
   */
  invalidateFields(fields: Iterable<Field>): void {
    for (const field of fields) this.#pendingRecalc.add(field.downstreamCacheTargetIds);
    // Trackable built-in collections read their own target version, so `invalidateAnyWrite` resets only
    // pull caches that track `ANY_WRITE_TARGET_ID`.
    this.invalidateAnyWrite();
    this.#invalidateBatch(fields, (field) => field.downstreamCacheTargetIds ?? emptyTargetIds);
  }

  /** Resets caches affected by deleting an entity of `meta` (hides it from both ends of its relations without `setField`). */
  invalidateDelete(meta: EntityMetadata): void {
    this.#pendingRecalc.add(meta.deleteCacheTargetIds);
    this.invalidateAnyWrite();
    this.#invalidateTargets(meta.deleteCacheTargetIds!);
  }

  /** Resets caches that depend on stored fields after refresh or hydration overwrites rows without calling `setField`. */
  invalidateEntities(metas: Iterable<EntityMetadata>): void {
    for (const meta of metas) this.#pendingRecalc.add(meta.overwriteCacheTargetIds);
    this.invalidateAnyWrite();
    this.#invalidateBatch(metas, (meta) => meta.overwriteCacheTargetIds!);
  }

  /** Resets caches that depend on a relation when a reload replaces its previously readable data. */
  invalidateForceReload(relation: {
    entity: Entity;
    fieldName: string;
    isLoaded: boolean;
    hasBeenSet?: boolean;
  }): void {
    // Other caches cannot read an unloaded, unset relation, so its first load cannot make them stale.
    // A pending `set()` makes `.get` readable before the database rows load.
    if (!relation.isLoaded && !relation.hasBeenSet) {
      this.#epoch++;
      return;
    }
    const meta = getMetadata(relation.entity);
    const targetIds = meta.allFields[relation.fieldName]?.relationCacheTargetIds;
    if (!targetIds) fail(`Unknown relation field ${meta.type}.${relation.fieldName} in invalidateForceReload`);
    this.#pendingRecalc.add(targetIds);
    this.invalidateAnyWrite();
    this.#invalidateTargets(targetIds);
  }

  /** Resets caches that depend on imported relations once the entire graph is readable. */
  invalidateRelations(fields: Iterable<Field>): void {
    for (const field of fields) this.#pendingRecalc.add(field.relationCacheTargetIds);
    this.invalidateAnyWrite();
    this.#invalidateBatch(fields, (field) => field.relationCacheTargetIds!);
  }

  /**
   * Increments `epoch` and `ANY_WRITE_TARGET_ID` to invalidate cached unloaded checks and pull caches
   * that track `ANY_WRITE_TARGET_ID` (see `ANY_WRITE_TARGET_ID`).
   */
  invalidateAnyWrite(): void {
    this.#epoch++;
    // Guard for unit tests that call `invalidateAnyWrite` before `CacheTargets.install` sizes `#targetVersions`.
    if (this.#targetVersions.length > ANY_WRITE_TARGET_ID) {
      this.#targetVersions[ANY_WRITE_TARGET_ID]++;
    }
  }

  /**
   * Holds back `onInvalidate` callbacks while a relation updates both of its sides. Always pair with `endDefer`.
   *
   * Otherwise, a callback could read one side's new value and the other side's old value, and Joist would cache the
   * result.
   *
   * I.e. `b1.author.set(a2)` writes the foreign key before it removes `b1` from `a1.books`. If `a1`'s callback read
   * `a1.search` in between, Joist would calculate it from the old books. Removing `b1` from `a1.books` doesn't
   * invalidate `a1.search` again, so `em.flush` would save the old value.
   */
  beginDefer(): void {
    this.#deferDepth++;
  }

  /** Runs the callbacks held back since `beginDefer`, unless an outer relation change is still in progress. */
  endDefer(): void {
    if (--this.#deferDepth > 0 || !this.#deferredTargetIds) return;
    // Detach before callbacks run, because a callback can change another relation and start its own deferral.
    // Otherwise, that nested `endDefer` would reset these targets a second time.
    const targetIds = this.#deferredTargetIds;
    this.#deferredTargetIds = undefined;
    this.#reset(targetIds);
  }

  /** Bumps versions for `targetIds` and resets active push caches. */
  #invalidateTargets(targetIds: readonly number[]): void {
    if (this.#activeTargets) {
      this.#reset(targetIds);
    } else {
      this.#bumpVersions(targetIds);
    }
  }

  /** Invalidates targets across a batch of items. */
  #invalidateBatch<T>(items: Iterable<T>, getTargetIds: (item: T) => readonly number[]): void {
    if (this.#activeTargets) {
      this.#reset(union(items, getTargetIds));
    } else {
      // Skip `union()` because `#activeTargets` is zero; bumping a version twice equals bumping it once.
      for (const item of items) this.#bumpVersions(getTargetIds(item));
    }
  }

  /** Increments version counters for `targetIds` without checking push caches. */
  #bumpVersions(targetIds: readonly number[]): void {
    const versions = this.#targetVersions;
    for (let i = 0; i < targetIds.length; i++) versions[targetIds[i]]++;
  }

  /**
   * Bumps all pull-cache versions for `targetIds`, then resets any active push caches (or leaves them to `endDefer`).
   *
   * Finishes resetting all targets before rethrowing the first callback error so a throw cannot leave later targets stale.
   */
  #reset(targetIds: readonly number[] | ReadonlySet<number>): void {
    // Bump all pull-cache versions before running push-cache callbacks.
    // Otherwise an `onInvalidate` callback reading a higher-id pull cache (like `hasReactiveProperty`) would see stale data.
    for (const targetId of targetIds) this.#targetVersions[targetId]++;
    if (this.#deferDepth > 0) {
      // Leave the push caches for `endDefer`, because their callbacks could read a half-changed relation.
      // `endDefer` calls us again with these ids. That second bump clears any value that Joist cached mid-change.
      this.#deferredTargetIds ??= new Set();
      for (const targetId of targetIds) this.#deferredTargetIds.add(targetId);
      return;
    }
    let firstFailure: { error: unknown } | undefined;
    for (const targetId of targetIds) {
      const caches = this.#cachesByTargetId[targetId];
      if (!caches?.size) continue;
      // Detach before callbacks run so they can register fresh results under this target id.
      this.#cachesByTargetId[targetId] = undefined;
      this.#activeTargets--;
      try {
        resetAll(caches);
      } catch (error) {
        firstFailure ??= { error };
      }
    }
    if (firstFailure) throw firstFailure.error;
  }
}

/** Resets every target before rethrowing the first callback error, so a throw cannot leave later targets stale. */
function resetAll(targets: Iterable<ReactiveCacheable>): void {
  let firstFailure: { error: unknown } | undefined;
  for (const target of targets) {
    try {
      target.resetCache();
    } catch (error) {
      firstFailure ??= { error };
    }
  }
  if (firstFailure) throw firstFailure.error;
}

/** Returns each target id once per batch. A second reset would clear fresh results from the first callback. */
function union<T>(items: Iterable<T>, getTargetIds: (item: T) => readonly number[]): Set<number> {
  const result = new Set<number>();
  for (const item of items) for (const targetId of getTargetIds(item)) result.add(targetId);
  return result;
}

/**
 * Tracks cache target ids waiting for recalculation after mutations since the last flush, lazily flattened
 * for O(1) lookup (CacheManager's type-level, transitive counterpart to `ReactionsManager.dirtyFields`).
 *
 * Normally `em.flush()` would eventually recalculate these targets and invalidate their caches via `setField`.
 * Tracking them here lets `recordStaleRead` spot when a derived field caches a stale stored value before `em.flush()`.
 * `onAnyLoad()` can then reset that cache as soon as its missing data loads, instead of waiting for `em.flush()`.
 *
 * On the hot write path (`setField`), `add` stores the precomputed `Field.downstreamCacheTargetIds` array
 * reference directly in `#lists` without iterating it. Repeated writes to the same field skip immediately
 * via `#lists.has(targetIds)`.
 *
 * Only when a derived field falls back to caching a stored value before `em.flush()` does `has` flatten
 * `#lists` into `#ids` so repeated checks stay O(1). Later `add` calls update `#ids` incrementally instead
 * of re-flattening.
 */
class PendingRecalcTargets {
  // Precomputed target-id arrays already recorded since the last flush (dedupes repeated writes by reference).
  #lists = new Set<readonly number[]>();
  // Lazily flattened union of `#lists`, created on the first `has` check after a mutation.
  #ids: Set<number> | undefined;

  /** Records a precomputed target-id list as pending recalc without iterating it unless `#ids` is already materialized. */
  add(targetIds: readonly number[] | undefined): void {
    if (!targetIds?.length || this.#lists.has(targetIds)) return;
    this.#lists.add(targetIds);
    if (this.#ids) {
      for (const id of targetIds) this.#ids.add(id);
    }
  }

  /** Returns whether any mutation since the last flush left `targetId` pending recalc (directly or transitively). */
  has(targetId: number): boolean {
    if (!this.#lists.size) return false;
    if (!this.#ids) {
      const ids = new Set<number>();
      for (const list of this.#lists) {
        for (const id of list) ids.add(id);
      }
      this.#ids = ids;
    }
    return this.#ids.has(targetId);
  }

  /** Resets all pending-recalc state after `em.flush()` recalculates every dirty field. */
  clear(): void {
    this.#lists.clear();
    this.#ids = undefined;
  }
}
