// Operator-only: provisions a tenant-less owner account for an applicant who is already approved (task 18.3).
// Usage: npm run operator:provision-owner -- --email <applicant-email>
// The generated password is printed once, to the console only. It is written to no file and no log;
// only its argon2id hash is stored. The applicant signs in, is taken to /setup, and births the tenant from chat.
import { DuplicateAccountError, InvalidEmailError, provisionTenantlessOwner } from "../src/server/auth/provision";
import { closeAllPools } from "../src/server/db";
import { parseArgs } from "./_operator";
(async () => {
  const { email } = parseArgs(["email"]);
  const r = await provisionTenantlessOwner(email);
  console.log(`Owner account created (no tenant yet): ${r.accountId}`);
  console.log("Credentials (shown once; give them to the applicant now, they are not saved anywhere):");
  console.log(`  ${r.email} / ${r.password}`);
  await closeAllPools();
})().catch(async (e) => {
  if (e instanceof DuplicateAccountError) console.error(`refused: an account with that email already exists (nothing changed)`);
  else if (e instanceof InvalidEmailError) console.error("refused: not a valid email address");
  else console.error(`provisioning failed: ${String((e as Error).message)}`);
  await closeAllPools().catch(() => undefined);
  process.exit(1);
});
