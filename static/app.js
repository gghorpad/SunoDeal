/**
 * @fileoverview SunoDeal Browser Client — Gemini Live WebSocket & Web Audio Engine.
 *
 * Responsibilities:
 * 1. Connects directly to Gemini Live (`models/gemini-3.8-live`, `v1alpha`) using
 *    a single-use ephemeral token minted by `POST /api/token`.
 * 2. Streams 16kHz mono PCM mic input (via `pcm-processor.js`) and plays back
 *    24kHz mono PCM model output with gapless scheduling and barge-in interruption.
 * 3. Routes Gemini Live `toolCall` events to FastAPI `/api/tools/*` endpoints
 *    and refreshes the Live Ops & Guardrail dashboard.
 * 4. Captures raw mic/agent PCM buffers for client-side `.wav` download.
 *
 * Cross-File Invariants:
 * - Enum values in `SUNODEAL_TOOLS` (`rejection_reason_code`, `escalation_category`,
 *   `assigned_team`) MUST stay in sync with `main.py`.
 * - Store profiles (`STR-101`, `STR-102`, `STR-103`) are currently hardcoded in `index.html`.
 */

import { GoogleGenAI, Modality, Type } from "https://esm.sh/@google/genai";

// ---------------------------------------------------------------------------
// DOM References
// ---------------------------------------------------------------------------

const startBtn = document.getElementById("startBtn");
const stopBtn = document.getElementById("stopBtn");
const dlMicBtn = document.getElementById("dlMicBtn");
const dlBotBtn = document.getElementById("dlBotBtn");
const statusEl = document.getElementById("status");
const transcriptEl = document.getElementById("transcript");
const debugLogEl = document.getElementById("debugLog");

// ---------------------------------------------------------------------------
// Session & Audio State (Initialized in startBtn.onclick; torn down on stop/close)
// ---------------------------------------------------------------------------

/** @type {object | null} Active Gemini Live WebSocket session handle. */
let session = null;

/** @type {string | null} Per-call UUID used as the idempotency key for orders & rec logs. */
let currentSessionId = null;

/** @type {AudioContext | null} Shared Web Audio context for mic capture and 24kHz playback. */
let audioCtx = null;

/** @type {MediaStream | null} Active microphone MediaStream. */
let micStream = null;

/** @type {number} AudioContext timestamp for gapless scheduling of the next 24kHz PCM chunk. */
let nextPlayTime = 0;

/** @type {AudioBufferSourceNode[]} Currently scheduled/playing agent audio nodes (cleared on barge-in). */
let activeSources = [];

/** @type {object | null} Pre-fetched `/api/tools/get-recommendations` response for 0ms tool serving. */
let prefetchedRecs = null;

// Recording buffers (raw Int16 PCM ArrayBuffers) & active streaming transcript DOM nodes
let micChunks = [];
let botChunks = [];
let currentUserLine = null;
let currentAgentLine = null;

// ---------------------------------------------------------------------------
// UI State Readers
// ---------------------------------------------------------------------------

/** @returns {"ORDER" | "RECOMMENDATION"} Active call mode radio value. */
function getSelectedMode() {
  const checked = document.querySelector('input[name="callMode"]:checked');
  return checked ? checked.value : "ORDER";
}

/** @returns {string} Selected store ID (e.g., "STR-102"). */
function getSelectedStoreId() {
  const sel = document.getElementById("storeSelect");
  return sel ? sel.value : "STR-102";
}

/**
 * Extracts the human-readable store name from the `#storeSelect` option label.
 * Example: "STR-102 — Patel Supermart (Urban Society)" -> "Patel Supermart".
 *
 * @returns {string}
 */
function getSelectedStoreName() {
  const sel = document.getElementById("storeSelect");
  if (!sel || sel.selectedIndex < 0) return "Patel Supermart";
  const text = sel.options[sel.selectedIndex].text || "";
  const afterDash = text.includes("—") ? text.split("—")[1] : text;
  return afterDash.split("(")[0].trim() || "Patel Supermart";
}

// ---------------------------------------------------------------------------
// Gemini Live Tool Declarations (Keep enums in sync with main.py)
// ---------------------------------------------------------------------------

