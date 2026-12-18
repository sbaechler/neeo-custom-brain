import { afterEach, describe, expect, test } from 'bun:test';
import { IrSender, IrService, createIrRouter, parseIrCodes, toSendirBody, validateIrCode, type IrCode } from './ir.ts';

const code = (over: Partial<IrCode> = {}): IrCode => ({ f: 38000, c: 1, o: 1, s: [10, 20, 30, 40], ...over });
const codes = () => ({
  source: 'synthetic',
  devices: {
    'Test TV': {
      room: 'Lab', manufacturer: 'Acme', model: 'X1', type: 'TV', codeset: null,
      commands: {
        'POWER ON': [{ ir: [code(), code({ s: [1, 2, 3, 4] })] }, { waitMs: 50 }, { ir: [code({ f: 40000 })] }],
        'MUTE': [{ ir: [code()] }],
      },
    },
  },
});

describe('parseIrCodes', () => {
  test('rejects __proto__ as a device or command name', () => {
    expect(() => parseIrCodes(JSON.parse('{"source":"t","devices":{"__proto__":{"room":"r","manufacturer":"m","model":"x","type":"TV","codeset":null,"commands":{}}}}'))).toThrow('__proto__');
    expect(() => parseIrCodes(JSON.parse('{"source":"t","devices":{"D":{"room":"r","manufacturer":"m","model":"x","type":"TV","codeset":null,"commands":{"__proto__":[]}}}}'))).toThrow('__proto__');
  });
  test('accepts a valid file', () => {
    expect(parseIrCodes(codes()).devices['Test TV']!.commands['POWER ON']).toHaveLength(3);
  });
  test('names the bad path', () => {
    const bad = codes() as any;
    bad.devices['Test TV'].commands['POWER ON'][0].ir[1].o = 2;
    expect(() => parseIrCodes(bad)).toThrow(/Test TV.*POWER ON.*\[0\]\.ir\[1\]: o must be a positive odd/);
  });
  test('rejects wrong shapes', () => {
    expect(() => parseIrCodes(null)).toThrow(/\$: must be an object/);
    expect(() => parseIrCodes({ source: 1, devices: {} })).toThrow(/\$\.source/);
    expect(() => parseIrCodes({ source: 's', devices: [] })).toThrow(/\$\.devices/);
    const a = codes() as any; a.devices['Test TV'].room = 5;
    expect(() => parseIrCodes(a)).toThrow(/room: must be a string/);
    const b = codes() as any; b.devices['Test TV'].commands.MUTE = [{ foo: 1 }];
    expect(() => parseIrCodes(b)).toThrow(/MUTE.*\[0\]: must have "ir" or "waitMs"/);
    const c = codes() as any; c.devices['Test TV'].commands.MUTE = [{ waitMs: -1 }];
    expect(() => parseIrCodes(c)).toThrow(/waitMs/);
    const d = codes() as any; delete d.devices['Test TV'].codeset;
    expect(() => parseIrCodes(d)).toThrow(/codeset/);
  });
});

describe('validateIrCode / toSendirBody', () => {
  test('stock rules', () => {
    expect(() => validateIrCode(code())).not.toThrow();
    expect(() => validateIrCode(code({ s: [1, 2, 3] }))).toThrow(/even/);
    expect(() => validateIrCode(code({ s: [] }))).toThrow(/even, non-zero/);
    expect(() => validateIrCode(code({ o: 2 }))).toThrow(/odd/);
    expect(() => validateIrCode(code({ o: 0 }))).toThrow(/odd/);
    expect(() => validateIrCode(code({ o: 5 }))).toThrow(/less than/);
    expect(() => validateIrCode(code({ o: 3 }))).not.toThrow();
    expect(() => validateIrCode(code({ f: 0 }))).toThrow(/f must be > 0/);
    expect(() => validateIrCode(code({ f: 38000.5 }))).toThrow(/integer/);
    expect(() => validateIrCode(code({ s: [1, -2, 3, 4] }))).toThrow(/s\[1\]/);
    expect(() => validateIrCode(code({ s: [1, 2.5, 3, 4] }))).toThrow(/s\[1\]/);
  });
  test('exact body', () => {
    expect(toSendirBody(code({ c: 2, o: 3 }))).toBe('i=0&f=38000&c=2&o=3&s=10.20.30.40');
  });
});

