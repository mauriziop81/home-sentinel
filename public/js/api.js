const TOKEN_KEY = "hs_auth_token";

export function getToken() {
  return localStorage.getItem(TOKEN_KEY) || "";
}

export function setToken(t) {
  if (t) localStorage.setItem(TOKEN_KEY, t);
  else localStorage.removeItem(TOKEN_KEY);
}

export function mediaUrl(filename) {
  if (!filename) return "";
  return `/media/${encodeURIComponent(filename)}?token=${encodeURIComponent(getToken())}`;
}

async function req(url, options = {}) {
  const headers = {
    "Content-Type": "application/json",
    ...(options.headers || {}),
  };
  const token = getToken();
  if (token) headers.Authorization = `Bearer ${token}`;

  const res = await fetch(url, { ...options, headers });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401) {
      setToken("");
      window.dispatchEvent(new CustomEvent("hs:unauthorized"));
    }
    throw new Error(data.error || `HTTP ${res.status}`);
  }
  return data;
}

export const api = {
  authInfo: () => req("/api/auth/info"),
  loginGoogle: (credential) =>
    req("/api/auth/google", { method: "POST", body: JSON.stringify({ credential }) }),
  login: (pin) => req("/api/auth/login", { method: "POST", body: JSON.stringify({ pin }) }),
  logout: () => req("/api/auth/logout", { method: "POST" }),
  updateAllowedEmails: (emails) =>
    req("/api/auth/allowed-emails", { method: "PUT", body: JSON.stringify({ emails }) }),
  changePin: (currentPin, newPin) =>
    req("/api/auth/pin", { method: "PUT", body: JSON.stringify({ currentPin, newPin }) }),
  bootstrap: () => req("/api/bootstrap"),
  updateConfig: (patch) => req("/api/config", { method: "PUT", body: JSON.stringify(patch) }),
  addFace: (payload) => req("/api/faces", { method: "POST", body: JSON.stringify(payload) }),
  deleteFace: (id) => req(`/api/faces/${encodeURIComponent(id)}`, { method: "DELETE" }),
  postEvent: (payload) => req("/api/events", { method: "POST", body: JSON.stringify(payload) }),
  attachEventClip: (id, clipDataUrl) =>
    req(`/api/events/${encodeURIComponent(id)}/clip`, {
      method: "PATCH",
      body: JSON.stringify({ clipDataUrl }),
    }),
  deleteEvent: (id) => req(`/api/events/${encodeURIComponent(id)}`, { method: "DELETE" }),
  deleteEventsBatch: (ids) =>
    req("/api/events/delete-batch", { method: "POST", body: JSON.stringify({ ids }) }),
  clearEvents: () => req("/api/events", { method: "DELETE" }),
  subscribePush: (sub) =>
    req("/api/push/subscribe", { method: "POST", body: JSON.stringify(sub) }),
};

export function createRealtimeClient(role, handlers = {}) {
  let ws = null;
  let closed = false;
  let retryTimer = null;

  function connect() {
    if (closed) return;
    const token = getToken();
    if (!token) return;
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    const url = `${proto}//${location.host}/ws?role=${encodeURIComponent(role)}&token=${encodeURIComponent(token)}`;
    ws = new WebSocket(url);

    ws.onopen = () => {
      handlers.onOpen?.();
    };

    ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data);
        handlers.onMessage?.(msg);
      } catch {}
    };

    ws.onclose = (ev) => {
      handlers.onClose?.(ev);
      if (ev.code === 4001) {
        setToken("");
        window.dispatchEvent(new CustomEvent("hs:unauthorized"));
        return;
      }
      if (!closed) {
        clearTimeout(retryTimer);
        retryTimer = setTimeout(connect, 2500);
      }
    };

    ws.onerror = () => {
      try { ws.close(); } catch {}
    };
  }

  connect();

  return {
    send(payload) {
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify(payload));
        return true;
      }
      return false;
    },
    close() {
      closed = true;
      clearTimeout(retryTimer);
      try { ws?.close(); } catch {}
    },
  };
}
