// Egress proxy: every request of the headless browser goes through this local proxy
// (Chrome --proxy-server, --proxy-bypass-list=<-loopback> so that loopback and IP literals also go through it). Only
// hosts that pass `allow` get a connection; any other host (also an IP literal, also after a redirect) gets 403 and no
// byte leaves the computer. Listens on 127.0.0.1 only.
import http from "node:http";
import type { AddressInfo } from "node:net";
import net from "node:net";

export type HostRule = (host: string) => boolean;

/** Default rule: figma.com and its subdomains. */
export const figmaHostsOnly: HostRule = (host) => host === "figma.com" || host.endsWith(".figma.com");

/** One upstream connection of the proxy (CDN analysis 2026-12-03): addresses only, no payload. */
export interface ProxyConnection {
  at: string;
  host: string;
  port: number;
  remoteAddress?: string;
  remoteFamily?: string;
  localAddress?: string;
}

export interface EgressProxy {
  port: number;
  refused: string[];
  /** The last 200 upstream connections (CONNECT and plain HTTP). */
  connections: ProxyConnection[];
  close(): Promise<void>;
}

function hostOf(authority: string): { host: string; port: number } | undefined {
  const m = /^\[?([^\]]+?)\]?:(\d+)$/.exec(authority);
  if (m?.[1] === undefined || m[2] === undefined) return undefined;
  return { host: m[1].toLowerCase(), port: Number(m[2]) };
}

/** A TCP port: net.connect throws synchronously for another value. */
function validPort(port: number): boolean {
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

export async function startEgressProxy(allow: HostRule = figmaHostsOnly): Promise<EgressProxy> {
  const refused: string[] = [];
  const connections: ProxyConnection[] = [];
  const record = (host: string, port: number, sock: net.Socket): void => {
    connections.push({
      at: new Date().toISOString(),
      host,
      port,
      ...(sock.remoteAddress !== undefined ? { remoteAddress: sock.remoteAddress } : {}),
      ...(sock.remoteFamily !== undefined ? { remoteFamily: sock.remoteFamily } : {}),
      ...(sock.localAddress !== undefined ? { localAddress: sock.localAddress } : {}),
    });
    if (connections.length > 200) connections.shift();
  };
  const ignore = (): void => undefined;
  const server = http.createServer((req, res) => {
    // A client or server reset must never crash the process (seen 2026-12-03: ECONNRESET stopped the daemon).
    req.on("error", ignore);
    res.on("error", ignore);
    // Plain HTTP in absolute form (http://host/path).
    let target: URL;
    try {
      target = new URL(req.url ?? "");
    } catch {
      res.writeHead(400).end();
      return;
    }
    const host = target.hostname.toLowerCase();
    if (target.protocol !== "http:" || !allow(host)) {
      refused.push(host);
      res.writeHead(403).end();
      return;
    }
    const up = http.request(
      {
        host,
        port: target.port || 80,
        path: `${target.pathname}${target.search}`,
        method: req.method,
        headers: req.headers,
      },
      (r) => {
        res.writeHead(r.statusCode ?? 502, r.headers);
        r.on("error", ignore);
        // An upstream answer cut before its end closes the answer to the client (the client
        // waited for the rest of the body until its own timeout).
        r.on("close", () => {
          if (!r.complete) res.destroy();
        });
        r.pipe(res);
      },
    );
    up.on("error", () => res.destroy());
    req.pipe(up);
  });
  server.on("clientError", (_e, socket: net.Socket) => socket.destroy());
  server.on("connect", (req: http.IncomingMessage, socket: net.Socket, head: Buffer) => {
    socket.on("error", ignore);
    const t = hostOf(req.url ?? "");
    if (t === undefined || !allow(t.host)) {
      refused.push(t?.host ?? String(req.url));
      socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
      return;
    }
    if (!validPort(t.port)) {
      socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
      return;
    }
    const up = net.connect(t.port, t.host, () => {
      record(t.host, t.port, up);
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length > 0) up.write(head);
      up.pipe(socket);
      socket.pipe(up);
    });
    up.on("error", () => socket.destroy());
    socket.on("close", () => up.destroy());
  });
  // A listen error (EMFILE) rejects, so that openSession cleans up.
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  return {
    port: (server.address() as AddressInfo).port,
    refused,
    connections,
    close: () => new Promise((r) => server.close(() => r())),
  };
}
