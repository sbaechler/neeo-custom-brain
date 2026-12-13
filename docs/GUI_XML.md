# NEEO `gui_xml` Documentation

The `gui_xml` file (and its companion `guidata_xml`) defines the entire native user interface of the NEEO Remote. The physical remote control (running the TR2 client) does not use HTML/CSS or a Web View; instead, it parses this XML file using a highly optimized native C++ graphics engine to render the interface and handle interactions.

This document breaks down the core components, layout structures, and action bindings available in `gui_xml`.

## Root Structure

The XML is wrapped in a `<doc>` root node. The file generally follows this structure:

```xml
<doc>
    <keypadMapping>...</keypadMapping>
    <header>...</header>
    <guiConfig ... />
    <appConfig ... />
    <font-styles>...</font-styles>
    <popupStyle id="...">...</popupStyle>
    <screen id="...">...</screen>
</doc>
```

### 1. Global Configurations

*   **`<keypadMapping>`**: Defines the base hardware codes for the physical buttons (e.g., `MUTE`, `HOME`, `POWER`, `VOLUP`, `VOLDOWN`, `BACK`, `CHUP`, `CHDOWN`, D-Pad, `OK`, `MENU`). You can specify properties like `longPressDelay="2000"` and `repeat="80"`.
*   **`<guiConfig>`**: Controls global physics and UI constants, such as `listDampingFactor`, `volumePopupTimeout`, `dotColor` (for pagination dots), and `startScreenId`.
*   **`<font-styles>`**: Maps font names (e.g., `normal`, `small`, `symbol`) to TTF files and sizes. The `symbol` fonts map specific Unicode characters (`#e034`) to NEEO's icon set.
*   **`<header>` (Global)**: Defines the top status bar (battery, Wi-Fi, 6LoWPAN) which is drawn over the screens.

---

## Screen Definitions

The core building blocks of the UI are `<screen>` tags. 
Screens can be nested, and they act as containers for layout elements.

### Screen Types

*   **`type="Custom"`**: Free-form absolute positioning. Elements within this screen must have explicit `x` and `y` coordinates.
*   **`type="Grid"`**: Automatically aligns child elements into rows and columns. It requires `<row>` child nodes.
*   **`type="Clone"`**: Mirrors the contents of another screen (referenced via the `source` attribute). Useful for keeping background layers consistent.
*   **`type="HLine"`**: Sometimes used inside `graphicElement` for horizontal dividers.

### Screen Attributes

*   `id`: Unique identifier (often a 64-bit integer string like `"6232364704744865792"` or a string like `"settings"`).
*   `collection`: Pagination grouping (e.g., `"1/6"` means page 1 of 6). Automatically renders the pagination dots at the bottom.
*   `onSlideToLeft` / `onSlideToRight`: Binds swipe gestures to actions (typically `ChangeScreen()`).
*   `onLoad` / `onUnload`: Fires actions when the screen becomes visible or hidden.
*   `backgroundColor` / `frameColor`: Color definitions (ARGB format, e.g., `#FF000000`).

---

## UI Components

Inside a `<screen>` (or `<popupStyle>`), you can place various UI components:

### 1. `<button>`
The most common interactive element. 
*   **Layout**: `x`, `y`, `width`, `height`
*   **Styling**: `frameColor`, `backgroundColor`, `activeBackgroundColor`
*   **Text**: `text`, `secondText`, `font`, `textColor`, `activeTextColor`
*   **Icons**: `icoFont` (e.g., `"symbol"`), `icoChar` (e.g., `"#e028"`), `icoColor`, `activeIcoColor`
*   **Images**: `image` (URL path from Brain imagecache), `placeholderText`
*   **Events**: `onClick`, `onPress`, `onLongPress`, `onRelease`

### 2. `<textView>`
Displays static or data-bound text.
*   `text="Welcome Home"` (Static)
*   `text="[[tr2.battery_percentage]]"` (Dynamic binding to remote state)
*   Attributes: `alignment="Center"`, `font="largelight"`

