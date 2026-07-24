# Review of the Gemini plan

## Verdict

The three-layer concept is sound, but two implementation details are outdated and
one is unnecessarily complex.

### 1. Browser transport

**Gemini:** The React browser opens a WebSocket through the Worker.

**Verified design:** The browser uses WebRTC. OpenAI recommends WebRTC over
WebSockets for browser speech-to-speech because it gives more consistent media
performance. The browser posts its SDP offer to the Worker, which creates a
`gpt-realtime-2.1` session through `/v1/realtime/calls`.

The Worker is not an audio proxy. OpenAI audio flows directly over WebRTC; Worker
endpoints own authentication and tool execution.

### 2. Long-running Hermes work

**Gemini:** Block the function call or build a custom Hermes webhook callback.

**Verified design:** Use Hermes' first-party asynchronous Runs API:

- `POST /v1/runs` returns a `run_id` with HTTP 202.
- `GET /v1/runs/{run_id}` provides reconnectable status polling.
- `GET /v1/runs/{run_id}/events` streams progress over SSE.
- `POST /v1/runs/{run_id}/approval` resolves protected actions.
- `POST /v1/runs/{run_id}/stop` cancels a run.

No custom callback or Durable Object is needed.

### 3. VPS exposure

**Gemini:** Cloudflare Tunnel or Nginx.

**Decision:** Cloudflare Tunnel is the better fit. Keep Hermes on its default
loopback bind (`127.0.0.1:8642`), publish only a dedicated hostname, and protect it
with a Cloudflare Access service-token policy. The Worker supplies both Access
headers and Hermes' own bearer token.

Nginx with public ingress and IP allowlisting is harder because Workers do not have
a single stable egress IP by default.

### 4. Website state

**Gemini:** Choose either a VPS local repository or Git-driven Pages deployments.

**Decision for this assessment:** Use a persistent, Git-initialized directory on
the VPS and direct `wrangler pages deploy`. It has fewer credentials, fewer moving
parts, and gives the fastest visible demo. The repository can be pushed to GitHub
later, but Git-based Pages CI is not required to prove that Hermes can create and
modify a live site.

### 5. Important separation

There are two Cloudflare deployments:

1. The Voice Door in this repository is hosted by a Cloudflare Worker with static
   assets.
2. The live site created or modified by Hermes is a separate Cloudflare Pages
   project.

Keeping those responsibilities separate prevents Hermes from accidentally
overwriting the control interface during the demo.

## Final data flow

1. The authenticated browser requests microphone access.
2. It sends an SDP offer to the Worker.
3. The Worker creates a Realtime 2.1 session with Hermes control tools.
4. OpenAI emits a `delegate_to_hermes` function call.
5. The browser forwards the arguments to the authenticated Worker endpoint.
6. The Worker starts a Hermes run through the protected Tunnel.
7. The browser streams progress and polls the run until completion or approval.
8. It sends the final Hermes output back as `function_call_output`.
9. Realtime speaks the verified result and live Pages URL.
