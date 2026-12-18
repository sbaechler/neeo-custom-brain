# NEEO Custom Brain Emulator

This project replaces the original "Brain" of the NEEO remote control with a lightweight service.
The service runs on **Bun**, broadcasts the necessary mDNS signal (`_neeo._tcp`), handles the remote's requests, and serves a Svelte frontend (SPA) that is loaded directly onto the remote control.

## How it works (v1)
- **Port 3000**: Simulates the Brain's REST API for the handshake (`/v1/systeminfo`) and intercepts hardware buttons via WebSocket.
- **Port 3200**: Serves the Svelte frontend (SPA) at the path `/eui/`, which is accessed by the remote control.
- The frontend (the UI on the remote) establishes a WebSocket connection to `Port 3200 /ws` and displays a list of every hardware button pressed on the remote.

## Accessing the Original Brain's Admin Interface
If you need to access the configuration or system menu of an original NEEO Brain (e.g., to configure Wi-Fi directly), you can reach its web-based Admin Interface via:
`http://<brainIP>:3200/iui/index.html`

## Usage (Development)

1. **Build the frontend:**
   ```bash
   cd frontend
   bun install
   bun run build
   ```

2. **Start the backend/emulator:**
   ```bash
   # In the root directory
   bun install
   bun run server.ts
   ```

3. **Restart the remote control:**
   Turn the remote control off and on again (or disconnect the old Brain from power). The remote control should now discover this new Brain via mDNS and connect to it.

## Running without a stock Brain

The Brain now runs our own image, so this server answers everything the remote asks itself (`docs/HARDWARE.md` 3.7 lists the requests and what is still missing). Unknown HTTP paths get 404 and are logged once per path. To keep the old behaviour (proxy every path this server does not answer to a stock Brain, log it to `proxy_logs/`), set `NEEO_UPSTREAM`.

| Variable | Meaning |
|---|---|
| `NEEO_UPSTREAM` | `http://<ip>:3000` of a stock Brain. Unset (default) = no proxy. |
| `NEEO_GUI_XML`, `NEEO_GUIDATA_XML` | Files with `gui_xml` / `guidata_xml`, captured once from the stock Brain (`curl -o gui.xml 'http://<brain>:3000/projects/home/tr2/gui_xml'`). Addresses in them are rewritten to this server. Without them the paths are 404. |
| `NEEO_GUI_CONFIG` | JSON file (`GuiConfig`, `src/gui.ts`) to generate `gui_xml` and `guidata_xml` from, so no stock Brain is needed. Its short-URL ids are added to the short-URL table. See `docs/GUI_XML.md` "Generated gui_xml". |
| `NEEO_GUI=generated` | Same with the built-in placeholder "Home Assistant" screen (buttons only log). `NEEO_GUI_CONFIG` wins if both are set. |
| `NEEO_TR2_DIR` | Copy of the stock Brain's `/opt/tr2` (`neeo.xml` and the three `.bin` images) for `/tr2firmware/neeo.xml` and `/<sha1>/…`. Do not commit it. |
| `COAP_SHORTURLS` | JSON `{"<short id>": "<long url>"}`, used by CoAP, `GET /shorturl/<id>` and UDP. Optional: unknown ids are passed to the command hook unexpanded. |
| `NEEO_UDP` / `NEEO_UDP_PORT` / `NEEO_UDP_HOST` | UDP command socket (default `0.0.0.0:3201`; `NEEO_UDP=0` turns it off). Every datagram is logged (source, length, text, hex). Nothing is ever sent back. |
| `NEEO_AIRKEY` | Hex airkey for `checkAirkey`. Unset = always `OK`. |

Who answers `gui_xml` / `guidata_xml`, per document, first match wins: (1) the captured file (`NEEO_GUI_XML` / `NEEO_GUIDATA_XML`, if set and present); (2) the generator (`NEEO_GUI_CONFIG` / `NEEO_GUI=generated`); (3) the stock Brain when `NEEO_UPSTREAM` is set (patched as before); (4) 404, logged once. Setting only one of the two captured files while the generator is on is a startup error (the `projectId` would differ and the remote would keep reloading). The generator also needs the firmware version: `tr2version` in the config or `NEEO_TR2_DIR/neeo.xml`; without either the server does not start.

Commands (`/shorturl/<id>` and UDP) are logged and handed to the `onCommand` hook in `server.ts`. That hook is still empty, so nothing is executed until the Home Assistant forwarding is written.

```bash
NEEO_GUI_XML=./gui.xml NEEO_GUIDATA_XML=./guidata.xml NEEO_ZEROCONF=./zeroconf.json \
  COAP_LISTEN_ADDR=:: bun server.ts
```

