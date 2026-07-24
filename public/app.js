const elements = {
  accessToken: document.querySelector("#accessToken"),
  clearButton: document.querySelector("#clearButton"),
  connectionPill: document.querySelector("#connectionPill"),
  connectionText: document.querySelector("#connectionText"),
  doorHint: document.querySelector("#doorHint"),
  emptyState: document.querySelector("#emptyState"),
  micButton: document.querySelector("#micButton"),
  micStage: document.querySelector(".mic-stage"),
  micState: document.querySelector("#micState"),
  remoteAudio: document.querySelector("#remoteAudio"),
  timeline: document.querySelector("#timeline"),
};

const state = {
  peer: null,
  dataChannel: null,
  mediaStream: null,
  sessionId: null,
  processedCalls: new Set(),
  activeRuns: new Map(),
  activeAssistantEntry: null,
  activeAssistantText: "",
  connecting: false,
};

elements.micButton.addEventListener("click", () => {
  if (state.peer) {
    closeSession();
  } else {
    startSession();
  }
});

elements.clearButton.addEventListener("click", () => {
  elements.timeline.replaceChildren(elements.emptyState);
  elements.emptyState.hidden = false;
});

elements.accessToken.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !state.peer) startSession();
});

async function startSession() {
  const token = getAccessToken();
  if (!token) {
    elements.accessToken.focus();
    setDoorHint("Enter the private access token first.", true);
    return;
  }

  state.connecting = true;
  elements.micButton.disabled = true;
  setConnection("Connecting", false);
  setMicState("OPENING SECURE CHANNEL");

  try {
    const mediaStream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });

    const peer = new RTCPeerConnection();
    const dataChannel = peer.createDataChannel("oai-events");

    state.peer = peer;
    state.dataChannel = dataChannel;
    state.mediaStream = mediaStream;
    state.sessionId = makeSessionId();

    peer.ontrack = (event) => {
      elements.remoteAudio.srcObject = event.streams[0];
    };
    peer.onconnectionstatechange = handlePeerStateChange;
    dataChannel.addEventListener("open", handleDataChannelOpen);
    dataChannel.addEventListener("message", handleRealtimeMessage);
    dataChannel.addEventListener("close", () => {
      if (state.peer) closeSession("Channel closed");
    });

    for (const track of mediaStream.getTracks()) {
      peer.addTrack(track, mediaStream);
    }

    const offer = await peer.createOffer();
    await peer.setLocalDescription(offer);

    const response = await apiFetch("/api/realtime/session", {
      method: "POST",
      headers: { "Content-Type": "application/sdp" },
      body: peer.localDescription.sdp,
    });

    if (!response.ok) throw await responseError(response);
    const answer = await response.text();
    await peer.setRemoteDescription({ type: "answer", sdp: answer });
  } catch (error) {
    const message = friendlyError(error);
    addTimelineEntry("Error", message, { error: true });
    closeSession("Connection failed");
    setDoorHint(message, true);
  } finally {
    state.connecting = false;
    elements.micButton.disabled = false;
  }
}

function handleDataChannelOpen() {
  elements.micButton.classList.add("active");
  elements.micStage.classList.add("active");
  elements.micButton.setAttribute("aria-label", "End voice session");
  elements.accessToken.disabled = true;
  setConnection("Live", true);
  setMicState("LISTENING");
  setDoorHint("The door is open. Speak naturally; press again to end.");
  addTimelineEntry(
    "System",
    "Voice channel open. Ask Hermes to inspect, build, change, or deploy something.",
  );
}

function handlePeerStateChange() {
  const connectionState = state.peer?.connectionState;
  if (connectionState === "failed" || connectionState === "disconnected") {
    closeSession("Connection lost");
  }
}

