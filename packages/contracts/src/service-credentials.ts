import { z } from "zod";

/**
 * Keys for outside services that a deployment admin can save in Settings
 * instead of setting environment variables. The values are sealed in the
 * deployment's own record; RPC only ever reports which keys are set.
 */
const serviceCredentialKeySchema = z.enum([
  "tinyfishApiKey",
  "naceApiKey",
  "typesafeApiKey",
  "apifyApiKey",
  "telegramBotToken",
  "telegramWebhookSecret",
  "whatsappAccessToken",
  "whatsappPhoneNumberId",
  "whatsappAppSecret",
  "whatsappVerifyToken",
]);

export type ServiceCredentialKey = z.infer<typeof serviceCredentialKeySchema>;

export const SERVICE_CREDENTIAL_KEYS: readonly ServiceCredentialKey[] =
  serviceCredentialKeySchema.options;

export const DecisionEngineModeSchema = z.enum(["off", "jev", "drex", "jev_drex"]);
export type DecisionEngineMode = z.infer<typeof DecisionEngineModeSchema>;

export const CodeModeSchema = z.enum(["off", "hybrid", "compact"]);
export type CodeMode = z.infer<typeof CodeModeSchema>;
export const DEFAULT_CODE_MODE: CodeMode = "hybrid";

export const DEFAULT_JEV_BASE_URL = "https://api.typesafe.ai";
export const DEFAULT_DREX_BASE_URL = "https://console.nace.ai";
export const DEFAULT_JEV_ENGINE_MODEL = "jev-latest";
export const DEFAULT_DREX_ENGINE_MODEL = "drex-latest";

export const DecisionEngineConfigSchema = z.object({
  mode: DecisionEngineModeSchema,
  jevBaseUrl: z.string().max(1024),
  jevModel: z.string().max(256),
  drexBaseUrl: z.string().max(1024),
  drexModel: z.string().max(256),
});
export type DecisionEngineConfig = z.infer<typeof DecisionEngineConfigSchema>;

export const DEFAULT_DECISION_ENGINE_CONFIG: DecisionEngineConfig = {
  mode: "off",
  jevBaseUrl: DEFAULT_JEV_BASE_URL,
  jevModel: DEFAULT_JEV_ENGINE_MODEL,
  drexBaseUrl: DEFAULT_DREX_BASE_URL,
  drexModel: DEFAULT_DREX_ENGINE_MODEL,
};

export const DecisionModelsFetchSchema = z.object({
  provider: z.enum(["jev", "drex"]),
  baseUrl: z.string().max(1024).optional(),
  apiKey: z.string().max(1024).optional(),
});
export type DecisionModelsFetch = z.infer<typeof DecisionModelsFetchSchema>;

export const DecisionModelsFetchResultSchema = z.object({
  models: z.array(
    z.object({
      id: z.string(),
      label: z.string().optional(),
    }),
  ),
  source: z.enum(["live", "fallback"]),
  note: z.string().optional(),
});
export type DecisionModelsFetchResult = z.infer<typeof DecisionModelsFetchResultSchema>;

export const ApifyActorSummarySchema = z.object({
  id: z.string().max(128),
  name: z.string().max(256),
  username: z.string().max(128).optional(),
  fullName: z.string().max(384),
  title: z.string().max(256).optional(),
  description: z.string().max(512).optional(),
});
export type ApifyActorSummary = z.infer<typeof ApifyActorSummarySchema>;

export const ApifyActorsFetchSchema = z.object({
  apiKey: z.string().max(1024).optional(),
  /** Optional Apify profile URL, actor URL, @username, or username/actor-name to load another user's public actors or a specific actor. */
  source: z.string().max(1024).optional(),
});
export type ApifyActorsFetch = z.infer<typeof ApifyActorsFetchSchema>;

export const ApifyActorsFetchResultSchema = z.object({
  actors: z.array(ApifyActorSummarySchema),
  source: z.enum(["live"]),
  note: z.string().optional(),
});
export type ApifyActorsFetchResult = z.infer<typeof ApifyActorsFetchResultSchema>;

/** The saved values, as unsealed from the deployment's record. Never exposed over RPC. */
export type StoredServiceCredentials = Partial<Record<ServiceCredentialKey, string>> & {
  monidEnabled?: boolean;
  /** Per-turn tool-call limit: 0 = unlimited, >= 1 = exact limit, undefined = default (250). */
  maxToolCallsPerTurn?: number;
  /** Whether automatic model failover is enabled when the primary/selected model fails (default true). */
  autoFailoverEnabled?: boolean;
  /** Code Mode setting: off, hybrid (code_mode alongside tools), or compact (collapse MCP tools into code_mode). */
  codeMode?: CodeMode;
  /** Whether to automatically stop/close browser sessions when a task finishes or the model stops (default true). */
  autoStopBrowserEnabled?: boolean;
  /** User's loaded Apify actors (non-secret metadata cached for quick agent discovery). */
  apifyActors?: ApifyActorSummary[];
  decisionEngine?: Partial<DecisionEngineConfig>;
};