interface Call { path: string; body: string; ct: string | null }
function fakeFetch(statuses: (number | 'net')[], calls: Call[]): typeof fetch {
  let i = 0;
  return (async (url: any, init: any) => {
    calls.push({ path: new URL(String(url)).pathname, body: init.body, ct: new Headers(init.headers).get('content-type') });
    const st = statuses[Math.min(i++, statuses.length - 1)]!;
    if (st === 'net') throw new Error('ECONNRESET');
    return new Response('', { status: st });
  }) as unknown as typeof fetch;
}
const noSleep = async () => {};

describe('IrSender', () => {
  test('retries on 503 then succeeds', async () => {
    const calls: Call[] = [];
    const sleeps: number[] = [];
    const s = new IrSender({ baseUrl: 'http://x:1/', fetch: fakeFetch([503, 503, 200], calls), sleep: async (m) => { sleeps.push(m); } });
    expect(await s.send(code())).toEqual({ ok: true, status: 200, attempts: 3 });
    expect(calls.map((c) => c.path)).toEqual(['/sendir', '/sendir', '/sendir']);
    expect(calls[0]!.ct).toBe('application/x-www-form-urlencoded');
    expect(sleeps).toEqual([150, 300]); // exponential backoff
  });
  test('default: four retries with exponential backoff on 503', async () => {
    const sleeps: number[] = [];
    const s = new IrSender({ baseUrl: 'http://x', fetch: fakeFetch([503], []), sleep: async (m) => { sleeps.push(m); } });
    expect(await s.send(code())).toEqual({ ok: false, status: 503, attempts: 5 });
    expect(sleeps).toEqual([150, 300, 600, 1200]);
  });
  test('retries on network error', async () => {
    const s = new IrSender({ baseUrl: 'http://x', fetch: fakeFetch(['net', 200], []), sleep: noSleep });
    expect(await s.send(code())).toEqual({ ok: true, status: 200, attempts: 2 });
  });
  test('gives up after retries', async () => {
    const calls: Call[] = [];
    const s = new IrSender({ baseUrl: 'http://x', fetch: fakeFetch([503], calls), sleep: noSleep, retries: 1 });
    expect(await s.send(code())).toEqual({ ok: false, status: 503, attempts: 2 });
  });
  test('no retry on 400', async () => {
    const calls: Call[] = [];
    const s = new IrSender({ baseUrl: 'http://x', fetch: fakeFetch([400, 200], calls), sleep: noSleep });
    expect(await s.send(code())).toEqual({ ok: false, status: 400, attempts: 1 });
    expect(calls).toHaveLength(1);
  });
  test('stop posts an empty body to /stopir', async () => {
    const calls: Call[] = [];
    const s = new IrSender({ baseUrl: 'http://x', fetch: fakeFetch([200], calls) });
    await s.stop();
    expect(calls).toEqual([{ path: '/stopir', body: '', ct: 'application/x-www-form-urlencoded' }]);
  });
  test('run keeps order incl. waitMs, and stops at first failure', async () => {
    const events: string[] = [];
    const f = (async (_u: any, init: any) => { events.push(`send ${init.body}`); return new Response('', { status: events.length >= 4 ? 400 : 200 }); }) as unknown as typeof fetch;
    const s = new IrSender({ baseUrl: 'http://x', fetch: f, sleep: async (m) => { events.push(`wait ${m}`); } });
    const r = await s.run([
      { ir: [code(), code({ f: 1 })] }, { waitMs: 50 }, { ir: [code({ f: 2 })] }, { waitMs: 70 }, { ir: [code({ f: 3 })] },
    ]);
    expect(events).toEqual([
      'send i=0&f=38000&c=1&o=1&s=10.20.30.40', 'send i=0&f=1&c=1&o=1&s=10.20.30.40', 'wait 50', 'send i=0&f=2&c=1&o=1&s=10.20.30.40',
    ]);
    expect(r).toEqual({ ok: false, failed: { step: 2, code: 0, status: 400, attempts: 1 } });
  });
  test('invalid code rejects before anything is sent', async () => {
    const calls: Call[] = [];
    const s = new IrSender({ baseUrl: 'http://x', fetch: fakeFetch([200], calls) });
    await expect(s.send(code({ o: 2 }))).rejects.toThrow(/invalid IR code/);
    expect(calls).toHaveLength(0);
  });
  test('concurrent runs never interleave', async () => {
    const events: string[] = [];
    const f = (async (_u: any, init: any) => {
      events.push(`start ${init.body}`);
      await Bun.sleep(5);
      events.push(`end ${init.body}`);
      return new Response('', { status: 200 });
    }) as unknown as typeof fetch;
    const s = new IrSender({ baseUrl: 'http://x', fetch: f, sleep: async () => { await Bun.sleep(1); } });
    const a = [{ ir: [code({ f: 1 }), code({ f: 2 })] }, { waitMs: 1 }, { ir: [code({ f: 3 })] }];
    const b = [{ ir: [code({ f: 4 }), code({ f: 5 })] }];
    await Promise.all([s.run(a), s.run(b), s.send(code({ f: 6 }))]);
    const fs = events.map((e) => e.split(' ')[0] + ':' + /f=(\d+)/.exec(e)![1]);
    expect(fs).toEqual(['start:1', 'end:1', 'start:2', 'end:2', 'start:3', 'end:3', 'start:4', 'end:4', 'start:5', 'end:5', 'start:6', 'end:6']);
  });
});

