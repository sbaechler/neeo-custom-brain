// Test helper: compares the structure of a generated gui_xml with the stock Brain's, but ONLY when
// the stock templates exist locally (`re/` holds proprietary files pulled from the user's own
// Brain, is gitignored and is absent in a fresh clone). Nothing from them is copied or stored: the
// templates are read, rendered with placeholders stripped, reduced to element and attribute NAMES
// and compared. Not imported by the server.
import { existsSync, readdirSync, readFileSync } from "fs";
import { join } from "path";
import { parseXml, allElements, type XmlElement } from "./xml-lite.ts";

export const STOCK_TR2_DIR = join(import.meta.dir, "..", "re", "brain", "opt", "cp6", "filerepo", "tr2");

export const stockTemplatesAvailable = (dir = STOCK_TR2_DIR) => existsSync(join(dir, "gui.tpl.xml")) && existsSync(join(dir, "gui", "config.tpl.xml"));

const read = (dir: string, rel: string) => (existsSync(join(dir, rel)) ? readFileSync(join(dir, rel), "utf8") : "");

/** Strips mustache syntax so the template parses as XML (structure only, values are dummies). */
export function stripMustache(t: string): string {
  return t
    .replace(/\{\{!.*?\}\}/gs, "")
    .replace(/\{\{#(\w[\w.]*)\}\}([^<={]*)\{\{\/\1\}\}/g, "") // inline helpers like {{#icon}}Menu{{/icon}}
    .replace(/\{\{\{[^}]*\}\}\}/g, "")
    .replace(/\{\{[#^\/][^}]*\}\}/g, "")
    .replace(/\{\{([^}]*)\}\}/g, (_m, name: string) => name.trim());
}

/** The stock gui_xml document, rendered with dummy values (one home screen, no rooms, no scenarios). */
export function renderStockGuiDoc(dir = STOCK_TR2_DIR): XmlElement {
  const popups = existsSync(join(dir, "gui", "popups"))
    ? readdirSync(join(dir, "gui", "popups")).filter((f) => f.endsWith(".tpl.xml")).sort().map((f) => read(dir, `gui/popups/${f}`)).join("")
    : "";
  const parts: Record<string, string> = {
    keypad: read(dir, "gui/keypad.tpl.xml"),
    header: read(dir, "gui/header.tpl.xml"),
    config: read(dir, "gui/config.tpl.xml"),
    fonts: read(dir, "gui/fonts.tpl.xml"),
    popups,
    loading: read(dir, "gui/loading.tpl.xml"),
    home: read(dir, "gui/home-single-screen.tpl.xml"),
    settings: read(dir, "gui/settings.tpl.xml"),
    rooms: read(dir, "gui/room-single-screen.tpl.xml"),
    devices: read(dir, "gui/devices/directory-screen.tpl.xml"),
    scenarios: "",
  };
  const doc = read(dir, "gui.tpl.xml").replace(/\{\{\{(\w+)\}\}\}/g, (_m, k: string) => parts[k] ?? "");
  return parseXml(stripMustache(doc).trim());
}

/** The stock guidata_xml: the `<update>` template with the `version` partial. */
export function renderStockGuiDataDoc(dir = STOCK_TR2_DIR): XmlElement {
  const tpl = read(dir, "gui.tpl.data.xml").replace(/\{\{\{version\}\}\}/g, read(dir, "version.tpl.xml")).replace(/\{\{\{\w+\}\}\}/g, "");
  return parseXml(stripMustache(tpl).trim());
}

export interface Skeleton {
  root: string;
  /** direct child element name -> union of attribute names on those children */
  top: Map<string, Set<string>>;
  /** every element name in the document -> union of attribute names */
  all: Map<string, Set<string>>;
}

export function skeletonOf(root: XmlElement): Skeleton {
  const add = (m: Map<string, Set<string>>, e: XmlElement) => {
    const set = m.get(e.name) ?? new Set<string>();
    Object.keys(e.attrs).forEach((a) => set.add(a));
    m.set(e.name, set);
  };
  const top = new Map<string, Set<string>>();
  root.children.forEach((c) => add(top, c));
  const all = new Map<string, Set<string>>();
  allElements(root).forEach((e) => add(all, e));
  return { root: root.name, top, all };
}

const setDiff = (a: Set<string>, b: Set<string>) => [...a].filter((x) => !b.has(x)).sort();

/** Human-readable differences (empty = identical at this level of detail). */
export function diffSkeletons(ours: Skeleton, stock: Skeleton): string[] {
  const out: string[] = [];
  if (ours.root !== stock.root) out.push(`root element: ours <${ours.root}>, stock <${stock.root}>`);
  for (const [name, attrs] of stock.top) {
    const o = ours.top.get(name);
    if (!o) out.push(`top-level <${name}> only in stock`);
    else {
      const missing = setDiff(attrs, o);
      const extra = setDiff(o, attrs);
      if (missing.length) out.push(`<${name}> attributes only in stock: ${missing.join(", ")}`);
      if (extra.length) out.push(`<${name}> attributes only in ours: ${extra.join(", ")}`);
    }
  }
  for (const name of ours.top.keys()) if (!stock.top.has(name)) out.push(`top-level <${name}> only in ours`);
  for (const [name, attrs] of stock.all) {
    if (stock.top.has(name) || ours.top.has(name)) continue; // already compared at the top
    const o = ours.all.get(name);
    if (!o) out.push(`element <${name}> (nested) only in stock`);
    else {
      const missing = setDiff(attrs, o);
      const extra = setDiff(o, attrs);
      if (missing.length) out.push(`<${name}> (nested) attributes only in stock: ${missing.join(", ")}`);
      if (extra.length) out.push(`<${name}> (nested) attributes only in ours: ${extra.join(", ")}`);
    }
  }
  for (const name of ours.all.keys()) if (!stock.all.has(name) && !stock.top.has(name) && !ours.top.has(name)) out.push(`element <${name}> (nested) only in ours`);
  return out;
}
