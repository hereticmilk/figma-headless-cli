// Plugin API script execution with an enforced operation class. No decision by keywords in the source.
//
// Read class, two layers, both at run time:
//  1. Membrane: the script gets a deep read-only proxy of `figma`. Property sets, deletes, defineProperty and calls of
//     WRITE_NAME_RE methods throw before they act. Returned nodes, variables, arrays and promise results are wrapped.
//     The proxy uses an empty shadow target, so the frozen `figma` object (seen 2026-12-03: Object.isFrozen(figma)
//     is true) does not force the Proxy invariants to return raw values.
//  2. Edit gate (src/editgate.ts, src/tabs.ts): while the script runs, the frames that the page sends to the
//     multiplayer and livegraph WebSockets are held. A multiplayer frame during a read is an edit: the held frames are
//     dropped (the server never gets the edit) and the tab is reloaded. This covers writes through the raw global
//     `figma` (its descriptor is non-configurable, the script can reach it) and through any other page code.
// Not used, with evidence: documentchange/nodechange (0 events for the page-level figma, dev script ws-probe.ts run
// 2026-12-03); a hash of local variables (193 ms on the kit per snapshot; the edit gate covers variable writes:
// they send multiplayer frames).
// Not covered: actions that do not change the document over multiplayer: saveVersionHistoryAsync (a REST call),
// notify, showUI, viewport, selection, currentPage, network requests from the page (only *.figma.com resolves).
// The membrane blocks the named ones (saveVersionHistoryAsync, notify, showUI, set*) for scripts that use `figma`.
//
// Write class: no membrane, no hold; the edit gate counts multiplayer frames for the journal summary.

/** Method names that change a file, or the UI of a plugin. Matched against a property name. */
export const WRITE_NAME_RE =
  /^(set|create|remove|delete|append|insert|import|save|commit|close|swap|detach|flatten|group|ungroup|union|subtract|intersect|exclude|combine|resize|rescale|clone|notify|showUI|reset|add|duplicate|publish|merge|restore|move|rename|bind|unbind|lock|unlock|apply|replace|split|outline|undo|redo|trigger|update)/;

/**
 * Deep read-only proxy. Runs in the page: it must not use names from outside its body.
 * Shadow target: the proxy target is an empty object, array or function, so no Proxy invariant ties `get` to a raw value.
 */
