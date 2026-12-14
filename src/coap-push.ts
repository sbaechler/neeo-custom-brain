// Brain -> remote push: NON POST /update on the remote's :5683, zlib body <= 980 bytes.
// A NON gives no delivery guarantee, but the remote answers every push with an empty NON 2.05,
// so that reply doubles as the ack and a missing one triggers a retry (same message ID, so
// the remote's own dedup keeps it idempotent).
import { TYPE, hex, parse } from "./coap.ts";
import { canonicalIPv6 } from "./ipv6.ts";
import { buildPush } from "./coap-bridge.ts";
import type { UdpTransport } from "./coap-transport.ts";

export interface PushResult {
  ok: boolean;
  remote: string;
  mid: number;
  attempts: number;
  bytes: number;
  /** "NON 2.05" style summary of the remote's answer, when there was one. */
  reply?: string;
}

export interface PushOptions {
  /** Wait after each try; the array length is the number of tries. Default 3 tries: 1 s, 2 s, 4 s. */
  backoffMs?: number[];
  remotePort?: number;
  log?: (line: string) => void;
}

/** Remote addresses are compared in RFC 5952 form (Bun reports `:0:` where callers write `::`), without zone id. */
export const normAddr = (a: string) => canonicalIPv6(a);

interface Pending {
  mid: number;
  done: (reply: string) => void;
}

export class PushClient {
  private pending = new Map<string, Pending[]>();
  private mid = Math.floor(Math.random() * 0x10000);
  private readonly backoff: number[];
  private readonly remotePort: number;
  private readonly log: (line: string) => void;

  constructor(
    private readonly transport: Pick<UdpTransport, "send">,
    opts: PushOptions = {},
  ) {
    this.backoff = opts.backoffMs ?? [1000, 2000, 4000];
    this.remotePort = opts.remotePort ?? 5683;
    this.log = opts.log ?? (() => {});
  }

  /** Feed datagrams received on the push socket here. */
  onData(data: Uint8Array, port: number, addr: string) {
    const list = this.pending.get(normAddr(addr));
    if (!list || port !== this.remotePort) return;
    let msg;
    try {
      msg = parse(data);
    } catch {
      return;
    }
    // the remote's answer: empty NON/ACK 2.xx (or an ACK/RST naming our message ID)
    const success = msg.code >> 5 === 2 || ((msg.type === TYPE.ACK || msg.type === TYPE.RST) && list.some((p) => p.mid === msg.messageId));
    if (!success) return;
    const desc = `${["CON", "NON", "ACK", "RST"][msg.type]} ${msg.code >> 5}.${String(msg.code & 31).padStart(2, "0")}`;
    this.log(`coap  push-reply [${addr}]:${port} ${desc} mid=${msg.messageId} ${hex(data)}`);
    for (const p of list.splice(0)) p.done(desc);
  }

  /** Throws RangeError when the compressed payload exceeds 980 bytes. */
  async push(remote: string, xml = "<updateGui/>"): Promise<PushResult> {
    this.mid = (this.mid + 1) & 0xffff;
    const mid = this.mid;
    const pkt = buildPush(xml, mid);
    const key = normAddr(remote);
    let reply: string | undefined;
    let wake: (() => void) | undefined;
    const entry: Pending = {
      mid,
      done: (r) => {
        reply = r;
        wake?.();
      },
    };
    const list = this.pending.get(key) ?? [];
    list.push(entry);
    this.pending.set(key, list);
    let attempts = 0;
    try {
      for (const wait of this.backoff) {
        attempts++;
        this.transport.send(pkt, this.remotePort, remote);
        this.log(`coap  push -> [${remote}]:${this.remotePort} mid=${mid} try ${attempts}/${this.backoff.length} ${xml.slice(0, 60)}`);
        if (!reply) {
          await new Promise<void>((resolve) => {
            const t = setTimeout(resolve, wait);
            wake = () => {
              clearTimeout(t);
              resolve();
            };
          });
        }
        if (reply) break;
      }
    } finally {
      const l = this.pending.get(key);
      if (l) {
        const i = l.indexOf(entry);
        if (i >= 0) l.splice(i, 1);
        if (!l.length) this.pending.delete(key);
      }
    }
    if (!reply) this.log(`coap  push to [${remote}] unanswered after ${attempts} tries`);
    return { ok: !!reply, remote, mid, attempts, bytes: pkt.length, reply };
  }
}
