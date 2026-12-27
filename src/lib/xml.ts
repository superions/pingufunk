import { XMLBuilder, XMLParser } from "fast-xml-parser";

const XML_DECLARATION = '<?xml version="1.0" encoding="UTF-8"?>';

const XML_BUILDER = new XMLBuilder({
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  textNodeName: "#text",
  processEntities: true,
  suppressEmptyNode: true,
  suppressBooleanAttributes: false,
});

const NEWZNAB_ARRAY_PATHS = new Set([
  "rss.channel.item",
  "rss.channel.item.newznab:attr",
  "caps.categories.category",
  "caps.categories.category.subcat",
]);

const NEWZNAB_XML_PARSER = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  textNodeName: "#text",
  parseTagValue: false,
  parseAttributeValue: false,
  isArray: (_tagName, jpath) => typeof jpath === "string" && NEWZNAB_ARRAY_PATHS.has(jpath),
});

interface ParsedNewznabAttr {
  "@_name": string;
  "@_value": string;
}

interface ParsedNewznabRssItem {
  title: string;
  guid: { "@_isPermaLink": string; "#text": string } | string;
  link: string;
  comments: string;
  pubDate: string;
  category: string;
  description: string;
  enclosure: { "@_url": string; "@_length": string; "@_type": string };
  "newznab:attr"?: ParsedNewznabAttr[];
}

export interface ParsedNewznabRss {
  rss: {
    "@_version": string;
    "@_xmlns:newznab"?: string;
    channel: {
      title: string;
      description: string;
      "newznab:response": { "@_offset": string; "@_total": string };
      item?: ParsedNewznabRssItem[];
    };
  };
}

/**
 * Escape a string for safe XML text or attribute output, replacing disallowed XML 1.0
 * control characters with U+FFFD so malformed metadata never produces broken XML.
 */
export function escapeXml(value: string): string {
  const xmlSafeValue = Array.from(value, (character) => {
    const codePoint = character.codePointAt(0)!;
    const isAllowedXmlCharacter =
      codePoint === 0x9 ||
      codePoint === 0xa ||
      codePoint === 0xd ||
      (codePoint >= 0x20 && codePoint <= 0xd7ff) ||
      (codePoint >= 0xe000 && codePoint <= 0xfffd) ||
      (codePoint >= 0x10000 && codePoint <= 0x10ffff);

    return isAllowedXmlCharacter ? character : "\uFFFD";
  }).join("");

  return xmlSafeValue
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

/**
 * Decode standard XML named entities and decimal/hex character references.
 * Preserves invalid/surrogate numeric references verbatim and strips disallowed
 * C0/C1 control characters.
 */
export function decodeXmlEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|quot|apos|lt|gt|amp);/gi, (match, token: string) => {
    if (token[0] === "#") {
      const isHex = token[1] === "x" || token[1] === "X";
      const code = Number.parseInt(token.slice(isHex ? 2 : 1), isHex ? 16 : 10);
      if (!Number.isSafeInteger(code) || code <= 0 || code > 0x10ffff) return match;
      if (code >= 0xd800 && code <= 0xdfff) return match;
      if (
        (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) ||
        (code >= 0x7f && code <= 0x9f)
      ) {
        return "";
      }
      return String.fromCodePoint(code);
    }
    switch (token.toLowerCase()) {
      case "quot":
        return '"';
      case "apos":
        return "'";
      case "lt":
        return "<";
      case "gt":
        return ">";
      case "amp":
        return "&";
      default:
        return match;
    }
  });
}

/** Serialize a Newznab/RSS XML object tree using `@_` attributes and `#text` nodes. */
export function buildXmlDocument(root: Record<string, unknown>): string {
  return XML_DECLARATION + XML_BUILDER.build(root);
}

/**
 * Parse a Newznab `<rss>` or `<caps>` XML document into a deterministic shape:
 * attributes use `@_` prefix, mixed-content text uses `#text`, and repeating
 * collections (`item`, `newznab:attr`, `caps.categories.category`, `subcat`)
 * are always returned as arrays when present.
 */
export function parseNewznabXml<T = ParsedNewznabRss>(xml: string): T {
  return NEWZNAB_XML_PARSER.parse(xml) as T;
}
