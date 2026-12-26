# Qui Bancomat

Web app della famiglia «Qui …» (marchio Qui Vicino): mostra gli sportelli automatici vicino alla tua posizione,
sulla mappa e in elenco per distanza. Prima zona: la Lombardia. Base di partenza: Qui Parking.

## Dati

OpenStreetMap, cercando sia `amenity=atm` sia `atm=yes` (banche, uffici postali, negozi).

- **Lombardia**: ogni lunedì GitHub scarica tutti gli sportelli (`aggiorna_bancomat.py`) e li mette nel sito in `dati/lombardia.json`.
- **Altrove**, o se il file manca: l'app interroga OpenStreetMap in diretta.

Per ogni sportello: banca, orari, versamento contanti, accesso in sedia a rotelle. Se un dato manca c'è scritto «non indicato».
Se si conoscono solo gli orari o l'accesso della banca (o del negozio), sono mostrati con la nota «della sede» o «del locale».

### Doppioni

Le regole stanno in `core.js`, funzione `unisci`:

- banche diverse e note non vengono mai unite;
- sportelli della stessa banca entro 20 m: una voce sola, con il numero di sportelli;
- sportello e banca (o ufficio, o negozio) entro 40 m, 25 m se la banca di uno dei due non è nota: resta lo sportello, completato con i dati della sede.

## File

- `index.html`, `style.css`, `app.js`: interfaccia · `core.js`: logica · `config.js`: impostazioni
- `qui-tema.css`, `colori-notturni.js`: uguali in tutte le app Qui, non modificarli qui · `bussola.js`: da Qui Parking
- `icon.svg`, `logo.svg` e PNG: logo a spirale, gradiente blu `#0000ff` → turchese `#00d6b9`
- `leaflet/`: Leaflet 1.9.4 · `sw.js`, `manifest.webmanifest`: installazione come app
- `test/core.test.js`: prove della logica (`node --test test/core.test.js`)

## Pubblicazione

Repository `quivicino/Bancomat`, Settings → Pages → Source = **GitHub Actions**. A ogni modifica su `main` il sito si ripubblica.