export const ServiceCredentialsStatusSchema = z.object({
  tinyfishApiKey: z.boolean(),
  naceApiKey: z.boolean(),
  typesafeApiKey: z.boolean(),
  apifyApiKey: z.boolean(),
  telegramBotToken: z.boolean(),
  telegramWebhookSecret: z.boolean(),
  whatsappAccessToken: z.boolean(),
  whatsappPhoneNumberId: z.boolean(),
  whatsappAppSecret: z.boolean(),
  whatsappVerifyToken: z.boolean(),
  /** Owner Telegram user IDs (not a secret, so unlike the keys it is returned in full). */
  telegramOwnerUserIds: z.array(z.string()),
  /** Whether new accounts are currently admitted, as the signup gate sees it. */
  signupsEnabled: z.boolean(),
  /** Whether Monid web search/fetch is enabled when a Monid key is saved (default true). */
  monidEnabled: z.boolean().optional(),
  /** Per-turn tool-call limit: 0 = unlimited, >= 1 = exact limit, omitted = default (250). */
  maxToolCallsPerTurn: z.number().int().min(0).max(100_000).optional(),
  /** Whether automatic model failover is enabled when the primary/selected model fails (default true). */
  autoFailoverEnabled: z.boolean().optional(),
  /** Code Mode setting: off, hybrid, or compact (default hybrid). */
  codeMode: CodeModeSchema.optional(),
  /** Whether to automatically stop/close browser sessions when a task finishes or the model stops (default true). */
  autoStopBrowserEnabled: z.boolean().optional(),
  /** User's loaded Apify actors (non-secret metadata). */
  apifyActors: z.array(ApifyActorSummarySchema).optional(),
  /** Optional JEV / DREX decision-engine mode, custom base URLs, and selected models (default off). */
  decisionEngine: DecisionEngineConfigSchema.optional(),
});
export type ServiceCredentialsStatus = z.infer<typeof ServiceCredentialsStatusSchema>;

/**
 * Parses the owner Telegram user ID list (comma-separated, as typed in
 * Settings or stored on the deployment record) into clean numeric IDs.
 */
export function parseTelegramOwnerUserIds(value: string): string[] {
  const ids: string[] = [];
  for (const entry of value.split(",")) {
    const id = entry.trim();
    if (/^\d+$/.test(id) && !ids.includes(id)) ids.push(id);
  }
  return ids;
}

/** A blank value keeps the key already saved, so an admin never has to see it again. */
const credentialValue = z.string().max(1024);

export const ServiceCredentialsUpdateSchema = z.object({
  tinyfishApiKey: credentialValue.optional(),
  naceApiKey: credentialValue.optional(),
  typesafeApiKey: credentialValue.optional(),
  apifyApiKey: credentialValue.optional(),
  telegramBotToken: credentialValue.optional(),
  telegramWebhookSecret: credentialValue.optional(),
  whatsappAccessToken: credentialValue.optional(),
  whatsappPhoneNumberId: credentialValue.optional(),
  whatsappAppSecret: credentialValue.optional(),
  whatsappVerifyToken: credentialValue.optional(),
  telegramOwnerUserIds: z
    .string()
    .max(2048)
    .regex(/^[\d,\s]*$/, "Telegram user IDs must be numbers separated by commas")
    .optional(),
  signupsEnabled: z.boolean().optional(),
  monidEnabled: z.boolean().optional(),
  maxToolCallsPerTurn: z.number().int().min(0).max(100_000).optional(),
  autoFailoverEnabled: z.boolean().optional(),
  codeMode: CodeModeSchema.optional(),
  autoStopBrowserEnabled: z.boolean().optional(),
  apifyActors: z.array(ApifyActorSummarySchema).max(200).optional(),
  decisionEngine: DecisionEngineConfigSchema.partial().optional(),
});
export type ServiceCredentialsUpdate = z.infer<typeof ServiceCredentialsUpdateSchema>;

export const ServiceCredentialsClearSchema = z.object({
  keys: z.array(serviceCredentialKeySchema).min(1),
});
export type ServiceCredentialsClear = z.infer<typeof ServiceCredentialsClearSchema>;
