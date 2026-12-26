#!/usr/bin/env python3
"""
Qui Utile – prepara bancomat, bagni pubblici e fontanelle di una regione e li salva in
dati/<regione>.json, che l'app legge direttamente dal sito. Lo esegue GitHub ogni settimana
(.github/workflows/pubblica.yml). Il file non sta nel repository: finisce solo nel sito pubblicato.

Per aggiungere una regione: una riga in REGIONI qui sotto e una in config.js (regioni), con lo stesso riquadro.

I dati si prendono, in ordine:
  1. dalla copia del computer di paolo (utile.json.gz nella release dati-osm, fatta da osm_utile.py), se ha
     dati di al massimo 5 giorni;
  2. da OpenStreetMap (Overpass);
  3. dal sito già pubblicato.

Variabili d'ambiente:
  COPIA_PC      indirizzo della copia del computer
  SITO          indirizzo del sito pubblicato, da cui si ricopia il file se non si riesce a scaricarlo
  SOLO_RICOPIA  se vale 1 (pubblicazione dopo una modifica) si prova prima a ricopiare il file già pubblicato
"""
import gzip
import json
import os
import time
import urllib.parse
import urllib.request
from datetime import datetime, timezone

# nome del file: (latitudine sud, longitudine ovest, latitudine nord, longitudine est)
REGIONI = {
    "lombardia": (44.67, 8.49, 46.64, 11.43),
}
MARGINE = 0.08      # gradi (6-9 km) oltre il riquadro: copre il raggio più grande dell'app (5 km) anche sul bordo
GIORNI_COPIA = 5    # Geofabrik è già indietro di uno o due giorni quando la copia viene fatta
MINIMO = 2000       # con meno elementi la risposta è di sicuro incompleta

SERVER = [
    "https://overpass.private.coffee/api/interpreter",
    "https://maps.mail.ru/osm/tools/overpass/api/interpreter",
    "https://overpass-api.de/api/interpreter",
    "https://overpass.kumi.systems/api/interpreter",
]
USER_AGENT = "Qui-Utile/0.1"
COPIA_PC = os.environ.get("COPIA_PC", "")
SITO = os.environ.get("SITO", "").rstrip("/")

# Solo i dati che l'app usa
TAG_UTILI = {
    "amenity", "shop", "atm", "name", "brand", "operator", "access", "opening_hours", "opening_hours:atm",
    "cash_in", "atm:cash_in", "wheelchair", "addr:street", "addr:housenumber",
    "atm:operator", "operator:atm", "atm:brand",
    "toilets", "toilets:access", "toilets:fee", "toilets:charge", "toilets:opening_hours", "toilets:wheelchair",
    "fee", "charge", "changing_table", "diaper", "railway",
    "drinking_water", "man_made", "natural", "bottle",
}


def scarica(bbox):
    s, w, n, e = bbox
    a = f"({s - MARGINE:.4f},{w - MARGINE:.4f},{n + MARGINE:.4f},{e + MARGINE:.4f})"
    # Stessi filtri di queryOverpass in core.js
    q = f"""[out:json][timeout:300];
(
  nwr["amenity"~"^(atm|toilets|drinking_water)$"]{a};
  nwr["atm"="yes"]{a};
  nwr["toilets"="yes"]["toilets:access"~"^(yes|public|permissive)$"]{a};
  nwr["toilets"="yes"]["railway"~"^(station|halt)$"]{a};
  nwr["drinking_water"="yes"]["amenity"="fountain"]{a};
  nwr["drinking_water"="yes"]["man_made"~"^(water_tap|water_well)$"]{a};
  nwr["drinking_water"="yes"]["natural"="spring"]{a};
);
out tags bb;"""
    dati = urllib.parse.urlencode({"data": q}).encode()
    for tentativo in range(3):
        if tentativo:
            time.sleep(60 * tentativo)
        for url in SERVER:
            try:
                req = urllib.request.Request(url, data=dati, headers={"User-Agent": USER_AGENT, "Accept": "application/json"})
                with urllib.request.urlopen(req, timeout=330) as r:
                    j = json.load(r)
                if j.get("remark"):
                    raise ValueError(j["remark"])
                if len(j["elements"]) < MINIMO:
                    raise ValueError(f"solo {len(j['elements'])} elementi")
                print(f"  ok da {url}: {len(j['elements'])} elementi")
                return j
            except Exception as ex:   # prova il server successivo
                print(f"  {url}: {ex}")
    raise RuntimeError("nessun server ha risposto")


