import { notFound } from "next/navigation";
import { ScreenPlaceholder } from "@/components/screen-placeholder";
import { loadShell, findPackScreen } from "@/server/workspace";
import { readSessionToken } from "@/server/workspace/session-cookie";
import { retailScreen } from "../../../../../apps/toko-seragam-retail/src/components/screens";
export const dynamic = "force-dynamic";
export default async function PackScreenPage({ params }: { params: Promise<{ screen: string }> }) {
  const { screen } = await params;
  const shell = await loadShell(await readSessionToken());
  const item = shell ? findPackScreen(shell.pack, screen) : null;
  if (!shell || !item) notFound();
  // Retail screens render only for a Retail tenant; the nav only offers a tenant its own pack's screens.
  const body = shell.pack === "retail" ? retailScreen(screen) : null;
  return body ?? <ScreenPlaceholder navId={item.id} navLabel={item.label} bodyKey="screen.notBuilt" />;
}
