// IR sending through the radio chip's REST API (POST /sendir, POST /stopir).
// The code file (NEEO_IR_CODES) is generated locally from the user's own stock project
// backup; it must never be committed (data/ is gitignored).

export interface IrCode { f: number; c: number; o: number; s: number[] }
export type IrStep = { ir: IrCode[] } | { waitMs: number };
export interface IrDevice {
  room: string;
  manufacturer: string;
  model: string;
  type: string;
  codeset: string | null;
  commands: Record<string, IrStep[]>;
}
export interface IrCodes { source: string; devices: Record<string, IrDevice> }

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function fail(path: string, msg: string): never {
  throw new Error(`ir codes: ${path}: ${msg}`);
}

/** Stock NEEO rules: even value count, offset positive odd and < count, freq > 0. Returns an error text or undefined. */
export function irCodeProblem(code: unknown): string | undefined {
  if (!isObj(code)) return 'must be an object';
  const { f, c, o, s } = code;
  const isInt = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n);
  if (!isInt(f)) return 'f must be an integer';
  if (!isInt(c)) return 'c must be an integer';
  if (!isInt(o)) return 'o must be an integer';
  if (!Array.isArray(s)) return 's must be an array';
  for (let i = 0; i < s.length; i++) if (!isInt(s[i]) || (s[i] as number) < 0) return `s[${i}] must be a non-negative integer`;
  if (f <= 0) return 'f must be > 0';
  if (c < 0) return 'c must be >= 0';
  if (s.length === 0 || s.length % 2 !== 0) return 's must have an even, non-zero number of values';
  if (o <= 0 || o % 2 === 0) return 'o must be a positive odd integer';
  if (o >= s.length) return 'o must be less than the number of values';
  return undefined;
}

export function validateIrCode(code: unknown): asserts code is IrCode {
  const p = irCodeProblem(code);
  if (p) throw new Error(`invalid IR code: ${p}`);
}

/** Form body for the chip's POST /sendir. */
export function toSendirBody(code: IrCode): string {
  validateIrCode(code);
  return `i=0&f=${code.f}&c=${code.c}&o=${code.o}&s=${code.s.join('.')}`;
}

function str(v: unknown, path: string): string {
  if (typeof v !== 'string') fail(path, 'must be a string');
  return v;
}

export function parseIrCodes(json: unknown): IrCodes {
  if (!isObj(json)) fail('$', 'must be an object');
  const source = str(json.source, '$.source');
  if (!isObj(json.devices)) fail('$.devices', 'must be an object');
  const devices: Record<string, IrDevice> = Object.create(null);
  for (const [name, d] of Object.entries(json.devices)) {
    const dp = `$.devices[${JSON.stringify(name)}]`;
    if (name === '__proto__') fail(dp, 'name not allowed');
    if (!isObj(d)) fail(dp, 'must be an object');
    if (d.codeset !== null && typeof d.codeset !== 'string') fail(`${dp}.codeset`, 'must be a string or null');
    if (!isObj(d.commands)) fail(`${dp}.commands`, 'must be an object');
    const commands: Record<string, IrStep[]> = Object.create(null);
    for (const [cmd, steps] of Object.entries(d.commands)) {
      const cp = `${dp}.commands[${JSON.stringify(cmd)}]`;
      if (cmd === '__proto__') fail(cp, 'name not allowed');
      if (!Array.isArray(steps)) fail(cp, 'must be an array');
      commands[cmd] = steps.map((step, i): IrStep => {
        const sp = `${cp}[${i}]`;
        if (!isObj(step)) fail(sp, 'must be an object');
        if ('ir' in step) {
          if (!Array.isArray(step.ir)) fail(`${sp}.ir`, 'must be an array');
          step.ir.forEach((code, j) => {
            const p = irCodeProblem(code);
            if (p) fail(`${sp}.ir[${j}]`, p);
          });
          return { ir: step.ir as IrCode[] };
        }
        if ('waitMs' in step) {
          const w = step.waitMs;
          if (typeof w !== 'number' || !Number.isFinite(w) || w < 0) fail(`${sp}.waitMs`, 'must be a non-negative number');
          return { waitMs: w };
        }
        return fail(sp, 'must have "ir" or "waitMs"');
      });
    }
    devices[name] = {
      room: str(d.room, `${dp}.room`),
      manufacturer: str(d.manufacturer, `${dp}.manufacturer`),
      model: str(d.model, `${dp}.model`),
      type: str(d.type, `${dp}.type`),
      codeset: d.codeset as string | null,
      commands,
    };
  }
  return { source, devices };
}

export async function loadIrCodes(path: string): Promise<IrCodes> {
  let json: unknown;
  try {
    json = JSON.parse(await Bun.file(path).text());
  } catch (e: any) {
    throw new Error(`ir codes: cannot read ${path}: ${e.message}`);
  }
  return parseIrCodes(json);
}

