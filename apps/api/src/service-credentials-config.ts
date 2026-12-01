import { ORPCError } from "@orpc/server";
import type { SecretStore } from "@rakazo/adapter-kit";
import {
  DEPLOYMENT_SERVICE_CREDENTIALS_RECORD,
  fetchApifyActorsFromSource,
  fetchDecisionProviderModels,
  loadServiceCredentials,
  loadTelegramOwnerUserIds,
} from "@rakazo/adapters";
import type {
  Actor,
  ApifyActorsFetch,
  ApifyActorsFetchResult,
  DecisionEngineConfig,
  DecisionModelsFetch,
  DecisionModelsFetchResult,
  ServiceCredentialKey,
  ServiceCredentialsClear,
  ServiceCredentialsStatus,
  ServiceCredentialsUpdate,
  StoredServiceCredentials,
} from "@rakazo/contracts";
import {
  DEFAULT_DECISION_ENGINE_CONFIG,
  parseTelegramOwnerUserIds,
  SERVICE_CREDENTIAL_KEYS,
} from "@rakazo/contracts";
import { signupPolicyFromEnv } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { Prisma, runAsSystem, withTransactionRetry } from "@rakazo/db";
import { requireAdmin } from "./admins.js";
import type { RouterDeps } from "./router.js";

export interface ServiceCredentialsConfigDeps {
  prisma: PrismaClient;
  secrets: Pick<SecretStore, "put" | "load" | "delete">;
  env: Pick<RouterDeps["env"], "adminEmails" | "signupsEnabled" | "signupAllowlist">;
}

/** Which keys are saved. The values themselves never leave the server. */
function keyStatusOf(credentials: StoredServiceCredentials): Record<ServiceCredentialKey, boolean> {
  const status = {} as Record<ServiceCredentialKey, boolean>;
  for (const key of SERVICE_CREDENTIAL_KEYS) status[key] = Boolean(credentials[key]);
  return status;
}

/** The full settings view: which keys are set, plus the owner allowlist (not a secret). */
function decisionEngineOf(credentials: StoredServiceCredentials): DecisionEngineConfig {
  return {
    ...DEFAULT_DECISION_ENGINE_CONFIG,
    ...credentials.decisionEngine,
  };
}

async function statusOf(
  deps: ServiceCredentialsConfigDeps,
  credentials: StoredServiceCredentials,
): Promise<ServiceCredentialsStatus> {
  return {
    ...keyStatusOf(credentials),
    telegramOwnerUserIds: await loadTelegramOwnerUserIds(deps.prisma),
    signupsEnabled: await loadSignupsEnabled(deps),
    ...(credentials.monidEnabled !== undefined ? { monidEnabled: credentials.monidEnabled } : {}),
    ...(credentials.maxToolCallsPerTurn !== undefined
      ? { maxToolCallsPerTurn: credentials.maxToolCallsPerTurn }
      : {}),
    ...(credentials.autoFailoverEnabled !== undefined
      ? { autoFailoverEnabled: credentials.autoFailoverEnabled }
      : {}),
    ...(credentials.codeMode !== undefined ? { codeMode: credentials.codeMode } : {}),
    ...(credentials.autoStopBrowserEnabled !== undefined
      ? { autoStopBrowserEnabled: credentials.autoStopBrowserEnabled }
      : {}),
    ...(credentials.apifyActors !== undefined ? { apifyActors: credentials.apifyActors } : {}),
    ...(credentials.decisionEngine ? { decisionEngine: decisionEngineOf(credentials) } : {}),
  };
}

/**
 * Whether new accounts are admitted, as the signup gate decides it: the
 * deployment record once a policy has been saved there, the environment
 * until then.
 */
async function loadSignupsEnabled(deps: ServiceCredentialsConfigDeps): Promise<boolean> {
  const stored = await deps.prisma.deploymentSettings.findUnique({
    where: { id: "default" },
    select: { signupsEnabled: true, signupPolicyInitialized: true },
  });
  if (stored?.signupPolicyInitialized) return stored.signupsEnabled;
  return signupPolicyFromEnv({
    signupsEnabled: deps.env.signupsEnabled,
    signupAllowlist: deps.env.signupAllowlist,
  }).enabled;
}

export async function getServiceCredentials(
  deps: ServiceCredentialsConfigDeps,
  actor: Actor,
): Promise<ServiceCredentialsStatus> {
  await requireAdmin(deps, actor.userId);
  return statusOf(deps, await loadServiceCredentials(deps.prisma, deps.secrets));
}

