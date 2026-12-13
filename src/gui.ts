// Generator for the remote's two UI documents, so the server runs without a stock Brain:
//   GET /projects/home/tr2/gui_xml      -> buildGuiXml(config)      (the whole native UI)
//   GET /projects/home/tr2/guidata_xml  -> buildGuiDataXml(config)  (version check + live data)
// Structure and format are described in docs/GUI_XML.md ("Generated gui_xml"). The templates
// below are our own and minimal: header, one screen per config screen, a settings screen, a
// power-off popup. Nothing here is copied from the Brain's (proprietary) templates.
//
// Byte format (docs/GUI_XML.md): plain ASCII, no XML declaration, no BOM, no whitespace between
// tags, root `<doc>` / `<update>`. Compression is a transport matter (brain-http.ts `xmlResponse`
// gzips when the remote asks for it).
import { readFileSync } from "fs";
import { join } from "path";
import { ShortUrlTable, toAscii } from "./coap-handlers.ts";

export const HARDWARE_KEYS = ["MUTE", "HOME", "POWER", "VOLUP", "VOLDOWN", "BACK", "CHUP", "CHDOWN", "LEFT", "RIGHT", "UP", "DOWN", "OK", "MENU"] as const;
export type HardwareKey = (typeof HARDWARE_KEYS)[number];

/** What a button or key does. A plain string is a short-URL id (`TriggerAction('<id>')`). */
export type GuiAction = string | { trigger: string } | { screen: string; direction?: 1 | -1 } | { reload: true } | { popup: typeof POWER_POPUP_ID };
export type GuiActions = GuiAction | GuiAction[];

export interface KeyBinding {
  onPress?: GuiActions;
  onLongPress?: GuiActions;
  onRelease?: GuiActions;
}
export type KeyBindings = Partial<Record<HardwareKey, KeyBinding>>;

export type GuiFont = "small" | "normal" | "normallight" | "large" | "largelight" | "xlargelight";

export interface GuiTextView {
  type: "textView";
  text: string;
  font?: GuiFont;
  /** Row height in pixels (default 40). */
  height?: number;
}

export interface GuiButton {
  type: "button";
  text: string;
  onClick?: GuiActions;
  onLongPress?: GuiActions;
  /** Cell height in pixels (default 110). */
  height?: number;
}

export type GuiElement = GuiTextView | GuiButton;

export interface GuiScreen {
  /** `[A-Za-z0-9_-]+`, unique. */
  id: string;
  /** Rendered as a centred textView at the top. */
  title?: string;
  /** Buttons per row (default 2). */
  columns?: number;
  elements: GuiElement[];
  /** Hardware key overrides for this screen (win over `GuiConfig.keys`). */
  keys?: KeyBindings;
}

export interface GuiConfig {
  /** Decimal digits. Default: derived from the generated gui, so any change makes the remote reload. */
  projectId?: string;
  /** appConfig `neeolink`: commands over 6LoWPAN. Default false. */
  neeolink?: boolean;
  /** appConfig `powerSaveTimeout` (docs/HARDWARE.md 3.6). Default 30. */
  powerSaveTimeout?: number;
  /**
   * guidata `tr2version`: must equal the firmware version the remote runs, or it starts an
   * upgrade. Never guessed: either this value or `<v>` of NEEO_TR2_DIR/neeo.xml (`resolveTr2Version`).
   */
  tr2version?: string;
  /** guidata `brainHostname` (lower-case `neeo-xxxxxxxx`). */
  brainHostname?: string;
  /** First screen (default: the first one). */
  startScreen?: string;
  screens: GuiScreen[];
  /** Short-URL id -> target path the command hook resolves (`ShortUrlTable`). Every id used by a button or key must be here. */
  actions: Record<string, string>;
  /** Hardware key overrides for every screen. */
  keys?: KeyBindings;
  /** Add the built-in settings screen (RELOAD) behind the MENU key (default true). */
  settingsScreen?: boolean;
}

