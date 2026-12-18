import { createClientKeyedSwrCache } from "./client-swr-cache";
import type { AutomaticModelAPIPayload, SettingsPayload } from "./types";

export const AUTOMATIC_MODEL_API_TTL_MS = 60_000;

export const automaticModelApiCache = createClientKeyedSwrCache<AutomaticModelAPIPayload>({
  ttlMs: AUTOMATIC_MODEL_API_TTL_MS,
  maxEntries: 64,
});

type ProviderRow = SettingsPayload["providers"][number];

function serializeProviderForApiResolution(row: ProviderRow) {
  return [
    row.name,
    row.configured,
    row.api_base ?? "",
    row.default_api_base ?? "",
    row.api ?? "",
    row.auth_type ?? "",
    row.model_catalog ?? "",
  ];
}

export function automaticModelApiProviderFingerprint(
  providers: SettingsPayload["providers"],
  provider: string,
): string {
  const normalized = provider.trim();
  if (normalized && normalized !== "auto") {
    const match = providers.find((entry) => entry.name === normalized);
    return JSON.stringify(match ? serializeProviderForApiResolution(match) : normalized);
  }
  return JSON.stringify(
    providers
      .filter((entry) => entry.configured)
      .map(serializeProviderForApiResolution),
  );
}

export function invalidateAutomaticModelApiCache(client: object): void {
  automaticModelApiCache.peek(client)?.invalidate();
}
