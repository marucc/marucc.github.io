// スマホ操作（Cloudflare Worker 経由の WebSocket）との接続。URL に ?room=キーワード を付けて開いたときだけ動く
// 接続先は ?ws=wss://... で上書きできる。index.html のグローバル（cur, t, auto, next, prev ...）を直接使う
(() => {
  const q = new URLSearchParams(location.search), room = q.get('room');
  if (!room) return;
  const WS_DEFAULT = 'wss://north-alps-remote.tomoyuki-maruta.workers.dev';
  const base = (q.get('ws') || WS_DEFAULT).replace(/\/$/, '');
  const root = document.documentElement;
  const strip = h => (h || '').replace(/<[^>]+>/g, '');

  // スマホ操作が有効なのは「スマホが接続している」かつ「スマホで開始を押した」とき。開始前（待機）は、スライド側の操作をロックしない
  let peers = 0, active = false;
  const syncOn = () => { remoteOn = peers > 0 && active; };

  let ws = null, everOn = false, baseState = 'off', flashTimer = 0, retry = 0, keepTimer = 0, lastSig = '', lastSent = 0;

  const setRs = v => { root.dataset.rs = v; };
  const flash = (kind, ms) => { setRs(kind); clearTimeout(flashTimer); flashTimer = setTimeout(() => setRs(baseState), ms); };

  // ページ番号 p（1 始まり）が、どのスライド i の何段目 k か。showPage と同じ求め方
  function loc(p) {
    let i = PAGE0.length - 1;
    while (i > 0 && PAGE0[i] >= p) i--;
    return [i, Math.min(Math.max(p - 1 - PAGE0[i], 0), SLIDES[i].parts.length - 1)];
  }
  const titleOf = (i, k) => strip((SLIDES[i].parts[k] || {}).title || SLIDES[i].title || SLIDES[i].sec || '');
  const pageTitle = p => titleOf(...loc(p));

  function pageList() {
    const out = [];
    for (let p = 1; p <= PAGES; p++) {
      const [i, k] = loc(p);
      out.push({ n: p, title: titleOf(i, k), sec: SLIDES[i].sec || '', steps: stopsIn(i, k).length });
    }
    return out;
  }

  // 見せ場 s で何が起きるか。下線が引かれるなら「下線」、写真だけなら「画像表示」
  function stopLabel(s, idx, n) {
    if (s.line != null) {
      const raw = (SLIDES[cur].b || [])[s.line] || '', m = /<b>(.*?)<\/b>/.exec(raw);
      return { k: 'line', label: `下線「${strip(m ? m[1] : raw).slice(0, 10)}」` + (s.photos ? `＋写真 ${s.photos}枚` : '') };
    }
    return { k: 'photo', label: `写真 ${s.photos}枚を表示（${idx + 1}/${n}）` };
  }

  function nextInfo() {
    if (hold) return { k: 'page', label: 'スタート' };
    const k = partAt(cur, t), pg = curPage();
    if (t < (SLIDES[cur].head || 0)) return { k: 'page', label: '動きの続きを進める' };
    if (stepMode()) {
      const ss = stopsIn(cur, k), idx = ss.findIndex(s => s.t > t);
      if (idx >= 0) return stopLabel(ss[idx], idx, ss.length);
    }
    return pg < PAGES ? { k: 'page', label: `次のページへ「${pageTitle(pg + 1)}」` } : null;
  }

  function prevInfo() {
    const k = partAt(cur, t), pg = curPage();
    if (stepMode()) {
      const ss = stopsIn(cur, k), shown = ss.filter(s => s.t <= t);
      if (shown.length) return { label: `「${stopLabel(shown[shown.length - 1], shown.length - 1, ss.length).label}」を取り消す` };
    }
    return pg > 1 ? { label: `前のページへ「${pageTitle(pg - 1)}」` } : null;
  }

  function stateMsg() {
    const ss = stopsIn(cur, partAt(cur, t));
    return { t: 'state', page: curPage(), pages: PAGES, auto, active, step: { i: ss.filter(s => s.t <= t).length, n: ss.length }, next: nextInfo(), prev: prevInfo() };
  }

  const send = o => { if (ws && ws.readyState === 1) ws.send(JSON.stringify(o)); };

  // 変わったときだけ送る。変わらなくても 5 秒ごとに送る（スマホが後から入ったとき・中継が眠ったときのため）
  function publish(force) {
    const m = stateMsg(), sig = JSON.stringify(m), now = Date.now();
    if (!force && sig === lastSig && now - lastSent < 5000) return;
    lastSig = sig; lastSent = now;
    send(m);
  }

  function onCmd(m) {
    if (m.c === 'ping') { flash('ping', 1200); send({ t: 'pong', id: m.id }); return; }
    flash('cmd', 400);
    if (m.c === 'start') active = true;
    else if (m.c === 'stop') active = false;
    else if (!active) return;   // 開始前は、送る・戻るなどを受け付けない
    else if (m.c === 'next') next();
    else if (m.c === 'prev') prev();
    else if (m.c === 'goto') showPage(Math.min(Math.max(m.n, 1), PAGES));
    else if (m.c === 'auto') { if (m.on === undefined || m.on !== auto) toggleAuto(); }
    syncOn();
    publish(true);
  }

  function connect() {
    try { ws = new WebSocket(`${base}/ws?room=${encodeURIComponent(room)}&role=slide`); } catch { baseState = everOn ? 'lost' : 'off'; setRs(baseState); return; }
    ws.onopen = () => {
      everOn = true; baseState = 'on'; retry = 0; setRs('on');
      send({ t: 'pages', list: pageList() });
      publish(true);
      keepTimer = setInterval(() => { if (ws.readyState === 1) ws.send('ping'); }, 20000);
    };
    ws.onmessage = e => {
      let m; try { m = JSON.parse(e.data); } catch { return; }
      if (m.t === 'peer') { peers = m.remotes || 0; syncOn(); publish(true); }
      else if (m.t === 'cmd') onCmd(m);
    };
    ws.onclose = () => {
      clearInterval(keepTimer); peers = 0; syncOn();
      baseState = everOn ? 'lost' : 'off'; setRs(baseState);
      setTimeout(connect, Math.min(1000 * 2 ** retry++, 5000));
    };
    ws.onerror = () => {};
  }

  setRs('off');
  connect();
  setInterval(() => { publish(false); root.toggleAttribute('data-ro', remoteLocked()); }, 150);
})();
