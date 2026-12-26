/*
 * Qui Bancomat – logica pura (nessun accesso a DOM o rete).
 * Funziona sia nel browser (window.QB) sia in Node (module.exports) per i test.
 */
(function (root) {
  "use strict";

  const NON_INDICATO = "non indicato";

  // ---------- Distanze ----------
  function distanza(lat1, lon1, lat2, lon2) {
    const rad = Math.PI / 180;
    const dLat = (lat2 - lat1) * rad, dLon = (lon2 - lon1) * rad;
    const a = Math.sin(dLat / 2) ** 2 +
      Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLon / 2) ** 2;
    return 2 * 6371000 * Math.asin(Math.sqrt(a));
  }
  function formattaDistanza(m) {
    if (m < 995) return Math.round(m / 10) * 10 + " m";
    return (m / 1000).toFixed(1).replace(".", ",").replace(",0", "") + " km";
  }
  function minutiAPiedi(m) { return Math.max(1, Math.round(m / 80)); }   // ~4,8 km/h

  // Metri tra due riquadri [sud, ovest, nord, est]: 0 se si toccano. Un punto è un riquadro senza lati.
  function distanzaRiquadri(a, b) {
    const dLat = Math.max(0, a[0] - b[2], b[0] - a[2]);
    const dLon = Math.max(0, a[1] - b[3], b[1] - a[3]);
    const lat = (a[0] + b[2]) / 2 * Math.PI / 180;
    return Math.hypot(dLat * 111320, dLon * 111320 * Math.cos(lat));
  }

  // ---------- OpenStreetMap ----------
  function queryOverpass(lat, lon, raggio) {
    const a = `(around:${Math.round(raggio)},${lat.toFixed(6)},${lon.toFixed(6)})`;
    return `[out:json][timeout:25];
(
  nwr["amenity"="atm"]${a};
  nwr["atm"="yes"]${a};
);
out tags bb;`;
  }

  // Nomi diversi della stessa banca: servono solo a riconoscere i doppioni.
  const STESSA_BANCA = [
    [/intesa|san ?paolo/, "intesa"], [/unicredit/, "unicredit"], [/\bbper\b|popolare dell emilia/, "bper"],
    [/poste|posta(mat|le)|bancoposta/, "poste"], [/\bbpm\b|popolare di milano|banco popolare/, "bpm"],
    [/\bmps\b|paschi/, "mps"], [/credit agricole|cariparma|creval|credito valtellinese/, "agricole"],
    [/\bbnl\b|nazionale del lavoro/, "bnl"], [/popolare di sondrio/, "sondrio"],
    [/\bbcc\b|credito cooperativo/, "bcc"], [/deutsche/, "deutsche"], [/desio/, "desio"]
  ];
  function chiaveBanca(nome) {
    if (!nome) return null;
    const s = nome.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "")
      .replace(/s\.p\.a\.?/g, "").replace(/[^a-z0-9]+/g, " ").trim();
    for (const [re, k] of STESSA_BANCA) if (re.test(s)) return k;
    const corto = s.replace(/\b(banca|banco|spa|filiale|agenzia|sportello|atm|bancomat|di|del|della)\b/g, "")
      .replace(/\s+/g, " ").trim();
    return corto || s || null;
  }

  const GENERICO = /^(atm|bancomat|sportello( automatico| bancomat)?|cash ?point|prelievo|banca)$/i;
  const primo = (...v) => {
    const x = v.find((s) => s && s.trim() && !GENERICO.test(s.trim()));
    return x ? x.trim() : null;
  };

  function leggiElemento(el) {
    const t = el.tags || {};
    const atm = t.amenity === "atm";
    if (!atm && t.atm !== "yes") return null;
    if (/^(private|no)$/.test(t.access || "")) return null;
    let bbox;
    if (el.lat != null) bbox = [el.lat, el.lon, el.lat, el.lon];
    else if (el.bounds) bbox = [el.bounds.minlat, el.bounds.minlon, el.bounds.maxlat, el.bounds.maxlon];
    else return null;

    let tipo, banca, sede = null;
    if (atm) {
      tipo = "sportello";
      banca = primo(t.operator, t.brand, t.name);
      if (banca && chiaveBanca(banca) === "poste") banca = "Poste Italiane";
    } else if (t.amenity === "bank") {
      tipo = "banca";
      banca = primo(t.brand, t.name, t.operator);
      sede = t.name || null;
    } else if (t.amenity === "post_office") {
      tipo = "posta";
      banca = "Poste Italiane";
      sede = t.name || "Ufficio postale";
    } else {
      // Negozi, stazioni, centri commerciali: il nome è quello del locale, non della banca.
      tipo = t.shop ? "negozio" : "altro";
      banca = primo(t["atm:operator"], t["operator:atm"], t["atm:brand"]);
      sede = primo(t.name, t.brand, t.operator);
    }
    return {
      id: el.type + "/" + el.id, tipo, banca, sede, bbox,
      lat: (bbox[0] + bbox[2]) / 2, lon: (bbox[1] + bbox[3]) / 2,
      via: t["addr:street"] ? t["addr:street"] + (t["addr:housenumber"] ? " " + t["addr:housenumber"] : "") : null,
      // Gli orari e l'accesso di una banca o di un negozio non sono per forza quelli dello sportello:
      // si tengono separati e l'app lo scrive.
      orari: (atm ? t.opening_hours : t["opening_hours:atm"]) || null,
      orariSede: atm ? null : t.opening_hours || null,
      versamento: (atm ? t.cash_in : t["atm:cash_in"] || t.cash_in) || null,
      rotelle: atm ? t.wheelchair || null : null,
      rotelleSede: atm ? null : t.wheelchair || null,
      quanti: 1
    };
  }

  // ---------- Doppioni ----------
  const CAMPI = ["banca", "sede", "via", "orari", "orariSede", "versamento", "rotelle", "rotelleSede"];
  function completa(a, b) { for (const c of CAMPI) if (!a[c] && b[c]) a[c] = b[c]; }

  /*
   * In OpenStreetMap lo stesso bancomat può esserci due volte: come punto (amenity=atm) e come
   * caratteristica della banca o del negozio (atm=yes). Regole:
   * - banche diverse e note: mai unite, anche se vicine;
   * - sportelli della stessa banca entro 20 m: una voce sola, che dice quanti sono;
   * - la stessa sede segnata due volte (punto + edificio) entro 40 m: una voce sola;
   * - sportello e sede entro 40 m (25 m se la banca di uno dei due non è nota): resta lo sportello,
   *   che ha la posizione precisa, completato con i dati della sede.
   */
  function unisci(voci) {
    const k = (v) => chiaveBanca(v.banca);
    const sportelli = [], sedi = [];
    for (const v of voci.filter((x) => x.tipo === "sportello")) {
      const g = sportelli.find((s) => {
        const d = distanzaRiquadri(s.bbox, v.bbox), a = k(s), b = k(v);
        return a && a === b ? d <= 20 : (!a || !b) && d <= 5;
      });
      if (g) { g.quanti++; completa(g, v); } else sportelli.push({ ...v });
    }
    for (const v of voci.filter((x) => x.tipo !== "sportello")) {
      const g = sedi.find((s) => {
        const stessa = k(s) || k(v) ? k(s) === k(v) : s.sede && v.sede && s.sede.toLowerCase() === v.sede.toLowerCase();
        return stessa && distanzaRiquadri(s.bbox, v.bbox) <= 40;
      });
      if (g) completa(g, v); else sedi.push({ ...v });
    }
    // Prima le sedi con la banca nota, così uno sportello senza nome va alla banca e non al negozio accanto
    sedi.sort((a, b) => (k(b) ? 1 : 0) - (k(a) ? 1 : 0));
    const rimaste = [];
    for (const s of sedi) {
      const ks = k(s);
      const vicini = sportelli.map((x) => ({ x, d: distanzaRiquadri(x.bbox, s.bbox), kx: k(x) }));
      let suoi = vicini.filter((v) => ks && v.kx === ks && v.d <= 40);
      if (!suoi.length) {
        suoi = vicini.filter((v) => (!ks || !v.kx) && !v.x.conSede && v.d <= 25)
          .sort((a, b) => a.d - b.d).slice(0, 1);
      }
      if (!suoi.length) { rimaste.push(s); continue; }
      for (const { x } of suoi) { completa(x, s); x.conSede = true; }
    }
    return sportelli.concat(rimaste);
  }

  function analizza(json, lat, lon, raggio) {
    const visti = new Set(), voci = [];
    // I doppioni si cercano un po' oltre il cerchio, altrimenti sul bordo cambierebbero
    for (const el of (json && json.elements) || []) {
      const id = el.type + "/" + el.id;
      if (visti.has(id)) continue;
      visti.add(id);
      const v = leggiElemento(el);
      if (v && distanza(lat, lon, v.lat, v.lon) <= raggio + 150) voci.push(v);
    }
    return unisci(voci)
      .map((v) => ({ ...v, distanza: distanza(lat, lon, v.lat, v.lon) }))
      .filter((v) => v.distanza <= raggio)
      .sort((a, b) => a.distanza - b.distanza);
  }

  // ---------- Testi ----------
  const GIORNI = { Mo: "lun", Tu: "mar", We: "mer", Th: "gio", Fr: "ven", Sa: "sab", Su: "dom", PH: "festivi" };
  function testoOrari(o) {
    if (/^\s*(24\/7|00:00-24:00|Mo-Su 00:00-24:00)\s*$/.test(o)) return "sempre, 24 ore su 24";
    return o.replace(/\b(Mo|Tu|We|Th|Fr|Sa|Su|PH)\b/g, (g) => GIORNI[g])
      .replace(/\b(off|closed)\b/g, "chiuso").replace(/\bopen\b/g, "aperto")
      .replace(/\s*;\s*/g, "; ").replace(/,(?=\S)/g, ", ");
  }
  const SI_NO = { yes: "sì", no: "no" };
  const ROTELLE = { yes: "sì", designated: "sì", limited: "parziale", no: "no" };
  const VERSAMENTO = { ...SI_NO, customers: "solo clienti della banca" };
  const ETICHETTA = { sportello: "Sportello automatico", banca: "Sportello in banca", posta: "Sportello in ufficio postale",
    negozio: "Sportello in negozio", altro: "Sportello all'interno" };

  // I quattro dettagli, sempre presenti: se il dato manca c'è scritto «non indicato».
  function dettagli(v) {
    const sede = v.tipo === "negozio" || v.tipo === "altro" ? "del locale" : "della sede";
    return {
      banca: v.banca || NON_INDICATO,
      orari: v.orari ? testoOrari(v.orari)
        : v.orariSede ? testoOrari(v.orariSede) + ` (orari ${sede})` : NON_INDICATO,
      versamento: VERSAMENTO[v.versamento] || NON_INDICATO,
      rotelle: ROTELLE[v.rotelle] || (ROTELLE[v.rotelleSede] ? ROTELLE[v.rotelleSede] + ` (accesso ${sede})` : NON_INDICATO)
    };
  }
  const titolo = (v) => v.banca || v.sede || "Bancomat";
  function sottotitolo(v) {
    const t = v.quanti > 1 ? v.quanti + " sportelli vicini" : ETICHETTA[v.tipo];
    const dove = v.sede && v.sede !== titolo(v) ? v.sede : v.via;
    return dove ? t + " · " + dove : t;
  }
  const accessibile = (v) => /^(yes|designated)$/.test(v.rotelle || v.rotelleSede || "");
  const versa = (v) => /^(yes|customers)$/.test(v.versamento || "");

  const API = { distanza, formattaDistanza, minutiAPiedi, queryOverpass, chiaveBanca, leggiElemento, unisci, analizza,
    testoOrari, dettagli, titolo, sottotitolo, accessibile, versa, NON_INDICATO };
  if (typeof module !== "undefined" && module.exports) module.exports = API;
  else root.QB = API;
})(typeof window !== "undefined" ? window : globalThis);
