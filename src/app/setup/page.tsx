import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { I18nProvider } from "@/components/i18n-provider";
import { SetupView } from "@/components/setup-view";
import { isLanguage } from "@/i18n/strings";
import { resolveSession } from "@/server/auth/service";
import { loadSetup, setupOwnerFromToken } from "@/server/setup";
import { readSessionToken } from "@/server/workspace/session-cookie";
export const dynamic = "force-dynamic";
export const metadata = { title: "Set up" };
/**
 * The pre-tenant setup thread (design amendment #32 S1). An account with a tenant never sees it (it is sent
 * to the workspace); an account without one is sent here by the workspace layout. No tenant exists yet, so
 * the language follows the browser (Indonesian when it asks for it), not a tenant setting.
 */
export default async function SetupPage() {
  const token = await readSessionToken();
  if (await resolveSession(token)) redirect("/board");
  const owner = await setupOwnerFromToken(token);
  if (!owner) redirect("/sign-in");
  const { reply } = await loadSetup(owner);
  const accept = ((await headers()).get("accept-language") ?? "").trim().toLowerCase();
  const language = isLanguage(accept.slice(0, 2)) ? (accept.slice(0, 2) as "en" | "id") : "en";
  return (
    <I18nProvider language={language}>
      <SetupView initial={reply} />
    </I18nProvider>
  );
}
