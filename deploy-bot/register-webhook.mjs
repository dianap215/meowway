const {TELEGRAM_BOT_TOKEN: token, TELEGRAM_WEBHOOK_SECRET: secret} = process.env;
const origin = process.argv[2] ?? "https://meowway-deploy-bot.devilmaycray485.workers.dev";
if (!/^\d+:[A-Za-z0-9_-]+$/.test(token ?? "") || !/^[A-Za-z0-9_-]{32,256}$/.test(secret ?? "")) {
  console.error("Set the bot token and a 32–256 character URL-safe webhook secret in the environment.");
  process.exit(1);
}
try {
  const url = new URL("/telegram", origin);
  if (url.protocol !== "https:" || url.username || url.password) throw new Error();
  const response = await fetch("https://api.telegram.org/bot" + token + "/setWebhook", {
    method: "POST",
    headers: {"Content-Type": "application/json"},
    redirect: "error",
    signal: AbortSignal.timeout(10000),
    body: JSON.stringify({url: url.href, secret_token: secret, allowed_updates: ["message"]})
  });
  if (!response.ok || !(await response.json()).ok) throw new Error();
  console.log("Telegram webhook registered.");
} catch {
  console.error("Webhook registration failed. Check the BotFather token and Worker URL.");
  process.exit(1);
}
