import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ObserveModuleOptionsWithDefaults } from "../interfaces/observe-options.interface.js";
import { NodeRuntimeMetricsService } from "../services/node-runtime-metrics.service.js";
import { ObserveAgentSharedBuffer } from "./observe-agent.shared-buffer.js";
import { ObserveAgentWorker } from "./observe-agent.worker.js";

const peers = vi.hoisted(() => ({ canBeLookedUp: true, passed: false }));

vi.mock("../utils/optional-peer.util.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../utils/optional-peer.util.js")>()),
  canLookUpPeers: () => peers.canBeLookedUp,
  hasPassedPackages: () => peers.passed,
}));

/**
 * The one line that tells a bundled application what it loses. Without it, a
 * package the bundle hides looks like one the application does not use.
 */
describe("ObserveAgentWorker's notice in a bundled application", () => {
  let agent: ObserveAgentWorker;

  const warningsOf = (options: Partial<ObserveModuleOptionsWithDefaults>) => {
    const resolved = {
      serviceId: "svc",
      appKey: "k",
      appSecret: "s",
      runtimeMetrics: false,
      ...options,
    } as ObserveModuleOptionsWithDefaults;
    agent = new ObserveAgentWorker(
      new ObserveAgentSharedBuffer(resolved),
      resolved,
      {} as NodeRuntimeMetricsService,
    );
    const internals = agent as unknown as {
      logger: { log: () => void; warn: (message: string) => void };
      initializeWorker: () => void;
      flushInterval: NodeJS.Timeout;
    };
    // No thread: only what is said on the way up is of interest here.
    vi.spyOn(internals, "initializeWorker").mockImplementation(() => undefined);
    vi.spyOn(internals.logger, "log").mockImplementation(() => undefined);
    const warn = vi
      .spyOn(internals.logger, "warn")
      .mockImplementation(() => undefined);
    agent.onModuleInit();
    clearInterval(internals.flushInterval);
    return warn.mock.calls
      .map(([message]) => message)
      .filter((message) => message.includes("cannot look up the packages"));
  };

  beforeEach(() => {
    peers.canBeLookedUp = false;
    peers.passed = false;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("says once what will not be recorded, and what to do", () => {
    const warnings = warningsOf({});

    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("--bundle-dependencies");
    expect(warnings[0]).toContain("Database queries");
    expect(warnings[0]).toContain("will not be recorded");
    expect(warnings[0]).toContain("ObserveModule.forRoot({ packages })");
    expect(warnings[0]).toContain("build without bundling");
  });

  it("stays quiet where packages can be looked up", () => {
    peers.canBeLookedUp = true;

    expect(warningsOf({})).toEqual([]);
  });

  it("stays quiet when the application passes its packages", () => {
    peers.passed = true;

    expect(warningsOf({})).toEqual([]);
  });

  it("stays quiet when the agent records or sends nothing anyway", () => {
    expect(warningsOf({ enabled: false })).toEqual([]);
    expect(warningsOf({ appKey: "", appSecret: "" })).toEqual([]);
  });
});
