// Thin UDP abstraction so the CoAP server and the push client can be tested with fake sockets.
export interface UdpTransport {
  readonly port: number;
  send(data: Uint8Array, port: number, addr: string): void;
  close(): void;
}

export interface TransportOptions {
  hostname: string;
  port: number;
  onData: (data: Uint8Array, port: number, addr: string) => void;
}

export type TransportFactory = (opts: TransportOptions) => Promise<UdpTransport>;

export const bunUdpTransport: TransportFactory = async (o) => {
  const sock = await Bun.udpSocket({
    hostname: o.hostname,
    port: o.port,
    socket: { data: (_s, buf, port, addr) => o.onData(new Uint8Array(buf), port, addr) },
  });
  return {
    get port() {
      return sock.port;
    },
    send: (data, port, addr) => void sock.send(data, port, addr),
    close: () => sock.close(),
  };
};
