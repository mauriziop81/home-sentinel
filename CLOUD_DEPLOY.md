# Home Sentinel — Guida al Deploy HTTPS per 4G/5G (Android + iPhone)

In locale (per i test immediati) **Home Sentinel** gira su `http://localhost:3443` (e via `adb reverse tcp:3443 tcp:3443` sullo Xiaomi 11T Pro in USB).

Quando vuoi usarlo **da fuori casa in 4G/5G** sul tuo Android e sull'iPhone di tua moglie **senza aprire nessuna porta sul router**, hai due strade gratuite e sicure in HTTPS:

---

## Opzione A (Più veloce — 3 minuti, 0 €): Deploy su Render / Fly.io / Railway
Questo progetto è un'unica app Node.js (`server/index.js` + `public/`) pronta per il deploy diretto:
1. Carica la cartella `home-sentinel` su un **repository GitHub privato**.
2. Collega il repository su **Render.com** (Web Service) o **Fly.io** (entrambi danno HTTPS automatico gratis con supporto WebSocket + WebRTC signaling + Web Push).
3. Comando avvio: `npm start` (porta letta automaticamente da `process.env.PORT`).
4. Apri l'URL HTTPS generato (es. `https://home-sentinel-xxx.onrender.com`):
   - **Sullo Xiaomi 11T Pro** (vicino alla TV): accedi col tuo PIN (cambialo subito nella scheda *Config*!) → scegli **Modalità Telecamera** → tocca **Schermo Nero**.
   - **Sul tuo Android e sull'iPhone di tua moglie:** apri lo stesso URL HTTPS → *Aggiungi a schermata Home* (installa come PWA) → accedi col PIN → scegli **Modalità Controller** → in **Config** tocca **Attiva Notifiche Push qui**!

*(Suggerimento sicurezza extra: puoi mettere davanti al tuo dominio **Cloudflare Access** gratuito per consentire l'accesso solo alle 2 email tue e di tua moglie ancora prima della schermata PIN).*

---

## Opzione B (Tutto in casa senza porte aperte): Cloudflare Tunnel
Se hai un mini-PC / Raspberry / PC acceso in casa e vuoi che foto e clip restino sul tuo disco di casa:
1. Esegui `node server/index.js` in casa.
2. Avvia un **Cloudflare Tunnel** (`cloudflared tunnel --url http://localhost:3443` oppure tunnel nominato su un tuo dominio): espone l'app solo in **HTTPS cifrato** senza aprire nessuna porta sul router e senza IP statico.
