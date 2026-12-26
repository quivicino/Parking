const test = require("node:test");
const assert = require("node:assert/strict");
const QB = require("../core.js");

const LAT = 45.4642, LON = 9.19;
const m = (nord, est = 0) => ({ lat: LAT + nord / 111320, lon: LON + est / (111320 * Math.cos(LAT * Math.PI / 180)) });
let id = 0;
const punto = (nord, est, tags) => ({ type: "node", id: ++id, ...m(nord, est), tags });
const edificio = (nord, est, lato, tags) => {
  const a = m(nord - lato / 2, est - lato / 2), b = m(nord + lato / 2, est + lato / 2);
  return { type: "way", id: ++id, bounds: { minlat: a.lat, minlon: a.lon, maxlat: b.lat, maxlon: b.lon }, tags };
};
const cerca = (...elements) => QB.analizza({ elements }, LAT, LON, 1000);

test("trova amenity=atm e atm=yes, ignora il resto", () => {
  const r = cerca(punto(0, 0, { amenity: "atm" }), punto(200, 0, { amenity: "bank", atm: "yes", name: "BPER" }),
    punto(400, 0, { shop: "supermarket", atm: "yes", name: "Super" }), punto(600, 0, { amenity: "post_office", atm: "yes" }),
    punto(800, 0, { amenity: "bank", atm: "no", name: "X" }), punto(850, 0, { amenity: "atm", access: "private" }));
  assert.deepEqual(r.map((v) => v.tipo), ["sportello", "banca", "negozio", "posta"]);
});

test("sportello + banca con nomi scritti diversamente: una voce, completata", () => {
  const r = cerca(punto(30, 0, { amenity: "atm", operator: "Intesa Sanpaolo S.p.A.", cash_in: "yes" }),
    edificio(0, 0, 40, { amenity: "bank", atm: "yes", name: "Banca Intesa", opening_hours: "Mo-Fr 08:30-13:30", wheelchair: "yes" }));
  assert.equal(r.length, 1);
  assert.deepEqual(QB.dettagli(r[0]), { banca: "Intesa Sanpaolo S.p.A.", orari: "lun-ven 08:30-13:30 (orari della sede)",
    versamento: "sì", rotelle: "sì (accesso della sede)" });
});

test("banche diverse vicine non si uniscono", () => {
  assert.equal(cerca(punto(0, 0, { amenity: "atm", operator: "UniCredit" }), punto(3, 0, { amenity: "atm", operator: "BPER Banca" }),
    punto(6, 0, { amenity: "bank", atm: "yes", name: "BNL" })).length, 3);
});

test("la stessa banca a 200 m resta separata", () => {
  assert.equal(cerca(punto(0, 0, { amenity: "atm", operator: "BNL" }), punto(200, 0, { amenity: "bank", atm: "yes", name: "BNL" })).length, 2);
});

test("due sportelli affiancati: una voce con il numero", () => {
  const r = cerca(punto(0, 0, { amenity: "atm", brand: "UniCredit" }), punto(2, 0, { amenity: "atm", operator: "Unicredit Banca" }));
  assert.equal(r.length, 1);
  assert.equal(r[0].quanti, 2);
});

test("sportello senza banca: va alla banca, non al negozio accanto", () => {
  const r = cerca(punto(0, 0, { amenity: "atm" }), punto(5, 0, { shop: "supermarket", atm: "yes", name: "Super" }),
    punto(12, 0, { amenity: "bank", atm: "yes", name: "BPER" }));
  assert.equal(r.length, 2);
  assert.ok(r.some((v) => v.tipo === "sportello" && v.banca === "BPER"));
});

test("Postamat e ufficio postale; punto ed edificio della stessa banca", () => {
  assert.equal(cerca(punto(0, 0, { amenity: "atm", name: "Postamat" }), punto(15, 0, { amenity: "post_office", atm: "yes" })).length, 1);
  assert.equal(cerca(punto(0, 0, { amenity: "bank", atm: "yes", name: "BNL" }), edificio(0, 0, 30, { amenity: "bank", atm: "yes", name: "BNL" })).length, 1);
});

test("dati mancanti: «non indicato»; il nome del negozio non è la banca", () => {
  const n = QB.NON_INDICATO, [r] = cerca(punto(0, 0, { shop: "supermarket", atm: "yes", name: "Super", operator: "Super srl" }));
  assert.deepEqual(QB.dettagli(r), { banca: n, orari: n, versamento: n, rotelle: n });
  assert.equal(QB.titolo(r), "Super");
});

test("ordine per distanza, raggio e orari in italiano", () => {
  const r = cerca(punto(900, 0, { amenity: "atm", name: "A" }), punto(100, 0, { amenity: "atm", name: "B" }), punto(1050, 0, { amenity: "atm", name: "C" }));
  assert.deepEqual(r.map((v) => v.banca), ["B", "A"]);
  assert.equal(QB.testoOrari("24/7"), "sempre, 24 ore su 24");
  assert.equal(QB.testoOrari("Mo-Fr 08:20-13:35; Sa,Su off"), "lun-ven 08:20-13:35; sab, dom chiuso");
});