## IR sending

The radio chip (JN5168) has a REST API that sends IR. With both variables set, this server exposes it:

| Variable | Meaning |
|---|---|
| `NEEO_IR_CODES` | Path to the IR code JSON file (below). |
| `NEEO_JN_URL` | Base URL of the chip's REST API, e.g. `http://[<ipv6>]:8080`. |

If either is unset, the feature is off and the startup log says so (`[ir] disabled`).

The code file is generated locally from your own stock project backup. It holds your real codes: keep it out of git (`data/` is gitignored) and never commit it. Shape:

```json
{ "source": "...", "devices": { "<device>": { "room": "", "manufacturer": "", "model": "", "type": "", "codeset": null,
  "commands": { "<COMMAND NAME>": [ { "ir": [ { "f": 38000, "c": 1, "o": 1, "s": [10, 20, 30, 40] } ] }, { "waitMs": 100 } ] } } } }
```

Each `ir` code needs an even number of values, a positive odd offset `o` below the value count, and `f > 0` (the stock rules); the file is validated at startup and a bad entry stops the server with its path. A `waitMs` step pauses before the next step.

* `GET /ir` lists `[{device, room, manufacturer, model, commands}]`.
* `POST /ir/<device>/<command>` (URL-encoded, e.g. `/ir/AV%20Receiver/VOLUME%20UP`) sends the command: 200 with `{ok: true}`, 404 for an unknown device or command, 502 with `failed: {step, code, status, attempts}` when the chip refuses. The chip's 503 (busy, still transmitting the previous code) and network errors are retried up to four times with backoff (150, 300, 600, 1200 ms); 4xx are not. All sends go through one queue, so commands never interleave.

Code: `src/ir.ts`, tests `src/ir.test.ts`.

### Binding remote keys and buttons to IR

With IR enabled, a generated GUI config (`NEEO_GUI_CONFIG`) can send IR directly. An action target of the form `ir/<device>/<command>` (URL-encoded segments, same names as `GET /ir`) is sent through the radio chip when the remote triggers it, over CoAP, `GET /shorturl/<id>` and UDP 3201 alike. Other targets are not affected.

```json
{
  "screens": [
    { "id": "home", "title": "Home",
      "elements": [ { "type": "button", "text": "Louder", "onClick": "denon-vol-up" } ] }
  ],
  "keys": {
    "VOLUP":   { "onPress": "denon-vol-up" },
    "VOLDOWN": { "onPress": "denon-vol-down" },
    "MUTE":    { "onPress": "denon-mute" }
  },
  "actions": {
    "denon-vol-up":   "ir/AV%20Receiver/VOLUME%20UP",
    "denon-vol-down": "ir/AV%20Receiver/VOLUME%20DOWN",
    "denon-mute":     "ir/AV%20Receiver/MUTE%20TOGGLE"
  }
}
```

An unknown device or command (or a malformed target) is logged and answered with CoAP 4.04 (HTTP 404). When the remote asks for an answer (`?a`, and always on `/shorturl`), the reply waits for the chip: 2.04 (HTTP 200, empty body) on success, 5.02 (HTTP 502) when the chip refuses. Without `?a` (UDP) the command is sent in the background and the outcome only appears in the log (`ir    "<device>" "<command>" ok|fail`). Code: `src/ir-actions.ts`, tests `src/ir-actions.test.ts`.

#### Sequences

A top-level `sequences` object chains several steps behind one action. An action target `seq/<name>` runs the sequence `<name>`:

```json
{
  "actions": { "watch-tv": "seq/watch-tv" },
  "sequences": {
    "watch-tv": [
      "ir/TV/POWER%20ON",
      "wait/5000",
      "ir/AV%20Receiver/INPUT%20TV%20AUDIO"
    ]
  }
}
```

* A step is `ir/<device>/<command>` (same format as an action target) or `wait/<ms>` (integer 1..30000). A sequence has 1..32 steps; names match `^[A-Za-z0-9_-]{1,40}$`. A sequence referenced by an action but not defined is a config error, as is a malformed step. Device and command names are only checked when sent (unknown ones are logged).
* Steps run strictly in order through the same send queue as single IR sends. A failing or unknown IR step is logged and the sequence continues with the next step, so one bad step does not leave the room half switched.
* One run per sequence at a time: a trigger while it is running is logged as `seq   "<name>" dropped (running)` and answered 2.04. An unknown `seq/<name>` target is answered 4.04.
* Without `?a` the sequence starts in the background and 2.04 is answered at once. With `?a` (and on `/shorturl`) the reply waits for the whole sequence: 2.04 if every IR step succeeded, otherwise 5.02.
* Log: `seq   "<name>" start`, one `ir    ...` line per IR step, `seq   "<name>" done ok|fail (<n> failed)`.
* If the config has sequences but IR is disabled, the server logs a warning at startup and `seq/` actions fall through like any other non-IR target.

