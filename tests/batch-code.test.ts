import { describe, expect, it } from "vitest";
import { buildBatchCode, nextFreeBatchNumber } from "../src/utils/batch-code";

describe("batch codes", () => {
  it("builds a padded NHT code", () => {
    expect(buildBatchCode(11, 2026, 59)).toBe("NHT-NOV26-59");
  });

  it("skips numbers that are already used, including gaps", () => {
    expect(nextFreeBatchNumber([1, 2, 59])).toBe(3);
    expect(nextFreeBatchNumber([1, 2, 3])).toBe(4);
    expect(nextFreeBatchNumber([])).toBe(1);
  });
});
