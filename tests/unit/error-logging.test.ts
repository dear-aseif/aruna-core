import { afterEach, describe, expect, it, vi } from "vitest";

const send = vi.fn();
vi.mock("@/server/chat", () => ({ sendChatMessage: (...a: unknown[]) => send(...a) }));
vi.mock("@/server/workspace/session-cookie", () => ({ readSessionToken: async () => "tok-secret-session-value" }));
vi.mock("@/server/auth/service", async (orig) => ({ ...(await orig<object>()), resolveSession: async () => ({ tenantId: "tenant-1" }) }));

import { POST } from "@/app/api/workspace/chat/messages/route";
import { InvalidMessageError } from "@/server/threads";
import { logServerError } from "@/server/log";

const SECRET_TEXT = "my private message text";
const req = () =>
  new Request("http://x/api/workspace/chat/messages", {
    method: "POST",
    body: JSON.stringify({ threadId: "thread-9", body: SECRET_TEXT }),
  });
function captured() {
  return spy.mock.calls.map((c: unknown[]) => String(c[0]));
}
let spy: ReturnType<typeof vi.spyOn>;
afterEach(() => spy?.mockRestore());

describe("chat messages route error logging", () => {
  it("logs an unmapped error with tenant and thread, and still rethrows", async () => {
    spy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    send.mockRejectedValueOnce(new Error("boom unmapped"));
    await expect(POST(req())).rejects.toThrow("boom unmapped");
    const lines = captured();
    expect(lines).toHaveLength(1);
    const e = JSON.parse(lines[0]);
    expect(e).toMatchObject({ scope: "chat.messages.post", tenantId: "tenant-1", threadId: "thread-9", errorName: "Error", errorMessage: "boom unmapped", mapped: false, status: 500 });
    expect(typeof e.ts).toBe("string");
    expect(lines[0]).not.toContain(SECRET_TEXT);
    expect(lines[0]).not.toContain("tok-secret-session-value");
  });
  it("logs a mapped error and leaves status and body unchanged", async () => {
    spy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    send.mockRejectedValueOnce(new InvalidMessageError("bad"));
    const res = await POST(req());
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "invalid_input" });
    const lines = captured();
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0])).toMatchObject({ tenantId: "tenant-1", threadId: "thread-9", errorName: "InvalidMessageError", mapped: true, status: 400 });
  });
  it("does not log on success", async () => {
    spy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    send.mockResolvedValueOnce({ ok: true });
    expect((await POST(req())).status).toBe(200);
    expect(captured()).toHaveLength(0);
  });
});

describe("logServerError redaction", () => {
  it("redacts env secret values, urls with credentials and long tokens", () => {
    spy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    process.env.CRON_SECRET = "cron-secret-value-123";
    logServerError("t", new Error(`fail cron-secret-value-123 postgres://u:pw@host/db ${"a".repeat(50)}`));
    const line = captured()[0];
    expect(line).not.toContain("cron-secret-value-123");
    expect(line).not.toContain("pw@host");
    expect(line).not.toContain("a".repeat(50));
  });
  it("never throws on odd input", () => {
    spy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    expect(() => logServerError("t", undefined)).not.toThrow();
    expect(() => logServerError("t", { a: 1 })).not.toThrow();
  });
});