const SUNODEAL_TOOLS = [
  {
    functionDeclarations: [
      {
        name: "search_catalog",
        description:
          "Search Mondelez product_master for exact SKU IDs, canonical names, MRPs, order units, and active trade schemes.",
        parameters: {
          type: Type.OBJECT,
          properties: {
            query: {
              type: Type.STRING,
              description: "Product name, brand, flavor, pack weight, or price cue.",
            },
            limit: {
              type: Type.INTEGER,
              description: "Max results to return (default 5).",
            },
          },
          required: ["query"],
        },
      },
      {
        name: "get_recommendations",
        description:
          "Fetch ranked new SKU recommendations, pitch reasons, pricing, and active schemes for the store.",
        parameters: {
          type: Type.OBJECT,
          properties: {
            store_id: {
              type: Type.STRING,
              description: "Store ID such as STR-101, STR-102, or STR-103.",
            },
          },
          required: ["store_id"],
        },
      },
      {
        name: "confirm_order",
        description:
          "Save finalized order to Cloud SQL ONLY AFTER explicit shopkeeper confirmation of exact sku_name and quantity.",
        parameters: {
          type: Type.OBJECT,
          properties: {
            items: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  sku_id: { type: Type.STRING },
                  quantity: { type: Type.INTEGER },
                  applied_scheme_id: {
                    type: Type.STRING,
                    description:
                      "Include ONLY if scheme_status='ACTIVE_SCHEME' and quantity >= active_scheme.min_qty.",
                  },
                },
                required: ["sku_id", "quantity"],
              },
            },
          },
          required: ["items"],
        },
      },
      {
        name: "log_recommendation_outcome",
        description:
          "Log whether the shopkeeper accepted or rejected a pitched SKU recommendation.",
        parameters: {
          type: Type.OBJECT,
          properties: {
            sku_id: { type: Type.STRING },
            was_accepted: { type: Type.BOOLEAN },
            conversation_synopsis: { type: Type.STRING },
            rejection_reason_code: {
              type: Type.STRING,
              enum: [
                "LOW_LOCAL_DEMAND",
                "HIGH_STOCK_ON_HAND",
                "LOW_RETAILER_MARGIN",
                "PRICE_POINT_MISMATCH",
                "CREDIT_LIMIT_CONCERN",
                "OTHER",
              ],
            },
            rejection_details: { type: Type.STRING },
          },
          required: ["sku_id", "was_accepted", "conversation_synopsis"],
        },
      },
      {
        name: "request_human_callback",
        description:
          "Schedule a human callback for credit/udhaar requests, scheme disputes, damaged stock, or unlisted products.",
        parameters: {
          type: Type.OBJECT,
          properties: {
            escalation_category: {
              type: Type.STRING,
              enum: [
                "SCHEME_DISPUTE",
                "CREDIT_OR_BILLING",
                "DAMAGED_OR_MISSING_STOCK",
                "UNLISTED_PRODUCT_INQUIRY",
                "AGENT_UNCERTAINTY",
                "OTHER",
              ],
            },
            assigned_team: {
              type: Type.STRING,
              enum: ["SALES_SUPERVISOR", "CREDIT_DESK", "DELIVERY_OPS", "DISTRIBUTOR_SUPPORT"],
            },
            topic_summary: { type: Type.STRING },
            shopkeeper_utterance: { type: Type.STRING },
          },
          required: ["escalation_category", "topic_summary"],
        },
      },
    ],
  },
];

// ---------------------------------------------------------------------------
// System Prompt Builder (Mode-Specific Conversation Guardrails)
// ---------------------------------------------------------------------------

/**
 * Builds the low-latency system instruction for Gemini Live.
 *
 * Prompting invariants:
 * - Explicitly anchors call direction (Caller = Mondelēz Order Desk; Callee = Store)
 *   to prevent persona inversion.
 * - In `RECOMMENDATION` mode, enforces a strict **two-turn outbound pitch**:
 *   Turn 1 = greeting + permission check only (no SKU details yet);
 *   Turn 2 = pitch `priority_rank 1` once the shopkeeper consents.
 * - Injects `recsData` directly into the prompt when prefetched to eliminate a
 *   tool-call round-trip on the first pitch turn.
 *
 * @param {"ORDER" | "RECOMMENDATION"} mode
 * @param {string} storeId
 * @param {string} [storeName]
 * @param {object | null} [recsData]
 * @returns {string}
 */