export async function updateServiceCredentials(
  deps: ServiceCredentialsConfigDeps,
  actor: Actor,
  input: ServiceCredentialsUpdate,
): Promise<ServiceCredentialsStatus> {
  await requireAdmin(deps, actor.userId);
  const current = await loadServiceCredentials(deps.prisma, deps.secrets);
  const next: StoredServiceCredentials = { ...current };
  // Blank fields keep the saved key, so an admin never has to see it again.
  for (const key of SERVICE_CREDENTIAL_KEYS) {
    const value = input[key]?.trim();
    if (value) next[key] = value;
  }
  if (input.monidEnabled !== undefined) {
    next.monidEnabled = input.monidEnabled;
  }
  if (input.maxToolCallsPerTurn !== undefined) {
    next.maxToolCallsPerTurn = input.maxToolCallsPerTurn;
    process.env.MAX_TOOL_CALLS_PER_TURN = String(input.maxToolCallsPerTurn);
  }
  if (input.autoFailoverEnabled !== undefined) {
    next.autoFailoverEnabled = input.autoFailoverEnabled;
  }
  if (input.codeMode !== undefined) {
    next.codeMode = input.codeMode;
  }
  if (input.autoStopBrowserEnabled !== undefined) {
    next.autoStopBrowserEnabled = input.autoStopBrowserEnabled;
  }
  if (input.apifyActors !== undefined) {
    next.apifyActors = input.apifyActors;
  }
  if (input.decisionEngine) {
    next.decisionEngine = {
      ...decisionEngineOf(current),
      ...input.decisionEngine,
    };
  }
  await storeServiceCredentials(deps, actor, next);
  // The allowlist is not a key: it is stored in the clear, and a present
  // field replaces it — an empty one turns the allowlist off.
  if (input.telegramOwnerUserIds !== undefined) {
    await storeTelegramOwnerUserIds(deps, parseTelegramOwnerUserIds(input.telegramOwnerUserIds));
  }
  // Saved on the deployment record like the allowlist; saving it marks the
  // record as the signup policy in force, so the gate stops following the
  // environment from then on.
  if (input.signupsEnabled !== undefined) {
    await storeSignupsEnabled(deps, input.signupsEnabled);
  }
  return statusOf(deps, next);
}

export async function clearServiceCredentials(
  deps: ServiceCredentialsConfigDeps,
  actor: Actor,
  input: ServiceCredentialsClear,
): Promise<ServiceCredentialsStatus> {
  await requireAdmin(deps, actor.userId);
  const current = await loadServiceCredentials(deps.prisma, deps.secrets);
  const next: StoredServiceCredentials = { ...current };
  for (const key of input.keys) delete next[key];
  await storeServiceCredentials(deps, actor, next);
  return statusOf(deps, next);
}

/** Saves the account-creation switch on the deployment record, in the clear. */
async function storeSignupsEnabled(
  deps: ServiceCredentialsConfigDeps,
  signupsEnabled: boolean,
): Promise<void> {
  await runAsSystem("an admin changes whether new accounts may be created", () =>
    deps.prisma.deploymentSettings.upsert({
      where: { id: "default" },
      create: { id: "default", signupsEnabled, signupPolicyInitialized: true },
      update: { signupsEnabled, signupPolicyInitialized: true },
    }),
  );
}

/** Saves the owner allowlist on the deployment record, normalized to clean numeric IDs. */
async function storeTelegramOwnerUserIds(
  deps: ServiceCredentialsConfigDeps,
  ownerUserIds: string[],
): Promise<void> {
  const value = ownerUserIds.join(",");
  await runAsSystem("an admin saves the Telegram owner allowlist", () =>
    deps.prisma.deploymentSettings.upsert({
      where: { id: "default" },
      create: { id: "default", telegramOwnerUserIds: value },
      update: { telegramOwnerUserIds: value },
    }),
  );
}

