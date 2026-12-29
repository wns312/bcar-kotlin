import assert from "node:assert/strict";
import { test } from "node:test";
import { exportJWK, generateKeyPair, importJWK, jwtVerify, SignJWT } from "jose";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import worker from "../access-worker.ts";
import { migrate } from "./migrate.ts";

test("external evaluation only returns signed decisions for verified Access challenges and active grants", async t => {
  const mf = new Miniflare(convertV4MiniflareOptions({
    modules: true, script: "export default {}", cf: false, compatibilityDate: "2026-12-06",
    d1Databases: { GEO_DB: "00000000-0000-4000-8000-000000000088" },
  }));
  t.after(() => mf.dispose());
  const db = (await mf.getBindings()).GEO_DB as D1Database;
  await migrate(db);
  const issuer = "https://team-test.cloudflareaccess.com";
  const email = "operator@example.test";
  await db.prepare("INSERT INTO platform_accounts VALUES ('master', ?, 'subject', 'master', 'active', NULL)").bind(issuer).run();
  await db.prepare(`INSERT INTO platform_admin_grants VALUES
    ('operator', ?, ?, '이름', 1, 1, 'master', 1, 'master', 1, 'test')`).bind(issuer, email).run();
  const access = await generateKeyPair("RS256", { extractable: true });
  const signer = await generateKeyPair("RS256", { extractable: true });
  const env = { GEO_DB: db, ACCESS_TEAM_DOMAIN: issuer,
    ACCESS_EVALUATION_JWK: JSON.stringify(await exportJWK(signer.privateKey)) };
  t.mock.method(globalThis, "fetch", async url => {
    assert.equal(String(url), issuer + "/cdn-cgi/access/certs");
    return Response.json({ keys: [{ ...await exportJWK(access.publicKey), kid: "team", alg: "RS256" }] });
  });
  const call = (path: string, token?: string) => worker.fetch(new Request("https://example.test/" + path,
    token ? { method: "POST", body: JSON.stringify({ token }) } : {}), env);
  const { keys } = await (await call("keys")).json();
  assert.deepEqual(Object.keys(keys[0]).sort(), ["alg", "e", "kid", "kty", "n", "use"]);
  const verify = await importJWK(keys[0], "RS256");
  const challenge = (claims = {}, key = access.privateKey) =>
    new SignJWT({ nonce: "random", identity: { email: email.toUpperCase() }, ...claims })
      .setProtectedHeader({ kid: "team", alg: "RS256" }).setExpirationTime("1m").sign(key);
  const check = async (success: boolean, claims = {}) => {
    const response = await call("evaluate", await challenge(claims));
    assert.equal(response.status, 200);
    const { token } = await response.json();
    const { payload, protectedHeader } = await jwtVerify(token, verify, { algorithms: ["RS256"] });
    assert.equal(protectedHeader.kid, keys[0].kid);
    assert.equal(payload.nonce, "random");
    assert.equal(payload.success, success);
    assert.equal(payload.exp! - payload.iat!, 60);
    assert.equal(payload.identity, undefined);
  };
  await check(true);
  await check(false, { identity: { email: "missing@example.test" } });
  for (const claims of [{ iss: "wrong" }, { type: "app" }, { type: "org" }, { nonce: "" }, { identity: {} }]) {
    assert.equal((await call("evaluate", await challenge(claims))).status, 403);
  }
  assert.equal((await call("evaluate", await challenge({}, signer.privateKey))).status, 403);
  await db.prepare("UPDATE platform_admin_grants SET enabled=0, version=2, changed_at=2").run();
  await check(false);
});
