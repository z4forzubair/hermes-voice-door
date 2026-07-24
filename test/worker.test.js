import assert from "node:assert/strict";
import test from "node:test";

import {
  buildRealtimeSession,
  extractBearer,
  isTerminalRunStatus,
  normalizeHermesOrigin,
  sanitizeRunStatus,
  timingSafeEqual,
  validateApprovalChoice,
  validateRunId,
  validateSessionId,
} from "../worker/lib.js";
import worker from "../worker/index.js";

test("extractBearer accepts a bearer token and rejects other schemes", () => {
  assert.equal(extractBearer("Bearer secret-value"), "secret-value");
  assert.equal(extractBearer("bearer   secret-value  "), "secret-value");
  assert.equal(extractBearer("Basic c2VjcmV0"), "");
  assert.equal(extractBearer(null), "");
});

test("timingSafeEqual handles equal, unequal, and different-length values", () => {
  assert.equal(timingSafeEqual("same", "same"), true);
  assert.equal(timingSafeEqual("same", "diff"), false);
  assert.equal(timingSafeEqual("short", "a-much-longer-value"), false);
  assert.equal(timingSafeEqual("", ""), true);
});

test("normalizeHermesOrigin requires a safe HTTPS origin", () => {
  assert.equal(
    normalizeHermesOrigin("https://hermes.example.com/"),
    "https://hermes.example.com",
  );
  assert.equal(normalizeHermesOrigin("http://localhost:8642"), "http://localhost:8642");
  assert.throws(() => normalizeHermesOrigin("http://hermes.example.com"));
  assert.throws(() => normalizeHermesOrigin("https://hermes.example.com/v1"));
  assert.throws(() => normalizeHermesOrigin("https://user:pass@hermes.example.com"));
});

test("run, session, approval, and terminal status validation is narrow", () => {
  assert.equal(validateRunId("run_abc-123"), true);
  assert.equal(validateRunId("../secret"), false);
  assert.equal(validateSessionId("voice:owner_123"), true);
  assert.equal(validateSessionId("voice owner"), false);
  assert.equal(validateApprovalChoice("once"), true);
  assert.equal(validateApprovalChoice("approve"), false);
  assert.equal(isTerminalRunStatus("completed"), true);
  assert.equal(isTerminalRunStatus("running"), false);
});

test("Realtime session pins 2.1 and exposes only the Hermes control tools", () => {
  const session = buildRealtimeSession({});
  assert.equal(session.model, "gpt-realtime-2.1");
  assert.deepEqual(session.output_modalities, ["audio"]);
  assert.equal(session.audio.input.transcription.model, "gpt-4o-mini-transcribe");
  assert.equal(session.audio.input.turn_detection.type, "semantic_vad");
  assert.deepEqual(
    session.tools.map((tool) => tool.name),
    ["delegate_to_hermes", "respond_to_hermes_approval", "stop_hermes_run"],
  );
});

test("sanitizeRunStatus drops unexpected upstream fields", () => {
  assert.deepEqual(
    sanitizeRunStatus({
      object: "hermes.run",
      run_id: "run_1",
      status: "completed",
      output: "done",
      private_agent: { secret: true },
    }),
    {
      object: "hermes.run",
      run_id: "run_1",
      status: "completed",
      output: "done",
    },
  );
});

test("Worker fails closed when the app access token is missing", async () => {
  const response = await worker.fetch(new Request("https://voice.example/api/health"), {});
  assert.equal(response.status, 503);
  assert.equal((await response.json()).code, "server_not_configured");
});

test("Worker rejects an incorrect bearer token", async () => {
  const response = await worker.fetch(new Request("https://voice.example/api/health"), {
    APP_ACCESS_TOKEN: "correct-token",
  });
  assert.equal(response.status, 401);
  assert.equal(response.headers.get("WWW-Authenticate"), 'Bearer realm="Hermes Voice Door"');
});

test("Worker returns a typed client error for an invalid JSON content type", async () => {
  const request = new Request("https://voice.example/api/hermes/runs", {
    method: "POST",
    headers: {
      Authorization: "Bearer correct-token",
      "Content-Type": "text/plain",
    },
    body: "not-json",
  });
  const response = await worker.fetch(request, {
    APP_ACCESS_TOKEN: "correct-token",
    HERMES_API_KEY: "hermes-key",
    HERMES_API_URL: "https://hermes.example",
  });
  const payload = await response.json();

  assert.equal(response.status, 415);
  assert.equal(payload.code, "invalid_content_type");
});

test("Worker validates an SDP offer before contacting OpenAI", async () => {
  const request = new Request("https://voice.example/api/realtime/session", {
    method: "POST",
    headers: {
      Authorization: "Bearer correct-token",
      "Content-Type": "application/sdp",
    },
    body: "not-an-sdp-offer",
  });
  const response = await worker.fetch(request, {
    APP_ACCESS_TOKEN: "correct-token",
    OPENAI_API_KEY: "unused-for-invalid-sdp",
  });
  const payload = await response.json();

  assert.equal(response.status, 400);
  assert.equal(payload.code, "invalid_sdp");
});
