# Meowway deployment bot

From a private chat, send /deploy and open the Telegram Mini App. Paste a Railway project token for an existing environment and choose a new panel password. The Worker uses the token during the request and stores only deployment progress. An alarm checks the service and sends the panel link once it is healthy.

Railway must be able to access dianap215/meowway on GitHub. The bot configures a service, /data volume, HTTPS domain on port 8080, and a public TCP endpoint on port 3128. Railway usage and any charges belong to the environment owner.

## Cloudflare and Telegram setup

Deploy worker.mjs as an ES module with compatibility date 2026-12-08. Bind DEPLOYMENTS to the Deployment Durable Object class and register that class in a SQLite migration. Enable the workers.dev route. Set TELEGRAM_BOT_TOKEN from BotFather and TELEGRAM_WEBHOOK_SECRET to a random URL-safe secret as encrypted Worker secrets.

With those same secrets in your local environment, run node deploy-bot/register-webhook.mjs to register Telegram's webhook. Pass the Worker origin as an optional argument if using a different hostname. Keep the BotFather token and webhook secret in your secret manager. After registration, open the bot in Telegram and run /deploy.

## Checks

Run node --test deploy-bot/worker.test.mjs. A live smoke test requires a Telegram bot and a disposable Railway environment with a project token.
