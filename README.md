# Uncle Bone Logs

Combat log analysis and replay for World of Warcraft: Forever.

Hosted on Cloudflare Workers (`wrangler.jsonc`): the worker in `worker/` serves the API and
static files from the Vite build of `app/chronicle` (`web-dist`). Logs are stored in R2
(binding `FILES`).

## Build

    npm ci
    npm run build      # vite build -> web-dist
    npx wrangler deploy
