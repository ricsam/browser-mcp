import type { BetterAuthOptions } from "better-auth";

export type EditionName = "community" | "managed";
export interface AuthState {
  revision: string;
  signupEnabled: boolean;
  githubEnabled: boolean;
  oidcEnabled: boolean;
  options: Pick<BetterAuthOptions, "emailAndPassword" | "socialProviders" | "plugins">;
}
export interface OidcSettings {
  enabled: boolean;
  issuer: string;
  clientId: string;
  hasClientSecret: boolean;
}
export interface EditionAdapter {
  name: EditionName;
  initialRole: "admin" | "user";
  /**
   * Request headers Better Auth reads, in order, for the client IP address
   * (rate limits, session rows). Only set this when every request reaches the
   * app through a proxy that sets the first header and overwrites any value a
   * client sends. When unset, Better Auth's default (X-Forwarded-For) applies.
   */
  ipAddressHeaders?: string[];
  getAuthState(): Promise<AuthState>;
  getOidcSettings?: () => Promise<OidcSettings>;
  updateOidcSettings?: (body: Record<string, unknown>) => Promise<void>;
}