describe('IrService', () => {
  const mk = (statuses: (number | 'net')[] = [200], calls: Call[] = []) =>
    new IrService(parseIrCodes(codes()), new IrSender({ baseUrl: 'http://x', fetch: fakeFetch(statuses, calls), sleep: noSleep }));
  test('list', () => {
    expect(mk().list()).toEqual([{ device: 'Test TV', room: 'Lab', manufacturer: 'Acme', model: 'X1', commands: ['POWER ON', 'MUTE'] }]);
  });
  test('trigger and typed errors', async () => {
    const calls: Call[] = [];
    const svc = mk([200], calls);
    expect(await svc.trigger('Test TV', 'POWER ON')).toEqual({ device: 'Test TV', command: 'POWER ON', ok: true });
    expect(calls).toHaveLength(3);
    expect(await svc.trigger('Nope', 'MUTE')).toEqual({ error: 'unknown-device', device: 'Nope' });
    expect(await svc.trigger('Test TV', 'toString')).toEqual({ error: 'unknown-command', device: 'Test TV', command: 'toString' });
    expect(await svc.trigger('constructor', 'x')).toMatchObject({ error: 'unknown-device' });
  });
});

describe('HTTP routes', () => {
  const servers: ReturnType<typeof Bun.serve>[] = [];
  afterEach(() => { while (servers.length) servers.pop()!.stop(true); });

  function setup(chipStatus: number) {
    const bodies: string[] = [];
    const chip = Bun.serve({
      hostname: '127.0.0.1', port: 0,
      async fetch(req) { bodies.push(`${new URL(req.url).pathname} ${await req.text()}`); return new Response('', { status: chipStatus }); },
    });
    const svc = new IrService(parseIrCodes(codes()), new IrSender({ baseUrl: `http://127.0.0.1:${chip.port}`, retries: 0 }));
    const router = createIrRouter(svc);
    const app = Bun.serve({
      hostname: '127.0.0.1', port: 0,
      async fetch(req) { return (await router(req)) ?? new Response('other', { status: 418 }); },
    });
    servers.push(chip, app);
    return { base: `http://127.0.0.1:${app.port}`, bodies };
  }

  test('GET /ir', async () => {
    const { base } = setup(200);
    const body = await (await fetch(`${base}/ir`)).json();
    expect(body).toEqual([{ device: 'Test TV', room: 'Lab', manufacturer: 'Acme', model: 'X1', commands: ['POWER ON', 'MUTE'] }]);
  });
  test('POST success with URL-encoded names', async () => {
    const { base, bodies } = setup(200);
    const res = await fetch(`${base}/ir/Test%20TV/MUTE`, { method: 'POST' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ device: 'Test TV', command: 'MUTE', ok: true });
    expect(bodies).toEqual(['/sendir i=0&f=38000&c=1&o=1&s=10.20.30.40']);
  });
  test('404 for unknown device / command', async () => {
    const { base } = setup(200);
    expect((await fetch(`${base}/ir/Nope/MUTE`, { method: 'POST' })).status).toBe(404);
    expect((await fetch(`${base}/ir/Test%20TV/NOPE`, { method: 'POST' })).status).toBe(404);
    expect((await fetch(`${base}/ir/Test%20TV`, { method: 'POST' })).status).toBe(404);
  });
  test('502 when the chip fails', async () => {
    const { base } = setup(400);
    const res = await fetch(`${base}/ir/Test%20TV/MUTE`, { method: 'POST' });
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ ok: false, failed: { step: 0, code: 0, status: 400 } });
  });
  test('other paths fall through, wrong method is 405', async () => {
    const { base } = setup(200);
    expect((await fetch(`${base}/other`)).status).toBe(418);
    expect((await fetch(`${base}/ir/Test%20TV/MUTE`)).status).toBe(405);
  });
});
