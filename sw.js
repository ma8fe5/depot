// Hintergrund-Dienst der Depot-App
// 1. Sofortstart & offline: Die App-Dateien kommen aus dem Speicher des iPhones und werden im
//    Hintergrund aktualisiert. Ob eine neue Version bereitliegt, prüft die App selbst über version.json.
// 2. Morgen-Mitteilung: empfängt den Push, rechnet die Tagesbilanz auf dem iPhone und öffnet beim Antippen die App.

const SPEICHER = 'depot-app-v8'; // v8: Kurse kommen mit der Mitteilung
const DATEIEN = ['index.html', 'manifest.webmanifest', 'icon-mf-180.png', 'icon-mf-192.png', 'icon-mf-512.png', 'icon-mf.svg'];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(SPEICHER).then((c) => c.addAll(DATEIEN)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    for (const name of await caches.keys()) if (name !== SPEICHER) await caches.delete(name);
    await self.clients.claim();
  })());
});

// Nur eigene Dateien zwischenspeichern; Kurse, Vermittler und CoinGecko laufen immer übers Netz
self.addEventListener('fetch', (event) => {
  const anfrage = event.request;
  const url = new URL(anfrage.url);
  if (anfrage.method !== 'GET' || url.origin !== self.location.origin) return;
  if (url.pathname.endsWith('/sw.js') || url.pathname.endsWith('/version.json')) return; // immer frisch aus dem Netz
  const schluessel = anfrage.mode === 'navigate' ? 'index.html' : anfrage;

  event.respondWith((async () => {
    const speicher = await caches.open(SPEICHER);
    const vorhanden = await speicher.match(schluessel);
    // Seitenaufrufe (mode "navigate") lassen sich nicht mit Optionen weiterreichen -> per Adresse neu anfragen
    const netz = fetch(url.href, { cache: 'no-cache', credentials: 'same-origin' }).then(async (antwort) => {
      if (antwort.ok) await speicher.put(schluessel, antwort.clone());
      return antwort;
    }).catch(() => null);
    if (vorhanden) {
      event.waitUntil(netz);
      return vorhanden;
    }
    return (await netz) || new Response('Offline', { status: 503 });
  })());
});

// ---------- Tagesbilanz mit echten Zahlen ----------
// Der Vermittler schickt nur ein Wecksignal (Titel „Depot“). Das iPhone holt die Kurse und rechnet mit der
// Bestandskopie, die die App verschlüsselt in IndexedDB ablegt (eigener Schlüssel, ohne Face ID nutzbar).
// Klappt etwas nicht, erscheint der neutrale Text aus dem Wecksignal.

function idb(aktion, modus = 'readonly') {
  return new Promise((ok, fehler) => {
    const r = indexedDB.open('depot-mitteilung', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('kv');
    r.onerror = () => fehler(r.error);
    r.onsuccess = () => {
      const tx = r.result.transaction('kv', modus);
      const anfrage = aktion(tx.objectStore('kv'));
      anfrage.onsuccess = () => ok(anfrage.result);
      anfrage.onerror = () => fehler(anfrage.error);
    };
  });
}

async function bestandLesen() {
  const schluessel = await idb((s) => s.get('schluessel'));
  const stand = await idb((s) => s.get('stand'));
  if (!schluessel || !stand) throw new Error('keine Bestandskopie');
  const unb64 = (t) => Uint8Array.from(atob(t), (c) => c.charCodeAt(0));
  const klar = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(stand.iv) }, schluessel, unb64(stand.daten));
  return JSON.parse(new TextDecoder().decode(klar));
}

