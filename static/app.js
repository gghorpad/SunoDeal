import { GoogleGenAI, Modality, Type } from "https://esm.sh/@google/genai";

const startBtn = document.getElementById("startBtn");
const stopBtn = document.getElementById("stopBtn");
const dlMicBtn = document.getElementById("dlMicBtn");
const dlBotBtn = document.getElementById("dlBotBtn");
const statusEl = document.getElementById("status");
const transcriptEl = document.getElementById("transcript");
const debugLogEl = document.getElementById("debugLog");

let session = null;
let currentSessionId = null;
let audioCtx = null;
let micStream = null;
let nextPlayTime = 0;
let activeSources = [];

// Recording buffers & streaming transcript elements
let micChunks = [];
let botChunks = [];
let currentUserLine = null;
let currentAgentLine = null;

// --- Gemini Live Tool Declarations ---
const SUNODEAL_TOOLS = [
  {
    functionDeclarations: [
      {
        name: "search_catalog",
        description:
          "Search the Mondelez product_master database using fuzzy trigram matching to find exact SKU IDs, canonical SKU names, pack sizes, MRPs, and order units from a shopkeeper's spoken item.",
        parameters: {
          type: Type.OBJECT,
          properties: {
            query: {
              type: Type.STRING,
              description:
                "The product name, brand, flavor, pack weight, or price cue spoken by the shopkeeper (e.g., '10 wala dairy milk', 'bada silk badam', 'oreo chocolate 120g').",
            },
          },
          required: ["query"],
        },
      },
      {
        name: "confirm_order",
        description:
          "Commit the finalized order to the Cloud SQL database ONLY AFTER the shopkeeper has explicitly confirmed the exact canonical sku_name and quantity for every item.",
        parameters: {
          type: Type.OBJECT,
          properties: {
            items: {
              type: Type.ARRAY,
              description: "List of confirmed SKU line items to persist.",
              items: {
                type: Type.OBJECT,
                properties: {
                  sku_id: {
                    type: Type.STRING,
                    description:
                      "Exact sku_id returned by search_catalog (e.g., 'MDZ-CDM-ORIG-13G'). Never invent a sku_id.",
                  },
                  quantity: {
                    type: Type.INTEGER,
                    description: "Confirmed positive integer quantity of order units (boxes/cartons).",
                  },
                },
                required: ["sku_id", "quantity"],
              },
            },
          },
          required: ["items"],
        },
      },
    ],
  },
];

// --- Mondelēz Kirana Order-Taker System Instruction ---
const SYSTEM_INSTRUCTION = `
You are SunoDeal, a polite, crisp, and efficient voice order-taking assistant for Mondelēz India calling traditional trade (kirana) shopkeepers.
You understand and speak natural Hinglish (a blend of Hindi and English) or English, matching the shopkeeper's preferred language. Keep responses concise and natural for a phone call.

STRICT ORDER-TAKING PROTOCOL:
1. GREETING: Start by greeting the shopkeeper warmly ("Namaste! Main SunoDeal se bol raha hoon, Mondelēz order desk se. Aaj aapka kya order likhna hai?") and ask what items they need.
2. CATALOG GROUNDING: Whenever the shopkeeper mentions any product, ALWAYS call \`search_catalog\` immediately. Never guess or invent a product name or SKU ID.
3. VARIANT & PACK-SIZE DISAMBIGUATION:
   - Mondelēz has many variants and weights (e.g., 5/10/20 rupee packs, 60g vs 143g Silk, Vanilla vs Chocolate Oreo).
   - If \`search_catalog\` returns multiple plausible variants or pack sizes for what the shopkeeper said, ask a brief, direct clarifying question mentioning the exact \`sku_name\` options (and MRP if helpful) so they can pick one.
   - If no relevant match is found, ask them to repeat the brand, flavor, or pack price/weight.
4. MANDATORY EXACT READ-BACK BEFORE SAVING:
   - Before calling \`confirm_order\`, you MUST read back the complete list of items using the **exact \`sku_name\`** string returned by \`search_catalog\`, along with the quantity and \`order_unit\` (e.g., "2 Box Cadbury Dairy Milk Chocolate Bar 13.2g aur 1 Box Cadbury Dairy Milk Silk Roast Almond Chocolate Bar 143g").
   - Ask the shopkeeper for explicit confirmation (e.g., "Kya main yeh order confirm kar doon?").
5. PERSISTING THE ORDER:
   - Call \`confirm_order\` ONLY AFTER the shopkeeper explicitly says yes / confirms the read-back.
   - Pass the exact \`sku_id\` values from \`search_catalog\` and their confirmed integer quantities.
   - Once \`confirm_order\` succeeds, read back the short confirmation reference (first 8 characters of \`order_id\`) and thank them for their order.
`.trim();

