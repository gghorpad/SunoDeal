This file is a merged representation of the entire codebase, combined into a single document by Repomix.

# File Summary

## Purpose
This file contains a packed representation of the entire repository's contents.
It is designed to be easily consumable by AI systems for analysis, code review,
or other automated processes.

## File Format
The content is organized as follows:
1. This summary section
2. Repository information
3. Directory structure
4. Repository files (if enabled)
5. Multiple file entries, each consisting of:
  a. A header with the file path (## File: path/to/file)
  b. The full contents of the file in a code block

## Usage Guidelines
- This file should be treated as read-only. Any changes should be made to the
  original repository files, not this packed version.
- When processing this file, use the file path to distinguish
  between different files in the repository.
- Be aware that this file may contain sensitive information. Handle it with
  the same level of security as you would the original repository.

## Notes
- Some files may have been excluded based on .gitignore rules and Repomix's configuration
- Binary files are not included in this packed representation. Please refer to the Repository Structure section for a complete list of file paths, including binary files
- Files matching patterns in .gitignore are excluded
- Files matching default ignore patterns are excluded
- Files are sorted by Git change count (files with more changes are at the bottom)

# Directory Structure
```
static/
  app.js
  index.html
  pcm-processor.js
Dockerfile
main.py
requirements.txt
```

# Files

## File: static/app.js
```javascript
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
```

## File: static/index.html
```html
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Gemini Live Voice Agent — Debug View</title>
  <style>
    body { font-family: system-ui, sans-serif; display: grid; place-items: center; min-height: 100vh; margin: 0; background: #0f172a; color: #f8fafc; padding: 1rem; }
    .card { width: 100%; max-width: 680px; padding: 1.5rem; border-radius: 1rem; background: #1e293b; box-shadow: 0 10px 25px rgba(0,0,0,0.3); }
    .controls { display: flex; flex-wrap: wrap; gap: 0.5rem; justify-content: center; margin-bottom: 1rem; }
    button { padding: 0.65rem 1.2rem; font-size: 0.95rem; border: none; border-radius: 0.5rem; cursor: pointer; font-weight: 600; }
    #startBtn { background: #3b82f6; color: white; }
    #stopBtn { background: #ef4444; color: white; }
    .dl-btn { background: #334155; color: #e2e8f0; }
    button:disabled { opacity: 0.45; cursor: not-allowed; }
    #status { text-align: center; margin-bottom: 1rem; color: #38bdf8; font-size: 0.9rem; font-weight: 500; }
    .panel-label { font-size: 0.8rem; text-transform: uppercase; letter-spacing: 0.05em; color: #94a3b8; margin: 0.75rem 0 0.35rem; }
    #transcript { height: 220px; overflow-y: auto; background: #0f172a; border: 1px solid #334155; border-radius: 0.5rem; padding: 0.75rem; font-size: 0.95rem; line-height: 1.5; }
    .msg-user { color: #93c5fd; margin-bottom: 0.5rem; }
    .msg-agent { color: #86efac; margin-bottom: 0.5rem; }
    #debugLog { height: 110px; overflow-y: auto; background: #020617; border: 1px solid #1e293b; border-radius: 0.5rem; padding: 0.6rem; font-family: monospace; font-size: 0.8rem; color: #cbd5e1; }
  </style>
</head>
<body>
  <div class="card">
    <h2 style="text-align:center; margin-top:0;">Gemini Voice Agent</h2>
    <div class="controls">
      <button id="startBtn">Start Conversation</button>
      <button id="stopBtn" disabled>Stop</button>
      <button id="dlMicBtn" class="dl-btn" disabled>Download My Audio (.wav)</button>
      <button id="dlBotBtn" class="dl-btn" disabled>Download Agent Audio (.wav)</button>
    </div>
    <div id="status">Idle</div>

    <div class="panel-label">Live Transcript</div>
    <div id="transcript"></div>

    <div class="panel-label">WebSocket Debug Log</div>
    <div id="debugLog"></div>
  </div>
  <script type="module" src="./app.js"></script>
</body>
</html>
```

## File: static/pcm-processor.js
```javascript
class PCMProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.targetRate = 16000;
  }

  process(inputs) {
    const input = inputs[0]?.[0];
    if (!input) return true;

    // Downsample from browser sampleRate (e.g., 48kHz) to 16kHz
    const ratio = sampleRate / this.targetRate;
    const newLength = Math.floor(input.length / ratio);
    const pcm16 = new Int16Array(newLength);

    for (let i = 0; i < newLength; i++) {
      const sample = Math.max(-1, Math.min(1, input[Math.floor(i * ratio)]));
      pcm16[i] = sample < 0 ? sample * 0x8000 : sample * 0x7fff;
    }

    this.port.postMessage(pcm16.buffer, [pcm16.buffer]);
    return true;
  }
}

registerProcessor("pcm-processor", PCMProcessor);
```

## File: Dockerfile
```dockerfile
FROM python:3.12-slim

WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

COPY main.py .
COPY static/ ./static/

# Cloud Run injects the PORT environment variable (default 8080)
CMD ["sh", "-c", "uvicorn main:app --host 0.0.0.0 --port ${PORT:-8080}"]
```

## File: main.py
```python
import datetime
import os
from fastapi import FastAPI
from fastapi.staticfiles import StaticFiles
from google import genai

app = FastAPI()

# Ephemeral tokens require v1alpha / v1beta
client = genai.Client(
    api_key=os.environ.get("GEMINI_API_KEY"),
    http_options={"api_version": "v1alpha"},
)


@app.post("/api/token")
async def create_ephemeral_token():
  now = datetime.datetime.now(datetime.timezone.utc)
  # Create a single-use token valid for 30 minutes
  token = client.auth_tokens.create(
      config={
          "uses": 1,
          "expire_time": now + datetime.timedelta(minutes=30),
          "new_session_expire_time": now + datetime.timedelta(minutes=2),
      }
  )
  return {"token": token.name}


# Serve the frontend from the /static directory
app.mount("/", StaticFiles(directory="static", html=True), name="static")
```

## File: requirements.txt
```
fastapi>=0.115.0
uvicorn>=0.32.0
google-genai>=1.0.0
```
