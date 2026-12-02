import { describe, expect, it, vi } from "vitest";
import {
  buildSystemResourcesTools,
  collectSystemResources,
  runSafeSystemCleanup,
  runSystemResourcesTool,
  SYSTEM_CLEANUP_TOOL_NAME,
  SYSTEM_RESOURCES_TOOL_NAME,
} from "./system-resources-tools.js";

describe("system-resources-tools", () => {
  it("collects live CPU, memory, and disk stats without supervisor", async () => {
    const snap = await collectSystemResources({ diskMounts: ["/"] });
    expect(snap.cpu.cores).toBeGreaterThanOrEqual(1);
    expect(snap.cpu.usagePercent).toBeGreaterThanOrEqual(0);
    expect(snap.memory.totalBytes).toBeGreaterThan(0);
    expect(snap.memory.usedPercent).toBeGreaterThanOrEqual(0);
    expect(snap.disks.length).toBeGreaterThanOrEqual(1);
    expect(snap.disks[0]?.mount).toBe("/");
    expect(snap.disks[0]?.totalBytes).toBeGreaterThan(0);
  });

  it("merges supervisor container stats when configured", async () => {
    const fetchFn = vi.fn(async () => ({
      ok: true,
      json: async () => ({
        containers: [
          {
            name: "rakazo-vault-1",
            state: "running",
            status: "Up 5 minutes",
            memoryBytes: 5 * 1024 * 1024,
          },
        ],
      }),
    })) as unknown as typeof fetch;

    const snap = await collectSystemResources({
      supervisorUrl: "http://supervisor:7091",
      supervisorToken: "test-token",
      fetchFn,
      diskMounts: ["/"],
    });
    expect(snap.containers).toHaveLength(1);
    expect(snap.containers[0]?.name).toBe("rakazo-vault-1");
  });

  it("runs safe cleanup across supervisor and browser tabs", async () => {
    const fetchFn = vi.fn(async (url: string | URL, init?: RequestInit) => {
      const s = String(url);
      if (s.endsWith("/tabs") && init?.method === "GET") {
        return { ok: true, json: async () => ({ tabs: [{ id: "tab-1" }] }) };
      }
      if (s.includes("/tabs/tab-1") && init?.method === "DELETE") {
        return { ok: true, json: async () => ({ ok: true }) };
      }
      if (s.endsWith("/system/cleanup") && init?.method === "POST") {
        return {
          ok: true,
          json: async () => ({
            freedBytes: 50 * 1024 * 1024,
            cachesCleaned: 2,
            containersRemoved: 1,
            imagesPruned: 3,
            actions: ["Pruned 3 dangling Docker images"],
          }),
        };
      }
      if (s.endsWith("/system/resources")) {
        return { ok: true, json: async () => ({ containers: [] }) };
      }
      return { ok: false, json: async () => ({}) };
    }) as unknown as typeof fetch;

    const res = await runSafeSystemCleanup({
      supervisorUrl: "http://supervisor:7091",
      supervisorToken: "test-token",
      browserUrl: "http://127.0.0.1:9377",
      fetchFn,
      diskMounts: ["/"],
    });
    expect(res.ok).toBe(true);
    expect(res.browserTabsClosed).toBe(1);
    expect(res.containersRemoved).toBe(1);
    expect(res.imagesPruned).toBe(3);
    expect(res.freedMb).toBeGreaterThanOrEqual(50);
  });

  it("exposes both agent tools and executes them", async () => {
    const tools = buildSystemResourcesTools();
    expect(tools.map((t) => t.name)).toEqual([
      SYSTEM_RESOURCES_TOOL_NAME,
      SYSTEM_CLEANUP_TOOL_NAME,
    ]);
    const out = JSON.parse(
      await runSystemResourcesTool(SYSTEM_RESOURCES_TOOL_NAME, {}, { diskMounts: ["/"] }),
    );
    expect(out.memory.totalBytes).toBeGreaterThan(0);
  });
});