def snellisci(el):
    out = {"type": el["type"], "id": el["id"], "tags": {k: v for k, v in el.get("tags", {}).items() if k in TAG_UTILI}}
    if "lat" in el:
        out["lat"], out["lon"] = round(el["lat"], 6), round(el["lon"], 6)
    if "bounds" in el:
        out["bounds"] = {k: round(v, 6) for k, v in el["bounds"].items()}
    return out


def nuovo(nome, bbox):
    j = scarica(bbox)
    base = j.get("osm3s", {}).get("timestamp_osm_base") or datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    return {"aggiornato": base, "elements": [snellisci(el) for el in j["elements"]]}


_copia = None


def dal_computer(nome, bbox):
    global _copia
    if not COPIA_PC:
        raise ValueError("indirizzo della copia non indicato")
    if _copia is None:
        req = urllib.request.Request(COPIA_PC, headers={"User-Agent": USER_AGENT})
        with urllib.request.urlopen(req, timeout=300) as r:
            _copia = json.loads(gzip.decompress(r.read()).decode("utf-8"))
    base = _copia["osm3s"]["timestamp_osm_base"]
    eta = datetime.now(timezone.utc) - datetime.strptime(base, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc)
    if eta.days > GIORNI_COPIA:
        raise ValueError(f"copia troppo vecchia (dati del {base})")
    s, w, n, e = bbox

    def dentro(el):
        b = el.get("bounds") or {"minlat": el["lat"], "maxlat": el["lat"], "minlon": el["lon"], "maxlon": el["lon"]}
        return (b["maxlat"] >= s - MARGINE and b["minlat"] <= n + MARGINE
                and b["maxlon"] >= w - MARGINE and b["minlon"] <= e + MARGINE)

    elementi = [snellisci(el) for el in _copia["elements"] if dentro(el)]
    if len(elementi) < MINIMO:
        raise ValueError(f"solo {len(elementi)} elementi")
    return {"aggiornato": base, "elements": elementi}


def pubblicato(nome, bbox):
    if not SITO:
        raise ValueError("indirizzo del sito non indicato")
    req = urllib.request.Request(f"{SITO}/dati/{nome}.json", headers={"User-Agent": USER_AGENT})
    with urllib.request.urlopen(req, timeout=60) as r:
        j = json.load(r)
    if len(j["elements"]) < MINIMO:
        raise ValueError("file pubblicato incompleto")
    return j


def main():
    os.makedirs("dati", exist_ok=True)
    modi = [("scarico da OpenStreetMap", nuovo), ("ricopio dal sito", pubblicato)]
    if os.environ.get("SOLO_RICOPIA") == "1":
        modi.reverse()
    modi.insert(0, ("copia del computer", dal_computer))
    for nome, bbox in REGIONI.items():
        for descrizione, modo in modi:
            print(f"{nome}: {descrizione}…", flush=True)
            try:
                j = modo(nome, bbox)
            except Exception as ex:
                print(f"  non riuscito: {ex}")
                continue
            with open(f"dati/{nome}.json", "w", encoding="utf-8") as f:
                json.dump(j, f, ensure_ascii=False, separators=(",", ":"))
            print(f"  salvati {len(j['elements'])} elementi, dati del {j['aggiornato']}")
            break
        else:
            # Il sito si pubblica lo stesso: senza file l'app interroga OpenStreetMap in diretta
            print(f"::warning::{nome}: nessun dato salvato, l'app userà OpenStreetMap in diretta")


if __name__ == "__main__":
    main()
