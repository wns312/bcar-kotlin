import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { Script } from "node:vm";
import { agentName, agentNames } from "../src/agents.ts";
import { directContext } from "../src/direct-visit.ts";
import { appChannels, inAppSource } from "../src/in-app.ts";
import { channels, isVisit } from "../src/visits.ts";

const script = new Script(readFileSync(new URL("../../src/main/resources/static/app.js", import.meta.url), "utf8"));

// Run the same script as the published homepage, keeping tab storage across navigations.
function browser(webdriver = false) {
  const storage = new Map<string, string>();
  const store = { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => storage.set(k, v) };
  return (search = "", referrer = "", geoApp?: string) => {
    const element = { dataset: {}, options: [], addEventListener() {}, querySelector() {} };
    const document = {
      referrer, addEventListener() {}, querySelectorAll: () => [],
      querySelector: (selector: string) => selector.startsWith("#consult-") || selector === ".nav-count" ? element : null,
      body: { dataset: { geoApp }, classList: { contains: () => true, toggle() {} }, hasAttribute: () => true },
    };
    let message = "";
    script.runInNewContext({
      crypto, URL, URLSearchParams, document, navigator: { webdriver }, window: { addEventListener() {} },
      performance: { getEntriesByType: () => [{ type: "navigate" }] },
      location: new URL("https://geo.example.test/" + search), localStorage: store, sessionStorage: store,
      fetch: async (_: string, {body}: {body: string}) => { message = body; },
    });
    const { visit } = JSON.parse(message);
    assert.ok(isVisit(visit), message);
    return visit;
  };
}

test("attribution recognizes specific hosts and does not leak click IDs or full URLs", () => {
  for (const [host, channel, medium] of [
    ["m.blog.naver.com", "naver_blog", "referral"], ["cafe.naver.com", "naver_cafe", "referral"],
    ["m.place.naver.com", "naver_place", "referral"], ["search.naver.com", "naver", "search"],
    ["chat.openai.com", "chatgpt", "ai"], ["openai.com", "openai", "referral"],
    ["notebooklm.google.com", "notebooklm", "ai"], ["clova-x.naver.com", "clovax", "ai"],
    ["wrtn.ai", "wrtn", "ai"], ["m.encar.com", "encar", "referral"],
    ["pf.kakao.com", "kakaotalk", "social"], ["daangn.com", "daangn", "referral"],
    ["notnaver.com", "external", "referral"], ["encar.com.example.org", "external", "referral"],
  ]) {
    const visit = browser()("", "https://" + host + "/secret?q=sensitive", "instagram");
    assert.deepEqual([visit.channel, visit.medium, visit.referrerHost], [channel, medium, host]);
    assert.doesNotMatch(JSON.stringify(visit), /secret|sensitive/);
  }
  for (const [click, channel, medium] of [
    ["fbclid", "meta", "social"], ["ttclid", "tiktok", "cpc"], ["twclid", "x", "cpc"],
    ["dclid", "google", "cpc"], ["li_fat_id", "linkedin", "cpc"], ["yclid", "yandex", "cpc"],
  ]) {
    const visit = browser()("?" + click + "=private-token", "", "kakaotalk");
    assert.deepEqual([visit.channel, visit.medium], [channel, medium]);
    assert.doesNotMatch(JSON.stringify(visit), /private-token/);
  }
  assert.equal(browser()("?fbclid=private", "https://l.instagram.com/").channel, "instagram");
  assert.equal(browser()("?utm_source=naver-blog&ttclid=private", "https://t.me/", "line").channel, "naver_blog");
  assert.equal(browser()("?utm_source=unknown_service").channel, "other");
  assert.equal(browser()().channel, "direct");
});

test("tagged visits and app visits survive internal navigation without inflating the count", () => {
  for (const channel of channels.filter(c => !["direct", "external", "other"].includes(c))) {
    assert.equal(browser()("?utm_source=" + channel).channel, channel);
  }
  for (const app of appChannels) {
    const open = browser();
    const first = open("", "", app);
    assert.deepEqual([first.channel, first.medium], [app, "app"]);
    assert.equal(open("", "https://geo.example.test/", app).id, first.id);
    const tagged = open("?utm_source=chatgpt.com", "", app);
    assert.notEqual(tagged.id, first.id);
    assert.equal(tagged.medium, "ai");
    assert.equal(open("", "", app).id, tagged.id);
  }
});

test("app hints and agent names use fixed codes and keep signed browsers distinct from tools", () => {
  assert.equal(inAppSource(new Headers({Referer: "android-app://com.kakao.talk/secret"})), "kakaotalk");
  assert.equal(inAppSource(new Headers({"X-Requested-With": "com.nhn.android.search"})), "naver");
  assert.equal(inAppSource(new Headers({"X-Requested-With": "com.kakao.talk.evil"})), undefined);
  for (const [ua, expected] of [["KAKAOTALK 1234", "kakaotalk"], ["Instagram 123.4", "instagram"],
    ["NAVER(inapp; search)", "naver"], ["GSA/123.45", "google"], ["ChatGPT/1.2", "chatgpt"]]) {
    const headers = new Headers({"User-Agent": "Mozilla/5.0 " + ua});
    assert.equal(inAppSource(headers), expected);
    assert.equal(agentName(new Request("https://geo.example.test/", {headers})), undefined);
  }
  for (const agent of agentNames) {
    const request = new Request("https://geo.example.test/", {headers: {"User-Agent": agent + "/1.0"}});
    assert.equal(agentName(request), agent);
  }
  const signed = new Request("https://geo.example.test/", {headers: {
    "User-Agent": "HeadlessChrome/123", "Signature-Agent": '"https://chatgpt.com"', Signature: "sig", "Signature-Input": "input",
  }});
  assert.equal(agentName(signed), "ChatGPT-Agent");
});

