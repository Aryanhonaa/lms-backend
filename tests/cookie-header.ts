export function setCookieHeaders(headers: { "set-cookie"?: string | string[] }): string[] {
  const raw = headers["set-cookie"];
  if (!raw) {
    return [];
  }
  return Array.isArray(raw) ? raw : [raw];
}

export function cookieAttributes(setCookie: string): string[] {
  return setCookie
    .split(";")
    .slice(1)
    .map((part) => part.trim().toLowerCase())
    .filter((part) => part.length > 0);
}

export function sessionSetCookie(headers: { "set-cookie"?: string | string[] }): string {
  const header = setCookieHeaders(headers).find((value) => value.startsWith("lms_session="));
  if (!header) {
    throw new Error("Missing session cookie");
  }
  return header;
}
