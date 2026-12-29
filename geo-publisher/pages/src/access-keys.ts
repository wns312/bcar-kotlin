import { createRemoteJWKSet, type JWTVerifyGetKey } from "jose";

export function accessIssuer(input?: string): string | undefined {
  const issuer = input?.trim();
  return issuer && /^https:\/\/[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.cloudflareaccess\.com$/.test(issuer)
    ? issuer : undefined;
}

const keySets = new Map<string, JWTVerifyGetKey>();

export function remoteKeys(issuer: string): JWTVerifyGetKey {
  let keys = keySets.get(issuer);
  if (!keys) {
    keys = createRemoteJWKSet(new URL(issuer + "/cdn-cgi/access/certs"), { timeoutDuration: 2500 });
    keySets.set(issuer, keys);
  }
  return keys;
}
