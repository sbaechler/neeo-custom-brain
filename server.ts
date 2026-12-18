import Bonjour from 'bonjour-service';
import { serve } from 'bun';
import { join } from 'path';
import fs from 'fs';
import { RelayLink, upstreamHandler } from './src/coap-bridge.ts';
import { CoapServer } from './src/coap-server.ts';
import { ShortUrlTable, createCoapHandler } from './src/coap-handlers.ts';
import { loadZeroconfConfig, withZeroconf } from './src/zeroconf.ts';
import { UnknownPathLog, createBrainRouter, patchCapturedGuiXml, patchGuidataXml } from './src/brain-http.ts';
import { startUdpCommandServer, type CommandHook } from './src/commands.ts';
import { createIrCommandHook } from './src/ir-actions.ts';
import { IrSender, IrService, createIrRouter, loadIrCodes } from './src/ir.ts';
import { buildGuiDataXml, buildGuiXml, defaultGuiConfig, loadGuiConfig, resolveTr2Version, assertNotMixed, usedActionIds, type GuiConfig } from './src/gui.ts';

console.log("Starting NEEO Brain Emulator...");

// NEEO_UPSTREAM  base URL of a stock Brain, e.g. http://<ip>:3000. Unset (default):
// no proxy, unknown paths get 404 and are logged once per path. Set: every path this server
// does not answer itself is proxied there (and logged to proxy_logs/).
const UPSTREAM = process.env.NEEO_UPSTREAM ? process.env.NEEO_UPSTREAM.replace(/\/+$/, '') : undefined;
if (UPSTREAM) new URL(UPSTREAM); // fail early on a malformed value
const LOG_DIR = join(process.cwd(), 'proxy_logs');
console.log(UPSTREAM ? `[proxy] unknown paths go to ${UPSTREAM}` : '[proxy] disabled (NEEO_UPSTREAM unset): unknown paths get 404');

if (UPSTREAM) {
  // Clear logs on restart
  if (fs.existsSync(LOG_DIR)) {
    fs.rmSync(LOG_DIR, { recursive: true, force: true });
  }
  fs.mkdirSync(LOG_DIR, { recursive: true });
}

// 1. mDNS Broadcast
// NEEO_MDNS=0 skips the zeroconf announcement (used by the CoAP bridge spike,
// where nothing on the LAN should discover this server as a Brain).
const mdnsEnabled = process.env.NEEO_MDNS !== '0';
const bonjour = new Bonjour();
const today = new Date();
const updDate = `${today.getFullYear()}-${today.getMonth() + 1}-${today.getDate()}`;
const brainId = "NEEO-f0174939";

function getLocalIp() {
  const os = require('os');
  const interfaces = os.networkInterfaces();
  for (const name of Object.keys(interfaces)) {
    for (const iface of interfaces[name]) {
      if ('IPv4' !== iface.family || iface.internal !== false) continue;
      return iface.address;
    }
  }
  return '192.168.1.1';
}

const localIp = getLocalIp();
if (mdnsEnabled) bonjour.publish({ 
  name: 'NEEO Wohnzimmer', 
  type: 'neeo', 
  port: 3000, 
  probe: false,
  txt: {
    upd: updDate,
    rel: "0.53.9-20180424-02ae61b-0810-163048",
    reg: "EU",
    hon: brainId
  }
});
console.log(mdnsEnabled ? '[mDNS] _neeo._tcp published on port 3000' : '[mDNS] disabled (NEEO_MDNS=0)');

// CoAP bridge (spike): the Brain's relay tunnels the remote's CoAP traffic
// (UDP6 3901) to this server over IPv4 UDP. Enabled with COAP_RELAY_HOST.
// NEEO_ZEROCONF  JSON file {ssid, password, brainIpv4, region?}: answer the remote's
// pairing request (zero_conf_xml) here instead of the stock Brain. Keep the file out of git.
const zeroconf = process.env.NEEO_ZEROCONF ? loadZeroconfConfig(process.env.NEEO_ZEROCONF) : undefined;
if (zeroconf) console.log(`[CoAP] zero_conf_xml served locally (brain ${zeroconf.brainIpv4})`);

// Short-URL table shared by CoAP, HTTP /shorturl/<id> and UDP :3201 (COAP_SHORTURLS, JSON file).
const shortUrls = process.env.COAP_SHORTURLS
  ? ShortUrlTable.fromJSON(await Bun.file(process.env.COAP_SHORTURLS).text())
  : new ShortUrlTable();

