# Qui Utile

Web app della famiglia «Qui …» (marchio Qui Vicino): bancomat, bagni pubblici e fontanelle vicino alla tua posizione,
sulla mappa e in elenco per distanza. Prima zona: la Lombardia. Base di partenza: Qui Parking.

## Dati

OpenStreetMap. Le stesse ricerche stanno in `core.js` (`queryOverpass`), `aggiorna_dati.py` e `osm_utile.py`: vanno cambiate insieme.

| Tipo | Cosa si cerca | Dettagli |
|---|---|---|
| Bancomat | `amenity=atm`, `atm=yes` | banca, orari, versamento contanti, sedia a rotelle |
| Bagni | `amenity=toilets`; `toilets=yes` solo se aperti a tutti o in stazione | costo, orari, sedia a rotelle, fasciatoio |
| Fontanelle | `amenity=drinking_water`; fontane, rubinetti, pozzi e sorgenti con `drinking_water=yes` | orari, bottiglie, sedia a rotelle |

Se un dato manca c'è scritto «non indicato». Se si conoscono solo gli orari o l'accesso della banca (o del luogo che ospita),
sono mostrati con la nota «della sede» o «del luogo».

- **Lombardia**: i dati stanno nel sito, in `dati/lombardia.json`. `osm_utile.py --carica`, sul computer di paolo accanto a
  `osm_italia.py`, li estrae dal PBF Italia e li mette nella release `dati-osm`; a ogni pubblicazione, e comunque ogni lunedì,
  `aggiorna_dati.py` ne ricava il file della regione. Se la copia manca o è vecchia si usa Overpass.
- **Altrove**, o se il file manca: l'app interroga OpenStreetMap in diretta.

### Doppioni

Le regole stanno in `core.js`, funzioni `unisci…`:

- banche diverse e note non vengono mai unite; sportelli della stessa banca entro 20 m diventano una voce con il loro numero;
- sportello e banca (o ufficio, o negozio) entro 40 m, 25 m se la banca di uno dei due non è nota: resta lo sportello, completato con i dati della sede;
- bagni entro 15 m (uomini e donne, punto ed edificio) e fontanelle entro 5 m: una voce sola.

## File

- `index.html`, `style.css`, `app.js`: interfaccia · `core.js`: logica · `config.js`: impostazioni
- `qui-tema.css`, `colori-notturni.js`: uguali in tutte le app Qui, non modificarli qui · `bussola.js`: da Qui Parking
- `icon.svg`, `logo.svg` e PNG: logo a spirale, gradiente blu `#0000ff` → turchese `#00d6b9`
- `leaflet/`: Leaflet 1.9.4 · `sw.js`, `manifest.webmanifest`: installazione come app
- `test/core.test.js`: prove della logica (`node --test test/core.test.js`)

## Pubblicazione

Settings → Pages → Source = **GitHub Actions**. A ogni modifica su `main` il sito si ripubblica.
