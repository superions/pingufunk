import { describe, expect, it } from "vitest";
import {
  buildRulesetDraftHref,
  parseRulesetDraftParams,
  RULESET_DRAFT_MAX_CHANNEL_LENGTH,
  RULESET_DRAFT_MAX_TEXT_LENGTH,
} from "./ruleset-draft";
import { filterMatches, rulesetFilterSchema } from "@/matching/ruleset-eval";
import type { ApiResultItem, Filter } from "@/types";

function makeCatalogueItem(channel: string): ApiResultItem {
  return {
    channel,
    topic: "Tatort",
    title: "Folge 1",
    description: "",
    filmlisteTimestamp: 1_735_689_600,
    duration: 5400,
    size: 0,
    url_website: "https://example.invalid/watch",
    url_video: "https://example.invalid/video.mp4",
    url_video_low: "",
    url_video_hd: "",
  };
}

describe("ruleset-draft URL contract", () => {
  it("roundtrips full series draft including Unicode, punctuation, and channel ExactMatch filter", () => {
    const href = buildRulesetDraftHref({
      tvdbId: 83214,
      topic: "  Tatort: Münster? & Fälle=1+2  ",
      showName: "  Tatort — Überlänge  ",
      channel: "  ARTE.DE  ",
    });

    expect(href).not.toBeNull();
    expect(href!.startsWith("/rulesets?draft=1&")).toBe(true);

    const expected = {
      tvdbId: 83214,
      topic: "Tatort: Münster? & Fälle=1+2",
      showName: "Tatort — Überlänge",
      channel: "ARTE.DE",
      filters: [{ attribute: "channel", type: "ExactMatch", value: "ARTE.DE" }],
      filtersJson: '[{"attribute":"channel","type":"ExactMatch","value":"ARTE.DE"}]',
    };

    expect(parseRulesetDraftParams(href!)).toEqual(expected);

    const search = href!.slice(href!.indexOf("?"));
    expect(parseRulesetDraftParams(search)).toEqual(expected);
    expect(parseRulesetDraftParams(`${search}#top`)).toEqual(expected);
    expect(parseRulesetDraftParams(search.slice(1))).toEqual(expected);
    expect(parseRulesetDraftParams(`${search.slice(1)}#top`)).toEqual(expected);
    expect(parseRulesetDraftParams(new URLSearchParams(search))).toEqual(expected);
    expect(parseRulesetDraftParams(`https://pingufunk.local${href}#top`)).toEqual(expected);
    expect(
      parseRulesetDraftParams("?draft=1&topic=Tatort&showName=Tatort&tvdbId=83214#top")
    ).toEqual({
      tvdbId: 83214,
      topic: "Tatort",
      showName: "Tatort",
      channel: null,
      filters: [],
      filtersJson: "[]",
    });
  });

  it("omits optional channel cleanly when empty or absent while requiring non-empty showName", () => {
    const href = buildRulesetDraftHref({
      tvdbId: 1,
      topic: "Die Sendung mit der Maus",
      showName: "Die Sendung mit der Maus",
      channel: "",
    });

    expect(href).toBe(
      "/rulesets?draft=1&tvdbId=1&topic=Die+Sendung+mit+der+Maus&showName=Die+Sendung+mit+der+Maus"
    );
    expect(parseRulesetDraftParams(href!)).toEqual({
      tvdbId: 1,
      topic: "Die Sendung mit der Maus",
      showName: "Die Sendung mit der Maus",
      channel: null,
      filters: [],
      filtersJson: "[]",
    });
    expect(
      buildRulesetDraftHref({ tvdbId: 1, topic: "Die Sendung mit der Maus", showName: "   " })
    ).toBeNull();
    expect(parseRulesetDraftParams("?draft=1&tvdbId=83214&topic=Tatort")).toBeNull();
    expect(
      parseRulesetDraftParams("?draft=1&tvdbId=83214&topic=Tatort&showName=%20%20")
    ).toBeNull();
  });

  it("accepts exact maximum valid boundaries for tvdbId, topic, showName, and channel", () => {
    const topic = "T".repeat(RULESET_DRAFT_MAX_TEXT_LENGTH);
    const showName = "S".repeat(RULESET_DRAFT_MAX_TEXT_LENGTH);
    const channel = "C".repeat(RULESET_DRAFT_MAX_CHANNEL_LENGTH);

    const href = buildRulesetDraftHref({
      tvdbId: 2_147_483_647,
      topic,
      showName,
      channel,
    });

    expect(href).not.toBeNull();
    const parsed = parseRulesetDraftParams(href!);
    expect(parsed).toEqual({
      tvdbId: 2_147_483_647,
      topic,
      showName,
      channel,
      filters: [{ attribute: "channel", type: "ExactMatch", value: channel }],
      filtersJson: JSON.stringify([{ attribute: "channel", type: "ExactMatch", value: channel }]),
    });
  });

  it("keeps regex metacharacters and JSON quotes in channel as literal ExactMatch without regex injection", () => {
    const trickyChannel = 'ARD.*(a+)+$"\\';
    const href = buildRulesetDraftHref({
      tvdbId: 83214,
      topic: "Tatort",
      showName: "Tatort",
      channel: trickyChannel,
    });

    expect(href).not.toBeNull();
    const draft = parseRulesetDraftParams(href!);
    expect(draft).not.toBeNull();
    expect(draft!.filters).toEqual([
      { attribute: "channel", type: "ExactMatch", value: trickyChannel },
    ]);

    const parsedJson = JSON.parse(draft!.filtersJson) as unknown[];
    expect(parsedJson).toEqual(draft!.filters);

    const schemaCheck = rulesetFilterSchema.safeParse(parsedJson[0]);
    expect(schemaCheck.success).toBe(true);

    // Causal proof: ExactMatch matches the literal channel only, never regex-like prefixes.
    const filter = parsedJson[0] as Filter;
    expect(filterMatches(makeCatalogueItem(trickyChannel), filter)).toBe(true);
    expect(filterMatches(makeCatalogueItem("ARD-Alpha"), filter)).toBe(false);
  });

  it("ignores unknown, edit-mode, regex, and secret parameters in incoming URLs", () => {
    const params = new URLSearchParams({
      draft: "1",
      tvdbId: "83214",
      topic: "Tatort",
      showName: "Tatort",
      id: "existing-ruleset-id",
      apikey: "super-secret-key",
      token: "bearer-secret",
      seasonRegex: "(a+)+$",
      episodeRegex: "(b+)+$",
      filters: '[{"attribute":"title","type":"Regex","value":".*"}]',
    });

    const draft = parseRulesetDraftParams(params);
    expect(draft).toEqual({
      tvdbId: 83214,
      topic: "Tatort",
      showName: "Tatort",
      channel: null,
      filters: [],
      filtersJson: "[]",
    });
    expect("id" in draft!).toBe(false);
  });

  it("rejects missing, non-canonical, or duplicate draft query parameters", () => {
    expect(parseRulesetDraftParams("")).toBeNull();
    expect(parseRulesetDraftParams("/rulesets")).toBeNull();
    expect(parseRulesetDraftParams("?tvdbId=83214&topic=Tatort&showName=Tatort")).toBeNull();
    expect(
      parseRulesetDraftParams("?draft=0&tvdbId=83214&topic=Tatort&showName=Tatort")
    ).toBeNull();
    expect(
      parseRulesetDraftParams("?draft=true&tvdbId=83214&topic=Tatort&showName=Tatort")
    ).toBeNull();
    expect(
      parseRulesetDraftParams("?draft=2&tvdbId=83214&topic=Tatort&showName=Tatort")
    ).toBeNull();
    expect(
      parseRulesetDraftParams("?draft=1&draft=0&tvdbId=83214&topic=Tatort&showName=Tatort")
    ).toBeNull();
    expect(
      parseRulesetDraftParams("?draft=1&tvdbId=83214&tvdbId=-1&topic=Tatort&showName=Tatort")
    ).toBeNull();
    expect(
      parseRulesetDraftParams(
        `?draft=1&tvdbId=83214&topic=Tatort&topic=${"a".repeat(201)}&showName=Tatort`
      )
    ).toBeNull();
    expect(
      parseRulesetDraftParams("?draft=1&tvdbId=83214&topic=Tatort&showName=Tatort&showName=Other")
    ).toBeNull();
    expect(
      parseRulesetDraftParams(
        "?draft=1&tvdbId=83214&topic=Tatort&showName=Tatort&channel=ARD&channel=ZDF"
      )
    ).toBeNull();
  });

  it("rejects invalid, zero, negative, float, non-numeric, or out-of-range tvdbId", () => {
    for (const badId of [0, -1, -83214, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2_147_483_648]) {
      expect(
        buildRulesetDraftHref({ tvdbId: badId, topic: "Tatort", showName: "Tatort" })
      ).toBeNull();
    }

    for (const badParam of [
      "",
      "0",
      "-1",
      "-83214",
      "1.5",
      "abc",
      "123abc",
      "1e5",
      "083214",
      "2147483648",
      " 83214 ",
    ]) {
      const params = new URLSearchParams({
        draft: "1",
        tvdbId: badParam,
        topic: "Tatort",
        showName: "Tatort",
      });
      expect(parseRulesetDraftParams(params)).toBeNull();
    }

    expect(parseRulesetDraftParams("?draft=1&topic=Tatort&showName=Tatort")).toBeNull();
  });

  it("rejects empty topics/showNames, oversized strings, and control characters in both builder and parser", () => {
    const overText = "a".repeat(RULESET_DRAFT_MAX_TEXT_LENGTH + 1);
    const overChannel = "c".repeat(RULESET_DRAFT_MAX_CHANNEL_LENGTH + 1);

    expect(buildRulesetDraftHref({ tvdbId: 83214, topic: "", showName: "Tatort" })).toBeNull();
    expect(buildRulesetDraftHref({ tvdbId: 83214, topic: "   ", showName: "Tatort" })).toBeNull();
    expect(buildRulesetDraftHref({ tvdbId: 83214, topic: "Tatort", showName: "" })).toBeNull();
    expect(
      buildRulesetDraftHref({ tvdbId: 83214, topic: overText, showName: "Tatort" })
    ).toBeNull();
    expect(
      buildRulesetDraftHref({ tvdbId: 83214, topic: "Tatort", showName: overText })
    ).toBeNull();
    expect(
      buildRulesetDraftHref({
        tvdbId: 83214,
        topic: "Tatort",
        showName: "Tatort",
        channel: overChannel,
      })
    ).toBeNull();

    expect(
      parseRulesetDraftParams(
        new URLSearchParams({ draft: "1", tvdbId: "83214", topic: "", showName: "Tatort" })
      )
    ).toBeNull();
    expect(
      parseRulesetDraftParams(
        new URLSearchParams({ draft: "1", tvdbId: "83214", topic: "   ", showName: "Tatort" })
      )
    ).toBeNull();
    expect(
      parseRulesetDraftParams(
        new URLSearchParams({ draft: "1", tvdbId: "83214", topic: overText, showName: "Tatort" })
      )
    ).toBeNull();
    expect(
      parseRulesetDraftParams(
        new URLSearchParams({ draft: "1", tvdbId: "83214", topic: "Tatort", showName: overText })
      )
    ).toBeNull();
    expect(
      parseRulesetDraftParams(
        new URLSearchParams({
          draft: "1",
          tvdbId: "83214",
          topic: "Tatort",
          showName: "Tatort",
          channel: overChannel,
        })
      )
    ).toBeNull();

    for (const controlSample of [
      "Tatort\nEvil",
      "\rTatort",
      "Tatort\t1",
      "Tatort\u0000",
      "Tatort\u007f",
      "Tatort\u0085",
    ]) {
      expect(
        buildRulesetDraftHref({ tvdbId: 83214, topic: controlSample, showName: "Tatort" })
      ).toBeNull();
      expect(
        buildRulesetDraftHref({ tvdbId: 83214, topic: "Tatort", showName: controlSample })
      ).toBeNull();
      expect(
        buildRulesetDraftHref({
          tvdbId: 83214,
          topic: "Tatort",
          showName: "Tatort",
          channel: controlSample,
        })
      ).toBeNull();

      expect(
        parseRulesetDraftParams(
          new URLSearchParams({
            draft: "1",
            tvdbId: "83214",
            topic: controlSample,
            showName: "Tatort",
          })
        )
      ).toBeNull();
      expect(
        parseRulesetDraftParams(
          new URLSearchParams({
            draft: "1",
            tvdbId: "83214",
            topic: "Tatort",
            showName: controlSample,
          })
        )
      ).toBeNull();
      expect(
        parseRulesetDraftParams(
          new URLSearchParams({
            draft: "1",
            tvdbId: "83214",
            topic: "Tatort",
            showName: "Tatort",
            channel: controlSample,
          })
        )
      ).toBeNull();
    }
  });
});