// Generated gui_xml / guidata_xml (opt-in, src/gui.ts; docs/GUI_XML.md "Generated gui_xml").
//   NEEO_GUI_CONFIG=<json>  our own screens;  NEEO_GUI=generated  the placeholder Home Assistant screen.
// A captured file (NEEO_GUI_XML / NEEO_GUIDATA_XML) still wins per document; the generated
// documents win over NEEO_UPSTREAM. The config's short-url ids are added to the table above
// (COAP_SHORTURLS entries with the same id win).
let guiConfig: GuiConfig | undefined;
if (process.env.NEEO_GUI_CONFIG || process.env.NEEO_GUI === 'generated') {
  guiConfig = process.env.NEEO_GUI_CONFIG ? loadGuiConfig(process.env.NEEO_GUI_CONFIG) : defaultGuiConfig();
  guiConfig.neeolink ??= !!(process.env.COAP_LISTEN_ADDR || process.env.COAP_RELAY_HOST);
  // Never guessed: config value or <v> of NEEO_TR2_DIR/neeo.xml, else this throws and the server does not start.
  guiConfig.tr2version = resolveTr2Version(guiConfig, process.env.NEEO_TR2_DIR);
  assertNotMixed(process.env.NEEO_GUI_XML, process.env.NEEO_GUIDATA_XML);
  for (const [id, target] of Object.entries(guiConfig.actions)) if (!shortUrls.get(id)) shortUrls.set(id, target);
  buildGuiXml(guiConfig); // fail at startup, not on the remote's first request
  console.log(`[gui] generated gui_xml/guidata_xml from ${process.env.NEEO_GUI_CONFIG ?? 'the placeholder config'} (${guiConfig.screens.length} screens, ${usedActionIds(guiConfig).length} actions, neeolink=${guiConfig.neeolink}, tr2version=${guiConfig.tr2version})`);
}

// NEEOlink command hook. Set by the IR block below when IR is enabled (`ir/<device>/<command>` targets).
// TODO(HA): forward the other targets to Home Assistant; until then they fall through (forwarded over HTTP / dropped).
let commandHook: CommandHook | undefined;

// IR sending through the radio chip's REST API. Needs both:
//   NEEO_IR_CODES  JSON file of IR codes (generated locally from your own stock project backup, never committed)
//   NEEO_JN_URL    base URL of the chip's REST API, e.g. http://[<ipv6>]:8080
// Routes: GET /ir, POST /ir/<device>/<command> (docs: README "IR sending").
let irRouter: ReturnType<typeof createIrRouter> | undefined;
if (process.env.NEEO_IR_CODES && process.env.NEEO_JN_URL) {
  new URL(process.env.NEEO_JN_URL); // fail early on a malformed value
  const irCodes = await loadIrCodes(process.env.NEEO_IR_CODES);
  const irService = new IrService(irCodes, new IrSender({ baseUrl: process.env.NEEO_JN_URL }));
  irRouter = createIrRouter(irService);
  commandHook = createIrCommandHook(irService, (l) => console.log(l), { sequences: guiConfig?.sequences });
  console.log(`[ir] enabled: ${Object.keys(irCodes.devices).length} devices from ${process.env.NEEO_IR_CODES}, chip at ${process.env.NEEO_JN_URL}`);
} else {
  console.log('[ir] disabled (set NEEO_IR_CODES and NEEO_JN_URL)');
  if (guiConfig?.sequences && Object.keys(guiConfig.sequences).length) {
    console.warn(`[ir] WARNING: the GUI config defines ${Object.keys(guiConfig.sequences).length} sequence(s) but IR is disabled; seq/ actions will do nothing`);
  }
}

let coap: RelayLink | undefined;
if (process.env.COAP_RELAY_HOST) {
  coap = new RelayLink({
    listenPort: Number(process.env.COAP_LISTEN_PORT || 3902),
    relayHost: process.env.COAP_RELAY_HOST,
    relayPort: Number(process.env.COAP_RELAY_PORT || 3904),
    handler: zeroconf
      ? withZeroconf(upstreamHandler(UPSTREAM, (l) => console.log(l)), zeroconf, (l) => console.log(l))
      : upstreamHandler(UPSTREAM, (l) => console.log(l)),
  });
  await coap.start();
}

