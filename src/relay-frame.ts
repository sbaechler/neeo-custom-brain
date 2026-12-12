// Framing between the relay on the Brain (tests/live/spike-relay.js in
// neeo-brain-image) and this server. The Mac has no IPv6 route into the
// 6LoWPAN prefix, so the relay tunnels each CoAP datagram over IPv4 UDP and
// prefixes it with the remote's address. Layout:
//   u8 type | u8 addrLen | addr (ASCII) | u16 port (BE) | payload
export const FRAME = {
  FROM_REMOTE: 0x01, // relay -> server: datagram received on [::1]:3901
  TO_REMOTE: 0x02, // server -> relay: send from [::1]:3901 (replies)
  PUSH: 0x03, // server -> relay: send from an ephemeral port (pushes)
  PUSH_REPLY: 0x04, // relay -> server: the remote's answer to a push
  PING: 0x10, // server -> relay
  PONG: 0x11, // relay -> server, payload = JSON status
} as const;

export interface Frame {
  type: number;
  addr: string;
  port: number;
  payload: Uint8Array;
}

export function encodeFrame(f: Frame): Uint8Array {
  const a = new TextEncoder().encode(f.addr);
  if (a.length > 255) throw new RangeError("address too long");
  const out = new Uint8Array(4 + a.length + f.payload.length);
  out[0] = f.type;
  out[1] = a.length;
  out.set(a, 2);
  out[2 + a.length] = f.port >> 8;
  out[3 + a.length] = f.port & 0xff;
  out.set(f.payload, 4 + a.length);
  return out;
}

export function decodeFrame(buf: Uint8Array): Frame {
  if (buf.length < 4) throw new Error("frame too short");
  const alen = buf[1]!;
  if (buf.length < 4 + alen) throw new Error("frame truncated");
  return {
    type: buf[0]!,
    addr: new TextDecoder().decode(buf.subarray(2, 2 + alen)),
    port: (buf[2 + alen]! << 8) | buf[3 + alen]!,
    payload: buf.slice(4 + alen),
  };
}