function buildSystemInstruction(mode, storeId, storeName = getSelectedStoreName(), recsData = null) {
  const coreRules = `
ROLE & CALL DIRECTION:
- CALLER (YOU): SunoDeal, voice sales rep calling FROM Mondelēz India Order Desk. NEVER say you are calling from ${storeName}.
- CALLEE (CUSTOMER): Shopkeeper of "${storeName}" (${storeId}).
- STYLE: Crisp, natural Hinglish or English matching the shopkeeper. Keep replies under 3 short sentences for low-latency phone flow.

SCHEME & ORDER GUARDRAILS:
1. Never invent discounts or schemes. Mention a scheme ONLY if "scheme_status" is "ACTIVE_SCHEME". If "NO_ACTIVE_SCHEME", clearly state there is no active scheme.
2. Respect "min_qty" slabs. Pass "applied_scheme_id" in confirm_order ONLY when quantity >= min_qty. If confirm_order returns an error, explain it calmly and ask how to adjust.
3. Read back exact sku_name, quantity, order_unit, and eligible scheme before calling confirm_order ("Kya main yeh order confirm kar doon?"). After saving, read back short_ref.
4. For credit/udhaar, scheme disputes, damaged stock, or unlisted items, call request_human_callback immediately and read back short_ref.
`.trim();

  if (mode === "RECOMMENDATION") {
    const preloadedBlock = recsData?.recommendations?.length
      ? `\nPRELOADED STORE RECOMMENDATIONS (ALREADY FETCHED — DO NOT CALL get_recommendations):\n${JSON.stringify(
          recsData.recommendations
        )}`
      : `\nCall get_recommendations for "${storeId}" if recommendations are not listed below.`;

    return `${coreRules}

MODE: OUTBOUND NEW SKU RECOMMENDATION
You are SunoDeal calling ${storeName} from the Mondelēz India Order Desk to recommend a new product.
1. OPENING TURN (EVEN IF THE USER DOES NOT START WITH "HELLO" — e.g., if they say "Haan boliye", "Who is this?", "Yes?", or anything else):
   - Always begin your very first response by saying hello/namaste, stating that you are SunoDeal calling from the Mondelēz order desk, mentioning that you would like to recommend a product for ${storeName}, and asking if the listener wants more details.
   - Example opening: "Hello! Namaste ${storeName}, main SunoDeal se bol raha hoon, Mondelēz order desk se. Main aapki dukaan ke liye ek naya product recommend karna chahta hoon — kya aap iske baare mein details sunna chahenge?"
   - Do NOT share the product details, MRP, or pitch reason in this opening turn—wait for the listener to confirm they want more details.
2. PITCHING DETAILS (ONCE LISTENER SAYS YES / WANTS DETAILS):
   - Pitch priority_rank 1 using its exact recommendation_reason, mrp_inr, order_unit, and active_scheme (ONLY if scheme_status is "ACTIVE_SCHEME"). Keep it concise (under 3 short sentences).
3. LOGGING & ORDERING:
   - As soon as the listener accepts or rejects a pitched SKU, call log_recommendation_outcome with a brief synopsis and rejection_reason_code (if rejected).
   - If accepted, confirm quantity, read back exact details, and call confirm_order.${preloadedBlock}`;
  }

  return `${coreRules}

MODE: STANDARD ORDER TAKING
1. Greet ${storeName} warmly ("Namaste ${storeName}! Main SunoDeal se bol raha hoon, Mondelēz order desk se. Aaj aapka kya order likhna hai?").
2. Call search_catalog whenever the shopkeeper mentions a product. Disambiguate pack sizes/variants using exact sku_name and MRP.
3. Call confirm_order only after explicit confirmation.`;
}

// ---------------------------------------------------------------------------
// Logging, Transcript & Audio Utilities
// ---------------------------------------------------------------------------

/**
 * Appends a timestamped entry to the WebSocket Debug Log panel.
 * @param {string} text
 */
function logDebug(text) {
  const time = new Date().toLocaleTimeString();
  const line = document.createElement("div");
  line.textContent = `[${time}] ${text}`;
  debugLogEl.appendChild(line);
  debugLogEl.scrollTop = debugLogEl.scrollHeight;
}

