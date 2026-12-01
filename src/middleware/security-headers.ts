import type { NextFunction, Request, Response } from "express";
import helmet from "helmet";
import { requestIsHttps } from "../utils/cookie-policy";

const httpsHeaders = helmet({
  crossOriginResourcePolicy: { policy: "cross-origin" },
});

const httpHeaders = helmet({
  crossOriginResourcePolicy: { policy: "cross-origin" },
  contentSecurityPolicy: {
    directives: {
      upgradeInsecureRequests: null,
    },
  },
  crossOriginOpenerPolicy: false,
  strictTransportSecurity: false,
});

/**
 * Helmet defaults include `upgrade-insecure-requests` and
 * `Cross-Origin-Opener-Policy: same-origin` on every response. On plain HTTP
 * those headers make browsers rewrite LAN URLs to HTTPS or isolate a
 * non-secure document. Send them only when this request is actually HTTPS.
 * HSTS is likewise HTTPS-only; browsers ignore it on http:// responses.
 */
export function securityHeaders() {
  return (req: Request, res: Response, next: NextFunction): void => {
    const apply = requestIsHttps(req) ? httpsHeaders : httpHeaders;
    apply(req, res, next);
  };
}

/**
 * Default to loopback so a reverse proxy on this machine can set
 * X-Forwarded-Proto, and a browser on the LAN cannot spoof it by calling Node
 * directly. TRUST_PROXY=1 (or a proxy address) when TLS ends on another hop.
 */
export function trustProxySetting(raw: string | undefined = process.env.TRUST_PROXY): boolean | number | string {
  const value = raw?.trim() ?? "";
  if (value === "" || value.toLowerCase() === "loopback") {
    return "loopback";
  }
  const normalized = value.toLowerCase();
  if (normalized === "false" || normalized === "off" || value === "0") {
    return false;
  }
  if (normalized === "true") {
    return true;
  }
  if (/^[1-9]\d*$/.test(value)) {
    return Number(value);
  }
  return value;
}
