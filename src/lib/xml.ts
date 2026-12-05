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