test("browser coalesces bursts, flushes on exit and keeps the consultation step", () => {
  const source = readFileSync(new URL("../../src/main/resources/static/app.js", import.meta.url), "utf8");
  const requests = [];
  const handlers = {};
  const element = { dataset: {}, options: [], addEventListener() {}, querySelector() {} };
  const document = {
    referrer: "", addEventListener() {}, querySelectorAll: () => [],
    querySelector: selector => selector.startsWith("#consult-") || selector === ".nav-count" ? element : null,
    body: { dataset: {}, classList: { contains: () => true, toggle() {} }, hasAttribute: () => true },
  };
  const context = {
    crypto, URL, URLSearchParams, document, setTimeout, clearTimeout,
    window: { addEventListener(name, handler) { handlers[name] = handler; } },
    performance: { getEntriesByType: () => [{ type: "navigate" }] },
    location: new URL("https://geo.example.test/"),
    fetch: async (_, {body}) => { requests.push(JSON.parse(body)); },
  };
  new Script(source.replace("  recordView();", "  window.send = recordEvent;")).runInNewContext(context);
  for (const index of [2, 3, 4]) context.window.send("photo_change", "test001", undefined, index);
  assert.equal(requests.length, 0);
  const visit = context.window.send("consultation_submit", "test001");
  assert.equal(visit.step, 2);
  assert.equal(requests[0].lastPhoto, 4);
  assert.equal(requests[0].actionCount, 3);
  context.window.send("filter_change", undefined, "km");
  context.window.send("filter_change", undefined, "year");
  handlers.pagehide();
  handlers.pagehide();
  assert.equal(requests.length, 3);
  assert.equal(requests[2].actionCount, 2);
  assert.equal(requests[2].detail, "year");
});

test("only direct visits carry bounded entry key names and an optional automation signal", () => {
  const open = browser(true);
  const visit = open("?N_QUERY=secret&n_query=value&q=private&alice%40example.com=1234&utm_campaign=not-approved");
  assert.deepEqual(visit.queryKeys, ["n_query", "q", "utm_campaign", "other"]);
  assert.equal(visit.webdriver, true);
  assert.doesNotMatch(JSON.stringify(visit), /secret|private|alice|example|not-approved/);
  const next = open("?year=2025", "https://geo.example.test/");
  assert.equal(next.id, visit.id);
  assert.deepEqual(next.queryKeys, visit.queryKeys);
  const tagged = open("?utm_source=naver&ref=foo");
  assert.equal(tagged.queryKeys, undefined);
  assert.equal(tagged.webdriver, undefined);
  assert.equal(browser(true)("?ref=x", "", "kakaotalk").queryKeys, undefined);
  assert.deepEqual(browser()().queryKeys, []);
  const long = browser()("?view&q&kind&year&page&km&fuel&origin&make&trim&sort&model&budget");
  assert.equal(long.queryKeys.length, 12);
  assert.equal(long.queryKeys.at(-1), "other");
  for (const change of [{queryKeys: ["q=private"]}, {queryKeys: ["q", "q"]}, {queryKeys: "q"},
    {queryKeys: ["contact"]}, {queryKeys: [...long.queryKeys, "utm_term"]}, {webdriver: "true"},
    {channel: "google"}, {directCountry: "KR"}, {directBotHint: "score"}]) {
    assert.equal(isVisit({...visit, ...change}), false);
  }
});

test("direct signals use coarse request metadata and never infer a bot from geography", () => {
  const ctx = (ua: string, cf = {}) => {
    const request = new Request("https://geo.example.test/", {headers: {
      "User-Agent": ua, "CF-IPCountry": "KR", "CF-Connecting-IP": "192.0.2.1",
    }});
    Object.defineProperty(request, "cf", {value: cf});
    return directContext(request);
  };
  assert.deepEqual(ctx("Mozilla/5.0 (Windows NT 10.0) Chrome/158.0.1 Edg/158.0.1", {country: "US"}), {
    country: "US", device: "desktop", browser: "Edge", app: null, queryKeys: null, botHint: null,
  });
  assert.equal(ctx("Chrome/125.0.6422.60 Edge/12.246").botHint, "ua_conflict");
  assert.equal(ctx("Chrome/64.0 Edge/18.0").botHint, null);
  assert.equal(ctx("HeadlessChrome/140.0").botHint, "headless");
  assert.equal(ctx("Android; wv) Chrome/122.0 Mobile").app, "webview");
  assert.equal(ctx("iPad Safari/1").device, "tablet");
  assert.equal(ctx("private", {country: "XX"}).country, null);
  assert.equal(ctx("private").country, null);
  assert.equal(ctx("", {botManagement: {score: 0}}).botHint, null);
  assert.equal(ctx("", {botManagement: {score: 12}}).botHint, "score");
  assert.equal(ctx("", {botManagement: {score: 30}}).botHint, null);
  assert.equal(ctx("", {botManagement: {verifiedBot: true}}).botHint, "verified");
});