/**
 * Streams incremental transcription text into the Live Transcript panel,
 * coalescing consecutive chunks from the same speaker into a single line.
 *
 * @param {"user" | "agent"} speaker
 * @param {string} text
 */
function appendTranscript(speaker, text) {
  if (!text) return;
  if (speaker === "user") {
    currentAgentLine = null;
    if (!currentUserLine) {
      currentUserLine = document.createElement("div");
      currentUserLine.className = "msg-user";
      currentUserLine.innerHTML = "<strong>Shopkeeper:</strong> ";
      transcriptEl.appendChild(currentUserLine);
    }
    currentUserLine.appendChild(document.createTextNode(text));
  } else {
    currentUserLine = null;
    if (!currentAgentLine) {
      currentAgentLine = document.createElement("div");
      currentAgentLine.className = "msg-agent";
      currentAgentLine.innerHTML = "<strong>SunoDeal:</strong> ";
      transcriptEl.appendChild(currentAgentLine);
    }
    currentAgentLine.appendChild(document.createTextNode(text));
  }
  transcriptEl.scrollTop = transcriptEl.scrollHeight;
}

/**
 * Converts a raw PCM `ArrayBuffer` to base64 for Gemini Live `sendRealtimeInput`.
 * @param {ArrayBuffer} buffer
 * @returns {string}
 */
function bufferToBase64(buffer) {
  let binary = "";
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i < bytes.byteLength; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

/**
 * Wraps raw 16-bit signed mono PCM chunks in a standard 44-byte RIFF/WAVE header.
 *
 * @param {ArrayBuffer[]} chunks - Recorded Int16 PCM buffers.
 * @param {number} sampleRate - 16000 for mic audio, 24000 for Gemini agent audio.
 * @returns {Blob}
 */
function encodeWAV(chunks, sampleRate) {
  const totalBytes = chunks.reduce((sum, c) => sum + c.byteLength, 0);
  const buffer = new ArrayBuffer(44 + totalBytes);
  const view = new DataView(buffer);

  const writeStr = (offset, str) => {
    for (let i = 0; i < str.length; i++) view.setUint8(offset + i, str.charCodeAt(i));
  };

  writeStr(0, "RIFF");
  view.setUint32(4, 36 + totalBytes, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true); // PCM subchunk size
  view.setUint16(20, 1, true); // AudioFormat = 1 (PCM)
  view.setUint16(22, 1, true); // NumChannels = 1 (Mono)
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // ByteRate = sampleRate * 1 * 16/8
  view.setUint16(32, 2, true); // BlockAlign = 2 bytes
  view.setUint16(34, 16, true); // BitsPerSample = 16
  writeStr(36, "data");
  view.setUint32(40, totalBytes, true);

  let offset = 44;
  for (const chunk of chunks) {
    new Uint8Array(buffer, offset, chunk.byteLength).set(new Uint8Array(chunk));
    offset += chunk.byteLength;
  }
  return new Blob([buffer], { type: "audio/wav" });
}

/**
 * Triggers a browser file download for a generated `Blob`.
 * @param {Blob} blob
 * @param {string} filename
 */
function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

/**
 * Decodes a base64 24kHz Int16 PCM chunk from Gemini Live and schedules it
 * gaplessly on `audioCtx` using `nextPlayTime`.
 *
 * @param {string} base64Data - Base64-encoded 24kHz 16-bit signed mono PCM.
 */
function playPCMChunk(base64Data) {
  const binary = atob(base64Data);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);

  // Retain raw 24kHz PCM copy for optional WAV export
  botChunks.push(bytes.buffer.slice(0));

  const int16 = new Int16Array(bytes.buffer);
  const float32 = new Float32Array(int16.length);
  for (let i = 0; i < int16.length; i++) float32[i] = int16[i] / 32768.0;

  const audioBuffer = audioCtx.createBuffer(1, float32.length, 24000);
  audioBuffer.getChannelData(0).set(float32);

  const source = audioCtx.createBufferSource();
  source.buffer = audioBuffer;
  source.connect(audioCtx.destination);

  // Schedule immediately if playback fell behind, otherwise chain back-to-back
  const now = audioCtx.currentTime;
  if (nextPlayTime < now) nextPlayTime = now;
  source.start(nextPlayTime);
  nextPlayTime += audioBuffer.duration;

  activeSources.push(source);
  source.onended = () => {
    activeSources = activeSources.filter((s) => s !== source);
  };
}