Code: `src/sequences.ts` (parsing), `src/ir-actions.ts`, `src/gui.ts` (validation).

## Connecting the Remote to the Custom Server

Since the NEEO Remote relies on a proprietary 6LoWPAN connection to discover the Brain's IP address (rather than just using mDNS), the easiest way to connect it to your custom emulator is by using an undocumented endpoint on the **Original NEEO Brain**.

If your original NEEO Brain is still active on the local network, you can instruct it to redirect the Remote to your custom server.

1. **Use the Undocumented Endpoint on the Original Brain:**
   Open a terminal and send a request to your *original* Brain, telling it to report the *custom server's IP* to the Remote:
   ```bash
   curl http://<ORIGINAL-BRAIN-IP>:3000/projects/home/tr2/overrideBrainHost/<CUSTOM-SERVER-IP>
   ```
   *Example: `curl http://192.168.178.61:3000/projects/home/tr2/overrideBrainHost/192.168.178.250`*

   If successful, the Brain will respond with the Easter Egg: `WITH_GREAT_POWER_COMES_GREAT_RESPONSIBILITY`

2. **Reconnect the Remote:**
   Leave the original Brain powered on (the Remote needs it for the 6LoWPAN connection).
   Make sure your custom server/emulator is running.
   Wake up the Remote (or restart it). It will ask the original Brain for its IP, and the Brain will redirect it to your custom server.

## Troubleshooting

### Stuck in "Reconnecting..." Loop
If your remote control is stuck on "Reconnecting..." and fails to discover the new Brain, you might need to force it into Pairing Mode to connect to a new Brain:
1. Turn off the NEEO remote control.
2. Turn the remote back on and **immediately press and hold the BACK button** (the physical button).
3. The remote will enter Pairing Mode, allowing you to select and connect to the new custom Brain.

## Usage (Docker for NAS)

A multi-stage Docker build is provided. Important for NAS setups: The container requires access to the local network (host network mode) so the mDNS broadcast (Bonjour) can reach the remote control.

```bash
docker build -t neeo-custom-brain .
docker run -d --net=host --name neeo-brain neeo-custom-brain
```

*Note:* When using `macvlan` or `host` networking on Synology/QNAP NAS, ensure that ports 3000 and 3200 are available on the host IP.
## Discovery (mDNS / Bonjour)

To successfully emulate a NEEO Brain, the custom server must accurately announce itself on the local network using mDNS (Bonjour). The NEEO Remote searches for the `_neeo._tcp` service type and strictly validates the accompanying `TXT` records. If these records are missing or malformed, the Remote will completely ignore the server.

### How to find the correct Bonjour payload
We discovered the required payload by scanning the authentic NEEO Brain while it was connected to the same network. On macOS, you can use the built-in `dns-sd` utility to inspect mDNS traffic.

To scan for NEEO devices and print their raw TXT records, run:
```bash
dns-sd -Z _neeo._tcp
```

**Output from an authentic NEEO Brain:**
```text
_neeo._tcp PTR NEEO\032Wohnzimmer._neeo._tcp
NEEO\032Wohnzimmer._neeo._tcp SRV 0 0 3000 NEEO-f0174939.local.
NEEO\032Wohnzimmer._neeo._tcp TXT "upd=2026-3-26" "rel=0.53.9-20180424-02ae61b-0810-163048" "reg=EU" "hon=NEEO-f0174939"
```

### Mapping to code (`bonjour-service`)
Using the `dns-sd` output, we mapped the exact values into our `bonjour.publish` configuration in `server.ts`:

- **Name**: `NEEO Wohnzimmer` (Customizable, `\032` is an escaped space)
- **Service Type**: `_neeo._tcp` -> `type: 'neeo'`
- **Port**: `3000` -> `port: 3000`
- **Host**: `NEEO-f0174939.local` -> `host: 'NEEO-f0174939.local'`
- **TXT Records**:
  - `upd`: Date string (e.g., `2026-3-26`)
  - `rel`: Firmware release string. This must match the format expected by the remote (and should match the `firmwareVersion` returned by your `/systeminfo` endpoint).
  - `reg`: Hardware region (e.g., `EU` or `US`).
  - `hon`: The hostname without the `.local` suffix (e.g., `NEEO-f0174939`).

