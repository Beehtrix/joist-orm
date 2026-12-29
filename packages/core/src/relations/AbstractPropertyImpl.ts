/**
 * A base class for relations & non-relation (i.e. `ReactiveField`) properties.
 *
 * Subclasses use `private _...` instead of `#` for methods and getters. A class with a `#` method makes V8 add
 * an 8-byte private-brand slot to every instance. Each entity gets its own instance of a relation when a caller
 * first reads that relation, so an EntityManager can hold many instances.
 */
export abstract class AbstractPropertyImpl<T> {
  #entity: T;

  constructor(entity: T) {
    this.#entity = entity;
  }

  get entity(): T {
    return this.#entity;
  }

  abstract get isLoaded(): boolean;
}
