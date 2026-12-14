// スマホ操作（Cloudflare Worker 経由の WebSocket）との接続。公開ページを開いた全員が同じ部屋につながる。
// スマホの「接続確認」で、アイコンの横に番号が出る。スマホで選ばれたスライドが「親」になり、スマホの命令で動く。
// ほかのスライドは、親の状態（ページと見せ場）に追従する。接続先は ?ws=wss://... で上書きできる
// index.html のグローバル（cur, t, auto, next, prev, showPage ...）を直接使う
(() => {
  const q = new URLSearchParams(location.search);
  const WS_DEFAULT = 'wss://north-alps-remote.tomoyuki-maruta.workers.dev';
  const base = (q.get('ws') || WS_DEFAULT).replace(/\/$/, '');
  const root = document.documentElement;
  const strip = h => (h || '').replace(/<[^>]+>/g, '');

  // 操作が有効（ロックする）になる条件。親: スマホが接続していて、開始を押した。追従する側: 親が開始中
  let isLeader = false, peers = 0, active = false, followActive = false, stateAt = 0, lastPos = '';
  const syncOn = () => { remoteOn = isLeader ? peers > 0 && active : followActive; };

  // 再読み込みしても同じスライドと分かる識別子（タブごと。中継が、親だったスライドを覚えておくために使う）
  const clientId = sessionStorage.getItem('na-client-id') || (() => {
    const id = Array.from(crypto.getRandomValues(new Uint8Array(12)), b => b.toString(36).padStart(2, '0')).join('');
    sessionStorage.setItem('na-client-id', id);
    return id;
  })();

  let ws = null, everOn = false, baseState = 'off', flashTimer = 0, numTimer = 0, retry = 0, keepTimer = 0, lastSig = '', lastSent = 0;

  const setRs = v => { root.dataset.rs = v; };
  const flash = (kind, ms) => { setRs(kind); clearTimeout(flashTimer); flashTimer = setTimeout(() => setRs(baseState), ms); };
  // アイコンの横の番号。スマホの「接続確認」で出して、15 秒で消す
  const showNum = n => {
    const set = v => document.querySelectorAll('.rdot b').forEach(b => { b.textContent = v; });
    set(n); clearTimeout(numTimer); numTimer = setTimeout(() => set(''), 15000);
  };

  // ページ番号 p（1 始まり）が、どのスライド i の何段目 k か。showPage と同じ求め方
  function loc(p) {
    let i = PAGE0.length - 1;
    while (i > 0 && PAGE0[i] >= p) i--;
    return [i, Math.min(Math.max(p - 1 - PAGE0[i], 0), SLIDES[i].parts.length - 1)];
  }
  const titleOf = (i, k) => strip((SLIDES[i].parts[k] || {}).title || SLIDES[i].title || SLIDES[i].sec || '');
  const pageTitle = p => titleOf(...loc(p));

  // ページ一覧。steps は、そのページの見せ場の名前（スマホのページ一覧で、ページ内の位置も選べるようにする）。marks は、動画のテロップが出る秒数と文言
  function pageList() {
    const out = [];
    for (let p = 1; p <= PAGES; p++) {
      const [i, k] = loc(p), ss = stopsIn(i, k);
      out.push({ n: p, title: titleOf(i, k), sec: SLIDES[i].sec || '', steps: ss.map((s, j) => stopLabel(s, j, ss.length, i).label), marks: SLIDES[i].videoMarks || [] });
    }
    return out;
  }

  // 見せ場 s で何が起きるか。下線が引かれるなら「下線」、写真だけなら「画像表示」
  function stopLabel(s, idx, n, i = cur) {
    if (s.cue) return { k: 'cue', tag: s.tag, label: s.cue };
    if (s.line != null) {
      const raw = (SLIDES[i].b || [])[s.line] || '', m = /<b>(.*?)<\/b>/.exec(raw);
      return { k: 'line', label: `下線「${strip(m ? m[1] : raw).slice(0, 10)}」` + (s.photos ? `＋写真 ${s.photos}枚` : '') };
    }
    return { k: 'photo', label: `写真 ${s.photos}枚を表示（${idx + 1}/${n}）` };
  }

  function nextInfo() {
    if (hold) {
      // 表紙は、最初の見せ場（メニュー表示）が、開始の操作で出る
      const ss = stopsIn(cur, 0), idx = ss.findIndex(s => s.t > t);
      return idx >= 0 && ss[idx].force ? stopLabel(ss[idx], idx, ss.length) : { k: 'page', label: 'スタート' };
    }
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

  // スマホのタイマー用。began: 最初のメニュー表示が済んだか（ここからタイマーが始まる）。
  // curSec: 今のページの予定秒数、after: 次のページ以降の予定秒数の合計（どちらもページが変わるまで変わらない）
  function clockInfo() {
    const k = partAt(cur, t);
    const began = cur > 0 || t >= TOC_AT - (SLIDES[0].off || 0);
    let after = 0;
    for (let i = cur; i < SLIDES.length; i++) for (let j = i === cur ? k + 1 : 0; j < SLIDES[i].parts.length; j++) after += pageSecs(SLIDES[i], j);
    return { began, cur: pageSecs(SLIDES[cur], k), after: Math.round(after * 10) / 10 };
  }

  function stateMsg() {
    const ss = stopsIn(cur, partAt(cur, t));
    const v = vidInfo();   // 動画があるページで、動画が始まっているときだけ。位置は 0.25 秒刻みにして、送る回数を抑える
    const vid = v ? { t: Math.round(v.t * 4) / 4, d: Math.round(v.d * 10) / 10, p: v.p } : null;
    return { t: 'state', page: curPage(), pages: PAGES, auto, active, step: { i: ss.filter(s => s.t <= t).length, n: ss.length }, vid, clk: clockInfo(), next: nextInfo(), prev: prevInfo() };
  }

  const send = o => { if (ws && ws.readyState === 1) ws.send(JSON.stringify(o)); };

  // 親だけが、状態を送る。変わったときだけ送り、変わらなくても 5 秒ごとに送る（後から入った相手・中継が眠ったときのため）
  function publish(force) {
    if (!isLeader) return;
    const m = stateMsg(), sig = JSON.stringify(m), now = Date.now();
    if (!force && sig === lastSig && now - lastSent < 5000) return;
    lastSig = sig; lastSent = now;
    send(m);
  }

  // 親: スマホの命令を受けて動く（開始前・終了後は、移動も送り・戻りも受け付けない。開始の命令だけが、開始位置を持てる）
  function onCmd(m) {
    flash('cmd', 400);
    if (m.c === 'start') { active = true; if (m.n) gotoPos(m.n, m.s || 0); }
    else if (m.c === 'stop') active = false;
    else if (!active) return;
    else if (m.c === 'goto') gotoPos(m.n, m.s || 0);
    else if (m.c === 'vid') { if (m.a === 'seek') vidSeek(m.v); else vidPause = m.a === 'pause'; }
    else if (m.c === 'next') next();
    else if (m.c === 'prev') prev();
    else if (m.c === 'auto') { if (m.on === undefined || m.on !== auto) toggleAuto(); }
    syncOn();
    publish(true);
  }

  // 追従する側: 親と同じページ、同じ見せ場に合わせる。見せ場の番号 s は「出した見せ場の数」。
  // 今の時刻が、その見せ場の窓（s 番目を出した時刻 〜 次の見せ場の手前）の外なら、窓の端に寄せる
  function applyPos(p, s) {
    if (curPage() !== p) showPage(p);
    if (s > 0) hold = false;   // 表紙の「メニュー表示」など、最初の見せ場の後は、開始待ちにしない
    const [i, k] = loc(p), ss = stopsIn(i, k);
    const lo = s > 0 && ss[s - 1] ? ss[s - 1].t : -Infinity, hi = ss[s] ? ss[s].t - .001 : Infinity;
    if (t < lo) t = lo; else if (t > hi) t = hi;
  }
  const gotoPos = (n, s) => { const p = Math.min(Math.max(n, 1), PAGES); showPage(p); applyPos(p, s); };
  function follow(m) {
    stateAt = Date.now();
    followActive = !!m.active; syncOn();
    if (!m.active) { lastPos = ''; return; }
    const s = m.step ? m.step.i : 0, pos = m.page + ':' + s;
    if (pos !== lastPos) { lastPos = pos; applyPos(m.page, s); }
    if (!!m.auto !== auto) toggleAuto();
    // 親の動画の止め・位置に合わせる（1 秒以上ずれたときだけ）
    if (m.vid) {
      vidPause = !!m.vid.p;
      const mine = vidInfo();
      if (!mine || Math.abs(mine.t - m.vid.t) > 1) vidSeek(m.vid.t);
    } else vidPause = false;
  }

  function connect() {
    try { ws = new WebSocket(`${base}/ws?role=slide&id=${clientId}`); } catch { baseState = everOn ? 'lost' : 'off'; setRs(baseState); return; }
    ws.onopen = () => {
      everOn = true; baseState = 'on'; retry = 0; setRs('on');
      keepTimer = setInterval(() => { if (ws.readyState === 1) ws.send('ping'); }, 20000);
    };
    ws.onmessage = e => {
      let m; try { m = JSON.parse(e.data); } catch { return; }
      if (m.t === 'ping') { flash('ping', 1200); showNum(m.n); }
      else if (m.t === 'role') {
        isLeader = !!m.leader; lastPos = '';
        if (isLeader) {
          // 発表中だったなら、その状態と位置に戻る（再読み込み・再接続からの復帰）
          followActive = false; active = !!m.active;
          send({ t: 'pages', list: pageList() });
          if (active && m.pos) { gotoPos(m.pos.page, m.pos.s); if (!!m.pos.auto !== auto) toggleAuto(); }
        } else active = false;
        syncOn(); publish(true);
      }
      else if (m.t === 'peer') {
        // スマホが戻ってきたら、手動操作の解除（U×3）を終えて、ロックし直す
        if (!peers && m.remotes) { remoteUnlock = false; unlockCount = 0; }
        peers = m.remotes || 0; syncOn(); publish(true);
      }
      else if (m.t === 'cmd') { if (isLeader) onCmd(m); }
      else if (m.t === 'state') { if (!isLeader) follow(m); }
    };
    ws.onclose = () => {
      clearInterval(keepTimer); isLeader = false; peers = 0; active = false; followActive = false; syncOn();
      baseState = everOn ? 'lost' : 'off'; setRs(baseState);
      setTimeout(connect, Math.min(1000 * 2 ** retry++, 5000));
    };
    ws.onerror = () => {};
  }

  setRs('off');
  connect();
  setInterval(() => {
    publish(false);
    // 親からの状態が 20 秒途絶えたら、追従のロックを外す（親が落ちたときの備え）
    if (!isLeader && followActive && Date.now() - stateAt > 20000) { followActive = false; syncOn(); }
    root.toggleAttribute('data-ro', remoteLocked());
  }, 150);
})();
