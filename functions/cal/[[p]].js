import { readImg, split as ocrSplit, docCls } from "../api/ocr.js";
/* FirstPhone Munkaasztal — 📅 beosztás a dolgozók saját naptárában + 🔔 értesítés (Cloudflare Pages Function, ingyenes)
   A Munkaasztal (Beosztás → 📅 Naptárba) dolgozónként elkészíti a műszakok naptárfájlját (.ics) és a bolt saját
   Firestore helyére menti: boltok/{bolt}/cal/{dolgozó} = { t: titkos kulcs, ics, ev, name, … }.
     GET  /cal/{bolt}/{dolgozó}/{kulcs}.ics          → text/calendar (erre iratkozik fel a naptár) — és felismeri,
                                                       hogy iPhone / Google / Outlook naptár kérte-e (= feliratkozott)
     GET  /cal/{bolt}/{dolgozó}/{kulcs}              → kis oldal: következő műszakok, iPhone / Google gomb, 🔔 értesítés
     GET  /cal/{bolt}/{dolgozó}/{kulcs}/manifest     → a főképernyőre tett „app” leírója (iPhone-on így kap értesítést)
     POST /cal/{bolt}/{dolgozó}/{kulcs}/push         → a telefon értesítési címének mentése / törlése
     POST /cal/{bolt}/{dolgozó}/{kulcs}/notify       → értesítés küldése (a Munkaasztal hívja, ha új hónap jön vagy változik)
     POST /cal/{bolt}/{dolgozó}/{kulcs}/done         → ⏰ „✓ Elküldtem” — a mai határidő (beosztás / jelenléti / zárások) kész
     POST /cal/_tick  { uid? }                       → ⏰ határidő-emlékeztetők kiküldése (napi 3×, a 3. sürgős) — többször hívható
   A kulcs nélkül (vagy rossz kulccsal) semmit nem ad ki. A web push saját kulcspárja (VAPID) első használatkor
   készül, és a Firestore-ban marad (fpsys/vapid) — a böngészők nem olvashatják. Ugyanazt a FIREBASE_SA titkot használja. */
const enc = new TextEncoder();
const b64u = buf => { const a = new Uint8Array(buf); let s = ""; for (let i = 0; i < a.length; i += 0x8000) s += String.fromCharCode.apply(null, a.subarray(i, i + 0x8000)); return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""); };
const b64uStr = s => b64u(enc.encode(s));
const unb64u = s => { s = String(s || "").replace(/-/g, "+").replace(/_/g, "/"); while (s.length % 4) s += "="; return Uint8Array.from(atob(s), c => c.charCodeAt(0)); };
const cat = (...a) => { const n = a.reduce((x, y) => x + y.length, 0), o = new Uint8Array(n); let p = 0; a.forEach(x => { o.set(x, p); p += x.length; }); return o; };

let tokCache = null;
async function accessToken(sa) {
  if (tokCache && tokCache.exp > Date.now() + 60000) return tokCache.t;
  const now = Math.floor(Date.now() / 1000);
  const head = b64uStr(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const body = b64uStr(JSON.stringify({ iss: sa.client_email, scope: "https://www.googleapis.com/auth/identitytoolkit https://www.googleapis.com/auth/datastore https://www.googleapis.com/auth/cloud-platform", aud: "https://oauth2.googleapis.com/token", iat: now, exp: now + 3600 }));
  const pem = sa.private_key.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
  const der = Uint8Array.from(atob(pem), c => c.charCodeAt(0));
  const key = await crypto.subtle.importKey("pkcs8", der, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, enc.encode(head + "." + body));
  const r = await fetch("https://oauth2.googleapis.com/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: "grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=" + head + "." + body + "." + b64u(sig) });
  const j = await r.json(); if (!j.access_token) throw new Error("token: " + (j.error_description || j.error || r.status));
  tokCache = { t: j.access_token, exp: Date.now() + (j.expires_in || 3600) * 1000 };
  return tokCache.t;
}

/* ---- Firestore REST (a szolgáltatásfiókkal) ---- */
const fv = v => v === null || v === undefined ? { nullValue: null } : typeof v === "boolean" ? { booleanValue: v } : typeof v === "number" ? (Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v })
  : v instanceof Date ? { timestampValue: v.toISOString() } : Array.isArray(v) ? { arrayValue: v.length ? { values: v.map(fv) } : {} } : { stringValue: String(v) };
const unfv = x => !x ? null : "stringValue" in x ? x.stringValue : "integerValue" in x ? Number(x.integerValue) : "doubleValue" in x ? x.doubleValue : "booleanValue" in x ? x.booleanValue
  : "timestampValue" in x ? x.timestampValue : "arrayValue" in x ? (x.arrayValue.values || []).map(unfv) : "mapValue" in x ? Object.fromEntries(Object.entries(x.mapValue.fields || {}).map(([k, v]) => [k, unfv(v)])) : null;
function fsBase(sa) { return `https://firestore.googleapis.com/v1/projects/${sa.project_id}/databases/(default)/documents/`; }
async function fsGet(sa, path, fields) {
  const q = (fields || []).map(f => "mask.fieldPaths=" + encodeURIComponent(f)).join("&");
  const r = await fetch(fsBase(sa) + path + (q ? "?" + q : ""), { headers: { authorization: "Bearer " + await accessToken(sa) } });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error("Firestore " + r.status);
  const f = (await r.json()).fields || {}; return Object.fromEntries(Object.entries(f).map(([k, v]) => [k, unfv(v)]));
}
async function fsPatch(sa, path, data, opt) {
  const q = Object.keys(data).map(k => "updateMask.fieldPaths=" + encodeURIComponent(k)).concat(opt && opt.create ? ["currentDocument.exists=false"] : []).concat(opt && opt.ut ? ["currentDocument.updateTime=" + encodeURIComponent(opt.ut)] : []).join("&");
  const r = await fetch(fsBase(sa) + path + "?" + q, { method: "PATCH", headers: { authorization: "Bearer " + await accessToken(sa), "content-type": "application/json" },
    body: JSON.stringify({ fields: Object.fromEntries(Object.entries(data).map(([k, v]) => [k, fv(v)])) }) });
  if (!r.ok) { const e = new Error("Firestore " + r.status); e.status = r.status; throw e; }
  return true;
}

/* ---- 🔔 Web push (RFC 8291 + VAPID RFC 8292) — csak WebCrypto, külső csomag nélkül ---- */
let vapidCache = null;
async function vapid(sa) {
  if (vapidCache) return vapidCache;
  let d = await fsGet(sa, "fpsys/vapid", ["pub", "jwk"]);
  if (!d || !d.pub || !d.jwk) {
    const kp = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    const pub = b64u(await crypto.subtle.exportKey("raw", kp.publicKey)), jwk = JSON.stringify(await crypto.subtle.exportKey("jwk", kp.privateKey));
    try { await fsPatch(sa, "fpsys/vapid", { pub, jwk, at: new Date() }, { create: true }); d = { pub, jwk }; }
    catch (e) { d = await fsGet(sa, "fpsys/vapid", ["pub", "jwk"]); if (!d || !d.pub) throw e; } /* közben egy másik kérés már létrehozta */
  }
  vapidCache = { pub: d.pub, key: await crypto.subtle.importKey("jwk", JSON.parse(d.jwk), { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]) };
  return vapidCache;
}
async function hkdf(salt, ikm, info, len) {
  const k = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, k, len * 8));
}
/* a tartalom titkosítása a telefon kulcsaival (aes128gcm) */
async function wpEncrypt(payload, p256dh, auth) {
  const ua = unb64u(p256dh), as = unb64u(auth);
  const uaKey = await crypto.subtle.importKey("raw", ua, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const eph = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const asPub = new Uint8Array(await crypto.subtle.exportKey("raw", eph.publicKey));
  const secret = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: uaKey }, eph.privateKey, 256));
  const ikm = await hkdf(as, secret, cat(enc.encode("WebPush: info\0"), ua, asPub), 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, enc.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, ikm, enc.encode("Content-Encoding: nonce\0"), 12);
  const key = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, key, cat(enc.encode(payload), new Uint8Array([2]))));
  const rs = new Uint8Array([0, 0, 16, 0]);
  return cat(salt, rs, new Uint8Array([asPub.length]), asPub, ct);
}
async function wpSend(sa, sub, payload, origin, hd) {
  const v = await vapid(sa), u = new URL(sub.endpoint), now = Math.floor(Date.now() / 1000);
  const h = b64uStr(JSON.stringify({ typ: "JWT", alg: "ES256" })) + "." + b64uStr(JSON.stringify({ aud: u.origin, exp: now + 50 * 60, sub: origin }));
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, v.key, enc.encode(h));
  const body = await wpEncrypt(payload, sub.keys.p256dh, sub.keys.auth);
  const r = await fetch(sub.endpoint, { method: "POST", headers: { authorization: `vapid t=${h}.${b64u(sig)}, k=${v.pub}`, "content-encoding": "aes128gcm", "content-type": "application/octet-stream", ttl: String((hd && hd.ttl) || 86400), urgency: (hd && hd.urgency) || "normal" }, body });
  return r.status;
}

/* ---- 🔁 helyettesítés másik boltban (boltok/{otthoni bolt}/away/{ahol helyettesít}) ---- */
async function fsList(sa, path, fields) {
  const q = (fields || []).map(f => "mask.fieldPaths=" + encodeURIComponent(f)).join("&"), out = []; let page = "";
  do { const r = await fetch(fsBase(sa) + path + "?pageSize=300" + (q ? "&" + q : "") + (page ? "&pageToken=" + encodeURIComponent(page) : ""), { headers: { authorization: "Bearer " + await accessToken(sa) } });
    if (!r.ok) break; const j = await r.json();
    (j.documents || []).forEach(doc => out.push(Object.assign({ id: doc.name.split("/").pop() }, Object.fromEntries(Object.entries(doc.fields || {}).map(([k, v]) => [k, unfv(v)])))));
    page = j.nextPageToken || ""; } while (page);
  return out;
}
async function fsDel(sa, path) { await fetch(fsBase(sa) + path, { method: "DELETE", headers: { authorization: "Bearer " + await accessToken(sa) } }).catch(() => {}); }
const foldN = t => String(t || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/\s+/g, " ").trim();
const parseL = v => { try { const a = JSON.parse(v || "[]"); return Array.isArray(a) ? a : []; } catch (e) { return []; } };
/* név-egyezés: pontosan, vagy ha csak részben (pl. „Norbert” / „Hack Norbi”), akkor az egyetlen dolgozó, akire illik */
function whoMatch(n, names) { const f = foldN(n); const ex = names.find(x => foldN(x) === f); if (ex) return ex;
  const T = f.split(/\s+/).filter(w => w.length >= 3); if (!T.length) return null;
  const C = names.filter(nm => { const W = foldN(nm).split(/\s+/); return T.every(t => W.some(w => w.startsWith(t) || t.startsWith(w) || (t.length >= 4 && w.length >= 4 && t.slice(0, 4) === w.slice(0, 4)))); });
  return C.length === 1 ? C[0] : null; }
async function awayOf(sa, uid, name) {
  const n = foldN(name), out = [];
  const meta = await fsGet(sa, `boltok/${uid}`, ["emps"]).catch(() => null), names = (meta && Array.isArray(meta.emps) && meta.emps.length) ? meta.emps : [name];
  (await fsList(sa, `boltok/${uid}/away`, ["src", "sid", "addr", "list"])).forEach(doc => { if (doc.id === "_out") return;
    parseL(doc.list).forEach(x => { if (x && /^\d{4}-\d{2}-\d{2}$/.test(String(x.d || "")) && foldN(whoMatch(x.n, names) || "") === n) out.push({ d: x.d, p: x.p || "full", ts: x.ts || "", te: x.te || "", at: doc.src || "másik bolt", sid: doc.sid || "", addr: doc.addr || "" }); }); });
  return out.sort((a, b) => a.d.localeCompare(b.d));
}
const icsE = t => String(t == null ? "" : t).replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n");
function icsFold(l) { const out = []; let cur = "", n = 0; for (const ch of l) { const b = enc.encode(ch).length; if (n + b > 73) { out.push(cur); cur = " "; n = 1; } cur += ch; n += b; } out.push(cur); return out.join("\r\n"); }
const PARTN = { full: "egész nap", am: "délelőtt", pm: "délután", ph: "egyéni idő" };
function awayIcs(A, emp) {
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z"), L = [];
  const hm = t => { const m = /^(\d{1,2}):(\d{2})$/.exec(String(t || "")); return m ? m[1].padStart(2, "0") + m[2] + "00" : null; };
  A.forEach(x => { const d = x.d.replace(/-/g, ""), s = hm(x.ts), e = hm(x.te), aw = "FirstPhone " + x.at;
    const nd = new Date(Date.UTC(+x.d.slice(0, 4), +x.d.slice(5, 7) - 1, +x.d.slice(8, 10) + 1)).toISOString().slice(0, 10).replace(/-/g, "");
    L.push("BEGIN:VEVENT", `UID:fp-${x.d}-${emp}-hely@firstphone-munkaasztal`, "DTSTAMP:" + stamp,
      ...(s && e ? [`DTSTART;TZID=Europe/Budapest:${d}T${s}`, `DTEND;TZID=Europe/Budapest:${d}T${e}`] : [`DTSTART;VALUE=DATE:${d}`, `DTEND;VALUE=DATE:${nd}`]),
      "SUMMARY:" + icsE("🔁 Helyettesítés · " + x.at), "LOCATION:" + icsE(x.addr ? aw + ", " + x.addr : aw),
      "DESCRIPTION:" + icsE((x.ts ? `${x.ts}–${x.te} · ` : "") + `${PARTN[x.p] || ""}\nHelyettesítés: ${aw}${x.sid ? " (" + x.sid + ")" : ""}\n\nA beosztás változásakor magától frissül.`),
      "TRANSP:OPAQUE", "STATUS:CONFIRMED", "END:VEVENT"); });
  return L.map(icsFold).join("\r\n");
}
const VTZ = ["BEGIN:VTIMEZONE", "TZID:Europe/Budapest", "BEGIN:DAYLIGHT", "TZOFFSETFROM:+0100", "TZOFFSETTO:+0200", "TZNAME:CEST", "DTSTART:19700329T020000", "RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU", "END:DAYLIGHT",
  "BEGIN:STANDARD", "TZOFFSETFROM:+0200", "TZOFFSETTO:+0100", "TZNAME:CET", "DTSTART:19701025T030000", "RRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU", "END:STANDARD", "END:VTIMEZONE"].join("\r\n");
/* értesítés egy dolgozó telefonjaira (iPhone → a saját oldalán át a Naptár app, máshol → Google Naptár, azon a napon) */
async function pushTo(sa, path, doc, base, origin, title, body, day, tag, ex) {
  const L = (doc.push || []).map(x => { try { return JSON.parse(x); } catch (e) { return null; } }).filter(Boolean);
  if (!L.length) return { sent: 0, subs: 0, codes: [] };
  day = /^\d{4}-\d{2}-\d{2}$/.test(String(day || "")) ? day : budaToday(); const [yy, mm, dd] = day.split("-").map(Number);
  const subs = String(doc.subAll || doc.sub || "").split(","), gUrl = `https://calendar.google.com/calendar/r/day/${yy}/${mm}/${dd}`, aUrl = `${base}?open=cal&d=${day}`;
  const res = await Promise.all(L.map(s => { const apple = /push\.apple\.com/i.test(s.endpoint), go = apple ? aUrl : (subs.includes("google") || !subs.includes("apple") ? gUrl : aUrl);
    if (ex) return wpSend(sa, s, JSON.stringify({ title, body, url: ex.url || go, tag, urgent: ex.urgent ? 1 : 0, act: ex.act || "", d: ex.d || "", k: ex.k || "", step: ex.step || 0 }), origin,
      { urgency: ex.urgent ? "high" : "normal", ttl: 6 * 3600 }).catch(() => 0);
    return wpSend(sa, s, JSON.stringify({ title, body, url: go, tag }), origin).catch(() => 0); }));
  const keep = L.filter((s, i) => res[i] !== 404 && res[i] !== 410);
  if (keep.length !== L.length) await fsPatch(sa, path, { push: keep.map(x => JSON.stringify(x)), pushN: keep.length }).catch(() => {});
  return { sent: res.filter(c => c >= 200 && c < 300).length, subs: keep.length, codes: res };
}
const HU_MA = ["jan.", "febr.", "márc.", "ápr.", "máj.", "jún.", "júl.", "aug.", "szept.", "okt.", "nov.", "dec."], HU_DA = ["v", "h", "k", "sze", "cs", "p", "szo"];
const fdHu = k => { const [y, m, d] = k.split("-").map(Number); return `${HU_MA[m - 1]} ${d}. (${HU_DA[new Date(Date.UTC(y, m - 1, d)).getUTCDay()]})`; };
/* ---- ⏰ határidő-emlékeztetők (beosztás / jelenléti ív / zárások elküldése) ----
   A bolt Munkaasztala a határidők napjait a boltok/{bolt}/cal/_duty dokumentumba írja (dl: „nap|kulcs|ikon|mi|mit”).
   Határidő-napon aki aznap dolgozik és kért 🔔 értesítést, napi 3× kap jelzést a saját műszakján belül
   (kezdés +30 perc · a műszak közepe · vége előtt 1,5 órával — ez a 3. már 🔴 sürgős). Ha bárki jelzi, hogy
   elküldte (✓ Elküldtem — az értesítésen, a saját oldalán vagy a boltban), többször nem kérdezi.
   Ki indítja: a bolt nyitott Munkaasztala (pár percenként), a dolgozó oldala, és ha van, egy időzített hívás. */
async function fsGetRaw(sa, path, fields) {
  const q = (fields || []).map(f => "mask.fieldPaths=" + encodeURIComponent(f)).join("&");
  const r = await fetch(fsBase(sa) + path + (q ? "?" + q : ""), { headers: { authorization: "Bearer " + await accessToken(sa) } });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error("Firestore " + r.status);
  const j = await r.json(), f = j.fields || {};
  return { ut: j.updateTime, f: Object.fromEntries(Object.entries(f).map(([k, v]) => [k, unfv(v)])) };
}
const budaMin = () => { const p = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Budapest", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date());
  const g = t => +((p.find(x => x.type === t) || {}).value || 0); return g("hour") * 60 + g("minute"); };
const hmMin = t => { const m = /(\d{1,2}):(\d{2})/.exec(String(t || "")); return m ? +m[1] * 60 + +m[2] : null; };
/* a 3 jelzés ideje (percben, éjféltől) a dolgozó aznapi műszakjához igazítva */
function dutySlots(ts, te) {
  let s = hmMin(ts), e = hmMin(te); if (s == null || e == null || e <= s) { s = 9 * 60; e = 19 * 60; }
  const a = s + 30, c = Math.max(e - 90, a + 90), b = Math.round((a + c) / 2);
  return [a, b, c];
}
const parseO = v => { try { const o = JSON.parse(v || "{}"); return o && typeof o === "object" && !Array.isArray(o) ? o : {}; } catch (e) { return {}; } };
const dutyLines = dl => String(dl || "").split("\n").map(l => l.split("|")).filter(x => /^\d{4}-\d{2}-\d{2}$/.test(x[0] || "") && /^[a-z]{2,8}$/.test(x[1] || ""));
/* a régi (7 napnál régebbi) bejegyzések törlése, hogy ne nőjön a dokumentum */
function dutyPrune(st, today) { const lim = new Date(Date.parse(today + "T00:00:00Z") - 7 * 864e5).toISOString().slice(0, 10);
  Object.keys(st).forEach(k => { if (k.slice(0, 10) < lim) delete st[k]; }); return st; }