async function storeServiceCredentials(
  deps: ServiceCredentialsConfigDeps,
  actor: Actor,
  credentials: StoredServiceCredentials,
): Promise<void> {
  const forget = (ciphertext: string) =>
    deps.secrets.delete(ciphertext, DEPLOYMENT_SERVICE_CREDENTIALS_RECORD).catch(() => undefined);
  if (Object.keys(credentials).length === 0) {
    // Nothing left: clear the record and forget the sealed value it held.
    const removed = await runAsSystem("an admin clears the saved service keys", () =>
      deps.prisma.$transaction(async (tx) => {
        const current = await tx.deploymentSettings.findUnique({
          where: { id: "default" },
          select: { serviceCredentialsCipher: true },
        });
        await tx.deploymentSettings.upsert({
          where: { id: "default" },
          create: { id: "default", serviceCredentialsCipher: null },
          update: { serviceCredentialsCipher: null },
        });
        return current?.serviceCredentialsCipher;
      }),
    );
    if (removed) await forget(removed);
    return;
  }
  // Owned by the deployment row, not a user or space, so no account deletion removes it.
  const stored = await deps.secrets.put(
    JSON.stringify(credentials),
    {
      operationId: "service-credentials-config",
      traceId: "service-credentials-config",
      spaceId: actor.spaceId,
      userId: actor.userId,
      signal: new AbortController().signal,
    },
    { recordId: DEPLOYMENT_SERVICE_CREDENTIALS_RECORD },
  );
  let replaced: string | null | undefined;
  try {
    // Read what this save replaces in the same transaction, so concurrent saves each remove theirs.
    replaced = await withTransactionRetry(() =>
      runAsSystem("an admin saves service keys", () =>
        deps.prisma.$transaction(
          async (tx) => {
            const current = await tx.deploymentSettings.findUnique({
              where: { id: "default" },
              select: { serviceCredentialsCipher: true },
            });
            await tx.deploymentSettings.upsert({
              where: { id: "default" },
              create: { id: "default", serviceCredentialsCipher: stored.ciphertext },
              update: { serviceCredentialsCipher: stored.ciphertext },
            });
            return current?.serviceCredentialsCipher;
          },
          { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
        ),
      ),
    );
  } catch (error) {
    await forget(stored.ciphertext);
    throw error;
  }
  if (replaced && replaced !== stored.ciphertext) await forget(replaced);
}

export async function fetchDecisionModels(
  deps: ServiceCredentialsConfigDeps,
  actor: Actor,
  input: DecisionModelsFetch,
): Promise<DecisionModelsFetchResult> {
  await requireAdmin(deps, actor.userId);
  const current = await loadServiceCredentials(deps.prisma, deps.secrets);
  const savedKey = input.provider === "drex" ? current.naceApiKey : current.typesafeApiKey;
  const savedBaseUrl =
    input.provider === "drex"
      ? current.decisionEngine?.drexBaseUrl
      : current.decisionEngine?.jevBaseUrl;
  return fetchDecisionProviderModels({
    provider: input.provider,
    baseUrl: input.baseUrl?.trim() || savedBaseUrl,
    apiKey: input.apiKey?.trim() || savedKey,
  });
}

export async function getModelAutoFailover(
  deps: Pick<ServiceCredentialsConfigDeps, "prisma" | "secrets">,
): Promise<boolean> {
  const current = await loadServiceCredentials(deps.prisma, deps.secrets);
  return current.autoFailoverEnabled !== false;
}

export async function setModelAutoFailover(
  deps: Pick<ServiceCredentialsConfigDeps, "prisma" | "secrets">,
  actor: Actor,
  enabled: boolean,
): Promise<boolean> {
  const current = await loadServiceCredentials(deps.prisma, deps.secrets);
  const next: StoredServiceCredentials = { ...current, autoFailoverEnabled: enabled };
  await storeServiceCredentials(deps as ServiceCredentialsConfigDeps, actor, next);
  return enabled;
}

export async function fetchApifyActors(
  deps: ServiceCredentialsConfigDeps,
  actor: Actor,
  input: ApifyActorsFetch,
): Promise<ApifyActorsFetchResult> {
  await requireAdmin(deps, actor.userId);
  const current = await loadServiceCredentials(deps.prisma, deps.secrets);
  const token = (input.apiKey?.trim() || current.apifyApiKey || "").trim();
  if (!token) {
    throw new ORPCError("BAD_REQUEST", {
      message: "Enter or save an Apify API token first before loading your actors.",
    });
  }
  try {
    const { actors, target } = await fetchApifyActorsFromSource(token, input.source);
    const label =
      target.kind === "user"
        ? `@${target.username}`
        : target.kind === "actor"
          ? target.actorId.replace("~", "/")
          : "your Apify account";
    return {
      actors,
      source: "live",
      note:
        actors.length > 0
          ? `Loaded ${actors.length} actor${actors.length === 1 ? "" : "s"} from ${label}.`
          : `No actors found for ${label}.`,
    };
  } catch (error) {
    throw new ORPCError("BAD_GATEWAY", {
      message: error instanceof Error ? error.message : "Could not load Apify actors.",
    });
  }
}
