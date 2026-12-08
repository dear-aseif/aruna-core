import type { PoolClient, QueryResultRow } from "pg";
import { withAccountSession, type DbRole } from "../db";
/**
 * Account-scoped Data Access (task 18.2, design amendment #32 S1, S8, S9): the pre-tenant path.
 * An account without a tenant may touch only its own profile row, its own tenant-less sessions and
 * its own setup draft; row-level security enforces that (migration 0015), so no tenant data is reachable
 * from here. The account id comes from the verified session, never from client input.
 */
export class AccountTx {
  constructor(
    private readonly client: PoolClient,
    readonly accountId: string,
  ) {}
  async query<R extends QueryResultRow = QueryResultRow>(text: string, params: unknown[] = []): Promise<R[]> {
    return (await this.client.query<R>(text, params)).rows;
  }
  async maybeOne<R extends QueryResultRow = QueryResultRow>(text: string, params: unknown[] = []): Promise<R | null> {
    return (await this.query<R>(text, params))[0] ?? null;
  }
}
export function withAccount<T>(
  accountId: string,
  work: (tx: AccountTx) => Promise<T>,
  opts: { role?: Exclude<DbRole, "migrator">; tenantId?: string } = {},
): Promise<T> {
  return withAccountSession(accountId, (c) => work(new AccountTx(c, accountId)), opts);
}
