import type { Instrumentation } from "next";
import { logServerError } from "./server/log";
/** Node-runtime half of instrumentation.ts. Imported only when NEXT_RUNTIME is "nodejs". */
export function logRequestError(
  error: unknown,
  request: Parameters<Instrumentation.onRequestError>[1],
  context: Parameters<Instrumentation.onRequestError>[2],
): void {
  logServerError("next.request", error, { path: request.path.split("?")[0], method: request.method, routePath: context.routePath, routeType: context.routeType });
}
