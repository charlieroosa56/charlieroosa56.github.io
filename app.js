/* Machine List app: same screens as the crew equipment app (Fleet, Due, Changes, and the unit page),
   but everything lives on this phone first. Updates wait in an outbox and go to your sheet by
   themselves once there's signal. */
(function () {
  "use strict";
  const C = window.EQ_CORE;
  const M = window.MLSync;
  const CFG = window.ML_CONFIG || {};
  const VERSION = window.ML_VERSION || "dev";
  const BOOT_AT = Date.now();
  const $ = (sel, el) => (el || document).querySelector(sel);
  const esc = s => String(s === null || s === undefined ? "" : s).replace(/[&<>"']/g, ch => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
  const LONG_TEXT = new Set(["notes", "issues", "attnotes", "ins", "pto"]);
  const IN_CARDS = new Set(["loc", "insp"]); // shown in their own boxes near the top, not in the detail sections
  const PUMP = '<path d="M4 21V5a2 2 0 0 1 2-2h6a2 2 0 0 1 2 2v16"/><path d="M3 21h12"/><path d="M6.5 8h5"/><path d="M14 10h1.5a2 2 0 0 1 2 2v4.5a1.5 1.5 0 0 0 3 0V8.5L18 6"/>';
  const FUEL_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true">' + PUMP + '</svg>';
  const NOFUEL_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true">' + PUMP + '<path d="M2.5 2.5l19 19"/></svg>';
  const SHARE_SVG = '<svg class="share-ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 15V3"/><path d="m7 8 5-5 5 5"/><path d="M5 12v7a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-7"/></svg>';
  const PIN_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 21s-6.5-5.6-6.5-11a6.5 6.5 0 0 1 13 0c0 5.4-6.5 11-6.5 11z"/><circle cx="12" cy="10" r="2.4"/></svg>';
  const CLOCK_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="13" r="8"/><path d="M12 9v4l2.5 2"/><path d="M9.5 2.5h5"/></svg>';
  const POLL_MS = 120000;
  const STALE_RE = /^not used/i;
  const LOCK_CHOICES = [[0, "Every time I open it"], [15 * 60000, "After 15 minutes away"], [60 * 60000, "After an hour away"], [-1, "Never"]];

  const S = {
    phase: "boot",   // boot | setup | stuck (storage not answering, code saved) | app
    me: { name: "", isOwner: true }, readOnly: false,
    units: new Map(), unitsLoaded: false, changes: [], changesLoaded: false, problems: [], problemsLoaded: false,
    tab: "fleet", q: "", cat: "all", st: "all", chFilter: "waiting", tabOrder: [],
    openId: null, adding: null, quick: null, editing: null, detailStale: false, attDraft: null, showNA: false,
    openSecs: new Set(["IDENTITY & STATUS"]), listScroll: 0,
    keyBad: false, update: false, confirmReset: false, installEvt: null, storageError: false,
    sendState: null, sendSkips: {}   // sending approved changes to the master sheet: null | "confirm" | "busy"
  };
  // The sheet's last copy, plus updates made on this phone that the sheet hasn't confirmed yet.
  const D = {
    setup: null, ver: "", baseAt: 0, loaded: false, units: new Map(), changes: [], problems: [], config: {}, sheetUrl: "", changesTotal: 0,
    outbox: [], busy: false, again: null, fails: 0, offline: false, lastOk: 0, tick: 0, timer: null, kickTimer: null, swReg: null
  };
  // The PIN lock.
  const L = { pin: null, open: false, mode: "unlock", entry: "", first: "", msg: "", bad: false, shake: false, fails: 0, until: 0, fromSetup: false };

  function lsGet(k, d) { try { const v = localStorage.getItem("ml." + k); return v === null ? d : JSON.parse(v); } catch (e) { return d; } }
  function lsSet(k, v) { try { localStorage.setItem("ml." + k, JSON.stringify(v)); } catch (e) { /* this phone's convenience only */ } }
  function lsDel(k) { try { localStorage.removeItem("ml." + k); } catch (e) { /* ignore */ } }

  const today = () => C.startOfToday();
  const unitsArr = () => [...S.units.values()].sort((a, b) => ((a.order ?? 999) - (b.order ?? 999)) || a.id.localeCompare(b.id));
  const nameOf = u => (u.v && u.v.name) || u.id;
  const openProblems = id => S.problems.filter(p => p.unit === id && p.status === "open");
  const fixedProblems = id => S.problems.filter(p => p.unit === id && p.status === "fixed");
  // Fuel flags and problem reports from a coworker sit on the Changes list too, but never go to the master sheet.
  const isMasterChange = c => !/^(fuel$|prob:|fix:)/.test(String((c && c.key) || ""));
  const needsFuel = u => !!(u.fuel && u.fuel.needs);
  const hasFuel = u => C.applies(u, "ENG");
  const firstName = n => String(n || "").trim().split(/\s+/)[0] || "";
  const normKey = s => String(s || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  const fmtKey = c => (c && c.length === 12 ? c.slice(0, 4) + "-" + c.slice(4, 8) + "-" + c.slice(8) : c || "");
  const isOffline = () => D.offline || navigator.onLine === false;

  function whoName(by) {
    if (!by) return "Someone";
    if (S.me.name && by === S.me.name) return "You";
    return firstName(by);
  }
  function whenText(iso) {
    const d = new Date(iso);
    if (!iso || isNaN(d)) return "";
    return C.usDate(d) + " " + d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
  }
  function shortTime(ms) {
    const d = new Date(ms);
    const t = d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
    const day = new Date(d); day.setHours(0, 0, 0, 0);
    const diff = Math.round((today() - day) / 86400000);
    return diff === 0 ? t : diff === 1 ? "yesterday " + t : (d.getMonth() + 1) + "/" + d.getDate() + " " + t;
  }
  function standalone() {
    try { return !!(navigator.standalone || window.matchMedia("(display-mode: standalone)").matches); } catch (e) { return false; }
  }
  function isIOS() {
    return /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  }
  function isAndroid() { return /Android/i.test(navigator.userAgent); }

  function newId(prefix) {
    const r = Math.random().toString(36).slice(2, 6).toUpperCase().padEnd(4, "0");
    return prefix + "-" + Date.now().toString(36).toUpperCase() + "-" + r;
  }
  const clone = o => JSON.parse(JSON.stringify(o));
  function merge(t, s) {
    Object.keys(s).forEach(k => {
      const v = s[k];
      if (v && typeof v === "object" && !Array.isArray(v)) {
        if (!t[k] || typeof t[k] !== "object" || Array.isArray(t[k])) t[k] = {};
        merge(t[k], v);
      } else t[k] = Array.isArray(v) ? v.slice() : v;
    });
    return t;
  }

  // ---------------------------------------------------------------- data on this phone
  function loadState(st, ver, at) {
    st = st || {};
    D.units = new Map((st.units || []).map(u => [u.id, u]));
    D.changes = st.changes || [];
    D.problems = st.problems || [];
    D.config = st.config || {};
    D.sheetUrl = st.sheetUrl || "";
    D.changesTotal = Number(st.changesTotal) || D.changes.length;
    D.taken = Array.isArray(st.taken) ? st.taken.map(String) : [];   // every ID in use, even ones this phone can't see yet
    D.ver = String(ver || "");
    D.baseAt = at || 0;
    D.loaded = true;
    applyConfig();
  }

  // Names, people and excavator groups come from the sheet's Settings tab.
  function applyConfig() {
    const c = D.config || {};
    C.configure(c);
    S.me.name = c.name || "Me";
    S.me.isOwner = c.role !== "crew";   // a coworker's code: everything they send waits for the owner's approval
    S.me.limited = !!c.limited;   // a code just for certain machines: it sees only those, and adds none
    S.me.home = typeof c.home === "string" ? c.home : "";   // a code that opens on its own machine (Home screen on the Crew tab)
    const mark = $("#brandMark"), name = $("#brandName");
    if (mark) mark.textContent = c.mark || "ML";
    if (name) name.textContent = c.brand || "Machine List";
  }

  // A unit added on this phone, as it looks before the sheet has it. One a coworker adds waits for approval.
  function unitFromAdd(op) {
    const u = { att: [], code: op.code, g: C.CODE_G[op.code] || "HEQ", id: op.unit, kind: op.kind || "", order: op.order, svc: clone(op.svc || {}),
      unconfirmed: [], v: Object.assign({}, op.v || {}, { status: "Active" }), born: op.born };
    if (op.ext) u.ext = op.ext;
    if (op.tpl) u.tpl = op.tpl;
    if (!S.me.isOwner) { u.pending = true; u.by = S.me.name; }
    return u;
  }
  // An update for a unit added in the app names the update that made it (born), so it still finds the unit if it
  // went in under the next free ID because another phone got that one first.
  const withBorn = (u, op) => (u && u.born ? Object.assign(op, { born: u.born }) : op);

  // The sheet's copy with this phone's waiting updates laid on top, so the screen shows them right away.
  function derive() {
    const units = new Map(D.units);
    const born = new Map();   // the update that made a unit added in the app -> its ID on the sheet
    units.forEach(u => { if (u.born) born.set(u.born, u.id); });
    const idOf = op => (op.born && born.get(op.born)) || op.unit;
    const pend = [];
    let problems = D.problems.slice();
    let tabOrder = Array.isArray(D.config && D.config.tabOrder) ? D.config.tabOrder : [];
    const appr = new Map(), copied = new Map();
    const logPend = (op, id) => (op.log || []).forEach(l => pend.push({ id: l.cid, at: op.at, by: S.me.name, unit: id || op.unit, unitName: op.unitName || (op.v && op.v.name),
      section: l.section, label: l.label, key: l.key, from: l.from, to: l.to, approval: "", synced: "", note: l.kind === "confirm" ? "Confirmed" : "", pending: true }));
    D.outbox.forEach(op => {
      if (op.t === "unit") {
        const id = idOf(op), u = units.get(id); if (!u) return;
        if (op.born && u.born !== op.born) return;   // meant for a unit this phone added that never went in
        units.set(id, merge(clone(u), op.patch || {}));
        logPend(op, id);
      } else if (op.t === "add") {
        if (born.has(op.born)) return;   // the sheet has it already
        if (units.has(op.unit)) return;   // that ID was taken in the meantime: the sheet gives it the next free one
        units.set(op.unit, unitFromAdd(op));
        born.set(op.born, op.unit);
        logPend(op);
      } else if (op.t === "taborder") {
        if (Array.isArray(op.order)) tabOrder = op.order;
      } else if (op.t === "fuel") {
        const id = idOf(op), u = units.get(id); if (!u || (op.born && u.born !== op.born)) return;
        const before = !!(u.fuel && u.fuel.needs);
        units.set(id, Object.assign({}, u, { fuel: { needs: op.needs, at: op.at, by: S.me.name } }));
        if (!S.me.isOwner) pend.push(crewPending(op, id, op.unitName || nameOf(u), "Fuel", before ? "Yes" : "No", op.needs ? "Yes" : "No", "fuel"));
      } else if (op.t === "prob") {
        const id = idOf(op);
        problems.unshift({ id: op.pid, at: op.at, by: S.me.name, unit: id, unitName: op.unitName, text: op.text, status: "open", pending: true });
        if (!S.me.isOwner) pend.push(crewPending(op, id, op.unitName, "Problem", "", op.text, "prob:" + op.pid));
      } else if (op.t === "fix") {
        const pr = problems.find(p => p.id === op.pid);
        problems = problems.map(p => (p.id === op.pid ? Object.assign({}, p, { status: "fixed", fixedAt: op.at, fixedBy: S.me.name }) : p));
        if (!S.me.isOwner && pr) pend.push(crewPending(op, pr.unit, pr.unitName, "Problem", pr.text, "Fixed", "fix:" + op.pid));
      } else if (op.t === "probx") {
        problems = problems.map(p => (p.id === op.pid ? Object.assign({}, p, op.val === "Declined" ? { status: "declined" } : { status: "open", fixedAt: "", fixedBy: "" }) : p));
      } else if (op.t === "approve") {
        (op.cids || []).forEach(id => appr.set(id, op.val));
      } else if (op.t === "copied") {
        (op.cids || []).forEach(id => { if (!copied.has(id)) copied.set(id, op.at); });
      }
    });
    const seen = new Set(D.changes.map(c => c.id));
    let changes = pend.filter(c => !seen.has(c.id)).reverse().concat(D.changes);
    if (appr.size || copied.size) {
      changes = changes.map(c => {
        if (c.synced) return c;   // once it's in the master sheet, it stays as it was
        let x = c;
        if (appr.has(c.id)) x = Object.assign({}, x, { approval: appr.get(c.id) });
        if (copied.has(c.id)) x = Object.assign({}, x, { synced: copied.get(c.id) });
        return x;
      });
    }
    const pseen = new Set();
    problems = problems.filter(p => (pseen.has(p.id) ? false : (pseen.add(p.id), true)));
    // A unit a coworker added waits for approval: until its New unit line is approved, only they and the owner
    // see it (the sheet sends it to no one else). Declined, it's off the app.
    changes.forEach(c => {
      const u = c.key === "newunit" && units.get(c.unit);
      if (!u || !u.pending) return;
      const st = changeState(c);
      if (st === "declined") units.delete(c.unit);
      else if (st === "approved" || st === "synced") units.set(c.unit, Object.assign({}, u, { pending: false }));
    });
    // A unit this phone added that went in under the next free ID (another phone got that one first): stay on it.
    const follow = id => {
      const was = id && S.units.get(id);
      if (!was || !was.born) return id;
      const to = born.get(was.born);
      if (to && to !== id) {
        const msg = `Another phone just used ${id}, so ${nameOf(units.get(to) || was)} is ${to}.`;
        setTimeout(() => toast(msg), 0);   // after the sync's own "all synced"
        return to;
      }
      const now = units.get(id);
      return now && now.born !== was.born ? null : id;
    };
    if (S.openId) S.openId = follow(S.openId);
    if (S.quick) { const q = follow(S.quick.id); S.quick = q ? Object.assign({}, S.quick, { id: q }) : null; }
    S.units = units; S.changes = changes; S.problems = problems; S.tabOrder = tabOrder;
    S.unitsLoaded = S.changesLoaded = S.problemsLoaded = D.loaded;
    if (S.openId && !S.units.has(S.openId)) S.openId = null;
    if (S.quick && !S.units.has(S.quick.id)) S.quick = null;
  }

  // The equipment tabs in the owner's order (press and hold a tab to move it); anything new goes at the end.
  function groupOrder() {
    const known = new Set(C.GROUP_ORDER), seen = new Set(), out = [];
    (S.tabOrder || []).forEach(k => { if (known.has(k) && !seen.has(k)) { seen.add(k); out.push(k); } });
    C.GROUP_ORDER.forEach(k => { if (!seen.has(k)) out.push(k); });
    return out;
  }
  // The same order with the kinds that share a tab kept next to each other (the tab sits where its first kind is).
  function fleetOrder() {
    const out = [];
    groupOrder().forEach(k => { if (!out.includes(k)) C.tabMembers(C.tabOf(k)).forEach(m => { if (!out.includes(m)) out.push(m); }); });
    return out;
  }

  // A coworker's fuel flag, problem report or Mark fixed, shown on the Changes list while it sends (same ID the sheet uses).
  function crewPending(op, unit, unitName, label, from, to, key) {
    return { id: "C" + String(op.id).slice(1), at: op.at, by: S.me.name, unit, unitName, section: "", label, key, from, to, approval: "", synced: "", note: "", pending: true };
  }

  function queueOp(op) {
    op.id = op.id || newId("O");
    op.at = new Date().toISOString();
    D.outbox.push(op);
    M.addOp(op).catch(() => toast("Couldn't save that on this phone. Its storage may be full."));
    derive();
    askBackgroundSend();
    kick();
  }

  // Android can send waiting updates later even if the app is closed by then.
  function askBackgroundSend() {
    if (!("serviceWorker" in navigator)) return;
    navigator.serviceWorker.ready.then(reg => (reg.sync && reg.sync.register ? reg.sync.register("ml-push") : null)).catch(() => { /* not on this phone */ });
  }

  async function reloadFromDb() {
    const [base, outbox, lastOk] = await Promise.all([M.get("base"), M.get("outbox"), M.get("lastOk")]);
    D.outbox = Array.isArray(outbox) ? outbox : [];
    if (lastOk) D.lastOk = lastOk;
    if (base && base.state && (String(base.ver || "") !== D.ver || (base.at || 0) !== D.baseAt)) loadState(base.state, base.ver, base.at);
    derive();
  }

  function kick() { clearTimeout(D.kickTimer); D.kickTimer = setTimeout(() => sync(), 800); }
  function schedule(ms) { clearTimeout(D.timer); D.timer = setTimeout(() => sync(), ms); }

  // ---------------------------------------------------------------- talking to the sheet
  async function sync(opts) {
    opts = opts || {};
    if (S.phase !== "app" || !D.setup || S.keyBad) return;
    if (D.busy) { D.again = Object.assign(D.again || {}, opts); return; }
    if (!opts.full && !opts.user && document.visibilityState === "hidden" && !D.outbox.length) { schedule(POLL_MS); return; }
    clearTimeout(D.timer);
    D.busy = true;
    D.tick++;
    renderHeader();
    const full = !!opts.full || D.tick % 8 === 0;
    let r;
    const hello = D.hello;
    try { r = await M.withLock(() => M.syncAll({ full, hello })); }
    catch (e) { r = { ok: false, error: "storage", message: String((e && e.message) || e) }; }
    D.busy = false;
    try { await reloadFromDb(); } catch (e) { /* keep what's on screen */ }
    const again = D.again; D.again = null;
    if (!r || !r.ok) {
      const err = r ? r.error : "";
      if (err === "bad_key") {
        // Twice in a row before pausing, so one odd answer from the sheet never asks for the code.
        D.badKeys = (D.badKeys || 0) + 1;
        if (D.badKeys < 2) { schedule(4000); return; }
        S.keyBad = true; D.offline = false;
        if (!D.loaded) { S.keyBad = false; D.badKeys = 0; S.phase = "setup"; render(); return; }   // nothing downloaded yet: the code changed, so ask for the new one
        render(true); return;
      }
      if (err === "not_setup" && D.setup) M.set("setup", D.setup).catch(() => { /* next try */ });
      D.fails++;
      D.offline = !!(r && r.offline);
      if (err === "busy") { renderHeader(); schedule(3000); return; }
      if (!D.offline && (opts.user || D.fails === 3)) toast("Couldn't sync with your sheet" + (r && r.message ? ": " + r.message : "") + ". It will keep trying.");
      else if (D.offline && opts.user) toast("No signal right now. Everything's saved on this phone and will send by itself.");
      render(true);
      schedule(navigator.onLine === false ? 60000 : Math.min(60000, 5000 * D.fails));
      return;
    }
    D.fails = 0; D.badKeys = 0; D.offline = false; D.lastOk = Date.now();
    if (hello && D.hello === hello) D.hello = null;
    (r.rejected || []).forEach(x => {
      const why = (x && x.why) || "the sheet turned it down";
      if (x && P.testId && x.id === P.testId) { P.testId = ""; toast(why); return; }
      toast("Couldn't save one update: " + why);
    });
    if (P.testId && (r.applied || []).includes(P.testId)) { P.testId = ""; toast("Test sent. It shows up on this phone in a few seconds."); }
    render(true);
    if (opts.user) toast(D.outbox.length ? "Still sending…" : "Everything's synced with your sheet.");
    if (again) { sync(again); return; }
    schedule(D.outbox.length ? 1500 : POLL_MS);
  }

  // ---------------------------------------------------------------- boot
  async function init() {
    S.tab = "fleet";   // the app always opens on the main list, where Back stays put
    S.cat = lsGet("cat", "");   // which equipment tab was open last (none yet: picked once the list is in)
    const skips = lsGet("skips", {});
    S.sendSkips = skips && typeof skips === "object" ? skips : {};
    S.showNA = lsGet("showNA", false);
    (lsGet("openSecs", null) || []).forEach(s => S.openSecs.add(s));
    registerSW();
    wireLifecycle();

    // What's saved on this phone. The setup code also has a spare copy, so a phone whose storage hiccups
    // (it happens on iPhones right after the app comes back) never asks for the code again.
    const saved = await readSaved();
    const spare = goodSetup(lsGet("setup", null));
    const reloaded = reloadedForStorage();
    let waited = 0;
    try { waited = Number(sessionStorage.getItem("ml.waited")) || 0; sessionStorage.removeItem("ml.waited"); } catch (e) { /* none */ }
    D.boot = bootFacts(saved, spare);
    if (!saved.ok) {
      // Storage that doesn't answer never means setting up again. A fresh start of the page usually clears it up;
      // after that, a screen that keeps trying by itself.
      if (!reloaded) { reloadForStorage(); return; }
      S.phase = "stuck"; S.stuckAt = Date.now(); S.stuckSpare = !!spare; render(); waitForStorage(); return;
    }
    let setup = goodSetup(saved.setup), hello = null;
    if (!setup && spare) {   // storage lost the setup but the spare copy has it: put it back
      setup = spare;
      hello = { why: "restored" };
      try { await M.set("setup", setup); } catch (e) { /* the first sync puts it back */ }
    } else if (setup && (saved.tries > 1 || reloaded || waited)) hello = { why: "storage", tries: saved.tries, reload: reloaded || waited > 0, stuck: waited };
    D.setup = setup;
    D.outbox = Array.isArray(saved.outbox) ? saved.outbox : [];
    L.pin = goodPin(saved.pin) || goodPin(lsGet("pin", null));
    if (L.pin && !goodPin(saved.pin) && saved.ok) M.set("pin", L.pin).catch(() => { /* next change */ });
    D.lastOk = saved.lastOk || 0;
    const base = saved.base;
    if (base && base.state) loadState(base.state, base.ver, base.at);
    // If this copy of the app now points at a different sync link, use it.
    if (D.setup && CFG.syncUrl && D.setup.url !== CFG.syncUrl) {
      D.setup = Object.assign({}, D.setup, { url: CFG.syncUrl });
      M.set("setup", D.setup).catch(() => { /* next time */ });
    }
    if (D.setup) { lsSet("setup", spareOf(D.setup)); keepStorage(); }
    if (L.pin) lsSet("pin", L.pin);
    if (hello && D.setup) D.hello = Object.assign({ id: newId("H") }, hello, phoneInfo(), { boot: D.boot });
    // Opened from the daily reminder: the Changes tab, with the main list under it for Back.
    const go = new URLSearchParams(location.search).get("open");
    if (go) { try { history.replaceState(history.state, "", location.pathname); } catch (e) { /* fine */ } }
    if (!D.setup) {
      // Nothing saved on this phone at all. If the phone's saved passwords have the code, set up with it.
      S.phase = "setup";
      if (await setupFromSaved()) return;
      render();
      return;
    }
    S.phase = "app";   // with no copy of the equipment yet, it shows Loading and downloads it with the saved code
    derive();
    S.openId = homeId();   // a code with a Home screen opens on its own machine
    navStart();
    if (shouldLock()) openLock("unlock");
    render();
    if (go === "changes") setTab("changes");
    sync({ full: true });
    if (!lsGet("pmSaved", false)) setTimeout(() => { if (D.setup) rememberCode(D.setup.key); }, 4000);
  }

  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const goodSetup = x => (x && typeof x === "object" && normKey(x.key).length === 12 && typeof x.url === "string" && /^https?:\/\//.test(x.url) ? x : null);
  const goodPin = x => (x && typeof x === "object" && typeof x.salt === "string" && typeof x.hash === "string" && x.hash ? x : null);
  const spareOf = st => ({ key: st.key, url: st.url, device: st.device || "", at: st.at || Date.now() });
  const phoneInfo = () => ({ phone: isIOS() ? "iPhone" : isAndroid() ? "Android" : "computer", app: standalone() });
  // A few quick tries, each on a fresh connection, before deciding this phone's storage isn't answering.
  async function readSaved() {
    const waits = [0, 400, 1200];
    for (let i = 0; i < waits.length; i++) {
      if (i) { M.reset(); await sleep(waits[i]); }
      try {
        const all = Promise.all(["setup", "base", "outbox", "pin", "lastOk"].map(k => M.get(k)));
        all.catch(() => { /* handled below */ });
        const got = await Promise.race([all, sleep(9000).then(() => null)]);
        if (!got) continue;   // stuck: start over on a fresh connection
        const [setup, base, outbox, pin, lastOk] = got;
        return { ok: true, tries: i + 1, setup, base, outbox, pin, lastOk };
      } catch (e) { /* try again */ }
    }
    return { ok: false, tries: waits.length };
  }
  function reloadedForStorage() {
    let at = 0;
    try { at = Number(sessionStorage.getItem("ml.storageReload")) || 0; sessionStorage.removeItem("ml.storageReload"); } catch (e) { /* none */ }
    return Date.now() - at < 120000;
  }
  function reloadForStorage() {
    try { sessionStorage.setItem("ml.storageReload", String(Date.now())); } catch (e) { /* reload anyway */ }
    location.reload();
  }
  // Still not answering after a fresh start: a screen that keeps trying by itself. After half a minute it also
  // offers to set the phone up again, in case this phone's storage never answers.
  function waitForStorage() {
    setTimeout(async () => {
      if (S.phase !== "stuck") return;
      M.reset();
      try {
        await M.get("setup");
        try { sessionStorage.setItem("ml.waited", String(Math.max(1, Math.round((Date.now() - S.stuckAt) / 1000)))); } catch (e) { /* fine */ }
        location.reload();
      } catch (e) {
        if (!S.stuckLong && Date.now() - S.stuckAt > 25000) { S.stuckLong = true; renderStuck(); }
        waitForStorage();
      }
    }, 2500);
  }
  // What this start found on the phone, for the note on the sheet's Sync tab when a phone has to set up again.
  function bootFacts(saved, spare) {
    let ls = 0;
    try { for (let i = 0; i < localStorage.length; i++) if (/^ml\.(?!seenAt$)/.test(localStorage.key(i) || "")) ls++; } catch (e) { ls = -1; }
    const had = saved.ok && !!(saved.setup || (saved.base && saved.base.state) || (Array.isArray(saved.outbox) && saved.outbox.length) || saved.pin);
    const f = { idb: !saved.ok ? "error" : had ? "data" : "empty", spare: !!spare, ls,
      sw: !!(navigator.serviceWorker && navigator.serviceWorker.controller), pm: !!window.PasswordCredential, ua: uaShort() };
    const seen = Number(lsGet("seenAt", 0)) || 0;
    if (seen) f.away = Math.max(0, Math.round((Date.now() - seen) / 60000));
    try {
      const sm = navigator.storage;
      if (sm && sm.persisted) sm.persisted().then(p => { f.kept = !!p; }).catch(() => { /* unknown */ });
      if (sm && sm.estimate) sm.estimate().then(e => { if (e && e.quota) f.freeMB = Math.max(0, Math.round((e.quota - (e.usage || 0)) / 1048576)); }).catch(() => { /* unknown */ });
    } catch (e) { /* not on this phone */ }
    return f;
  }
  function uaShort() {
    const ua = navigator.userAgent || "";
    let os = "", m;
    if (/iPhone|iPad|iPod/.test(ua) && (m = ua.match(/OS (\d+)_(\d+)/))) os = "iOS " + m[1] + "." + m[2];
    else if ((m = ua.match(/Android (\d+)/))) os = "Android " + m[1];
    else if (/Windows/.test(ua)) os = "Windows";
    else if (/Mac OS X/.test(ua)) os = "Mac";
    const b = /SamsungBrowser\//.test(ua) ? "Samsung Internet" : /EdgA\/|EdgiOS|Edg\//.test(ua) ? "Edge" : /DuckDuckGo/.test(ua) ? "DuckDuckGo"
      : /Firefox\/|FxiOS/.test(ua) ? "Firefox" : /CriOS|Chrome\//.test(ua) ? "Chrome" : /Version\/[\d.]+.*Safari\//.test(ua) ? "Safari" : "";
    return (os + " " + b).trim().slice(0, 40);
  }

  // The phone's saved passwords (Google Password Manager on Android) keep a copy of the code, apart from the app's
  // own storage. If the phone ever wipes the app's storage, the app gets the code back from there by itself.
  function rememberCode(code) {
    if (!window.PasswordCredential || !navigator.credentials || !navigator.credentials.store || normKey(code).length !== 12) return;
    try {
      const who = (D.config && D.config.name) || "";
      const c = new PasswordCredential({ id: (who ? who + " - " : "") + "Machine List", password: fmtKey(normKey(code)), name: "Machine List setup code" });
      navigator.credentials.store(c).then(() => lsSet("pmSaved", true)).catch(() => { /* not saved this time */ });
    } catch (e) { /* not on this phone */ }
  }
  async function savedCode(silent) {
    if (!window.PasswordCredential || !navigator.credentials || !navigator.credentials.get) return "";
    try {
      const ask = navigator.credentials.get({ password: true, mediation: silent ? "silent" : "optional" });
      ask.catch(() => { /* handled below */ });
      const c = await Promise.race([ask, sleep(silent ? 5000 : 120000).then(() => null)]);
      const code = c && c.type === "password" ? normKey(c.password) : "";
      return code.length === 12 ? code : "";
    } catch (e) { return ""; }
  }
  // Nothing on the phone: set up with the code from the phone's saved passwords, without asking. False if there's
  // no saved code (or no signal), and the setup screen shows instead.
  async function setupFromSaved() {
    if (!CFG.syncUrl || navigator.onLine === false) return false;
    const code = await savedCode(true);
    if (!code) return false;
    S.autoSetup = true;
    render();
    const r = await connect(code, "keychain");
    S.autoSetup = false;
    if (r.ok) return true;
    S.setupNote = r.bad ? "The code saved on this phone didn't work. Type the one from your sheet." : r.why;
    return false;
  }
  // Asks the phone to keep the app's storage even when it runs low on space.
  function keepStorage() {
    try {
      const sm = navigator.storage;
      if (sm && sm.persist) (sm.persisted ? sm.persisted() : Promise.resolve(false)).then(p => p || sm.persist()).catch(() => { /* best effort */ });
    } catch (e) { /* best effort */ }
  }

  function wireLifecycle() {
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden") {
        if (!L.open) lsSet("seenAt", Date.now());
        if (D.outbox.length) askBackgroundSend();
        return;
      }
      if (S.phase !== "app") return;
      if (!L.open && shouldLock()) openLock("unlock");
      sync({ full: true });
      checkForUpdate(false);
    });
    window.addEventListener("online", () => { D.offline = false; renderHeader(); if (S.phase === "app") sync(); });
    window.addEventListener("offline", () => { D.offline = true; renderHeader(); });
    window.addEventListener("pagehide", () => { if (!L.open) lsSet("seenAt", Date.now()); });
    setInterval(() => { if (!L.open && document.visibilityState === "visible") lsSet("seenAt", Date.now()); }, 30000);
    window.addEventListener("beforeinstallprompt", e => {
      e.preventDefault();
      S.installEvt = e;
      if (S.phase === "setup") renderSignin(); else if (S.tab === "fleet") renderFleet(); else if (S.tab === "me") renderMe();
    });
  }

  function registerSW() {
    if (!("serviceWorker" in navigator) || location.protocol === "file:") return;
    let hadController = !!navigator.serviceWorker.controller;
    navigator.serviceWorker.register("sw.js").then(reg => { D.swReg = reg; }).catch(() => { /* app still works while open */ });
    let reloading = false;
    navigator.serviceWorker.addEventListener("controllerchange", () => {
      if (!hadController) { hadController = true; return; }   // first install: nothing to swap
      if (reloading) return;
      if (Date.now() - BOOT_AT < 8000 && !S.editing) { reloading = true; location.reload(); return; }
      S.update = true;
      render(true);
    });
    navigator.serviceWorker.addEventListener("message", e => {
      if (e.data && e.data.t === "synced" && S.phase === "app") reloadFromDb().then(() => render(true)).catch(() => { /* fine */ });
      if (e.data && e.data.t === "open" && S.phase === "app" && TABS.includes(e.data.tab)) { S.quick = null; setTab(e.data.tab); }
    });
  }

  let lastUpdateCheck = 0;
  function checkForUpdate(byHand) {
    const reg = D.swReg;
    if (!reg) { if (byHand) toast("Updates show up here once the app is on your home screen."); return; }
    if (!byHand && Date.now() - lastUpdateCheck < 30 * 60000) return;
    lastUpdateCheck = Date.now();
    reg.update().then(() => {
      if (!byHand) return;
      setTimeout(() => { if (!S.update) toast(reg.installing || reg.waiting ? "Getting the new version…" : "You have the latest version."); }, 2500);
    }).catch(() => { if (byHand) toast("Couldn't check for an update. No signal?"); });
  }

  // ---------------------------------------------------------------- one-time setup on this phone
  async function doSetup(form) {
    const code = normKey(form.elements.code.value);
    if (code.length !== 12) return showWarn(form, "setupWarn", "The setup code is 12 letters and numbers, like ABCD-EF23-GH45.");
    if (!CFG.syncUrl) return showWarn(form, "setupWarn", "This copy of the app isn't linked to your sheet yet.");
    if (navigator.onLine === false) return showWarn(form, "setupWarn", "No signal. You need service for this one-time step.");
    setFormBusy(form, true);
    showWarn(form, "setupWarn", "");
    const btn = form.querySelector("button[type=submit]");
    if (btn) btn.textContent = "Downloading your machines…";
    const r = await connect(code, "setup");
    if (r.ok) return;
    setFormBusy(form, false);
    if (btn) btn.textContent = "Connect";
    showWarn(form, "setupWarn", r.why);
  }
  async function useSavedCode() {
    const code = await savedCode(false);
    const inp = $("#setupCode");
    if (!code) { toast("No code saved on this phone yet."); return; }
    if (inp) { inp.value = fmtKey(code); const f = inp.closest("form"); if (f) doSetup(f); }
  }

  // Signs this phone in with a setup code: downloads everything, saves it on the phone and opens the app.
  async function connect(code, why) {
    const device = newId("D");
    const hello = Object.assign({ id: newId("H"), why, storage: S.storageError ? "error" : "" }, phoneInfo(), { boot: D.boot || {} });
    let res;
    try { res = await M.post(CFG.syncUrl, { key: code, device, app: VERSION, full: true, ops: [], hello }, 60000); }
    catch (e) {
      return { ok: false, why: e && e.server ? "Your sheet's sync link had a problem: " + e.message : "Couldn't reach your sheet. Check your signal and try again." };
    }
    if (!res || !res.ok || !res.state) {
      const bad = !!(res && res.error === "bad_key");
      return { ok: false, bad, why: bad ? "That code doesn't work. Check it and try again." : "Your sheet had a problem" + (res && res.message ? ": " + res.message : "") + ". Try again in a minute." };
    }
    const setup = { key: code, url: CFG.syncUrl, device, at: Date.now() };
    try {
      await M.set("setup", setup);
      await M.set("base", { ver: String(res.ver || ""), state: res.state, at: Date.now() });
      await M.set("lastOk", Date.now());
    } catch (e) {
      return { ok: false, why: "This phone wouldn't let the app save anything. In Safari, private browsing blocks it." };
    }
    lsSet("setup", spareOf(setup));
    keepStorage();
    S.storageError = false;
    S.setupNote = "";
    D.setup = setup;
    D.lastOk = Date.now();
    loadState(res.state, res.ver, 0);
    derive();
    S.phase = "app";
    S.tab = "fleet";
    S.openId = homeId();
    navStart();
    lsSet("seenAt", Date.now());
    if (!L.pin && why === "setup") openLock("new", true);
    render();
    toast(why === "keychain" ? "Set up again with the code saved on this phone." : `All set. ${S.units.size} ${S.units.size === 1 ? "unit is" : "units are"} saved on this phone.`);
    schedule(POLL_MS);
    if (why === "setup") setTimeout(() => rememberCode(code), L.open ? 1500 : 300);
    return { ok: true };
  }

  // ---------------------------------------------------------------- PIN lock
  async function pinHash(salt, pin) {
    const data = new TextEncoder().encode(salt + ":" + pin);
    if (window.crypto && crypto.subtle) {
      const buf = await crypto.subtle.digest("SHA-256", data);
      return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, "0")).join("");
    }
    let h = 2166136261;   // very old browsers: a plain checksum is enough for a screen lock
    data.forEach(b => { h ^= b; h = Math.imul(h, 16777619) >>> 0; });
    return "f" + h.toString(16);
  }
  function randomSalt() {
    const a = new Uint8Array(12);
    if (window.crypto && crypto.getRandomValues) crypto.getRandomValues(a); else a.forEach((x, i) => { a[i] = Math.floor(Math.random() * 256); });
    return [...a].map(b => b.toString(16).padStart(2, "0")).join("");
  }
  function shouldLock() {
    if (!L.pin || !(L.pin.after >= 0)) return false;
    const seen = Number(lsGet("seenAt", 0)) || 0;
    return Date.now() - seen >= Math.max(L.pin.after, 10000);
  }
  function openLock(mode, fromSetup) {
    L.open = true; L.mode = mode; L.entry = ""; L.first = ""; L.msg = ""; L.bad = false; L.shake = false; L.fromSetup = !!fromSetup;
    if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
    renderLock();
  }
  function closeLock() {
    L.open = false; L.entry = ""; L.first = ""; L.msg = ""; L.bad = false; L.mode = "unlock"; L.fromSetup = false;
    lsSet("seenAt", Date.now());
    renderLock();
    render();
  }

  function renderLock() {
    const el = $("#lock");
    el.hidden = !L.open;
    document.body.classList.toggle("locked", L.open);
    if (!L.open) { el.innerHTML = ""; return; }
    const mark = esc((D.config && D.config.mark) || "ML");
    if (L.mode === "forgot") {
      el.innerHTML = `<div class="lock-card">
        <div class="brand-mark lg" aria-hidden="true">${mark}</div>
        <h2>Forgot your PIN?</h2>
        <p class="lock-sub">Type this phone's setup code to pick a new PIN.</p>
        <form class="editor" data-form="forgot" autocomplete="off">
          <label for="forgotCode">Setup code<input id="forgotCode" name="code" class="code-input" type="text" autocapitalize="characters" autocorrect="off" spellcheck="false" maxlength="14" placeholder="XXXX-XXXX-XXXX"></label>
          <p class="warn" id="forgotWarn" hidden></p>
          <div class="row-actions"><button class="btn primary wide" type="submit">Pick a new PIN</button></div>
        </form>
        <div class="lock-links"><button type="button" class="link" data-pin-act="back">Back</button></div>
      </div>`;
      const i = $("#forgotCode"); if (i) i.focus();
      return;
    }
    const title = { unlock: "Enter your PIN", change: "Enter your current PIN", new: "Pick a 4-digit PIN", confirm: "Type it again" }[L.mode] || "Enter your PIN";
    const sub = L.msg || (L.mode === "new" ? "You'll type it to open the app on this phone." : L.mode === "confirm" ? "Same 4 digits, to make sure." : "");
    const cool = L.until > Date.now();
    let links = "";
    if (L.mode === "unlock") links = `<button type="button" class="link" data-pin-act="forgot">Forgot PIN?</button>`;
    else if (L.fromSetup) links = `<button type="button" class="link" data-pin-act="skip">Skip, no PIN on this phone</button>`;
    else links = `<button type="button" class="link" data-pin-act="cancel">Cancel</button>`;
    const keys = ["1", "2", "3", "4", "5", "6", "7", "8", "9"].map(n => `<button type="button" data-pin="${n}"${cool ? " disabled" : ""}>${n}</button>`).join("");
    el.innerHTML = `<div class="lock-card">
      <div class="brand-mark lg" aria-hidden="true">${mark}</div>
      <h2>${esc(title)}</h2>
      <p class="lock-sub${L.bad ? " bad" : ""}" aria-live="polite">${esc(sub)}</p>
      <div class="pin-dots${L.shake ? " shake" : ""}" role="img" aria-label="${L.entry.length} of 4 digits">${[0, 1, 2, 3].map(i => `<span class="${i < L.entry.length ? "on" : ""}"></span>`).join("")}</div>
      <div class="pad">${keys}<button type="button" class="blank" tabindex="-1" aria-hidden="true"></button><button type="button" data-pin="0"${cool ? " disabled" : ""}>0</button><button type="button" class="del" data-pin="del" aria-label="Delete a digit">Delete</button></div>
      <div class="lock-links">${links}</div>
    </div>`;
    L.shake = false;
  }

  async function pinKey(k) {
    if (L.until > Date.now() || L.busy) return;
    if (k === "del") { L.entry = L.entry.slice(0, -1); if (L.bad) { L.bad = false; L.msg = ""; } return renderLock(); }
    if (L.entry.length >= 4) return;
    L.entry += k;
    if (L.bad) { L.bad = false; L.msg = ""; }
    renderLock();
    if (L.entry.length < 4) return;
    const entry = L.entry;
    L.busy = true;
    try {
      if (L.mode === "unlock" || L.mode === "change") {
        const ok = !!L.pin && (await pinHash(L.pin.salt, entry)) === L.pin.hash;
        if (ok) {
          L.fails = 0;
          if (L.mode === "change") { L.mode = "new"; L.entry = ""; L.msg = "Now pick the new one."; return renderLock(); }
          return closeLock();
        }
        L.fails++;
        L.entry = ""; L.bad = true; L.shake = true;
        if (L.fails >= 5) {
          L.until = Date.now() + 30000;
          L.msg = "Too many tries. Wait 30 seconds.";
          setTimeout(() => { L.fails = 3; L.msg = ""; L.bad = false; renderLock(); }, 30000);
        } else L.msg = "That's not it. Try again.";
        return renderLock();
      }
      if (L.mode === "new") { L.first = entry; L.mode = "confirm"; L.entry = ""; L.msg = ""; return renderLock(); }
      if (L.mode === "confirm") {
        if (entry !== L.first) { L.mode = "new"; L.entry = ""; L.first = ""; L.bad = true; L.shake = true; L.msg = "Those didn't match. Pick it again."; return renderLock(); }
        const salt = randomSalt();
        const pin = { salt, hash: await pinHash(salt, entry), after: L.pin && L.pin.after !== undefined ? L.pin.after : 15 * 60000 };
        try { await M.set("pin", pin); } catch (e) { L.msg = "Couldn't save the PIN on this phone."; L.bad = true; L.mode = "new"; L.entry = ""; return renderLock(); }
        L.pin = pin;
        lsSet("pin", pin);
        closeLock();
        toast("PIN saved. The app asks for it after you've been away 15 minutes. You can change that under the person button.");
      }
    } finally { L.busy = false; }
  }

  function forgotPin(form) {
    const code = normKey(form.elements.code.value);
    if (!D.setup || code !== normKey(D.setup.key)) return showWarn(form, "forgotWarn", "That's not this phone's setup code.");
    L.mode = "new"; L.entry = ""; L.first = ""; L.msg = "Pick your new PIN."; L.bad = false;
    renderLock();
  }

  // ---------------------------------------------------------------- render
  function render(fromSync) {
    const ready = S.phase === "app";
    $("#signin").hidden = ready || S.phase === "boot";
    $("#layout").hidden = !ready;
    $("#tabs").hidden = !ready;
    $("#meBtn").hidden = !ready;
    renderHeader();
    if (!ready) { if (S.phase === "setup") renderSignin(); else if (S.phase === "stuck") renderStuck(); return; }
    if (!S.me.isOwner && S.tab === "approved") S.tab = "fleet";
    $("#tab-approved").hidden = !S.me.isOwner;
    ["fleet", "due", "changes", "approved"].forEach(t => {
      $("#tab-" + t).setAttribute("aria-selected", String(S.tab === t));
    });
    $("#meBtn").setAttribute("aria-pressed", String(S.tab === "me"));
    TABS.forEach(t => { $("#view-" + t).hidden = S.tab !== t; });
    if (S.tab === "fleet") renderFleet();
    if (S.tab === "due") renderDue();
    if (S.tab === "changes") renderChanges();
    if (S.tab === "approved") renderApproved();
    if (S.tab === "me" && !(fromSync && typingInMe())) renderMe();
    if (fromSync && S.editing) { S.detailStale = true; return; }
    renderDetail();
  }

  function renderHeader() {
    const n = S.units.size;
    const line = $("#subline");
    let text, warn = false;
    const waiting = D.outbox.length;
    const off = isOffline();
    const plural = k => k + " update" + (k === 1 ? "" : "s");
    if (S.phase === "boot" || S.phase === "stuck") text = "Loading…";
    else if (S.phase === "setup") text = "Set up this phone";
    else if (!D.loaded) text = "Loading equipment…";
    else if (S.keyBad) { text = "Sync paused · setup code changed"; warn = true; }
    else if (waiting && off) { text = "No signal · " + plural(waiting) + " will send"; warn = true; }
    else if (waiting) text = "Sending " + plural(waiting) + "…";
    else if (off) text = "No signal · all saved on this phone";
    else {
      text = n + (n === 1 ? " unit" : " units");
      if (D.lastOk) text += " · synced " + shortTime(D.lastOk);
    }
    line.textContent = text;
    line.classList.toggle("warn", warn);
    $("#meName").textContent = firstName(S.me.name) || "Me";
    if (S.phase !== "app") return;
    const t = today();
    let over = 0, soon = 0;
    S.units.forEach(u => C.unitIssues(u, t).forEach(i => (i.st === "over" ? over++ : soon++)));
    const dc = $("#dueCount");
    dc.hidden = !(over + soon);
    dc.textContent = String(over + soon);
    dc.classList.toggle("hot", over > 0);
    let w = 0, ap = 0;
    S.changes.forEach(c => {
      if (!S.me.isOwner && c.by !== S.me.name) return;   // a coworker counts their own
      const s = changeState(c);
      if (s === "waiting") w++; else if (s === "approved" && isMasterChange(c)) ap++;
    });
    const cc = $("#chCount");
    cc.hidden = !w;
    cc.textContent = String(w);
    const ac = $("#apCount");
    ac.hidden = !ap;
    ac.textContent = String(ap);
  }

  function stateBlock(kind) {
    if (kind === "loading") return `<div class="card empty-state"><h3>Loading equipment</h3><p>${isOffline() ? "No signal right now. It all downloads by itself once there's service." : "Pulling up every machine, truck, trailer and small engine."}</p></div>`;
    if (S.me.limited) return `<div class="card empty-state"><h3>No machines yet</h3><p>This code isn't set up for any machines right now.</p></div>`;
    return `<div class="card empty-state"><h3>No equipment yet</h3><p>Your sheet doesn't have any units in it. Ask Claude to load the equipment list.</p></div>`;
  }

  function installSteps() {
    const ios = isIOS(), android = isAndroid();
    const iosSteps = `<div><div class="os">iPhone</div><ol><li>Open this page in <b>Safari</b>.</li><li>Tap the Share button ${SHARE_SVG}, then <b>Add to Home Screen</b>.</li><li>Open <b>Machines</b> from your home screen and set it up there.</li></ol></div>`;
    const andSteps = `<div><div class="os">Android</div><ol><li>In <b>Chrome</b>, tap the ⋮ menu, then <b>Add to Home screen</b> or <b>Install app</b>.</li><li>Open <b>Machines</b> from your home screen.</li></ol></div>`;
    return `<div class="install-steps">${ios ? iosSteps : android ? andSteps : iosSteps + andSteps}</div>`;
  }

  function renderStuck() {
    $("#signin").innerHTML = `<div class="card card-pad signin-card setup-card">
      <div class="brand-mark lg" aria-hidden="true">ML</div>
      <h2>Opening your equipment</h2>
      <p>This phone's storage is slow to answer right now. ${S.stuckSpare ? "Your setup code is still saved, so there's nothing to type." : "Everything is still saved on this phone; the app just can't open it yet."}</p>
      <p class="muted">The app keeps trying by itself. If this stays up, close the app all the way and open it again.</p>
      <div class="row-actions"><button class="btn primary wide" type="button" data-action="reload-app">Try again</button></div>
      ${S.stuckLong ? `<p class="muted small">Still stuck after closing and opening it? <button class="link" type="button" data-action="setup-anyway">Set this phone up again</button></p>` : ""}
    </div>`;
  }

  function renderSignin() {
    const el = $("#signin");
    if (S.autoSetup) {
      el.dataset.v = "auto";
      el.innerHTML = `<div class="card card-pad signin-card setup-card"><div class="brand-mark lg" aria-hidden="true">ML</div>
        <h2>Setting up this phone</h2><p>Using the setup code saved on this phone, and downloading your machines.</p></div>`;
      return;
    }
    if (el.querySelector("form[data-form='setup']") && el.dataset.v === String(!!S.installEvt)) return; // keep what they're typing
    el.dataset.v = String(!!S.installEvt);
    const ios = isIOS(), app = standalone();
    let html = `<div class="card card-pad signin-card setup-card">
      <div class="brand-mark lg" aria-hidden="true">ML</div>
      <h2>Set up this phone</h2>`;
    if (S.storageError) html += `<p class="signin-msg">This browser won't let the app save anything (private browsing does that). Open it in a regular window.</p>`;
    if (!app && ios) {
      html += `<div class="card card-pad tip"><p><b>First, put it on your home screen.</b> On iPhone the home screen app keeps its own copy of everything, so set it up from there, not here in Safari.</p></div>${installSteps()}
        <p class="muted small">Already on your home screen? Open it from there. Setting up a laptop or iPad instead? Go ahead below.</p>`;
    } else if (!app) {
      html += `<p class="muted">Tip: put it on your home screen so it opens like an app.${S.installEvt ? "" : " " + (isAndroid() ? "In Chrome, tap ⋮, then <b>Add to Home screen</b>." : "")}</p>`;
      if (S.installEvt) html += `<div class="row-actions"><button class="btn" type="button" data-action="install">Add to home screen</button></div>`;
    }
    html += `<p>Type the setup code you were given. You only do this once on each phone, and it needs signal to download the machines.</p>
      <form class="editor" data-form="setup" autocomplete="off">
        <label for="setupCode">Setup code<input id="setupCode" name="code" class="code-input" type="text" inputmode="text" autocapitalize="characters" autocorrect="off" spellcheck="false" maxlength="14" placeholder="XXXX-XXXX-XXXX"></label>
        <p class="warn" id="setupWarn"${S.setupNote ? "" : " hidden"}>${esc(S.setupNote || "")}</p>
        <div class="row-actions"><button class="btn primary wide" type="submit">Connect</button></div>
        ${window.PasswordCredential ? `<div class="row-actions"><button class="btn quiet wide" type="button" data-action="use-saved">Use the code saved on this phone</button></div>` : ""}
      </form>
      ${CFG.syncUrl ? "" : `<p class="warn-text">This copy of the app isn't linked to your sheet yet.</p>`}
      <p class="muted small">After this, the app works with no signal. What you add goes to your sheet by itself once you have service.</p>
    </div>`;
    el.innerHTML = html;
  }

  // ---------------------------------------------------------------- fleet
  function haystack(u) {
    const v = u.v || {};
    return [u.id, v.name, v.make, v.model, v.owner, C.personName(v.owner), v.serial, v.loc, v.year, C.catName(u),
      C.atShop(u) ? "at shop" : "", openProblems(u.id).length ? "problem" : "", needsFuel(u) ? "needs fuel" : ""]
      .concat(u.att || []).join(" ").toLowerCase();
  }
  function matchSt(u, st) {
    switch (S.st) {
      case "all": return true;
      case "set": return st === "set" || st === "need";
      case "problem": return openProblems(u.id).length > 0;
      case "shop": return C.atShop(u);
      case "fuel": return needsFuel(u);
      default: return st === S.st;
    }
  }
  function renderFleet() {
    const body = $("#fleetBody");
    $("#addMachine").hidden = !S.unitsLoaded || S.readOnly || S.me.limited;   // anyone can add one; a coworker's waits for approval
    const canLog = S.unitsLoaded && !S.readOnly && S.units.size > 0;
    if (!canLog) S.svcPick = false;
    $("#logService").hidden = !canLog;
    $("#logService").setAttribute("aria-expanded", String(!!S.svcPick));
    $("#svcPick").hidden = !S.svcPick;
    if (!S.unitsLoaded) { body.innerHTML = stateBlock("loading"); return; }
    if (!S.units.size) { body.innerHTML = noticeCards() + stateBlock("empty"); $("#summary").innerHTML = ""; $("#whoChips").innerHTML = ""; return; }
    const t = today();
    const all = unitsArr().map(u => ({ u, s: C.unitStatus(u, t), g: C.groupOf(u), p: personOf(u) }));
    const count = k => all.filter(x => {
      if (k === "set") return x.s.st === "set" || x.s.st === "need";
      if (k === "problem") return openProblems(x.u.id).length > 0;
      if (k === "shop") return C.atShop(x.u);
      if (k === "fuel") return needsFuel(x.u);
      return x.s.st === k;
    }).length;
    const tiles = [["over", "Overdue"], ["soon", "Due soon"], ["set", "Not set up"], ["problem", "Problems"], ["shop", "At shop"], ["fuel", "Needs fuel"]];
    $("#summary").innerHTML = tiles.map(([k, l]) =>
      `<button class="sum ${k}" data-st="${k}" aria-pressed="${S.st === k}"><b class="num">${count(k)}</b><span>${l}</span></button>`).join("");

    // Tabs: Me (what's assigned to whoever is signed in), All, then each kind of equipment in the owner's order.
    // No tabs for small engines. A coworker with their own machine opens on Me the first time.
    const chips = $("#whoChips");
    const order = fleetOrder();
    const tabs = [...new Set(order.filter(k => !C.NO_TAB.has(k) && all.some(x => x.g === k)).map(C.tabOf))];
    if (S.cat && S.cat !== "me" && S.cat !== "all" && !tabs.includes(S.cat)) S.cat = C.tabOf(S.cat);   // a tab saved before kinds were put together
    const hasMine = all.some(x => isMine(x.u));
    if (!S.cat) S.cat = hasMine && !S.me.isOwner && !homeId() ? "me" : "all";   // with a Home screen, the list is for everything else
    if (S.cat === "me" ? !hasMine : S.cat !== "all" && !tabs.includes(S.cat)) S.cat = "all";
    if (!TD.on) {   // never redraw the row under a finger that's moving a tab
      chips.classList.toggle("wrap", finePointer());   // with a mouse, show every tab instead of a row to swipe
      chips.classList.toggle("movable", canArrange());
      chips.innerHTML = (hasMine ? [["me", "Me"]] : []).concat([["all", "All"]], tabs.map(k => [k, C.tabName(k)])).map(([k, l]) =>
        `<button class="chip" data-cat="${esc(k)}" aria-pressed="${S.cat === k}">${esc(l)}</button>`).join("");
      if (!S.chipsPlaced && chips.offsetParent) { S.chipsPlaced = true; showPressedChip(chips); }
    }

    if (S.svcPick) {   // every machine, under its kind, in the same order as the list
      const sel = $("#svcPickSel");
      const opts = `<option value="" selected>Pick a machine</option>` + order.map(k => {
        const us = all.filter(x => x.g === k);
        return us.length ? `<optgroup label="${esc(C.groupName(k))}">${us.map(x => `<option value="${esc(x.u.id)}">${esc(nameOf(x.u))}</option>`).join("")}</optgroup>` : "";
      }).join("");
      if (sel.dataset.opts !== opts) { sel.innerHTML = opts; sel.dataset.opts = opts; }
    }
    const members = C.tabMembers(S.cat);
    const inCat = g => members.includes(g);
    const terms = S.q.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const rows = all.filter(({ u, s, g }) =>
      (S.cat === "all" || (S.cat === "me" ? isMine(u) : inCat(g))) && matchSt(u, s.st) &&
      (!terms.length || terms.every(term => haystack(u).includes(term))));
    if (!rows.length) {
      body.innerHTML = noticeCards() + `<div class="card empty-state"><h3>No matches</h3><p>Nothing fits that search and filter. Clear the search or pick All.</p><p style="margin-top:12px"><button class="btn" data-action="clear-filters">Clear search and filters</button></p></div>` + addRow();
      return;
    }
    const section = (title, list, opts) => `<section class="group"><div class="group-h"><h2>${esc(title)}</h2><span>${list.length}</span></div>${list.map(r => unitRow(r.u, r.s, opts) + quickPanel(r.u)).join("")}</section>`;
    let html = noticeCards() + tipCard();
    const at = k => { const i = order.indexOf(k); return i < 0 ? 99 : i; };
    if (S.cat === "me") {
      html += section("My equipment", rows.slice().sort((a, b) => at(a.g) - at(b.g)), { mine: true });
    } else if (S.cat !== "all") {
      // A tab shows every unit of that kind, whoever it belongs to. Kinds that share the tab each get a section.
      if (members.length > 1) members.forEach(m => { const g = rows.filter(r => r.g === m); if (g.length) html += section(C.groupName(m), g); });
      else html += section(C.tabName(S.cat), rows);
      html += addRow();
    } else {
      const gear = rows.filter(r => !r.p);
      const kind = k => gear.filter(r => r.g === k);
      order.filter(k => !C.NO_TAB.has(k)).forEach(k => { const g = kind(k); if (g.length) html += section(C.groupName(k), g); });
      // Each person's own gear in one section: their truck first, then what rides in it.
      [...new Set(rows.filter(r => r.p).map(r => r.p))].sort((a, b) => personRank(a) - personRank(b) || a.localeCompare(b))
        .forEach(p => { html += section(p, rows.filter(r => r.p === p).sort((a, b) => at(a.g) - at(b.g)), { mine: true }); });
      order.filter(k => C.NO_TAB.has(k)).forEach(k => { const g = kind(k); if (g.length) html += section(C.groupName(k), g); });
      const other = gear.filter(r => !C.GROUP_ORDER.includes(r.g));
      if (other.length) html += section("Other", other);
    }
    body.innerHTML = html;
  }

  // At the bottom of one kind's tab (never under All or Me): a small way to add another one of them.
  function addRow() {
    if (S.cat === "all" || S.cat === "me" || S.readOnly || S.me.limited || C.NO_TAB.has(S.cat)) return "";
    return `<div class="add-row">${C.tabMembers(S.cat).map(g => `<button type="button" class="add-unit" data-action="add-unit" data-g="${esc(g)}">+ Add a ${esc(C.oneOf(g))}</button>`).join("")}</div>`;
  }

  // A unit that is one person's own gear (their truck and what rides in it) sits in that person's section.
  // Shop, Everyone and Unassigned aren't people, so their gear stays with its kind of equipment. So does a machine
  // (excavator, loader, dozer...) that's someone's to run: it stays with the others of its kind, with their name on it.
  const NOT_PERSON = /^(everyone|shared|all|shop|unassigned)$/i;
  function personOf(u) {
    const o = C.personName((u.v || {}).owner);
    return o && !NOT_PERSON.test(o) && C.CODE_G[u.code] !== "HEQ" ? o : "";
  }
  // Assigned to whoever is signed in on this phone: what the Me tab shows.
  function isMine(u) {
    const me = String(S.me.name || "").trim().toLowerCase();
    return !!me && C.personName((u.v || {}).owner).trim().toLowerCase() === me;
  }
  // People's sections go in the order of the People list on the sheet's Settings tab.
  function personRank(p) {
    const i = (C.PEOPLE || []).indexOf(p);
    return i < 0 ? 99 : i;
  }
  function finePointer() {
    try { return window.matchMedia("(hover: hover) and (pointer: fine)").matches; } catch (e) { return false; }
  }
  // On a phone the tabs are one row you swipe; when the app opens on a tab further along, bring it into view.
  function showPressedChip(row, smooth) {
    const on = row.querySelector('[aria-pressed="true"]');
    if (!on || row.classList.contains("wrap")) return;
    const a = row.getBoundingClientRect(), b = on.getBoundingClientRect();
    if (b.left >= a.left + 4 && b.right <= a.right - 4) return;
    const left = Math.max(0, row.scrollLeft + (b.left - a.left) - (a.width - b.width) / 2);   // in the middle, so the next ones show too
    if (smooth && typeof row.scrollTo === "function") row.scrollTo({ left, behavior: reducedMotion() ? "auto" : "smooth" });
    else row.scrollLeft = left;
  }
  function reducedMotion() {
    try { return window.matchMedia("(prefers-reduced-motion: reduce)").matches; } catch (e) { return false; }
  }

  // Swiping on the Fleet list steps through the equipment tabs, like flipping pages: finger to the left for the
  // next one (All, Mini Excavators, Excavators, Trucks…), to the right to go back.
  // The tab row itself still scrolls sideways as before, and an up-and-down swipe still scrolls the list.
  const SW = { on: false, x: 0, y: 0, t: 0, dx: 0, lock: "", until: 0, pts: [] };
  const fleetCats = () => [...document.querySelectorAll("#whoChips [data-cat]")].map(b => b.dataset.cat);
  function swipeStart(e) {
    SW.on = false;
    if (S.phase !== "app" || S.tab !== "fleet" || L.open || !e.touches || e.touches.length !== 1 || S.quick || TD.on) return;
    if ((S.openId || S.adding) && window.innerWidth < 980) return;
    if (e.target.closest && e.target.closest("#whoChips, input, textarea, select, .editor, .qa")) return;
    const p = e.touches[0];
    if (p.clientX < 16 || p.clientX > window.innerWidth - 16) return;   // the phone's own edge swipe (Back)
    Object.assign(SW, { on: true, x: p.clientX, y: p.clientY, t: Date.now(), dx: 0, lock: "", pts: [[Date.now(), p.clientX]] });
  }
  function swipeMove(e) {
    if (!SW.on || !e.touches || e.touches.length !== 1) return;
    const p = e.touches[0], dx = p.clientX - SW.x, dy = p.clientY - SW.y;
    if (!SW.lock) {
      if (Math.abs(dx) < 12 && Math.abs(dy) < 12) return;
      SW.lock = Math.abs(dx) > Math.abs(dy) * 1.4 ? "x" : "y";
      if (SW.lock === "y") { SW.on = false; return; }   // scrolling up or down: leave it alone
    }
    if (e.cancelable) e.preventDefault();
    SW.dx = dx;
    SW.pts.push([Date.now(), p.clientX]);
    if (SW.pts.length > 8) SW.pts.shift();
    const i = fleetCats().indexOf(S.cat), j = i + (dx < 0 ? 1 : -1);
    const end = i < 0 || j < 0 || j >= fleetCats().length;
    dragFleet(dx * (end ? 0.15 : 0.45), false);
  }
  function swipeEnd() {
    if (!SW.on) return;
    SW.on = false;
    if (SW.lock !== "x") return;
    const now = Date.now();
    SW.until = now + 400;   // the lift at the end of a swipe never opens a unit
    const dx = SW.dx;
    // How fast the finger was going at the end (over the last tenth of a second or so): a quick flick counts too.
    const recent = SW.pts.filter(q => now - q[0] <= 120);
    const a = recent[0] || SW.pts[0], b = SW.pts[SW.pts.length - 1];
    const speed = a && b && b[0] > a[0] ? (b[1] - a[1]) / (b[0] - a[0]) : 0;
    const far = Math.abs(dx) >= Math.min(80, window.innerWidth * 0.2) || (Math.abs(dx) >= 36 && Math.abs(speed) > 0.35 && Math.sign(speed) === Math.sign(dx));
    stepFleet(far ? (dx < 0 ? 1 : -1) : 0);
  }
  function swipeCancel() { if (SW.on && SW.lock === "x") stepFleet(0); SW.on = false; }
  function dragFleet(x, animate) {
    const body = $("#fleetBody");
    if (!body) return;
    body.style.transition = animate && !reducedMotion() ? "transform .2s ease, opacity .2s ease" : "none";
    body.style.transform = x ? `translateX(${Math.round(x)}px)` : "";
    body.style.opacity = x ? String(Math.max(0.5, 1 - Math.abs(x) / 500)) : "";
  }
  // Move to the next (1) or previous (-1) equipment tab, or spring back (0).
  function stepFleet(step) {
    const cats = fleetCats(), i = cats.indexOf(S.cat), j = i + step;
    if (!step || i < 0 || j < 0 || j >= cats.length) { dragFleet(0, true); return false; }
    S.cat = cats[j]; lsSet("cat", S.cat);
    renderFleet();
    const row = $("#whoChips");
    if (row) showPressedChip(row, true);
    keepChipsInView();
    const body = $("#fleetBody");
    if (body && !reducedMotion()) {   // the new list slides in from the side you're heading to
      body.style.transition = "none";
      body.style.transform = `translateX(${step > 0 ? 56 : -56}px)`;
      body.style.opacity = "0.3";
      void body.offsetWidth;
      body.style.transition = "transform .24s cubic-bezier(.2,.75,.3,1), opacity .2s ease";
      body.style.transform = "";
      body.style.opacity = "";
    } else dragFleet(0, false);
    return true;
  }
  // After a swipe from far down the list, scroll back up to where the new list starts.
  function keepChipsInView() {
    const row = $("#whoChips");
    if (!row || !row.offsetParent) return;
    const behavior = reducedMotion() ? "auto" : "smooth";
    const pane = document.querySelector(".pane-list");
    if (pane && window.innerWidth >= 980) {
      const off = row.getBoundingClientRect().top - pane.getBoundingClientRect().top;
      if (off < 0) pane.scrollBy({ top: off - 8, behavior });
      return;
    }
    const bar = document.querySelector(".appbar");
    const under = bar ? bar.getBoundingClientRect().bottom : 0;
    const top = row.getBoundingClientRect().top;
    if (top < under) window.scrollBy({ top: top - under - 10, behavior });
  }
  (function wireSwipes() {
    const v = $("#view-fleet");
    if (!v) return;
    v.addEventListener("touchstart", swipeStart, { passive: true });
    v.addEventListener("touchmove", swipeMove, { passive: false });
    v.addEventListener("touchend", swipeEnd, { passive: true });
    v.addEventListener("touchcancel", swipeCancel, { passive: true });
    document.addEventListener("click", e => { if (Date.now() < SW.until) { e.preventDefault(); e.stopImmediatePropagation(); } }, true);
  })();

  // ---------------------------------------------------------------- press and hold
  // Holding a finger (or the mouse button) still on something for a moment: a unit in the list opens its quick
  // buttons right there, and an equipment tab lifts so it can be slid to a new place in the row.
  const HOLD_MS = 450;
  const hold = { timer: null, el: null, x: 0, y: 0, until: 0, touch: false, fired: false };
  function holdStart(el, x, y, touch, fire) {
    holdCancel();
    Object.assign(hold, { el, x, y, touch, fired: false });
    // Until the finger lifts, a click is the end of this press, not a tap of its own.
    hold.timer = setTimeout(() => { hold.timer = null; hold.fired = true; hold.until = Date.now() + 10000; fire(); }, HOLD_MS);
  }
  function holdMove(x, y) { if (hold.timer && Math.hypot(x - hold.x, y - hold.y) > 10) holdCancel(); }
  function holdCancel() { clearTimeout(hold.timer); hold.timer = null; }
  // The lift: any click it makes comes with it, right away, so the next real tap goes through.
  function holdLift() {
    holdCancel();
    if (hold.fired) { hold.fired = false; hold.until = Date.now() + 120; }
  }
  const buzz = () => { try { if (navigator.vibrate) navigator.vibrate(12); } catch (e) { /* no buzz */ } };

  // ---------------------------------------------------------------- quick buttons on a unit
  // Press and hold a unit in the Fleet list: Location, Needs fuel and Hours (Miles on trucks) open right where it
  // is, so a quick update doesn't mean going into the unit. Back or ✕ closes them.
  function quickPanel(u) {
    if (!S.quick || S.quick.id !== u.id) return "";
    const q = S.quick, truck = u.g === "TRK", fuel = needsFuel(u);
    const btns = [];
    if (C.applies(u, C.FIELDS.loc.rule)) btns.push(`<button type="button" class="qa-btn${q.mode === "loc" ? " on" : ""}" data-action="qa-loc" aria-pressed="${q.mode === "loc"}">${PIN_SVG}<span>Location</span></button>`);
    if (hasFuel(u)) btns.push(`<button type="button" class="qa-btn fuel${fuel ? " needs" : ""}" data-action="qa-fuel">${fuel ? NOFUEL_SVG : FUEL_SVG}<span>${fuel ? "Fueled" : "Needs fuel"}</span></button>`);
    if (C.usesMeter(u)) btns.push(`<button type="button" class="qa-btn${q.mode === "hours" ? " on" : ""}" data-action="qa-hours" aria-pressed="${q.mode === "hours"}">${CLOCK_SVG}<span>${truck ? "Miles" : "Hours"}</span></button>`);
    let html = `<div class="qa" id="qa" role="group" aria-label="Quick updates for ${esc(nameOf(u))}">
      <div class="qa-head"><div class="qa-btns" style="--n:${btns.length}">${btns.join("")}</div><button type="button" class="qa-x" data-action="qa-close" aria-label="Close the quick buttons">✕</button></div>`;
    if (q.mode === "loc") {
      const loc = ((u.v || {}).loc || "").trim();
      html += `<form class="editor qa-ed" data-form="qa-loc">
        <label for="qa-loc-in">Where is it now?<input id="qa-loc-in" name="val" type="text" autocomplete="off" value="${esc(loc)}" placeholder="Job name, address or Shop"></label>
        <div class="chips wrap">${locationPicks(u).map(p => `<button type="button" class="chip" data-action="qa-loc-pick" data-val="${esc(p)}">${esc(p)}</button>`).join("")}</div>
        <p class="warn" id="qaWarn" hidden></p>
        <div class="row-actions"><button class="btn primary" type="submit">Save location</button><button class="btn" type="button" data-action="qa-close">Cancel</button></div>
      </form>`;
    } else if (q.mode === "hours") {
      html += `<form class="editor qa-ed" data-form="qa-hours">${hoursInputs(u, "qa")}
        <p class="warn" id="qaWarn" hidden></p>
        <div class="row-actions"><button class="btn primary" type="submit">Save ${truck ? "miles" : "hours"}</button><button class="btn" type="button" data-action="qa-close">Cancel</button></div>
      </form>`;
    }
    return html + `</div>`;
  }
  function openQuick(id) {
    const u = S.units.get(id);
    if (!u || S.readOnly) return;
    if (!C.applies(u, C.FIELDS.loc.rule) && !hasFuel(u) && !C.usesMeter(u)) { toast(`${nameOf(u)} has nothing to update quickly. Tap it to open it.`); return; }
    buzz();
    const had = !!S.quick;
    S.quick = { id, mode: null, draft: null };
    if (!had) navPush({ qa: id }); else try { history.replaceState(screenNow({ qa: id }), ""); } catch (e) { /* fine */ }
    renderFleet();
    const p = $("#qa");
    if (p && p.scrollIntoView) { const r = p.getBoundingClientRect(); if (r.bottom > window.innerHeight - 10) p.scrollIntoView({ block: "nearest", behavior: reducedMotion() ? "auto" : "smooth" }); }
    rootWatch();
  }
  // Closing them: Back takes their step off (onBack redraws); without one, just redraw.
  function closeQuick() {
    if (!S.quick) return;
    const st = history.state;
    if (NAV.on && st && st.ml && st.qa && goBackOne()) return;
    S.quick = null;
    renderFleet();
    rootWatch();
  }
  function quickMode(mode) {
    if (!S.quick) return;
    S.quick.mode = S.quick.mode === mode ? null : mode;
    S.quick.draft = null;
    renderFleet();
    if (S.quick.mode === "loc") { const i = $("#qa-loc-in"); if (i) i.focus(); }
    const p = $("#qa"); if (p && p.scrollIntoView) p.scrollIntoView({ block: "nearest", behavior: reducedMotion() ? "auto" : "smooth" });
  }
  function quickSaved(msg) {
    const st = history.state;
    S.quick = null;
    if (NAV.on && st && st.ml && st.qa) { NAV.ignore++; history.back(); }
    render();
    rootWatch();
    toast(msg);
  }
  function quickFuel() {
    const u = S.quick && S.units.get(S.quick.id); if (!u || !canWrite()) return;
    const on = !needsFuel(u);
    queueOp(withBorn(u, { t: "fuel", unit: u.id, needs: on }));
    quickSaved((on ? `Flagged ${nameOf(u)} as needing fuel.` : `Marked ${nameOf(u)} as fueled.`) + crewNote() + offlineNote());
  }
  function quickLoc(form) {
    const u = S.quick && S.units.get(S.quick.id); if (!u) return;
    const val = form.elements.val.value.trim().replace(/\s+/g, " ");
    if (!val) return showWarn(form, "qaWarn", "Type where it is, or tap Shop.");
    const old = (u.v || {}).loc;
    if (same(old, val)) { closeQuick(); return; }
    const f = C.FIELDS.loc;
    if (!queueChange(u, { v: { loc: val } }, [{ key: "loc", label: f.label, section: f.section, from: old, to: val, type: f.type }])) return;
    quickSaved((/\bshop\b/i.test(val) ? `${nameOf(u)} is at the shop.` : `Moved ${nameOf(u)} to ${val}.`) + crewNote() + offlineNote());
  }
  function quickHours(form) {
    const u = S.quick && S.units.get(S.quick.id); if (!u) return;
    const r = hoursChange(u, form, "qaWarn");
    if (!r) return;
    if (!r.changes.length) { closeQuick(); return; }
    if (!queueChange(u, r.patch, r.changes)) return;
    quickSaved(`Saved ${C.fmtNum(r.n)} ${C.unitWord(u)} for ${nameOf(u)}.` + crewNote() + offlineNote());
  }

  // Unit rows: a long press opens the quick buttons; the click after it doesn't open the unit.
  (function wireUnitHold() {
    const body = $("#fleetBody");
    if (!body) return;
    const row = e => (e.target.closest ? e.target.closest(".unit-row[data-open]") : null);
    body.addEventListener("touchstart", e => {
      const r = row(e);
      if (!r || !e.touches || e.touches.length !== 1 || S.readOnly) return;
      holdStart(r, e.touches[0].clientX, e.touches[0].clientY, true, () => openQuick(r.dataset.open));
    }, { passive: true });
    body.addEventListener("touchmove", e => { if (e.touches && e.touches[0]) holdMove(e.touches[0].clientX, e.touches[0].clientY); }, { passive: true });
    body.addEventListener("mousedown", e => {
      const r = row(e);
      if (!r || e.button !== 0 || S.readOnly || Date.now() - lastTouch < 800) return;
      holdStart(r, e.clientX, e.clientY, false, () => openQuick(r.dataset.open));
    });
    body.addEventListener("mousemove", e => holdMove(e.clientX, e.clientY));
    body.addEventListener("mouseleave", holdCancel);
    body.addEventListener("contextmenu", e => { if (row(e)) e.preventDefault(); });   // a long press on a phone is ours, not the browser's menu
  })();
  let lastTouch = 0;
  document.addEventListener("touchstart", () => { lastTouch = Date.now(); }, { capture: true, passive: true });
  ["touchend", "touchcancel", "mouseup"].forEach(t => document.addEventListener(t, holdLift, { capture: true, passive: true }));
  document.addEventListener("click", e => { if (Date.now() < hold.until) { e.preventDefault(); e.stopImmediatePropagation(); hold.until = 0; } }, true);

  // ---------------------------------------------------------------- rearranging the equipment tabs
  // Press and hold a tab (not Me or All) until it lifts, slide it along the row, and let go where it should go. The
  // others make room as it passes. Me and All always stay first. The order is saved to your sheet, so every phone
  // (the crew's too) shows the tabs in the same order. Only the owner can move them.
  const canArrange = () => S.me.isOwner && !S.readOnly && S.phase === "app";
  const FIXED_TAB = /^(me|all)$/;
  const TD = { on: false, el: null, row: null, items: [], from: 0, to: 0, first: 1, x0: 0, s0: 0, fx: 0, w: 0, gap: 6, raf: 0, edge: 0 };
  function dragBegin(el) {
    const row = $("#whoChips");
    if (!row || !el || !el.isConnected || FIXED_TAB.test(el.dataset.cat)) return;
    buzz();
    const rr = row.getBoundingClientRect();
    const btns = [...row.querySelectorAll(".chip[data-cat]")];
    const items = btns.map(b => { const r = b.getBoundingClientRect(); return { el: b, key: b.dataset.cat, left: r.left - rr.left + row.scrollLeft, w: r.width }; });
    const from = items.findIndex(x => x.el === el);
    const first = items.findIndex(x => !FIXED_TAB.test(x.key));   // Me and All stay in front
    if (first < 1 || from < first) return;
    const gap = items.length > 1 ? Math.max(0, items[1].left - (items[0].left + items[0].w)) : 6;
    Object.assign(TD, { on: true, el, row, items, from, to: from, first, x0: hold.x, s0: row.scrollLeft, fx: hold.x, w: items[from].w, gap, edge: 0 });
    row.classList.add("arranging");
    el.classList.add("lifted");
    el.setAttribute("aria-grabbed", "true");
    dragPaint();
  }
  function dragMove(x) {
    if (!TD.on) return;
    TD.fx = x;
    const rr = TD.row.getBoundingClientRect();
    TD.edge = x < rr.left + 36 ? -1 : x > rr.right - 36 ? 1 : 0;   // near an end: scroll the row along
    if (TD.edge && !TD.raf) TD.raf = requestAnimationFrame(dragScroll);
    dragPaint();
  }
  function dragScroll() {
    TD.raf = 0;
    if (!TD.on || !TD.edge) return;
    const before = TD.row.scrollLeft;
    TD.row.scrollLeft += TD.edge * 9;
    if (TD.row.scrollLeft !== before) dragPaint();
    TD.raf = requestAnimationFrame(dragScroll);
  }
  // Where the lifted tab is now, and which way the others slide to make room.
  function dragPaint() {
    const { items, from, first } = TD;
    const dx = (TD.fx - TD.x0) + (TD.row.scrollLeft - TD.s0);
    const minLeft = items[first].left - items[from].left;   // never in front of Me or All
    const maxLeft = (items[items.length - 1].left + items[items.length - 1].w) - (items[from].left + items[from].w);
    const off = Math.max(minLeft, Math.min(maxLeft, dx));
    // Its leading edge passing the middle of a neighbor swaps them (tabs aren't all the same width).
    const lead = items[from].left + off, tail = lead + TD.w;
    let to = from;
    for (let i = first; i < items.length; i++) {
      if (i === from) continue;
      const c = items[i].left + items[i].w / 2;
      if (i < from && lead < c) { to = Math.min(to, i); }
      if (i > from && tail > c) { to = Math.max(to, i); }
    }
    TD.to = to;
    const shift = TD.w + TD.gap;
    items.forEach((it, i) => {
      if (i === from) { it.el.style.transform = `translateX(${Math.round(off)}px) scale(1.06)`; return; }
      const s = from < to && i > from && i <= to ? -shift : from > to && i >= to && i < from ? shift : 0;
      it.el.style.transform = s ? `translateX(${s}px)` : "";
    });
  }
  function dragEnd(cancel) {
    if (!TD.on) return;
    cancelAnimationFrame(TD.raf); TD.raf = 0;
    const { items, from, to, row, first } = TD;
    TD.on = false;
    row.classList.remove("arranging");
    items.forEach(it => { it.el.style.transform = ""; it.el.classList.remove("lifted"); it.el.removeAttribute("aria-grabbed"); });
    hold.until = Date.now() + 120;   // the lift at the end isn't a tap on the tab
    if (cancel || to === from) { renderFleet(); return; }
    const keys = items.map(it => it.key).filter(k => !FIXED_TAB.test(k));
    const moved = keys.splice(from - first, 1)[0];
    keys.splice(to - first, 0, moved);
    // Tabs that aren't showing (no units of that kind yet) keep their places after the ones that are.
    const shown = keys.flatMap(k => C.tabMembers(k));
    const full = shown.concat(groupOrder().filter(k => !shown.includes(k)));
    queueOp({ t: "taborder", order: full });
    renderFleet();
    toast(`Moved ${C.tabName(moved)}. Every phone shows the tabs in this order.` + offlineNote());
  }
  (function wireTabDrag() {
    const row = $("#whoChips");
    if (!row) return;
    const chip = e => (e.target.closest ? e.target.closest(".chip[data-cat]") : null);
    row.addEventListener("touchstart", e => {
      const c = chip(e);
      if (!c || FIXED_TAB.test(c.dataset.cat) || !canArrange() || !e.touches || e.touches.length !== 1) return;
      holdStart(c, e.touches[0].clientX, e.touches[0].clientY, true, () => dragBegin(c));
    }, { passive: true });
    // Once a tab is lifted, the finger moves it instead of scrolling the row.
    row.addEventListener("touchmove", e => {
      const p = e.touches && e.touches[0];
      if (!p) return;
      if (TD.on) { if (e.cancelable) e.preventDefault(); dragMove(p.clientX); return; }
      holdMove(p.clientX, p.clientY);
    }, { passive: false });
    row.addEventListener("touchend", () => { holdCancel(); dragEnd(false); }, { passive: true });
    row.addEventListener("touchcancel", () => { holdCancel(); dragEnd(true); }, { passive: true });
    row.addEventListener("mousedown", e => {
      const c = chip(e);
      if (!c || FIXED_TAB.test(c.dataset.cat) || e.button !== 0 || !canArrange() || Date.now() - lastTouch < 800) return;
      holdStart(c, e.clientX, e.clientY, false, () => dragBegin(c));
    });
    window.addEventListener("mousemove", e => { if (TD.on) { e.preventDefault(); dragMove(e.clientX); } else holdMove(e.clientX, e.clientY); });
    window.addEventListener("mouseup", () => { holdCancel(); dragEnd(false); });
    window.addEventListener("keydown", e => { if (TD.on && e.key === "Escape") dragEnd(true); });
    row.addEventListener("contextmenu", e => { if (chip(e)) e.preventDefault(); });
  })();

  // ---------------------------------------------------------------- the Overdue / Due soon / … filters
  // Tapping a box shows just those units; tapping it again, or the phone's Back button, goes back to the full list.
  function setSt(k) {
    S.quick = null;
    if (S.st === k || k === "all") {
      const st = history.state;
      if (NAV.on && st && st.ml && !st.base && st.st && st.st !== "all" && goBackOne()) return;
      S.st = "all";
    } else if (S.st === "all") {
      S.st = k;
      navPush();
    } else {
      S.st = k;
      try { if (NAV.on && history.state && history.state.ml) history.replaceState(Object.assign({}, history.state, { st: k }), ""); } catch (e) { /* fine */ }
    }
    renderFleet();
    rootWatch();
  }

  // Notes at the top of the list: a new version of the app, or sync paused.
  function noticeCards() {
    let html = "";
    if (S.update) html += `<div class="card card-pad notice upd"><p><b>A new version of the app is ready.</b> Reload to use it. Nothing you saved is lost.</p><button class="btn small primary" type="button" data-action="reload-app">Reload</button></div>`;
    if (S.keyBad) html += `<div class="card card-pad notice paused"><p><b>Sync is paused.</b> This phone's setup code was changed or turned off. Everything's still saved on this phone.</p><button class="btn small" type="button" data-tab="me">Fix it</button></div>`;
    return html;
  }

  function tipCard() {
    if (S.tipClosed || standalone() || lsGet("tipDone", false)) return "";
    const how = isIOS() ? "In Safari, tap Share, then <b>Add to Home Screen</b>. The home screen app keeps its own copy, so you'll type the setup code there once."
      : isAndroid() ? "In Chrome, tap ⋮, then <b>Add to Home screen</b>."
      : "iPhone: tap Share, then <b>Add to Home Screen</b>. Android: tap ⋮, then <b>Add to Home screen</b>.";
    return `<div class="card card-pad tip"><p><b>Put this on your home screen</b> so it opens like an app, even with no signal. ${S.installEvt ? "" : how}${S.installEvt ? ` <button class="btn small primary" type="button" data-action="install" style="margin-top:8px">Add to home screen</button>` : ""}</p><button class="btn small quiet" type="button" data-action="tip-close" aria-label="Hide this tip">✕</button></div>`;
  }

  function unitRow(u, s, opts) {
    const v = u.v || {};
    const probs = openProblems(u.id).length;
    const shop = C.atShop(u);
    const fuel = needsFuel(u);
    const mine = !!(opts && opts.mine);   // in its owner's own section, so no need to repeat the name
    const bits = [v.make, v.model && v.model !== v.name ? v.model : "", mine ? "" : C.personName(v.owner)].filter(Boolean);
    const att = u.att || [];
    if (att.length && C.applies(u, "BKT")) {
      const allBuckets = att.every(a => /bucket/i.test(a));
      bits.push(att.length + (allBuckets ? (att.length === 1 ? " bucket" : " buckets") : (att.length === 1 ? " attachment" : " attachments")));
    }
    if (v.loc && !shop) bits.push(v.loc);
    const insp = C.applies(u, C.FIELDS.insp.rule) ? C.inspStatus(u, today()) : null;
    const tags = (u.pending ? `<span class="tag new">${S.me.isOwner ? "New from " + esc(firstName(u.by) || "the crew") : "Waiting for approval"}</span>` : "") +
      (insp && insp.st !== "ok" ? `<span class="tag insp-${insp.st}">${insp.now ? "Inspection due" : insp.st === "over" ? "Inspection expired" : "Inspection soon"}</span>` : "") +
      (probs ? `<span class="tag prob">${probs === 1 ? "Problem" : probs + " problems"}</span>` : "") + (shop ? `<span class="tag shop">At shop</span>` : "");
    const cur = C.num(v.cur);
    const hrs = C.usesMeter(u) && cur !== null ? C.fmtNum(cur) + " " + C.unitWord(u) : "";
    const cls = "unit-row" + (probs ? " has-problem" : shop ? " at-shop" : "") + (S.quick && S.quick.id === u.id ? " qa-on" : "");
    return `<button class="${cls}" data-open="${esc(u.id)}"${S.openId === u.id ? ' aria-current="true"' : ""}>
      <span class="plate">${esc(u.id)}</span>
      <span class="u-main"><span class="u-name">${esc(nameOf(u))}${fuel ? `<span class="fuel-flag" title="Needs fuel">${NOFUEL_SVG}<span class="sr">Needs fuel</span></span>` : ""}</span><span class="u-sub">${tags}${esc(bits.join(" · ") || C.catName(u))}</span></span>
      <span class="u-side">${hrs ? `<span class="hrs">${esc(hrs)}</span>` : ""}<span class="pill ${s.st}">${esc(s.label)}</span></span>
    </button>`;
  }

  // ---------------------------------------------------------------- due
  function renderDue() {
    const el = $("#view-due");
    if (!S.unitsLoaded) { el.innerHTML = stateBlock("loading"); return; }
    const t = today();
    const items = [];
    let notSet = 0, noLast = 0;
    unitsArr().forEach(u => {
      C.unitIssues(u, t).forEach(i => items.push(Object.assign({ u }, i)));
      const st = C.unitStatus(u, t).st;
      if (st === "set") notSet++;
      else if (st === "need") noLast++;
    });
    const block = (title, list, st) => !list.length ? "" :
      `<section class="group"><div class="group-h"><h2>${title}</h2><span>${list.length}</span></div><div class="list">${list.map(i => `
        <button class="item" data-open="${esc(i.u.id)}"><span class="plate">${esc(i.u.id)}</span>
          <span><span class="t">${esc(nameOf(i.u))} · ${esc(i.label)}</span><span class="s">${esc(i.detail ? (i.kind === "svc" ? "Due " + i.detail : i.detail) : "")}</span></span>
          <span class="pill ${st}">${esc(i.pill || (st === "over" ? (i.kind === "paper" ? "Expired" : "Overdue") : "Soon"))}</span></button>`).join("")}</div></section>`;
    const over = items.filter(i => i.st === "over"), soon = items.filter(i => i.st === "soon");
    let html = block("Overdue", over, "over") + block("Due soon", soon, "soon");
    if (!items.length) {
      html = `<div class="card empty-state"><h3>Nothing due</h3><p>Service shows up here once a unit has its interval and last service filled in. State inspections show up 3 months before they're due. Registration, HUT and warranty dates show up 30 days before they run out.</p></div>`;
    }
    if (notSet) html += `<p class="muted" style="margin:0 2px">${notSet} of ${S.units.size} units don't have service intervals filled in yet. Open a unit and tap Edit on a service to add one.</p>`;
    if (noLast) html += `<p class="muted" style="margin:${notSet ? "8px" : "0"} 2px 0">${noLast} of ${S.units.size} units have their service intervals but no last service on record yet. Open a unit and tap Done today, or Edit to enter the last date and hours.</p>`;
    el.innerHTML = html;
  }

  // ---------------------------------------------------------------- changes
  function changeState(c) {
    if (STALE_RE.test(c.note || "")) return "stale";
    if (c.synced) return "synced";
    if (c.approval === "Declined") return "declined";
    if (c.approval === "Approved") return "approved";
    return "waiting";
  }
  const STATE_LABEL = { waiting: "Waiting for approval", approved: "Approved", declined: "Declined", synced: "In master sheet", stale: "Not used" };
  const STATE_PILL = { waiting: "need", approved: "ok", declined: "over", synced: "set", stale: "set" };
  function sectionShort(title) {
    if (!title) return "";
    if (title.startsWith("SERVICE: ")) { const s = C.SERVICES.find(x => x.title === title); return "Service · " + (s ? s.short : title.slice(9)); }
    if (title === "HOURS") return "Hours";
    const s = C.SECTIONS.find(x => x.title === title);
    return s ? s.short : title;
  }
  function fmtChangeVal(c, v) {
    if (v === null || v === undefined || v === "") return "";
    const key = c.key || "";
    const f = C.FIELDS[key];
    if (key === "owner") return C.personName(v);
    const isNum = (f && (f.type === "num" || f.type === "money")) || /\.(ih|lh|im)$/.test(key);
    if (isNum && C.num(v) !== null) return f && f.type === "money" ? "$" + C.fmtNum(C.num(v)) : C.fmtNum(C.num(v));
    return String(v);
  }
  function changeDiff(c, from, to) {
    const key = String(c.key || "");
    if (key === "newunit") {
      const u = S.units.get(c.unit);
      return `<span class="to">Added to the app${u ? " as a new " + esc(C.oneOf(C.groupOf(u))) : ""}: ${esc(c.to)}</span>`;
    }
    if (key === "fuel") return `<span class="to">${c.to === "Yes" ? "Needs fuel" : "Fueled"}</span>`;
    if (key.startsWith("prob:")) return `<span class="to">Reported: ${esc(c.to)}</span>`;
    if (key.startsWith("fix:")) return `<span class="to">Marked fixed: ${esc(c.from)}</span>`;
    if (c.note === "Confirmed") return `<span class="to">Confirmed: ${esc(to)}</span>`;
    return `<span class="from">${esc(from || "empty")}</span><span class="arrow" aria-label="changed to">→</span><span class="to">${esc(to || "cleared")}</span>`;
  }
  // "Engine oil · Oil Filter P/N", or just "Notes" when the section and the field have the same name.
  function fieldName(c) {
    const sec = sectionShort(c.section), label = String(c.label || c.key || "");
    return !sec || sec.toLowerCase() === label.toLowerCase() ? label : sec + " · " + label;
  }
  const pendingNote = c => (c.pending ? (isOffline() ? " · saved on this phone, will send" : " · sending…") : "");
  const plural = (k, word) => k + " " + word + (k === 1 ? "" : "s");

  function renderChanges() {
    const el = $("#view-changes");
    const mine = S.me.isOwner ? S.changes : S.changes.filter(c => c.by === S.me.name);   // a coworker sees their own
    const all = mine.map(c => Object.assign({ state: changeState(c) }, c));
    const n = st => all.filter(c => c.state === st).length;
    const filters = [["waiting", "Waiting"], ["declined", "Declined"], ["synced", "Sent"], ["all", "All"]];
    if (!filters.some(f => f[0] === S.chFilter)) S.chFilter = "waiting";
    const shown = S.chFilter === "all" ? all : all.filter(c => c.state === S.chFilter);
    const owner = S.me.isOwner && !S.readOnly;
    const more = D.changesTotal > D.changes.length ? D.changesTotal - D.changes.length : 0;
    const nAp = owner ? all.filter(c => c.state === "approved" && isMasterChange(c)).length : 0;
    let html = `<div class="card card-pad intro">
      ${owner ? `<p>Every change to a unit's details shows up here first, and so do new machines, fuel flags and problems from the crew. <b>Approve</b> the ones you want, or <b>decline</b> one that was a mistake. Approved details wait on the <button class="link" type="button" data-tab="approved">Approved</button> tab until you send them to the master sheet.</p>`
        : `<p>Your changes, machines you add, fuel flags and problem reports show up here. Each one waits for approval, and you can see here when it's approved or declined.</p>`}
      ${owner && n("waiting") ? `<div class="row-actions"><button class="btn primary" data-action="approve-all">Approve all waiting (${n("waiting")})</button></div>` : ""}
    </div>
    <div class="chips" role="group" aria-label="Show changes: waiting, declined, sent to the master sheet, or all">${filters.map(([k, l]) =>
      `<button class="chip" data-chf="${k}" aria-pressed="${S.chFilter === k}">${l} <span class="n">${k === "all" ? all.length : n(k)}</span></button>`).join("")}</div>`;
    if (!S.changesLoaded) html += stateBlock("loading");
    else if (!shown.length) {
      const msg = {
        waiting: "Nothing is waiting. Changes you make to a unit show up here." + (nAp ? ` ${plural(nAp, "approved change")} ${nAp === 1 ? "is" : "are"} on the Approved tab.` : ""),
        declined: "Nothing declined. Declining a change keeps it out of the master sheet.",
        synced: "Nothing has been sent to the master sheet yet.",
        all: "No changes yet. Edit a unit to see it here."
      }[S.chFilter];
      html += `<div class="card empty-state"><h3>All clear</h3><p>${msg}</p>${S.chFilter === "waiting" && nAp ? `<p style="margin-top:12px"><button class="btn" data-tab="approved">Go to Approved</button></p>` : ""}</div>`;
    } else {
      html += `<section class="group">${shown.map(c => {
        const unitName = (S.units.get(c.unit) && nameOf(S.units.get(c.unit))) || c.unitName || c.unit;
        let acts = "";
        if (owner && c.state === "waiting") acts = `<button class="btn small primary" data-action="approve" data-id="${esc(c.id)}">Approve</button><button class="btn small decline" data-action="decline" data-id="${esc(c.id)}">Decline</button>`;
        else if (owner && c.state === "approved") acts = `<button class="btn small" data-action="unapprove" data-id="${esc(c.id)}">Undo approval</button>`;
        else if (owner && c.state === "declined") acts = `<button class="btn small" data-action="undecline" data-id="${esc(c.id)}">Undo decline</button>`;
        return `<div class="ch${c.state === "stale" || c.state === "declined" ? " stale" : ""}">
          <div class="ch-top"><span class="plate">${esc(c.unit)}</span><span class="t">${esc(unitName)}</span><span class="pill ${STATE_PILL[c.state]}">${STATE_LABEL[c.state]}</span></div>
          <div class="ch-field">${esc(fieldName(c))}</div>
          <div class="ch-diff">${changeDiff(c, fmtChangeVal(c, c.from), fmtChangeVal(c, c.to))}</div>
          <div class="ch-meta">${esc(whenText(c.at))} · ${esc(whoName(c.by))}${pendingNote(c)}${c.state === "stale" ? " · a newer value was saved first, so this one wasn't used" : ""}${c.state === "declined" ? (c.key === "newunit" && (crewNewUnit(c) || !S.me.isOwner) ? " · it's off the app" : " · won't go to the master sheet") : ""}</div>
          ${acts ? `<div class="row-actions">${acts}</div>` : ""}
        </div>`;
      }).join("")}</section>`;
      if (more && S.chFilter === "all" && owner) html += `<p class="muted small" style="margin:0 2px">Showing the latest ${D.changes.length}. The other ${more} are on the Changes tab of your sheet.</p>`;
    }
    el.innerHTML = html;
  }

  // ---------------------------------------------------------------- approved: ready for the master sheet
  // One line per field. A field changed more than once only needs its newest approved value in the master sheet.
  const FIELD_ORDER = (() => {
    const keys = [];
    C.SECTIONS.forEach(s => {
      if (s.title === "PAPERWORK & OWNERSHIP") C.SERVICES.forEach(sv => ["ih", "im", "ld", "lh"].forEach(sub => keys.push("svc." + sv.key + "." + sub)));
      s.fields.forEach(([k]) => { keys.push(k); if (k === "setup") keys.push("att"); });
    });
    return new Map(keys.map((k, i) => [k, i]));
  })();
  function approvedGroups() {
    const groups = new Map();
    S.changes.forEach(c => {   // newest first
      if (changeState(c) !== "approved" || !isMasterChange(c)) return;
      const k = c.unit + "\u0001" + (c.key || c.label);
      let g = groups.get(k);
      if (!g) { g = { unit: c.unit, key: c.key || "", items: [] }; groups.set(k, g); }
      g.items.push(c);
    });
    return [...groups.values()].map(g => Object.assign(g, { latest: g.items[0], first: g.items[g.items.length - 1] }));
  }

  function renderApproved() {
    const el = $("#view-approved");
    if (!S.changesLoaded) { el.innerHTML = stateBlock("loading"); return; }
    const groups = approvedGroups();
    const n = groups.reduce((s, g) => s + g.items.length, 0);
    if (!n) {
      const sent = S.changes.some(c => changeState(c) === "synced"), waiting = S.changes.some(c => changeState(c) === "waiting");
      el.innerHTML = `<div class="card empty-state"><h3>${sent ? "All sent" : "Nothing approved"}</h3><p>${sent ? "Everything you approved is in the master sheet." : "Approve changes on the Changes tab."} New approvals wait here until you send them to the master sheet.</p>${waiting ? `<p style="margin-top:12px"><button class="btn" data-tab="changes">Go to Changes</button></p>` : ""}</div>`;
      return;
    }
    const order = new Map(unitsArr().map((u, i) => [u.id, i]));
    const byUnit = new Map();
    groups.forEach(g => { if (!byUnit.has(g.unit)) byUnit.set(g.unit, []); byUnit.get(g.unit).push(g); });
    const rank = id => (order.has(id) ? order.get(id) : 99999);
    const ids = [...byUnit.keys()].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
    const fr = g => (g.key === "newunit" ? -1 : FIELD_ORDER.has(g.key) ? FIELD_ORDER.get(g.key) : 9999);
    let html = `<div class="card card-pad intro"><p><b>${plural(n, "approved change")}</b> to ${plural(ids.length, "unit")}, ready for the master sheet. Nothing there changes until you tap <b>Send</b> at the bottom.</p></div>`;
    ids.forEach(id => {
      const u = S.units.get(id), list = byUnit.get(id).sort((a, b) => fr(a) - fr(b));
      html += `<section class="group ap-unit"><div class="ap-h"><span class="plate">${esc(id)}</span><span class="t">${esc((u && nameOf(u)) || list[0].latest.unitName || id)}</span></div>${list.map(apRow).join("")}</section>`;
    });
    html += sendCard(n);
    el.innerHTML = html;
  }

  function apRow(g) {
    const c = g.latest, first = g.first, many = g.items.length > 1;
    const who = [...new Set(g.items.map(x => whoName(x.by)))].join(", ");
    const skip = g.items.map(x => S.sendSkips[x.id]).find(Boolean);
    const busy = S.sendState === "busy";
    return `<div class="ap-row">
      <div class="ap-main">
        <div class="ch-field">${esc(fieldName(c))}</div>
        <div class="ch-diff">${changeDiff(c, fmtChangeVal(first, first.from), fmtChangeVal(c, c.to))}</div>
        <div class="ch-meta">${many ? g.items.length + " changes, newest " : ""}${esc(whenText(c.at))} · ${esc(who)}${pendingNote(c)}</div>
        ${skip ? `<div class="ap-skip">Didn't go in last time: ${esc(skip)}</div>` : ""}
      </div>
      <button class="btn small" type="button" data-action="ap-undo" data-ids="${esc(g.items.map(x => x.id).join(" "))}" aria-label="Undo approval: ${esc(c.unit)} ${esc(c.label)}"${busy ? " disabled" : ""}>Undo</button>
    </div>`;
  }

  function sendCard(n) {
    const cfg = D.config || {};
    const linked = !!(cfg.masterUrl && cfg.masterKey);
    const busy = S.sendState === "busy", sure = S.sendState === "confirm" && linked && !isOffline();
    const what = plural(n, "change");
    let btn = `<button class="btn primary wide" type="button" disabled>Send ${what} to master sheet</button>`;
    let note = "Only those cells change in the master sheet. Formulas and cells marked n/a are left alone.";
    if (!linked) note = "The master sheet isn't linked to the app yet.";
    else if (busy) btn = `<button class="btn primary wide" type="button" disabled>Sending to the master sheet…</button>`;
    else if (isOffline()) note = "No signal right now. Sending to the master sheet needs service.";
    else btn = `<button class="btn primary wide" type="button" data-action="send-master">${sure ? `Tap again to send ${what}` : `Send ${what} to master sheet`}</button>`;
    return `<div class="card card-pad send-card${sure ? " confirm" : ""}">${btn}<p class="muted small">${esc(note)}</p></div>`;
  }

  // ---------------------------------------------------------------- you: sync, app lock, backup
  function renderMe() {
    const el = $("#view-me");
    if (S.me.isOwner && !P.checked && !P.checking) { P.checking = true; checkPush(); }
    const waiting = D.outbox.length;
    const off = isOffline();
    const lockAfter = L.pin ? L.pin.after : null;
    let html = "";
    if (S.keyBad) {
      html += `<section class="card card-pad me-card">
        <div class="eyebrow">Sync is paused</div>
        <p>This phone's setup code was changed or turned off, so it can't sync until you type the new one. Everything's still saved here${waiting ? `, including ${waiting} update${waiting === 1 ? "" : "s"} waiting to send` : ""}.</p>
        <form class="editor" data-form="newkey" autocomplete="off">
          <label for="newKey">New setup code<input id="newKey" name="code" class="code-input" type="text" autocapitalize="characters" autocorrect="off" spellcheck="false" maxlength="14" placeholder="XXXX-XXXX-XXXX"></label>
          <p class="warn" id="newKeyWarn" hidden></p>
          <div class="row-actions"><button class="btn primary" type="submit">Save and sync</button></div>
        </form>
      </section>`;
    }
    html += `<section class="card card-pad me-card">
      <div class="eyebrow">On this phone</div>
      <div class="me-name">${esc(S.me.name || "Me")}<span class="pill ok">${S.me.isOwner ? "Private" : "Crew"}</span></div>
      <p>Everything is saved right here, so the app works with no signal. What you add goes to your sheet by itself when you have service.</p>
      <dl class="sync-lines">
        <div><dt>Waiting to send</dt><dd class="${waiting ? "wait" : "ok"}">${waiting ? waiting + " update" + (waiting === 1 ? "" : "s") : "Nothing, all sent"}</dd></div>
        <div><dt>Last synced</dt><dd>${D.lastOk ? esc(shortTime(D.lastOk)) : "Not yet"}</dd></div>
        <div><dt>Signal</dt><dd>${D.busy ? "Syncing…" : off ? "None right now" : "Connected"}</dd></div>
        <div><dt>Saved here</dt><dd>${S.units.size} ${S.units.size === 1 ? "unit" : "units"} · ${S.problems.filter(p => p.status !== "fixed").length} open problems</dd></div>
      </dl>
      <div class="row-actions"><button class="btn primary" type="button" data-action="sync-now"${S.keyBad ? " disabled" : ""}>Sync now</button>${D.sheetUrl ? `<a class="btn" href="${esc(D.sheetUrl)}" target="_blank" rel="noopener">Open my sheet</a>` : ""}</div>
      ${standalone() ? "" : `<details class="howto"><summary>Put the app on your home screen</summary>${installSteps()}${S.installEvt ? `<div class="row-actions" style="margin-top:8px"><button class="btn" type="button" data-action="install">Add to home screen</button></div>` : ""}</details>`}
    </section>
    ${reminderCard()}
    <section class="card card-pad me-card">
      <div class="eyebrow">App lock</div>
      ${L.pin ? `<label class="field" for="lockAfter">Ask for my PIN<select id="lockAfter">${LOCK_CHOICES.map(([ms, label]) => `<option value="${ms}"${ms === lockAfter ? " selected" : ""}>${label}</option>`).join("")}</select></label>
        <div class="row-actions"><button class="btn" type="button" data-action="pin-change">Change PIN</button>${lockAfter >= 0 ? `<button class="btn quiet" type="button" data-action="lock-now">Lock now</button>` : ""}</div>`
        : `<p>No PIN on this phone. Anyone who picks up your unlocked phone can open the app.</p><div class="row-actions"><button class="btn primary" type="button" data-action="pin-set">Set a PIN</button></div>`}
    </section>
    <section class="card card-pad me-card">
      <div class="eyebrow">Backup</div>
      <p>Your sheet is the backup, and it fills in by itself. You can also save a file of everything on this phone, including anything that hasn't sent yet.</p>
      <div class="row-actions"><button class="btn" type="button" data-action="backup">Save a backup file</button>
        <button class="btn quiet${S.confirmReset ? " danger" : ""}" type="button" data-action="reset">${S.confirmReset ? (waiting ? `${waiting} update${waiting === 1 ? " hasn't" : "s haven't"} sent. Tap again to remove anyway` : "Tap again to remove") : "Remove from this phone"}</button></div>
      <p class="ver-line">Machine List ${esc(VERSION)} · <button class="link" type="button" data-action="check-update">Check for an app update</button></p>
    </section>`;
    el.innerHTML = html;
  }

  // ---------------------------------------------------------------- the daily reminder
  // A notification on this phone once a day (around 6:30 PM) saying what's waiting. The sheet sends it as a Web
  // Push; the phone has to allow notifications for the app once. The owner's app only.
  const P = { checked: false, on: false, busy: false, denied: false, err: "", testId: "" };
  const pushSupported = () => "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
  const remindTime = () => String((D.config && D.config.reminderTime) || "6:30 PM");
  function b64uBytes(s) {
    const raw = atob((s + "===".slice((s.length + 3) % 4)).replace(/-/g, "+").replace(/_/g, "/"));
    return Uint8Array.from(raw, ch => ch.charCodeAt(0));
  }
  const sameBytes = (a, b) => !!a && !!b && a.length === b.length && a.every((x, i) => x === b[i]);
  function swReady(ms) {
    return Promise.race([navigator.serviceWorker.ready, new Promise((_, no) => setTimeout(() => no(new Error("The app's helper isn't running yet. Reload and try again.")), ms || 5000))]);
  }
  async function checkPush() {
    if (!S.me.isOwner || !pushSupported()) { P.checked = true; return; }
    try { const reg = await swReady(4000); const sub = await reg.pushManager.getSubscription(); P.on = !!sub && Notification.permission === "granted"; }
    catch (e) { /* shown as off */ }
    P.denied = Notification.permission === "denied";
    P.checked = true;
    if (S.tab === "me") renderMe();
  }
  function reminderCard() {
    if (!S.me.isOwner) return "";
    const key = D.config && D.config.pushKey, busy = P.busy ? " disabled" : "";
    const what = "changes waiting for your OK, open problems and machines that need fuel";
    let body;
    if (!pushSupported()) body = isIOS() && !standalone() ? `<p>On iPhone, reminders work once the app is on your home screen. Open it from there and turn this on.</p>` : `<p>This browser can't show notifications from the app.</p>`;
    else if (!key) body = `<p>The reminder isn't set up on your sheet yet.</p>`;
    else if (P.denied) body = `<p>Notifications are blocked for this app. ${isIOS() ? "On iPhone, open Settings, tap Notifications, find the app, and turn on Allow Notifications." : "On Android, press and hold the app's icon, tap App info, then Notifications, and turn them on."} Then come back here.</p>`;
    else if (!P.checked) body = `<p class="muted">Checking this phone…</p>`;
    else if (P.on) body = `<p><b>On.</b> Around ${esc(remindTime())} every day, this phone gets a notification with what's waiting: ${what}.</p>
      <div class="row-actions"><button class="btn" type="button" data-action="remind-test"${busy}>Send a test now</button><button class="btn quiet" type="button" data-action="remind-off"${busy}>Turn off</button></div>`;
    else body = `<p>A notification on this phone around ${esc(remindTime())} every day with what's waiting: ${what}.</p>
      <div class="row-actions"><button class="btn primary" type="button" data-action="remind-on"${busy}>Turn on the daily reminder</button></div>`;
    return `<section class="card card-pad me-card"><div class="eyebrow">Daily reminder</div>${body}${P.err ? `<p class="warn-text">${esc(P.err)}</p>` : ""}</section>`;
  }
  async function reminderOn() {
    const key = D.config && D.config.pushKey;
    if (!key || !pushSupported() || P.busy || !canWrite()) return;
    P.busy = true; P.err = ""; renderMe();
    try {
      let perm = Notification.permission;
      if (perm !== "granted") perm = await Notification.requestPermission();
      if (perm !== "granted") { P.denied = perm === "denied"; if (!P.denied) P.err = "The phone didn't allow notifications, so the reminder is still off."; return; }
      const reg = await swReady(8000);
      const want = b64uBytes(key);
      let sub = await reg.pushManager.getSubscription();
      const has = sub && sub.options && sub.options.applicationServerKey ? new Uint8Array(sub.options.applicationServerKey) : null;
      if (sub && !sameBytes(has && [...has], [...want])) { await sub.unsubscribe(); sub = null; }
      if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: want });
      queueOp({ t: "push", on: true, sub: sub.toJSON(), device: D.setup.device });
      P.on = true;
      toast(`Reminder on. This phone gets it around ${remindTime()} every day.` + offlineNote());
    } catch (e) {
      P.err = "Couldn't turn it on: " + ((e && e.message) || e);
    } finally { P.busy = false; renderMe(); }
  }
  async function reminderOff() {
    if (P.busy || !canWrite()) return;
    P.busy = true; P.err = ""; renderMe();
    try { const reg = await swReady(4000); const sub = await reg.pushManager.getSubscription(); if (sub) await sub.unsubscribe(); }
    catch (e) { /* the sheet stops sending either way */ }
    queueOp({ t: "push", on: false, device: D.setup.device });
    P.on = false; P.busy = false;
    renderMe();
    toast("Reminder off for this phone." + offlineNote());
  }
  function reminderTest() {
    if (isOffline()) { toast("No signal right now. The test needs service."); return; }
    P.testId = newId("O");
    queueOp({ id: P.testId, t: "pushtest", device: D.setup.device });
    toast("Sending a test reminder…");
  }

  function typingInMe() {
    const i = $("#newKey");
    return !!(i && (i.value || document.activeElement === i));
  }

  async function saveNewKey(form) {
    const code = normKey(form.elements.code.value);
    if (code.length !== 12) return showWarn(form, "newKeyWarn", "The setup code is 12 letters and numbers.");
    if (navigator.onLine === false) return showWarn(form, "newKeyWarn", "No signal. Try again when you have service.");
    setFormBusy(form, true);
    let res;
    try { res = await M.post(D.setup.url, { key: code, device: D.setup.device, app: VERSION, ver: D.ver, full: false, ops: [] }, 45000); }
    catch (e) { setFormBusy(form, false); return showWarn(form, "newKeyWarn", "Couldn't reach your sheet. Check your signal and try again."); }
    if (!res || !res.ok) { setFormBusy(form, false); return showWarn(form, "newKeyWarn", res && res.error === "bad_key" ? "That code doesn't work." : "Your sheet had a problem. Try again in a minute."); }
    D.setup = Object.assign({}, D.setup, { key: code });
    lsSet("setup", spareOf(D.setup));
    await M.set("setup", D.setup);
    S.keyBad = false;
    toast("Code saved. Syncing now.");
    render();
    sync({ full: true, user: true });
  }

  function downloadBackup() {
    const data = {
      app: "Machine List", version: VERSION, savedAt: new Date().toISOString(),
      units: unitsArr(), changes: S.changes, problems: S.problems, waitingToSend: D.outbox
    };
    const blob = new Blob([JSON.stringify(data, null, 1)], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = "machine-list-backup-" + C.isoDate(new Date()) + ".json";
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 60000);
    toast("Backup saved.");
  }

  async function resetPhone() {
    if (!S.confirmReset) {
      S.confirmReset = true;
      renderMe();
      clearTimeout(S.resetTimer);
      S.resetTimer = setTimeout(() => { S.confirmReset = false; if (S.tab === "me") renderMe(); }, 8000);
      return;
    }
    try { await M.clearAll(); } catch (e) { /* reload anyway */ }
    ["tab", "cat", "showNA", "openSecs", "seenAt", "tipDone", "setup", "pin"].forEach(lsDel);
    location.reload();
  }

  // ---------------------------------------------------------------- unit page
  function digitsOf(cur, truck) {
    const min = truck ? 6 : 5;
    if (cur === null || cur === undefined) return { dim: true, chars: "-".repeat(min).split("") };
    return { dim: false, chars: String(Math.round(cur)).padStart(min, "0").split("") };
  }
  const digits = u => digitsOf(C.num((u.v || {}).cur), u.g === "TRK");
  const meterHtml = (d, attrs) => `<div class="meter${d.dim ? " dim" : ""}"${attrs || ""}>${d.chars.map(c => `<span>${esc(c)}</span>`).join("")}</div>`;

  // Update hours / miles: the reading and the date. On machines the meter shows the new reading with a big +
  // beside it that adds an hour a tap (most days are a handful of hours, so it's quicker than typing), and the
  // keyboard stays down unless you tap the number. Trucks type their miles.
  function hoursInputs(u, pre) {
    const truck = u.g === "TRK", word = C.unitWord(u);
    const cur = C.num((u.v || {}).cur);
    const box = pre === "qa" ? S.quick : S.editing;
    const draft = box && box.draft !== null && box.draft !== undefined ? box.draft : cur;
    const plus = !truck ? `<button type="button" class="plus-btn" data-action="hrs-plus" data-for="${pre}" aria-label="Add 1 hour">+</button>` : "";
    return `<div class="meter-line">${meterHtml(digitsOf(draft, truck), ` id="${pre}-meter" aria-hidden="true"`)}${plus}</div>
      <p class="plus-note" id="${pre}-note" aria-live="polite">${esc(plusNote(cur, draft, word))}</p>
      <div class="inputs">
        <label for="${pre}-hours">${truck ? "Miles" : "Hours"}<input id="${pre}-hours" name="hrs" type="text" inputmode="decimal" autocomplete="off" data-for="${pre}" value="${draft === null ? "" : esc(draft)}"></label>
        <label for="${pre}-read">Date read<input id="${pre}-read" name="date" type="date" value="${esc(C.isoDate(today()))}"></label>
      </div>`;
  }
  function plusNote(cur, n, word) {
    if (n === null || n === undefined || cur === null) return cur === null ? "No reading yet." : `Last reading ${C.fmtNum(cur)} ${word}.`;
    const d = Math.round((n - cur) * 10) / 10;
    return d > 0 ? `+${C.fmtNum(d)} ${word} since the last reading (${C.fmtNum(cur)}).` : d < 0 ? `${C.fmtNum(-d)} ${word} lower than the last reading (${C.fmtNum(cur)}).` : `Last reading ${C.fmtNum(cur)} ${word}.`;
  }
  // The + (or typing): the meter and the note follow along without redrawing the form.
  function hoursDraft(pre, n, fromInput) {
    const u = S.units.get(pre === "qa" ? (S.quick && S.quick.id) : S.openId);
    if (!u) return;
    const box = pre === "qa" ? S.quick : S.editing;
    if (box) box.draft = n;
    const m = $("#" + pre + "-meter"), note = $("#" + pre + "-note"), inp = $("#" + pre + "-hours");
    if (m) { const d = digitsOf(n, u.g === "TRK"); m.className = "meter" + (d.dim ? " dim" : ""); m.innerHTML = d.chars.map(c => `<span>${esc(c)}</span>`).join(""); }
    if (note) note.textContent = plusNote(C.num((u.v || {}).cur), n, C.unitWord(u));
    if (inp && !fromInput) inp.value = n === null ? "" : String(n);
    const form = inp && inp.form;
    if (form) { delete form.dataset.lower; showWarn(form, pre === "qa" ? "qaWarn" : "hoursWarn", ""); }
  }
  function hoursPlus(pre) {
    const u = S.units.get(pre === "qa" ? (S.quick && S.quick.id) : S.openId);
    const inp = $("#" + pre + "-hours");
    if (!u || !inp) return;
    const typed = C.num(inp.value), cur = C.num((u.v || {}).cur);
    const base = typed !== null ? typed : cur !== null ? cur : 0;
    hoursDraft(pre, Math.round((base + 1) * 10) / 10, false);
  }
  // What saving the reading changes (or null with a warning shown).
  function hoursChange(u, form, warnId) {
    const word = C.unitWord(u);
    const n = C.num(form.elements.hrs.value);
    if (n === null || n < 0) { showWarn(form, warnId, "Enter the reading as a number, like 3000."); return null; }
    const date = form.elements.date.value || C.isoDate(today());
    const old = C.num((u.v || {}).cur);
    if (old !== null && n < old && form.dataset.lower !== "1") {
      form.dataset.lower = "1";
      showWarn(form, warnId, `That's lower than the last reading (${C.fmtNum(old)} ${word}). Tap Save again to keep it.`);
      return null;
    }
    const patch = { v: {} }, changes = [];
    if (old !== n) { patch.v.cur = n; changes.push({ key: "cur", label: C.FIELDS.cur.label, section: "HOURS", from: old, to: n, type: "num" }); }
    if (!same((u.v || {}).read, date)) { patch.v.read = date; changes.push({ key: "read", label: C.FIELDS.read.label, section: "HOURS", from: (u.v || {}).read, to: date, type: "date" }); }
    return { n, patch, changes };
  }

  function renderDetail() {
    const el = $("#detail");
    S.detailStale = false;
    if (S.adding && !S.openId) {
      document.body.classList.add("detail-open");
      if (!el.querySelector("form[data-form='add']") || el.dataset.add !== S.adding) { el.innerHTML = addForm(S.adding); el.dataset.add = S.adding; }
      return;
    }
    el.dataset.add = "";
    const u = S.openId ? S.units.get(S.openId) : null;
    document.body.classList.toggle("detail-open", !!u);
    if (!u) {
      el.innerHTML = S.unitsLoaded && S.units.size ? `<div class="card empty-state"><h3>Pick a unit</h3><p>Tap any machine, truck, trailer or small engine to see its hours, location, problems, service, buckets, filters and paperwork.</p></div>` : "";
      return;
    }
    const t = today();
    const v = u.v || {};
    const st = C.unitStatus(u, t);
    const meta = [v.make, v.model && v.model !== v.name ? v.model : "", v.year && v.year !== "?" ? v.year : "", C.personName(v.owner)].filter(Boolean).join(" · ");
    const fuel = needsFuel(u);
    let fuelBtn = "";
    if (hasFuel(u)) {
      if (!S.readOnly) fuelBtn = `<button class="fuel-btn${fuel ? " on" : ""}" data-action="fuel" aria-pressed="${fuel}" title="${fuel ? "Tap once it's fueled" : "Tap if it needs fuel"}">${fuel ? NOFUEL_SVG + "Needs fuel" : FUEL_SVG + "Fuel"}</button>`;
      else if (fuel) fuelBtn = `<span class="fuel-btn on">${NOFUEL_SVG}Needs fuel</span>`;
    }
    let html = `<div class="d-head">
      <button class="btn quiet back" data-action="close">← All units</button>
      <div class="d-title">
        <div class="line"><span class="plate lg">${esc(u.id)}</span><span class="pill ${st.st}">${esc(st.label)}</span><span class="muted">${esc(C.catName(u))}</span></div>
        <div class="name-line"><h2>${esc(nameOf(u))}</h2>${fuelBtn}</div>
        ${meta ? `<p class="d-meta">${esc(meta)}</p>` : ""}
        ${fuel ? `<p class="fuel-note">Needs fuel · flagged ${esc(whenText(u.fuel.at))} · ${esc(whoName(u.fuel.by))}</p>` : ""}
      </div></div>`;
    html += newUnitCard(u);
    if (C.usesMeter(u)) html += meterCard(u);
    if (C.applies(u, C.FIELDS.loc.rule)) html += locationCard(u);
    html += attWithCard(u);
    html += inspCard(u);
    html += regCard(u);
    html += problemsCard(u);
    html += serviceCard(u, t);
    if (C.applies(u, "ATT")) html += attCard(u);
    C.SECTIONS.forEach(sec => { if (!sec.special) html += sectionBlock(u, sec, t); });
    html += `<label class="toggle" for="showNA"><input type="checkbox" id="showNA" ${S.showNA ? "checked" : ""}> Show fields that don't apply to this unit</label>`;
    el.innerHTML = html;
    const inp = el.querySelector(".editor input:not([type=hidden]), .editor select, .editor textarea");
    if (inp && S.editing && S.editing.focus) { inp.focus(); S.editing.focus = false; }
  }

  function meterCard(u) {
    const v = u.v || {};
    const truck = u.g === "TRK";
    const word = C.unitWord(u);
    const d = digits(u);
    const cur = C.num(v.cur);
    const read = C.parseDate(v.read);
    const editing = S.editing && S.editing.type === "hours";
    let html = `<section class="card card-pad meter-card">
      <div class="meter-top"><div class="eyebrow">${truck ? "Odometer" : "Hour meter"}</div>
        ${!S.readOnly && !editing ? `<button class="btn primary" data-action="hours">Update ${truck ? "miles" : "hours"}</button>` : ""}</div>`;
    if (editing) {
      html += `<form class="editor meter-ed" data-form="hours">${hoursInputs(u, "ed")}
        <p class="warn" id="hoursWarn" hidden></p>
        <div class="row-actions"><button class="btn primary" type="submit">Save</button><button class="btn" type="button" data-action="cancel">Cancel</button></div>
      </form>`;
    } else {
      html += `${meterHtml(d, ` aria-label="${cur === null ? "No reading" : esc(C.fmtNum(cur) + " " + word)}"`)}
      <div class="meter-sub">${cur === null ? "No reading yet" : `<b>${esc(C.fmtNum(cur))} ${word}</b>${read ? " · read " + C.usDate(read) : ""}`}</div>`;
    }
    if (truck) html += `<div class="f-row" style="margin:0 -16px -14px">${fieldCell(u, C.FIELDS.enghrs, false)}</div>`;
    return html + `</section>`;
  }

  function latestChange(unitId, key) { return S.changes.find(c => c.unit === unitId && c.key === key && changeState(c) !== "stale") || null; }

  // ---------------------------------------------------------------- adding a unit
  // Add machine (above the search) or the small + Add at the bottom of a tab. The form asks only what identifies
  // it; everything else goes in on its own page after. It gets the next ID for that kind (TB-04 after TB-03), and
  // starts with the same service intervals as one like it already in the app. One a coworker adds shows on their
  // phone (and the owner's) right away, and for the rest of the crew once it's approved.
  function nextId(code) {
    const pre = C.ID_PREFIX[code], re = new RegExp("^" + pre + "-(\\d+)$");
    let max = 0;
    const see = id => { const m = String(id).match(re); if (m) max = Math.max(max, Number(m[1])); };
    S.units.forEach(u => see(u.id));
    (D.taken || []).forEach(see);   // IDs this phone can't see yet (a coworker's new one waiting for approval)
    return pre + "-" + String(max + 1).padStart(2, "0");
  }
  // One like it: the same tab and type if there is one, otherwise the same kind of equipment.
  function templateFor(k, kind) {
    const code = C.codeOfGroup(k), list = unitsArr().filter(u => u.code === code);
    return list.find(u => C.groupOf(u) === k && (u.kind || "") === kind) || list.find(u => (u.kind || "") === kind) || list[0] || null;
  }

  // What kind of equipment a name sounds like ("330 excavator", "Cat D5 dozer", "tri-axle"), so the form can pick it
  // as you type. With no word to go on, a model number that matches one already on the list (330, MT100) goes with
  // that one's kind. Always shown, so a wrong guess is one tap to fix.
  const GUESS = [
    [/dump trailer/, "TR", "dumptrl"], [/low ?boy/, "TR", "lowboy"], [/flow ?boy/, "TR", "flowboy"],
    [/trailer|step deck|goose ?neck|tag ?along|tilt deck/, "TR", ""],
    [/light tower/, "TB", "light"], [/compressor/, "TB", "comp"], [/mixer/, "TB", "mixer"], [/tow behind|generator|welder|chipper/, "TB", ""],
    [/plate|jumping jack|\bjj\b|rammer|tamper|wacker/, "C"],
    [/\bsaw\b|chain ?saw|cut off|broom|blower|trimmer|weed ?eater|\bk ?[79]70\b/, "T"],
    [/mini (track )?loader|\bmt ?\d{2,3}\b/, "M"],
    [/skid|track loader|\bctl\b|\bsvl ?\d*\b/, "S"],
    [/\bmini\b/, "ex-mini"],
    [/zero|\bzts\b|tail swing|short swing|\becr ?\d/, "ex-zero"],
    [/dozer|\bd\d{1,2}[a-z]{0,3}\b/, "D"],
    [/haul|articulated|rock truck|\badt\b|off road truck/, "H"],
    [/roller|compactor|\bdrum\b/, "R"],
    [/\blift\b|man ?lift|boom lift|telehandler|\blull\b|forklift|scissor/, "LF"],
    [/excavat|\bhoe\b|track ?hoe|digger|long reach|\bexc?\b/, "ex"],
    [/loader|\bit ?\d{2}\b/, "P"],
    [/tractor|\bsemi\b|\bhorse\b|day cab|sleeper/, "TC"],
    [/dump|tri ?axle|tandem|quad axle|western star|kenworth|\bmack\b|freightliner|peterbilt/, "DT"],
    [/pick ?up|service truck|\bf ?\d{3}\b|silverado|sierra|\bram\b|rack body|flat ?bed|\btruck\b|chevy|dodge|\bgmc\b/, "PU"]
  ];
  // Model numbers in a name ("330", "d6k", "mt100"), leaving out years and single digits ("#2").
  const numsOf = s => (String(s || "").toLowerCase().replace(/[-_/.]+/g, " ").match(/[a-z]*\d+[a-z]*/g) || [])
    .filter(t => !/^(19|20)\d{2}$/.test(t) && !/^\d$/.test(t));
  const unitNums = u => numsOf(nameOf(u) + " " + ((u.v || {}).model || ""));
  function guessGroup(text) {
    const t = " " + String(text || "").toLowerCase().replace(/[-_/,.()#'’]+/g, " ").replace(/\s+/g, " ") + " ";
    const nums = numsOf(text);
    const like = test => { const u = nums.length ? unitsArr().find(x => test(x) && unitNums(x).some(n => nums.includes(n))) : null; return u || null; };
    for (const [re, k, kind] of GUESS) {
      if (!re.test(t)) continue;
      if (k !== "ex") return { k, kind: kind === undefined ? null : kind };
      const twin = like(u => u.code === "E");   // an excavator with the same number is the same kind (330, 325)
      if (twin) return { k: C.groupOf(twin), kind: null };
      if (nums.some(n => /^(30\d|310|e\d{2}|kx\d*|u\d{2}|\d{2}g|tb2\d{2})$/.test(n))) return { k: "ex-mini", kind: null };
      return { k: /\b(cr|sr)\b/.test(t) ? "ex-zero" : "ex-conv", kind: null };
    }
    const twin = like(() => true);
    return twin ? { k: C.groupOf(twin), kind: C.KINDS[twin.code] ? twin.kind || "" : null } : null;
  }

  const cap = s => s.charAt(0).toUpperCase() + s.slice(1);
  const kindSelect = (k, sel) => {
    const kinds = k && C.KINDS[C.codeOfGroup(k)];
    return kinds ? `<label for="add-kind">Type<select id="add-kind" name="kind">${kinds.map(([v, l]) => `<option value="${esc(v)}"${v === sel ? " selected" : ""}>${esc(l)}</option>`).join("")}</select></label>` : "";
  };
  function addHint(k, kind) {
    const crew = S.me.isOwner ? "" : " The rest of the crew sees it once it's approved.";
    if (!k) return "Pick the kind of equipment and it gets the next number for that kind. Hours, location, filters and the rest go in on its page after you add it." + crew;
    const id = nextId(C.codeOfGroup(k)), tpl = templateFor(k, kind || "");
    return `It gets the next number, ${id}${tpl ? `, and starts with the same service intervals as ${nameOf(tpl)}` : ""}. Hours, location, filters and the rest go in on its page after you add it.` + crew;
  }
  // From Add machine, the kind starts as the tab you're on (if it's one kind) and follows what you type until you pick
  // one yourself. From a tab's + Add, it's that tab's kind.
  function addForm(origin) {
    const top = origin === "top";
    const k = top ? (C.GROUP_ORDER.includes(S.cat) ? S.cat : "") : origin;
    const kinds = k && C.KINDS[C.codeOfGroup(k)];
    const people = C.LISTS.people || [];
    const opts = (k ? "" : `<option value="" selected>Pick one</option>`) + groupOrder().map(g => `<option value="${esc(g)}"${g === k ? " selected" : ""}>${esc(cap(C.oneOf(g)))}</option>`).join("");
    return `<div class="d-head">
        <button class="btn quiet back" data-action="add-cancel">← ${esc(top ? "All units" : C.tabName(C.tabOf(k)))}</button>
        <div class="d-title">
          <div class="line"><span class="plate lg" id="add-id"${k ? "" : " hidden"}>${k ? esc(nextId(C.codeOfGroup(k))) : ""}</span><span class="muted" id="add-cat">${k ? esc(C.groupName(k)) : ""}</span></div>
          <div class="name-line"><h2 id="add-title">New ${esc(k ? C.oneOf(k) : "machine")}</h2></div>
        </div></div>
      <section class="card card-pad add-card">
        <form class="editor" data-form="add" autocomplete="off" data-start="${esc(k)}" data-picked="${top ? "" : "1"}">
          <label for="add-name">Name<input id="add-name" name="name" type="text" maxlength="120" placeholder="${top ? "Like 330 excavator" : "What everyone calls it"}"></label>
          <div class="add-like" id="add-like" hidden></div>
          <label for="add-group">Kind of equipment<select id="add-group" name="group">${opts}</select></label>
          <div class="kind-wrap" id="add-kind-wrap" data-k="${esc(k)}">${kindSelect(k, kinds ? kinds[0][0] : "")}</div>
          <div class="inputs">
            <label for="add-make">Make<input id="add-make" name="make" type="text" maxlength="60"></label>
            <label for="add-model">Model<input id="add-model" name="model" type="text" maxlength="60"></label>
            <label for="add-year">Year<input id="add-year" name="year" type="text" inputmode="numeric" maxlength="4"></label>
          </div>
          <label for="add-owner">Assigned to<input id="add-owner" name="owner" type="text" list="dl-add-owner" autocomplete="off"><datalist id="dl-add-owner">${people.map(p => `<option value="${esc(p)}"></option>`).join("")}</datalist></label>
          <label for="add-serial">Serial # / PIN / VIN<input id="add-serial" name="serial" type="text" autocapitalize="characters" spellcheck="false" maxlength="60"></label>
          <p class="hint" id="add-hint">${esc(addHint(k, kinds ? kinds[0][0] : ""))}</p>
          <p class="warn" id="addWarn" hidden></p>
          <div class="row-actions"><button class="btn primary" type="submit">${esc(top ? "Add machine" : "Add " + C.oneOf(k))}</button><button class="btn" type="button" data-action="add-cancel">Cancel</button></div>
        </form>
      </section>`;
  }
  // As you type: the kind (until you pick one), its type, the ID it gets, and anything already on the list like it.
  function addLive(form, from) {
    const sel = form.elements.group;
    if (!sel) return;
    if (from === "group") form.dataset.picked = "1";
    if (from === "kind") form.dataset.kindPicked = "1";
    const text = ["name", "make", "model"].map(n => form.elements[n].value).join(" ");
    const guess = guessGroup(text);
    if (form.dataset.picked !== "1") {
      const k = guess ? guess.k : form.dataset.start || "";
      if (sel.value !== k) sel.value = k;
    }
    const k = sel.value;
    const wrap = $("#add-kind-wrap");
    const want = guess && guess.k === k && guess.kind !== null ? guess.kind : null;
    if (wrap.dataset.k !== k) {
      const kinds = C.KINDS[C.codeOfGroup(k)];
      wrap.innerHTML = kindSelect(k, want !== null ? want : kinds ? kinds[0][0] : "");
      wrap.dataset.k = k;
      form.dataset.kindPicked = "";
    } else if (form.elements.kind && form.dataset.kindPicked !== "1" && want !== null && form.elements.kind.value !== want) form.elements.kind.value = want;
    const kind = form.elements.kind ? form.elements.kind.value : "";
    const plate = $("#add-id");
    plate.hidden = !k;
    plate.textContent = k ? nextId(C.codeOfGroup(k)) : "";
    $("#add-cat").textContent = k ? C.groupName(k) : "";
    $("#add-title").textContent = "New " + (k ? C.oneOf(k) : "machine");
    $("#add-hint").textContent = addHint(k, kind);
    // Already on the list? Ones of that kind with the same model number, so nobody adds the same machine twice.
    const nums = numsOf(form.elements.name.value + " " + form.elements.model.value);
    const code = k ? C.codeOfGroup(k) : "";
    const same = nums.length ? unitsArr().filter(u => (!code || u.code === code) && unitNums(u).some(n => nums.includes(n))).slice(0, 3) : [];
    const like = $("#add-like");
    const html = same.length ? `<p>Already on the list? Tap it to open it instead.</p>` + same.map(u => `<button type="button" class="like" data-open="${esc(u.id)}"><span class="plate">${esc(u.id)}</span><span>${esc(nameOf(u))}</span></button>`).join("") : "";
    if (like.innerHTML !== html) like.innerHTML = html;
    like.hidden = !same.length;
    const w = $("#addWarn"); if (w && from !== "kind") { w.hidden = true; delete form.dataset.dup; }
  }
  function openAdd(top, g) {
    if (S.readOnly || S.me.limited) return;
    if (!top && !C.GROUP_ORDER.includes(g)) return;
    const want = top ? "top" : g;
    if (S.adding === want && !S.openId) { const i = $("#add-name"); if (i) i.focus(); return; }
    if (!S.openId && !S.adding) S.listScroll = window.scrollY;
    S.editing = null; S.attDraft = null; S.quick = null;
    S.adding = want; S.openId = null;
    navPush();
    render();
    window.scrollTo(0, 0);
    const d = $("#detail"); if (d) d.scrollTop = 0;
    const i = $("#add-name"); if (i) i.focus();
    rootWatch();
  }
  function cancelAdd() {
    const st = history.state;
    if (NAV.on && st && st.ml && st.add && goBackOne()) return;
    S.adding = null;
    render();
    window.scrollTo(0, S.listScroll || 0);
    rootWatch();
  }
  function saveAdd(form) {
    if (!S.adding || !canWrite()) return;
    const val = n => (form.elements[n] ? form.elements[n].value.trim().replace(/\s+/g, " ") : "");
    const name = val("name");
    if (!name) return showWarn(form, "addWarn", "Give it a name, the one everyone calls it.");
    const k = val("group");
    if (!C.GROUP_ORDER.includes(k)) return showWarn(form, "addWarn", "Pick the kind of equipment it is.");
    const code = C.codeOfGroup(k);
    const dup = [...S.units.values()].find(u => nameOf(u).toLowerCase() === name.toLowerCase());
    if (dup && form.dataset.dup !== name.toLowerCase()) {
      form.dataset.dup = name.toLowerCase();
      return showWarn(form, "addWarn", `${dup.id} is already called ${nameOf(dup)}. Tap Add again to add this one anyway.`);
    }
    const year = val("year");
    if (year && !/^(19|20)\d{2}$/.test(year)) return showWarn(form, "addWarn", "Year is 4 digits, like 2021. Or leave it blank.");
    const kind = form.elements.kind ? form.elements.kind.value : "";
    const id = nextId(code), tpl = templateFor(k, kind);
    const probe = { id, code, g: C.CODE_G[code], kind, att: [], v: {} };
    const v = { name };
    const log = [{ cid: newId("C"), key: "newunit", p: "newunit", label: "New unit", section: "", from: "", to: name, kind: "" }];
    ["make", "model", "year", "owner", "serial"].forEach(f => {
      const x = val(f);
      if (!x) return;
      v[f] = x;
      log.push(logLine({ key: f, label: C.FIELDS[f].label, section: C.FIELDS[f].section, from: "", to: x, type: C.FIELDS[f].type }));
    });
    const svc = {};
    if (tpl) C.SERVICES.forEach(s => {
      if (!C.applies(probe, s.rule)) return;
      const t = (tpl.svc || {})[s.key] || {};
      ["ih", "im"].forEach(sub => {
        const n = C.num(t[sub]);
        if (n === null) return;
        (svc[s.key] = svc[s.key] || {})[sub] = n;
        log.push(logLine({ key: "svc." + s.key + "." + sub, label: C.SVC_SUB[sub].label, section: s.title, from: "", to: n, type: "num" }));
      });
    });
    let order = -1;
    S.units.forEach(u => { if (u.code === code && typeof u.order === "number") order = Math.max(order, u.order); });
    const opId = newId("O");
    const op = { id: opId, t: "add", unit: id, born: opId, code, kind, v, svc, log, unitName: name, order: order + 1 };
    if (k.startsWith("ex-")) op.ext = k.slice(3);
    if (tpl) op.tpl = tpl.id;
    queueOp(op);
    S.adding = null;
    S.openId = id;
    try { if (NAV.on && history.state && history.state.ml && history.state.add) history.replaceState(screenNow(), ""); } catch (e) { /* fine */ }
    render();
    window.scrollTo(0, 0);
    toast(`Added ${id} ${name}. Fill in the rest here. ` + (S.me.isOwner ? "It's on your Changes list for the master sheet." : "The rest of the crew sees it once it's approved.") + offlineNote());
  }

  // A unit a coworker added, waiting for approval. The owner approves or declines it right on its page: all of it
  // at once (the unit and the details filled in so far).
  function newUnitCard(u) {
    if (!u.pending) return "";
    const one = C.oneOf(C.groupOf(u));
    if (!S.me.isOwner) return `<section class="card card-pad new-card"><p><b>Waiting for approval.</b> The rest of the crew sees this ${esc(one)} once it's approved. Fill in its hours, location and anything else below in the meantime.</p></section>`;
    return `<section class="card card-pad new-card"><p><b>${esc(firstName(u.by) || "Someone on the crew")} added this ${esc(one)}.</b> The rest of the crew sees it once you approve it.</p>
      ${S.readOnly ? "" : `<div class="row-actions"><button class="btn primary" data-action="nu-approve">Approve</button><button class="btn decline" data-action="nu-decline">Decline</button></div>`}</section>`;
  }
  const unitLines = (id, states) => S.changes.filter(c => c.unit === id && states.includes(changeState(c))).map(c => c.id);
  function approveNewUnit() {
    const u = S.units.get(S.openId);
    if (!u || !u.pending || !S.me.isOwner || !canWrite()) return;
    if (!setApproval(unitLines(u.id, ["waiting"]), true)) return;
    toast(`Approved. Everyone sees ${u.id} ${nameOf(u)} now. Its details are on the Approved tab for the master sheet.` + offlineNote());
  }
  // Declined, a unit a coworker added comes off the app, along with everything filled in for it.
  function declineNewUnit(u) {
    if (!u || !S.me.isOwner || !canWrite()) return;
    const ids = unitLines(u.id, ["waiting", "approved"]);
    if (!ids.length) return;
    queueOp({ t: "approve", cids: ids, val: "Declined" });
    render();
    toast(`Declined. ${u.id} ${nameOf(u)} is off the app.` + offlineNote());
  }

  function locationPicks(u) {
    const counts = new Map();
    S.units.forEach(x => {
      const l = ((x.v || {}).loc || "").trim();
      if (l && !/\bshop\b/i.test(l)) counts.set(l, (counts.get(l) || 0) + 1);
    });
    const cur = ((u.v || {}).loc || "").trim();
    return ["Shop"].concat([...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(e => e[0]).filter(l => l !== cur).slice(0, 6));
  }

  function locationCard(u) {
    const loc = ((u.v || {}).loc || "").trim();
    const shop = C.atShop(u);
    const last = latestChange(u.id, "loc");
    const editing = S.editing && S.editing.type === "loc";
    let html = `<section class="card card-pad loc-card${shop ? " shop" : ""}">
      <div class="meter-top"><div class="eyebrow">Location</div>
        ${!S.readOnly && !editing ? `<button class="btn primary" data-action="loc">Update location</button>` : ""}</div>
      <div class="loc-now">${loc ? esc(loc) : `<span class="muted loc-none">No location set</span>`}${shop ? `<span class="pill shop">At shop</span>` : ""}</div>
      ${last ? `<div class="meter-sub">Updated ${esc(whenText(last.at))} · ${esc(whoName(last.by))}</div>` : ""}`;
    if (editing) {
      html += `<form class="editor" data-form="loc">
        <label for="ed-loc">Where is it now?<input id="ed-loc" name="val" type="text" autocomplete="off" value="${esc(loc)}" placeholder="Job name, address or Shop"></label>
        <div class="chips wrap">${locationPicks(u).map(p => `<button type="button" class="chip" data-action="loc-pick" data-val="${esc(p)}">${esc(p)}</button>`).join("")}</div>
        <p class="warn" id="locWarn" hidden></p>
        <div class="row-actions"><button class="btn primary" type="submit">Save</button><button class="btn" type="button" data-action="cancel">Cancel</button></div>
      </form>`;
    }
    return html + `</section>`;
  }

  // Which of the machine's attachments are with it right now (picked from its list under Buckets & attachments).
  // null means nobody has said yet; [] means none of them are with it.
  function attWithList(u) {
    const w = (u.v || {}).attwith;
    return Array.isArray(w) ? (u.att || []).filter(a => w.includes(a)) : null;
  }
  function attWithCard(u) {
    const list = u.att || [];
    if (!C.applies(u, "ATT") || !list.length) return "";
    if ((u.v || {}).setup === "Fixed pin" && list.length < 2) return "";   // a pinned bucket never leaves the machine
    const v = u.v || {};
    const withIt = attWithList(u);
    const editing = S.editing && S.editing.type === "attwith";
    let html = `<section class="card card-pad loc-card attw-card">
      <div class="meter-top"><div class="eyebrow">Attachments with it</div>
        ${!S.readOnly && !editing ? `<button class="btn primary" data-action="attwith">Update attachments</button>` : ""}</div>`;
    if (editing) {
      html += `<form class="editor" data-form="attwith">
        <fieldset class="picks"><legend>Check the ones that are with it now</legend>
          ${list.map(a => `<label class="pick"><input type="checkbox" name="w" value="${esc(a)}"${withIt && withIt.includes(a) ? " checked" : ""}><span>${esc(a)}</span></label>`).join("")}
        </fieldset>
        <div class="row-actions"><button class="btn primary" type="submit">Save</button><button class="btn" type="button" data-action="cancel">Cancel</button></div>
        <p class="hint">Not on the list? Add it under ${C.applies(u, "BKT") ? "Buckets &amp; attachments" : "Attachments"} further down.</p>
      </form>`;
    } else if (withIt === null) {
      html += `<p class="attw-none muted">Not set yet.${S.readOnly ? "" : " Tap Update attachments and check the ones that are with it."}</p>`;
    } else {
      html += withIt.length ? `<div class="att-list attw-list">${withIt.map(a => `<span class="att">${esc(a)}</span>`).join("")}</div>`
        : `<p class="attw-none">None of its attachments are with it.</p>`;
      if (v.attwithat) html += `<div class="meter-sub">Updated ${esc(whenText(v.attwithat))} · ${esc(whoName(v.attwithby))}</div>`;
    }
    return html + `</section>`;
  }

  // State inspection on trucks, trailers and tow-behinds: the month it was done. It's good through the end of
  // that month next year; the box turns yellow 3 months before and red in that last month.
  function inspCard(u) {
    if (!C.applies(u, C.FIELDS.insp.rule)) return "";
    const s = C.inspStatus(u, today());
    const done = C.inspDone(u);
    const last = latestChange(u.id, "insp");
    const editing = S.editing && S.editing.type === "insp";
    let html = `<section class="card card-pad loc-card insp-card${s && s.st !== "ok" ? " " + s.st : ""}">
      <div class="meter-top"><div class="eyebrow">State inspection</div>
        ${!S.readOnly && !editing ? `<button class="btn primary" data-action="insp">Update inspection</button>` : ""}</div>`;
    if (s) {
      const meta = [done ? `Inspected <b>${esc(C.monthYear(done))}</b>` : "", last ? `updated ${esc(whenText(last.at))} · ${esc(whoName(last.by))}` : ""].filter(Boolean).join(" · ");
      html += `<div class="loc-now">${s.st === "over" && !s.now ? "Was good through" : "Good through"} ${esc(C.monthYear(s.due))}<span class="pill ${s.st}">${esc(s.label)}</span></div>
        ${meta ? `<div class="meter-sub">${meta}</div>` : ""}`;
    } else if (!editing) {
      html += `<p class="attw-none muted">No inspection entered yet.</p>`;
    }
    if (editing) {
      const now = today();
      const pick = done || now;
      const years = [];
      for (let y = now.getFullYear() + 1; y >= now.getFullYear() - 4; y--) years.push(y);
      if (!years.includes(pick.getFullYear())) years.push(pick.getFullYear());
      html += `<form class="editor" data-form="insp">
        <div class="inputs">
          <label for="ed-insp-m">Month inspected<select id="ed-insp-m" name="m">${C.MONTHS.map((n, i) => `<option value="${i + 1}"${i === pick.getMonth() ? " selected" : ""}>${n}</option>`).join("")}</select></label>
          <label for="ed-insp-y">Year<select id="ed-insp-y" name="y">${years.map(y => `<option${y === pick.getFullYear() ? " selected" : ""}>${y}</option>`).join("")}</select></label>
        </div>
        <p class="hint">It's good through the end of that month next year. This box turns yellow 3 months before and red in that last month.</p>
        <p class="warn" id="inspWarn" hidden></p>
        <div class="row-actions"><button class="btn primary" type="submit">Save</button><button class="btn" type="button" data-action="cancel">Cancel</button></div>
      </form>`;
    }
    return html + `</section>`;
  }

  // Registration on dump trucks and pickups, right under the State inspection: the date it runs out, yellow for
  // the 30 days before and red once it's past, like the other paperwork dates (and on the Due tab with them).
  function regCard(u) {
    if (!C.applies(u, "REG_CARD")) return "";
    const val = (u.v || {}).reg, d = C.parseDate(val);
    const e = d ? C.expiryStatus(val, today()) : null;
    const last = latestChange(u.id, "reg");
    const editing = S.editing && S.editing.type === "reg";
    let html = `<section class="card card-pad loc-card insp-card reg-card${e && e.st !== "ok" ? " " + e.st : ""}">
      <div class="meter-top"><div class="eyebrow">Registration</div>
        ${!S.readOnly && !editing ? `<button class="btn primary" data-action="reg">Update registration</button>` : ""}</div>`;
    if (e) {
      html += `<div class="loc-now">${e.st === "over" ? "Expired" : "Expires"} ${esc(C.usDate(d))}<span class="pill ${e.st}">${esc(e.label)}</span></div>
        ${last ? `<div class="meter-sub">Updated ${esc(whenText(last.at))} · ${esc(whoName(last.by))}</div>` : ""}`;
    } else if (!editing) {
      html += `<p class="attw-none muted">No registration date entered yet.</p>`;
    }
    if (editing) {
      html += `<form class="editor" data-form="reg">
        <div class="inputs one"><label for="ed-reg">Expires on<input id="ed-reg" name="reg" type="date" value="${esc(d ? C.isoDate(d) : "")}"></label></div>
        <p class="hint">The date on the registration. This box turns yellow 30 days before it runs out and red once it has.</p>
        <p class="warn" id="regWarn" hidden></p>
        <div class="row-actions"><button class="btn primary" type="submit">Save</button><button class="btn" type="button" data-action="cancel">Cancel</button></div>
      </form>`;
    }
    return html + `</section>`;
  }

  function problemItem(p, open) {
    // A coworker's problem report (or their Mark fixed) waits for approval: say so, and let the owner decide right here.
    const rep = S.changes.find(c => c.key === (open ? "prob:" : "fix:") + p.id);
    const waiting = !!rep && changeState(rep) === "waiting";
    const owner = S.me.isOwner && !S.readOnly;
    let acts = "";
    if (waiting && owner) acts = `<button class="btn small primary" data-action="approve" data-id="${esc(rep.id)}">Approve</button><button class="btn small decline" data-action="decline" data-id="${esc(rep.id)}">Decline</button>`;
    if (open && !S.readOnly) acts += `<button class="btn small" data-action="prob-fixed" data-id="${esc(p.id)}">Mark fixed</button>`;
    return `<div class="prob-item">
      <p class="prob-text">${esc(p.text)}${waiting ? ` <span class="pill need">Waiting for approval</span>` : ""}</p>
      <div class="prob-meta">Reported ${esc(whenText(p.at))} · ${esc(whoName(p.by))}${p.pending ? (isOffline() ? " · saved on this phone, will send" : " · sending…") : ""}${!open && p.fixedAt ? ` · fixed ${esc(whenText(p.fixedAt))} · ${esc(whoName(p.fixedBy))}` : ""}</div>
      ${acts ? `<div class="row-actions">${acts}</div>` : ""}
    </div>`;
  }

  function problemsCard(u) {
    const open = openProblems(u.id), fixed = fixedProblems(u.id);
    const editing = S.editing && S.editing.type === "problem";
    let html = `<section class="card card-pad prob-card${open.length ? " has" : ""}">
      <div class="meter-top"><div class="eyebrow">Problems${open.length ? ` <span class="prob-count">${open.length} open</span>` : ""}</div>
        ${!S.readOnly && !editing ? `<button class="btn warn" data-action="problem">Report a problem</button>` : ""}</div>`;
    if (editing) {
      html += `<form class="editor" data-form="problem">
        <label for="ed-prob">What's wrong?<textarea id="ed-prob" name="text" rows="3" placeholder="What you saw, where on the machine, and whether it's safe to run"></textarea></label>
        <p class="warn" id="probWarn" hidden></p>
        <div class="row-actions"><button class="btn warn solid" type="submit">Report problem</button><button class="btn" type="button" data-action="cancel">Cancel</button></div>
      </form>`;
    }
    if (open.length) html += `<div class="prob-list">${open.map(p => problemItem(p, true)).join("")}</div>`;
    else if (!editing) html += `<p class="muted" style="margin:0">No problems reported.</p>`;
    if (fixed.length) html += `<details class="fixed"><summary>Fixed (${fixed.length})</summary>${fixed.map(p => problemItem(p, false)).join("")}</details>`;
    return html + `</section>`;
  }

  // Serviced (above the list) puts an empty box on each item: check off what was done, tap Serviced again, and
  // they all get that day and reading at once.
  function serviceCard(u, t) {
    const list = C.servicesFor(u);
    const meter = C.usesMeter(u);
    const word = C.unitWord(u);
    const batch = S.editing && S.editing.type === "svcbatch" ? S.editing : null;
    const head = `<div class="card-h"><h3>Service</h3>${S.readOnly ? `<span class="muted">${list.length} items</span>`
      : batch ? `<button class="btn small" type="button" data-action="cancel">Cancel</button>`
      : `<button class="btn primary" type="button" data-action="svc-batch">Serviced</button>`}</div>`;
    const rows = list.map(s => {
        const r = C.serviceStatus(u, s.key, t);
        const d = (u.svc || {})[s.key] || {};
        const ld = C.parseDate(d.ld);
        const last = ld ? `Last done <b>${C.usDate(ld)}</b>${meter && C.num(d.lh) !== null ? ` at <b>${C.fmtNum(C.num(d.lh))} ${word}</b>` : ""}` : "No service logged yet";
        const every = [meter && C.num(d.ih) !== null ? C.fmtNum(C.num(d.ih)) + " " + word : "", C.num(d.im) !== null ? C.num(d.im) + " months" : ""].filter(Boolean).join(" or ");
        if (batch) return `<label class="svc svc-pick"><input type="checkbox" name="svc" value="${s.key}"${batch.checked.includes(s.key) ? " checked" : ""}>
          <span class="svc-body"><span class="svc-top"><span class="svc-name">${esc(s.short)}</span><span class="pill ${r.st}">${esc(r.label)}</span></span>
          <span class="svc-line">${last}</span></span></label>`;
        const editing = S.editing && S.editing.type === "svc" && S.editing.svc === s.key;
        return `<div class="svc">
          <div class="svc-top"><span class="svc-name">${esc(s.short)}</span><span class="pill ${r.st}">${esc(r.label)}</span></div>
          ${r.next ? `<div class="svc-line">Next due <b>${esc(r.next)}</b></div>` : ""}
          <div class="svc-line">${last}${every ? ` · every <b>${esc(every)}</b>` : " · no interval set"}</div>
          ${!S.readOnly && !editing ? `<div class="row-actions"><button class="btn small" data-action="svc-done" data-svc="${s.key}">Done today</button><button class="btn small" data-action="svc-edit" data-svc="${s.key}">Edit</button></div>` : ""}
          ${editing ? svcEditor(u, s, d) : ""}
        </div>`;
      }).join("");
    if (!batch) return `<section class="card card-pad svc-card">${head}<div class="svc-list">${rows}</div></section>`;
    const n = batch.checked.length;
    return `<section class="card card-pad svc-card batch"><form class="svc-form" data-form="svcbatch" novalidate>${head}
      <p class="svc-ask">Check off what you did, then tap Serviced.</p>
      <div class="svc-list">${rows}</div>
      <div class="svc-bar editor">
        <div class="inputs">
          <label for="sb-date">Done on<input id="sb-date" name="date" type="date" value="${esc(batch.date)}"></label>
          ${meter ? `<label for="sb-hrs">At (${word})<input id="sb-hrs" name="hrs" type="text" inputmode="decimal" autocomplete="off" value="${esc(batch.hrs)}"></label>` : ""}
        </div>
        <p class="warn" id="sbWarn" hidden></p>
        <button class="btn primary svc-go" type="submit" id="sb-go"${n ? "" : " disabled"}>${svcGoText(n)}</button>
      </div>
    </form></section>`;
  }
  const svcGoText = n => (n ? `Serviced · ${n} ${n === 1 ? "item" : "items"}` : "Serviced");

  function svcEditor(u, s, d) {
    const meter = C.usesMeter(u);
    const word = C.unitWord(u);
    const ldIso = C.parseDate(d.ld) ? C.isoDate(C.parseDate(d.ld)) : "";
    return `<form class="editor" data-form="svc" data-svc="${s.key}">
      <div class="inputs">
        ${meter ? `<label for="ed-ih">Every (${word})<input id="ed-ih" name="ih" type="text" inputmode="decimal" autocomplete="off" value="${esc(d.ih ?? "")}"></label>` : ""}
        <label for="ed-im">Every (months)<input id="ed-im" name="im" type="text" inputmode="decimal" autocomplete="off" value="${esc(d.im ?? "")}"></label>
        <label for="ed-ld">Last done (date)<input id="ed-ld" name="ld" type="date" value="${esc(ldIso)}"></label>
        ${meter ? `<label for="ed-lh">Last done at (${word})<input id="ed-lh" name="lh" type="text" inputmode="decimal" autocomplete="off" value="${esc(d.lh ?? "")}"></label>` : ""}
      </div>
      <p class="hint">Typical: ${esc(s.typical)} Check the machine's manual for the real interval.</p>
      <p class="warn" id="svcWarn" hidden></p>
      <div class="row-actions"><button class="btn primary" type="submit">Save</button><button class="btn" type="button" data-action="cancel">Cancel</button></div>
    </form>`;
  }

  function attCard(u) {
    const editing = S.editing && S.editing.type === "att";
    const list = editing ? S.attDraft : (u.att || []);
    const setup = (u.v || {}).setup;
    let html = `<section class="card card-pad" style="display:grid;gap:12px">
      <div class="card-h"><h3>${C.applies(u, "BKT") ? "Buckets & attachments" : "Attachments"}</h3>
        ${!S.readOnly && !editing ? `<button class="btn small" data-action="att-edit">Edit</button>` : ""}</div>
      ${setup && C.applies(u, "BKT") ? `<div class="svc-line">Setup <b>${esc(setup === "?" ? "Not known yet" : setup)}</b></div>` : ""}
      <div class="att-list">${list.length ? list.map((a, i) => `<span class="att">${esc(a)}${editing ? `<button type="button" data-action="att-remove" data-i="${i}" aria-label="Remove ${esc(a)}">×</button>` : ""}</span>`).join("") : `<span class="muted">None listed</span>`}</div>`;
    if (editing) {
      html += `<form class="editor" data-form="att">
        <div class="inputs"><label for="ed-att">Add one${list.length >= 6 ? " (the master sheet holds 6)" : ""}<input id="ed-att" name="add" type="text" autocomplete="off" placeholder="e.g. 3 ft bucket" ${list.length >= 6 ? "disabled" : ""}></label></div>
        <div class="row-actions"><button class="btn" type="button" data-action="att-add" ${list.length >= 6 ? "disabled" : ""}>Add</button><button class="btn primary" type="submit">Save list</button><button class="btn" type="button" data-action="cancel">Cancel</button></div>
      </form>`;
    }
    return html + `</section>`;
  }

  function sectionBlock(u, sec, t) {
    const fields = sec.fields.map(([k]) => C.FIELDS[k]).filter(f => !IN_CARDS.has(f.key));
    const live = fields.filter(f => C.applies(u, f.rule));
    const show = S.showNA ? fields : live;
    if (!show.length) return "";
    const filled = live.filter(f => { const x = (u.v || {})[f.key]; return x !== undefined && x !== null && x !== "" && x !== "?"; }).length;
    const open = S.openSecs.has(sec.title) || (S.editing && S.editing.type === "field" && show.some(f => f.key === S.editing.key));
    return `<details class="sec" data-sec="${esc(sec.title)}"${open ? " open" : ""}>
      <summary><span class="grow"><h3>${esc(sec.short)}</h3><span class="fill">${filled} of ${live.length}</span></span></summary>
      ${show.map(f => `<div class="f-row${C.applies(u, f.rule) ? "" : " na"}">${fieldCell(u, f, !C.applies(u, f.rule), t)}</div>`).join("")}
    </details>`;
  }

  function fieldCell(u, f, na, t) {
    const raw = (u.v || {})[f.key];
    const unconf = (u.unconfirmed || []).includes(f.key);
    const label = `<div class="f-label">${esc(f.label)}${unconf ? `<span class="flag" title="Not confirmed yet">Check</span>` : ""}${na ? `<span class="muted">· doesn't apply</span>` : ""}</div>`;
    if (S.editing && S.editing.type === "field" && S.editing.key === f.key) return label + fieldEditor(u, f, raw, unconf);
    let shown = C.displayValue(f, raw);
    if (f.key === "owner") shown = C.personName(raw);
    let extra = "";
    if (f.type === "expiry" && raw) {
      const e = C.expiryStatus(raw, t || today());
      if (e && e.st !== "ok") extra = `<span class="pill ${e.st}">${e.st === "over" ? "Expired" : "Due soon"}</span>`;
    }
    const cls = `f-val${f.type === "pn" ? " pn" : ""}${shown ? "" : " empty"}`;
    if (S.readOnly) return label + `<div class="${cls} ro">${esc(shown || "—")}${extra}</div>`;
    return label + `<button class="${cls}" data-action="edit" data-key="${f.key}" aria-label="${esc(f.label)}: ${esc(shown || "empty")}. Edit">${esc(shown || "Add")}${extra}</button>`;
  }

  function fieldEditor(u, f, raw, unconf) {
    const id = "ed-" + f.key;
    let val = raw === undefined || raw === null ? "" : String(raw);
    if (f.key === "owner") val = C.personName(val);
    let input;
    if (f.type.startsWith("sel:")) {
      const opts = C.LISTS[f.type.slice(4)] || [];
      const all = val && !opts.includes(val) ? [val].concat(opts) : opts;
      input = `<select id="${id}" name="val"><option value="">—</option>${all.map(o => `<option${o === val ? " selected" : ""}>${esc(o)}</option>`).join("")}</select>`;
    } else if (f.type.startsWith("list:")) {
      const opts = C.LISTS[f.type.slice(5)] || [];
      input = `<input id="${id}" name="val" type="text" autocomplete="off" list="dl-${id}" value="${esc(val)}"><datalist id="dl-${id}">${opts.map(o => `<option value="${esc(o)}"></option>`).join("")}</datalist>`;
    } else if (f.type === "date" || f.type === "expiry") {
      const d = C.parseDate(val);
      input = `<input id="${id}" name="val" type="date" value="${d ? C.isoDate(d) : ""}">`;
    } else if (f.type === "num" || f.type === "money") {
      input = `<input id="${id}" name="val" type="text" inputmode="decimal" autocomplete="off" value="${esc(val)}">`;
    } else if (LONG_TEXT.has(f.key)) {
      input = `<textarea id="${id}" name="val" rows="3">${esc(val)}</textarea>`;
    } else {
      input = `<input id="${id}" name="val" type="text" autocomplete="off" value="${esc(val === "?" ? "" : val)}"${f.type === "pn" ? ' autocapitalize="characters" spellcheck="false"' : ""}>`;
    }
    return `<form class="editor" data-form="field" data-key="${f.key}">
      ${input}
      <p class="warn" id="fieldWarn" hidden></p>
      <div class="row-actions"><button class="btn primary" type="submit">Save</button><button class="btn" type="button" data-action="cancel">Cancel</button>
        ${unconf && val && val !== "?" ? `<button class="btn quiet" type="button" data-action="confirm" data-key="${f.key}">${esc(val)} is right</button>` : ""}</div>
    </form>`;
  }

  // ---------------------------------------------------------------- saving
  function toast(msg) {
    const el = $("#toast");
    el.textContent = msg;
    el.classList.add("show");
    clearTimeout(toast._t);
    toast._t = setTimeout(() => el.classList.remove("show"), 3800);
  }
  function plain(v, type) {
    if (v === null || v === undefined) return "";
    if (Array.isArray(v)) return v.join(", ");
    if (type === "date" || type === "expiry") { const d = C.parseDate(String(v)); return d ? C.usDate(d) : String(v); }
    return String(v);
  }
  function setFormBusy(form, busy) { if (form) form.querySelectorAll("button").forEach(b => { b.disabled = busy; }); }
  const canWrite = () => { if (S.readOnly) { toast("This copy can look but can't save changes."); return false; } return true; };
  const offlineNote = () => (isOffline() ? " No signal right now, so it's saved on this phone and will send on its own." : "");
  const crewNote = () => (S.me.isOwner ? "" : " It's waiting for approval.");

  // A change to one unit, with its lines for the Changes list. A unit added on this phone carries the ID of the
  // update that made it (born), so the sheet never puts the change on a different unit.
  const logLine = ch => ({
    cid: newId("C"), key: ch.key, p: ch.p || (ch.key.startsWith("svc.") || ch.key === "att" ? ch.key : "v." + ch.key),
    label: ch.label, section: ch.section, from: plain(ch.from, ch.type), to: plain(ch.to, ch.type), kind: ch.kind || ""
  });
  function queueChange(u, patch, changes) {
    if (!canWrite()) return false;
    const op = { t: "unit", unit: u.id, unitName: (patch.v && patch.v.name) || nameOf(u), patch, log: changes.map(logLine) };
    if (u.born) op.born = u.born;
    queueOp(op);
    return true;
  }
  function commit(u, patch, changes, msg) {
    if (!queueChange(u, patch, changes)) return false;
    endEdit();
    render();
    if (!S.me.isOwner) msg = (msg || "Saved.") + " It's waiting for approval.";
    toast((msg || "Saved. Approve it under Changes when you want it in the master sheet.") + offlineNote());
    return true;
  }

  function same(a, b) { return String(a === null || a === undefined ? "" : a) === String(b === null || b === undefined ? "" : b); }
  function showWarn(form, id, text) { const w = form.querySelector("#" + id); if (w) { w.textContent = text; w.hidden = !text; } }

  function saveValue(u, f, val, msg) {
    const old = (u.v || {})[f.key];
    if (same(old, val)) { endEdit(); renderDetail(); return; }
    const patch = { v: { [f.key]: val } };
    const unc = u.unconfirmed || [];
    if (unc.includes(f.key)) patch.unconfirmed = unc.filter(k => k !== f.key);
    commit(u, patch, [{ key: f.key, label: f.label, section: f.section, from: old, to: val, type: f.type }], msg);
  }

  function saveField(form) {
    const u = S.units.get(S.openId); if (!u) return;
    const f = C.FIELDS[form.dataset.key];
    let val = form.elements.val.value.trim();
    if ((f.type === "num" || f.type === "money") && val !== "") {
      const n = C.num(val.replace(/^\$/, ""));
      if (n === null) return showWarn(form, "fieldWarn", "Enter a number, like 3000.");
      val = n;
    }
    if (f.key === "name" && val === "") return showWarn(form, "fieldWarn", "Every unit needs a name.");
    saveValue(u, f, val, null);
  }

  function saveLocation(form) {
    const u = S.units.get(S.openId); if (!u) return;
    const val = form.elements.val.value.trim().replace(/\s+/g, " ");
    if (!val) return showWarn(form, "locWarn", "Type where it is, or tap Shop.");
    const shop = /\bshop\b/i.test(val);
    saveValue(u, C.FIELDS.loc, val, shop ? `${nameOf(u)} is at the shop.` : `Moved ${nameOf(u)} to ${val}.`);
  }

  function confirmField(key) {
    const u = S.units.get(S.openId); if (!u) return;
    const f = C.FIELDS[key];
    const val = (u.v || {})[key];
    const patch = { unconfirmed: (u.unconfirmed || []).filter(k => k !== key) };
    commit(u, patch, [{ key, p: "unconfirmed", label: f.label, section: f.section, from: val, to: val, type: f.type, kind: "confirm" }],
      `Marked ${f.label.toLowerCase()} as confirmed.`);
  }

  function saveHours(form) {
    const u = S.units.get(S.openId); if (!u) return;
    const r = hoursChange(u, form, "hoursWarn");
    if (!r) return;
    if (!r.changes.length) { endEdit(); renderDetail(); return; }
    commit(u, r.patch, r.changes, `Saved ${C.fmtNum(r.n)} ${C.unitWord(u)} for ${nameOf(u)}.`);
  }

  function saveSvc(form) {
    const u = S.units.get(S.openId); if (!u) return;
    const key = form.dataset.svc, s = C.SVC[key];
    const cur = (u.svc || {})[key] || {};
    const next = {};
    for (const sub of ["ih", "im", "lh"]) {
      if (!form.elements[sub]) continue;
      const raw = form.elements[sub].value.trim();
      if (raw === "") { next[sub] = ""; continue; }
      const n = C.num(raw);
      if (n === null || n < 0) return showWarn(form, "svcWarn", "Intervals and readings need to be numbers, like 500.");
      next[sub] = n;
    }
    next.ld = form.elements.ld.value || "";
    const patch = { svc: { [key]: {} } }, changes = [];
    Object.keys(next).forEach(sub => {
      if (same(cur[sub], next[sub])) return;
      patch.svc[key][sub] = next[sub];
      changes.push({ key: "svc." + key + "." + sub, label: C.SVC_SUB[sub].label, section: s.title, from: cur[sub], to: next[sub], type: sub === "ld" ? "date" : "num" });
    });
    if (!changes.length) { endEdit(); renderDetail(); return; }
    commit(u, patch, changes, `Saved ${s.short.toLowerCase()} for ${nameOf(u)}.`);
  }

  function svcDone(key) {
    const u = S.units.get(S.openId); if (!u) return;
    const s = C.SVC[key], d = (u.svc || {})[key] || {};
    const todayIso = C.isoDate(today());
    const cur = C.usesMeter(u) ? C.num((u.v || {}).cur) : null;
    const patch = { svc: { [key]: { ld: todayIso } } };
    const changes = [{ key: "svc." + key + ".ld", label: C.SVC_SUB.ld.label, section: s.title, from: d.ld, to: todayIso, type: "date" }];
    if (cur !== null) { patch.svc[key].lh = cur; changes.push({ key: "svc." + key + ".lh", label: C.SVC_SUB.lh.label, section: s.title, from: d.lh, to: cur, type: "num" }); }
    const word = C.unitWord(u);
    commit(u, patch, changes, `Logged ${s.short.toLowerCase()} as done today${cur !== null ? " at " + C.fmtNum(cur) + " " + word : ""}.`);
  }

  // Log a service from the main list: open the machine that was picked with its service checklist ready to check off.
  function logServiceFor(id) {
    if (!id || !S.units.has(id) || S.readOnly) return;
    S.svcPick = false;
    if (S.openId !== id) openUnit(id); else renderFleet();
    if (S.openId !== id) return;
    startSvcBatch();
    const card = document.querySelector("#detail .svc-card") || document.querySelector(".svc-card");
    if (card && card.scrollIntoView) card.scrollIntoView({ block: "start" });
  }
  function startSvcBatch() {
    const u = S.units.get(S.openId); if (!u || S.readOnly) return;
    const cur = C.usesMeter(u) ? C.num((u.v || {}).cur) : null;
    startEdit({ type: "svcbatch", checked: [], date: C.isoDate(today()), hrs: cur === null ? "" : String(cur), focus: false });
  }
  // Everything checked off gets the same day (and reading). A reading past the last one moves the meter up too.
  function saveSvcBatch(form) {
    const u = S.units.get(S.openId); if (!u || !S.editing || S.editing.type !== "svcbatch") return;
    const keys = [...form.querySelectorAll('input[name="svc"]:checked')].map(i => i.value).filter(k => C.SVC[k]);
    if (!keys.length) return showWarn(form, "sbWarn", "Check off at least one thing you did.");
    const date = form.elements.date.value, day = C.parseDate(date);
    if (!day) return showWarn(form, "sbWarn", "Pick the day it was done.");
    if (day > today()) return showWarn(form, "sbWarn", "That day hasn't come yet. Pick the day it was done.");
    const meter = C.usesMeter(u), word = C.unitWord(u);
    let hrs = null;
    if (meter && form.elements.hrs && form.elements.hrs.value.trim() !== "") {
      hrs = C.num(form.elements.hrs.value);
      if (hrs === null || hrs < 0) return showWarn(form, "sbWarn", `Enter the ${word === "mi" ? "miles" : "hours"} as a number, like 3000.`);
    }
    const patch = { svc: {} }, changes = [];
    keys.forEach(key => {
      const s = C.SVC[key], d = (u.svc || {})[key] || {};
      patch.svc[key] = { ld: date };
      changes.push({ key: "svc." + key + ".ld", label: C.SVC_SUB.ld.label, section: s.title, from: d.ld, to: date, type: "date" });
      if (hrs !== null) {
        patch.svc[key].lh = hrs;
        changes.push({ key: "svc." + key + ".lh", label: C.SVC_SUB.lh.label, section: s.title, from: d.lh, to: hrs, type: "num" });
      }
    });
    const cur = meter ? C.num((u.v || {}).cur) : null;
    if (hrs !== null && (cur === null || hrs > cur)) {
      const read = (u.v || {}).read, rd = C.parseDate(read);
      patch.v = { cur: hrs };
      changes.push({ key: "cur", label: C.FIELDS.cur.label, section: "HOURS", from: cur, to: hrs, type: "num" });
      if (!rd || day >= rd) { patch.v.read = date; changes.push({ key: "read", label: C.FIELDS.read.label, section: "HOURS", from: read, to: date, type: "date" }); }
    }
    const names = keys.map(k => C.SVC[k].short.toLowerCase());
    const what = names.length === 1 ? names[0] : names.slice(0, -1).join(", ") + " and " + names[names.length - 1];
    const when = date === C.isoDate(today()) ? "today" : "on " + C.usDate(day);
    commit(u, patch, changes, `Logged ${what} as done ${when}${hrs !== null ? " at " + C.fmtNum(hrs) + " " + word : ""}.`);
  }
  function svcBatchInput(form, el) {
    if (!S.editing || S.editing.type !== "svcbatch") return;
    if (el.name === "svc") S.editing.checked = [...form.querySelectorAll('input[name="svc"]:checked')].map(i => i.value);
    else if (el.name === "date") S.editing.date = el.value;
    else if (el.name === "hrs") S.editing.hrs = el.value;
    const n = S.editing.checked.length, go = form.querySelector("#sb-go");
    if (go) { go.disabled = !n; go.textContent = svcGoText(n); }
    showWarn(form, "sbWarn", "");
  }

  function saveReg(form) {
    const u = S.units.get(S.openId); if (!u) return;
    const val = form.elements.reg.value, d = C.parseDate(val);
    if (!d) return showWarn(form, "regWarn", "Pick the date the registration runs out.");
    saveValue(u, C.FIELDS.reg, val, `Registration for ${nameOf(u)} is good through ${C.usDate(d)}.`);
  }

  function saveAtt(form) {
    const u = S.units.get(S.openId); if (!u) return;
    const extra = form.elements.add && form.elements.add.value.trim();
    if (extra && S.attDraft.length < 6) S.attDraft.push(extra);
    const old = u.att || [];
    if (old.join("\u0001") === S.attDraft.join("\u0001")) { endEdit(); renderDetail(); return; }
    commit(u, { att: S.attDraft.slice() }, [{ key: "att", label: "Bucket / Attachment 1–6", section: "BUCKETS & ATTACHMENTS", from: old, to: S.attDraft.slice(), type: "list" }],
      `Saved the attachment list for ${nameOf(u)}.`);
  }

  // State inspection: saves the month it was done and the Inspection Expires date (end of that month next year),
  // which goes under Changes for the master sheet like any other detail.
  function saveInsp(form) {
    const u = S.units.get(S.openId); if (!u) return;
    const m = Number(form.elements.m.value), y = Number(form.elements.y.value);
    if (!(m >= 1 && m <= 12) || !(y >= 2000 && y <= 2100)) return showWarn(form, "inspWarn", "Pick the month and year it was inspected.");
    const done = y + "-" + String(m).padStart(2, "0");
    const exp = C.isoDate(new Date(y + 1, m, 0));
    const v = u.v || {};
    if (v.inspdone === done && same(v.insp, exp)) { endEdit(); renderDetail(); return; }
    const f = C.FIELDS.insp;
    commit(u, { v: { inspdone: done, insp: exp } }, [{ key: "insp", label: f.label, section: f.section, from: v.insp, to: exp, type: "expiry" }],
      `Saved. ${nameOf(u)} was inspected ${C.MONTHS[m - 1]} ${y} and is good through ${C.MONTHS[m - 1]} ${y + 1}.`);
  }

  // What's with a machine changes all the time, like fuel, so it stays in the app and skips the Changes list.
  function saveAttWith(form) {
    const u = S.units.get(S.openId); if (!u || !canWrite()) return;
    const picked = new Set([...form.querySelectorAll('input[name="w"]:checked')].map(i => i.value));
    const keep = (u.att || []).filter(a => picked.has(a));
    const old = attWithList(u);
    if (old !== null && old.join("\u0001") === keep.join("\u0001")) { endEdit(); renderDetail(); return; }
    queueOp(Object.assign({ t: "unit", unit: u.id, unitName: nameOf(u), log: [],
      patch: { v: { attwith: keep, attwithat: new Date().toISOString(), attwithby: S.me.name } } }, u.born ? { born: u.born } : {}));
    endEdit();
    render();
    toast((keep.length ? `With ${nameOf(u)}: ${keep.join(", ")}.` : `Marked ${nameOf(u)} as having none of its attachments.`) + offlineNote());
  }

  // Problems and fuel flags are day-to-day field notes: they live in the app and skip the Changes list.
  function saveProblem(form) {
    const u = S.units.get(S.openId); if (!u || !canWrite()) return;
    const text = form.elements.text.value.trim();
    if (!text) return showWarn(form, "probWarn", "Describe the problem so the next person knows what to look at.");
    queueOp(withBorn(u, { t: "prob", pid: newId("P"), unit: u.id, unitName: nameOf(u), text }));
    endEdit();
    render();
    toast(`Problem reported. ${nameOf(u)} shows orange in the list until it's marked fixed.` + crewNote() + offlineNote());
  }

  function markFixed(pid) {
    if (!canWrite()) return;
    queueOp({ t: "fix", pid });
    render();
    toast("Marked fixed." + crewNote() + offlineNote());
  }

  function toggleFuel() {
    const u = S.units.get(S.openId); if (!u || !canWrite()) return;
    const on = !needsFuel(u);
    queueOp(withBorn(u, { t: "fuel", unit: u.id, needs: on }));
    render();
    toast((on ? `Flagged ${nameOf(u)} as needing fuel.` : `Marked ${nameOf(u)} as fueled.`) + crewNote() + offlineNote());
  }

  function setApproval(ids, approved) {
    if (!S.me.isOwner || !ids.length) return false;
    queueOp({ t: "approve", cids: ids, val: approved ? "Approved" : "" });
    render();
    return true;
  }

  function approveAll() {
    const ids = S.changes.filter(c => changeState(c) === "waiting").map(c => c.id);
    if (!ids.length) return;
    setApproval(ids, true);
    toast(`Approved ${plural(ids.length, "change")}. They're on the Approved tab, ready to send to the master sheet.`);
  }

  // Declining a change that was sent in by mistake: it never goes to the master sheet, and if it's still the
  // newest change to that field, the field goes back to what it was before.
  const findChange = id => S.changes.find(c => c.id === id) || null;
  function fieldNow(u, key) {
    if (key === "att") return (u.att || []).join(", ");
    if (key.startsWith("svc.")) { const p = key.split("."); return plain(((u.svc || {})[p[1]] || {})[p[2]], p[2] === "ld" ? "date" : "num"); }
    const f = C.FIELDS[key];
    return plain((u.v || {})[key], f ? f.type : "text");
  }
  // The patch that puts a field back to a value as the Changes list shows it (dates as MM/DD/YYYY, lists joined).
  function fieldPatch(key, val) {
    val = val === null || val === undefined ? "" : String(val);
    const day = s => { const d = C.parseDate(s); return d ? C.isoDate(d) : s; };
    const number = s => { const x = C.num(s.replace(/^\$/, "")); return x === null ? s : x; };
    if (key === "att") return { att: val ? val.split(", ").map(s => s.trim()).filter(Boolean) : [] };
    if (key.startsWith("svc.")) {
      const p = key.split(".");
      if (!C.SVC[p[1]] || !C.SVC_SUB[p[2]]) return null;
      return { svc: { [p[1]]: { [p[2]]: val === "" ? "" : p[2] === "ld" ? day(val) : number(val) } } };
    }
    const f = C.FIELDS[key];
    if (!f) return null;
    let x = val;
    if (val !== "" && (f.type === "num" || f.type === "money")) x = number(val);
    else if (val !== "" && (f.type === "date" || f.type === "expiry")) x = day(val);
    const patch = { v: { [key]: x } };
    if (key === "insp") { const d = C.parseDate(val); patch.v.inspdone = d ? (d.getFullYear() - 1) + "-" + String(d.getMonth() + 1).padStart(2, "0") : ""; }
    return patch;
  }
  // Set the field to `val` if it still shows `expect` and no newer change to it is standing.
  function fieldBack(c, val, expect) {
    if (!c || c.note === "Confirmed" || !c.key) return null;
    const u = S.units.get(c.unit);
    if (!u) return null;
    const newer = S.changes.some(x => x.id !== c.id && x.unit === c.unit && x.key === c.key && String(x.at) > String(c.at) && !["stale", "declined"].includes(changeState(x)));
    if (newer || fieldNow(u, c.key) !== String(expect === null || expect === undefined ? "" : expect)) return null;
    const patch = fieldPatch(c.key, val);
    return patch ? Object.assign({ t: "unit", unit: u.id, unitName: nameOf(u), patch, log: [] }, u.born ? { born: u.born } : {}) : null;
  }

  // A coworker's fuel flag or problem: declining it undoes it (the flag goes back, the problem report comes off,
  // a problem they marked fixed opens again); undoing the decline puts it back.
  function crewUndo(c, undo) {
    const key = String(c.key || "");
    const u = S.units.get(c.unit);
    if (key === "fuel") {
      const newer = S.changes.some(x => x.id !== c.id && x.unit === c.unit && x.key === "fuel" && String(x.at) > String(c.at) && !["stale", "declined"].includes(changeState(x)));
      const want = (undo ? c.from : c.to) === "Yes";
      if (!u || newer || needsFuel(u) !== want) return null;
      return withBorn(u, { t: "fuel", unit: u.id, needs: !want });
    }
    const pid = key.slice(key.indexOf(":") + 1);
    const p = S.problems.find(x => x.id === pid);
    if (!p) return null;
    if (key.startsWith("prob:")) return undo ? (p.status === "declined" ? { t: "probx", pid, val: "Open" } : null) : (p.status !== "declined" ? { t: "probx", pid, val: "Declined" } : null);
    if (key.startsWith("fix:")) return undo ? (p.status === "open" ? { t: "fix", pid } : null) : (p.status === "fixed" ? { t: "probx", pid, val: "Open" } : null);
    return null;
  }
  // The New unit line of a unit a coworker added: declining it takes the whole unit off the app.
  const crewNewUnit = c => c.key === "newunit" && !!c.by && c.by !== S.me.name;
  function declineChange(id) {
    const c = findChange(id);
    if (!S.me.isOwner || !c || !["waiting", "approved"].includes(changeState(c))) return;
    if (crewNewUnit(c)) return declineNewUnit(S.units.get(c.unit) || { id: c.unit, v: { name: c.unitName || c.to } });
    const crewItem = !isMasterChange(c);
    const back = crewItem ? crewUndo(c, false) : fieldBack(c, c.from, c.to);
    queueOp({ t: "approve", cids: [id], val: "Declined" });
    if (back) queueOp(back);
    render();
    const u = S.units.get(c.unit), shown = fmtChangeVal(c, c.from), name = u ? nameOf(u) : c.unit;
    if (crewItem) {
      const what = c.key === "fuel" ? (c.to === "Yes" ? `The fuel flag on ${name} is off.` : `${name} is flagged as needing fuel again.`)
        : c.key.startsWith("prob:") ? `That problem report is off ${name}.` : `That problem on ${name} is open again.`;
      toast("Declined. " + (back ? what : "Nothing else to undo."));
      return;
    }
    toast(back ? `Declined. ${c.label || "That field"} on ${name} is back to ${shown || "empty"}.` : "Declined. It won't go to the master sheet.");
  }
  function undoDecline(id) {
    const c = findChange(id);
    if (!S.me.isOwner || !c || changeState(c) !== "declined") return;
    if (crewNewUnit(c)) {   // the unit comes back, waiting again, with what was filled in for it
      queueOp({ t: "approve", cids: [id].concat(unitLines(c.unit, ["declined"]).filter(x => x !== id)), val: "" });
      render();
      toast(`Back to waiting for approval. ${[c.unit, c.unitName].filter(Boolean).join(" ")} is back on the app for you and ${firstName(c.by)}.` + offlineNote());
      return;
    }
    queueOp({ t: "approve", cids: [id], val: "" });
    const again = isMasterChange(c) ? fieldBack(c, c.to, c.from) : crewUndo(c, true);   // decline had undone it: put it back
    if (again) queueOp(again);
    render();
    toast("Back to waiting for approval.");
  }
  function undoApproval(ids) {
    if (!setApproval(ids, false)) return;
    toast(ids.length === 1 ? "Moved back to Waiting under Changes." : `Moved ${ids.length} changes back to Waiting under Changes.`);
  }

  // ---------------------------------------------------------------- sending approved changes to the master sheet
  // The master sheet has its own small link (its own Apps Script); the app sends it each approved field's newest
  // value, then tells your sheet which changes went in.
  function masterName(v) {
    const ini = (D.config && D.config.initials) || {};
    const keys = Object.keys(ini).filter(k => ini[k] === v);
    return keys.find(k => k.includes(" – ")) || keys[0] || v;
  }
  function masterItem(g) {
    const c = g.latest, key = c.key || "", f = C.FIELDS[key];
    if (key === "newunit") {   // a row of its own on the master sheet, copied from one like it
      const u = S.units.get(c.unit) || {}, at = new Date(c.at);
      return { ids: g.items.map(x => x.id), unit: c.unit, key, type: "newunit", value: String(((u.v || {}).name) || c.to || c.unit),
        category: C.CATS[u.code] || "", template: u.tpl || "", by: c.by || S.me.name, at: c.at, day: isNaN(at) ? "" : C.isoDate(at) };
    }
    let type = "text", value = c.to === null || c.to === undefined ? "" : String(c.to);
    if (key === "att") { type = "list"; value = value ? value.split(", ").map(s => s.trim()).filter(Boolean) : []; }
    else if (key.startsWith("svc.")) type = key.split(".")[2] === "ld" ? "date" : "num";
    else if (f && (f.type === "num" || f.type === "money")) type = "num";
    else if (f && (f.type === "date" || f.type === "expiry")) type = "date";
    if (type === "num" && value !== "") { const x = C.num(value.replace(/^\$/, "")); if (x !== null) value = x; }
    if (type === "date" && value !== "") { const d = C.parseDate(value); if (d) value = C.isoDate(d); }
    if (key === "owner") value = masterName(value);
    const at = new Date(c.at);
    return { ids: g.items.map(x => x.id), unit: c.unit, key, section: c.section, label: c.label, type, value,
      by: c.by || S.me.name, at: c.at, day: isNaN(at) ? "" : C.isoDate(at), confirm: c.note === "Confirmed" };
  }

  async function sendToMaster() {
    const cfg = D.config || {};
    if (S.sendState === "busy") return;
    if (!cfg.masterUrl || !cfg.masterKey) { toast("The master sheet isn't linked to the app yet."); return; }
    if (isOffline()) { toast("No signal right now. Sending to the master sheet needs service."); return; }
    const groups = approvedGroups();
    if (!groups.length) return;
    clearTimeout(S.sendTimer);
    if (S.sendState !== "confirm") {
      S.sendState = "confirm";
      renderApproved();
      S.sendTimer = setTimeout(() => { if (S.sendState === "confirm") { S.sendState = null; if (S.tab === "approved") renderApproved(); } }, 8000);
      return;
    }
    S.sendState = "busy";
    renderApproved();
    let res = null, fail = "";
    try { res = await M.post(cfg.masterUrl, { key: cfg.masterKey, by: S.me.name, app: VERSION, changes: groups.map(masterItem) }, 150000); }
    catch (e) { fail = e && e.server ? "The master sheet had a problem: " + e.message : "Couldn't reach the master sheet. Check your signal and try again."; }
    S.sendState = null;
    if (!fail && (!res || res.ok !== true)) {
      fail = res && res.error === "bad_key" ? "The master sheet's code doesn't match the one on your sheet's Settings tab."
        : res && res.error === "busy" ? "The master sheet is busy. Try again in a minute."
        : "The master sheet had a problem" + (res && res.message ? ": " + res.message : "") + ". Nothing was marked as sent.";
    }
    if (fail) { render(); toast(fail); return; }
    const copied = (Array.isArray(res.copied) ? res.copied : []).filter(id => typeof id === "string" && findChange(id));
    const skips = {};
    (Array.isArray(res.skipped) ? res.skipped : []).forEach(s => (s && Array.isArray(s.ids) ? s.ids : []).forEach(id => { skips[id] = String(s.why || "It couldn't go in."); }));
    S.sendSkips = skips;
    lsSet("skips", skips);
    if (copied.length) queueOp({ t: "copied", cids: copied });
    render();
    const left = Object.keys(skips).length;
    toast(copied.length
      ? `Done. ${plural(copied.length, "change")} went into the master sheet.` + (left ? ` ${left} couldn't; the reason is on each one.` : "")
      : left ? "None of them could go in. The reason is on each one." : "Nothing was sent.");
  }

  // ---------------------------------------------------------------- the phone's Back button
  // Back steps back through what you did in the app, like any phone app: it closes an open editor, then goes
  // from a unit back to the list, then back through the tabs you were on. On the main list it does nothing,
  // so Back never takes you out of the app; the home button does.
  // Each screen is a step in the browser's history. Phones only let a web app hold the Back button with a step
  // that was added right after a tap (one step per tap), so the step under the main list is put back after your
  // next tap, and only when that tap didn't already add a step of its own.
  const NAV = { on: false, atBase: true, pushed: false, ignore: 0, rootW: null };
  const TABS = ["fleet", "due", "changes", "approved", "me"];
  // A screen: the tab, the open unit (or the Add form), and the Overdue / Problems / … filter. The quick
  // buttons on a unit get their own step too (qa), so Back closes them.
  const screenNow = extra => Object.assign({ ml: 1, tab: S.tab, openId: S.openId || null, add: S.adding || null, st: S.st }, extra || {});
  // A code set up with a Home screen (the Crew tab) opens on that machine instead of the main list, and Back
  // stays put there the way it does on the main list. Every other machine is a tap away under All units.
  const homeId = () => (S.me.home && S.units && S.units.has(S.me.home) ? S.me.home : null);

  function navStart() {
    if (NAV.on) return;
    NAV.on = true;
    try { history.scrollRestoration = "manual"; } catch (e) { /* older browsers */ }
    try { history.replaceState({ ml: 1, base: 1, tab: "fleet", openId: homeId() }, ""); } catch (e) { /* fine */ }
    NAV.atBase = true;
    const tapped = () => { NAV.pushed = false; setTimeout(navArm, 0); };
    document.addEventListener("click", tapped, true);
    document.addEventListener("keydown", tapped, true);
    window.addEventListener("popstate", onBack);
    rootWatch();
  }
  // On the bottom step after a tap that didn't move anywhere: add a step for this screen, so Back has one to take.
  function navArm() {
    if (!NAV.on || !NAV.atBase || NAV.pushed || S.phase !== "app") return;
    try { history.pushState(screenNow(Object.assign({ arm: 1 }, S.editing ? { ed: 1 } : null)), ""); NAV.atBase = false; } catch (e) { /* fine */ }
  }
  // Moving to a new screen: remember how far down the old one was scrolled, then add a step for the new one.
  // Leaving an open editor reuses its step, so Back doesn't stop on a screen that looks the same.
  function navPush(extra) {
    if (!NAV.on) return;
    NAV.pushed = true;
    try {
      const cur = history.state;
      // Leaving an open editor or the quick buttons reuses their step, so Back doesn't stop on a screen that looks the same.
      if (cur && cur.ml && (cur.ed || cur.qa) && !(extra && (extra.ed || extra.qa))) { history.replaceState(screenNow(extra), ""); return; }
      if (cur && cur.ml) history.replaceState(Object.assign({}, cur, { y: window.scrollY }), "");
      history.pushState(screenNow(extra), "");
      NAV.atBase = false;
    } catch (e) { /* fine */ }
  }
  // What the Back button does, for the on-screen back buttons too.
  function goBackOne() {
    const st = history.state;
    if (!NAV.on || !st || !st.ml || st.base) return false;
    if (S.editing) { S.editing = null; S.attDraft = null; }
    history.go(st.ed ? -2 : -1);
    return true;
  }
  function onBack(e) {
    if (NAV.ignore > 0) { NAV.ignore--; return; }   // our own step back after an editor closed
    const st = e.state && e.state.ml ? e.state : null;
    if (!st) return;
    NAV.atBase = !!st.base;   // on the bottom step, the next tap adds a step back on top of it
    const hadEditor = !!S.editing;
    if (S.editing && !st.ed) { S.editing = null; S.attDraft = null; }   // Back closes an editor without saving, like Cancel
    const tab = TABS.includes(st.tab) && !(st.tab === "approved" && !S.me.isOwner) ? st.tab : "fleet";
    const id = st.base ? homeId() : st.openId && S.units.has(st.openId) ? st.openId : null;   // the bottom step is the home screen
    const filter = typeof st.st === "string" && st.st ? st.st : "all";
    const add = !id && st.add ? st.add : null;
    const qa = st.qa && S.units.has(st.qa) ? st.qa : null;
    const moved = tab !== S.tab || id !== (S.openId || null) || filter !== S.st || add !== (S.adding || null) || qa !== (S.quick ? S.quick.id : null);
    if (!moved) { if (hadEditor) renderDetail(); rootWatch(); return; }
    S.tab = tab; lsSet("tab", tab);
    S.openId = id;
    S.st = filter;
    S.adding = add;
    S.quick = qa ? { id: qa, mode: null, draft: null } : null;
    S.confirmReset = false;
    render();
    window.scrollTo(0, typeof st.y === "number" ? st.y : 0);
    const pl = document.querySelector(".pane-list"); if (pl && !id) pl.scrollTop = 0;
    rootWatch();
  }
  // Closing an editor with Save or Cancel takes its step back off, so the next Back goes to the list.
  function endEdit() {
    S.editing = null; S.attDraft = null;
    if (NAV.on && history.state && history.state.ml && history.state.ed) { NAV.ignore++; history.back(); }
  }
  // On the main list, Chrome on Android also lets the app swallow a Back press outright.
  function rootWatch() {
    // Only the plain main list holds Back. With a filter, the quick buttons or the Add form showing, Back has a step to take.
    const atRoot = NAV.on && S.phase === "app" && S.tab === "fleet" && (S.openId || null) === homeId() && !S.editing && !S.adding && !S.quick && S.st === "all";
    if (atRoot && !NAV.rootW && typeof window.CloseWatcher === "function") {
      try {
        const w = new window.CloseWatcher();
        w.addEventListener("cancel", ev => { if (ev.cancelable) ev.preventDefault(); });
        w.addEventListener("close", () => { if (NAV.rootW === w) NAV.rootW = null; setTimeout(rootWatch, 0); });
        NAV.rootW = w;
      } catch (err) { NAV.rootW = null; }
    } else if (!atRoot && NAV.rootW) {
      const w = NAV.rootW;
      NAV.rootW = null;
      try { w.destroy(); } catch (err) { /* already gone */ }
    }
  }

  // ---------------------------------------------------------------- navigation
  function setTab(t) {
    if (!TABS.includes(t) || (t === "approved" && !S.me.isOwner)) t = "fleet";
    const home = t === "fleet" ? homeId() : null;   // with a Home screen, Fleet goes back to that machine
    if (t === S.tab && (home ? S.openId === home && !S.adding : !(S.openId || S.adding) || window.innerWidth >= 980)) { window.scrollTo(0, 0); return; }   // already there
    S.editing = null; S.attDraft = null; S.quick = null;
    if (window.innerWidth < 980 || home) S.adding = null;
    S.tab = t; lsSet("tab", t);
    S.confirmReset = false;
    if (S.sendState === "confirm") S.sendState = null;
    if (window.innerWidth < 980 && S.openId) closeUnit(true);
    if (home) S.openId = home;
    navPush();
    render();
    window.scrollTo(0, 0);
    const pl = document.querySelector(".pane-list"); if (pl) pl.scrollTop = 0;
    rootWatch();
  }
  function openUnit(id) {
    if (!S.units.has(id) || id === S.openId) return;
    if (!S.openId && !S.adding) S.listScroll = window.scrollY;
    S.editing = null; S.attDraft = null; S.quick = null; S.adding = null;
    S.openId = id;
    navPush();
    render();
    if (window.innerWidth < 980) window.scrollTo(0, 0);
    else { const d = $("#detail"); if (d) d.scrollTop = 0; }
    rootWatch();
  }
  function closeUnit(silent) {
    S.openId = null; S.editing = null; S.attDraft = null; S.adding = null;
    if (silent) return;
    render();
    window.scrollTo(0, S.listScroll || 0);
    rootWatch();
  }
  // From the home screen (a code that opens on its own machine): the main list, as a step that Back comes home from.
  function showAllUnits() {
    closeUnit(true);
    S.quick = null;
    navPush();
    render();
    window.scrollTo(0, 0);
    const pl = document.querySelector(".pane-list"); if (pl) pl.scrollTop = 0;
    rootWatch();
  }
  function startEdit(obj) {
    if (S.readOnly) return;
    const fresh = !S.editing;
    S.editing = Object.assign({ focus: true }, obj);
    if (fresh) navPush({ ed: 1 });
    renderDetail();
    rootWatch();
  }

  // ---------------------------------------------------------------- events
  document.addEventListener("click", e => {
    if (L.open) {
      const p = e.target.closest("[data-pin],[data-pin-act]");
      if (!p) return;
      if (p.dataset.pin) return pinKey(p.dataset.pin);
      const a = p.dataset.pinAct;
      if (a === "forgot") { L.mode = "forgot"; return renderLock(); }
      if (a === "back") { L.mode = "unlock"; L.msg = ""; L.bad = false; return renderLock(); }
      if (a === "skip") { closeLock(); toast("No PIN on this phone. You can set one under the person button."); return; }
      if (a === "cancel") { if (L.pin && L.mode !== "unlock") { closeLock(); return; } closeLock(); return; }
      return;
    }
    // With a unit's quick buttons open, a tap anywhere else just closes them (like Back).
    if (S.quick && !(e.target.closest && e.target.closest("#qa"))) { e.preventDefault(); closeQuick(); return; }
    const t = e.target.closest("[data-tab],[data-open],[data-cat],[data-st],[data-chf],[data-action]");
    if (!t) return;
    if (t.dataset.tab) {
      // The person button opens and closes the You screen; closing it goes back where you were.
      if (t.dataset.tab === "me" && S.tab === "me") { if (!goBackOne()) setTab("fleet"); return; }
      return setTab(t.dataset.tab);
    }
    if (t.dataset.open) return openUnit(t.dataset.open);
    if (t.dataset.cat) { if (TD.on) return; S.cat = t.dataset.cat; S.quick = null; lsSet("cat", S.cat); return renderFleet(); }
    if (t.dataset.st) return setSt(t.dataset.st);
    if (t.dataset.chf) { S.chFilter = t.dataset.chf; return renderChanges(); }
    const a = t.dataset.action;
    if (a === "close") {   // "All units" works like Back. On the home screen it opens the main list, and Back comes home.
      const st = history.state;
      if (homeId() && S.openId === homeId() && (!st || !st.ml || st.base || st.arm)) return showAllUnits();
      if (NAV.on && st && st.ml && !st.base && st.openId === S.openId && goBackOne()) return;
      return closeUnit();
    }
    if (a === "clear-filters") {
      S.q = ""; S.cat = "all"; S.quick = null; $("#q").value = ""; lsSet("cat", "all");
      if (S.st !== "all") return setSt("all");
      return renderFleet();
    }
    if (a === "add-machine") return openAdd(true);
    if (a === "log-service") {
      S.svcPick = !S.svcPick; renderFleet();
      if (S.svcPick) { const sel = $("#svcPickSel"); sel.value = ""; sel.focus(); }
      return;
    }
    if (a === "add-unit") return openAdd(false, t.dataset.g);
    if (a === "add-cancel") return cancelAdd();
    if (a === "nu-approve") return approveNewUnit();
    if (a === "nu-decline") return declineNewUnit(S.units.get(S.openId));
    if (a === "qa-close") return closeQuick();
    if (a === "qa-loc") return quickMode("loc");
    if (a === "qa-hours") return quickMode("hours");
    if (a === "qa-fuel") return quickFuel();
    if (a === "qa-loc-pick") { const inp = $("#qa-loc-in"); if (inp) { inp.value = t.dataset.val; inp.focus(); } return; }
    if (a === "hrs-plus") return hoursPlus(t.dataset.for);
    if (a === "edit") return startEdit({ type: "field", key: t.dataset.key });
    if (a === "hours") { const u = S.units.get(S.openId); return startEdit({ type: "hours", focus: !!u && u.g === "TRK", draft: null }); }
    if (a === "loc") return startEdit({ type: "loc" });
    if (a === "attwith") return startEdit({ type: "attwith", focus: false });
    if (a === "insp") return startEdit({ type: "insp", focus: false });
    if (a === "loc-pick") { const inp = $("#ed-loc"); if (inp) { inp.value = t.dataset.val; inp.focus(); } return; }
    if (a === "problem") return startEdit({ type: "problem" });
    if (a === "prob-fixed") return markFixed(t.dataset.id);
    if (a === "fuel") return toggleFuel();
    if (a === "svc-edit") return startEdit({ type: "svc", svc: t.dataset.svc });
    if (a === "svc-done") return svcDone(t.dataset.svc);
    if (a === "svc-batch") return startSvcBatch();
    if (a === "reg") return startEdit({ type: "reg" });
    if (a === "att-edit") { const u = S.units.get(S.openId); S.attDraft = (u && u.att ? u.att.slice() : []); return startEdit({ type: "att" }); }
    if (a === "att-remove") { S.attDraft.splice(Number(t.dataset.i), 1); S.editing.focus = false; return renderDetail(); }
    if (a === "att-add") {
      const inp = $("#ed-att"); const val = inp && inp.value.trim();
      if (val && S.attDraft.length < 6) S.attDraft.push(val);
      S.editing.focus = true; renderDetail(); return;
    }
    if (a === "confirm") return confirmField(t.dataset.key);
    if (a === "cancel") { endEdit(); renderDetail(); if (S.detailStale) render(); rootWatch(); return; }
    if (a === "approve") { if (setApproval([t.dataset.id], true)) toast("Approved. It's on the Approved tab, ready to send to the master sheet."); return; }
    if (a === "unapprove") return undoApproval([t.dataset.id]);
    if (a === "approve-all") return approveAll();
    if (a === "decline") return declineChange(t.dataset.id);
    if (a === "undecline") return undoDecline(t.dataset.id);
    if (a === "ap-undo") return undoApproval(String(t.dataset.ids || "").split(" ").filter(Boolean));
    if (a === "send-master") return sendToMaster();
    if (a === "sync-now") { if (navigator.onLine === false) { toast("No signal right now. Everything's saved on this phone and will send by itself."); return; } toast("Syncing…"); return sync({ full: true, user: true }); }
    if (a === "lock-now") return openLock("unlock");
    if (a === "pin-change") return openLock("change");
    if (a === "pin-set") return openLock("new");
    if (a === "backup") return downloadBackup();
    if (a === "reset") return resetPhone();
    if (a === "check-update") { toast("Checking for an app update…"); return checkForUpdate(true); }
    if (a === "remind-on") return reminderOn();
    if (a === "remind-off") return reminderOff();
    if (a === "remind-test") return reminderTest();
    if (a === "reload-app") return location.reload();
    if (a === "setup-anyway") { S.phase = "setup"; S.storageError = true; return render(); }
    if (a === "use-saved") return useSavedCode();
    if (a === "install") {
      const ev = S.installEvt;
      if (!ev) return;
      S.installEvt = null;
      ev.prompt();
      if (ev.userChoice) ev.userChoice.then(() => render()).catch(() => { /* closed */ });
      return;
    }
    if (a === "tip-close") { S.tipClosed = true; lsSet("tipDone", true); return renderFleet(); }
  });
  document.addEventListener("submit", e => {
    e.preventDefault();
    const f = e.target;
    if (f.dataset.form === "setup") return doSetup(f);
    if (f.dataset.form === "forgot") return forgotPin(f);
    if (f.dataset.form === "newkey") return saveNewKey(f);
    if (L.open) return;
    if (f.dataset.form === "field") return saveField(f);
    if (f.dataset.form === "hours") return saveHours(f);
    if (f.dataset.form === "add") return saveAdd(f);
    if (f.dataset.form === "qa-loc") return quickLoc(f);
    if (f.dataset.form === "qa-hours") return quickHours(f);
    if (f.dataset.form === "loc") return saveLocation(f);
    if (f.dataset.form === "problem") return saveProblem(f);
    if (f.dataset.form === "svc") return saveSvc(f);
    if (f.dataset.form === "att") return saveAtt(f);
    if (f.dataset.form === "attwith") return saveAttWith(f);
    if (f.dataset.form === "insp") return saveInsp(f);
    if (f.dataset.form === "svcbatch") return saveSvcBatch(f);
    if (f.dataset.form === "reg") return saveReg(f);
  });
  document.addEventListener("change", e => {
    if (e.target.id === "svcPickSel") return logServiceFor(e.target.value);
    if (e.target.form && e.target.form.dataset.form === "svcbatch") return svcBatchInput(e.target.form, e.target);
    if (e.target.id === "showNA") { S.showNA = e.target.checked; lsSet("showNA", S.showNA); renderDetail(); }
    if (e.target.id === "lockAfter" && L.pin) {
      L.pin = Object.assign({}, L.pin, { after: Number(e.target.value) });
      M.set("pin", L.pin).catch(() => { /* try again next change */ });
      lsSet("pin", L.pin);
      lsSet("seenAt", Date.now());
      toast(L.pin.after < 0 ? "The app won't ask for your PIN." : L.pin.after === 0 ? "The app asks for your PIN every time you open it." : "Saved.");
      renderMe();
    }
  });
  // Setup codes: capitals and dashes as you type. A typed reading moves the meter above it.
  document.addEventListener("input", e => {
    const i = e.target;
    if (i.name === "hrs" && i.dataset && i.dataset.for) { hoursDraft(i.dataset.for, C.num(i.value), true); return; }
    if (i.form && i.form.dataset && i.form.dataset.form === "add") { addLive(i.form, i.name); return; }
    if (i.form && i.form.dataset && i.form.dataset.form === "svcbatch") { svcBatchInput(i.form, i); return; }
    if (!i.classList || !i.classList.contains("code-input")) return;
    const raw = normKey(i.value).slice(0, 12);
    const pretty = raw.replace(/(.{4})(?=.)/g, "$1-");
    if (i.value !== pretty) i.value = pretty;
  });
  document.addEventListener("keydown", e => {
    if (L.open && L.mode !== "forgot") {
      if (/^[0-9]$/.test(e.key)) { e.preventDefault(); pinKey(e.key); }
      else if (e.key === "Backspace") { e.preventDefault(); pinKey("del"); }
      return;
    }
    if (e.key === "Escape" && S.editing) { endEdit(); renderDetail(); }
    else if (e.key === "Escape" && S.quick) closeQuick();
    if (e.key === "Enter" && e.target.id === "ed-att") { e.preventDefault(); const val = e.target.value.trim(); if (val && S.attDraft.length < 6) { S.attDraft.push(val); S.editing.focus = true; renderDetail(); } }
  });
  document.addEventListener("toggle", e => {
    const d = e.target;
    if (!(d instanceof HTMLDetailsElement) || !d.dataset.sec) return;
    if (d.open) S.openSecs.add(d.dataset.sec); else S.openSecs.delete(d.dataset.sec);
    lsSet("openSecs", [...S.openSecs]);
  }, true);
  $("#q").addEventListener("input", e => { S.q = e.target.value; S.quick = null; renderFleet(); });

  // for the local test harness only
  window.__ML = { S, D, L, NAV, sync, reloadFromDb, approvedGroups, changeState, guessGroup };
  init();
})();