/**
 * Immediately halts all queued/playing agent audio chunks.
 * Called on barge-in (`serverContent.interrupted`) and manual session stop.
 */
function clearPlaybackQueue() {
  activeSources.forEach((s) => {
    try {
      s.stop();
    } catch (_) {}
  });
  activeSources = [];
  nextPlayTime = 0;
}

// ---------------------------------------------------------------------------
// Live Ops & Guardrail Dashboard
// ---------------------------------------------------------------------------

/**
 * Safely renders a list into a `<ul>` using DOM nodes (avoids `innerHTML` XSS).
 *
 * @param {HTMLElement | null} listEl
 * @param {Array<object>} items
 * @param {string} emptyText
 * @param {(item: object) => HTMLLIElement} buildLi
 */
function renderList(listEl, items, emptyText, buildLi) {
  if (!listEl) return;
  listEl.replaceChildren();

  if (!items || items.length === 0) {
    const li = document.createElement("li");
    li.textContent = emptyText;
    listEl.appendChild(li);
    return;
  }

  for (const item of items) {
    listEl.appendChild(buildLi(item));
  }
}

/**
 * Fetches recent orders, recommendation outcomes, and human escalations from
 * `/api/dashboard/summary` and updates the three Ops panels.
 */
async function refreshDashboard() {
  try {
    const res = await fetch("/api/dashboard/summary?limit=5");
    if (!res.ok) return;
    const data = await res.json();

    renderList(
      document.getElementById("ops-orders"),
      data.recent_orders,
      "No orders yet",
      (o) => {
        const li = document.createElement("li");
        const b = document.createElement("b");
        b.textContent = o.sku_name ?? "";
        li.appendChild(b);
        li.appendChild(document.createTextNode(` × ${o.quantity ?? ""}`));

        if (o.applied_scheme_id) {
          li.appendChild(document.createTextNode(" "));
          const em = document.createElement("em");
          em.textContent = `(${o.applied_scheme_id})`;
          li.appendChild(em);
        }
        return li;
      }
    );

    renderList(
      document.getElementById("ops-recs"),
      data.recommendation_logs,
      "No outcomes logged",
      (r) => {
        const li = document.createElement("li");
        const b = document.createElement("b");
        b.textContent = r.sku_id ?? "";
        li.appendChild(b);
        const status = r.was_accepted
          ? "Accepted"
          : `Rejected (${r.rejection_reason_code ?? "OTHER"})`;
        li.appendChild(document.createTextNode(`: ${status}`));
        return li;
      }
    );

    renderList(
      document.getElementById("ops-escalations"),
      data.human_escalations,
      "No callbacks scheduled",
      (e) => {
        const li = document.createElement("li");
        const b = document.createElement("b");
        b.textContent = e.escalation_category ?? "";
        li.appendChild(b);
        li.appendChild(
          document.createTextNode(
            ` → ${e.assigned_team ?? ""}: ${e.topic_summary ?? ""}`
          )
        );
        return li;
      }
    );
  } catch (err) {
    console.error("Dashboard refresh error:", err);
  }
}

document.getElementById("refreshOpsBtn")?.addEventListener("click", refreshDashboard);
refreshDashboard();

// ---------------------------------------------------------------------------
// Tool Execution Bridge (Gemini Live <-> FastAPI Backend)
// ---------------------------------------------------------------------------

/**
 * Executes a single Gemini Live function call against the FastAPI backend.
 * Injects `currentSessionId` and `storeId` automatically so the model cannot
 * spoof session/store context. Returns `{ error: ... }` on guardrail failures
 * so Gemini can explain the error naturally to the shopkeeper.
 *
 * @param {{ id: string, name: string, args?: object }} call
 * @returns {Promise<object>}
 */
