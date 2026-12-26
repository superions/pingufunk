import { describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { GET as newznabRootGet } from "../route";
import { GET as newznabApiGet } from "./route";

describe("/api/newznab/api re-export contract", () => {
  it("re-exports the exact /api/newznab GET handler and serves Newznab caps XML", async () => {
    expect(newznabApiGet).toBe(newznabRootGet);

    const res = await newznabApiGet(
      new NextRequest("http://localhost:3000/api/newznab/api?t=caps")
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("xml");
    const xml = await res.text();
    expect(xml).toContain("<caps>");
    expect(xml).toContain('category id="5000"');
    expect(xml).toContain('category id="2000"');
  });
});
