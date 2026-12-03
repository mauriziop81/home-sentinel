import { api, createRealtimeClient, mediaUrl } from "./api.js";
import {
  ensureFaceModels,
  extractFaceFromImageElement,
  detectAndMatchFaces,
  isModelsLoaded,
} from "./ai-faces.js";

const ICE_SERVERS = [
  { urls: "stun:stun.l.google.com:19302" },
  { urls: "stun:stun1.l.google.com:19302" },
];

function urlBase64ToUint8Array(base64String) {
  const padding = "=".repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/");
  const rawData = atob(base64);
  return Uint8Array.from([...rawData].map((c) => c.charCodeAt(0)));
}

function fmtTime(ts) {
  if (!ts) return "--";
  return new Date(ts).toLocaleString("it-IT", {
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

export function mountController(container, initialData, onSwitchMode, onLogout) {
  let config = initialData.config;
  let faces = initialData.faces || [];
  let events = initialData.events || [];
  let cameraStatus = initialData.cameraStatus || { online: false };
  let allowedEmails = initialData.allowedEmails || [];
  const currentUser = initialData.currentUser || null;
  const googleEnabled = Boolean(initialData.googleEnabled);
  const vapidPublicKey = initialData.vapidPublicKey;

  const initialTab = new URLSearchParams(location.search).get("tab") === "events" ? "events" : "live";
  let activeTab = initialTab;
  let eventFilter = "all";
  let pc = null;
  let liveActive = false;
  let userStoppedLive = false;
  let liveMuted = false;
  let talkActive = false;
  let talkStream = null;
  let talkAudioCtx = null;
  let talkProcessor = null;
  let playAudioCtx = null;
  let playNextTime = 0;
  let zonePreviewImg = null;
  let liveAiTimer = null;
  let liveAiBusy = false;
  let liveZoom = 1;
  let livePanX = 0;
  let livePanY = 0;
  let liveRotDeg = Number(localStorage.getItem("hs_live_rot") || 0) % 360;
  let liveFullscreen = false;
  let outdoorWeather = null;
  let outdoorLoading = false;

  function getSavedWeatherLoc() {
    try {
      const raw = JSON.parse(localStorage.getItem("hs_weather_loc") || "null");
      if (raw && typeof raw.lat === "number" && typeof raw.lon === "number") return raw;
    } catch {}
    return null;
  }

  function weatherCodeLabel(code) {
    if (code === 0) return "☀️ Sereno";
    if (code <= 3) return "⛅ Parz. nuvoloso";
    if (code <= 48) return "🌫️ Nebbia";
    if (code <= 67) return "🌧️ Pioggia";
    if (code <= 77) return "❄️ Neve";
    if (code <= 82) return "🌦️ Rovesci";
    if (code >= 95) return "⛈️ Temporale";
    return "☁️ Nuvoloso";
  }

  async function fetchOutdoorWeather(force = false) {
    const loc = getSavedWeatherLoc();
    if (!loc) return;
    if (!force && outdoorWeather && Date.now() - outdoorWeather.fetchedAt < 10 * 60_000) return;
    if (outdoorLoading) return;
    outdoorLoading = true;
    try {
      const url = `https://api.open-meteo.com/v1/forecast?latitude=${loc.lat}&longitude=${loc.lon}&current=temperature_2m,relative_humidity_2m,weather_code,wind_speed_10m,surface_pressure&timezone=auto`;
      const res = await fetch(url);
      const data = await res.json();
      if (data?.current) {
        outdoorWeather = {
          city: loc.city || "Esterno",
          temp: data.current.temperature_2m,
          humidity: data.current.relative_humidity_2m,
          wind: data.current.wind_speed_10m,
          code: data.current.weather_code,
          fetchedAt: Date.now(),
        };
        if (activeTab === "live") updateSensorsWidget();
      }
    } catch {
    } finally {
      outdoorLoading = false;
    }
  }

  function renderPressureSparkline(history = []) {
    if (!Array.isArray(history) || history.length < 2) {
      return `<div class="sensor-sub" style="margin-top:6px;">Raccolta storico barometro in corso...</div>`;
    }
    const vals = history.map((h) => Number(h.p)).filter((n) => Number.isFinite(n));
    if (vals.length < 2) return "";
    const min = Math.min(...vals) - 0.5;
    const max = Math.max(...vals) + 0.5;
    const span = Math.max(1, max - min);
    const W = 260;
    const H = 42;
    const pts = vals
      .map((v, i) => {
        const x = (i / (vals.length - 1)) * (W - 8) + 4;
        const y = H - 4 - ((v - min) / span) * (H - 8);
        return `${x.toFixed(1)},${y.toFixed(1)}`;
      })
      .join(" ");
    return `
      <svg class="pressure-spark" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none">
        <polyline fill="none" stroke="#38bdf8" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" points="${pts}" />
      </svg>
    `;
  }

  function updateSensorsWidget() {
    const box = contentEl?.querySelector("#sensors-widget");
    if (!box) return;
    const s = cameraStatus.sensors || {};
    const p = typeof s.pressureHpa === "number" ? s.pressureHpa : null;
    const delta = typeof s.pressureDelta3h === "number" ? s.pressureDelta3h : 0;
    const trendTxt =
      s.pressureTrend === "rising"
        ? `☀️ In aumento (+${Math.abs(delta).toFixed(1)} hPa)`
        : s.pressureTrend === "falling"
          ? `🌧️ In calo (-${Math.abs(delta).toFixed(1)} hPa)`
          : `⛅ Stabile (${delta >= 0 ? "+" : ""}${delta.toFixed(1)} hPa)`;

    const lux = typeof s.lux === "number" ? s.lux : null;
    let luxTxt = "In attesa sensore...";
    if (lux !== null) {
      if (lux < 5) luxTxt = "🌑 Buio";
      else if (lux < 45) luxTxt = "🌘 Penombra";
      else if (lux < 250) luxTxt = "💡 Luce accesa / Giorno";
      else luxTxt = "☀️ Molto luminoso";
    }

    const batTxt =
      cameraStatus.batteryPct !== null && cameraStatus.batteryPct !== undefined
        ? `${cameraStatus.charging ? "⚡" : "🔋"} ${cameraStatus.batteryPct}%`
        : "--";
    const devTempTxt = cameraStatus.tempC ? `Batteria Xiaomi: ${cameraStatus.tempC}°C` : "In attesa dati...";

    const loc = getSavedWeatherLoc();
    const outHtml = outdoorWeather
      ? `
        <div class="sensor-val">${outdoorWeather.temp}°C • ${outdoorWeather.humidity}%</div>
        <div class="sensor-sub">${weatherCodeLabel(outdoorWeather.code)} • Vento ${outdoorWeather.wind} km/h (${outdoorWeather.city})</div>
      `
      : loc
        ? `<div class="sensor-val">...</div><div class="sensor-sub">Caricamento meteo ${loc.city}...</div>`
        : `<div class="sensor-sub">Imposta la tua città per temperatura e umidità esterna gratis (Open-Meteo).</div>`;

    box.innerHTML = `
      <div class="sensor-grid">
        <div class="sensor-tile">
          <div class="sensor-label">Barometro Casa (Bosch)</div>
          <div class="sensor-val">${p !== null ? `${p.toFixed(1)} hPa` : "--"}</div>
          <div class="sensor-sub">${p !== null ? trendTxt : "In attesa sensore Xiaomi..."}</div>
          ${renderPressureSparkline(s.pressureHistory)}
        </div>
        <div class="sensor-tile">
          <div class="sensor-label">Luce Stanza (Sensore Lux)</div>
          <div class="sensor-val">${lux !== null ? `${lux} lux` : "--"}</div>
          <div class="sensor-sub">${luxTxt}</div>
        </div>
        <div class="sensor-tile">
          <div class="sensor-label">Stato Xiaomi 11T Pro</div>
          <div class="sensor-val">${batTxt}</div>
          <div class="sensor-sub">${devTempTxt}</div>
        </div>
        <div class="sensor-tile">
          <div class="sensor-label">Meteo Esterno (Open-Meteo)</div>
          ${outHtml}
        </div>
      </div>
    `;
  }

  // Jump straight to Events when user taps a Push notification while app is open
  const onSwMessage = (ev) => {
    if (ev.data?.type === "open_events") {
      activeTab = "events";
      if (liveActive) stopLive();
      container.querySelectorAll(".tab").forEach((x) => x.classList.toggle("active", x.dataset.tab === "events"));
      renderTab();
    }
  };
  navigator.serviceWorker?.addEventListener?.("message", onSwMessage);

  // Unlock browser Web Audio on first tap/click anywhere
  const unlockAudio = () => {
    if (playAudioCtx && playAudioCtx.state === "suspended") {
      playAudioCtx.resume().catch(() => {});
    }
  };
  document.addEventListener("pointerdown", unlockAudio, { passive: true });

  // Preload face-api models in background so Live recognizes faces immediately
  ensureFaceModels().then(() => {
    const pill = contentEl?.querySelector("#live-face-pill");
    if (pill && pill.textContent.includes("Caricamento")) {
      pill.textContent = "🧠 AI Volti attiva";
    }
  }).catch(() => {});

  container.innerHTML = `
    <div class="ctrl-shell">
      <header class="ctrl-header">
        <div class="ctrl-brand">
          <img src="/icons/icon.svg" alt="" class="brand-logo" />
          <div>
            <div class="brand-name" id="ctrl-cam-name">${config.cameraName}</div>
            <div class="brand-sub" id="ctrl-health-line">Connessione...</div>
          </div>
        </div>
        <div class="ctrl-header-right">
          ${currentUser?.email ? `<span class="muted" style="font-size:12px;">${currentUser.email}</span>` : ""}
          <button class="btn btn-sm btn-ghost" id="ctrl-logout">Esci</button>
        </div>
      </header>

      <section class="mode-bar">
        <button class="mode-pill" data-mode="disarmed">🔓 Disarmato</button>
        <button class="mode-pill" data-mode="night">🌙 Notte</button>
        <button class="mode-pill" data-mode="away">🛡️ Fuori Casa</button>
      </section>
      <div class="mode-hint" id="mode-hint"></div>

      <nav class="tabs">
        <button class="tab ${activeTab === "live" ? "active" : ""}" data-tab="live">📹 Live</button>
        <button class="tab ${activeTab === "events" ? "active" : ""}" data-tab="events">🕒 Eventi <span class="tab-count" id="events-count">${events.length}</span></button>
        <button class="tab" data-tab="faces">👤 Volti (<span id="faces-count">${faces.length}</span>)</button>
        <button class="tab" data-tab="config">⚙️ Config</button>
      </nav>

      <main class="tab-content" id="tab-content"></main>
      <div class="toast" id="ctrl-toast"></div>
    </div>
  `;

  const contentEl = container.querySelector("#tab-content");
  const healthLine = container.querySelector("#ctrl-health-line");
  const camNameEl = container.querySelector("#ctrl-cam-name");
  const eventsCountEl = container.querySelector("#events-count");
  const facesCountEl = container.querySelector("#faces-count");
  const toastEl = container.querySelector("#ctrl-toast");
  let toastTimer = null;

  function toast(msg) {
    toastEl.textContent = msg;
    toastEl.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.remove("show"), 2400);
  }

  const rt = createRealtimeClient("controller", {
    onOpen: () => {
      if (liveActive && cameraStatus.online && cameraStatus.nativeApp) {
        rt.send({ type: "live_start" });
      }
    },
    onMessage: async (msg) => {
      if (msg.type === "welcome") {
        cameraStatus = msg.cameraStatus || cameraStatus;
        renderHeader();
        if (activeTab === "live" && cameraStatus.online && !userStoppedLive) {
          if (liveActive && cameraStatus.nativeApp) {
            rt.send({ type: "live_start" });
          } else if (!liveActive) {
            startLive();
          }
        }
      } else if (msg.type === "camera_status") {
        cameraStatus = msg.status || cameraStatus;
        renderHeader();
        if (activeTab === "live") {
          updateLiveControlsState();
          maybeAutoStartLive();
        }
      } else if (msg.type === "config_updated") {
        config = msg.config;
        renderModeBar();
        camNameEl.textContent = config.cameraName;
        if (activeTab === "config") renderTab();
      } else if (msg.type === "faces_updated") {
        faces = msg.faces || [];
        facesCountEl.textContent = String(faces.length);
        if (activeTab === "faces") renderTab();
      } else if (msg.type === "new_event") {
        events.unshift(msg.event);
        eventsCountEl.textContent = String(events.length);
        if (msg.event.type === "unknown") {
          toast(`🚨 ${msg.event.label}`);
        }
        if (activeTab === "events") renderTab();
      } else if (msg.type === "event_updated") {
        const idx = events.findIndex((e) => e.id === msg.event.id);
        if (idx >= 0) events[idx] = msg.event;
        if (activeTab === "events") renderTab();
      } else if (msg.type === "event_deleted") {
        events = events.filter((e) => e.id !== msg.id);
        eventsCountEl.textContent = String(events.length);
        if (activeTab === "events") renderTab();
      } else if (msg.type === "events_deleted_batch") {
        const delSet = new Set(msg.ids || []);
        events = events.filter((e) => !delSet.has(e.id));
        eventsCountEl.textContent = String(events.length);
        if (activeTab === "events") renderTab();
      } else if (msg.type === "events_cleared") {
        events = [];
        eventsCountEl.textContent = "0";
        if (activeTab === "events") renderTab();
      } else if (msg.type === "zone_preview") {
        zonePreviewImg = msg.image;
        const img = contentEl.querySelector("#zone-preview-img");
        if (img) img.src = zonePreviewImg;
      } else if (msg.type === "live_frame" && liveActive && activeTab === "live") {
        const imgEl = contentEl.querySelector("#live-img");
        const videoEl = contentEl.querySelector("#live-video");
        const statusEl = contentEl.querySelector("#live-status");
        if (imgEl && msg.image) {
          imgEl.src = msg.image;
          imgEl.style.display = "block";
          if (videoEl) videoEl.style.display = "none";
          if (statusEl) {
            statusEl.textContent = `LIVE ATTIVO • Mov ${msg.motion ?? 0}% • Audio ${msg.audio ?? 0}`;
          }
        }
      } else if (msg.type === "live_audio" && liveActive && !liveMuted && msg.pcm) {
        playNativePcmChunk(msg.pcm);
      } else if (msg.type === "webrtc_answer" && pc) {
        await pc.setRemoteDescription(new RTCSessionDescription(msg.answer));
      } else if (msg.type === "webrtc_ice" && pc && msg.candidate) {
        try { await pc.addIceCandidate(new RTCIceCandidate(msg.candidate)); } catch {}
      }
    },
  });

  function renderHeader() {
    camNameEl.textContent = config.cameraName || "Camera";
    if (cameraStatus.online) {
      const bat =
        cameraStatus.batteryPct !== null && cameraStatus.batteryPct !== undefined
          ? ` • ${cameraStatus.charging ? "⚡" : "🔋"}${cameraStatus.batteryPct}%`
          : "";
      const temp = cameraStatus.tempC ? ` • ${cameraStatus.tempC}°C` : "";
      const kind = cameraStatus.standby
        ? " • 💤 Standby (camera spenta)"
        : cameraStatus.nativeApp
          ? " • App Nativa"
          : "";
      const ai = cameraStatus.aiReady ? " • AI OK" : " • AI...";
      healthLine.innerHTML = `<span class="dot dot-live"></span> Online${kind}${bat}${temp}${ai}`;
    } else {
      healthLine.innerHTML = `<span class="dot dot-off"></span> Telecamera offline`;
    }
  }

  function renderModeBar() {
    container.querySelectorAll(".mode-pill").forEach((b) => {
      b.classList.toggle("active", b.dataset.mode === config.mode);
    });
    const hint = container.querySelector("#mode-hint");
    if (hint) {
      if (config.mode === "night") {
        hint.textContent = "🌙 Notte: movimento + volti sconosciuti + clip MP4 (silenzioso: no sirena/flash automatici, no allarme rumori)";
      } else if (config.mode === "away") {
        hint.textContent = "🛡️ Fuori Casa: massima allerta — movimento, rumori anomali, volti sconosciuti, clip MP4 e sirena/flash automatici";
      } else {
        hint.textContent = "🔓 Disarmato: solo diretta Live con anteprima AI volti (nessun allarme o clip automatica)";
      }
    }
  }

  container.querySelectorAll(".mode-pill").forEach((btn) => {
    btn.onclick = async () => {
      try {
        await api.updateConfig({ mode: btn.dataset.mode });
        toast(`Modalità: ${btn.textContent.trim()}`);
      } catch (e) {
        toast(e.message);
      }
    };
  });

  container.querySelectorAll(".tab").forEach((t) => {
    t.onclick = () => {
      activeTab = t.dataset.tab;
      container.querySelectorAll(".tab").forEach((x) => x.classList.toggle("active", x === t));
      if (activeTab !== "live" && liveActive) stopLive();
      renderTab();
    };
  });

  container.querySelector("#ctrl-logout").onclick = async () => {
    cleanup();
    try { await api.logout(); } catch {}
    onLogout();
  };

  function playNativePcmChunk(b64) {
    try {
      if (!playAudioCtx) {
        playAudioCtx = new (window.AudioContext || window.webkitAudioContext)({ sampleRate: 16000 });
        playNextTime = playAudioCtx.currentTime;
      }
      if (playAudioCtx.state === "suspended") playAudioCtx.resume().catch(() => {});
      const bin = atob(b64);
      const len = bin.length;
      const bytes = new Uint8Array(len);
      for (let i = 0; i < len; i++) bytes[i] = bin.charCodeAt(i);
      const samples = new Int16Array(bytes.buffer);
      const buffer = playAudioCtx.createBuffer(1, samples.length, 16000);
      const ch = buffer.getChannelData(0);
      for (let i = 0; i < samples.length; i++) ch[i] = samples[i] / 32768;

      const src = playAudioCtx.createBufferSource();
      src.buffer = buffer;
      src.connect(playAudioCtx.destination);
      const now = playAudioCtx.currentTime;
      if (playNextTime < now || playNextTime - now > 0.6) playNextTime = now + 0.04;
      src.start(playNextTime);
      playNextTime += buffer.duration;
    } catch {}
  }

  function maybeAutoStartLive() {
    if (activeTab === "live" && cameraStatus.online && !liveActive && !userStoppedLive) {
      startLive();
    }
  }

  function stopLiveAiLoop() {
    if (liveAiTimer) {
      clearInterval(liveAiTimer);
      liveAiTimer = null;
    }
    liveAiBusy = false;
    const canvas = contentEl?.querySelector("#live-face-canvas");
    if (canvas) {
      const ctx = canvas.getContext("2d");
      ctx?.clearRect(0, 0, canvas.width, canvas.height);
    }
  }

  function drawLiveFaces(results, srcW, srcH) {
    const canvas = contentEl?.querySelector("#live-face-canvas");
    const stage = contentEl?.querySelector(".live-stage");
    const pill = contentEl?.querySelector("#live-face-pill");
    if (!canvas || !stage) return;

    const cw = stage.clientWidth;
    const ch = stage.clientHeight;
    if (!cw || !ch) return;
    if (canvas.width !== cw || canvas.height !== ch) {
      canvas.width = cw;
      canvas.height = ch;
    }
    const ctx = canvas.getContext("2d");
    ctx.clearRect(0, 0, cw, ch);

    if (!results.length) {
      if (pill) {
        pill.className = "live-face-pill";
        pill.textContent = "🧠 AI Volti: nessun volto";
      }
      return;
    }

    // Compute exact object-fit: contain box so face boxes align dead-on
    const scale = Math.min(cw / srcW, ch / srcH);
    const drawW = srcW * scale;
    const drawH = srcH * scale;
    const offX = (cw - drawW) / 2;
    const offY = (ch - drawH) / 2;

    let hasUnknown = false;
    const labels = [];

    for (const f of results) {
      const x = offX + f.box.x * scale;
      const y = offY + f.box.y * scale;
      const w = f.box.width * scale;
      const h = f.box.height * scale;
      const color = f.isFamiliar ? "#22c55e" : "#ef4444";
      const tag = f.isFamiliar
        ? `✅ ${f.matchedName} (${f.confidence}%)`
        : "🚨 Sconosciuto";
      if (!f.isFamiliar) hasUnknown = true;
      labels.push(tag);

      ctx.strokeStyle = color;
      ctx.lineWidth = 3;
      ctx.strokeRect(x, y, w, h);

      ctx.font = "bold 13px system-ui, -apple-system, sans-serif";
      const tw = ctx.measureText(tag).width + 12;
      const th = 22;
      const ly = y > th + 4 ? y - th - 4 : y + 4;
      ctx.fillStyle = f.isFamiliar ? "rgba(22, 163, 74, 0.9)" : "rgba(220, 38, 38, 0.92)";
      ctx.fillRect(x, ly, tw, th);
      ctx.fillStyle = "#ffffff";
      ctx.fillText(tag, x + 6, ly + 15);
    }

    if (pill) {
      pill.className = `live-face-pill ${hasUnknown ? "danger" : "ok"}`;
      pill.textContent = labels.join(" • ");
    }
  }

  function startLiveAiLoop() {
    stopLiveAiLoop();
    liveAiTimer = setInterval(async () => {
      if (!liveActive || activeTab !== "live" || liveAiBusy) return;
      if (!config.faceRecognitionEnabled) {
        const pill = contentEl?.querySelector("#live-face-pill");
        if (pill) {
          pill.className = "live-face-pill";
          pill.textContent = "AI Volti disattivata";
        }
        return;
      }
      if (!isModelsLoaded()) {
        try { await ensureFaceModels(); } catch { return; }
      }

      const imgEl = contentEl?.querySelector("#live-img");
      const videoEl = contentEl?.querySelector("#live-video");
      let sourceEl = null;
      let srcW = 0;
      let srcH = 0;

      if (imgEl && imgEl.style.display !== "none" && imgEl.complete && imgEl.naturalWidth > 0) {
        sourceEl = imgEl;
        srcW = imgEl.naturalWidth;
        srcH = imgEl.naturalHeight;
      } else if (videoEl && videoEl.style.display !== "none" && videoEl.videoWidth > 0) {
        sourceEl = videoEl;
        srcW = videoEl.videoWidth;
        srcH = videoEl.videoHeight;
      }
      if (!sourceEl) return;

      liveAiBusy = true;
      try {
        const results = await detectAndMatchFaces(
          sourceEl,
          faces,
          Number(config.faceMatchThreshold || 0.54)
        );
        if (liveActive && activeTab === "live") {
          drawLiveFaces(results, srcW, srcH);
        }
      } catch {
      } finally {
        liveAiBusy = false;
      }
    }, 650);
  }

  // --- Live Video + Audio (Native App MJPEG/PCM or Browser WebRTC) ---
  async function startLive() {
    if (!cameraStatus.online) {
      toast("La telecamera Xiaomi è offline");
      return;
    }
    stopLive();
    liveActive = true;
    const videoEl = contentEl.querySelector("#live-video");
    const imgEl = contentEl.querySelector("#live-img");
    const statusEl = contentEl.querySelector("#live-status");

    if (cameraStatus.nativeApp) {
      if (statusEl) statusEl.textContent = "Connessione diretta App Nativa...";
      if (imgEl) imgEl.style.display = "block";
      if (videoEl) videoEl.style.display = "none";
      try {
        if (!playAudioCtx) {
          playAudioCtx = new (window.AudioContext || window.webkitAudioContext)({ sampleRate: 16000 });
        }
        playAudioCtx.resume().catch(() => {});
      } catch {}
      rt.send({ type: "live_start" });
      startLiveAiLoop();
      updateLiveControlsState();
      return;
    }

    if (statusEl) statusEl.textContent = "Connessione WebRTC...";
    pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
    pc.addTransceiver("video", { direction: "recvonly" });
    pc.addTransceiver("audio", { direction: "sendrecv" });

    pc.ontrack = (e) => {
      if (videoEl) {
        videoEl.style.display = "block";
        if (imgEl) imgEl.style.display = "none";
        videoEl.srcObject = e.streams[0] || new MediaStream([e.track]);
        videoEl.play().catch(() => {});
      }
      if (statusEl) statusEl.textContent = "LIVE ATTIVO (Video + Audio)";
      startLiveAiLoop();
    };

    pc.onicecandidate = (e) => {
      if (e.candidate) rt.send({ type: "webrtc_ice", candidate: e.candidate });
    };

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    rt.send({ type: "webrtc_offer", offer });
    updateLiveControlsState();
  }

  function stopLive() {
    liveActive = false;
    stopLiveAiLoop();
    stopTalk();
    if (pc) {
      try { pc.close(); } catch {}
      pc = null;
    }
    rt.send({ type: "live_stop" });
    rt.send({ type: "webrtc_stop" });
    const videoEl = contentEl.querySelector("#live-video");
    const imgEl = contentEl.querySelector("#live-img");
    if (videoEl) videoEl.srcObject = null;
    if (imgEl) imgEl.removeAttribute("src");
    updateLiveControlsState();
  }

  async function toggleTalk() {
    if (!liveActive) {
      toast("Avvia prima la diretta Live per parlare");
      return;
    }
    if (talkActive) {
      stopTalk();
      toast("Microfono intercom spento");
      return;
    }
    try {
      talkStream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (cameraStatus.nativeApp) {
        talkAudioCtx = new (window.AudioContext || window.webkitAudioContext)({ sampleRate: 16000 });
        const src = talkAudioCtx.createMediaStreamSource(talkStream);
        talkProcessor = talkAudioCtx.createScriptProcessor(4096, 1, 1);
        talkProcessor.onaudioprocess = (ev) => {
          if (!talkActive) return;
          const f32 = ev.inputBuffer.getChannelData(0);
          const i16 = new Int16Array(f32.length);
          for (let i = 0; i < f32.length; i++) {
            const s = Math.max(-1, Math.min(1, f32[i]));
            i16[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
          }
          const u8 = new Uint8Array(i16.buffer);
          let bin = "";
          for (let i = 0; i < u8.length; i++) bin += String.fromCharCode(u8[i]);
          rt.send({ type: "intercom_audio", pcm: btoa(bin) });
        };
        src.connect(talkProcessor);
        talkProcessor.connect(talkAudioCtx.destination);
      } else if (pc) {
        const micTrack = talkStream.getAudioTracks()[0];
        const sender = pc.getSenders().find((s) => s.track?.kind === "audio" || s.dtmf);
        if (sender) await sender.replaceTrack(micTrack);
        else pc.addTrack(micTrack, talkStream);
      }
      talkActive = true;
      updateLiveControlsState();
      toast("🎙️ Stai parlando dagli speaker dello Xiaomi");
    } catch (e) {
      toast(`Microfono non disponibile: ${e.message}`);
    }
  }

  function stopTalk() {
    talkActive = false;
    try { talkProcessor?.disconnect(); } catch {}
    try { talkAudioCtx?.close(); } catch {}
    talkProcessor = null;
    talkAudioCtx = null;
    if (talkStream) {
      talkStream.getTracks().forEach((t) => t.stop());
      talkStream = null;
    }
    if (pc) {
      const sender = pc.getSenders().find((s) => s.track?.kind === "audio");
      if (sender) sender.replaceTrack(null).catch(() => {});
    }
    updateLiveControlsState();
  }

  function updateLiveControlsState() {
    const startBtn = contentEl.querySelector("#btn-live-toggle");
    const talkBtn = contentEl.querySelector("#btn-talk");
    const torchBtn = contentEl.querySelector("#btn-remote-torch");
    const sirenBtn = contentEl.querySelector("#btn-remote-siren");
    const stealthBtn = contentEl.querySelector("#btn-remote-stealth");
    const fsTalkBtn = contentEl.querySelector("#btn-fs-talk");
    const fsTorchBtn = contentEl.querySelector("#btn-fs-torch");

    if (fsTalkBtn) fsTalkBtn.classList.toggle("active", talkActive);
    if (fsTorchBtn) fsTorchBtn.classList.toggle("active", Boolean(cameraStatus.torchOn));

    const avail = Array.isArray(cameraStatus.availableLenses) ? cameraStatus.availableLenses : null;
    const activeLens = cameraStatus.activeLens || (cameraStatus.facingMode === "user" ? "front" : "main");
    contentEl.querySelectorAll(".lens-pill").forEach((b) => {
      const l = b.dataset.lens;
      b.classList.toggle("active", l === activeLens);
      if (avail) {
        b.disabled = !avail.includes(l);
        if (l === "ultrawide" && !avail.includes(l)) {
          b.title = "Grandangolare non esposta da Android su questa ROM";
        }
      }
    });
    updateSensorsWidget();

    if (startBtn) {
      startBtn.textContent = liveActive ? "⏹️ Ferma Live" : "▶️ Avvia Diretta";
      startBtn.classList.toggle("btn-danger", liveActive);
    }
    if (talkBtn) {
      talkBtn.textContent = talkActive ? "🎙️ Parlando (Stop)" : "🎙️ Parla (Intercom)";
      talkBtn.classList.toggle("btn-ok", talkActive);
    }
    if (torchBtn) {
      torchBtn.textContent = cameraStatus.torchOn ? "🔦 Flash ON" : "🔦 Flash OFF";
      torchBtn.classList.toggle("btn-warn", Boolean(cameraStatus.torchOn));
    }
    if (sirenBtn) {
      sirenBtn.textContent = cameraStatus.sirenOn ? "🚨 Sirena ATTIVA" : "🚨 Sirena";
      sirenBtn.classList.toggle("btn-danger", Boolean(cameraStatus.sirenOn));
    }
    if (stealthBtn) {
      stealthBtn.textContent = cameraStatus.stealth ? "🌙 Schermo Spento" : "☀️ Schermo Acceso";
    }
  }

  // --- Tab Renderers ---
  function renderTab() {
    if (activeTab === "live") renderLiveTab();
    else if (activeTab === "events") renderEventsTab();
    else if (activeTab === "faces") renderFacesTab();
    else if (activeTab === "config") renderConfigTab();
  }

  function renderLiveTab() {
    contentEl.innerHTML = `
      <div class="card live-card">
        <div class="live-stage" id="live-stage">
          <div class="live-viewport" id="live-viewport">
            <video id="live-video" autoplay playsinline></video>
            <img id="live-img" alt="" style="display:none;" />
            <canvas id="live-face-canvas" class="live-face-canvas"></canvas>
          </div>
          <div class="live-flash-fx" id="live-flash-fx"></div>
          <div class="live-overlay-badge" id="live-status">
            ${cameraStatus.online ? "Avvio diretta automatico..." : "In attesa che lo Xiaomi sia online"}
          </div>
          <div class="live-face-pill" id="live-face-pill">
            ${isModelsLoaded() ? "🧠 AI Volti attiva" : "🧠 Caricamento AI Volti..."}
          </div>
          <div class="live-toolbar" id="live-toolbar">
            <button class="live-tool-btn" id="btn-zoom-out" title="Riduci zoom">➖</button>
            <button class="live-tool-btn" id="btn-zoom-reset" title="Reset zoom">1.0x</button>
            <button class="live-tool-btn" id="btn-zoom-in" title="Aumenta zoom">➕</button>
            <button class="live-tool-btn" id="btn-quick-snap" title="Scatta foto al volo">📸</button>
            <button class="live-tool-btn" id="btn-live-rotate" title="Ruota video 90°">🔄</button>
            <button class="live-tool-btn fs-only" id="btn-fs-talk" title="Parla">🎙️</button>
            <button class="live-tool-btn fs-only" id="btn-fs-torch" title="Flash">🔦</button>
            <button class="live-tool-btn" id="btn-live-fs" title="Tutto schermo">⛶</button>
          </div>
        </div>
        <div class="lens-bar" id="lens-bar">
          <button class="lens-pill" data-lens="ultrawide">🔭 0.6x Grandangolo</button>
          <button class="lens-pill active" data-lens="main">📷 1x Principale</button>
          <button class="lens-pill" data-lens="front">🤳 Frontale</button>
        </div>
        <div class="btn-grid">
          <button class="btn btn-primary" id="btn-live-toggle">▶️ Avvia Diretta</button>
          <button class="btn" id="btn-talk">🎙️ Parla (Intercom)</button>
          <button class="btn" id="btn-mute-audio">🔊 Audio Live</button>
          <button class="btn" id="btn-remote-snap">📸 Scatta Foto</button>
          <button class="btn" id="btn-remote-torch">🔦 Flash OFF</button>
          <button class="btn" id="btn-remote-siren">🚨 Sirena</button>
        </div>
      </div>

      <div class="card">
        <div class="card-head">
          <h3>🌤️ Stazione Meteo & Sensori Casa</h3>
          <button class="btn btn-sm" id="btn-set-weather-city">📍 Imposta Città</button>
        </div>
        <div id="sensors-widget"></div>
      </div>
    `;

    const stageEl = contentEl.querySelector("#live-stage");
    const viewportEl = contentEl.querySelector("#live-viewport");
    const flashFxEl = contentEl.querySelector("#live-flash-fx");
    const zoomResetBtn = contentEl.querySelector("#btn-zoom-reset");
    const fsBtn = contentEl.querySelector("#btn-live-fs");
    const videoEl = contentEl.querySelector("#live-video");
    const muteBtn = contentEl.querySelector("#btn-mute-audio");

    function applyLiveTransform() {
      if (!viewportEl || !stageEl) return;
      const maxX = Math.max(0, ((liveZoom - 1) * stageEl.clientWidth) / 2);
      const maxY = Math.max(0, ((liveZoom - 1) * stageEl.clientHeight) / 2);
      livePanX = Math.max(-maxX, Math.min(maxX, livePanX));
      livePanY = Math.max(-maxY, Math.min(maxY, livePanY));
      if (liveZoom <= 1.01) {
        liveZoom = 1;
        livePanX = 0;
        livePanY = 0;
      }
      viewportEl.style.transform = `translate(${livePanX}px, ${livePanY}px) scale(${liveZoom}) rotate(${liveRotDeg}deg)`;
      if (zoomResetBtn) {
        zoomResetBtn.textContent = `${liveZoom.toFixed(1)}x`;
        zoomResetBtn.classList.toggle("active", liveZoom > 1.01);
      }
    }

    function setZoom(next) {
      liveZoom = Math.max(1, Math.min(4, Math.round(next * 10) / 10));
      applyLiveTransform();
    }

    function triggerQuickSnap() {
      if (!cameraStatus.online) return toast("La telecamera è offline");
      rt.send({ type: "cmd", action: "snapshot" });
      if (flashFxEl) {
        flashFxEl.classList.add("show");
        setTimeout(() => flashFxEl.classList.remove("show"), 80);
      }
      toast("📸 Foto salvata negli Eventi!");
    }

    function setFullscreen(enable) {
      liveFullscreen = enable;
      stageEl.classList.toggle("is-fullscreen", enable);
      document.body.style.overflow = enable ? "hidden" : "";
      if (fsBtn) fsBtn.textContent = enable ? "✕" : "⛶";
      if (enable) {
        try {
          if (stageEl.requestFullscreen) stageEl.requestFullscreen().catch(() => {});
        } catch {}
      } else {
        try {
          if (document.fullscreenElement && document.exitFullscreen) {
            document.exitFullscreen().catch(() => {});
          }
        } catch {}
      }
      setTimeout(applyLiveTransform, 60);
    }

    document.onfullscreenchange = () => {
      if (!document.fullscreenElement && liveFullscreen && stageEl.isConnected) {
        liveFullscreen = false;
        stageEl.classList.remove("is-fullscreen");
        document.body.style.overflow = "";
        if (fsBtn) fsBtn.textContent = "⛶";
        applyLiveTransform();
      }
    };

    // Toolbar buttons (stop propagation so tapping buttons doesn't trigger drag/double-tap)
    const toolbar = contentEl.querySelector("#live-toolbar");
    toolbar.addEventListener("pointerdown", (e) => e.stopPropagation());
    toolbar.addEventListener("touchstart", (e) => e.stopPropagation(), { passive: true });

    contentEl.querySelector("#btn-zoom-in").onclick = () => setZoom(liveZoom + 0.5);
    contentEl.querySelector("#btn-zoom-out").onclick = () => setZoom(liveZoom - 0.5);
    zoomResetBtn.onclick = () => {
      liveZoom = 1;
      livePanX = 0;
      livePanY = 0;
      applyLiveTransform();
    };
    contentEl.querySelector("#btn-quick-snap").onclick = triggerQuickSnap;
    contentEl.querySelector("#btn-live-rotate").onclick = () => {
      liveRotDeg = (liveRotDeg + 90) % 360;
      localStorage.setItem("hs_live_rot", String(liveRotDeg));
      applyLiveTransform();
      toast(`Rotazione video: ${liveRotDeg}°`);
    };
    fsBtn.onclick = () => setFullscreen(!liveFullscreen);
    contentEl.querySelector("#btn-fs-talk").onclick = () => toggleTalk();
    contentEl.querySelector("#btn-fs-torch").onclick = () =>
      rt.send({ type: "cmd", action: "torch", value: !cameraStatus.torchOn });

    // Mouse wheel zoom (PC)
    stageEl.addEventListener(
      "wheel",
      (e) => {
        e.preventDefault();
        setZoom(liveZoom + (e.deltaY < 0 ? 0.3 : -0.3));
      },
      { passive: false }
    );

    // Touch pinch-to-zoom + 1-finger pan + double-tap zoom
    let pinchStartDist = 0;
    let pinchStartZoom = 1;
    let dragActive = false;
    let dragStartX = 0;
    let dragStartY = 0;
    let panStartX = 0;
    let panStartY = 0;
    let lastTapAt = 0;

    stageEl.addEventListener(
      "touchstart",
      (e) => {
        if (e.touches.length === 2) {
          dragActive = false;
          const dx = e.touches[0].clientX - e.touches[1].clientX;
          const dy = e.touches[0].clientY - e.touches[1].clientY;
          pinchStartDist = Math.hypot(dx, dy);
          pinchStartZoom = liveZoom;
        } else if (e.touches.length === 1) {
          const now = Date.now();
          if (now - lastTapAt < 280) {
            setZoom(liveZoom > 1.2 ? 1 : 2.5);
            lastTapAt = 0;
            return;
          }
          lastTapAt = now;
          if (liveZoom > 1.01) {
            dragActive = true;
            dragStartX = e.touches[0].clientX;
            dragStartY = e.touches[0].clientY;
            panStartX = livePanX;
            panStartY = livePanY;
          }
        }
      },
      { passive: true }
    );

    stageEl.addEventListener(
      "touchmove",
      (e) => {
        if (e.touches.length === 2 && pinchStartDist > 0) {
          e.preventDefault();
          const dx = e.touches[0].clientX - e.touches[1].clientX;
          const dy = e.touches[0].clientY - e.touches[1].clientY;
          const dist = Math.hypot(dx, dy);
          setZoom(pinchStartZoom * (dist / pinchStartDist));
        } else if (e.touches.length === 1 && dragActive) {
          e.preventDefault();
          livePanX = panStartX + (e.touches[0].clientX - dragStartX);
          livePanY = panStartY + (e.touches[0].clientY - dragStartY);
          applyLiveTransform();
        }
      },
      { passive: false }
    );

    stageEl.addEventListener("touchend", () => {
      dragActive = false;
      pinchStartDist = 0;
    });

    // Mouse drag pan when zoomed on PC
    stageEl.addEventListener("mousedown", (e) => {
      if (liveZoom <= 1.01) return;
      dragActive = true;
      dragStartX = e.clientX;
      dragStartY = e.clientY;
      panStartX = livePanX;
      panStartY = livePanY;
    });
    window.addEventListener("mousemove", (e) => {
      if (!dragActive || !stageEl.isConnected) return;
      livePanX = panStartX + (e.clientX - dragStartX);
      livePanY = panStartY + (e.clientY - dragStartY);
      applyLiveTransform();
    });
    window.addEventListener("mouseup", () => {
      dragActive = false;
    });

    contentEl.querySelector("#btn-live-toggle").onclick = () => {
      if (liveActive) {
        userStoppedLive = true;
        stopLive();
      } else {
        userStoppedLive = false;
        startLive();
      }
    };
    contentEl.querySelector("#btn-talk").onclick = () => toggleTalk();
    muteBtn.onclick = () => {
      liveMuted = !liveMuted;
      videoEl.muted = liveMuted;
      muteBtn.textContent = liveMuted ? "🔇 Audio Mutato" : "🔊 Audio Live";
    };
    contentEl.querySelector("#btn-remote-snap").onclick = triggerQuickSnap;
    contentEl.querySelector("#btn-remote-torch").onclick = () =>
      rt.send({ type: "cmd", action: "torch", value: !cameraStatus.torchOn });
    contentEl.querySelector("#btn-remote-siren").onclick = () =>
      rt.send({ type: "cmd", action: "siren", value: !cameraStatus.sirenOn });
    contentEl.querySelectorAll(".lens-pill").forEach((btn) => {
      btn.onclick = () => {
        if (!cameraStatus.online) return toast("Telecamera offline");
        rt.send({ type: "cmd", action: "set_lens", value: btn.dataset.lens });
        toast(`Cambio lente: ${btn.textContent.trim()}`);
      };
    });

    contentEl.querySelector("#btn-set-weather-city").onclick = async () => {
      const city = prompt("Inserisci la tua città (es. Milano, Roma, Napoli):");
      if (!city || !city.trim()) return;
      try {
        const geoRes = await fetch(
          `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(city.trim())}&count=1&language=it&format=json`
        );
        const geo = await geoRes.json();
        const best = geo?.results?.[0];
        if (!best) return toast("Città non trovata");
        localStorage.setItem(
          "hs_weather_loc",
          JSON.stringify({ lat: best.latitude, lon: best.longitude, city: best.name })
        );
        toast(`📍 Meteo impostato su ${best.name}`);
        await fetchOutdoorWeather(true);
      } catch (e) {
        toast(`Errore ricerca città: ${e.message}`);
      }
    };

    applyLiveTransform();
    updateLiveControlsState();
    fetchOutdoorWeather();
    maybeAutoStartLive();
  }

  function getDayMeta(ts) {
    const d = new Date(ts || Date.now());
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    const today = new Date();
    const yesterday = new Date(Date.now() - 86400000);
    const sameDay = (a, b) =>
      a.getFullYear() === b.getFullYear() &&
      a.getMonth() === b.getMonth() &&
      a.getDate() === b.getDate();

    const dateText = d.toLocaleDateString("it-IT", {
      weekday: "long",
      day: "2-digit",
      month: "long",
    });
    let prefix = "";
    if (sameDay(d, today)) prefix = "Oggi • ";
    else if (sameDay(d, yesterday)) prefix = "Ieri • ";
    return { key, label: `${prefix}${dateText}` };
  }

  function renderEventsTab() {
    const filtered =
      eventFilter === "all" ? events : events.filter((e) => e.type === eventFilter);

    const badgeMap = {
      unknown: ["🚨 Sconosciuto", "badge-danger"],
      familiar: ["✅ Familiare", "badge-ok"],
      motion: ["👁️ Movimento", "badge-warn"],
      audio: ["🔊 Audio", "badge-info"],
      manual: ["📸 Manuale", "badge-dim"],
    };

    // Group events by local calendar day (newest day first)
    const groups = [];
    const groupMap = new Map();
    for (const ev of filtered) {
      const { key, label } = getDayMeta(ev.timestamp);
      if (!groupMap.has(key)) {
        const g = { key, label, items: [] };
        groupMap.set(key, g);
        groups.push(g);
      }
      groupMap.get(key).items.push(ev);
    }

    contentEl.innerHTML = `
      <div class="filter-row">
        <div class="filters">
          ${["all", "unknown", "familiar", "motion", "audio"]
            .map((f) => {
              const names = { all: "Tutti", unknown: "🚨 Sconosciuti", familiar: "✅ Familiari", motion: "👁️ Movimento", audio: "🔊 Audio" };
              return `<button class="chip ${eventFilter === f ? "active" : ""}" data-filter="${f}">${names[f]}</button>`;
            })
            .join("")}
        </div>
        ${events.length ? `<button class="btn btn-sm btn-danger" id="btn-clear-events">Svuota tutto</button>` : ""}
      </div>

      <div class="day-groups">
        ${
          groups.length === 0
            ? `<div class="empty-state">Nessun evento registrato per questo filtro.</div>`
            : groups
                .map((g) => {
                  const idsJson = encodeURIComponent(JSON.stringify(g.items.map((x) => x.id)));
                  const cardsHtml = g.items
                    .map((ev) => {
                      const [bText, bCls] = badgeMap[ev.type] || [ev.type, "badge-dim"];
                      const photo = ev.photoFile ? mediaUrl(ev.photoFile) : "";
                      const clip = ev.clipFile ? mediaUrl(ev.clipFile) : "";
                      const canPromote = Boolean(photo || Array.isArray(ev.faceDescriptor));
                      return `
                        <article class="card event-card">
                          <div class="event-top">
                            <span class="badge ${bCls}">${bText}</span>
                            <span class="event-time">${fmtTime(ev.timestamp)}</span>
                          </div>
                          <div class="event-label">${ev.label}</div>
                          ${photo ? `<img src="${photo}" class="event-photo" id="ev-img-${ev.id}" loading="lazy" alt="Istantanea" />` : ""}
                          ${
                            clip
                              ? `<video src="${clip}" class="event-video" controls playsinline preload="metadata"></video>`
                              : ""
                          }
                          <div class="event-actions">
                            ${canPromote ? `<button class="btn btn-sm btn-ok" data-promote="${ev.id}">✅ Salva come familiare</button>` : ""}
                            ${clip ? `<a class="btn btn-sm" href="${clip}" download>⬇️ Scarica Clip</a>` : ""}
                            <button class="btn btn-sm btn-ghost" data-del-ev="${ev.id}">🗑️ Elimina</button>
                          </div>
                        </article>
                      `;
                    })
                    .join("");

                  return `
                    <section class="day-group">
                      <div class="day-header">
                        <div class="day-title">
                          <strong>${g.label}</strong>
                          <span class="badge badge-dim">${g.items.length} ${g.items.length === 1 ? "evento" : "eventi"}</span>
                        </div>
                        <button class="btn btn-sm btn-danger" data-del-day="${idsJson}" data-day-label="${g.label}">
                          🗑️ Elimina tutto il giorno
                        </button>
                      </div>
                      <div class="events-list">${cardsHtml}</div>
                    </section>
                  `;
                })
                .join("")
        }
      </div>
    `;

    contentEl.querySelectorAll("[data-filter]").forEach((btn) => {
      btn.onclick = () => {
        eventFilter = btn.dataset.filter;
        renderEventsTab();
      };
    });

    const clearBtn = contentEl.querySelector("#btn-clear-events");
    if (clearBtn) {
      clearBtn.onclick = async () => {
        if (!confirm("Eliminare tutti gli eventi e i clip salvati?")) return;
        await api.clearEvents();
        toast("Cronologia svuotata");
      };
    }

    contentEl.querySelectorAll("[data-del-day]").forEach((btn) => {
      btn.onclick = async () => {
        const ids = JSON.parse(decodeURIComponent(btn.dataset.delDay));
        const dayLbl = btn.dataset.dayLabel || "questo giorno";
        if (!confirm(`Eliminare tutti i ${ids.length} eventi di "${dayLbl}"?`)) return;
        try {
          await api.deleteEventsBatch(ids);
          toast(`🗑️ Eliminati ${ids.length} eventi`);
        } catch (err) {
          toast(`Errore: ${err.message}`);
        }
      };
    });

    contentEl.querySelectorAll("[data-del-ev]").forEach((btn) => {
      btn.onclick = async () => {
        await api.deleteEvent(btn.dataset.delEv);
        toast("Evento eliminato");
      };
    });

    contentEl.querySelectorAll("[data-promote]").forEach((btn) => {
      btn.onclick = async () => {
        const ev = events.find((e) => e.id === btn.dataset.promote);
        if (!ev) return;
        const name = prompt("Come si chiama questa persona? (es. Maurizio)");
        if (!name || !name.trim()) return;
        const origText = btn.textContent;
        btn.disabled = true;
        btn.textContent = "⏳ Analisi volto AI...";
        try {
          let descriptor = ev.faceDescriptor;
          let avatarDataUrl = null;
          const imgEl = contentEl.querySelector(`#ev-img-${ev.id}`);
          if (imgEl && (!Array.isArray(descriptor) || !avatarDataUrl)) {
            await ensureFaceModels();
            if (!imgEl.complete) {
              await new Promise((res, rej) => {
                imgEl.onload = res;
                imgEl.onerror = rej;
              });
            }
            const extracted = await extractFaceFromImageElement(imgEl);
            if (!Array.isArray(descriptor)) descriptor = extracted.descriptor;
            avatarDataUrl = extracted.avatarDataUrl;
          }
          if (!Array.isArray(descriptor)) {
            throw new Error("Nessun volto rilevabile in questa foto");
          }
          await api.addFace({
            name: name.trim(),
            role: "Familiare",
            descriptor,
            avatarDataUrl,
          });
          toast(`✅ ${name.trim()} aggiunto ai volti familiari!`);
        } catch (err) {
          toast(`Errore: ${err.message}`);
        } finally {
          btn.disabled = false;
          btn.textContent = origText;
        }
      };
    });
  }

  function renderFacesTab() {
    contentEl.innerHTML = `
      <div class="card">
        <h3>Aggiungi Volto Familiare</h3>
        <p class="muted">Carica 1–3 foto frontali ben illuminate (o scattale con la fotocamera del telefono). Lo Xiaomi riconoscerà questa persona e non farà scattare l'allarme.</p>
        <div class="form-row">
          <input type="text" id="face-name" class="input" placeholder="Nome (es. Maurizio, Moglie...)" />
          <input type="text" id="face-role" class="input" placeholder="Ruolo (es. Familiare)" value="Familiare" />
        </div>
        <div class="form-row">
          <input type="file" id="face-files" accept="image/*" multiple class="input" />
          <button class="btn btn-primary" id="btn-add-face">➕ Analizza & Salva Volto</button>
        </div>
        <div class="muted" id="face-status"></div>
      </div>

      <div class="faces-grid">
        ${
          faces.length === 0
            ? `<div class="empty-state">Nessun volto familiare registrato. Tutti i volti rilevati attiveranno l'allarme "Sconosciuto".</div>`
            : faces
                .map((f) => {
                  const avatar = f.avatarFile ? mediaUrl(f.avatarFile) : "";
                  return `
                    <div class="card face-card">
                      <div class="face-left">
                        ${
                          avatar
                            ? `<img src="${avatar}" class="face-avatar" alt="${f.name}" />`
                            : `<div class="face-avatar face-placeholder">${f.name.slice(0, 2).toUpperCase()}</div>`
                        }
                        <div>
                          <div class="face-name">${f.name}</div>
                          <div class="muted">${f.role} • ${(f.descriptors || []).length} campioni AI</div>
                        </div>
                      </div>
                      <button class="btn btn-sm btn-danger" data-del-face="${f.id}">Rimuovi</button>
                    </div>
                  `;
                })
                .join("")
        }
      </div>
    `;

    const statusEl = contentEl.querySelector("#face-status");
    contentEl.querySelector("#btn-add-face").onclick = async () => {
      const name = contentEl.querySelector("#face-name").value.trim();
      const role = contentEl.querySelector("#face-role").value.trim() || "Familiare";
      const fileInput = contentEl.querySelector("#face-files");
      const files = Array.from(fileInput.files || []);
      if (!name) return toast("Inserisci il nome della persona");
      if (!files.length) return toast("Seleziona almeno una foto del volto");

      statusEl.textContent = "Caricamento modelli AI sul browser...";
      try {
        await ensureFaceModels((s) => (statusEl.textContent = s));
        const descriptors = [];
        let avatarDataUrl = null;

        for (let i = 0; i < files.length; i++) {
          statusEl.textContent = `Analisi foto ${i + 1}/${files.length}...`;
          const img = await loadImageFromFile(files[i]);
          const res = await extractFaceFromImageElement(img);
          descriptors.push(res.descriptor);
          if (!avatarDataUrl) avatarDataUrl = res.avatarDataUrl;
        }

        await api.addFace({ name, role, descriptors, avatarDataUrl });
        statusEl.textContent = "";
        toast(`✅ ${name} salvato (${descriptors.length} campioni)!`);
      } catch (err) {
        statusEl.textContent = `Errore: ${err.message}`;
        toast(err.message);
      }
    };

    contentEl.querySelectorAll("[data-del-face]").forEach((btn) => {
      btn.onclick = async () => {
        if (!confirm("Rimuovere questo volto familiare?")) return;
        await api.deleteFace(btn.dataset.delFace);
        toast("Volto rimosso");
      };
    });
  }

  function loadImageFromFile(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const img = new Image();
        img.onload = () => resolve(img);
        img.onerror = () => reject(new Error("Immagine non leggibile"));
        img.src = reader.result;
      };
      reader.onerror = () => reject(new Error("Errore lettura file"));
      reader.readAsDataURL(file);
    });
  }

  function renderConfigTab() {
    const zones = Array.isArray(config.zones) && config.zones.length === 24 ? [...config.zones] : Array(24).fill(true);

    contentEl.innerHTML = `
      <div class="card">
        <div class="card-head">
          <h3>Zone di Rilevamento (6×4)</h3>
          <button class="btn btn-sm" id="btn-refresh-zone-img">🔄 Aggiorna foto stanza</button>
        </div>
        <p class="muted">Tocca i riquadri per attivare (verde) o escludere (scuro) zone dall'allarme (es. escludi TV o finestra).</p>
        <div class="zone-editor">
          <img id="zone-preview-img" src="${zonePreviewImg || ""}" alt="" />
          <div class="zone-grid" id="zone-grid">
            ${zones
              .map(
                (on, idx) =>
                  `<button class="zone-cell ${on ? "on" : "off"}" data-z="${idx}"></button>`
              )
              .join("")}
          </div>
        </div>
      </div>

      <div class="card">
        <h3>AI, Movimento & Audio</h3>
        <label class="cfg-row">
          <span>Nome telecamera</span>
          <input type="text" id="cfg-cam-name" class="input input-sm" value="${config.cameraName || ""}" />
        </label>
        <label class="cfg-row">
          <span>Riconoscimento facciale AI</span>
          <input type="checkbox" id="cfg-face-en" ${config.faceRecognitionEnabled ? "checked" : ""} />
        </label>
        <label class="cfg-row">
          <span>Tolleranza riconoscimento volti (<strong id="lbl-face-th">${config.faceMatchThreshold}</strong>)</span>
          <input type="range" id="cfg-face-th" min="0.40" max="0.65" step="0.02" value="${config.faceMatchThreshold}" />
        </label>
        <label class="cfg-row">
          <span>Sensibilità movimento (<strong id="lbl-mot">${config.motionSensitivity}%</strong>)</span>
          <input type="range" id="cfg-mot" min="15" max="95" step="5" value="${config.motionSensitivity}" />
        </label>
        <label class="cfg-row">
          <span>Rilevamento suoni anomali (Audio)</span>
          <input type="checkbox" id="cfg-aud-en" ${config.audioEnabled ? "checked" : ""} />
        </label>
        <label class="cfg-row">
          <span>Soglia rumore audio (<strong id="lbl-aud">${config.audioThreshold}</strong>)</span>
          <input type="range" id="cfg-aud-th" min="25" max="95" step="5" value="${config.audioThreshold}" />
        </label>
        <label class="cfg-row">
          <span>Pausa tra notifiche / Cooldown (<strong id="lbl-cd">${config.cooldownSeconds}s</strong>)</span>
          <input type="range" id="cfg-cd" min="5" max="90" step="5" value="${config.cooldownSeconds}" />
        </label>
        <label class="cfg-row">
          <span>Durata clip video + audio (<strong id="lbl-clip">${config.clipDurationSeconds}s</strong>)</span>
          <input type="range" id="cfg-clip" min="4" max="20" step="1" value="${config.clipDurationSeconds}" />
        </label>
        <label class="cfg-row">
          <span>Qualità video</span>
          <select id="cfg-qual" class="input input-sm">
            <option value="720p" ${config.videoQuality === "720p" ? "selected" : ""}>720p (Consigliata, fresca)</option>
            <option value="1080p" ${config.videoQuality === "1080p" ? "selected" : ""}>1080p Full HD</option>
          </select>
        </label>
        <label class="cfg-row">
          <span>🚨 Sirena automatica su sconosciuto</span>
          <input type="checkbox" id="cfg-autosiren" ${config.autoSirenOnUnknown ? "checked" : ""} />
        </label>
        <label class="cfg-row">
          <span>🔦 Flash LED automatico su sconosciuto</span>
          <input type="checkbox" id="cfg-autoflash" ${config.autoFlashOnUnknown ? "checked" : ""} />
        </label>
      </div>

      <div class="card">
        <h3>Programmazione Oraria Automatica</h3>
        <label class="cfg-row">
          <span>Attiva armo/disarmo automatico</span>
          <input type="checkbox" id="cfg-sched-en" ${config.schedule?.enabled ? "checked" : ""} />
        </label>
        <div class="form-row">
          <label class="field">Arma alle <input type="time" id="cfg-sched-arm" class="input" value="${config.schedule?.armTime || "23:00"}" /></label>
          <label class="field">Disarma alle <input type="time" id="cfg-sched-disarm" class="input" value="${config.schedule?.disarmTime || "07:00"}" /></label>
        </div>
        <button class="btn btn-primary" id="btn-save-config" style="width:100%;margin-top:10px;">💾 Salva tutta la configurazione</button>
      </div>

      <div class="card">
        <h3>Notifiche Push & Sicurezza</h3>
        <div class="form-row">
          <button class="btn btn-ok" id="btn-enable-push">🔔 Attiva Notifiche Push qui</button>
        </div>

        ${
          googleEnabled
            ? `
              <div style="margin-top:16px;padding-top:14px;border-top:1px solid var(--border);">
                <h4 style="margin-bottom:6px;">🔐 Account Google Autorizzati (Whitelist)</h4>
                <p class="muted" style="margin-bottom:10px;">Solo queste email Google possono aprire il Controller (aggiungi qui la mail di tua moglie).</p>
                <div id="allowed-emails-list" style="display:flex;flex-wrap:wrap;gap:6px;margin-bottom:10px;">
                  ${allowedEmails
                    .map((em) => {
                      const isMe = currentUser?.email?.toLowerCase() === em.toLowerCase();
                      return `
                        <span class="chip active" style="display:inline-flex;align-items:center;gap:6px;cursor:default;">
                          ${em}${isMe ? " (tu)" : ""}
                          ${isMe ? "" : `<button type="button" data-del-email="${em}" style="background:none;border:none;color:#031522;font-weight:800;cursor:pointer;padding:0 2px;">✕</button>`}
                        </span>
                      `;
                    })
                    .join("")}
                </div>
                <div class="form-row">
                  <input type="email" id="new-allowed-email" class="input" placeholder="es. moglie@gmail.com" />
                  <button class="btn btn-primary" id="btn-add-email">➕ Autorizza email</button>
                </div>
              </div>
            `
            : ""
        }

        <div style="margin-top:16px;padding-top:14px;border-top:1px solid var(--border);">
          <h4 style="margin-bottom:6px;">📷 Chiave / PIN Telecamera Xiaomi</h4>
          <p class="muted" style="margin-bottom:8px;">Usata solo dall'app Xiaomi per connettersi al server (non permette di aprire il Controller).</p>
          <div class="form-row">
            <input type="password" id="pin-old" class="input" placeholder="Chiave attuale (default 1234)" />
            <input type="text" id="pin-new" class="input" placeholder="Nuova chiave (min 4 caratteri)" />
            <button class="btn" id="btn-change-pin">🔐 Aggiorna Chiave</button>
          </div>
        </div>
      </div>
    `;

    if (cameraStatus.online && !zonePreviewImg) {
      rt.send({ type: "cmd", action: "zone_preview" });
    }

    contentEl.querySelector("#btn-refresh-zone-img").onclick = () => {
      rt.send({ type: "cmd", action: "zone_preview" });
      toast("Richiesta anteprima alla telecamera...");
    };

    contentEl.querySelectorAll(".zone-cell").forEach((cell) => {
      cell.onclick = () => {
        const idx = Number(cell.dataset.z);
        zones[idx] = !zones[idx];
        cell.classList.toggle("on", zones[idx]);
        cell.classList.toggle("off", !zones[idx]);
      };
    });

    const bindRange = (id, lblId, suffix = "") => {
      const inp = contentEl.querySelector(`#${id}`);
      const lbl = contentEl.querySelector(`#${lblId}`);
      inp.oninput = () => (lbl.textContent = `${inp.value}${suffix}`);
    };
    bindRange("cfg-face-th", "lbl-face-th");
    bindRange("cfg-mot", "lbl-mot", "%");
    bindRange("cfg-aud-th", "lbl-aud");
    bindRange("cfg-cd", "lbl-cd", "s");
    bindRange("cfg-clip", "lbl-clip", "s");

    contentEl.querySelector("#btn-save-config").onclick = async () => {
      try {
        await api.updateConfig({
          cameraName: contentEl.querySelector("#cfg-cam-name").value.trim() || "Salotto",
          faceRecognitionEnabled: contentEl.querySelector("#cfg-face-en").checked,
          faceMatchThreshold: Number(contentEl.querySelector("#cfg-face-th").value),
          motionSensitivity: Number(contentEl.querySelector("#cfg-mot").value),
          audioEnabled: contentEl.querySelector("#cfg-aud-en").checked,
          audioThreshold: Number(contentEl.querySelector("#cfg-aud-th").value),
          cooldownSeconds: Number(contentEl.querySelector("#cfg-cd").value),
          clipDurationSeconds: Number(contentEl.querySelector("#cfg-clip").value),
          videoQuality: contentEl.querySelector("#cfg-qual").value,
          autoSirenOnUnknown: contentEl.querySelector("#cfg-autosiren").checked,
          autoFlashOnUnknown: contentEl.querySelector("#cfg-autoflash").checked,
          zones,
          schedule: {
            enabled: contentEl.querySelector("#cfg-sched-en").checked,
            armTime: contentEl.querySelector("#cfg-sched-arm").value,
            disarmTime: contentEl.querySelector("#cfg-sched-disarm").value,
            targetMode: "night",
          },
        });
        toast("✅ Configurazione salvata e inviata allo Xiaomi!");
      } catch (err) {
        toast(`Errore: ${err.message}`);
      }
    };

    contentEl.querySelector("#btn-enable-push").onclick = async () => {
      try {
        if (!("Notification" in window) || !("serviceWorker" in navigator)) {
          return toast("Su iPhone aggiungi prima la PWA alla schermata Home");
        }
        const perm = await Notification.requestPermission();
        if (perm !== "granted") return toast("Permesso notifiche negato");
        const reg = await navigator.serviceWorker.ready;
        const sub = await reg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: urlBase64ToUint8Array(vapidPublicKey),
        });
        await api.subscribePush(sub.toJSON());
        toast("🔔 Notifiche Push attivate su questo dispositivo!");
      } catch (err) {
        toast(`Push non attivo: ${err.message}`);
      }
    };

    const addEmailBtn = contentEl.querySelector("#btn-add-email");
    if (addEmailBtn) {
      addEmailBtn.onclick = async () => {
        const inp = contentEl.querySelector("#new-allowed-email");
        const email = inp.value.trim().toLowerCase();
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
          return toast("Inserisci un indirizzo Gmail valido");
        }
        try {
          const res = await api.updateAllowedEmails([...allowedEmails, email]);
          allowedEmails = res.allowedEmails || allowedEmails;
          toast(`✅ ${email} autorizzata!`);
          renderConfigTab();
        } catch (err) {
          toast(err.message);
        }
      };
    }

    contentEl.querySelectorAll("[data-del-email]").forEach((btn) => {
      btn.onclick = async () => {
        const target = btn.dataset.delEmail;
        if (!confirm(`Rimuovere l'accesso a ${target}?`)) return;
        try {
          const next = allowedEmails.filter((e) => e.toLowerCase() !== target.toLowerCase());
          const res = await api.updateAllowedEmails(next);
          allowedEmails = res.allowedEmails || next;
          toast(`Accesso rimosso per ${target}`);
          renderConfigTab();
        } catch (err) {
          toast(err.message);
        }
      };
    });

    contentEl.querySelector("#btn-change-pin").onclick = async () => {
      const oldPin = contentEl.querySelector("#pin-old").value;
      const newPin = contentEl.querySelector("#pin-new").value;
      try {
        await api.changePin(oldPin, newPin);
        contentEl.querySelector("#pin-old").value = "";
        contentEl.querySelector("#pin-new").value = "";
        toast("🔐 Chiave telecamera aggiornata! Aggiornala anche nell'app Xiaomi.");
      } catch (err) {
        toast(err.message);
      }
    };
  }

  function cleanup() {
    document.body.style.overflow = "";
    document.removeEventListener("pointerdown", unlockAudio);
    navigator.serviceWorker?.removeEventListener?.("message", onSwMessage);
    stopLive();
    rt.close();
  }

  renderHeader();
  renderModeBar();
  renderTab();
  return cleanup;
}
