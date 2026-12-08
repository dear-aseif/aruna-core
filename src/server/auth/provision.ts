import { randomBytes, randomUUID } from "node:crypto";
import { withAccount } from "../dal";
import { hashPassword } from "./password";
/**
 * Operator provisioning of a tenant-less owner account for an applicant who has already been approved
 * (task 18.3; accounts are provisioned, never self-serve). Runs with the service role. The generated
 * password is returned to the caller exactly once; only its argon2id hash is stored, and nothing here logs it.
 */
export class DuplicateAccountError extends Error {
  constructor() {
    super("an account with this email already exists");
    this.name = "DuplicateAccountError";
  }
}
export class InvalidEmailError extends Error {
  constructor() {
    super("not a valid email address");
    this.name = "InvalidEmailError";
  }
}
export interface ProvisionedOwner {
  accountId: string;
  email: string;
  /** Shown to the operator once. Never stored, never logged. */
  password: string;
}
/** 24 random characters (144 bits), URL-safe so it survives copy and paste. */
export function generatePassword(): string {
  return randomBytes(18).toString("base64url");
}
export async function provisionTenantlessOwner(emailInput: string): Promise<ProvisionedOwner> {
  const email = String(emailInput ?? "").trim().toLowerCase();
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new InvalidEmailError();
  const password = generatePassword();
  const hash = await hashPassword(password);
  const accountId = randomUUID();
  await withAccount(
    accountId,
    async (tx) => {
      // The unique index on profiles.email decides a duplicate, whatever the casing the earlier account was stored in.
      const dup = await tx.maybeOne("insert into profiles (user_id, tenant_id, email, password_hash, role) values ($1, null, $2, $3, 'owner') on conflict (email) do nothing returning user_id", [
        accountId,
        email,
        hash,
      ]);
      if (!dup) throw new DuplicateAccountError();
    },
    { role: "service" },
  );
  return { accountId, email, password };
}
