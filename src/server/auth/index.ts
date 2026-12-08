export {
  signInWithPassword,
  signInAny,
  resolveAccountSession,
  resolveSession,
  revokeSession,
  withAuthenticatedTenant,
  AuthenticationError,
  SESSION_TTL_SECONDS,
  type AuthContext,
  type SignInResult,
  type AccountContext,
  type AccountSignInResult,
} from "./service";
export { hashPassword, verifyPassword } from "./password";
export { provisionTenantlessOwner, generatePassword, DuplicateAccountError, InvalidEmailError, type ProvisionedOwner } from "./provision";
