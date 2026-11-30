import { GoogleGenAI, Modality } from "https://esm.sh/@google/genai";

const startBtn = document.getElementById("startBtn");
const stopBtn = document.getElementById("stopBtn");
const dlMicBtn = document.getElementById("dlMicBtn");
const dlBotBtn = document.getElementById("dlBotBtn");
const statusEl = document.getElementById("status");
const transcriptEl = document.getElementById("transcript");
const debugLogEl = document.getElementById("debugLog");

let session = null;
let audioCtx = null;
let micStream = null;
let nextPlayTime = 0;
let activeSources = [];

// Recording buffers & streaming transcript elements
let micChunks = [];
let botChunks = [];
let currentUserLine = null;
let currentAgentLine = null;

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
      currentUserLine.innerHTML = "<strong>You:</strong> ";
      transcriptEl.appendChild(currentUserLine);
    }
    currentUserLine.appendChild(document.createTextNode(text));
  } else {
    currentUserLine = null;
    if (!currentAgentLine) {
      currentAgentLine = document.createElement("div");
      currentAgentLine.className = "msg-agent";
      currentAgentLine.innerHTML = "<strong>Gemini:</strong> ";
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

// Wrap raw 16-bit mono PCM chunks into a valid WAV file blob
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
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // Mono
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

  // Save a copy of the incoming 24kHz PCM bytes for WAV download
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
  activeSources.forEach((s) => { try { s.stop(); } catch (_) {} });
  activeSources = [];
  nextPlayTime = 0;
}

startBtn.onclick = async () => {
  try {
    micChunks = [];
    botChunks = [];
    currentUserLine = null;
    currentAgentLine = null;
    dlMicBtn.disabled = true;
    dlBotBtn.disabled = true;

    statusEl.textContent = "Fetching token...";
    logDebug("Requesting ephemeral token from /api/token");
    const res = await fetch("/api/token", { method: "POST" });
    if (!res.ok) throw new Error(`Token API error: ${res.status}`);
    const { token } = await res.json();
    logDebug("Ephemeral token received");

    audioCtx = new AudioContext();
    await audioCtx.audioWorklet.addModule("./pcm-processor.js");

    micStream = await navigator.mediaDevices.getUserMedia({ audio: true });
    logDebug(`Microphone active (browser sampleRate=${audioCtx.sampleRate}Hz)`);

    statusEl.textContent = "Connecting to Gemini...";
    const ai = new GoogleGenAI({ apiKey: token, httpOptions: { apiVersion: "v1alpha" } });

    session = await ai.live.connect({
      model: "models/gemini-3.1-flash-live-preview",
      config: {
        responseModalities: [Modality.AUDIO],
        inputAudioTranscription: {},
        outputAudioTranscription: {},
        systemInstruction: {
          parts: [{ text: "You are a friendly, concise voice assistant. I am a shopkeeper. Greet me 'Good Morning' and then ask me for my order. Repeat my order back to me to confirm." }]
        }
      },
      callbacks: {
        onopen: () => {
          statusEl.textContent = "Connected — Speak now!";
          logDebug("WebSocket connected to Gemini Live");
          startBtn.disabled = true;
          stopBtn.disabled = false;
        },
        onmessage: (msg) => {
          if (msg.setupComplete) {
            logDebug("Server setupComplete acknowledged");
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
        }
      }
    });

    const micSource = audioCtx.createMediaStreamSource(micStream);
    const workletNode = new AudioWorkletNode(audioCtx, "pcm-processor");

    workletNode.port.onmessage = (e) => {
      // Save a copy of the 16kHz PCM bytes sent to Gemini
      micChunks.push(e.data.slice(0));
      if (session) {
        session.sendRealtimeInput({
          audio: {
            data: bufferToBase64(e.data),
            mimeType: "audio/pcm;rate=16000"
          }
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