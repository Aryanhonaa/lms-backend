import { describe, expect, it } from "vitest";
import { canonicalAppOrigin } from "../src/services/certificate.service";

describe("canonicalAppOrigin", () => {
  it("uses the first origin when CORS_ORIGIN is a comma-separated list", () => {
    expect(
      canonicalAppOrigin("", "http://localhost:3000,http://localhost:3001,https://example.test"),
    ).toBe("http://localhost:3000");
  });

  it("prefers a single public URL and drops a trailing slash", () => {
    expect(canonicalAppOrigin("https://learn.example/", "http://localhost:3000,http://localhost:3001")).toBe(
      "https://learn.example",
    );
  });
});