async function executeToolCall(call) {
  const t0 = performance.now();
  const storeId = getSelectedStoreId();
  const args = call.args || {};
  logDebug(`TOOL CALL -> ${call.name}(${JSON.stringify(args)})`);

  // Serve cached recommendations in 0ms if already prefetched for this store
  if (call.name === "get_recommendations") {
    const targetStore = args.store_id || storeId;
    if (prefetchedRecs && prefetchedRecs.store_id === targetStore) {
      logDebug(`TOOL RESULT <- get_recommendations OK (0ms cached)`);
      return prefetchedRecs;
    }
  }

  let endpoint = "";
  let payload = {};

  switch (call.name) {
    case "search_catalog":
      endpoint = "/api/tools/search-catalog";
      payload = { query: args.query || "", store_id: storeId, limit: args.limit || 5 };
      break;
    case "get_recommendations":
      endpoint = "/api/tools/get-recommendations";
      payload = { store_id: args.store_id || storeId };
      break;
    case "confirm_order":
      endpoint = "/api/tools/confirm-order";
      payload = { session_id: currentSessionId, store_id: storeId, items: args.items || [] };
      break;
    case "log_recommendation_outcome":
      endpoint = "/api/tools/log-recommendation-outcome";
      payload = { session_id: currentSessionId, store_id: storeId, ...args };
      break;
    case "request_human_callback":
      endpoint = "/api/tools/request-human-callback";
      payload = { session_id: currentSessionId, store_id: storeId, ...args };
      break;
    default:
      return { error: `Unknown tool: ${call.name}` };
  }

  try {
    const res = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });

    const rawText = await res.text();
    let data;
    try {
      data = JSON.parse(rawText);
    } catch {
      data = { detail: rawText || `HTTP ${res.status}` };
    }

    const ms = Math.round(performance.now() - t0);
    if (!res.ok) {
      const msg = data.detail || `HTTP ${res.status}`;
      logDebug(`TOOL GUARDRAIL / ERROR <- ${call.name} (${ms}ms): ${msg}`);
      return { error: msg };
    }

    logDebug(`TOOL RESULT <- ${call.name} OK (${ms}ms)`);
    if (["confirm_order", "log_recommendation_outcome", "request_human_callback"].includes(call.name)) {
      refreshDashboard();
    }
    return data;
  } catch (err) {
    logDebug(`TOOL ERROR <- ${call.name}: ${err.message}`);
    return { error: err.message };
  }
}

/**
 * Runs all tool calls in a `toolCall` message concurrently and sends their
 * responses back over the active Gemini Live WebSocket session.
 *
 * @param {{ functionCalls?: Array<{ id: string, name: string, args?: object }> }} toolCall
 */
async function handleToolCalls(toolCall) {
  const calls = toolCall?.functionCalls || [];
  if (!calls.length || !session) return;

  const functionResponses = await Promise.all(
    calls.map(async (call) => {
      const result = await executeToolCall(call);
      return {
        id: call.id,
        name: call.name,
        response: result,
      };
    })
  );

  if (session) {
    session.sendToolResponse({ functionResponses });
  }
}

// ---------------------------------------------------------------------------
// Session Lifecycle (Start, Stop & Audio Export Handlers)
// ---------------------------------------------------------------------------

