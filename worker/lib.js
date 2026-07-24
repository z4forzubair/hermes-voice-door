const RUN_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const SESSION_ID_PATTERN = /^[A-Za-z0-9:_-]{1,128}$/;
const TERMINAL_RUN_STATUSES = new Set(["completed", "failed", "cancelled"]);
const APPROVAL_CHOICES = new Set(["once", "session", "always", "deny"]);

export function extractBearer(value) {
  if (typeof value !== "string") return "";
  const match = /^Bearer[ \t]+(.+)$/i.exec(value.trim());
  return match?.[1]?.trim() ?? "";
}

export function timingSafeEqual(left, right) {
  const encoder = new TextEncoder();
  const a = encoder.encode(String(left ?? ""));
  const b = encoder.encode(String(right ?? ""));
  const length = Math.max(a.length, b.length);
  let difference = a.length ^ b.length;

  for (let index = 0; index < length; index += 1) {
    difference |= (a[index] ?? 0) ^ (b[index] ?? 0);
  }

  return difference === 0;
}

export function normalizeHermesOrigin(value) {
  if (!value) throw new Error("HERMES_API_URL is not configured");

  const url = new URL(value);
  const isLocalHttp =
    url.protocol === "http:" &&
    (url.hostname === "localhost" || url.hostname === "127.0.0.1");

  if (url.protocol !== "https:" && !isLocalHttp) {
    throw new Error("HERMES_API_URL must use HTTPS");
  }

  if (url.username || url.password || url.search || url.hash) {
    throw new Error("HERMES_API_URL must be an origin without credentials or query data");
  }

  if (url.pathname !== "/" && url.pathname !== "") {
    throw new Error("HERMES_API_URL must not include an API path");
  }

  return url.origin;
}

export function validateRunId(value) {
  return typeof value === "string" && RUN_ID_PATTERN.test(value);
}

export function validateSessionId(value) {
  return typeof value === "string" && SESSION_ID_PATTERN.test(value);
}

export function validateApprovalChoice(value) {
  return typeof value === "string" && APPROVAL_CHOICES.has(value);
}

export function isTerminalRunStatus(value) {
  return TERMINAL_RUN_STATUSES.has(value);
}

export function buildRealtimeSession(env) {
  return {
    type: "realtime",
    model: env.REALTIME_MODEL || "gpt-realtime-2.1",
    output_modalities: ["audio"],
    instructions: [
      "You are the voice door to the user's Hermes agent.",
      "Keep spoken replies concise and natural.",
      "Use delegate_to_hermes whenever the user asks you to inspect, create, modify, deploy, run, or otherwise act through Hermes.",
      "A direct user request to create, change, or publish something is authorization for that requested action. Clarify only when the target or intent is materially ambiguous.",
      "Before delegating, briefly tell the user what you are handing to Hermes.",
      "Make each delegated task self-contained and preserve all concrete details from the user's request.",
      "Never claim an action succeeded until the Hermes tool result says it completed.",
      "If Hermes requests approval, explain that and ask the user. Then use respond_to_hermes_approval with the run ID and their choice.",
      "After completion, summarize the outcome. Read important URLs clearly and include them in the visible transcript.",
    ].join(" "),
    audio: {
      input: {
        transcription: {
          model: "gpt-4o-mini-transcribe",
        },
        turn_detection: {
          type: "semantic_vad",
          create_response: true,
          interrupt_response: true,
        },
      },
      output: {
        voice: env.REALTIME_VOICE || "marin",
      },
    },
    tools: [
      {
        type: "function",
        name: "delegate_to_hermes",
        description:
          "Start a task on the user's full Hermes agent running on their VPS. Hermes has its normal tools, files, memory, and terminal access.",
        parameters: {
          type: "object",
          properties: {
            task: {
              type: "string",
              description:
                "A complete, self-contained description of what Hermes should do, including targets and requested deliverables.",
            },
          },
          required: ["task"],
          additionalProperties: false,
        },
      },
      {
        type: "function",
        name: "respond_to_hermes_approval",
        description:
          "Respond to a protected-action approval requested by an existing Hermes run.",
        parameters: {
          type: "object",
          properties: {
            run_id: {
              type: "string",
              description: "The Hermes run ID that is waiting for approval.",
            },
            choice: {
              type: "string",
              enum: ["once", "session", "always", "deny"],
              description:
                "Approve once, approve for this session, always approve this action class, or deny.",
            },
          },
          required: ["run_id", "choice"],
          additionalProperties: false,
        },
      },
      {
        type: "function",
        name: "stop_hermes_run",
        description: "Stop an in-progress Hermes run when the user explicitly asks to cancel it.",
        parameters: {
          type: "object",
          properties: {
            run_id: {
              type: "string",
              description: "The Hermes run ID to stop.",
            },
          },
          required: ["run_id"],
          additionalProperties: false,
        },
      },
    ],
    tool_choice: "auto",
  };
}

export function sanitizeRunStatus(value) {
  if (!value || typeof value !== "object") {
    return { status: "unknown" };
  }

  const allowed = [
    "object",
    "run_id",
    "status",
    "session_id",
    "model",
    "output",
    "error",
    "usage",
    "last_event",
    "created_at",
    "updated_at",
  ];

  return Object.fromEntries(
    allowed
      .filter((key) => value[key] !== undefined)
      .map((key) => [key, value[key]]),
  );
}