function handleRealtimeMessage(message) {
  let event;
  try {
    event = JSON.parse(message.data);
  } catch {
    return;
  }

  switch (event.type) {
    case "input_audio_buffer.speech_started":
      elements.micStage.classList.add("speaking");
      setMicState("HEARING YOU");
      break;
    case "input_audio_buffer.speech_stopped":
      elements.micStage.classList.remove("speaking");
      setMicState("THINKING");
      break;
    case "conversation.item.input_audio_transcription.completed":
      if (event.transcript) addTimelineEntry("You", event.transcript);
      break;
    case "response.output_audio_transcript.delta":
      updateAssistantTranscript(event.delta || "");
      break;
    case "response.output_audio_transcript.done":
      finalizeAssistantTranscript(event.transcript);
      break;
    case "response.function_call_arguments.done":
      dispatchFunctionCall({
        call_id: event.call_id,
        name: event.name,
        arguments: event.arguments,
      });
      break;
    case "response.output_item.done":
      if (event.item?.type === "function_call") dispatchFunctionCall(event.item);
      break;
    case "response.done":
      if (state.activeRuns.size === 0) setMicState("LISTENING");
      break;
    case "error":
      addTimelineEntry(
        "Realtime",
        event.error?.message || "The Realtime session reported an error.",
        { error: true },
      );
      setMicState("ERROR");
      break;
  }
}

async function dispatchFunctionCall(functionCall) {
  const callId = functionCall.call_id;
  if (!callId || state.processedCalls.has(callId)) return;
  state.processedCalls.add(callId);

  let args;
  try {
    args = JSON.parse(functionCall.arguments || "{}");
  } catch {
    returnFunctionOutput(callId, {
      status: "failed",
      error: "The tool arguments were not valid JSON.",
    });
    return;
  }

  try {
    if (functionCall.name === "delegate_to_hermes") {
      await delegateToHermes(callId, args);
      return;
    }
    if (functionCall.name === "respond_to_hermes_approval") {
      await respondToApproval(callId, args);
      return;
    }
    if (functionCall.name === "stop_hermes_run") {
      await stopHermesRun(callId, args);
      return;
    }
    throw new Error(`Unsupported tool: ${functionCall.name}`);
  } catch (error) {
    const output = {
      status: "failed",
      error: friendlyError(error),
    };
    addTimelineEntry("Hermes", output.error, { error: true });
    returnFunctionOutput(callId, output);
  }
}

async function delegateToHermes(callId, args) {
  const task = typeof args.task === "string" ? args.task.trim() : "";
  if (!task) throw new Error("Hermes received an empty task.");

  setMicState("HERMES IS WORKING");
  const entry = addTimelineEntry("Hermes", task, {
    meta: "Submitting task to VPS…",
    hermes: true,
  });

  const response = await apiFetch("/api/hermes/runs", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      task,
      session_id: state.sessionId,
    }),
  });

  if (!response.ok) throw await responseError(response);
  const run = await response.json();
  state.activeRuns.set(run.run_id, { entry, latestEvent: null });
  setEntryMeta(entry, `${run.run_id} · started`);
  watchRunEvents(run.run_id);

  const result = await pollRun(run.run_id);
  state.activeRuns.delete(run.run_id);

  if (result.status === "waiting_for_approval") {
    const approval = result.approval || {};
    const detail =
      approval.description || approval.command || approval.preview || "protected action";
    setEntryMeta(entry, `${run.run_id} · approval required`);
    returnFunctionOutput(callId, {
      status: "approval_required",
      run_id: run.run_id,
      action: detail,
      choices: ["once", "session", "always", "deny"],
    });
    setMicState("WAITING FOR APPROVAL");
    return;
  }

  applyRunResult(entry, result);
  returnFunctionOutput(callId, compactRunResult(result));
  setMicState("RESPONDING");
}

async function respondToApproval(callId, args) {
  if (!isValidRunId(args.run_id)) throw new Error("The approval run ID is invalid.");
  if (!["once", "session", "always", "deny"].includes(args.choice)) {
    throw new Error("The approval choice is invalid.");
  }

  const entry = addTimelineEntry(
    "Hermes",
    `${args.choice === "deny" ? "Denying" : "Approving"} protected action.`,
    { meta: args.run_id, hermes: true },
  );
  const response = await apiFetch(
    `/api/hermes/runs/${encodeURIComponent(args.run_id)}/approval`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ choice: args.choice }),
    },
  );
  if (!response.ok) throw await responseError(response);

  if (args.choice === "deny") {
    returnFunctionOutput(callId, {
      status: "approval_denied",
      run_id: args.run_id,
    });
    setEntryMeta(entry, `${args.run_id} · denied`);
    return;
  }

  state.activeRuns.set(args.run_id, { entry, latestEvent: null });
  watchRunEvents(args.run_id);
  const result = await pollRun(args.run_id);
  state.activeRuns.delete(args.run_id);
  applyRunResult(entry, result);
  returnFunctionOutput(callId, compactRunResult(result));
}