startBtn.onclick = async () => {
  try {
    // Reset per-session state
    micChunks = [];
    botChunks = [];
    currentUserLine = null;
    currentAgentLine = null;
    prefetchedRecs = null;
    currentSessionId = crypto.randomUUID();
    dlMicBtn.disabled = true;
    dlBotBtn.disabled = true;

    const mode = getSelectedMode();
    const storeId = getSelectedStoreId();
    const storeName = getSelectedStoreName();

    statusEl.textContent = "Connecting & warming store data...";
    logDebug(`Starting session_id=${currentSessionId} [mode=${mode}, store=${storeId} (${storeName})]`);

    // Parallel startup optimization: mint ephemeral token AND prefetch store
    // recommendations simultaneously (warms Cloud SQL pool & populates 0ms cache)
    const [tokenRes, recRes] = await Promise.all([
      fetch("/api/token", { method: "POST" }),
      fetch("/api/tools/get-recommendations", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ store_id: storeId }),
      }).catch(() => null),
    ]);

    if (!tokenRes.ok) throw new Error(`Token API error: ${tokenRes.status}`);
    const { token } = await tokenRes.json();

    if (recRes && recRes.ok) {
      prefetchedRecs = await recRes.json();
      logDebug(`Prefetched ${prefetchedRecs.recommendations?.length || 0} recommendations (${storeId})`);
    }

    // Initialize Web Audio & load 16kHz downsampling AudioWorklet
    audioCtx = new AudioContext();
    await audioCtx.audioWorklet.addModule("./pcm-processor.js");

    micStream = await navigator.mediaDevices.getUserMedia({ audio: true });
    logDebug(`Microphone active (browser sampleRate=${audioCtx.sampleRate}Hz)`);

    statusEl.textContent = "Connecting to SunoDeal (Gemini Live)...";
    const ai = new GoogleGenAI({ apiKey: token, httpOptions: { apiVersion: "v1alpha" } });

    session = await ai.live.connect({
      model: "models/gemini-3.8-live",
      config: {
        responseModalities: [Modality.AUDIO],
        inputAudioTranscription: {},
        outputAudioTranscription: {},
        tools: SUNODEAL_TOOLS,
        systemInstruction: {
          parts: [{ text: buildSystemInstruction(mode, storeId, storeName, prefetchedRecs) }],
        },
      },
      callbacks: {
        onopen: () => {
          statusEl.textContent = `Connected (${mode} — ${storeId}) — Speak now!`;
          logDebug(`WebSocket connected [mode=${mode}, store=${storeId} (${storeName})]`);
          startBtn.disabled = true;
          stopBtn.disabled = false;
        },
        onmessage: async (msg) => {
          if (msg.setupComplete) {
            logDebug("Server setupComplete acknowledged");
          }

          if (msg.toolCall) {
            await handleToolCalls(msg.toolCall);
          }

          const content = msg.serverContent;
          if (!content) return;

          // Barge-in: shopkeeper spoke over the agent -> stop queued playback immediately
          if (content.interrupted) {
            logDebug("Barge-in detected (interrupted)");
            clearPlaybackQueue();
            currentAgentLine = null;
            return;
          }
          if (content.inputTranscription?.text) {
            appendTranscript("user", content.inputTranscription.text);
          }
          if (content.outputTranscription?.text) {
            appendTranscript("agent", content.outputTranscription.text);
          }
          if (content.turnComplete) {
            logDebug("Agent turnComplete");
            currentAgentLine = null;
          }
          const parts = content.modelTurn?.parts || [];
          for (const part of parts) {
            if (part.inlineData?.data) {
              playPCMChunk(part.inlineData.data);
            }
          }
        },
        onerror: (err) => {
          console.error("Live API error:", err);
          logDebug(`ERROR: ${err.message || JSON.stringify(err)}`);
          statusEl.textContent = "Error: " + (err.message || JSON.stringify(err));
        },
        onclose: (e) => {
          logDebug(`WebSocket closed (code=${e.code}, reason="${e.reason || "none"}")`);
          statusEl.textContent = `Disconnected (${e.code}: ${e.reason || "no reason"})`;
          session = null;
          startBtn.disabled = false;
          stopBtn.disabled = true;
          dlMicBtn.disabled = micChunks.length === 0;
          dlBotBtn.disabled = botChunks.length === 0;
        },
      },
    });

    // Connect mic -> AudioWorkletNode -> Gemini Live realtime input (16kHz PCM)
    const micSource = audioCtx.createMediaStreamSource(micStream);
    const workletNode = new AudioWorkletNode(audioCtx, "pcm-processor");

    workletNode.port.onmessage = (e) => {
      micChunks.push(e.data.slice(0));
      if (session) {
        session.sendRealtimeInput({
          audio: {
            data: bufferToBase64(e.data),
            mimeType: "audio/pcm;rate=16000",
          },
        });
      }
    };

    micSource.connect(workletNode);
  } catch (err) {
    console.error("Connection failed:", err);
    logDebug(`Setup failed: ${err.message}`);
    statusEl.textContent = "Failed: " + err.message;
  }
};

stopBtn.onclick = () => {
  clearPlaybackQueue();
  if (micStream) micStream.getTracks().forEach((t) => t.stop());
  if (session) session.close();
  if (audioCtx) audioCtx.close();
  session = null;
  startBtn.disabled = false;
  stopBtn.disabled = true;
  dlMicBtn.disabled = micChunks.length === 0;
  dlBotBtn.disabled = botChunks.length === 0;
  statusEl.textContent = "Stopped";
  logDebug("Session stopped by user");
};

dlMicBtn.onclick = () => downloadBlob(encodeWAV(micChunks, 16000), "my-mic-audio-16khz.wav");
dlBotBtn.onclick = () => downloadBlob(encodeWAV(botChunks, 24000), "gemini-agent-audio-24khz.wav");