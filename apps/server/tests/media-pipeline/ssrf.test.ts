import { describe, expect, it, vi } from "vitest";
import {
  SsrfError,
  assertSafeMediaUrl,
  isPrivateOrReservedIp,
  parseTimestampSecFromUrl,
  resolveSafeMediaRedirects,
  type DnsLookupFn,
  type RedirectFetchFn,
} from "../../src/modules/media/ssrf.js";

const publicDnsLookup: DnsLookupFn = async () => [
  { address: "142.250.190.46", family: 4 },
  { address: "2607:f8b0:4005:80b::200e", family: 6 },
];

describe("SSRF Protection (ssrf.ts)", () => {
  describe("isPrivateOrReservedIp", () => {
    it.each([
      "127.0.0.1",
      "127.255.255.254",
      "10.0.0.1",
      "10.255.255.255",
      "172.16.0.1",
      "172.31.255.254",
      "192.168.0.1",
      "192.168.1.1",
      "169.254.169.254",
      "169.254.0.1",
      "0.0.0.0",
      "0.12.34.56",
      "100.64.0.1",
      "100.127.255.254",
      "224.0.0.1",
      "255.255.255.255",
      "::1",
      "::",
      "fc00::1",
      "fd12:3456:789a::1",
      "fe80::1",
      "fe80::1%eth0",
      "ff02::1",
      "::ffff:127.0.0.1",
      "::ffff:10.0.0.5",
      "::ffff:192.168.1.1",
      "::ffff:169.254.169.254",
      "::ffff:7f00:1",
      "not-an-ip",
      "",
    ])("blocks private, loopback, link-local, or reserved address %s", (ip) => {
      expect(isPrivateOrReservedIp(ip)).toBe(true);
    });

    it.each([
      "8.8.8.8",
      "1.1.1.1",
      "142.250.190.46",
      "172.15.255.255",
      "172.32.0.1",
      "100.63.255.255",
      "100.128.0.1",
      "2607:f8b0:4005:80b::200e",
      "2606:4700:4700::1111",
    ])("allows public routable address %s", (ip) => {
      expect(isPrivateOrReservedIp(ip)).toBe(false);
    });
  });

  describe("assertSafeMediaUrl", () => {
    it.each([
      ["https://www.youtube.com/watch?v=dQw4w9WgXcQ", "youtube"],
      ["https://youtu.be/dQw4w9WgXcQ?t=42", "youtube"],
      ["https://www.tiktok.com/@user/video/1234567890", "tiktok"],
      ["https://www.reddit.com/r/videos/comments/abc123/test/", "reddit"],
      ["https://v.redd.it/abc123xyz", "reddit"],
      ["https://www.facebook.com/watch/?v=123456789", "facebook"],
      ["https://fb.watch/abc123/", "facebook"],
      ["https://www.instagram.com/reel/C1abcDEF234/", "instagram"],
      ["https://instagr.am/p/C1abcDEF234/", "instagram"],
    ] as const)(
      "allows valid HTTPS %s (%s) resolving to public IPs",
      async (url, expectedProvider) => {
        const result = await assertSafeMediaUrl(url, publicDnsLookup);
        expect(result.provider).toBe(expectedProvider);
        expect(result.href.startsWith("https://")).toBe(true);
        expect(result.resolvedAddresses).toEqual([
          "142.250.190.46",
          "2607:f8b0:4005:80b::200e",
        ]);
      },
    );

    it.each([
      "http://www.youtube.com/watch?v=dQw4w9WgXcQ",
      "http://youtu.be/dQw4w9WgXcQ",
      "file:///etc/passwd",
      "ftp://youtube.com/file.mp4",
      "https://localhost/video",
      "http://localhost:3000/secret",
      "https://sub.localhost/video",
      "https://127.0.0.1/video",
      "http://127.0.0.1/video",
      "https://192.168.1.1/admin",
      "https://10.0.0.5/internal",
      "https://169.254.169.254/latest/meta-data/",
      "https://[::1]/video",
      "https://[fc00::1]/video",
      "https://user:pass@www.youtube.com/watch?v=abc",
      "https://www.youtube.com:8443/watch?v=abc",
      "https://evil.example.com/watch?v=abc",
      "https://youtube.com.evil.com/watch?v=abc",
      "https://notyoutube.com/watch?v=abc",
      "not a url",
    ])("rejects unsafe or disallowed URL %s before DNS lookup", async (url) => {
      const dnsSpy = vi.fn(publicDnsLookup);
      await expect(assertSafeMediaUrl(url, dnsSpy)).rejects.toBeInstanceOf(
        SsrfError,
      );
      expect(dnsSpy).not.toHaveBeenCalled();
    });

    it("rejects URLs exceeding 2048 characters with SSRF_BLOCKED before DNS lookup and allows exact 2048-character URLs", async () => {
      const base = "https://www.youtube.com/watch?v=dQw4w9WgXcQ&pad=";
      const tooLongUrl = `${base}${"a".repeat(2049 - base.length)}`;
      const exactLimitUrl = `${base}${"a".repeat(2048 - base.length)}`;
      expect(tooLongUrl.length).toBe(2049);
      expect(exactLimitUrl.length).toBe(2048);

      const dnsSpy = vi.fn(publicDnsLookup);
      await expect(assertSafeMediaUrl(tooLongUrl, dnsSpy)).rejects.toMatchObject({
        name: "SsrfError",
        code: "SSRF_BLOCKED",
        message: "URL host is not in the supported media provider allowlist",
      });
      expect(dnsSpy).not.toHaveBeenCalled();

      const allowed = await assertSafeMediaUrl(exactLimitUrl, dnsSpy);
      expect(allowed.provider).toBe("youtube");
      expect(dnsSpy).toHaveBeenCalledTimes(1);
    });

    it.each([
      "127.0.0.1",
      "10.0.0.5",
      "172.16.0.4",
      "192.168.1.1",
      "169.254.169.254",
      "100.64.1.2",
      "::1",
      "fc00::1",
      "fe80::1",
      "::ffff:127.0.0.1",
      "::ffff:192.168.1.1",
    ])(
      "rejects allowlisted domain when DNS resolves to private IP %s",
      async (privateIp) => {
        const dnsLookup: DnsLookupFn = async () => [
          { address: privateIp, family: privateIp.includes(":") ? 6 : 4 },
        ];
        await expect(
          assertSafeMediaUrl(
            "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
            dnsLookup,
          ),
        ).rejects.toThrow(/blocked private or reserved/i);
      },
    );

    it("rejects allowlisted domain if ANY DNS record in a mixed response is private", async () => {
      const mixedDnsLookup: DnsLookupFn = async () => [
        { address: "142.250.190.46", family: 4 },
        { address: "10.0.0.5", family: 4 },
      ];
      await expect(
        assertSafeMediaUrl(
          "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
          mixedDnsLookup,
        ),
      ).rejects.toBeInstanceOf(SsrfError);
    });

    it("rejects when DNS lookup fails or returns empty records", async () => {
      const failingDns: DnsLookupFn = async () => {
        throw new Error("ENOTFOUND");
      };
      const emptyDns: DnsLookupFn = async () => [];

      await expect(
        assertSafeMediaUrl(
          "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
          failingDns,
        ),
      ).rejects.toBeInstanceOf(SsrfError);

      await expect(
        assertSafeMediaUrl(
          "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
          emptyDns,
        ),
      ).rejects.toBeInstanceOf(SsrfError);
    });
  });

  describe("parseTimestampSecFromUrl", () => {
    it("parses numeric, fractional, suffix, HMS, start, and hash timestamps", () => {
      expect(
        parseTimestampSecFromUrl("https://youtu.be/abc?t=90"),
      ).toBe(90);
      expect(
        parseTimestampSecFromUrl("https://youtu.be/abc?t=12.5"),
      ).toBe(12.5);
      expect(
        parseTimestampSecFromUrl("https://www.youtube.com/watch?v=abc&t=45s"),
      ).toBe(45);
      expect(
        parseTimestampSecFromUrl("https://www.youtube.com/watch?v=abc&t=1m30.25s"),
      ).toBe(90.25);
      expect(
        parseTimestampSecFromUrl(
          "https://www.youtube.com/watch?v=abc&t=1h2m3s",
        ),
      ).toBe(3723);
      expect(
        parseTimestampSecFromUrl("https://www.youtube.com/watch?v=abc&start=15"),
      ).toBe(15);
      expect(
        parseTimestampSecFromUrl("https://www.youtube.com/watch?v=abc#t=2m"),
      ).toBe(120);
    });

    it("returns 0 for missing or invalid timestamps", () => {
      expect(
        parseTimestampSecFromUrl("https://www.youtube.com/watch?v=abc"),
      ).toBe(0);
      expect(
        parseTimestampSecFromUrl("https://www.youtube.com/watch?v=abc&t=-10"),
      ).toBe(0);
      expect(
        parseTimestampSecFromUrl("https://www.youtube.com/watch?v=abc&t=bogus"),
      ).toBe(0);
    });
  });

  describe("resolveSafeMediaRedirects (shortlinks & multi-hop SSRF guard)", () => {
    const publicDns: DnsLookupFn = async () => [
      { address: "151.101.65.140", family: 4 },
    ];

    it("safely resolves shortlink redirects across allowlisted HTTPS hops (vm.tiktok.com, fb.watch, redd.it)", async () => {
      const redirects: Record<string, { status: number; location: string | null }> = {
        "https://vm.tiktok.com/ZM8abc123/": {
          status: 301,
          location: "https://www.tiktok.com/@creator/video/1234567890",
        },
        "https://www.tiktok.com/@creator/video/1234567890": {
          status: 200,
          location: null,
        },
        "https://fb.watch/abc123XYZ/": {
          status: 302,
          location: "https://www.facebook.com/reel/987654321",
        },
        "https://www.facebook.com/reel/987654321": {
          status: 200,
          location: null,
        },
        "https://redd.it/abc123": {
          status: 301,
          location: "https://www.reddit.com/r/videos/comments/abc123/clip/",
        },
        "https://www.reddit.com/r/videos/comments/abc123/clip/": {
          status: 200,
          location: null,
        },
        "https://instagr.am/p/C1abcDEF234/": {
          status: 301,
          location: "https://www.instagram.com/reel/C1abcDEF234/",
        },
        "https://www.instagram.com/reel/C1abcDEF234/": {
          status: 200,
          location: null,
        },
      };

      const fetchFn: RedirectFetchFn = async (url) =>
        redirects[url] ?? { status: 200, location: null };

      const tiktok = await resolveSafeMediaRedirects(
        "https://vm.tiktok.com/ZM8abc123/",
        { dnsLookup: publicDns, fetchFn },
      );
      expect(tiktok.href).toBe("https://www.tiktok.com/@creator/video/1234567890");
      expect(tiktok.provider).toBe("tiktok");

      const fb = await resolveSafeMediaRedirects("https://fb.watch/abc123XYZ/", {
        dnsLookup: publicDns,
        fetchFn,
      });
      expect(fb.href).toBe("https://www.facebook.com/reel/987654321");
      expect(fb.provider).toBe("facebook");

      const reddit = await resolveSafeMediaRedirects("https://redd.it/abc123", {
        dnsLookup: publicDns,
        fetchFn,
      });
      expect(reddit.href).toBe(
        "https://www.reddit.com/r/videos/comments/abc123/clip/",
      );
      expect(reddit.provider).toBe("reddit");

      const instagram = await resolveSafeMediaRedirects(
        "https://instagr.am/p/C1abcDEF234/",
        { dnsLookup: publicDns, fetchFn },
      );
      expect(instagram.href).toBe("https://www.instagram.com/reel/C1abcDEF234/");
      expect(instagram.provider).toBe("instagram");
    });

    it("stops redirect resolution before Instagram login gate redirects", async () => {
      const fetchFn: RedirectFetchFn = async (url) => {
        if (url === "https://www.instagram.com/reel/C1abcDEF234/") {
          return {
            status: 302,
            location: "https://www.instagram.com/accounts/login/?next=/reel/C1abcDEF234/",
          };
        }
        return { status: 200, location: null };
      };

      const resolved = await resolveSafeMediaRedirects(
        "https://www.instagram.com/reel/C1abcDEF234/",
        { dnsLookup: publicDns, fetchFn },
      );
      expect(resolved.href).toBe("https://www.instagram.com/reel/C1abcDEF234/");
      expect(resolved.provider).toBe("instagram");
    });

    it("falls back from HEAD (405) to GET with Range probe", async () => {
      const methods: string[] = [];
      const fetchFn: RedirectFetchFn = async (url, method) => {
        methods.push(`${method}:${url}`);
        if (method === "HEAD") {
          return { status: 405, location: null };
        }
        if (url === "https://vt.tiktok.com/ZS8abc/") {
          return {
            status: 302,
            location: "https://www.tiktok.com/@user/video/555",
          };
        }
        return { status: 200, location: null };
      };

      const resolved = await resolveSafeMediaRedirects(
        "https://vt.tiktok.com/ZS8abc/",
        { dnsLookup: publicDns, fetchFn },
      );
      expect(resolved.href).toBe("https://www.tiktok.com/@user/video/555");
      expect(methods[0]).toBe("HEAD:https://vt.tiktok.com/ZS8abc/");
      expect(methods[1]).toBe("GET:https://vt.tiktok.com/ZS8abc/");
    });

    it("blocks shortlink redirecting to localhost, private IP, plain HTTP, or disallowed domain", async () => {
      const maliciousTargets = [
        "http://127.0.0.1/admin",
        "https://169.254.169.254/latest/meta-data/",
        "http://www.tiktok.com/@user/video/1",
        "https://evil.example.com/steal",
      ];

      for (const badTarget of maliciousTargets) {
        const fetchFn: RedirectFetchFn = async () => ({
          status: 302,
          location: badTarget,
        });
        await expect(
          resolveSafeMediaRedirects("https://vm.tiktok.com/ZM8evil/", {
            dnsLookup: publicDns,
            fetchFn,
          }),
        ).rejects.toBeInstanceOf(SsrfError);
      }
    });

    it("blocks redirect target whose DNS resolves to a private IP", async () => {
      const dnsLookup: DnsLookupFn = async (host) =>
        host === "vm.tiktok.com"
          ? [{ address: "151.101.65.140", family: 4 }]
          : [{ address: "192.168.1.50", family: 4 }];
      const fetchFn: RedirectFetchFn = async () => ({
        status: 302,
        location: "https://www.tiktok.com/@user/video/1",
      });

      await expect(
        resolveSafeMediaRedirects("https://vm.tiktok.com/ZM8rebind/", {
          dnsLookup,
          fetchFn,
        }),
      ).rejects.toBeInstanceOf(SsrfError);
    });

    it("blocks redirect chains exceeding max 5 hops and redirect loops", async () => {
      let counter = 0;
      const chainFetch: RedirectFetchFn = async () => {
        counter += 1;
        return {
          status: 302,
          location: `https://www.tiktok.com/@user/video/${counter}`,
        };
      };

      await expect(
        resolveSafeMediaRedirects("https://vm.tiktok.com/ZM8chain/", {
          dnsLookup: publicDns,
          fetchFn: chainFetch,
          maxHops: 5,
        }),
      ).rejects.toThrow(/maximum redirect limit/i);

      const loopFetch: RedirectFetchFn = async (url) => ({
        status: 302,
        location:
          url === "https://vm.tiktok.com/a"
            ? "https://vt.tiktok.com/b"
            : "https://vm.tiktok.com/a",
      });

      await expect(
        resolveSafeMediaRedirects("https://vm.tiktok.com/a", {
          dnsLookup: publicDns,
          fetchFn: loopFetch,
        }),
      ).rejects.toThrow(/redirect loop/i);
    });

    it("falls back from HEAD 403 to GET for Reddit share/short links while still validating hops", async () => {
      const methods: string[] = [];
      const fetchFn: RedirectFetchFn = async (url, method) => {
        methods.push(`${method}:${url}`);
        if (method === "HEAD") {
          return { status: 403, location: null };
        }
        if (url === "https://www.reddit.com/r/videos/s/ShareToken1") {
          return {
            status: 302,
            location: "https://www.reddit.com/r/videos/comments/6rrwyj/that_small_heart_attack/",
          };
        }
        return { status: 403, location: null };
      };

      const resolved = await resolveSafeMediaRedirects(
        "https://www.reddit.com/r/videos/s/ShareToken1",
        { dnsLookup: publicDns, fetchFn },
      );
      expect(resolved.href).toBe(
        "https://www.reddit.com/r/videos/comments/6rrwyj/that_small_heart_attack/",
      );
      expect(methods).toEqual([
        "HEAD:https://www.reddit.com/r/videos/s/ShareToken1",
        "GET:https://www.reddit.com/r/videos/s/ShareToken1",
        "HEAD:https://www.reddit.com/r/videos/comments/6rrwyj/that_small_heart_attack/",
        "GET:https://www.reddit.com/r/videos/comments/6rrwyj/that_small_heart_attack/",
      ]);
    });

    it("returns validated URL immediately on HTTP 429 without retrying GET", async () => {
      const methods: string[] = [];
      const fetchFn: RedirectFetchFn = async (url, method) => {
        methods.push(`${method}:${url}`);
        return { status: 429, location: null };
      };

      const resolved = await resolveSafeMediaRedirects(
        "https://old.reddit.com/r/videos/comments/6rrwyj/test/",
        { dnsLookup: publicDns, fetchFn },
      );
      expect(resolved.href).toBe(
        "https://old.reddit.com/r/videos/comments/6rrwyj/test/",
      );
      expect(methods).toEqual([
        "HEAD:https://old.reddit.com/r/videos/comments/6rrwyj/test/",
      ]);
    });

    it("stops on Reddit /over18 and /login interstitial redirects while still blocking unsafe redirect targets", async () => {
      const over18Fetch: RedirectFetchFn = async () => ({
        status: 302,
        location: "https://www.reddit.com/over18?dest=https%3A%2F%2Fwww.reddit.com%2Fr%2Fvideos%2Fcomments%2Fabc%2F",
      });

      const resolvedOver18 = await resolveSafeMediaRedirects(
        "https://www.reddit.com/r/videos/comments/abc/test/",
        { dnsLookup: publicDns, fetchFn: over18Fetch },
      );
      expect(resolvedOver18.href).toBe(
        "https://www.reddit.com/r/videos/comments/abc/test/",
      );

      const loginFetch: RedirectFetchFn = async () => ({
        status: 302,
        location: "https://www.reddit.com/login/?dest=%2Fr%2Fvideos",
      });
      const resolvedLogin = await resolveSafeMediaRedirects(
        "https://www.reddit.com/r/videos/comments/abc/test/",
        { dnsLookup: publicDns, fetchFn: loginFetch },
      );
      expect(resolvedLogin.href).toBe(
        "https://www.reddit.com/r/videos/comments/abc/test/",
      );

      const evilOver18Fetch: RedirectFetchFn = async () => ({
        status: 302,
        location: "http://127.0.0.1/over18",
      });
      await expect(
        resolveSafeMediaRedirects(
          "https://www.reddit.com/r/videos/comments/abc/test/",
          { dnsLookup: publicDns, fetchFn: evilOver18Fetch },
        ),
      ).rejects.toBeInstanceOf(SsrfError);
    });

    it("reuses initialSafe without repeating the initial DNS lookup while still validating redirect hops", async () => {
      const dnsSpy = vi.fn(publicDns);
      const initialSafe = await assertSafeMediaUrl(
        "https://youtu.be/abc123XYZ89",
        dnsSpy,
      );
      expect(dnsSpy).toHaveBeenCalledTimes(1);
      dnsSpy.mockClear();

      const redirectFetch: RedirectFetchFn = async (url) =>
        url === "https://youtu.be/abc123XYZ89"
          ? {
              status: 302,
              location: "https://www.youtube.com/watch?v=abc123XYZ89",
            }
          : { status: 200, location: null };

      const resolved = await resolveSafeMediaRedirects(
        "https://youtu.be/abc123XYZ89",
        { dnsLookup: dnsSpy, fetchFn: redirectFetch, initialSafe },
      );
      expect(resolved.href).toBe("https://www.youtube.com/watch?v=abc123XYZ89");
      expect(dnsSpy).toHaveBeenCalledTimes(1);
      expect(dnsSpy).toHaveBeenCalledWith("www.youtube.com");

      // Unsafe redirect target is still blocked even when initialSafe is reused
      const unsafeDnsSpy = vi.fn<DnsLookupFn>(async () => [
        { address: "169.254.169.254", family: 4 },
      ]);
      await expect(
        resolveSafeMediaRedirects("https://youtu.be/abc123XYZ89", {
          dnsLookup: unsafeDnsSpy,
          fetchFn: redirectFetch,
          initialSafe,
        }),
      ).rejects.toBeInstanceOf(SsrfError);
      expect(unsafeDnsSpy).toHaveBeenCalledTimes(1);
      expect(unsafeDnsSpy).toHaveBeenCalledWith("www.youtube.com");
    });
  });
});
