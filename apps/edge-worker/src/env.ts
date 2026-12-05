export interface EdgeWorkerEnv {
  DB: D1Database;
  HOMELAB_VPC?: Fetcher;
  HOMELAB_ORIGIN_URL?: string;
  HOMELAB_TIMEOUT_MS?: string;
  DEFAULT_TENANT_ID?: string;
  MCP_API_KEY?: string;
  INTERNAL_SYNC_SECRET?: string;
}

export function resolveTenantId(
  requestedTenantId: string | undefined,
  env: Pick<EdgeWorkerEnv, "DEFAULT_TENANT_ID">,
): string {
  const trimmed = requestedTenantId?.trim();
  if (trimmed && trimmed.length > 0) {
    return trimmed;
  }
  const defaultTenant = env.DEFAULT_TENANT_ID?.trim();
  return defaultTenant && defaultTenant.length > 0 ? defaultTenant : "default";
}