function dutyMsg(step, ic, t, x) {
  const what = String(x || t || "").trim();
  if (step >= 3) return { title: `🔴 SÜRGŐS: ${t} — még nincs elküldve!`, body: `Ma a határidő, és még senki nem jelezte, hogy elküldte ${what}. Kérlek, küldd el MOST! Utána nyomd meg: ✓ Elküldtem.`, urgent: true };
  if (step === 2) return { title: `❓ Elküldted már? ${ic} ${t}`, body: `Ma van a határidő (${what}). Ha már elküldted, nyomd meg: ✓ Elküldtem — és többet nem kérdezem.` };
  return { title: `${ic} Ma kell elküldeni: ${t}`, body: `Ma te dolgozol — ne felejtsd el elküldeni ${what}! Ha megvan, nyomd meg: ✓ Elküldtem. (Napközben még 2× rákérdezek.)` };
}
async function dutyTick(sa, uid, origin, opt) {
  opt = opt || {};
  const path = `boltok/${uid}/cal/_duty`, raw = await fsGetRaw(sa, path, ["dl", "st", "off"]);
  if (!raw || raw.f.off) return { uid, skip: raw ? "off" : "none" };
  const today = budaToday(), nm = budaMin(), now = Date.now();
  const items = dutyLines(raw.f.dl).filter(x => x[0] === today);
  if (!items.length) return { uid, n: 0 };
  const st = parseO(raw.f.st), open = items.filter(([d, k]) => !(st[d + "|" + k] || {}).done);
  if (!open.length) return { uid, n: 0, done: true };
  if (!opt.force && open.every(([d, k]) => +((st[d + "|" + k] || {}).nx || 0) > now)) return { uid, n: 0, wait: true };
  const docs = await fsList(sa, `boltok/${uid}/cal`, ["name", "t", "ev", "push", "sub", "subAll"]);
  const work = docs.filter(x => !String(x.id).startsWith("_") && x.t && (x.push || []).length).map(x => {
    const L = String(x.ev || "").split("\n").map(l => l.split("|")).filter(a => a[0] === today && !a[5]);
    return L.length ? { x, ts: L.map(a => a[1]).sort()[0], te: L.map(a => a[2]).sort().pop() } : null; }).filter(Boolean);
  const out = [];
  for (const [d, k, ic, t, xx] of open) {
    const key = d + "|" + k, S = st[key] = Object.assign({ n: {} }, st[key] || {}); S.n = S.n || {};
    let nx = Infinity;
    for (const w of work) {
      const sl = dutySlots(w.ts, w.te), due = sl.filter(m => m <= nm).length, have = +S.n[w.x.id] || 0;
      if (due > have) { S.n[w.x.id] = due; out.push({ w, d, k, step: due, m: dutyMsg(due, ic || "📤", t || "Elküldés", xx) }); }
      const nxt = sl.find(m => m > nm); if (nxt != null) nx = Math.min(nx, nxt);
    }
    S.nx = nx === Infinity ? now + 6 * 3600e3 : now + (nx - nm) * 60000 - 30000;
  }
  /* előbb lefoglaljuk (ha közben egy másik hívás már elküldte, a Firestore elutasítja → itt nem küldünk újra) */
  try { await fsPatch(sa, path, { st: JSON.stringify(dutyPrune(st, today)) }, { ut: raw.ut }); } catch (e) { return { uid, n: 0, race: true }; }
  let sent = 0;
  for (const o of out) {
    const base = `${origin}/cal/${uid}/${o.w.x.id}/${o.w.x.t}`;
    const r = await pushTo(sa, `boltok/${uid}/cal/${o.w.x.id}`, o.w.x, base, origin, o.m.title, o.m.body, o.d, "fp-duty-" + o.d + "-" + o.k,
      { url: `${base}?duty=${encodeURIComponent(o.d + "|" + o.k)}`, urgent: !!o.m.urgent, act: base + "/done", d: o.d, k: o.k, step: o.step }).catch(() => ({ sent: 0 }));
    sent += r.sent || 0;
  }
  return { uid, n: out.length, sent };
}
/* ✓ Elküldtem — a dolgozó (értesítésről / saját oldaláról) */
async function dutyDone(sa, uid, d, k, who, src, undo) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(d || "")) || !/^[a-z]{2,8}$/.test(String(k || ""))) return { ok: false, error: "hibás" };
  const path = `boltok/${uid}/cal/_duty`;
  for (let i = 0; i < 4; i++) {
    const raw = await fsGetRaw(sa, path, ["st"]), st = parseO(raw && raw.f.st), key = d + "|" + k;
    const S = st[key] = Object.assign({ n: {} }, st[key] || {});
    if (S.done && !undo) return { ok: true, by: S.done, already: true };
    if (undo) { delete S.done; delete S.at; delete S.src; S.nx = 0; } else { S.done = String(who || "valaki").slice(0, 60); S.at = Date.now(); S.src = src || "tel"; }
    try { await fsPatch(sa, path, { st: JSON.stringify(dutyPrune(st, budaToday())) }, raw ? { ut: raw.ut } : { create: true }); return { ok: true, by: S.done || "" }; }
    catch (e) { await new Promise(r => setTimeout(r, 150 + 200 * i)); }
  }
  return { ok: false, error: "ütközés — próbáld újra" };
}
/* a dolgozó oldalán: a mai határidők (ha ma dolgozik, vagy az értesítésből jött) */
async function dutyFor(sa, uid, ev) {
  const raw = await fsGetRaw(sa, `boltok/${uid}/cal/_duty`, ["dl", "st", "off"]).catch(() => null);
  if (!raw || raw.f.off) return [];
  const today = budaToday(), st = parseO(raw.f.st);
  const works = String(ev || "").split("\n").some(l => { const a = l.split("|"); return a[0] === today && !a[5]; });
  return dutyLines(raw.f.dl).filter(x => x[0] === today).map(([d, k, ic, t, x]) => { const S = st[d + "|" + k] || {}; return { d, k, ic: ic || "📤", t: t || "", x: x || "", done: S.done || "", at: S.at || 0, works }; });
}
/* POST /cal/_out — a hívó bolt „másik boltból jött” helyettesítői → a saját boltjuk megkapja (+ 🔔 a dolgozónak) */
async function handleOut(request, sa, origin) {
  const idToken = (request.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  if (!idToken) return json({ ok: false, error: "nincs belépve" }, 401);
  const lr = await fetch(`https://identitytoolkit.googleapis.com/v1/projects/${sa.project_id}/accounts:lookup`, { method: "POST", headers: { authorization: "Bearer " + await accessToken(sa), "content-type": "application/json" }, body: JSON.stringify({ idToken }) });
  const me = ((await lr.json().catch(() => ({}))).users || [])[0];
  if (!lr.ok || !me || me.disabled) return json({ ok: false, error: "érvénytelen belépés" }, 401);
  let at = {}; try { at = JSON.parse(me.customAttributes || "{}") || {}; } catch (e) {}
  const isAdm = (String(me.email || "").toLowerCase() === "admin@admin.com" || at.admin === true) && !at.mustChange;
  const q = await request.json().catch(() => ({}));
  const src = isAdm && q.src ? String(q.src) : me.localId;
  if (!/^[A-Za-z0-9]{6,64}$/.test(src || "")) return json({ ok: false, error: "melyik bolt?" }, 400);
  const M = (await fsList(sa, "boltok", ["sid", "code", "loc", "place", "addr", "emps"])).map(x => ({ uid: x.id, sid: x.sid || "", code: x.code || "", loc: x.loc || "", place: x.place || "", addr: x.addr || "", emps: Array.isArray(x.emps) ? x.emps : [] }));
  const meM = M.find(x => x.uid === src) || {};
  const home = (s, l) => { s = String(s || "").toUpperCase(); let h = s ? M.find(x => x.sid && x.sid.toUpperCase() === s) : null;
    if (!h && l) { const fl = foldN(l), L = M.filter(x => x.loc && fl.startsWith(foldN(x.loc))); h = L.length === 1 ? L[0] : L.find(x => x.place && fl.includes(foldN(x.place))) || null; }
    return h; };
  const tm = t => /^\d{1,2}:\d{2}$/.test(String(t || "")) ? String(t) : "";
  const groups = {};
  (Array.isArray(q.list) ? q.list : []).slice(0, 400).forEach(x => { if (!x || !/^\d{4}-\d{2}-\d{2}$/.test(String(x.d || "")) || !x.n) return;
    const h = home(x.s, x.l); if (!h || h.uid === src) return;
    (groups[h.uid] = groups[h.uid] || []).push({ d: x.d, n: String(x.n).slice(0, 60), p: ["full", "am", "pm"].includes(x.p) ? x.p : "full", ts: tm(x.ts), te: tm(x.te) }); });
  const label = [meM.loc, meM.place].filter(Boolean).join(" ") || "másik bolt";
  const prev = await fsGet(sa, `boltok/${src}/away/_out`, ["homes"]), old = (prev && Array.isArray(prev.homes)) ? prev.homes.filter(u => /^[A-Za-z0-9]{6,64}$/.test(u)) : [];
  const today = budaToday(), notes = [];
  for (const uid of Array.from(new Set(Object.keys(groups).concat(old)))) {
    const was = parseL(((await fsGet(sa, `boltok/${uid}/away/${src}`, ["list"])) || {}).list), now = groups[uid] || [];
    if (now.length) await fsPatch(sa, `boltok/${uid}/away/${src}`, { src: label, sid: meM.code || meM.sid || "", addr: meM.addr || "", list: JSON.stringify(now), at: new Date() });
    else await fsDel(sa, `boltok/${uid}/away/${src}`);
    /* mi változott dolgozónként (csak mától előre) → 🔔 */
    const key = x => x.ts + "–" + x.te + "|" + x.p, byN = {};
    was.concat(now).forEach(x => { if (x && x.d >= today) byN[foldN(x.n)] = x.n; });
    for (const fn of Object.keys(byN)) {
      const W = Object.fromEntries(was.filter(x => foldN(x.n) === fn).map(x => [x.d, x])), N = Object.fromEntries(now.filter(x => foldN(x.n) === fn).map(x => [x.d, x]));
      const ch = Array.from(new Set(Object.keys(W).concat(Object.keys(N)))).filter(d => d >= today).sort().filter(d => (W[d] ? key(W[d]) : "") !== (N[d] ? key(N[d]) : ""));
      if (ch.length) notes.push({ uid, name: byN[fn], ch, W, N });
    }
  }
  await fsPatch(sa, `boltok/${src}/away/_out`, { homes: Object.keys(groups), at: new Date() });
  let sent = 0;
  for (const nt of notes) {
    const docs = await fsList(sa, `boltok/${nt.uid}/cal`, ["name", "t", "push", "sub", "subAll"]);
    const hm = M.find(x => x.uid === nt.uid) || {}, who = whoMatch(nt.name, (hm.emps && hm.emps.length) ? hm.emps : docs.map(x => x.name || "").filter(Boolean)) || nt.name;
    const doc = docs.find(x => x.id !== "_cfg" && foldN(x.name) === foldN(who) && x.t); if (!doc || !(doc.push || []).length) continue;
    const line = d => { const a = nt.W[d], b = nt.N[d], tt = x => x.ts ? `${x.ts}–${x.te}` : PARTN[x.p]; return !a ? `${fdHu(d)}: ${tt(b)}` : !b ? `${fdHu(d)}: törölve` : `${fdHu(d)}: ${tt(a)} → ${tt(b)}`; };
    const body = nt.ch.slice(0, 3).map(line).join("\n") + (nt.ch.length > 3 ? `\n…és még ${nt.ch.length - 3} nap` : "");
    const r = await pushTo(sa, `boltok/${nt.uid}/cal/${doc.id}`, doc, `${origin}/cal/${nt.uid}/${doc.id}/${doc.t}`, origin, `🔁 Helyettesítés · ${label}`, body, nt.ch[0], "fp-hely-" + Date.now()).catch(() => ({ sent: 0 }));
    sent += r.sent || 0;
  }
  return json({ ok: true, homes: Object.keys(groups).length, notified: sent });
}

/* ---- segédek ---- */
const esc = t => String(t == null ? "" : t).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
/* ⚠ barátságos hibaoldal (pl. ha a felhő napi kerete elfogyott — Firestore 429); a telefon a legutóbbi mentett oldalt mutatja (cal-sw.js), ha van */
function errPage(msg) {
  const q = /429|RESOURCE|quota/i.test(msg);
  const h = `<!doctype html><html lang="hu"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><meta name="theme-color" content="#0c0a08"><title>FirstPhone beosztás</title>
<style>html,body{margin:0;min-height:100%;background:#0c0a08;color:#f3ece0;font:16px/1.45 -apple-system,system-ui,Segoe UI,Roboto,sans-serif}
.w{min-height:100vh;display:grid;place-items:center;padding:24px;box-sizing:border-box;text-align:center}
.c{max-width:340px}.i{width:76px;height:76px;margin:0 auto 18px;border-radius:24px;display:grid;place-items:center;font-size:38px;background:radial-gradient(circle at 30% 25%,#ffd25e,#fbac01);color:#1a1205;box-shadow:0 12px 40px rgba(251,172,1,.25);animation:p 2.4s ease-in-out infinite}
@keyframes p{50%{transform:scale(1.06)}}h1{font-size:21px;margin:0 0 8px}p{margin:0 0 18px;color:#cbbfa9}
button{border:0;border-radius:999px;padding:13px 26px;font:700 16px system-ui;background:#fbac01;color:#1a1205}small{display:block;margin-top:16px;color:#8a7f6c;font-size:12px}</style></head>
<body><div class="w"><div class="c"><div class="i">☁️</div><h1>${q ? "A felhő most pihen" : "Most nem érem el a felhőt"}</h1>
<p>${q ? "A mai beosztás-lekérések elérték a napi keretet. Reggel 9 órától újra működik — addig, ha ezen a telefonon már megnyitottad, a legutóbbi állapotot mutatom." : "Próbáld újra pár perc múlva."}</p>
<button onclick="location.reload()">↻ Újra</button><small>${q ? "Kód: 429" : String(msg).replace(/[<>&]/g, "").slice(0, 60)}</small></div></div>
<script>try{if('serviceWorker' in navigator)navigator.serviceWorker.register('/cal-sw.js',{scope:'/cal/'}).catch(function(){});}catch(e){}</script></body></html>`;
  return new Response(h, { status: q ? 503 : 502, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-robots-tag": "noindex" } });
}
const txt = (s, st = 200) => new Response(s, { status: st, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
const json = (o, st = 200) => new Response(JSON.stringify(o), { status: st, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
const same = (a, b) => { a = String(a || ""); b = String(b || ""); if (!a || a.length !== b.length) return false; let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i); return d === 0; };
/* ki kéri a naptárfájlt? — a naptár-appok saját azonosítóval jönnek, a böngésző letöltés nem számít feliratkozásnak */
function calKind(ua) {
  ua = String(ua || "");
  if (/Google-Calendar-Importer|Google-Calendar/i.test(ua)) return "google";
  if (/dataaccessd|CalendarAgent|iCal\b|iOS\/[\d.]+ .*\(|macOS\/[\d.]+ .*\(/i.test(ua)) return "apple";
  if (/Outlook|Microsoft Office|MSOffice|Exchange/i.test(ua)) return "outlook";
  if (/Mozilla|Chrome|Safari|Firefox|curl|wget|python|bot|spider|preview/i.test(ua)) return "";
  return ua ? "naptar" : "";
}
const HU_M = ["január", "február", "március", "április", "május", "június", "július", "augusztus", "szeptember", "október", "november", "december"];
const HU_D = ["vasárnap", "hétfő", "kedd", "szerda", "csütörtök", "péntek", "szombat"];
const PART = { full: "egész nap", am: "délelőtt", pm: "délután", ph: "egyéni idő" };
function budaToday() { const p = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Budapest", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date()); return p; }

function page(o) {
  const g = "https://calendar.google.com/calendar/render?cid=" + encodeURIComponent(o.web);
  const today = budaToday();
  const all = String(o.ev || "").split("\n").map(l => l.split("|")).filter(x => /^\d{4}-\d{2}-\d{2}$/.test(x[0] || ""));
  const up = all.filter(x => x[0] >= today).slice(0, 14);
  const nm = String(o.name || "").trim(), tk = nm.split(/\s+/).filter(t => !/^(dr|ifj|id|özv)\.?$/i.test(t)), first = tk.length > 1 ? tk[1] : (tk[0] || "");
  const dayInfo = k => { const [y, m, d] = k.split("-").map(Number), dt = new Date(Date.UTC(y, m - 1, d)); return { y, m, d, wd: HU_D[dt.getUTCDay()] }; };
  const rel = k => { const a = Date.UTC(...today.split("-").map((v, i) => i === 1 ? v - 1 : +v)), [y, m, d] = k.split("-").map(Number), n = Math.round((Date.UTC(y, m - 1, d) - a) / 864e5); return n === 0 ? "ma" : n === 1 ? "holnap" : n === 2 ? "holnapután" : n + " nap múlva"; };
  const row = ([k, s, e, part, mates, away]) => { const I = dayInfo(k);
    return `<li data-k="${esc(k)}"${k === today ? ' class="td"' : ""}><div class="dd p-${esc(part || "full")}"><b>${I.d}</b><small>${HU_M[I.m - 1].slice(0, 3)}.</small></div><div class="dx"><b>${k === today ? "Ma · " + I.wd : I.wd.charAt(0).toUpperCase() + I.wd.slice(1)}<em>${esc(rel(k))}</em></b><span>${s ? esc(s) + "–" + esc(e) + " · " : ""}${PART[part] || ""}</span>${away ? `<small class="aw">🔁 Helyettesítés: FirstPhone ${esc(away)}</small>` : mates ? `<small>Veled: ${esc(mates)}</small>` : ""}</div></li>`; };
  const list = up.length ? up.map(row).join("") : `<li class="no">Most nincs előtted beosztott nap.</li>`;
  /* a nagy kártya: ma / a következő műszak */
  const nx = up[0], hero = nx ? (() => { const I = dayInfo(nx[0]), isT = nx[0] === today;
    return `<div class="hero${isT ? " now" : ""}${nx[5] ? " away" : ""}"><small>${isT ? "Ma dolgozol" : "Következő műszak · " + esc(rel(nx[0]))}</small><b>${nx[1] ? esc(nx[1]) + "–" + esc(nx[2]) : esc(PART[nx[3]] || "")}</b>
      <span>${isT ? "" : `${I.wd.charAt(0).toUpperCase() + I.wd.slice(1)}, ${HU_M[I.m - 1]} ${I.d}. · `}${esc(PART[nx[3]] || "")}</span>${nx[5] ? `<em>🔁 Helyettesítés: FirstPhone ${esc(nx[5])}</em>` : nx[4] ? `<em>👥 Veled: ${esc(nx[4])}</em>` : ""}<i>${isT ? "☀️" : "📅"}</i></div>`; })()
    : `<div class="hero none"><small>Következő műszak</small><b>Most nincs</b><span>Ha jön az új beosztás, itt látod — és szól a telefonod.</span><i>🌙</i></div>`;
  const cnt = all.filter(x => x[0].slice(0, 7) === today.slice(0, 7)).length;
  /* v4 (Martin, 2026-12-14): Munkaasztal-stílusú fő kártya + „Ez a hét” sáv */
  const tmn = t => { const p = String(t || "").split(":"); return p.length > 1 ? +p[0] * 60 + +p[1] : NaN; };
  const monE = all.filter(x => x[0].slice(0, 7) === today.slice(0, 7));
  const monD = monE.reduce((a, x) => a + (x[3] === "am" || x[3] === "pm" || x[3] === "ph" ? .5 : 1), 0);
  const monH = Math.round(monE.reduce((a, x) => { const h = (tmn(x[2]) - tmn(x[1])) / 60; return a + (isFinite(h) && h > 0 ? (h > 6 ? h - 1 : h) : 0); }, 0));
  const dDiff = k => { const [y, m, d] = k.split("-").map(Number), [a, b, c] = today.split("-").map(Number); return Math.round((Date.UTC(y, m - 1, d) - Date.UTC(a, b - 1, c)) / 864e5); };
  const h4 = (() => { if (!nx) return `<div class="h4 none"><small class="l">Következő műszak</small><div class="tm sm">Most nincs</div><div class="zr">Ha jön az új beosztás, itt látod — és szól a telefonod.</div></div>`;
    const I = dayInfo(nx[0]), isT = nx[0] === today, wd = I.wd.charAt(0).toUpperCase() + I.wd.slice(1), aft = up.find(x => x[0] > nx[0]);
    const tm2 = t => esc(t).replace(":", "<em>:</em>");
    return `<div class="h4${isT ? " now" : ""}${nx[5] ? " away" : ""}" data-s="${esc(nx[1])}" data-e="${esc(nx[2])}"><small class="l"><span class="now"></span> ${isT ? "Ma dolgozol" : "Következő műszak · " + esc(rel(nx[0]))}</small>
      <div class="tm">${nx[1] ? tm2(nx[1]) + '<span class="dash">–</span>' + tm2(nx[2]) : esc(PART[nx[3]] || "")}</div><div class="zr" id="h4z">${isT ? esc(PART[nx[3]] || "") : esc(wd + ", " + HU_M[I.m - 1] + " " + I.d + ". · " + (PART[nx[3]] || ""))}</div>
      <div class="dt4"><i></i><i></i><i></i><i></i></div>${isT && nx[1] ? `<div class="pbar"><i id="h4b"></i></div><div class="pl"><span>${esc(nx[1])}</span><span id="h4p"></span><span>${esc(nx[2])}</span></div>` : ""}
      <div class="st3"><div><b data-n="${monD}">0</b><span>nap ${HU_M[+today.slice(5, 7) - 1]}${/ber$/.test(HU_M[+today.slice(5, 7) - 1]) ? "ben" : "ban"}</span></div><div><b data-n="${monH}">0</b><span>óra</span></div><div>${aft ? `<b data-n="${dDiff(aft[0])}">0</b><span>nap a következőig</span>` : `<b>–</b><span>nincs több beosztott nap</span>`}</div></div>
      ${nx[5] ? `<div class="bm">🔁 Helyettesítés: <span class="pc b">FirstPhone ${esc(nx[5])}</span></div>` : nx[4] ? `<div class="bm">Veled: <span class="pc">${esc(nx[4])}</span></div>` : ""}</div>`; })();
  const w4 = (() => { const [ty, tmo, td] = today.split("-").map(Number); let n = 0;
    const cells = Array.from({ length: 7 }, (_, i) => { const dt = new Date(Date.UTC(ty, tmo - 1, td + i)), k = dt.toISOString().slice(0, 10), L = all.filter(x => x[0] === k); if (L.length) n++;
      const c = L.length ? (L.some(x => x[5]) ? "aw" : L.length === 1 && (L[0][3] === "am" || L[0][3] === "pm" || L[0][3] === "ph") ? "hf" : "on") : "";
      return `<div class="${c}${i === 0 ? " td" : ""}" style="--j:${i}"><small>${["V", "H", "K", "Sze", "Cs", "P", "Szo"][dt.getUTCDay()]}</small><b>${dt.getUTCDate()}</b></div>`; }).join("");
    return `<div class="card w4c"><div class="mh4"><b>Ez a hét</b><span>${n} munkanap</span></div><div class="wk4">${cells}</div></div>`; })();
  /* ⏰ mai határidő (beosztás / jelenléti ív / zárások elküldése) — ✓ Elküldtem */
  const hhmm = ms => { try { return new Intl.DateTimeFormat("hu-HU", { timeZone: "Europe/Budapest", hour: "2-digit", minute: "2-digit" }).format(new Date(ms)); } catch (e) { return ""; } };
  const dutyHtml = (o.duty || []).map(x => `<div class="du${x.done ? " ok" : ""}"${x.works ? "" : " data-nw hidden"} data-dk="${esc(x.d + "|" + x.k)}"><div class="du-h"><i>${esc(x.ic)}</i><div><small>${x.done ? "Kész" : "⏰ Ma kell elküldeni"}</small><b>${esc(x.t)}</b></div></div>
    ${x.done ? `<p class="du-ok">✓ Elküldve${x.done ? " — " + esc(x.done) : ""}${x.at ? " · " + esc(hhmm(x.at)) : ""}. Köszi! Többet nem kérdezem.</p>`
      : `<p>Ma a határidő: ${esc(x.x || x.t)}. Ha elküldted, nyomd meg — és többet nem kérdezem.</p><button type="button" class="b p du-b" data-d="${esc(x.d)}" data-k="${esc(x.k)}"><i>✓</i><span>Igen, elküldtem<small>a mai dolgozóknak sem szól többet</small></span></button><div class="st du-s"></div>`}</div>`).join("");
  return `<!doctype html><html lang="hu"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><meta name="robots" content="noindex">
<title>${esc(o.name || "Beosztás")} · FirstPhone</title>${o.solo ? `<script>document.documentElement.classList.add("solo4")</script><style>/* egyszemélyes bolt: nincs kérés (Martin, 2026-12-14) */ html.solo4 .tb button[data-to="r"],html.solo4 .pg[data-pg="r"]{display:none !important;} html.solo4.ui-uj #tb{display:none !important;} html.solo4.ui-uj .c{padding-bottom:40px !important;}</style>` : ""}<link rel="manifest" href="${esc(o.base)}/manifest"><meta name="apple-mobile-web-app-capable" content="yes"><meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-title" content="Beosztás"><meta name="apple-mobile-web-app-status-bar-style" content="black-translucent"><meta name="theme-color" content="#111116">
<link rel="apple-touch-icon" href="/cal-icon.png"><link rel="icon" href="/cal-icon.png"><style>
:root{color-scheme:dark;--bg:#0f0f14;--card:#1a1a22;--card2:#22222c;--line:#2d2d38;--tx:#f3f3f6;--dim:#a3a3b2;--gold:#f5b300;--blue:#7fa9ff;}
*{box-sizing:border-box;-webkit-tap-highlight-color:transparent;}[hidden]{display:none !important;}
html{background:var(--bg);} body{margin:0;min-height:100vh;background:radial-gradient(600px 300px at 90% -10%,rgba(245,179,0,.14),transparent 70%),var(--bg);color:var(--tx);font:16px/1.45 system-ui,-apple-system,"SF Pro Text","Segoe UI",sans-serif;padding:0 0 calc(86px + env(safe-area-inset-bottom));}
.c{max-width:460px;margin:0 auto;padding:0 16px;}
.top{position:sticky;top:0;z-index:5;display:flex;align-items:center;gap:12px;margin:0 -16px 14px;padding:calc(10px + env(safe-area-inset-top)) 16px 10px;background:rgba(15,15,20,.78);-webkit-backdrop-filter:saturate(1.5) blur(18px);backdrop-filter:saturate(1.5) blur(18px);border-bottom:1px solid rgba(255,255,255,.06);}
.top img{width:40px;height:40px;border-radius:11px;flex:none;} .top h1{font-size:19px;margin:0;line-height:1.15;font-weight:800;letter-spacing:-.01em;} .top small{display:block;color:var(--dim);font-size:12.5px;}
.pg{display:none;animation:in .25s ease;} .pg.on{display:block;} @keyframes in{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:none}}
.hero{position:relative;overflow:hidden;margin:0 0 14px;padding:18px 18px 16px;border-radius:24px;background:linear-gradient(140deg,#f5b300,#e07a00);color:#1c1303;box-shadow:0 16px 40px rgba(224,122,0,.28);}
.hero.now{background:linear-gradient(140deg,#3fd08a,#16955c);color:#03190e;box-shadow:0 16px 40px rgba(22,149,92,.3);} .hero.away{background:linear-gradient(140deg,#7fa9ff,#4b6fe0);color:#06102a;} .hero.none{background:linear-gradient(140deg,#2a2a36,#1d1d26);color:var(--tx);box-shadow:none;border:1px solid var(--line);}
.hero small{display:block;font-size:12px;font-weight:800;letter-spacing:.06em;text-transform:uppercase;opacity:.78;} .hero b{display:block;font-size:36px;line-height:1.1;font-weight:850;margin:4px 0 2px;letter-spacing:-.02em;}
.hero span{display:block;font-size:14.5px;font-weight:650;} .hero em{display:inline-block;margin-top:8px;padding:4px 10px;border-radius:99px;background:rgba(0,0,0,.14);font-style:normal;font-size:13px;font-weight:700;}
.hero i{position:absolute;right:14px;top:10px;font-style:normal;font-size:46px;opacity:.35;transform:rotate(-8deg);}
.card{background:var(--card);border:1px solid var(--line);border-radius:22px;padding:14px;margin-bottom:14px;} h2{font-size:12px;letter-spacing:.07em;text-transform:uppercase;color:var(--dim);margin:2px 2px 10px;font-weight:800;}
/* havi naptár */
.mh{display:flex;align-items:center;gap:8px;margin:0 0 8px;} .mh b{flex:1;text-align:center;font-size:16.5px;font-weight:800;} .mh button{width:38px;height:38px;border-radius:12px;border:1px solid var(--line);background:var(--card2);color:var(--tx);font-size:18px;cursor:pointer;} .mh button:disabled{opacity:.3;}
.wk,.gr{display:grid;grid-template-columns:repeat(7,1fr);gap:4px;text-align:center;} .wk span{font-size:11px;font-weight:800;color:var(--dim);padding:2px 0;}
.gr button{position:relative;aspect-ratio:1/1.05;border:0;border-radius:12px;background:transparent;color:var(--tx);font:700 14px system-ui,-apple-system,sans-serif;cursor:pointer;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:2px;padding:0;}
.gr button.pa{color:#5f5f6c;} .gr button.x{visibility:hidden;}
.gr button.w{background:rgba(245,179,0,.16);color:#ffd36a;} .gr button.w.am{background:linear-gradient(180deg,rgba(245,179,0,.3) 50%,rgba(245,179,0,.06) 50%);} .gr button.w.pm{background:linear-gradient(180deg,rgba(245,179,0,.06) 50%,rgba(245,179,0,.3) 50%);}
.gr button.w.aw{background:rgba(127,169,255,.2);color:#b9cfff;} .gr button.w.pa{opacity:.45;}
.gr button.t{box-shadow:inset 0 0 0 2px var(--tx);} .gr button.sel{outline:2px solid var(--gold);outline-offset:1px;}
.gr button i{font-style:normal;font-size:8.5px;font-weight:800;opacity:.85;line-height:1;}
.dsel{margin-top:10px;padding:10px 12px;border-radius:14px;background:var(--card2);font-size:14px;} .dsel b{display:block;font-size:14.5px;} .dsel small{display:block;color:var(--dim);font-size:12.5px;}
.lg{display:flex;flex-wrap:wrap;gap:6px 14px;margin-top:10px;font-size:12px;color:var(--dim);} .lg i{display:inline-block;width:10px;height:10px;border-radius:3px;margin-right:5px;vertical-align:-1px;background:rgba(245,179,0,.5);} .lg i.b{background:rgba(127,169,255,.6);}
ul{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:8px;} li{display:flex;gap:12px;align-items:center;padding:10px 10px;border-radius:16px;background:var(--card2);}
li.td{background:linear-gradient(135deg,rgba(63,208,138,.2),rgba(63,208,138,.05));border:1px solid rgba(63,208,138,.45);} li.no{color:var(--dim);justify-content:center;}
.dd{width:46px;height:46px;border-radius:14px;flex:none;display:flex;flex-direction:column;align-items:center;justify-content:center;background:rgba(245,179,0,.14);} .dd b{display:block;font-size:19px;line-height:1;} .dd small{color:var(--gold);font-weight:800;font-size:11px;}
.dx{min-width:0;flex:1;} .dx b{display:flex;align-items:center;gap:8px;font-size:14.5px;} .dx b em{margin-left:auto;font-style:normal;font-size:11.5px;font-weight:700;color:var(--dim);} .dx small.aw{color:var(--blue);font-weight:700;} .dx span{display:block;font-size:13.5px;color:#e8e8ee;} .dx small{display:block;font-size:12px;color:var(--dim);}
a.b,button.b{display:flex;width:100%;align-items:center;gap:12px;padding:14px 15px;border-radius:16px;margin-top:9px;text-decoration:none;color:#fff;font:inherit;font-weight:700;background:var(--card2);border:1px solid #34343f;text-align:left;cursor:pointer;}
a.b small,button.b small{display:block;font-weight:500;color:var(--dim);font-size:12.5px;} a.b i,button.b i{font-style:normal;font-size:23px;} .b.p{background:linear-gradient(135deg,#f5b300,#e08a00);color:#1b1404;border:0;} .b.p small{color:#3a2a05;}
.b:disabled{opacity:.55;} .st{margin-top:10px;font-size:13.5px;color:var(--dim);} .st.ok{color:#30b37a;font-weight:700;} .st.err{color:#ef5a5a;}
.how{margin:10px 0 0;padding:0 0 0 20px;color:#d6d6de;font-size:14px;} .how li{display:list-item;background:none;padding:2px 0;}
.f{margin:6px 0 10px;font-size:12px;color:#6f6f7c;text-align:center;}
li.hl{outline:2px solid var(--gold);animation:hl 1.2s ease 2;} @keyframes hl{50%{transform:scale(1.03);}}
.oc{border-color:rgba(245,179,0,.6);background:linear-gradient(135deg,rgba(245,179,0,.16),var(--card) 70%);} .oc p{margin:0;color:#d6d6de;font-size:14px;}
.nt{font-size:14.5px;color:#dcdce4;}
.du{position:relative;margin:0 0 14px;padding:15px 15px 14px;border-radius:22px;background:linear-gradient(135deg,rgba(239,90,90,.22),var(--card) 75%);border:1px solid rgba(239,90,90,.55);animation:duIn .45s cubic-bezier(.2,.9,.3,1.2);}
.du.ok{background:linear-gradient(135deg,rgba(63,208,138,.18),var(--card) 75%);border-color:rgba(63,208,138,.5);animation:none;}
.du-h{display:flex;align-items:center;gap:12px;} .du-h i{font-style:normal;font-size:30px;width:50px;height:50px;border-radius:15px;display:grid;place-items:center;background:rgba(0,0,0,.25);flex:none;}
.du:not(.ok) .du-h i{animation:duP 1.6s ease-in-out infinite;} .du-h small{display:block;font-size:11.5px;font-weight:800;letter-spacing:.06em;text-transform:uppercase;color:#ff9b9b;} .du.ok .du-h small{color:#5fe0a2;}
.du-h b{display:block;font-size:18px;line-height:1.2;} .du p{margin:10px 0 0;font-size:14px;color:#dcdce4;} .du p.du-ok{color:#7fe8b4;font-weight:700;}
@keyframes duIn{from{opacity:0;transform:translateY(-8px) scale(.97)}to{opacity:1;transform:none}} @keyframes duP{0%,100%{transform:scale(1)}50%{transform:scale(1.1) rotate(-6deg)}}
@media (prefers-reduced-motion:reduce){.du,.du-h i{animation:none !important;}}
/* alsó tab-sáv */
.rq-t{display:grid;grid-template-columns:1fr 1fr;gap:8px;margin:10px 0;} .rq-t button{padding:11px 8px;border-radius:14px;border:1px solid rgba(255,255,255,.12);background:rgba(255,255,255,.04);color:var(--tx);font:700 13.5px system-ui,-apple-system,sans-serif;text-align:left;cursor:pointer;} .rq-t button.on{border-color:var(--gold);background:rgba(245,179,0,.16);}
.rq-in{width:100%;box-sizing:border-box;padding:13px 14px;border-radius:14px;border:1px solid rgba(255,255,255,.14);background:rgba(0,0,0,.25);color:var(--tx);font:600 16px system-ui,-apple-system,sans-serif;margin:6px 0;} .rq-l{display:block;font-size:12px;font-weight:800;letter-spacing:.06em;text-transform:uppercase;color:var(--dim);margin-top:10px;}
.rq-li{display:flex;align-items:center;gap:10px;padding:10px 12px;margin-top:8px;border-radius:14px;background:rgba(255,255,255,.05);} .rq-li span{flex:1;min-width:0;font-size:14px;} .rq-li small{display:block;color:var(--dim);font-size:12.5px;} .rq-li button{border:0;background:rgba(239,90,90,.18);color:#ff9b9b;border-radius:10px;padding:7px 10px;font-weight:800;cursor:pointer;}
.tb{position:fixed;left:0;right:0;bottom:0;z-index:6;display:grid;grid-template-columns:repeat(4,1fr);padding:6px 10px calc(8px + env(safe-area-inset-bottom));background:rgba(20,20,27,.86);-webkit-backdrop-filter:saturate(1.5) blur(18px);backdrop-filter:saturate(1.5) blur(18px);border-top:1px solid rgba(255,255,255,.07);}
.tb button{position:relative;display:flex;flex-direction:column;align-items:center;gap:3px;padding:6px 2px 4px;border:0;background:none;color:var(--dim);font:700 11px system-ui,-apple-system,sans-serif;cursor:pointer;}
.tb button i{font-style:normal;width:46px;height:30px;border-radius:99px;display:grid;place-items:center;font-size:19px;transition:background .2s;} .tb button.on{color:var(--tx);} .tb button.on i{background:rgba(245,179,0,.22);box-shadow:inset 0 0 0 1px rgba(245,179,0,.4);}
.tb button .dot{position:absolute;top:4px;left:calc(50% + 10px);width:9px;height:9px;border-radius:50%;background:#ef5a5a;box-shadow:0 0 0 2px #14141b;}
</style>
<script>try{var q=new URLSearchParams(location.search).get("ui");if(q==="regi")localStorage.setItem("fp_cal_ui","regi");if(q==="uj")localStorage.removeItem("fp_cal_ui");if(localStorage.getItem("fp_cal_ui")!=="regi")document.documentElement.classList.add("ui-uj");}catch(e){}</script>
<style>
/* PRÓBA: új kinézet — csak ?ui=uj után (a többieknek változatlan) */
html.ui-uj{--bg:#000000;--card:#181818;--card2:#1F1F1F;--line:#313131;--tx:#FFFFFF;--dim:#9B9B9B;--gold:#FBAC01;}
html.ui-uj body{background:#000000 !important;font-family:'Manrope',system-ui,sans-serif !important;}
html.ui-uj body *{font-family:'Manrope',system-ui,sans-serif !important;}
html.ui-uj .top{background:rgba(0,0,0,.82) !important;border-bottom:1px solid #1F1F1F;}
html.ui-uj .top h1{font-weight:700 !important;font-size:20px !important;line-height:28px !important;}
html.ui-uj .hero{background:#FBAC01 !important;color:#000 !important;box-shadow:none !important;border-radius:20px !important;}
html.ui-uj .hero.now{background:#34C38F !important;color:#000 !important;} html.ui-uj .hero.away{background:#5B9CF5 !important;color:#000 !important;}
html.ui-uj .hero.none{background:#1F1F1F !important;color:#FFFFFF !important;border:1px solid #313131;}
html.ui-uj .hero b{font-weight:700 !important;} html.ui-uj .hero i{opacity:.18 !important;}
html.ui-uj .card{background:#181818 !important;border:1px solid #313131 !important;border-radius:20px !important;padding:16px !important;}
html.ui-uj h2{font-weight:600 !important;letter-spacing:.06em !important;}
html.ui-uj .mh button{background:#1F1F1F !important;border-color:#313131 !important;border-radius:12px !important;}
html.ui-uj .gr button{border-radius:10px !important;font-weight:600 !important;}
html.ui-uj .gr button.w{background:rgba(251,172,1,.18) !important;color:#FFC94A !important;}
html.ui-uj .gr button.w.am{background:linear-gradient(180deg,rgba(251,172,1,.32) 50%,rgba(251,172,1,.06) 50%) !important;} html.ui-uj .gr button.w.pm{background:linear-gradient(180deg,rgba(251,172,1,.06) 50%,rgba(251,172,1,.32) 50%) !important;}
html.ui-uj .gr button.t{box-shadow:inset 0 0 0 2px #FBAC01 !important;}
html.ui-uj li{background:#1F1F1F !important;border-radius:14px !important;} html.ui-uj li.td{background:#1F1F1F !important;border:1px solid #34C38F !important;}
html.ui-uj .dd{background:#272727 !important;border-radius:12px !important;} html.ui-uj .dd small{color:#FBAC01 !important;}
html.ui-uj a.b,html.ui-uj button.b{background:#1F1F1F !important;border:1px solid #313131 !important;border-radius:14px !important;font-weight:600 !important;}
html.ui-uj .b.p{background:#FBAC01 !important;color:#000 !important;border:0 !important;} html.ui-uj .b.p small{color:#3A2A00 !important;}
html.ui-uj .du{background:#1F1F1F !important;border:1px solid #E5484D !important;border-radius:20px !important;} html.ui-uj .du.ok{border-color:#34C38F !important;}
html.ui-uj .oc{background:#1F1F1F !important;border-color:#FBAC01 !important;}
html.ui-uj .rq-t button{background:#1F1F1F !important;border:1px solid #313131 !important;border-radius:12px !important;font-weight:600 !important;}
html.ui-uj .rq-t button.on{background:#FBAC01 !important;color:#000 !important;border-color:#FBAC01 !important;}
html.ui-uj .rq-in{background:#1F1F1F !important;border:1px solid #313131 !important;border-radius:12px !important;} html.ui-uj .rq-in:focus{border-color:#FBAC01 !important;outline:none;}
html.ui-uj .rq-li{background:#1F1F1F !important;border-radius:12px !important;}
html.ui-uj .tb{background:rgba(24,24,24,.92) !important;border-top:1px solid #313131 !important;}
html.ui-uj .tb button.on i{background:#FBAC01 !important;box-shadow:none !important;color:#000;}
html.ui-uj .tb button.on{color:#FFFFFF !important;}
.uj-chip{display:none;} html.ui-uj .uj-chip{display:flex;justify-content:center;gap:8px;align-items:center;margin:4px 0 12px;font:600 12px/16px 'Manrope',system-ui,sans-serif;color:#9B9B9B;} html.ui-uj .uj-chip i{font-style:normal;color:#000;background:#FBAC01;padding:2px 8px;border-radius:6px;} html.ui-uj .uj-chip a{color:#FBAC01;}
html.ui-uj body{background:#000000 !important;padding-bottom:calc(100px + env(safe-area-inset-bottom)) !important;}
html.ui-uj .c{padding:0 16px !important;}
html.ui-uj .uj-chip{display:none !important;}
html.ui-uj .top{position:static !important;background:transparent !important;-webkit-backdrop-filter:none !important;backdrop-filter:none !important;border:0 !important;margin:0 -16px 4px !important;padding:calc(20px + env(safe-area-inset-top)) 16px 12px !important;gap:12px !important;}
html.ui-uj .top img{width:40px !important;height:40px !important;border-radius:12px !important;}
html.ui-uj .top h1{font-size:24px !important;line-height:32px !important;font-weight:600 !important;letter-spacing:-0.01em !important;}
html.ui-uj .top small{font-size:12px !important;line-height:16px !important;color:#9B9B9B !important;}
html.ui-uj .pg{animation:none !important;}
html.ui-uj .pg.on{display:flex !important;flex-direction:column;gap:12px;}
html.ui-uj .pg > *{margin:0 !important;}
html.ui-uj .hero{background:#FBAC01 !important;color:#000000 !important;border-radius:20px !important;padding:20px !important;box-shadow:none !important;display:flex;flex-direction:column;gap:4px;}
html.ui-uj .hero.now{background:#34C38F !important;} html.ui-uj .hero.away{background:#5B9CF5 !important;}
html.ui-uj .hero.none{background:#181818 !important;color:#FFFFFF !important;border:1px solid #272727 !important;}
html.ui-uj .hero small{font-size:12px !important;line-height:16px !important;font-weight:600 !important;letter-spacing:.06em !important;opacity:1 !important;}
html.ui-uj .hero b{font-size:30px !important;line-height:36px !important;font-weight:700 !important;margin:0 !important;}
html.ui-uj .hero span{font-size:14px !important;line-height:20px !important;font-weight:500 !important;}
html.ui-uj .hero em{align-self:flex-start;margin-top:8px !important;font-size:12px !important;line-height:16px !important;font-weight:600 !important;background:rgba(0,0,0,.12) !important;border-radius:9999px !important;padding:4px 10px !important;}
html.ui-uj .hero.none em{background:#272727 !important;}
html.ui-uj .hero i{display:none !important;}
html.ui-uj .card{background:#181818 !important;border:1px solid #272727 !important;border-radius:16px !important;padding:16px !important;}
html.ui-uj h2{font-size:16px !important;line-height:24px !important;font-weight:600 !important;letter-spacing:0 !important;text-transform:none !important;color:#FFFFFF !important;margin:0 0 12px !important;}
html.ui-uj .mh{margin:0 0 12px !important;}
html.ui-uj .mh b{text-align:left !important;font-size:16px !important;line-height:24px !important;font-weight:600 !important;}
html.ui-uj .mh button{width:36px !important;height:36px !important;border-radius:10px !important;background:#1F1F1F !important;border:1px solid #313131 !important;font-size:16px !important;}
html.ui-uj .wk span{font-size:11px !important;font-weight:600 !important;color:#7A7A7A !important;}
html.ui-uj .gr{gap:4px !important;}
html.ui-uj .gr button{aspect-ratio:auto !important;height:40px !important;border-radius:10px !important;font:600 13px/1 'Manrope',system-ui,sans-serif !important;color:#9B9B9B !important;background:transparent !important;box-shadow:none !important;font-variant-numeric:tabular-nums;}
html.ui-uj .gr button i{display:none !important;}
html.ui-uj .gr button.pa{color:#3A3A3A !important;}
html.ui-uj .gr button.w{background:#5C4410 !important;color:#FFC94A !important;}
html.ui-uj .gr button.w.am{background:linear-gradient(180deg,#5C4410 50%,#2A2108 50%) !important;}
html.ui-uj .gr button.w.pm{background:linear-gradient(180deg,#2A2108 50%,#5C4410 50%) !important;}
html.ui-uj .gr button.w.aw{background:#1A2740 !important;color:#8DB8FF !important;}
html.ui-uj .gr button.w.pa{opacity:.45 !important;}
html.ui-uj .gr button.t{box-shadow:inset 0 0 0 2px #FBAC01 !important;color:#FFFFFF !important;}
html.ui-uj .gr button.sel{outline:2px solid #FFFFFF !important;outline-offset:1px !important;}
html.ui-uj .dsel{background:#1F1F1F !important;border-radius:12px !important;margin-top:12px !important;}
html.ui-uj .lg{gap:8px 16px !important;margin-top:12px !important;font-size:12px !important;color:#9B9B9B !important;}
html.ui-uj .lg i{background:#5C4410 !important;border-radius:3px !important;} html.ui-uj .lg i.b{background:#1A2740 !important;}
html.ui-uj ul{gap:0 !important;}
html.ui-uj li{background:transparent !important;border:0 !important;border-radius:0 !important;padding:10px 0 !important;gap:12px !important;box-shadow:inset 0 -1px 0 #272727;}
html.ui-uj li:last-child{box-shadow:none;}
html.ui-uj li.td{background:transparent !important;border:0 !important;}
html.ui-uj li.td .dd{background:#34C38F !important;} html.ui-uj li.td .dd b, html.ui-uj li.td .dd small{color:#000 !important;}
html.ui-uj .dd{width:44px !important;height:44px !important;border-radius:12px !important;background:#272727 !important;}
html.ui-uj .dd b{font-size:16px !important;font-weight:600 !important;}
html.ui-uj .dd small{font-size:11px !important;font-weight:600 !important;color:#FBAC01 !important;}
html.ui-uj .dx b{font-size:14px !important;line-height:20px !important;font-weight:600 !important;}
html.ui-uj .dx b em{font-size:12px !important;font-weight:500 !important;color:#9B9B9B !important;}
html.ui-uj .dx span{font-size:14px !important;color:#9B9B9B !important;font-variant-numeric:tabular-nums;}
html.ui-uj a.b,html.ui-uj button.b{min-height:52px !important;padding:12px 14px !important;border-radius:12px !important;background:#1F1F1F !important;border:1px solid #313131 !important;font-weight:600 !important;margin-top:8px !important;}
html.ui-uj .b > i{font-size:0 !important;width:8px;height:8px;border-radius:9999px;background:#9B9B9B;flex:none;}
html.ui-uj .b.p{background:#FBAC01 !important;color:#000 !important;border:0 !important;} html.ui-uj .b.p > i{background:#000;}
html.ui-uj .nt{font-size:14px !important;line-height:20px !important;color:#C8C8C8 !important;}
html.ui-uj .rq-l{font-size:12px !important;font-weight:600 !important;color:#9B9B9B !important;}
html.ui-uj .rq-t button{min-height:48px;}
html.ui-uj .f{color:#555 !important;margin:16px 0 !important;}
html.ui-uj .tb{left:12px !important;right:12px !important;bottom:calc(12px + env(safe-area-inset-bottom)) !important;gap:4px !important;padding:6px !important;border-radius:20px !important;background:#181818 !important;border:1px solid #272727 !important;-webkit-backdrop-filter:none !important;backdrop-filter:none !important;max-width:460px;margin:0 auto;}
html.ui-uj .tb button{min-height:52px !important;border-radius:12px !important;gap:2px !important;justify-content:center !important;padding:4px 2px !important;font:600 11px/16px 'Manrope',system-ui,sans-serif !important;color:#9B9B9B !important;}
html.ui-uj .tb button i{width:auto !important;height:auto !important;background:none !important;box-shadow:none !important;font-size:0 !important;}
html.ui-uj .tb button i svg{width:22px;height:22px;display:block;}
html.ui-uj .tb button.on{background:#272727 !important;color:#FFFFFF !important;}
html.ui-uj .tb button.on i{background:none !important;color:#FBAC01 !important;}
html.ui-uj .tb button .dot{top:6px !important;box-shadow:0 0 0 2px #181818 !important;}




/* ===== v4b: a próbához igazítva ===== */
.dt4,.sw4,.dl4,.av4,.wv4,.mind4,.c4s{display:none;}
html.ui-uj .dl4{display:block;font-size:11px;font-weight:800;letter-spacing:.08em;color:#9a8f7c;margin-bottom:1px;}
html.ui-uj body .top small{display:none !important;}
html.ui-uj .wv4{display:inline-block;margin-left:6px;transform-origin:70% 80%;animation:wv4 2.4s ease-in-out 1.2s 2;}
@keyframes wv4{0%,60%,100%{transform:none;}10%,30%{transform:rotate(16deg);}20%,40%{transform:rotate(-8deg);}}
html.ui-uj body .top img{display:none !important;}
html.ui-uj body .top > .av4{display:grid;place-items:center;flex:0 0 44px !important;width:44px;min-width:0;height:44px;border-radius:50%;background:rgba(251,172,1,.14);color:#f0c766;font-weight:900;font-size:15px;box-shadow:0 0 0 2px #0b0906,0 0 0 3.5px rgba(240,199,102,.55);animation:h4av 3s ease-in-out infinite;}
html.ui-uj .dt4{display:flex;gap:5px;margin:8px 0 2px;} html.ui-uj .dt4 i{width:6px;height:6px;border-radius:6px;background:rgba(255,255,255,.14);}
html.ui-uj .dt4 i:first-child{width:18px;background:#FBAC01;animation:dt4 2.4s ease-in-out infinite;}
@keyframes dt4{50%{width:26px;}}
html.ui-uj .h4 .pbar{margin-top:10px !important;}
/* naptár fejléc: cím balra, nyilak jobbra */
html.ui-uj body #cal .mh{display:flex !important;align-items:center;gap:8px;}
html.ui-uj body #cal .mh #ml{order:-1;flex:1;text-align:left !important;}
html.ui-uj body #cal .mh button{width:34px !important;height:34px !important;}
/* lista */
html.ui-uj .lst4 h2{display:flex !important;align-items:center;justify-content:space-between;}
html.ui-uj .mind4{display:inline-block;border:0;background:none;color:#FBAC01;font:800 13px 'Manrope',system-ui,sans-serif;cursor:pointer;padding:4px 2px;}
html.ui-uj .lst4 li.mr4{display:none !important;} html.ui-uj .lst4.all4 li.mr4{display:flex !important;}
html.ui-uj body .lst4 .dd{display:flex !important;flex-direction:column;align-items:center;justify-content:center;}
html.ui-uj body .lst4 .dd small{order:-1;font-size:10px !important;line-height:1.1;}
/* értesítés lap */
html.ui-uj .sw4:not([hidden]){display:grid;gap:8px;margin:12px 0;}
html.ui-uj .sr4{display:flex;align-items:center;gap:12px;padding:12px 14px;border-radius:16px;background:rgba(255,255,255,.04);border:1px solid rgba(240,199,102,.14);}
html.ui-uj .sr4 > i{width:36px;height:36px;flex:none;border-radius:11px;display:grid;place-items:center;font-style:normal;font-size:18px;background:rgba(255,255,255,.06);}
html.ui-uj .sr4 span{flex:1;min-width:0;display:flex;flex-direction:column;} html.ui-uj .sr4 b{font-size:14.5px;color:#fff;} html.ui-uj .sr4 small{font-size:12px;color:#9a8f7c;}
html.ui-uj .sr4.main{border-color:rgba(251,172,1,.4);background:rgba(251,172,1,.08);}
html.ui-uj .tg4{position:relative;flex:none;width:52px;height:30px;border-radius:30px;border:0;padding:0;background:rgba(255,255,255,.14);cursor:pointer;transition:background .3s;}
html.ui-uj .tg4::after{content:"";position:absolute;top:3px;left:3px;width:24px;height:24px;border-radius:50%;background:#fff;box-shadow:0 2px 6px rgba(0,0,0,.4);transition:transform .35s cubic-bezier(.3,1.5,.5,1);}
html.ui-uj .tg4.on{background:#34C38F;} html.ui-uj .tg4.on::after{transform:translateX(22px);}
html.ui-uj em.tg4{cursor:default;} html.ui-uj em.tg4.dis:not(.on){opacity:.5;}
html.ui-uj body .pg[data-pg="n"] #nb{display:none !important;}
html.ui-uj body .pg[data-pg="n"] #nx:not([hidden]){display:flex !important;justify-content:center;text-align:center;}
html.ui-uj body .pg[data-pg="n"] #nt{margin:2px 0 4px;}
html.ui-uj body .pg.sh4 h2{display:flex !important;align-items:center;gap:8px;font-size:21px !important;}
html.ui-uj body .pg[data-pg="n"] h2::before{content:"🔔";} html.ui-uj body .pg[data-pg="f"] h2::before{content:"📷";} html.ui-uj body .pg[data-pg="c"] h2::before{content:"📅";}
/* naptár lap */
html.ui-uj .c4s{display:block;margin:2px 0 12px;}
html.ui-uj body .pg[data-pg="c"] a.b{display:flex !important;align-items:center;justify-content:center;gap:8px;text-align:center;min-height:54px;margin-top:8px;}
html.ui-uj body .pg[data-pg="c"] a.b > i,html.ui-uj body .pg[data-pg="n"] .b > i{display:none !important;}
html.ui-uj body .pg[data-pg="c"] a.b span{display:flex;flex-direction:column;align-items:center;font-weight:800;font-size:15.5px;}
html.ui-uj body .pg[data-pg="c"] a.b span small{font-weight:600;font-size:11.5px;opacity:.7;}
html.ui-uj body .pg[data-pg="c"] a.b::before{font-size:18px;}
html.ui-uj body a.c4i::before{content:"🍎";} html.ui-uj body a.c4g::before{content:"🗓️";} html.ui-uj body a.c4o::before{content:"📆";} html.ui-uj body a.c4d::before{content:"⬇️";}
html.ui-uj body .pg[data-pg="n"] #nx span{display:flex;flex-direction:column;align-items:center;font-weight:800;}
/* ===== v4 Kérés (Martin, 2026-12-14) ===== */
.rq4s,.rq4c,.rq4sum{display:none;}
.rqtm{display:flex;align-items:flex-end;gap:10px;margin:10px 0 4px;padding:12px;border-radius:16px;border:1px solid rgba(240,199,102,.35);background:rgba(251,172,1,.08)}.rqtm[hidden]{display:none}
.rqtm label{flex:1;display:flex;flex-direction:column;gap:4px;font-size:12px;font-weight:700;color:#cfc6b4}.rqtm span{padding-bottom:12px;color:#cfc6b4}
.rqtm input{height:44px;border-radius:12px;border:1px solid rgba(255,255,255,.18);background:#0d0c0a;color:#fff;font:700 17px inherit;padding:0 10px;color-scheme:dark;width:100%}
.rq-in{box-sizing:border-box;max-width:100%;width:100%;min-width:0;}
html.ui-uj body .c{padding-bottom:calc(120px + env(safe-area-inset-bottom)) !important;}
html.ui-uj body #rqd,html.ui-uj body label[for="rqd"]{display:none !important;}
html.ui-uj .rq4s{display:flex;align-items:center;gap:6px;margin:4px 0 16px;}
html.ui-uj .rq4s > div{display:flex;align-items:center;gap:6px;font-size:12.5px;font-weight:800;color:#6b6252;transition:color .3s;}
html.ui-uj .rq4s > div i{width:26px;height:26px;border-radius:50%;display:grid;place-items:center;font-style:normal;font-size:12.5px;background:rgba(255,255,255,.06);color:#9a8f7c;box-shadow:inset 0 0 0 1px rgba(255,255,255,.1);transition:all .35s cubic-bezier(.3,1.5,.5,1);}
html.ui-uj .rq4s > div.on{color:#fff;} html.ui-uj .rq4s > div.on i{background:rgba(251,172,1,.18);color:#FBAC01;box-shadow:inset 0 0 0 2px #FBAC01;animation:rq4p 1.6s ease-in-out infinite;}
html.ui-uj .rq4s > div.ok{color:#f0c766;} html.ui-uj .rq4s > div.ok i{background:#FBAC01;color:#1a1000;box-shadow:none;transform:scale(1.08);}
html.ui-uj .rq4s > div.ok i{font-size:0;} html.ui-uj .rq4s > div.ok i::after{content:"✓";font-size:14px;}
@keyframes rq4p{50%{box-shadow:inset 0 0 0 2px #FBAC01,0 0 0 6px rgba(251,172,1,.12);}}
html.ui-uj .rq4s > b{flex:1;height:3px;border-radius:3px;background:rgba(255,255,255,.08);position:relative;overflow:hidden;}
html.ui-uj .rq4s > b::after{content:"";position:absolute;inset:0;background:linear-gradient(90deg,#f0c766,#FBAC01);transform:scaleX(0);transform-origin:left;transition:transform .5s cubic-bezier(.3,.8,.3,1);}
html.ui-uj .rq4s[style*="--p:1"] > b:nth-of-type(1)::after,html.ui-uj .rq4s[style*="--p:2"] > b::after{transform:none;}
@media (max-width:360px){html.ui-uj .rq4s > div span{display:none;}}
html.ui-uj .rq4c{display:block;margin:6px 0 4px;padding:12px;border-radius:20px;background:rgba(255,255,255,.035);border:1px solid rgba(240,199,102,.14);}
html.ui-uj .rq4h{display:flex;align-items:center;justify-content:space-between;margin-bottom:8px;}
html.ui-uj .rq4h b{font-size:16px;font-weight:800;color:#fff;}
html.ui-uj .rq4h button{width:36px;height:36px;border-radius:50%;border:0;background:rgba(255,255,255,.06);color:#fff;font-size:20px;line-height:1;cursor:pointer;}
html.ui-uj .rq4h button:disabled{opacity:.25;}
html.ui-uj .rq4w,html.ui-uj .rq4g{display:grid;grid-template-columns:repeat(7,1fr);gap:4px 0;justify-items:center;}
html.ui-uj .rq4w span{font-size:11px;font-weight:800;color:#6b6252;padding:2px 0 4px;}
html.ui-uj .rq4g button{width:38px;height:38px;border-radius:50%;border:0;background:transparent;color:#e2dbcd;font:700 14.5px 'Manrope',system-ui,sans-serif;cursor:pointer;position:relative;transition:transform .2s;}
html.ui-uj .rq4g button:active{transform:scale(.85);}
html.ui-uj .rq4g button.pa{color:#3d372d;}
html.ui-uj .rq4g button.w{box-shadow:inset 0 0 0 1.5px rgba(251,172,1,.55);color:#f0c766;}
html.ui-uj .rq4g button.hf{box-shadow:inset 0 0 0 1.5px rgba(251,172,1,.4);background:linear-gradient(90deg,rgba(251,172,1,.22) 50%,transparent 50%);color:#f0c766;}
html.ui-uj .rq4g button.aw{box-shadow:inset 0 0 0 1.5px rgba(91,156,245,.6);color:#b9d3ff;}
html.ui-uj .rq4g button.t::after{content:"";position:absolute;left:50%;bottom:3px;width:4px;height:4px;margin-left:-2px;border-radius:50%;background:#34C38F;}
html.ui-uj .rq4g button.sel{background:linear-gradient(180deg,#f7c95a,#FBAC01);color:#1a1000;box-shadow:0 6px 16px -6px rgba(251,172,1,.8);animation:rq4sel .45s cubic-bezier(.3,1.7,.5,1);}
@keyframes rq4sel{0%{transform:scale(.6);}100%{transform:none;}}
html.ui-uj .rq4g.an button{animation:h4pop .4s cubic-bezier(.3,1.6,.5,1) both;animation-delay:calc(var(--j) * 18ms);}
html.ui-uj .rq4lg{display:flex;flex-wrap:wrap;gap:12px;justify-content:center;margin-top:10px;font-size:11px;font-weight:700;color:#9a8f7c;}
html.ui-uj .rq4lg i{display:inline-block;width:10px;height:10px;border-radius:50%;margin-right:5px;vertical-align:-1px;}
html.ui-uj .rq4lg i.w{box-shadow:inset 0 0 0 1.5px #FBAC01;} html.ui-uj .rq4lg i.hf{background:linear-gradient(90deg,rgba(251,172,1,.5) 50%,transparent 50%);box-shadow:inset 0 0 0 1.5px rgba(251,172,1,.6);} html.ui-uj .rq4lg i.aw{box-shadow:inset 0 0 0 1.5px #5B9CF5;}
/* választó csempék */
html.ui-uj body .rq-t{gap:10px !important;}
html.ui-uj body .rq-t button{position:relative;display:flex !important;flex-direction:column;align-items:flex-start;justify-content:flex-end;text-align:left;min-height:96px !important;overflow:hidden;font-size:14.5px !important;line-height:1.25 !important;animation:h4in .5s cubic-bezier(.2,.9,.25,1.05) both;}
html.ui-uj body .rq-t button:nth-child(2){animation-delay:.05s;} html.ui-uj body .rq-t button:nth-child(3){animation-delay:.1s;} html.ui-uj body .rq-t button:nth-child(4){animation-delay:.15s;} html.ui-uj body .rq-t button:nth-child(5){animation-delay:.2s;}
html.ui-uj body .rq-t button::before{font-size:28px !important;margin-bottom:8px !important;transition:transform .4s cubic-bezier(.3,1.6,.5,1);}
html.ui-uj body .rq-t button::after{content:"";position:absolute;top:10px;right:10px;width:22px;height:22px;border-radius:50%;box-shadow:inset 0 0 0 1.5px rgba(255,255,255,.18);transition:all .3s;}
html.ui-uj body .rq-t button.on{background:linear-gradient(160deg,rgba(251,172,1,.26),rgba(251,172,1,.06)) !important;border-color:#FBAC01 !important;box-shadow:0 10px 26px -12px rgba(251,172,1,.7);}
html.ui-uj body .rq-t button.on::before{transform:scale(1.18) rotate(-6deg);}
html.ui-uj body .rq-t button.on::after{content:"✓";display:grid;place-items:center;background:#FBAC01;color:#1a1000;font-size:13px;font-weight:900;box-shadow:none;animation:rq4sel .4s cubic-bezier(.3,1.7,.5,1);}
html.ui-uj body .rq-t [data-t="want"]{grid-column:1 / -1;min-height:70px !important;flex-direction:row !important;align-items:center !important;justify-content:flex-start !important;gap:10px;}
html.ui-uj body .rq-t [data-t="want"]::before{margin:0 !important;}
/* összegzés + küldés */
html.ui-uj .rq4sum:not([hidden]){display:flex;align-items:center;gap:12px;margin:14px 0 4px;padding:12px;border-radius:18px;background:linear-gradient(120deg,rgba(251,172,1,.16),rgba(255,255,255,.03));border:1px solid rgba(240,199,102,.4);}
html.ui-uj .rq4sum.pop{animation:rq4sm .5s cubic-bezier(.3,1.5,.5,1);}
@keyframes rq4sm{from{opacity:0;transform:translateY(10px) scale(.96);}}
html.ui-uj .rq4dt{width:50px;height:54px;flex:none;border-radius:14px;background:#FBAC01;color:#1a1000;display:flex;flex-direction:column;align-items:center;justify-content:center;}
html.ui-uj .rq4dt small{font-size:10.5px;font-weight:900;letter-spacing:.05em;} html.ui-uj .rq4dt b{font-size:22px;font-weight:900;line-height:1;}
html.ui-uj .rq4sum > div:nth-child(2){flex:1;min-width:0;display:flex;flex-direction:column;gap:2px;}
html.ui-uj .rq4sum > div:nth-child(2) b{font-size:15px;font-weight:800;color:#fff;} html.ui-uj .rq4sum small{font-size:12.5px;color:#cfc6b4;}
html.ui-uj .rq4sum em{font-style:normal;color:#f0c766;font-weight:700;}
html.ui-uj .rq4sum > i{font-style:normal;font-size:26px;}
html.ui-uj body #rqs{display:flex !important;align-items:center;justify-content:center;gap:10px;width:100%;min-height:58px;margin-top:12px;border-radius:18px !important;opacity:.45;transition:opacity .3s,transform .2s;}
html.ui-uj body #rqs > i{display:none !important;}
html.ui-uj body #rqs::before{content:"";width:22px;height:22px;flex:none;background:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='%231a1000' stroke-width='2.4' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M22 2 11 13'/%3E%3Cpath d='M22 2 15 22l-4-9-9-4z'/%3E%3C/svg%3E") center/contain no-repeat;}
html.ui-uj body #rqs span{display:flex;flex-direction:column;align-items:flex-start;font-weight:800;font-size:16px;line-height:1.2;}
html.ui-uj body #rqs span small{font-size:11.5px;font-weight:600;opacity:.75;}
html.ui-uj body #rqs.rdy{opacity:1;animation:rq4go 2.2s ease-in-out infinite;}
html.ui-uj body #rqs:active{transform:scale(.97);}
@keyframes rq4go{50%{box-shadow:0 0 0 7px rgba(251,172,1,.14),0 12px 30px -10px rgba(251,172,1,.7);}}
/* elküldött kérések */
html.ui-uj body .rq-li{display:flex !important;align-items:center;gap:10px;padding:12px !important;border:1px solid rgba(240,199,102,.14);animation:h4li .5s cubic-bezier(.2,.9,.25,1) both;}
html.ui-uj body .rq-li span{flex:1;min-width:0;display:flex;flex-direction:column;gap:2px;}
html.ui-uj body .rq-li span b{color:#fff;font-weight:800;}
html.ui-uj body .rq-li button{flex:none;padding:8px 12px;border-radius:99px;border:1px solid rgba(255,90,95,.45);background:rgba(255,90,95,.1);color:#ffb3b5;font-weight:700;font-size:12.5px;}
/* siker */
.rq4ok{position:fixed;inset:0;z-index:200;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:6px;background:rgba(11,9,6,.86);color:#fff;font-family:'Manrope',system-ui,sans-serif;animation:rq4f .3s ease both;}
.rq4ok.out{animation:rq4fo .45s ease forwards;}
@keyframes rq4f{from{opacity:0;}} @keyframes rq4fo{to{opacity:0;}}
.rq4ok .ck{width:96px;height:96px;margin-bottom:10px;animation:rq4sel .6s cubic-bezier(.3,1.7,.5,1);}
.rq4ok svg{width:100%;height:100%;fill:none;stroke-linecap:round;stroke-linejoin:round;}
.rq4ok circle{stroke:#34C38F;stroke-width:3;fill:rgba(52,195,143,.15);stroke-dasharray:151;stroke-dashoffset:151;animation:rq4d .6s ease .1s forwards;}
.rq4ok path{stroke:#34C38F;stroke-width:4;stroke-dasharray:40;stroke-dashoffset:40;animation:rq4d .4s ease .55s forwards;}
@keyframes rq4d{to{stroke-dashoffset:0;}}
.rq4ok b{font-size:26px;font-weight:800;} .rq4ok small{color:#cfc6b4;font-size:14px;}
.rq4ok > i{position:absolute;left:50%;top:44%;width:8px;height:12px;border-radius:2px;background:var(--c);opacity:0;animation:rq4cf 1.1s cubic-bezier(.2,.8,.3,1) .35s forwards;}
@keyframes rq4cf{0%{opacity:1;transform:rotate(var(--a)) translateY(0);}100%{opacity:0;transform:rotate(var(--a)) translateY(calc(var(--r) * -1)) rotate(200deg);}}
@media (prefers-reduced-motion:reduce){.rq4ok > i{display:none;}}
/* ===== v4 app (Martin, 2026-12-14, proba/dolgozoi-app3.html): Munkaasztal-stílus ===== */
.h4,.w4c,.h4i,.spl4,.sh4bg,.aur4,.hd4{display:none;}
html.ui-uj{--d0:.05s;}
html.ui-uj body{background:radial-gradient(420px 320px at -10% -5%,rgba(251,172,1,.2),transparent 70%),radial-gradient(380px 320px at 110% 60%,rgba(224,122,0,.12),transparent 70%),#0b0906 !important;background-attachment:fixed !important;}
html.ui-uj body *{font-family:'Manrope',system-ui,sans-serif !important;}
html.ui-uj .aur4{display:block;position:fixed;inset:0;z-index:0;pointer-events:none;overflow:hidden;}
html.ui-uj .aur4 i{position:absolute;border-radius:50%;}
html.ui-uj .aur4 i:nth-child(1){width:320px;height:320px;left:-130px;top:-130px;background:radial-gradient(circle,rgba(251,172,1,.2),transparent 65%);animation:a41 16s ease-in-out infinite;}
html.ui-uj .aur4 i:nth-child(2){width:280px;height:280px;right:-130px;top:45%;background:radial-gradient(circle,rgba(224,122,0,.14),transparent 65%);animation:a42 19s ease-in-out infinite;}
@keyframes a41{50%{transform:translate(70px,50px) scale(1.15);}}@keyframes a42{50%{transform:translate(-60px,-40px) scale(.9);}}
html.ui-uj .c{position:relative;z-index:1;}
/* indulóképernyő */
html.ui-uj .spl4{display:grid;position:fixed;inset:0;z-index:100;place-items:center;background:#0b0906;animation:s4o .45s ease 1.2s forwards;}
html.ui-uj .spl4 .lg{width:96px;height:96px;border-radius:28px;overflow:hidden;animation:s4i .9s cubic-bezier(.3,1.5,.5,1) both;box-shadow:0 20px 60px rgba(251,172,1,.35);}
html.ui-uj .spl4 img{width:100%;height:100%;display:block;}
html.ui-uj .spl4 b{position:absolute;bottom:36%;font-size:12px;letter-spacing:.32em;color:#6b6252;animation:s4t .6s .4s both;}
@keyframes s4i{0%{transform:scale(.3) rotate(-18deg);opacity:0;}60%{transform:scale(1.08);}100%{transform:none;opacity:1;}}@keyframes s4o{to{opacity:0;visibility:hidden;transform:scale(1.05);}}@keyframes s4t{from{opacity:0;transform:translateY(8px);}}
/* fejléc */
html.ui-uj body .top{display:flex !important;align-items:center;}
html.ui-uj body .top > div{flex:1;min-width:0;}
html.ui-uj body .top img{width:44px !important;height:44px !important;border-radius:50% !important;box-shadow:0 0 0 2px #0b0906,0 0 0 3.5px rgba(240,199,102,.55);animation:h4av 3s ease-in-out infinite;}
@keyframes h4av{50%{box-shadow:0 0 0 2px #0b0906,0 0 0 3.5px rgba(240,199,102,.55),0 0 0 9px rgba(251,172,1,.1);}}
html.ui-uj body .top h1{font-size:25px !important;line-height:30px !important;font-weight:800 !important;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
html.ui-uj body .top small{color:#9a8f7c !important;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
html.ui-uj .h4i{display:grid;position:relative;place-items:center;flex:none;width:42px;height:42px;border-radius:50%;border:0;background:rgba(255,255,255,.05);box-shadow:inset 0 0 0 1px rgba(240,199,102,.18);color:#fff;cursor:pointer;transition:transform .2s;}
html.ui-uj .h4i:active{transform:scale(.88);} html.ui-uj .h4i svg{width:21px;height:21px;}
html.ui-uj #h4d{position:absolute;top:8px;right:9px;width:9px;height:9px;border-radius:50%;background:#FF5A5F;box-shadow:0 0 0 2px #1a160f;animation:h4pg 2s infinite;}
@keyframes h4pg{70%{box-shadow:0 0 0 2px #1a160f,0 0 0 8px rgba(255,90,95,0);}}
/* kártyák */
html.ui-uj body .card,html.ui-uj body .du,html.ui-uj body .oc{background:linear-gradient(180deg,rgba(255,255,255,.05),rgba(255,255,255,.018)) !important;border:1px solid rgba(240,199,102,.16) !important;border-radius:22px !important;}
html.ui-uj body .du{border-color:rgba(255,90,95,.5) !important;} html.ui-uj body .du.ok{border-color:rgba(52,195,143,.5) !important;}
html.ui-uj body h2{font-size:18px !important;font-weight:800 !important;}
html.ui-uj body .hero{display:none !important;}
/* fő kártya */
html.ui-uj .h4{display:block;position:relative;overflow:hidden;padding:16px;border-radius:24px;color:#fff;border:1px solid rgba(240,199,102,.3);background:radial-gradient(260px 160px at 0 0,rgba(251,172,1,.15),transparent 70%),linear-gradient(180deg,rgba(255,255,255,.06),rgba(255,255,255,.02));}
html.ui-uj .h4.away{border-color:rgba(91,156,245,.45);background:radial-gradient(260px 160px at 0 0,rgba(91,156,245,.18),transparent 70%),linear-gradient(180deg,rgba(255,255,255,.06),rgba(255,255,255,.02));}
html.ui-uj .h4::after{content:"";position:absolute;top:0;bottom:0;left:-70%;width:60%;background:linear-gradient(100deg,transparent,rgba(255,255,255,.07),transparent);animation:h4sw 6s ease-in-out 3s infinite;pointer-events:none;}
@keyframes h4sw{0%,70%{transform:translateX(0);}100%{transform:translateX(300%);}}
html.ui-uj .h4 small.l{display:flex;align-items:center;gap:7px;font-size:11.5px;font-weight:800;letter-spacing:.07em;text-transform:uppercase;color:#cfc6b4;}
html.ui-uj .h4 .now{width:8px;height:8px;border-radius:50%;background:#f0c766;}
html.ui-uj .h4.now .now{background:#34C38F;animation:h4dot 2s infinite;} @keyframes h4dot{70%{box-shadow:0 0 0 7px rgba(52,195,143,0);}0%{box-shadow:0 0 0 0 rgba(52,195,143,.6);}}
html.ui-uj .h4 .tm{font-size:50px;font-weight:800;letter-spacing:-.04em;line-height:1.05;margin:12px 0 2px;white-space:nowrap;font-variant-numeric:tabular-nums;}
html.ui-uj .h4 .tm.sm{font-size:32px;}
html.ui-uj .h4 .tm em{font-style:normal;color:#FBAC01;animation:h4c 1.4s ease-in-out infinite;} @keyframes h4c{50%{opacity:.35;}}
html.ui-uj .h4 .tm .dash{color:#5d5545;margin:0 4px;font-weight:600;}
@media (max-width:370px){html.ui-uj .h4 .tm{font-size:42px;}}
html.ui-uj .h4 .zr{color:#FBAC01;font-weight:800;font-size:15px;}
html.ui-uj .h4 .pbar{height:8px;border-radius:8px;background:rgba(255,255,255,.08);overflow:hidden;margin-top:14px;}
html.ui-uj .h4 .pbar i{display:block;height:100%;width:0;border-radius:8px;background:linear-gradient(90deg,#f0c766,#FBAC01 60%,#ff8a00);box-shadow:0 0 14px rgba(251,172,1,.6);transition:width 1.6s cubic-bezier(.3,.8,.3,1);}
html.ui-uj .h4 .pl{display:flex;justify-content:space-between;font-size:11.5px;color:#9a8f7c;font-weight:700;margin-top:6px;}
html.ui-uj .h4 .st3{display:grid;grid-template-columns:repeat(3,1fr);gap:8px;margin-top:14px;}
html.ui-uj .h4 .st3 div{border-radius:14px;padding:10px;background:rgba(255,255,255,.04);border:1px solid rgba(255,255,255,.07);}
html.ui-uj .h4 .st3 b{display:block;font-size:25px;font-weight:800;line-height:1;font-variant-numeric:tabular-nums;}
html.ui-uj .h4 .st3 span{display:block;font-size:10.5px;color:#9a8f7c;font-weight:600;margin-top:4px;line-height:1.2;}
html.ui-uj .h4 .bm{display:flex;align-items:center;flex-wrap:wrap;gap:8px;margin-top:12px;color:#9a8f7c;font-size:13px;font-weight:600;}
html.ui-uj .h4 .pc{padding:3px 10px;border-radius:99px;background:rgba(155,124,255,.22);color:#d9ccff;font-weight:700;box-shadow:inset 0 0 0 1px rgba(155,124,255,.4);}
html.ui-uj .h4 .pc.b{background:rgba(91,156,245,.2);color:#b9d3ff;box-shadow:inset 0 0 0 1px rgba(91,156,245,.45);}
/* ez a hét */
html.ui-uj .w4c{display:block;}
html.ui-uj .mh4{display:flex;justify-content:space-between;align-items:baseline;margin-bottom:12px;} html.ui-uj .mh4 b{font-size:18px;font-weight:800;} html.ui-uj .mh4 span{font-size:12.5px;color:#9a8f7c;font-weight:700;}
html.ui-uj .wk4{display:grid;grid-template-columns:repeat(7,1fr);gap:6px;}
html.ui-uj .wk4 div{border-radius:15px;padding:8px 0 7px;text-align:center;background:rgba(255,255,255,.04);border:1px solid rgba(255,255,255,.06);}
html.ui-uj .wk4 small{display:block;font-size:10.5px;font-weight:800;color:#9a8f7c;} html.ui-uj .wk4 b{font-size:17px;font-weight:800;}
html.ui-uj .wk4 .on{background:linear-gradient(180deg,#f7c95a,#FBAC01);color:#1a1000;border:0;} html.ui-uj .wk4 .on small{color:#4a3500;}
html.ui-uj .wk4 .hf{background:rgba(251,172,1,.16);border-color:rgba(240,199,102,.6);color:#f0c766;} html.ui-uj .wk4 .hf small{color:#c9a44a;}
html.ui-uj .wk4 .aw{background:#5B9CF5;color:#03102a;border:0;} html.ui-uj .wk4 .aw small{color:#0b2350;}
html.ui-uj .wk4 .td{box-shadow:0 0 0 2px #f0c766;}
/* naptár */
html.ui-uj body .mh b{font-size:18px !important;font-weight:800 !important;}
html.ui-uj body .mh button{border-radius:50% !important;background:rgba(255,255,255,.06) !important;border:0 !important;}
html.ui-uj body .gr{gap:6px 0 !important;}
html.ui-uj body .gr button{justify-self:center;width:40px !important;height:40px !important;border-radius:50% !important;font:700 14.5px/1 'Manrope',system-ui,sans-serif !important;color:#d4d4d4 !important;background:transparent !important;box-shadow:none !important;}
html.ui-uj body .gr button.pa{color:#4a453c !important;}
html.ui-uj body .gr button.w{background:linear-gradient(180deg,#f7c95a,#FBAC01) !important;color:#1a1000 !important;box-shadow:0 4px 12px -4px rgba(251,172,1,.6) !important;}
html.ui-uj body .gr button.w.am{background:linear-gradient(90deg,#FBAC01 50%,rgba(251,172,1,.3) 50%) !important;}
html.ui-uj body .gr button.w.pm{background:linear-gradient(90deg,rgba(251,172,1,.3) 50%,#FBAC01 50%) !important;}
html.ui-uj body .gr button.w.aw{background:#5B9CF5 !important;color:#03102a !important;box-shadow:0 4px 12px -4px rgba(91,156,245,.6) !important;}
html.ui-uj body .gr button.w.pa{opacity:1 !important;background:transparent !important;color:#7d6020 !important;box-shadow:inset 0 0 0 1.5px rgba(240,199,102,.32) !important;}
html.ui-uj body .gr button.t{box-shadow:0 0 0 2px #15110b,0 0 0 4px #f0c766 !important;color:#fff !important;}
html.ui-uj body .gr button.w.t{color:#1a1000 !important;}
html.ui-uj body .gr button.sel{outline:0 !important;box-shadow:0 0 0 2px #15110b,0 0 0 4px #fff !important;}
html.ui-uj body .gr button:not(.x){animation:h4pop .45s cubic-bezier(.3,1.6,.5,1) both;}
@keyframes h4pop{from{opacity:0;transform:scale(.4);}}
html.ui-uj body .dsel{background:rgba(255,255,255,.05) !important;border-radius:14px !important;border-left:3px solid #FBAC01;}
html.ui-uj body .lg i{border-radius:50% !important;background:#FBAC01 !important;} html.ui-uj body .lg i.b{background:#5B9CF5 !important;}
/* lista */
html.ui-uj body ul{gap:8px !important;}
html.ui-uj body li{background:linear-gradient(180deg,rgba(255,255,255,.05),rgba(255,255,255,.018)) !important;border:1px solid rgba(240,199,102,.14) !important;border-radius:18px !important;padding:10px 12px !important;box-shadow:none !important;}
html.ui-uj body li.td{border-color:rgba(52,195,143,.5) !important;background:linear-gradient(120deg,rgba(52,195,143,.16),rgba(255,255,255,.02) 70%) !important;}
html.ui-uj body .dd{width:46px !important;height:48px !important;border-radius:14px !important;background:rgba(255,255,255,.05) !important;}
html.ui-uj body .dd b{font-size:19px !important;font-weight:800 !important;} html.ui-uj body .dd small{font-size:10.5px !important;font-weight:800 !important;text-transform:uppercase;color:#FBAC01 !important;}
html.ui-uj body .dd.p-am,html.ui-uj body .dd.p-pm,html.ui-uj body .dd.p-ph{background:rgba(251,172,1,.14) !important;}
html.ui-uj body .dx b em{padding:3px 9px;border-radius:99px;background:rgba(251,172,1,.12);color:#f0c766 !important;font-weight:800 !important;}
html.ui-uj body li.td .dx b em{background:#34C38F;color:#02160d !important;}
html.ui-uj body .dx span,html.ui-uj body .dx small{color:#9a8f7c !important;}
/* beúszás */
html.ui-uj .pg[data-pg="m"] > *,html.ui-uj .pg[data-pg="r"] > *{opacity:0;}
html.ui-uj.go4 .pg.on > *{animation:h4in .6s cubic-bezier(.2,.9,.25,1.05) forwards;}
html.ui-uj.go4 .pg.on > :nth-child(1){animation-delay:var(--d0);} html.ui-uj.go4 .pg.on > :nth-child(2){animation-delay:calc(var(--d0) + 70ms);} html.ui-uj.go4 .pg.on > :nth-child(3){animation-delay:calc(var(--d0) + 140ms);}
html.ui-uj.go4 .pg.on > :nth-child(4){animation-delay:calc(var(--d0) + 210ms);} html.ui-uj.go4 .pg.on > :nth-child(5){animation-delay:calc(var(--d0) + 280ms);} html.ui-uj.go4 .pg.on > :nth-child(n+6){animation-delay:calc(var(--d0) + 350ms);}
@keyframes h4in{from{opacity:0;transform:translateY(22px) scale(.97);}to{opacity:1;transform:none;}}
html.ui-uj .wk4 div{opacity:0;}
html.ui-uj.go4 .wk4 div{animation:h4wp .55s cubic-bezier(.3,1.6,.5,1) forwards;animation-delay:calc(var(--d0) + 350ms + var(--j) * 60ms);}
@keyframes h4wp{from{opacity:0;transform:translateY(12px) scale(.8);}to{opacity:1;transform:none;}}
html.ui-uj.go4 body li{animation:h4li .55s cubic-bezier(.2,.9,.25,1) both;}
html.ui-uj.go4 body li:nth-child(2){animation-delay:60ms;} html.ui-uj.go4 body li:nth-child(3){animation-delay:120ms;} html.ui-uj.go4 body li:nth-child(n+4){animation-delay:180ms;}
@keyframes h4li{from{opacity:0;transform:translateX(24px);}}
/* alsó menü: 2 fül */
html.ui-uj body .tb{left:50% !important;right:auto !important;width:auto !important;transform:translateX(-50%);display:flex !important;gap:4px !important;padding:6px !important;border-radius:30px !important;background:rgba(20,16,10,.84) !important;-webkit-backdrop-filter:blur(20px) saturate(1.5) !important;backdrop-filter:blur(20px) saturate(1.5) !important;border:1px solid rgba(240,199,102,.2) !important;box-shadow:0 18px 44px -10px rgba(0,0,0,.85) !important;}
html.ui-uj body .tb button[data-to="n"],html.ui-uj body .tb button[data-to="c"],html.ui-uj body .tb button[data-to="f"]{display:none !important;}
html.ui-uj body .tb button{flex-direction:row !important;gap:8px !important;min-height:48px !important;padding:0 22px !important;border-radius:24px !important;font:800 14px 'Manrope',system-ui,sans-serif !important;color:#a9a090 !important;transition:background .35s,color .35s;}
html.ui-uj body .tb button.on{background:linear-gradient(180deg,#f7c95a,#FBAC01) !important;color:#1a1000 !important;box-shadow:0 6px 18px -6px rgba(251,172,1,.7);}
html.ui-uj body .tb button.on i{color:#1a1000 !important;}
/* felcsúszó lapok (Értesítés, Naptárba) */
html.ui-uj .sh4bg{display:block;position:fixed;inset:0;z-index:90;background:rgba(0,0,0,.55);opacity:0;pointer-events:none;transition:opacity .35s;}
html.ui-uj.sh-f .sh4bg,html.ui-uj.sh-n .sh4bg,html.ui-uj.sh-c .sh4bg{opacity:1;pointer-events:auto;}
html.ui-uj.sh-f body .tb,html.ui-uj.sh-n body .tb,html.ui-uj.sh-c body .tb{opacity:0;pointer-events:none;transform:translateX(-50%) translateY(30px);}
html.ui-uj body .tb{transition:opacity .3s,transform .4s;}
html.ui-uj body .pg.sh4{display:block !important;position:fixed;left:0;right:0;bottom:0;z-index:91;max-width:480px;margin:0 auto;max-height:86vh;overflow:auto;padding:10px 14px calc(26px + env(safe-area-inset-bottom));border-radius:28px 28px 0 0;background:#16120c;border-top:1px solid rgba(240,199,102,.22);transform:translateY(105%);transition:transform .5s cubic-bezier(.25,1,.3,1);}
html.ui-uj.sh-n body .pg.sh4[data-pg="n"],html.ui-uj.sh-c body .pg.sh4[data-pg="c"],html.ui-uj.sh-f body .pg.sh4[data-pg="f"]{transform:none;}
/* 📷 fotó a boltnak (Martin, 2026-12-14) */
.f4g{display:grid;grid-template-columns:1fr 1fr;gap:10px;margin:12px 0 10px;}
.f4b{position:relative;display:flex;flex-direction:column;align-items:center;gap:4px;padding:18px 10px 14px;border-radius:18px;border:1px solid rgba(240,199,102,.3);background:linear-gradient(160deg,rgba(251,172,1,.16),rgba(251,172,1,.04));text-align:center;cursor:pointer;overflow:hidden;}
.f4b input{position:absolute;inset:0;opacity:0;width:100%;height:100%;cursor:pointer;font-size:0;}
.f4b:active{transform:scale(.97);}
.f4i{width:48px;height:48px;border-radius:15px;display:grid;place-items:center;background:#FBAC01;color:#1a1000;margin-bottom:4px;box-shadow:0 8px 20px -10px rgba(251,172,1,.9);}
.f4i svg{width:26px;height:26px;}
.f4b b{font-size:15px;} .f4b small{font-size:11.5px;opacity:.7;}
.f4nm{width:100%;box-sizing:border-box;margin:0 0 10px;}
/* 📄 dokumentum szkennelés (Martin, 2026-12-17) */
.f4w{flex-direction:row;align-items:center;gap:14px;text-align:left;padding:16px 16px;margin:12px 0 0;border-color:rgba(251,172,1,.55);background:linear-gradient(135deg,rgba(251,172,1,.26),rgba(251,172,1,.06));}
.f4w .f4i{width:58px;height:58px;border-radius:18px;margin:0;flex:none;position:relative;overflow:hidden;}
.f4w .f4i::after{content:"";position:absolute;left:8px;right:8px;height:2px;top:12px;background:#1a1000;border-radius:2px;opacity:.55;animation:f4sc 2.4s ease-in-out infinite;}
@keyframes f4sc{0%,100%{transform:translateY(0)}50%{transform:translateY(32px)}}
.f4w b{font-size:17px;} .f4w small{display:block;font-size:12px;opacity:.8;margin-top:3px;line-height:1.35;}
.f4w .f4tg{display:flex;flex-wrap:wrap;gap:4px;margin-top:7px;} .f4w .f4tg i{font-style:normal;font-size:10.5px;font-weight:800;padding:2px 7px;border-radius:99px;background:rgba(0,0,0,.28);color:#f0c766;}
.f4r .f4c{display:inline-block;margin-top:4px;font-size:10.5px;font-weight:800;padding:2px 8px;border-radius:99px;background:#FBAC01;color:#1a1000;}
.f4r.run small{color:#f0c766;opacity:1;}
@media (prefers-reduced-motion:reduce){ .f4w .f4i::after{animation:none;} }
.f4fx{display:flex;align-items:center;gap:10px;margin:0 0 12px;padding:10px 12px;border-radius:14px;background:rgba(251,172,1,.08);border:1px solid rgba(251,172,1,.25);cursor:pointer;}
.f4fx input{width:20px;height:20px;accent-color:#FBAC01;flex:none;} .f4fx b{display:block;font-size:14px;} .f4fx small{display:block;font-size:11.5px;opacity:.75;}
#f4l{display:flex;flex-direction:column;gap:8px;}
.f4r{display:flex;align-items:center;gap:10px;padding:8px;border-radius:14px;background:rgba(255,255,255,.04);border:1px solid rgba(255,255,255,.08);animation:f4in .35s ease both;}
.f4r img,.f4r .f4p{width:46px;height:46px;flex:none;border-radius:10px;object-fit:cover;background:#2a241a;display:grid;place-items:center;font-weight:800;font-size:11px;color:#f0c766;}
.f4r span{min-width:0;flex:1;} .f4r b{display:block;font-size:13.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;} .f4r small{display:block;font-size:11.5px;opacity:.75;margin-top:2px;}
.f4r.ok{border-color:rgba(52,195,143,.45);} .f4r.ok small{color:#34C38F;opacity:1;font-weight:700;}
.f4r.err{border-color:rgba(239,68,68,.5);} .f4r.err small{color:#f87171;opacity:1;}
.f4bar{height:4px;border-radius:4px;background:rgba(255,255,255,.08);margin-top:5px;overflow:hidden;} .f4bar i{display:block;height:100%;background:#FBAC01;transition:width .3s;}
@keyframes f4in{from{opacity:0;transform:translateY(8px);}}
html.ui-uj .hd4{display:block;width:40px;height:5px;border-radius:5px;background:#3d362a;margin:0 auto 12px;}
html.ui-uj body .pg.sh4 .card{background:none !important;border:0 !important;padding:4px !important;}
html.ui-uj body a.b,html.ui-uj body button.b{background:rgba(255,255,255,.05) !important;border:1px solid rgba(240,199,102,.14) !important;border-radius:16px !important;}
html.ui-uj body .b.p{background:linear-gradient(180deg,#f7c95a,#FBAC01) !important;color:#1a1000 !important;border:0 !important;}
/* kérés */
html.ui-uj body .rq-t{grid-template-columns:1fr 1fr !important;}
html.ui-uj body .rq-t button{min-height:84px !important;padding:12px !important;border-radius:18px !important;background:rgba(255,255,255,.04) !important;border:1.5px solid rgba(240,199,102,.14) !important;color:#fff !important;font-weight:800 !important;transition:transform .2s,background .3s;}
html.ui-uj body .rq-t button:active{transform:scale(.95);}
html.ui-uj body .rq-t button::before{display:block;font-size:24px;margin-bottom:6px;}
html.ui-uj body .rq-t [data-t="off"]::before{content:"❌";} html.ui-uj body .rq-t [data-t="free"]::before{content:"🏖️";} html.ui-uj body .rq-t [data-t="am"]::before{content:"🌅";} html.ui-uj body .rq-t [data-t="pm"]::before{content:"🌇";} html.ui-uj body .rq-t [data-t="want"]::before{content:"✋";} html.ui-uj body .rq-t [data-t="tm"]::before{content:"🕘";}
html.ui-uj body .rq-t button.on{background:rgba(251,172,1,.14) !important;border-color:#f0c766 !important;color:#fff !important;}
html.ui-uj body .rq-in{background:rgba(255,255,255,.04) !important;border:1px solid rgba(240,199,102,.2) !important;border-radius:16px !important;color-scheme:dark;}
html.ui-uj body .rq-li{background:rgba(255,255,255,.04) !important;border-radius:16px !important;}
@media (prefers-reduced-motion:reduce){html.ui-uj *,html.ui-uj *::before,html.ui-uj *::after{animation-duration:.01ms !important;animation-delay:0s !important;animation-iteration-count:1 !important;}html.ui-uj .spl4{display:none !important;}}
</style><link rel="preconnect" href="https://fonts.googleapis.com"><link href="https://fonts.googleapis.com/css2?family=Manrope:wght@400;500;600;700&display=swap" rel="stylesheet" media="print" onload="this.media='all'"></head><body><div class="spl4" id="spl4"><div class="lg"><img src="/cal-icon.png" alt=""></div><b>BEOSZTÁS</b></div><div class="aur4"><i></i><i></i></div><div class="c">
<div class="uj-chip"><i>PRÓBA</i>új kinézet · <a href="?ui=regi">vissza a régire</a></div>
<div class="top"><img src="/cal-icon.png" alt=""><div><h1>${first ? "Szia, " + esc(first) + "! 👋" : esc(o.name || "Beosztás")}</h1><small>${esc(o.shop ? o.shop + " · " : "FirstPhone · ")}${esc(nm || "a te műszakjaid")}</small></div><button type="button" class="h4i" id="h4f" aria-label="Fotó a boltnak"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M4 8h3l2-3h6l2 3h3a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V9a1 1 0 0 1 1-1z"/><circle cx="12" cy="13.5" r="3.6"/></svg></button><button type="button" class="h4i" id="h4c" aria-label="Telefon naptárába"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="17" rx="3"/><path d="M8 2v4M16 2v4M3 10h18M12 13v5M9.5 15.5h5"/></svg></button><button type="button" class="h4i" id="h4n" aria-label="Értesítések"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M6 8a6 6 0 1 1 12 0c0 7 3 8 3 8H3s3-1 3-8"/><path d="M10.3 21a1.9 1.9 0 0 0 3.4 0"/></svg><span id="h4d" hidden></span></button></div>
<section class="pg on" data-pg="m">
<div class="card oc" id="oc" hidden><h2>📅 Az értesítésből jöttél</h2><p id="ocx"></p><a class="b p" id="ob" href="#"><i>📅</i><span>Megnyitás a naptárban<small id="obs">azon a napon</small></span></a></div>
${dutyHtml}${hero}${h4}${w4}
<div class="card" id="cal"><div class="mh"><button type="button" id="mp" aria-label="Előző hónap">‹</button><b id="ml"></b><button type="button" id="mn" aria-label="Következő hónap">›</button></div>
<div class="wk"><span>H</span><span>K</span><span>Sze</span><span>Cs</span><span>P</span><span>Szo</span><span>V</span></div><div class="gr" id="gr"></div><div class="dsel" id="ds" hidden></div>
<div class="lg"><span><i></i>dolgozol${cnt ? " · ebben a hónapban " + cnt + " nap" : ""}</span><span><i class="b"></i>helyettesítés</span></div></div>
<div class="card lst4"><h2>Következő műszakjaid</h2><ul>${list}</ul></div>
</section>
<section class="pg sh4" data-pg="n"><div class="hd4"></div><div class="card"><h2>🔔 Értesítés</h2><div class="sw4" id="sw4"></div><div class="nt" id="nt">Ha új havi beosztás jön, vagy változik a beosztásod, a telefonod szól.</div>
<button class="b p" id="nb" type="button" hidden><i>🔔</i><span>Értesítést kérek<small>egyszer kell engedélyezni</small></span></button>
<button class="b" id="nx" type="button" hidden><i>📨</i><span>Próba értesítés<small>így fog kinézni</small></span></button>
<div class="st" id="ns"></div></div></section>
<section class="pg sh4" data-pg="c"><div class="hd4"></div><div class="card"><h2>📅 A naptáradba</h2><div class="nt c4s">Egyszer kell beállítani, utána magától frissül.</div>
<a class="b p c4i" href="${esc(o.web.replace(/^https:/, "webcal:"))}"><i>🍎</i><span>iPhone / iPad / Mac naptár<small>Feliratkozás → magától frissül</small></span></a>
<a class="b c4g" href="${esc(g)}"><i>🗓️</i><span>Google Naptár<small>Android, Gmail — „Hozzáadás” gomb</small></span></a>
<a class="b c4o" id="oa" href="calshow:" hidden><i>📆</i><span>Naptár app megnyitása<small>ha már feliratkoztál</small></span></a>
<a class="b c4d" href="${esc(o.ics)}"><i>⬇️</i><span>Csak letöltés (.ics)<small>egyszeri, nem frissül magától</small></span></a></div></section>
<section class="pg sh4" data-pg="f"><div class="hd4"></div><div class="card"><h2>📷 Fotó és szkennelés a boltnak</h2><div class="nt">Amit itt lefotózol vagy szkennelsz, az a bolt Munkaasztalában a <b>Fotók és dokumentumok</b> közé kerül — máshol nem jelenik meg. Szkenneléskor a program megkeresi a lapot, kiegyenesíti, és <b>azonnal felismeri, milyen papír</b>.</div>
<label class="f4b f4w"><input type="file" accept="image/*" capture="environment" id="f4doc"><span class="f4i"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7V5a1 1 0 0 1 1-1h2M17 4h2a1 1 0 0 1 1 1v2M20 17v2a1 1 0 0 1-1 1h-2M7 20H5a1 1 0 0 1-1-1v-2"/><path d="M8 9h8M8 12h8M8 15h5"/></svg></span><span><b>Dokumentum szkennelése</b><small>lap kiegyenesítése, olvashatóvá tétele — több oldal is</small><span class="f4tg"><i>Átvételi</i><i>Számla</i><i>Zárás</i><i>Sztornó</i><i>Leltár</i></span></span></label>
<div class="f4g"><label class="f4b"><input type="file" accept="image/*" capture="environment" id="f4cam"><span class="f4i"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 8h3l2-3h6l2 3h3a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V9a1 1 0 0 1 1-1z"/><circle cx="12" cy="13.5" r="3.6"/></svg></span><b>Fotó készítése</b><small>a telefon kamerájával</small></label>
<label class="f4b"><input type="file" accept="image/*,application/pdf" multiple id="f4pick"><span class="f4i"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="2.5"/><circle cx="8.5" cy="9.5" r="1.6"/><path d="M21 16l-5-5-9 9"/></svg></span><b>Választás</b><small>galéria vagy PDF</small></label></div>
<input class="rq-in f4nm" id="f4nm" maxlength="80" placeholder="Megnevezés (nem kötelező) — pl. szállítólevél"><label class="f4fx"><input type="checkbox" id="f4fx" checked><span><b>✨ Feljavítás</b><small>világosabb, élesebb, jobban olvasható kép</small></span></label><div id="f4l"></div></div></section>
<section class="pg" data-pg="r"><div class="card"><h2>🙋 Kérés a beosztáshoz</h2><div class="nt">Jelezd előre, ha valamelyik napon nem tudsz jönni, csak félnapot tudsz, vagy szabadságot kérsz. A boltban a beosztás tervezésekor látni fogják.</div>
<div class="rq4s" id="rq4s"><div data-s="1"><i>1</i><span>Nap</span></div><b></b><div data-s="2"><i>2</i><span>Mit kérsz</span></div><b></b><div data-s="3"><i>3</i><span>Küldés</span></div></div>
<label class="rq-l" for="rqd">Melyik napra?</label><input class="rq-in" type="date" id="rqd" min="${esc(today)}"><div class="rq4c" id="rq4c"></div>
<label class="rq-l">Mit kérsz?</label><div class="rq-t" id="rqt"><button type="button" data-t="off">❌ Egész nap nem tudok jönni</button><button type="button" data-t="free">🏖️ Szabadságot kérek</button><button type="button" data-t="am">🌅 Csak délelőtt tudok</button><button type="button" data-t="pm">🌇 Csak délután tudok</button><button type="button" data-t="tm">🕘 Csak egy adott időben tudok</button><button type="button" data-t="want">✋ Szeretnék dolgozni</button></div><div class="rqtm" id="rqtm" hidden><label>Mettől<input type="time" id="rqf" step="900" value="10:00"></label><span>–</span><label>Meddig<input type="time" id="rqe" step="900" value="16:00"></label></div>
<label class="rq-l" for="rqw">Indok <span style="text-transform:none;letter-spacing:0;font-weight:600">(nem kötelező)</span></label><input class="rq-in" id="rqw" maxlength="160" placeholder="Pl. orvos, iskola, családi program…">
<div class="rq4sum" id="rq4sum" hidden></div><button class="b p" id="rqs" type="button"><i>📨</i><span>Kérés elküldése<small>a bolt Munkaasztalában megjelenik</small></span></button><div class="st" id="rqo"></div></div>
<div class="card"><h2>Elküldött kéréseid</h2><div id="rql"></div></div></section>
<div class="f">FirstPhone Munkaasztal</div></div>
<div class="sh4bg" id="sh4bg"></div><nav class="tb" id="tb"><button type="button" class="on" data-to="m"><i>📅</i>Műszakok</button><button type="button" data-to="n"><i>🔔</i>Értesítés<span class="dot" id="tbd" hidden></span></button><button type="button" data-to="c"><i>🗓️</i>Naptárba</button><button type="button" data-to="f"><i>📷</i>Fotó</button><button type="button" data-to="r"><i>🙋</i>Kérés</button></nav>
<script>
(function(){
  var BASE=${JSON.stringify(o.base)}, L=${JSON.stringify(o.reqs || []).replace(/</g, "\\u003c")}, T={off:'❌ Egész nap nem tudok jönni',free:'🏖️ Szabadságot kérek',am:'🌅 Csak délelőtt tudok',pm:'🌇 Csak délután tudok',tm:'🕘 Csak egy adott időben tudok',want:'✋ Szeretnék dolgozni'};
  var HM=['jan.','febr.','márc.','ápr.','máj.','jún.','júl.','aug.','szept.','okt.','nov.','dec.'], HD=['vasárnap','hétfő','kedd','szerda','csütörtök','péntek','szombat'];
  var t='', rqt=document.getElementById('rqt'), out=document.getElementById('rqo'), lst=document.getElementById('rql'), sb=document.getElementById('rqs');
  function e(x){ return String(x==null?'':x).replace(/[&<>"]/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c];}); }
  function dl(k){ var p=k.split('-').map(Number); return HM[p[1]-1]+' '+p[2]+'., '+HD[new Date(p[0],p[1]-1,p[2]).getDay()]; }
  function draw(){ lst.innerHTML=L.length?L.map(function(r){ return '<div class="rq-li"><span><b>'+e(dl(r.d))+'</b><small>'+e(T[r.t]||'')+(r.tm?' · '+e(r.tm.replace('-','–')):'')+(r.why?' · '+e(r.why):'')+'</small></span><button type="button" data-del="'+e(r.id)+'">Visszavonom</button></div>'; }).join(''):'<div class="nt">Még nincs elküldött kérésed.</div>'; }
  rqt.addEventListener('click',function(ev){ var b=ev.target.closest('button[data-t]'); if(!b) return; t=b.dataset.t; Array.prototype.forEach.call(rqt.querySelectorAll('button'),function(x){ x.classList.toggle('on',x===b); }); document.getElementById('rqtm').hidden=t!=='tm'; });
  function send(body){ return fetch(BASE+'/req',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)}).then(function(r){ return r.json(); }).then(function(j){ if(!j.ok) throw new Error(j.error||'hiba'); L=(j.req||[]).filter(function(x){ return x.d>=document.getElementById('rqd').min; }); draw(); }); }
  sb.onclick=function(){ var d=document.getElementById('rqd').value; if(!d){ out.className='st err'; out.textContent='Válaszd ki a napot.'; return; } if(!t){ out.className='st err'; out.textContent='Válaszd ki, mit kérsz.'; return; }
    var tf=document.getElementById('rqf').value, te=document.getElementById('rqe').value;
    if(t==='tm'&&(!tf||!te||te<=tf)){ out.className='st err'; out.textContent='Add meg, mettől meddig tudsz dolgozni (a vége legyen később).'; return; }
    sb.disabled=true; out.className='st'; out.textContent='Küldés…';
    send({d:d,t:t,tf:tf,te:te,why:document.getElementById('rqw').value}).then(function(){ out.className='st ok'; out.textContent='✓ Elküldve — a boltban látják a beosztás tervezésekor.'; document.getElementById('rqw').value=''; }).catch(function(x){ out.className='st err'; out.textContent='Nem sikerült: '+x.message; }).then(function(){ sb.disabled=false; }); };
  lst.addEventListener('click',function(ev){ var b=ev.target.closest('[data-del]'); if(!b) return; b.disabled=true; send({del:b.dataset.del}).catch(function(x){ b.disabled=false; out.className='st err'; out.textContent='Nem sikerült: '+x.message; }); });
  draw();
  /* v4 (Martin, 2026-12-14): naptáras napválasztó, lépéssor, összegzés, siker-animáció — csak az új kinézetben */
  var R=document.documentElement; if(!R.classList.contains('ui-uj')) return;
  var W=${JSON.stringify(all.map(x => [x[0], x[3], x[5] ? 1 : 0])).replace(/</g, "\\u003c")}, WD={}; W.forEach(function(x){ WD[x[0]]=x; });
  var dIn=document.getElementById('rqd'), cal=document.getElementById('rq4c'), sum=document.getElementById('rq4sum'), st=document.getElementById('rq4s'), MN=['Január','Február','Március','Április','Május','Június','Július','Augusztus','Szeptember','Október','November','December'];
  var t0=dIn.min.split('-').map(Number), cy=t0[0], cm=t0[1]-1, pad=function(n){ return (n<10?'0':'')+n; };
  function cdraw(anim){ var first=new Date(cy,cm,1), off=(first.getDay()+6)%7, days=new Date(cy,cm+1,0).getDate(), h='', canPrev=(cy>t0[0]||cm>t0[1]-1);
    h+='<div class="rq4h"><button type="button" data-cm="-1"'+(canPrev?'':' disabled')+'>‹</button><b>'+MN[cm]+' '+cy+'</b><button type="button" data-cm="1">›</button></div><div class="rq4w"><span>H</span><span>K</span><span>Sze</span><span>Cs</span><span>P</span><span>Szo</span><span>V</span></div><div class="rq4g'+(anim?' an':'')+'">';
    for(var i=0;i<off;i++) h+='<i></i>';
    for(var d=1;d<=days;d++){ var k=cy+'-'+pad(cm+1)+'-'+pad(d), x=WD[k], c=(k<dIn.min?'pa ':'')+(x?(x[2]?'aw ':x[1]==='am'||x[1]==='pm'?'hf ':'w '):'')+(k===dIn.min?'t ':'')+(k===dIn.value?'sel ':'');
      h+='<button type="button" data-d="'+k+'" class="'+c+'" style="--j:'+(d%14)+'"'+(k<dIn.min?' disabled':'')+'>'+d+'</button>'; }
    cal.innerHTML=h+'</div><div class="rq4lg"><span><i class="w"></i>munkanapod</span><span><i class="hf"></i>fél nap</span><span><i class="aw"></i>helyettesítés</span></div>'; }
  cal.addEventListener('click',function(ev){ var n=ev.target.closest('[data-cm]'); if(n){ cm+= +n.dataset.cm; if(cm<0){cm=11;cy--;} if(cm>11){cm=0;cy++;} cdraw(true); return; }
    var b=ev.target.closest('[data-d]'); if(!b||b.disabled) return; dIn.value=b.dataset.d; cdraw(false); upd(); if(navigator.vibrate) try{ navigator.vibrate(8); }catch(e){} });
  rqt.addEventListener('click',function(){ setTimeout(upd,0); if(navigator.vibrate) try{ navigator.vibrate(8); }catch(e){} });
  function upd(){ var d=dIn.value, ok1=!!d, ok2=!!t;
    st.querySelector('[data-s="1"]').className=ok1?'ok':'on'; st.querySelector('[data-s="2"]').className=ok2?'ok':(ok1?'on':''); st.querySelector('[data-s="3"]').className=(ok1&&ok2)?'on':'';
    st.style.setProperty('--p',(ok1?1:0)+(ok2?1:0));
    if(ok1&&ok2){ var x=WD[d]; sum.hidden=false; sum.innerHTML='<div class="rq4dt"><small>'+MN[+d.slice(5,7)-1].slice(0,3).toUpperCase()+'</small><b>'+(+d.slice(8))+'</b></div><div><b>'+e(T[t].replace(/^\\S+\\s/,''))+(t==='tm'?' · '+e(document.getElementById('rqf').value+'–'+document.getElementById('rqe').value):'')+'</b><small>'+e(dl(d))+(x?' · <em>beosztva vagy erre a napra</em>':'')+'</small></div><i>'+e(T[t].split(' ')[0])+'</i>'; sum.classList.remove('pop'); void sum.offsetWidth; sum.classList.add('pop'); sb.classList.add('rdy'); }
    else { sum.hidden=true; sb.classList.remove('rdy'); } }
  function boom(){ var f=document.createElement('div'); f.className='rq4ok'; var s='<div class="ck"><svg viewBox="0 0 52 52"><circle cx="26" cy="26" r="24"/><path d="M15 27l7 7 15-15"/></svg></div><b>Elküldve!</b><small>A boltban látják a beosztás tervezésekor.</small>';
    for(var i=0;i<18;i++) s+='<i style="--a:'+(i*20)+'deg;--c:'+['#FBAC01','#34C38F','#5B9CF5','#FF5A5F','#fff','#9B7CFF'][i%6]+';--r:'+(90+(i%3)*30)+'px"></i>';
    f.innerHTML=s; document.body.appendChild(f); setTimeout(function(){ f.classList.add('out'); },1700); setTimeout(function(){ f.remove(); },2200); }
  var mo=new MutationObserver(function(){ if(out.classList.contains('ok')){ boom(); t=''; Array.prototype.forEach.call(rqt.querySelectorAll('button'),function(x){ x.classList.remove('on'); }); dIn.value=''; cdraw(false); upd(); } });
  mo.observe(out,{attributes:true,attributeFilter:['class']});
  cdraw(true); upd();
})();
</script>
<script>
/* fülek + havi naptár (a műszakok a beosztásból) */
(function(){
  var EV=${JSON.stringify(all.map(x => x.slice(0, 6))).replace(/</g, "\\u003c")}, TODAY=${JSON.stringify(today)};
  var HM=['január','február','március','április','május','június','július','augusztus','szeptember','október','november','december'], HD=['vasárnap','hétfő','kedd','szerda','csütörtök','péntek','szombat'], PT={full:'egész nap',am:'délelőtt',pm:'délután'};
  var tb=document.getElementById('tb');
  function show(k){ Array.prototype.forEach.call(document.querySelectorAll('.pg'),function(p){ p.classList.toggle('on',p.dataset.pg===k); }); Array.prototype.forEach.call(tb.querySelectorAll('button'),function(b){ b.classList.toggle('on',b.dataset.to===k); }); try{ window.scrollTo(0,0); }catch(e){} try{ sessionStorage.setItem('fp_cal_tab',k); }catch(e){} }
  tb.addEventListener('click',function(e){ var b=e.target.closest('button'); if(b) show(b.dataset.to); });
  window.fpCalTab=show;
  var M={}; EV.forEach(function(x){ (M[x[0]]=M[x[0]]||[]).push(x); });
  var months=Object.keys(M).map(function(k){ return k.slice(0,7); }).concat([TODAY.slice(0,7)]).filter(function(v,i,a){ return a.indexOf(v)===i; }).sort();
  var cur=TODAY.slice(0,7), sel='';
  var gr=document.getElementById('gr'), ml=document.getElementById('ml'), ds=document.getElementById('ds'), mp=document.getElementById('mp'), mn=document.getElementById('mn');
  function p2(n){ return (n<10?'0':'')+n; }
  function draw(){ var y=+cur.slice(0,4), m=+cur.slice(5,7), f=(new Date(y,m-1,1).getDay()+6)%7, n=new Date(y,m,0).getDate(), h='';
    ml.textContent=HM[m-1].charAt(0).toUpperCase()+HM[m-1].slice(1)+' '+y;
    for(var i=0;i<f;i++) h+='<button type="button" class="x" tabindex="-1"></button>';
    for(var d=1;d<=n;d++){ var k=y+'-'+p2(m)+'-'+p2(d), L=M[k]||[], c=[]; if(L.length){ c.push('w'); var pp=L.map(function(x){return x[3];}); if(pp.length===1&&pp[0]==='am') c.push('am'); if(pp.length===1&&pp[0]==='pm') c.push('pm'); if(L.some(function(x){return x[5];})) c.push('aw'); }
      if(k<TODAY) c.push('pa'); if(k===TODAY) c.push('t'); if(k===sel) c.push('sel');
      h+='<button type="button" data-k="'+k+'" class="'+c.join(' ')+'">'+d+(L.length?'<i>'+(L[0][1]||'')+'</i>':'')+'</button>'; }
    gr.innerHTML=h; var ix=months.indexOf(cur); mp.disabled=ix<=0; mn.disabled=ix<0||ix>=months.length-1; }
  function pick(k){ sel=k; var L=M[k]||[], p=k.split('-').map(Number), wd=HD[new Date(p[0],p[1]-1,p[2]).getDay()];
    ds.hidden=false; ds.innerHTML='<b>'+HM[p[1]-1].charAt(0).toUpperCase()+HM[p[1]-1].slice(1)+' '+p[2]+'., '+wd+'</b>'+(L.length?L.map(function(x){ return '<small>'+(x[1]?x[1]+'–'+x[2]+' · ':'')+(PT[x[3]]||'')+(x[5]?' · 🔁 FirstPhone '+x[5]:x[4]?' · veled: '+x[4]:'')+'</small>'; }).join(''):'<small>Ezen a napon nem dolgozol.</small>'); draw(); }
  gr.addEventListener('click',function(e){ var b=e.target.closest('button[data-k]'); if(b) pick(b.dataset.k); });
  mp.onclick=function(){ var ix=months.indexOf(cur); if(ix>0){ cur=months[ix-1]; draw(); } };
  mn.onclick=function(){ var ix=months.indexOf(cur); if(ix<months.length-1){ cur=months[ix+1]; draw(); } };
  draw();
  try{ var t0=sessionStorage.getItem('fp_cal_tab'); if(t0&&t0!=='m'&&!/[?&]open=cal/.test(location.search)) show(t0); }catch(e){}
})();
</script>
<script>
(function(){
  var BASE=${JSON.stringify(o.base)}, KEY=${JSON.stringify(o.vapid || "")};
  var nb=document.getElementById('nb'), nx=document.getElementById('nx'), ns=document.getElementById('ns'), nt=document.getElementById('nt');
  /* ⏰ „✓ Igen, elküldtem” (iPhone-on az értesítésen nincs gomb — ide jön) */
  try{ var dq=new URLSearchParams(location.search).get('duty'); if(dq){ var de=document.querySelector('.du[data-dk="'+dq.replace(/"/g,'')+'"]'); if(de){ de.hidden=false; try{ de.scrollIntoView({block:'start'}); }catch(e){} } try{ history.replaceState(null,'',location.pathname); }catch(e){} } }catch(e){}
  Array.prototype.forEach.call(document.querySelectorAll('.du-b'),function(b){ b.onclick=function(){ var box=b.closest('.du'), s=box.querySelector('.du-s'); b.disabled=true; s.className='st du-s'; s.textContent='Mentés…';
    fetch(BASE+'/done',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({d:b.dataset.d,k:b.dataset.k,src:'page'})}).then(function(r){ return r.json(); }).then(function(j){
      if(!j.ok) throw new Error(j.error||'hiba'); box.classList.add('ok'); box.querySelector('.du-h small').textContent='Kész';
      var p=box.querySelector('p'); p.className='du-ok'; p.textContent='✓ Elküldve'+(j.by?' — '+j.by:'')+'. Köszi! Többet nem kérdezem.'; b.remove(); s.remove();
      try{ navigator.serviceWorker && navigator.serviceWorker.getRegistration('/cal/').then(function(r){ if(r) r.getNotifications().then(function(L){ L.forEach(function(n){ if(n.data&&n.data.k===b.dataset.k) n.close(); }); }); }); }catch(e){}
    }).catch(function(e){ b.disabled=false; s.className='st du-s err'; s.textContent='Nem sikerült: '+e.message+' — próbáld újra.'; }); }; });
  var ios=/iPhone|iPad|iPod/.test(navigator.userAgent)||(navigator.platform==='MacIntel'&&navigator.maxTouchPoints>1);
  var standalone=window.navigator.standalone===true||matchMedia('(display-mode: standalone)').matches;
  function st(t,c){ ns.textContent=t; ns.className='st'+(c?' '+c:''); }
  (function(){ var d=document.getElementById('tbd'); if(!d) return; function u(){ d.hidden=!( !nb.hidden || /Főképernyő/.test(nt.textContent) ); } new MutationObserver(u).observe(nb,{attributes:true}); new MutationObserver(u).observe(nt,{childList:true,subtree:true}); u(); })();
  /* értesítésre kattintva: ?open=cal&d=ÉÉÉÉ-HH-NN → a naptár megnyitása azon a napon */
  function calUrl(k){ var p=String(k||'').split('-').map(Number); if(p.length<3||!p[0]) return ''; if(ios) return 'calshow:'+Math.round(new Date(p[0],p[1]-1,p[2],9,0).getTime()/1000-978307200); return 'https://calendar.google.com/calendar/r/day/'+p[0]+'/'+p[1]+'/'+p[2]; }
  var HM=['január','február','március','április','május','június','július','augusztus','szeptember','október','november','december'];
  if(ios){ var oa=document.getElementById('oa'); oa.hidden=false; oa.href=calUrl(new Date().toISOString().slice(0,10)); }
  try{ var q=new URLSearchParams(location.search), od=q.get('d');
    if(q.get('open')==='cal' && /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(od||'')){ var u=calUrl(od), pp=od.split('-').map(Number);
      document.getElementById('oc').hidden=false; document.getElementById('ob').href=u;
      document.getElementById('obs').textContent=HM[pp[1]-1]+' '+pp[2]+'. — '+(ios?'iPhone Naptár':'Google Naptár');
      document.getElementById('ocx').textContent='Nyílik a naptárad… ha nem nyílt meg magától, nyomd meg a gombot.';
      var li=document.querySelector('li[data-k="'+od+'"]'); if(li){ li.classList.add('hl'); }
      setTimeout(function(){ location.href=u; },350);
      try{ history.replaceState(null,'',location.pathname); }catch(e){}
    } }catch(e){}
  function k8(s){ s=s.replace(/-/g,'+').replace(/_/g,'/'); while(s.length%4) s+='='; var b=atob(s), a=new Uint8Array(b.length); for(var i=0;i<b.length;i++) a[i]=b.charCodeAt(i); return a; }
  if(!KEY){ st('Az értesítés most nem érhető el.','err'); return; }
  if(ios && !standalone){ nt.innerHTML='iPhone-on előbb tedd ki ezt az oldalt a <b>főképernyőre</b>, és onnan nyisd meg:<ol class="how"><li>Lent a <b>Megosztás</b> gomb (négyzet felfelé nyíllal)</li><li><b>„Főképernyőhöz adás”</b> → Hozzáadás</li><li>Nyisd meg a főképernyőről a <b>Beosztás</b> ikont, és ott nyomd meg az 🔔 gombot</li></ol>'; return; }
  try{ if('serviceWorker' in navigator) navigator.serviceWorker.register('/cal-sw.js',{scope:'/cal/'}).catch(function(){}); }catch(e){}
  if(!('serviceWorker' in navigator)||!('PushManager' in window)||!('Notification' in window)){ st('Ez a böngésző nem tud értesítést küldeni — próbáld Chrome-ban (Android) vagy iPhone-on a főképernyőről.','err'); return; }
  var reg=null;
  function on(){ nb.hidden=true; nx.hidden=false; st('✓ Értesítés bekapcsolva ezen a telefonon.','ok'); }
  navigator.serviceWorker.register('/cal-sw.js',{scope:'/cal/'}).then(function(r){ reg=r; return navigator.serviceWorker.ready; }).then(function(){ return reg.pushManager.getSubscription(); }).then(function(s){
    if(s && Notification.permission==='granted'){ on(); fetch(BASE+'/push',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({sub:s})}); }
    else { nb.hidden=false; if(Notification.permission==='denied') st('Az értesítés le van tiltva a telefon beállításaiban — ott engedélyezd.','err'); }
  }).catch(function(e){ nb.hidden=false; st('Hiba: '+e.message,'err'); });
  nb.onclick=function(){ nb.disabled=true; st('Engedélyezés…');
    Notification.requestPermission().then(function(p){ if(p!=='granted') throw new Error('nem engedélyezted az értesítést');
      return (reg ? Promise.resolve(reg) : navigator.serviceWorker.register('/cal-sw.js',{scope:'/cal/'}).then(function(){ return navigator.serviceWorker.ready; })).then(function(r){ reg=r; return r.pushManager.subscribe({userVisibleOnly:true,applicationServerKey:k8(KEY)}); }); })
    .then(function(s){ return fetch(BASE+'/push',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({sub:s})}).then(function(r){ if(!r.ok) throw new Error('mentés '+r.status); }); })
    .then(function(){ on(); }).catch(function(e){ st('Nem sikerült: '+e.message,'err'); }).then(function(){ nb.disabled=false; }); };
  nx.onclick=function(){ nx.disabled=true; fetch(BASE+'/notify',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({test:1})}).then(function(r){ return r.json(); }).then(function(j){ st(j.sent?'📨 Elküldve — pár másodperc és megjön.':'Nem ment ki — kapcsold ki-be az értesítést.', j.sent?'ok':'err'); }).catch(function(){ st('Nem sikerült elküldeni.','err'); }).then(function(){ nx.disabled=false; }); };
})();
</script><script>(function(){ var H=document.documentElement; if(!H.classList.contains('ui-uj')) return;
  function strip(t){ var a=0,b=t.length; while(a<b&&(t.charCodeAt(a)>0x2000||t.charCodeAt(a)===32)) a++; while(b>a&&(t.charCodeAt(b-1)>0x2000||t.charCodeAt(b-1)===32)) b--; return t.slice(a,b); }
  var A='<svg viewBox="0 0 256 256" fill="none" stroke="currentColor" stroke-width="16" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">';
  var I={m:A+'<rect x="36" y="36" width="80" height="80" rx="20"/><rect x="140" y="36" width="80" height="52" rx="18"/><rect x="140" y="112" width="80" height="108" rx="20"/><rect x="36" y="140" width="80" height="80" rx="18"/></svg>',
    n:A+'<path d="M96 192a32 32 0 0 0 64 0"/><path d="M56 104a72 72 0 0 1 144 0c0 35.8 8.3 56.6 14.9 68a8 8 0 0 1-6.9 12H48a8 8 0 0 1-6.9-12C47.7 160.6 56 139.8 56 104Z"/></svg>',
    c:A+'<rect x="40" y="40" width="176" height="176" rx="12"/><line x1="176" y1="24" x2="176" y2="56"/><line x1="80" y1="24" x2="80" y2="56"/><line x1="40" y1="88" x2="216" y2="88"/><line x1="128" y1="120" x2="128" y2="184"/><line x1="96" y1="152" x2="160" y2="152"/></svg>',
    r:A+'<path d="M79.9 202.2A96 96 0 1 0 45.7 168l-13.4 40a8 8 0 0 0 10.1 10.1Z"/></svg>'};
  var L={m:'Áttekintés',n:'Értesítés',c:'Naptárba',r:'Kérés'};
  Array.prototype.forEach.call(document.querySelectorAll('#tb button[data-to]'),function(b){ var k=b.dataset.to, i=b.querySelector('i'); if(i&&I[k]) i.innerHTML=I[k];
    Array.prototype.forEach.call(b.childNodes,function(n){ if(n.nodeType===3&&n.textContent.trim()) n.textContent=L[k]||n.textContent; }); });
  Array.prototype.forEach.call(document.querySelectorAll('h2'),function(h){ h.textContent=strip(h.textContent); });
  Array.prototype.forEach.call(document.querySelectorAll('#rqt button'),function(b){ b.textContent=strip(b.textContent); });
  var h1=document.querySelector('.top h1'); if(h1) h1.textContent=strip(h1.textContent);

  /* v4: indulóképernyő, felcsúszó lapok, fő kártya élőben */
  try{
    var D=document, R=D.documentElement;
    var sp=D.getElementById('spl4'), seen=false; try{ seen=sessionStorage.getItem('fp_spl4')==='1'; sessionStorage.setItem('fp_spl4','1'); }catch(e){}
    if(!sp||seen||/[?&](open|duty)=/.test(location.search)||(window.matchMedia&&matchMedia('(prefers-reduced-motion: reduce)').matches)){ if(sp) sp.parentNode.removeChild(sp); R.style.setProperty('--d0','.05s'); }
    else { R.style.setProperty('--d0','1.15s'); setTimeout(function(){ if(sp.parentNode) sp.parentNode.removeChild(sp); },1800); }
    var act=D.querySelector('.pg.on'); if(act&&(act.dataset.pg==='n'||act.dataset.pg==='c'||act.dataset.pg==='f')&&window.fpCalTab) window.fpCalTab('m');
    requestAnimationFrame(function(){ R.classList.add('go4'); });
    D.getElementById('tb').addEventListener('click',function(){ R.classList.remove('go4'); void R.offsetWidth; R.style.setProperty('--d0','.02s'); R.classList.add('go4'); });
    var sh=function(k){ R.classList.remove('sh-n','sh-c','sh-f'); if(k) R.classList.add('sh-'+k); };
    D.getElementById('h4c').onclick=function(){ sh('c'); }; D.getElementById('h4f').onclick=function(){ sh('f'); }; D.getElementById('h4n').onclick=function(){ sh('n'); };
    D.getElementById('sh4bg').onclick=function(){ sh(''); };
    D.addEventListener('keydown',function(e){ if(e.key==='Escape') sh(''); });
    /* a felcsúszó lapok a .c rétegen belül a sötétítés ALÁ kerültek (nem lehetett kattintani) → a body-ba */
    if(R.classList.contains('ui-uj')) Array.prototype.forEach.call(D.querySelectorAll('.pg.sh4'),function(p){ D.body.appendChild(p); });
    Array.prototype.forEach.call(D.querySelectorAll('.pg.sh4'),function(p){ var y0=null,dy=0;
      p.addEventListener('touchstart',function(e){ if(p.scrollTop>0) return; y0=e.touches[0].clientY; dy=0; p.style.transition='none'; },{passive:true});
      p.addEventListener('touchmove',function(e){ if(y0==null) return; dy=Math.max(0,e.touches[0].clientY-y0); p.style.transform='translateY('+dy+'px)'; },{passive:true});
      p.addEventListener('touchend',function(){ if(y0==null) return; p.style.transition=''; p.style.transform=''; if(dy>90) sh(''); y0=null; dy=0; }); });
    var tbd=D.getElementById('tbd'), h4d=D.getElementById('h4d'); if(tbd&&h4d){ var ud=function(){ h4d.hidden=tbd.hidden; }; ud(); new MutationObserver(ud).observe(tbd,{attributes:true}); }
    var h=D.querySelector('.h4.now'), tmn=function(t){ var p=String(t||'').split(':'); return p.length>1 ? +p[0]*60 + +p[1] : NaN; };
    if(h){ var s=tmn(h.dataset.s), e=tmn(h.dataset.e), z=D.getElementById('h4z'), bb=D.getElementById('h4b'), bp=D.getElementById('h4p');
      var hm=function(x){ var a=Math.floor(x/60), b=x%60; return (a?a+' ó ':'')+b+' p'; };
      var tick=function(){ if(!(e>s)) return; var n=new Date(), c=n.getHours()*60+n.getMinutes(), w=Math.max(0,Math.min(100,(c-s)/(e-s)*100));
        if(z) z.textContent = c<s ? 'Kezdés '+hm(s-c)+' múlva' : c<e ? 'Zárásig '+hm(e-c) : 'Vége a mai műszaknak — szép munka!';
        if(bb) bb.style.width=w+'%'; if(bp) bp.textContent=Math.round(w)+'%'; };
      setTimeout(tick, parseFloat(getComputedStyle(R).getPropertyValue('--d0'))*1000+400); setInterval(tick,30000); }
    Array.prototype.forEach.call(D.querySelectorAll('.h4 [data-n]'),function(b){ var n=parseFloat(b.dataset.n)||0, half=n%1!==0, t0=0;
      var st=function(ts){ t0=t0||ts; var k=Math.min(1,(ts-t0)/1100), v=n*(1-Math.pow(1-k,3)); b.textContent = (k<1 ? Math.round(v) : (half ? String(n).replace('.',',') : n)); if(k<1) requestAnimationFrame(st); };
      setTimeout(function(){ requestAnimationFrame(st); }, parseFloat(getComputedStyle(R).getPropertyValue('--d0'))*1000+300); });
  }catch(e){}
  /* v4b (Martin, 2026-12-14): a próbához igazítva — fejléc, lista, lapok */
  try{
    var D2=document, top4=D2.querySelector('.top'), h1=top4&&top4.querySelector('h1'), img=top4&&top4.querySelector('img');
    if(h1){ var dd=new Date(), MN2=['JANUÁR','FEBRUÁR','MÁRCIUS','ÁPRILIS','MÁJUS','JÚNIUS','JÚLIUS','AUGUSZTUS','SZEPTEMBER','OKTÓBER','NOVEMBER','DECEMBER'], DN2=['VASÁRNAP','HÉTFŐ','KEDD','SZERDA','CSÜTÖRTÖK','PÉNTEK','SZOMBAT'];
      var dl4=D2.createElement('div'); dl4.className='dl4'; dl4.textContent=DN2[dd.getDay()]+', '+MN2[dd.getMonth()]+' '+dd.getDate()+'.'; h1.parentNode.insertBefore(dl4,h1);
      var wv=D2.createElement('span'); wv.className='wv4'; wv.textContent='👋'; h1.appendChild(wv);
      var nm=(h1.textContent.replace(/^Szia,\\s*/,'').replace(/[!👋\\s]+$/,'')||'').trim();
      if(img){ var av=D2.createElement('div'); av.className='av4'; av.textContent=(${JSON.stringify(nm || "")}||nm).split(/\\s+/).map(function(s){return s.charAt(0);}).slice(0,2).join('').toUpperCase()||'FP'; img.parentNode.insertBefore(av,img); } }
    /* lista: hét napja a csempén, első 5 + Mind */
    var DS=['V','H','K','Sze','Cs','P','Szo'], lis=D2.querySelectorAll('.lst4 li[data-k]');
    Array.prototype.forEach.call(lis,function(li,i){ var p=li.dataset.k.split('-').map(Number), s=li.querySelector('.dd small'); if(s) s.textContent=DS[new Date(p[0],p[1]-1,p[2]).getDay()]; if(i>=5) li.classList.add('mr4'); });
    var h2l=D2.querySelector('.lst4 h2'); if(h2l){ h2l.textContent='Következő műszakok'; if(lis.length>5){ var mb=D2.createElement('button'); mb.type='button'; mb.className='mind4'; mb.textContent='Mind ›'; h2l.appendChild(mb);
      mb.onclick=function(){ var o=D2.querySelector('.lst4').classList.toggle('all4'); mb.textContent=o?'Kevesebb ‹':'Mind ›'; }; } }
    /* értesítés lap: kapcsolók */
    var sw=D2.getElementById('sw4'), nb2=D2.getElementById('nb'), nx2=D2.getElementById('nx'), ns2=D2.getElementById('ns');
    if(sw&&nb2&&nx2){ var h2n=sw.previousElementSibling; if(h2n) h2n.textContent='Értesítések';
      var nt2=D2.getElementById('nt'); if(nt2) sw.parentNode.insertBefore(nt2,sw); if(nt2&&!/Főképernyő|főképernyő/.test(nt2.innerHTML)) nt2.textContent='A telefonod szól, ha változik a beosztásod.';
      sw.innerHTML='<div class="sr4 main"><i>🔔</i><span><b>Értesítés ezen a telefonon</b><small id="sw4s">kapcsold be egyszer</small></span><button type="button" class="tg4" id="tg4" aria-label="Értesítés"></button></div>'
        +'<div class="sr4"><i>📅</i><span><b>Új havi beosztás</b><small>amikor elkészül</small></span><em class="tg4 on dis"></em></div>'
        +'<div class="sr4"><i>✏️</i><span><b>Változás a beosztásban</b><small>ha valaki módosít</small></span><em class="tg4 on dis"></em></div>';
      var tg=D2.getElementById('tg4'), s4=D2.getElementById('sw4s');
      var sync=function(){ var can=!nb2.hidden||!nx2.hidden, on=!nx2.hidden; sw.hidden=!can; tg.classList.toggle('on',on); s4.textContent=on?'bekapcsolva ✓':'kapcsold be egyszer';
        Array.prototype.forEach.call(sw.querySelectorAll('em.tg4'),function(e){ e.classList.toggle('on',on); }); };
      tg.onclick=function(){ if(!nx2.hidden){ ns2.className='st'; ns2.textContent='Kikapcsolni a telefon beállításaiban tudod (Értesítések → Beosztás).'; return; } nb2.click(); };
      new MutationObserver(sync).observe(nb2,{attributes:true}); new MutationObserver(sync).observe(nx2,{attributes:true}); sync(); }
    var h2c=D2.querySelector('.pg[data-pg="c"] h2'); if(h2c) h2c.textContent='Telefon naptárába';
  }catch(e){}
})();
</script><script>
(function(){
  var D=document, dcm=D.getElementById('f4doc'), cam=D.getElementById('f4cam'), pk=D.getElementById('f4pick'), box=D.getElementById('f4l'), nm=D.getElementById('f4nm'), fx=D.getElementById('f4fx'); if(!cam||!box) return;
  try{ if(localStorage.getItem('fp_f4fx')==='0') fx.checked=false; fx.onchange=function(){ try{ localStorage.setItem('fp_f4fx', fx.checked?'1':'0'); }catch(e){} }; }catch(e){}
  var BASE=${JSON.stringify(o.base)}, list=[];
  function es(s){ return String(s||'').replace(/[&<>"]/g,function(c){ return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]; }); }
  var CLN={'ÁTVÉTELI_ELISMERVÉNY':'Átvételi elismervény','SZÁMLA':'Számla','ZÁRÁS':'Zárás','TÉVES_BEVITEL':'Téves bevitel','SZTORNÓ':'Sztornó','PÉNZ_KI':'Pénz ki','PÉNZ_BE':'Pénz be','LELTÁR':'Leltár'};
  function draw(){ box.innerHTML=list.map(function(x){ return '<div class="f4r '+(x.st||(x.p>=60?'run':''))+'">'+(x.th?'<img src="'+x.th+'" alt="">':'<i class="f4p">PDF</i>')+'<span><b>'+es(x.n)+'</b><small>'+(x.st==='ok'?(x.pend?'✓ Elküldve · 🔎 felismerés folyamatban…':'✓ Elküldve — a boltban a Fotók között látszik'):x.st==='err'?'⚠ '+es(x.err||'Nem sikerült, próbáld újra'):x.p>=60?'⬆ Küldés…':'Előkészítés…')+'</small>'+(x.cls||x.pdf?'<span class="f4c">'+(x.cls?'🏷️ Felismertem: '+es(CLN[x.cls]||x.cls):'')+(x.pdf?(x.cls?' · ':'')+'PDF':'')+'</span>':'')+(x.st?'':'<div class="f4bar"><i style="width:'+(x.p||8)+'%"></i></div>')+'</span></div>'; }).join(''); }
  function cvOf(src,max){ var w=src.naturalWidth||src.width, h=src.naturalHeight||src.height, k=Math.min(1,max/Math.max(w,h)), c=D.createElement('canvas'); c.width=Math.max(1,Math.round(w*k)); c.height=Math.max(1,Math.round(h*k)); var g=c.getContext('2d'); g.imageSmoothingQuality='high'; g.fillStyle='#fff'; g.fillRect(0,0,c.width,c.height); g.drawImage(src,0,0,c.width,c.height); return c; }
  /* ✨ feljavítás (Martin, 2026-12-14: „jó látható legyenek a képek”): szintek kifeszítése (a sötét/fakó kép kivilágosodik), enyhe világosítás, élesítés */
  function fix(c){ try{ var w=c.width, h=c.height, g=c.getContext('2d'), id=g.getImageData(0,0,w,h), p=id.data, N=w*h, hs=new Uint32Array(256), hr=new Uint32Array(256), hg=new Uint32Array(256), hb=new Uint32Array(256), i, j;
      for(i=0;i<p.length;i+=16){ hs[(p[i]*77+p[i+1]*150+p[i+2]*29)>>8]++; hr[p[i]]++; hg[p[i+1]]++; hb[p[i+2]]++; }
      var tot=0; for(i=0;i<256;i++) tot+=hs[i];
      function pc(H,f,top){ var s=0, k; if(top){ for(k=255;k>=0;k--){ s+=H[k]; if(s>tot*f) return k; } return 255; } for(k=0;k<256;k++){ s+=H[k]; if(s>tot*f) return k; } return 0; }
      /* fekete pont a sötét 0,5%-ból, fehér pont csatornánként a világos 1%-ból → a sárgás / szürke papír fehér lesz, az írás fekete */
      var lo=Math.min(pc(hs,.005,0),70), H3=[pc(hr,.01,1),pc(hg,.01,1),pc(hb,.01,1)], L3=[], a;
      for(a=0;a<3;a++){ var hi=Math.max(H3[a],lo+70), T=new Uint8Array(256); for(i=0;i<256;i++){ var t=(i-lo)/(hi-lo); t=t<0?0:t>1?1:t; T[i]=Math.round(Math.pow(t,.92)*255); } L3.push(T); }
      var Y=new Uint8Array(N); for(i=0,j=0;j<N;i+=4,j++){ p[i]=L3[0][p[i]]; p[i+1]=L3[1][p[i+1]]; p[i+2]=L3[2][p[i+2]]; Y[j]=(p[i]*77+p[i+1]*150+p[i+2]*29)>>8; }
      /* élesítés: a világosság-különbség a 3×3-as átlagtól (a betűk széle tisztább) */
      var B=new Uint8Array(N), x, y; for(y=1;y<h-1;y++){ var r=y*w; for(x=1;x<w-1;x++){ var q=r+x; B[q]=(Y[q-w-1]+Y[q-w]+Y[q-w+1]+Y[q-1]+Y[q]+Y[q+1]+Y[q+w-1]+Y[q+w]+Y[q+w+1])/9; } }
      for(y=1;y<h-1;y++){ for(x=1;x<w-1;x++){ var q2=y*w+x, d=(Y[q2]-B[q2])*.8; if(d>-3&&d<3) continue; var k2=q2*4; p[k2]=Math.max(0,Math.min(255,p[k2]+d)); p[k2+1]=Math.max(0,Math.min(255,p[k2+1]+d)); p[k2+2]=Math.max(0,Math.min(255,p[k2+2]+d)); } }
      g.putImageData(id,0,0); }catch(e){} return c; }
  function ocrOf(c){ var k=Math.min(1,1600/Math.max(c.width,c.height)), t=D.createElement('canvas'); t.width=Math.max(1,Math.round(c.width*k)); t.height=Math.max(1,Math.round(c.height*k)); var g=t.getContext('2d'); g.fillStyle='#fff'; g.fillRect(0,0,t.width,t.height); g.imageSmoothingQuality='high'; g.drawImage(c,0,0,t.width,t.height); var u=t.toDataURL('image/jpeg',.85); t.width=t.height=0; return u.split(',')[1]; }
  function jpeg(c,q){ return { url:c.toDataURL('image/jpeg',q), w:c.width, h:c.height }; }
  function thumb(c){ var k=Math.min(1,640/Math.max(c.width,c.height)), t=D.createElement('canvas'); t.width=Math.max(1,Math.round(c.width*k)); t.height=Math.max(1,Math.round(c.height*k)); var g=t.getContext('2d'); g.imageSmoothingQuality='high'; g.drawImage(c,0,0,t.width,t.height); var u=t.toDataURL('image/jpeg',.8); if(u.length>250000) u=t.toDataURL('image/jpeg',.6); return u; }
  function loadImg(f){ return new Promise(function(ok,no){ var u=URL.createObjectURL(f), im=new Image(); im.onload=function(){ ok({im:im,u:u}); }; im.onerror=function(){ URL.revokeObjectURL(u); no(new Error('Ezt a képet nem tudom megnyitni.')); }; im.src=u; }); }
  function b64(f){ return new Promise(function(ok,no){ var r=new FileReader(); r.onload=function(){ ok(String(r.result).split(',')[1]||''); }; r.onerror=function(){ no(new Error('Nem olvasható a fájl.')); }; r.readAsDataURL(f); }); }
  function one(f){
    var isPdf=/pdf/i.test(f.type)||/[.]pdf$/i.test(f.name||''), x={ n:(nm.value.trim()||(isPdf?(f.name||'PDF'):'Fotó')), p:10 };
    list.unshift(x); draw();
    var job = isPdf ? (f.size>8*1024*1024 ? Promise.reject(new Error('Túl nagy PDF (legfeljebb 8 MB).')) : b64(f).then(function(d){ return { kind:'pdf', d:d, th:'', w:0, h:0 }; }))
      : loadImg(f).then(function(r){ var c=cvOf(r.im,2600); URL.revokeObjectURL(r.u); if(fx&&fx.checked) fix(c); var big=jpeg(c,.88), sm={ url:thumb(c) }, oc=ocrOf(c); if(big.url.length>11000000) big=jpeg(c,.7); c.width=c.height=0; x.th=sm.url; x.p=35; draw(); return { kind:'img', d:big.url.split(',')[1], th:sm.url, w:big.w, h:big.h, ocr:[oc] }; });
    return send(x, job);
  }
  /* a felismerés a háttérben fut (2026-12-18): 3 mp-enként megnézzük, legfeljebb 15-ször */
  function poll(x,id,k){ setTimeout(function(){ fetch(BASE+'/phst?id='+encodeURIComponent(id)).then(function(r){ return r.json(); }).then(function(j){ if(j&&j.ok&&j.done){ x.pend=false; x.n=j.name||x.n; x.cls=j.cls||''; x.pdf=j.kind==='pdf'; draw(); return; } if(k<14) poll(x,id,k+1); else { x.pend=false; draw(); } }).catch(function(){ if(k<14) poll(x,id,k+1); else { x.pend=false; draw(); } }); }, 3000); }
  function send(x, job){
    return job.then(function(b){ b.name=nm.value.trim(); x.p=60; draw();
      return fetch(BASE+'/photo',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(b)}).then(function(r){ return r.json().catch(function(){ return {ok:false,error:'A szerver nem válaszolt.'}; }); }); })
      .then(function(j){ if(!j||!j.ok) throw new Error((j&&j.error)||'Nem sikerült elküldeni.'); x.st='ok'; x.n=j.name||x.n; x.cls=j.cls||''; x.pdf=j.kind==='pdf'; x.pend=!!j.pend; draw(); try{ navigator.vibrate&&navigator.vibrate(30); }catch(e){} if(j.pend&&j.id) poll(x,j.id,0); })
      .catch(function(e){ x.st='err'; x.err=(e&&e.message)||''; draw(); });
  }
  function go(inp){ var fs=Array.prototype.slice.call(inp.files||[]); inp.value=''; if(!fs.length) return; var p=Promise.resolve(); fs.forEach(function(f){ p=p.then(function(){ return one(f); }); }); p.then(function(){ nm.value=''; }); }
  cam.onchange=function(){ go(cam); }; pk.onchange=function(){ go(pk); };
  /* 📄 szkennelés: lap keresése, sarkok, kiegyenesítés (/cal-scan.js) → 1 oldal = kép, több = PDF; a szerver azonnal felismeri a fajtáját */
  var scP=null; function scLoad(){ if(window.fpCalScan) return Promise.resolve(); if(scP) return scP; scP=new Promise(function(ok,no){ var s=D.createElement('script'); s.src='/cal-scan.js?v=1'; s.onload=function(){ ok(); }; s.onerror=function(){ scP=null; no(new Error('A szkenner nem töltődött be — van net?')); }; D.head.appendChild(s); }); return scP; }
  try{ setTimeout(function(){ scLoad().catch(function(){}); }, 2500); }catch(e){}
  function blobOf(c,q){ return new Promise(function(ok){ c.toBlob(function(b){ ok(b); },'image/jpeg',q); }); }
  function scan(f){
    return scLoad().then(function(){ return window.fpCalScan(f); }).then(function(r){ if(!r||!r.pages||!r.pages.length) return;
      var P=r.pages, x={ n:nm.value.trim()||(P.length>1?'Dokumentum ('+P.length+' oldal)':'Dokumentum'), p:20, th:thumb(P[0]) }; list.unshift(x); draw();
      var oc=P.slice(0,4).map(ocrOf), job;
      /* Martin (2026-12-17): ami dokumentum, az PDF — egy oldal is */
      job=Promise.all(P.map(function(c){ return blobOf(c,.85).then(function(b){ return b.arrayBuffer().then(function(a){ return { u8:new Uint8Array(a), w:c.width, h:c.height }; }); }); }))
        .then(function(pg){ var pdf=window.fpCalScanPdf(pg); if(pdf.size>8*1024*1024) throw new Error('Túl nagy (legfeljebb 8 MB) — kevesebb oldallal próbáld.'); return b64(pdf).then(function(d){ return { kind:'pdf', d:d, th:x.th, w:0, h:0, ocr:oc }; }); });
      return send(x, job).then(function(){ P.forEach(function(c){ c.width=c.height=0; }); nm.value=''; });
    }).catch(function(e){ alert((e&&e.message)||'Nem sikerült a szkennelés.'); });
  }
  if(dcm) dcm.onchange=function(){ var f=dcm.files&&dcm.files[0]; dcm.value=''; if(f) scan(f); };
})();
</script>
</body></html>`;
}

/* JPEG (base64) → egyoldalas PDF (base64), külső könyvtár nélkül — a Munkaasztal jpgsToPdf-jének szerveres párja (Martin, 2026-12-17: „ami dokumentum, az PDF”) */
function jpgPdfB64(b64, w, h) {
  const bin = atob(b64), img = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) img[i] = bin.charCodeAt(i);
  const te = new TextEncoder(), parts = [], offs = []; let len = 0;
  const put = x => { const u = typeof x === "string" ? te.encode(x) : x; parts.push(u); len += u.length; };
  const obj = (k, body) => { offs[k] = len; put(k + " 0 obj\n"); body(); put("\nendobj\n"); };
  const W = 595.28, H = Math.round(W * h / w * 100) / 100, cs = `q ${W} 0 0 ${H} 0 0 cm /Im0 Do Q`;
  put("%PDF-1.4\n");
  obj(1, () => put("<< /Type /Catalog /Pages 2 0 R >>"));
  obj(2, () => put("<< /Type /Pages /Kids [3 0 R] /Count 1 >>"));
  obj(3, () => put(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${W} ${H}] /Resources << /XObject << /Im0 4 0 R >> >> /Contents 5 0 R >>`));
  obj(4, () => { put(`<< /Type /XObject /Subtype /Image /Width ${w} /Height ${h} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${img.length} >>\nstream\n`); put(img); put("\nendstream"); });
  obj(5, () => put(`<< /Length ${cs.length} >>\nstream\n${cs}\nendstream`));
  const xref = len;
  put("xref\n0 6\n0000000000 65535 f \n" + offs.slice(1, 6).map(o => String(o).padStart(10, "0") + " 00000 n \n").join(""));
  put(`trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`);
  const all = new Uint8Array(len); let p = 0; for (const u of parts) { all.set(u, p); p += u.length; }
  let s = ""; for (let i = 0; i < all.length; i += 0x8000) s += String.fromCharCode.apply(null, all.subarray(i, i + 0x8000));
  return btoa(s);
}

export async function onRequest(context) {
  const { request, env, params } = context;
  const seg = [].concat(params.p || []);
  if (seg.length === 1 && seg[0] === "_out") {
    if (request.method !== "POST") return txt("POST kell", 405);
    let sa0; try { sa0 = JSON.parse(env.FIREBASE_SA || ""); } catch (e) { sa0 = null; }
    if (!sa0 || !sa0.private_key) return json({ ok: false, error: "nosa" }, 503);
    try { return await handleOut(request, sa0, new URL(request.url).origin); } catch (e) { return json({ ok: false, error: String((e && e.message) || e) }, 502); }
  }
  if (seg.length <= 2 && seg[0] === "_tick") {
    let sa0; try { sa0 = JSON.parse(env.FIREBASE_SA || ""); } catch (e) { sa0 = null; }
    if (!sa0 || !sa0.private_key) return json({ ok: false, error: "nosa" }, 503);
    const origin = new URL(request.url).origin;
    let b = {}; if (request.method === "POST") b = await request.json().catch(() => ({}));
    const one = String(b.uid || seg[1] || "");
    try {
      if (one) { if (!/^[A-Za-z0-9]{6,64}$/.test(one)) return json({ ok: false, error: "uid" }, 400); return json(Object.assign({ ok: true }, await dutyTick(sa0, one, origin))); }
      const shops = await fsList(sa0, "boltok", ["loc"]), res = [];
      for (const x of shops.slice(0, 40)) res.push(await dutyTick(sa0, x.id, origin).catch(e => ({ uid: x.id, error: String((e && e.message) || e) })));
      return json({ ok: true, res: res.filter(r => r.n || r.error) });
    } catch (e) { return json({ ok: false, error: String((e && e.message) || e) }, 502); }
  }
  if (seg.length < 3 || seg.length > 4) return txt("Hiányos naptár link.", 404);
  let [uid, emp, tok, act] = seg; const isIcs = /\.ics$/i.test(tok); tok = tok.replace(/\.ics$/i, "");
  if (!/^[A-Za-z0-9]{6,64}$/.test(uid) || !/^[A-Za-z0-9_-]{2,40}$/.test(emp) || !/^[A-Za-z0-9]{16,64}$/.test(tok) || (act && !/^(push|notify|manifest|done|req|photo|phst)$/.test(act)) || (act && isIcs)) return txt("Hibás naptár link.", 404);
  const M = request.method;
  if (act === "push" || act === "notify" || act === "done" || act === "req" || act === "photo") { if (M !== "POST") return txt("POST kell", 405); }
  else if (M !== "GET" && M !== "HEAD") return txt("GET kell", 405);
  let sa; try { sa = JSON.parse(env.FIREBASE_SA || ""); } catch (e) { sa = null; }
  if (!sa || !sa.private_key) return txt("A naptár szolgáltatás nincs beállítva.", 503);
  const path = `boltok/${uid}/cal/${emp}`, url = new URL(request.url);
  const base = `${url.origin}/cal/${uid}/${emp}/${tok}`;
  try {
    const d = await fsGet(sa, path, ["t", "ics", "ev", "name", "sub", "subAll", "subAt", "push", "req", "solo"]);
    if (!d) return txt("Ez a naptár nem létezik (vagy törölték).", 404);
    if (!same(d.t, tok)) return txt("Ez a naptár link már nem érvényes.", 404);

    if (isIcs) {
      /* feliratkozás felismerése: ha naptár-app kéri (nem böngésző), feljegyezzük — legfeljebb 6 óránként írunk */
      const k = calKind(request.headers.get("user-agent"));
      if (k) {
        const all = String(d.subAll || "").split(",").filter(Boolean); const fresh = d.subAt && Date.now() - Date.parse(d.subAt) < 6 * 3600e3;
        if (!all.includes(k) || d.sub !== k || !fresh) { if (!all.includes(k)) all.push(k);
          context.waitUntil(fsPatch(sa, path, { sub: k, subAll: all.join(","), subAt: new Date() }).catch(() => {})); }
      }
      /* + ahol másik boltban helyettesít (a másik bolt küldte) */
      let ics = d.ics || ("BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//FirstPhone//Munkaasztal//HU\r\nX-WR-TIMEZONE:Europe/Budapest\r\n" + VTZ + "\r\nEND:VCALENDAR\r\n");
      try { const A = await awayOf(sa, uid, d.name); if (A.length) ics = ics.replace(/END:VCALENDAR\s*$/, awayIcs(A, emp) + "\r\nEND:VCALENDAR\r\n"); } catch (e) {}
      return new Response(ics, { headers: { "content-type": "text/calendar; charset=utf-8", "content-disposition": `inline; filename="beosztas.ics"`, "cache-control": "private, max-age=300" } });
    }
    if (act === "manifest") {
      return new Response(JSON.stringify({ name: "FirstPhone beosztás – " + (d.name || ""), short_name: "Beosztás", start_url: base, scope: "/cal/", display: "standalone", background_color: "#111116", theme_color: "#111116",
        icons: [{ src: "/cal-icon.png", sizes: "180x180", type: "image/png" }, { src: "/cal-icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" }] }), { headers: { "content-type": "application/manifest+json; charset=utf-8", "cache-control": "no-store" } });
    }
    if (act === "push") {
      const b = await request.json().catch(() => ({}));
      const L = (d.push || []).map(x => { try { return JSON.parse(x); } catch (e) { return null; } }).filter(Boolean);
      if (b.off) { const R = L.filter(x => x.endpoint !== b.off); await fsPatch(sa, path, { push: R.map(x => JSON.stringify(x)), pushN: R.length }); return json({ ok: true, n: R.length }); }
      const s = b.sub || {}; const ep = String(s.endpoint || "");
      if (!/^https:\/\/[^\s]{10,900}$/.test(ep) || !s.keys || !/^[A-Za-z0-9_-]{80,100}$/.test(s.keys.p256dh || "") || !/^[A-Za-z0-9_-]{16,30}$/.test(s.keys.auth || "")) return json({ ok: false, error: "hibás feliratkozás" }, 400);
      const R = L.filter(x => x.endpoint !== ep).concat([{ endpoint: ep, keys: { p256dh: s.keys.p256dh, auth: s.keys.auth }, ua: String(request.headers.get("user-agent") || "").slice(0, 160), at: Date.now() }]).slice(-5);
      await fsPatch(sa, path, { push: R.map(x => JSON.stringify(x)), pushN: R.length, pushAt: new Date() });
      return json({ ok: true, n: R.length });
    }
    /* 🙋 kérés a beosztáshoz: melyik napra, mit kér (nem tud jönni / csak DE / csak DU / szabadság / dolgozna), indokkal — a bolt Munkaasztala látja */
    if (act === "photo") {
      /* 📷 fotó / dokumentum a dolgozói appból → a bolt „Fotók és dokumentumok” listájába (boltok/{uid}/scan), ugyanúgy, mint a Munkaasztal fotózója (Martin, 2026-12-14) */
      const b = await request.json().catch(() => ({}));
      let kind = b.kind === "pdf" ? "pdf" : "img", data = String(b.d || "");
      if (!data || !/^[A-Za-z0-9+/=]+$/.test(data)) return json({ ok: false, error: "Hiányzik a kép." }, 400);
      if (data.length > 11500000) return json({ ok: false, error: "Túl nagy fájl (legfeljebb 8 MB)." }, 413);
      const th = /^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(String(b.th || "")) && String(b.th).length < 260000 ? String(b.th) : "";
      const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 6), CH = 700000, sp = `boltok/${uid}/scan/${id}`;
      const pad = v => String(v).padStart(2, "0"), bt = new Date(new Date().toLocaleString("en-US", { timeZone: "Europe/Budapest" }));
      const nm0 = String(b.name || "").replace(/[<>\n\r]/g, " ").trim().slice(0, 80);
      /* Martin (2026-12-14): a mai dátum mindig a névben */
      const dd = `${bt.getFullYear()}.${pad(bt.getMonth() + 1)}.${pad(bt.getDate())}.`;
      let nm = nm0 ? (nm0.includes(dd) ? nm0 : nm0.replace(/\s+/g, "_") + "_" + dd) : (kind === "pdf" ? "PDF_" : "FOTÓ_") + dd;
      /* 🏷️ azonnali felismerés (Martin, 2026-12-17): az app kis képeket is küld (ocr, oldalanként ≤4) → Workers AI kiolvassa → docCls → név + fajta.
         „Ami dokumentum, az PDF” (Martin, 2026-12-17): ha egy sima fotóról kiderül, hogy dokumentum, a JPEG-et egyoldalas PDF-be csomagoljuk.
         Ha a felismerés nem sikerül, ai:"" → a Munkaasztal később megpróbálja. */
      const OC = (Array.isArray(b.ocr) ? b.ocr : []).slice(0, 4).map(x => String(x || "")).filter(x => x.length > 200 && x.length < 2.6e6 && /^[A-Za-z0-9+/=]+$/.test(x));
      const at0 = Date.now(), W0 = Math.max(0, Math.round(+b.w || 0)), H0 = Math.max(0, Math.round(+b.h || 0));
      /* 2026-12-18 (Martin: „NAGYON lassú a feltöltése”): régen előbb kiolvasta (AI, oldalanként egymás után), csak utána mentett és válaszolt.
         Most azonnal ment és válaszol (ai:"run"), a felismerés + PDF-be csomagolás a háttérben fut (waitUntil, oldalak párhuzamosan);
         az app a /phst?id= kéréssel nézi meg az eredményt. */
      const aiGo = !!(env.AI && env.AI.run && OC.length);
      const n = Math.ceil(data.length / CH);
      await Promise.all(Array.from({ length: n }, (_, i) => fsPatch(sa, `${sp}/p/${i}`, { d: data.slice(i * CH, (i + 1) * CH) })));
      const ai = aiGo ? { ai: "run", aiRunAt: Date.now() } : {};
      await fsPatch(sa, sp, Object.assign({ name: nm, kind, mime: kind === "pdf" ? "application/pdf" : "image/jpeg", size: Math.round(data.length * .75), w: kind === "img" ? W0 : 0, h: kind === "img" ? H0 : 0, th, parts: n, by: String(d.name || "").slice(0, 60) + " (app)", dev: "app-" + emp, at: at0 }, ai));
      if (aiGo) context.waitUntil((async () => {
        try {
          let title = "";
          const R = await Promise.all(OC.map(x => readImg(env.AI, "data:image/jpeg;base64," + x).then(v => ocrSplit(v.raw))));
          const out = R.map((r, i) => { if (!title && r.title) title = r.title; return OC.length > 1 ? `— ${i + 1}. oldal —\n${r.text || ""}` : (r.text || ""); });
          const txt = out.join("\n\n").trim().slice(0, 60000), C = docCls(txt, at0);
          const up = { ai: "ok", txt, aiT: title.slice(0, 80), aiAt: Date.now() };
          if (C) { up.cls = C.cls; up.lt = C.lt ? 1 : 0; if (!nm0) up.name = C.name.slice(0, 90); }
          else if (!nm0 && title) up.name = (title.slice(0, 60) + "_" + dd).replace(/\s+/g, "_");
          if (C && kind === "img" && W0 > 0 && H0 > 0) {
            try { const pd = jpgPdfB64(data, W0, H0); if (pd.length <= 11500000) { const n2 = Math.ceil(pd.length / CH);
              await Promise.all(Array.from({ length: n2 }, (_, i) => fsPatch(sa, `${sp}/p/${i}`, { d: pd.slice(i * CH, (i + 1) * CH) })));
              Object.assign(up, { kind: "pdf", mime: "application/pdf", size: Math.round(pd.length * .75), w: 0, h: 0, parts: n2 }); } } catch (e) {}
          }
          await fsPatch(sa, sp, up);
        } catch (e) { try { await fsPatch(sa, sp, { ai: "" }); } catch (_) {} }
      })());
      return json({ ok: true, id, name: nm, kind, pend: aiGo ? 1 : 0 });
    }
    if (act === "phst") {
      /* a háttérben futó felismerés eredménye (az app 3 mp-enként kérdezi, legfeljebb ~45 mp-ig) */
      const id = String(url.searchParams.get("id") || "");
      if (!/^[a-z0-9]{6,20}$/.test(id)) return json({ ok: false }, 400);
      const x = await fsGet(sa, `boltok/${uid}/scan/${id}`, ["name", "cls", "kind", "ai", "dev"]).catch(() => null);
      if (!x || x.dev !== "app-" + emp) return json({ ok: false }, 404);
      return json({ ok: true, done: x.ai !== "run", name: x.name || "", cls: x.cls || "", kind: x.kind || "" });
    }
    if (act === "req") {
      const b = await request.json().catch(() => ({}));
      const L = (d.req || []).map(x => { try { return JSON.parse(x); } catch (e) { return null; } }).filter(Boolean);
      const today = budaToday(), lim = new Date(Date.parse(today + "T00:00:00Z") - 31 * 864e5).toISOString().slice(0, 10);
      let R2 = L.filter(x => x && x.d >= lim);
      if (b.del) R2 = R2.filter(x => x.id !== String(b.del));
      else {
        const dd = String(b.d || ""), t = String(b.t || ""), why = String(b.why || "").replace(/[<>\n\r]/g, " ").trim().slice(0, 160);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(dd) || dd < today || dd > new Date(Date.parse(today + "T00:00:00Z") + 200 * 864e5).toISOString().slice(0, 10)) return json({ ok: false, error: "Válassz egy mai vagy későbbi napot." }, 400);
        if (!/^(off|am|pm|free|want|tm)$/.test(t)) return json({ ok: false, error: "Válaszd ki, mit kérsz." }, 400);
        let tm = "";
        if (t === "tm") { const tf = String(b.tf || ""), te = String(b.te || ""); if (!/^\d{2}:\d{2}$/.test(tf) || !/^\d{2}:\d{2}$/.test(te) || te <= tf) return json({ ok: false, error: "Add meg, mettől meddig tudsz dolgozni." }, 400); tm = tf + "-" + te; }
        R2 = R2.filter(x => !(x.d === dd && x.t === t));
        R2.push(Object.assign({ id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), d: dd, t, why, at: Date.now(), src: "tel" }, tm ? { tm } : {}));
      }
      R2 = R2.sort((x, y) => x.d.localeCompare(y.d)).slice(-60);
      await fsPatch(sa, path, { req: R2.map(x => JSON.stringify(x)), reqAt: new Date() });
      return json({ ok: true, req: R2 });
    }
    if (act === "done") {
      const b = await request.json().catch(() => ({}));
      const bolt = b.src === "bolt";
      return json(await dutyDone(sa, uid, b.d, b.k, bolt ? (String(b.by || "").replace(/[<>|\n]/g, " ").trim().slice(0, 40) ? String(b.by).replace(/[<>|\n]/g, " ").trim().slice(0, 40) + " (a boltból)" : "a bolt (Munkaasztal)") : d.name, bolt ? "bolt" : b.src === "page" ? "oldal" : "értesítés", !!b.undo));
    }
    if (act === "notify") {
      const b = await request.json().catch(() => ({}));
      const title = b.test ? "🔔 Próba értesítés" : String(b.title || "").slice(0, 90), body = b.test ? "Így szól, ha jön az új havi beosztás, vagy változik a tiéd — koppints rá, és megnyílik a naptárad." : String(b.body || "").slice(0, 400);
      if (!title) return json({ ok: false, error: "nincs cím" }, 400);
      /* rákattintva a naptár nyíljon meg, azon a napon */
      const r = await pushTo(sa, path, d, base, url.origin, title, body, b.d, b.test ? "fp-cal-test" : "fp-cal-" + Date.now());
      return json(Object.assign({ ok: true }, r));
    }
    let vk = ""; try { vk = (await vapid(sa)).pub; } catch (e) {}
    let ev = String(d.ev || "");
    try { const A = await awayOf(sa, uid, d.name); if (A.length) ev = ev.split("\n").filter(Boolean).concat(A.map(x => [x.d, x.ts, x.te, x.p, "", x.at].join("|"))).sort().join("\n"); } catch (e) {}
    let shop = ""; try { const sh = await fsGet(sa, "boltok/" + uid, ["loc", "place"]); if (sh && sh.loc) shop = "FirstPhone " + sh.loc + (sh.place ? " " + String(sh.place).split(/[,(]/)[0].trim() : ""); } catch (e) {}
    let duty = []; try { duty = await dutyFor(sa, uid, d.ev); } catch (e) {}
    if (duty.some(x => !x.done)) context.waitUntil(dutyTick(sa, uid, url.origin).catch(() => {}));
    const reqs = (d.req || []).map(x => { try { return JSON.parse(x); } catch (e) { return null; } }).filter(x => x && x.d >= budaToday());
    return new Response(page({ name: d.name, ev, base, ics: base + ".ics", web: base + ".ics", vapid: vk, shop, duty, reqs, solo: !!d.solo }), { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-robots-tag": "noindex" } });
  } catch (e) {
    return errPage(String((e && e.message) || e));
  }
}
