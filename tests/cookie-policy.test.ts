import { describe, expect, it } from "vitest";
import { trustProxySetting } from "../src/middleware/security-headers";
import {
  cookieSecureMode,
  requestIsHttps,
  sessionCookieSecure,
  type CookieRequest,
} from "../src/utils/cookie-policy";

function http(host: string): CookieRequest {
  return { secure: false, protocol: "http", hostname: host };
}

function https(host: string): CookieRequest {
  return { secure: true, protocol: "https", hostname: host };
}

describe("cookie secure mode", () => {
  it("parses the tri-state env value", () => {
    expect(cookieSecureMode(undefined)).toBe("auto");
    expect(cookieSecureMode("")).toBe("auto");
    expect(cookieSecureMode("true")).toBe("always");
    expect(cookieSecureMode("TRUE")).toBe("always");
    expect(cookieSecureMode("1")).toBe("always");
    expect(cookieSecureMode("false")).toBe("never");
    expect(cookieSecureMode("0")).toBe("never");
    expect(cookieSecureMode("maybe")).toBe("auto");
  });
});

describe("requestIsHttps", () => {
  it("trusts Express secure and protocol, which already apply trust proxy", () => {
    expect(requestIsHttps({ secure: true, protocol: "http" })).toBe(true);
    expect(requestIsHttps({ secure: false, protocol: "https" })).toBe(true);
    expect(requestIsHttps({ secure: false, protocol: "http" })).toBe(false);
  });
});

describe("sessionCookieSecure", () => {
  const lanHosts = [
    "localhost",
    "app.localhost",
    "127.0.0.1",
    "::1",
    "10.80.80.220",
    "192.168.1.24",
    "172.16.5.4",
    "172.31.255.255",
    "api.local",
    "::ffff:10.80.80.220",
  ];

  it("stays unset for plain HTTP on localhost and LAN IPs even when HTTPS is configured", () => {
    for (const host of lanHosts) {
      expect(sessionCookieSecure(http(host), "always", "https://learn.example"), host).toBe(false);
      expect(sessionCookieSecure(http(host), "auto", "https://learn.example"), host).toBe(false);
    }
  });

  it("reads a host:port header when Express hostname is absent", () => {
    expect(
      sessionCookieSecure(
        { secure: false, protocol: "http", headers: { host: "10.80.80.220:3007" } },
        "always",
        "https://learn.example",
      ),
    ).toBe(false);
  });

  it("marks HTTPS requests Secure unless COOKIE_SECURE=false", () => {
    expect(sessionCookieSecure(https("10.80.80.220"), "auto", "")).toBe(true);
    expect(sessionCookieSecure(https("learn.example"), "always", "")).toBe(true);
    expect(sessionCookieSecure(https("learn.example"), "never", "https://learn.example")).toBe(false);
    expect(sessionCookieSecure(https("10.80.80.220"), "never", "")).toBe(false);
  });

  it("keeps Secure for a public HTTP host configured as an HTTPS deployment", () => {
    expect(sessionCookieSecure(http("learn.example"), "auto", "https://learn.example/")).toBe(true);
    expect(sessionCookieSecure(http("learn.example"), "always", "http://learn.example")).toBe(true);
    expect(sessionCookieSecure(http("8.8.8.8"), "auto", "https://learn.example")).toBe(true);
    expect(sessionCookieSecure(http("172.32.1.1"), "auto", "https://learn.example")).toBe(true);
  });

  it("leaves public plain-HTTP hosts non-Secure when nothing asks for HTTPS", () => {
    expect(sessionCookieSecure(http("learn.example"), "auto", "")).toBe(false);
    expect(sessionCookieSecure(http("learn.example"), "auto", "http://learn.example")).toBe(false);
    expect(sessionCookieSecure(http("learn.example"), "never", "https://learn.example")).toBe(false);
  });
});

describe("trustProxySetting", () => {
  it("defaults to loopback and honors explicit overrides", () => {
    expect(trustProxySetting(undefined)).toBe("loopback");
    expect(trustProxySetting("")).toBe("loopback");
    expect(trustProxySetting("loopback")).toBe("loopback");
    expect(trustProxySetting("false")).toBe(false);
    expect(trustProxySetting("0")).toBe(false);
    expect(trustProxySetting("true")).toBe(true);
    expect(trustProxySetting("1")).toBe(1);
    expect(trustProxySetting("10.0.0.8")).toBe("10.0.0.8");
  });
});