export const DEFAULT_POWER_SAVE_TIMEOUT = 30;
export const MAX_GUI_XML_BYTES = 65535;
export const SETTINGS_SCREEN_ID = "settings";
export const POWER_POPUP_ID = "PowerOffConfirm";

const ID = /^[A-Za-z0-9_-]{1,64}$/;
const SCREEN_W = 480;
const SCREEN_H = 800;
const HEADER_H = 30;
const MARGIN = 20;
const GAP = 20;
const WHITE = "#FFFFFFFF";
const FRAME = "#FF555555";
const ACTIVE = "#FF8F8F8F";

/** Physical key codes of the remote (the remote reports them; they are not ours to choose). */
const KEYPAD: Record<HardwareKey, { code: string; longPressDelay?: number; repeat?: number }> = {
  MUTE: { code: "#0004" },
  HOME: { code: "#0002" },
  POWER: { code: "#0001", longPressDelay: 2000 },
  VOLUP: { code: "#0020", longPressDelay: 400, repeat: 80 },
  VOLDOWN: { code: "#2000", longPressDelay: 400, repeat: 80 },
  BACK: { code: "#0010" },
  CHUP: { code: "#0008", repeat: 80 },
  CHDOWN: { code: "#0800", repeat: 80 },
  LEFT: { code: "#0200", repeat: 80 },
  RIGHT: { code: "#0080", repeat: 80 },
  UP: { code: "#0040", repeat: 80 },
  DOWN: { code: "#0400", repeat: 80 },
  OK: { code: "#0100" },
  MENU: { code: "#1000" },
};

/**
 * Font names the remote's firmware knows, with the TTF file and pixel size each maps to. These
 * are interoperability values (the files live in the remote), listed here in our own table form.
 */
const FONT_TABLE: ReadonlyArray<readonly [GuiFont, number, string]> = [
  ["small", 16, "fontlight.ttf"],
  ["normal", 23, "fontbold.ttf"],
  ["normallight", 23, "fontlight.ttf"],
  ["large", 32, "fontbold.ttf"],
  ["largelight", 32, "fontlight.ttf"],
  ["xlargelight", 54, "fontlight.ttf"],
];
const FONTS: Record<string, true> = Object.fromEntries(FONT_TABLE.map(([n]) => [n, true]));

export class GuiConfigError extends Error {}

/**
 * Escapes text for an XML attribute or text node: `& < > " '`. The apostrophe becomes the numeric
 * `&#39;` (what the stock Brain's mustache renders), which every XML parser decodes. Text is
 * made ASCII first (the remote's parser is ASCII only), so transliterated quotes are escaped too.
 */
export function escapeXml(s: string): string {
  return toAscii(s)
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "") // not allowed in XML 1.0
    .replace(/[\t\r\n]+/g, " ")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** Action attributes hold only expressions built from validated ids, so the `'` stays literal (as in the stock documents). */
const ACTION_ATTRS = new Set(["onClick", "onPress", "onLongPress", "onRelease", "onSlideToLeft", "onSlideToRight"]);

