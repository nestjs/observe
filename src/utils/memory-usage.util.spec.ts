import * as os from "node:os";
import {
  memoryPercentageUsed,
  readMemoryCeilings,
} from "./memory-usage.util.js";

const MB = 1024 * 1024;

describe("readMemoryCeilings", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("takes the container's limit over the host's memory", () => {
    vi.spyOn(process, "constrainedMemory").mockReturnValue(512 * MB);

    expect(readMemoryCeilings().process).toBe(512 * MB);
  });

  it.each([
    ["no limit is known", 0],
    ["cgroup v1 reports no limit as a number near 2^64", 18446744073709552000],
  ])("falls back to the host's memory when %s", (_, limit) => {
    vi.spyOn(process, "constrainedMemory").mockReturnValue(limit);

    expect(readMemoryCeilings().process).toBe(os.totalmem());
  });

  it("reads the limit V8 keeps the heap under", () => {
    expect(readMemoryCeilings().heap).toBeGreaterThan(0);
  });
});

describe("memoryPercentageUsed", () => {
  it("measures the resident set against the container's limit", () => {
    expect(
      memoryPercentageUsed(
        { rss: 384 * MB, heapUsed: 10 * MB },
        { process: 512 * MB, heap: 256 * MB },
      ),
    ).toBe(75);
  });

  it("reports the heap when V8's limit is the nearer one", () => {
    // Ends as "JavaScript heap out of memory" with the container half empty.
    expect(
      memoryPercentageUsed(
        { rss: 1024 * MB, heapUsed: 900 * MB },
        { process: 4096 * MB, heap: 1000 * MB },
      ),
    ).toBe(90);
  });

  it("goes by the resident set when V8 reports no limit", () => {
    expect(
      memoryPercentageUsed(
        { rss: 100 * MB, heapUsed: 50 * MB },
        { process: 1000 * MB, heap: 0 },
      ),
    ).toBe(10);
  });
});
