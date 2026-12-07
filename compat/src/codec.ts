// Message codec between the pages and Node. Plugin messages are structured clones (Uint8Array is legal); Playwright
// and the core eval (JSON.stringify of the result, src/eval.ts) carry only JSON. encode tags binary data, decode
// restores it. Both functions run in the page (Function.prototype.toString): they must not use names from outside.
// A key of a plain object that is "__figmaCliBytes" with zero or more "~" before it gets one more "~" on encode and
// loses one on decode, so a user object with the tag key is not taken for bytes.

export function encodeMessage(value: unknown): unknown {
  const enc = (v: unknown): unknown => {
    if (v instanceof Uint8Array || v instanceof ArrayBuffer) {
      const bytes = v instanceof ArrayBuffer ? new Uint8Array(v) : v;
      let bin = "";
      for (let i = 0; i < bytes.length; i += 0x8000)
        bin += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + 0x8000)));
      return { __figmaCliBytes: btoa(bin), kind: v instanceof ArrayBuffer ? "ArrayBuffer" : "Uint8Array" };
    }
    if (Array.isArray(v)) return v.map(enc);
    if (v !== null && typeof v === "object") {
      const o: Record<string, unknown> = {};
      for (const k of Object.keys(v))
        o[/^~*__figmaCliBytes$/.test(k) ? "~" + k : k] = enc((v as Record<string, unknown>)[k]);
      return o;
    }
    if (typeof v === "function" || typeof v === "symbol") return undefined;
    return v;
  };
  return enc(value);
}

export function decodeMessage(value: unknown): unknown {
  const dec = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(dec);
    if (v !== null && typeof v === "object") {
      const r = v as Record<string, unknown>;
      if (typeof r["__figmaCliBytes"] === "string") {
        const bin = atob(r["__figmaCliBytes"]);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        return r["kind"] === "ArrayBuffer" ? bytes.buffer : bytes;
      }
      const o: Record<string, unknown> = {};
      for (const k of Object.keys(r)) o[/^~+__figmaCliBytes$/.test(k) ? k.slice(1) : k] = dec(r[k]);
      return o;
    }
    return v;
  };
  return dec(value);
}
