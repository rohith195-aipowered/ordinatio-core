import { describe, expect, it, vi } from "vitest";
import { ProductionExecutionWorker } from "../src/host/production-execution-worker.js";
import type { RunRecord } from "../src/core/types.js";

const run = { id: "run-a" } as RunRecord;
const pause = (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms));

describe("ProductionExecutionWorker", () => {
  it("drains no more than its configured batch before polling again", async () => {
    const executeNext = vi.fn()
      .mockResolvedValueOnce(run)
      .mockResolvedValueOnce(run)
      .mockResolvedValueOnce(null)
      .mockResolvedValue(null);
    const worker = new ProductionExecutionWorker({
      production: { host: { executeNext }, config: { workerId: "worker-a" } } as never, workerId: "worker-a", pollIntervalMs: 100, batchSize: 2, onError: vi.fn(),
    });
    worker.start();
    await pause(10);
    // A batch of two must stop here and wait for the 100 ms poll interval.
    expect(executeNext).toHaveBeenCalledTimes(2);
    await worker.stop();
    expect(worker.isRunning).toBe(false);
  });

  it("reports failures and continues polling without overlapping calls", async () => {
    let active = 0;
    let maxActive = 0;
    const onError = vi.fn();
    const executeNext = vi.fn(async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await pause(1);
      active -= 1;
      if (executeNext.mock.calls.length === 1) throw new Error("temporary database failure");
      return null;
    });
    const worker = new ProductionExecutionWorker({
      production: { host: { executeNext }, config: { workerId: "worker-a" } } as never, workerId: "worker-a", pollIntervalMs: 100, onError,
    });
    worker.start();
    await pause(120);
    await worker.stop();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(executeNext.mock.calls.length).toBeGreaterThan(1);
    expect(maxActive).toBe(1);
  });

  it("waits for in-flight work during graceful shutdown and rejects duplicate starts", async () => {
    let finish!: () => void;
    const executeNext = vi.fn(() => new Promise<null>((resolve) => { finish = () => resolve(null); }));
    const worker = new ProductionExecutionWorker({
      production: { host: { executeNext }, config: { workerId: "worker-a" } } as never, workerId: "worker-a", pollIntervalMs: 100, onError: vi.fn(),
    });
    worker.start();
    expect(() => worker.start()).toThrow(/already running/i);
    const stopped = worker.stop();
    expect(worker.isRunning).toBe(false);
    finish();
    await stopped;
    expect(executeNext).toHaveBeenCalledTimes(1);
  });

  it("validates worker identity, polling interval and batch bounds", () => {
    const production = { host: { executeNext: async () => null }, config: { workerId: "worker-a" } } as never;
    expect(() => new ProductionExecutionWorker({ production, workerId: " ", onError: vi.fn() })).toThrow(/identity/i);
    expect(() => new ProductionExecutionWorker({ production, workerId: "worker-b", onError: vi.fn() })).toThrow(/match the production host/i);
    expect(() => new ProductionExecutionWorker({ production, workerId: "worker-a", pollIntervalMs: 99, onError: vi.fn() })).toThrow(/poll interval/i);
    expect(() => new ProductionExecutionWorker({ production, workerId: "worker-a", batchSize: 101, onError: vi.fn() })).toThrow(/batch size/i);
  });
});