// CoAP :3901 server (final design): listens directly on UDP6; the Brain DNATs
// [prefix::1]:3901 here over WireGuard without SNAT. COAP_LISTEN_ADDR enables it
// (bind the HA host's WireGuard address, or "::"). COAP_LISTEN_PORT defaults to 3901.
//   COAP_HTTP_HOST   HTTP base URL requests are forwarded to (default http://127.0.0.1:3000)
//   COAP_SHORTURLS   path to a JSON file {"<short url>": "<long url path>"}
//   NEEO_AIRKEY      hex airkey for /projects/checkAirkey (unset = always OK)
let coapDirect: CoapServer | undefined;
if (process.env.COAP_LISTEN_ADDR) {
  coapDirect = new CoapServer({
    hostname: process.env.COAP_LISTEN_ADDR,
    port: Number(process.env.COAP_LISTEN_PORT || 3901),
    log: (l) => console.log(l),
    handler: ((h) => (zeroconf ? withZeroconf(h, zeroconf, (l) => console.log(l)) : h))(
      createCoapHandler({
        shortUrls,
        hosts: { '*': process.env.COAP_HTTP_HOST || 'http://127.0.0.1:3000' },
        log: (l) => console.log(l),
        onCommand: commandHook,
      }),
    ),
  });
  await coapDirect.start();
}

// Connected clients
const frontendClients = new Set<any>();

const CORS_HEADERS = {
  'Access-Control-Allow-Methods': 'POST, GET, PUT, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type,Accept,X-Requested-With,Origin,X-NEEO-Secure',
  'Access-Control-Allow-Credentials': 'true'
};

function withCors(headers: Record<string, string> = {}) {
  return { ...CORS_HEADERS, ...headers };
}

const unknownPaths = new UnknownPathLog((l) => console.log(l));
const brainRouter = createBrainRouter({
  hasUpstream: !!UPSTREAM,
  airkey: process.env.NEEO_AIRKEY,
  airkeyLocal: !!coapDirect || process.env.NEEO_AIRKEY !== undefined,
  // gui_xml / guidata_xml / firmware captured from the user's own Brain (see README)
  guiXmlFile: process.env.NEEO_GUI_XML,
  guidataXmlFile: process.env.NEEO_GUIDATA_XML,
  tr2Dir: process.env.NEEO_TR2_DIR,
  generated: guiConfig && {
    guiXml: () => buildGuiXml(guiConfig!),
    // brainHostname = the same brainId constant as the mDNS `hon` TXT record and the stock-file patching
    guidataXml: () => buildGuiDataXml(guiConfig!, { brainHostname: brainId }),
  },
  brainId,
  localIp,
  shortUrls,
  onCommand: commandHook,
  log: (l) => console.log(l),
});

// UDP :3201, the remote's fire-and-forget command path over Wi-Fi (NEEO_UDP=0 disables,
// NEEO_UDP_PORT overrides the port).
if (process.env.NEEO_UDP !== '0') {
  try {
    await startUdpCommandServer(
      { shortUrls, onCommand: commandHook, log: (l) => console.log(l) },
      { hostname: process.env.NEEO_UDP_HOST, port: Number(process.env.NEEO_UDP_PORT || 3201) },
    );
  } catch (e: any) {
    console.error(`[udp] cannot bind command socket: ${e.message}`);
  }
}

let requestCounter = 0;

