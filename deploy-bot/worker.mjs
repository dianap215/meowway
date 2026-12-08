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
  try {
    const response = await fetch(railURL, {
      method: "POST", headers: {"Content-Type": "application/json", "Project-Access-Token": token},
      body: JSON.stringify({query, variables}), redirect: "manual", signal: AbortSignal.timeout(12000)
    });
    const result = await response.json();
    if (response.ok && !result.errors?.length && result.data?.[operation] != null) return result.data[operation];
  } catch {
    // Upstream errors can contain private details. Return only the failed step.
  }
  throw new Error(operation);
}

const app = `<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Deploy Meowway</title><script src="https://telegram.org/js/telegram-web-app.js"></script>
<script src="/app.js" defer></script><main><h1>Deploy Meowway</h1>
<p>Use a project token from the Railway environment where you want to deploy. Deployment can incur Railway charges.</p>
<form><p><label>Railway project token <input name="token" type="password" maxlength="512" required autocomplete="off"></label></p>
<p><label>New panel password <input name="password" type="password" minlength="12" maxlength="256" required autocomplete="new-password"></label></p>
<button>Deploy to Railway</button></form><p id="status" role="status"></p></main></html>`;

const appJS = `
const form = document.querySelector("form");
const status = document.querySelector("#status");
const webapp = window.Telegram?.WebApp;
webapp?.ready();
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
  status.textContent = "Configuring Railway…";
  try {
    const response = await fetch("/deploy", {
      method: "POST", headers: {"Content-Type": "application/json"},
      body: JSON.stringify({init: webapp.initData, token: data.get("token"), password: data.get("password")})
    });
    status.textContent = (await response.json()).message;
    button.disabled = response.ok;
  } catch {
    status.textContent = "The request was interrupted. Check Railway before submitting again.";
    button.disabled = false;
  }
});`;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/") {
      return new Response(app, {headers: {
        "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store",
        "Content-Security-Policy": "default-src 'none'; script-src 'self' https://telegram.org; connect-src 'self'; base-uri 'none'; form-action 'none'",
        "Referrer-Policy": "no-referrer"
      }});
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
    const {token, password} = input;
    if (typeof token !== "string" || !/^[!-~]{16,512}$/.test(token) ||
        typeof password !== "string" || password.length < 12 || password.length > 256) {
      return json({message: "Enter a Railway project token and a password of at least 12 characters."}, 400);
    }
    let scope;
    try {
      scope = await railway(token, "projectToken", "query { projectToken { projectId environmentId } }");
    } catch {
      return json({message: "Railway couldn’t validate this project token. Check its environment and try again."}, 422);
    }
    const object = env.DEPLOYMENTS.get(env.DEPLOYMENTS.idFromName(scope.projectId + ":" + scope.environmentId));
    return object.fetch("https://internal/deploy", {
      method: "POST", body: JSON.stringify({user, token, password, scope})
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
      const {user, token, password, scope} = await request.json();
      const existing = await this.storage.get("job");
      if (existing) {
        const message = existing.user === user && existing.origin
          ? "This environment already has a deployment request. Check Telegram for its status."
          : "This environment already has a request. Check its Meowway service in Railway.";
        return json({message}, 409);
      }
      const job = {user};
      await this.storage.put("job", job);
      let stage = "serviceCreate";
      try {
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
        stage = "serviceConnect";
        await railway(token, stage, "mutation ($id: String!, $input: ServiceConnectInput!) { serviceConnect(id: $id, input: $input) { id } }",
          {id: serviceId, input: {repo, branch: "main"}});
        stage = "serviceInstanceDeployV2";
        await railway(token, stage,
          "mutation ($serviceId: String!, $environmentId: String!) { serviceInstanceDeployV2(serviceId: $serviceId, environmentId: $environmentId) }", target);
        await this.storage.put("job", {user, origin: "https://" + domain, deadline: Date.now() + 15 * 60 * 1000});
        await this.storage.setAlarm(Date.now() + 15000);
        return json({message: "Railway is building Meowway. The bot will send your panel when it is ready."}, 202);
      } catch {
        const hint = stage === "serviceConnect" ? " Check that Railway is connected to GitHub and can access the repository." : "";
        return json({message: "Setup stopped at " + stage + ". Check the Railway project for a partial setup." + hint}, 502);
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
