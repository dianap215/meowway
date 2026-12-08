const encoder = new TextEncoder();
const json = (body, status = 200) => Response.json(body, {
  status, headers: {"Cache-Control": "no-store"}
});
const railURL = "https://backboard.railway.com/graphql/v2";
const repo = "dianap215/meowway";

async function hmac(key, message) {
  const imported = await crypto.subtle.importKey("raw", key, {name: "HMAC", hash: "SHA-256"}, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", imported, encoder.encode(message)));
}

function hex(bytes) {
  return Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
}

function equal(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let difference = 0;
  for (let i = 0; i < a.length; i++) difference |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return difference === 0;
}

export async function telegramUser(init, token, now = Date.now()) {
  if (typeof init !== "string" || !init || init.length > 8192) return null;
  const fields = new URLSearchParams(init);
  if (new Set(fields.keys()).size !== fields.size) return null;
  const hash = fields.get("hash");
  fields.delete("hash");
  fields.sort();
  const date = Number(fields.get("auth_date")) * 1000;
  if (!Number.isFinite(date) || date > now + 30000 || now - date > 600000) return null;
  const key = await hmac(encoder.encode("WebAppData"), token);
  const calculated = hex(await hmac(key, Array.from(fields, ([name, value]) => name + "=" + value).join("\n")));
  if (!equal(hash, calculated)) return null;
  try {
    const user = JSON.parse(fields.get("user"));
    return Number.isSafeInteger(user?.id) && user.id > 0 ? user.id : null;
  } catch {
    return null;
  }
}

async function body(request) {
  const reader = request.body?.getReader();
  if (!reader) throw new Error("Missing body");
  const decoder = new TextDecoder();
  let length = 0;
  let raw = "";
  while (true) {
    const {value, done} = await reader.read();
    if (done) return JSON.parse(raw + decoder.decode());
    length += value.length;
    if (length > 16384) {
      await reader.cancel();
      throw new Error("Body too large");
    }
    raw += decoder.decode(value, {stream: true});
  }
}

async function telegram(env, method, data) {
  const response = await fetch("https://api.telegram.org/bot" + env.TELEGRAM_BOT_TOKEN + "/" + method, {
    method: "POST", headers: {"Content-Type": "application/json"},
    body: JSON.stringify(data), redirect: "manual", signal: AbortSignal.timeout(8000)
  });
  if (!response.ok || !(await response.json()).ok) throw new Error("Telegram request failed");
}

async function railway(token, operation, query, variables = {}) {
  let reason = 'unavailable';
  let traceId;
  try {
    const response = await fetch(railURL, {
      method: "POST", headers: {"Content-Type": "application/json", ...(token.startsWith("rlwy_wksp_") ? {Authorization: "Bearer " + token} : {"Project-Access-Token": token})},
      body: JSON.stringify({query, variables}), redirect: "manual", signal: AbortSignal.timeout(12000)
    });
    if (response.status === 429) reason = 'rateLimited';
    if (response.status === 401 || response.status === 403) reason = 'unauthorized';
    const result = await response.json();
    const failure = result.errors?.[0];
    const trace = failure?.extensions?.traceId;
    if (typeof trace === "string" && /^[-a-zA-Z0-9]{1,64}$/.test(trace)) traceId = trace;
    if (/project limit|maximum number of projects|upgrade your plan/i.test(failure?.message ?? "")) reason = "projectLimit";
    if (response.ok && result.errors?.some(error => /^not authorized$|unauthenticated|invalid token|^project token not found$/i.test(error.message ?? ''))) reason = 'unauthorized';
    if (response.ok && !result.errors?.length && result.data?.[operation] != null) {
      if (operation === "relayURL" && (result.data.relayURL !== true || result.data.relaySecret !== true)) {
        throw new Error("Railway did not save relay configuration");
      }
      return result.data[operation];
    }
  } catch {
    // Upstream errors can contain private details. Return only the failed step.
  }
  throw Object.assign(new Error(reason), {traceId});
}

const relayRevision = "0821f47aa81b3bc0e80983a5eedfa8b06e38ab62";
const relayDigest = "0651f916a8da854078421e1d34b2f06f22231226a5489c13c168b8139580ac73";

async function cloudflare(token, path, method = "GET", body) {
  const headers = {Authorization: "Bearer " + token};
  if (typeof body === "string") headers["Content-Type"] = "application/json";
  const response = await fetch("https://api.cloudflare.com/client/v4" + path, {
    method, headers, body, redirect: "manual", signal: AbortSignal.timeout(12000)
  });
  const result = await response.json();
  if (!response.ok || !result.success) throw new Error("Cloudflare request failed");
  return result.result;
}

async function relayAccount(token) {
  const accounts = await cloudflare(token, "/accounts?per_page=5");
  if (accounts?.length !== 1 || !/^[a-f0-9]{32}$/i.test(accounts[0].id)) {
    throw new Error("Scope the Cloudflare API token to one account.");
  }
  const accountId = accounts[0].id;
  const {subdomain} = await cloudflare(token, "/accounts/" + accountId + "/workers/subdomain");
  if (!/^[a-z0-9-]+$/.test(subdomain ?? "")) throw new Error("Enable your workers.dev subdomain first.");
  return {accountId, subdomain};
}

async function deployRelay(token, account, origin) {
  const sourceURL = "https://raw.githubusercontent.com/" + repo + "/" + relayRevision + "/bridge/worker-core.mjs";
  const response = await fetch(sourceURL, {redirect: "manual", signal: AbortSignal.timeout(12000)});
  if (!response.ok) throw new Error("Relay source unavailable");
  const source = await response.arrayBuffer();
  if (hex(new Uint8Array(await crypto.subtle.digest("SHA-256", source))) !== relayDigest) {
    throw new Error("Relay source integrity check failed");
  }
  const bridgeToken = hex(crypto.getRandomValues(new Uint8Array(32)));
  const name = "meowway-" + hex(crypto.getRandomValues(new Uint8Array(8)));
  const metadata = {
    main_module: "worker.mjs", compatibility_date: "2026-12-08",
    bindings: [
      {type: "plain_text", name: "UPSTREAM_ORIGIN", text: origin},
      {type: "secret_text", name: "BRIDGE_TOKEN", text: bridgeToken}
    ]
  };
  const upload = new FormData();
  upload.append("metadata", new Blob([JSON.stringify(metadata)], {type: "application/json"}));
  upload.append("worker.mjs", new Blob([
    new TextDecoder().decode(source), "\nexport default { fetch: createBridgeHandler() };\n"
  ], {type: "application/javascript+module"}), "worker.mjs");
  const path = "/accounts/" + account.accountId + "/workers/scripts/" + name;
  await cloudflare(token, path, "PUT", upload);
  await cloudflare(token, path + "/subdomain", "POST", JSON.stringify({enabled: true, previews_enabled: false}));
  return {url: "https://" + name + "." + account.subdomain + ".workers.dev", bridgeToken};
}

const cloudflareTokenTemplate = new URL("https://dash.cloudflare.com/profile/api-tokens");
cloudflareTokenTemplate.searchParams.set("permissionGroupKeys", JSON.stringify([
  {key: "workers_scripts", type: "edit"},
  {key: "account_settings", type: "read"}
]));
cloudflareTokenTemplate.searchParams.set("accountId", "*");
cloudflareTokenTemplate.searchParams.set("zoneId", "all");
cloudflareTokenTemplate.searchParams.set("name", "Meowway Relay");

const app = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
  <meta name="theme-color" content="#180e1c">
  <title>Deploy Meowway</title>
  <link rel="stylesheet" href="/app.css?v=blossom">
  <script src="https://telegram.org/js/telegram-web-app.js"></script>
  <script src="/app.js" defer></script>
</head>
<body>
  <main>
    <header class="scene">
      <span class="brand">Meowway</span>
      <h1>Deploy to Railway</h1>
      <p>Deploy your Meowway panel with an optional Cloudflare relay.</p>
    </header>
    <section class="card" aria-label="Deployment settings">
      <form>
        <div class="field">
          <label for="token">Railway workspace token</label>
          <input id="token" name="token" type="password" maxlength="512" required autocomplete="off" autocapitalize="off" spellcheck="false" aria-describedby="token-help">
          <p id="token-help" class="hint">Create a token in Railway Account Settings &rarr; Tokens and select your workspace. A project token also works for an existing environment.</p>
        </div>
        <div class="field">
          <label for="password">New panel password</label>
          <input id="password" name="password" type="password" minlength="12" maxlength="256" required autocomplete="new-password" aria-describedby="password-help">
          <p id="password-help" class="hint">At least 12 characters. You'll use it to sign in.</p>
        </div>
        <details class="relay">
          <summary>Add Cloudflare relay</summary>
          <a href="${cloudflareTokenTemplate.href.replaceAll("&", "&amp;")}" target="_blank" rel="noopener noreferrer">Create a Cloudflare API token</a>
          <p class="hint" id="cloudflare-help">The link preselects the relay permissions. Choose your Cloudflare account, create the token, and paste it here. Your account needs a workers.dev subdomain.</p>
          <label for="cloudflare-token">Cloudflare API token</label>
          <input id="cloudflare-token" name="cloudflareToken" type="password" maxlength="512" autocomplete="off" autocapitalize="off" spellcheck="false" aria-describedby="cloudflare-help">
          <p class="hint">Leave blank to deploy Railway only.</p>
        </details>
        <button type="submit">Deploy Meowway</button>
        <p class="billing">Railway usage charges may apply.</p>
      </form>
      <p id="status" role="status" aria-live="polite"></p>
    </section>
  </main>
</body>
</html>`;

const appCSS = `
:root {
  color-scheme: dark;
  --canvas: #180e1c;
  --surface: #231526e8;
  --field: #1b101f;
  --edge: #8c5878;
  --text: #fff6fb;
  --muted: #e4cddd;
  --accent: #ffb9d9;
  --accent-ink: #351327;
  --error: #ffd2d9;
  background: var(--canvas);
  color: var(--text);
  font: 16px/1.5 system-ui, sans-serif;
}
* { box-sizing: border-box; }
[hidden] { display: none !important; }
body {
  margin: 0;
  min-height: 100svh;
  isolation: isolate;
  padding: max(1.25rem, env(safe-area-inset-top)) max(1rem, env(safe-area-inset-right)) max(2rem, env(safe-area-inset-bottom)) max(1rem, env(safe-area-inset-left));
}
body::before {
  content: "";
  position: fixed;
  inset: 0;
  z-index: -1;
  background:
    linear-gradient(180deg, #180e1c38, #180e1c52 34%, #180e1cc9 100%),
    var(--canvas) url("https://raw.githubusercontent.com/dianap215/meowway/a22daf7f0c92cc783154eabfcd7e6afb25333377/deploy-bot/anime-blossom.webp") center 35% / cover no-repeat;
}
main { width: min(100%, 28rem); margin-inline: auto; }
.scene {
  margin: clamp(5rem, 19svh, 11rem) 0 .85rem;
  padding: .8rem 1rem 1rem;
  border-radius: 1rem;
  background: linear-gradient(90deg, #180e1ced, #180e1ca8 78%, #180e1c66);
}
.brand { color: var(--accent); font-size: .9rem; font-weight: 750; }
h1 { margin: .25rem 0 .5rem; line-height: 1.06; letter-spacing: -.05em; font-size: clamp(2rem, 7vw, 3rem); text-wrap: balance; }
p { margin: 0; color: var(--muted); }
.scene p { max-width: 35ch; }
.card {
  padding: clamp(1.15rem, 4vw, 1.6rem);
  border: 1px solid #ffc2de55;
  border-radius: 1.15rem;
  background: var(--surface);
  box-shadow: 0 16px 48px #16061955, inset 0 1px #fff1fa14;
}
form { display: grid; gap: 1.15rem; }
label { display: block; margin-bottom: .42rem; font-size: .94rem; font-weight: 700; }
input, button { font: inherit; width: 100%; min-height: 3rem; border-radius: .72rem; }
input { background: var(--field); border: 1px solid var(--edge); color: inherit; padding: .65rem .85rem; }
:where(input, button, a, summary):focus-visible { outline: 2px solid var(--accent); outline-offset: 3px; }
.hint, .billing { font-size: .85rem; }
.hint { margin-top: .42rem; }
button {
  border: 1px solid #ffe2ee;
  background: linear-gradient(135deg, #ffdbeb, #ffa3cd);
  color: var(--accent-ink);
  font-weight: 800;
  padding: .65rem;
  cursor: pointer;
  touch-action: manipulation;
  box-shadow: inset 0 1px #ffffff80;
}
button:active { background: #f5a1c6; }
button:disabled { opacity: .7; cursor: default; }
.relay { border-block: 1px solid #ffc2de44; }
.relay[open] { padding-bottom: 1rem; }
.relay summary { min-height: 44px; padding-block: .65rem; cursor: pointer; font-weight: 650; }
.relay summary::marker { color: var(--accent); }
.relay a { display: inline-flex; min-height: 44px; padding-block: .55rem; align-items: center; color: var(--accent); }
.relay label { margin-top: .85rem; }
.billing { text-align: center; margin-top: -.6rem; }
#status:empty { display: none; }
form:not([hidden]) + #status:not(:empty) { margin-top: 1rem; }
#status:not(:empty) { padding: .75rem; border-radius: .65rem; background: #402740; color: var(--text); overflow-wrap: anywhere; }
#status[data-state="error"] { background: #502735; color: var(--error); }
@media (min-width: 48rem) {
  body { display: grid; align-items: center; }
  body::before {
    background-image:
      linear-gradient(90deg, #180e1cd9, #180e1c3b 66%, #180e1c52),
      url("https://raw.githubusercontent.com/dianap215/meowway/a22daf7f0c92cc783154eabfcd7e6afb25333377/deploy-bot/anime-blossom.webp");
    background-position: center, center 35%;
  }
  main { margin-inline: clamp(1rem, 8vw, 8rem) auto; }
  .scene { margin-top: 0; }
}
`;

const appJS = `
const form = document.querySelector("form");
const status = document.querySelector("#status");
const webapp = window.Telegram?.WebApp;
webapp?.ready();
webapp?.setHeaderColor?.("#180e1c");
webapp?.setBackgroundColor?.("#180e1c");
if (!webapp?.initData) {
  form.hidden = true;
  status.textContent = "Open this form using /deploy in the Telegram bot.";
}
form.addEventListener("submit", async event => {
  event.preventDefault();
  const button = form.querySelector("button");
  const data = new FormData(form);
  form.reset();
  button.disabled = true;
  button.textContent = "Configuring Railway";
  status.dataset.state = "pending";
  status.textContent = "Configuring Railway…";
  try {
    const response = await fetch("/deploy", {
      method: "POST", headers: {"Content-Type": "application/json"},
      body: JSON.stringify({init: webapp.initData, token: data.get("token"), password: data.get("password"), cloudflareToken: data.get("cloudflareToken")})
    });
    status.textContent = (await response.json()).message;
    status.dataset.state = response.ok ? "success" : "error";
    button.textContent = response.ok ? "Deployment requested" : "Deploy Meowway";
    button.disabled = response.ok;
  } catch {
    status.textContent = "The request was interrupted. Check Railway before submitting again.";
    status.dataset.state = "error";
    button.textContent = "Deploy Meowway";
    button.disabled = false;
  }
});`;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/") {
      return new Response(app, {headers: {
        "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store",
        "Content-Security-Policy": "default-src 'none'; script-src 'self' https://telegram.org; style-src 'self'; img-src https://raw.githubusercontent.com; connect-src 'self'; base-uri 'none'; form-action 'none'",
        "Referrer-Policy": "no-referrer"
      }});
    }
    if (request.method === "GET" && url.pathname === "/app.css") {
      return new Response(appCSS, {headers: {"Content-Type": "text/css; charset=utf-8", "X-Content-Type-Options": "nosniff"}});
    }
    if (request.method === "GET" && url.pathname === "/app.js") {
      return new Response(appJS, {headers: {"Content-Type": "text/javascript; charset=utf-8", "X-Content-Type-Options": "nosniff"}});
    }
    if (request.method !== "POST" || !["/telegram", "/deploy"].includes(url.pathname)) return json({}, 404);
    if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_WEBHOOK_SECRET) return json({message: "Bot setup is pending."}, 503);
    if (url.pathname === "/telegram" && !equal(request.headers.get("X-Telegram-Bot-Api-Secret-Token"), env.TELEGRAM_WEBHOOK_SECRET)) return json({}, 403);

    let input;
    try {
      input = await body(request);
    } catch {
      return json({message: "Invalid request."}, 400);
    }
    if (url.pathname === "/telegram") {
      const message = input?.message;
      if (message?.chat?.type === "private" && /^\/(start|deploy)(?:@\w+)?(?:\s|$)/.test(message.text ?? "")) {
        await telegram(env, "sendMessage", {
          chat_id: message.chat.id, text: "Open the deployment form to set up Meowway in your Railway project.",
          reply_markup: {inline_keyboard: [[{text: "Deploy Meowway", web_app: {url: url.origin + "/"}}]]}
        });
      }
      return json({ok: true});
    }
    const user = await telegramUser(input?.init, env.TELEGRAM_BOT_TOKEN);
    if (!user) return json({message: "Reopen the form from Telegram and try again."}, 401);
    const {password} = input;
    const cloudflareToken = typeof input.cloudflareToken === "string" ? input.cloudflareToken.trim() : "";
    const token = typeof input.token === 'string' ? input.token.trim() : null;
    if (typeof token !== "string" || !/^[!-~]{16,512}$/.test(token) ||
        typeof password !== "string" || password.length < 12 || password.length > 256) {
      return json({message: "Enter a Railway token and a password of at least 12 characters."}, 400);
    }
    let scope;
    try {
      if (token.startsWith("rlwy_wksp_")) {
        const {workspaces} = await railway(token, "apiToken", "query { apiToken { workspaces { id } } }");
        if (workspaces?.length !== 1 || !workspaces[0].id) {
          return json({message: "Use a token scoped to one Railway workspace."}, 422);
        }
        scope = {workspaceId: workspaces[0].id};
      } else {
        scope = await railway(token, "projectToken", "query { projectToken { projectId environmentId } }");
      }
    } catch (error) {
      if (error.message === 'unauthorized') {
        return json({message: "Railway rejected this token. Check that it is still active and was created for your workspace or project."}, 422);
      }
      if (error.message === 'rateLimited') {
        return json({message: "Railway is rate limiting requests. Wait a minute and try again."}, 429);
      }
      return json({message: "Railway's API could not validate the token right now. Try again shortly."}, 502);
    }
    let relay = null;
    if (cloudflareToken) {
      if (!/^[A-Za-z0-9_-]{20,512}$/.test(cloudflareToken)) {
        return json({message: "Enter a valid Cloudflare API token for the relay."}, 400);
      }
      try {
        relay = await relayAccount(cloudflareToken);
      } catch {
        return json({message: "Cloudflare could not verify the token or workers.dev subdomain. Check the permissions and account shown in the form."}, 422);
      }
    }
    const deploymentKey = scope.workspaceId
      ? "workspace:" + scope.workspaceId + ":" + user
      : scope.projectId + ":" + scope.environmentId;
    const object = env.DEPLOYMENTS.get(env.DEPLOYMENTS.idFromName(deploymentKey));
    return object.fetch("https://internal/deploy", {
      method: "POST", body: JSON.stringify({user, token, password, scope, relay, cloudflareToken})
    });
  }
};

export class Deployment {
  constructor(state, env) {
    this.storage = state.storage;
    this.env = env;
    this.running = false;
  }

  async fetch(request) {
    if (this.running) return json({message: "This environment is already being configured."}, 409);
    this.running = true;
    try {
      const {user, token, password, scope: requestedScope, relay, cloudflareToken} = await request.json();
      const existing = await this.storage.get("job");
      if (existing && requestedScope.workspaceId && existing.user === user) {
        try {
          let cursor = null;
          do {
            const projects = await railway(token, "projects",
              "query ($workspaceId: String!, $after: String) { projects(workspaceId: $workspaceId, includeDeleted: false, first: 100, after: $after) { edges { node { id name deletedAt } } pageInfo { hasNextPage endCursor } } }",
              {workspaceId: requestedScope.workspaceId, after: cursor});
            if (projects.edges.some(({node}) => !node.deletedAt &&
                (existing.projectId ? node.id === existing.projectId : node.name.toLowerCase() === "meowway"))) {
              return json({message: "Railway still lists an active Meowway project in the workspace tied to this token."}, 409);
            }
            const next = projects.pageInfo.hasNextPage ? projects.pageInfo.endCursor : null;
            if (projects.pageInfo.hasNextPage && (!next || next === cursor)) throw new Error("Incomplete project list");
            cursor = next;
          } while (cursor);
          await this.storage.deleteAlarm();
          await this.storage.delete("job");
        } catch {
          return json({message: "Could not check the workspace for a partially created Meowway project. Try again shortly."}, 502);
        }
      } else if (existing) {
        const message = existing.user === user && existing.origin
          ? "This environment already has a deployment request. Check Telegram for its status."
          : "This environment already has a request. Check its Meowway service in Railway.";
        return json({message}, 409);
      }
      const job = {user};
      await this.storage.put("job", job);
      let stage = "serviceCreate";
      try {
        let scope = requestedScope;
        if (scope.workspaceId) {
          stage = "projectCreate";
          await this.storage.put("job", {user, stage});
          const project = await railway(token, stage,
            "mutation ($input: ProjectCreateInput!) { projectCreate(input: $input) { id baseEnvironmentId environments(first: 10) { edges { node { id name } } } } }",
            {input: {workspaceId: scope.workspaceId, name: "Meowway", defaultEnvironmentName: "production"}});
          const environmentId = project.baseEnvironmentId ??
            project.environments?.edges.find(({node}) => node.name.toLowerCase() === "production")?.node.id;
          if (!project.id || !environmentId) throw new Error("Missing project environment");
          scope = {projectId: project.id, environmentId};
          await this.storage.put("job", {user, stage: "serviceCreate", projectId: project.id});
        }
        stage = "serviceCreate";
        const hash = hex(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(password))));
        const {id: serviceId} = await railway(token, stage,
          "mutation ($input: ServiceCreateInput!) { serviceCreate(input: $input) { id } }",
          {input: {...scope, name: "Meowway", variables: {PORT: "8080", PANEL_PASSWORD_HASH: hash}}});
        const target = {serviceId, environmentId: scope.environmentId};
        stage = "volumeCreate";
        await railway(token, stage, "mutation ($input: VolumeCreateInput!) { volumeCreate(input: $input) { id } }",
          {input: {...scope, serviceId, mountPath: "/data"}});
        stage = "serviceDomainCreate";
        const {domain} = await railway(token, stage,
          "mutation ($input: ServiceDomainCreateInput!) { serviceDomainCreate(input: $input) { domain } }",
          {input: {...target, targetPort: 8080}});
        if (!/^[a-z0-9-]+\.up\.railway\.app$/i.test(domain)) throw new Error("Unexpected panel domain");
        stage = "tcpProxyCreate";
        await railway(token, stage, "mutation ($input: TCPProxyCreateInput!) { tcpProxyCreate(input: $input) { id } }",
          {input: {...target, applicationPort: 3128}});
        if (relay) {
          stage = "Cloudflare relay deployment";
          const {url, bridgeToken} = await deployRelay(cloudflareToken, relay, "https://" + domain);
          stage = "Railway relay configuration";
          await railway(token, "relayURL", `mutation ($url: VariableUpsertInput!, $secret: VariableUpsertInput!) {
            relayURL: variableUpsert(input: $url)
            relaySecret: variableUpsert(input: $secret)
          }`, {
            url: {...scope, serviceId, skipDeploys: true, name: "MEOWWAY_RELAY_URL", value: url},
            secret: {...scope, serviceId, skipDeploys: true, name: "MEOWWAY_RELAY_TOKEN", value: bridgeToken}
          });
        }
        stage = "serviceConnect";
        await railway(token, stage, "mutation ($id: String!, $input: ServiceConnectInput!) { serviceConnect(id: $id, input: $input) { id } }",
          {id: serviceId, input: {repo, branch: "main"}});
        stage = "serviceInstanceDeployV2";
        await railway(token, stage,
          "mutation ($serviceId: String!, $environmentId: String!) { serviceInstanceDeployV2(serviceId: $serviceId, environmentId: $environmentId) }", target);
        await this.storage.put("job", {user, projectId: scope.projectId, origin: "https://" + domain, deadline: Date.now() + 15 * 60 * 1000});
        await this.storage.setAlarm(Date.now() + 15000);
        return json({message: "Railway is building Meowway. The bot will send your panel when it is ready."}, 202);
      } catch (error) {
        if (stage === "projectCreate" && ["unauthorized", "rateLimited", "projectLimit"].includes(error.message)) {
          await this.storage.delete("job");
        }
        const reasons = {
          unauthorized: " Railway denied the request. Check the workspace token's permissions.",
          rateLimited: " Railway rate limited the request. Wait a minute before retrying.",
          projectLimit: " Railway reported a project or plan limit.",
          "Missing project environment": " Railway returned no production environment ID."
        };
        const hint = reasons[error.message] ?? (stage === "serviceConnect" ? " Check that Railway can access the GitHub repository." : "");
        const trace = error.traceId ? " Railway trace ID " + error.traceId + "." : "";
        return json({message: "Setup stopped at " + stage + ". Check the Railway project for a partial setup." + hint + trace}, 502);
      }
    } finally {
      this.running = false;
    }
  }

  async alarm() {
    const job = await this.storage.get("job");
    if (!job?.origin || job.notified) return;
    let healthy = false;
    try {
      const response = await fetch(job.origin + "/health", {redirect: "manual", signal: AbortSignal.timeout(8000)});
      healthy = response.ok && (await response.text()).trim() === "ok";
    } catch {
      // Railway may still be starting or provisioning TLS.
    }
    if (!healthy && Date.now() < job.deadline) {
      await this.storage.setAlarm(Date.now() + 15000);
      return;
    }
    await telegram(this.env, "sendMessage", healthy ? {
      chat_id: job.user, text: "Meowway is ready. Sign in with the panel password you chose.",
      reply_markup: {inline_keyboard: [[{text: "Open panel", url: job.origin + "/panel/"}]]}
    } : {chat_id: job.user, text: "Meowway did not become healthy within 15 minutes. Check the deployment in Railway."});
    await this.storage.put("job", {...job, notified: true});
  }
}
