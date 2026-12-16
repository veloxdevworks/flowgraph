import { describe, expect, it } from "vitest";
import { decodeEntities, descendants, parseXml } from "./xml.js";
import { ReportParseError } from "./types.js";

describe("parseXml", () => {
  it("reads attributes in either quote style, text, and self-closing tags", () => {
    const root = parseXml(`<?xml version="1.0"?><!-- c --><a x="1" y='2 &amp; 3'><b/><c>hi &lt;there&gt;</c></a>`);
    expect(root.attrs).toEqual({ x: "1", y: "2 & 3" });
    expect(root.children.map((c) => c.name)).toEqual(["b", "c"]);
    expect(root.children[1]!.text).toBe("hi <there>");
  });

  it("keeps CDATA literally and joins it with surrounding text", () => {
    const root = parseXml(`<a>x<![CDATA[<&>]]>y</a>`);
    expect(root.text).toBe("x<&>y");
  });

  it("decodes numeric references and leaves unknown entities as written", () => {
    expect(decodeEntities("&#65;&#x42;&bogus;&#1114112;")).toBe("AB&bogus;&#1114112;");
  });

  it("skips a DOCTYPE, including an internal subset, without expanding it", () => {
    const root = parseXml(`<!DOCTYPE a [<!ENTITY x "boom">]><a>&x;</a>`);
    expect(root.text).toBe("&x;");
  });

  it("tolerates a byte order mark", () => {
    expect(parseXml("\uFEFF<a/>").name).toBe("a");
  });

  it("finds descendants in document order", () => {
    const root = parseXml(`<r><s><t id="1"/></s><t id="2"/></r>`);
    expect(descendants(root, "t").map((e) => e.attrs["id"])).toEqual(["1", "2"]);
  });

  it.each([
    ["<a><b></a>"],
    ["<a>"],
    ["</a>"],
    ["<a/><b/>"],
    ["text<a/>"],
    ["<a x=1/>"],
    ["<a x></a>"],
    ["<a><!-- open</a>"],
    ["<a><![CDATA[ open</a>"],
    [""],
  ])("rejects %j", (text) => {
    expect(() => parseXml(text)).toThrow(ReportParseError);
  });

  it("refuses absurd nesting instead of overflowing the stack", () => {
    expect(() => parseXml("<a>".repeat(1000))).toThrow(/nested too deeply/);
  });
});