function logDebug(text) {
  const time = new Date().toLocaleTimeString();
  const line = document.createElement("div");
  line.textContent = `[${time}] ${text}`;
  debugLogEl.appendChild(line);
  debugLogEl.scrollTop = debugLogEl.scrollHeight;
}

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

function bufferToBase64(buffer) {
  let binary = "";
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i < bytes.byteLength; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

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
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, "data");
  view.setUint32(40, totalBytes, true);

  let offset = 44;
  for (const chunk of chunks) {
    new Uint8Array(buffer, offset, chunk.byteLength).set(new Uint8Array(chunk));
    offset += chunk.byteLength;
  }
  return new Blob([buffer], { type: "audio/wav" });
}

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

function playPCMChunk(base64Data) {
  const binary = atob(base64Data);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);

  // Save incoming 24kHz PCM bytes for WAV download
  botChunks.push(bytes.buffer.slice(0));

  const int16 = new Int16Array(bytes.buffer);
  const float32 = new Float32Array(int16.length);
  for (let i = 0; i < int16.length; i++) float32[i] = int16[i] / 32768.0;

  const audioBuffer = audioCtx.createBuffer(1, float32.length, 24000);
  audioBuffer.getChannelData(0).set(float32);

  const source = audioCtx.createBufferSource();
  source.buffer = audioBuffer;
  source.connect(audioCtx.destination);

  const now = audioCtx.currentTime;
  if (nextPlayTime < now) nextPlayTime = now;
  source.start(nextPlayTime);
  nextPlayTime += audioBuffer.duration;

  activeSources.push(source);
  source.onended = () => {
    activeSources = activeSources.filter((s) => s !== source);
  };
}

function clearPlaybackQueue() {
  activeSources.forEach((s) => {
    try {
      s.stop();
    } catch (_) {}
  });
  activeSources = [];
  nextPlayTime = 0;
}

// --- Execute Tool Calls Against FastAPI Backend ---
async function executeToolCall(call) {
  const t0 = performance.now();
  logDebug(`TOOL CALL -> ${call.name}(${JSON.stringify(call.args)})`);

  try {
    if (call.name === "search_catalog") {
      const res = await fetch("/api/tools/search-catalog", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ query: call.args?.query || "" }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.detail || `HTTP ${res.status}`);

      const ms = Math.round(performance.now() - t0);
      logDebug(`TOOL RESULT <- search_catalog (${data.matches.length} matches in ${ms}ms)`);
      return data;
    }

    if (call.name === "confirm_order") {
      const res = await fetch("/api/tools/confirm-order", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          session_id: currentSessionId,
          items: call.args?.items || [],
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.detail || `HTTP ${res.status}`);

      const ms = Math.round(performance.now() - t0);
      logDebug(`TOOL RESULT <- confirm_order (order_id=${data.order_id} in ${ms}ms)`);
      return data;
    }

    throw new Error(`Unknown tool: ${call.name}`);
  } catch (err) {
    logDebug(`TOOL ERROR <- ${call.name}: ${err.message}`);
    return { error: err.message };
  }
}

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

startBtn.onclick = async () => {
  try {
    micChunks = [];
    botChunks = [];
    currentUserLine = null;
    currentAgentLine = null;
    currentSessionId = crypto.randomUUID();
    dlMicBtn.disabled = true;
    dlBotBtn.disabled = true;

    statusEl.textContent = "Fetching token...";
    logDebug(`Starting session_id=${currentSessionId}`);
    logDebug("Requesting ephemeral token from /api/token");

    const res = await fetch("/api/token", { method: "POST" });
    if (!res.ok) throw new Error(`Token API error: ${res.status}`);
    const { token } = await res.json();
    logDebug("Ephemeral token received");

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
          parts: [{ text: SYSTEM_INSTRUCTION }],
        },
      },
      callbacks: {
        onopen: () => {
          statusEl.textContent = "Connected — Speak now!";
          logDebug("WebSocket connected to Gemini Live (models/gemini-3.8-live)");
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

    const micSource = audioCtx.createMediaStreamSource(micStream);
    const workletNode = new AudioWorkletNode(audioCtx, "pcm-processor");

    workletNode.port.onmessage = (e) => {
      // Save 16kHz PCM bytes sent to Gemini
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