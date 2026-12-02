import { notFound } from "next/navigation";
import { IntakePage } from "../../../../apps/denana-services/src/components/intake-page";
import { IntakeClosedError, IntakeNotFoundError, loadIntakePage } from "../../../../apps/denana-services/src/intake";
export const dynamic = "force-dynamic";
/** Public booking page, no sign-in. All logic is in the intake module; an unknown or closed slug is a plain 404. */
export default async function PublicIntakePage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  try {
    return <IntakePage data={await loadIntakePage(slug)} slug={slug} />;
  } catch (e) {
    if (e instanceof IntakeNotFoundError || e instanceof IntakeClosedError) notFound();
    throw e;
  }
}
