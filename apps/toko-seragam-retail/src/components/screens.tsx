import { redirect } from "next/navigation";
import { AuthenticationError } from "@/server/auth";
import { ShellForbiddenError } from "@/server/workspace";
import { readSessionToken } from "@/server/workspace/session-cookie";
import { loadCatalog, loadStock } from "../owner";
import { CatalogView } from "./catalog-view";
import { StockView } from "./stock-view";
/** Server components for the Retail screens; `src/app/(workspace)/p/[screen]/page.tsx` renders them. */
async function guarded<T>(load: (token: unknown) => Promise<T>): Promise<T> {
  try {
    return await load(await readSessionToken());
  } catch (e) {
    if (e instanceof AuthenticationError || e instanceof ShellForbiddenError) redirect("/sign-in");
    throw e;
  }
}
export async function CatalogScreen() {
  return <CatalogView model={await guarded(loadCatalog)} />;
}
export async function StockScreen() {
  return <StockView model={await guarded(loadStock)} />;
}
const SCREENS = { catalog: CatalogScreen, stock: StockScreen } as const;
/** The Retail screen for a `/p/<screen>` slug, or null when it is not one. The page calls this for Retail tenants only. */
export function retailScreen(slug: string) {
  const Screen = Object.hasOwn(SCREENS, slug) ? SCREENS[slug as keyof typeof SCREENS] : null;
  return Screen ? <Screen /> : null;
}