export function readOnlyMembrane(root: object, writeName: RegExp, mode: "read" | "write" = "read"): object {
  const proxies = new WeakMap<object, object>();
  const removeFns = new WeakSet<object>();
  const targets = new WeakMap<object, object>();
  const deny = (what: string): never => {
    throw new Error(`WRITE_REJECTED: ${what}`);
  };
  // Write mode: normal changes pass; a destructive remove() is
  // refused: a page, a variable collection, a variable, a style, a component or component set, or a node that holds
  // components. These need a gate with the owner's word. A delete of a single other node stays a normal write.
  const destructive = (obj: unknown, key: string): string | undefined => {
    if (mode !== "write" || key !== "remove" || typeof obj !== "object" || obj === null) return undefined;
    const o = obj as {
      type?: unknown;
      variableIds?: unknown;
      resolvedType?: unknown;
      findOne?: (f: (n: { type?: unknown }) => boolean) => unknown;
    };
    if (o.type === "PAGE" || o.type === "DOCUMENT") return "a page";
    if (Array.isArray(o.variableIds)) return "a variable collection";
    if (typeof o.resolvedType === "string") return "a variable";
    if (o.type === "PAINT" || o.type === "TEXT" || o.type === "EFFECT" || o.type === "GRID") {
      if (!("parent" in o)) return "a style";
    }
    if (o.type === "COMPONENT" || o.type === "COMPONENT_SET") return "a component";
    try {
      if (typeof o.findOne === "function" && o.findOne((n) => n.type === "COMPONENT" || n.type === "COMPONENT_SET"))
        return "a node that holds components";
    } catch {
      return "a node (its children could not be checked)";
    }
    return undefined;
  };
  const unwrap = (v: unknown): unknown => {
    if ((typeof v === "object" || typeof v === "function") && v !== null && targets.has(v)) return targets.get(v);
    // Write mode: values built from wrapped reads (a spread of node.fills) hold proxies; give the host plain data.
    if (mode === "write" && Array.isArray(v)) return v.map(unwrap);
    if (mode === "write" && typeof v === "object" && v !== null) {
      const proto: unknown = Object.getPrototypeOf(v);
      if (proto === Object.prototype || proto === null) {
        const out: Record<string, unknown> = {};
        for (const k of Object.keys(v)) out[k] = unwrap((v as Record<string, unknown>)[k]);
        return out;
      }
    }
    return v;
  };
  const wrap = (value: unknown, where: string): unknown => {
    if ((typeof value !== "object" && typeof value !== "function") || value === null) return value;
    if (value instanceof Promise) return value.then((v: unknown) => wrap(v, where));
    // Already a proxy of this membrane (for example an element that an iterator over a wrapped array returns): no
    // second layer, so that unwrap gives the real value.
    if (targets.has(value)) return value;
    const known = proxies.get(value);
    if (known !== undefined) return known;
    const real = value;
    const isArr = Array.isArray(real);
    const shadow: object = isArr ? [] : typeof real === "function" ? function () {} : {};
    const proxy: object = new Proxy(shadow, {
      get(_t, key) {
        const name = typeof key === "string" ? key : String(key);
        // Write mode: array methods (map, filter, slice) build their result with the plain Array, not a wrapped one.
        if (mode === "write" && isArr && key === "constructor") return Array;
        const v: unknown = Reflect.get(real, key, real);
        if (typeof v === "function") {
          if (mode === "read" && typeof key === "string" && writeName.test(key)) {
            return () => deny(`${where}.${name}()`);
          }
          if (mode === "write" && key === "remove") {
            // Checked at each call, just before the delete (a saved remove method could run after a
            // component moved into the node). The object is the real `this` of the call (a
            // remove reached through the prototype or called with another `this`).
            removeFns.add(v);
            return function (this: unknown, ...args: unknown[]): unknown {
              const self: unknown = targets.has(this as object) ? targets.get(this as object) : real;
              const why = destructive(self, "remove");
              if (why !== undefined)
                throw new Error(`DESTRUCTIVE_REJECTED: remove() of ${why} needs a gate with the owner's word`);
              return wrap(
                Reflect.apply(v as (...a: unknown[]) => unknown, self, args.map(unwrap)),
                `${where}.remove()`,
              );
            };
          }
          return (...args: unknown[]): unknown => {
            // Array methods run on the proxy (callbacks see wrapped elements); host methods need the raw `this`.
            const self: unknown = isArr ? proxy : real;
            // Host methods that take a callback (findAll, findChildren, findOne) call it with raw objects: wrap the
            // callback arguments, so that the membrane also covers them.
            const hostArgs = args.map((a) =>
              typeof a === "function" && !targets.has(a)
                ? (...cb: unknown[]): unknown =>
                    unwrap(
                      Reflect.apply(
                        a as (...x: unknown[]) => unknown,
                        undefined,
                        cb.map((c) => wrap(c, `${where}.${name}() callback`)),
                      ),
                    )
                : unwrap(a),
            );
            return wrap(
              Reflect.apply(v as (...a: unknown[]) => unknown, self, isArr ? args : hostArgs),
              `${where}.${name}()`,
            );
          };
        }
        return wrap(v, `${where}.${name}`);
      },
      has(_t, key) {
        return Reflect.has(real, key);
      },
      ownKeys() {
        const keys = Reflect.ownKeys(real);
        return isArr && !keys.includes("length") ? [...keys, "length"] : keys;
      },
      getOwnPropertyDescriptor(_t, key): PropertyDescriptor | undefined {
        if (isArr && key === "length") return Reflect.getOwnPropertyDescriptor(shadow, "length");
        const d = Reflect.getOwnPropertyDescriptor(real, key);
        if (d === undefined) return undefined;
        // Reported as configurable: the shadow target does not have the property (Proxy invariant).
        // The value goes through the same path as a normal read (a method taken from a descriptor
        // skipped the checks of the get trap).
        return {
          configurable: true,
          enumerable: d.enumerable ?? false,
          writable: false,
          value: (proxy as Record<PropertyKey, unknown>)[key],
        };
      },
      getPrototypeOf() {
        // Wrapped: raw prototype methods would bypass the membrane.
        const proto = Reflect.getPrototypeOf(real);
        return proto === null ? null : (wrap(proto, `${where}.<prototype>`) as object);
      },
      set(_t, key, value) {
        if (mode === "write") return Reflect.set(real, key, unwrap(value), real);
        return deny(`set ${where}.${String(key)}`);
      },
      defineProperty(_t, key) {
        return deny(`define ${where}.${String(key)}`);
      },
      deleteProperty(_t, key) {
        return deny(`delete ${where}.${String(key)}`);
      },
      setPrototypeOf() {
        return deny(`setPrototypeOf ${where}`);
      },
      preventExtensions() {
        return deny(`preventExtensions ${where}`);
      },
      apply(_t, thisArg, args) {
        // A remove function reached another way (Function.prototype.call/apply on a wrapped function).
        if (mode === "write" && removeFns.has(real)) {
          const why = destructive(unwrap(thisArg), "remove");
          if (why !== undefined)
            throw new Error(`DESTRUCTIVE_REJECTED: remove() of ${why} needs a gate with the owner's word`);
        }
        return wrap(
          Reflect.apply(real as (...a: unknown[]) => unknown, unwrap(thisArg), args.map(unwrap)),
          `${where}()`,
        );
      },
    });
    proxies.set(real, proxy);
    targets.set(proxy, real);
    return proxy;
  };
  return wrap(root, "figma") as object;
}