### 3. `<image>`
Displays a static image (often used in the header for battery/wifi).
*   `contentId="wifiIcon.png"`
*   `hidden="[[tr2.wifi_icon_hidden]]"` (Dynamic visibility)
*   `activeFrame="[[tr2.wifi_rssi_state]]"` (Spritesheet frame selection)

### 4. Special Components
*   **`<loader>` / `<progressBar>`**: Used on the "RUNNING RECIPE" screens.
*   **`<guiClock>`**: Used in the About screen (`clockType="uptime"`).
*   **`<graphicElement type="HLine">`**: Draws a horizontal line.

---

## Hardware Key Overrides

Inside any `<screen>`, you can override what the physical hardware buttons do using the `<key>` tag:

```xml
<key id="POWER" onLongPress="ShowPopup('PowerOffConfirm')" />
<key id="MUTE" onPress="TriggerAction('5n')" />
<key id="HOME" onPress="ChangeScreen('0', -1)" />
```
If a screen is active, these local `<key>` definitions override the default behavior.

---

## Actions & Callbacks

When a button is pressed or a screen is swiped, the Remote executes commands defined in the event attributes (`onClick`, `onSlideToRight`, etc.).

### 1. `TriggerAction('<shorturl_id>')`
This is the **most important action for Custom Brains**. 
When the Remote evaluates `TriggerAction('5n')`, it immediately sends an HTTP request to the Brain:
```http
GET /shorturl/5n HTTP/1.1
```
*By intercepting these `/shorturl/...` requests on the custom Brain, you can trigger scripts, Home Assistant automations, Sonos commands, etc., completely replacing the original Brain's device execution logic.*

### 2. `ChangeScreen('<screen_id>', <direction>)`
Navigates to another screen.
*   `direction`: `1` for forward (slide left), `-1` for back (slide right).
*   *Example:* `ChangeScreen('settings', 1)`

### 3. `ActivateScenario('<screen_id>', '<shorturl_id>', '<name>', '<state>')`
Used for Recipe tracking. It executes the shorturl (e.g., starting a recipe) and switches to the loading screen, eventually navigating to the target `screen_id`.
*   *Example:* `ActivateScenario('1234', '5e', 'APPLE TV', 'start')`

### 4. Popups
*   **`ShowPopup('<popup_id>')`**: Opens a modal layer over the UI. The modal must be defined in the root as a `<popupStyle id="...">`.
*   **`HidePopup()`**: Closes the currently active popup.

---

## Modifying the UI (Custom Brain)

Because the UI is generated strictly from the XML, a Custom Brain (Emulator) can rewrite the interface dynamically.

**How to build your own screens:**
1. Intercept `GET /projects/home/tr2/gui_xml` on your Custom Brain.
2. Return your own customized XML structure instead of proxying the original Brain.
3. Map custom hardware keys and touch buttons to arbitrary `TriggerAction('my_custom_id')` codes.
4. Catch `GET /shorturl/my_custom_id` in your server to execute your own code.

This effectively turns the NEEO Remote into an open, fully native, and highly responsive programmable touch display.

---

## Generated gui_xml

`src/gui.ts` builds `gui_xml` and `guidata_xml` from a small typed config, so the server runs with no stock Brain. It is opt-in: `NEEO_GUI_CONFIG=<json>` (a `GuiConfig`), or `NEEO_GUI=generated` for a placeholder "Home Assistant" screen whose buttons only log. Setting only one of `NEEO_GUI_XML`/`NEEO_GUIDATA_XML` in generated mode is a startup error (the projectIds would differ). Order of answers per document: captured file (`NEEO_GUI_XML`/`NEEO_GUIDATA_XML`), generator, `NEEO_UPSTREAM` proxy, 404 (see the README). **Not yet tested on a live remote.**