// 2. Port 3000: Brain API & Remote WebSocket
serve({
  port: 3000, 
  probe: false,
  async fetch(req, server) {
    const url = new URL(req.url);
    const reqId = (++requestCounter).toString().padStart(4, '0');
    const safePath = url.pathname.replace(/[^a-zA-Z0-9_-]/g, '_');
    
    // Debug endpoints for the CoAP bridge (direct server or relay spike).
    if (coapDirect && url.pathname === '/debug/wake') {
      const remote = url.searchParams.get('remote') || coapDirect.registry.latest()?.addr;
      if (!remote) return Response.json({ error: 'no remote known yet: pass ?remote=' }, { status: 400 });
      try {
        return Response.json(await coapDirect.pushUpdate(remote, url.searchParams.get('xml') || '<updateGui/>'));
      } catch (e: any) {
        return Response.json({ error: e.message }, { status: 400 });
      }
    }
    if (coapDirect && url.pathname === '/debug/coap') {
      return Response.json({ remotes: coapDirect.registry.list(), lines: coapDirect.lines });
    }
    if (url.pathname === '/debug/wake') {
      if (!coap) return Response.json({ error: 'CoAP bridge disabled (set COAP_RELAY_HOST)' }, { status: 503 });
      const remote = url.searchParams.get('remote') || coap.lastRemote || process.env.REMOTE_IPV6;
      if (!remote) return Response.json({ error: 'no remote address: pass ?remote= or set REMOTE_IPV6' }, { status: 400 });
      try {
        return Response.json({ remote, ...coap.push(remote, url.searchParams.get('xml') || '<updateGui/>') });
      } catch (e: any) {
        return Response.json({ error: e.message }, { status: 400 });
      }
    }
    if (url.pathname === '/debug/coap') {
      if (!coap) return Response.json({ error: 'CoAP bridge disabled' }, { status: 503 });
      if (url.searchParams.has('ping')) {
        try { return Response.json({ relay: await coap.ping() }); }
        catch (e: any) { return Response.json({ error: e.message }, { status: 504 }); }
      }
      return Response.json({ lastRemote: coap.lastRemote, lines: coap.lines });
    }

    console.log(`[Remote -> API:3000] [Req ${reqId}] ${req.method} ${url.pathname}`);
    
    // Check if the remote is trying to open a WebSocket
    if (req.headers.get("upgrade")?.toLowerCase() === "websocket") {
      if (server.upgrade(req, { data: { source: 'remote' } })) return;
    }
    
    if (req.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: withCors() });
    }

    if (irRouter) {
      const ir = await irRouter(req);
      if (ir) {
        for (const [k, v] of Object.entries(CORS_HEADERS)) ir.headers.set(k, v);
        return ir;
      }
    }

    // Requests this server answers itself (checkAirkey, gui_xml files, shorturl, firmware, logs)
    const sock = server.requestIP(req);
    const local = await brainRouter(req, sock ? { address: sock.address, port: sock.port } : undefined);
    if (local) return local;

    if (!UPSTREAM) {
      unknownPaths.note(req.method, url.pathname);
      return new Response('Not found', { status: 404, headers: withCors() });
    }

    // Proxy request to the stock Brain (NEEO_UPSTREAM)
    const upstreamUrl = new URL(UPSTREAM);
    const targetUrl = `${UPSTREAM}${url.pathname}${url.search}`;
    const proxyHeaders = new Headers(req.headers);
    // Don't forward host header so we don't confuse the real brain
    proxyHeaders.set('host', upstreamUrl.host);
    proxyHeaders.delete('accept-encoding');

    let reqBody = null;
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      reqBody = await req.arrayBuffer();
    }

    // Log Request
    const reqLog = {
      method: req.method,
      url: url.href,
      targetUrl,
      headers: Object.fromEntries(req.headers.entries()),
      body: reqBody ? new TextDecoder().decode(reqBody).substring(0, 1000) : null
    };
    fs.writeFileSync(join(LOG_DIR, `${reqId}_req_${req.method}${safePath}.json`), JSON.stringify(reqLog, null, 2));

    let upstreamResponse;
    try {
      upstreamResponse = await fetch(targetUrl, {
        method: req.method,
        headers: proxyHeaders,
        body: reqBody
      });
    } catch (e: any) {
      console.error(`[Req ${reqId}] Upstream Error: ${e.message}`);
      return new Response(`Upstream Error: ${e.message}`, { status: 502 });
    }

    let resBodyBuffer = await upstreamResponse.arrayBuffer();
    const resHeaders = new Headers(upstreamResponse.headers);

    // If it's gui_xml or guidata_xml, we need to intercept and patch the IPs
    if (url.pathname === '/projects/home/tr2/gui_xml') {
      let text = new TextDecoder().decode(resBodyBuffer);
      text = patchCapturedGuiXml(text, { requestHost: req.headers.get('host'), localIp, brainId });

      const acceptsGzip = req.headers.get('accept-encoding')?.includes('gzip');
      if (acceptsGzip) {
        resBodyBuffer = Bun.gzipSync(text);
        resHeaders.set('content-encoding', 'gzip');
      } else {
        resBodyBuffer = new TextEncoder().encode(text).buffer;
        resHeaders.delete('content-encoding');
      }
      resHeaders.set('content-length', resBodyBuffer.byteLength.toString());
    } 
    else if (url.pathname === '/projects/home/tr2/guidata_xml') {
      let text = new TextDecoder().decode(resBodyBuffer);
      text = patchGuidataXml(text, brainId);

      const acceptsGzip = req.headers.get('accept-encoding')?.includes('gzip');
      if (acceptsGzip) {
        resBodyBuffer = Bun.gzipSync(text);
        resHeaders.set('content-encoding', 'gzip');
      } else {
        resBodyBuffer = new TextEncoder().encode(text).buffer;
        resHeaders.delete('content-encoding');
      }
      resHeaders.set('content-length', resBodyBuffer.byteLength.toString());
    }
    // Also patch systeminfo IP
    else if (url.pathname === '/systeminfo' || url.pathname === '/v1/systeminfo') {
      let text = new TextDecoder().decode(resBodyBuffer);
      try {
        const payload = JSON.parse(text);
        payload.ip = localIp;
        payload.lanip = localIp;
        payload.wlanip = localIp;
        text = JSON.stringify(payload);
        resBodyBuffer = new TextEncoder().encode(text).buffer;
        resHeaders.set('content-length', resBodyBuffer.byteLength.toString());
      } catch (e) {
        console.error("Could not patch systeminfo JSON", e);
      }
    }

    // Ensure CORS
    for (const [k, v] of Object.entries(CORS_HEADERS)) {
      resHeaders.set(k, v);
    }

    // Log Response
    let loggedResBody = "Binary or Large Data";
    if (resBodyBuffer.byteLength < 50000) {
      const ct = resHeaders.get('content-type') || '';
      if (ct.includes('json') || ct.includes('xml') || ct.includes('text')) {
        loggedResBody = new TextDecoder().decode(resBodyBuffer).substring(0, 5000); // partial log
      }
    }

    const resLog = {
      status: upstreamResponse.status,
      headers: Object.fromEntries(resHeaders.entries()),
      bodyPreview: loggedResBody
    };
    fs.writeFileSync(join(LOG_DIR, `${reqId}_res_${upstreamResponse.status}${safePath}.json`), JSON.stringify(resLog, null, 2));

    return new Response(resBodyBuffer, {
      status: upstreamResponse.status,
      headers: resHeaders
    });
  },
  websocket: {
    message(ws, message) {
      console.log(`[Remote WS] button event: ${message}`);
      for (const client of frontendClients) {
        client.send(message);
      }
    },
    open(ws) {
      console.log('[Remote WS] NEEO remote connected');
    },
    close(ws) {
      console.log('[Remote WS] NEEO remote disconnected');
    }
  }
});

