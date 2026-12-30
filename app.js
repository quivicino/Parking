/*
 * Qui-Parking – interfaccia: mappa, posizione, caricamento dati, elenco.
 */
(function () {
  "use strict";
  const cfg = window.POSTOLIBERO_CONFIG;
  const $ = (id) => document.getElementById(id);

  const stato = {
    gps: null,          // ultima posizione GPS {lat, lon, acc}
    centro: null,       // punto della ricerca {lat, lon, daGps}
    raggio: cfg.raggioMetri || 1000,
    osm: [], reale: [], segn: [],
    filtri: new Set(),
    caricando: false,
    ultimaSegnalazione: 0,
    seguiGps: true
  };

  // ---------- Mappa ----------
  const mappa = L.map("mappa", { zoomControl: false, attributionControl: true })
    .setView([41.9, 12.5], 6);
  // Sfondo della mappa: stradale (OpenStreetMap) oppure satellite (Esri World Imagery)
  // con sopra i nomi di strade e località per orientarsi.
  const ESRI = "https://server.arcgisonline.com/ArcGIS/rest/services/";
  const sfondi = {
    stradale: L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
      maxZoom: 19,
      attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>'
    }),
    // Stessa cartina, ma ogni tessera è disegnata grande il doppio (si usa quella del livello di zoom
    // precedente): così i nomi delle vie si leggono meglio. L'immagine è un po' meno nitida.
    grande: L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
      maxZoom: 19, tileSize: 512, zoomOffset: -1,
      attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>'
    }),
    satellite: L.layerGroup([
      L.tileLayer(ESRI + "World_Imagery/MapServer/tile/{z}/{y}/{x}", {
        maxZoom: 19, maxNativeZoom: 19,
        attribution: "Immagini: Esri, Vantor, Earthstar Geographics, GIS User Community · Strade: Esri, HERE, Garmin, © OpenStreetMap"
      }),
      L.tileLayer(ESRI + "Reference/World_Transportation/MapServer/tile/{z}/{y}/{x}", { maxZoom: 19, opacity: .8 }),
      L.tileLayer(ESRI + "Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}", { maxZoom: 19 })
    ])
  };
  let sfondoAttivo = "stradale";
  try { const salvato = localStorage.getItem("postolibero.sfondo"); if (sfondi[salvato]) sfondoAttivo = salvato; } catch (e) { /* ignora */ }
  function impostaSfondo(nome) {
    Object.values(sfondi).forEach((l) => mappa.removeLayer(l));
    sfondoAttivo = sfondi[nome] ? nome : "stradale";
    sfondi[sfondoAttivo].addTo(mappa);
    document.getElementById("mappa").classList.toggle("satellite", sfondoAttivo === "satellite");
    try { localStorage.setItem("postolibero.sfondo", sfondoAttivo); } catch (e) { /* ignora */ }
  }
  impostaSfondo(sfondoAttivo);

  const livelli = {
    raggio: L.layerGroup().addTo(mappa),
    ztl: L.layerGroup().addTo(mappa),
    varchi: L.layerGroup(),
    strade: L.layerGroup().addTo(mappa),
    stalli: L.layerGroup(),
    numeriStrade: L.layerGroup(),
    luoghi: L.layerGroup().addTo(mappa),
    segn: L.layerGroup().addTo(mappa),
    io: L.layerGroup().addTo(mappa)
  };
  const markerPerId = new Map();
  // "La tua auto" (sezione più sotto): segnaposto vuoto finché la sezione non è pronta
  let Auto = { posizione() {}, salva() {}, perElenco() { return null; }, marker() { return null; } };
  // "Percorso" (OSRM, sezione più sotto): segnaposto vuoto finché la sezione non è pronta
  let Percorso = { attivo() { return false; }, gps() {}, avvia() {} };

  // Da zoom 17 i singoli stalli, da zoom 18 il numero di posti stimato sulle strade
  const ZOOM_NUMERI_STRADE = 18;
  function aggiornaVisibilitaStalli() {
    if (mappa.getZoom() >= 17) livelli.stalli.addTo(mappa);
    else livelli.stalli.remove();
    if (mappa.getZoom() >= ZOOM_NUMERI_STRADE) livelli.numeriStrade.addTo(mappa);
    else livelli.numeriStrade.remove();
    if (mappa.getZoom() >= 15) livelli.varchi.addTo(mappa);
    else livelli.varchi.remove();
  }
  mappa.on("zoomend", aggiornaVisibilitaStalli);
  mappa.on("dragstart", () => { stato.seguiGps = false; });

  const icona = (cls, html) => L.divIcon({ className: "", html: `<div class="mk ${cls}">${html ?? ""}</div>`, iconSize: null });

  // ---------- Utilità UI ----------
  function messaggio(testo, errore) {
    const el = $("stato");
    el.textContent = testo;
    el.classList.toggle("errore", !!errore);
    if (errore && $("pannello").hidden) toast(testo);
  }
  let timerToast;
  function toast(testo) {
    const t = $("toast");
    t.textContent = testo;
    t.hidden = false;
    clearTimeout(timerToast);
    timerToast = setTimeout(() => { t.hidden = true; }, 3200);
  }
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const linkNavigazione = (lat, lon) =>
    `https://www.google.com/maps/dir/?api=1&destination=${lat},${lon}&travelmode=driving`;

  // ---------- Caricamento dati ----------
  const cacheOsm = new Map();

  async function fetchConTimeout(url, opts, ms) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), ms);
    try { return await fetch(url, { ...opts, signal: ctrl.signal }); }
    finally { clearTimeout(t); }
  }

  // Scarica e legge il JSON entro "ms" millisecondi in tutto (risposta + dati).
  // "segnale" esterno opzionale per annullare la richiesta da fuori.
  async function fetchJson(url, opts, ms, segnale) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), ms);
    const annulla = () => ctrl.abort();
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

  // Copia di riserva sul telefono: i parcheggi non cambiano spesso, quindi se tutti
  // i server OpenStreetMap sono fuori uso mostriamo l'ultimo risultato salvato per la zona.
  const CHIAVE_RISERVA = "postolibero.osm";
  function leggiRiserva() {
    try { return JSON.parse(localStorage.getItem(CHIAVE_RISERVA) || "[]"); } catch (e) { return []; }
  }
  function salvaRiserva(lat, lon, raggio, json) {
    let lista = leggiRiserva().filter((x) => PL.distanza(x.lat, x.lon, lat, lon) > 300);
    lista.unshift({ lat, lon, raggio, t: Date.now(), json: { elements: json.elements } });
    lista = lista.slice(0, 12);
    // Se la memoria del telefono è piena, toglie le zone più vecchie finché ci sta
    while (lista.length) {
      try { localStorage.setItem(CHIAVE_RISERVA, JSON.stringify(lista)); return; }
      catch (e) { lista.pop(); }
    }
  }
  // Unisce tutte le zone salvate vicine (anche se coprono solo in parte il raggio attuale)
  function cercaRiserva(lat, lon, raggio) {
    const zone = leggiRiserva().filter((x) =>
      PL.distanza(x.lat, x.lon, lat, lon) < x.raggio + raggio &&
      Date.now() - x.t < 30 * 86400000);
    if (!zone.length) return null;
    const visti = new Set(), elementi = [];
    for (const z of zone) {
      for (const el of z.json.elements || []) {
        const id = el.type + el.id;
        if (!visti.has(id)) { visti.add(id); elementi.push(el); }
      }
    }
    return { t: Math.min(...zone.map((z) => z.t)), json: { elements: elementi } };
  }

  // Ordine dei server: prima quello che ha funzionato l'ultima volta
  function serverInOrdine() {
    let ultimo = null;
    try { ultimo = localStorage.getItem("postolibero.overpass"); } catch (e) { /* ignora */ }
    const lista = cfg.overpass.slice();
    const i = lista.indexOf(ultimo);
    if (i > 0) { lista.splice(i, 1); lista.unshift(ultimo); }
    return lista;
  }

  // ---------- Parcheggi salvati nel sito ----------
  // Ogni settimana GitHub scarica i parcheggi di tutta la Lombardia (una zona per provincia)
  // e li salva nella cartella "osm" del sito, divisi in tessere di 0,02 gradi.
  // Lì l'app li legge dal sito, senza dipendere dai server pubblici di OpenStreetMap.
  let indiceSito = null, indiceLetto = 0;
  async function leggiIndice() {
    if (indiceSito && Date.now() - indiceLetto < 3600000) return indiceSito;
    try {
      indiceSito = await fetchJson("osm/indice.json", {}, 8000);
      indiceLetto = Date.now();
    } catch (e) { indiceSito = null; }
    return indiceSito;
  }
  function riquadro(lat, lon, raggio) {
    const dLat = raggio / 111320, dLon = raggio / (111320 * Math.cos(lat * Math.PI / 180));
    return { s: lat - dLat, n: lat + dLat, w: lon - dLon, e: lon + dLon };
  }
  // Come in Trekking: ogni zona (una per provincia della Lombardia) è scaricata allargata di qualche km,
  // quindi se il punto è dentro il riquadro di una zona, quella zona copre tutto il cerchio di ricerca.
  // completa = false (server di OpenStreetMap fuori uso): basta che il punto sia nell'area scaricata.
  async function caricaDalSito(lat, lon, raggio, completa) {
    const ind = await leggiIndice();
    if (!ind || !ind.zone) return null;
    const r = riquadro(lat, lon, raggio);
    const dentro = ([s, w, n, e]) => lat >= s && lat <= n && lon >= w && lon <= e;
    const zona = Object.values(ind.zone).find((z) => {
      if (!z.cartella) {   // vecchio formato (tessere direttamente in osm/), finché GitHub non riscarica
        const [s, w, n, e] = z.bbox;
        return completa ? (r.s >= s && r.n <= n && r.w >= w && r.e <= e) : dentro(z.bbox);
      }
      return dentro(completa ? z.bbox : (z.scaricata || z.bbox));
    });
    if (!zona) return null;
    const passo = ind.passo || 0.02;
    const esistenti = new Set(zona.tessere || []);
    const nomi = [];
    for (let i = Math.floor(r.s / passo); i <= Math.floor(r.n / passo); i++) {
      for (let j = Math.floor(r.w / passo); j <= Math.floor(r.e / passo); j++) {
        const t = `t_${i}_${j}.json`;
        if (esistenti.has(t)) nomi.push(t);
      }
    }
    const cartella = zona.cartella ? zona.cartella + "/" : "";
    const parti = await Promise.all(nomi.map((t) => fetchJson("osm/" + cartella + t, {}, 12000)));
    const elementi = parti.flatMap((p) => p.elements || []);
    return { json: { elements: elementi }, aggiornato: zona.aggiornato };
  }

  async function caricaOsm(lat, lon, raggio) {
    const chiave = `${lat.toFixed(3)},${lon.toFixed(3)},${raggio}`;
    const c = cacheOsm.get(chiave);
    if (c && Date.now() - c.t < 10 * 60000) return PL.analizzaOverpass(c.json, lat, lon, raggio);

    // 1. Prima i parcheggi salvati nel sito, se la zona è coperta
    try {
      const sito = await caricaDalSito(lat, lon, raggio + 150, true);
      if (sito) {
        cacheOsm.set(chiave, { t: Date.now(), json: sito.json });
        stato.osmDaSito = sito.aggiornato;
        stato.osmDaRiserva = null;
        return PL.analizzaOverpass(sito.json, lat, lon, raggio);
      }
    } catch (e) { console.warn("Parcheggi del sito non disponibili", e); }
    stato.osmDaSito = null;
    // 2. Altrimenti (fuori zona) dai server pubblici di OpenStreetMap
    const query = PL.queryOverpass(lat, lon, raggio + 150);
    const fine = new AbortController();

    // Il server preferito parte subito. Il successivo parte dopo 4 secondi, oppure subito
    // se uno dei server già avviati risponde con un errore. Vince la prima risposta valida.
    const lista = serverInOrdine();
    const prova = async (url) => {
      const json = await fetchJson(url, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: "data=" + encodeURIComponent(query)
      }, 25000, fine.signal);
      // Un server sovraccarico risponde "200 OK" ma con un errore in "remark" e nessun dato
      if (!json || !Array.isArray(json.elements)) throw new Error("Risposta non valida");
      if (json.remark && /error|timed out|out of memory|rate/i.test(json.remark)) throw new Error(json.remark);
      return { url, json };
    };
    const risultato = new Promise((ok, ko) => {
      let prossimo = 0, inCorso = 0, timer, finito = false;
      const avvia = () => {
        clearTimeout(timer);
        if (finito || prossimo >= lista.length) return;
        const url = lista[prossimo++];
        inCorso++;
        prova(url).then((r) => {
          if (finito) return;
          finito = true; clearTimeout(timer);
          fine.abort(); // ferma le richieste ancora in corso
          ok(r);
        }, (e) => {
          inCorso--;
          if (finito) return;
          console.warn("Overpass", url, e && e.message);
          if (prossimo < lista.length) avvia();
          else if (inCorso === 0) { finito = true; ko(e); }
        });
        if (prossimo < lista.length) timer = setTimeout(avvia, 4000);
      };
      avvia();
    });

    try {
      const { url, json } = await risultato;
      cacheOsm.set(chiave, { t: Date.now(), json });
      salvaRiserva(lat, lon, raggio + 150, json);
      try { localStorage.setItem("postolibero.overpass", url); } catch (e) { /* ignora */ }
      stato.osmDaRiserva = null;
      return PL.analizzaOverpass(json, lat, lon, raggio);
    } catch (e) {
      // 3. Server non disponibili: dati del sito anche se coprono solo in parte il cerchio
      try {
        const sito = await caricaDalSito(lat, lon, raggio + 150, false);
        if (sito) {
          stato.osmDaSito = sito.aggiornato;
          stato.osmDaRiserva = null;
          return PL.analizzaOverpass(sito.json, lat, lon, raggio);
        }
      } catch (err) { /* niente */ }
      const riserva = cercaRiserva(lat, lon, raggio);
      if (riserva) {
        stato.osmDaRiserva = riserva.t;
        return PL.analizzaOverpass(riserva.json, lat, lon, raggio);
      }
      throw new Error("OpenStreetMap non raggiungibile");
    }
  }

  function fontiVicine(lat, lon, statiche) {
    return (cfg.openData || []).filter((f) => f.attivo &&
      (f.type === "statico") === statiche &&
      (!f.centro || PL.distanza(lat, lon, f.centro[0], f.centro[1]) <= (f.entroKm || 20) * 1000));
  }

  // Scarica il primo URL che risponde (accetta una stringa o un elenco)
  async function scaricaJson(url) {
    let ultimo;
    for (const u of [].concat(url)) {
      try {
        return await fetchJson(u, {}, 15000);
      } catch (e) { ultimo = e; }
    }
    throw ultimo;
  }

  const fontiAttive = { reale: [], comunali: [] };
  function aggiornaFonti() {
    const parti = [];
    const uniq = (a) => [...new Set(a)];
    if (fontiAttive.reale.length) parti.push("tempo reale: " + uniq(fontiAttive.reale).join(", "));
    if (fontiAttive.comunali.length) parti.push("parcheggi comunali: " + uniq(fontiAttive.comunali).join(", "));
    $("fonti-extra").textContent = parti.length ? ", " + parti.join(", ") : "";
  }

  async function caricaOpenData(lat, lon, raggio) {
    const fonti = fontiVicine(lat, lon, false);
    const risultati = await Promise.allSettled(fonti.map(async (f) =>
      PL.analizzaOpenData(await scaricaJson(f.url), f, lat, lon, raggio)));
    fontiAttive.reale = fonti.filter((_, i) => risultati[i].status === "fulfilled").map((f) => f.nome);
    aggiornaFonti();
    return risultati.flatMap((r) => (r.status === "fulfilled" ? r.value : []));
  }

  // I dati comunali statici si scaricano una volta sola per sessione
  const cacheComunali = new Map();
  async function caricaComunali(lat, lon, raggio) {
    const fonti = fontiVicine(lat, lon, true);
    const risultati = await Promise.allSettled(fonti.map(async (f) => {
      const chiave = [].concat(f.url).join("|");
      if (!cacheComunali.has(chiave)) cacheComunali.set(chiave, scaricaJson(f.url));
      try {
        return PL.analizzaStatico(await cacheComunali.get(chiave), f, lat, lon, raggio);
      } catch (e) { cacheComunali.delete(chiave); throw e; }
    }));
    fontiAttive.comunali = fonti.filter((_, i) => risultati[i].status === "fulfilled").map((f) => f.nome);
    aggiornaFonti();
    return risultati.flatMap((r) => (r.status === "fulfilled" ? r.value : []));
  }

  // ---------- Zone a traffico limitato ----------
  // ztl.json è preparato ogni settimana da GitHub (aggiorna_ztl.py): open data dei Comuni
  // (Milano, Bergamo, Cremona), mappa dei varchi di Pavia e OpenStreetMap per le altre città.
  let ztl = { aree: [], varchi: [] }, ztlVersione = 0;
  async function caricaZtl() {
    try {
      const d = await fetchJson(cfg.ztl || "ztl.json", {}, 15000);
      ztl = { aree: d.aree || [], varchi: d.varchi || [] };
      ztlVersione++;
      disegnaZtl();
      render();
    } catch (e) { /* senza file ZTL l'app funziona come prima */ }
  }
  function dentroAnello(lat, lon, anello) {
    let dentro = false;
    for (let i = 0, j = anello.length - 1; i < anello.length; j = i++) {
      const [xi, yi] = anello[i], [xj, yj] = anello[j];
      if ((yi > lat) !== (yj > lat) && lon < (xj - xi) * (lat - yi) / (yj - yi) + xi) dentro = !dentro;
    }
    return dentro;
  }
  const PRIORITA_ZONA = { pedonale: 3, ztl: 2, area_c: 1 };
  // La zona più restrittiva che contiene il punto (o null)
  function zonaDi(lat, lon) {
    let migliore = null;
    for (const a of ztl.aree) {
      const b = a.bbox;
      if (lat < b[0] || lat > b[2] || lon < b[1] || lon > b[3]) continue;
      const dentro = a.poligoni.some((poli) => dentroAnello(lat, lon, poli[0]) && !poli.slice(1).some((buco) => dentroAnello(lat, lon, buco)));
      if (dentro && (!migliore || PRIORITA_ZONA[a.tipo] > PRIORITA_ZONA[migliore.tipo])) migliore = a;
    }
    return migliore;
  }
  function zonaLuogo(l) {
    if (l._zv !== ztlVersione) { l._zona = zonaDi(l.lat, l.lon); l._zv = ztlVersione; }
    return l._zona;
  }
  const zonaChiusa = (z) => z && (z.tipo === "ztl" || z.tipo === "pedonale");
  function classeZona(l) {
    const z = zonaLuogo(l);
    return !z ? "" : z.tipo === "area_c" ? " in-areac" : " in-ztl";
  }
  // Nome leggibile: "ZTL di Pavia", "ZTL «Brera»", "area pedonale «Piazza Duomo»"
  function nomeZona(z) {
    const generico = !z.nome || /^(z\.?\s*t\.?\s*l\.?|zona a traffico limitato)[\s\-–.z]*(t\.?\s*l\.?)?$/i.test(z.nome.trim()) ||
      /zona a traffico limitato\s*-?\s*z\.?t\.?l\.?$/i.test(z.nome.trim());
    const nome = generico ? "" : z.nome.replace(/^z\.?t\.?l\.?\s*/i, "").trim();
    if (z.tipo === "pedonale") return "area pedonale" + (nome ? " «" + nome + "»" : "");
    if (z.tipo === "area_c") return "Area C";
    return "ZTL" + (nome ? " «" + nome + "»" : z.citta ? " di " + z.citta : "");
  }
  function avvisoZona(z) {
    if (z.tipo === "area_c") return { testo: "Dentro Area C: si entra pagando il ticket di Area C (o con i permessi previsti)", voce: "Attenzione: è dentro Area C, si entra con il ticket." };
    if (z.tipo === "pedonale") return { testo: "Dentro un'" + nomeZona(z) + ": accesso vietato ai veicoli salvo autorizzazione", voce: "Attenzione: è in area pedonale, accesso solo con autorizzazione." };
    return { testo: "Dentro la " + nomeZona(z) + ": accesso solo con contrassegno", voce: "Attenzione: è dentro la ZTL, accesso solo con contrassegno." };
  }
  // Le ZTL si disegnano una volta sola, tutte, e restano sempre visibili sulla mappa
  function disegnaZtl() {
    livelli.ztl.clearLayers();
    livelli.varchi.clearLayers();
    if (!ztl.aree.length && !ztl.varchi.length) return;
    const vicino = () => true;
    const css = getComputedStyle(document.documentElement);
    const rosso = css.getPropertyValue("--pieno").trim() || "#c23a2f";
    const arancio = css.getPropertyValue("--attenzione").trim() || "#b87900";
    const ordine = { area_c: 0, ztl: 1, pedonale: 2 };
    for (const a of ztl.aree.filter((x) => vicino(x.bbox)).sort((x, y) => ordine[x.tipo] - ordine[y.tipo])) {
      const forme = a.poligoni.map((poli) => poli.map((anello) => anello.map(([x, y]) => [y, x])));
      const stile = a.tipo === "area_c"
        ? { color: arancio, weight: 2, dashArray: "8 6", fillOpacity: 0.04, opacity: 0.8 }
        : { color: rosso, weight: 2, fillColor: rosso, fillOpacity: a.tipo === "pedonale" ? 0.18 : 0.12, opacity: 0.8 };
      const av = avvisoZona(a);
      const testo = `<div class="pop" data-voce="${attr(av.voce)}"><h3>${esc(a.tipo === "area_c" ? "Area C" : a.tipo === "pedonale" ? "Area pedonale" : "ZTL")}${a.citta ? " · " + esc(a.citta) : ""}</h3>` +
        (a.nome && a.tipo !== "area_c" ? `<p>${esc(a.nome)}</p>` : "") +
        `<p class="avviso">${esc(av.testo)}</p>` +
        (a.orari ? `<p>Orari: ${esc(a.orari)}</p>` : "") +
        (a.deroghe ? `<p>Deroghe: ${esc(a.deroghe)}</p>` : "") +
        `<p class="fonte">Fonte: ${esc(a.fonte)}. Fa sempre fede la segnaletica.</p></div>`;
      L.polygon(forme, stile).bindPopup(testo, OPZ_POPUP).addTo(livelli.ztl);
    }
    for (const v of ztl.varchi) {
      if (!vicino([v.lat, v.lon, v.lat, v.lon])) continue;
      L.marker([v.lat, v.lon], { icon: icona("varco"), title: v.nome, zIndexOffset: -200 })
        .bindPopup(`<div class="pop" data-voce="${attr("Varco della ZTL. " + v.nome + ".")}"><h3>Varco ZTL</h3><p>${esc(v.nome)}</p><p class="fonte">Fonte: ${esc(v.fonte)}</p></div>`, OPZ_POPUP)
        .addTo(livelli.varchi);
    }
  }

  // ---------- Suoni ----------
  // Suoni sintetizzati (nessun file da scaricare). Su iPhone il browser li permette solo
  // dopo il primo tocco sullo schermo, quindi l'audio si "sblocca" al primo tocco.
  let audio = null;
  let suoniAttivi = true;
  try { suoniAttivi = localStorage.getItem("postolibero.suoni") !== "0"; } catch (e) { /* ignora */ }
  function sbloccaAudio() {
    try {
      if (!audio) audio = new (window.AudioContext || window.webkitAudioContext)();
      if (audio.state !== "running") audio.resume();
    } catch (e) { /* audio non disponibile */ }
  }
  document.addEventListener("pointerdown", sbloccaAudio, { passive: true });
  document.addEventListener("touchend", sbloccaAudio, { passive: true });

  // L'iPhone fa parlare l'app solo dopo che la voce è partita una volta da un tocco:
  // al primo tocco qualsiasi la sblocchiamo in silenzio, così la lettura vocale funziona subito.
  let voceSbloccata = false;
  function sbloccaVoce() {
    const s = window.speechSynthesis;
    if (voceSbloccata || !s) return;
    voceSbloccata = true;
    const u = new SpeechSynthesisUtterance(" ");
    u.lang = "it-IT";
    u.volume = 0;
    const v = vocItaliana();
    if (v) u.voice = v;
    s.speak(u);
  }
  document.addEventListener("touchend", sbloccaVoce, { passive: true });
  document.addEventListener("click", sbloccaVoce, { passive: true });

  // note: elenco di [frequenza Hz, inizio s, durata s]
  function suona(note, volume) {
    if (!suoniAttivi || !audio || document.hidden) return;
    if (audio.state !== "running") { audio.resume().catch(() => {}); if (audio.state !== "running") return; }
    const t0 = audio.currentTime + 0.02;
    for (const [freq, inizio, durata] of note) {
      const osc = audio.createOscillator(), g = audio.createGain();
      osc.type = "sine";
      osc.frequency.value = freq;
      g.gain.setValueAtTime(0.0001, t0 + inizio);
      g.gain.exponentialRampToValueAtTime(volume || 0.35, t0 + inizio + 0.01);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + inizio + durata);
      osc.connect(g).connect(audio.destination);
      osc.start(t0 + inizio);
      osc.stop(t0 + inizio + durata + 0.05);
    }
  }
  const SUONO = {
    aggiornato: () => suona([[1318.5, 0, 0.6], [2637, 0, 0.25]], 0.3),   // "bing"
    errore: () => suona([[392, 0, 0.25], [311, 0.22, 0.45]], 0.3),             // due note che scendono
    nuovoPosto: () => suona([[784, 0, 0.18], [1046.5, 0.15, 0.18], [1568, 0.3, 0.5]], 0.32) // tre note che salgono
  };

  async function caricaSegnalazioni() {
    if (!stato.centro) return;
    const { lat, lon } = stato.centro;
    try {
      const lista = await Segnalazioni.carica(lat, lon, stato.raggio, cfg.durataSegnalazioneMinuti);
      stato.segn = PL.filtraSegnalazioni(lista, lat, lon, stato.raggio, cfg.durataSegnalazioneMinuti);
      // Suono quando compare un posto libero nuovo segnalato da qualcun altro
      const visti = stato.segnViste || (stato.segnViste = new Set());
      const primaVolta = !stato.segnCaricate;
      let nuovo = false;
      for (const x of stato.segn) {
        const id = String(x.id);
        if (visti.has(id)) continue;
        visti.add(id);
        const mia = stato.miaSegnalazione &&
          PL.distanza(x.lat, x.lon, stato.miaSegnalazione.lat, stato.miaSegnalazione.lon) < 20 &&
          Math.abs(x.ts - stato.miaSegnalazione.t) < 120000;
        if (!primaVolta && x.stato === "libero" && !mia) nuovo = true;
      }
      stato.segnCaricate = true;
      if (nuovo) { SUONO.nuovoPosto(); stato.suonoNuovo = Date.now(); }
    } catch (e) {
      console.warn(e);
    }
  }

  let giroCarica = 0;
  async function carica(forza) {
    if (!stato.centro) return;
    const giro = ++giroCarica; // se parte un nuovo caricamento, quello vecchio non aggiorna più la schermata
    stato.caricando = true;
    $("btn-aggiorna").classList.add("gira");
    const { lat, lon } = stato.centro;
    if (forza) cacheOsm.clear();
    messaggio("Cerco parcheggi entro " + PL.formattaDistanza(stato.raggio) + "…");

    let osmLista = null, comunaliLista = [];
    const aggiornaOsm = () => {
      if (giro !== giroCarica) return;
      stato.osm = PL.unisciStatici(osmLista || [], comunaliLista);
      render();
    };

    const pOsm = caricaOsm(lat, lon, stato.raggio).then((l) => { osmLista = l; aggiornaOsm(); });
    const pCom = caricaComunali(lat, lon, stato.raggio).then((l) => { comunaliLista = l; aggiornaOsm(); });
    const pReale = caricaOpenData(lat, lon, stato.raggio).then((l) => {
      if (giro === giroCarica) { stato.reale = l; render(); }
    });
    const pSegn = caricaSegnalazioni().then(() => { if (giro === giroCarica) render(); });

    const [osm] = await Promise.allSettled([pOsm, pCom, pReale, pSegn]);
    if (giro !== giroCarica) return;
    stato.caricando = false;
    $("btn-aggiorna").classList.remove("gira");
    aggiornaOsm();

    const ora = new Date().toLocaleTimeString("it-IT", { hour: "2-digit", minute: "2-digit" });
    clearTimeout(stato.timerRiprova);
    if (osm.status === "rejected" || stato.osmDaRiserva) {
      // Riprova da sola: dopo 30 s, poi 1 min, poi 2 min, poi ogni 5 min
      const attese = [30, 60, 120, 300];
      const sec = attese[Math.min(stato.tentativiOsm || 0, attese.length - 1)];
      stato.tentativiOsm = (stato.tentativiOsm || 0) + 1;
      stato.timerRiprova = setTimeout(() => carica(true), sec * 1000);
    } else {
      stato.tentativiOsm = 0;
    }
    // Suono di fine aggiornamento (non se è appena suonato quello del nuovo posto libero)
    if (Date.now() - (stato.suonoNuovo || 0) > 3000) {
      (osm.status === "rejected" || stato.osmDaRiserva) ? SUONO.errore() : SUONO.aggiornato();
    }
    const riprovo = (s) => s >= 60 ? `tra ${s / 60} min` : `tra ${s} secondi`;
    const prossima = [30, 60, 120, 300][Math.min((stato.tentativiOsm || 1) - 1, 3)];
    if (osm.status === "rejected") {
      messaggio(`I server di OpenStreetMap sono sovraccarichi. Riprovo da solo ${riprovo(prossima)}.`, true);
    } else if (stato.osmDaRiserva) {
      const quando = new Date(stato.osmDaRiserva).toLocaleDateString("it-IT", { day: "numeric", month: "long" });
      messaggio(`OpenStreetMap non risponde: mostro i parcheggi salvati il ${quando}. Riprovo ${riprovo(prossima)}.`, true);
    } else {
      const dove = stato.centro.daGps ? "dalla tua posizione" : "dal punto cercato";
      const parcheggiDel = stato.osmDaSito
        ? " · parcheggi del " + new Date(stato.osmDaSito).toLocaleDateString("it-IT", { day: "numeric", month: "long" })
        : "";
      messaggio(`Entro ${PL.formattaDistanza(stato.raggio)} ${dove} · aggiornato alle ${ora}${parcheggiDel}` +
        (Segnalazioni.condiviso ? "" : " · segnalazioni solo su questo dispositivo"));
    }
  }

  // ---------- Rendering ----------
  // Tipo di parcheggio per il menu dei tipi da mostrare
  const TIPI_COPERTI = ["multi-storey", "underground", "rooftop"];
  const TIPI_GARAGE = ["carports", "garage_boxes"];
  function tipoLuogo(l) {
    if (l.fonte === "opendata" || l.categoria === "tempo-reale") return "reale";
    if (l.categoria === "strada") return "strada";
    const p = (l.tags && l.tags.parking) || "";
    if (l.categoria === "stallo") return (l.disabili > 0 || (l.tags && l.tags.parking_space === "disabled")) ? "disabili" : "strada";
    if (TIPI_COPERTI.includes(p)) return "multipiano";
    if (TIPI_GARAGE.includes(p)) return "garage";
    if (p === "street_side" || p === "lane") return "strada";
    if (!p && l.coperto) return "multipiano";
    return "aperto";
  }
  // Si vede se il suo tipo è spuntato e anche la sua tariffa; con la tariffa non indicata
  // basta che almeno una delle due tariffe sia spuntata.
  function passaFiltri(l) {
    const tolti = stato.filtri;
    const tipo = tipoLuogo(l);
    if (tolti.has(tipo)) return false;
    if (tolti.has("ztl") && zonaChiusa(zonaLuogo(l))) return false;
    if (tipo === "reale") return true;
    if (l.tariffa === "gratuito") return !tolti.has("gratuito");
    if (l.tariffa === "pagamento") return !tolti.has("pagamento");
    return !(tolti.has("gratuito") && tolti.has("pagamento"));
  }

  // Forma e colore del segnaposto:
  //   quadrato verde = posti liberi ora (con il numero), rosso = pieno,
  //   quadrato blu con il numero = fino a 6 posti, quadrato blu con "N" = posti non indicati,
  //   rettangolo blu (largo il doppio) con il numero dei posti = più di 6 posti
  function coloreLuogo(l) {
    if (l.fonte === "opendata") return l.liberi > 0 ? "verde" : "pieno";
    // il colore dice il tipo di parcheggio (vedi il menu dei tipi), la forma i posti
    const tipo = "t-" + tipoLuogo(l);
    if (l.capienza == null || l.capienza <= 6) return tipo;
    return tipo + " largo";
  }
  function testoLuogo(l) {
    if (l.fonte === "opendata") return String(l.liberi);
    if (l.capienza == null) return "N";
    return String(l.capienza);
  }

  // Testi per la lettura vocale
  function distanzaParlata(m) {
    if (m < 1000) return Math.round(m / 10) * 10 + " metri";
    return (m / 1000).toFixed(1).replace(".", ",") + " chilometri";
  }
  function minutiParlati(m) {
    const n = PL.minutiA_piedi(m);
    return n === 1 ? "1 minuto a piedi" : n + " minuti a piedi";
  }
  const attr = (t) => String(t).replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
  // Riquadri larghi al massimo il 70% dello schermo (32 px: margini interni e bordo), come in Qui Car.
  // Lo spostamento della mappa lo fa liberaRiquadro, che misura i pulsanti veri.
  const OPZ_POPUP = {
    get maxWidth() { return Math.min(360, Math.floor(window.innerWidth * 0.7) - 32); },
    get minWidth() { return Math.min(260, Math.floor(window.innerWidth * 0.7) - 32); },
    autoPan: false
  };

  // Data semplice (v61, come Qui Car): «Dato delle 10:23» se è di oggi, poi «Dato di ieri», «Dato di 3 giorni fa»
  function datoDel(t) {
    const d = new Date(t);
    if (isNaN(d)) return "";
    const g = Math.round((new Date().setHours(0, 0, 0, 0) - new Date(d).setHours(0, 0, 0, 0)) / 86400000);
    if (g <= 0) return "Dato delle " + d.toLocaleTimeString("it-IT", { hour: "2-digit", minute: "2-digit" });
    return g === 1 ? "Dato di ieri" : "Dato di " + g + " giorni fa";
  }
  function popupLuogo(l) {
    const righe = [], voce = [];
    const titolo = l.nome || l.via || l.tipo;
    voce.push(titolo + ".");
    if (l.tipo && l.tipo !== titolo) voce.push(l.tipo + ".");
    if (l.fonte === "opendata") {
      righe.push(`<b style="color:var(--libero)">${l.liberi} posti liberi</b>${l.capienza ? " su " + l.capienza : ""}`);
      voce.push(l.liberi > 0 ? `${l.liberi} posti liberi${l.capienza ? " su " + l.capienza : ""}.` : "Pieno.");
      if (l.aggiornato) righe.push(esc(datoDel(l.aggiornato)));
      righe.push("Fonte: " + esc(l.fonteNome));
    } else {
      if (l.capienza) {
        righe.push((l.capienzaStimata ? "circa " : "") + l.capienza + " posti");
        voce.push((l.capienzaStimata ? "Circa " : "") + l.capienza + (l.capienza === 1 ? " posto." : " posti."));
      }
      if (l.tariffa === "gratuito") { righe.push("Gratuito"); voce.push("Gratuito."); }
      else if (l.tariffa === "pagamento") { righe.push("A pagamento"); voce.push("A pagamento."); }
      if (l.disabili) { righe.push(l.disabili + " posti disabili"); voce.push(l.disabili + " posti per disabili."); }
      if (l.maxstay) righe.push("Sosta max: " + esc(l.maxstay));
      if (l.orari) righe.push("Orari: " + esc(l.orari));
      if (l.note) righe.push(esc(l.note));
      if (l.fonteNome) righe.push("Fonte: " + esc(l.fonteNome));
      else if (l.fonte === "osm") righe.push(`Fonte: OpenStreetMap · <a href="https://www.openstreetmap.org/${attr(l.id)}" target="_blank" rel="noopener">Vedi su OpenStreetMap</a>`);
    }
    const zona = zonaLuogo(l);
    if (zona) {
      const av = avvisoZona(zona);
      righe.push(`<span class="avviso">${esc(av.testo)}</span>`);
      voce.push(av.voce);
    }
    righe.push(PL.formattaDistanza(l.distanza) + " · " + PL.minutiA_piedi(l.distanza) + " min a piedi");
    voce.push(distanzaParlata(l.distanza) + ", " + minutiParlati(l.distanza) + ".");
    return `<div class="pop" data-voce="${attr(voce.join(" "))}"><h3>${esc(titolo)}</h3>
      <p>${esc(l.tipo)}</p>${righe.map((r) => "<p>" + r + "</p>").join("")}
      <button type="button" class="pop-vai" data-vai="${l.lat},${l.lon}" data-modo="auto" data-nome="${attr(titolo)}">Portami qui</button></div>`;
  }

  function render() {
    Object.entries(livelli).forEach(([k, g]) => { if (k !== "io" && k !== "ztl" && k !== "varchi") g.clearLayers(); });
    markerPerId.clear();
    if (!stato.centro) return;
    const { lat, lon } = stato.centro;

    L.circle([lat, lon], {
      radius: stato.raggio, color: getComputedStyle(document.documentElement).getPropertyValue("--blu").trim() || "#1b4f9c",
      weight: 1.5, opacity: .6, fillOpacity: .04, dashArray: "6 6", interactive: false
    }).addTo(livelli.raggio);
    if (!stato.centro.daGps) {
      L.circleMarker([lat, lon], { radius: 6, color: "#fff", weight: 2, fillColor: "#172033", fillOpacity: 1 }).addTo(livelli.io);
    }

    const osm = stato.osm.filter(passaFiltri);
    const reale = stato.reale.filter(passaFiltri);
    const segnVisibili = stato.filtri.has("reale") ? [] : stato.segn;

    // Strade con sosta
    for (const l of osm.filter((x) => x.categoria === "strada")) {
      const linea = L.polyline(l.geom.map((p) => [p.lat, p.lon]), { color: getComputedStyle(document.documentElement).getPropertyValue("--t-strada").trim() || "#a8541a", weight: 6, opacity: .7 })
        .bindPopup(popupLuogo(l), OPZ_POPUP).addTo(livelli.strade);
      markerPerId.set(l.id, linea);
      // segnaposto con il numero di posti a metà della strada (visibile da zoom 18)
      L.marker([l.lat, l.lon], { icon: icona(coloreLuogo(l) + classeZona(l), testoLuogo(l)), title: l.nome || l.tipo })
        .bindPopup(popupLuogo(l), OPZ_POPUP).addTo(livelli.numeriStrade);
    }
    // Stalli singoli (visibili da zoom 17)
    for (const l of osm.filter((x) => x.categoria === "stallo")) {
      const m = L.marker([l.lat, l.lon], { icon: icona("stallo " + coloreLuogo(l)) })
        .bindPopup(popupLuogo(l), OPZ_POPUP).addTo(livelli.stalli);
      markerPerId.set(l.id, m);
    }
    aggiornaVisibilitaStalli();
    // Parcheggi
    for (const l of osm.filter((x) => x.categoria === "parcheggio")) {
      const m = L.marker([l.lat, l.lon], { icon: icona(coloreLuogo(l) + classeZona(l), testoLuogo(l)), title: l.nome || l.tipo })
        .bindPopup(popupLuogo(l), OPZ_POPUP).addTo(livelli.luoghi);
      markerPerId.set(l.id, m);
    }
    // Tempo reale
    for (const l of reale) {
      const s = PL.statoDisponibilita(l.liberi, l.capienza);
      const m = L.marker([l.lat, l.lon], { icon: icona("reale " + coloreLuogo(l) + classeZona(l), l.liberi), zIndexOffset: 500, title: l.nome })
        .bindPopup(popupLuogo(l), OPZ_POPUP).addTo(livelli.luoghi);
      markerPerId.set(l.id, m);
    }
    // Segnalazioni
    for (const s of segnVisibili) {
      // Accanto al pallino verde: da quanti minuti è stato segnalato
      const etichetta = s.stato === "libero"
        ? `<span class="segn-eta">${s.eta < 1 ? "ora" : s.eta + " min"}</span>` : "";
      const m = L.marker([s.lat, s.lon], {
        icon: L.divIcon({ className: "", iconSize: null,
          html: `<div class="segn-box"><div class="mk segn ${s.stato}"></div>${etichetta}</div>` }),
        opacity: s.freschezza, zIndexOffset: 800
      }).bindPopup(`<div class="pop" data-voce="${attr((s.stato === "libero" ? "Posto segnalato libero, " : "Posto appena occupato, ") +
            (s.eta < 1 ? "adesso" : s.eta === 1 ? "1 minuto fa" : s.eta + " minuti fa") + ". " + distanzaParlata(s.distanza) + ".")}">
          <h3>${s.stato === "libero" ? "Posto segnalato libero" : "Posto appena occupato"}</h3>
          <p>${PL.formattaEta(s.eta)} · ${PL.formattaDistanza(s.distanza)}</p>
          ${s.stato === "libero" ? `<button type="button" class="pop-vai" data-vai="${s.lat},${s.lon}" data-modo="auto" data-nome="il posto libero">Portami qui</button>` : ""}</div>`, OPZ_POPUP)
        .addTo(livelli.segn);
      markerPerId.set("segn/" + s.id, m);
    }

    // KPI
    $("k-reale").textContent = stato.reale.length ? stato.reale.reduce((t, l) => t + (l.liberi || 0), 0) : "n/d";
    $("k-segn").textContent = stato.segn.filter((s) => s.stato === "libero").length;
    const certi = stato.segn.filter((s) => s.stato === "libero").length + stato.reale.filter((l) => l.liberi > 0).length;
    $("badge-elenco").textContent = certi > 99 ? "99+" : String(certi);
    $("badge-elenco").hidden = certi === 0;
    $("k-osm").textContent = stato.osm.filter((l) => l.categoria === "parcheggio" || l.categoria === "strada").length;

    renderLista(osm, reale, segnVisibili);
  }

  function voce(l, opts) {
    const li = document.createElement("li");
    li.className = "voce";
    li.tabIndex = 0;
    li.innerHTML = `
      <div class="icona ${opts.classe}">${opts.icona}</div>
      <div class="voce-testo">
        <div class="voce-titolo">${esc(opts.titolo)}</div>
        <div class="voce-meta">${opts.meta.join("")}</div>
      </div>
      <div class="voce-dist"><b>${PL.formattaDistanza(l.distanza)}</b><small>${PL.minutiA_piedi(l.distanza)} min a piedi</small></div>`;
    const apri = () => {
      const m = markerPerId.get(opts.id) || (opts.id === "auto-mia" ? Auto.marker() : null);
      stato.seguiGps = false;
      mappa.setView([l.lat, l.lon], Math.max(mappa.getZoom(), l.categoria === "strada" ? ZOOM_NUMERI_STRADE : 17));
      if (m) setTimeout(() => m.openPopup(), 250);
      chiudiElenco();
    };
    li.addEventListener("click", apri);
    li.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); apri(); } });
    return li;
  }

  function tagZona(l) {
    const z = zonaLuogo(l);
    if (!z) return "";
    return z.tipo === "area_c" ? '<span class="tag area-c">Area C</span>'
      : `<span class="tag ztl">${z.tipo === "pedonale" ? "Area pedonale" : "ZTL"}</span>`;
  }

  function renderLista(osm, reale, segn) {
    const ol = $("lista");
    ol.innerHTML = "";
    const voci = [];

    const mia = Auto.perElenco();
    if (mia) voci.push({ p: -1, d: 0, el: mia });
    for (const s of segn.filter((x) => x.stato === "libero")) {
      voci.push({ p: 0, d: s.distanza, el: voce(s, {
        id: "segn/" + s.id, classe: "segnalato", icona: "",
        titolo: "Posto libero segnalato",
        meta: [`<span class="tag reale">${PL.formattaEta(s.eta)}</span>`]
      }) });
    }
    for (const l of reale) {
      const st = PL.statoDisponibilita(l.liberi, l.capienza);
      voci.push({ p: st === "pieno" ? 2 : 0, d: l.distanza, el: voce(l, {
        id: l.id, classe: coloreLuogo(l) + classeZona(l), icona: `<span class="num">${l.liberi}</span>`,
        titolo: l.nome,
        meta: [`<span class="tag ${st === "pieno" ? "pieno" : "reale"}">${st === "pieno" ? "Pieno" : l.liberi + " liberi ora"}</span>`,
          l.capienza ? `<span>${l.capienza} posti</span>` : "", tagZona(l)]
      }) });
    }
    // Nell'elenco gli stalli singoli compaiono solo quelli per disabili (gli altri sono troppi)
    const mostraStalli = (l) => tipoLuogo(l) === "disabili";
    for (const l of osm) {
      if (l.categoria === "ingresso") continue;
      if (l.categoria === "stallo" && !mostraStalli(l)) continue;
      const meta = [`<span>${esc(l.tipo)}</span>`];
      if (l.capienza) meta.push(`<span>${l.capienzaStimata ? "~" : ""}${l.capienza} posti</span>`);
      if (l.tariffa === "gratuito") meta.push('<span class="tag gratis">Gratuito</span>');
      else if (l.tariffa === "pagamento") meta.push("<span>A pagamento</span>");
      if (l.disabili) meta.push(`<span>♿ ${l.disabili}</span>`);
      meta.push(tagZona(l));
      voci.push({ p: 1, d: l.distanza, el: voce(l, {
        id: l.id, classe: coloreLuogo(l) + classeZona(l),
        icona: testoLuogo(l), titolo: l.nome || l.via || (l.categoria === "strada" ? "Sosta su strada" : l.tipo), meta
      }) });
    }

    voci.sort((a, b) => a.p - b.p || a.d - b.d);
    if (!voci.length) {
      const li = document.createElement("li");
      li.className = "vuoto";
      li.textContent = stato.filtri.size
        ? "Nessun parcheggio dei tipi scelti. Rimetti qualche spunta nel menu in alto o allarga il raggio."
        : "Nessuna area di sosta mappata qui. Prova ad allargare il raggio.";
      ol.appendChild(li);
      return;
    }
    voci.slice(0, 150).forEach((v) => ol.appendChild(v.el));
  }

  // ---------- Posizione ----------
  let marcatoreIo, cerchioPrecisione;

  function impostaCentro(lat, lon, daGps) {
    const prima = stato.centro;
    stato.centro = { lat, lon, daGps };
    const spostato = !prima || prima.daGps !== daGps ||
      PL.distanza(prima.lat, prima.lon, lat, lon) > (cfg.ricaricaDopoMetri || 200);
    if (spostato) {
      if (!Percorso.attivo()) mappa.fitBounds(L.latLng(lat, lon).toBounds(stato.raggio * 2.1));   // col percorso lo zoom resta
      carica();
    }
  }

  function suPosizione(p) {
    const { latitude: lat, longitude: lon, accuracy: acc } = p.coords;
    stato.gps = { lat, lon, acc };
    if (!marcatoreIo) {
      marcatoreIo = L.marker([lat, lon], { icon: L.divIcon({ className: "", html: '<div class="io-box"><div class="io-cono" hidden></div><div class="io"></div></div>', iconSize: [18, 18] }), zIndexOffset: 1000, interactive: false }).addTo(livelli.io);
      cerchioPrecisione = L.circle([lat, lon], { radius: acc, color: "#2f7cf6", weight: 0, fillOpacity: .12, interactive: false }).addTo(livelli.io);
    } else {
      marcatoreIo.setLatLng([lat, lon]);
      cerchioPrecisione.setLatLng([lat, lon]).setRadius(acc);
    }
    if (window.QuiBussola) QuiBussola.gps(p.coords);   // cono dell'orientamento (bussola.js)
    Auto.posizione(p);   // salva da solo il parcheggio (sezione "La tua auto")
    Percorso.gps(p);     // percorso sulla mappa: strada che manca, ricalcolo, arrivo
    $("btn-libero").disabled = false;
    $("btn-parcheggiato").disabled = false;
    if (stato.seguiGps) impostaCentro(lat, lon, true);
  }

  let ultimoErroreGps = { c: 0, t: 0 };
  function erroreGps(e) {
    const testi = {
      1: "Posizione non autorizzata. Consenti l'accesso alla posizione oppure cerca un indirizzo.",
      2: "Posizione non disponibile. Cerca un indirizzo qui sopra.",
      3: "Il GPS non risponde. Cerca un indirizzo qui sopra."
    };
    if (!stato.gps) messaggio(testi[e.code] || testi[2], true);
    // nel registro al massimo una riga al minuto per lo stesso errore
    try { if (e.code !== ultimoErroreGps.c || Date.now() - ultimoErroreGps.t > 60000) { ultimoErroreGps = { c: e.code, t: Date.now() }; Registro.evento("errore GPS " + e.code + (e.code === 1 ? " (posizione negata)" : e.code === 3 ? " (tempo scaduto)" : " (posizione non disponibile)")); } } catch (err) { /* registro non ancora pronto */ }
  }

  function avviaGps() {
    if (!("geolocation" in navigator)) {
      messaggio("Questo browser non fornisce la posizione. Cerca un indirizzo qui sopra.", true);
      return;
    }
    if (!window.isSecureContext) {
      messaggio("Il GPS funziona solo su HTTPS. Pubblica l'app su un sito https o cerca un indirizzo.", true);
    }
    navigator.geolocation.watchPosition(suPosizione, erroreGps, { enableHighAccuracy: true, maximumAge: 10000, timeout: 20000 });
  }

  // Cerca un luogo con Nominatim (OpenStreetMap) e restituisce il primo risultato.
  // Capoluoghi di provincia: per «Pavia» Nominatim mette per prima la provincia, che ha lo stesso nome,
  // e il suo punto è il centro della provincia (in campagna). In quel caso vince la città.
  // Comuni: se al confine del comune non è collegato il punto del paese, Nominatim dà il centro geometrico
  // del territorio (per Travacò Siccomario in campagna lungo il Po). In quel caso vince il centro abitato
  // con lo stesso nome o, se in mappa non c'è, il municipio del comune.
  const NOMINATIM = "https://nominatim.openstreetmap.org/search?format=jsonv2&accept-language=it";
  const normale = (t) => String(t || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().trim();
  function eProvincia(r) {
    const rango = +r.place_rank;
    return r.addresstype === "province" || r.addresstype === "county" || (r.category === "boundary" && rango >= 10 && rango <= 12);
  }
  function eComune(r) {
    const rango = +r.place_rank;
    return r.category === "boundary" && r.type === "administrative" && rango >= 13 && rango <= 16;
  }
  const ABITATI = ["city", "town", "village", "hamlet", "suburb"];
  async function centroAbitato(comune, q, intesta) {
    const b = (comune.boundingbox || []).map(Number);
    if (b.length !== 4 || b.some(isNaN)) return null;
    // Solo dentro il rettangolo del comune: niente paesi omonimi altrove
    const zona = "&viewbox=" + [b[2], b[1], b[3], b[0]].join(",") + "&bounded=1";
    const lista = await fetchJson(NOMINATIM + "&limit=10&dedupe=0" + zona + "&q=" + encodeURIComponent(q), intesta, 12000);
    const nomi = [normale(q), normale(comune.name)];
    const abitati = (lista || []).filter((r) => r.category === "place" && ABITATI.includes(r.type));
    const perNome = abitati.find((r) => nomi.includes(normale(r.name))) ||
      abitati.find((r) => nomi.some((n) => n && (normale(r.name).startsWith(n) || n.startsWith(normale(r.name)))));
    if (perNome) return perNome;
    // Se in mappa il paese non ha un punto col suo nome (es. Travacò Siccomario) si usa il municipio,
    // ma solo quello del comune cercato: nel rettangolo possono cadere municipi di comuni vicini.
    const municipi = await fetchJson(NOMINATIM + "&limit=10&addressdetails=1" + zona + "&q=municipio", intesta, 12000);
    const comuneDi = (r) => { const a = r.address || {}; return [a.city, a.town, a.village, a.municipality].map(normale); };
    return (municipi || []).find((r) => r.category === "amenity" && r.type === "townhall" &&
      comuneDi(r).includes(normale(comune.name))) || null;
  }
  async function cercaLuogo(q) {
    const intesta = { headers: { Accept: "application/json" } };
    let [primo] = await fetchJson(NOMINATIM + "&limit=1&q=" + encodeURIComponent(q), intesta, 12000);
    if (!primo) return primo;
    if (eProvincia(primo)) {
      try {
        const [citta] = await fetchJson(NOMINATIM + "&limit=1&featureType=city&q=" + encodeURIComponent(q), intesta, 12000);
        if (citta && (normale(citta.name) === normale(primo.name) || normale(citta.name) === normale(q))) primo = citta;
      } catch (e) { /* senza seconda risposta resta il primo risultato */ }
    }
    if (eComune(primo)) {
      try {
        const abitato = await centroAbitato(primo, q, intesta);
        if (abitato) return abitato;
      } catch (e) { /* senza risposta resta il punto del comune */ }
    }
    return primo;
  }

  // ---------- Ricerca indirizzo ----------
  $("form-cerca").addEventListener("submit", async (e) => {
    e.preventDefault();
    const q = $("cerca-indirizzo").value.trim();
    if (!q) return;
    messaggio("Cerco “" + q + "”…");
    try {
      const primo = await cercaLuogo(q);
      if (!primo) { messaggio("Indirizzo non trovato. Prova ad aggiungere la città.", true); return; }
      stato.seguiGps = false;
      $("cerca-indirizzo").blur();
      impostaCentro(+primo.lat, +primo.lon, false);
    } catch (err) {
      messaggio("Ricerca non riuscita. Controlla la connessione.", true);
    }
  });

  // ---------- Segnalazioni ----------
  async function segnala(tipo) {
    if (!stato.gps) { toast("Serve la tua posizione GPS per segnalare."); return; }
    if (stato.gps.acc > 60) { toast("Posizione poco precisa (±" + Math.round(stato.gps.acc) + " m). Riprova all'aperto."); return; }
    if (Date.now() - stato.ultimaSegnalazione < 30000) { toast("Hai appena segnalato. Attendi qualche secondo."); return; }
    try {
      stato.miaSegnalazione = { lat: stato.gps.lat, lon: stato.gps.lon, t: Date.now() };
      await Segnalazioni.invia(stato.gps.lat, stato.gps.lon, tipo);
      stato.ultimaSegnalazione = Date.now();
      toast(tipo === "libero" ? "Grazie! Posto libero segnalato." : "Segnato come occupato. Buona sosta!");
      await caricaSegnalazioni();
      render();
    } catch (e) {
      toast("Invio non riuscito. Riprova.");
    }
  }
  // "Ho lasciato libero il parcheggio": libera il posto dove era la tua auto; senza auto salvata segnala libero dove sei
  $("btn-libero").addEventListener("click", () => {
    if (Auto.liberaOra()) return;
    const z = stato.gps && Zone.dentro(stato.gps.lat, stato.gps.lon);
    if (z) { toast("Sei a " + z + ": il posto non viene segnalato agli altri."); return; }
    segnala("libero");
  });
  $("btn-parcheggiato").addEventListener("click", () => {
    if (stato.gps) Auto.salva(stato.gps.lat, stato.gps.lon, "manuale");
    const z = stato.gps && Zone.dentro(stato.gps.lat, stato.gps.lon);
    if (z) { toast("Auto salvata. Sei a " + z + ": nessuna segnalazione agli altri."); return; }
    segnala("occupato");
  });

  // ---------- Controlli ----------
  $("btn-centra").addEventListener("click", () => {
    stato.seguiGps = true;
    if (stato.gps) impostaCentro(stato.gps.lat, stato.gps.lon, true);
    if (stato.gps) mappa.setView([stato.gps.lat, stato.gps.lon], 16);
    else toast("Posizione non ancora disponibile.");
  });
  $("btn-aggiorna").addEventListener("click", () => carica(true));
  $("raggio").value = String(stato.raggio);
  $("raggio").addEventListener("change", (e) => {
    stato.raggio = +e.target.value;
    if (stato.centro) {
      mappa.fitBounds(L.latLng(stato.centro.lat, stato.centro.lon).toBounds(stato.raggio * 2.1));
      carica();
    }
  });
  // ---------- Tipi di parcheggio da mostrare: menu a discesa a scelte multiple nella barra in alto ----------
  // stato.filtri contiene le voci TOLTE (senza spunta). All'inizio sono tutte spuntate tranne
  // "Dentro le ZTL" (i parcheggi raggiungibili solo con il contrassegno partono nascosti).
  const caselleFiltri = [...document.querySelectorAll("#filtri-lista input[data-voce]")];
  const INIZIALE = new Map(caselleFiltri.map((c) => [c.dataset.voce, c.checked]));
  function aggiornaFiltri() {
    stato.filtri = new Set(caselleFiltri.filter((c) => !c.checked).map((c) => c.dataset.voce));
    const n = caselleFiltri.filter((c) => c.checked !== INIZIALE.get(c.dataset.voce)).length;
    $("filtri-num").textContent = "+" + n;
    $("filtri-num").hidden = n === 0;
    $("btn-filtri").classList.toggle("attivi", n > 0);
    $("filtri-azzera").disabled = n === 0;
    try { localStorage.setItem("postolibero.tipi", [...stato.filtri].join(",")); } catch (e) { /* ignora */ }
    render();
  }
  function apriFiltri(apri) {
    const l = $("filtri-lista");
    l.hidden = !apri;
    $("btn-filtri").setAttribute("aria-expanded", String(apri));
    if (apri) {
      // v63: la tendina parte dal bordo sinistro dello schermo, così non va davanti ai pulsanti tondi a destra
      const m = l.offsetParent ? l.offsetParent.getBoundingClientRect() : { left: 0 };
      l.style.left = Math.round(12 - m.left) + "px";
      l.style.right = "auto";
    }
  }
  try {
    const salvato = localStorage.getItem("postolibero.tipi");
    if (salvato !== null) {
      const tolti = salvato.split(",");
      caselleFiltri.forEach((c) => { c.checked = !tolti.includes(c.dataset.voce); });
    }
    localStorage.removeItem("postolibero.filtri");   // vecchi filtri a esclusione
  } catch (e) { /* ignora */ }
  caselleFiltri.forEach((c) => c.addEventListener("change", aggiornaFiltri));
  $("btn-filtri").addEventListener("click", (e) => { e.stopPropagation(); apriFiltri($("filtri-lista").hidden); });
  $("filtri-azzera").addEventListener("click", () => { caselleFiltri.forEach((c) => { c.checked = INIZIALE.get(c.dataset.voce); }); aggiornaFiltri(); });
  // si chiude toccando fuori dal menu
  document.addEventListener("pointerdown", (e) => { if (!$("filtri-menu").contains(e.target)) apriFiltri(false); });
  aggiornaFiltri();
  function apriElenco() {
    $("pannello").hidden = false;
    $("btn-elenco").setAttribute("aria-expanded", "true");
    $("btn-chiudi").focus();
  }
  function chiudiElenco() {
    if ($("pannello").hidden) return;
    $("pannello").hidden = true;
    $("btn-elenco").setAttribute("aria-expanded", "false");
    $("btn-elenco").focus();
  }
  // Condividi su WhatsApp: messaggio già scritto con il link all'app (?ref=whatsapp per GoatCounter)
  const linkApp = location.origin + location.pathname + "?ref=whatsapp";
  $("btn-condividi").href = "https://wa.me/?text=" + encodeURIComponent(
    "Ti consiglio Qui-Parking: trovi parcheggi e posti auto liberi vicino a te. " +
    "Gratis e senza registrazione: " + linkApp);
  $("btn-condividi").addEventListener("click", () => {
    if (window.goatcounter && window.goatcounter.count) window.goatcounter.count({ path: "condividi-whatsapp", title: "Condividi su WhatsApp", event: true });
  });
  $("btn-elenco").addEventListener("click", apriElenco);
  $("btn-chiudi").addEventListener("click", chiudiElenco);

  // ---------- Guida ----------
  let tornaA = null;
  function apriGuida(e) {
    tornaA = e && e.currentTarget ? e.currentTarget : $("btn-guida");
    $("guida").hidden = false;
    $("guida").querySelector(".pannello-corpo").scrollTop = 0;
    $("btn-guida").setAttribute("aria-expanded", "true");
    $("btn-chiudi-guida").focus();
  }
  function chiudiGuida() {
    if ($("guida").hidden) return false;
    $("guida").hidden = true;
    $("btn-guida").setAttribute("aria-expanded", "false");
    if (tornaA && tornaA.offsetParent) tornaA.focus();
    return true;
  }
  $("btn-guida").addEventListener("click", apriGuida);
  $("btn-chiudi-guida").addEventListener("click", chiudiGuida);
  // I link dell'indice scorrono dentro la guida
  $("guida").querySelectorAll(".g-indice a").forEach((a) => a.addEventListener("click", (e) => {
    e.preventDefault();
    const dest = $("guida").querySelector(a.getAttribute("href"));
    if (dest) dest.scrollIntoView({ behavior: "smooth", block: "start" });
  }));
  $("guida-versione").textContent = "Versione " + (cfg.versione || "");
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    if (!$("filtri-lista").hidden) { apriFiltri(false); return; }
    if (!chiudiGuida()) chiudiElenco();
  });

  // ---------- Lettura vocale dei riquadri ----------
  let letturaAttiva = true;
  try { letturaAttiva = localStorage.getItem("postolibero.lettura") !== "0"; } catch (e) { /* ignora */ }
  const sintesi = window.speechSynthesis;
  // Sceglie la voce italiana più naturale installata sul telefono, in quest'ordine:
  // Premium, poi Natural/Neural, poi Migliorata (Enhanced), poi Siri, poi Google, poi le altre.
  // Le voci "buffe" dell'iPhone (Eddy, Flo, Nonna, Nonno, Reed, Rocko, Sandy, Shelley) sono escluse.
  const VOCI_BUFFE = /eloquence|\b(eddy|flo|grandma|grandpa|nonna|nonno|reed|rocko|sandy|shelley)\b/i;
  function punteggioVoce(v) {
    const n = (v.name || "") + " " + (v.voiceURI || "");
    let p = 0;
    if (/premium/i.test(n)) p = 50;
    else if (/natural|neural/i.test(n)) p = 40;
    else if (/enhanced|migliorat/i.test(n)) p = 30;
    else if (/siri/i.test(n)) p = 20;
    else if (/google/i.test(n)) p = 10;
    if (/^it[-_]IT/i.test(v.lang)) p += 2;
    if (v.localService) p += 1;
    return p;
  }
  function vocItaliana() {
    const voci = sintesi ? sintesi.getVoices() : [];
    const it = voci.filter((v) => /^it([-_]|$)/i.test(v.lang || ""));
    const buone = it.filter((v) => !VOCI_BUFFE.test((v.name || "") + " " + (v.voiceURI || "")));
    const scelta = (buone.length ? buone : it).slice().sort((a, b) => punteggioVoce(b) - punteggioVoce(a));
    return scelta[0] || null;
  }
  function leggi(testo, fine) {
    if (!sintesi || !testo) return;
    sintesi.cancel();
    const u = new SpeechSynthesisUtterance(testo);
    u.lang = "it-IT";
    const v = vocItaliana();
    if (v) u.voice = v;
    u.rate = 1;
    if (fine) u.onend = fine;
    sintesi.speak(u);
  }

  // ---------- «Ti porto lì?» a voce (v61, come Qui Car) ----------
  // Dopo la lettura del riquadro, e una pausa per guardare lo schermo, l'app chiede «Ti porto lì?»
  // (sulla tua auto «Ti porto all'auto?») e ascolta: se dici «sì» fa come il pulsante «Portami qui».
  let domanda = "3";
  try { domanda = localStorage.getItem("postolibero.domanda") || "3"; } catch (e) { /* ignora */ }
  let giroDomanda = 0;   // cambia a ogni riquadro aperto o chiuso: annulla le domande vecchie
  const Riconoscimento = window.SpeechRecognition || window.webkitSpeechRecognition;
  function ascolta() {
    if (!Riconoscimento) return Promise.resolve("");
    return new Promise((ok) => {
      const r = new Riconoscimento();
      r.lang = "it-IT"; r.interimResults = false; r.maxAlternatives = 3;
      let fatto = false;
      const fine = (t) => { if (!fatto) { fatto = true; ok(t); } };
      r.onresult = (e) => fine(Array.from(e.results[0] || []).map((a) => a.transcript).join(" "));
      r.onerror = () => fine("");
      r.onend = () => fine("");
      try { r.start(); } catch (err) { fine(""); }
      setTimeout(() => { try { r.stop(); } catch (err) { /* già fermo */ } }, 6000);
    });
  }
  const RISPOSTA_SI = /(^|[^a-zà-ù])(s[iì]|certo|ok|okay|vai|andiamo|portami|perfetto|volentieri)(?![a-zà-ù])/i;
  function chiediSePortare(pop, giro) {
    const b = pop.querySelector(".pop-vai[data-vai]");
    if (!b || domanda === "no" || !Riconoscimento || giro !== giroDomanda) return;
    const auto = b.dataset.modo === "piedi";
    setTimeout(() => {
      if (giro !== giroDomanda) return;
      leggi(auto ? "Ti porto all'auto?" : "Ti porto lì?", async () => {
        if (giro !== giroDomanda) return;
        const risposta = await ascolta();
        if (giro !== giroDomanda) return;
        if (RISPOSTA_SI.test(risposta)) {
          leggi(auto ? "Ti porto all'auto." : "Ti porto lì.");
          b.click();
        }
      });
    }, (+domanda || 0) * 1000);
  }
  mappa.on("popupopen", (e) => {
    const giro = ++giroDomanda;
    if (!letturaAttiva) return;
    const el = e.popup.getElement && e.popup.getElement();
    const pop = el ? el.querySelector(".pop") : null;
    if (pop) leggi(pop.dataset.voce, () => chiediSePortare(pop, giro));
  });
  mappa.on("popupclose", () => { giroDomanda++; if (sintesi) sintesi.cancel(); });
  if (Riconoscimento && sintesi) $("riga-domanda").hidden = false;
  $("domanda").value = domanda;
  $("domanda").addEventListener("change", (e) => {
    domanda = e.target.value;
    try { localStorage.setItem("postolibero.domanda", domanda); } catch (err) { /* ignora */ }
  });

  // ---------- Riquadri mai sopra i pulsanti (v61, come Qui Car) ----------
  // Barra in alto, pulsanti tondi a destra, «Azioni» in basso, riquadro del percorso e avviso dell'auto:
  // quando un riquadro si apre la mappa si sposta per lasciarlo nella zona libera; se poi la mappa
  // viene trascinata e il riquadro finisce sotto un pulsante, torna da solo nello spazio libero.
  function zonaLibera() {
    const m = mappa.getContainer().getBoundingClientRect();
    const z = { top: m.top + 12, left: m.left + 12, right: m.right - 12, bottom: m.bottom - 12 };
    const vis = (el) => el && !el.hidden && el.offsetParent !== null ? el.getBoundingClientRect() : null;
    const col = vis(document.querySelector(".fab-col"));
    if (col) z.right = Math.min(z.right, col.left - 8);
    for (const sel of ["#btn-aiuto", "#avviso-auto"]) {
      const r = vis(document.querySelector(sel));
      if (r && r.top < z.bottom) z.bottom = Math.min(z.bottom, r.top - 8);
    }
    const p = vis($("percorso"));
    if (p && p.bottom > z.top) z.top = p.bottom + 8;
    return z;
  }
  function spostamentoRiquadro(popup) {
    const el = popup && popup.getElement && popup.getElement();
    if (!el) return null;
    const r = el.getBoundingClientRect(), z = zonaLibera();
    let dx = 0, dy = 0;
    if (r.right > z.right) dx = r.right - z.right;
    if (r.left - dx < z.left) dx = r.left - z.left;
    if (r.bottom > z.bottom) dy = r.bottom - z.bottom;
    if (r.top - dy < z.top) dy = r.top - z.top;   // troppo alto per lo spazio: si vede l'inizio del riquadro
    return { dx: Math.round(dx), dy: Math.round(dy) };
  }
  let riquadroInSpostamento = false;
  function liberaRiquadro(popup) {
    const s = spostamentoRiquadro(popup);
    if (!s || (Math.abs(s.dx) < 2 && Math.abs(s.dy) < 2)) return;
    riquadroInSpostamento = true;
    stato.seguiGps = false;   // altrimenti al prossimo GPS la mappa tornerebbe indietro
    mappa.panBy([s.dx, s.dy], { animate: true, duration: 0.25 });
  }
  mappa.on("popupopen", (e) => { requestAnimationFrame(() => liberaRiquadro(e.popup)); });
  mappa.on("moveend", () => {
    if (riquadroInSpostamento) { riquadroInSpostamento = false; return; }
    const popup = mappa._popup;
    if (!popup || !mappa.hasLayer(popup)) return;
    liberaRiquadro(popup);
  });
  window.addEventListener("resize", () => { if (mappa._popup && mappa.hasLayer(mappa._popup)) liberaRiquadro(mappa._popup); });
  if (!sintesi) { $("riga-lettura").hidden = true; }
  $("lettura").value = letturaAttiva ? "1" : "0";
  $("lettura").addEventListener("change", (e) => {
    letturaAttiva = e.target.value === "1";
    try { localStorage.setItem("postolibero.lettura", letturaAttiva ? "1" : "0"); } catch (err) { /* ignora */ }
    if (letturaAttiva) leggi("Lettura vocale attiva.");
    else if (sintesi) sintesi.cancel();
  });

  // ---------- Mostra / Nascondi impostazioni (pagina Elenco) ----------
  // Chiuse all'inizio; la scelta resta salvata.
  (function () {
    const K = "postolibero.impostazioni";
    function imposta(aperte, salva) {
      $("impostazioni").hidden = !aperte;
      $("btn-impostazioni").setAttribute("aria-expanded", aperte ? "true" : "false");
      $("btn-impostazioni-testo").textContent = aperte ? "Nascondi impostazioni" : "Mostra impostazioni";
      if (salva) { try { localStorage.setItem(K, aperte ? "1" : "0"); } catch (e) { /* ignora */ } }
    }
    let aperte = false;
    try { aperte = localStorage.getItem(K) === "1"; } catch (e) { /* ignora */ }
    imposta(aperte, false);
    $("btn-impostazioni").addEventListener("click", () => imposta($("impostazioni").hidden, true));
  })();

  // ---------- Auto-refresh ----------
  // Ogni N secondi fa come premere "posizione" e poi "aggiorna".
  // I parcheggi di OpenStreetMap vengono riscaricati solo se ti sei spostato o dopo 10 minuti,
  // per non sovraccaricare i server pubblici; segnalazioni e posti in tempo reale ogni volta.
  let timerAuto;
  function autoAggiorna() {
    if (document.hidden || !stato.gps) return;
    stato.seguiGps = true;
    stato.centro = { lat: stato.gps.lat, lon: stato.gps.lon, daGps: true };
    if (Percorso.attivo()) mappa.panTo([stato.gps.lat, stato.gps.lon]);
    else mappa.setView([stato.gps.lat, stato.gps.lon], 16);
    carica(false);
  }
  function impostaAuto(sec) {
    clearInterval(timerAuto);
    if (sec > 0) timerAuto = setInterval(autoAggiorna, sec * 1000);
    autoAttivo = sec > 0;
    aggiornaSchermoAcceso();
    try { localStorage.setItem("postolibero.auto", String(sec)); } catch (e) { /* ignora */ }
  }

  // ---------- Schermo sempre acceso (Wake Lock) ----------
  // Con l'auto-refresh attivo il telefono non va in standby. Il browser toglie il blocco da solo
  // quando l'app va in secondo piano o il telefono viene bloccato: al ritorno lo si richiede.
  let autoAttivo = false, bloccoSchermo = null, richiestaInCorso = false;
  let schermoPerSalvaschermo = false;   // il salvaschermo è aperto o sta per aprirsi da solo
  const vuoleSchermo = () => autoAttivo || schermoPerSalvaschermo || Percorso.attivo();   // col percorso sulla mappa lo schermo resta acceso
  function mostraOcchio() {
    $("occhio").hidden = !bloccoSchermo;
    $("occhio-mini").hidden = !bloccoSchermo;   // l'occhio si vede anche con le impostazioni chiuse
    if (bloccoSchermo) { $("nota-schermo").hidden = true; clearTimeout(timerAvvisoSchermo); tentativiSchermo = 0; }   // lo schermo resta acceso: niente avviso
  }
  let timerAvvisoSchermo = null, tentativiSchermo = 0;
  async function aggiornaSchermoAcceso() {
    const vuole = vuoleSchermo() && document.visibilityState === "visible";
    if (!vuole) {
      if (bloccoSchermo) { const b = bloccoSchermo; bloccoSchermo = null; b.release().catch(() => {}); }
      mostraOcchio();
      return;
    }
    if (!("wakeLock" in navigator)) {
      avvisaSchermo("Questo browser non permette di tenere lo schermo acceso (serve iOS 16.4 o più recente).");
      mostraOcchio();
      return;
    }
    if (bloccoSchermo || richiestaInCorso) { mostraOcchio(); return; }
    richiestaInCorso = true;
    try {
      const b = await navigator.wakeLock.request("screen");
      b.addEventListener("release", () => { if (bloccoSchermo === b) { bloccoSchermo = null; mostraOcchio(); } });
      if (vuoleSchermo() && document.visibilityState === "visible") bloccoSchermo = b;
      else b.release().catch(() => {});
    } catch (e) {
      if (e && e.name === "NotAllowedError") {
        // iPhone: lo schermo resta acceso solo se la richiesta parte da un tocco. All'apertura dell'app e ogni volta
        // che ci si torna non c'è ancora stato un tocco: lo si chiede con una nota (sparisce appena funziona).
        $("nota-schermo").textContent = "Per tenere lo schermo sempre acceso tocca una volta lo schermo (il telefono lo chiede ogni volta che apri o riapri l'app).";
        $("nota-schermo").hidden = false;
        richiestaInCorso = false;
        mostraOcchio();
        return;
      }
      // Il primo tentativo spesso fallisce (iPhone: finché non si tocca lo schermo, o mentre l'app torna in primo piano).
      // Si riprova dopo 3 secondi; l'avviso compare solo se anche allora lo schermo non resta acceso.
      const testo = "Il telefono non permette di tenere lo schermo acceso" +
        (e && e.name ? " (" + e.name + (e.message ? ": " + e.message : "") + ")" : "") +
        ". Se è attivo il Risparmio energetico, disattivalo.";
      clearTimeout(timerAvvisoSchermo);
      if (++tentativiSchermo > 3) { if (toccato) avvisaSchermo(testo); }   // dopo 3 riprove non insiste più
      else timerAvvisoSchermo = setTimeout(async () => {
        await aggiornaSchermoAcceso();
        const vuoleAncora = vuoleSchermo() && document.visibilityState === "visible";
        if (vuoleAncora && !bloccoSchermo && toccato) avvisaSchermo(testo);
      }, 3000);
    }
    richiestaInCorso = false;
    mostraOcchio();
  }
  // Spiega una sola volta perché lo schermo non resta acceso, e lo scrive anche nella pagina Elenco
  let avvisoSchermoDato = false, toccato = false;
  function avvisaSchermo(testo) {
    $("nota-schermo").textContent = testo;
    $("nota-schermo").hidden = false;
    if (!avvisoSchermoDato) { avvisoSchermoDato = true; toast(testo); }
  }
  document.addEventListener("visibilitychange", aggiornaSchermoAcceso);
  // Alcuni browser concedono il blocco solo dopo un tocco: si riprova al primo tocco
  // Su iPhone il tocco "vale" alla fine (touchend / click), non quando il dito appoggia (pointerdown):
  // la richiesta fatta in pointerdown viene rifiutata con NotAllowedError.
  const riprovaAlTocco = () => { toccato = true; if (vuoleSchermo() && !bloccoSchermo) { tentativiSchermo = 0; aggiornaSchermoAcceso(); } };
  ["touchend", "click", "keydown"].forEach((ev) => document.addEventListener(ev, riprovaAlTocco, { passive: true, capture: true }));
  document.addEventListener("pointerdown", () => { toccato = true; }, { passive: true });
  let secAuto = cfg.autoRefreshSecondi ?? 120;
  try {
    const salvato = localStorage.getItem("postolibero.auto");
    if (salvato !== null && ["0", "30", "60", "120"].includes(salvato)) secAuto = +salvato;
  } catch (e) { /* ignora */ }
  $("auto-refresh").value = String(secAuto);
  impostaAuto(secAuto);
  $("sfondo").value = sfondoAttivo;
  $("sfondo").addEventListener("change", (e) => impostaSfondo(e.target.value));
  $("suoni").value = suoniAttivi ? "1" : "0";
  $("suoni").addEventListener("change", (e) => {
    suoniAttivi = e.target.value === "1";
    try { localStorage.setItem("postolibero.suoni", suoniAttivi ? "1" : "0"); } catch (err) { /* ignora */ }
    sbloccaAudio();
    if (suoniAttivi) setTimeout(SUONO.aggiornato, 150); // prova
  });
  $("auto-refresh").addEventListener("change", (e) => {
    impostaAuto(+e.target.value);
    toast(+e.target.value ? `Auto-refresh ogni ${e.target.value} secondi` : "Auto-refresh disattivato");
  });

  // Aggiornamenti periodici: segnalazioni ogni minuto, tutto ogni 3 minuti
  setInterval(async () => { await caricaSegnalazioni(); render(); }, 60000);
  setInterval(async () => {
    if (!stato.centro || stato.caricando) return;
    stato.reale = await caricaOpenData(stato.centro.lat, stato.centro.lon, stato.raggio).catch(() => stato.reale);
    render();
  }, 180000);

  // Numero di versione nell'ultima riga della pagina Elenco
  $("elenco-versione").textContent = "Versione " + (cfg.versione || "");

  $("btn-libero").disabled = true;
  $("btn-parcheggiato").disabled = true;

  // ---------- La tua auto: parcheggio salvato da solo ----------
  // 1. Con l'app aperta: se si va oltre guidaKmh per almeno guidaSecondi e poi si resta fermi
  //    (entro sostaMetri) per sostaSecondi, il punto della sosta viene salvato da solo e compare
  //    "Parcheggio salvato · Annulla".
  // 2. Alla riapertura: se l'ultima posizione registrata era in auto (da meno di dedottoOre) e ora
  //    si è fermi o a piedi lì vicino, l'auto viene messa in quell'ultimo punto.
  // L'utente corregge solo se serve: trascina il segnaposto o usa "Sposta dove sono".
  // ---------- Casa e Lavoro (zone private, solo su questo telefono) ----------
  // Dentro queste zone l'auto non viene salvata da sola e il posto non viene mai segnalato agli altri
  // (né "occupato" né "libero"), così l'indirizzo non compare. Si impostano con "Imposta qui" nell'Elenco.
  const Zone = (function () {
    const K = "postolibero.zone", R = (cfg.zonePrivateMetri || 150);
    const NOMI = { casa: "Casa", lavoro: "Lavoro" };
    const ICONE = { casa: `<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path d="M3 11.5 12 4l9 7.5M5.5 9.8V20h13V9.8" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linejoin="round" stroke-linecap="round"/><path d="M10 20v-5h4v5" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linejoin="round"/></svg>`, lavoro: `<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><rect x="3" y="7.5" width="18" height="12" rx="2" fill="none" stroke="currentColor" stroke-width="2.2"/><path d="M9 7.5V5.5a1.5 1.5 0 0 1 1.5-1.5h3A1.5 1.5 0 0 1 15 5.5v2M3 12.5h18" fill="none" stroke="currentColor" stroke-width="2.2"/></svg>` };
    let zone = {};
    try { zone = JSON.parse(localStorage.getItem(K) || "{}") || {}; } catch (e) { zone = {}; }
    const strato = L.layerGroup().addTo(mappa);
    function salva() { try { localStorage.setItem(K, JSON.stringify(zone)); } catch (e) { /* ignora */ } }
    function dentro(lat, lon) {
      if (lat == null || lon == null) return null;
      for (const k of Object.keys(zone)) if (zone[k] && PL.distanza(lat, lon, zone[k].lat, zone[k].lon) <= R) return NOMI[k];
      return null;
    }
    function disegna() {
      strato.clearLayers();
      for (const k of Object.keys(NOMI)) {
        const z = zone[k];
        const riga = document.querySelector(`.zona-riga[data-zona="${k}"]`);
        if (riga) {
          riga.querySelector(".zona-stato").textContent = z ? "impostata" : "non impostata";
          riga.querySelector('[data-azione="togli"]').hidden = !z;
          riga.classList.toggle("impostata", !!z);
        }
        if (!z) continue;
        L.circle([z.lat, z.lon], { radius: R, color: "#8a8aff", weight: 1, dashArray: "4 6", fillOpacity: .05, interactive: false }).addTo(strato);
        L.marker([z.lat, z.lon], { icon: L.divIcon({ className: "", html: `<div class="mk-zona">${ICONE[k]}</div>`, iconSize: [30, 30], iconAnchor: [15, 15] }),
          interactive: false, zIndexOffset: 400 }).addTo(strato);
      }
    }
    document.querySelectorAll(".zona-riga").forEach((riga) => {
      const k = riga.dataset.zona;
      riga.querySelector('[data-azione="imposta"]').addEventListener("click", () => {
        const g = stato.gps;
        if (!g) { toast("Serve la tua posizione GPS: aspetta qualche secondo e riprova."); return; }
        if (g.acc > 50) { toast("Posizione poco precisa (±" + Math.round(g.acc) + " m). Riprova all'aperto."); return; }
        if (zone[k] && !confirm("Spostare " + NOMI[k] + " nella posizione attuale?")) return;
        zone[k] = { lat: +g.lat.toFixed(5), lon: +g.lon.toFixed(5) };
        salva(); disegna();
        try { Registro.evento(NOMI[k] + " impostata qui"); } catch (e) { /* ignora */ }
        toast(NOMI[k] + " impostata qui: entro " + R + " m l'auto non viene salvata e il posto non viene segnalato.");
      });
      riga.querySelector('[data-azione="togli"]').addEventListener("click", () => {
        if (!confirm("Togliere " + NOMI[k] + "?")) return;
        delete zone[k]; salva(); disegna();
        toast(NOMI[k] + " tolta");
      });
    });
    disegna();
    return { dentro };
  })();

  // ---------- Registro di prova (solo per chi lo attiva, resta sul telefono) ----------
  // Ogni 10 secondi scrive posizione, precisione, velocità e stato (in moto / sosta / parcheggiata),
  // più gli eventi (auto salvata, ripartenza, posto libero inviato, Annulla, app in secondo piano...).
  // È nascosto: si mostra e si attiva toccando 7 volte "Versione …" in fondo alla pagina Elenco
  // (o aprendo l'app con ?registro=1). I dati restano in questo telefono finché non si tocca "Invia".
  // ---------- Sensori di movimento (v66, solo prova) ----------
  // Accelerometro e giroscopio del telefono (DeviceMotionEvent), letti solo con l'app aperta e solo
  // col registro di prova acceso. Per ora NON decidono niente: ogni riga del registro riceve
  // intensità del movimento, rotazione, passi stimati e uno "stato secondo i sensori", da confrontare
  // con lo stato calcolato col GPS. Servirà a tarare il rilevamento quando Qui Car leggerà i sensori
  // anche in background. Sull'iPhone il permesso si chiede con un tocco su «Attiva sensori».
  const Sensori = (function () {
    const K_PERMESSO = "postolibero.sensori";
    const M = window.DeviceMotionEvent;
    const serveIlPermesso = !!(M && typeof M.requestPermission === "function");
    let ascolto = false, letture = 0, primaLettura = 0;
    let campioni = [];          // { t, m: accelerazione senza gravità (m/s²), r: rotazione (°/s) }
    let passi = [];             // istanti dei passi riconosciuti
    let filtrata = 0, sopra = false, ultimoPasso = 0, gravita = 9.81;

    function suMoto(e) {
      const t = Date.now();
      let m = null;
      const a = e.acceleration;
      if (a && a.x != null) m = Math.hypot(a.x, a.y, a.z);
      else {
        const g = e.accelerationIncludingGravity;
        if (g && g.x != null) { const tot = Math.hypot(g.x, g.y, g.z); gravita = gravita * 0.99 + tot * 0.01; m = Math.abs(tot - gravita); }
      }
      if (m == null || !isFinite(m)) return;
      const rr = e.rotationRate;
      const r = rr && rr.alpha != null ? Math.hypot(rr.alpha, rr.beta || 0, rr.gamma || 0) : null;
      letture++;
      if (!primaLettura) primaLettura = t;
      campioni.push({ t, m, r });
      // passi: picchi del segnale filtrato sopra 1,2 m/s², distanti tra 0,3 e 1,5 s (camminata: circa 2 al secondo)
      filtrata = filtrata * 0.75 + m * 0.25;
      if (!sopra && filtrata > 1.2) {
        sopra = true;
        if (t - ultimoPasso >= 300) { passi.push(t); ultimoPasso = t; }
      } else if (sopra && filtrata < 0.7) sopra = false;
      if (campioni.length > 1500) pulisci(t);
    }
    function pulisci(t) {
      campioni = campioni.filter((c) => t - c.t <= 10000);
      passi = passi.filter((p) => t - p <= 10000);
    }
    function avvia() {
      if (ascolto || !M) return;
      window.addEventListener("devicemotion", suMoto, { passive: true });
      ascolto = true;
      mostraStato();
      setTimeout(mostraStato, 3000);
    }
    function ferma() {
      if (!ascolto) return;
      window.removeEventListener("devicemotion", suMoto);
      ascolto = false; campioni = []; passi = [];
      mostraStato();
    }
    function chiedi() {   // dentro un tocco
      if (!M) { mostraStato(); return; }
      if (!serveIlPermesso) { segna("1"); avvia(); try { Registro.evento("sensori attivati"); } catch (e) { /* ignora */ } return; }
      M.requestPermission().then((r) => {
        segna(r === "granted" ? "1" : "no");
        if (r === "granted") { avvia(); try { Registro.evento("sensori attivati"); } catch (e) { /* ignora */ } }
        else mostraStato();
      }).catch(() => { segna("no"); mostraStato(); });
    }
    const segna = (v) => { try { localStorage.setItem(K_PERMESSO, v); } catch (e) { /* ignora */ } };
    const letto = () => { try { return localStorage.getItem(K_PERMESSO); } catch (e) { return null; } };

    // riassunto degli ultimi 10 secondi (null se i sensori non sono attivi)
    function dati() {
      if (!ascolto) return null;
      const t = Date.now();
      pulisci(t);
      if (campioni.length < 20) return { mov: null, rot: null, passi: null, stato: "nessuna lettura" };
      const mov = Math.sqrt(campioni.reduce((s, c) => s + c.m * c.m, 0) / campioni.length);
      const conR = campioni.filter((c) => c.r != null);
      const rot = conR.length ? conR.reduce((s, c) => s + c.r, 0) / conR.length : null;
      const n = passi.length;
      // passi regolari: intervalli tra 0,35 e 1,2 s
      let regolari = 0;
      for (let i = 1; i < passi.length; i++) { const d = passi[i] - passi[i - 1]; if (d >= 350 && d <= 1200) regolari++; }
      let st;
      if (mov < 0.12 && (rot == null || rot < 8)) st = "fermo";
      else if (regolari >= 7) st = "a piedi";
      else if (mov < 1.2 && n <= 3) st = "in auto";
      else st = "movimento";
      return { mov, rot, passi: n, stato: st };
    }
    function mostraStato() {
      const el = $("sensori-stato");
      if (!el) return;
      if (!M) el.textContent = "non disponibili su questo telefono";
      else if (ascolto) {
        const sec = primaLettura ? (Date.now() - primaLettura) / 1000 : 0;
        el.textContent = letture && sec > 1 ? "attivi · " + Math.round(letture / sec) + " letture al secondo" : "attivi · in attesa delle prime letture";
      }
      else if (letto() === "no") el.textContent = "permesso negato: tocca Attiva per riprovare";
      else el.textContent = "spenti";
      $("sensori-attiva").textContent = ascolto ? "Spegni" : "Attiva";
    }
    $("sensori-attiva").addEventListener("click", () => {
      if (ascolto) { ferma(); segna("spenti"); try { Registro.evento("sensori spenti"); } catch (e) { /* ignora */ } }
      else chiedi();
    });
    // già permessi una volta: si riaccendono da soli (sull'iPhone al primo tocco)
    function riprendi() {
      if (letto() !== "1" || ascolto) return;
      if (!serveIlPermesso) avvia();
      else document.addEventListener("touchend", () => { if (letto() === "1" && !ascolto) chiedi(); }, { once: true, passive: true });
    }
    mostraStato();
    return { dati, riprendi, ferma };
  })();

  const Registro = (function () {
    const K = "postolibero.registro", K_ON = "postolibero.registro.attivo", MAX = 3000;
    let righe = [];
    try { righe = JSON.parse(localStorage.getItem(K) || "[]"); } catch (e) { righe = []; }
    let acceso = false;
    try { acceso = localStorage.getItem(K_ON) === "1"; } catch (e) { /* ignora */ }
    let daSalvare = false;
    function salva() {
      if (!daSalvare) return;
      daSalvare = false;
      try { localStorage.setItem(K, JSON.stringify(righe)); }
      catch (e) { righe = righe.slice(-1000); try { localStorage.setItem(K, JSON.stringify(righe)); } catch (e2) { /* ignora */ } }
    }
    setInterval(salva, 30000);
    window.addEventListener("pagehide", salva);
    const due = (n) => String(n).padStart(2, "0");
    const ora = (t) => { const d = new Date(t); return `${d.getFullYear()}-${due(d.getMonth() + 1)}-${due(d.getDate())} ${due(d.getHours())}:${due(d.getMinutes())}:${due(d.getSeconds())}`; };
    function aggiungi(r, subito) {
      if (!acceso) return;
      righe.push(r);
      if (righe.length > MAX) righe.splice(0, righe.length - MAX);
      daSalvare = true;
      if (subito) salva();
      conta();
    }
    // d: { lat, lon, acc, v, fonte, stato, auto, dist }
    function riga(d) {
      const n = (x, k) => (x == null || !isFinite(x)) ? "" : +(+x).toFixed(k);
      const s = Sensori.dati() || {};   // v66: ultimi 10 s dei sensori di movimento (vuoto se spenti)
      aggiungi([Date.now(), n(d.lat, 6), n(d.lon, 6), n(d.acc, 0), n(d.v, 1), d.fonte || "", d.stato || "", d.auto || "", n(d.dist, 0), d.evento || "",
        n(s.mov, 2), n(s.rot, 0), s.passi == null ? "" : s.passi, s.stato || ""], !!d.evento);
    }
    function evento(testo, d) { riga(Object.assign({}, d || {}, { evento: testo })); }
    const INTESTA = "ora;lat;lon;precisione_m;velocita_kmh;fonte_velocita;stato;auto;distanza_auto_m;evento;movimento_ms2;rotazione_gradi_s;passi_10s;stato_sensori";
    function csv() { return INTESTA + "\n" + righe.map((r) => [ora(r[0])].concat(r.slice(1)).concat(["", "", "", ""].slice(0, Math.max(0, 14 - r.length))).map((x) => String(x).replace(/;/g, ",")).join(";")).join("\n"); }
    function conta() { const el = $("registro-conta"); if (el) el.textContent = righe.length + (righe.length === 1 ? " riga" : " righe"); }

    // ---- interfaccia nella pagina Elenco (nascosta finché non la si attiva) ----
    function mostraSezione(si) { $("registro-sezione").hidden = !si; }
    function imposta(si) {
      acceso = si;
      try { localStorage.setItem(K_ON, si ? "1" : "0"); } catch (e) { /* ignora */ }
      $("registro-attivo").value = si ? "1" : "0";
      if (si) { evento("registro acceso"); Sensori.riprendi(); }
      else Sensori.ferma();   // v66: i sensori lavorano solo col registro acceso
    }
    mostraSezione(acceso);
    $("registro-attivo").value = acceso ? "1" : "0";
    if (acceso) Sensori.riprendi();
    conta();
    $("registro-attivo").addEventListener("change", (e) => imposta(e.target.value === "1"));
    let tocchi = 0, timerTocchi = null;
    $("elenco-versione").addEventListener("click", () => {
      tocchi++;
      clearTimeout(timerTocchi);
      timerTocchi = setTimeout(() => { tocchi = 0; }, 3000);
      if (tocchi < 7) return;
      tocchi = 0;
      const visibile = $("registro-sezione").hidden;
      mostraSezione(visibile);
      imposta(visibile);
      toast(visibile ? "Registro di prova acceso (solo su questo telefono)" : "Registro di prova spento e nascosto");
    });
    try {
      const qs = new URLSearchParams(location.search);
      if (qs.has("registro")) { mostraSezione(true); imposta(qs.get("registro") !== "0"); }
    } catch (e) { /* ignora */ }
    $("registro-cancella").addEventListener("click", () => {
      if (!confirm("Cancellare tutto il registro?")) return;
      righe = []; daSalvare = true; salva(); conta();
      toast("Registro cancellato");
    });
    $("registro-vedi").addEventListener("click", () => {
      const ultime = righe.slice(-80).reverse().map((r) => {
        const [t, la, lo, acc, v, fonte, st, auto, dist, ev, mov, rot, np, sst] = r;
        return ora(t).slice(11) + "  " + (ev ? "▶ " + ev + "  " : "") + (v === "" ? "–" : v + " km/h") + (fonte ? " (" + fonte + ")" : "") +
          "  " + st + "  · auto: " + (auto || "–") + (dist !== "" ? " a " + dist + " m" : "") + (acc !== "" ? "  ±" + acc + " m" : "") +
          (sst ? "  · sensori: " + sst + (mov !== "" ? " " + mov + " m/s²" : "") + (np !== "" ? ", " + np + " passi" : "") : "");
      });
      $("registro-testo").textContent = ultime.length ? ultime.join("\n") : "Ancora nessuna riga.";
      $("registro-vista").hidden = false;
    });
    $("registro-chiudi").addEventListener("click", () => { $("registro-vista").hidden = true; });
    $("registro-condividi").addEventListener("click", async () => {
      salva();
      const testo = csv();
      const nome = "registro-qui-parking-" + ora(Date.now()).replace(/[: ]/g, "-") + ".csv";
      try {
        const file = new File([testo], nome, { type: "text/csv" });
        if (navigator.canShare && navigator.canShare({ files: [file] })) { await navigator.share({ files: [file], title: "Registro Qui-Parking" }); return; }
      } catch (e) { if (e && e.name === "AbortError") return; }
      try { await navigator.clipboard.writeText(testo); toast("Registro copiato: incollalo in un messaggio"); return; } catch (e) { /* ignora */ }
      const a = document.createElement("a");
      a.href = URL.createObjectURL(new Blob([testo], { type: "text/csv" })); a.download = nome; a.click();
    });
    return { riga, evento, acceso: () => acceso };
  })();
  document.addEventListener("visibilitychange", () => Registro.evento(document.hidden ? "app in secondo piano" : "app di nuovo aperta"));
  Registro.evento("avvio app (versione " + (cfg.versione || "") + ")");

  Auto = (function () {
    const C = Object.assign({ guidaKmh: 20, guidaSecondi: 45, sostaSecondi: 90, sostaMetri: 40, dedottoOre: 8, dedottoMetri: 2000, liberaKmh: 10, liberaDalPostoMetri: 100, liberaSecondi: 3, liberaMetri: 3000, liberaDopoMinuti: 2, precisioneMax: 20, saltoKmh: 150, precisioneVelocita: 30, mediaPunti: 5, confermaMetri: 50, confermaSecondi: 60, camminaMinKmh: 2.5, camminaMaxKmh: 7 }, cfg.parcheggioAuto || {});
    const K_AUTO = "postolibero.auto.posto", K_GUIDA = "postolibero.auto.guida", K_ATTIVO = "postolibero.auto.attivo";
    const leggi = (k) => { try { return JSON.parse(localStorage.getItem(k) || "null"); } catch (e) { return null; } };
    const scrivi = (k, v) => { try { v == null ? localStorage.removeItem(k) : localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* ignora */ } };
    let attivo = true;
    try { attivo = localStorage.getItem(K_ATTIVO) !== "0"; } catch (e) { /* ignora */ }
    let posto = leggi(K_AUTO);          // { lat, lon, t, modo: "auto" | "manuale" | "dedotto" | "corretto" }
    let precedente = null;              // per "Annulla"
    let prima = null;                   // fix precedente, per calcolare la velocità
    let inizioGuida = null, inGuida = false, sosta = null, ultimaScrittura = 0, controllatoAvvio = false;
    let veloceDa = null, liberato = null, pausaFino = 0;
    let ultimaV = null, ultimaVT = 0, ultimoPasso = 0;
    let ultimoFix = null;   // per il registro di prova   // per il salvaschermo   // ripartenza: oltre liberaKmh il vecchio posto diventa libero
    const strato = L.layerGroup().addTo(mappa);
    let marker = null;

    function velocitaKmh(p) {
      // v65: posizioni poco precise (oltre 30 m: palazzi alti, garage) non danno velocità, né del GPS né calcolata
      if (p.coords.accuracy > C.precisioneVelocita) return null;
      if (p.coords.speed != null && p.coords.speed >= 0) return p.coords.speed * 3.6 <= 200 ? p.coords.speed * 3.6 : null;
      if (!prima) return null;
      const dt = (p.timestamp - prima.t) / 1000;
      if (dt < 2) return null;
      const v = PL.distanza(prima.lat, prima.lon, p.coords.latitude, p.coords.longitude) / dt * 3.6;
      return v <= C.saltoKmh ? v : null;   // salti impossibili tra due punti: un errore del segnale
    }
    // v65: velocità "pulita" = mediana delle ultime 5 velocità (degli ultimi 20 s). Rispetto alla media
    // un singolo salto del GPS non sposta il risultato, quindi niente camminate o ripartenze fantasma.
    let ultimeV = [];
    function velocitaPulita(v, t) {
      if (v == null) return null;
      ultimeV.push({ v, t });
      ultimeV = ultimeV.filter((x) => t - x.t <= 20000).slice(-C.mediaPunti);
      const s = ultimeV.map((x) => x.v).sort((a, b) => a - b);
      const m = s.length >> 1;
      return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
    }
    // v65: il parcheggio è "confermato" quando dopo la sosta ci si allontana a piedi. Salvato a mano
    // o corretto a mano vale come confermato; le auto salvate prima della v65 (senza il campo) anche.
    const confermato = (p) => !!p && (p.confermato !== false || p.modo === "manuale" || p.modo === "corretto");
    let ultimoCammino = null, fixPrecedenteT = 0;
    function controllaConferma(lat, lon, t, v, acc) {
      const pausa = t - fixPrecedenteT;   // da quanto non arrivava una posizione (app chiusa o in secondo piano)
      fixPrecedenteT = t;
      if (!posto || confermato(posto)) { ultimoCammino = null; return; }
      const dist = PL.distanza(lat, lon, posto.lat, posto.lon);
      const passo = v != null && v >= C.camminaMinKmh && v <= C.camminaMaxKmh && !(acc > C.precisioneVelocita);
      if (passo && ultimoCammino != null) posto.cammino = (posto.cammino || 0) + Math.min(10, (t - ultimoCammino) / 1000);
      if (v != null) ultimoCammino = passo ? t : null;   // una posizione senza velocità non interrompe il tratto a piedi
      // riaperta l'app lontano dall'auto, a piedi, qualche minuto dopo: il tratto a piedi c'è stato ad app chiusa
      // (oltre 50 m dall'auto, oppure dopo più di 5 minuti senza posizioni: l'app era chiusa e tu eri altrove)
      const riaperta = pausa > 60000 && !(v > C.camminaMaxKmh) && t - (posto.dal || posto.t || 0) > 3 * 60000 &&
        (dist > C.confermaMetri || pausa > 5 * 60000);
      if (riaperta || (dist > C.confermaMetri && (posto.cammino || 0) >= C.confermaSecondi)) {
        posto.confermato = true;
        scrivi(K_AUTO, posto);
        Registro.evento("parcheggio confermato: ti sei allontanato a piedi (" + Math.round(dist) + " m" + (riaperta ? ", app riaperta" : ", " + Math.round(posto.cammino) + " s a piedi") + ")", datiRegistro());
      } else if (passo && Math.round(posto.cammino) % 15 === 0) scrivi(K_AUTO, posto);
    }

    function posizione(p) {
      const lat = p.coords.latitude, lon = p.coords.longitude, t = p.timestamp || Date.now();
      const vGrezza = velocitaKmh(p);
      const v = velocitaPulita(vGrezza, t);
      ultimoFix = { lat, lon, acc: p.coords.accuracy, v, t: Date.now(),
        fonte: (p.coords.speed != null && p.coords.speed >= 0) ? "gps" : (v != null ? "calcolata" : "") };
      if (v != null) { ultimaV = v; ultimaVT = Date.now(); if (v >= 2 && v < 9) ultimoPasso = Date.now(); }
      if (!controllatoAvvio) { controllatoAvvio = true; deduciAllAvvio(lat, lon, t, v); }
      controllaConferma(lat, lon, t, v, p.coords.accuracy);
      // Auto salvata (a mano o da sola) e ora si è a più di 100 m dall'auto e oltre i 10 km/h: il posto è stato lasciato
      const lontano = posto && PL.distanza(lat, lon, posto.lat, posto.lon) > C.liberaDalPostoMetri;
      if (posto && t > pausaFino && lontano && v != null && v > C.liberaKmh) {
        if (veloceDa == null) veloceDa = t;
        if (t - veloceDa >= C.liberaSecondi * 1000) { veloceDa = null; lasciaLibero(lat, lon, t); }
      } else if (v != null) veloceDa = null;   // un fix senza velocità non azzera il conteggio
      if (!attivo) { if (!prima || t - prima.t >= 2000) prima = { lat, lon, t }; return; }
      if (v != null && v >= C.guidaKmh) {
        if (inizioGuida == null) inizioGuida = t;
        if (t - inizioGuida >= C.guidaSecondi * 1000) inGuida = true;
        sosta = null;
        if (inGuida && t - ultimaScrittura > 15000) { scrivi(K_GUIDA, { lat, lon, t }); ultimaScrittura = t; }
      } else if (v != null ? v < 6 : (inGuida && sosta)) {
        // v65: una posizione senza velocità (poco precisa, per esempio alla riapertura dell'app) non interrompe una sosta già iniziata
        if (!inGuida) inizioGuida = null;
        if (inGuida) {
          // v55: le posizioni poco precise (garage, palazzi: ±20 m e oltre) non spostano il punto della sosta,
          // altrimenti l'auto viene salvata dove il GPS "salta" invece che dove si è fermata
          const precisa = !(p.coords.accuracy > C.precisioneMax);
          if (!sosta) { if (precisa) sosta = { lat, lon, t }; }
          else if (precisa && PL.distanza(sosta.lat, sosta.lon, lat, lon) > C.sostaMetri) sosta = { lat, lon, t };
          else if (t - sosta.t >= C.sostaSecondi * 1000) {
            const z = Zone.dentro(sosta.lat, sosta.lon);
            if (z) Registro.evento("arrivo a " + z + ": auto non salvata", datiRegistro());
            else salva(sosta.lat, sosta.lon, "auto", sosta.t);
            inGuida = false; inizioGuida = null; sosta = null;
            scrivi(K_GUIDA, null);
          }
        }
      }
      // il punto di riferimento per la velocità avanza solo ogni 2 secondi o più
      if (!prima || t - prima.t >= 2000) prima = { lat, lon, t };
    }

    // ---- registro di prova: una riga ogni 10 secondi ----
    function datiRegistro() {
      const ora = Date.now(), f = ultimoFix && ora - ultimoFix.t < 15000 ? ultimoFix : null;
      let st;
      if (!f) st = ultimoFix ? "nessun GPS da " + Math.round((ora - ultimoFix.t) / 1000) + " s" : "nessun GPS";
      else if (inGuida && sosta) st = "fermo dopo la guida da " + Math.round((ora - sosta.t) / 1000) + " s (salva a " + C.sostaSecondi + " s)";
      else if (inGuida) st = "in moto";
      else if (inizioGuida != null) st = "in partenza da " + Math.round((ora - inizioGuida) / 1000) + " s (in moto a " + C.guidaSecondi + " s)";
      else if (ora - ultimoPasso < 30000) st = "a piedi";
      else st = "fermo";
      if (veloceDa != null) st += " · ripartenza in corso";
      if (!attivo) st += " · salvataggio da solo spento";
      const zonaQui = f && Zone.dentro(f.lat, f.lon);
      if (zonaQui) st += " · zona " + zonaQui;
      const auto = posto ? "parcheggiata (" + posto.modo + (confermato(posto) ? ", confermata" : ", da confermare a piedi " + Math.round(posto.cammino || 0) + " s") + ")" : "nessuna";
      const dist = posto && f ? PL.distanza(f.lat, f.lon, posto.lat, posto.lon) : null;
      return f ? { lat: f.lat, lon: f.lon, acc: f.acc, v: f.v, fonte: f.fonte, stato: st, auto, dist } : { stato: st, auto };
    }
    setInterval(() => { if (Registro.acceso() && !document.hidden) Registro.riga(datiRegistro()); }, 10000);

    // Alla riapertura: l'app era stata chiusa mentre si guidava
    function deduciAllAvvio(lat, lon, t, v) {
      const g = leggi(K_GUIDA);
      if (!attivo || !g) return;
      scrivi(K_GUIDA, null);
      const recente = t - g.t < C.dedottoOre * 3600000;
      const giaSalvato = posto && posto.t >= g.t;
      const vicino = PL.distanza(g.lat, g.lon, lat, lon) <= C.dedottoMetri;
      const aPiedi = v == null || v < 8;
      if (recente && !giaSalvato && vicino && aPiedi && !Zone.dentro(g.lat, g.lon)) {
        salva(g.lat, g.lon, "dedotto");
        // v65: sei già a piedi lontano dal punto: il tratto a piedi c'è stato ad app chiusa
        if (PL.distanza(g.lat, g.lon, lat, lon) > C.confermaMetri) { posto.confermato = true; scrivi(K_AUTO, posto); }
      }
    }

    function salva(lat, lon, modo, dal) {
      precedente = posto; liberato = null; pausaFino = 0;
      // dal = quando l'auto si è fermata (per il salvataggio da solo è 90 s prima del salvataggio)
      posto = { lat: +lat.toFixed(6), lon: +lon.toFixed(6), t: Date.now(), dal: dal || Date.now(), modo };
      if (modo === "auto" || modo === "dedotto") { posto.confermato = false; posto.cammino = 0; }   // v65: aspetta il tratto a piedi
      scrivi(K_AUTO, posto);
      Registro.evento("auto salvata (" + modo + ")", datiRegistro());
      disegna();
      if (modo !== "manuale") {
        avviso(modo === "dedotto" ? "Auto lasciata qui? L'ho segnata sulla mappa" : "Parcheggio salvato", true);
        if (modo === "auto") parla("Parcheggio salvato");
        if (modo === "auto") document.dispatchEvent(new CustomEvent("qp-parcheggiato"));   // il salvaschermo propone "Paga la sosta"
      }
    }
    // Ripartenza: toglie l'auto dalla mappa e segnala libero il posto dove era parcheggiata
    async function lasciaLibero(lat, lon, t, aMano) {
      const p = posto;
      precedente = p; posto = null; liberato = null;
      scrivi(K_AUTO, null);
      disegna();
      if (attivo && !aMano) { inGuida = true; inizioGuida = t; }   // si sta guidando: alla prossima sosta salva di nuovo
      const daMinuti = (Date.now() - (p.dal || p.t)) / 60000;   // v55: durata della sosta da quando l'auto si è fermata
      const zona = Zone.dentro(p.lat, p.lon);
      if (zona) {   // v57: a Casa o al Lavoro il posto non viene mai segnalato agli altri
        Registro.evento((aMano ? "posto lasciato a mano" : "ripartenza") + " da " + zona + ": auto tolta, nessuna segnalazione", datiRegistro());
        avviso(aMano ? "Auto tolta (a " + zona + " il posto non viene segnalato)" : "Sei ripartito da " + zona + ": auto tolta dalla mappa", true);
        return;
      }
      if (!aMano && !confermato(p)) {
        // v65: dopo la sosta non ti sei mai allontanato a piedi: era un semaforo, una coda o una sosta in auto
        Registro.evento("ripartenza: auto tolta senza segnalare (parcheggio non confermato a piedi)", datiRegistro());
        avviso("Sei ripartito: auto tolta dalla mappa", true);
        return;
      }
      if (!aMano && (daMinuti < C.liberaDopoMinuti || PL.distanza(p.lat, p.lon, lat, lon) > C.liberaMetri)) {
        // sosta troppo breve (un semaforo, una coda) o auto lasciata lontano da qui: nessuna segnalazione
        Registro.evento("ripartenza: auto tolta senza segnalare (" + (daMinuti < C.liberaDopoMinuti ? "sosta di " + daMinuti.toFixed(1) + " min" : "auto a " + Math.round(PL.distanza(p.lat, p.lon, lat, lon)) + " m") + ")", datiRegistro());
        avviso("Sei ripartito: auto tolta dalla mappa", true);
        return;
      }
      try {
        await Segnalazioni.invia(p.lat, p.lon, "libero");
        Registro.evento((aMano ? "posto lasciato libero a mano" : "ripartenza") + ": libero inviato", datiRegistro());
        liberato = p;
        stato.miaSegnalazione = { lat: p.lat, lon: p.lon, t: Date.now() };
        stato.ultimaSegnalazione = Date.now();
        avviso(aMano ? "Il tuo posto è segnalato libero" : "Sei ripartito: il tuo posto è segnalato libero", true);
        parla("Posto lasciato libero");
        await caricaSegnalazioni();
        render();
      } catch (e) {
        Registro.evento("ripartenza: libero NON inviato (rete)", datiRegistro());
        avviso("Sei ripartito: auto tolta dalla mappa (segnalazione non inviata)", true);
      }
    }
    // Dal menu "Ho lasciato libero il parcheggio": come la ripartenza, ma a mano e senza i controlli su durata e distanza
    function liberaOra() {
      if (!posto) return false;
      const g = stato.gps;
      lasciaLibero(g ? g.lat : posto.lat, g ? g.lon : posto.lon, Date.now(), true);
      return true;
    }
    function annulla() {
      if (precedente && !posto) pausaFino = Date.now() + 30 * 60000;   // annullata una ripartenza: per 30 minuti non ripete
      if (liberato) {   // non era la mia auto a partire: annulla anche il "libero" appena inviato
        const p = liberato; liberato = null;
        Segnalazioni.invia(p.lat, p.lon, "occupato").then(caricaSegnalazioni).then(render).catch(() => {});
      }
      posto = precedente; precedente = null;
      scrivi(K_AUTO, posto);
      Registro.evento("Annulla toccato", datiRegistro());
      disegna();
      $("avviso-auto").hidden = true;
      toast("Parcheggio annullato");
    }
    function cancella() {
      precedente = posto; posto = null;
      scrivi(K_AUTO, null);
      Registro.evento("auto tolta a mano", datiRegistro());
      mappa.closePopup();
      disegna();
      avviso("Auto tolta dalla mappa", true);
    }
    function spostaQui() {
      if (!stato.gps) { toast("Posizione non ancora disponibile."); return; }
      precedente = posto;
      posto = { lat: stato.gps.lat, lon: stato.gps.lon, t: Date.now(), modo: "corretto" };
      scrivi(K_AUTO, posto);
      mappa.closePopup();
      disegna();
      avviso("Auto spostata dove sei", true);
    }

    let timerAvviso;
    function avviso(testo, conAnnulla) {
      $("avviso-auto-testo").textContent = testo;
      $("avviso-auto-annulla").hidden = !conAnnulla;
      $("avviso-auto").hidden = false;
      clearTimeout(timerAvviso);
      timerAvviso = setTimeout(() => { $("avviso-auto").hidden = true; }, 12000);
    }
    function parla(testo) {
      const s = window.speechSynthesis;
      if (!s || !suoniAttivi || document.hidden || s.speaking) return;
      const u = new SpeechSynthesisUtterance(testo);
      u.lang = "it-IT";
      const v = vocItaliana();
      if (v) u.voice = v;
      s.speak(u);
    }

    const ICONA = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 16.5V12l1.8-4.6A2 2 0 0 1 8.7 6h6.6a2 2 0 0 1 1.9 1.4L19 12v4.5" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/><path d="M4 12.2h16v4.3H4z" fill="currentColor"/><path d="M6.5 16.5v2M17.5 16.5v2" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"/></svg>';
    const MODI = { auto: "salvata da sola", manuale: "salvata da te", dedotto: "posizione dedotta", corretto: "corretta da te" };
    const ora = (t) => new Date(t).toLocaleTimeString("it-IT", { hour: "2-digit", minute: "2-digit" });
    const giorno = (t) => new Date(t).toDateString() === new Date().toDateString() ? "oggi" : new Date(t).toLocaleDateString("it-IT", { day: "numeric", month: "long" });
    function testoPopup() {
      const d = stato.gps ? PL.distanza(stato.gps.lat, stato.gps.lon, posto.lat, posto.lon) : null;
      const voce = "La tua auto. " + (d != null ? distanzaParlata(d) + ", " + minutiParlati(d) + "." : "");
      return `<div class="pop" data-voce="${attr(voce)}"><h3>La tua auto</h3>
        <p>${giorno(posto.t)} alle ${ora(posto.t)} · ${MODI[posto.modo] || ""}</p>
        ${d != null ? `<p>${PL.formattaDistanza(d)} · ${PL.minutiA_piedi(d)} min a piedi</p>` : ""}
        <p class="fonte">Non è il posto giusto? Trascina il segnaposto dove hai lasciato l'auto.</p>
        <button type="button" class="pop-vai" data-vai="${posto.lat},${posto.lon}" data-modo="piedi" data-nome="la tua auto">Portami all'auto</button>
        <div class="pop-azioni"><button type="button" data-auto="qui">Sposta dove sono</button><button type="button" data-auto="via">Cancella</button></div></div>`;
    }
    function disegna() {
      strato.clearLayers();
      marker = null;
      if (!posto) { render(); return; }
      marker = L.marker([posto.lat, posto.lon], {
        icon: L.divIcon({ className: "", html: `<div class="mk-auto">${ICONA}</div>`, iconSize: [38, 38], iconAnchor: [19, 19] }),
        draggable: true, zIndexOffset: 900, title: "La tua auto", autoPan: true
      }).bindPopup(testoPopup, OPZ_POPUP).addTo(strato);
      marker.on("dragend", () => {
        const ll = marker.getLatLng();
        precedente = posto;
        posto = { lat: +ll.lat.toFixed(6), lon: +ll.lng.toFixed(6), t: posto.t, modo: "corretto" };
        scrivi(K_AUTO, posto);
        Registro.evento("auto spostata trascinando", datiRegistro());
        avviso("Posizione dell'auto corretta", true);
        render();
      });
      render();
    }
    // pulsanti dentro il riquadro dell'auto
    mappa.on("popupopen", (e) => {
      const el = e.popup.getElement && e.popup.getElement();
      if (!el) return;
      el.querySelectorAll("[data-auto]").forEach((b) => b.addEventListener("click", () => (b.dataset.auto === "qui" ? spostaQui() : cancella())));
    });
    $("avviso-auto-annulla").addEventListener("click", annulla);
    $("parcheggio-auto").value = attivo ? "1" : "0";
    $("parcheggio-auto").addEventListener("change", (e) => {
      attivo = e.target.value === "1";
      try { localStorage.setItem(K_ATTIVO, attivo ? "1" : "0"); } catch (err) { /* ignora */ }
      inGuida = false; inizioGuida = null; sosta = null;
      toast(attivo ? "L'app salverà da sola dove parcheggi" : "Salvataggio del parcheggio spento");
    });

    function perElenco() {
      if (!posto) return null;
      const d = stato.gps ? PL.distanza(stato.gps.lat, stato.gps.lon, posto.lat, posto.lon) : 0;
      const li = voce({ lat: posto.lat, lon: posto.lon, distanza: d }, {
        id: "auto-mia", classe: "auto-mia", icona: ICONA, titolo: "La tua auto",
        meta: [`<span>${giorno(posto.t)} alle ${ora(posto.t)}</span>`, `<span>${MODI[posto.modo] || ""}</span>`]
      });
      return li;
    }
    setTimeout(disegna, 0);
    function info() {
      const recente = Date.now() - ultimaVT < 10000;
      return { posto, attivo, inGuida, v: recente ? ultimaV : null, aPiedi: Date.now() - ultimoPasso < 30000 };
    }
    return { posizione, salva, perElenco, info, liberaOra, marker: () => marker };
  })();

  // ---------- Salvaschermo ----------
  // Schermo nero con pochi elementi grandi. Con l'auto salvata: freccia verso l'auto e distanza.
  // In guida: velocità e posti liberi segnalati vicino. Salvataggio e "posto lasciato libero"
  // continuano a funzionare (modulo Auto). Si apre col pulsante con la luna oppure da solo dopo
  // dopoSecondi senza toccare lo schermo, se si sta guidando o si va a piedi verso l'auto.
  // Si chiude con un tocco. Lo schermo resta acceso (Wake Lock) finché è aperto.
  const Salvaschermo = (function () {
    const el = $("salvaschermo");
    const K = "postolibero.salvaschermo";
    const SECONDI = (cfg.salvaschermo && cfg.salvaschermo.dopoSecondi) || 60;
    let dopo = SECONDI, aperto = false, ultimoTocco = Date.now(), angolo = null, timer = null;
    try { if (localStorage.getItem(K) === "0") dopo = 0; } catch (e) { /* ignora */ }
    $("salvaschermo-dopo").value = dopo ? "1" : "0";
    $("salvaschermo-dopo").addEventListener("change", (e) => {
      dopo = e.target.value === "1" ? SECONDI : 0;
      try { localStorage.setItem(K, dopo ? "1" : "0"); } catch (err) { /* ignora */ }
      toast(dopo ? "Il salvaschermo si apre da solo dopo 1 minuto senza tocchi, in auto o andando all'auto" : "Il salvaschermo si apre solo col pulsante con la luna");
    });

    const NOMI = ["nord", "nord-est", "est", "sud-est", "sud", "sud-ovest", "ovest", "nord-ovest"];
    function rotta(la1, lo1, la2, lo2) {
      const r = Math.PI / 180, dl = (lo2 - lo1) * r;
      const y = Math.sin(dl) * Math.cos(la2 * r);
      const x = Math.cos(la1 * r) * Math.sin(la2 * r) - Math.sin(la1 * r) * Math.cos(la2 * r) * Math.cos(dl);
      return (Math.atan2(y, x) / r + 360) % 360;
    }
    const due = (n) => String(n).padStart(2, "0");
    const oraDi = (t) => { const d = new Date(t); return due(d.getHours()) + ":" + due(d.getMinutes()); };
    function ruota(gradi) {   // gira la freccia per la via più breve (359° → 1° non fa il giro intero)
      if (angolo == null) angolo = gradi;
      else angolo += ((((gradi - angolo) % 360) + 540) % 360) - 180;
      $("ss-freccia").style.transform = "rotate(" + angolo.toFixed(1) + "deg)";
    }
    function mostra({ freccia = null, alNord = false, icona = "", grande = "", sotto = "", stato: st = "" }) {
      $("ss-freccia").hidden = freccia == null;
      document.querySelector(".ss-segno").classList.toggle("al-nord", alNord && freccia != null);   // "N" fermo in alto
      if (freccia != null) ruota(freccia);
      $("ss-icona").hidden = freccia != null;
      $("ss-icona").className = "ss-icona " + icona;
      $("ss-grande").innerHTML = grande;
      $("ss-sotto").innerHTML = sotto;
      $("ss-stato").textContent = st;
    }
    function postiVicini(lat, lon) {
      const liberi = [];
      for (const x of stato.segn || []) if (x.stato === "libero") liberi.push(PL.distanza(lat, lon, x.lat, x.lon));
      for (const l of stato.reale || []) if (l.liberi > 0 && isFinite(l.lat)) liberi.push(PL.distanza(lat, lon, l.lat, l.lon));
      const vicini = liberi.filter((d) => d <= 1000).sort((a, b) => a - b);
      return vicini;
    }

    function aggiorna() {
      if (!aperto) return;
      // dopo un po' senza tocchi torna nero (non con il foglio, il menu o un avviso aperti)
      if ($("ss-nero").hidden && $("ss-foglio").hidden && $("menu-aiuto").hidden && $("avviso-auto").hidden &&
          Date.now() - ultimoTocco >= NERO_DOPO) nero(true);
      $("ss-ora").textContent = oraDi(Date.now());
      const g = stato.gps, a = Auto.info();
      // "Paga la sosta" quando c'è l'auto salvata e non si sta guidando
      if (!a.posto && !$("ss-foglio").hidden && !$("ss-da-solo").hidden) chiudiFoglio();   // parcheggio annullato: chiude il foglio aperto da solo
      if (!g) { mostra({ icona: "", grande: "…", sotto: "In attesa della posizione GPS" }); return; }
      const v = a.v;
      if (a.inGuida || (v != null && v >= 15)) {
        const vicini = postiVicini(g.lat, g.lon);
        mostra({
          icona: "guida",
          grande: (v != null ? Math.round(v) : "–") + "<small>km/h</small>",
          sotto: vicini.length
            ? `<b>${vicini.length === 1 ? "1 posto libero" : vicini.length + " posti liberi"}</b> segnalat${vicini.length === 1 ? "o" : "i"} entro 1 km · il più vicino a ${PL.formattaDistanza(vicini[0])}`
            : "Nessun posto libero segnalato entro 1 km",
          stato: a.attivo ? "In guida · quando parcheggi salvo il posto da solo" : "In guida"
        });
        return;
      }
      if (a.posto) {
        const d = PL.distanza(g.lat, g.lon, a.posto.lat, a.posto.lon);
        const salvata = "La tua auto · salvata alle " + oraDi(a.posto.t);
        if (d <= Math.max(15, Math.min(40, g.acc || 15))) {
          mostra({ icona: "arrivato", grande: "Sei arrivato", sotto: "La tua auto è qui intorno", stato: salvata });
          return;
        }
        const b = rotta(g.lat, g.lon, a.posto.lat, a.posto.lon);
        const h = window.QuiBussola ? QuiBussola.direzione() : null;
        mostra({
          freccia: h != null ? b - h : b,
          alNord: h == null,
          grande: PL.formattaDistanza(d),
          sotto: `${PL.minutiA_piedi(d)} min a piedi · verso ${NOMI[Math.round(b / 45) % 8]}`,
          stato: h != null ? salvata : salvata + " · bussola non disponibile: la freccia è rispetto al nord (N in alto)"
        });
        return;
      }
      mostra({ icona: "", grande: "Nessuna auto", sotto: a.attivo ? "Quando parcheggi salvo il posto da solo" : "Tocca e usa «Ho parcheggiato» per salvare l'auto", stato: "" });
    }

    // Schermo tutto nero ("salva-salvaschermo"): dopo neroDopoSecondi senza tocchi, oppure subito quando il
    // salvaschermo si apre da solo. Un tocco sul nero mostra il salvaschermo; un tocco sul salvaschermo torna alla mappa.
    const NERO_DOPO = ((cfg.salvaschermo && cfg.salvaschermo.neroDopoSecondi) || 30) * 1000;
    function nero(si) {
      $("ss-nero").hidden = !si;
      if (!si) ultimoTocco = Date.now();
    }
    $("ss-nero").addEventListener("click", (e) => { e.preventDefault(); e.stopPropagation(); nero(false); });
    // un avviso ("Parcheggio salvato · Annulla", "Sei ripartito…") riaccende il salvaschermo
    new MutationObserver(() => { if (aperto && !$("avviso-auto").hidden) nero(false); })
      .observe($("avviso-auto"), { attributes: true, attributeFilter: ["hidden"] });
    function apri(subitoNero) {
      if (aperto) return;
      aperto = true; angolo = null;
      el.hidden = false;
      nero(!!subitoNero);
      schermoPerSalvaschermo = true; aggiornaSchermoAcceso();
      aggiorna();
      clearInterval(timer);
      timer = setInterval(aggiorna, 500);
    }
    function chiudi() {
      if (!aperto) return;
      chiudiFoglio(); chiudiMenu();
      aperto = false;
      el.hidden = true;
      clearInterval(timer);
      ultimoTocco = Date.now();
      controlla();
    }
    // Ogni minuto il contenuto si sposta di pochi pixel: lo schermo non si "stampa" (burn-in)
    setInterval(() => {
      if (!aperto) return;
      const dx = Math.round(Math.random() * 24 - 12), dy = Math.round(Math.random() * 24 - 12);
      $("ss-contenuto").style.transform = `translate(${dx}px, ${dy}px)`;
    }, 60000);

    // Apertura da sola: dopo "dopo" secondi senza tocchi, in guida o a piedi verso l'auto salvata
    function situazione() {
      if (Percorso.attivo()) return false;   // col percorso sulla mappa il salvaschermo non si apre da solo
      const a = Auto.info();
      return a.inGuida || (a.v != null && a.v >= 15) || (!!a.posto && a.aPiedi);
    }
    function controlla() {
      const serve = dopo > 0 && !aperto && situazione() && document.visibilityState === "visible";
      // lo schermo resta acceso già prima che si apra, altrimenti il telefono si spegnerebbe prima del minuto
      const vuole = aperto || serve;
      if (vuole !== schermoPerSalvaschermo) { schermoPerSalvaschermo = vuole; aggiornaSchermoAcceso(); }
      if (serve && Date.now() - ultimoTocco >= dopo * 1000) apri(true);   // aperto da solo: parte già nero
    }
    setInterval(controlla, 5000);


    // ---------- Paga la sosta ----------
    // Mostra le app per pagare la sosta, con quelle ammesse nel Comune dove sei (cfg.appSosta), e apre
    // quella scelta. Android: apre l'app se c'è, altrimenti il Play Store. iPhone: apre la scheda
    // dell'App Store, che mostra "Apri" se l'app è installata. Il pagamento si fa nell'app.
    const AS = cfg.appSosta || { app: [], comuni: {} };
    const K_ALTRE = "postolibero.paga.altre", K_USATE = "postolibero.paga.usate", K_COMUNI = "postolibero.paga.comuni";
    const leggiJ = (k, d) => { try { return JSON.parse(localStorage.getItem(k) || "null") || d; } catch (e) { return d; } };
    const scriviJ = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* ignora */ } };
    const normale = (t) => String(t || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").trim();
    let comune = null, comuneChiave = null, cercaInCorso = null;

    function cercaComune(lat, lon) {     // dal punto al nome del Comune (Nominatim), con memoria per zona
      const chiave = lat.toFixed(2) + "," + lon.toFixed(2);
      if (chiave === comuneChiave && comune) return Promise.resolve(comune);
      const mem = leggiJ(K_COMUNI, {});
      if (mem[chiave]) { comune = mem[chiave]; comuneChiave = chiave; return Promise.resolve(comune); }
      if (cercaInCorso) return cercaInCorso;
      const url = "https://nominatim.openstreetmap.org/reverse?format=jsonv2&zoom=10&accept-language=it&lat=" + lat.toFixed(5) + "&lon=" + lon.toFixed(5);
      cercaInCorso = fetch(url, { headers: { Accept: "application/json" } }).then((r) => r.ok ? r.json() : null).then((j) => {
        const a = (j && j.address) || {};
        const nome = a.city || a.town || a.village || a.municipality || null;
        if (nome) {
          comune = nome; comuneChiave = chiave;
          const m = leggiJ(K_COMUNI, {}); m[chiave] = nome;
          const chiavi = Object.keys(m); if (chiavi.length > 200) delete m[chiavi[0]];
          scriviJ(K_COMUNI, m);
        }
        return nome;
      }).catch(() => null).finally(() => { cercaInCorso = null; });
      return cercaInCorso;
    }

    function linkApp(a) {
      if (a.link) return { url: a.link, nuova: true };
      const ua = navigator.userAgent;
      const android = /Android/i.test(ua);
      const ios = /iPhone|iPad|iPod/i.test(ua) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
      if (android && a.android) {
        const store = "https://play.google.com/store/apps/details?id=" + a.android;
        return { url: "intent:#Intent;action=android.intent.action.MAIN;category=android.intent.category.LAUNCHER;package=" + a.android +
          ";S.browser_fallback_url=" + encodeURIComponent(store) + ";end", nuova: false };
      }
      if (ios && a.ios) return { url: "https://apps.apple.com/it/app/id" + a.ios, nuova: false };
      return { url: a.web, nuova: true };
    }
    function apriApp(a) {
      const usate = leggiJ(K_USATE, {});
      usate["*"] = a.id;
      if (comune) usate[normale(comune)] = a.id;
      scriviJ(K_USATE, usate);
      const l = linkApp(a);
      if (!l.url) return;
      if (l.nuova) window.open(l.url, "_blank", "noopener");
      else location.href = l.url;
    }

    function elencoApp() {
      const altre = leggiJ(K_ALTRE, []).map((x, i) => ({ id: "mia-" + i, nome: x.nome, link: x.link, mia: i }));
      return AS.app.concat(altre);
    }
    function disegnaFoglio() {
      const dati = comune ? AS.comuni[normale(comune)] : null;
      const usate = leggiJ(K_USATE, {});
      const qui = comune ? usate[normale(comune)] : null;
      $("ss-comune").innerHTML = !comune ? "Comune non riconosciuto: ecco tutte le app."
        : dati ? `A <b>${esc(comune)}</b> le strisce blu si pagano con:`
        : `Per <b>${esc(comune)}</b> non ho ancora l'elenco delle app: prova quella che usi di solito.`;
      const voci = elencoApp().map((a) => {
        let stato = "", badge = "";
        if (a.mia != null) { stato = "mia"; badge = "aggiunta da te"; }
        if (dati && dati.app.includes(a.id)) { stato = "si"; badge = "ammessa qui"; }
        else if (dati && a.mia == null) { stato = "no"; badge = "non risulta qui"; }
        if (qui === a.id) { stato = stato === "no" ? "usata" : (stato || "usata"); badge = "usata da te qui"; }
        if (!badge && usate["*"] === a.id) badge = "la tua ultima";
        const peso = (qui === a.id ? 0 : stato === "si" ? 1 : usate["*"] === a.id ? 2 : stato === "mia" ? 3 : stato === "no" ? 5 : 4);
        return { a, stato, badge, peso };
      }).sort((x, y) => x.peso - y.peso);
      const lista = $("ss-app-lista");
      lista.innerHTML = "";
      for (const v of voci) {
        const riga = document.createElement("div");
        riga.className = "ss-app " + v.stato;
        riga.innerHTML = `<button type="button" class="ss-app-apri"><span>${esc(v.a.nome)}</span>${v.badge ? `<span class="ss-app-badge">${v.badge}</span>` : ""}</button>` +
          (v.a.mia != null ? `<button type="button" class="ss-app-togli" aria-label="Togli ${esc(v.a.nome)}">×</button>` : "");
        riga.querySelector(".ss-app-apri").addEventListener("click", () => apriApp(v.a));
        const togli = riga.querySelector(".ss-app-togli");
        if (togli) togli.addEventListener("click", () => {
          const l = leggiJ(K_ALTRE, []); l.splice(v.a.mia, 1); scriviJ(K_ALTRE, l); disegnaFoglio();
        });
        lista.appendChild(riga);
      }
      const altre = dati && dati.altre && dati.altre.length ? dati.altre : null;
      $("ss-altre").hidden = !altre;
      if (altre) $("ss-altre").textContent = "Qui funzionano anche: " + altre.join(", ") + ". Puoi aggiungerle con «Aggiungi un'altra app».";
    }
    function apriFoglio(daSolo) {
      if (aperto) nero(false);
      $("ss-da-solo").hidden = !daSolo;
      document.body.classList.add("foglio-aperto");
      $("ss-foglio").hidden = false;
      $("ss-nuova").hidden = true; $("ss-foglio-azioni").hidden = false;
      disegnaFoglio();
      if (stato.gps) cercaComune(stato.gps.lat, stato.gps.lon).then(() => { if (!$("ss-foglio").hidden) disegnaFoglio(); });
    }
    function chiudiFoglio() { $("ss-foglio").hidden = true; document.body.classList.remove("foglio-aperto"); }
    // Dopo il salvataggio automatico del parcheggio si apre da solo "Paga la sosta" (nel salvaschermo).
    // Rispetta l'impostazione del salvaschermo ("Solo col pulsante" = non si apre) e "Non aprire più da solo".
    const K_PAGA_AUTO = "postolibero.paga.dasolo";
    document.addEventListener("qp-parcheggiato", () => {
      let si = true;
      try { si = localStorage.getItem(K_PAGA_AUTO) !== "0"; } catch (e) { /* ignora */ }
      if (!si || (!aperto && !dopo)) return;
      apri();
      setTimeout(() => apriFoglio(true), 300);
    });
    $("ss-mai").addEventListener("click", () => {
      try { localStorage.setItem(K_PAGA_AUTO, "0"); } catch (e) { /* ignora */ }
      $("ss-da-solo").hidden = true;
      toast("Va bene: «Paga la sosta» si apre solo col pulsante");
    });
    $("btn-paga").addEventListener("click", () => apriFoglio(false));   // "Pago il parcheggio" nel menu AIUTO AI

    // ---------- Menu AIUTO AI (sulla mappa e nel salvaschermo) ----------
    function apriMenu(daSalvaschermo) {
      $("menu-aiuto").classList.toggle("da-salvaschermo", daSalvaschermo);
      $("menu-aiuto").hidden = false; $("menu-fondo").hidden = false;
      // il menu compare subito sopra il pulsante che lo ha aperto
      const r = $(daSalvaschermo ? "ss-aiuto" : "btn-aiuto").getBoundingClientRect();
      $("menu-aiuto").style.bottom = Math.round(window.innerHeight - r.top + 12) + "px";
      $(daSalvaschermo ? "ss-aiuto" : "btn-aiuto").setAttribute("aria-expanded", "true");
    }
    function chiudiMenu() {
      $("menu-aiuto").hidden = true; $("menu-fondo").hidden = true;
      $("btn-aiuto").setAttribute("aria-expanded", "false"); $("ss-aiuto").setAttribute("aria-expanded", "false");
    }
    $("btn-aiuto").addEventListener("click", () => {
      if (window.QuiBussola) QuiBussola.permesso();   // iPhone: permesso della bussola (per la freccia del salvaschermo) al tocco
      $("menu-aiuto").hidden ? apriMenu(false) : chiudiMenu();
    });
    $("ss-aiuto").addEventListener("click", (e) => { e.stopPropagation(); $("menu-aiuto").hidden ? apriMenu(true) : chiudiMenu(); });
    $("menu-fondo").addEventListener("click", (e) => { e.stopPropagation(); chiudiMenu(); });
    $("menu-aiuto").addEventListener("click", (e) => { e.stopPropagation(); if (e.target.closest("button")) chiudiMenu(); });
    $("ss-foglio").addEventListener("click", (e) => { e.stopPropagation(); if (e.target === $("ss-foglio")) chiudiFoglio(); });
    $("ss-foglio-chiudi").addEventListener("click", chiudiFoglio);
    $("ss-aggiungi").addEventListener("click", () => {
      $("ss-nuova").hidden = false; $("ss-foglio-azioni").hidden = true;
      $("ss-nuova-nome").value = ""; $("ss-nuova-link").value = "";
      $("ss-nuova-nome").focus();
    });
    $("ss-nuova-annulla").addEventListener("click", () => { $("ss-nuova").hidden = true; $("ss-foglio-azioni").hidden = false; });
    $("ss-nuova").addEventListener("submit", (e) => {
      e.preventDefault();
      const nome = $("ss-nuova-nome").value.trim(), link = $("ss-nuova-link").value.trim();
      if (!nome || !/^https?:\/\//i.test(link)) { toast("Scrivi il nome e un link che inizia con https://"); return; }
      const l = leggiJ(K_ALTRE, []); l.push({ nome, link }); scriviJ(K_ALTRE, l);
      $("ss-nuova").hidden = true; $("ss-foglio-azioni").hidden = false;
      disegnaFoglio();
      toast(nome + " aggiunta");
    });

    const tocco = () => { ultimoTocco = Date.now(); };
    ["pointerdown", "keydown", "wheel"].forEach((ev) => document.addEventListener(ev, tocco, { passive: true, capture: true }));
    el.addEventListener("click", (e) => { if (e.target.closest(".pill-aiuto, .ss-foglio")) return; e.preventDefault(); e.stopPropagation(); chiudi(); });   // click, non pointerdown: il tocco non arriva ai pulsanti sotto
    document.addEventListener("keydown", (e) => { if (e.key !== "Escape") return; if (!$("menu-aiuto").hidden) chiudiMenu(); else if (!$("ss-foglio").hidden) chiudiFoglio(); else chiudi(); });
    // "Portami all'auto": navigatore a piedi fino all'auto salvata
    $("btn-portami").addEventListener("click", () => {
      const a = Auto.info();
      if (!a.posto) { toast("Non c'è un'auto salvata: usa «Ho parcheggiato qui» quando parcheggi."); return; }
      Percorso.avvia(a.posto.lat, a.posto.lon, "piedi", "la tua auto");
    });
    // Aperto dall'icona "Qui-Auto" sulla Home o dalla scorciatoia: ./?salvaschermo=1
    try {
      const qs = new URLSearchParams(location.search);
      if (qs.has("salvaschermo")) {
        qs.delete("salvaschermo");
        history.replaceState(null, "", location.pathname + (qs.toString() ? "?" + qs : "") + location.hash);
        setTimeout(apri, 0);
      }
    } catch (e) { /* ignora */ }
    return { apri, chiudi, aggiorna, aperto: () => aperto };
  })();

  // ---------- Percorso sulla mappa (v58) ----------
  // "Portami qui" (in auto) e "Portami all'auto" (a piedi) non aprono più Google Maps: il percorso
  // lo calcola OSRM (server pubblico FOSSGIS, quello di openstreetmap.org) e viene disegnato sulla
  // mappa di Qui-Parking. Se OSRM non risponde si prova BRouter; se non risponde nessuno dei due,
  // nel riquadro in alto c'è il link per aprire Google Maps come prima.
  // La mappa segue la posizione, il riquadro mostra quanto manca, il percorso viene ricalcolato
  // se si esce dalla strada e sparisce all'arrivo. Niente indicazioni svolta per svolta.
  Percorso = (function () {
    const C = Object.assign({
      osrm: { piedi: "https://routing.openstreetmap.de/routed-foot/route/v1/driving/", auto: "https://routing.openstreetmap.de/routed-car/route/v1/driving/" },
      brouter: { url: "https://brouter.de/brouter", piedi: "hiking-mountain", auto: "car-fast" },
      fuoriStradaMetri: { piedi: 35, auto: 50 },
      arrivoMetri: { piedi: 20, auto: 35 },
      ricalcoloSecondi: 15
    }, cfg.percorso || {});
    const strato = L.layerGroup().addTo(mappa);
    let dest = null;         // { lat, lon, modo, nome }
    let linea = null;        // { punti: [[lat, lon]…], cum: [metri…], tot, durata, fonte }
    let calcolo = 0, ultimoCalcolo = 0, fuori = 0, arrivato = false, timerSegui = null, timerFine = null;

    const el = $("percorso");
    const ICONE = {
      piedi: '<svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true"><circle cx="13.5" cy="4.5" r="2" fill="currentColor"/><path d="M10.5 21l2-6 2.5 2.5V21M8 12.5l1.8-4.2 3.7-.8 2.3 3.2 2.7 1.3M12 8l-1 5 2.5 2" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>',
      auto: '<svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true"><path d="M5 16.5V12l1.8-4.6A2 2 0 0 1 8.7 6h6.6a2 2 0 0 1 1.9 1.4L19 12v4.5" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/><path d="M4 12.2h16v4.3H4z" fill="currentColor"/><path d="M6.5 16.5v2M17.5 16.5v2" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"/></svg>'
    };
    const minuti = (s) => { const m = Math.max(1, Math.round(s / 60)); return m < 60 ? m + " min" : Math.floor(m / 60) + " h " + String(m % 60).padStart(2, "0"); };

    function riquadro(grande, piccolo, link) {
      $("percorso-icona").innerHTML = ICONE[dest ? dest.modo : "auto"];
      $("percorso-grande").textContent = grande;
      $("percorso-piccolo").textContent = piccolo;
      // navigatore esterno (v61): sempre a portata di dito, Google Maps già in navigazione o Mappe di Apple
      const a = $("percorso-gmaps");
      if (dest) a.href = linkNavigatore(dest.lat, dest.lon, dest.modo);
      a.hidden = !dest;
      el.classList.toggle("errore", !!link);
      el.hidden = false;
    }
    const verso = () => (dest.modo === "piedi" ? "A piedi verso " : "In auto verso ") + dest.nome;
    // Google Maps con dir_action=navigate parte da solo in navigazione; Mappe di Apple aspetta che si tocchi «Vai».
    function linkNavigatore(lat, lon, modo) {
      let nav = "google";
      try { nav = localStorage.getItem("postolibero.navigatore") || "google"; } catch (e) { /* ignora */ }
      if (nav === "apple") return "https://maps.apple.com/?daddr=" + lat + "," + lon + "&dirflg=" + (modo === "piedi" ? "w" : "d");
      return "https://www.google.com/maps/dir/?api=1&destination=" + lat + "," + lon + "&travelmode=" + (modo === "piedi" ? "walking" : "driving") + "&dir_action=navigate";
    }
    $("percorso-gmaps").addEventListener("click", () => { try { Registro.evento("percorso: aperto il navigatore esterno"); } catch (e) { /* ignora */ } });
    (function () {
      const sel = $("navigatore");
      try { sel.value = localStorage.getItem("postolibero.navigatore") || "google"; } catch (e) { /* ignora */ }
      sel.addEventListener("change", () => {
        try { localStorage.setItem("postolibero.navigatore", sel.value); } catch (e) { /* ignora */ }
        if (dest) $("percorso-gmaps").href = linkNavigatore(dest.lat, dest.lon, dest.modo);
      });
    })();

    // --- calcolo del percorso ---
    async function daOsrm(da) {
      const url = C.osrm[dest.modo] + da.lon.toFixed(6) + "," + da.lat.toFixed(6) + ";" + dest.lon.toFixed(6) + "," + dest.lat.toFixed(6) +
        "?overview=full&geometries=geojson&alternatives=false&steps=false";
      const r = await fetchConTimeout(url, {}, 9000);
      if (!r.ok) throw new Error("OSRM " + r.status);
      const j = await r.json();
      const rt = j && j.code === "Ok" && j.routes && j.routes[0];
      if (!rt || !rt.geometry || !rt.geometry.coordinates.length) throw new Error("OSRM senza percorso");
      return { punti: rt.geometry.coordinates.map((c) => [c[1], c[0]]), durata: rt.duration, fonte: "OSRM" };
    }
    async function daBrouter(da) {
      const url = C.brouter.url + "?lonlats=" + da.lon.toFixed(6) + "," + da.lat.toFixed(6) + "|" + dest.lon.toFixed(6) + "," + dest.lat.toFixed(6) +
        "&profile=" + C.brouter[dest.modo] + "&alternativeidx=0&format=geojson";
      const r = await fetchConTimeout(url, {}, 12000);
      if (!r.ok) throw new Error("BRouter " + r.status);
      const j = await r.json();
      const f = j && j.features && j.features[0];
      if (!f || !f.geometry || !f.geometry.coordinates.length) throw new Error("BRouter senza percorso");
      const punti = f.geometry.coordinates.map((c) => [c[1], c[0]]);
      let durata = +(f.properties && f.properties["total-time"]);
      if (!(durata > 0)) durata = lunghezza(punti) / (dest.modo === "piedi" ? 1.25 : 8.3);
      return { punti, durata, fonte: "BRouter" };
    }
    function lunghezza(punti) { let t = 0; for (let i = 1; i < punti.length; i++) t += PL.distanza(punti[i - 1][0], punti[i - 1][1], punti[i][0], punti[i][1]); return t; }

    async function calcola(motivo) {
      if (!dest || !stato.gps) return;
      const mio = ++calcolo;
      ultimoCalcolo = Date.now();
      fuori = 0;
      const da = { lat: stato.gps.lat, lon: stato.gps.lon };
      if (!linea) riquadro("Calcolo il percorso…", verso());
      let r = null;
      try { r = await daOsrm(da); }
      catch (e1) {
        try { r = await daBrouter(da); }
        catch (e2) { r = null; try { Registro.evento("percorso non disponibile: " + (e1.message || e1) + " / " + (e2.message || e2)); } catch (e) { /* ignora */ } }
      }
      if (mio !== calcolo || !dest) return;   // nel frattempo è stato chiuso o ricalcolato
      if (!r) {
        if (!linea) riquadro("Nessun percorso", "Riprovo tra poco", true);
        return;
      }
      const cum = [0];
      for (let i = 1; i < r.punti.length; i++) cum.push(cum[i - 1] + PL.distanza(r.punti[i - 1][0], r.punti[i - 1][1], r.punti[i][0], r.punti[i][1]));
      linea = { punti: r.punti, cum, tot: cum[cum.length - 1], durata: r.durata, fonte: r.fonte };
      disegna();
      try { Registro.evento("percorso " + motivo + " (" + r.fonte + ", " + dest.modo + "): " + Math.round(linea.tot) + " m, " + Math.round(r.durata / 60) + " min"); } catch (e) { /* ignora */ }
      aggiornaRiquadro(da.lat, da.lon);
      if (motivo === "avviato") {
        // prima tutto il percorso, dopo 4 secondi la mappa segue la posizione (se intanto non l'hai spostata tu)
        stato.seguiGps = false;
        mappa.fitBounds(L.latLngBounds(r.punti.concat([[dest.lat, dest.lon]])), { paddingTopLeft: [24, 110], paddingBottomRight: [80, 110], maxZoom: 17 });
        clearTimeout(timerSegui);
        let mosso = false;
        const segna = () => { mosso = true; };
        mappa.once("dragstart", segna);
        timerSegui = setTimeout(() => {
          mappa.off("dragstart", segna);
          if (mosso || !dest || !stato.gps) return;
          stato.seguiGps = true;
          mappa.setView([stato.gps.lat, stato.gps.lon], dest.modo === "piedi" ? 17 : 16);
        }, 4000);
      }
    }

    function disegna() {
      strato.clearLayers();
      if (!dest) return;
      if (linea) {
        const piedi = dest.modo === "piedi";
        L.polyline(linea.punti, { color: "#ffffff", weight: piedi ? 9 : 10, opacity: .95, lineCap: "round", lineJoin: "round", interactive: false }).addTo(strato);
        L.polyline(linea.punti, piedi
          ? { color: "#0306ff", weight: 6, opacity: 1, dashArray: "1 11", lineCap: "round", interactive: false }
          : { color: "#0306ff", weight: 6, opacity: .9, lineCap: "round", lineJoin: "round", interactive: false }).addTo(strato);
      }
      L.marker([dest.lat, dest.lon], { icon: L.divIcon({ className: "", html: '<div class="mk-arrivo"></div>', iconSize: [22, 22], iconAnchor: [11, 11] }), interactive: false, zIndexOffset: 700 }).addTo(strato);
    }

    // --- dove sono rispetto al percorso ---
    function vicino(lat, lon) {   // punto del percorso più vicino: distanza e metri che restano
      const kx = Math.cos(lat * Math.PI / 180) * 111320, ky = 110540;
      let best = { d: Infinity, resto: linea.tot };
      for (let i = 1; i < linea.punti.length; i++) {
        const [la1, lo1] = linea.punti[i - 1], [la2, lo2] = linea.punti[i];
        const ax = (lo1 - lon) * kx, ay = (la1 - lat) * ky, bx = (lo2 - lon) * kx, by = (la2 - lat) * ky;
        const dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy;
        let t = l2 ? -(ax * dx + ay * dy) / l2 : 0;
        t = Math.max(0, Math.min(1, t));
        const px = ax + t * dx, py = ay + t * dy, d = Math.hypot(px, py);
        if (d < best.d) { const seg = linea.cum[i] - linea.cum[i - 1]; best = { d, resto: linea.tot - linea.cum[i - 1] - t * seg }; }
      }
      return best;
    }
    function aggiornaRiquadro(lat, lon) {
      if (!linea) return;
      const v = vicino(lat, lon);
      const resto = Math.max(0, v.resto + Math.min(v.d, 60));
      const sec = linea.tot > 0 ? linea.durata * (v.resto / linea.tot) : 0;
      riquadro(PL.formattaDistanza(resto) + " · " + minuti(sec), verso());
      return v;
    }

    function gps(p) {
      if (!dest) return;
      const { latitude: lat, longitude: lon, accuracy: acc } = p.coords;
      if (stato.seguiGps) mappa.panTo([lat, lon], { animate: true });
      if (arrivato) return;
      if (!linea) { if (calcolo === 0 || Date.now() - ultimoCalcolo > C.ricalcoloSecondi * 1000) calcola(calcolo === 0 ? "avviato" : "ricalcolato"); return; }
      const alArrivo = PL.distanza(lat, lon, dest.lat, dest.lon);
      const v = aggiornaRiquadro(lat, lon);
      if (alArrivo <= C.arrivoMetri[dest.modo] || (v.resto <= C.arrivoMetri[dest.modo] && v.d <= C.fuoriStradaMetri[dest.modo])) { arriva(); return; }
      if (!(acc > 30) && v.d > C.fuoriStradaMetri[dest.modo]) fuori++; else fuori = 0;
      if (fuori >= 2 && Date.now() - ultimoCalcolo > C.ricalcoloSecondi * 1000) calcola("ricalcolato");
    }

    function arriva() {
      arrivato = true;
      riquadro(dest.modo === "piedi" && dest.nome === "la tua auto" ? "Sei arrivato all'auto" : "Sei arrivato", "Si chiude da solo");
      el.classList.add("arrivato");
      try { Registro.evento("percorso: arrivato (" + dest.nome + ")"); } catch (e) { /* ignora */ }
      const sn = window.speechSynthesis;
      if (sn && suoniAttivi && !document.hidden) {
        const u = new SpeechSynthesisUtterance("Sei arrivato.");
        u.lang = "it-IT"; const vv = vocItaliana(); if (vv) u.voice = vv;
        sn.speak(u);
      }
      clearTimeout(timerFine);
      timerFine = setTimeout(() => chiudi(), 8000);
    }

    function avvia(lat, lon, modo, nome) {
      lat = +lat; lon = +lon;
      if (!isFinite(lat) || !isFinite(lon)) return;
      if (stato.gps && PL.distanza(stato.gps.lat, stato.gps.lon, lat, lon) <= C.arrivoMetri[modo === "piedi" ? "piedi" : "auto"]) { toast("Sei già qui."); return; }
      clearTimeout(timerFine); clearTimeout(timerSegui);
      dest = { lat, lon, modo: modo === "piedi" ? "piedi" : "auto", nome: nome || "la meta" };
      linea = null; calcolo = 0; arrivato = false; fuori = 0;
      el.classList.remove("arrivato");
      mappa.closePopup();
      try { if (Salvaschermo.aperto()) Salvaschermo.chiudi(); } catch (e) { /* ignora */ }
      try { mappa.attributionControl.addAttribution(ATTR); } catch (e) { /* ignora */ }
      disegna();
      aggiornaSchermoAcceso();   // dal tocco: sull'iPhone lo schermo resta acceso
      if (stato.gps) calcola("avviato");
      else riquadro("Aspetto la posizione GPS…", verso());
    }
    function chiudi() {
      if (!dest) return;
      try { Registro.evento("percorso chiuso"); } catch (e) { /* ignora */ }
      dest = null; linea = null; calcolo++; arrivato = false;
      clearTimeout(timerFine); clearTimeout(timerSegui);
      strato.clearLayers();
      el.hidden = true;
      el.classList.remove("arrivato");
      try { mappa.attributionControl.removeAttribution(ATTR); } catch (e) { /* ignora */ }
      aggiornaSchermoAcceso();
    }
    const ATTR = 'Percorsi: <a href="https://project-osrm.org/" target="_blank" rel="noopener">OSRM</a> · FOSSGIS';

    $("percorso-chiudi").addEventListener("click", (e) => { e.stopPropagation(); chiudi(); });
    $("percorso-testo").addEventListener("click", () => {   // tocco sul riquadro: torna a seguire la posizione
      if (!stato.gps) return;
      stato.seguiGps = true;
      mappa.setView([stato.gps.lat, stato.gps.lon], Math.max(mappa.getZoom(), dest && dest.modo === "piedi" ? 17 : 16));
    });
    // "Portami qui" / "Portami all'auto" nelle finestrelle della mappa
    document.addEventListener("click", (e) => {
      const b = e.target.closest(".pop-vai[data-vai]");
      if (!b) return;
      e.preventDefault();
      const [la, lo] = b.dataset.vai.split(",");
      avvia(la, lo, b.dataset.modo, b.dataset.nome);
    });

    return { attivo: () => !!dest, gps, avvia, chiudi };
  })();

  // v62: sull'iPhone, toccando «Cerca indirizzo» o una tendina con scritte sotto i 16 px, la pagina si
  // ingrandiva e restava ingrandita e spostata (bordi tagliati, barra in alto mezza nascosta, fascia nera in basso).
  // maximum-scale=1 nel viewport toglie l'ingrandimento; qui, quando la tastiera si chiude, la pagina torna al suo posto.
  document.addEventListener("focusout", (e) => {
    if (!e.target.matches || !e.target.matches("input, select, textarea")) return;
    setTimeout(() => {
      const a = document.activeElement;
      if (a && a.matches && a.matches("input, select, textarea")) return;   // passato a un altro campo
      if (window.scrollX || window.scrollY) window.scrollTo(0, 0);
      mappa.invalidateSize();
    }, 300);
  });

  avviaGps();
  caricaZtl();

  if ("serviceWorker" in navigator && window.isSecureContext) {
    // Quando arriva una versione nuova dell'app, la pagina si ricarica da sola una volta
    const cerano = !!navigator.serviceWorker.controller;
    let ricaricata = false;
    navigator.serviceWorker.addEventListener("controllerchange", () => {
      if (cerano && !ricaricata) { ricaricata = true; location.reload(); }
    });
    navigator.serviceWorker.register("sw.js").then((reg) => reg.update()).catch(() => {});
  }
})();
