import { getDiagnosticRingBuffer, redactSensitiveText } from "@rakazo/logging";
import { renderDiagnostics } from "../diagnostics.js";
import { collectDiagnostics, diagnosticsEnvFields } from "../diagnostics-collect.js";
import type { RouterContext } from "./context.js";

const RECENT_ERROR_RUNS = 25;

export function diagnosticsRoutes(ctx: RouterContext) {
  const { deps, authed } = ctx;
  return {
    diagnostics: {
      // The same redacted report as the operator CLI, scoped to the signed-in
      // user's own bots and runs, so it can be copied and shared for support.
      report: authed.diagnostics.report.handler(async ({ context }) => {
        const input = await collectDiagnostics(diagnosticsEnvFields(deps.env), deps.prisma, {
          userId: context.actor.userId,
        });
        return { report: renderDiagnostics(input) };
      }),
      // Fast-scannable structured diagnostic log bundle: grouped issue index,
      // recent redacted warn/error server events, process memory telemetry, and
      // the signed-in user's recent failed runs.
      logs: authed.diagnostics.logs.handler(async ({ context }) => {
        const ring = getDiagnosticRingBuffer();
        const serverEvents = ring.snapshot();
        const issueIndex = ring.summarizeIssues(serverEvents).map((item) => ({
          fingerprint: item.fingerprint,
          level: item.level,
          service: item.service,
          count: item.count,
          firstSeen: item.firstSeen,
          lastSeen: item.lastSeen,
          ...(item.sample.op ? { op: item.sample.op } : {}),
          ...(item.sample.code ? { code: item.sample.code } : {}),
          ...(item.sample.errorName ? { errorName: item.sample.errorName } : {}),
          ...(item.sample.errorMsg ? { errorMsg: item.sample.errorMsg } : {}),
          msg: item.sample.msg,
        }));
        const [failedRuns, accountMainRows, spaceOverrideRows] = await Promise.all([
          deps.prisma.run.findMany({
            where: {
              bot: { userId: context.actor.userId },
              error: { not: null },
            },
            select: {
              id: true,
              botId: true,
              status: true,
              trigger: true,
              createdAt: true,
              error: true,
            },
            orderBy: { createdAt: "desc" },
            take: RECENT_ERROR_RUNS,
          }),
          deps.prisma.userModelRoleChoice
            ?.findMany?.({
              where: { userId: context.actor.userId, role: "main" },
              select: { provider: true, modelId: true },
              orderBy: { position: "asc" },
            })
            .catch(() => []) ?? Promise.resolve([]),
          deps.prisma.spaceModelRoleChoice
            ?.findMany?.({
              where: { userId: context.actor.userId, role: "main" },
              select: { spaceId: true, provider: true, modelId: true },
              orderBy: [{ spaceId: "asc" }, { position: "asc" }],
            })
            .catch(() => []) ?? Promise.resolve([]),
        ]);
        const spaceOverrideMap = new Map<string, string[]>();
        for (const row of spaceOverrideRows) {
          const list = spaceOverrideMap.get(row.spaceId) ?? [];
          list.push(`${row.provider}/${row.modelId}`);
          spaceOverrideMap.set(row.spaceId, list);
        }
        const mem = process.memoryUsage();
        return {
          format: "rakazo-diagnostic-log-v1" as const,
          generatedAt: new Date().toISOString(),
          runtime: {
            nodeVersion: process.version,
            gitSha: deps.env.gitSha ?? null,
            rssMb: Math.round((mem.rss / (1024 * 1024)) * 10) / 10,
            heapUsedMb: Math.round((mem.heapUsed / (1024 * 1024)) * 10) / 10,
            uptimeSec: Math.round(process.uptime()),
          },
          issueIndex,
          serverEvents,
          modelDefaults: {
            accountMain: accountMainRows.map((row) => `${row.provider}/${row.modelId}`),
            spaceOverrides: [...spaceOverrideMap.entries()].map(([spaceId, models]) => ({
              spaceId,
              models,
            })),
          },
          recentRunErrors: failedRuns.map((run) => ({
            runId: run.id,
            botId: run.botId,
            status: run.status,
            trigger: run.trigger,
            createdAt: run.createdAt.toISOString(),
            error: redactSensitiveText(run.error ?? "").slice(0, 320),
          })),
        };
      }),
    },
  };
}
