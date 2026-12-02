import { api, getToken, setToken } from "./api.js";
import { mountCameraNode } from "./camera-node.js";
import { mountController } from "./controller.js";

const root = document.getElementById("app");
let activeCleanup = null;
let cachedAuthInfo = null;

if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("/sw.js").catch(() => {});
}

window.addEventListener("hs:unauthorized", () => {
  cleanupActive();
  renderLogin();
});

function cleanupActive() {
  if (activeCleanup) {
    try { activeCleanup(); } catch {}
    activeCleanup = null;
  }
}

async function getAuthInfo() {
  if (cachedAuthInfo) return cachedAuthInfo;
  try {
    cachedAuthInfo = await api.authInfo();
  } catch {
    cachedAuthInfo = { googleEnabled: false, googleClientId: null };
  }
  return cachedAuthInfo;
}

function waitForGoogleGsi(timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    if (window.google?.accounts?.id) return resolve(window.google.accounts.id);
    const start = Date.now();
    const timer = setInterval(() => {
      if (window.google?.accounts?.id) {
        clearInterval(timer);
        resolve(window.google.accounts.id);
      } else if (Date.now() - start > timeoutMs) {
        clearInterval(timer);
        reject(new Error("Libreria Google Sign-In non caricata (controlla la connessione Internet)"));
      }
    }, 100);
  });
}

async function renderLogin(errorMsg = "") {
  cleanupActive();
  const authInfo = await getAuthInfo();

  if (authInfo.googleEnabled && authInfo.googleClientId) {
    root.innerHTML = `
      <div class="center-screen">
        <div class="card auth-card">
          <img src="/icons/icon.svg" class="auth-logo" alt="Home Sentinel" />
          <h1>Home Sentinel</h1>
          <p class="muted">Accesso privato riservato agli account Google autorizzati.</p>
          <div id="g-signin-wrap" style="display:flex;justify-content:center;margin:18px 0 10px;min-height:44px;">
            <span class="muted">Caricamento tasto Google...</span>
          </div>
          <div class="err-text" id="login-err">${errorMsg}</div>
        </div>
      </div>
    `;

    const errEl = root.querySelector("#login-err");
    const wrapEl = root.querySelector("#g-signin-wrap");

    try {
      const gsi = await waitForGoogleGsi();
      wrapEl.innerHTML = "";
      gsi.initialize({
        client_id: authInfo.googleClientId,
        callback: async (response) => {
          errEl.textContent = "";
          try {
            const { token } = await api.loginGoogle(response.credential);
            setToken(token);
            await startSession();
          } catch (err) {
            errEl.textContent = err.message || "Accesso Google negato";
          }
        },
      });
      gsi.renderButton(wrapEl, {
        theme: "filled_black",
        size: "large",
        shape: "pill",
        text: "signin_with",
        locale: "it",
        width: 280,
      });
    } catch (err) {
      wrapEl.innerHTML = "";
      errEl.textContent = err.message;
    }
    return;
  }

  root.innerHTML = `
    <div class="center-screen">
      <div class="card auth-card">
        <img src="/icons/icon.svg" class="auth-logo" alt="Home Sentinel" />
        <h1>Home Sentinel</h1>
        <p class="muted">Videosorveglianza AI privata (PIN iniziale: <code>1234</code>)</p>
        <form id="login-form" class="auth-form">
          <input type="password" id="pin-input" class="input input-lg" inputmode="numeric" placeholder="Inserisci PIN" autofocus required />
          <button type="submit" class="btn btn-primary btn-lg">Accedi</button>
          <div class="err-text" id="login-err">${errorMsg}</div>
        </form>
      </div>
    </div>
  `;

  root.querySelector("#login-form").onsubmit = async (e) => {
    e.preventDefault();
    const pin = root.querySelector("#pin-input").value.trim();
    const errEl = root.querySelector("#login-err");
    errEl.textContent = "";
    try {
      const { token } = await api.login(pin);
      setToken(token);
      await startSession();
    } catch (err) {
      errEl.textContent = err.message || "PIN errato";
    }
  };
}

function launchCamera(data) {
  cleanupActive();
  activeCleanup = mountCameraNode(root, data, async () => {
    location.hash = "#controller";
    const fresh = await api.bootstrap();
    launchController(fresh);
  });
}

function launchController(data) {
  cleanupActive();
  if (location.hash !== "#controller") {
    history.replaceState(null, "", "#controller");
  }
  activeCleanup = mountController(
    root,
    data,
    () => {},
    () => {
      setToken("");
      renderLogin();
    }
  );
}

async function startSession() {
  if (!getToken()) {
    renderLogin();
    return;
  }
  try {
    const data = await api.bootstrap();
    const h = location.hash.toLowerCase();
    if (h === "#camera") launchCamera(data);
    else launchController(data);
  } catch {
    setToken("");
    renderLogin();
  }
}

startSession();