async function tagesbilanz(mitgeliefert) {
  const b = await bestandLesen();
  let kurse = {};
  if (mitgeliefert && b.symbole.every((s) => mitgeliefert[s])) {
    // Kurse kamen mit der Mitteilung: kein Netz nötig (schnell auch bei geschlossener App)
    for (const [s, [schluss, vorher]] of Object.entries(mitgeliefert)) kurse[s] = { schluss, vorher };
  } else {
    const r = await fetch(`${b.vermittler.replace(/\/$/, '')}/quotes?s=${b.symbole.join(',')}`,
      b.token ? { headers: { 'X-Depot-Token': b.token } } : undefined);
    if (!r.ok) throw new Error(`Vermittler ${r.status}`);
    kurse = (await r.json()).kurse || {};
  }
  let wert = 0, aend = 0, vorherWert = 0;
  const zeilen = [];
  for (const p of b.positionen) {
    let eur, vorher = null;
    const krypto = p.eodSymbol && kurse[p.eodSymbol];
    if (krypto && !krypto.fehler && krypto.schluss != null) {
      // Krypto über den Vermittler (wie in der App); CoinGecko nur als Ersatz
      eur = krypto.schluss;
      if (krypto.vorher != null) vorher = krypto.vorher;
    } else if (p.quelle === 'coingecko') {
      try {
        const j = (await (await fetch(`https://api.coingecko.com/api/v3/simple/price?ids=${p.symbol}&vs_currencies=eur&include_24hr_change=true`)).json())[p.symbol];
        eur = j.eur;
        if (j.eur_24h_change != null) vorher = j.eur / (1 + j.eur_24h_change / 100);
      } catch { continue; }
    } else {
      const k = kurse[p.symbol];
      if (!k || k.fehler || k.schluss == null) continue;
      let f = 1;
      if (p.waehrung && p.waehrung !== 'EUR') {
        const fx = kurse[`EUR${p.waehrung}.FOREX`];
        if (!fx || fx.fehler) continue;
        f = 1 / fx.schluss; // Vortag mit demselben Wechselkurs, wie in der App
      }
      eur = k.schluss * f;
      if (k.vorher != null) vorher = k.vorher * f;
    }
    wert += p.stueck * eur;
    if (vorher) {
      aend += p.stueck * (eur - vorher);
      vorherWert += p.stueck * vorher;
      zeilen.push({ name: p.name, pct: (eur / vorher - 1) * 100 });
    }
  }
  if (!zeilen.length) throw new Error('keine Kurse');
  const geld = new Intl.NumberFormat('de-DE', { style: 'currency', currency: 'EUR' });
  const geldRund = new Intl.NumberFormat('de-DE', { style: 'currency', currency: 'EUR', maximumFractionDigits: 0 });
  const zahl = new Intl.NumberFormat('de-DE', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const vz = (n) => (n > 0 ? '+' : '');
  const prozent = (n) => `${vz(n)}${zahl.format(n)}%`;
  const gesamt = wert + (b.tagesgeld || 0), pct = vorherWert ? (aend / vorherWert) * 100 : 0;
  zeilen.sort((x, y) => y.pct - x.pct);
  const beste = zeilen[0], schwaechste = zeilen[zeilen.length - 1];
  const zeile1 = `${vz(aend)}${geld.format(aend)} ggü. Vortag (${prozent(pct)})`;
  const eine = new Intl.NumberFormat('de-DE', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
  const kurz = (z) => `${z.name} ${vz(z.pct)}${eine.format(z.pct)}%`;
  const auffaellig = Math.abs(beste.pct) >= Math.abs(schwaechste.pct) ? beste : schwaechste;
  const zeile2 = `Gesamt: ${geldRund.format(gesamt)} · ${kurz(auffaellig)}`;
  return { text: `${zeile1}\n${zeile2}`, bilanz: { aend, pct, gesamt, beste, schwaechste } };
}

// Bilanz zur Nachricht ablegen (mit demselben Geräteschlüssel verschlüsselt); die App übernimmt sie beim Öffnen
async function bilanzMerken(id, bilanz) {
  const schluessel = await idb((s) => s.get('schluessel'));
  if (!schluessel) return;
  const b64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const geheim = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, schluessel, new TextEncoder().encode(JSON.stringify(bilanz)));
  await idb((s) => s.put({ iv: b64(iv), daten: b64(geheim) }, `bilanz:${id}`), 'readwrite');
}

const mitFrist = (versprechen, ms) => Promise.race([versprechen, new Promise((_, nein) => setTimeout(() => nein(new Error('Zeit')), ms))]);

self.addEventListener('push', (event) => {
  let nachricht = { titel: 'Depot', text: 'Deine Tagesbilanz ist da.' };
  try {
    if (event.data) nachricht = event.data.json();
  } catch (e) {
    // unlesbare Nachricht: Standardtext zeigen
  }
  // iOS: Die Mitteilung muss schnell erscheinen. Bleibt sie aus (z. B. weil das Rechnen bei geschlossener App
  // zu lange dauert), meldet iOS das Abo still ab. Deshalb höchstens 5 Sekunden rechnen, sonst einfacher Text.
  // (Eine zweite Mitteilung mit gleichem tag ersetzt die erste auf iOS nicht, sondern erscheint zusätzlich.)
  const bilanz = nachricht.titel === 'Depot';
  const titel = bilanz ? 'Tagesbilanz' : nachricht.titel; // iOS zeigt „DEPOT“ schon im Kopf
  const optionen = {
    icon: 'icon-mf-180.png',
    tag: bilanz ? `depot-morgen-${nachricht.id || 'test'}` : `depot-${nachricht.titel}`,
    data: bilanz ? (nachricht.id ? { ziel: 'nachricht', id: nachricht.id } : { ziel: 'tops' }) : /^Tagesgeld /.test(nachricht.titel) ? { ziel: 'tagesgeld' } : {},
  };
  const mitAnreisser = (t) => (bilanz && nachricht.anreisser ? `${t}
${nachricht.anreisser}` : t);
  event.waitUntil((async () => {
    let t = null;
    if (bilanz) { try { t = await mitFrist(tagesbilanz(nachricht.kurse), 5000); } catch (e) { /* einfacher Text */ } }
    await self.registration.showNotification(titel, { ...optionen, body: mitAnreisser(t ? t.text : nachricht.text) });
    if (t && nachricht.id) await mitFrist(bilanzMerken(nachricht.id, t.bilanz), 3000).catch(() => {});
  })());
});

// Antippen der Tagesbilanz springt zur Nachricht (ohne Nachricht: Tops & Lows) (offene App per Nachricht, sonst per ?ziel=)
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const { ziel, id } = event.notification.data || {};
  event.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((fenster) => {
    for (const f of fenster) {
      if (!('focus' in f)) continue;
      if (ziel) f.postMessage({ ziel, id });
      return f.focus();
    }
    return self.clients.openWindow(ziel ? `./?ziel=${ziel}${id ? `&id=${encodeURIComponent(id)}` : ''}` : './');
  }));
});
