export type CookieSecureMode = "always" | "never" | "auto";

const PRIVATE_V4 =
  /^(10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})$/;

export type CookieRequest = {
  secure?: boolean;
  protocol?: string;
  hostname?: string;
  headers?: { host?: string | string[] | undefined };
};

/**
 * Secure-cookie decision for the session cookie.
 *
 * Browsers drop a Secure cookie set on an http:// response, so the next
 * GET /api/v1/auth/me has no lms_session cookie and returns 401. Localhost and
 * private LAN hosts (http://10.80.80.220 and the like) therefore never get the
 * flag, even when COOKIE_SECURE=true or LMS_PUBLIC_URL is https.
 *
 * HTTPS requests get Secure cookies unless COOKIE_SECURE=false. A public
 * hostname that this process sees as HTTP still gets a Secure cookie when
 * COOKIE_SECURE=true or LMS_PUBLIC_URL is https, so a TLS-terminating proxy
 * keeps the production flag if trust proxy is not configured yet.
 */
export function sessionCookieSecure(
  req: CookieRequest,
  mode: CookieSecureMode = cookieSecureMode(),
  publicUrl: string | undefined = process.env.LMS_PUBLIC_URL,
): boolean {
  if (mode === "never") {
    return false;
  }
  if (requestIsHttps(req)) {
    return true;
  }
  if (isLocalOrPrivateHost(requestHostname(req))) {
    return false;
  }
  if (mode === "always") {
    return true;
  }
  return (publicUrl ?? "").trim().toLowerCase().startsWith("https://");
}

export function cookieSecureMode(raw: string | undefined = process.env.COOKIE_SECURE): CookieSecureMode {
  const value = raw?.trim().toLowerCase();
  if (value === "true" || value === "1" || value === "always") {
    return "always";
  }
  if (value === "false" || value === "0" || value === "never") {
    return "never";
  }
  return "auto";
}

export function requestIsHttps(req: { secure?: boolean; protocol?: string }): boolean {
  return req.secure === true || req.protocol === "https";
}

export function requestHostname(req: CookieRequest): string {
  const fromGetter = req.hostname?.trim();
  if (fromGetter) {
    return stripPort(fromGetter);
  }
  const raw = req.headers?.host;
  const host = Array.isArray(raw) ? raw[0] : raw;
  return host ? stripPort(host) : "";
}

export function isLocalOrPrivateHost(hostname: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/\.$/, "");
  if (!host) {
    return false;
  }
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) {
    return true;
  }
  if (host.includes(":")) {
    const bare = host.replace(/^\[|\]$/g, "");
    const mapped = bare.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
    if (mapped) {
      return isLocalOrPrivateHost(mapped[1]);
    }
    return bare === "::1" || bare.startsWith("fc") || bare.startsWith("fd") || bare.startsWith("fe80:");
  }
  return host === "127.0.0.1" || PRIVATE_V4.test(host);
}

function stripPort(value: string): string {
  const trimmed = value.trim();
  if (trimmed.startsWith("[")) {
    const end = trimmed.indexOf("]");
    return end === -1 ? trimmed : trimmed.slice(1, end);
  }
  const colon = trimmed.lastIndexOf(":");
  if (colon > -1 && trimmed.indexOf(":") === colon) {
    return trimmed.slice(0, colon);
  }
  return trimmed;
}
