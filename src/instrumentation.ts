import type { Instrumentation } from "next";
/** Global safety net: any request error Next reports is written to the journal (path and route only, no headers or bodies). */
export const onRequestError: Instrumentation.onRequestError = async (error, request, context) => {
  const { logServerError } = await import("./server/log");
  logServerError("next.request", error, { path: request.path.split("?")[0], method: request.method, routePath: context.routePath, routeType: context.routeType });
};
