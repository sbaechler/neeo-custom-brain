# NEEO Hardware & Brain↔Remote Protocol

These findings come from a rooted Brain (firmware `0.53.9-20180424-02ae61b`, SSH as `neeo`) and from static analysis of the remote ("TR2") firmware images stored on the Brain in `/opt/tr2/`. Analysis date: 2026‑12‑06.

To reproduce, copy the firmware files into `re/` (gitignored, because the files are proprietary):

```bash
ssh neeo@<brain> 'cd / && tar czf - opt/tr2 opt/cp6 opt/scripts var/opt/neeo/tools etc/profile.d/neeoenv.sh' | tar xzf - -C re/brain
```

---

## 1. Brain ("CP6")

| Item | Value | Source |
|---|---|---|
| SoC | Allwinner **A20** (sun7i), dual Cortex‑A7, 1 GB RAM | `/proc/cpuinfo` |
| Board | DT model `NEEO Brain CP6`, based on `olimex,a20-olinuxino-micro` | `/proc/device-tree` |
| Storage | 4 GB eMMC: p1 `/boot` (ext2, ro), p2 `/` (ext2, ro), p3 `/steady` (persistent config), p5 `/var`, p6 `/update` | `/proc/partitions` |
| OS | Arch Linux ARM, kernel 4.1.0, systemd 238, Node 8.11.2 | |
| Wi‑Fi | Realtek **RTL8723BU** (USB), `wlan0` / `wlan1` | `NEEO_WLAN_RF_INFO=/proc/net/rtl8723bu/...` |
| 802.15.4 radio | NXP **JN5168** on `/dev/ttyS2` @ 500 000 baud (SLIP), debug UART `/dev/ttyS3`, reset GPIO 130 | `/etc/profile.d/neeoenv.sh` |
| Z‑Wave | Sigma **ZW050x** on `/dev/ttyS1` (EU/US/ANZ firmware hex files in `/opt/zwave`) | |
| Other | IR blaster ("pro" GPIO 203), BlueZ 5.49, touch button GPIO 239, HW revision GPIOs 192‑196 | |

### Processes and ports

| Process | Port(s) | Role |
|---|---|---|
| `nginx` | 3000 (public API), 3200 (web UIs), 3443, 3243 | Reverse proxy for the services below |
| `node /opt/cp6/cp6.js` | 3001 (HTTP), **UDP 3201** (IPv4), **UDP 3901** (IPv6 CoAP) | Main Brain logic, including all TR2 (remote) communication |
| `node /opt/deviceadapter` | 3002, 3500, UDP 1905 | Device drivers, SDK |
| `node /opt/directoryadapter` | 3003 | Directory browsing (lists) |
| `node /opt/imageservice` | 3004 | Image resizing and cache |
| `node /opt/homekit` | 3005, 9500‑9508, 51826 | HomeKit bridge |
| `java` (ProSyst OSGi) | 80 (localhost), 8081 | Z‑Wave stack |
| `border-router.native` | creates `tun0` | 6LoWPAN border router |

### 6LoWPAN border router

The systemd unit `neeo-sixlowpanrouter.service` runs `/var/opt/neeo/tools/misc/6lowpand.sh`. That script resets the JN5168 through GPIO, then starts:

```
./border-router.native -s /dev/ttyS2 -a /var/opt/neeo/nbr-rest.json -B 500000 \
    -k /steady/neeo/system/airkey.cache fdXX:XXXX:XXXX::1/64
```

