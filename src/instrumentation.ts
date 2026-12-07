import type { Instrumentation } from "next";
/**
 * Global safety net: any request error Next reports goes to the journal (path and route only, no headers or bodies).
 * The logger writes to process.stderr, a Node API, so the handler is wired only in the Node runtime and the Node-only
 * module is imported inside that branch (keeps it out of the Edge bundle).
 */
export const onRequestError: Instrumentation.onRequestError = async (error, request, context) => {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { logRequestError } = await import("./instrumentation-node");
    logRequestError(error, request, context);
  }
};
