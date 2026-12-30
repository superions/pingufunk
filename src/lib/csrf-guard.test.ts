import { afterEach, describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { checkCsrfOrigin, isAllowedOrigin } from "./csrf-guard";
import { FORWARD_AUTH_SECRET_HEADER } from "./ui-auth";

describe("CSRF origin guard & proxy trust boundary (E5.1 / R1.4a)", () => {
  const originalPublicUrl = process.env.PINGUFUNK_PUBLIC_URL;
  const originalProxySecret = process.env.PINGUFUNK_FORWARD_AUTH_SECRET;

  afterEach(() => {
    if (originalPublicUrl === undefined) {
      delete process.env.PINGUFUNK_PUBLIC_URL;
    } else {
      process.env.PINGUFUNK_PUBLIC_URL = originalPublicUrl;
    }
    if (originalProxySecret === undefined) {
      delete process.env.PINGUFUNK_FORWARD_AUTH_SECRET;
    } else {
      process.env.PINGUFUNK_FORWARD_AUTH_SECRET = originalProxySecret;
    }
    delete process.env.PINGUFUNK_FORWARD_AUTH_SECRET_FILE;
  });

  it("allows safe GET requests regardless of cross-site headers", async () => {
    const req = new NextRequest("http://pingufunk.local:3000/api/settings", {
      method: "GET",
      headers: {
        Origin: "https://evil.example",
        "Sec-Fetch-Site": "cross-site",
      },
    });
    expect(await checkCsrfOrigin(req)).toBeNull();
  });

  it("allows direct CLI/server POST requests without browser origin headers", async () => {
    const req = new NextRequest("http://pingufunk.local:3000/api/settings", {
      method: "POST",
      headers: { Host: "pingufunk.local:3000" },
    });
    expect(await checkCsrfOrigin(req)).toBeNull();
  });

  it("allows same-origin POST requests", async () => {
    const req = new NextRequest("http://pingufunk.local:3000/api/settings", {
      method: "POST",
      headers: {
        Host: "pingufunk.local:3000",
        Origin: "http://pingufunk.local:3000",
        "Sec-Fetch-Site": "same-origin",
      },
    });
    expect(await checkCsrfOrigin(req)).toBeNull();
  });

  it("ignores spoofed X-Forwarded-Host/Proto without a verified proxy secret and trusts rightmost hops only when verified", async () => {
    const spoofedHeaders = {
      Host: "127.0.0.1:3000",
      "X-Forwarded-Host": "spoofed.evil.example, tv.home.example",
      "X-Forwarded-Proto": "http, https",
      Origin: "https://tv.home.example",
    };

    // Without PINGUFUNK_FORWARD_AUTH_SECRET: spoofed forwarding headers are completely ignored -> 403!
    const untrustedReq = new NextRequest("http://127.0.0.1:3000/api/cache", {
      method: "DELETE",
      headers: spoofedHeaders,
    });
    expect((await checkCsrfOrigin(untrustedReq))?.status).toBe(403);
    expect(isAllowedOrigin("https://tv.home.example", untrustedReq)).toBe(false);

    // With PINGUFUNK_FORWARD_AUTH_SECRET configured, wrong/missing header still fails closed -> 403!
    process.env.PINGUFUNK_FORWARD_AUTH_SECRET = "csrf-trusted-proxy-secret";
    const wrongSecretReq = new NextRequest("http://127.0.0.1:3000/api/cache", {
      method: "DELETE",
      headers: {
        ...spoofedHeaders,
        [FORWARD_AUTH_SECRET_HEADER]: "wrong-secret",
      },
    });
    expect((await checkCsrfOrigin(wrongSecretReq))?.status).toBe(403);

    // With matching X-Pingufunk-Proxy-Secret: rightmost X-Forwarded-Host and X-Forwarded-Proto match.
    const trustedReq = new NextRequest("http://127.0.0.1:3000/api/cache", {
      method: "DELETE",
      headers: {
        ...spoofedHeaders,
        [FORWARD_AUTH_SECRET_HEADER]: "csrf-trusted-proxy-secret",
      },
    });
    expect(await checkCsrfOrigin(trustedReq)).toBeNull();
    expect(isAllowedOrigin("https://spoofed.evil.example", trustedReq, { trustProxy: true })).toBe(
      false
    );

    // Rightmost proto "http" overrides spoofed leftmost "https" unless PINGUFUNK_PUBLIC_URL enforces https.
    const downgraded = new NextRequest("http://127.0.0.1:3000/api/cache", {
      method: "DELETE",
      headers: {
        Host: "127.0.0.1:3000",
        "X-Forwarded-Host": "tv.home.example",
        "X-Forwarded-Proto": "https, http",
        [FORWARD_AUTH_SECRET_HEADER]: "csrf-trusted-proxy-secret",
        Origin: "https://tv.home.example",
      },
    });
    expect((await checkCsrfOrigin(downgraded))?.status).toBe(403);
    expect(isAllowedOrigin("http://tv.home.example", downgraded, { trustProxy: true })).toBe(true);

    process.env.PINGUFUNK_PUBLIC_URL = "https://tv.home.example";
    expect(await checkCsrfOrigin(downgraded)).toBeNull();
  });

  it("allows requests matching PINGUFUNK_PUBLIC_URL even without proxy secret", async () => {
    process.env.PINGUFUNK_PUBLIC_URL = "https://pingufunk.lan.example/subpath";
    const req = new NextRequest("http://127.0.0.1:3000/api/settings", {
      method: "POST",
      headers: {
        Host: "127.0.0.1:3000",
        Origin: "https://pingufunk.lan.example",
      },
    });
    expect(isAllowedOrigin("https://pingufunk.lan.example", req)).toBe(true);
    expect(await checkCsrfOrigin(req)).toBeNull();
  });

  it("blocks cross-site Sec-Fetch-Site with 403", async () => {
    const req = new NextRequest("http://pingufunk.local:3000/api/settings", {
      method: "POST",
      headers: {
        Host: "pingufunk.local:3000",
        "Sec-Fetch-Site": "cross-site",
      },
    });
    const res = await checkCsrfOrigin(req);
    expect(res?.status).toBe(403);
  });

  it("blocks foreign Origin and null Origin with 403", async () => {
    const foreign = new NextRequest("http://pingufunk.local:3000/api/settings", {
      method: "POST",
      headers: {
        Host: "pingufunk.local:3000",
        Origin: "https://attacker.example",
      },
    });
    expect((await checkCsrfOrigin(foreign))?.status).toBe(403);

    const nullOrigin = new NextRequest("http://pingufunk.local:3000/api/cache", {
      method: "DELETE",
      headers: {
        Host: "pingufunk.local:3000",
        Origin: "null",
      },
    });
    expect((await checkCsrfOrigin(nullOrigin))?.status).toBe(403);
  });

  it("blocks foreign Referer when Origin header is absent", async () => {
    const req = new NextRequest("http://pingufunk.local:3000/api/settings", {
      method: "POST",
      headers: {
        Host: "pingufunk.local:3000",
        Referer: "https://evil.example/form.html",
      },
    });
    expect((await checkCsrfOrigin(req))?.status).toBe(403);
  });

  it("blocks cross-site GET mutations when includeGet is enabled while keeping headerless Arr GETs allowed", async () => {
    const crossSiteGet = new NextRequest("http://pingufunk.local:3000/api?mode=pause", {
      method: "GET",
      headers: {
        Host: "pingufunk.local:3000",
        "Sec-Fetch-Site": "cross-site",
      },
    });
    expect((await checkCsrfOrigin(crossSiteGet, { includeGet: true }))?.status).toBe(403);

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
    expect((await checkCsrfOrigin(foreignRefererGet, { includeGet: true }))?.status).toBe(403);

    const arrGet = new NextRequest("http://pingufunk.local:3000/api?mode=pause", {
      method: "GET",
      headers: { Host: "pingufunk.local:3000" },
    });
    expect(await checkCsrfOrigin(arrGet, { includeGet: true })).toBeNull();
  });
});
