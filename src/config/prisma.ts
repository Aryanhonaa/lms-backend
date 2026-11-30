import { PrismaClient } from "../generated/prisma";
import { env } from "./env";

const globalForPrisma = globalThis as unknown as {
  prisma?: PrismaClient;
};

/** Keep pool params modest so remote Postgres + login fan-out don't stall waiting for connections. */
function databaseUrlWithPool(url: string): string {
  if (/[?&]connection_limit=/.test(url)) {
    return url;
  }
  const join = url.includes("?") ? "&" : "?";
  return `${url}${join}connection_limit=10&pool_timeout=20&connect_timeout=10`;
}

export const prisma =
  globalForPrisma.prisma ??
  new PrismaClient({
    log: process.env.NODE_ENV === "development" ? ["error", "warn"] : ["error"],
    datasources: { db: { url: databaseUrlWithPool(env.databaseUrl) } },
  });

if (process.env.NODE_ENV !== "production") {
  globalForPrisma.prisma = prisma;
}
