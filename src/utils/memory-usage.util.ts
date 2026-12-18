import * as os from "node:os";
import { getHeapStatistics } from "node:v8";

/** The two limits a process can run out of memory against, in bytes. */
export interface MemoryCeilings {
  /** What the resident set may reach: the container's limit, or the host. */
  process: number;
  /** What V8 lets the JavaScript heap grow to; 0 when it does not say. */
  heap: number;
}

/**
 * Reads the ceilings this process runs under.
 *
 * `os.totalmem()` alone is the host's memory, also inside a container: a
 * process about to be killed at a 512 MB limit on a 16 GB host read as 3%.
 * `process.constrainedMemory()` is the container's limit. It answers 0 where
 * there is none to know, and a number near 2^64 on cgroup v1 without one, so
 * only a limit below the host's memory counts.
 */
export function readMemoryCeilings(): MemoryCeilings {
  const total = os.totalmem();
  // Absent on runtimes that only imitate Node.
  const limit = (
    process as { constrainedMemory?: () => number | undefined }
  ).constrainedMemory?.();
  return {
    process: limit && limit > 0 && limit < total ? limit : total,
    heap: getHeapStatistics().heap_size_limit,
  };
}

/**
 * How close the process is to running out of memory, in percent: the nearer
 * of its two ceilings. The kernel ends a process whose resident set passes
 * the container's limit, and V8 one whose heap passes its own, which can
 * happen with most of the container's memory still free.
 */
export function memoryPercentageUsed(
  usage: { rss: number; heapUsed: number },
  ceilings: MemoryCeilings,
): number {
  const resident = usage.rss / ceilings.process;
  const heap = ceilings.heap > 0 ? usage.heapUsed / ceilings.heap : 0;
  return Math.max(resident, heap) * 100;
}
