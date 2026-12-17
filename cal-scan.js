/* FirstPhone Munkaasztal — 📄 dokumentum-szkenner a dolgozói apphoz (/cal/…)
   A lap felismerése, a 4 sarok igazítása, kiegyenesítés és feljavítás — ugyanaz az algoritmus, mint a Munkaasztal fotózójában
   (index.html, „dokumentum felismerése, kiegyenesítése és javítása” rész; ha ott javítasz, ide is másold).
   Használat: window.fpCalScan(file) → Promise<{ pages:[canvas, …] } | null>  (több oldal: „Következő oldal”) */
(function(){
  "use strict";
  function loadImg(file){ return new Promise((res, rej)=>{ const u = URL.createObjectURL(file), im = new Image(); im.onload = ()=> res({ im, u }); im.onerror = ()=>{ URL.revokeObjectURL(u); rej(new Error("Ezt a képet nem tudom megnyitni.")); }; im.src = u; }); }
  const E = t=> String(t == null ? "" : t).replace(/[&<>"']/g, c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
  function srcCanvas(im, max){ const W = im.naturalWidth || im.width, H = im.naturalHeight || im.height, k = Math.min(1, max / Math.max(W, H)), c = document.createElement("canvas"); c.width = Math.max(1, Math.round(W * k)); c.height = Math.max(1, Math.round(H * k)); const x = c.getContext("2d"); x.fillStyle = "#fff"; x.fillRect(0, 0, c.width, c.height); x.drawImage(im, 0, 0, c.width, c.height); return c; }
  function otsu(g){ const h = new Float64Array(256); for(let i = 0; i < g.length; i++) h[g[i]]++; const N = g.length; let sum = 0; for(let i = 0; i < 256; i++) sum += i * h[i];
    let sB = 0, wB = 0, best = 0, t = 128; for(let i = 0; i < 256; i++){ wB += h[i]; if(!wB) continue; const wF = N - wB; if(!wF) break; sB += i * h[i]; const mB = sB / wB, mF = (sum - sB) / wF, v = wB * wF * (mB - mF) * (mB - mF); if(v > best){ best = v; t = i; } } return t; }
  /* a papír: a legnagyobb világos (vagy ha az egész világos: a legnagyobb sötétebb-hátterű) folt → 4 sarok */
  function segQuad(src){
    const W = src.width, H = src.height, k = Math.min(1, 320 / Math.max(W, H)), w = Math.max(8, Math.round(W * k)), h = Math.max(8, Math.round(H * k));
    const c = document.createElement("canvas"); c.width = w; c.height = h; const x = c.getContext("2d"); x.drawImage(src, 0, 0, w, h);
    const d = x.getImageData(0, 0, w, h).data, g = new Uint8Array(w * h);
    for(let i = 0, j = 0; j < g.length; i += 4, j++) g[j] = (d[i] * 299 + d[i + 1] * 587 + d[i + 2] * 114) / 1000;
    const b = new Uint8Array(g.length); for(let y = 0; y < h; y++) for(let x2 = 0; x2 < w; x2++){ let s = 0, n = 0; for(let dy = -2; dy <= 2; dy++){ const yy = y + dy; if(yy < 0 || yy >= h) continue; for(let dx = -2; dx <= 2; dx++){ const xx = x2 + dx; if(xx < 0 || xx >= w) continue; s += g[yy * w + xx]; n++; } } b[y * w + x2] = s / n; }
    const t = otsu(b), full = { pts:[[W * .03, H * .03], [W * .97, H * .03], [W * .97, H * .97], [W * .03, H * .97]], auto:false };
    const comp = bright=>{ const lab = new Int32Array(w * h), st = new Int32Array(w * h); let best = null, id = 0;
      for(let p = 0; p < w * h; p++){ if(lab[p] || (bright ? b[p] <= t : b[p] > t)) continue; id++; let sp = 0, n = 0, tl = [1e9, 0, 0], br = [-1e9, 0, 0], tr = [-1e9, 0, 0], bl = [1e9, 0, 0], edge = 0; st[sp++] = p; lab[p] = id;
        while(sp){ const q = st[--sp], qx = q % w, qy = (q - qx) / w; n++; if(qx === 0 || qy === 0 || qx === w - 1 || qy === h - 1) edge++;
          const s1 = qx + qy, s2 = qx - qy; if(s1 < tl[0]) tl = [s1, qx, qy]; if(s1 > br[0]) br = [s1, qx, qy]; if(s2 > tr[0]) tr = [s2, qx, qy]; if(s2 < bl[0]) bl = [s2, qx, qy];
          const nb = [qx > 0 ? q - 1 : -1, qx < w - 1 ? q + 1 : -1, qy > 0 ? q - w : -1, qy < h - 1 ? q + w : -1];
          for(const r of nb){ if(r < 0 || lab[r] || (bright ? b[r] <= t : b[r] > t)) continue; lab[r] = id; st[sp++] = r; } }
        if(!best || n > best.n) best = { n, edge, q:[tl, tr, br, bl].map(v=> [v[1] / k, v[2] / k]) }; }
      return best; };
    let C = comp(true);
    const area = q=>{ let a = 0; for(let i = 0; i < 4; i++){ const [x1, y1] = q[i], [x2, y2] = q[(i + 1) % 4]; a += x1 * y2 - x2 * y1; } return Math.abs(a / 2); };
    const ok = C2=> C2 && C2.n > w * h * .12 && C2.n < w * h * .97 && area(C2.q) > W * H * .12 && C2.edge < (w + h) * 1.2;
    if(!ok(C)){ const C2 = comp(false); if(ok(C2) && C2.n < w * h * .9) C = C2; else if(!C || !(C.n > w * h * .12)) return full; }
    if(!ok(C)) return full;
    /* kicsit kifelé toljuk, hogy a lap széle is benne legyen */
    const cx = C.q.reduce((a, p)=> a + p[0], 0) / 4, cy = C.q.reduce((a, p)=> a + p[1], 0) / 4;
    return { pts:C.q.map(([px, py])=> [Math.max(0, Math.min(W, cx + (px - cx) * 1.01)), Math.max(0, Math.min(H, cy + (py - cy) * 1.01))]), auto:true };
  }
  /* 📐 a lap széleinek keresése: élek (színes is) → Hough-egyenesek → a legnagyobb, minden oldalán éllel alátámasztott négyszög.
     Ha így nem megy: a régi módszer (legnagyobb világos folt), végül a teljes kép. */
  function edgeQuad(src){
    const W = src.width, H = src.height, k = Math.min(1, 420 / Math.max(W, H)), w = Math.max(16, Math.round(W * k)), h = Math.max(16, Math.round(H * k)), N = w * h;
    const c = document.createElement("canvas"); c.width = w; c.height = h; const x = c.getContext("2d"); x.imageSmoothingQuality = "high"; x.drawImage(src, 0, 0, w, h);
    const d = x.getImageData(0, 0, w, h).data, ch = [new Float32Array(N), new Float32Array(N), new Float32Array(N)]; c.width = c.height = 0;
    for(let j = 0, i = 0; j < N; j++, i += 4){ ch[0][j] = d[i]; ch[1][j] = d[i + 1]; ch[2][j] = d[i + 2]; }
    const bl = ch.map(a=> boxBlur(boxBlur(a, w, h, 1), w, h, 1));
    const mag = new Float32Array(N), ang = new Float32Array(N);
    for(let y = 1; y < h - 1; y++) for(let x2 = 1; x2 < w - 1; x2++){ const j = y * w + x2; let bm = 0, bgx = 0, bgy = 0;
      for(let q = 0; q < 3; q++){ const a = bl[q]; const gx = a[j - w + 1] + 2 * a[j + 1] + a[j + w + 1] - a[j - w - 1] - 2 * a[j - 1] - a[j + w - 1], gy = a[j + w - 1] + 2 * a[j + w] + a[j + w + 1] - a[j - w - 1] - 2 * a[j - w] - a[j - w + 1], m = gx * gx + gy * gy; if(m > bm){ bm = m; bgx = gx; bgy = gy; } }
      mag[j] = Math.sqrt(bm); ang[j] = Math.atan2(bgy, bgx); }
    const srt = Float32Array.from(mag).sort(), thr = Math.max(30, srt[Math.floor(N * .85)]);
    /* vékony élek: csak a gradiens irányában helyi maximum */
    const E = new Uint8Array(N);
    for(let y = 1; y < h - 1; y++) for(let x2 = 1; x2 < w - 1; x2++){ const j = y * w + x2, m = mag[j]; if(m < thr) continue; const dx = Math.round(Math.cos(ang[j])), dy = Math.round(Math.sin(ang[j]));
      if(m >= mag[j + dy * w + dx] && m >= mag[j - dy * w - dx]) E[j] = 1; }
    const NT = 180, D = Math.ceil(Math.hypot(w, h)), NR = 2 * D + 1, acc = new Float32Array(NT * NR), cs = new Float32Array(NT), sn = new Float32Array(NT);
    for(let t = 0; t < NT; t++){ cs[t] = Math.cos(t * Math.PI / NT); sn[t] = Math.sin(t * Math.PI / NT); }
    for(let y = 1; y < h - 1; y++) for(let x2 = 1; x2 < w - 1; x2++){ const j = y * w + x2; if(!E[j]) continue; let t0 = Math.round(((ang[j] % Math.PI) + Math.PI) % Math.PI / Math.PI * NT);
      for(let dt = -5; dt <= 5; dt++){ const t = (t0 + dt + NT) % NT, r = Math.round(x2 * cs[t] + y * sn[t]) + D; acc[t * NR + r] += 1; } }
    /* csúcsok (helyi maximumok) */
    const minV = Math.min(w, h) * .14, peaks = [];
    for(let t = 0; t < NT; t++) for(let r = 1; r < NR - 1; r++){ const v = acc[t * NR + r]; if(v < minV) continue; let mx = true;
      for(let dt = -4; dt <= 4 && mx; dt++){ const tt = t + dt; for(let dr = -6; dr <= 6; dr++){ if(!dt && !dr) continue; let T = tt, R = r + dr; if(T < 0){ T += NT; R = 2 * D - R; } else if(T >= NT){ T -= NT; R = 2 * D - R; } if(R < 0 || R >= NR) continue; const u = acc[T * NR + R]; if(u > v || (u === v && (dt < 0 || (dt === 0 && dr < 0)))){ mx = false; break; } } }
      if(mx) peaks.push({ t, r:r - D, v }); }
    peaks.sort((a, b)=> b.v - a.v);
    const L = peaks.slice(0, 24).map(p=> ({ c:cs[p.t], s:sn[p.t], r:p.r, th:p.t * 180 / NT }));
    const hor = L.filter(l=> Math.abs(l.th - 90) < 38), ver = L.filter(l=> l.th < 52 || l.th > 128);
    const inter = (a, b)=>{ const det = a.c * b.s - a.s * b.c; if(Math.abs(det) < 1e-6) return null; return [(a.r * b.s - a.s * b.r) / det, (a.c * b.r - a.r * b.c) / det]; };
    /* egy oldal alátámasztása: a szakasz mentén hány ponton van él (±1 px) */
    const sup = (p, q)=>{ const len = Math.hypot(q[0] - p[0], q[1] - p[1]), n = Math.max(2, Math.round(len)); let hit = 0, inn = 0;
      for(let i = 0; i <= n; i++){ const X = Math.round(p[0] + (q[0] - p[0]) * i / n), Y = Math.round(p[1] + (q[1] - p[1]) * i / n); if(X < 2 || Y < 2 || X >= w - 2 || Y >= h - 2) continue; inn++;
        let f = 0; for(let dy = -1; dy <= 1 && !f; dy++) for(let dx = -1; dx <= 1; dx++) if(E[(Y + dy) * w + X + dx]){ f = 1; break; } hit += f; }
      return { s:inn ? hit / inn : 0, f:inn / (n + 1) }; };
    let best = null;
    const yAt = l=> (l.r - l.c * w / 2) / (l.s || 1e-6), xAt = l=> (l.r - l.s * h / 2) / (l.c || 1e-6);
    for(let i = 0; i < hor.length; i++) for(let i2 = i + 1; i2 < hor.length; i2++){ let A = hor[i], B = hor[i2]; if(yAt(A) > yAt(B)) [A, B] = [B, A]; if(yAt(B) - yAt(A) < h * .18) continue;
      for(let j = 0; j < ver.length; j++) for(let j2 = j + 1; j2 < ver.length; j2++){ let C = ver[j], D2 = ver[j2]; if(xAt(C) > xAt(D2)) [C, D2] = [D2, C]; if(xAt(D2) - xAt(C) < w * .18) continue;
        const q = [inter(A, C), inter(A, D2), inter(B, D2), inter(B, C)]; if(q.some(p=> !p || p[0] < -w * .12 || p[1] < -h * .12 || p[0] > w * 1.12 || p[1] > h * 1.12)) continue;
        let ar = 0, cv = true; for(let e = 0; e < 4; e++){ const [x1, y1] = q[e], [x2, y2] = q[(e + 1) % 4], [x3, y3] = q[(e + 2) % 4]; ar += x1 * y2 - x2 * y1; if((x2 - x1) * (y3 - y2) - (y2 - y1) * (x3 - x2) <= 0) cv = false; }
        ar = Math.abs(ar) / 2; if(!cv || ar < w * h * .15) continue;
        const S = [0, 1, 2, 3].map(e=> sup(q[e], q[(e + 1) % 4])); const IN = S.filter(z=> z.f > .25); if(IN.length < 3 || IN.some(z=> z.s < .26)) continue;
        const ms = S.reduce((a, z)=> a + z.s * z.f, 0) / S.reduce((a, z)=> a + z.f, 0); if(ms < .6 || IN.filter(z=> z.s < .5).length > 1) continue;
        const sc = ar / (w * h) * (.4 + ms);
        if(!best || sc > best.sc) best = { sc, q, ms }; } }
    if(!best) return null;
    const cx = best.q.reduce((a, p)=> a + p[0], 0) / 4, cy = best.q.reduce((a, p)=> a + p[1], 0) / 4;
    /* egy hajszállal befelé, hogy az asztal széle ne látsszon */
    return { pts:best.q.map(([px, py])=> [Math.max(0, Math.min(W, (cx + (px - cx) * .993) / k)), Math.max(0, Math.min(H, (cy + (py - cy) * .993) / k))]), auto:true, ms:best.ms };
  }
  function detectQuad(src){ let e = null; try{ e = edgeQuad(src); }catch(er){} return e || segQuad(src); }
  /* 4 pont → 4 pont: homográfia (kimenet → forrás) */
  function homog(dst, src){ const A = [], B = [];
    for(let i = 0; i < 4; i++){ const [u, v] = dst[i], [x, y] = src[i]; A.push([u, v, 1, 0, 0, 0, -u * x, -v * x]); B.push(x); A.push([0, 0, 0, u, v, 1, -u * y, -v * y]); B.push(y); }
    for(let c = 0; c < 8; c++){ let p = c; for(let r = c + 1; r < 8; r++) if(Math.abs(A[r][c]) > Math.abs(A[p][c])) p = r; [A[c], A[p]] = [A[p], A[c]]; [B[c], B[p]] = [B[p], B[c]];
      for(let r = 0; r < 8; r++){ if(r === c) continue; const f = A[r][c] / A[c][c]; for(let k = c; k < 8; k++) A[r][k] -= f * A[c][k]; B[r] -= f * B[c]; } }
    return B.map((v, i)=> v / A[i][i]); }
  function warp(src, q, maxOut){
    const dd = (a, b)=> Math.hypot(a[0] - b[0], a[1] - b[1]);
    let ow = Math.max(dd(q[0], q[1]), dd(q[3], q[2])), oh = Math.max(dd(q[0], q[3]), dd(q[1], q[2])); const k = Math.min(1, maxOut / Math.max(ow, oh)); ow = Math.max(8, Math.round(ow * k)); oh = Math.max(8, Math.round(oh * k));
    const Hm = homog([[0, 0], [ow, 0], [ow, oh], [0, oh]], q), [a, b2, c, d, e, f, g, h] = Hm;
    const sw = src.width, sh = src.height, sd = src.getContext("2d").getImageData(0, 0, sw, sh).data;
    const out = document.createElement("canvas"); out.width = ow; out.height = oh; const ox = out.getContext("2d"), od = ox.createImageData(ow, oh), O = od.data;
    for(let v = 0; v < oh; v++){ for(let u = 0; u < ow; u++){ const z = g * u + h * v + 1, X = (a * u + b2 * v + c) / z, Y = (d * u + e * v + f) / z;
        const x0 = Math.max(0, Math.min(sw - 2, X | 0)), y0 = Math.max(0, Math.min(sh - 2, Y | 0)), fx = Math.max(0, Math.min(1, X - x0)), fy = Math.max(0, Math.min(1, Y - y0)), o = (v * ow + u) * 4;
        const i00 = (y0 * sw + x0) * 4, i10 = i00 + 4, i01 = i00 + sw * 4, i11 = i01 + 4;
        for(let ch = 0; ch < 3; ch++) O[o + ch] = (sd[i00 + ch] * (1 - fx) + sd[i10 + ch] * fx) * (1 - fy) + (sd[i01 + ch] * (1 - fx) + sd[i11 + ch] * fx) * fy;
        O[o + 3] = 255; } }
    ox.putImageData(od, 0, 0); return out; }
  /* javítás (2026-10): a papír színe és árnyéka csatornánként kiszámolva → fehér papír, valódi színek,
     a halvány írás (pl. hőpapír blokk) magától erősebb, a betűk élesítve — „bw”: éles fekete-fehér, „orig”: csak kiegyenesítve */
  function boxBlur(a, w, h, r){ const t = new Float32Array(a.length), o = new Float32Array(a.length), n = 2 * r + 1;
    for(let y = 0; y < h; y++){ const row = y * w; let s = 0; for(let k = -r; k <= r; k++) s += a[row + Math.min(w - 1, Math.max(0, k))];
      for(let x = 0; x < w; x++){ t[row + x] = s / n; s += a[row + Math.min(w - 1, x + r + 1)] - a[row + Math.max(0, x - r)]; } }
    for(let x = 0; x < w; x++){ let s = 0; for(let k = -r; k <= r; k++) s += t[Math.min(h - 1, Math.max(0, k)) * w + x];
      for(let y = 0; y < h; y++){ o[y * w + x] = s / n; s += t[Math.min(h - 1, y + r + 1) * w + x] - t[Math.max(0, y - r) * w + x]; } }
    return o; }
  function gridMorph(a, w, h, dil){ const o = new Float32Array(a.length);
    for(let y = 0; y < h; y++) for(let x = 0; x < w; x++){ let v = a[y * w + x];
      for(let dy = -1; dy <= 1; dy++){ const Y = y + dy; if(Y < 0 || Y >= h) continue; for(let dx = -1; dx <= 1; dx++){ const X = x + dx; if(X < 0 || X >= w) continue; const q = a[Y * w + X]; if(dil ? q > v : q < v) v = q; } }
      o[y * w + x] = v; } return o; }
  /* a papír (háttér) becslése: kis blokkok legvilágosabb pontja → „zárás” (a szöveg kiesik) → simítás → teljes méret */
  function paperBg(cv){
    const w = cv.width, h = cv.height, hw = Math.max(1, w >> 1), hh = Math.max(1, h >> 1);
    const hc = document.createElement("canvas"); hc.width = hw; hc.height = hh; const hx = hc.getContext("2d"); hx.imageSmoothingQuality = "medium"; hx.drawImage(cv, 0, 0, hw, hh);
    const d = hx.getImageData(0, 0, hw, hh).data, B = Math.max(3, Math.round(Math.max(hw, hh) / 200)), gw = Math.ceil(hw / B), gh = Math.ceil(hh / B), G = gw * gh;
    const M = [new Float32Array(G), new Float32Array(G), new Float32Array(G)], Ly = new Float32Array(G), HN = hw * hh;
    /* előbb kicsit elmossuk (3×3), hogy a zaj ne emelje meg a „legvilágosabb pontot” (főleg sötét / árnyékos fotón) */
    const C3 = [0, 1, 2].map(c=>{ const a = new Float32Array(HN); for(let j = 0; j < HN; j++) a[j] = d[j * 4 + c]; return boxBlur(a, hw, hh, 1); });
    for(let y = 0; y < hh; y++){ const gy = ((y / B) | 0) * gw; for(let x = 0; x < hw; x++){ const j = y * hw + x, g = gy + ((x / B) | 0), r = C3[0][j], gg = C3[1][j], bb = C3[2][j], l = r * .299 + gg * .587 + bb * .114;
      if(l > Ly[g]) Ly[g] = l; if(r > M[0][g]) M[0][g] = r; if(gg > M[1][g]) M[1][g] = gg; if(bb > M[2][g]) M[2][g] = bb; } }
    const srt = Float32Array.from(Ly).sort(), ref = Math.max(40, srt[Math.floor(G * .95)]);
    const img = hx.createImageData(gw, gh), o = img.data;
    for(let c = 0; c < 3; c++){ let a = gridMorph(gridMorph(M[c], gw, gh, true), gw, gh, false); a = gridMorph(gridMorph(a, gw, gh, true), gw, gh, false);
      const cs = Float32Array.from(a).sort(), fl = Math.max(12, cs[Math.floor(G * .95)] * .3);
      for(let g = 0; g < G; g++) if(a[g] < fl) a[g] = fl;
      a = boxBlur(a, gw, gh, 1);
      for(let g = 0; g < G; g++) o[g * 4 + c] = Math.max(1, Math.min(255, a[g])); }
    for(let g = 0; g < G; g++) o[g * 4 + 3] = 255;
    const gc = document.createElement("canvas"); gc.width = gw; gc.height = gh; gc.getContext("2d").putImageData(img, 0, 0);
    const bc = document.createElement("canvas"); bc.width = w; bc.height = h; const bx = bc.getContext("2d"); bx.imageSmoothingEnabled = true; bx.imageSmoothingQuality = "high";
    bx.drawImage(gc, 0, 0, gw * B * 2, gh * B * 2);
    const bg = bx.getImageData(0, 0, w, h).data; hc.width = hc.height = gc.width = gc.height = bc.width = bc.height = 0;   /* vászonmemória vissza (iPhone) */
    return { bg, ref }; }
  function enhance(cv, mode, qa){
    if(mode === "orig") return cv;
    const w = cv.width, h = cv.height, N = w * h, x = cv.getContext("2d"), id = x.getImageData(0, 0, w, h), p = id.data, col = mode !== "bw";
    /* 1) fehéregyensúly + árnyék eltüntetése: minden csatorna osztva a papír színével (Y = világosság, cr / cb = szín) */
    const Y = new Float32Array(N), cr = col ? new Float32Array(N) : null, cb = col ? new Float32Array(N) : null, amp = new Uint8Array(N), hist = new Uint32Array(384);
    { const { bg, ref } = paperBg(cv);
      for(let j = 0, i = 0; j < N; j++, i += 4){ const r = p[i] * 255 / bg[i], g = p[i + 1] * 255 / bg[i + 1], b = p[i + 2] * 255 / bg[i + 2], l = r * .299 + g * .587 + b * .114;
        Y[j] = l; if(col){ cr[j] = r - l; cb[j] = b - l; } hist[l > 383 ? 383 : l | 0]++;
        const bl2 = bg[i] * .299 + bg[i + 1] * .587 + bg[i + 2] * .114; amp[j] = Math.max(10, Math.min(40, 10 * ref / (bl2 || 1))); } }   /* árnyékban a zaj is erősebb (×1…×4) */
    /* 2) a papír csúcsa és zaja (bal oldali félszélesség) → fehér pont; fekete pont = a legsötétebb írás */
    let pk = 160; for(let v = 160, mx = -1; v < 384; v++) if(hist[v] > mx){ mx = hist[v]; pk = v; }
    let lo = pk; while(lo > 0 && hist[lo] > hist[pk] * .5) lo--; const sig = Math.max(2.5, (pk - lo) / 1.18);
    const wp = Math.max(150, pk - Math.max(8, 2.4 * sig));
    let ink = 0; for(let v = 0; v < wp * .78; v++) ink += hist[v];
    let bp = 0; if(ink > N * .0015){ let s = 0, lim = ink * .03; for(let v = 0; v < 384; v++){ s += hist[v]; if(s >= lim){ bp = v; break; } } }
    bp = Math.min(bp, wp - 70);
    const faded = bp > 70;   /* halvány írás (hőpapír, ceruza) → erősebb görbe */
    /* 3) zajos részek simítása (csak ahol nincs él) */
    { const b1 = boxBlur(Y, w, h, 1); for(let j = 0; j < N; j++){ const sl = sig * amp[j] / 10; if(sl < 3.5) continue; const dd = Y[j] - b1[j], lim = 2.2 * sl; if(dd > -lim && dd < lim) Y[j] = b1[j]; } }
    const bz = qa && qa.blur ? Math.max(0, Math.min(1.2, (qa.blur - .2) / .2)) : 0;   /* elmosódott fotó → erősebb, szélesebb élesítés */
    const r = Math.max(1, Math.round(Math.max(w, h) / 1500)) + (bz > .6 ? 1 : 0), bl = boxBlur(Y, w, h, r), amt = (mode === "bw" ? 1.3 : faded ? 1.2 : .95) * (1 + bz * .8);
    const gam = mode === "bw" ? 1 : faded ? 1.7 : 1.3 - bz * .12;
    /* színzaj ellen: a szín 5×5-ös átlaga — a pecsét / toll színe megmarad, a pöttyök eltűnnek */
    const cR = col ? boxBlur(cr, w, h, 2) : null, cB = col ? boxBlur(cb, w, h, 2) : null;
    for(let j = 0, i = 0; j < N; j++, i += 4){
      const sl = sig * amp[j] / 10, th = Math.max(2, sl * .9), wpl = Math.max(150, pk - Math.max(8, 2.4 * sl)), k = 1 / Math.max(40, wpl - bp);
      let dl = Y[j] - bl[j]; if(dl > -th && dl < th) dl = 0; dl *= amt;
      let t = (Y[j] + dl - bp) * k; t = t <= 0 ? 0 : t >= 1 ? 1 : t;
      if(!col){ let v = (t - .6) / .32; v = v < 0 ? 0 : v > 1 ? 1 : v; v = 255 * v * v * (3 - 2 * v); p[i] = p[i + 1] = p[i + 2] = v; continue; }
      /* világosság: élesítve + tónusgörbe; szín: a simított színkülönbség, a gyenge színt (zajt) elnyomjuk, a valódit kicsit élénkítjük */
      const L = 255 * Math.pow(t, gam), sc0 = L / Math.max(1, Y[j]);
      const dr = cR[j], db = cB[j], dg = -(dr * .299 + db * .114) / .587, cm = Math.sqrt(dr * dr + db * db), cn = 2.2 * sl + 3;
      const cf = (cm < cn ? (cm / cn) * (cm / cn) : 1.18) * Math.min(1.6, Math.max(.6, sc0));
      const R = L + dr * cf, G = L + dg * cf, B = L + db * cf;
      p[i] = R < 0 ? 0 : R > 255 ? 255 : R; p[i + 1] = G < 0 ? 0 : G > 255 ? 255 : G; p[i + 2] = B < 0 ? 0 : B > 255 ? 255 : B; }
    /* 4) magányos pöttyök (zaj) eltüntetése a fehér papíron */
    const Lm = new Uint8Array(N); for(let j = 0, i = 0; j < N; j++, i += 4) Lm[j] = (p[i] * .299 + p[i + 1] * .587 + p[i + 2] * .114) < 200 ? 1 : 0;
    for(let y = 1; y < h - 1; y++) for(let x2 = 1; x2 < w - 1; x2++){ const j = y * w + x2; if(!Lm[j]) continue;
      const n = Lm[j - w - 1] + Lm[j - w] + Lm[j - w + 1] + Lm[j - 1] + Lm[j + 1] + Lm[j + w - 1] + Lm[j + w] + Lm[j + w + 1];
      if(n <= 1){ const i = j * 4; p[i] = p[i + 1] = p[i + 2] = 255; } }
    x.putImageData(id, 0, 0); return cv; }
  /* 🔍 mennyire éles / világos a fotó (a figyelmeztetéshez): Crété-Roffet-féle elmosódottság 0 (éles) … 1 (nagyon elmosódott) */
  function quality(cv){
    const k = Math.min(1, 1200 / Math.max(cv.width, cv.height)), w = Math.max(8, Math.round(cv.width * k)), h = Math.max(8, Math.round(cv.height * k));
    const c = document.createElement("canvas"); c.width = w; c.height = h; const x = c.getContext("2d"); x.imageSmoothingQuality = "high"; x.drawImage(cv, 0, 0, w, h);
    const d = x.getImageData(0, 0, w, h).data, N = w * h, F = new Float32Array(N); let lum = 0; c.width = c.height = 0;
    for(let j = 0, i = 0; j < N; j++, i += 4){ F[j] = d[i] * .299 + d[i + 1] * .587 + d[i + 2] * .114; }
    const sr = Float32Array.from(F).sort(); lum = sr[Math.floor(N * .9)];
    let sF = 0, sV = 0, tF = 0, tV = 0; const R = 4;
    for(let y = 0; y < h; y++){ const o = y * w; let s = 0; for(let q = -R; q <= R; q++) s += F[o + Math.min(w - 1, Math.max(0, q))]; let pb = s / (2 * R + 1);
      for(let x2 = 1; x2 < w; x2++){ s += F[o + Math.min(w - 1, x2 + R)] - F[o + Math.max(0, x2 - R - 1)]; const b = s / (2 * R + 1), dF = Math.abs(F[o + x2] - F[o + x2 - 1]), dB = Math.abs(b - pb); pb = b; if(dF < 3) continue; sF += dF; sV += Math.max(0, dF - dB); } }
    for(let x2 = 0; x2 < w; x2++){ let s = 0; for(let q = -R; q <= R; q++) s += F[Math.min(h - 1, Math.max(0, q)) * w + x2]; let pb = s / (2 * R + 1);
      for(let y = 1; y < h; y++){ s += F[Math.min(h - 1, y + R) * w + x2] - F[Math.max(0, y - R - 1) * w + x2]; const b = s / (2 * R + 1), dF = Math.abs(F[y * w + x2] - F[(y - 1) * w + x2]), dB = Math.abs(b - pb); pb = b; if(dF < 3) continue; tF += dF; tV += Math.max(0, dF - dB); } }
    const bH = sF ? (sF - sV) / sF : 1, bV = tF ? (tF - tV) / tF : 1;
    return { blur:Math.round(Math.max(bH, bV) * 1000) / 1000, lum:Math.round(lum) }; }
  /* 📕 dokumentum mentési formátum (PDF / JPG / PNG) — a választás megmarad ezen az eszközön */
  const FMTS = [["pdf","📕 PDF"],["jpg","🖼️ JPG"],["png","PNG"]];
  const fmtGet = ()=>{ try{ const v = localStorage.getItem("fp_scan_fmt"); return FMTS.some(f=> f[0] === v) ? v : "pdf"; }catch(e){ return "pdf"; } };
  const fmtSet = v=>{ try{ localStorage.setItem("fp_scan_fmt", v); }catch(e){} };
  const fmtL = v=> (v || "pdf").toUpperCase();
  /* JPEG-ekből PDF (oldalanként egy kép, A4 szélességre) — külső könyvtár nélkül */
  function jpgsToPdf(pages){
    const enc = new TextEncoder(), parts = [], offs = []; let len = 0;
    const put = x=>{ const u = typeof x === "string" ? enc.encode(x) : x; parts.push(u); len += u.length; };
    const obj = (n, body)=>{ offs[n] = len; put(n + " 0 obj\n"); body(); put("\nendobj\n"); };
    const N = pages.length, kids = pages.map((_, i)=> (3 + i * 3) + " 0 R").join(" ");
    put("%PDF-1.4\n%\xE2\xE3\xCF\xD3\n");
    obj(1, ()=> put("<< /Type /Catalog /Pages 2 0 R >>"));
    obj(2, ()=> put(`<< /Type /Pages /Kids [${kids}] /Count ${N} >>`));
    pages.forEach((pg, i)=>{ const o = 3 + i * 3, W = 595.28, H = Math.round(W * pg.h / pg.w * 100) / 100;
      const cs = `q ${W} 0 0 ${H} 0 0 cm /Im0 Do Q`;
      obj(o, ()=> put(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${W} ${H}] /Resources << /XObject << /Im0 ${o + 1} 0 R >> >> /Contents ${o + 2} 0 R >>`));
      obj(o + 1, ()=>{ put(`<< /Type /XObject /Subtype /Image /Width ${pg.w} /Height ${pg.h} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${pg.u8.length} >>\nstream\n`); put(pg.u8); put("\nendstream"); });
      obj(o + 2, ()=> put(`<< /Length ${cs.length} >>\nstream\n${cs}\nendstream`)); });
    const xref = len, cnt = 3 + N * 3;
    put(`xref\n0 ${cnt}\n0000000000 65535 f \n` + offs.slice(1, cnt).map(o=> String(o).padStart(10, "0") + " 00000 n \n").join(""));
    put(`trailer\n<< /Size ${cnt} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`);
    return new Blob(parts, { type:"application/pdf" });
  }
  /* oldalak egymás alá egy képbe (JPG/PNG letöltéshez, leltárhoz) */
  async function stackImgs(blobs, mime){
    const bm = []; for(const b of blobs) bm.push(await createImageBitmap(b));
    if(bm.length === 1 && mime === "image/jpeg") return blobs[0];
    let W = Math.max(...bm.map(b=> b.width)); if(bm.length > 1) W = Math.min(W, 1800);
    const gap = bm.length > 1 ? Math.round(W * .012) : 0; let H = bm.reduce((a, b)=> a + Math.round(b.height * W / b.width), 0) + gap * (bm.length - 1);
    const k = Math.min(1, 16000 / H, Math.sqrt(30e6 / (W * H))); const c = document.createElement("canvas"); c.width = Math.round(W * k); c.height = Math.round(H * k);
    const x = c.getContext("2d"); x.fillStyle = "#b9b9c0"; x.fillRect(0, 0, c.width, c.height); let y = 0;
    bm.forEach(b=>{ const h = Math.round(b.height * W / b.width * k); x.drawImage(b, 0, y, c.width, h); y += h + Math.round(gap * k); });
    return await new Promise(r=> c.toBlob(r, mime, .88)); }
  /* dokumentum letöltése a kért formátumban (több oldal: PDF-ben külön oldalak, képnél egymás alatt) */
  async function docAs(it, fmt){ const P = await pagesOf(it);
    if(fmt === "pdf"){ const pg = []; for(const b of P){ const bm = await createImageBitmap(b); pg.push({ u8:new Uint8Array(await b.arrayBuffer()), w:bm.width, h:bm.height }); } return jpgsToPdf(pg); }
    return await stackImgs(P, fmt === "png" ? "image/png" : "image/jpeg"); }
  /* ➕ következő oldal: kamera megnyitása (a kattintáson belül kell hívni) */
  function pickCam(){ return new Promise(r=>{ const i = document.createElement("input"); i.type = "file"; i.accept = "image/*"; i.setAttribute("capture", "environment"); i.style.display = "none"; document.body.appendChild(i);
    let done = false; const onF = ()=> setTimeout(()=>{ if(!i.files || !i.files.length) fin(null); }, 1500);
    const fin = f=>{ if(done) return; done = true; window.removeEventListener("focus", onF); setTimeout(()=> i.remove(), 200); r(f || null); };
    i.onchange = ()=> fin(i.files && i.files[0]); i.addEventListener("cancel", ()=> fin(null)); setTimeout(()=> window.addEventListener("focus", onF), 400); i.click(); }); }
  function saveBlob(bl, name){ const u = URL.createObjectURL(bl), a = document.createElement("a"); a.href = u; a.download = name.replace(/[\\/:*?"<>|]+/g, "_"); document.body.appendChild(a); a.click(); a.remove(); setTimeout(()=> URL.revokeObjectURL(u), 4000); }
  function rot90(cv){ const c = document.createElement("canvas"); c.width = cv.height; c.height = cv.width; const x = c.getContext("2d"); x.translate(c.width, 0); x.rotate(Math.PI / 2); x.drawImage(cv, 0, 0); return c; }

  /* ---------- szerkesztő (app-kinézet) ---------- */
  const CSS = `
  .cs4{position:fixed;inset:0;z-index:9000;display:flex;flex-direction:column;background:#07070a;color:#f6f5f2;font-family:Inter,system-ui,sans-serif;animation:cs4In .22s ease both;-webkit-user-select:none;user-select:none;}
  .cs4.out{opacity:0;transition:opacity .18s;} @keyframes cs4In{from{opacity:0;transform:translateY(14px)}}
  .cs4h{display:flex;align-items:center;gap:10px;padding:calc(env(safe-area-inset-top,0px) + 10px) 14px 10px;}
  .cs4h .ic{width:38px;height:38px;border-radius:12px;display:grid;place-items:center;background:#FBAC01;color:#111;flex:none;}
  .cs4h .ic svg{width:21px;height:21px;}
  .cs4h b{display:block;font:800 16px/1.2 Inter,system-ui,sans-serif;} .cs4h b em{font-style:normal;white-space:nowrap;display:inline-block;font-size:11px;font-weight:800;padding:2px 8px;border-radius:99px;background:rgba(251,172,1,.18);color:#FBAC01;margin-left:6px;vertical-align:2px;}
  .cs4h small{display:block;font-size:12.5px;font-weight:600;color:#c9c6bd;margin-top:2px;} .cs4h small.ok{color:#3ecf8e;} .cs4h small.warn{color:#f0b23a;} .cs4h small.bad{color:#ff7a7a;}
  .cs4x{margin-left:auto;flex:none;width:40px;height:40px;border-radius:50%;border:1px solid rgba(255,255,255,.14);background:rgba(255,255,255,.06);color:#fff;font-size:18px;}
  .cs4b{flex:1;min-height:0;display:grid;place-items:center;padding:14px;overflow:hidden;background:radial-gradient(ellipse at 50% 0%,rgba(251,172,1,.08),transparent 60%);}
  .cs4s{position:relative;touch-action:none;} .cs4s canvas{position:absolute;inset:0;width:100%;height:100%;border-radius:4px;} .cs4s canvas.res{box-shadow:0 14px 40px rgba(0,0,0,.7);background:#fff;animation:cs4Pg .35s cubic-bezier(.2,.9,.3,1.1) both;} @keyframes cs4Pg{from{opacity:0;transform:scale(.94)}}
  .cs4p{position:absolute;inset:0;width:100%;height:100%;pointer-events:none;overflow:visible;} .cs4p polygon{fill:rgba(251,172,1,.14);stroke:#FBAC01;stroke-width:2.5;stroke-linejoin:round;}
  .cs4d{position:absolute;width:34px;height:34px;margin:-17px 0 0 -17px;border-radius:50%;background:rgba(251,172,1,.28);border:3px solid #FBAC01;box-shadow:0 0 0 4px rgba(0,0,0,.35);transition:transform .12s;} .cs4d.on{transform:scale(1.4);background:rgba(251,172,1,.55);} .cs4d[hidden]{display:none;}
  .cs4scan{position:absolute;left:0;right:0;height:3px;top:0;background:linear-gradient(90deg,transparent,#FBAC01,transparent);box-shadow:0 0 14px #FBAC01;animation:cs4Sc 1.6s ease-in-out 2;opacity:0;pointer-events:none;} @keyframes cs4Sc{0%{top:0;opacity:0}15%{opacity:1}85%{opacity:1}100%{top:100%;opacity:0}}
  .cs4f{padding:10px 12px calc(env(safe-area-inset-bottom,0px) + 12px);display:flex;flex-direction:column;gap:9px;background:linear-gradient(transparent,rgba(0,0,0,.5));}
  .cs4r{display:flex;gap:8px;justify-content:center;flex-wrap:wrap;}
  .cs4g{display:flex;gap:3px;padding:3px;border-radius:14px;background:rgba(255,255,255,.07);border:1px solid rgba(255,255,255,.1);width:100%;max-width:460px;margin:0 auto;}
  .cs4g button{flex:1;border:0;background:transparent;color:#c9c6bd;font:800 12.5px Inter,system-ui,sans-serif;padding:10px 4px;border-radius:11px;} .cs4g button.on{background:#FBAC01;color:#111;}
  .cs4e{display:inline-flex;align-items:center;justify-content:center;gap:6px;min-height:46px;padding:0 15px;border-radius:15px;border:1px solid rgba(255,255,255,.14);background:rgba(255,255,255,.07);color:#f6f5f2;font:800 13.5px Inter,system-ui,sans-serif;}
  .cs4e.pri{background:#FBAC01;border-color:#FBAC01;color:#111;flex:1;max-width:320px;} .cs4e.hot{border-color:rgba(255,122,122,.75);color:#ff9a9a;}
  @media (prefers-reduced-motion:reduce){ .cs4,.cs4s canvas.res,.cs4scan{animation:none !important;} }`;
  function css(){ if(document.getElementById("cs4Css")) return; const s = document.createElement("style"); s.id = "cs4Css"; s.textContent = CSS; document.head.appendChild(s); }
  const DOC_IC = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7V5a1 1 0 0 1 1-1h2M17 4h2a1 1 0 0 1 1 1v2M20 17v2a1 1 0 0 1-1 1h-2M7 20H5a1 1 0 0 1-1-1v-2"/><path d="M8 9h8M8 12h8M8 15h5"/></svg>';
  function editor(file, pg){
    return new Promise(async res=>{
      css();
      let im, u; try{ ({ im, u } = await loadImg(file)); }catch(e){ alert((e && e.message) || e); res(null); return; }
      const OUTMAX = (navigator.hardwareConcurrency || 8) <= 4 ? 2000 : 2400, src = srcCanvas(im, OUTMAX + 600); URL.revokeObjectURL(u);
      let det = detectQuad(src), q = det.pts.map(p=> p.slice()), step = 1, mode = "enh", turns = 0, out = null, wk = "", wc = null, qa = null, mc = {};
      const m = document.createElement("div"); m.className = "cs4"; m.setAttribute("role", "dialog");
      m.innerHTML = `<div class="cs4h"><span class="ic">${DOC_IC}</span><div><b>Dokumentum szkennelése${pg > 1 ? `<em>${pg}. oldal</em>` : ""}</b><small class="cs4st"></small></div><button type="button" class="cs4x" data-e="x" aria-label="Bezárás">✕</button></div>
        <div class="cs4b"><div class="cs4s"><canvas class="src"></canvas><svg class="cs4p"><polygon></polygon></svg>${[0, 1, 2, 3].map(i=> `<span class="cs4d" data-h="${i}"></span>`).join("")}<canvas class="res" hidden></canvas><i class="cs4scan"></i></div></div>
        <div class="cs4f"></div>`;
      document.body.appendChild(m);
      const stg = m.querySelector(".cs4s"), cvs = m.querySelector("canvas.src"), res2 = m.querySelector("canvas.res"), poly = m.querySelector("polygon"), svg = m.querySelector("svg.cs4p"), hd = Array.from(m.querySelectorAll(".cs4d")), foot = m.querySelector(".cs4f"), stEl = m.querySelector(".cs4st"), box = m.querySelector(".cs4b");
      cvs.width = src.width; cvs.height = src.height; cvs.getContext("2d").drawImage(src, 0, 0);
      let sc = 1;
      const layout = ()=>{ const bw = box.clientWidth - 28, bh = box.clientHeight - 28, cw = step === 1 ? src.width : res2.width, ch = step === 1 ? src.height : res2.height;
        sc = Math.min(bw / cw, bh / ch); const W = Math.round(cw * sc), H = Math.round(ch * sc); stg.style.width = W + "px"; stg.style.height = H + "px"; svg.setAttribute("viewBox", `0 0 ${W} ${H}`); place(); };
      const place = ()=>{ if(step !== 1) return; poly.setAttribute("points", q.map(p=> (p[0] * sc) + "," + (p[1] * sc)).join(" ")); hd.forEach((h, i)=>{ h.style.left = q[i][0] * sc + "px"; h.style.top = q[i][1] * sc + "px"; }); };
      const render = ()=>{ const key = q.map(p=> Math.round(p[0]) + "," + Math.round(p[1])).join(";"); if(key !== wk){ wk = key; if(wc) wc.width = wc.height = 0; Object.values(mc).forEach(c=>{ if(c !== out) c.width = c.height = 0; }); wc = warp(src, q, OUTMAX); qa = quality(wc); mc = {}; }
        if(!mc[mode]){ const c0 = document.createElement("canvas"); c0.width = wc.width; c0.height = wc.height; c0.getContext("2d").drawImage(wc, 0, 0); mc[mode] = enhance(c0, mode, qa); }
        let c = mc[mode]; for(let i = 0; i < turns; i++) c = rot90(c); out = c; res2.width = c.width; res2.height = c.height; res2.getContext("2d").drawImage(c, 0, 0); };
      const qaInfo = ()=> !qa ? { t:"Válassz stílust, és küldd el", k:"" }
        : qa.blur > .4 ? { t:"⚠ Elmosódott — ha tudod, fotózd újra (tartsd stabilan)", k:"bad" }
        : qa.lum < 85 ? { t:"⚠ Sötét volt — feljavítottam, több fénnyel még jobb", k:"warn" }
        : qa.blur > .32 ? { t:"Kicsit életlen volt — élesítettem", k:"warn" }
        : { t:"✓ Jól olvasható", k:"ok" };
      const drawFoot = ()=>{ const qi = qaInfo();
        stEl.className = "cs4st" + (step === 2 && qi.k ? " " + qi.k : (step === 1 && det.auto ? " ok" : ""));
        stEl.textContent = step === 1 ? (det.auto ? "✓ Megtaláltam a lapot — ha kell, húzd a sarkokat" : "Húzd a 4 sarkot a lap sarkaira") : qi.t;
        foot.innerHTML = step === 1
          ? `<div class="cs4r"><button type="button" class="cs4e" data-e="auto">🔄 Újra keres</button><button type="button" class="cs4e" data-e="full">⤢ Teljes kép</button></div><div class="cs4r"><button type="button" class="cs4e pri" data-e="next">Tovább →</button></div>`
          : `<div class="cs4g">${[["enh","✨ Javított"],["bw","Fekete-fehér"],["orig","Eredeti"]].map(([k, t])=> `<button type="button" data-m="${k}" class="${mode === k ? "on" : ""}">${t}</button>`).join("")}</div>
             <div class="cs4r"><button type="button" class="cs4e" data-e="back">← Sarkok</button><button type="button" class="cs4e" data-e="rot">⟳ Forgatás</button><button type="button" class="cs4e${qi.k === "bad" ? " hot" : ""}" data-e="retake">📷 Újra</button></div>
             <div class="cs4r"><button type="button" class="cs4e" data-e="more">➕ Következő oldal</button><button type="button" class="cs4e pri" data-e="ok">✓ Kész${pg > 1 ? ` · ${pg} oldal` : ""} — küldés</button></div>`; };
      const setStep = s=>{ step = s; cvs.hidden = s !== 1; svg.style.display = s === 1 ? "" : "none"; hd.forEach(h=> h.hidden = s !== 1); res2.hidden = s === 1;
        if(s === 2){ stEl.textContent = "Feldolgozás…"; setTimeout(()=>{ render(); drawFoot(); layout(); }, 30); } else { drawFoot(); layout(); } };
      setStep(1); window.addEventListener("resize", layout);
      let drag = -1; const pt = e=>{ const r = stg.getBoundingClientRect(); return [Math.max(0, Math.min(src.width, (e.clientX - r.left) / sc)), Math.max(0, Math.min(src.height, (e.clientY - r.top) / sc))]; };
      stg.addEventListener("pointerdown", e=>{ if(step !== 1) return; const h = e.target.closest(".cs4d"); let i = h ? +h.dataset.h : -1;
        if(i < 0){ const p = pt(e); let bd = 1e9; q.forEach((c, k)=>{ const dd = Math.hypot(c[0] - p[0], c[1] - p[1]); if(dd < bd){ bd = dd; i = k; } }); if(bd * sc > 70) return; }
        drag = i; try{ stg.setPointerCapture(e.pointerId); }catch(er){} hd[i].classList.add("on"); e.preventDefault(); });
      stg.addEventListener("pointermove", e=>{ if(drag < 0) return; q[drag] = pt(e); place(); });
      const up = ()=>{ if(drag >= 0) hd[drag].classList.remove("on"); drag = -1; }; stg.addEventListener("pointerup", up); stg.addEventListener("pointercancel", up);
      const close = r=>{ window.removeEventListener("resize", layout); m.classList.add("out");
        setTimeout(()=>{ m.remove(); [src, cvs, res2, wc].concat(Object.values(mc)).forEach(c=>{ if(c && c !== out) c.width = c.height = 0; }); }, 180); res(r); };
      m.addEventListener("click", e=>{ const b = e.target.closest("[data-e],[data-m]"); if(!b) return;
        if(b.dataset.m){ mode = b.dataset.m; stEl.textContent = "Feldolgozás…"; setTimeout(()=>{ render(); drawFoot(); layout(); }, 20); return; }
        const a = b.dataset.e;
        if(a === "x") close(null);
        if(a === "auto"){ det = detectQuad(src); q = det.pts.map(p=> p.slice()); drawFoot(); place(); }
        if(a === "full"){ q = [[0, 0], [src.width, 0], [src.width, src.height], [0, src.height]]; place(); }
        if(a === "next") setStep(2);
        if(a === "back") setStep(1);
        if(a === "rot"){ turns = (turns + 1) % 4; out = rot90(out); res2.width = out.width; res2.height = out.height; res2.getContext("2d").drawImage(out, 0, 0); layout(); }
        if(a === "more"){ const nx = pickCam(); close({ canvas:out, more:nx }); return; }
        if(a === "retake"){ const nx = pickCam(); close({ retake:nx }); return; }
        if(a === "ok") close({ canvas:out }); });
    });
  }
  /* több oldal: amíg „Következő oldal”, újabb fotó; „Újra” = ugyanez az oldal újra */
  window.fpCalScan = async function(file){
    const pages = []; let f = file;
    while(f){ const r = await editor(f, pages.length + 1); if(!r) return pages.length ? { pages } : null;
      if(r.retake){ f = await r.retake; if(!f) return pages.length ? { pages } : null; continue; }
      if(r.canvas) pages.push(r.canvas);
      if(r.more){ f = await r.more; continue; }
      break; }
    return pages.length ? { pages } : null; };
  window.fpCalScanPdf = jpgsToPdf;
})();
