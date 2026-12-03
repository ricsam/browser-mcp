import type { EditionAdapter } from "./types";

const edition: EditionAdapter = {
  name: "managed",
  initialRole: "user",
  // The managed edition must be deployed so that every request reaches it
  // through Cloudflare, which sets CF-Connecting-IP to the real client address
  // and overwrites any value a client sends, and so that nothing else that
  // could send its own CF-Connecting-IP (another Pod, or a proxy entrypoint
  // that does not strip the header) can reach the server; the hosted service's
  // network policy enforces this. X-Forwarded-For holds more than one address
  // whenever a client sends its own or the request passes a further proxy;
  // Better Auth then puts the client in one shared bucket. X-Forwarded-For
  // stays as the fallback for requests without the header.
  ipAddressHeaders: ["cf-connecting-ip", "x-forwarded-for"],
  async getAuthState() {
    const clientId = process.env.GITHUB_CLIENT_ID;
    const clientSecret = process.env.GITHUB_CLIENT_SECRET;
    const githubEnabled = !!(clientId && clientSecret);
    return {
      revision: "managed",
      signupEnabled: false,
      githubEnabled,
      oidcEnabled: false,
      options: {
        emailAndPassword: { enabled: false, disableSignUp: true },
        socialProviders: githubEnabled ? { github: { clientId: clientId!, clientSecret: clientSecret!, scope: ["read:user", "user:email"] } } : {},
        plugins: [],
      },
    };
  },
};
export default edition;
