import { afterEach, describe, expect, it, vi } from "vitest";
import { isLinkLocalMetadataLiteral, parseArrBaseUrl } from "./arr-base-url";
import {
  assertNotLinkLocalMetadataTarget,
  assertPublicHostnameResolves,
  assertValidTargetUrlForPolicy,
  BlockedTargetError,
  isLinkLocalMetadataIp,
  isPrivateOrLoopbackHostname,
  isPrivateOrLoopbackIp,
  setHostLookupImplementationForTests,
  validateResolvedAddresses,
} from "./ip-safety";

afterEach(() => {
  setHostLookupImplementationForTests(null);
  vi.unstubAllEnvs();
});

describe("IP & URL SSRF safety classification (R1.1)", () => {
  it("classifies private, loopback, CGNAT, NAT64, IPv4-mapped, and link-local IP ranges accurately", () => {
    expect(isPrivateOrLoopbackIp("93.184.216.34")).toBe(false);
    expect(isPrivateOrLoopbackIp("2606:2800:220:1:248:1893:25c8:1946")).toBe(false);

    for (const ip of [
      "127.0.0.1",
      "10.0.0.1",
      "172.16.0.1",
      "192.168.1.50",
      "169.254.169.254",
      "100.64.0.1",
      "::1",
      "fe80::1",
      "fc00::1",
      "::ffff:127.0.0.1",
      "::ffff:169.254.169.254",
      "64:ff9b::169.254.169.254",
    ]) {
      expect(isPrivateOrLoopbackIp(ip), ip).toBe(true);
    }

    for (const metaIp of [
      "169.254.169.254",
      "169.254.0.1",
      "fe80::1",
      "febf::dead:beef",
      "::ffff:169.254.169.254",
      "::ffff:a9fe:a9fe",
      "64:ff9b::169.254.169.254",
      "64:ff9b::a9fe:a9fe",
    ]) {
      expect(isLinkLocalMetadataIp(metaIp), metaIp).toBe(true);
      expect(isLinkLocalMetadataLiteral(metaIp), metaIp).toBe(true);
    }

    for (const nonMetaIp of ["192.168.1.50", "10.0.0.5", "127.0.0.1", "93.184.216.34", "::1"]) {
      expect(isLinkLocalMetadataIp(nonMetaIp), nonMetaIp).toBe(false);
      expect(isLinkLocalMetadataLiteral(nonMetaIp), nonMetaIp).toBe(false);
    }

    expect(isPrivateOrLoopbackHostname("localhost")).toBe(true);
    expect(isPrivateOrLoopbackHostname("sonarr")).toBe(true);
    expect(isPrivateOrLoopbackHostname("metadata.google.internal")).toBe(true);
    expect(isPrivateOrLoopbackHostname("api.ardmediathek.de")).toBe(false);
  });

  it("blocks all link-local metadata IP literal encodings in Node-free parseArrBaseUrl while permitting LAN hosts", () => {
    expect(parseArrBaseUrl("http://192.168.1.50:8989").hostname).toBe("192.168.1.50");
    expect(parseArrBaseUrl("http://sonarr:8989/subpath").pathname).toBe("/subpath");
    expect(parseArrBaseUrl("http://127.0.0.1:7878").hostname).toBe("127.0.0.1");

    for (const blocked of [
      "http://169.254.169.254",
      "http://169.254.169.254:80/latest/meta-data/",
      "http://0xa9.0xfe.0xa9.0xfe/",
      "http://2852039166/",
      "http://[fe80::1]:8989",
      "http://[::ffff:169.254.169.254]:8989",
      "http://[64:ff9b::169.254.169.254]:8989",
    ]) {
      expect(() => parseArrBaseUrl(blocked), blocked).toThrow("Invalid metadata base URL");
    }
  });

  it("enforces public vs lan-no-metadata policies including mixed DNS-rebinding answers", async () => {
    expect(() => assertValidTargetUrlForPolicy("http://192.168.1.50/a.mp4", "public")).toThrow(
      BlockedTargetError
    );
    expect(
      assertValidTargetUrlForPolicy("http://192.168.1.50:8080/hook", "lan-no-metadata").host
    ).toBe("192.168.1.50:8080");
    expect(() =>
      assertValidTargetUrlForPolicy("http://169.254.169.254/latest/meta-data/", "lan-no-metadata")
    ).toThrow(BlockedTargetError);

    expect(() =>
      validateResolvedAddresses(
        "mixed.example",
        [
          { address: "93.184.216.34", family: 4 },
          { address: "127.0.0.1", family: 4 },
        ],
        "public"
      )
    ).toThrow(BlockedTargetError);

    expect(() =>
      validateResolvedAddresses(
        "lan-mixed.example",
        [
          { address: "192.168.1.50", family: 4 },
          { address: "169.254.169.254", family: 4 },
        ],
        "lan-no-metadata"
      )
    ).toThrow(BlockedTargetError);

    await expect(
      assertPublicHostnameResolves("https://rebind.example/video.mp4", {
        lookupHost: async () => [{ address: "10.0.0.5", family: 4 }],
      })
    ).rejects.toThrow(BlockedTargetError);

    await expect(
      assertNotLinkLocalMetadataTarget("http://meta.rebind.example:8989", {
        lookupHost: async () => [{ address: "169.254.169.254", family: 4 }],
      })
    ).rejects.toThrow(BlockedTargetError);
  });
});
