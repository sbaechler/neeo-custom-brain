// A tiny strict XML reader for tests and for the gui_xml reference comparison. It understands
// elements, attributes, text, comments, the five predefined entities and numeric character
// references, and rejects anything the remote's tinyxml2 would also reject (raw "<" or "&" in
// values, mismatched or unclosed tags, duplicate attributes, several roots, trailing text).
// It is not a general-purpose parser: no DTDs, namespaces, CDATA or processing instructions.

export interface XmlElement {
  name: string;
  attrs: Record<string, string>;
  children: XmlElement[];
  /** Concatenated text directly inside the element (entities decoded). */
  text: string;
}

const NAMED: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

export function decodeEntities(s: string, where = "text"): string {
  return s.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[A-Za-z]+);/g, (_m, ent: string) => {
    if (ent.startsWith("#x")) return String.fromCodePoint(parseInt(ent.slice(2), 16));
    if (ent.startsWith("#")) return String.fromCodePoint(parseInt(ent.slice(1), 10));
    const v = NAMED[ent];
    if (v === undefined) throw new Error(`unknown entity &${ent}; in ${where}`);
    return v;
  });
}

function assertNoRawSpecials(raw: string, where: string, forbidLt: boolean) {
  if (forbidLt && raw.includes("<")) throw new Error(`raw "<" in ${where}`);
  // any "&" must start an entity (decodeEntities then validates it)
  if (/&(?!(#x[0-9a-fA-F]+|#[0-9]+|[A-Za-z]+);)/.test(raw)) throw new Error(`raw "&" in ${where}`);
}

const NAME = "[A-Za-z_][A-Za-z0-9_.:-]*";

export function parseXml(src: string): XmlElement {
  let i = 0;
  const stack: XmlElement[] = [];
  const state: { root?: XmlElement } = {};

  const fail = (msg: string): never => {
    throw new Error(`XML error at ${i}: ${msg}`);
  };

  while (i < src.length) {
    if (src[i] !== "<") {
      const end = src.indexOf("<", i);
      const raw = src.slice(i, end < 0 ? src.length : end);
      const top = stack[stack.length - 1];
      if (!top) {
        if (raw.trim() !== "") fail("text outside the root element");
      } else {
        assertNoRawSpecials(raw, "text", false);
        top.text += decodeEntities(raw);
      }
      i = end < 0 ? src.length : end;
      continue;
    }
    if (src.startsWith("<!--", i)) {
      const end = src.indexOf("-->", i + 4);
      if (end < 0) fail("unterminated comment");
      i = end + 3;
      continue;
    }
    if (src.startsWith("</", i)) {
      const m = new RegExp(`^</(${NAME})\\s*>`).exec(src.slice(i));
      if (!m) fail("malformed end tag");
      const top = stack.pop();
      if (!top || top.name !== m![1]) fail(`end tag </${m![1]}> does not match <${top?.name}>`);
      i += m![0].length;
      continue;
    }
    // start tag
    const nm = new RegExp(`^<(${NAME})`).exec(src.slice(i));
    if (!nm) fail("malformed start tag");
    const el: XmlElement = { name: nm![1]!, attrs: {}, children: [], text: "" };
    i += nm![0].length;
    for (;;) {
      const ws = /^\s*/.exec(src.slice(i))![0];
      i += ws.length;
      if (src.startsWith("/>", i)) {
        i += 2;
        closeOrAttach(el, false);
        break;
      }
      if (src[i] === ">") {
        i += 1;
        closeOrAttach(el, true);
        break;
      }
      if (ws === "") fail("attributes must be separated by whitespace");
      const am = new RegExp(`^(${NAME})\\s*=\\s*("([^"]*)"|'([^']*)')`).exec(src.slice(i));
      if (!am) fail(`malformed attribute in <${el.name}>`);
      const key = am![1]!;
      if (key in el.attrs) fail(`duplicate attribute ${key} in <${el.name}>`);
      const raw = am![3] ?? am![4] ?? "";
      assertNoRawSpecials(raw, `attribute ${key}`, true);
      el.attrs[key] = decodeEntities(raw, `attribute ${key}`);
      i += am![0].length;
    }
  }

  function closeOrAttach(el: XmlElement, open: boolean) {
    const parent = stack[stack.length - 1];
    if (parent) parent.children.push(el);
    else if (state.root) throw new Error("XML error: more than one root element");
    else state.root = el;
    if (open) stack.push(el);
  }

  if (stack.length) throw new Error(`XML error: <${stack[stack.length - 1]!.name}> is not closed`);
  if (!state.root) throw new Error("XML error: no root element");
  return state.root;
}

/** Depth-first list of all elements (including the given one). */
export function allElements(el: XmlElement): XmlElement[] {
  return [el, ...el.children.flatMap(allElements)];
}
