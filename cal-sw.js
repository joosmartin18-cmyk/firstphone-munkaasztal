/* FirstPhone Munkaasztal — 🔔 beosztás értesítések (csak a /cal/ oldalakhoz) */
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", e => e.waitUntil(self.clients.claim()));
self.addEventListener("push", e => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (_) { d = { body: e.data ? e.data.text() : "" }; }
  const o = { body: d.body || "", icon: "/cal-icon.png", badge: "/cal-icon.png", tag: d.tag || "fp-cal", renotify: true, data: { url: d.url || "/cal/", act: d.act || "", d: d.d || "", k: d.k || "" } };
  /* ⏰ határidő: „✓ Elküldtem” gomb (ahol a telefon tud gombot) · a 3. jelzés sürgős: nem tűnik el magától, erősebben rezeg */
  if (d.act) {
    o.actions = [{ action: "done", title: "✓ Elküldtem" }, { action: "later", title: d.urgent ? "Most küldöm" : "Még nem" }];
    if (d.urgent) { o.requireInteraction = true; o.vibrate = [400, 150, 400, 150, 700]; } else o.vibrate = [200, 100, 200];
  }
  e.waitUntil(self.registration.showNotification(d.title || "FirstPhone beosztás", o));
});
self.addEventListener("notificationclick", e => {
  e.notification.close();
  const D = e.notification.data || {};
  /* ✓ Elküldtem — közvetlenül az értesítésről (többet nem kérdez) */
  if (e.action === "done" && D.act) {
    e.waitUntil(fetch(D.act, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ d: D.d, k: D.k, src: "push" }) })
      .then(r => r.json()).then(j => self.registration.showNotification(j.ok ? "✓ Köszi! Feljegyeztem." : "⚠ Nem sikerült menteni",
        { body: j.ok ? "Ma erről többet nem kérdezlek." : "Nyisd meg az oldaladat, és ott nyomd meg: ✓ Igen, elküldtem.", icon: "/cal-icon.png", badge: "/cal-icon.png", tag: "fp-duty-ok", data: { url: D.url || "/cal/" } }))
      .catch(() => self.registration.showNotification("⚠ Nincs internet", { body: "Nyisd meg később az oldaladat, és ott nyomd meg: ✓ Igen, elküldtem.", icon: "/cal-icon.png", tag: "fp-duty-ok", data: { url: D.url || "/cal/" } })));
    return;
  }
  if (e.action === "later") return;
  /* a naptár nyílik meg azon a napon: iPhone-on a saját oldalon át (Naptár app), máshol a Google Naptár */
  const u = D.url || "/cal/";
  e.waitUntil((async () => {
    const same = u.indexOf(self.location.origin) === 0, base = u.split("?")[0];
    if (same) {
      const L = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      for (const c of L) if (c.url.split("?")[0] === base && "navigate" in c) { try { const n = await c.navigate(u); return (n || c).focus(); } catch (_) {} }
    }
    return self.clients.openWindow(u);
  })());
});

/* 📦 mentett oldal: ha a szerver/felhő nem válaszol (pl. a napi felhő-keret elfogyott), a legutóbb betöltött saját oldal jön, felül jelzéssel */
const PG = "fp-cal-pages-v1";
self.addEventListener("fetch", e => {
  const r = e.request, u = new URL(r.url);
  if (r.method !== "GET" || r.mode !== "navigate" || u.origin !== self.location.origin || !/^\/cal\/[^/]+\/[^/]+\/[^/.]+\/?$/.test(u.pathname)) return;
  const key = u.origin + u.pathname;
  e.respondWith((async () => {
    let res = null;
    try { res = await fetch(r); } catch (_) {}
    if (res && res.ok) { try { const c = await caches.open(PG); await c.put(key, new Response(await res.clone().text(), { headers: { "content-type": "text/html; charset=utf-8", "x-fp-at": String(Date.now()) } })); } catch (_) {} return res; }
    try {
      const old = await (await caches.open(PG)).match(key);
      if (old) {
        const at = +old.headers.get("x-fp-at") || 0, d = new Date(at), p = n => String(n).padStart(2, "0");
        const when = at ? `${d.getMonth() + 1}.${p(d.getDate())}. ${p(d.getHours())}:${p(d.getMinutes())}` : "";
        const bar = `<div style="position:fixed;left:10px;right:10px;top:calc(env(safe-area-inset-top,0px) + 8px);z-index:2147483647;background:#fbac01;color:#1a1205;border-radius:14px;padding:9px 12px;font:600 13px/1.35 system-ui;box-shadow:0 8px 24px rgba(0,0,0,.4);display:flex;gap:10px;align-items:center" onclick="location.reload()"><span style="flex:1">☁️ A felhő most nem elérhető — ez a legutóbb betöltött állapot${when ? " (" + when + ")" : ""}.</span><b style="white-space:nowrap">↻ Újra</b></div>`;
        const h = (await old.text()).replace(/<body([^>]*)>/i, m => m + bar);
        return new Response(h, { headers: { "content-type": "text/html; charset=utf-8" } });
      }
    } catch (_) {}
    return res || new Response("<!doctype html><meta charset=utf-8><meta name=viewport content='width=device-width'><body style='background:#0c0a08;color:#eee;font:16px system-ui;padding:30px;text-align:center'><p>☁️ Nincs internet.</p><button onclick='location.reload()' style='padding:12px 22px;border-radius:99px;border:0;background:#fbac01;font-weight:700'>↻ Újra</button>", { headers: { "content-type": "text/html; charset=utf-8" } });
  })());
});
