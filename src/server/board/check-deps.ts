import type { CheckOptions } from "../checker";
import { adapterForTenant, createModelGateway, type ModelGateway } from "../gateway";
/**
 * What the board needs to re-run the Checker on a revised draft: the model gateway and the checker
 * options. Production resolves the tenant's own gateway (Bedrock by default). Tests pass their own
 * (fake adapter) explicitly to `reviseFromBoard`; there is no process-wide override.
 */
export interface ReviseCheckDeps {
  gateway?: ModelGateway;
  check?: CheckOptions;
}
export async function resolveReviseCheckDeps(tenantId: string, explicit?: ReviseCheckDeps): Promise<Required<Pick<ReviseCheckDeps, "gateway">> & { check: CheckOptions }> {
  return {
    gateway: explicit?.gateway ?? createModelGateway(await adapterForTenant(tenantId)),
    check: explicit?.check ?? {},
  };
}
