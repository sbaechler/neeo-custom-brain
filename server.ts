import Bonjour from 'bonjour-service';
import { serve } from 'bun';
import { join } from 'path';
import fs from 'fs';
import { RelayLink, upstreamHandler } from './src/coap-bridge.ts';
import { CoapServer } from './src/coap-server.ts';
import { ShortUrlTable, createCoapHandler } from './src/coap-handlers.ts';
import { airkeyResponse } from './src/airkey.ts';
import { loadZeroconfConfig, withZeroconf } from './src/zeroconf.ts';

console.log("Starting NEEO Brain Emulator...");

const REAL_BRAIN_IP = "192.168.178.61";
const LOG_DIR = join(process.cwd(), 'proxy_logs');

// Clear logs on restart
if (fs.existsSync(LOG_DIR)) {
  fs.rmSync(LOG_DIR, { recursive: true, force: true });
}
fs.mkdirSync(LOG_DIR, { recursive: true });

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

let coap: RelayLink | undefined;
if (process.env.COAP_RELAY_HOST) {
  coap = new RelayLink({
    listenPort: Number(process.env.COAP_LISTEN_PORT || 3902),
    relayHost: process.env.COAP_RELAY_HOST,
    relayPort: Number(process.env.COAP_RELAY_PORT || 3904),
    handler: zeroconf
      ? withZeroconf(upstreamHandler(`http://${REAL_BRAIN_IP}:3000`, (l) => console.log(l)), zeroconf, (l) => console.log(l))
      : upstreamHandler(`http://${REAL_BRAIN_IP}:3000`, (l) => console.log(l)),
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
  const shortUrls = process.env.COAP_SHORTURLS
    ? ShortUrlTable.fromJSON(await Bun.file(process.env.COAP_SHORTURLS).text())
    : new ShortUrlTable();
  coapDirect = new CoapServer({
    hostname: process.env.COAP_LISTEN_ADDR,
    port: Number(process.env.COAP_LISTEN_PORT || 3901),
    log: (l) => console.log(l),
    handler: ((h) => (zeroconf ? withZeroconf(h, zeroconf, (l) => console.log(l)) : h))(
      createCoapHandler({
        shortUrls,
        hosts: { '*': process.env.COAP_HTTP_HOST || 'http://127.0.0.1:3000' },
        log: (l) => console.log(l),
        // TODO(HA): onCommand forwards NEEOlink commands to Home Assistant instead of HTTP.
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

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function patchCapturedGuiXml(xml: string, requestHost: string | null) {
  const host = requestHost || `${brainId}.local:3000`;
  const baseUrl = `http://${host}`;

  return xml
    .replace(/192\.168\.178\.61/g, localIp)
    .replace(/192\.168\.1\.177:3000/g, host)
    .replace(/v1&#x2F;imagecache&#x2F;getresized&#x2F;100&#x2F;80&#x2F;http%3A%2F%2F(?:\d{1,3}\.){3}\d{1,3}%3A3000%2Fv1%2Fimagecache%2Fdefault%2Ffavorite%2F/g, `v1&#x2F;imagecache&#x2F;getresized&#x2F;100&#x2F;80&#x2F;${encodeURIComponent(`${baseUrl}/v1/imagecache/default/favorite/`)}`)
    .replace(new RegExp(escapeRegExp(`http://${brainId}.local:3000`), 'g'), baseUrl);
}

function patchGuidataXml(xml: string) {
  return xml
    .replace(/brainHostname="[^"]+"/g, `brainHostname="${brainId.toLowerCase()}"`)
    .replace(/projectId="[^"]+"/g, 'projectId="1774591238783"');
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
    
    // The remote's "is this my Brain?" check over Wi-Fi (docs/HARDWARE.md 3.2).
    if (url.pathname === '/projects/checkAirkey' && (coapDirect || process.env.NEEO_AIRKEY !== undefined)) {
      return airkeyResponse(url, process.env.NEEO_AIRKEY);
    }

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

    // Proxy request to real brain
    const targetUrl = `http://${REAL_BRAIN_IP}:3000${url.pathname}${url.search}`;
    const proxyHeaders = new Headers(req.headers);
    // Don't forward host header so we don't confuse the real brain
    proxyHeaders.set('host', `${REAL_BRAIN_IP}:3000`);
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
      text = patchCapturedGuiXml(text, req.headers.get('host'));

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
      text = patchGuidataXml(text);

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
