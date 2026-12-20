/**
 * One guarded redraw seam for pi-ui components (task-1074).
 *
 * Wraps one constructor-called prototype method on a Pi component class to keep
 * weak references to live instances, so pi-ui can invalidate just those
 * components instead of toggling Pi's global tool expansion. A FinalizationRegistry
 * removes each dead entry once the component is collected, even when the
 * feature that invalidates it is never used. The exact class and method are
 * probed first; a missing seam leaves invalidation a no-op.
 */

type Invalidatable = { invalidate?: () => void };

type SeamState = {
  instances: Set<WeakRef<Invalidatable>>;
  seen: WeakSet<object>;
};

type SeamRegistry = {
  [key: symbol]: SeamState | undefined;
};

export type RedrawSeam = {
  installed: boolean;
  invalidate: () => boolean;
};

function stateOf(key: symbol): SeamState | undefined {
  return (globalThis as unknown as SeamRegistry)[key];
}

/** Invalidate every live tracked component, dropping any dead references encountered. */
export function invalidateRedrawSeam(key: symbol): boolean {
  const state = stateOf(key);
  if (!state) return false;
  for (const ref of Array.from(state.instances)) {
    const instance = ref.deref();
    if (!instance) {
      state.instances.delete(ref);
      continue;
    }
    try {
      instance.invalidate?.();
    } catch {
      // One stale component must not stop the remaining components from redrawing.
    }
  }
  return true;
}

/**
 * Install (or reuse) the tracked redraw seam for `component.prototype[method]`.
 * `method` must be called for every construction of the component so no live
 * instance is missed.
 */
export function installRedrawSeam(key: symbol, component: unknown, method: string): RedrawSeam {
  const registry = globalThis as unknown as SeamRegistry;
  try {
    if (typeof component !== "function") return { installed: false, invalidate: () => false };
    const prototype = (component as { prototype?: Record<string, unknown> }).prototype;
    if (!prototype || typeof prototype.invalidate !== "function" || typeof prototype[method] !== "function") {
      return { installed: false, invalidate: () => false };
    }
    if (registry[key]) return { installed: true, invalidate: () => invalidateRedrawSeam(key) };
    const original = prototype[method] as (this: object, ...args: unknown[]) => unknown;
    const instances = new Set<WeakRef<Invalidatable>>();
    const state: SeamState = { instances, seen: new WeakSet() };
    const finalizer = new FinalizationRegistry<WeakRef<Invalidatable>>((ref) => {
      instances.delete(ref);
    });
    prototype[method] = function (this: object, ...args: unknown[]): unknown {
      if (!state.seen.has(this)) {
        state.seen.add(this);
        const ref = new WeakRef(this as Invalidatable);
        state.instances.add(ref);
        finalizer.register(this, ref);
      }
      return original.apply(this, args);
    };
    registry[key] = state;
    return { installed: true, invalidate: () => invalidateRedrawSeam(key) };
  } catch {
    return { installed: false, invalidate: () => false };
  }
}
