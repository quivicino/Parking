/*
 * Qui Utile – interfaccia: mappa, posizione, caricamento dati, elenco.
 */
(function () {
  "use strict";
  const cfg = window.QU_CONFIG;
  const $ = (id) => document.getElementById(id);
  const leggiPref = (k, d) => { try { return localStorage.getItem("quiutile." + k) || d; } catch (e) { return d; } };
  const salvaPref = (k, v) => { try { localStorage.setItem("quiutile." + k, v); } catch (e) { /* ignora */ } };
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  const stato = { gps: null, centro: null, raggio: cfg.raggioMetri, voci: [], seguiGps: true, caricato: false };

  // ---------- Mappa ----------
  const mappa = L.map("mappa", { zoomControl: false });
  const [zs, zw, zn, ze] = cfg.zonaIniziale;
  mappa.fitBounds([[zs, zw], [zn, ze]]);
  const ESRI = "https://server.arcgisonline.com/ArcGIS/rest/services/";
  const sfondi = {
    stradale: L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
      maxZoom: 19, attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>'
    }),
    satellite: L.layerGroup([
      L.tileLayer(ESRI + "World_Imagery/MapServer/tile/{z}/{y}/{x}", {
        maxZoom: 19, attribution: "Immagini: Esri, Vantor, Earthstar Geographics, GIS User Community · Strade: Esri, HERE, Garmin, © OpenStreetMap"
      }),
      L.tileLayer(ESRI + "Reference/World_Transportation/MapServer/tile/{z}/{y}/{x}", { maxZoom: 19, opacity: .8 }),
      L.tileLayer(ESRI + "Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}", { maxZoom: 19 })
    ])
  };
  function impostaSfondo(nome) {
    if (!sfondi[nome]) nome = "stradale";
    Object.values(sfondi).forEach((l) => l.remove());
    sfondi[nome].addTo(mappa);
    $("mappa").classList.toggle("satellite", nome === "satellite");
    $("sfondo").value = nome;
    salvaPref("sfondo", nome);
  }
  impostaSfondo(leggiPref("sfondo", "stradale"));
  $("sfondo").addEventListener("change", (e) => impostaSfondo(e.target.value));

  const livelli = { raggio: L.layerGroup().addTo(mappa), voci: L.layerGroup().addTo(mappa), io: L.layerGroup().addTo(mappa) };
  // Da lontano i segnaposto diventano puntini, per non coprirsi a vicenda
  const aggiornaZoom = () => $("mappa").classList.toggle("lontano", mappa.getZoom() < 14);
  mappa.on("zoomend", aggiornaZoom);
  mappa.on("dragstart", () => { stato.seguiGps = false; });

  // ---------- Messaggi ----------
  let timerToast;
  function toast(testo) {
    $("toast").textContent = testo;
    $("toast").hidden = false;
    clearTimeout(timerToast);
    timerToast = setTimeout(() => { $("toast").hidden = true; }, 4000);
  }
  function messaggio(testo, avviso) {
    $("stato").textContent = testo;
    $("stato").classList.toggle("errore", !!avviso);
    if (avviso && $("pannello").hidden) toast(testo);
  }

  // ---------- Dati ----------
  async function fetchJson(url, opts, ms, segnale) {
    const ctrl = new AbortController();
    const annulla = () => ctrl.abort();
    const t = setTimeout(annulla, ms);
    if (segnale) segnale.addEventListener("abort", annulla);
    try {
      const r = await fetch(url, { ...opts, signal: ctrl.signal });
      if (!r.ok) throw new Error("HTTP " + r.status);
      return await r.json();
    } finally {
      clearTimeout(t);
      if (segnale) segnale.removeEventListener("abort", annulla);
    }
  }

  // 1. Dati salvati nel sito (Lombardia)
  const fileRegione = new Map();
  async function dalSito(lat, lon) {
    const reg = cfg.regioni.find(({ bbox: [s, w, n, e] }) => lat >= s && lat <= n && lon >= w && lon <= e);
    if (!reg) return null;
    if (!fileRegione.has(reg.file)) {
      const p = fetchJson(reg.file, {}, 20000);
      fileRegione.set(reg.file, p);
      p.catch(() => fileRegione.delete(reg.file));
    }
    const json = await fileRegione.get(reg.file);
    if (!Array.isArray(json.elements)) throw new Error("File della regione non valido");
    return { json, data: json.aggiornato };
  }

  // 2. OpenStreetMap in diretta. Il server che ha risposto l'ultima volta parte per primo; il successivo
  //    parte dopo 4 secondi, o subito se quello prima dà errore. Vince la prima risposta valida.
  function daOverpass(lat, lon, raggio) {
    const ultimo = leggiPref("overpass", "");
    const lista = cfg.overpass.slice().sort((a, b) => (b === ultimo) - (a === ultimo));
    const corpo = "data=" + encodeURIComponent(QU.queryOverpass(lat, lon, raggio));
    const fine = new AbortController();
    return new Promise((ok, ko) => {
      let prossimo = 0, inCorso = 0, timer, finito = false;
      const avvia = () => {
        clearTimeout(timer);
        if (finito || prossimo >= lista.length) return;
        const url = lista[prossimo++];
        inCorso++;
        fetchJson(url, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: corpo }, 25000, fine.signal)
          .then((json) => {
            // Un server sovraccarico può rispondere "200 OK" con un errore in "remark"
            if (!Array.isArray(json.elements) || /error|timed out|out of memory|rate/i.test(json.remark || "")) throw new Error(json.remark || "Risposta non valida");
            if (finito) return;
            finito = true;
            clearTimeout(timer);
            fine.abort();
            salvaPref("overpass", url);
            ok(json);
          }).catch((e) => {
            inCorso--;
            if (finito) return;
            console.warn("Overpass", url, e && e.message);
            if (prossimo < lista.length) avvia();
            else if (!inCorso) { finito = true; ko(e); }
          });
        if (prossimo < lista.length) timer = setTimeout(avvia, 4000);
      };
      avvia();
    });
  }

  // 3. Copia sul telefono delle ultime zone viste, per quando manca la rete
  function leggiRiserva() { try { return JSON.parse(leggiPref("riserva", "[]")); } catch (e) { return []; } }
  function salvaRiserva(lat, lon, raggio, json) {
    const lista = leggiRiserva().filter((x) => QU.distanza(x.lat, x.lon, lat, lon) > 300 || x.raggio > raggio).slice(0, 7);
    lista.unshift({ lat, lon, raggio, t: Date.now(), elements: json.elements });
    salvaPref("riserva", JSON.stringify(lista));
  }
  function daRiserva(lat, lon, raggio) {
    // solo una zona salvata che copre almeno metà della ricerca
    const z = leggiRiserva().find((x) => QU.distanza(x.lat, x.lon, lat, lon) < x.raggio - raggio / 2);
    return z ? { json: { elements: z.elements }, data: z.t } : null;
  }

  async function scarica(lat, lon, raggio) {
    try {
      const s = await dalSito(lat, lon);
      if (s) return { json: s.json, nota: "dati del " + giorno(s.data) };
    } catch (e) { console.warn("Dati del sito non disponibili", e && e.message); }
    try {
      const json = await daOverpass(lat, lon, raggio + 150);
      salvaRiserva(lat, lon, raggio + 150, json);
      return { json, nota: "dati in diretta" };
    } catch (e) {
      const r = daRiserva(lat, lon, raggio);
      if (r) return { json: r.json, nota: "OpenStreetMap non risponde, mostro la copia del " + giorno(r.data), avviso: true };
      throw e;
    }
  }
  const giorno = (t) => new Date(t).toLocaleDateString("it-IT", { day: "numeric", month: "long" });

  let giro = 0;
  async function carica() {
    if (!stato.centro) return;
    const mio = ++giro;   // se parte una ricerca nuova, quella vecchia non aggiorna più la schermata
    const { lat, lon, daGps } = stato.centro, raggio = stato.raggio;
    $("btn-aggiorna").classList.add("gira");
    messaggio("Cerco entro " + QU.formattaDistanza(raggio) + "…");
    disegnaRaggio();
    try {
      const { json, nota, avviso } = await scarica(lat, lon, raggio);
      if (mio !== giro) return;
      stato.voci = QU.analizza(json, lat, lon, raggio);
      stato.caricato = true;
      render();
      messaggio(`Entro ${QU.formattaDistanza(raggio)} ${daGps ? "dalla tua posizione" : "dal punto cercato"} · ${nota}`, avviso);
      if (!stato.voci.length) toast("Non risulta niente entro " + QU.formattaDistanza(raggio) + ". Prova ad allargare il raggio.");
    } catch (e) {
      if (mio !== giro) return;
      stato.voci = [];
      stato.caricato = false;
      render();
      messaggio("OpenStreetMap non risponde. Riprova tra poco con il pulsante Aggiorna.", true);
    } finally {
      if (mio === giro) $("btn-aggiorna").classList.remove("gira");
    }
  }

  // ---------- Schermata ----------
  const CATEGORIE = {
    bancomat: { nome: "Bancomat", nessuno: "Nessun bancomat", segno: "€" },
    bagno: { nome: "Bagno", nessuno: "Nessun bagno", segno: "WC" },
    acqua: { nome: "Fontanella", nessuno: "Nessuna fontanella", segno: '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path d="M12 2.5S5 10.6 5 15a7 7 0 0 0 14 0c0-4.4-7-12.5-7-12.5Z" fill="currentColor"/></svg>' }
  };
  const visibili = () => stato.voci.filter((v) => $("c-" + v.categoria).checked &&
    (v.categoria !== "bancomat" || !$("f-versamento").checked || QU.versa(v)) && (!$("f-rotelle").checked || QU.accessibile(v)));

  function linkNavigatore(v) {
    const dove = v.lat.toFixed(6) + "," + v.lon.toFixed(6);
    return $("navigatore").value === "apple"
      ? `https://maps.apple.com/?daddr=${dove}&dirflg=w`
      : `https://www.google.com/maps/dir/?api=1&destination=${dove}&travelmode=walking`;
  }
  const valore = (t) => t === QU.NON_INDICATO ? `<span class="manca">${t}</span>` : esc(t);

  function riquadro(v) {
    return `<div class="pop"><h3>${esc(QU.titolo(v))}</h3>
      ${QU.sottotitolo(v) === QU.titolo(v) ? "" : `<p>${esc(QU.sottotitolo(v))}</p>`}
      <dl>${QU.dettagli(v).map(([nome, t]) => `<dt>${nome}</dt><dd>${valore(t)}</dd>`).join("")}</dl>
      <p>${QU.formattaDistanza(v.distanza)} · ${QU.minutiAPiedi(v.distanza)} min a piedi</p>
      <a class="pop-vai" href="${esc(linkNavigatore(v))}" target="_blank" rel="noopener">Portami qui</a>
      <p class="fonte"><a href="https://www.openstreetmap.org/${esc(v.id)}" target="_blank" rel="noopener">Vedi su OpenStreetMap</a></p></div>`;
  }

  // Riquadri: al massimo il 70% della larghezza dello schermo, bordi compresi (30 px tra margini interni e arrotondamenti)
  const OPZ_POPUP = {
    get maxWidth() { return Math.min(360, Math.floor(window.innerWidth * 0.7) - 30); },
    get minWidth() { return Math.min(230, Math.floor(window.innerWidth * 0.7) - 30); },
    get maxHeight() { const z = zonaLibera(); return Math.max(120, Math.floor(z.bottom - z.top) - 60); },
    autoPan: false
  };

  let aperto = null;
  function apriRiquadro(v) {
    aperto = L.popup({ ...OPZ_POPUP, offset: [0, -8] }).setLatLng([v.lat, v.lon]).setContent(riquadro(v)).openOn(mappa);
  }

  function disegnaRaggio() {
    livelli.raggio.clearLayers();
    if (stato.centro) L.circle([stato.centro.lat, stato.centro.lon], { radius: stato.raggio, color: "#0000ff", weight: 1.5, dashArray: "6 6", fill: false, interactive: false }).addTo(livelli.raggio);
    if (stato.centro && !stato.centro.daGps) L.circleMarker([stato.centro.lat, stato.centro.lon], { radius: 7, color: "#fff", weight: 3, fillColor: "#d32f2f", fillOpacity: 1, interactive: false }).addTo(livelli.raggio);
  }

  function render() {
    const voci = visibili();
    livelli.voci.clearLayers();
    if (aperto) aperto.close();
    for (const v of voci) {
      L.marker([v.lat, v.lon], {
        icon: L.divIcon({ className: "mk-box", html: `<div class="mk ${v.categoria}">${CATEGORIE[v.categoria].segno}${v.quanti > 1 ? `<i>${v.quanti}</i>` : ""}</div>`, iconSize: [32, 32] }),
        title: QU.titolo(v), alt: CATEGORIE[v.categoria].nome + ": " + QU.titolo(v)
      }).on("click", () => apriRiquadro(v)).addTo(livelli.voci);
    }
    $("badge-elenco").hidden = !voci.length;
    $("badge-elenco").textContent = voci.length;

    const ol = $("lista");
    ol.replaceChildren();
    if (!voci.length) {
      const li = document.createElement("li");
      li.className = "vuoto";
      li.textContent = stato.voci.length ? "Niente con i filtri scelti: spesso il dato non è indicato. Togli un filtro o allarga il raggio."
        : stato.caricato ? "Qui non è segnato niente. Prova ad allargare il raggio." : "Ancora nessun dato da mostrare.";
      ol.append(li);
      return;
    }
    for (const v of voci) {
      const li = document.createElement("li");
      li.innerHTML = `<button type="button" class="voce">
        <span class="icona ${v.categoria}">${CATEGORIE[v.categoria].segno}</span>
        <span class="voce-testo"><b>${esc(QU.titolo(v))}</b>${QU.sottotitolo(v) === QU.titolo(v) ? "" : `<small>${esc(QU.sottotitolo(v))}</small>`}
          ${QU.dettagli(v).filter(([nome, t]) => nome !== "Banca" || t === QU.NON_INDICATO)
            .map(([nome, t]) => `<small>${nome}: ${valore(t)}</small>`).join("")}</span>
        <span class="voce-dist"><b>${QU.formattaDistanza(v.distanza)}</b><small>${QU.minutiAPiedi(v.distanza)} min</small></span></button>`;
      li.firstChild.addEventListener("click", () => { chiudiElenco(); mostra(v); });
      ol.append(li);
    }
  }

  function mostra(v) {
    stato.seguiGps = false;
    mappa.setView([v.lat, v.lon], Math.max(mappa.getZoom(), 17), { animate: false });
    apriRiquadro(v);
  }
  // I tre pulsanti in basso: il più vicino di ogni tipo
  for (const b of document.querySelectorAll("[data-vicino]")) {
    b.addEventListener("click", () => {
      const c = CATEGORIE[b.dataset.vicino];
      if (!stato.caricato) { toast(stato.centro ? "I dati non sono ancora arrivati." : "Serve la tua posizione, oppure cerca un indirizzo."); return; }
      const v = visibili().find((x) => x.categoria === b.dataset.vicino);
      if (v) mostra(v);
      else toast(c.nessuno + " entro " + QU.formattaDistanza(stato.raggio) + ($("filtri-num").hidden ? ". Prova ad allargare il raggio." : " con i filtri scelti."));
    });
  }

  // ---------- Riquadri mai sopra i pulsanti (come Qui Parking) ----------
  // Quando un riquadro si apre, o finisce sotto un pulsante, la mappa si sposta e lo lascia nella zona libera.
  function zonaLibera() {
    const m = mappa.getContainer().getBoundingClientRect();
    return {
      top: m.top + 10, left: m.left + 10,
      right: document.querySelector(".fab-col").getBoundingClientRect().left - 8,
      bottom: document.querySelector(".fab-azioni").getBoundingClientRect().top - 10
    };
  }
  let inAttesa = 0;
  function liberaRiquadro() {   // al prossimo disegno e una volta sola: spostare la mappa fa ripartire il controllo
    cancelAnimationFrame(inAttesa);
    inAttesa = requestAnimationFrame(spostaMappa);
  }
  function spostaMappa() {
    const el = aperto && aperto.isOpen() && aperto.getElement();
    if (!el) return;
    const r = el.getBoundingClientRect(), z = zonaLibera();
    let dx = 0, dy = 0;
    if (r.right > z.right) dx = r.right - z.right;
    if (r.left - dx < z.left) dx = r.left - z.left;
    if (r.bottom > z.bottom) dy = r.bottom - z.bottom;
    if (r.top - dy < z.top) dy = r.top - z.top;
    if (Math.abs(dx) < 2 && Math.abs(dy) < 2) return;
    stato.seguiGps = false;
    mappa.panBy([Math.round(dx), Math.round(dy)], { duration: 0.25 });
  }
  mappa.on("popupopen", liberaRiquadro);
  mappa.on("moveend", liberaRiquadro);
  window.addEventListener("resize", () => {
    if (!aperto || !aperto.isOpen()) return;
    mappa.invalidateSize({ pan: false });
    L.setOptions(aperto, { ...OPZ_POPUP });
    aperto.update();
    liberaRiquadro();
  });

  // ---------- Posizione ----------
  function impostaCentro(lat, lon, daGps) {
    const p = stato.centro;
    const cambiato = !p || p.daGps !== daGps || QU.distanza(p.lat, p.lon, lat, lon) > cfg.ricaricaDopoMetri;
    if (!cambiato) return;
    stato.centro = { lat, lon, daGps };
    inquadra();
    carica();
  }
  function inquadra() {
    mappa.closePopup();
    mappa.fitBounds(L.latLng(stato.centro.lat, stato.centro.lon).toBounds(stato.raggio * 2.1), { animate: false });
  }
  let marcatoreIo, cerchioIo;
  function suPosizione(p) {
    const { latitude: lat, longitude: lon, accuracy: acc } = p.coords;
    stato.gps = { lat, lon };
    if (!marcatoreIo) {
      marcatoreIo = L.marker([lat, lon], { icon: L.divIcon({ className: "", html: '<div class="io-box"><div class="io-cono" hidden></div><div class="io"></div></div>', iconSize: [22, 22] }), zIndexOffset: 1000, interactive: false }).addTo(livelli.io);
      cerchioIo = L.circle([lat, lon], { radius: acc, color: "#2f7cf6", weight: 0, fillOpacity: .12, interactive: false }).addTo(livelli.io);
    } else {
      marcatoreIo.setLatLng([lat, lon]);
      cerchioIo.setLatLng([lat, lon]).setRadius(acc);
    }
    if (window.QuiBussola) QuiBussola.gps(p.coords);
    if (stato.seguiGps) impostaCentro(lat, lon, true);
  }
  function erroreGps(e) {
    if (stato.gps || stato.centro) return;
    messaggio(e.code === 1 ? "Posizione non autorizzata. Consentila oppure cerca un indirizzo." : "Posizione non disponibile. Cerca un indirizzo qui sopra.", true);
  }
  let guardia = null;
  function avviaGps() {
    if (!navigator.geolocation) { erroreGps({ code: 2 }); return; }
    if (guardia !== null) navigator.geolocation.clearWatch(guardia);
    guardia = navigator.geolocation.watchPosition(suPosizione, erroreGps, { enableHighAccuracy: true, maximumAge: 10000, timeout: 20000 });
  }
  $("btn-centra").addEventListener("click", () => {
    stato.seguiGps = true;
    if (!stato.gps) { toast("Cerco la tua posizione…"); avviaGps(); return; }
    impostaCentro(stato.gps.lat, stato.gps.lon, true);
    inquadra();
  });
  $("btn-aggiorna").addEventListener("click", () => {
    if (stato.centro) carica(); else { toast("Cerco la tua posizione…"); avviaGps(); }
  });
  $("raggio").value = String(stato.raggio);
  $("raggio").addEventListener("change", (e) => {
    stato.raggio = +e.target.value;
    if (stato.centro) { inquadra(); carica(); }
  });

  // ---------- Cerca indirizzo ----------
  $("form-cerca").addEventListener("submit", async (e) => {
    e.preventDefault();
    const q = $("cerca-indirizzo").value.trim();
    if (!q) return;
    $("cerca-indirizzo").blur();
    try {
      // La Lombardia ha la precedenza, senza escludere il resto d'Italia
      const [primo] = await fetchJson("https://nominatim.openstreetmap.org/search?format=jsonv2&limit=1&accept-language=it&countrycodes=it" +
        `&viewbox=${zw},${zn},${ze},${zs}&q=` + encodeURIComponent(q), {}, 12000);
      if (!primo) { messaggio("Indirizzo non trovato. Prova ad aggiungere la città.", true); return; }
      stato.seguiGps = false;
      impostaCentro(+primo.lat, +primo.lon, false);
    } catch (err) {
      messaggio("Ricerca non riuscita. Controlla la connessione.", true);
    }
  });

  // ---------- Filtri, elenco, impostazioni ----------
  function apriFiltri(si) {
    $("filtri-lista").hidden = !si;
    $("btn-filtri").setAttribute("aria-expanded", String(si));
    if (si) mappa.closePopup();
  }
  $("btn-filtri").addEventListener("click", () => apriFiltri($("filtri-lista").hidden));
  document.addEventListener("pointerdown", (e) => { if (!$("filtri-menu").contains(e.target)) apriFiltri(false); });
  // Il numerino conta le scelte cambiate rispetto a quelle iniziali (tre tipi mostrati, nessun filtro)
  const scelte = [...document.querySelectorAll("#filtri-lista input")];
  function contaFiltri() {
    const n = scelte.filter((x) => x.checked !== x.defaultChecked).length;
    $("filtri-num").hidden = !n;
    $("filtri-num").textContent = n;
  }
  for (const x of scelte) {
    if (x.id.startsWith("c-")) x.checked = leggiPref(x.id, "1") === "1";
    x.addEventListener("change", () => {
      if (x.id.startsWith("c-")) salvaPref(x.id, x.checked ? "1" : "0");
      contaFiltri();
      render();
    });
  }
  contaFiltri();
  function apriElenco() {
    $("pannello").hidden = false;
    $("btn-elenco").setAttribute("aria-expanded", "true");
    $("btn-chiudi").focus();
  }
  function chiudiElenco() {
    $("pannello").hidden = true;
    $("btn-elenco").setAttribute("aria-expanded", "false");
    $("btn-elenco").focus({ preventScroll: true });
  }
  $("btn-elenco").addEventListener("click", apriElenco);
  $("btn-chiudi").addEventListener("click", chiudiElenco);
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    if (!$("filtri-lista").hidden) apriFiltri(false);
    else if (!$("pannello").hidden) chiudiElenco();
  });
  $("navigatore").value = leggiPref("navigatore", "google");
  $("navigatore").addEventListener("change", (e) => salvaPref("navigatore", e.target.value));
  $("versione").textContent = "Qui Utile · versione " + cfg.versione;

  aggiornaZoom();
  render();
  avviaGps();
  if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});
})();
