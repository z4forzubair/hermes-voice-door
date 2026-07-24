# Hermes Voice Door

A secure voice interface that connects OpenAI Realtime 2.1 to a full Hermes agent
running on a VPS. The frontend and API are one Cloudflare Worker deployment; Hermes
can use its normal terminal and file tools to create or update a separate live
Cloudflare Pages site.

## What Hermes is

[Hermes Agent](https://hermes-agent.nousresearch.com/) is an open-source agent from
Nous Research. It runs on your own machine or VPS and combines an LLM with terminal,
file, web, memory, skill, and messaging tools. The same agent core can be driven from
Telegram, its CLI, or its authenticated HTTP API.

## Architecture

```mermaid
sequenceDiagram
    participant B as Browser
    participant W as Cloudflare Worker
    participant O as OpenAI Realtime 2.1
    participant H as Hermes on VPS
    participant P as Cloudflare Pages

    B->>W: Authenticated SDP offer
    W->>O: Create WebRTC session (server-held key)
    O-->>B: WebRTC audio + function calls
    B->>W: delegate_to_hermes(task)
    W->>H: POST /v1/runs through Tunnel + Access
    H-->>W: run_id immediately
    B->>W: Poll status / stream progress
    H->>P: Edit, build, wrangler pages deploy
    H-->>B: Final result and live URL
    B->>O: function_call_output
    O-->>B: Spoken summary
```

The browser never receives the OpenAI key, Hermes API key, Cloudflare Access
credentials, or the Cloudflare Pages token used by Hermes.

## What you need

- An OpenAI API project with billing and access to `gpt-realtime-2.1`.
- A Cloudflare account with Workers, Pages, and Zero Trust/Tunnel access.
- A Linux VPS with Hermes configured and able to complete a normal text task.
- A model provider for Hermes itself (Nous Portal, OpenRouter, OpenAI, or another
  supported provider).
- A Cloudflare API token scoped to `Account > Cloudflare Pages > Edit` for Hermes.
- Node.js 20+ and npm locally. The official Hermes installer also installs Node.js on
  the VPS.
- A GitHub repository and a YouTube account for the assessment submission.

Telegram is not required. It is only an example of an existing Hermes text gateway.

## 1. Configure Hermes on the VPS

Follow [docs/vps-setup.md](docs/vps-setup.md). Do not continue until these work:

```bash
curl http://127.0.0.1:8642/health

curl http://127.0.0.1:8642/v1/capabilities \
  -H "Authorization: Bearer $API_SERVER_KEY"
```

The capabilities response should advertise `run_submission`, `run_status`,
`run_events_sse`, and `run_approval_response`.

## 2. Run the Voice Door locally

```bash
npm install
cp .dev.vars.example .dev.vars
npm run dev
```

Fill every required value in `.dev.vars`. Open the local Wrangler URL, enter the
`APP_ACCESS_TOKEN`, and press the microphone.

Useful checks:

```bash
npm run check
npm test
npx wrangler deploy --dry-run
```

## 3. Deploy the Worker

Authenticate Wrangler:

```bash
npx wrangler login
```

Set the required Worker secrets:

```bash
npx wrangler secret put OPENAI_API_KEY
npx wrangler secret put APP_ACCESS_TOKEN
npx wrangler secret put HERMES_API_URL
npx wrangler secret put HERMES_API_KEY
```

When the Hermes Tunnel hostname is protected by a Cloudflare Access service-token
policy, also set:

```bash
npx wrangler secret put CF_ACCESS_CLIENT_ID
npx wrangler secret put CF_ACCESS_CLIENT_SECRET
```

Recommended deployment guidance:

```bash
npx wrangler secret put HERMES_SESSION_KEY
npx wrangler secret put HERMES_INSTRUCTIONS
```

Example `HERMES_INSTRUCTIONS`:

```text
For website work, use /srv/hermes-sites/demo. Build before deploying, deploy the
production output to the hermes-live-site Cloudflare Pages project, and return the
production URL.
```

Deploy:

```bash
npm run deploy
```

The resulting `*.workers.dev` URL is the voice door requested by the assessment.
Microphone access works because it is served over HTTPS.

## Environment variables

| Name | Required | Purpose |
| --- | --- | --- |
| `OPENAI_API_KEY` | Yes | Creates Realtime sessions on the Worker |
| `APP_ACCESS_TOKEN` | Yes | Owner passphrase for every Voice Door API request |
| `HERMES_API_URL` | Yes | HTTPS Tunnel origin, with no `/v1` suffix |
| `HERMES_API_KEY` | Yes | Hermes `API_SERVER_KEY` |
| `CF_ACCESS_CLIENT_ID` | Recommended | Access service-token ID for the Tunnel |
| `CF_ACCESS_CLIENT_SECRET` | Recommended | Access service-token secret |
| `HERMES_SESSION_KEY` | Recommended | Stable Hermes memory scope |
| `HERMES_INSTRUCTIONS` | Recommended | VPS workspace and Pages project guidance |
| `REALTIME_MODEL` | No | Defaults to `gpt-realtime-2.1` |
| `REALTIME_VOICE` | No | Defaults to `marin` |
| `OPENAI_SAFETY_IDENTIFIER` | No | Stable privacy-preserving end-user identifier |

## Security decisions

- Every API route requires `APP_ACCESS_TOKEN`; there is no public way to spend the
  OpenAI key or invoke the terminal-capable Hermes agent.
- Hermes remains bound to `127.0.0.1`. Cloudflare Tunnel supplies outbound-only
  connectivity, and Access can require a Worker-held service token.
- Hermes and OpenAI credentials are Worker secrets, not frontend configuration.
- Tool input, run IDs, body sizes, upstream URLs, and returned run fields are
  constrained.
- Protected Hermes actions can be approved once, for the session, always, or denied
  by voice. A run can also be stopped.
- The frontend uses WebRTC for audio, while Hermes work uses its asynchronous Runs
  API so long deployments do not hold a Worker request open.

## Assessment submission

Suggested explanation (74 characters):

> Voice-control a VPS Hermes agent to build and deploy live Cloudflare sites.

Suggested two-minute demo:

1. Show the Worker URL and say, “Create a polished launch page for Acme Solar and
   deploy it to our Cloudflare Pages project.”
2. Show the live Hermes progress in the activity panel.
3. Let the voice agent announce completion.
4. Open the returned `pages.dev` URL and show the finished site.
5. End on the GitHub repository.

Do one full rehearsal first; the assessment video must be no longer than two minutes.