// 3. Port 3200: EUI Server & Frontend WebSocket
serve({
  port: 3200,
  async fetch(req, server) {
    const url = new URL(req.url);
    if (url.pathname === '/ws') {
      if (server.upgrade(req, { data: { source: 'frontend' } })) return;
      return new Response("Upgrade failed", { status: 400 });
    }
    
    let path = url.pathname;
    if (path === '/' || path === '/eui' || path === '/eui/') {
      path = '/index.html';
    } else if (path.startsWith('/eui/')) {
      path = path.substring(4);
    }
    
    let filePath = join(process.cwd(), 'frontend', 'dist', path);
    let file = Bun.file(filePath);
    
    if (await file.exists()) {
      return new Response(file);
    }
    
    if (!path.includes('.')) {
      filePath = join(process.cwd(), 'frontend', 'dist', 'index.html');
      file = Bun.file(filePath);
      if (await file.exists()) return new Response(file);
    }
    
    return new Response(`File not found: ${path}`, { status: 404 });
  },
  websocket: {
    message(ws, message) {
      // Incoming from Svelte App
    },
    open(ws) {
      console.log('[Frontend WS] Svelte App connected to Brain WS');
      frontendClients.add(ws);
    },
    close(ws) {
      console.log('[Frontend WS] Svelte App disconnected');
      frontendClients.delete(ws);
    }
  }
});

console.log(`Brain API Simulator listening on http://${localIp}:3000`);
console.log(`EUI Web Interface listening on http://${localIp}:3200/eui/`);
process.on('SIGINT', () => {
  console.log("\nShutting down... Unpublishing mDNS.");
  bonjour.unpublishAll(() => {
    bonjour.destroy();
    console.log("mDNS unpublished. Goodbye!");
    process.exit(0);
  });
});