export interface SendResult { ok: boolean; status: number; attempts: number }
export interface RunResult {
  ok: boolean;
  /** Set on failure: the step (index into the list) and, for an ir step, the code index. */
  failed?: { step: number; code?: number; status: number; attempts: number };
}

export interface IrSenderOptions {
  baseUrl: string;
  fetch?: typeof fetch;
  retries?: number;
  retryDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

export class IrSender {
  private readonly baseUrl: string;
  private readonly fetchFn: typeof fetch;
  private readonly retries: number;
  private readonly retryDelayMs: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private tail: Promise<unknown> = Promise.resolve();

  constructor(opts: IrSenderOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, '');
    this.fetchFn = opts.fetch ?? fetch;
    this.retries = opts.retries ?? 4; // backoff 150+300+600+1200 ms
    this.retryDelayMs = opts.retryDelayMs ?? 150;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  /** One job at a time on the chip: jobs run strictly in call order. */
  private enqueue<T>(job: () => Promise<T>): Promise<T> {
    const result = this.tail.then(job, job);
    this.tail = result.catch(() => undefined);
    return result;
  }

  private async post(path: string, body: string): Promise<SendResult> {
    let attempts = 0;
    let status = 0;
    for (;;) {
      attempts++;
      try {
        const res = await this.fetchFn(`${this.baseUrl}${path}`, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body,
          // A chip that accepts the connection but never answers would hold the queue forever.
          signal: AbortSignal.timeout(5000),
        });
        await res.arrayBuffer().catch(() => undefined);
        status = res.status;
        if (status !== 503) return { ok: res.ok, status, attempts };
      } catch {
        status = 0; // network error
      }
      if (attempts > this.retries) return { ok: false, status, attempts };
      // 503 = the chip is still transmitting the previous code (a repeated frame can take ~0.5 s): back off.
      await this.sleep(this.retryDelayMs * 2 ** (attempts - 1));
    }
  }

  async send(code: IrCode): Promise<SendResult> {
    const body = toSendirBody(code); // throws before queueing
    return this.enqueue(() => this.post('/sendir', body));
  }

  stop(): Promise<SendResult> {
    return this.enqueue(() => this.post('/stopir', ''));
  }

  /** Runs the steps in order as one queue job; stops at the first failure. */
  async run(steps: IrStep[]): Promise<RunResult> {
    const bodies = steps.map((s) => ('ir' in s ? s.ir.map(toSendirBody) : null));
    return this.enqueue(async () => {
      for (let i = 0; i < steps.length; i++) {
        const step = steps[i]!;
        if ('waitMs' in step) {
          await this.sleep(step.waitMs);
          continue;
        }
        const list = bodies[i]!;
        for (let j = 0; j < list.length; j++) {
          const r = await this.post('/sendir', list[j]!);
          if (!r.ok) return { ok: false, failed: { step: i, code: j, status: r.status, attempts: r.attempts } };
        }
      }
      return { ok: true };
    });
  }
}

export interface IrDeviceInfo { device: string; room: string; manufacturer: string; model: string; commands: string[] }
export type TriggerResult =
  | { error: 'unknown-device' | 'unknown-command'; device: string; command?: string }
  | ({ error?: undefined; device: string; command: string } & RunResult);

export class IrService {
  constructor(private readonly codes: IrCodes, private readonly sender: IrSender) {}

  list(): IrDeviceInfo[] {
    return Object.entries(this.codes.devices).map(([device, d]) => ({
      device, room: d.room, manufacturer: d.manufacturer, model: d.model, commands: Object.keys(d.commands),
    }));
  }

  async trigger(device: string, command: string): Promise<TriggerResult> {
    const d = Object.hasOwn(this.codes.devices, device) ? this.codes.devices[device] : undefined;
    if (!d) return { error: 'unknown-device', device };
    const steps = Object.hasOwn(d.commands, command) ? d.commands[command] : undefined;
    if (!steps) return { error: 'unknown-command', device, command };
    return { device, command, ...(await this.sender.run(steps)) };
  }
}

/** GET /ir and POST /ir/<device>/<command>. Returns undefined for any other request. */
export function createIrRouter(service: IrService): (req: Request) => Promise<Response | undefined> {
  return async (req) => {
    const { pathname } = new URL(req.url);
    if (pathname === '/ir') {
      if (req.method !== 'GET') return new Response('Method not allowed', { status: 405 });
      return Response.json(service.list());
    }
    if (!pathname.startsWith('/ir/')) return undefined;
    const parts = pathname.slice(4).split('/');
    if (parts.length !== 2 || !parts[0] || !parts[1]) return Response.json({ error: 'expected /ir/<device>/<command>' }, { status: 404 });
    if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
    let device: string, command: string;
    try {
      device = decodeURIComponent(parts[0]);
      command = decodeURIComponent(parts[1]);
    } catch {
      return Response.json({ error: 'bad URL encoding' }, { status: 400 });
    }
    const r = await service.trigger(device, command);
    if (r.error) return Response.json(r, { status: 404 });
    return Response.json(r, { status: r.ok ? 200 : 502 });
  };
}
