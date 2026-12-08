import {test} from "node:test";
import assert from "node:assert/strict";
import {createHmac} from "node:crypto";
import {readFile} from "node:fs/promises";
import worker, {telegramUser, Deployment} from "./worker.mjs";

const token = "test-bot-token";

function init(user, date) {
  const values = new URLSearchParams({auth_date: String(date), user: JSON.stringify({id: user})});
  const key = createHmac("sha256", "WebAppData").update(token).digest();
  const hash = createHmac("sha256", key).update(Array.from(values, ([k,v]) => k + "=" + v).join("\n")).digest("hex");
  values.set("hash", hash);
  return values.toString();
}

test("Telegram Mini App authentication rejects stale and tampered data", async () => {
  const now = 1765000000000;
  const signed = init(42, now / 1000);
  assert.equal(await telegramUser(signed, token, now), 42);
  assert.equal(await telegramUser(signed, token, now + 601000), null);
  assert.equal(await telegramUser(signed.replace("42", "43"), token, now), null);
  assert.equal(await telegramUser(signed + "&auth_date=1", token, now), null);
});

test("rejects a webhook with an invalid secret", async () => {
  const request = new Request("https://bot.example/telegram", {method: "POST"});
  const result = await worker.fetch(request, {TELEGRAM_BOT_TOKEN: token, TELEGRAM_WEBHOOK_SECRET: "secret"});
  assert.equal(result.status, 403);
});

for (const withRelay of [false, true]) {
test("provisions and delivers a panel " + (withRelay ? "with a Cloudflare relay" : "with Railway only"), async t => {
  const cloudflareToken = "test-cloudflare-api-token";
  const cloudflareAccount = "a".repeat(32);
  let bridgeToken;
  let relayURL;
  let deletedAt = null;
  const calls = [];
  const responses = {
    apiToken: {workspaces: [{id: "workspace"}]},
    projectCreate: {id: "project", baseEnvironmentId: "environment"},
    serviceCreate: {id: "service"}, volumeCreate: {id: "volume"},
    serviceDomainCreate: {domain: "meowway-test.up.railway.app"},
    tcpProxyCreate: {id: "tcp"}, ...(withRelay ? {relayURL: true} : {}), serviceConnect: {id: "service"}, serviceInstanceDeployV2: "deployment"
  };
  t.mock.method(globalThis, "fetch", async (url, options) => {
    if (url.endsWith("/health")) return new Response("ok\n");
    if (url.startsWith("https://api.telegram.org/")) {
      calls.push(JSON.parse(options.body));
      return Response.json({ok: true});
    }
    if (url.startsWith("https://raw.githubusercontent.com/")) {
      return new Response(await readFile(new URL("../bridge/worker-core.mjs", import.meta.url)));
    }
    if (url.startsWith("https://api.cloudflare.com/")) {
      assert.equal(options.headers.Authorization, "Bearer " + cloudflareToken);
      let result = {};
      if (url.endsWith("/accounts?per_page=5")) result = [{id: cloudflareAccount}];
      else if (options.method === "GET") result = {subdomain: "meowway-test"};
      else if (options.method === "PUT") {
        const metadata = JSON.parse(await options.body.get("metadata").text());
        assert.equal(metadata.bindings[0].text, "https://meowway-test.up.railway.app");
        assert.equal(metadata.bindings[1].type, "secret_text");
        bridgeToken = metadata.bindings[1].text;
        relayURL = "https://" + url.split("/").at(-1) + ".meowway-test.workers.dev";
        assert.match(await options.body.get("worker.mjs").text(), /export default/);
      } else {
        assert.match(url, /\/subdomain$/);
      }
      return Response.json({success: true, result});
    }
    const {query, variables} = JSON.parse(options.body);
    if (query.includes("projects(workspaceId:")) {
      return Response.json({data: {projects: {
        edges: [{node: {id: "project", name: "Meowway", deletedAt}}],
        pageInfo: {hasNextPage: false}
      }}});
    }
    const operation = Object.keys(responses).find(name => query.includes(name));
    calls.push(operation);
    assert.equal(options.headers.Authorization, "Bearer rlwy_wksp_test-token");
    if (operation === "projectCreate") assert.equal(variables.input.workspaceId, "workspace");
    if (operation === "serviceCreate") {
      assert.match(variables.input.variables.PANEL_PASSWORD_HASH, /^[a-f0-9]{64}$/);
      assert.equal(variables.input.environmentId, "environment");
    }
    if (operation === "relayURL") {
      assert.equal(variables.url.value, relayURL);
      assert.equal(variables.secret.value, bridgeToken);
      return Response.json({data: {relayURL: true, relaySecret: true}});
    }
    return Response.json({data: {[operation]: responses[operation]}});
  });
  const values = new Map();
  const storage = {
    get: async key => values.get(key),
    put: async (key, value) => values.set(key, value),
    setAlarm: async time => values.set("alarm", time),
    delete: async key => values.delete(key),
    deleteAlarm: async () => values.delete("alarm")
  };
  const env = {TELEGRAM_BOT_TOKEN: token, TELEGRAM_WEBHOOK_SECRET: "secret"};
  const deployment = new Deployment({storage}, env);
  env.DEPLOYMENTS = {idFromName: name => name, get: () => ({fetch: (url, options) => deployment.fetch(new Request(url, options))})};
  const request = () => new Request("https://bot.example/deploy", {
    method: "POST", body: JSON.stringify({init: init(42, Math.floor(Date.now()/1000)), token: "rlwy_wksp_test-token", password: "example password", cloudflareToken: withRelay ? cloudflareToken : ""})
  });
  assert.equal((await worker.fetch(request(), env)).status, 202);
  assert.deepEqual(calls, Object.keys(responses));
  assert.equal((await worker.fetch(request(), env)).status, 409);
  const stored = JSON.stringify([...values]);
  assert.ok(!stored.includes("rlwy_wksp_test-token") && !stored.includes("example password") && !stored.includes(cloudflareToken));
  await deployment.alarm();
  await deployment.alarm();
  assert.equal(calls.filter(call => typeof call === "object").length, 1);
  assert.equal(calls.at(-1).reply_markup.inline_keyboard[0][0].url, "https://meowway-test.up.railway.app/panel/");
  deletedAt = "2026-12-08T00:00:00Z";
  assert.equal((await worker.fetch(request(), env)).status, 202);
  assert.equal(calls.filter(call => call === "projectCreate").length, 2);
});
}
