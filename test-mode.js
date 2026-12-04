/* 80% Zone test mode: replays a past race from saved ChronoRace timing.
 *
 * Off unless the page is opened with ?test (the "Test mode" link on the home screen). Then:
 *  - races are kept apart from the real ones (their own storage key), so nothing real is touched;
 *  - the app's clock runs on a replay clock that can be paused, sped up or jumped forward;
 *  - live timing requests are answered from the saved final results of the race (test-data/), rebuilt for the
 *    current replay time: each rider's laps come from their real lap times, and their position round the lap
 *    (checkpoints 1-14) is interpolated, with checkpoint 13 at 90% of the lap, as at Lake Placid.
 *  - riders pulled (-80%) or DNF leave the race where timing last saw them, a minute or two later.
 */
(function () {
  if (!/[?&]test\b/.test(location.search)) { window.TEST = null; return; }

  /* ---------- Replay clock ---------- */
  const RealDate = Date, realNow = () => RealDate.now();
  const CLOCK_KEY = 'pull80.test.clock';
  let clk;
  try { clk = JSON.parse(localStorage.getItem(CLOCK_KEY)); } catch (e) {}
  if (!clk || typeof clk.v0 !== 'number') clk = { r0: realNow(), v0: realNow(), speed: 1 };
  const vnow = () => clk.v0 + (realNow() - clk.r0) * clk.speed;
  function setClock(v, speed) {
    clk = { r0: realNow(), v0: v, speed };
    localStorage.setItem(CLOCK_KEY, JSON.stringify(clk));
  }
  class ReplayDate extends RealDate {
    constructor(...a) { if (a.length) super(...a); else super(vnow()); }
    static now() { return vnow(); }
  }
  window.Date = ReplayDate;

  /* ---------- Saved races ---------- */
  const EVENT = { id: 'lp26', name: 'Lake Placid 2026' };
  const RACES = [
    { key: 'XCCWE', cat: 'Women Elite', disc: 'CROSS-COUNTRY SHORT TRACK' },
    { key: 'XCCME', cat: 'Men Elite', disc: 'CROSS-COUNTRY SHORT TRACK' },
    { key: 'XCCWU', cat: 'Women Under 23', disc: 'CROSS-COUNTRY SHORT TRACK' },
    { key: 'XCCMU', cat: 'Men Under 23', disc: 'CROSS-COUNTRY SHORT TRACK' },
    { key: 'WE', cat: 'Women Elite', disc: 'CROSS-COUNTRY OLYMPIC' },
    { key: 'ME', cat: 'Men Elite', disc: 'CROSS-COUNTRY OLYMPIC' },
    { key: 'WU', cat: 'Women Under 23', disc: 'CROSS-COUNTRY OLYMPIC' },
    { key: 'MU', cat: 'Men Under 23', disc: 'CROSS-COUNTRY OLYMPIC' },
  ];
  const cache = {};
  function load(key, kind) {
    const k = key + '-' + kind;
    return cache[k] || (cache[k] = fetch(`test-data/${EVENT.id}-${key}-${kind}.json`).then(r => {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    }).catch(e => { delete cache[k]; throw e; }));
  }

  /* ---------- Timing rebuilt for a moment in the race ---------- */
  const MAXLOC = 14, S13 = 0.9;
  const share = k => k <= 0 ? 0 : k <= 13 ? k * S13 / 13 : 0.95;
  const END_DELAY = { R80: 60000, DNF: 120000 };

  // Where a rider is at race time T: laps done, lap, checkpoint, time into the lap there, race time there.
  function place(o, T) {
    const lt = (o.LapDetails || []).map(l => l.TotalTime);
    const cs = o.CurrentSituation || {};
    const partial = o.Status !== 'OK' && cs.Lap > lt.length;   // out of the race part-way round a lap
    let done = 0;
    while (done < lt.length && lt[done] <= T) done++;
    const n = done + 1, S = done ? lt[done - 1] : 0;
    let D, maxK = MAXLOC;
    if (lt[done] != null) D = lt[done] - S;
    else if (partial && cs.Lap === n && cs.LapLocation > 0) { maxK = cs.LapLocation; D = cs.LapTime / share(cs.LapLocation); }
    else return { done, lap: done, loc: 0, inLap: done ? lt[done - 1] - (done > 1 ? lt[done - 2] : 0) : null, t: S, end: true };
    let k = 0;
    while (k < maxK && share(k + 1) * D <= T - S) k++;
    if (!k) return { done, lap: done, loc: 0, inLap: done ? S - (done > 1 ? lt[done - 2] : 0) : null, t: S };
    const inLap = Math.round(share(k) * D);
    return { done, lap: n, loc: k, inLap, t: S + inLap };
  }
  // Race time at which rider o passed checkpoint k on lap n (k = 0: the line at the end of lap n).
  function passAt(o, n, k) {
    const lt = (o.LapDetails || []).map(l => l.TotalTime);
    if (!k) return lt[n - 1] ?? null;
    const S = n > 1 ? lt[n - 2] : 0;
    if (S == null || lt[n - 1] == null) return null;
    return S + Math.round(share(k) * (lt[n - 1] - S));
  }
  function endTime(o) {
    const lt = (o.LapDetails || []).map(l => l.TotalTime), cs = o.CurrentSituation || {};
    if (o.Status === 'OK') return lt.length ? lt[lt.length - 1] : 0;
    return (cs.TotalTime ?? lt[lt.length - 1] ?? 0) + (END_DELAY[o.Status] || 0);
  }

  function snapshot(ov, T) {
    if (T < 0) return { Status: 'NotStarted', OverviewData: null };
    const rows = ov.OverviewData.map(o => {
      if (o.Status === 'DNS' || !o.CurrentSituation) return { o, out: true };
      if (T >= endTime(o)) return { o, out: o.Status !== 'OK', fin: o.Status === 'OK', p: place(o, Infinity) };
      return { o, p: place(o, T) };
    });
    // Running order: finished riders, then riders on course by distance covered, earlier first; then out of race.
    const prog = x => x.fin ? 1e9 - x.o.Pos : (x.p.loc ? (x.p.lap - 1) * 100 + x.p.loc : x.p.done * 100);
    const on = rows.filter(x => !x.out).sort((a, b) => prog(b) - prog(a) || a.p.t - b.p.t);
    on.forEach((x, i) => { x.pos = i + 1; });
    const lead = on[0];
    const out = [];
    let curLap = 0;
    for (const x of rows) {
      const o = x.o, p = x.p;
      if (!p) { out.push({ ...o, InRace: false, LapDetails: [], CurrentSituation: {}, RanksAfterLapAfterLap: [] }); continue; }
      const laps = (o.LapDetails || []).slice(0, p.done);
      let gap = null;
      if (lead && x !== lead && !x.out) {
        const L = passAt(lead.o, p.loc ? p.lap : p.done, p.loc);
        if (L != null) gap = Math.max(0, Math.round((p.t - L) / 1000) * 1000);
      } else if (x === lead) gap = 0;
      const inRace = !x.out && !x.fin;
      if (inRace) curLap = Math.max(curLap, p.loc ? p.lap : p.done + 1);
      out.push({
        ...o,
        InRace: inRace,
        Status: x.out ? o.Status : 'OK',
        Pos: x.out ? o.Pos : x.pos,
        LapDetails: laps,
        LapTimes: laps.map(l => l.LapTime),
        RanksAfterLapAfterLap: (o.RanksAfterLapAfterLap || []).slice(0, p.done),
        CurrentSituation: x.out ? o.CurrentSituation : {
          Pos: x.pos, Lap: p.lap, LapLocation: p.loc, LapTime: p.inLap, TotalTime: p.t, GapWithFirst: gap,
        },
      });
    }
    const finished = rows.every(x => x.out || x.fin);
    return {
      ...ov, OverviewData: out, RaceTime: Math.round(T),
      Status: finished ? 'Finished' : 'InProgress', CurLap: finished ? ov.CurLap : curLap,
      GeneratedDateTime: new ReplayDate().toISOString(),
    };
  }

  async function crGet(path) {
    const m = path.match(/^xco\/[^/]+\/(overview|registration)\/(\w+)$/);
    if (!m) throw new Error('not in test data');
    const data = await load(m[2], m[1]);
    if (m[1] === 'registration') return data;
    const r = Object.values(races).find(x => x.test && x.live && x.live.key === m[2]);
    if (!r) throw new Error('no test race');
    return snapshot(data, Date.now() - r.test.startV);
  }

  /* ---------- Adding a test race ---------- */
  const DAYS = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'];
  const MONS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
  async function addRace(def) {
    const reg = await load(def.key, 'registration');
    await load(def.key, 'overview');
    // Starts at the next whole minute at least a minute away (start lists only give hours and minutes).
    const now = Date.now(), startV = Math.ceil((now + 60000) / 60000) * 60000;
    const d = new ReplayDate(startV);
    const meta = {
      category: def.cat, discipline: def.disc,
      date: `${DAYS[d.getDay()]} ${d.getDate()} ${MONS[d.getMonth()]} ${d.getFullYear()}`,
      startTime: `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`,
    };
    const riders = Object.values(reg).sort((a, b) => (a.StartOrder || 999) - (b.StartOrder || 999)).map(x => ({
      start: String(x.StartOrder || ''), flag: '', outfit: '', bib: String(x.Dossard % 1000), name: x.Nom || '',
      team: x.Team || '', uciId: x.RiderId || '', nat: x.Pays || '', yob: '', wcs: '', uci: '',
    }));
    // One copy of each race at a time: a new one replaces the old.
    for (const r of Object.values(races)) if (r.test && r.test.key === def.key) { delete races[r.id]; delete liveState[r.id]; }
    const id = `TEST ${def.key} ${startV}`;
    races[id] = { id, meta, riders, fileName: `${EVENT.name} ${def.cat}`, importedAt: new ReplayDate().toISOString(),
      live: { event: EVENT.id, key: def.key }, test: { key: def.key, startV, event: EVENT.name } };
    saveRaces();
    return id;
  }

  /* ---------- Test bar ---------- */
  const SPEEDS = [0, 1, 2, 5, 10, 20];
  const css = `
    body.test-mode { padding-bottom: calc(76px + env(safe-area-inset-bottom)); }
    body.test-mode .toast { bottom: calc(86px + env(safe-area-inset-bottom)); }
    body.test-mode header.bar { box-shadow: inset 0 -4px 0 #f59e0b; }
    .test-bar { position: fixed; left: 0; right: 0; bottom: 0; z-index: 40; background: #f59e0b; color: #1c1300;
      padding: 8px 12px calc(8px + env(safe-area-inset-bottom)); display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
    .test-bar .tb-label { font-weight: 900; letter-spacing: .04em; }
    .test-bar .tb-time { font-weight: 800; font-variant-numeric: tabular-nums; min-width: 130px; }
    .test-bar button { border: 1px solid #1c1300; background: #fff7e6; color: #1c1300; border-radius: 9px; padding: 8px 11px;
      font-weight: 800; font-size: 14px; cursor: pointer; min-height: 40px; }
    .test-bar button.on { background: #1c1300; color: #fff7e6; }
    .test-bar .tb-gap { flex: 1; }
    .test-pick { display: grid; grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); gap: 10px; margin-top: 12px; }
    .test-pick button { text-align: left; border: 1px solid var(--line); background: var(--bg); border-radius: 12px; padding: 12px; cursor: pointer; }
    .test-pick b { display: block; font-size: 17px; }
    .test-pick span { color: var(--muted); font-size: 13px; }
  `;
  function fmtRace(ms) {
    const neg = ms < 0, s = Math.floor(Math.abs(ms) / 1000);
    const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60, ss = String(s % 60).padStart(2, '0');
    const t = h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
    return neg ? `starts in ${t}` : `race time ${t}`;
  }
  function activeRace() {
    const r = currentId && races[currentId];
    if (r && r.test) return r;
    return Object.values(races).filter(x => x.test).sort((a, b) => b.test.startV - a.test.startV)[0] || null;
  }
  function renderBar() {
    const r = activeRace();
    $('#tbTime').textContent = r ? `${r.meta.category} · ${fmtRace(Date.now() - r.test.startV)}` : 'no test race yet';
    document.querySelectorAll('#tbSpeeds button').forEach(b => b.classList.toggle('on', +b.dataset.s === clk.speed));
  }
  function openPicker() {
    $('#repTitle').textContent = `Test race · ${EVENT.name}`;
    const xcc = RACES.filter(x => /SHORT/.test(x.disc)), xco = RACES.filter(x => !/SHORT/.test(x.disc));
    const btns = list => list.map(x => `<button data-test-key="${x.key}"><b>${x.cat}</b><span>${/SHORT/.test(x.disc) ? 'XCC' : 'XCO'} · replay of the real timing</span></button>`).join('');
    $('#repBody').innerHTML = `<p class="rep-sub">Pick a race to replay. It is added as a race starting at the next minute, with its real
      riders, lap times, pulls (-80%) and DNFs. Use the speed buttons at the bottom to run it faster. Nothing here touches your real races.</p>
      <h3>XCC</h3><div class="test-pick">${btns(xcc)}</div><h3>XCO</h3><div class="test-pick">${btns(xco)}</div>`;
    $('#report').classList.remove('hidden');
  }

  function init() {
    document.body.classList.add('test-mode');
    const st = document.createElement('style'); st.textContent = css; document.head.appendChild(st);
    const bar = document.createElement('div');
    bar.className = 'test-bar';
    bar.innerHTML = `<span class="tb-label">TEST</span><span class="tb-time" id="tbTime"></span>
      <span id="tbSpeeds">${SPEEDS.map(s => `<button data-s="${s}">${s ? s + '×' : '❚❚'}</button>`).join(' ')}</span>
      <button id="tbJump1">+1 min</button><button id="tbJump5">+5 min</button><span class="tb-gap"></span>
      <button id="tbAdd">Test races</button><button id="tbExit">Exit test</button>`;
    document.body.appendChild(bar);
    $('#tbSpeeds').onclick = e => { const b = e.target.closest('button'); if (b) { setClock(vnow(), +b.dataset.s); renderBar(); } };
    const jump = ms => { setClock(vnow() + ms, clk.speed); renderBar(); if (currentId) refreshLive(currentId); };
    $('#tbJump1').onclick = () => jump(60000);
    $('#tbJump5').onclick = () => jump(300000);
    $('#tbAdd').onclick = openPicker;
    $('#tbExit').onclick = () => { location.href = location.pathname; };
    $('#repBody').addEventListener('click', async e => {
      const b = e.target.closest('[data-test-key]');
      if (!b) return;
      e.stopPropagation();
      const def = RACES.find(x => x.key === b.dataset.testKey);
      try {
        const id = await addRace(def);
        closeReport();
        openRace(id);
        toast(`Test race added: ${def.cat}, starts ${races[id].meta.startTime}. Speed it up below.`);
      } catch (err) {
        toast(`Could not load the test race: ${err.message}`);
      }
    }, true);
    $('#importBtn').classList.add('hidden');
    $('#verTag').textContent += ' TEST';
    $('#emptyState').innerHTML = `<h2>Test mode</h2><p>Replays a past World Cup race with its real timing, so you can try the app
      without a race on. Your real races are not shown or changed.</p><p><button class="btn primary" id="tbAdd2">Pick a test race</button></p>`;
    $('#tbAdd2').onclick = openPicker;
    renderBar();
    setInterval(renderBar, 250);
  }

  window.TEST = { storeKey: 'pull80.test.races.v1', crGet, init };
})();
