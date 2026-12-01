import type { SecretStore } from "@rakazo/adapter-kit";
import type { ServiceCredentialKey, StoredServiceCredentials } from "@rakazo/contracts";
import {
  ApifyActorSummarySchema,
  CodeModeSchema,
  DecisionEngineConfigSchema,
  parseTelegramOwnerUserIds,
  SERVICE_CREDENTIAL_KEYS,
} from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { runAsSystem } from "@rakazo/db";
import type { MessagingEnvironmentValues } from "./messaging-platforms.js";

/** Record id binding the deployment's encrypted service keys to its settings row. */
export const DEPLOYMENT_SERVICE_CREDENTIALS_RECORD = "deployment-service-credentials";

/** Reads a sealed service-credentials payload defensively: anything unexpected is dropped. */
export function parseServiceCredentials(plaintext: string): StoredServiceCredentials {
  let parsed: unknown;
  try {
    parsed = JSON.parse(plaintext);
  } catch {
    return {};
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
  const record = parsed as Record<string, unknown>;
  const credentials: StoredServiceCredentials = {};
  for (const key of SERVICE_CREDENTIAL_KEYS) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) credentials[key] = value.trim();
  }
  if (typeof record.monidEnabled === "boolean") {
    credentials.monidEnabled = record.monidEnabled;
  }
  if (
    typeof record.maxToolCallsPerTurn === "number" &&
    Number.isInteger(record.maxToolCallsPerTurn) &&
    record.maxToolCallsPerTurn >= 0 &&
    record.maxToolCallsPerTurn <= 100_000
  ) {
    credentials.maxToolCallsPerTurn = record.maxToolCallsPerTurn;
  }
  if (typeof record.autoFailoverEnabled === "boolean") {
    credentials.autoFailoverEnabled = record.autoFailoverEnabled;
  }
  if (typeof record.codeMode === "string") {
    const parsedCodeMode = CodeModeSchema.safeParse(record.codeMode);
    if (parsedCodeMode.success) {
      credentials.codeMode = parsedCodeMode.data;
    }
  }
  if (typeof record.autoStopBrowserEnabled === "boolean") {
    credentials.autoStopBrowserEnabled = record.autoStopBrowserEnabled;
  }
  if (Array.isArray(record.apifyActors)) {
    credentials.apifyActors = record.apifyActors
      .map((item) => ApifyActorSummarySchema.safeParse(item))
      .filter((r) => r.success)
      .map((r) => r.data);
  }
  if (
    record.decisionEngine &&
    typeof record.decisionEngine === "object" &&
    !Array.isArray(record.decisionEngine)
  ) {
    const parsedEngine = DecisionEngineConfigSchema.partial().safeParse(record.decisionEngine);
    if (parsedEngine.success && Object.keys(parsedEngine.data).length > 0) {
      credentials.decisionEngine = parsedEngine.data;
    }
  }
  return credentials;
}

/**
 * The service keys an admin saved in Settings, unsealed. Reads forgive: a
 * record that cannot be read means no saved keys, so a damaged record never
 * takes the deployment's bots down.
 */
export async function loadServiceCredentials(
  prisma: PrismaClient,
  secrets: Pick<SecretStore, "load">,
): Promise<StoredServiceCredentials> {
  const row = await runAsSystem("read the deployment's service credentials", () =>
    prisma.deploymentSettings.findUnique({
      where: { id: "default" },
      select: { serviceCredentialsCipher: true },
    }),
  );
  if (!row?.serviceCredentialsCipher) return {};
  try {
    return parseServiceCredentials(
      await secrets.load(row.serviceCredentialsCipher, DEPLOYMENT_SERVICE_CREDENTIALS_RECORD),
    );
  } catch {
    return {};
  }
}

/**
 * The owner Telegram user IDs an admin saved in Settings, as clean numeric
 * IDs. Reads forgive like the credentials above: an unreadable or damaged
 * value parses to the IDs it can, so it never takes the bots down and never
 * crashes ingress. An empty list means the allowlist is off.
 */
export async function loadTelegramOwnerUserIds(prisma: PrismaClient): Promise<string[]> {
  try {
    const row = await runAsSystem("read the deployment's Telegram owner allowlist", () =>
      prisma.deploymentSettings.findUnique({
        where: { id: "default" },
        select: { telegramOwnerUserIds: true },
      }),
    );
    return parseTelegramOwnerUserIds(row?.telegramOwnerUserIds ?? "");
  } catch {
    return [];
  }
}

type MessagingCredentialField =
  | "telegramBotToken"
  | "telegramWebhookSecret"
  | "whatsappAccessToken"
  | "whatsappPhoneNumberId"
  | "whatsappAppSecret"
  | "whatsappVerifyToken";

/** Which saved keys belong to a messaging platform, and the environment field each one fills. */
const MESSAGING_CREDENTIAL_FIELDS: Partial<Record<ServiceCredentialKey, MessagingCredentialField>> =
  {
    telegramBotToken: "telegramBotToken",
    telegramWebhookSecret: "telegramWebhookSecret",
    whatsappAccessToken: "whatsappAccessToken",
    whatsappPhoneNumberId: "whatsappPhoneNumberId",
    whatsappAppSecret: "whatsappAppSecret",
    whatsappVerifyToken: "whatsappVerifyToken",
  };

/**
 * Saved messaging keys fill only the fields the environment leaves unset:
 * an environment variable always wins over a key saved in Settings.
 */
export function mergeServiceCredentialsIntoMessagingEnv(
  env: MessagingEnvironmentValues,
  credentials: StoredServiceCredentials,
): MessagingEnvironmentValues {
  const merged = { ...env };
  for (const key of SERVICE_CREDENTIAL_KEYS) {
    const field = MESSAGING_CREDENTIAL_FIELDS[key];
    const saved = credentials[key]?.trim();
    if (!field || !saved) continue;
    if (!merged[field]?.trim()) merged[field] = saved;
  }
  return merged;
}