export type EvalClass = "read" | "write";

/** What the page returns. The CLI turns error into a typed failure. */
export interface EvalOutcome {
  fileKey: string;
  evalMs: number;
  result?: unknown;
  error?: string;
}

export interface EvalOptions {
  cls: EvalClass;
  maxBytes: number;
  /** Write class: the file key that the page must have (figma.fileKey). */
  expectFileKey?: string;
  /** Keys where write and gate are refused (checked again in the page against figma.fileKey). */
  denyKeys: readonly string[];
  /** Read class only: false skips the membrane for trusted internal scripts (the edit gate stays). */
  membrane?: boolean;
}

/** JavaScript expression for page.evaluate. Returns an EvalOutcome. */
export function buildEvalExpression(code: string, o: EvalOptions): string {
  return `(async () => {
  const __origin = globalThis.location && globalThis.location.origin;
  if (__origin !== "https://www.figma.com") throw new Error("ORIGIN_REJECTED: " + String(__origin));
  const F = globalThis.figma;
  if (!F || typeof F.fileKey !== "string") throw new Error("PLUGIN_API_NOT_READY");
  const cls = ${JSON.stringify(o.cls)};
  const deny = ${JSON.stringify(o.denyKeys)};
  const expectKey = ${JSON.stringify(o.expectFileKey ?? null)};
  if (cls !== "read" && deny.includes(F.fileKey)) throw new Error("DENIED_FILE: " + F.fileKey);
  if (cls !== "read" && expectKey !== F.fileKey) throw new Error("EXPECT_FILE_KEY: open file is " + F.fileKey);
  if (!globalThis.__figmaCliPagesLoaded) { await F.loadAllPagesAsync(); globalThis.__figmaCliPagesLoaded = true; }
  const out = { fileKey: F.fileKey, evalMs: 0 };
  const api = cls === "read" && ${String(o.membrane !== false)} ? (${readOnlyMembrane.toString()})(F, ${WRITE_NAME_RE.toString()}, "read") : (${readOnlyMembrane.toString()})(F, ${WRITE_NAME_RE.toString()}, "write");
  // Write class: during the script, globalThis.figma is the same membrane, so the common path through the global is
  // guarded too. Not a sandbox: other paths to the raw API stay open.
  const __g = cls === "write" ? Object.getOwnPropertyDescriptor(globalThis, "figma") : undefined;
  let __swapped = false;
  if (__g && __g.configurable) {
    try { Object.defineProperty(globalThis, "figma", { value: api, writable: true, configurable: true, enumerable: !!__g.enumerable }); __swapped = true; } catch { __swapped = false; }
  } else if (__g && __g.writable) {
    try { globalThis.figma = api; __swapped = globalThis.figma === api; } catch { __swapped = false; }
  }
  const t0 = performance.now();
  let result;
  try {
    // Write class: globalThis, window and self of the script are a view of the real global whose "figma" is the
    // membrane (window.figma can be a non-configurable getter). Bind native functions without a prototype, such as
    // setTimeout, to the real global.
    const __gv = cls !== "write" ? globalThis : new Proxy(globalThis, {
      get(t, k) {
        if (k === "figma") return api;
        if (k === "globalThis" || k === "window" || k === "self") return __gv;
        const v = Reflect.get(t, k, t);
        return typeof v === "function" && !Object.prototype.hasOwnProperty.call(v, "prototype") ? v.bind(t) : v;
      },
      getOwnPropertyDescriptor(t, k) {
        const d = Reflect.getOwnPropertyDescriptor(t, k);
        if (k === "figma" && d) return d.configurable ? { value: api, writable: true, enumerable: !!d.enumerable, configurable: true } : d;
        return d;
      },
    });
    // The views are parameters of an outer function, so a script can still declare its own self, window or
    // globalThis; the script function keeps its signature (figma).
    result = await ((globalThis, window, self) => (async (figma) => { ${code}
    })(api))(__gv, __gv, __gv);
  } catch (e) {
    out.evalMs = Math.round(performance.now() - t0);
    // Reading e can throw (a getter): never throw from here.
    try { out.error = String((e && e.message) || e); } catch { out.error = "SCRIPT_THREW_UNREADABLE_VALUE"; }
    return out;
  } finally {
    if (__swapped) {
      try { if (__g.configurable) Object.defineProperty(globalThis, "figma", __g); else globalThis.figma = F; } catch { /* keep going */ }
    }
  }
  out.evalMs = Math.round(performance.now() - t0);
  // No throw after the user code: a failed serialization is a script error, so a thrown
  // error of this expression always comes from the checks before the user code.
  let s;
  try { s = JSON.stringify(result === undefined ? null : result); } catch { out.error = "RESULT_NOT_SERIALIZABLE"; return out; }
  if (s.length > ${o.maxBytes}) { out.error = "RESULT_TOO_LARGE: " + s.length + " bytes"; return out; }
  out.result = JSON.parse(s);
  return out;
})()`;
}
