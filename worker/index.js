import {
  buildRealtimeSession,
  extractBearer,
  normalizeHermesOrigin,
  sanitizeRunStatus,
  timingSafeEqual,
  validateApprovalChoice,
  validateRunId,
  validateSessionId,
} from "./lib.js";

const MAX_SDP_BYTES = 128_000;
const MAX_JSON_BYTES = 32_000;
const MAX_TASK_CHARS = 16_000;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (!url.pathname.startsWith("/api/")) {
      return env.ASSETS.fetch(request);
    }

    const authError = authorize(request, env);
    if (authError) return authError;

    try {
      if (url.pathname === "/api/health" && request.method === "GET") {
        return await handleHealth(env);
      }

      if (url.pathname === "/api/realtime/session" && request.method === "POST") {
        return await handleRealtimeSession(request, env);
      }

      if (url.pathname === "/api/hermes/runs" && request.method === "POST") {
        return await handleStartRun(request, env);
      }

      const runRoute = matchRunRoute(url.pathname);
      if (runRoute) {
        return await handleRunRoute(request, env, runRoute);
      }

      return jsonResponse({ error: "Not found", code: "not_found" }, 404);
    } catch (error) {
      if (error instanceof HttpError) {
        return jsonResponse({ error: error.message, code: error.code }, error.status);
      }
      console.error("Voice Door request failed", error);
      const message =
        error instanceof Error && error.message.includes("not configured")
          ? error.message
          : "The Voice Door could not complete this request.";
      return jsonResponse({ error: message, code: "internal_error" }, 500);
    }
  },
};

function authorize(request, env) {
  if (!env.APP_ACCESS_TOKEN) {
    return jsonResponse(
      { error: "APP_ACCESS_TOKEN is not configured", code: "server_not_configured" },
      503,
    );
  }

  const supplied = extractBearer(request.headers.get("Authorization"));
  if (!supplied || !timingSafeEqual(supplied, env.APP_ACCESS_TOKEN)) {
    return jsonResponse({ error: "Unauthorized", code: "unauthorized" }, 401, {
      "WWW-Authenticate": 'Bearer realm="Hermes Voice Door"',
    });
  }

  return null;
}

async function handleHealth(env) {
  const missing = ["OPENAI_API_KEY", "HERMES_API_URL", "HERMES_API_KEY"].filter(
    (key) => !env[key],
  );

  if (missing.length > 0) {
    return jsonResponse(
      {
        status: "degraded",
        realtime: Boolean(env.OPENAI_API_KEY),
        hermes: "not_configured",
        missing,
      },
      503,
    );
  }

  const response = await fetch(`${normalizeHermesOrigin(env.HERMES_API_URL)}/health`, {
    headers: hermesHeaders(env),
    signal: AbortSignal.timeout(8_000),
  });

  return jsonResponse(
    {
      status: response.ok ? "ok" : "degraded",
      realtime: true,
      hermes: response.ok ? "reachable" : "unreachable",
    },
    response.ok ? 200 : 502,
  );
}

