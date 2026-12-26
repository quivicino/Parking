/*
 * Qui Bancomat – configurazione
 */
window.QB_CONFIG = {
  // Versione mostrata in fondo alla pagina Elenco. Aumentala a ogni aggiornamento (e cambia CACHE in sw.js).
  versione: "0.1 (bozza)",

  // Raggio di ricerca iniziale in metri
  raggioMetri: 1000,

  // Ricarica i dati quando ti sposti di più di questi metri
  ricaricaDopoMetri: 200,

  // Riquadro mostrato all'apertura, prima di avere la posizione: la Lombardia
  // (latitudine sud, longitudine ovest, latitudine nord, longitudine est)
  zonaIniziale: [44.67, 8.49, 46.64, 11.43],

  // Sportelli salvati nel sito una volta alla settimana (aggiorna_bancomat.py), un file per regione.
  // Fuori da queste zone, o se il file manca, l'app interroga OpenStreetMap in diretta.
  regioni: [
    { nome: "Lombardia", file: "dati/lombardia.json", bbox: [44.67, 8.49, 46.64, 11.43] }
  ],

  // Server Overpass (OpenStreetMap), gli stessi di Qui Parking. Vince il primo che risponde.
  overpass: [
    "https://overpass.private.coffee/api/interpreter",
    "https://maps.mail.ru/osm/tools/overpass/api/interpreter",
    "https://overpass-api.de/api/interpreter",
    "https://overpass.kumi.systems/api/interpreter"
  ]
};
