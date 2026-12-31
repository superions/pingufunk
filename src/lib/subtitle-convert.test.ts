import { describe, expect, it } from "vitest";
import { convertSubtitleToSrt, MAX_SUBTITLE_BYTES } from "./subtitle-convert";

describe("TTML/EBU-TT-D & WebVTT to SRT subtitle conversion", () => {
  it("converts EBU-TT-D TTML XML with nested spans, <br/>, XML entities, and 10h broadcast offset", () => {
    const ttml = `<?xml version="1.0" encoding="UTF-8"?>
<tt:tt xmlns:tt="http://www.w3.org/ns/ttml" xmlns:ttp="http://www.w3.org/ns/ttml#parameter" ttp:frameRate="25">
  <tt:body>
    <tt:div>
      <tt:p xml:id="c1" begin="10:00:02.500" end="10:00:05.750">
        <tt:span>Hallo &amp; willkommen</tt:span><tt:br/><tt:span>im ZDF!</tt:span>
      </tt:p>
      <tt:p xml:id="c2" begin="10:00:10:12" dur="3.5s">
        <tt:span>Zweite Zeile &quot;Test&quot;</tt:span>
      </tt:p>
    </tt:div>
  </tt:body>
</tt:tt>`;

    const srt = convertSubtitleToSrt(ttml, "ttml");
    expect(srt).toBe(
      [
        "1",
        "00:00:02,500 --> 00:00:05,750",
        "Hallo & willkommen",
        "im ZDF!",
        "",
        "2",
        "00:00:10,480 --> 00:00:13,980",
        'Zweite Zeile "Test"',
        "",
      ].join("\n")
    );
  });

  it("converts WebVTT with NOTE/STYLE blocks, MM:SS.mmm timestamps, cue settings, and inline tags", () => {
    const vtt = `WEBVTT

STYLE
::cue { color: white; }

NOTE
Synthetic broadcaster caption fixture

cue-1
00:01.250 --> 00:04.500 align:middle line:85%
<c.yellow>Erste Zeile</c>
<v Moderator>Zweite &lt;Zeile&gt;</v>

01:02:03.000 --> 01:02:06.100
<i>Ende</i>
`;

    const srt = convertSubtitleToSrt(vtt, "vtt");
    expect(srt).toBe(
      [
        "1",
        "00:00:01,250 --> 00:00:04,500",
        "Erste Zeile",
        "Zweite <Zeile>",
        "",
        "2",
        "01:02:03,000 --> 01:02:06,100",
        "Ende",
        "",
      ].join("\n")
    );
  });

  it("rejects XXE DOCTYPE/ENTITY declarations, corrupt XML without cues, and payloads over 10 MiB", () => {
    const xxe = `<?xml version="1.0"?><!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><tt><body><div><p begin="00:00:01.000" end="00:00:02.000">&xxe;</p></div></body></tt>`;
    expect(() => convertSubtitleToSrt(xxe, "ttml")).toThrow(/DOCTYPE\/ENTITY/);
    expect(() => convertSubtitleToSrt("<html><body>not ttml</body></html>", "xml")).toThrow(
      /missing <tt>/
    );
    expect(() => convertSubtitleToSrt("WEBVTT\n\nNOTE empty\n", "vtt")).toThrow(
      /No valid subtitle/
    );
    expect(() => convertSubtitleToSrt(Buffer.alloc(MAX_SUBTITLE_BYTES + 1, 65), "vtt")).toThrow(
      /10 MiB/
    );
  });
});
