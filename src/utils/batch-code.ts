const MONTHS = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"] as const;

/** New Hired Trainees batch code, e.g. `NHT-OCT26-03`. */
export function buildBatchCode(month: number, year: number, batchNumber: number): string {
  const label = MONTHS[month - 1];
  if (!label) {
    throw new Error(`Invalid month: ${month}`);
  }
  const yy = String(year % 100).padStart(2, "0");
  return `NHT-${label}${yy}-${String(batchNumber).padStart(2, "0")}`;
}

/** Smallest positive batch number that is not already used for this month's codes. */
export function nextFreeBatchNumber(used: Iterable<number>): number {
  const taken = new Set(used);
  let next = 1;
  while (taken.has(next)) {
    next += 1;
  }
  return next;
}