async function stopHermesRun(callId, args) {
  if (!isValidRunId(args.run_id)) throw new Error("The run ID is invalid.");
  const response = await apiFetch(`/api/hermes/runs/${encodeURIComponent(args.run_id)}/stop`, {
    method: "POST",
  });
  if (!response.ok) throw await responseError(response);
  const result = await response.json();
  addTimelineEntry("Hermes", `Stop requested for ${args.run_id}.`, {
    meta: result.status,
    hermes: true,
  });
  returnFunctionOutput(callId, result);
}

async function pollRun(runId) {
  const deadline = Date.now() + 10 * 60 * 1_000;

  while (Date.now() < deadline && state.peer) {
    const response = await apiFetch(`/api/hermes/runs/${encodeURIComponent(runId)}`);
    if (!response.ok) throw await responseError(response);
    const run = await response.json();
    const active = state.activeRuns.get(runId);

    if (active) {
      setEntryMeta(active.entry, `${runId} · ${humanizeStatus(run.status)}`);
    }

    if (["completed", "failed", "cancelled"].includes(run.status)) return run;
    if (run.status === "waiting_for_approval") {
      return {
        ...run,
        approval: active?.latestEvent?.event === "approval.request" ? active.latestEvent : null,
      };
    }

    await delay(1_500);
  }

  throw new Error(
    state.peer ? "Hermes did not finish within ten minutes." : "Voice session ended.",
  );
}

async function watchRunEvents(runId) {
  try {
    const response = await apiFetch(`/api/hermes/runs/${encodeURIComponent(runId)}/events`, {
      headers: { Accept: "text/event-stream" },
    });
    if (!response.ok || !response.body) return;

    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = "";

    while (state.activeRuns.has(runId)) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += value;
      const parts = buffer.split("\n\n");
      buffer = parts.pop() || "";

      for (const part of parts) {
        const data = part
          .split("\n")
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trim())
          .join("");
        if (!data) continue;

        try {
          applyRunEvent(runId, JSON.parse(data));
        } catch {
          // Ignore a malformed progress event; status polling remains authoritative.
        }
      }
    }
    reader.cancel();
  } catch {
    // Progress streaming is optional. Polling still completes the task.
  }
}

function applyRunEvent(runId, event) {
  const active = state.activeRuns.get(runId);
  if (!active) return;
  active.latestEvent = event;

  if (event.event === "tool.started") {
    const detail = event.tool ? `using ${event.tool}` : "using a tool";
    setEntryMeta(active.entry, `${runId} · ${detail}`);
  }
  if (event.event === "approval.request") {
    setEntryMeta(active.entry, `${runId} · approval required`);
  }
}

function applyRunResult(entry, result) {
  if (result.status === "completed") {
    setEntryBody(entry, result.output || "Hermes completed the task.");
    setEntryMeta(entry, `${result.run_id} · completed`);
    return;
  }

  entry.classList.add("error");
  setEntryBody(entry, result.error || `Hermes run ${result.status}.`);
  setEntryMeta(entry, `${result.run_id} · ${result.status}`);
}

function compactRunResult(result) {
  const output =
    typeof result.output === "string" ? result.output.slice(0, 12_000) : result.output;
  return {
    status: result.status,
    run_id: result.run_id,
    output,
    error: result.error,
  };
}

function returnFunctionOutput(callId, output) {
  if (!state.dataChannel || state.dataChannel.readyState !== "open") return;

  state.dataChannel.send(
    JSON.stringify({
      type: "conversation.item.create",
      item: {
        type: "function_call_output",
        call_id: callId,
        output: JSON.stringify(output),
      },
    }),
  );
  state.dataChannel.send(JSON.stringify({ type: "response.create" }));
}

