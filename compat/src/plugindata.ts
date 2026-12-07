// Private plugin data in the page: the page `figma` has no plugin id, so node.getPluginData / setPluginData /
// getPluginDataKeys throw "Cannot ... private plugin data in a plugin without an ID" (seen 2026-12-03 with plugin eval
// on the parity design file; figma_arrange_component_set and figma_import_image failed on it). The node prototypes
// are per class and their methods are not writable and not configurable (same probe), so they can not be patched.
// This proxy wraps every object that the API returns and maps the three methods to shared plugin data in one namespace
// (PLUGIN_DATA_NS). It allows writes; the read class puts it over the core read-only membrane, which still rejects
// setSharedPluginData. Difference from the bridge: data that the real plugin (id figma-desktop-bridge-mcp) wrote as
// private plugin data is not visible here, and data written here is shared plugin data (other plugins can read it).
// Runs in the page (Function.prototype.toString): it must not use names from outside its body.

export const PLUGIN_DATA_NS = "figma_cli_bridge";

export function pluginDataMembrane(root: object, ns: string): object {
  const proxies = new WeakMap<object, object>();
  const targets = new WeakMap<object, object>();
  const unwrap = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(unwrap);
    return (typeof v === "object" || typeof v === "function") && v !== null && targets.has(v) ? targets.get(v) : v;
  };
  const ARRAY_WALK = [
    "map",
    "filter",
    "forEach",
    "find",
    "findIndex",
    "findLast",
    "some",
    "every",
    "reduce",
    "flatMap",
  ];
  const raw = (v: unknown): boolean =>
    ArrayBuffer.isView(v) || v instanceof ArrayBuffer || v instanceof Promise || typeof v === "symbol";
  const wrap = (value: unknown): unknown => {
    if ((typeof value !== "object" && typeof value !== "function") || value === null) return value;
    if (value instanceof Promise) return value.then((v: unknown) => wrap(v));
    if (raw(value)) return value;
    // Already a proxy of this membrane (an element that an array method got through the proxy get): keep it,
    // so that unwrap gives the real node back to the API.
    if (targets.has(value)) return value;
    const known = proxies.get(value);
    if (known !== undefined) return known;
    const real = value as Record<string | symbol, unknown>;
    const isArr = Array.isArray(real);
    const shadow: object = isArr ? [] : typeof real === "function" ? function () {} : {};
    const hasShared = (): boolean => typeof real["getSharedPluginData"] === "function";
    const override: Record<string, unknown> = {
      getPluginData: (k: string) => (real["getSharedPluginData"] as (n: string, k: string) => string).call(real, ns, k),
      setPluginData: (k: string, v: string) =>
        (real["setSharedPluginData"] as (n: string, k: string, v: string) => void).call(real, ns, k, v),
      getPluginDataKeys: () => (real["getSharedPluginDataKeys"] as (n: string) => string[]).call(real, ns),
    };
    // findAllWithCriteria({ pluginData: { keys } }) searches private plugin data: the same search on shared plugin
    // data of the namespace (resumeRunId and record lookups of the import tools use it).
    const criteria = (c: unknown): unknown => {
      if (c === null || typeof c !== "object" || !("pluginData" in c)) return c;
      const o = { ...(c as Record<string, unknown>) };
      const pd = o["pluginData"] as { keys?: unknown } | undefined;
      delete o["pluginData"];
      o["sharedPluginData"] = { namespace: ns, ...(pd && Array.isArray(pd.keys) ? { keys: pd.keys } : {}) };
      return o;
    };
    const proxy: object = new Proxy(shadow, {
      get(_t, key) {
        if (typeof key === "string" && key in override && hasShared()) return override[key];
        if (key === "findAllWithCriteria" && typeof real["findAllWithCriteria"] === "function")
          return (c: unknown) =>
            wrap((real["findAllWithCriteria"] as (x: unknown) => unknown).call(real, unwrap(criteria(c))));
        // An array method of an array runs on this proxy (Array.prototype, not the method of the inner proxy), so the
        // elements that it passes to a callback come through this wrapper too.
        const own =
          isArr && typeof key === "string" && ARRAY_WALK.includes(key)
            ? (Array.prototype as unknown as Record<string, unknown>)[key]
            : undefined;
        const v: unknown = typeof own === "function" ? own : Reflect.get(real, key, real);
        if (typeof v === "function") {
          return (...args: unknown[]): unknown => {
            const self: unknown = isArr ? proxy : real;
            return wrap(Reflect.apply(v as (...a: unknown[]) => unknown, self, isArr ? args : args.map(unwrap)));
          };
        }
        return wrap(v);
      },
      set(_t, key, v) {
        return Reflect.set(real, key, unwrap(v), real);
      },
      has(_t, key) {
        return Reflect.has(real, key);
      },
      ownKeys() {
        const keys = Reflect.ownKeys(real);
        return isArr && !keys.includes("length") ? [...keys, "length"] : keys;
      },
      getOwnPropertyDescriptor(_t, key) {
        if (isArr && key === "length") return Reflect.getOwnPropertyDescriptor(shadow, "length");
        const d = Reflect.getOwnPropertyDescriptor(real, key);
        if (d === undefined) return undefined;
        return {
          configurable: true,
          enumerable: d.enumerable ?? false,
          writable: true,
          value: wrap(Reflect.get(real, key, real)),
        };
      },
      getPrototypeOf() {
        return Reflect.getPrototypeOf(real);
      },
      defineProperty(_t, key, d) {
        return Reflect.defineProperty(real, key, d);
      },
      deleteProperty(_t, key) {
        return Reflect.deleteProperty(real, key);
      },
      apply(_t, thisArg, args) {
        return wrap(Reflect.apply(real as unknown as (...a: unknown[]) => unknown, unwrap(thisArg), args.map(unwrap)));
      },
    });
    proxies.set(real, proxy);
    targets.set(proxy, real);
    return proxy;
  };
  return wrap(root) as object;
}