const attrs = (pairs: Array<[string, string | number | undefined]>) =>
  pairs
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => {
      const val = String(v);
      if (ACTION_ATTRS.has(k)) {
        if (/["<>&\s]/.test(val.replace(/\(\)|,/g, ""))) throw new GuiConfigError(`gui config: unsafe action expression ${JSON.stringify(val)}`);
        return ` ${k}="${val}"`;
      }
      return ` ${k}="${escapeXml(val)}"`;
    })
    .join("");

// ---- validation -----------------------------------------------------------------------

function listActions(a: GuiActions | undefined): GuiAction[] {
  return a === undefined ? [] : Array.isArray(a) ? a : [a];
}

function triggerIdOf(a: GuiAction): string | undefined {
  if (typeof a === "string") return a;
  return "trigger" in a ? a.trigger : undefined;
}

/** All short-URL ids a config uses (buttons and keys). */
export function usedActionIds(cfg: GuiConfig): string[] {
  const out = new Set<string>();
  const add = (a: GuiActions | undefined) => listActions(a).forEach((x) => { const id = triggerIdOf(x); if (id !== undefined) out.add(id); });
  const addKeys = (k: KeyBindings | undefined) => Object.values(k ?? {}).forEach((b) => [b?.onPress, b?.onLongPress, b?.onRelease].forEach(add));
  addKeys(cfg.keys);
  for (const s of cfg.screens) {
    addKeys(s.keys);
    for (const e of s.elements) if (e.type === "button") { add(e.onClick); add(e.onLongPress); }
  }
  return [...out];
}

/** Throws `GuiConfigError` for anything that would produce a document the remote misreads. */
export function validateGuiConfig(cfg: GuiConfig): void {
  const bad = (m: string): never => {
    throw new GuiConfigError(`gui config: ${m}`);
  };
  if (!cfg || !Array.isArray(cfg.screens) || cfg.screens.length === 0) bad("at least one screen is required");
  if (cfg.actions === null || typeof cfg.actions !== "object") bad('"actions" (short id -> target) is required');
  if (cfg.projectId !== undefined && !/^[0-9]{1,15}$/.test(cfg.projectId)) bad("projectId must be 1-15 decimal digits");
  if (cfg.powerSaveTimeout !== undefined && !(Number.isInteger(cfg.powerSaveTimeout) && cfg.powerSaveTimeout > 0 && cfg.powerSaveTimeout <= 86400)) {
    bad("powerSaveTimeout must be a positive integer (seconds, <= 86400)");
  }
  if (cfg.tr2version !== undefined && !/^[0-9A-Za-z.\-]{1,32}$/.test(cfg.tr2version)) bad("tr2version has unexpected characters");
  if (cfg.brainHostname !== undefined && !/^[A-Za-z0-9-]{1,63}$/.test(cfg.brainHostname)) bad("brainHostname has unexpected characters");

  const screenIds = new Set<string>();
  const settings = cfg.settingsScreen !== false;
  for (const s of cfg.screens) {
    if (!ID.test(s.id ?? "")) bad(`screen id ${JSON.stringify(s.id)} must match ${ID}`);
    if (screenIds.has(s.id)) bad(`duplicate screen id "${s.id}"`);
    if ((settings && s.id === SETTINGS_SCREEN_ID) || s.id === POWER_POPUP_ID) bad(`screen id "${s.id}" is reserved`);
    screenIds.add(s.id);
    if (s.columns !== undefined && !(Number.isInteger(s.columns) && s.columns >= 1 && s.columns <= 3)) bad(`screen "${s.id}": columns must be 1..3`);
  }
  if (cfg.startScreen !== undefined && !screenIds.has(cfg.startScreen)) bad(`startScreen "${cfg.startScreen}" is not a screen`);

  for (const id of Object.keys(cfg.actions)) {
    if (!ID.test(id)) bad(`action id ${JSON.stringify(id)} must match ${ID}`);
    if (typeof cfg.actions[id] !== "string" || cfg.actions[id] === "") bad(`action "${id}" needs a target string`);
  }
  for (const id of usedActionIds(cfg)) {
    if (!ID.test(id)) bad(`action id ${JSON.stringify(id)} must match ${ID}`);
    if (!(id in cfg.actions)) bad(`action "${id}" is used but not defined in "actions"`);
  }

  const checkActions = (a: GuiActions | undefined, where: string) => {
    for (const x of listActions(a)) {
      if (typeof x === "object" && "popup" in x && x.popup !== POWER_POPUP_ID) bad(`${where}: unknown popup "${x.popup}"`);
      if (typeof x === "object" && "screen" in x && !screenIds.has(x.screen) && !(settings && x.screen === SETTINGS_SCREEN_ID)) {
        bad(`${where}: unknown screen "${x.screen}"`);
      }
    }
  };
  const checkKeys = (k: KeyBindings | undefined, where: string) => {
    for (const [key, b] of Object.entries(k ?? {})) {
      if (!(HARDWARE_KEYS as readonly string[]).includes(key)) bad(`${where}: unknown hardware key "${key}"`);
      for (const f of ["onPress", "onLongPress", "onRelease"] as const) checkActions(b?.[f], `${where} key ${key}`);
    }
  };
  checkKeys(cfg.keys, "keys");
  for (const s of cfg.screens) {
    checkKeys(s.keys, `screen "${s.id}"`);
    for (const e of s.elements) {
      if (e.type !== "button" && e.type !== "textView") bad(`screen "${s.id}": unknown element type ${JSON.stringify((e as { type: string }).type)}`);
      if (typeof e.text !== "string") bad(`screen "${s.id}": every element needs "text"`);
      if (e.type === "textView" && e.font !== undefined && !(e.font in FONTS)) bad(`screen "${s.id}": unknown font "${e.font}"`);
      if (e.type === "button") {
        checkActions(e.onClick, `screen "${s.id}" button "${e.text}"`);
        checkActions(e.onLongPress, `screen "${s.id}" button "${e.text}"`);
      }
    }
  }
}

/** The short-URL table that goes with a config (id -> target). */
export function shortUrlsFromConfig(cfg: GuiConfig): ShortUrlTable {
  return new ShortUrlTable(cfg.actions);
}

// ---- rendering ------------------------------------------------------------------------

function expr(a: GuiAction): string {
  if (typeof a === "string") return `TriggerAction('${a}')`;
  if ("trigger" in a) return `TriggerAction('${a.trigger}')`;
  if ("screen" in a) return `ChangeScreen('${a.screen}',${a.direction ?? 1})`;
  if ("popup" in a) return `ShowPopup('${a.popup}')`;
  return "ReloadGUI()";
}

const exprs = (a: GuiActions | undefined): string | undefined => {
  const l = listActions(a);
  return l.length ? l.map(expr).join(";") : undefined;
};

function renderKeys(bindings: KeyBindings): string {
  return HARDWARE_KEYS.filter((k) => bindings[k]).map((k) => {
    const b = bindings[k]!;
    return `<key${attrs([["id", k], ["onPress", exprs(b.onPress)], ["onLongPress", exprs(b.onLongPress)], ["onRelease", exprs(b.onRelease)]])}/>`;
  }).join("");
}

function renderElements(s: GuiScreen): string {
  let out = "";
  let y = HEADER_H + GAP;
  if (s.title) {
    out += `<textView${attrs([["x", 0], ["y", y], ["width", SCREEN_W], ["height", 50], ["font", "largelight"], ["alignment", "Center"], ["textColor", WHITE], ["text", s.title]])}/>`;
    y += 50 + GAP;
  }
  const cols = s.columns ?? 2;
  const cellW = Math.floor((SCREEN_W - 2 * MARGIN - GAP * (cols - 1)) / cols);
  let col = 0;
  let rowH = 0;
  const endRow = () => {
    if (col > 0) y += rowH + GAP;
    col = 0;
    rowH = 0;
  };
  for (const e of s.elements) {
    if (e.type === "textView") {
      endRow();
      const h = e.height ?? 40;
      out += `<textView${attrs([["x", 0], ["y", y], ["width", SCREEN_W], ["height", h], ["font", e.font ?? "normal"], ["alignment", "Center"], ["textColor", WHITE], ["text", e.text]])}/>`;
      y += h + GAP;
      continue;
    }
    const h = e.height ?? 110;
    rowH = Math.max(rowH, h);
    out += `<button${attrs([
      ["x", MARGIN + col * (cellW + GAP)], ["y", y], ["width", cellW], ["height", h],
      ["onClick", exprs(e.onClick)], ["onLongPress", exprs(e.onLongPress)],
      ["frameColor", FRAME], ["font", "normal"], ["text", e.text], ["textColor", WHITE], ["activeTextColor", ACTIVE],
    ])}/>`;
    if (++col === cols) endRow();
  }
  endRow();
  if (y > SCREEN_H) throw new GuiConfigError(`gui config: screen "${s.id}" does not fit (${y} > ${SCREEN_H} px); use fewer elements or more columns`);
  return out;
}

function renderScreen(cfg: GuiConfig, s: GuiScreen, index: number, start: string): string {
  const n = cfg.screens.length;
  const settings = cfg.settingsScreen !== false;
  const keys: KeyBindings = {
    HOME: { onPress: { screen: start, direction: -1 } },
    POWER: { onLongPress: { popup: POWER_POPUP_ID } },
    ...(settings ? { MENU: { onPress: { screen: SETTINGS_SCREEN_ID } } } : {}),
    ...cfg.keys,
    ...s.keys,
  };
  const keyXml = renderKeys(keys);
  const prev = cfg.screens[index - 1];
  const next = cfg.screens[index + 1];
  const open = `<screen${attrs([
    ["type", "Custom"], ["id", s.id],
    ["collection", n > 1 ? `${index + 1}/${n}` : undefined],
    ["onSlideToLeft", next ? `ChangeScreen('${next.id}',1)` : undefined],
    ["onSlideToRight", prev ? `ChangeScreen('${prev.id}',-1)` : undefined],
  ])}>`;
  return `${open}<header height="${HEADER_H}"/>${keyXml}${renderElements(s)}</screen>`;
}

function renderSettings(start: string): string {
  const back = `ChangeScreen('${start}',-1)`;
  const t = (text: string, y: number) => `<textView${attrs([["x", 0], ["y", y], ["width", SCREEN_W], ["height", 50], ["font", "largelight"], ["alignment", "Center"], ["textColor", WHITE], ["text", text]])}/>`;
  const b = (text: string, y: number, onClick: string) =>
    `<button${attrs([["x", MARGIN], ["y", y], ["width", SCREEN_W - 2 * MARGIN], ["height", 90], ["onClick", onClick], ["frameColor", FRAME], ["font", "normal"], ["text", text], ["textColor", WHITE], ["activeTextColor", ACTIVE]])}/>`;
  return (
    `<screen type="Custom" id="${SETTINGS_SCREEN_ID}"><header height="${HEADER_H}"/>` +
    `<key id="HOME" onPress="${back}"/><key id="BACK" onPress="${back}"/><key id="POWER" onLongPress="ShowPopup('${POWER_POPUP_ID}')"/>` +
    t("Settings", HEADER_H + GAP) + b("RELOAD", 130, "ReloadGUI()") + b("BACK", 240, back) +
    `</screen>`
  );
}

function renderPowerPopup(): string {
  const b = (text: string, y: number, onClick: string) =>
    `<button${attrs([["x", 140], ["y", y], ["width", 200], ["height", 110], ["onClick", onClick], ["backgroundColor", "#FF000000"], ["frameColor", FRAME], ["font", "normal"], ["alignment", "Center"], ["text", text], ["textColor", WHITE], ["activeTextColor", ACTIVE]])}/>`;
  return (
    `<popupStyle${attrs([["id", POWER_POPUP_ID], ["x", 0], ["y", 0], ["width", SCREEN_W], ["height", SCREEN_H], ["backgroundColor", "#FF000000"], ["locked", "true"]])}>` +
    b("Power off", 180, "PowerOff(0)") + b("Restart", 330, "PowerOff(1)") + b("Cancel", 480, "HidePopup()") +
    `</popupStyle>`
  );
}

const KEYPAD_XML =
  "<keypadMapping>" +
  HARDWARE_KEYS.map((k) => `<key${attrs([["id", k], ["code", KEYPAD[k].code], ["longPressDelay", KEYPAD[k].longPressDelay], ["repeat", KEYPAD[k].repeat]])}/>`).join("") +
  "</keypadMapping>";

const HEADER_XML =
  `<header height="${HEADER_H}" backgroundColor="#FF000000">` +
  `<image id="Battery" contentId="batteryicon_set.png" x="19" y="7" activeFrame="[[tr2.battery_state]]"/>` +
  `<textView id="BatteryText" font="small" alignment="Left" x="64" y="5" width="60" height="20" textColor="${WHITE}" text="[[tr2.battery_percentage]]"/>` +
  `<image id="6Low" contentId="6lowpanIcon.png" x="392" y="6" hidden="[[tr2.6lowpan_icon_hidden]]" activeFrame="[[tr2.6lowpan_rssi_state]]"/>` +
  `<image id="Wifi" contentId="wifiIcon.png" x="439" y="6" hidden="[[tr2.wifi_icon_hidden]]" activeFrame="[[tr2.wifi_rssi_state]]"/>` +
  `</header>`;

const FONTS_XML = `<font-styles>${FONT_TABLE.map(([name, size, file]) => `<font-style${attrs([["size", size], ["file", file], ["name", name]])}/>`).join("")}</font-styles>`;

function guiConfigXml(start: string): string {
  return `<guiConfig${attrs([
    ["volumePopupTimeout", 2000], ["touchRegionModificator", 15], ["dotColor", "#B0AFAFAF"], ["dotActiveColor", "#B0FFFFFF"],
    ["dotDistance", 20], ["dotRadius", 6], ["dotYPos", 780], ["listDampingFactor", 400], ["listAccelerationFactor", 0.55], ["startScreenId", start],
  ])}/>`;
}

/** The body of the doc without projectId in appConfig (the id is derived from it). */
function guiBody(cfg: GuiConfig): { before: string; after: string } {
  const start = cfg.startScreen ?? cfg.screens[0]!.id;
  const screens = cfg.screens.map((s, i) => renderScreen(cfg, s, i, start)).join("");
  const settings = cfg.settingsScreen !== false ? renderSettings(start) : "";
  return {
    before: `<doc>${KEYPAD_XML}${HEADER_XML}${guiConfigXml(start)}`,
    after: `${FONTS_XML}${renderPowerPopup()}${screens}${settings}</doc>`,
  };
}

function appConfigXml(cfg: GuiConfig, projectId: string): string {
  return `<appConfig${attrs([["projectId", projectId], ["powerSaveTimeout", cfg.powerSaveTimeout ?? DEFAULT_POWER_SAVE_TIMEOUT], ["neeolink", cfg.neeolink ? "true" : "false"]])}/>`;
}

/**
 * projectId of a config: `cfg.projectId` or, by default, 13 digits derived from the generated
 * document (so editing the config changes it and the remote reloads, like cp6's change timestamp).
 */
export function resolveProjectId(cfg: GuiConfig): string {
  if (cfg.projectId !== undefined) return cfg.projectId;
  validateGuiConfig(cfg);
  const { before, after } = guiBody(cfg);
  const h = Bun.hash.xxHash64(`${before}${appConfigXml(cfg, "0")}${after}`) % 9_000_000_000_000n;
  return String(h + 1_000_000_000_000n);
}

/** The `gui_xml` document. */
export function buildGuiXml(cfg: GuiConfig): string {
  validateGuiConfig(cfg);
  const { before, after } = guiBody(cfg);
  const xml = `${before}${appConfigXml(cfg, resolveProjectId(cfg))}${after}`;
  // The CoAP fallback (6LoWPAN) carries at most 65535 bytes (docs/HARDWARE.md 3.3). The output is ASCII.
  if (xml.length > MAX_GUI_XML_BYTES) {
    throw new GuiConfigError(`gui config: generated gui_xml is ${xml.length} bytes, over the ${MAX_GUI_XML_BYTES} byte limit; use fewer screens or elements`);
  }
  return xml;
}

/**
 * The `guidata_xml` document: the version check the remote runs after each wake-up. Throws
 * without a tr2version (config value, see `resolveTr2Version`) or a brainHostname: both are
 * compared by the remote and a wrong guess starts a firmware upgrade or rewrites its config.
 */
export function buildGuiDataXml(cfg: GuiConfig, opts: { brainHostname?: string } = {}): string {
  validateGuiConfig(cfg);
  if (cfg.tr2version === undefined) throw new GuiConfigError("gui config: tr2version is not set (use resolveTr2Version)");
  const host = opts.brainHostname ?? cfg.brainHostname;
  if (host === undefined) throw new GuiConfigError("gui config: brainHostname is not set");
  return `<update><version${attrs([["tr2version", cfg.tr2version], ["projectId", resolveProjectId(cfg)], ["brainHostname", host.toLowerCase()]])}></version></update>`;
}

// ---- default config and loading -------------------------------------------------------

/**
 * PLACEHOLDER screen: one "Home Assistant" screen whose buttons point at made-up targets.
 * Nothing is wired to Home Assistant yet (the `onCommand` hook in server.ts is empty), so
 * pressing a button only logs the command. Replace it with NEEO_GUI_CONFIG.
 */
export function defaultGuiConfig(): GuiConfig {
  return {
    screens: [
      {
        id: "home",
        title: "Home Assistant",
        elements: [
          { type: "textView", text: "PLACEHOLDER: buttons only log", font: "small" },
          { type: "button", text: "Light on", onClick: "ha-light-on" },
          { type: "button", text: "Light off", onClick: "ha-light-off" },
          { type: "button", text: "Scene movie", onClick: "ha-scene-movie" },
          { type: "button", text: "Scene off", onClick: "ha-scene-off" },
        ],
        keys: {
          VOLUP: { onPress: "ha-vol-up" },
          VOLDOWN: { onPress: "ha-vol-down" },
          MUTE: { onPress: "ha-mute" },
        },
      },
    ],
    actions: {
      "ha-light-on": "ha/placeholder/light/on",
      "ha-light-off": "ha/placeholder/light/off",
      "ha-scene-movie": "ha/placeholder/scene/movie",
      "ha-scene-off": "ha/placeholder/scene/off",
      "ha-vol-up": "ha/placeholder/volume/up",
      "ha-vol-down": "ha/placeholder/volume/down",
      "ha-mute": "ha/placeholder/volume/mute",
    },
  };
}

/** Reads a GuiConfig from a JSON file and validates it. */
export function loadGuiConfig(path: string): GuiConfig {
  const cfg = JSON.parse(readFileSync(path, "utf8")) as GuiConfig;
  validateGuiConfig(cfg);
  return cfg;
}

/** Reads `<v>` from a neeo.xml (the firmware version the remote should be on). */
export function tr2VersionFromManifest(neeoXml: string): string | undefined {
  const v = /<v>([^<]+)<\/v>/.exec(neeoXml)?.[1]?.trim();
  return v && /^[0-9A-Za-z.\-]{1,32}$/.test(v) ? v : undefined;
}

/**
 * The tr2version to serve: an explicit `cfg.tr2version`, else `<v>` of `<tr2Dir>/neeo.xml`.
 * Never a default: with neither (no dir, missing, unreadable or unparsable file) it throws.
 */
export function resolveTr2Version(cfg: GuiConfig, tr2Dir: string | undefined): string {
  if (cfg.tr2version !== undefined) return cfg.tr2version;
  if (!tr2Dir) throw new GuiConfigError("gui config: no tr2version. Set \"tr2version\" in the config or NEEO_TR2_DIR (a copy of the Brain's /opt/tr2 with neeo.xml); it must equal the firmware the remote runs");
  const file = join(tr2Dir, "neeo.xml");
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (e) {
    throw new GuiConfigError(`gui config: cannot read ${file} for tr2version: ${(e as Error).message}`);
  }
  const v = tr2VersionFromManifest(text);
  if (!v) throw new GuiConfigError(`gui config: no usable <v> version in ${file}`);
  return v;
}

/** Mixed captured/generated documents have different projectIds and make the remote reload forever. */
export function assertNotMixed(guiFile: string | undefined, guidataFile: string | undefined): void {
  if (!guiFile !== !guidataFile) {
    throw new GuiConfigError("NEEO_GUI_XML and NEEO_GUIDATA_XML: only one is set while the generator is enabled; the projectId of a captured and a generated document differ. Set both or neither.");
  }
}