If the remote is on the same Wi-Fi but doesn't find your custom Brain, verify that your `TXT` records and `/systeminfo` output match perfectly.

## CoAP bridge (phase-0b spike, branch `spike/coap-bridge`)

The remote talks CoAP over 6LoWPAN to `[<prefix>::1]:3901` on the Brain and the Brain pushes `POST /update` to the remote on port 5683 (`docs/HARDWARE.md` §3). To serve this from the machine running `server.ts` without any IPv6 route into the 6LoWPAN prefix, a small relay on the Brain tunnels the datagrams over IPv4 UDP (`tests/live/spike-relay.*` in `neeo-brain-image`).

* `src/coap.ts`: CoAP codec (header, token, options, payload marker) and message-ID dedup.
* `src/relay-frame.ts`: the relay framing (`type | addrLen | addr | port | payload`).
* `src/coap-bridge.ts`: the protocol engine (CON gets a piggybacked ACK, NON gets a NON reply, `?a` means the remote wants a body, duplicates get the cached reply), `RelayLink` (Bun UDP socket, push sender) and `upstreamHandler`. The handler proxies read-only `projects/home/tr2/*` GETs to the stock Brain and only logs everything else (commands are never executed).
* `server.ts`: with `COAP_RELAY_HOST` set (`COAP_RELAY_PORT` default 3904, `COAP_LISTEN_PORT` default 3902) it starts the link. `NEEO_MDNS=0` turns off the zeroconf announcement. `GET /debug/wake[?remote=<ipv6>&xml=<xml>]` pushes `<updateGui/>` (deflated, as cp6 does) to the remote, `GET /debug/coap` shows the recent CoAP log, `GET /debug/coap?ping=1` round-trips to the relay.

```bash
bun test
NEEO_MDNS=0 COAP_RELAY_HOST=<brain-lan-ip> bun server.ts   # then: bash tests/live/spike-relay.sh up
```

### Direct CoAP :3901 server (final design)

With the Brain image (`neeo-brain-image/net/`), the Brain DNATs `[<prefix>::1]:3901` through WireGuard to the Home Assistant host without SNAT, so this server sees the remote's real address and can push back. No relay is involved.

* `src/coap-server.ts`: `CoapServer` (UDP6 socket on `COAP_LISTEN_ADDR`:`COAP_LISTEN_PORT`, default 3901), `RemoteRegistry` (remotes learned from request sources), `pushUpdate(remote, xml)` / `pushAll(xml)`.
* `src/coap-bridge.ts`: `CoapEngine`: CON gets a piggybacked ACK, a NON is acked as cp6 does (`nonReply: "non"` for a NON reply), dedup by (peer endpoint, message ID) with cached replies, `?a` answer rule, 65535-byte response limit (5.00 above).
* `src/coap-handlers.ts`: `ShortUrlTable`, `answerForTr2` (whitespace between tags removed, JSON keys abbreviated via a table that is still empty, ASCII transliteration), `createCoapHandler` (HTTP host by first path segment, 4.04 on failure) and the `onCommand` hook where NEEOlink commands go to Home Assistant.
* `src/coap-push.ts`: push = NON POST `/update`, zlib, at most 980 bytes compressed; 3 tries (1 s, 2 s, 4 s) with the same message ID, the remote's empty NON 2.05 counts as the ack.
* `src/airkey.ts`: `GET /projects/checkAirkey?airkey=` (OK / `NOT_THE_BRAIN_YOU_ARE_LOOKING_FOR`). Without `NEEO_AIRKEY` it always answers OK. The encoding the remote sends is not verified yet (see the TODO in the file).
* `server.ts`: `COAP_LISTEN_ADDR`, `COAP_LISTEN_PORT`, `COAP_HTTP_HOST` (default `http://127.0.0.1:3000`), `COAP_SHORTURLS` (JSON file), `NEEO_AIRKEY`. `GET /debug/wake[?remote=&xml=]` and `GET /debug/coap` work for both modes.
* `src/zeroconf.ts`: `zero_conf_xml`, the pairing answer with the Wi-Fi credentials (the stock nginx only serves it to 127.0.0.1). Set `NEEO_ZEROCONF` to a JSON file `{"ssid", "password", "brainIpv4", "region"}` kept out of git; it works in both modes and renders byte for byte like cp6. Tested with a reset remote on 2026-12-12 (gate G0b). Note: the remote sends `?a` inside the last Uri-Path segment, which `requestTarget` splits off.
