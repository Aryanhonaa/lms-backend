import cookieParser from "cookie-parser";
import express, { type Express } from "express";
import request from "supertest";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app";
import { securityHeaders } from "../src/middleware/security-headers";
import { clearSessionCookie, setSessionCookie } from "../src/utils/cookies";
import { cookieAttributes, sessionSetCookie } from "./cookie-header";

const app = createApp();

const originalCookieSecure = process.env.COOKIE_SECURE;
const originalPublicUrl = process.env.LMS_PUBLIC_URL;

afterEach(() => {
  restoreEnv("COOKIE_SECURE", originalCookieSecure);
  restoreEnv("LMS_PUBLIC_URL", originalPublicUrl);
});

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[name];
    return;
  }
  process.env[name] = value;
}

function probeApp(trustProxy: boolean | string): Express {
  const probe = express();
  probe.set("trust proxy", trustProxy);
  probe.use(securityHeaders());
  probe.use(cookieParser());
  probe.post("/login", (req, res) => {
    setSessionCookie(res, "session-token", req);
    res.json({ ok: true });
  });
  probe.post("/logout", (req, res) => {
    clearSessionCookie(res, req);
    res.json({ ok: true });
  });
  probe.get("/api/v1/auth/me", (req, res) => {
    if (req.cookies?.lms_session !== "session-token") {
      res.status(401).json({
        success: false,
        error: { message: "Unauthorized", code: "UNAUTHORIZED" },
      });
      return;
    }
    res.json({ success: true, data: { user: { id: "1" } } });
  });
  return probe;
}

describe("session cookie on plain HTTP", () => {
  it("is stored for a LAN host and authorizes /api/v1/auth/me", async () => {
    process.env.COOKIE_SECURE = "true";
    process.env.LMS_PUBLIC_URL = "https://learn.example";
    const agent = request.agent(probeApp("loopback"));

    const login = await agent.post("/login").set("Host", "10.80.80.220:3007");
    const header = sessionSetCookie(login.headers);
    const attributes = cookieAttributes(header);

    expect(login.status).toBe(200);
    expect(attributes).toContain("httponly");
    expect(attributes).toContain("path=/");
    expect(attributes).toContain("samesite=lax");
    expect(attributes).not.toContain("secure");
    expect(attributes.join(";")).not.toContain("samesite=none");
    expect(login.headers["content-security-policy"]).not.toContain("upgrade-insecure-requests");
    expect(login.headers["cross-origin-opener-policy"]).toBeUndefined();

    const me = await agent.get("/api/v1/auth/me").set("Host", "10.80.80.220:3007");
    expect(me.status).toBe(200);
    expect(me.body.data.user.id).toBe("1");

    const logout = await agent.post("/logout").set("Host", "10.80.80.220:3007");
    const cleared = cookieAttributes(sessionSetCookie(logout.headers));
    expect(cleared).toContain("samesite=lax");
    expect(cleared).not.toContain("secure");

    const after = await agent.get("/api/v1/auth/me").set("Host", "10.80.80.220:3007");
    expect(after.status).toBe(401);
    expect(after.body.error.code).toBe("UNAUTHORIZED");
  });

  it("ignores a spoofed HTTPS proto when trust proxy is off", async () => {
    delete process.env.COOKIE_SECURE;
    delete process.env.LMS_PUBLIC_URL;
    const login = await request(probeApp(false))
      .post("/login")
      .set("Host", "learn.example")
      .set("X-Forwarded-Proto", "https");

    expect(cookieAttributes(sessionSetCookie(login.headers))).not.toContain("secure");
  });

  it("marks the cookie Secure when a loopback proxy terminates TLS", async () => {
    delete process.env.COOKIE_SECURE;
    delete process.env.LMS_PUBLIC_URL;
    const login = await request(probeApp("loopback"))
      .post("/login")
      .set("Host", "10.80.80.220:3007")
      .set("X-Forwarded-Proto", "https");
    const attributes = cookieAttributes(sessionSetCookie(login.headers));

    expect(attributes).toContain("secure");
    expect(attributes).toContain("samesite=lax");
    expect(login.headers["content-security-policy"]).toContain("upgrade-insecure-requests");
    expect(login.headers["cross-origin-opener-policy"]).toBe("same-origin");
    expect(login.headers["strict-transport-security"]).toMatch(/max-age=/);
  });

  it("keeps Secure on a public hostname configured with an https public URL", async () => {
    delete process.env.COOKIE_SECURE;
    process.env.LMS_PUBLIC_URL = "https://learn.example";
    const login = await request(probeApp(false)).post("/login").set("Host", "learn.example");
    expect(cookieAttributes(sessionSetCookie(login.headers))).toContain("secure");
  });
});

describe("real /api/v1/auth/me security headers", () => {
  it("does not upgrade insecure requests for plain HTTP on a LAN IP", async () => {
    const response = await request(app).get("/api/v1/auth/me").set("Host", "10.80.80.220:3007");

    expect(response.status).toBe(401);
    expect(response.body).toEqual({
      success: false,
      error: { message: "Unauthorized", code: "UNAUTHORIZED" },
    });
    expect(response.headers["content-security-policy"]).toContain("default-src 'self'");
    expect(response.headers["content-security-policy"]).not.toContain("upgrade-insecure-requests");
    expect(response.headers["cross-origin-opener-policy"]).toBeUndefined();
    expect(response.headers["strict-transport-security"]).toBeUndefined();
    expect(response.headers["cross-origin-resource-policy"]).toBe("cross-origin");
    // Credentials are allowed; the 401 is a missing session, not a CORS rejection.
    expect(response.headers["access-control-allow-credentials"]).toBe("true");
  });

  it("keeps HTTPS response hardening when the proxy says the request is HTTPS", async () => {
    const response = await request(app)
      .get("/api/v1/auth/me")
      .set("Host", "learn.example")
      .set("X-Forwarded-Proto", "https");

    expect(response.status).toBe(401);
    expect(response.headers["content-security-policy"]).toContain("upgrade-insecure-requests");
    expect(response.headers["cross-origin-opener-policy"]).toBe("same-origin");
    expect(response.headers["strict-transport-security"]).toMatch(/max-age=/);
    expect(response.headers["cross-origin-resource-policy"]).toBe("cross-origin");
  });
});
