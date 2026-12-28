import { test } from "node:test";
import assert from "node:assert/strict";
import worker from "./worker.mjs";

test("both source hosts serve robots directly over HTTP and HTTPS", async () => {
  for (const scheme of ["http", "https"]) {
    for (const host of ["bcarmotors.com", "www.bcarmotors.com"]) {
      const url = scheme + "://" + host + "/robots.txt";
      const response = worker.fetch(new Request(url));
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("Location"), null);
      assert.equal(response.headers.get("Content-Type"), "text/plain; charset=utf-8");
      const rules = (await response.text()).trim().split("\n");
      assert.equal(rules[0], "User-agent: *");
      assert.ok(rules.includes("Allow: /"));
      assert.ok(!rules.includes("Disallow: /"));
      for (const path of ["/admin", "/staff", "/api/", "/reports/", "/cars/disclosures/", "/_geo-"]) {
        assert.ok(rules.includes("Disallow: " + path));
      }
      assert.equal(rules.at(-1), "Sitemap: https://chakeycatch.com/sitemap.xml");
      const head = worker.fetch(new Request(url, { method: "HEAD" }));
      assert.equal(head.status, 200);
      assert.equal(head.body, null);
      const bot = worker.fetch(new Request(url + "?v=1", { headers: { "User-Agent": "Googlebot/2.1" } }));
      assert.equal((await bot.text()).trim(), rules.join("\n"));
    }
  }
});

test("no unrelated path, host or write method serves the policy", () => {
  for (const path of ["/robots.txt.bak", "/robots.txt/anything", "/", "/admin/", "/cars/"]) {
    assert.equal(worker.fetch(new Request("https://bcarmotors.com" + path)).status, 404);
  }
  assert.equal(worker.fetch(new Request("https://chakeycatch.com/robots.txt")).status, 404);
  assert.equal(worker.fetch(new Request("https://bcarmotors.com/robots.txt", { method: "POST" })).status, 405);
});
