/*
 * Qui – impostazione COLORI NOTTURNI (file uguale in tutte le app Qui).
 *
 *   Sì (predefinito): quando il telefono è in tema scuro l'app passa ai colori notturni, come sempre.
 *   No: l'app resta sempre con i colori diurni, anche col telefono in tema scuro.
 *
 * Va caricato nel <head> subito DOPO i fogli di stile (<link> e <style>): il browser lo esegue quando li ha
 * già letti, così con «No» non si vede nemmeno un attimo di colori scuri.
 * La scelta si salva nel telefono con la chiave scritta in data-chiave, es.
 *   <script src="colori-notturni.js?v=1" data-chiave="pets.notturni"></script>
 * Se nella pagina c'è <select id="notturni"> (valori "1" = Sì, "0" = No) viene collegato da qui.
 */
(function () {
  "use strict";
  var script = document.currentScript;
  var CHIAVE = (script && script.getAttribute("data-chiave")) || "qui.notturni";
  var SCURO = /prefers-color-scheme\s*:\s*dark/i;
  var spente = []; // regole @media (prefers-color-scheme: dark) spente, col testo originale

  function leggi() {
    try { return localStorage.getItem(CHIAVE) !== "0"; } catch (e) { return true; }
  }
  function salva(attivi) {
    try { localStorage.setItem(CHIAVE, attivi ? "1" : "0"); } catch (e) { /* ignora */ }
  }

  function spegni(regole) {
    for (var i = 0; i < regole.length; i++) {
      var r = regole[i];
      if (!r.cssRules) continue;
      if (r.media && SCURO.test(r.media.mediaText)) {
        spente.push([r, r.media.mediaText]);
        r.media.mediaText = "not all";
      } else {
        spegni(r.cssRules); // es. @media dentro @supports
      }
    }
  }

  function applica(attivi) {
    if (attivi) {
      for (var i = 0; i < spente.length; i++) spente[i][0].media.mediaText = spente[i][1];
      spente = [];
    } else if (!spente.length) {
      var fogli = document.styleSheets;
      for (var j = 0; j < fogli.length; j++) {
        var regole = null;
        try { regole = fogli[j].cssRules; } catch (e) { /* foglio di un altro sito (font, Leaflet): non ha colori notturni */ }
        if (regole) spegni(regole);
      }
    }
    document.documentElement.classList.toggle("senza-notturni", !attivi);
  }

  if (!leggi()) applica(false);

  function collega() {
    var sel = document.getElementById("notturni");
    if (!sel) return;
    sel.value = leggi() ? "1" : "0";
    sel.addEventListener("change", function () {
      var attivi = sel.value !== "0";
      salva(attivi);
      applica(attivi);
    });
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", collega);
  else collega();

  window.QuiNotturni = {
    attivi: leggi,
    imposta: function (attivi) { salva(!!attivi); applica(!!attivi); }
  };
})();
