import { handleIntakeGet, handleIntakePost } from "../../../../../apps/denana-services/src/intake-http";
export const dynamic = "force-dynamic";
/** Public, unauthenticated. Thin handlers: the intake module enforces the whole contract (design amendment #19). */
export async function GET(_req: Request, ctx: { params: Promise<{ slug: string }> }) {
  return handleIntakeGet((await ctx.params).slug);
}
export async function POST(req: Request, ctx: { params: Promise<{ slug: string }> }) {
  return handleIntakePost((await ctx.params).slug, req);
}