### Rules the remote enforces

Found by bisecting against a stock gui_xml on 2026-12-13 (every generated document had failed with "Failed to load interface"):

- The start screen (`<guiConfig startScreenId=...>`) must have the id `0`. With any other id the remote aborts; the same document with the screen renamed to `0` (and every `ChangeScreen('<id>',...)` reference) loads. The generator maps the start screen to `0` in one place (`xmlIdFor` in `src/gui.ts`); config ids stay free, except that `0` is reserved for the start screen.
- Screens and popups the firmware selects by name must exist: screen `loading` with loader `loadingProgress`; the popups `blocking`, `message`, `messageOkReboot`, `charging_screen`, `UpgradeConfirm`, `upgradeBrainConfirm`, `upgradeBrainFailed`, `BrainUpgrading`, `upgradeBrainVersionCheck`; and the empty nested screen `active` (`type="Custom" x="0" y="0" width="480" height="250" layer="1"`) inside the start screen. These ids are reserved. The icon fonts `symbol` and `smallsymbol` are declared as well.
- guidata must carry the empty `<screenContent id="active"></screenContent>` right after `</version>`, as stock cp6 always sends. Without it the remote loads gui_xml and guidata and then reboots in a loop (found 2026-12-13).
- Firmware files (`neeo.xml`, `*.bin`) must be served with standard-cased headers (`Content-Type`, `Content-Length`). Bun's `new Response(Bun.file(...))` sends lower-case names, which the remote's HTTP client does not accept, so `brain-http.ts` sets the headers explicitly.

### What the remote needs (findings and sources)

Sources: the Brain's cp6 (`re/brain/opt/cp6/cp6.js`, `filerepo/tr2/*.tpl.xml`) and strings of the remote firmware `re/brain/opt/tr2/neeo_release.bin` 0.53.8. Both are read-only references and gitignored; our templates are written from the structure, not copied.

* **Transport.** cp6 answers `GET /projects/home/tr2/gui_xml` and `guidata_xml` with `Content-Type: text/xml` and the document as a plain string (`s.get("/gui_xml")` in cp6.js). The remote's HTTP client (`HttpHelper.cpp`) reads `Content-Length`, `Transfer-Encoding: chunked` and `Content-Encoding: gzip`, sends `Accept-Encoding`, and fails with "HTTP Status not OK" on anything but 200. Whether nginx gzips the stock answer is not known (nginx's config was not pulled). We gzip when the remote asks (`xmlResponse` in `src/brain-http.ts`) and send identity otherwise. The same body over CoAP is uncompressed and at most 65535 bytes (HARDWARE.md 3.3, 3.7); the generator output is about 5 KB and `buildGuiXml` rejects a config whose document exceeds 65535 bytes.
* **Bytes.** cp6 minifies its templates (`dist:xmlmin`, no whitespace between tags), runs the result through an ASCII transliteration that also drops any character that would turn into `& ' " < >`, and has no XML declaration. The firmware has a `Utf8ToExtendedAscii` helper and tinyxml2. We emit printable ASCII only (`toAscii` first, then escaping), no BOM, no declaration, no whitespace between tags.
* **gui_xml** is `<doc>` with, in this order: `keypadMapping`, `header`, `guiConfig`, `appConfig`, `font-styles`, `popupStyle`*, `screen`*. The firmware logs "Error in parsing gui.xml for appConfig, couldn't find appConfig tag", so `appConfig` with `projectId`, `powerSaveTimeout`, `neeolink` is mandatory. The remote copies them to `/flash/appconfig.xml` (HARDWARE.md 3.1, 3.6).
* **guidata_xml** is `<update><version tr2version projectId brainHostname/>...</update>` (cp6: `version.tpl.xml` inside `gui.tpl.data.xml`; more children are live data: `pushAction`, `screenContent`). The firmware compares the three values: "Gui Version not matching, requesting update" (projectId differs from the stored one, it reloads `gui_xml`), "Gui Data detected new firmware upgrade for remote" (`tr2version` differs from its own version) and "New Brain hostname detected, will update the AppConfig" (`brainHostname`). So `projectId` must be the same in both documents and `tr2version` must equal the firmware the remote runs. cp6 takes `tr2version` from the `<v>` of `/opt/tr2/neeo.xml`; `server.ts` does the same with `NEEO_TR2_DIR`. It is never guessed: without an explicit `tr2version` in the config or a readable `neeo.xml` with a `<v>`, the server refuses to start in generated mode (and `buildGuiDataXml` throws). `brainHostname` is the server's `brainId`, the same constant as the mDNS `hon` record.
* **Short URLs.** cp6 rewrites every `TriggerAction('<long url>')` in the finished document to `TriggerAction('<short id>')`. Several actions in one attribute are joined with `;`. We write the short ids directly and build the matching `ShortUrlTable` from the config.
* **Escaping.** cp6 renders with mustache, which escapes `& < > " ' / ` =` (the `/` as `&#x2F;`). We escape `& < > " '` (`'` as `&#39;`). Action attributes contain only validated ids, so their `'` stay literal, as in the stock files.

