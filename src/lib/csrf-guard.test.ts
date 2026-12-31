import { afterEach, describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { checkCsrfOrigin, isAllowedOrigin } from "./csrf-guard";

describe("CSRF origin guard (E5.1)", () => {
  const originalPublicUrl = process.env.PINGUFUNK_PUBLIC_URL;

  afterEach(() => {
    if (originalPublicUrl === undefined) {
      delete process.env.PINGUFUNK_PUBLIC_URL;
    } else {
      process.env.PINGUFUNK_PUBLIC_URL = originalPublicUrl;
    }
  });

  it("allows safe GET requests regardless of cross-site headers", () => {
    const req = new NextRequest("http://pingufunk.local:3000/api/settings", {
      method: "GET",
      headers: {
        Origin: "https://evil.example",
        "Sec-Fetch-Site": "cross-site",
      },
    });
    expect(checkCsrfOrigin(req)).toBeNull();
  });

  it("allows direct CLI/server POST requests without browser origin headers", () => {
    const req = new NextRequest("http://pingufunk.local:3000/api/settings", {
      method: "POST",
      headers: { Host: "pingufunk.local:3000" },
    });
    expect(checkCsrfOrigin(req)).toBeNull();
  });

  it("allows same-origin POST requests", () => {
    const req = new NextRequest("http://pingufunk.local:3000/api/settings", {
      method: "POST",
      headers: {
        Host: "pingufunk.local:3000",
        Origin: "http://pingufunk.local:3000",
        "Sec-Fetch-Site": "same-origin",
      },
    });
    expect(checkCsrfOrigin(req)).toBeNull();
  });

  it("allows reverse-proxied requests matching rightmost X-Forwarded-Host and X-Forwarded-Proto hops", () => {
    const req = new NextRequest("http://127.0.0.1:3000/api/cache", {
      method: "DELETE",
      headers: {
        Host: "127.0.0.1:3000",
        "X-Forwarded-Host": "spoofed.evil.example, tv.home.example",
        "X-Forwarded-Proto": "http, https",
        Origin: "https://tv.home.example",
      },
    });
    expect(checkCsrfOrigin(req)).toBeNull();
    expect(isAllowedOrigin("https://spoofed.evil.example", req)).toBe(false);

    // Rightmost proto "http" overrides spoofed leftmost "https" unless PINGUFUNK_PUBLIC_URL enforces https.
    const downgraded = new NextRequest("http://127.0.0.1:3000/api/cache", {
      method: "DELETE",
      headers: {
        Host: "127.0.0.1:3000",
        "X-Forwarded-Host": "tv.home.example",
        "X-Forwarded-Proto": "https, http",
        Origin: "https://tv.home.example",
      },
    });
    expect(checkCsrfOrigin(downgraded)?.status).toBe(403);
    expect(isAllowedOrigin("http://tv.home.example", downgraded)).toBe(true);

    process.env.PINGUFUNK_PUBLIC_URL = "https://tv.home.example";
    expect(checkCsrfOrigin(downgraded)).toBeNull();
  });

  it("allows requests matching PINGUFUNK_PUBLIC_URL", () => {
    process.env.PINGUFUNK_PUBLIC_URL = "https://pingufunk.lan.example/subpath";
    const req = new NextRequest("http://127.0.0.1:3000/api/settings", {
      method: "POST",
      headers: {
        Host: "127.0.0.1:3000",
        Origin: "https://pingufunk.lan.example",
      },
    });
    expect(isAllowedOrigin("https://pingufunk.lan.example", req)).toBe(true);
    expect(checkCsrfOrigin(req)).toBeNull();
  });

  it("blocks cross-site Sec-Fetch-Site with 403", () => {
    const req = new NextRequest("http://pingufunk.local:3000/api/settings", {
      method: "POST",
      headers: {
        Host: "pingufunk.local:3000",
        "Sec-Fetch-Site": "cross-site",
      },
    });
    const res = checkCsrfOrigin(req);
    expect(res?.status).toBe(403);
  });

  it("blocks foreign Origin and null Origin with 403", () => {
    const foreign = new NextRequest("http://pingufunk.local:3000/api/settings", {
      method: "POST",
      headers: {
        Host: "pingufunk.local:3000",
        Origin: "https://attacker.example",
      },
    });
    expect(checkCsrfOrigin(foreign)?.status).toBe(403);

    const nullOrigin = new NextRequest("http://pingufunk.local:3000/api/cache", {
      method: "DELETE",
      headers: {
        Host: "pingufunk.local:3000",
        Origin: "null",
      },
    });
    expect(checkCsrfOrigin(nullOrigin)?.status).toBe(403);
  });

  it("blocks foreign Referer when Origin header is absent", () => {
    const req = new NextRequest("http://pingufunk.local:3000/api/settings", {
      method: "POST",
      headers: {
        Host: "pingufunk.local:3000",
        Referer: "https://evil.example/form.html",
      },
    });
    expect(checkCsrfOrigin(req)?.status).toBe(403);
  });

  it("blocks cross-site GET mutations when includeGet is enabled while keeping headerless Arr GETs allowed", () => {
    const crossSiteGet = new NextRequest("http://pingufunk.local:3000/api?mode=pause", {
      method: "GET",
      headers: {
        Host: "pingufunk.local:3000",
        "Sec-Fetch-Site": "cross-site",
      },
    });
    expect(checkCsrfOrigin(crossSiteGet, { includeGet: true })?.status).toBe(403);

    const foreignRefererGet = new NextRequest(
      "http://pingufunk.local:3000/api?mode=queue&name=delete&value=all",
      {
        method: "GET",
        headers: {
          Host: "pingufunk.local:3000",
          Referer: "https://evil.example/page.html",
        },
      }
    );
    expect(checkCsrfOrigin(foreignRefererGet, { includeGet: true })?.status).toBe(403);

    const arrGet = new NextRequest("http://pingufunk.local:3000/api?mode=pause", {
      method: "GET",
      headers: { Host: "pingufunk.local:3000" },
    });
    expect(checkCsrfOrigin(arrGet, { includeGet: true })).toBeNull();
  });
});
