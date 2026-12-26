/*
 * Qui Utile – logica pura (nessun accesso a DOM o rete).
 * Funziona sia nel browser (window.QU) sia in Node (module.exports) per i test.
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
  nwr["amenity"~"^(atm|toilets|drinking_water)$"]${a};
  nwr["atm"="yes"]${a};
  nwr["toilets"="yes"]["toilets:access"~"^(yes|public|permissive)$"]${a};
  nwr["toilets"="yes"]["railway"~"^(station|halt)$"]${a};
  nwr["drinking_water"="yes"]["amenity"="fountain"]${a};
  nwr["drinking_water"="yes"]["man_made"~"^(water_tap|water_well)$"]${a};
  nwr["drinking_water"="yes"]["natural"="spring"]${a};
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

  function riquadro(el) {
    if (el.lat != null) return [el.lat, el.lon, el.lat, el.lon];
    const b = el.bounds;
    return b ? [b.minlat, b.minlon, b.maxlat, b.maxlon] : null;
  }

  // Un elemento può valere per più categorie: una stazione può avere sia il bancomat sia il bagno.
  function leggiElemento(el) {
    const t = el.tags || {}, bbox = riquadro(el);
    if (!bbox) return [];
    const base = { id: el.type + "/" + el.id, bbox, lat: (bbox[0] + bbox[2]) / 2, lon: (bbox[1] + bbox[3]) / 2, quanti: 1 };
    return [leggiBancomat(t), leggiBagno(t), leggiFontanella(t)].filter(Boolean).map((v) => ({ ...base, ...v }));
  }
  const chiuso = (accesso) => /^(private|no)$/.test(accesso || "");

  // Bagni: quelli segnati da soli (amenity=toilets) e quelli dentro un altro luogo (toilets=yes), ma questi
  // solo se aperti a tutti o in una stazione: gli altri sono di solito riservati ai clienti di bar e negozi.
  function leggiBagno(t) {
    const proprio = t.amenity === "toilets";
    if (!proprio && !(t.toilets === "yes" &&
      (/^(yes|public|permissive)$/.test(t["toilets:access"] || "") || /^(station|halt)$/.test(t.railway || "")))) return null;
    const accesso = proprio ? t.access : t["toilets:access"];
    if (chiuso(accesso)) return null;
    return {
      categoria: "bagno", tipo: proprio ? "bagno" : "ospitato", sede: t.name || null,
      costo: (proprio ? t.fee : t["toilets:fee"]) || null, prezzo: (proprio ? t.charge : t["toilets:charge"]) || null,
      orari: (proprio ? t.opening_hours : t["toilets:opening_hours"]) || null, orariSede: proprio ? null : t.opening_hours || null,
      rotelle: t["toilets:wheelchair"] || (proprio && t.wheelchair) || null, rotelleSede: proprio ? null : t.wheelchair || null,
      fasciatoio: t.changing_table || t.diaper || null, soloClienti: accesso === "customers" ? "yes" : null
    };
  }

  // Fontanelle: amenity=drinking_water, più fontane, rubinetti, pozzi e sorgenti segnati come potabili.
  function leggiFontanella(t) {
    const propria = t.amenity === "drinking_water";
    const altra = t.drinking_water === "yes" &&
      (t.amenity === "fountain" || /^(water_tap|water_well)$/.test(t.man_made || "") || t.natural === "spring");
    if ((!propria && !altra) || t.drinking_water === "no" || chiuso(t.access)) return null;
    return {
      categoria: "acqua", sede: t.name || null,
      tipo: t.natural === "spring" ? "sorgente" : t.amenity === "fountain" ? "fontana" : t.man_made === "water_well" ? "pozzo" : "fontanella",
      orari: t.opening_hours || null, bottiglia: t.bottle || null, rotelle: t.wheelchair || null,
      soloClienti: t.access === "customers" ? "yes" : null
    };
  }

  function leggiBancomat(t) {
    const atm = t.amenity === "atm";
    if (!atm && t.atm !== "yes") return null;
    if (chiuso(t.access)) return null;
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
      categoria: "bancomat", tipo, banca, sede,
      via: t["addr:street"] ? t["addr:street"] + (t["addr:housenumber"] ? " " + t["addr:housenumber"] : "") : null,
      // Gli orari e l'accesso di una banca o di un negozio non sono per forza quelli dello sportello:
      // si tengono separati e l'app lo scrive.
      orari: (atm ? t.opening_hours : t["opening_hours:atm"]) || null,
      orariSede: atm ? null : t.opening_hours || null,
      versamento: (atm ? t.cash_in : t["atm:cash_in"] || t.cash_in) || null,
      rotelle: atm ? t.wheelchair || null : null,
      rotelleSede: atm ? null : t.wheelchair || null
    };
  }

  // ---------- Doppioni ----------
  const CAMPI = ["banca", "sede", "via", "orari", "orariSede", "versamento", "rotelle", "rotelleSede", "costo", "prezzo", "fasciatoio", "bottiglia"];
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
  function unisciBancomat(voci) {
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

  /*
   * Bagni: uomini e donne segnati a parte, o punto + edificio, entro 15 m diventano una voce; un bagno dentro
   * la stazione (o entro 40 m) sostituisce la voce della stazione. Fontanelle: una voce entro 5 m.
   */
  function unisciVicini(voci, metri) {
    const out = [];
    for (const v of voci) {
      const g = out.find((x) => distanzaRiquadri(x.bbox, v.bbox) <= metri);
      if (g) completa(g, v); else out.push({ ...v });
    }
    return out;
  }
  function unisciBagni(voci) {
    const bagni = unisciVicini(voci.filter((v) => v.tipo === "bagno"), 15);
    const ospitati = unisciVicini(voci.filter((v) => v.tipo === "ospitato"), 15).filter((o) => {
      const suoi = bagni.filter((b) => distanzaRiquadri(b.bbox, o.bbox) <= 40);
      suoi.forEach((b) => completa(b, o));
      return !suoi.length;
    });
    return bagni.concat(ospitati);
  }
  function unisci(voci) {
    const di = (c) => voci.filter((v) => v.categoria === c);
    return [...unisciBancomat(di("bancomat")), ...unisciBagni(di("bagno")), ...unisciVicini(di("acqua"), 5)];
  }

  function analizza(json, lat, lon, raggio) {
    const visti = new Set(), voci = [];
    // I doppioni si cercano un po' oltre il cerchio, altrimenti sul bordo cambierebbero
    for (const el of (json && json.elements) || []) {
      const id = el.type + "/" + el.id;
      if (visti.has(id)) continue;
      visti.add(id);
      for (const v of leggiElemento(el)) if (distanza(lat, lon, v.lat, v.lon) <= raggio + 150) voci.push(v);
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
  const ROTELLE = { yes: "sì", designated: "sì", limited: "parziale", no: "no" };
  const VERSAMENTO = { yes: "sì", no: "no", customers: "solo clienti della banca" };
  const ETICHETTA = { sportello: "Sportello automatico", banca: "Sportello in banca", posta: "Sportello in ufficio postale",
    negozio: "Sportello in negozio", altro: "Sportello all'interno" };

  const ETICHETTA_ACQUA = { fontanella: "Acqua potabile", fontana: "Fontana con acqua potabile", pozzo: "Pozzo con acqua potabile", sorgente: "Sorgente con acqua potabile" };
  const PRESENTE = { yes: "sì", no: "no", limited: "parziale" };

  // I dettagli di ogni categoria, [nome, valore], sempre tutti: se il dato manca c'è scritto «non indicato».
  function dettagli(v) {
    const sede = /^(negozio|altro|ospitato)$/.test(v.tipo) ? "del luogo" : "della sede";
    const orari = ["Orari", v.orari ? testoOrari(v.orari) : v.orariSede ? testoOrari(v.orariSede) + ` (orari ${sede})` : NON_INDICATO];
    const rotelle = ["Sedia a rotelle", ROTELLE[v.rotelle] || (ROTELLE[v.rotelleSede] ? ROTELLE[v.rotelleSede] + ` (accesso ${sede})` : NON_INDICATO)];
    if (v.categoria === "bagno") {
      const costo = v.prezzo && v.costo !== "no" ? `a pagamento (${v.prezzo})`
        : v.costo === "no" ? "gratuito" : v.costo ? "a pagamento" : NON_INDICATO;
      return [["Costo", costo], orari, rotelle, ["Fasciatoio", PRESENTE[v.fasciatoio] || NON_INDICATO]];
    }
    if (v.categoria === "acqua") return [orari, ["Adatta a riempire bottiglie", PRESENTE[v.bottiglia] || NON_INDICATO], rotelle];
    return [["Banca", v.banca || NON_INDICATO], orari, ["Versamento contanti", VERSAMENTO[v.versamento] || NON_INDICATO], rotelle];
  }
  function titolo(v) {
    if (v.categoria === "bagno") return v.tipo === "bagno" ? v.sede || "Bagno pubblico" : "Bagno";
    if (v.categoria === "acqua") return v.sede || (v.tipo === "fontanella" ? "Fontanella" : v.tipo[0].toUpperCase() + v.tipo.slice(1));
    return v.banca || v.sede || "Bancomat";
  }
  function sottotitolo(v) {
    const clienti = v.soloClienti ? " · solo clienti" : "";
    if (v.categoria === "bagno") return (v.tipo === "bagno" ? "Bagno pubblico" : "Presso " + (v.sede || "un luogo aperto al pubblico")) + clienti;
    if (v.categoria === "acqua") return ETICHETTA_ACQUA[v.tipo] + clienti;
    const t = v.quanti > 1 ? v.quanti + " sportelli vicini" : ETICHETTA[v.tipo];
    const dove = v.sede && v.sede !== titolo(v) ? v.sede : v.via;
    return dove ? t + " · " + dove : t;
  }
  const accessibile = (v) => /^(yes|designated)$/.test(v.rotelle || v.rotelleSede || "");
  const versa = (v) => /^(yes|customers)$/.test(v.versamento || "");

  const API = { distanza, formattaDistanza, minutiAPiedi, queryOverpass, chiaveBanca, leggiElemento, unisci, analizza,
    testoOrari, dettagli, titolo, sottotitolo, accessibile, versa, NON_INDICATO };
  if (typeof module !== "undefined" && module.exports) module.exports = API;
  else root.QU = API;
})(typeof window !== "undefined" ? window : globalThis);
