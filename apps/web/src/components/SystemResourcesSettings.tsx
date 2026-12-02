import { Button, SectionHeading } from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useState } from "react";
import { useSpaceQueries } from "../lib/query";
import { rpc } from "../lib/rpc";
import { errorText } from "../lib/user-error";

type SystemResourcesData = Awaited<ReturnType<typeof rpc.deployment.systemResources>>;
type SystemCleanupData = Awaited<ReturnType<typeof rpc.deployment.runSystemCleanup>>;

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let idx = 0;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx += 1;
  }
  return `${value >= 10 ? value.toFixed(1) : value.toFixed(2)} ${units[idx]}`;
}

function formatUptime(seconds: number): string {
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const mins = Math.floor((seconds % 3600) / 60);
  if (days > 0) return `${days}d ${hours}h ${mins}m`;
  if (hours > 0) return `${hours}h ${mins}m`;
  return `${mins}m`;
}

function UsageBar({ percent }: { percent: number }) {
  const clamped = Math.max(0, Math.min(100, percent));
  const tone = clamped >= 85 ? "bg-destructive" : clamped >= 65 ? "bg-amber-500" : "bg-primary";
  return (
    <div className="h-2 w-full overflow-hidden rounded-full bg-muted">
      <div
        className={`h-full rounded-full transition-all ${tone}`}
        style={{ width: `${clamped}%` }}
      />
    </div>
  );
}

/**
 * Live server CPU, RAM, disk space left, container usage, and one-click safe cleanup.
 * Admins only. Deployed agents can also read these stats and trigger safe cleanup via tools.
 */
export function SystemResourcesSettings() {
  const me = useQuery(useSpaceQueries().me.queryOptions());
  const isAdmin = Boolean(me.data?.isAdmin);
  const [stats, setStats] = useState<SystemResourcesData | null>(null);
  const [loading, setLoading] = useState(false);
  const [cleaning, setCleaning] = useState(false);
  const [cleanupResult, setCleanupResult] = useState<SystemCleanupData | null>(null);
  const [error, setError] = useState<string | null>(null);

  const loadStats = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await rpc.deployment.systemResources();
      setStats(data);
    } catch (caught: unknown) {
      setError(errorText(caught, "Could not load system resources"));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!isAdmin) return;
    void loadStats();
  }, [isAdmin, loadStats]);

  if (!isAdmin) return null;

  async function handleCleanup() {
    if (cleaning) return;
    setCleaning(true);
    setError(null);
    setCleanupResult(null);
    try {
      const result = await rpc.deployment.runSystemCleanup({
        cleanCaches: true,
        pruneDocker: true,
        closeBrowserTabs: true,
      });
      setCleanupResult(result);
      setStats(result.resourcesAfter);
    } catch (caught: unknown) {
      setError(errorText(caught, "Could not run system cleanup"));
    } finally {
      setCleaning(false);
    }
  }

  return (
    <section className="space-y-4">
      <div className="flex items-center justify-between gap-3">
        <SectionHeading>System resources &amp; cleanup</SectionHeading>
        <div className="flex items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={loading || cleaning}
            onClick={() => void loadStats()}
          >
            {loading ? "Refreshing..." : "Refresh"}
          </Button>
          <Button
            type="button"
            variant="default"
            size="sm"
            disabled={cleaning}
            onClick={() => void handleCleanup()}
          >
            {cleaning ? "Cleaning..." : "Clean useless caches & idle containers"}
          </Button>
        </div>
      </div>

      <p className="text-body-sm text-muted-foreground">
        Live CPU, RAM, and disk space left on this server. Your bots can also inspect these stats
        and run safe cleanup automatically via the built-in system tools.
      </p>

      {stats ? (
        <div className="space-y-4 rounded-lg border border-border p-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-1.5">
              <div className="flex items-center justify-between text-body-sm">
                <span className="font-medium">CPU ({stats.cpu.cores} cores)</span>
                <span>{stats.cpu.usagePercent.toFixed(1)}%</span>
              </div>
              <UsageBar percent={stats.cpu.usagePercent} />
              <p className="text-body-sm text-muted-foreground">
                Load avg: {stats.cpu.loadAvg1m} / {stats.cpu.loadAvg5m} / {stats.cpu.loadAvg15m} ·
                Uptime: {formatUptime(stats.uptimeSeconds)}
              </p>
            </div>

            <div className="space-y-1.5">
              <div className="flex items-center justify-between text-body-sm">
                <span className="font-medium">RAM</span>
                <span>
                  {formatBytes(stats.memory.usedBytes)} / {formatBytes(stats.memory.totalBytes)} (
                  {stats.memory.usedPercent.toFixed(1)}%)
                </span>
              </div>
              <UsageBar percent={stats.memory.usedPercent} />
              <p className="text-body-sm text-muted-foreground">
                Available: {formatBytes(stats.memory.availableBytes)}
                {stats.memory.swapTotalBytes > 0
                  ? ` · Swap: ${formatBytes(stats.memory.swapUsedBytes)} / ${formatBytes(stats.memory.swapTotalBytes)}`
                  : ""}
              </p>
            </div>
          </div>

          {stats.disks.length > 0 ? (
            <div className="space-y-2 border-t border-border pt-3">
              <p className="text-body-sm font-medium">Disk storage</p>
              <div className="grid gap-3 sm:grid-cols-2">
                {stats.disks.map((disk) => (
                  <div key={disk.mount} className="space-y-1.5">
                    <div className="flex items-center justify-between text-body-sm">
                      <span className="font-mono">{disk.mount}</span>
                      <span>
                        {formatBytes(disk.freeBytes)} left ({disk.usedPercent.toFixed(1)}% used)
                      </span>
                    </div>
                    <UsageBar percent={disk.usedPercent} />
                    <p className="text-body-sm text-muted-foreground">
                      {formatBytes(disk.usedBytes)} used of {formatBytes(disk.totalBytes)}
                    </p>
                  </div>
                ))}
              </div>
            </div>
          ) : null}

          {stats.containers.length > 0 ? (
            <div className="space-y-2 border-t border-border pt-3">
              <p className="text-body-sm font-medium">Containers ({stats.containers.length})</p>
              <div className="grid gap-1.5 sm:grid-cols-2">
                {stats.containers.map((c) => (
                  <div
                    key={c.name}
                    className="flex items-center justify-between rounded border border-border/60 px-2.5 py-1.5 text-body-sm"
                  >
                    <span className="truncate font-mono">{c.name}</span>
                    <span className="shrink-0 text-muted-foreground">
                      {c.memoryBytes !== undefined ? formatBytes(c.memoryBytes) : c.state}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          ) : null}
        </div>
      ) : null}

      {cleanupResult ? (
        <div className="rounded-lg border border-border bg-muted/40 p-3 text-body-sm space-y-1">
          <p className="font-medium">
            Cleanup finished — freed {cleanupResult.freedMb.toFixed(1)} MB
          </p>
          <ul className="list-disc pl-5 text-muted-foreground space-y-0.5">
            {cleanupResult.actions.map((action) => (
              <li key={action}>{action}</li>
            ))}
          </ul>
        </div>
      ) : null}

      {error ? (
        <p role="alert" className="text-body-sm text-destructive">
          {error}
        </p>
      ) : null}
    </section>
  );
}
