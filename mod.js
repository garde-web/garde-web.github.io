// Moderation: suspensions and bans, reports of shared recipes, and the activity log.
// Markup is in staff-sanctions.html, staff-reports.html, staff-audit.html and sanctioned.html.
import { collection, doc, addDoc, setDoc, deleteDoc, getDocs, onSnapshot, query, orderBy, limit } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";

const DAY = 864e5;
export const DURATIONS = [[1, "1 day"], [3, "3 days"], [7, "7 days"], [14, "14 days"], [30, "30 days"], [0, "Permanent"]];
export const sanctionActive = s => !!s && (s.type === "ban" || s.type === "suspend") && (s.until === 0 || s.until > Date.now());
const fmt = ms => ms ? new Date(ms).toLocaleString([], { dateStyle: "medium", timeStyle: "short" }) : "";
const fmtTs = ts => ts && ts.toDate ? fmt(ts.toDate().getTime()) : "just now";
export const endsText = s => s.until === 0 ? "Permanent" : sanctionActive(s) ? "Until " + fmt(s.until) : "Ended " + fmt(s.until);
const csvCell = v => { v = String(v == null ? "" : v); return /[",\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v; };

export function mountMod(ctx) {
  const { db, app, $, toast, show, fill } = ctx, me = () => ctx.user, audit = (a, t, d) => { try { ctx.audit && ctx.audit(a, t, d); } catch (e) {} };
  const myName = () => me().displayName || me().email || "Garde staff";
  const clean = s => String(s || "").replace(/\s+/g, " ").trim();

  // ---- Actions (also used by the Members tab) ----
  // target = { id, name, email, isStaff, isAdmin }.  Returns "" on success or a message to show.
  const why = target => {
    if (!ctx.canStrict("ban")) return "You don't have permission to suspend or ban accounts.";
    if (!target.id || target.id.length < 10) return "That doesn't look like a full account ID.";
    if (target.id === me().uid) return "You can't suspend or ban yourself.";
    if (target.isAdmin) return "Admins can't be suspended or banned.";
    if (target.isStaff && !ctx.isAdmin) return "Only an admin can act on a staff member.";
    return "";
  };
  async function punish(target, type, days, reason) {
    const bad = why(target); if (bad) { toast(bad); return false; }
    reason = clean(reason).slice(0, 600);
    if (reason.length < 10) { toast("Write a reason (at least 10 characters). The person will see it."); return false; }
    if (type !== "ban" && type !== "suspend") return false;
    days = +days || 0;
    if (type === "suspend" && days <= 0) { toast("Pick how long the suspension lasts."); return false; }
    const now = Date.now(), until = days > 0 ? now + days * DAY : 0;
    const rec = { type, reason, by: me().uid, byName: myName(), at: now, until, name: target.name || "", email: target.email || "" };
    try {
      await setDoc(doc(db, "sanctions", target.id), rec);
      await addDoc(collection(db, "sanctions", target.id, "log"), { type, reason, by: me().uid, byName: myName(), at: now, until });
    } catch (e) { toast("Couldn't save that. Check that your Firestore rules are published and you have the Ban permission."); return false; }
    audit(type === "ban" ? "banned" : "suspended", target.name || target.id, (days ? days + " day(s)" : "permanent") + ": " + reason.slice(0, 140));
    toast(type === "ban" ? "Account banned" : "Account suspended");
    return true;
  }
  async function lift(id, name, note = "") {
    if (!ctx.canStrict("ban")) { toast("You don't have permission to do that."); return false; }
    try {
      await addDoc(collection(db, "sanctions", id, "log"), { type: "lift", reason: clean(note).slice(0, 300), by: me().uid, byName: myName(), at: Date.now(), until: 0 });
      await deleteDoc(doc(db, "sanctions", id));
    } catch (e) { toast("Couldn't lift that. Check your Firestore rules."); return false; }
    audit("lifted the restriction on", name || id); toast("Restriction lifted"); return true;
  }
  const history = async (id, el) => {
    el.innerHTML = '<p class="meta">Loading…</p>';
    try {
      const s = await getDocs(query(collection(db, "sanctions", id, "log"), orderBy("at", "desc"), limit(30)));
      const L = { suspend: "Suspended", ban: "Banned", lift: "Restriction lifted" };
      await fill(el, "staff-sanctions#history", { log: s.docs.map(d => d.data()).map(x => ({ when: fmt(x.at), label: L[x.type] || x.type, by: x.byName || "staff", until: x.type === "lift" ? "" : x.until === 0 ? "permanent" : "ends " + fmt(x.until), reason: x.reason || "" })) });
    } catch (e) { el.innerHTML = '<p class="meta">Couldn\'t load the history.</p>'; }
  };

  // ---- The suspend / ban form (a panel that opens in place) ----
  async function openForm(target, host, type = "suspend", done) {
    const bad = why(target); if (bad) return toast(bad);
    const state = { type, days: type === "ban" ? 0 : 7 };
    const draw = async () => {
      const durs = DURATIONS.filter(([v]) => state.type === "ban" || v > 0).map(([v, label]) => ({ v, label, on: v === state.days }));
      await fill(host, "staff-sanctions#form", { name: target.name || target.id, email: target.email || "", suspend: state.type === "suspend", ban: state.type === "ban", durs, by: myName() });
      const val = () => clean($("#srs").value);
      const preview = () => {
        const d = +$("#sdur").value, endTxt = state.type === "ban" && d === 0 ? "permanently" : "until " + fmt(Date.now() + d * DAY);
        $("#spv").textContent = `"Your account has been ${state.type === "ban" ? "banned" : "suspended"} ${endTxt} by ${myName()}. Reason: ${val() || "…"}"`;
      };
      app.querySelectorAll('input[name="sty"]').forEach(r => r.onchange = () => { state.type = r.value; state.days = r.value === "ban" ? 0 : 7; const keep = $("#srs").value; draw().then(() => { $("#srs").value = keep; preview(); }); });
      $("#sdur").onchange = () => { state.days = +$("#sdur").value; preview(); };
      $("#srs").oninput = preview; preview();
      $("#sno").onclick = () => { host.innerHTML = ""; };
      $("#sgo").onclick = async () => {
        const b = $("#sgo"); b.disabled = true;
        const ok = await punish(target, state.type, +$("#sdur").value, $("#srs").value);
        if (ok) { host.innerHTML = ""; done && done(); } else b.disabled = false;
      };
      host.scrollIntoView && host.scrollIntoView({ behavior: "smooth", block: "center" });
    };
    await draw();
  }

  // ---- Staff > Sanctions ----
  async function sanctions(tabs) {
    if (!ctx.canStrict("ban")) { await show("staff#denied"); return; }
    let all = [], f = "active", q = "";
    const F = [["active", "Active"], ["expired", "Expired"], ["all", "All"]];
    if (!(await show("staff-sanctions", { tabs, filters: F.map(([k, label]) => ({ k, label, on: k === f })) }))) return;
    const draw = async () => {
      const items = all.filter(s => (f === "all" || (f === "active") === sanctionActive(s)) && `${s.name} ${s.email} ${s.byName} ${s.reason} ${s.id}`.toLowerCase().includes(q)).sort((a, b) => b.at - a.at);
      const ok = await fill($("#sl"), "staff-sanctions#list", { items: items.map(s => { const on = sanctionActive(s); return { id: s.id, name: s.name || s.email || s.id, email: s.email || "", type: s.type, cls: s.type === "ban" ? "ban" : "sus", label: s.type === "ban" ? "Banned" : "Suspended", active: on, by: s.byName || "staff", when: fmt(s.at), ends: endsText(s), reason: s.reason }; }) });
      if (!ok) return;
      app.querySelectorAll("[data-a]").forEach(b => b.onclick = () => {
        const s = all.find(x => x.id === b.dataset.id); if (!s) return; const a = b.dataset.a;
        if (a === "hist") { const h = $("#h-" + s.id); if (h.innerHTML) h.innerHTML = ""; else history(s.id, h); }
        else if (a === "lift") { if (confirm(`Lift the ${s.type} on ${s.name || s.id}? They will be able to use Garde again right away.`)) lift(s.id, s.name); }
        else if (a === "clear") lift(s.id, s.name, "Cleared an expired record");
        else if (a === "edit") openForm({ id: s.id, name: s.name, email: s.email }, $("#sf"), s.type);
      });
    };
    $("#sq").oninput = e => { q = e.target.value.toLowerCase(); draw(); };
    app.querySelectorAll("[data-f]").forEach(b => b.onclick = () => { f = b.dataset.f; app.querySelectorAll("[data-f]").forEach(x => x.setAttribute("aria-pressed", x === b)); draw(); });
    $("#sid").onclick = () => { const id = $("#sidv").value.trim(); if (!id) return toast("Paste an account ID first"); openForm({ id, name: "", email: "" }, $("#sf"), "suspend"); };
    ctx.setUnsub(onSnapshot(collection(db, "sanctions"), s => { all = s.docs.map(d => ({ id: d.id, ...d.data() })); draw(); }, () => toast("Couldn't load sanctions. Publish the updated Firestore rules.")));
  }

  // ---- Staff > Reports ----
  async function reports(tabs) {
    if (!ctx.canStrict("moderate")) { await show("staff#denied"); return; }
    let all = [], f = "open";
    const F = [["open", "Open"], ["done", "Handled"], ["all", "All"]];
    if (!(await show("staff-reports", { tabs, filters: F.map(([k, label]) => ({ k, label, on: k === f })) }))) return;
    const done = (r, status, outcome) => setDoc(doc(db, "reports", r.id), { ...strip(r), status, outcome, handledBy: me().uid, handledByName: myName(), handledAt: Date.now() }).then(() => true).catch(() => { toast("Couldn't update that report."); return false; });
    const strip = r => { const { id, ...rest } = r; return rest; };
    const draw = async () => {
      const items = all.filter(r => f === "all" || (f === "open") === (r.status === "open")).sort((a, b) => (b.at || 0) - (a.at || 0));
      const ok = await fill($("#rl"), "staff-reports#list", { items: items.map(r => ({ id: r.id, title: r.title || "(untitled)", recipeId: r.recipeId, reason: r.reason, note: r.note || "", by: r.byName || "someone", when: fmt(r.at), open: r.status === "open", outcome: r.status === "open" ? "" : (r.outcome || r.status) + (r.handledByName ? " by " + r.handledByName : ""), canBan: !!r.owner && ctx.canStrict("ban") })) });
      if (!ok) return;
      app.querySelectorAll("[data-a]").forEach(b => b.onclick = async () => {
        const r = all.find(x => x.id === b.dataset.id); if (!r) return; const a = b.dataset.a;
        if (a === "remove") {
          if (!confirm(`Remove "${r.title}" from public sharing? The owner keeps their private copy.`)) return;
          try { await deleteDoc(doc(db, "shared", r.recipeId)); } catch (e) { return toast("Couldn't remove it. Check your Firestore rules."); }
          if (await done(r, "done", "Recipe removed")) { audit("removed a shared recipe:", r.title, r.reason); toast("Removed from sharing"); }
        } else if (a === "dismiss") { if (await done(r, "done", "Dismissed")) toast("Report dismissed"); }
        else if (a === "ban") openForm({ id: r.owner, name: "Owner of " + (r.title || "a shared recipe"), email: "" }, $("#rf"), "suspend", () => done(r, "done", "Owner sanctioned"));
      });
    };
    app.querySelectorAll("[data-f]").forEach(b => b.onclick = () => { f = b.dataset.f; app.querySelectorAll("[data-f]").forEach(x => x.setAttribute("aria-pressed", x === b)); draw(); });
    ctx.setUnsub(onSnapshot(collection(db, "reports"), s => { all = s.docs.map(d => ({ id: d.id, ...d.data() })); draw(); }, () => toast("Couldn't load reports. Publish the updated Firestore rules.")));
  }

  // Called from the public recipe page
  async function report(recipe) {
    const reason = prompt("Why are you reporting this recipe?\n\nType one: spam, offensive, copyright, other", "other");
    if (reason == null) return false;
    const r = clean(reason).toLowerCase(), pick = ["spam", "offensive", "copyright", "other"].includes(r) ? r : "other";
    const note = clean(prompt("Anything we should know? (optional)", "") || "").slice(0, 400);
    try {
      await addDoc(collection(db, "reports"), { recipeId: recipe.id, title: String(recipe.title || "").slice(0, 200), owner: String(recipe.owner || ""), reason: pick, note, by: me().uid, byName: myName(), at: Date.now(), status: "open" });
      toast("Thanks. A member of the Garde team will take a look."); return true;
    } catch (e) { toast("Couldn't send that report. Try again later."); return false; }
  }

  // ---- Staff > Activity log ----
  async function activity(tabs) {
    let all = [], f = "all", q = "";
    const F = [["all", "Everything", null], ["people", "Members", /reserve|staff|permission/i], ["tickets", "Tickets", /ticket|assign|replied|closed|reopen/i], ["mod", "Moderation", /banned|suspended|lifted|removed a shared/i], ["site", "Settings", /settings|banner|status|article|published|library/i]];
    if (!(await show("staff-audit", { tabs, filters: F.map(([k, label]) => ({ k, label, on: k === f })) }))) return;
    const view = () => all.filter(a => { const t = F.find(x => x[0] === f)[2], line = `${a.byName} ${a.action} ${a.target} ${a.detail}`; return (!t || t.test(a.action + " " + (a.target || ""))) && line.toLowerCase().includes(q); });
    const draw = () => fill($("#al"), "staff-audit#list", { items: view().map(a => ({ when: fmtTs(a.at), who: a.byName || "someone", action: a.action, target: a.target || "", detail: a.detail || "" })), count: view().length });
    $("#aq").oninput = e => { q = e.target.value.toLowerCase(); draw(); };
    app.querySelectorAll("[data-f]").forEach(b => b.onclick = () => { f = b.dataset.f; app.querySelectorAll("[data-f]").forEach(x => x.setAttribute("aria-pressed", x === b)); draw(); });
    $("#aexp").onclick = () => {
      const rows = [["When", "Who", "Action", "Target", "Detail"], ...view().map(a => [fmtTs(a.at), a.byName, a.action, a.target, a.detail])];
      const a = Object.assign(document.createElement("a"), { href: URL.createObjectURL(new Blob(["﻿" + rows.map(r => r.map(csvCell).join(",")).join("\n")], { type: "text/csv" })), download: "garde-activity.csv" }); a.click();
    };
    ctx.setUnsub(onSnapshot(query(collection(db, "audit"), orderBy("at", "desc"), limit(300)), s => { all = s.docs.map(d => d.data()); draw(); }, () => toast("Couldn't load the activity log.")));
  }

  // What a suspended or banned person sees (see sanctioned.html)
  const noticeData = s => ({ ban: s.type === "ban", suspend: s.type === "suspend", by: s.byName || "the Garde team", when: fmt(s.at), reason: s.reason || "No reason was recorded.", permanent: s.until === 0, ends: s.until ? fmt(s.until) : "" });

  return { active: sanctionActive, sanctions, reports, activity, report, punish, lift, openForm, history, why, noticeData };
}