async function handleRealtimeSession(request, env) {
  if (!env.OPENAI_API_KEY) {
    return jsonResponse(
      { error: "OPENAI_API_KEY is not configured", code: "server_not_configured" },
      503,
    );
  }

  const contentType = request.headers.get("Content-Type")?.split(";")[0]?.trim();
  if (contentType !== "application/sdp") {
    return jsonResponse(
      { error: "Content-Type must be application/sdp", code: "invalid_content_type" },
      415,
    );
  }

  const sdp = await readTextBody(request, MAX_SDP_BYTES);
  if (!sdp.startsWith("v=0")) {
    return jsonResponse({ error: "Invalid SDP offer", code: "invalid_sdp" }, 400);
  }

  const form = new FormData();
  form.set("sdp", sdp);
  form.set("session", JSON.stringify(buildRealtimeSession(env)));

  const safetyIdentifier =
    env.OPENAI_SAFETY_IDENTIFIER || (await sha256Hex(env.APP_ACCESS_TOKEN));
  const upstream = await fetch("https://api.openai.com/v1/realtime/calls", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.OPENAI_API_KEY}`,
      "OpenAI-Safety-Identifier": safetyIdentifier.slice(0, 64),
    },
    body: form,
  });

  const answer = await upstream.text();
  if (!upstream.ok) {
    console.error("OpenAI Realtime session failed", upstream.status, answer.slice(0, 1_000));
    return jsonResponse(
      {
        error: "OpenAI could not create the Realtime session.",
        code: "realtime_session_failed",
        upstream_status: upstream.status,
      },
      502,
    );
  }

  return new Response(answer, {
    status: 201,
    headers: secureHeaders({
      "Content-Type": "application/sdp",
      "Cache-Control": "no-store",
    }),
  });
}

async function handleStartRun(request, env) {
  assertHermesConfigured(env);
  const body = await readJsonBody(request, MAX_JSON_BYTES);
  const task = typeof body.task === "string" ? body.task.trim() : "";
  const sessionId = body.session_id;

  if (!task || task.length > MAX_TASK_CHARS) {
    return jsonResponse(
      {
        error: `task must contain between 1 and ${MAX_TASK_CHARS} characters`,
        code: "invalid_task",
      },
      400,
    );
  }

  if (!validateSessionId(sessionId)) {
    return jsonResponse({ error: "Invalid session_id", code: "invalid_session_id" }, 400);
  }

  const instructions = [
    "This request came from the authenticated Hermes Voice Door.",
    "Handle it exactly as a direct user request received through a text gateway.",
    "Use your normal tools, skills, memory, and terminal access.",
    "Report a concise final result, including any deployed URL.",
    env.HERMES_INSTRUCTIONS || "",
  ]
    .filter(Boolean)
    .join(" ");

  const upstream = await hermesFetch(env, "/v1/runs", {
    method: "POST",
    body: JSON.stringify({
      input: task,
      session_id: sessionId,
      instructions,
    }),
  });

  const payload = await readUpstreamJson(upstream, "Hermes rejected the task.");
  if (!upstream.ok) return upstreamError("run_start_failed", upstream.status);

  return jsonResponse(
    {
      run_id: payload.run_id,
      status: payload.status || "started",
    },
    202,
  );
}

async function handleRunRoute(request, env, route) {
  assertHermesConfigured(env);

  if (route.action === "status" && request.method === "GET") {
    const upstream = await hermesFetch(env, `/v1/runs/${route.runId}`);
    const payload = await readUpstreamJson(upstream, "Hermes run status was unavailable.");
    if (!upstream.ok) return upstreamError("run_status_failed", upstream.status);
    return jsonResponse(sanitizeRunStatus(payload));
  }

  if (route.action === "events" && request.method === "GET") {
    const upstream = await hermesFetch(env, `/v1/runs/${route.runId}/events`, {
      headers: { Accept: "text/event-stream" },
    });
    if (!upstream.ok) {
      await upstream.body?.cancel();
      return upstreamError("run_events_failed", upstream.status);
    }
    return new Response(upstream.body, {
      status: 200,
      headers: secureHeaders({
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-store",
        "X-Accel-Buffering": "no",
      }),
    });
  }

  if (route.action === "approval" && request.method === "POST") {
    const body = await readJsonBody(request, MAX_JSON_BYTES);
    if (!validateApprovalChoice(body.choice)) {
      return jsonResponse(
        {
          error: "choice must be once, session, always, or deny",
          code: "invalid_approval_choice",
        },
        400,
      );
    }

    const upstream = await hermesFetch(env, `/v1/runs/${route.runId}/approval`, {
      method: "POST",
      body: JSON.stringify({ choice: body.choice }),
    });
    const payload = await readUpstreamJson(upstream, "Hermes could not resolve approval.");
    if (!upstream.ok) return upstreamError("run_approval_failed", upstream.status);
    return jsonResponse({
      run_id: route.runId,
      status: "running",
      choice: payload.choice,
      resolved: payload.resolved,
    });
  }

  if (route.action === "stop" && request.method === "POST") {
    const upstream = await hermesFetch(env, `/v1/runs/${route.runId}/stop`, {
      method: "POST",
    });
    const payload = await readUpstreamJson(upstream, "Hermes could not stop the run.");
    if (!upstream.ok) return upstreamError("run_stop_failed", upstream.status);
    return jsonResponse({
      run_id: route.runId,
      status: payload.status || "stopping",
    });
  }

  return jsonResponse({ error: "Method not allowed", code: "method_not_allowed" }, 405);
}

function matchRunRoute(pathname) {
  const match =
    /^\/api\/hermes\/runs\/([^/]+?)(?:\/(events|approval|stop))?$/.exec(pathname);
  if (!match || !validateRunId(match[1])) return null;
  return { runId: match[1], action: match[2] || "status" };
}

function assertHermesConfigured(env) {
  if (!env.HERMES_API_KEY) throw new Error("HERMES_API_KEY is not configured");
  normalizeHermesOrigin(env.HERMES_API_URL);

  const hasAccessId = Boolean(env.CF_ACCESS_CLIENT_ID);
  const hasAccessSecret = Boolean(env.CF_ACCESS_CLIENT_SECRET);
  if (hasAccessId !== hasAccessSecret) {
    throw new Error(
      "CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET must be configured together",
    );
  }
}

function hermesHeaders(env, additions = {}) {
  const headers = {
    Authorization: `Bearer ${env.HERMES_API_KEY}`,
    "Content-Type": "application/json",
    "X-Hermes-Session-Key":
      env.HERMES_SESSION_KEY || "agent:main:voice-door:dm:owner",
    ...additions,
  };

  if (env.CF_ACCESS_CLIENT_ID && env.CF_ACCESS_CLIENT_SECRET) {
    headers["CF-Access-Client-Id"] = env.CF_ACCESS_CLIENT_ID;
    headers["CF-Access-Client-Secret"] = env.CF_ACCESS_CLIENT_SECRET;
  }

  return headers;
}

function hermesFetch(env, path, init = {}) {
  const origin = normalizeHermesOrigin(env.HERMES_API_URL);
  return fetch(`${origin}${path}`, {
    ...init,
    headers: hermesHeaders(env, init.headers),
  });
}

async function readTextBody(request, maxBytes) {
  const declaredLength = Number(request.headers.get("Content-Length") || 0);
  if (declaredLength > maxBytes) {
    throw new HttpError(413, "Request body is too large", "payload_too_large");
  }

  const text = await request.text();
  if (new TextEncoder().encode(text).byteLength > maxBytes) {
    throw new HttpError(413, "Request body is too large", "payload_too_large");
  }
  return text;
}

async function readJsonBody(request, maxBytes) {
  const contentType = request.headers.get("Content-Type")?.split(";")[0]?.trim();
  if (contentType !== "application/json") {
    throw new HttpError(415, "Content-Type must be application/json", "invalid_content_type");
  }

  const text = await readTextBody(request, maxBytes);
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, "Invalid JSON body", "invalid_json");
  }
}

async function readUpstreamJson(response, fallbackMessage) {
  const text = await response.text();
  try {
    return JSON.parse(text);
  } catch {
    console.error("Hermes returned invalid JSON", response.status, text.slice(0, 1_000));
    if (response.ok) {
      throw new Error(fallbackMessage);
    }
    return {};
  }
}

function upstreamError(code, status) {
  console.error("Hermes upstream request failed", code, status);
  return jsonResponse(
    {
      error: "Hermes could not complete the request.",
      code,
      upstream_status: status,
    },
    status === 401 || status === 403 ? 502 : status,
  );
}

async function sha256Hex(value) {
  const data = new TextEncoder().encode(String(value));
  const digest = await crypto.subtle.digest("SHA-256", data);
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

function jsonResponse(payload, status = 200, additions = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: secureHeaders({
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...additions,
    }),
  });
}

function secureHeaders(additions = {}) {
  return {
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "X-Frame-Options": "DENY",
    ...additions,
  };
}

class HttpError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}