function updateAssistantTranscript(delta) {
  if (!delta) return;

  if (!state.activeAssistantEntry) {
    state.activeAssistantEntry = addTimelineEntry("Voice", "", { hermes: true });
    state.activeAssistantText = "";
  }

  state.activeAssistantText += delta;
  setEntryBody(state.activeAssistantEntry, state.activeAssistantText);
}

function finalizeAssistantTranscript(transcript) {
  if (!state.activeAssistantEntry && transcript) {
    state.activeAssistantEntry = addTimelineEntry("Voice", transcript, { hermes: true });
  } else if (state.activeAssistantEntry && transcript) {
    setEntryBody(state.activeAssistantEntry, transcript);
  }

  state.activeAssistantEntry = null;
  state.activeAssistantText = "";
}

function addTimelineEntry(role, text, options = {}) {
  elements.emptyState.hidden = true;

  const entry = document.createElement("article");
  entry.className = `timeline-entry${options.error ? " error" : ""}`;

  const roleNode = document.createElement("div");
  roleNode.className = `entry-role${options.hermes ? " hermes" : ""}`;
  roleNode.textContent = role;

  const content = document.createElement("div");
  const body = document.createElement("div");
  body.className = "entry-body";
  body.textContent = text;
  content.append(body);

  if (options.meta) {
    const meta = document.createElement("span");
    meta.className = "entry-meta";
    meta.textContent = options.meta;
    content.append(meta);
  }

  entry.append(roleNode, content);
  elements.timeline.append(entry);
  entry.scrollIntoView({ behavior: "smooth", block: "nearest" });
  return entry;
}

function setEntryBody(entry, text) {
  const node = entry.querySelector(".entry-body");
  if (node) node.textContent = text;
}

function setEntryMeta(entry, text) {
  let node = entry.querySelector(".entry-meta");
  if (!node) {
    node = document.createElement("span");
    node.className = "entry-meta";
    entry.lastElementChild.append(node);
  }
  node.textContent = text;
}

function closeSession(reason = "Session ended") {
  const mediaStream = state.mediaStream;
  const dataChannel = state.dataChannel;
  const peer = state.peer;

  state.peer = null;
  state.dataChannel = null;
  state.mediaStream = null;

  for (const track of mediaStream?.getTracks() || []) track.stop();
  dataChannel?.close();
  peer?.close();
  elements.remoteAudio.srcObject = null;

  state.sessionId = null;
  state.processedCalls.clear();
  state.activeRuns.clear();
  state.activeAssistantEntry = null;
  state.activeAssistantText = "";

  elements.micButton.classList.remove("active");
  elements.micStage.classList.remove("active", "speaking");
  elements.micButton.setAttribute("aria-label", "Start voice session");
  elements.accessToken.disabled = false;
  setConnection("Locked", false);
  setMicState("PRESS TO SPEAK");
  setDoorHint("Enter your access token, then press the microphone.");

  if (reason !== "Session ended" && !state.connecting) {
    addTimelineEntry("System", reason);
  }
}

async function apiFetch(path, init = {}) {
  const headers = new Headers(init.headers || {});
  headers.set("Authorization", `Bearer ${getAccessToken()}`);
  return fetch(path, { ...init, headers });
}

async function responseError(response) {
  let payload = {};
  try {
    payload = await response.json();
  } catch {
    // Use the generic fallback below.
  }
  return new Error(payload.error || `Request failed with status ${response.status}.`);
}

function getAccessToken() {
  return elements.accessToken.value.trim();
}

function setConnection(text, connected) {
  elements.connectionText.textContent = text;
  elements.connectionPill.classList.toggle("connected", connected);
}

function setMicState(text) {
  elements.micState.textContent = text;
}

function setDoorHint(text, isError = false) {
  elements.doorHint.textContent = text;
  elements.doorHint.style.color = isError ? "var(--red)" : "";
}

function makeSessionId() {
  const suffix = crypto.randomUUID().replaceAll("-", "").slice(0, 20);
  return `voice_${suffix}`;
}

function isValidRunId(value) {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);
}

function humanizeStatus(value) {
  return String(value || "working").replaceAll("_", " ");
}

function friendlyError(error) {
  if (error?.name === "NotAllowedError") {
    return "Microphone permission was denied. Allow it in your browser and try again.";
  }
  return error instanceof Error ? error.message : "Something went wrong.";
}

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
