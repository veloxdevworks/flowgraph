/**
 * A small XML reader, enough for JUnit reports: elements, attributes, text, CDATA, comments,
 * processing instructions, a DOCTYPE and the five predefined entities plus numeric references.
 * It does not resolve external entities or namespaces, and never fetches anything.
 */

import { ReportParseError } from "./types.js";

export interface XmlElement {
  name: string;
  attrs: Record<string, string>;
  children: XmlElement[];
  /** Text directly inside the element (CDATA included), in document order, not trimmed. */
  text: string;
}

const ENTITIES: Record<string, string> = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" };

export function decodeEntities(text: string): string {
  if (!text.includes("&")) return text;
  return text.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[A-Za-z]+);/g, (whole, ref: string) => {
    if (ref.startsWith("#x")) return safeCodePoint(parseInt(ref.slice(2), 16), whole);
    if (ref.startsWith("#")) return safeCodePoint(parseInt(ref.slice(1), 10), whole);
    return ENTITIES[ref] ?? whole;
  });
}

function safeCodePoint(code: number, fallback: string): string {
  if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return fallback;
  try {
    return String.fromCodePoint(code);
  } catch {
    return fallback;
  }
}

const MAX_DEPTH = 256;

/** Parse a document and return its root element. Throws {@link ReportParseError}. */
export function parseXml(source: string): XmlElement {
  const text = source.charCodeAt(0) === 0xfeff ? source.slice(1) : source;
  const stack: XmlElement[] = [];
  let root: XmlElement | undefined;
  let i = 0;
  const fail = (why: string): never => {
    const line = text.slice(0, i).split("\n").length;
    throw new ReportParseError(`invalid XML at line ${line}: ${why}`);
  };

  while (i < text.length) {
    const lt = text.indexOf("<", i);
    const chunkEnd = lt === -1 ? text.length : lt;
    if (chunkEnd > i) {
      const chunk = text.slice(i, chunkEnd);
      const top = stack[stack.length - 1];
      if (top) top.text += decodeEntities(chunk);
      else if (chunk.trim() !== "") fail("text outside the root element");
    }
    if (lt === -1) break;
    i = lt;

    if (text.startsWith("<!--", i)) {
      const end = text.indexOf("-->", i + 4);
      if (end === -1) fail("unterminated comment");
      i = end + 3;
    } else if (text.startsWith("<![CDATA[", i)) {
      const end = text.indexOf("]]>", i + 9);
      if (end === -1) fail("unterminated CDATA section");
      const top = stack[stack.length - 1];
      if (!top) fail("CDATA outside the root element");
      else top.text += text.slice(i + 9, end);
      i = end + 3;
    } else if (text.startsWith("<?", i)) {
      const end = text.indexOf("?>", i + 2);
      if (end === -1) fail("unterminated processing instruction");
      i = end + 2;
    } else if (text.startsWith("<!", i)) {
      // DOCTYPE, possibly with an internal subset in [...]. Skipped, never expanded.
      let depth = 0;
      let j = i + 2;
      for (; j < text.length; j++) {
        const c = text[j];
        if (c === "[") depth++;
        else if (c === "]") depth--;
        else if (c === ">" && depth <= 0) break;
      }
      if (j >= text.length) fail("unterminated declaration");
      i = j + 1;
    } else if (text.startsWith("</", i)) {
      const end = text.indexOf(">", i);
      if (end === -1) fail("unterminated closing tag");
      const name = text.slice(i + 2, end).trim();
      const open = stack.pop();
      if (!open) fail(`unexpected closing tag </${name}>`);
      else if (open.name !== name) fail(`closing tag </${name}> does not match <${open.name}>`);
      i = end + 1;
    } else {
      const { element, selfClosing, next } = readOpenTag(text, i, fail);
      const parent = stack[stack.length - 1];
      if (parent) parent.children.push(element);
      else if (root) fail("more than one root element");
      else root = element;
      if (!selfClosing) {
        if (stack.length >= MAX_DEPTH) fail("elements are nested too deeply");
        stack.push(element);
      }
      i = next;
    }
  }
  if (stack.length > 0) fail(`element <${stack[stack.length - 1]!.name}> is never closed`);
  if (!root) throw new ReportParseError("invalid XML: no root element");
  return root;
}

function readOpenTag(
  text: string,
  start: number,
  fail: (why: string) => never,
): { element: XmlElement; selfClosing: boolean; next: number } {
  let i = start + 1;
  const nameStart = i;
  while (i < text.length && !/[\s/>]/.test(text[i]!)) i++;
  const name = text.slice(nameStart, i);
  if (!name) fail("a tag has no name");
  const attrs: Record<string, string> = {};
  for (;;) {
    while (i < text.length && /\s/.test(text[i]!)) i++;
    if (i >= text.length) fail(`tag <${name}> is never closed`);
    const c = text[i];
    if (c === ">") return { element: { name, attrs, children: [], text: "" }, selfClosing: false, next: i + 1 };
    if (c === "/") {
      if (text[i + 1] !== ">") fail(`stray "/" in tag <${name}>`);
      return { element: { name, attrs, children: [], text: "" }, selfClosing: true, next: i + 2 };
    }
    const attrStart = i;
    while (i < text.length && !/[\s=/>]/.test(text[i]!)) i++;
    const attrName = text.slice(attrStart, i);
    if (!attrName) fail(`bad attribute in tag <${name}>`);
    while (i < text.length && /\s/.test(text[i]!)) i++;
    if (text[i] !== "=") fail(`attribute "${attrName}" has no value`);
    i++;
    while (i < text.length && /\s/.test(text[i]!)) i++;
    const quote = text[i];
    if (quote !== '"' && quote !== "'") fail(`attribute "${attrName}" value is not quoted`);
    const end = text.indexOf(quote!, i + 1);
    if (end === -1) fail(`attribute "${attrName}" value is never closed`);
    attrs[attrName] = decodeEntities(text.slice(i + 1, end));
    i = end + 1;
  }
}

/** Every element named `name` under `el` (not `el` itself), in document order. */
export function descendants(el: XmlElement, name: string): XmlElement[] {
  const out: XmlElement[] = [];
  const walk = (node: XmlElement): void => {
    for (const child of node.children) {
      if (child.name === name) out.push(child);
      walk(child);
    }
  };
  walk(el);
  return out;
}
