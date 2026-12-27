import { describe, expect, it } from "vitest";
import { buildXmlDocument, decodeXmlEntities, escapeXml, parseNewznabXml } from "./xml";

describe("xml helpers", () => {
  it("builds valid UTF-8 XML with escaped entities, boolean attributes, and zero values", () => {
    const xml = buildXmlDocument({
      rss: {
        "@_version": "2.0",
        "@_xmlns:newznab": "http://www.newznab.com/DTD/2010/feeds/attributes/",
        channel: {
          title: "Pingufunk",
          description: 'Alpha & <Beta> "Quoted"',
          "newznab:response": { "@_offset": 0, "@_total": 1 },
          item: [
            {
              title: "Show & Tell",
              guid: { "@_isPermaLink": false, "#text": "guid-1" },
              category: "TV > HD",
              enclosure: {
                "@_url": "https://example.invalid/api/newznab?t=get&id=tok&apikey=secret",
                "@_length": 0,
                "@_type": "application/x-nzb",
              },
              "newznab:attr": [{ "@_name": "category", "@_value": "5040" }],
            },
          ],
        },
      },
    });

    expect(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>')).toBe(true);
    expect(xml).toContain('isPermaLink="false"');
    expect(xml).toContain('length="0"');
    expect(xml).toContain("?t=get&amp;id=tok&amp;apikey=secret");
    expect(xml).toContain("<category>TV &gt; HD</category>");

    const parsed = parseNewznabXml<{
      rss: {
        channel: {
          description: string;
          "newznab:response": { "@_offset": string; "@_total": string };
          item: Array<{
            title: string;
            guid: { "@_isPermaLink": string; "#text": string };
            category: string;
            enclosure: { "@_url": string; "@_length": string; "@_type": string };
            "newznab:attr": Array<{ "@_name": string; "@_value": string }>;
          }>;
        };
      };
    }>(xml);

    expect(parsed.rss.channel.description).toBe('Alpha & <Beta> "Quoted"');
    expect(parsed.rss.channel["newznab:response"]).toEqual({ "@_offset": "0", "@_total": "1" });
    expect(parsed.rss.channel.item).toHaveLength(1);
    expect(parsed.rss.channel.item[0].category).toBe("TV > HD");
    expect(parsed.rss.channel.item[0].guid).toEqual({
      "@_isPermaLink": "false",
      "#text": "guid-1",
    });
    expect(parsed.rss.channel.item[0].enclosure["@_url"]).toBe(
      "https://example.invalid/api/newznab?t=get&id=tok&apikey=secret"
    );
    expect(parsed.rss.channel.item[0]["newznab:attr"]).toEqual([
      { "@_name": "category", "@_value": "5040" },
    ]);
  });

  it("keeps caps categories/subcats as arrays even for single entries", () => {
    const xml = buildXmlDocument({
      caps: {
        categories: {
          category: [
            {
              "@_id": "5000",
              "@_name": "TV",
              subcat: [{ "@_id": "5040", "@_name": "HD" }],
            },
          ],
        },
      },
    });

    const parsed = parseNewznabXml<{
      caps: {
        categories: {
          category: Array<{
            "@_id": string;
            "@_name": string;
            subcat: Array<{ "@_id": string; "@_name": string }>;
          }>;
        };
      };
    }>(xml);

    expect(parsed.caps.categories.category).toEqual([
      {
        "@_id": "5000",
        "@_name": "TV",
        subcat: [{ "@_id": "5040", "@_name": "HD" }],
      },
    ]);
  });

  it("escapes XML text/attributes and replaces disallowed XML 1.0 control characters", () => {
    expect(escapeXml(`A & <B> "C" 'D'`)).toBe("A &amp; &lt;B&gt; &quot;C&quot; &apos;D&apos;");
    expect(escapeXml("Tab\tLF\nCR\rNul\u0000Bell\u0007OK")).toBe(
      "Tab\tLF\nCR\rNul\uFFFDBell\uFFFDOK"
    );
  });

  it("decodes named, decimal, and hex XML entities while rejecting surrogates and control chars", () => {
    expect(decodeXmlEntities("A &amp; &lt;B&gt; &quot;C&quot; &apos;D&apos;")).toBe(
      `A & <B> "C" 'D'`
    );
    expect(decodeXmlEntities("&#196; &#xF6; &#XFC; &#x1F427;")).toBe("Ä ö ü 🐧");
    expect(decodeXmlEntities("keep&#x09;tab&#10;lf&#x07;strip&#x7f;end")).toBe(
      "keep\ttab\nlfstripend"
    );
    expect(decodeXmlEntities("bad &#0; &#xD800; &#x110000;")).toBe("bad &#0; &#xD800; &#x110000;");
  });
});