* `border-router.native` is a **Contiki** native border router. It contains the `slip_*`, `rpl_*`, `sicslowpan_*` and `http_contiki` symbols. It creates `tun0` with a ULA prefix derived from `sha1(eth0 MAC)`. On this unit the prefix is `fdf0:1749:39ca::/64`.
* `/opt/tr2/jn5168-cp6.bin` is the slip‑radio firmware for the JN5168. It uses AES‑128 link security and picks its channel to avoid the Wi‑Fi channel (`set_best_channel_from_wifi`).
* The **airkey** in `/steady/neeo/system/airkey.cache` is the 802.15.4 network key. It is unique per Brain and per project.
* The border router exposes a small REST server on the JN side, at `http://[<nbr_web_server>]:8080`. cp6 uses it to send the airkey, read the RPL routing table (which gives the remote's IPv6 address), and set the LED (`POST /blink mode=white`).

---

## 2. Remote ("TR2")

### Firmware images (`/opt/tr2`)

| File | Version | Load address | Notes |
|---|---|---|---|
| `bootloader_release.bin` | 1.1.2 | `0x08000000` | Draws "NEEO Bootloader", checks CRCs, flashes images from serial flash |
| `recovery_release.bin` | 1.1.14 | `0x08060000` | Minimal Wi‑Fi firmware that downloads `neeo_release.bin` |
| `neeo_release.bin` | 0.53.8 (commit `d91faab1`, built 1 Feb 2019) | `0x080E0000` | Main application |
| `neeo.xml` | | | Version manifest with CRCs. The remote fetches it as `/tr2firmware/neeo.xml` |

Image header, 12 bytes, little-endian: `u32 crc`, `u32 length`, `u8 major, u8 minor, u8 patch, u8 0`. A minimal Cortex‑M vector table follows (SP = `0x20030000`, then the reset vector). To load `neeo_release.bin` in a disassembler, map file offset 0 to `0x080E0000`. The app reset handler is at `0x0814448C` (Thumb).

**Integrity checks (verified with Ghidra and against all three images):**

* **Header CRC** = POSIX **`cksum`** of the `length` bytes after the header. That is CRC‑32/CKSUM: polynomial `0x04C11DB7`, MSB‑first, initial value 0, the length mixed in byte by byte, final inversion. The bootloader routine is at `0x0800CC18` (byte loop `0x0800CBD4`, length/finalize step `0x0800CBF8`) and is called from the image check at `0x08006DC4`. You can reproduce it with `tail -c +13 img.bin | cksum`.
* **The image check also rejects** a version of `0.0.0` or `0xFFFFFF` (erased), and clamps `length` to the end of flash (`0x08200000`).
* **The `neeo.xml` `<crc>`/`<rcrc>`/`<bcrc>` values** = `cksum` of the *whole* `.bin` file, header included. All three match.
* **No signature.** The bootloader, recovery and app contain no crypto code.
* **Developer mode** (`0x08006BDC`): the bootloader prints "DEVELOPER MODE, CRCs WILL NOT BE CHECKED!" and skips the CRC check when the app slot's header CRC and length are both `0xFFFFFFFF` (erased) but the first vector word is not. That is the state after flashing a bare app over SWD, so this mode only matters with a debugger attached.

### Hardware, inferred from the firmware

| Component | Identification | Evidence |
|---|---|---|
| MCU | **STM32F427/437‑class** Cortex‑M4F, 2 MB flash, 192 KB SRAM + CCM, DMA2D, FMC, no LTDC | Flash map, SP `0x20030000`, DMA2D/FMC/CCM register literals, `cyg_stm32_*` symbols, "STM32 Internal Flash" |
| RTOS | **eCos** (`Cyg_*`, `CYGNUM_HAL_*`), uSTL, tinyxml2, libpng, zlib | strings |
| GUI | Antmicro GUI lib (`antmicro-gui-lib/guilib`) renders `gui_xml` natively | strings |
| Display | Parallel LCD on the FMC (bank `0x6000_0000`/`0x6C00_0000`), external SDRAM at `0xC000_0000`/`0xD000_0000`, 480 px wide | FMC literals, header x‑coordinates up to 439+30 |
| Wi‑Fi | **TI CC3100** SimpleLink network processor over UART/SPI. The TCP/IP stack and mDNS run on the CC3100. | `cc3100_*`, "CC3100 version: CHIP…" |
| 802.15.4 | **NXP JN5168** on a UART. Its firmware (`jn516x-tr2.bin`) is embedded in the app as `/rom/jn.bin.gz` and flashed on update. | `send_to_jn5168`, "JN successfully updated" |
| Serial flash | 16 MB SPI NOR (`/dev/flash/0/0,0xFF0000`) with **JFFS2**. Holds `/flash/appconfig.xml`, the image cache and staged firmware images. | strings |
| Touch | Capacitive touch panel (I²C; controller not named) | "Init Touch Panel…", `RawTouchPoint` |
| Accelerometer | ST **LIS2DH** (wake on lift) | "LIS2DH not detected!" |
| Light sensors | 2× ambient light sensors ("ALS1", "ALS2") | strings |
| GPIO expander | TI **TCA6424** | "TCA6424 not detected!" |
| Battery | Fuel gauge (bq27xxx‑style "Design Energy / Taper Rate / GPOUT") and a charger. A dock detect turns the LCD off when docked. | strings |
| Camera | **NanEye** micro camera plus a small FPGA (`/rom/Naneye_top_bitmap.bin.gz`). Probably for the planned palm recognition, which never shipped. | "Init Camera…", "Init fpga failed" |
| Keys | 14 hardware keys scanned by a keypad thread (codes in `gui_xml` `<keypadMapping>`) | `keypad.tpl.xml` |
| Hidden boot modes | VOLUP+BACK → FCC test mode. BACK held at boot → pairing (FTUE). | strings |

---

## 3. Brain ↔ Remote protocol

The remote has **two links**. Wi‑Fi (CC3100) carries bulk data. 6LoWPAN, called "NEEOlink" (JN5168), is low‑power and is used for pairing, commands and push notifications. It only reaches the remote while the remote is awake (see 3.6).

### 3.1 Pairing / "zeroconf" (over 6LoWPAN)

1. The remote's JN5168 scans for a Brain ("SixLowPan scan … found desired brain") and joins its PAN using the airkey. The appConfig string format is `"[IPv6] [AIRKEY] [CHANNEL]"`.
2. The remote requests `GET /projects/home/tr2/zero_conf_xml?a` over CoAP to `[fdXX::1]:3901`.
3. The Brain replies (`zeroconf.tpl.xml`):
   ```xml
   <c><w><s>SSID</s><p>WIFI-PASSWORD</p></w>
      <x>projects/home/tr2/gui_xml</x><d>projects/home/tr2/guidata_xml</d>
      <b>BRAIN-IPv4</b><r>EU</r></c>
   ```
   This is how the remote learns the Wi‑Fi credentials and the Brain IP. `overrideBrainHost` only rewrites `<b>`.
4. The remote stores everything in `/flash/appconfig.xml` on its serial flash. Stored keys: `WIFI_SSID`, `WIFI_PASSWORD`, `WIFI_REGION`, `URL_GUI_XML`, `URL_GUI_DATA_XML`, `BRAIN_PROJECT_KEY`, `BRAIN_HOSTNAME`, `BRAIN_IPV4`, `BRAIN_IPV6`, `SIXLOWPAN_ENABLE`, `POWER_SLEEP_TIMEOUT`, `POWER_LCD_OFF_DOCK`.

### 3.2 Reconnect over Wi‑Fi (no 6LoWPAN needed)

* The remote pings `BRAIN_IPV4` and calls `GET /projects/checkAirkey?airkey=<hex>`. The Brain answers `OK` when `xxhash64(project.airkey, seed 42)` matches; otherwise it answers `NOT_THE_BRAIN_YOU_ARE_LOOKING_FOR`. **An emulator just answers `OK`.**
* If the IP is unreachable, the remote resolves `BRAIN_HOSTNAME` (`NEEO-xxxxxxxx.local`) via **mDNS on the CC3100**. If that also fails, it asks for zeroconf again over 6LoWPAN.
* It loads `gui_xml` and `guidata_xml` over HTTP on port 3000.

### 3.3 Commands from the remote

The GUI actions `TriggerAction('<id>')` and `ActivateScenario(…)` resolve to a short URL (`/shorturl/<id>`). `CommandDispatcher` sends it over one of three transports:

| Transport | Brain endpoint | Format |
|---|---|---|
| Wi‑Fi, UDP | `udp4 :3201` | Datagram containing the URL string as UTF‑8. Fire‑and‑forget. |
| Wi‑Fi, HTTP | `GET :3000/shorturl/<id>` | Used when a response is needed |
| 6LoWPAN, CoAP | `udp6 [fdXX::1]:3901` | CoAP request with the short URL as the path. A trailing `?a` means "answer wanted"; without it the Brain sends no response. Responses must be ≤ 64 KB. The Brain deduplicates by CoAP message ID. |

On the Brain, both paths go through `expandRequestUrl()`, which maps the short URL to the long REST URL, and then through a local HTTP call to cp6.

### 3.4 Push from Brain to remote (6LoWPAN only)

* Request: CoAP `POST coap://[<remote-ipv6>]:5683/update`, non‑confirmable.
* Payload: **zlib deflate** of ASCII XML, at most **980 bytes** after compression.
  * `<updateGui/>` tells the remote to reload `gui_xml` (project changed).
  * `<update>…</update>` is a gui‑data delta. It can carry `<version>`, `<screenContent>` and `<pushAction actionID callback/>`.
* The Brain learns the remote's IPv6 from the source address of incoming CoAP requests and from the border router's RPL routing table, refreshed every 5 minutes.
* No Wi‑Fi push listener was found in the firmware (inferred, not verified). Over Wi‑Fi the remote appears to only pull (`RequestGuiDataUpdate`).

### 3.5 Other remote → Brain calls

* `/tr2firmware/neeo.xml` and `/1c5e…/neeo_release.bin` (and the recovery and bootloader images): firmware integrity checks and updates.
* `/guilogger/tr2/{info,error,exception}`: log upload. Query parameters `appversion`, `recversion`, `blversion`, `hwversion` and the serial number.
* `/neeoremote/{neeolink,enableneeolink,disableneeolink}`: set the `neeolink` attribute in `<appConfig>`, which controls whether commands go over 6LoWPAN.

### 3.6 Sleep and reachability over 6LoWPAN

Tested on 2026-12-10 and 2026-12-12 with the stock Brain, plus static analysis of `neeo_release.bin` and the radio firmware embedded in it (`/rom/jn.bin.gz` → `jn516x-tr2.bin`).

**A sleeping remote cannot be reached over 6LoWPAN, not even by the stock Brain.**

* **Push works only while the remote is awake.** A `<updateGui/>` push to a remote in hand ("Welcome Home") made it fetch `gui_xml` within 4–7 s, every time. Once the remote had lain idle for a minute or two, pushes got no reaction; one got a CoAP reply but no fetch. One push answered at 6 min idle (2026-12-10) was probably the remote still on its way to sleep.
* **Pings get no answer either.** 105 ICMPv6 echo requests from the Brain over `tun0`, 9–11 min after the remote was put down (15, then 90 at 1/s), got no reply. The JN5168 on the Brain still listed the remote as neighbour and as a direct route at the same time, so the Brain side was fine.
* **The remote's radio does no duty cycling.** The remote's JN5168 runs Contiki (Erbium CoAP, `ctimer`/`etimer`, `sicslowpan`) with the **`nullrdc`** radio driver: while powered it listens all the time. It has no low-power listening and no periodic poll window that a sender could hit.
* **The main MCU puts the radio to sleep together with itself.** The app's power state machine is `STATE_ACTIVE` → `STATE_ACTIVE_GOING_TO_SLEEP` → `STATE_GOING_TO_SLEEP` → `STATE_SLEEPING` (plus `STATE_WAKING_UP`, the dock and charging states, `STATE_SHUTDOWN`). Entering sleep suspends the threads ("Suspending threads..") and the 6LoWPAN link. Resuming logs "Failed to wakeup 6LowPAN." if the radio does not come back. A JN keepalive thread resets the radio after a timeout ("Keepalive timeout, resetting JN").
* **Only local events wake the remote:** the LIS2DH accelerometer (lift), the keys and the dock. "Wakeup Requested, giving up sleep" only aborts a sleep that is still in progress.
* **After waking, the remote contacts the Brain first:** it reconnects Wi‑Fi (3.2), and its radio rejoins the PAN.

**The Brain sets the sleep timeout.** `gui_xml` carries `<appConfig projectId="…" powerSaveTimeout="30" neeolink="…"/>`. Stock cp6 hard-codes `30` in `filerepo/tr2/gui/config.tpl.xml`. The remote parses `powerSaveTimeout` from `gui.xml` and stores it in `/flash/appconfig.xml` as `POWER_SLEEP_TIMEOUT`, so a value stays in effect until a later `gui_xml` changes it. The unit (probably seconds) and whether it controls the screen-off time or the deep-sleep time are **not verified**. The remote stays reachable for one to two minutes, longer than 30 s. The test to measure it: serve `powerSaveTimeout="300"`, send `<updateGui/>`, put the remote down and push at 1, 3, 5 and 7 min.

**For a replacement Brain:**

* "Wake the remote on demand" is not possible over 6LoWPAN. Queue pushes and deliver them when the remote shows up again: on its next CoAP request, Wi‑Fi `checkAirkey`, or `gui_xml`/`guidata_xml` fetch.
* A larger `powerSaveTimeout` in the served `gui_xml` keeps the remote reachable longer after each use, at a battery cost.

### 3.7 Requests a replacement Brain must answer

Audit of 2026-12-13. Sources: strings of `neeo_release.bin` (0.53.8), the cp6 routes in `re/brain/opt/cp6/cp6.js` (read only), `GUI_XML.md` and the code. No captured request logs exist in the repo (`proxy_logs/` is empty and gitignored). The firmware contains no string for `:3200`, the Brain's web UIs, WebSocket or `systeminfo`, so the remote itself appears not to use them (inferred). "Status" is what `server.ts` does today without `NEEO_UPSTREAM`.

Over Wi-Fi (IPv4, `BRAIN_IPV4`):

| Request | What the answer must contain | Status |
|---|---|---|
| ICMP echo to `BRAIN_IPV4` ("Pinging %s") | A reply. The host must own the IP the remote has stored (`<b>` of zeroconf). | OS |
| `GET :3000/projects/checkAirkey?airkey=<%llx>` | Body `OK` (200, text/plain) or `NOT_THE_BRAIN_YOU_ARE_LOOKING_FOR`. The remote formats the value with `%llx`: unpadded lower-case hex of a 64-bit number, presumably xxhash64(airkey, 42). Not confirmed by a capture. | implemented (`src/airkey.ts`; always `OK` unless `NEEO_AIRKEY` is set) |
| mDNS `NEEO-xxxxxxxx.local` (= `BRAIN_HOSTNAME`), `_neeo._tcp` | An address record for the hostname when the stored IP does not answer. TXT `upd`, `rel`, `reg`, `hon`. | implemented (`bonjour-service`, `NEEO_MDNS=0` turns it off) |
| `GET :3000/projects/home/tr2/gui_xml?serial=&appversion=&recversion=&blversion=&hwversion=` | `text/xml`, gzip allowed (the remote sends `Accept-Encoding: gzip`). A `<doc>` as in `GUI_XML.md`, with `<appConfig projectId powerSaveTimeout neeolink/>`. Addresses in it must point to this server. | implemented as a file (`NEEO_GUI_XML`, captured from the stock Brain, addresses rewritten) or generated (`NEEO_GUI_CONFIG` / `NEEO_GUI=generated`, `src/gui.ts`, see `GUI_XML.md`). Proxied with `NEEO_UPSTREAM`. |
| `GET :3000/projects/home/tr2/guidata_xml` | `text/xml`: the gui-data document (`<version>`, screen content). `projectId` must match `gui_xml`. | file (`NEEO_GUIDATA_XML`) or generated like `gui_xml`. Proxied with `NEEO_UPSTREAM`. |
| `GET :3000/shorturl/<id>[?a]` | cp6: `200` with the command result as `text/xml`, or `200` with an empty body. | implemented as log + hook (`onCommand`), `200` empty. Home Assistant forwarding is a TODO. Not answered locally when `NEEO_UPSTREAM` is set (the stock Brain executes it). |
| UDP `:3201`, datagram = short URL as UTF-8 (`/5n`, `5n`, `/shorturl/5n`, optional `?a`) | No reply. cp6 passes the string to the same handler as HTTP and sends nothing back. | implemented (`src/commands.ts`): logs source, length, text and hex, dispatches to the hook; datagrams that are not a plain short URL are logged as hex and dropped. |
| `GET :3000/tr2firmware/neeo.xml` and `GET :3000/<40 hex>/neeo.xml` | The firmware manifest (`<fw>` with `<v>`, `<f>`, `<crc>`, `<r>`, `<rcrc>`, `<b>`, `<bcrc>`). Only needed for the integrity check and updates. | implemented from `NEEO_TR2_DIR` (a copy of `/opt/tr2` from the user's Brain). 404 without it. |
| `GET :3000/<40 hex>/{neeo,recovery,bootloader}_release.bin` | The image bytes, `cksum` of the whole file equal to the manifest CRC. | same as above |
| `POST :3000/guilogger/tr2/{info,error,exception}?serial=&appversion=&…` | `200`, any body. Request body is `text/plain` log text. | implemented (logged, truncated to 2000 characters) |
| `GET :3000/v1/imagecache/...` (image URLs inside `gui_xml`, e.g. favorites) | The image (PNG/JPEG), resized as the URL asks. | missing (404). The remote shows `placeholderText` instead (unverified). Proxied with `NEEO_UPSTREAM`. |
| `GET/POST :3000/projects/home/tr2/directory/<key>/{action,browse}`, `POST …/device/<key>/rootitems` | Directory lists (`list.tpl.xml` style) from device adapters. | missing (404). Needs the device layer, out of scope for the Home Assistant design. |

Over 6LoWPAN (CoAP to `[fdXX::1]:3901`, served by `src/coap-server.ts`; the same HTTP paths, `?a` = answer wanted):

| Request | What the answer must contain | Status |
|---|---|---|
| `GET projects/home/tr2/zero_conf_xml?a` | The pairing XML (3.1), byte for byte as cp6 renders it. | implemented (`src/zeroconf.ts`, `NEEO_ZEROCONF`) |
| `GET tr2firmware/neeo.xml?a` | The firmware manifest. | implemented through the HTTP route above (`NEEO_TR2_DIR`); the CoAP server forwards to its own HTTP port |
| `GET <short url>[?a]` (commands, `TriggerAction`) | Without `?a` no response. With `?a`, a body of at most 65535 bytes. | implemented (`ShortUrlTable`, `onCommand` hook; Home Assistant forwarding is a TODO) |
| `GET projects/home/tr2/gui_xml`, `guidata_xml` (fallback when Wi-Fi is down) | Same body as over HTTP, at most 65535 bytes. | same as the HTTP rows (forwarded to the local HTTP port) |
| Push `POST coap://[remote]:5683/update` (Brain to remote) | n/a (outgoing) | implemented (`src/coap-push.ts`) |

Not requested by the remote, so not needed: `/systeminfo`, `/v1/systeminfo`, `/neeoremote/*` (mobile app), `/projects/home/tr2/overrideBrainHost/<ip>` (replaced by serving zeroconf ourselves), `:3200`, `/eui/`. The Svelte UI on `:3200` stays as a development aid.

Open points: (1) The exact bytes the remote sends in `checkAirkey` (hash or key, padding) need one capture; until then every plausible encoding matches. (2) Whether the UDP datagram carries `/5n` or `/shorturl/5n` is not verified; both parse. (3) What the remote does when `neeo.xml` is a 404 is unknown, so serve it from `NEEO_TR2_DIR`. (4) The `gui_xml`/`guidata_xml` generator uses our own templates (the cp6 ones are proprietary); the short-URL table comes from the same config. It still needs a live test (`GUI_XML.md`, "Generated gui_xml"). (5) The image cache paths and whether the remote tolerates missing images.

---

## 4. Implications for a Home Assistant integration

1. **The Wi‑Fi path is fully emulatable** once the remote has been paired. It needs HTTP :3000 (`gui_xml`, `guidata_xml`, `shorturl`, `checkAirkey` → `OK`), UDP :3201 and the mDNS hostname. Home Assistant (or this Bun server) can serve all of it, with `neeolink="false"` in `appConfig`.
2. **Pairing and live push need 802.15.4.** Without a 6LoWPAN radio, a new remote cannot get Wi‑Fi credentials, and screens only refresh when the remote pulls. Live push only reaches an awake remote (3.6). There are three options:
   * **Keep the Brain as a radio bridge only.** Disable cp6 and run a tiny CoAP :3901 → HA forwarder plus a push sender on the Brain. The border router and `tun0` keep working unchanged. This is the least effort.
   * **Pair once with the Brain, then retire it.** This works if pull‑only updates are acceptable, but re‑pairing needs the Brain again.
   * **Replace the radio.** Use an 802.15.4 USB stick (for example nRF52840 with Contiki‑NG slip‑radio) and the same airkey/channel. This is feasible but needs the JN5168 link layer and security details, which are still to be reverse‑engineered (`jn5168-cp6.bin`, `/rom/jn.bin.gz`).
3. **Custom remote firmware is feasible.** There is no signature, only a `cksum` CRC (see section 2), and the remote fetches images from the server it is paired with (`/tr2firmware/neeo.xml` plus `.bin` files). A patched `neeo_release.bin` with a recomputed header CRC and manifest CRC would be accepted. Patch only the app image: if the app's CRC fails, the bootloader falls back to the recovery image, which can download a good app again. Never replace the bootloader without SWD access, because a bad bootloader bricks the remote.
4. **Thread / Matter on the Brain's radios: possible in principle, not worth it.** NEEO's Kickstarter material showed a Thread logo, but the shipped firmware runs Contiki 6LoWPAN/RPL with the NEEO airkey, not Thread (assessment of 2026-12-19, not tested on hardware).
   * **Only the JN5168 qualifies.** The ZW050x is a sub‑GHz Z‑Wave radio and cannot carry Thread. The JN5168 is a 2.4 GHz 802.15.4 radio, which is the right PHY.
   * **No OpenThread port is known for the JN516x.** Matter over Thread would need OpenThread Border Router on Linux with the JN5168 as an RCP (spinel over UART). That means writing the platform layer (radio, alarm, UART, AES, entropy) for the OpenRISC/BA2 core with NXP's old toolchain. NXP's own Thread stack mainly targeted the JN5169. The JN5168 (256 KB flash, 32 KB RAM) is big enough for an RCP, but not for more.
   * **Thread 1.3/1.4 features are unlikely.** CSL and enhanced ACKs need tight radio timing that the 2014 radio does not support in hardware. A basic RCP would probably work with most Matter devices, but not reach certification‑level compliance.
   * **It would cost the remote link.** The JN5168 is NEEOlink's only radio. It can run either NEEO's PAN or a Thread network, not both, so pairing and push (3.1, 3.4) would stop working. Moving the remote onto Thread would also mean replacing the remote's JN5168 firmware.
   * **Recommendation:** run OpenThread Border Router in Home Assistant with a USB Thread dongle (for example HA Connect ZBT‑2 or an nRF52840 stick). The border router does not have to be the Brain. The Brain stays a radio bridge for the remote link and IR, with Z‑Wave optional: Z‑Wave JS still supports the ZW050x, but the service can be left out if there are no Z‑Wave devices.
