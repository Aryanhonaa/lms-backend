import type { CookieOptions, Request, Response } from "express";
import { SESSION_COOKIE_NAME, SESSION_TTL_MS } from "../config/env";
import { sessionCookieSecure } from "./cookie-policy";

function cookieOptions(req: Request, includeMaxAge: boolean): CookieOptions {
  return {
    httpOnly: true,
    secure: sessionCookieSecure(req),
    // Lax is accepted on http:// and https:// and is sent on same-site fetches
    // (localhost, or the same LAN host on another port). SameSite=None is
    // rejected unless Secure is set, so it cannot be used for plain HTTP.
    sameSite: "lax",
    path: "/",
    ...(includeMaxAge ? { maxAge: SESSION_TTL_MS } : {}),
  };
}

export function setSessionCookie(res: Response, token: string, req: Request): void {
  res.cookie(SESSION_COOKIE_NAME, token, cookieOptions(req, true));
}

export function clearSessionCookie(res: Response, req: Request): void {
  res.clearCookie(SESSION_COOKIE_NAME, cookieOptions(req, false));
}
