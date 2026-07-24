# VPS and Cloudflare setup

This setup keeps Hermes private while allowing only the Voice Door Worker to invoke
it.

## 1. Provision the VPS

A small Ubuntu or Debian VPS is sufficient for the orchestration layer. Start with
at least 2 vCPU, 4 GB RAM, 20 GB disk, and outbound internet access. Hermes itself
can use a hosted model provider, so the VPS does not need a GPU.

Create a non-root user for Hermes and keep SSH key authentication enabled.

## 2. Install and configure Hermes

Use the official installer:

```bash
curl -fsSL https://hermes-agent.nousresearch.com/install.sh | bash
source ~/.bashrc
hermes setup
```

Choose and authenticate a model provider. Then verify the agent can use its tools:

```bash
hermes
```

Give it a harmless task such as creating a file in a temporary project and reading
it back. Do not expose the API until this succeeds.

Generate a long random API key:

```bash
openssl rand -hex 32
```

Add the following to `~/.hermes/.env`:

```dotenv
API_SERVER_ENABLED=true
API_SERVER_HOST=127.0.0.1
API_SERVER_PORT=8642
API_SERVER_KEY=replace-with-the-random-value
```

Start Hermes using the gateway command and keep it under a process supervisor such
as systemd:

```bash
hermes gateway
```

The expected log includes:

```text
[API Server] API server listening on http://127.0.0.1:8642
```

Verify locally:

```bash
curl http://127.0.0.1:8642/health

curl http://127.0.0.1:8642/v1/capabilities \
  -H "Authorization: Bearer replace-with-the-random-value"
```

Use a current Hermes version. This project relies on the Runs API and run approval
support advertised by `/v1/capabilities`.

## 3. Give Hermes a Pages workspace

Create one persistent, non-system directory owned by the Hermes user:

```bash
sudo mkdir -p /srv/hermes-sites/demo
sudo chown -R "$USER":"$USER" /srv/hermes-sites
cd /srv/hermes-sites/demo
git init
```

Create a custom Cloudflare API token scoped to your account with:

```text
Account > Cloudflare Pages > Edit
```

Make these variables available to the Hermes gateway process without committing
them to the site repository:

```dotenv
CLOUDFLARE_ACCOUNT_ID=your-account-id
CLOUDFLARE_API_TOKEN=your-pages-edit-token
```

Install or verify Wrangler:

```bash
npx wrangler --version
```

Create the target Pages project once:

```bash
cd /srv/hermes-sites/demo
npx wrangler pages project create hermes-live-site --production-branch main
```

Test a small manual deployment before delegating it to Hermes:

```bash
mkdir -p dist
printf '<h1>Hermes is ready</h1>\n' > dist/index.html
npx wrangler pages deploy dist --project-name hermes-live-site --branch main
```

Record the production `pages.dev` URL and put the workspace and project name in the
Voice Door's `HERMES_INSTRUCTIONS`.

## 4. Create the Cloudflare Tunnel

In Cloudflare Zero Trust:

1. Go to **Networks > Tunnels** and create a Cloudflared tunnel.
2. Run the generated connector installation command on the VPS.
3. Add a published application route such as `hermes-api.example.com`.
4. Set its service to `HTTP` and URL to `localhost:8642`.

The connector makes an outbound connection to Cloudflare. Port 8642 stays closed in
the VPS firewall and Hermes stays on its loopback bind.

## 5. Protect the hostname with Access

In Cloudflare Zero Trust:

1. Go to **Access > Applications** and add the Tunnel hostname as a self-hosted
   application.
2. Create a service token.
3. Add an Access policy whose action is **Service Auth** and whose include rule is
   that service token.
4. Save the service token ID and secret as Worker secrets
   `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET`.

Verify the complete route:

```bash
curl https://hermes-api.example.com/v1/capabilities \
  -H "CF-Access-Client-Id: your-service-token-id" \
  -H "CF-Access-Client-Secret: your-service-token-secret" \
  -H "Authorization: Bearer your-hermes-api-key"
```

Do not add CORS to Hermes. The browser never calls it directly; the Worker is the
only client.

## 6. VPS hardening checklist

- Keep SSH key-only and disable root login.
- Keep Hermes bound to `127.0.0.1`, not `0.0.0.0`.
- Keep port 8642 closed in the VPS firewall.
- Scope the Pages token to one account and rotate it after the assessment if it was
  exposed during recording.
- Run Hermes as a non-root user.
- Back up `/srv/hermes-sites/demo` or push it to a private Git repository.
- Review Hermes' command approval policy before the demo.
- Never show tokens, `.env` files, terminal history containing secrets, or the
  Cloudflare dashboard credential pages in the video.
