import { api, createRealtimeClient } from "./api.js";
import { detectAndMatchFaces, ensureFaceModels } from "./ai-faces.js";

const ICE_SERVERS = [
  { urls: "stun:stun.l.google.com:19302" },
  { urls: "stun:stun1.l.google.com:19302" },
];

export function mountCameraNode(container, initialData, onExit) {
  let config = initialData.config;
  let faces = initialData.faces || [];
  let stream = null;
  let facingMode = "environment";
  let torchOn = false;
  let sirenOn = false;
  let stealth = false;
  let aiReady = false;
  let wakeLock = null;

  let audioCtx = null;
  let analyser = null;
  let audioData = null;
  let currentAudioLevel = 0;

  let sirenCtx = null;
  let sirenOsc = null;
  let sirenInterval = null;

  let lastAlertAt = 0;
  let isRecordingClip = false;
  let prevMotionFrame = null;
  let loopTimer = null;
  let heartbeatTimer = null;
  let busyAi = false;

  const peers = new Map(); // controllerId -> RTCPeerConnection
  const remoteAudios = new Map(); // controllerId -> HTMLAudioElement

  container.innerHTML = `
    <div class="cam-screen">
      <div class="cam-topbar">
        <div class="cam-title">
          <span class="dot dot-live"></span>
          <strong id="cam-name">${config.cameraName || "Camera"}</strong>
          <span class="badge" id="cam-mode-badge">DISARMATO</span>
        </div>
        <div class="cam-top-actions">
          <span class="badge badge-dim" id="cam-ai-badge">AI: caricamento...</span>
          <button class="btn btn-sm" id="cam-stealth-btn">Schermo Nero</button>
          <button class="btn btn-sm" id="cam-switch-btn">Gira Cam</button>
          <button class="btn btn-sm btn-danger" id="cam-exit-btn">Esci</button>
        </div>
      </div>

      <div class="cam-stage">
        <video id="cam-video" autoplay playsinline muted></video>
        <canvas id="cam-overlay"></canvas>
        <div class="cam-hud">
          <div class="hud-pill">Movimento: <strong id="hud-motion">0%</strong></div>
          <div class="hud-pill">Audio: <strong id="hud-audio">0</strong></div>
          <div class="hud-pill">Volti noti: <strong id="hud-faces">${faces.length}</strong></div>
          <div class="hud-pill" id="hud-status">Avvio fotocamera...</div>
        </div>
      </div>

      <div class="cam-controls">
        <button class="btn" id="cam-snap-btn">📸 Scatta Test</button>
        <button class="btn" id="cam-torch-btn">🔦 Flash OFF</button>
        <button class="btn btn-danger" id="cam-siren-btn">🚨 Sirena OFF</button>
      </div>

      <div class="stealth-overlay" id="cam-stealth-overlay">
        <div class="stealth-hint">Modalità AMOLED Stealth attiva • Tocca 2 volte per mostrare</div>
      </div>
    </div>
  `;

  const videoEl = container.querySelector("#cam-video");
  const overlayEl = container.querySelector("#cam-overlay");
  const overlayCtx = overlayEl.getContext("2d");
  const modeBadge = container.querySelector("#cam-mode-badge");
  const aiBadge = container.querySelector("#cam-ai-badge");
  const hudMotion = container.querySelector("#hud-motion");
  const hudAudio = container.querySelector("#hud-audio");
  const hudFaces = container.querySelector("#hud-faces");
  const hudStatus = container.querySelector("#hud-status");
  const stealthOverlay = container.querySelector("#cam-stealth-overlay");
  const torchBtn = container.querySelector("#cam-torch-btn");
  const sirenBtn = container.querySelector("#cam-siren-btn");

  const motionCanvas = document.createElement("canvas");
  motionCanvas.width = 120;
  motionCanvas.height = 80;
  const motionCtx = motionCanvas.getContext("2d", { willReadFrequently: true });

  const rt = createRealtimeClient("camera", {
    onOpen: () => {
      hudStatus.textContent = "Connesso al server";
      sendHeartbeat();
    },
    onClose: () => {
      hudStatus.textContent = "Riconnessione...";
    },
    onMessage: (msg) => handleServerMessage(msg),
  });

  function updateModeUi() {
    const labels = { disarmed: "DISARMATO", night: "NOTTE", away: "FUORI CASA" };
    modeBadge.textContent = labels[config.mode] || config.mode;
    modeBadge.className = `badge ${config.mode === "disarmed" ? "badge-dim" : "badge-armed"}`;
    container.querySelector("#cam-name").textContent = config.cameraName || "Camera";
    hudFaces.textContent = String(faces.length);
  }
  updateModeUi();

  async function requestWakeLock() {
    try {
      if ("wakeLock" in navigator) {
        wakeLock = await navigator.wakeLock.request("screen");
      }
    } catch {}
  }

  async function startCamera() {
    if (stream) {
      stream.getTracks().forEach((t) => t.stop());
    }
    const is1080 = config.videoQuality === "1080p";
    const constraints = {
      video: {
        facingMode: { ideal: facingMode },
        width: { ideal: is1080 ? 1920 : 1280 },
        height: { ideal: is1080 ? 1080 : 720 },
        frameRate: { ideal: 24, max: 30 },
      },
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    };

    try {
      stream = await navigator.mediaDevices.getUserMedia(constraints);
    } catch {
      // Fallback without audio or strict facingMode
      stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
    }

    videoEl.srcObject = stream;
    await videoEl.play();
    overlayEl.width = videoEl.videoWidth || 1280;
    overlayEl.height = videoEl.videoHeight || 720;
    hudStatus.textContent = `Live ${overlayEl.width}x${overlayEl.height}`;

    setupAudioMeter();
    requestWakeLock();
    sendHeartbeat();
  }

  function setupAudioMeter() {
    try {
      if (audioCtx) audioCtx.close();
      if (!stream || !stream.getAudioTracks().length) return;
      audioCtx = new (window.AudioContext || window.webkitAudioContext)();
      const src = audioCtx.createMediaStreamSource(stream);
      analyser = audioCtx.createAnalyser();
      analyser.fftSize = 512;
      src.connect(analyser);
      audioData = new Uint8Array(analyser.frequencyBinCount);
    } catch {}
  }

  function sampleAudioLevel() {
    if (!analyser || !audioData) return 0;
    analyser.getByteTimeDomainData(audioData);
    let sumSq = 0;
    for (let i = 0; i < audioData.length; i++) {
      const v = (audioData[i] - 128) / 128;
      sumSq += v * v;
    }
    const rms = Math.sqrt(sumSq / audioData.length);
    return Math.min(100, Math.round(rms * 280));
  }

  async function setTorch(enable) {
    torchOn = Boolean(enable);
    try {
      const track = stream?.getVideoTracks?.()[0];
      if (track) {
        await track.applyConstraints({ advanced: [{ torch: torchOn }] });
      }
    } catch {
      torchOn = false;
    }
    torchBtn.textContent = torchOn ? "🔦 Flash ON" : "🔦 Flash OFF";
    torchBtn.classList.toggle("btn-warn", torchOn);
    sendHeartbeat();
  }

  function setSiren(enable) {
    sirenOn = Boolean(enable);
    if (sirenOn) {
      try {
        sirenCtx = new (window.AudioContext || window.webkitAudioContext)();
        sirenOsc = sirenCtx.createOscillator();
        const gain = sirenCtx.createGain();
        sirenOsc.type = "sawtooth";
        sirenOsc.frequency.value = 920;
        gain.gain.value = 0.85;
        sirenOsc.connect(gain);
        gain.connect(sirenCtx.destination);
        sirenOsc.start();
        let high = true;
        sirenInterval = setInterval(() => {
          if (sirenOsc) {
            high = !high;
            sirenOsc.frequency.setValueAtTime(high ? 1320 : 820, sirenCtx.currentTime);
          }
        }, 380);
      } catch {
        sirenOn = false;
      }
    } else {
      clearInterval(sirenInterval);
      sirenInterval = null;
      try { sirenOsc?.stop(); } catch {}
      try { sirenCtx?.close(); } catch {}
      sirenOsc = null;
      sirenCtx = null;
    }
    sirenBtn.textContent = sirenOn ? "🚨 Sirena ATTIVA" : "🚨 Sirena OFF";
    sendHeartbeat();
  }

  function setStealth(enable) {
    stealth = Boolean(enable);
    stealthOverlay.classList.toggle("active", stealth);
    if (stealth && !document.fullscreenElement) {
      document.documentElement.requestFullscreen?.().catch(() => {});
    }
    sendHeartbeat();
  }

  function captureSnapshotDataUrl(quality = 0.8) {
    if (!videoEl.videoWidth) return null;
    const c = document.createElement("canvas");
    c.width = Math.min(960, videoEl.videoWidth);
    c.height = Math.round((c.width / videoEl.videoWidth) * videoEl.videoHeight);
    const ctx = c.getContext("2d");
    ctx.drawImage(videoEl, 0, 0, c.width, c.height);
    return c.toDataURL("image/jpeg", quality);
  }

  async function recordClipBase64(durationSec = 7) {
    if (!stream || isRecordingClip || typeof MediaRecorder === "undefined") return null;
    isRecordingClip = true;
    return new Promise((resolve) => {
      const chunks = [];
      let mime = "video/webm;codecs=vp8,opus";
      if (!MediaRecorder.isTypeSupported(mime)) mime = "video/webm";
      if (!MediaRecorder.isTypeSupported(mime)) mime = "";
      try {
        const rec = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream);
        rec.ondataavailable = (e) => { if (e.data?.size > 0) chunks.push(e.data); };
        rec.onstop = () => {
          isRecordingClip = false;
          const blob = new Blob(chunks, { type: rec.mimeType || "video/webm" });
          const reader = new FileReader();
          reader.onloadend = () => resolve(reader.result);
          reader.readAsDataURL(blob);
        };
        rec.start();
        setTimeout(() => {
          if (rec.state === "recording") rec.stop();
        }, Math.max(3, durationSec) * 1000);
      } catch {
        isRecordingClip = false;
        resolve(null);
      }
    });
  }

  // --- Zone-aware Motion Detection (6x4 grid) ---
  function computeZoneMotion() {
    if (!videoEl.videoWidth) return 0;
    motionCtx.drawImage(videoEl, 0, 0, motionCanvas.width, motionCanvas.height);
    const frame = motionCtx.getImageData(0, 0, motionCanvas.width, motionCanvas.height).data;
    if (!prevMotionFrame) {
      prevMotionFrame = new Uint8ClampedArray(frame);
      return 0;
    }

    const zones = Array.isArray(config.zones) && config.zones.length === 24 ? config.zones : Array(24).fill(true);
    const cellW = motionCanvas.width / 6;
    const cellH = motionCanvas.height / 4;
    let activePixels = 0;
    let changedPixels = 0;

    for (let y = 0; y < motionCanvas.height; y += 2) {
      const row = Math.min(3, Math.floor(y / cellH));
      for (let x = 0; x < motionCanvas.width; x += 2) {
        const col = Math.min(5, Math.floor(x / cellW));
        if (!zones[row * 6 + col]) continue;
        activePixels++;
        const idx = (y * motionCanvas.width + x) * 4;
        const diff =
          Math.abs(frame[idx] - prevMotionFrame[idx]) +
          Math.abs(frame[idx + 1] - prevMotionFrame[idx + 1]) +
          Math.abs(frame[idx + 2] - prevMotionFrame[idx + 2]);
        if (diff > 68) changedPixels++;
      }
    }

    prevMotionFrame.set(frame);
    if (!activePixels) return 0;
    return Math.min(100, Math.round((changedPixels / activePixels) * 100 * 3.5));
  }

  function drawFaceBoxes(detected) {
    overlayCtx.clearRect(0, 0, overlayEl.width, overlayEl.height);
    if (!detected.length) return;
    const scaleX = overlayEl.width / (videoEl.videoWidth || overlayEl.width);
    const scaleY = overlayEl.height / (videoEl.videoHeight || overlayEl.height);

    for (const f of detected) {
      const x = f.box.x * scaleX;
      const y = f.box.y * scaleY;
      const w = f.box.width * scaleX;
      const h = f.box.height * scaleY;
      const color = f.isFamiliar ? "#22c55e" : "#ef4444";

      overlayCtx.strokeStyle = color;
      overlayCtx.lineWidth = 4;
      overlayCtx.strokeRect(x, y, w, h);

      const tag = f.isFamiliar
        ? `${f.matchedName} (${f.confidence}%)`
        : `SCONOSCIUTO`;
      overlayCtx.font = "bold 20px system-ui, sans-serif";
      const tw = overlayCtx.measureText(tag).width + 16;
      overlayCtx.fillStyle = color;
      overlayCtx.fillRect(x, Math.max(0, y - 32), tw, 30);
      overlayCtx.fillStyle = "#ffffff";
      overlayCtx.fillText(tag, x + 8, Math.max(22, y - 10));
    }
  }

  async function triggerEvent({ type, label, personName = null, confidence = null, faceDescriptor = null, notify = true, record = true }) {
    const snap = captureSnapshotDataUrl(0.82);
    try {
      const { event } = await api.postEvent({
        type,
        label,
        personName,
        confidence,
        faceDescriptor,
        photoDataUrl: snap,
        notify,
      });
      hudStatus.textContent = label;

      if (type === "unknown") {
        if (config.autoFlashOnUnknown) {
          setTorch(true);
          setTimeout(() => setTorch(false), 6000);
        }
        if (config.autoSirenOnUnknown) {
          setSiren(true);
          setTimeout(() => setSiren(false), 8000);
        }
      }

      if (record && event?.id) {
        const clipDataUrl = await recordClipBase64(config.clipDurationSeconds || 7);
        if (clipDataUrl) {
          await api.attachEventClip(event.id, clipDataUrl);
        }
      }
    } catch (err) {
      hudStatus.textContent = `Errore evento: ${err.message}`;
    }
  }

  // --- Main Detection Loop ---
  async function detectionTick() {
    if (!videoEl.videoWidth || busyAi) return;

    const motionPct = computeZoneMotion();
    currentAudioLevel = sampleAudioLevel();
    hudMotion.textContent = `${motionPct}%`;
    hudAudio.textContent = String(currentAudioLevel);

    const armed = config.mode !== "disarmed";
    const motionThreshold = Math.max(5, 105 - Number(config.motionSensitivity || 60));
    const now = Date.now();
    const cooldownMs = Math.max(5, Number(config.cooldownSeconds || 18)) * 1000;
    const canAlert = now - lastAlertAt >= cooldownMs;

    // Run live face overlay even when disarmed if motion > 4% so user can test face recognition easily!
    if (aiReady && config.faceRecognitionEnabled && (motionPct >= 4 || peers.size > 0)) {
      busyAi = true;
      try {
        const detected = await detectAndMatchFaces(
          videoEl,
          faces,
          Number(config.faceMatchThreshold || 0.54)
        );
        drawFaceBoxes(detected);

        if (armed && canAlert && detected.length > 0) {
          const unknowns = detected.filter((d) => !d.isFamiliar);
          const familiars = detected.filter((d) => d.isFamiliar);

          if (unknowns.length > 0) {
            lastAlertAt = now;
            await triggerEvent({
              type: "unknown",
              label: unknowns.length > 1 ? `${unknowns.length} volti sconosciuti` : "Volto sconosciuto rilevato",
              confidence: unknowns[0].confidence,
              faceDescriptor: unknowns[0].descriptor,
              notify: true,
              record: true,
            });
          } else if (familiars.length > 0) {
            lastAlertAt = now;
            const names = [...new Set(familiars.map((f) => f.matchedName))].join(", ");
            await triggerEvent({
              type: "familiar",
              label: `Volto familiare: ${names}`,
              personName: familiars[0].matchedName,
              confidence: familiars[0].confidence,
              notify: false, // Familiar face -> silent log, NO alarm!
              record: false,
            });
          }
          return;
        }
      } catch {
      } finally {
        busyAi = false;
      }
    } else if (motionPct < 2) {
      overlayCtx.clearRect(0, 0, overlayEl.width, overlayEl.height);
    }

    if (!armed || !canAlert) return;

    // Motion without visible face (e.g. person from behind)
    if (motionPct >= motionThreshold) {
      lastAlertAt = now;
      await triggerEvent({
        type: "motion",
        label: `Movimento in zona attiva (${motionPct}%)`,
        notify: true,
        record: true,
      });
      return;
    }

    // Audio anomaly detection
    if (config.audioEnabled && currentAudioLevel >= Number(config.audioThreshold || 65)) {
      lastAlertAt = now;
      await triggerEvent({
        type: "audio",
        label: `Rumore anomalo rilevato (livello ${currentAudioLevel})`,
        notify: true,
        record: true,
      });
    }
  }

  // --- WebRTC Streaming + Two-Way Audio Intercom ---
  async function startWebRtcForController(controllerId) {
    stopWebRtcForController(controllerId);
    const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
    peers.set(controllerId, pc);

    if (stream) {
      for (const track of stream.getTracks()) {
        pc.addTrack(track, stream);
      }
    }

    pc.onicecandidate = (e) => {
      if (e.candidate) {
        rt.send({ type: "webrtc_ice", targetId: controllerId, candidate: e.candidate });
      }
    };

    // Play incoming voice intercom audio from Controller out of Xiaomi speakers!
    pc.ontrack = (e) => {
      if (e.track.kind === "audio") {
        let aud = remoteAudios.get(controllerId);
        if (!aud) {
          aud = document.createElement("audio");
          aud.autoplay = true;
          remoteAudios.set(controllerId, aud);
        }
        aud.srcObject = e.streams[0] || new MediaStream([e.track]);
        aud.play().catch(() => {});
      }
    };

    return pc;
  }

  function stopWebRtcForController(controllerId) {
    const pc = peers.get(controllerId);
    if (pc) {
      try { pc.close(); } catch {}
      peers.delete(controllerId);
    }
    const aud = remoteAudios.get(controllerId);
    if (aud) {
      try { aud.pause(); aud.srcObject = null; } catch {}
      remoteAudios.delete(controllerId);
    }
  }

  async function handleServerMessage(msg) {
    if (msg.type === "config_updated") {
      const qualityChanged = msg.config.videoQuality !== config.videoQuality;
      config = msg.config;
      updateModeUi();
      if (qualityChanged) startCamera().catch(() => {});
    } else if (msg.type === "faces_updated") {
      faces = msg.faces || [];
      hudFaces.textContent = String(faces.length);
    } else if (msg.type === "webrtc_offer") {
      const pc = await startWebRtcForController(msg.fromId);
      await pc.setRemoteDescription(new RTCSessionDescription(msg.offer));
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      rt.send({ type: "webrtc_answer", targetId: msg.fromId, answer });
    } else if (msg.type === "webrtc_ice") {
      const pc = peers.get(msg.fromId);
      if (pc && msg.candidate) {
        try { await pc.addIceCandidate(new RTCIceCandidate(msg.candidate)); } catch {}
      }
    } else if (msg.type === "webrtc_stop") {
      stopWebRtcForController(msg.fromId);
    } else if (msg.type === "cmd") {
      if (msg.action === "siren") setSiren(msg.value);
      else if (msg.action === "torch") setTorch(msg.value);
      else if (msg.action === "stealth") setStealth(msg.value);
      else if (msg.action === "switch_camera") {
        facingMode = facingMode === "environment" ? "user" : "environment";
        startCamera().catch(() => {});
      } else if (msg.action === "snapshot") {
        await triggerEvent({
          type: "manual",
          label: "Scatto manuale da remoto",
          notify: false,
          record: false,
        });
      } else if (msg.action === "zone_preview") {
        const img = captureSnapshotDataUrl(0.65);
        if (img) rt.send({ type: "zone_preview", targetId: msg.fromId, image: img });
      }
    }
  }

  async function sendHeartbeat() {
    let batteryPct = null;
    let charging = null;
    try {
      if (navigator.getBattery) {
        const b = await navigator.getBattery();
        batteryPct = Math.round(b.level * 100);
        charging = b.charging;
      }
    } catch {}
    rt.send({
      type: "heartbeat",
      status: {
        batteryPct,
        charging,
        stealth,
        torchOn,
        sirenOn,
        aiReady,
        facingMode,
        audioLevel: currentAudioLevel,
        resolution: videoEl.videoWidth ? `${videoEl.videoWidth}x${videoEl.videoHeight}` : "",
      },
    });
  }

  // --- UI Event Listeners ---
  container.querySelector("#cam-stealth-btn").onclick = () => setStealth(true);
  let lastTap = 0;
  stealthOverlay.onclick = () => {
    const now = Date.now();
    if (now - lastTap < 450) setStealth(false);
    lastTap = now;
  };
  container.querySelector("#cam-switch-btn").onclick = () => {
    facingMode = facingMode === "environment" ? "user" : "environment";
    startCamera().catch(() => {});
  };
  torchBtn.onclick = () => setTorch(!torchOn);
  sirenBtn.onclick = () => setSiren(!sirenOn);
  container.querySelector("#cam-snap-btn").onclick = () =>
    triggerEvent({ type: "manual", label: "Scatto test locale", notify: false, record: false });
  container.querySelector("#cam-exit-btn").onclick = () => {
    cleanup();
    onExit();
  };

  function cleanup() {
    clearInterval(loopTimer);
    clearInterval(heartbeatTimer);
    setSiren(false);
    setTorch(false);
    for (const id of Array.from(peers.keys())) stopWebRtcForController(id);
    stream?.getTracks().forEach((t) => t.stop());
    try { audioCtx?.close(); } catch {}
    try { wakeLock?.release(); } catch {}
    rt.close();
  }

  // Boot camera + AI models in parallel
  startCamera().catch((err) => {
    hudStatus.textContent = `Errore fotocamera: ${err.message}`;
  });

  ensureFaceModels((status) => {
    aiBadge.textContent = `AI: ${status}`;
  })
    .then(() => {
      aiReady = true;
      aiBadge.textContent = "AI Volti: ATTIVA";
      aiBadge.className = "badge badge-ok";
      sendHeartbeat();
    })
    .catch((err) => {
      aiBadge.textContent = `AI errore: ${err.message}`;
    });

  loopTimer = setInterval(detectionTick, 550);
  heartbeatTimer = setInterval(sendHeartbeat, 5000);

  return cleanup;
}