### What is generated

* `keypadMapping` (the 14 key codes, long-press and repeat), a status `header` (battery, 6LoWPAN, Wi-Fi), `guiConfig` (start screen and the touch/pagination constants), `appConfig`, six `font-style`s (a small table in `gui.ts`; file names and sizes are interoperability values of the remote).
* One `<screen type="Custom">` per config screen: a status header, key overrides (HOME goes to the start screen, POWER long press opens the power popup, MENU opens `settings`, then config `keys`, then the screen's own `keys`), an optional title, then `textView`s and `button`s laid out automatically (grid with 1..3 columns, 480x800 px). More than one screen gets `collection="i/n"` dots and swipe navigation.
* A built-in `settings` screen (RELOAD calls `ReloadGUI()`) and the `PowerOffConfirm` popup (`PowerOff(0)`, `PowerOff(1)`, `HidePopup()`). `settingsScreen: false` drops the settings screen.
* `projectId` defaults to 13 digits derived from the generated document, so editing the config makes the remote reload. `neeolink` defaults to true when the CoAP server or relay is configured, else false. `powerSaveTimeout` defaults to 30.
* `guidata_xml` is only the `<version/>` element.

### What is not generated

Scenario/recipe screens, rooms, device widgets (sliders, players, lists), the loading screen, images from `/v1/imagecache`, icons (`icoChar`), data-bound `screenContent`/`pushAction`, and the stock `onLoad`/`onPullDown`/overscroll attributes. The structural comparison with the stock templates (test `structure vs. the stock gui_xml`, runs only when `re/` is present) prints what differs.

### Open questions (need the awake remote)

1. Does the remote render this document at all, in particular without the stock `loading` screen and with only our `header`? (`appConfig` is the only element the firmware is known to require.)
2. Are `font-style` file names (`fontlight.ttf`, `fontbold.ttf`) and the `contentId` images valid on the remote? The images are in the firmware ROM; the fonts are taken from the stock templates.
3. Does a literal `[[...]]` in a text attribute get treated as a data binding? We pass such text through unchanged (the header relies on it).
4. Is `'` as `&#39;` decoded in `text` attributes (tinyxml2 should)? `collection`/`onSlideTo*` are documented above but not used by the stock home/room screens we rendered.
5. Gzip: does the remote work with identity as well as gzip, and is stock nginx gzipping? Also whether `Content-Type: text/xml; charset=utf-8` (Express) vs. `text/xml` matters.
6. Does the changed `projectId` really trigger one reload and then stay quiet, and what does the remote do when `tr2version` does not match (it must not start a firmware download)?
7. Unit and effect of `powerSaveTimeout` (HARDWARE.md 3.6).
