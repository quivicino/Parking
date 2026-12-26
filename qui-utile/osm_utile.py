#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Qui Utile - estrae bancomat, bagni pubblici e fontanelle di tutta l'Italia dal PBF di Geofabrik.
Gira sul computer di paolo, accanto a osm_italia.py, che ogni mattina aggiorna italy-latest.osm.pbf.
Non tocca il PBF, gli altri script o i loro file.

Scrive uscita\\utile.json.gz nel formato di una risposta Overpass ("out tags bb").
Usa un file di appoggio, utile-filtrato.osm.pbf, che a ogni giro viene riscritto.

Uso:  py -3.12 osm_utile.py [file.pbf]             estrae e basta
      py -3.12 osm_utile.py --carica [file.pbf]    poi carica il file sulla release dati-osm di quivicino/Utile
                                                   e fa ripartire la pubblicazione del sito, con le funzioni e il
                                                   token di osm_italia.py
"""
import gzip
import json
import os
import sys
import time

import osmium
import osmium.filter
import osmium.replication.utils

CARTELLA = os.path.dirname(os.path.abspath(__file__))
PBF = os.path.join(CARTELLA, "italy-latest.osm.pbf")
FILTRATO = os.path.join(CARTELLA, "utile-filtrato.osm.pbf")
USCITA = os.path.join(CARTELLA, "uscita", "utile.json.gz")

# Prima scrematura veloce, poi serve(): stessi filtri di queryOverpass in core.js
FILTRO = [("amenity", "atm"), ("amenity", "toilets"), ("amenity", "drinking_water"),
          ("atm", "yes"), ("toilets", "yes"), ("drinking_water", "yes")]


def serve(t):
    if t.get("amenity") in ("atm", "toilets", "drinking_water") or t.get("atm") == "yes":
        return True
    if t.get("toilets") == "yes" and (t.get("toilets:access") in ("yes", "public", "permissive")
                                      or t.get("railway") in ("station", "halt")):
        return True
    return t.get("drinking_water") == "yes" and (
        t.get("amenity") == "fountain" or t.get("man_made") in ("water_tap", "water_well") or t.get("natural") == "spring")


def filtra(pbf):
    """Tiene gli oggetti che servono e i nodi e le vie a cui fanno riferimento."""
    n = 0
    with osmium.BackReferenceWriter(FILTRATO, ref_src=pbf, overwrite=True) as w:
        for o in osmium.FileProcessor(pbf).with_filter(osmium.filter.TagFilter(*FILTRO)):
            if serve(dict(o.tags)):
                w.add(o)
                n += 1
    return n


def estrai():
    elementi, nodi, vie = [], {}, {}
    membri_n, membri_w = set(), set()
    for r in osmium.FileProcessor(FILTRATO, osmium.osm.RELATION):
        if serve(dict(r.tags)):
            membri_n.update(m.ref for m in r.members if m.type == "n")
            membri_w.update(m.ref for m in r.members if m.type == "w")

    def riquadro(punti):
        la, lo = [p[0] for p in punti], [p[1] for p in punti]
        return {"minlat": min(la), "minlon": min(lo), "maxlat": max(la), "maxlon": max(lo)}

    for o in osmium.FileProcessor(FILTRATO).with_locations():
        tipo, tags = o.type_str(), dict(o.tags)
        ok = serve(tags)
        if tipo == "n":
            if not o.location.valid():
                continue
            p = (round(o.location.lat, 6), round(o.location.lon, 6))
            if o.id in membri_n:
                nodi[o.id] = p
            if ok:
                elementi.append({"type": "node", "id": o.id, "lat": p[0], "lon": p[1], "tags": tags})
        elif tipo == "w":
            punti = [(round(n.lat, 6), round(n.lon, 6)) for n in o.nodes if n.location.valid()]
            if o.id in membri_w:
                vie[o.id] = punti
            if ok and punti:
                elementi.append({"type": "way", "id": o.id, "bounds": riquadro(punti), "tags": tags})
        elif ok:
            punti = [p for m in o.members if m.type == "w" for p in vie.get(m.ref, [])]
            punti += [nodi[m.ref] for m in o.members if m.type == "n" and m.ref in nodi]
            if punti:
                elementi.append({"type": "relation", "id": o.id, "bounds": riquadro(punti), "tags": tags})
    return elementi


def main():
    carica = "--carica" in sys.argv
    file = [a for a in sys.argv[1:] if not a.startswith("--")]
    pbf = file[0] if file else PBF
    t0 = time.time()
    ts = osmium.replication.utils.get_replication_header(pbf)[2]
    print(f"PBF: {pbf}, dati OSM del {ts}", flush=True)
    n = filtra(pbf)
    print(f"Filtro: {n} oggetti in {time.time() - t0:.0f} s", flush=True)
    elementi = estrai()
    os.makedirs(os.path.dirname(USCITA), exist_ok=True)
    base = ts.strftime("%Y-%m-%dT%H:%M:%SZ") if ts else None
    with gzip.open(USCITA + ".part", "wt", encoding="utf-8") as f:
        json.dump({"osm3s": {"timestamp_osm_base": base}, "elements": elementi}, f, ensure_ascii=False, separators=(",", ":"))
    os.replace(USCITA + ".part", USCITA)
    print(f"FATTO: {len(elementi)} elementi in {USCITA} ({os.path.getsize(USCITA) >> 10} KB), {time.time() - t0:.0f} s", flush=True)
    if carica:
        import osm_italia
        osm_italia.APP["utile"] = {"repo": "Utile"}
        with open(os.path.join(CARTELLA, "token.txt"), encoding="utf-8") as f:
            token = f.read().strip()
        osm_italia.carica(token, "utile", [USCITA], ts)
        print("CARICATO su quivicino/Utile", flush=True)


if __name__ == "__main__":
    main()
