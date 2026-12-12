// CoAP :3901 server for the NEEO remote (the final design: it listens on a UDP6 address on the
// Home Assistant host; the Brain DNATs [prefix::1]:3901 here through WireGuard without SNAT, so
// request sources are the remote's real 6LoWPAN addresses and pushes can go straight back).
//
// Pieces: CoapEngine (protocol, dedup, ACK piggyback), RemoteRegistry (remote addresses learned
// from request sources), PushClient (NON push with retries) and a request handler
// (coap-handlers.ts). The relay transport (RelayLink in coap-bridge.ts) stays for the stock-Brain spike.
import { CoapEngine, type EngineOptions, type Peer, type RequestHandler } from "./coap-bridge.ts";
import { PushClient, normAddr, type PushOptions, type PushResult } from "./coap-push.ts";
import { bunUdpTransport, type TransportFactory, type UdpTransport } from "./coap-transport.ts";

export interface RemoteInfo {
  addr: string;
  /** Source port of the last request (informational; pushes always go to 5683). */
  port: number;
  firstSeen: number;
  lastSeen: number;
  requests: number;
}

/** Remotes by IPv6 address, learned from the source of incoming CoAP requests. */
export class RemoteRegistry {
  private map = new Map<string, RemoteInfo>();

  constructor(
    private readonly maxEntries = 32,
    private readonly now: () => number = Date.now,
  ) {}

  learn(peer: Peer): RemoteInfo {
    const key = normAddr(peer.addr);
    const t = this.now();
    let r = this.map.get(key);
    if (!r) {
      r = { addr: key, port: peer.port, firstSeen: t, lastSeen: t, requests: 0 };
      this.map.set(key, r);
      if (this.map.size > this.maxEntries) {
        const oldest = [...this.map.values()].sort((a, b) => a.lastSeen - b.lastSeen)[0]!;
        this.map.delete(oldest.addr);
      }
    }
    r.port = peer.port;
    r.lastSeen = t;
    r.requests++;
    return r;
  }

  get(addr: string): RemoteInfo | undefined {
    return this.map.get(normAddr(addr));
  }

  list(): RemoteInfo[] {
    return [...this.map.values()].sort((a, b) => b.lastSeen - a.lastSeen);
  }

  latest(): RemoteInfo | undefined {
    return this.list()[0];
  }

  /** Drops remotes not heard from for `ttlMs`. Returns how many were removed. */
  prune(ttlMs: number): number {
    const cutoff = this.now() - ttlMs;
    let n = 0;
    for (const [k, v] of this.map) {
      if (v.lastSeen < cutoff) {
        this.map.delete(k);
        n++;
      }
    }
    return n;
  }
}

export interface CoapServerOptions {
  handler: RequestHandler;
  /** Address to bind; bind the HA host's WireGuard address, or "::" for all. */
  hostname?: string;
  port?: number;
  log?: (line: string) => void;
  engine?: Omit<EngineOptions, "onPeer">;
  push?: PushOptions;
  registry?: RemoteRegistry;
  transportFactory?: TransportFactory;
}

export class CoapServer {
  readonly registry: RemoteRegistry;
  readonly engine: CoapEngine;
  readonly lines: string[] = [];
  private server?: UdpTransport;
  private pushSock?: UdpTransport;
  private pusher?: PushClient;

  constructor(private readonly opts: CoapServerOptions) {
    this.registry = opts.registry ?? new RemoteRegistry();
    this.engine = new CoapEngine(opts.handler, (l) => this.log(l), {
      ...opts.engine,
      onPeer: (p) => this.registry.learn(p),
    });
  }

  log(line: string) {
    const stamped = `${new Date().toISOString()} ${line}`;
    this.lines.push(stamped);
    if (this.lines.length > 500) this.lines.shift();
    (this.opts.log ?? (() => {}))(stamped);
  }

  /** Bound port of the request socket (useful with port 0 in tests). */
  get port(): number {
    return this.server?.port ?? 0;
  }

  async start() {
    const make = this.opts.transportFactory ?? bunUdpTransport;
    const hostname = this.opts.hostname ?? "::";
    this.server = await make({
      hostname,
      port: this.opts.port ?? 3901,
      onData: (d, port, addr) => void this.receive(addr, port, d),
    });
    // pushes leave from an ephemeral port (as cp6 does); the remote answers to it
    this.pushSock = await make({
      hostname,
      port: 0,
      onData: (d, port, addr) => this.pusher?.onData(d, port, addr),
    });
    this.pusher = new PushClient(this.pushSock, { ...this.opts.push, log: (l) => this.log(l) });
    this.log(`coap server listening on [${hostname}]:${this.server.port}, pushes from port ${this.pushSock.port}`);
  }

  stop() {
    this.server?.close();
    this.pushSock?.close();
    this.server = this.pushSock = undefined;
  }

  /** One datagram from the request socket. Public so tests can drive it without sockets. */
  async receive(addr: string, port: number, data: Uint8Array) {
    const reply = await this.engine.handlePacket({ addr, port }, data);
    if (reply) this.server?.send(reply, port, addr);
  }

  /** Push XML to one remote (default `<updateGui/>`): zlib, <= 980 bytes, up to 3 tries. */
  pushUpdate(remote: string, xml = "<updateGui/>"): Promise<PushResult> {
    if (!this.pusher) throw new Error("server not started");
    return this.pusher.push(remote, xml);
  }

  /** Push to every remote learned so far. */
  async pushAll(xml = "<updateGui/>"): Promise<PushResult[]> {
    return Promise.all(this.registry.list().map((r) => this.pushUpdate(r.addr, xml)));
  }
}
