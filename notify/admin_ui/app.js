// Iris management UI. Vanilla JS, no build step.

import { watchSun, nextChange, sunTimes, validPlace } from "./sun.js";
import { loadAppearance, saveAppearance, APPEARANCE_KEY } from "./appearance.js";
import { chatMarkdown, chatMentionMarks, chatPlain } from "./chatmd.js";
import { createTabAlerts } from "./tab-alerts.js";
import { enterAction, TOUCH_QUERY } from "./compose-keys.js";

const root = document.getElementById("root");
const dialog = document.getElementById("dialog");
const toastEl = document.getElementById("toast");

let state = null;
const hashSection = location.hash.slice(1);
let section = hashSection || sessionStorage.getItem("notify.section") || "overview";
if (section === "delivery") section = "providers"; // renamed page; old bookmarks still work

const tabAlerts = createTabAlerts({
  loadFolders: async () => (await api("GET", "/chats")).folders,
  chatVisible: () => section === "chats" && document.visibilityState === "visible" && !!document.getElementById("chats"),
  onFolders: (folders) => {
    chats.folders = folders;
    chatNavBadge();
  },
});

let navCollapsed = false;
try { navCollapsed = localStorage.getItem("iris.nav-collapsed") === "1"; } catch { /* private browser */ }
const navToggleIcon = '<svg viewBox="0 0 20 20" aria-hidden="true"><rect x="2" y="3" width="16" height="14" rx="2"/><path d="M7 3v14m5-10-3 3 3 3"/></svg>';
const signoutIcon = '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M8 3H3v14h5m4-12 5 5-5 5m-5-5h10"/></svg>';

function navApply() {
  const shell = root.querySelector(".shell");
  if (!shell) return;
  shell.classList.toggle("rail", navCollapsed);
  const button = shell.querySelector("[data-nav-toggle]");
  const label = navCollapsed ? "Expand menu" : "Collapse menu";
  button.setAttribute("aria-expanded", String(!navCollapsed));
  button.setAttribute("aria-label", label);
  button.title = label;
}

const SECTIONS = [
  ["overview", "Overview"],
  ["activity", "Activity"],
  ["scheduled", "Scheduled"],
  ["chats", "Chats"],
  ["devices", "Devices"],
  ["people", "People & groups"],
  ["channels", "Channels"],
  ["providers", "Providers"],
  ["access", "API access"],
  ["requests", "Access requests"],
  ["settings", "Settings"],
];

// The menu is grouped by what you are doing: watching, choosing who is reached, or connecting things.
const NAV_GROUPS = [
  ["Watch", ["overview", "activity", "scheduled", "chats"]],
  ["Reach", ["devices", "people", "channels"]],
  ["Connect", ["providers", "access", "requests", "settings"]],
];
const ICONS = {
  overview: '<circle cx="3" cy="8" r="1.6"/><circle cx="13" cy="8" r="1.6"/><path d="M4.6 8h6.8"/>',
  activity: '<path d="M2 8h2.5l1.8-4.5 3 9L11 8h3"/>',
  scheduled: '<circle cx="8" cy="8" r="5.5"/><path d="M8 4.8V8l2.2 1.4"/>',
  chats: '<path d="M2.5 3.5h11v7h-6l-3 2.5v-2.5h-2z"/>',
  devices: '<rect x="4.5" y="1.8" width="7" height="12.4" rx="1.6"/><path d="M7 12h2"/>',
  people: '<circle cx="6" cy="5.5" r="2.3"/><path d="M1.8 13c.3-2.4 2-3.7 4.2-3.7s3.9 1.300 4.200 3.700"/><path d="M10.5 3.600a2.200 2.200 0 0 1 0 3.800M12 9.600c1.200.5 2 1.600 2.200 3.400"/>',
  channels: '<path d="M2 5.500h12M2 10.500h12M6 2.500l-1 11M11 2.500l-1 11"/>',
  providers: '<path d="M2.500 10.500a3.500 3.500 0 0 1 .8-6.800 4.500 4.500 0 0 1 8.600 1A3 3 0 0 1 12.500 10.500z"/>',
  access: '<circle cx="5.500" cy="8" r="2.800"/><path d="M8.300 8H14M12 8v2.200M10.200 8v1.500"/>',
  requests: '<path d="M2.500 9.500l2-6h7l2 6v3h-11z"/><path d="M2.500 9.500h3.200l.8 1.500h3l.8-1.500h3.200"/>',
  settings: '<path d="M2.500 4.500h6M11.500 4.500h2M2.500 11.500h2M7.500 11.500h6"/><circle cx="10" cy="4.500" r="1.500"/><circle cx="6" cy="11.500" r="1.500"/>',
};
const icon = (k) => `<svg viewBox="0 0 16 16" aria-hidden="true">${ICONS[k] || ""}</svg>`;

// Pages without a menu entry of their own, reached from their parent (and by link): page -> parent
const SUBPAGES = { mailbox: "providers" };

function goTo(target) {
  section = target;
  sessionStorage.setItem("notify.section", section);
  history.replaceState(null, "", `#${section}`);
  render();
}

const SEVERITY_HELP = {
  min: "silent, no alert",
  low: "no sound or vibration",
  normal: "default alert",
  high: "bypasses quiet hours",
  critical: "repeats until acknowledged",
};

// Provider types whose /test (connection) and /check (address) endpoints do something.
const TESTABLE = new Set(["email"]);
const CHECKABLE = new Set(["pushover"]);
const BROWSER_FIELDS = new Set(["endpoint", "user_agent"]); // set by the enrollment, not typed

const KINDS = [["", "Default devices"], ["push", "Push"], ["email", "Email"], ["push,email", "Push and email"]];

const SCOPE_HELP = {
  send: "send notifications",
  read: "see its own history, targets and events",
  manage: "retry or cancel its own notifications",
  admin: "everything, for every client",
  chat: "take part in agent group chats",
};

// ---------------------------------------------------------------- helpers

const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

let serverClockOffset = null;
async function api(method, path, body, signal) {
  const opts = { method, headers: { "X-Notify-Admin": "1" }, credentials: "same-origin" };
  if (signal) opts.signal = signal;
  if (body !== undefined) {
    opts.headers["Content-Type"] = "application/json";
    opts.body = JSON.stringify(body);
  }
  const startedAt = Date.now();
  const res = await fetch(`/admin/api${path}`, opts);
  const serverDate = Date.parse(res.headers.get("Date") || "");
  // HTTP dates have one-second precision. Use the request start as a conservative upper bound.
  if (Number.isFinite(serverDate) && Date.now() - startedAt <= 5000) serverClockOffset = serverDate + 1000 - startedAt;
  let data = null;
  try { data = await res.json(); } catch { /* empty body */ }
  if (res.status === 401 && path !== "/login" && path !== "/setup") {
    await boot();
    throw new Error("Signed out. Sign in again.");
  }
  if (!res.ok) {
    const d = data?.detail;
    const msg = typeof d === "string" ? d : Array.isArray(d) ? d.map((e) => `${(e.loc || []).slice(1).join(".")}: ${e.msg}`).join("; ") : `Request failed (HTTP ${res.status})`;
    throw Object.assign(new Error(msg), { status: res.status });
  }
  return data;
}

function toast(msg) {
  toastEl.textContent = msg;
  toastEl.hidden = false;
  clearTimeout(toast.t);
  toast.t = setTimeout(() => (toastEl.hidden = true), 3200);
}

function ago(iso) {
  const s = Math.max(0, (Date.now() - new Date(iso)) / 1000);
  if (!iso || Number.isNaN(s)) return "";
  if (s < 90) return "just now";
  if (s < 5400) return `${Math.round(s / 60)} min ago`;
  if (s < 129600) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} days ago`;
}

function when(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  const same = d.toDateString() === new Date().toDateString();
  return same ? d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
              : d.toLocaleString([], { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
}

// ---- zone helpers (exercised by a node script outside the browser) ----
// A time the owner reads and types is in the service's zone, not the browser's.
const clock = (tz) => new Intl.DateTimeFormat([], { timeZone: tz, hour: "2-digit", minute: "2-digit" });

function zoneParts(ms, tz) {
  const p = {};
  for (const x of new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit",
    day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" }).formatToParts(new Date(ms))) p[x.type] = x.value;
  return p;
}

// UTC offset of the zone at an instant, in minutes.
function zoneOffset(ms, tz) {
  const p = zoneParts(ms, tz);
  const asUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
  return Math.round((asUtc - Math.floor(ms / 1000) * 1000) / 60000);
}

// "2026-10-25T02:30" typed in the zone -> ISO string with that zone's offset at that moment.
// A time that does not exist (clocks jump forward) throws; one that happens twice takes the first.
function zonedToIso(local, tz) {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(local || "");
  if (!m) throw new Error("Pick a date and time");
  const guess = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]);
  const found = [];
  for (const o of new Set([zoneOffset(guess - 86400000, tz), zoneOffset(guess + 86400000, tz)])) {
    const t = guess - o * 60000;
    if (zoneOffset(t, tz) === o) found.push([t, o]);
  }
  if (!found.length) throw new Error("That time does not exist in " + tz + " (the clocks change then). Pick another.");
  const [, o] = found.sort((a, b) => a[0] - b[0])[0];
  const sign = o < 0 ? "-" : "+";
  const hh = String(Math.floor(Math.abs(o) / 60)).padStart(2, "0");
  const mm = String(Math.abs(o) % 60).padStart(2, "0");
  return `${local}:00${sign}${hh}:${mm}`;
}

// ISO instant -> value for a datetime-local input, in the zone.
function zoneInput(iso, tz) {
  const p = zoneParts(new Date(iso).getTime(), tz);
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
}

// "tomorrow 07:30" / "today 18:05" / "Thu 3 Nov, 07:30", all in the zone.
function zoneWhen(iso, tz) {
  const t = new Date(iso);
  const day = (d) => zoneParts(d.getTime(), tz);
  const key = (p) => `${p.year}-${p.month}-${p.day}`;
  const now = Date.now();
  const hm = clock(tz).format(t);
  const k = key(day(t));
  if (k === key(day(new Date(now)))) return `today ${hm}`;
  if (k === key(day(new Date(now + 86400000)))) return `tomorrow ${hm}`;
  return `${new Intl.DateTimeFormat([], { timeZone: tz, weekday: "short", day: "numeric", month: "short" }).format(t)}, ${hm}`;
}

// The counterpart of ago() for times still ahead of us.
function until(iso) {
  const s = (new Date(iso) - Date.now()) / 1000;
  if (!iso || Number.isNaN(s)) return "";
  if (s < -60) return "overdue";
  if (s < 90) return "due now";
  if (s < 5400) return `in ${Math.round(s / 60)} min`;
  if (s < 129600) return `in ${Math.round(s / 3600)} h`;
  return `in ${Math.round(s / 86400)} days`;
}
// ---- end zone helpers ----

// the Compass Hub mark and the wordmark (Merriweather Bold, drawn as outlines: no font is loaded for it)
const logo = `<svg class="mark" width="30" height="30" viewBox="0 0 128 128" aria-hidden="true"><g fill="none" stroke="currentColor" stroke-linecap="round"><path stroke-width="9" d="M102.369 81.083A42 42 0 0 1 81.083 102.369M46.917 102.369A42 42 0 0 1 25.631 81.083M25.631 46.917A42 42 0 0 1 46.917 25.631M81.083 25.631A42 42 0 0 1 102.369 46.917"/><path stroke-width="8" d="M93 64h18M64 93v18M35 64H17M64 35V17"/></g><g fill="currentColor"><circle cx="118" cy="64" r="7"/><circle cx="64" cy="118" r="7"/><circle cx="10" cy="64" r="7"/><circle cx="64" cy="10" r="7"/></g><circle class="hub" cx="64" cy="64" r="13"/></svg>`;
const wordmark = `<svg class="word" viewBox="5.18 -108.55 219.92 110.03" aria-hidden="true"><path fill="currentColor" d="M16.62 -9.22V-90.04L5.18 -91.86V-100H48.25V-91.86L36.54 -90.04V-9.22L48.25 -7.67V0H5.32V-7.81ZM58.08 0V-7.74L66.89 -8.88V-61.78L58.28 -64.27V-73.28L79.21 -76.18H79.74L83.18 -73.55V-70.52L82.77 -58.75H83.18Q83.78 -60.5 85.7 -63.29Q87.62 -66.08 90.75 -68.98Q93.88 -71.87 98.08 -73.82Q102.29 -75.77 107.34 -75.77Q109.22 -75.77 110.5 -75.5Q111.78 -75.24 112.52 -74.97V-55.59Q111.24 -56.53 108.92 -57.13Q106.59 -57.74 102.69 -57.74Q98.52 -57.74 95.29 -56.8Q92.06 -55.85 89.74 -54.61Q87.42 -53.36 85.94 -52.22V-8.95L101.28 -7.67V0ZM120.39 0V-7.81L129.68 -9.08V-61.78L120.26 -64.33V-73.01L144.82 -76.18H145.15L148.86 -73.49V-9.02L157.87 -7.81V0ZM137.69 -86.47Q132.57 -86.47 129.91 -89.64Q127.25 -92.8 127.25 -96.77Q127.25 -101.55 130.18 -105.05Q133.11 -108.55 138.83 -108.55H138.96Q144.08 -108.55 146.77 -105.48Q149.46 -102.42 149.46 -98.45Q149.46 -93.67 146.53 -90.07Q143.61 -86.47 137.82 -86.47ZM194.82 1.48Q188.56 1.48 183.14 0.4Q177.73 -0.67 173.62 -1.95Q169.52 -3.23 167.09 -3.9L167.16 -21.53H178.26L181.29 -11.1Q182.03 -9.96 184.02 -8.88Q186 -7.81 188.66 -7.13Q191.32 -6.46 194.01 -6.46Q198.38 -6.46 201.18 -7.67Q203.97 -8.88 205.28 -11Q206.59 -13.12 206.59 -15.88Q206.59 -19.52 203.94 -21.94Q201.28 -24.36 196.64 -26.48Q191.99 -28.6 185.87 -31.22Q179.95 -33.78 175.81 -37.05Q171.67 -40.31 169.48 -44.75Q167.29 -49.19 167.29 -55.18Q167.29 -61.31 170.9 -66.02Q174.5 -70.73 181.02 -73.45Q187.55 -76.18 196.37 -76.18Q202.89 -76.18 207.54 -75.27Q212.18 -74.36 215.38 -73.42Q218.57 -72.48 220.59 -72.14V-54.44H210.09L207 -64.54Q206.46 -65.55 204.98 -66.39Q203.5 -67.23 201.41 -67.8Q199.33 -68.37 196.84 -68.37Q193.2 -68.37 190.48 -67.26Q187.75 -66.15 186.31 -64.17Q184.86 -62.18 184.86 -59.49Q184.86 -55.52 187.28 -52.96Q189.7 -50.4 193.64 -48.62Q197.58 -46.84 202.02 -44.95Q206.26 -43.14 210.4 -41.02Q214.54 -38.9 217.83 -36.17Q221.13 -33.45 223.12 -29.71Q225.1 -25.98 225.1 -20.86Q225.1 -14.6 221.77 -9.52Q218.44 -4.44 211.71 -1.48Q204.98 1.48 194.82 1.48Z"/></svg>`;

function fmtSize(bytes) {
  if (bytes < 1024) return `${bytes} bytes`;
  if (bytes < 1048576) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1048576).toFixed(1)} MB`;
}

function lampFor(status) {
  if (["acknowledged", "delivered", "dispatched"].includes(status)) return "ok";
  if (["pending", "partial"].includes(status)) return "warn";
  if (["failed", "expired"].includes(status)) return "bad";
  return "";
}

// ---------------------------------------------------------------- forms in a dialog

/**
 * fields: {name, label, kind: text|secret|int|select|checks|textarea|check|url, value, help, options:[[value,label]], placeholder}
 * onSubmit(values) -> Promise; throw to show an error.
 */
function openForm({ title, intro = "", fields, submit, onSubmit, extra, focus }) {
  dialog.innerHTML = `
    <form class="stack" method="dialog" novalidate>
      <h2>${esc(title)}</h2>
      ${intro ? `<p class="hint">${intro}</p>` : ""}
      ${fields.map(fieldHtml).join("")}
      <div class="form-error" role="alert"></div>
      <div class="form-actions">
        <button type="button" class="btn" data-close>Cancel</button>
        <button type="submit" class="btn primary">${esc(submit)}</button>
      </div>
    </form>`;
  const form = dialog.querySelector("form");
  const err = form.querySelector(".form-error");
  form.querySelector("[data-close]").onclick = () => dialog.close();
  if (extra) extra(form);
  form.onsubmit = async (e) => {
    e.preventDefault();
    const btn = form.querySelector("button[type=submit]");
    btn.disabled = true;
    err.textContent = "";
    try {
      await onSubmit(readForm(form, fields));
      dialog.close();
    } catch (ex) {
      err.textContent = ex.message;
    } finally {
      btn.disabled = false;
    }
  };
  if (!dialog.open) dialog.showModal(); // re-rendered forms reuse the open dialog
  const first = (focus && form.querySelector(focus)) || form.querySelector("input:not([type=checkbox]):not([readonly]), select, textarea");
  if (first) first.focus();
}

function fieldHtml(f) {
  const id = `f-${f.name}`;
  const help = f.help ? `<span class="help" id="${id}-h">${f.help}</span>` : "";
  const aria = f.help ? `aria-describedby="${id}-h"` : "";
  if (f.kind === "checks") {
    const vals = new Set(f.value || []);
    return `<div class="field"><fieldset><legend>${esc(f.label)}</legend>${help}<div class="checks">
      ${f.options.map(([v, l]) => `<label><input type="checkbox" name="${esc(f.name)}" value="${esc(v)}" ${vals.has(v) ? "checked" : ""}> ${esc(l)}</label>`).join("")}
      ${f.options.length ? "" : `<span class="hint">Nothing to choose from yet.</span>`}
    </div></fieldset></div>`;
  }
  if (f.kind === "check") {
    return `<div class="field"><label><input type="checkbox" name="${esc(f.name)}" ${f.value ? "checked" : ""}> ${esc(f.label)}</label>${help}</div>`;
  }
  let input;
  if (f.kind === "select") {
    input = `<select id="${id}" name="${esc(f.name)}" ${aria}>${f.options.map(([v, l]) => `<option value="${esc(v)}" ${String(f.value ?? "") === String(v) ? "selected" : ""}>${esc(l)}</option>`).join("")}</select>`;
  } else if (f.kind === "textarea") {
    input = `<textarea id="${id}" name="${esc(f.name)}" ${aria}>${esc(f.value)}</textarea>`;
  } else {
    const type = f.kind === "secret" ? "password" : f.kind === "int" ? "number" : f.kind === "url" ? "url" : f.kind === "datetime" ? "datetime-local" : "text";
    const ph = f.kind === "secret" && f.stored ? `Stored (${f.stored}). Leave empty to keep it.` : (f.placeholder || "");
    input = `<input id="${id}" type="${type}" name="${esc(f.name)}" value="${f.kind === "secret" ? "" : esc(f.value)}"
      placeholder="${esc(ph)}" ${aria} autocomplete="off" ${f.readonly ? "readonly" : ""} ${f.list ? `list="${id}-list"` : ""}>`;
    if (f.list) input += `<datalist id="${id}-list"></datalist>`;
    if (f.button) input = `<div class="inline">${input}<button type="button" class="btn" data-action="${esc(f.button.action)}">${esc(f.button.label)}</button></div>`;
  }
  return `<div class="field"><label for="${id}">${esc(f.label)}</label>${input}${help}</div>`;
}

function readForm(form, fields) {
  const out = {};
  for (const f of fields) {
    if (f.kind === "checks") out[f.name] = [...form.querySelectorAll(`input[name="${f.name}"]:checked`)].map((i) => i.value);
    else if (f.kind === "check") out[f.name] = form.querySelector(`input[name="${f.name}"]`).checked;
    else {
      const v = form.elements[f.name].value.trim();
      out[f.name] = f.kind === "int" ? (v === "" ? null : Number(v)) : v;
    }
  }
  return out;
}

function confirmAction(title, body, label, fn) {
  openForm({ title, intro: body, fields: [], submit: label, onSubmit: fn });
  dialog.querySelector("button[type=submit]").classList.add("danger");
}

function showToken(title, name, token) {
  const base = location.origin;
  dialog.innerHTML = `
    <div class="stack" style="display:flex;flex-direction:column;gap:1rem">
      <h2>${esc(title)}</h2>
      <p>Copy this token for <strong>${esc(name)}</strong> now. It is stored only as a fingerprint and will not be shown again.</p>
      <div class="secret-box"><code id="tok">${esc(token)}</code><button class="btn" id="copy">Copy</button></div>
      <div><strong>Use it as a header</strong><pre class="snippet">Authorization: Bearer ${esc(token)}</pre></div>
      <div><strong>Connect an agent (MCP)</strong><pre class="snippet">claude mcp add --transport http iris ${esc(base)}/mcp \\
  --header "Authorization: Bearer ${esc(token)}"</pre></div>
      <div class="form-actions"><button class="btn primary" id="done">I've saved it</button></div>
    </div>`;
  dialog.querySelector("#copy").onclick = async () => {
    try { await navigator.clipboard.writeText(token); toast("Token copied"); }
    catch { toast("Copy isn't available here; select the token and copy it manually"); }
  };
  dialog.querySelector("#done").onclick = () => dialog.close();
  dialog.showModal();
}

// ---------------------------------------------------------------- auth screens

function renderGate(mode, message = "") {
  tabAlerts.stop();
  clearInterval(chats.timer);
  chats.folders = [];
  const setup = mode === "setup";
  root.innerHTML = `
    <main class="gate"><div class="panel">
      <div class="brand">${logo}<h1 class="wordmark" aria-label="Iris">${wordmark}</h1></div>
      <h2>${setup ? "Set up the admin password" : "Sign in"}</h2>
      ${setup ? `<p class="hint">Find the setup code in the container log:<br><code>docker logs iris 2>&1 | grep "setup code"</code></p>` : ""}
      <form class="stack" novalidate>
        ${setup ? fieldHtml({ name: "code", label: "Setup code", kind: "text", placeholder: "abc123-def456-789abc" }) : ""}
        ${fieldHtml({ name: "password", label: setup ? "New password" : "Password", kind: "secret",
                     help: setup ? "At least 10 characters." : "" })}
        <div class="form-error" role="alert">${esc(message)}</div>
        <div class="form-actions"><button class="btn primary" type="submit">${setup ? "Save password and continue" : "Sign in"}</button></div>
      </form>
    </div></main>`;
  const form = root.querySelector("form");
  form.querySelector("input").focus();
  form.onsubmit = async (e) => {
    e.preventDefault();
    const err = form.querySelector(".form-error");
    const btn = form.querySelector("button");
    btn.disabled = true;
    err.textContent = "";
    try {
      const body = { password: form.elements.password.value };
      if (setup) body.code = form.elements.code.value.trim();
      await api("POST", setup ? "/setup" : "/login", body);
      await boot();
    } catch (ex) {
      err.textContent = ex.message;
      btn.disabled = false;
    }
  };
}

// ---------------------------------------------------------------- app shell

async function boot() {
  applyAppearance(loadAppearance());
  const s = await (await fetch("/admin/api/session", { credentials: "same-origin" })).json();
  if (s.setup_required) return renderGate("setup");
  if (!s.signed_in) return renderGate("login");
  await refresh();
}

async function refresh() {
  state = await api("GET", "/state");
  render();
  tabAlerts.start();
}

// Sun-based dark mode (Settings > Appearance, kept per browser in appearance.js): while on, the page is dark from
// sunset to sunrise at the chosen place, whatever the device's own setting; off, it follows the device. The last
// choice and how long it holds are cached in this browser so theme-boot.js can apply it before the first paint.
let stopSun = null;
let appearanceKey = "";
const THEME_CACHE = "iris.theme";
// another tab of this browser saved a new appearance: follow it here too
window.addEventListener("storage", (e) => { if (e.key === APPEARANCE_KEY) applyAppearance(loadAppearance()); });

function applyAppearance(a) {
  const key = JSON.stringify(a || {});
  if (key === appearanceKey) return; // unchanged: keep the running schedule
  appearanceKey = key;
  if (stopSun) { stopSun(); stopSun = null; }
  const el = document.documentElement;
  if (!a?.sun_dark || !validPlace(a.latitude, a.longitude)) {
    delete el.dataset.theme;
    try { localStorage.removeItem(THEME_CACHE); } catch { /* storage blocked */ }
    return;
  }
  stopSun = watchSun({
    latitude: a.latitude, longitude: a.longitude,
    onChange: (dark) => {
      el.dataset.theme = dark ? "dark" : "light";
      const next = nextChange(new Date(), a.latitude, a.longitude);
      const until = next ? next.getTime() : Date.now() + 6 * 3600 * 1000; // polar day/night: look again later
      try { localStorage.setItem(THEME_CACHE, JSON.stringify({ theme: el.dataset.theme, until })); } catch { /* storage blocked */ }
    },
  });
}

function sunLine(lat, lon) {
  if (lat === null && lon === null) return "Enter the latitude and longitude of your place to use this.";
  if (!validPlace(lat, lon)) return "Enter a latitude from -90 to 90 and a longitude from -180 to 180.";
  const t = sunTimes(new Date(), lat, lon);
  if (t.polar) return t.polar === "day" ? "Here the sun does not set today: the pages stay light." : "Here the sun does not rise today: the pages stay dark.";
  const hm = (d) => d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  return `Today at this place: sunrise ${hm(t.sunrise)}, sunset ${hm(t.sunset)} (this device's time zone).`;
}

function render() {
  chats.agentMenu?.close();
  chats.outsidePanel?.close();
  if (!VIEWS[section]) section = "overview";
  const badge = (k) => {
    const n = k === "requests" ? state.pending_registrations : k === "scheduled" ? state.scheduled_count : k === "chats" ? chatUnread() : 0;
    return n ? ` <span class="badge" aria-label="${n} ${k === "scheduled" ? "scheduled" : k === "chats" ? "unread" : "waiting"}">${n}</span>` : "";
  };
  const current = SUBPAGES[section] || section; // a sub-page keeps its parent highlighted
  const label = Object.fromEntries(SECTIONS);
  const nav = NAV_GROUPS.map(([g, keys]) => `<div class="nav-group" role="group" aria-label="${esc(g)}"><div class="nav-label" aria-hidden="true">${esc(g)}</div>${keys.map((k) =>
    `<button data-nav="${k}" aria-label="${esc(label[k])}" title="${esc(label[k])}" ${k === current ? 'aria-current="page"' : ""}>${icon(k)}<span class="nav-text">${esc(label[k])}</span>${badge(k)}</button>`).join("")}</div>`).join("");
  root.innerHTML = `
    <div class="shell">
      <aside class="side">
        <div class="top"><div class="brand">${logo}<div class="brand-text"><h1 class="wordmark" aria-label="Iris">${wordmark}</h1><span class="sub">notification desk</span></div></div><button class="btn quiet nav-toggle" data-nav-toggle>${navToggleIcon}</button><button class="btn quiet signout" data-signout>Sign out</button></div>
        <nav class="nav" aria-label="Sections">${nav}</nav>
        <div class="foot"><span class="version">v${esc(state.version)}</span><button class="btn quiet nav-signout" data-signout aria-label="Sign out" title="Sign out">${signoutIcon}<span class="nav-text">Sign out</span></button></div>
      </aside>
      <main class="main" id="main"></main>
    </div>`;
  navApply();
  root.querySelector("[data-nav-toggle]").onclick = () => {
    navCollapsed = !navCollapsed;
    try { localStorage.setItem("iris.nav-collapsed", navCollapsed ? "1" : "0"); } catch { /* private browser */ }
    navApply();
  };
  root.querySelectorAll("[data-nav]").forEach((b) => (b.onclick = () => goTo(b.dataset.nav)));
  root.querySelectorAll("[data-signout]").forEach((b) => (b.onclick = async () => { await api("POST", "/logout"); chatDraftsForget(); boot(); }));
  root.querySelector('.nav [aria-current="page"]')?.scrollIntoView({ block: "nearest", inline: "center" });
  const main = document.getElementById("main");
  VIEWS[section](main);
  addScope(main);
}

// The scope line under the page title: the exact slice of the system this page shows, in numbers.
function scopeLine() {
  const c = cfg();
  const n = (obj) => Object.keys(obj || {}).length;
  const b = (v, one, many) => `<b>${v}</b> ${v === 1 ? one : many}`;
  const ready = Object.keys(c.devices).filter((d) => c.devices[d].enabled && state.devices[d]?.ready).length;
  const parts = {
    overview: [b(n(c.clients), "sender", "senders"), b(n(c.providers), "provider", "providers"), b(ready, "device ready", "devices ready")],
    providers: [b(n(c.providers), "provider", "providers"), b(Object.keys(c.providers).filter((p) => state.providers[p]?.configured).length, "configured", "configured")],
    mailbox: [`reply mailbox`],
    devices: [b(n(c.devices), "device", "devices"), b(ready, "ready", "ready")],
    people: [b(n(c.users), "person", "people"), b(n(c.groups), "group", "groups")],
    channels: [b(n(c.channels), "channel", "channels")],
    access: [b(n(c.clients), "token", "tokens")],
    requests: [b(state.pending_registrations || 0, "waiting", "waiting")],
    scheduled: [b(state.scheduled_count || 0, "waiting to send", "waiting to send")],
    activity: ["newest first"],
    chats: ["agent group chats"],
    settings: [`version <b>${esc(state.version)}</b>`],
  }[section] || [];
  return parts.join(" · ");
}

function addScope(main) {
  const h = main.querySelector(".section-head h2");
  if (!h) return;
  const line = scopeLine();
  if (line) h.insertAdjacentHTML("afterend", `<div class="scope">${line}</div>`);
}

// Mutations return the new state; re-render with it.
async function mutate(method, path, body, done) {
  const res = await api(method, path, body);
  state = res;
  render();
  if (done) toast(done);
  return res;
}

// ---------------------------------------------------------------- derived info

const cfg = () => state.config;
const providerLabel = (n) => {
  const p = cfg().providers[n];
  const label = state.provider_types[p?.type]?.label || p?.type || n;
  return n === p?.type ? label : `${n} (${label})`;
};

function targetOptions() {
  const c = cfg();
  return [
    ...Object.entries(c.users).map(([n, u]) => [`user:${n}`, `${u.display_name || n} (person)`]),
    ...Object.keys(c.groups).map((n) => [`group:${n}`, `${n} (group)`]),
    ...Object.entries(c.devices).map(([n, d]) => [`device:${n}`, `${d.description || n} (device)`]),
  ];
}

function describeTarget(t) {
  const [kind, name] = t.split(":");
  const c = cfg();
  if (kind === "user") return c.users[name]?.display_name || name;
  if (kind === "device") return c.devices[name]?.description || name;
  return name;
}

// ---------------------------------------------------------------- views

const VIEWS = {
  overview(main) {
    const c = cfg();
    const provs = Object.entries(c.providers);
    const devices = Object.entries(c.devices);
    const readyDevices = devices.filter(([n, d]) => d.enabled && state.devices[n]?.ready);
    const clients = Object.keys(c.clients);
    const pending = state.stats.deliveries_by_state.queued || 0;

    const senderLamp = clients.length ? "ok" : "warn";
    const coreLamp = pending > 0 && state.stats.oldest_pending_age_seconds > 120 ? "warn" : "ok";
    const provLamp = provs.length && provs.every(([n]) => state.providers[n]?.configured) ? "ok" : "bad";
    const devLamp = readyDevices.length ? "ok" : devices.length ? "bad" : "warn";
    const wire = (l) => `--wire: var(--${l === "ok" ? "ok" : l === "bad" ? "bad" : l === "warn" ? "warn" : "idle"})`;
    const provNote = (n, p) => {
      const h = state.providers[n];
      if (!h?.configured) return h?.problems.join("; ") || "";
      if (h.quota) return `${h.quota.remaining.toLocaleString()} of ${h.quota.limit.toLocaleString()} messages left this month`;
      return p.type === "pushover" ? "Quota appears after the first message" : "Ready";
    };

    main.innerHTML = `
      ${state.pending_registrations ? `<div class="rows" style="margin-bottom:1.5rem"><div class="row"><span class="lamp warn"></span>
        <div class="grow"><div class="title">${state.pending_registrations === 1 ? "An app is" : `${state.pending_registrations} apps are`} waiting for access</div>
        <div class="sub">Approve or deny it before it can send notifications.</div></div>
        <div class="actions"><button class="btn primary" data-go="requests">Review</button></div></div></div>` : ""}
      <div class="section-head"><h2>Overview</h2><p>Where a notification goes after a service sends it, and how much has gone through.</p></div>
      <div class="path" role="group" aria-label="Delivery path">
        <div class="hop" style="${wire(senderLamp)}"><div class="kind">Senders</div>
          <div class="name"><span class="lamp ${senderLamp}"></span><span class="label">${clients.length} API ${clients.length === 1 ? "client" : "clients"}</span></div>
          <div class="note">${clients.length ? esc(clients.slice(0, 3).join(", ")) + (clients.length > 3 ? "…" : "") : `<button class="btn quiet" style="padding:0" data-go="access">Create a token</button>`}</div></div>
        <div class="hop" style="${wire(coreLamp)}"><div class="kind">Queue</div>
          <div class="name"><span class="lamp ${coreLamp}"></span><span class="label">Iris</span></div>
          <div class="note">${pending ? `${pending} waiting` : "Nothing waiting"}</div></div>
        <div class="hop" style="${wire(provLamp)}"><div class="kind">${provs.length > 1 ? "Providers" : "Provider"}</div>
          <div class="hop-list">${provs.length ? provs.map(([n, p]) => `
            <div class="name"><span class="lamp ${state.providers[n]?.configured ? "ok" : "bad"}"></span><span class="label">${esc(providerLabel(n))}</span></div>
            <div class="note">${esc(provNote(n, p))}</div>`).join("")
          : `<div class="name"><span class="lamp bad"></span><span class="label">None yet</span></div><div class="note"><button class="btn quiet" style="padding:0" data-go="providers">Add a provider</button></div>`}</div></div>
        <div class="hop"><div class="kind">Devices</div>
          <div class="hop-list">${devices.length ? devices.map(([n, d]) => {
            const ok = d.enabled && state.devices[n]?.ready;
            return `<div class="name"><span class="lamp ${ok ? "ok" : d.enabled ? "bad" : ""}"></span><span class="label">${esc(d.description || n)}</span></div>`;
          }).join("") : `<div class="name"><span class="lamp ${devLamp}"></span><span class="label">None yet</span></div><div class="note"><button class="btn quiet" style="padding:0" data-go="devices">Add a device</button></div>`}</div></div>
      </div>

      <div class="kpis">
        <div class="kpi ${pending ? "go" : ""}"><div class="v">${pending + (state.stats.deliveries_by_state.sending || 0)}</div><div class="l">in the queue now</div></div>
        <div class="kpi"><div class="v">${["dispatched", "delivered", "acknowledged"].reduce((a, k) => a + (state.stats.deliveries_by_state[k] || 0), 0).toLocaleString()}</div><div class="l">accepted or delivered, all time</div></div>
        <div class="kpi ${(state.stats.deliveries_by_state.failed || 0) + (state.stats.deliveries_by_state.expired || 0) ? "bad" : ""}"><div class="v">${((state.stats.deliveries_by_state.failed || 0) + (state.stats.deliveries_by_state.expired || 0)).toLocaleString()}</div><div class="l">failed or expired, all time</div></div>
        <div class="kpi ${state.scheduled_count ? "warn" : ""}"><div class="v">${state.scheduled_count || 0}</div><div class="l">scheduled to send</div></div>
      </div>

      <div class="block">
        <h3>Send a test</h3>
        ${readyDevices.length ? `
        <form class="test-form" id="test">
          ${fieldHtml({ name: "target", label: "To", kind: "select", options: targetOptions(), value: Object.keys(c.users)[0] ? `user:${Object.keys(c.users)[0]}` : "" })}
          ${fieldHtml({ name: "severity", label: "Urgency", kind: "select", value: "normal",
                        options: state.severities.map((s) => [s, `${s}: ${SEVERITY_HELP[s]}`]),
                        help: "Only critical reports delivery back, and it repeats until acknowledged." })}
          ${fieldHtml({ name: "kinds", label: "Kinds", kind: "select", value: "", options: KINDS,
                        help: "Email devices only receive when email is chosen." })}
          <div class="form-error" role="alert"></div>
          <div class="form-actions"><button class="btn primary" type="submit">Send test notification</button></div>
        </form>` : `<div class="rows"><div class="empty">Add a provider and a device, then send a test from here.</div></div>`}
      </div>

      <div class="block"><h3>Recent notifications</h3><div id="recent" class="rows"><div class="empty">Loading…</div></div></div>`;

    main.querySelectorAll("[data-go]").forEach((b) => (b.onclick = () => { section = b.dataset.go; render(); }));
    const form = main.querySelector("#test");
    if (form) form.onsubmit = async (e) => {
      e.preventDefault();
      const err = form.querySelector(".form-error");
      err.textContent = "";
      try {
        const kinds = form.elements.kinds.value;
        const n = await api("POST", "/test", { targets: [form.elements.target.value], severity: form.elements.severity.value,
                                               kinds: kinds ? kinds.split(",") : undefined });
        const why = n.suppressed?.[0]?.reason;
        toast(n.status === "suppressed" ? `Not sent: ${why || "the target's severity floor filtered it out"}` : "Test sent. Watch its status below.");
        loadRecent(main.querySelector("#recent"), 5);
      } catch (ex) { err.textContent = ex.message; }
    };
    loadRecent(main.querySelector("#recent"), 5);
  },

  providers(main) {
    const c = cfg();
    const list = Object.entries(c.providers);
    main.innerHTML = `
      <div class="section-head"><h2>Providers</h2>
        <p>A provider carries notifications to devices. Browser push delivers to Chrome, Edge or Firefox on a computer or phone once you open an enrollment link in that browser; it reports when a message was shown and when it was clicked. Pushover delivers to the Pushover app on your phone: normal messages are reported as sent once Pushover accepts them, and only critical messages report delivery and acknowledgement back. Email goes out through your mail server.</p></div>
      <div class="rows">${list.length ? list.map(([n, p]) => {
        const t = state.provider_types[p.type] || {};
        const h = state.providers[n];
        return `<div class="row"><span class="lamp ${h?.configured ? "ok" : "bad"}"></span>
          <div class="grow"><div class="title">${esc(n)}</div>
            <div class="sub">${esc(t.label || p.type)}, delivers ${t.kind === "email" ? "email" : "push notifications"}${h?.configured ? "" : ", needs attention"}</div>
            ${p.type === "pushover" && p.app_token?.set ? `<div class="sub">Application token ${esc(p.app_token.hint)}</div>` : ""}
            ${h?.quota ? `<div class="sub">${h.quota.remaining.toLocaleString()} of ${h.quota.limit.toLocaleString()} messages left this month</div>` : ""}
            ${h?.problems?.length ? `<div class="problem">${esc(h.problems.join("; "))}</div>` : ""}
            ${p.imap_host ? `<div class="sub" data-mbox-sum="${esc(n)}">Reply mailbox: reading…</div>` : ""}
            <div class="sub" data-result></div></div>
          <div class="actions">${p.imap_host ? `<button class="btn" data-mbox aria-label="Manage reply mailbox">Manage…</button>` : ""}${TESTABLE.has(p.type) ? `<button class="btn" data-test="${esc(n)}" aria-label="Test connection">Test</button>` : ""}${p.type === "webpush" ? `<button class="btn" data-enroll="${esc(n)}">Enrollment link</button>` : ""}<button class="btn" data-edit="${esc(n)}">Edit</button><button class="btn danger" data-del="${esc(n)}">Remove</button></div></div>`;
      }).join("") : `<div class="empty">No providers yet. Connect Pushover to reach phones, or add your mail server to send email.</div>`}</div>
      <p style="margin-top:1rem"><button class="btn primary" id="add">Add provider</button></p>`;
    main.querySelector("#add").onclick = () => addProviderForm();
    main.querySelectorAll("[data-mbox]").forEach((b) => (b.onclick = () => goTo("mailbox")));
    if (main.querySelector("[data-mbox-sum]")) loadMailboxSummaries(main);
    main.querySelectorAll("[data-edit]").forEach((b) => (b.onclick = () => providerForm(b.dataset.edit)));
    main.querySelectorAll("[data-enroll]").forEach((b) => (b.onclick = () => enrollmentForm(b.dataset.enroll)));
    main.querySelectorAll("[data-del]").forEach((b) => (b.onclick = () => confirmAction(
      "Remove provider?", `Remove <strong>${esc(b.dataset.del)}</strong>. Devices that use it must be removed first.`,
      "Remove provider", () => mutate("DELETE", `/providers/${b.dataset.del}`, undefined, "Provider removed"))));
    main.querySelectorAll("[data-test]").forEach((b) => (b.onclick = async () => {
      const out = b.closest(".row").querySelector("[data-result]");
      out.className = "sub";
      out.textContent = "Connecting…";
      b.disabled = true;
      try {
        const r = await api("POST", `/providers/${b.dataset.test}/test`);
        if (!r.supported) { b.hidden = true; out.textContent = ""; return; }
        if (!r.ok) throw new Error(r.error || "The connection failed");
        const tls = { starttls: "with STARTTLS", tls: "with TLS" }[r.tls] || "without encryption";
        let text = `Connection works, ${tls}. ${r.size_limit ? `The server accepts messages up to ${fmtSize(r.size_limit)}.` : "The server announces no size limit."}`;
        if (r.imap) {
          text += r.imap.ok
            ? ` Reply mailbox works: ${r.imap.messages} waiting, folders ${r.imap.folders.join(", ")}.${r.imap.authserv_ids.length ? ` Its newest message names ${r.imap.authserv_ids.join(", ")} in Authentication-Results.` : ""}`
            : ` Reply mailbox: ${r.imap.error}`;
        }
        out.textContent = text;
      } catch (ex) { out.className = "problem"; out.textContent = ex.message; } finally { b.disabled = false; }
    }));
  },

  mailbox(main) {
    main.innerHTML = `
      <p class="crumb"><button class="btn quiet" data-back>Back to Providers</button></p>
      <div class="section-head"><h2>Reply mailbox</h2>
        <p>Iris moves every handled reply to one folder and every rejected mail to another, and keeps them there until it cleans up. Old mail is deleted for good, about once a day, by age first and by folder size as a safety net. Your inbox is never touched.</p></div>
      <div id="mb"><div class="empty">Reading the mailbox…</div></div>`;
    main.querySelector("[data-back]").onclick = () => goTo("providers");
    loadMailbox(main.querySelector("#mb"));
  },

  devices(main) {
    const c = cfg();
    const devices = Object.entries(c.devices);
    main.innerHTML = `
      <div class="section-head"><h2>Devices</h2><p>Each device is one place a notification can land, such as the Pushover app on a phone or an email address.</p></div>
      <div class="rows">${devices.length ? devices.map(([n, d]) => {
        const info = state.devices[n] || {};
        return `<div class="row"><span class="lamp ${d.enabled ? (info.ready ? "ok" : "bad") : ""}"></span>
          <div class="grow"><div class="title">${esc(d.description || n)}</div>
            <div class="sub">device:${esc(n)} via ${esc(d.provider)}${info.opt_in ? `, only when an app asks for ${esc(info.kind)}` : ""}${d.direct_only ? ", only when an app names this device" : ""}${d.owner ? `, belongs to ${esc(c.users[d.owner]?.display_name || d.owner)}` : ""}${d.enabled ? "" : ", turned off"}${d.min_severity !== "min" ? `, only ${esc(d.min_severity)} and above` : ""}</div>
            ${info.problems?.length ? `<div class="problem">${esc(info.problems.join("; "))}</div>` : ""}</div>
          <div class="actions"><button class="btn" data-edit="${esc(n)}">Edit</button><button class="btn danger" data-del="${esc(n)}">Remove</button></div></div>`;
      }).join("") : `<div class="empty">No devices yet.</div>`}</div>
      <p style="margin-top:1rem"><button class="btn primary" id="add">Add device</button></p>`;
    main.querySelector("#add").onclick = () => deviceForm();
    main.querySelectorAll("[data-edit]").forEach((b) => (b.onclick = () => deviceForm(b.dataset.edit)));
    main.querySelectorAll("[data-del]").forEach((b) => (b.onclick = () => confirmAction(
      "Remove device?", `Notifications will no longer go to <strong>${esc(b.dataset.del)}</strong>. It is also removed from people, groups and channels.`,
      "Remove device", () => mutate("DELETE", `/devices/${b.dataset.del}`, undefined, "Device removed"))));
  },

  people(main) {
    const c = cfg();
    main.innerHTML = `
      <div class="section-head"><h2>People & groups</h2><p>Services send to a person or a group; Iris picks the devices.</p></div>
      <div class="block"><h3>People</h3><div class="rows">${Object.entries(c.users).map(([n, u]) => `
        <div class="row"><div class="grow"><div class="title">${esc(u.display_name || n)}</div>
          <div class="sub">user:${esc(n)}</div>
          <div class="chips">${u.devices.map((d) => `<span class="chip">${esc(c.devices[d]?.description || d)}</span>`).join("") || `<span class="hint">No devices</span>`}</div></div>
          <div class="actions"><button class="btn" data-user="${esc(n)}">Edit</button><button class="btn danger" data-deluser="${esc(n)}">Remove</button></div></div>`).join("") || `<div class="empty">No people yet.</div>`}
      </div><p style="margin-top:.75rem"><button class="btn" id="adduser">Add person</button></p></div>
      <div class="block"><h3>Groups</h3><div class="rows">${Object.entries(c.groups).map(([n, g]) => `
        <div class="row"><div class="grow"><div class="title">${esc(n)}</div>
          <div class="sub">group:${esc(n)}${g.description ? `, ${esc(g.description)}` : ""}</div>
          <div class="chips">${g.members.map((m) => `<span class="chip">${esc(describeTarget(m))}</span>`).join("") || `<span class="hint">No members</span>`}</div></div>
          <div class="actions"><button class="btn" data-group="${esc(n)}">Edit</button><button class="btn danger" data-delgroup="${esc(n)}">Remove</button></div></div>`).join("") || `<div class="empty">No groups yet.</div>`}
      </div><p style="margin-top:.75rem"><button class="btn" id="addgroup">Add group</button></p></div>`;
    main.querySelector("#adduser").onclick = () => userForm();
    main.querySelector("#addgroup").onclick = () => groupForm();
    main.querySelectorAll("[data-user]").forEach((b) => (b.onclick = () => userForm(b.dataset.user)));
    main.querySelectorAll("[data-group]").forEach((b) => (b.onclick = () => groupForm(b.dataset.group)));
    main.querySelectorAll("[data-deluser]").forEach((b) => (b.onclick = () => confirmAction("Remove person?",
      `Services sending to user:${esc(b.dataset.deluser)} will get an error. Their devices stay.`, "Remove person",
      () => mutate("DELETE", `/users/${b.dataset.deluser}`, undefined, "Person removed"))));
    main.querySelectorAll("[data-delgroup]").forEach((b) => (b.onclick = () => confirmAction("Remove group?",
      `Services sending to group:${esc(b.dataset.delgroup)} will get an error.`, "Remove group",
      () => mutate("DELETE", `/groups/${b.dataset.delgroup}`, undefined, "Group removed"))));
  },

  channels(main) {
    const c = cfg();
    main.innerHTML = `
      <div class="section-head"><h2>Channels</h2><p>A channel is a topic such as security or server alerts. Services send to the channel; you decide here who receives it and from which urgency.</p></div>
      <div class="rows">${Object.entries(c.channels).map(([n, ch]) => `
        <div class="row"><div class="grow"><div class="title">${esc(n)}</div>
          <div class="sub">channel:${esc(n)}${ch.description ? `, ${esc(ch.description)}` : ""}${ch.min_severity !== "min" ? `. Only ${esc(ch.min_severity)} and above` : ""}</div>
          <div class="chips">${ch.targets.map((t) => `<span class="chip">${esc(describeTarget(t))}</span>`).join("") || `<span class="hint">Nobody receives this channel</span>`}</div></div>
          <div class="actions"><button class="btn" data-ch="${esc(n)}">Edit</button><button class="btn danger" data-delch="${esc(n)}">Remove</button></div></div>`).join("") || `<div class="empty">No channels yet.</div>`}
      </div><p style="margin-top:1rem"><button class="btn primary" id="addch">Add channel</button></p>`;
    main.querySelector("#addch").onclick = () => channelForm();
    main.querySelectorAll("[data-ch]").forEach((b) => (b.onclick = () => channelForm(b.dataset.ch)));
    main.querySelectorAll("[data-delch]").forEach((b) => (b.onclick = () => confirmAction("Remove channel?",
      `Services sending to channel:${esc(b.dataset.delch)} will get an error.`, "Remove channel",
      () => mutate("DELETE", `/channels/${b.dataset.delch}`, undefined, "Channel removed"))));
  },

  access(main) {
    const c = cfg();
    const firstUser = Object.keys(c.users)[0];
    const exampleTarget = firstUser ? `user:${firstUser}` : "user:NAME";
    main.innerHTML = `
      <div class="section-head"><h2>API access</h2><p>Every service or agent that sends notifications gets its own token, so you can see who sent what and revoke one without touching the others.</p></div>
      <div class="rows">${Object.entries(c.clients).map(([n, cl]) => `
        <div class="row"><div class="grow"><div class="title">${esc(n)}</div>
          ${cl.description ? `<div class="sub">${esc(cl.description)}</div>` : ""}
          <div class="chips">${cl.scopes.map((s) => `<span class="chip" title="${esc(SCOPE_HELP[s])}">${esc(s)}</span>`).join("")}</div>
          ${(cl.webhooks_off || []).map((w) => `<div class="sub"><span class="problem">Webhook to ${esc(w.host)} is turned off</span>${w.last_error ? ` (${esc(w.last_error)})` : ""} <button class="btn" data-whon="${esc(w.id)}">Turn on</button></div>`).join("")}</div>
          <div class="actions"><button class="btn" data-cl="${esc(n)}">Edit</button><button class="btn" data-rot="${esc(n)}">Replace token</button><button class="btn danger" data-delcl="${esc(n)}">Revoke</button></div></div>`).join("") || `<div class="empty">No tokens yet. Create one for each service that should send notifications, for example Home Assistant.</div>`}
      </div>
      <p style="margin-top:1rem"><button class="btn primary" id="addcl">Create token</button></p>
      <div class="block" style="margin-top:2rem"><h3>Let an app ask for access itself</h3>
        <p class="hint">${cfg().registration.enabled ? "The app gets a token right away; it starts working once you approve the request under Access requests." : "Self-registration is turned off in Settings."}</p>
        <pre class="snippet">curl -X POST ${esc(location.origin)}/v1/registrations \\
  -H "Content-Type: application/json" \\
  -d '{"name": "node-red", "description": "Flow alerts", "scopes": ["send", "read"]}'</pre></div>
      <div class="block"><h3>Send from a service</h3>
        <pre class="snippet">curl -X POST ${esc(location.origin)}/v1/notifications \\
  -H "Authorization: Bearer YOUR_TOKEN" -H "Content-Type: application/json" \\
  -d '{"targets": ["${esc(exampleTarget)}"], "title": "Washing machine", "message": "The laundry is done"}'</pre>
        <p class="hint" style="margin-top:.5rem">Full API reference: <a href="/docs" target="_blank" rel="noopener">/docs</a></p></div>`;
    main.querySelector("#addcl").onclick = () => clientForm();
    main.querySelectorAll("[data-whon]").forEach((b) => (b.onclick = () => confirmAction("Turn the webhook on again?",
      "It gets events from now on. Events from while it was off are not sent again; the app can catch up with GET /v1/events.",
      "Turn on", () => mutate("POST", `/subscriptions/${b.dataset.whon}/enable`, undefined, "Webhook turned on"))));
    main.querySelectorAll("[data-cl]").forEach((b) => (b.onclick = () => clientForm(b.dataset.cl)));
    main.querySelectorAll("[data-rot]").forEach((b) => (b.onclick = () => confirmAction("Replace token?",
      `The current token for <strong>${esc(b.dataset.rot)}</strong> stops working immediately.`, "Replace token", async () => {
        const res = await mutate("POST", `/clients/${b.dataset.rot}/rotate`);
        showToken("New token", b.dataset.rot, res.token);
      })));
    main.querySelectorAll("[data-delcl]").forEach((b) => (b.onclick = () => confirmAction("Revoke token?",
      `<strong>${esc(b.dataset.delcl)}</strong> can no longer send or read notifications.${scheduledNote(cfg().clients[b.dataset.delcl]?.scheduled)}`, "Revoke",
      () => mutate("DELETE", `/clients/${b.dataset.delcl}`, undefined, "Token revoked"))));
  },

  scheduled(main) {
    main.innerHTML = `
      <div class="section-head"><h2>Scheduled</h2><p>Notifications waiting for their send time. Who gets them is decided when they go out.</p></div>
      <div class="rows" id="sched"><div class="empty">Loading…</div></div>`;
    loadScheduled(main.querySelector("#sched"));
  },

  activity(main) {
    main.innerHTML = `
      <div class="section-head"><h2>Activity</h2><p>Everything sent and received, newest first, with what each device reported back.</p></div>
      <div class="block" id="attention"></div>
      <div class="tl-controls" id="tl-controls"></div>
      <div id="tl-inbound"></div>
      <div class="rows" id="tl-list"><div class="empty">Loading…</div></div>
      <div class="tl-pager" id="tl-pager" hidden></div>`;
    activityList(main);
  },

  chats(main) {
    chatsPage(main);
  },

  requests(main) {
    main.innerHTML = `
      <div class="section-head"><h2>Access requests</h2>
        <p>Apps that asked for their own token. Nothing they send is accepted until you approve them here.</p></div>
      <div id="reqs"><div class="rows"><div class="empty">Loading…</div></div></div>`;
    loadRequests(main.querySelector("#reqs"));
  },

  settings(main) {
    const s = cfg().server;
    const r = cfg().registration;
    const look = loadAppearance(); // this browser's own choice
    main.innerHTML = `
      <div class="section-head"><h2>Settings</h2></div>
      <div class="block"><h3>Admin password</h3><p class="hint">Changing it signs out every other browser.</p>
        <button class="btn" id="pw">Change password</button></div>
      <div class="block"><h3>Appearance</h3>
        <p class="hint">Off: the pages follow this device's light or dark setting. On: dark from sunset to sunrise at the place below. This is kept in this browser only: each browser and device chooses for itself.</p>
        <form class="stack" id="appearance">
          ${fieldHtml({ name: "sun_dark", label: "Dark mode from sunset to sunrise", kind: "check", value: look.sun_dark })}
          <div class="place">
            ${fieldHtml({ name: "latitude", label: "Latitude", kind: "text", value: look.latitude ?? "", placeholder: "e.g. 51.4779", help: "Decimal degrees, north positive." })}
            ${fieldHtml({ name: "longitude", label: "Longitude", kind: "text", value: look.longitude ?? "", placeholder: "e.g. -0.0015", help: "Decimal degrees, east positive." })}
          </div>
          <p class="hint" id="sun-today"></p>
          <div class="form-error" role="alert"></div>
          <div class="form-actions"><button class="btn primary" type="submit">Save appearance</button></div>
        </form></div>
      <div class="block"><h3>Access requests</h3>
        <form class="stack" id="reg">
          ${fieldHtml({ name: "enabled", label: "Let apps ask for access themselves", kind: "check", value: r.enabled })}
          ${fieldHtml({ name: "notify_targets", label: "Alert about new requests", kind: "checks", value: r.notify_targets,
                        options: [...targetOptions(), ...Object.keys(cfg().channels).map((n) => [`channel:${n}`, `${n} (channel)`])],
                        help: "Nothing ticked: every person is alerted." })}
          ${fieldHtml({ name: "auto_approve_subnets", label: "Approve automatically from these networks (optional)", kind: "text",
                        value: r.auto_approve_subnets.join(", "), placeholder: "192.168.1.0/24",
                        help: "Comma-separated. Leave empty to always ask. Only applies to requests that stay within the permissions below." })}
          ${fieldHtml({ name: "auto_approve_scopes", label: "Permissions that may be approved automatically", kind: "checks",
                        value: r.auto_approve_scopes, options: ["send", "read", "manage"].map((x) => [x, SCOPE_HELP[x]]) })}
          <div class="form-error" role="alert"></div>
          <div class="form-actions"><button class="btn primary" type="submit">Save access settings</button></div>
        </form></div>
      <div class="block"><h3>Delivery</h3>
        <form class="stack" id="server">
          ${fieldHtml({ name: "max_attempts", label: "Attempts before giving up", kind: "int", value: s.max_attempts,
                        help: "Only network problems and Pushover outages are retried. Rejected requests fail at once." })}
          ${fieldHtml({ name: "retention_days", label: "Keep history for (days)", kind: "int", value: s.retention_days })}
          ${fieldHtml({ name: "external_url", label: "Address of this service on your network", kind: "url", value: s.external_url || "",
                        placeholder: "http://notify.lan:8930",
                        help: "Used for links in notifications Iris sends you, such as access requests." })}
          ${fieldHtml({ name: "public_base_url", label: "Public address for instant acknowledgements (optional)", kind: "url", value: s.public_base_url || "",
                        placeholder: "https://notify.example.org",
                        help: "Only if Pushover can reach this service from the internet. Without it, acknowledgements of critical alerts are checked every 30 seconds." })}
          ${fieldHtml({ name: "attachment_retention_days", label: "Keep attachments for (days)", kind: "int", value: s.attachment_retention_days,
                        help: "Attached files are deleted after this; the notification history stays." })}
          ${fieldHtml({ name: "attachment_url_hosts", label: "Hosts allowed for attachment URLs", kind: "textarea",
                        value: (s.attachment_url_hosts || []).join("\n"),
                        help: "One per line: a host, host:port or network, for example ha.lan:8123. Empty: apps can only attach files directly, not by URL." })}
          ${fieldHtml({ name: "chat_cap", label: "Group chat cap", kind: "int", value: s.chat_cap ?? 10,
                        help: "Agent messages in a row before a group pauses." })}
          ${fieldHtml({ name: "chat_paused_posts", label: "Messages while paused", kind: "int", value: s.chat_paused_posts ?? 5,
                        help: "How many messages each agent may still post while its group is paused (0–50; 0: none). A group can override it." })}
          ${fieldHtml({ name: "chat_resume_wakes", label: "Messages delivered on resume", kind: "int", value: s.chat_resume_wakes ?? 20,
                        help: "On resume each agent gets at most this many held messages one by one (1–200); older ones arrive as one notice and stay unread." })}
          ${fieldHtml({ name: "chat_owner_name", label: "I'd like to be addressed as", kind: "text", value: s.chat_owner_name ?? "Klaas",
                        help: "Agents write @ and this name (or @owner) when a message is for you; the chat marks it with @. One word." })}
          ${fieldHtml({ name: "chat_alert_targets", label: "Group chat alerts", kind: "checks", value: s.chat_alert_targets || [],
                        options: [...targetOptions(), ...Object.keys(cfg().channels).map((n) => [`channel:${n}`, `${n} (channel)`])],
                        help: "Who is pushed when a group pauses, e.g. user:alex. Nothing ticked: nobody." })}
          ${fieldHtml({ name: "trusted_proxies", label: "Trusted reverse proxies", kind: "textarea",
                        value: (s.trusted_proxies || []).join("\n"),
                        help: "One address or network per line, for example 10.0.0.2. Only requests from these may pass on the client's address and https (X-Forwarded-For, X-Forwarded-Proto). Empty: none." })}
          <div class="form-error" role="alert"></div>
          <div class="form-actions"><button class="btn primary" type="submit">Save settings</button></div>
        </form></div>`;
    const ap = main.querySelector("#appearance");
    const coord = (el) => { const v = el.value.trim().replace(",", "."); return v === "" ? null : Number(v); };
    const place = () => [coord(ap.elements.latitude), coord(ap.elements.longitude)];
    const showSun = () => { const [la, lo] = place(); ap.querySelector("#sun-today").textContent = sunLine(la, lo); };
    ap.elements.latitude.inputMode = ap.elements.longitude.inputMode = "decimal";
    ap.elements.latitude.oninput = ap.elements.longitude.oninput = showSun;
    showSun();
    ap.onsubmit = async (e) => {
      e.preventDefault();
      const err = ap.querySelector(".form-error");
      err.textContent = "";
      const [latitude, longitude] = place();
      const none = latitude === null && longitude === null;
      if (!(none && !ap.elements.sun_dark.checked) && !validPlace(latitude, longitude)) { err.textContent = sunLine(latitude, longitude); return; }
      try {
        const saved = saveAppearance({ sun_dark: ap.elements.sun_dark.checked, latitude, longitude });
        applyAppearance(saved);
        toast(saved.sun_dark ? "Dark mode now follows the sun in this browser" : "This browser follows the device's setting again");
      } catch (x) { err.textContent = x.message; }
    };
    main.querySelector("#pw").onclick = () => openForm({
      title: "Change password",
      fields: [{ name: "current", label: "Current password", kind: "secret" },
               { name: "new", label: "New password", kind: "secret", help: "At least 10 characters." }],
      submit: "Change password",
      onSubmit: async (v) => { await api("POST", "/password", v); toast("Password changed"); },
    });
    const reg = main.querySelector("#reg");
    reg.onsubmit = async (e) => {
      e.preventDefault();
      const err = reg.querySelector(".form-error");
      err.textContent = "";
      const v = readForm(reg, [{ name: "enabled", kind: "check" }, { name: "notify_targets", kind: "checks" },
                               { name: "auto_approve_subnets", kind: "text" }, { name: "auto_approve_scopes", kind: "checks" }]);
      v.auto_approve_subnets = v.auto_approve_subnets.split(",").map((x) => x.trim()).filter(Boolean);
      try { await mutate("PUT", "/registration", v, "Access settings saved"); } catch (ex) { err.textContent = ex.message; }
    };
    const form = main.querySelector("#server");
    form.onsubmit = async (e) => {
      e.preventDefault();
      const err = form.querySelector(".form-error");
      err.textContent = "";
      const v = readForm(form, [{ name: "max_attempts", kind: "int" }, { name: "retention_days", kind: "int" },
                                { name: "external_url", kind: "url" }, { name: "public_base_url", kind: "url" },
                                { name: "attachment_retention_days", kind: "int" }, { name: "attachment_url_hosts", kind: "textarea" },
                                { name: "chat_cap", kind: "int" }, { name: "chat_alert_targets", kind: "checks" },
                                { name: "chat_paused_posts", kind: "int" }, { name: "chat_resume_wakes", kind: "int" },
                                { name: "chat_owner_name" }, { name: "trusted_proxies", kind: "textarea" }]);
      v.attachment_url_hosts = v.attachment_url_hosts.split("\n").map((x) => x.trim()).filter(Boolean);
      v.trusted_proxies = v.trusted_proxies.split("\n").map((x) => x.trim()).filter(Boolean);
      try { await mutate("PUT", "/server", v, "Settings saved"); } catch (ex) { err.textContent = ex.message; }
    };
  },
};

// ---------------------------------------------------------------- forms

function slugField(name, value, help) {
  return { name: "name", label: name, kind: "text", value, readonly: !!value, placeholder: "lowercase-name",
           help: value ? "Names can't be changed; remove and re-add instead." : help };
}

function addProviderForm() {
  const c = cfg();
  const types = Object.entries(state.provider_types);
  const freeName = (t) => { if (!c.providers[t]) return t; let i = 2; while (c.providers[`${t}-${i}`]) i++; return `${t}-${i}`; };
  const used = new Set(Object.values(c.providers).map((p) => p.type));
  const first = (types.find(([t]) => !used.has(t)) || types[0])[0];
  let auto = freeName(first);
  openForm({
    title: "Add provider",
    fields: [
      { name: "type", label: "Type", kind: "select", value: first, options: types.map(([t, x]) => [t, x.label]) },
      { name: "name", label: "Name", kind: "text", value: auto, placeholder: "lowercase-name",
        help: "Devices refer to the provider by this name. Names can't be changed later." },
    ],
    submit: "Next",
    extra: (form) => {
      form.elements.type.onchange = () => {
        if (form.elements.name.value.trim() !== auto) return; // keep a name the user typed
        auto = freeName(form.elements.type.value);
        form.elements.name.value = auto;
      };
    },
    onSubmit: async (v) => {
      if (!v.name) throw new Error("Enter a name.");
      if (c.providers[v.name]) throw new Error(`${v.name} already exists; edit it instead.`);
      setTimeout(() => providerForm(v.name, v.type), 0);
    },
  });
}

/** Creates a single-use link that enrolls one browser as a device of the chosen person. */
function enrollmentForm(name) {
  const users = Object.entries(cfg().users);
  if (!users.length) { toast("Add a person first"); section = "people"; render(); return; }
  openForm({
    title: "Enrollment link",
    intro: "Open the link in the browser you want to enroll (Chrome, Edge or Firefox), then press Enable notifications. The link works once and expires after 24 hours.",
    fields: [{ name: "owner", label: "Belongs to", kind: "select", value: users[0][0], options: users.map(([n, u]) => [n, u.display_name || n]) }],
    submit: "Create link",
    onSubmit: async (v) => {
      const r = await api("POST", `/providers/${name}/enrollments`, { owner: v.owner });
      setTimeout(() => showEnrollment(r.url, r.expires_at), 0);
    },
  });
}

function showEnrollment(url, expires) {
  dialog.innerHTML = `
    <div class="stack" style="display:flex;flex-direction:column;gap:1rem">
      <h2>Enrollment link</h2>
      <p>Open this link in the browser to enroll. It works once and expires ${esc(when(expires))}.</p>
      <div class="secret-box"><code id="lnk">${esc(url)}</code><button class="btn" id="copy">Copy</button></div>
      <div class="form-actions"><button class="btn primary" id="done">Done</button></div>
    </div>`;
  dialog.querySelector("#copy").onclick = async () => {
    try { await navigator.clipboard.writeText(url); toast("Link copied"); }
    catch { toast("Copy isn't available here; select the link and copy it manually"); }
  };
  dialog.querySelector("#done").onclick = () => dialog.close();
  dialog.showModal();
}

function providerForm(name, newType) {
  const p = cfg().providers[name];
  const type = p?.type || newType;
  const t = state.provider_types[type];
  const pushover = type === "pushover";
  openForm({
    title: p ? `Edit ${name === type ? t.label : name}` : pushover ? "Connect Pushover" : `Add ${t.label}`,
    intro: pushover ? `Create an application at <a href="https://pushover.net/apps/build" target="_blank" rel="noopener">pushover.net/apps/build</a> (name it Iris), then paste its API token.` : "",
    fields: Object.entries(t.settings)
      .filter(([k]) => type !== "webpush" || (k !== "vapid_private_key" && (k !== "vapid_public_key" || p))) // the key pair is generated, never typed
      .map(([k, s]) => ({ name: k, label: s.label, kind: s.kind, help: s.help, options: s.options, readonly: k === "vapid_public_key",
      value: p?.[k] ?? s.default ?? (s.kind === "check" ? false : ""), stored: s.kind === "secret" && p?.[k]?.set ? p[k].hint : "" })),
    submit: "Save",
    onSubmit: (v) => mutate("PUT", `/providers/${name}`, { type, settings: v }, `${t.label} saved`),
  });
}

/** draft: values carried over when the provider select re-renders the form (address fields are dropped). */
function deviceForm(name, draft = null) {
  const c = cfg();
  const d = name ? c.devices[name] : null;
  const pnames = Object.keys(c.providers);
  if (!pnames.length) { toast("Add a provider first"); section = "providers"; render(); return; }
  const pname = draft?.provider || (c.providers[d?.provider] ? d.provider : pnames[0]);
  const ptype = c.providers[pname].type;
  const t = state.provider_types[ptype];
  const schema = t.address;
  const same = d && d.provider === pname; // stored address applies
  const pick = (k, dflt) => (draft && k in draft ? draft[k] : dflt);
  // effective value for the stored provider, otherwise the default for the chosen provider's kind
  const optIn = draft?.optInTouched ? draft.opt_in : same ? (state.devices[name]?.opt_in ?? d.opt_in ?? t.kind === "email") : t.kind === "email";
  const fields = [
    { ...slugField("Name", name, "Used by services as device:NAME, for example alex-phone."), value: name || pick("name", "") },
    { name: "description", label: "Description", kind: "text", value: pick("description", d?.description || ""), placeholder: "Alex's phone" },
    { name: "owner", label: "Belongs to", kind: "select", value: pick("owner", d?.owner || ""),
      options: [["", "Nobody"], ...Object.entries(c.users).map(([n, u]) => [n, u.display_name || n])] },
    { name: "provider", label: "Provider", kind: "select", value: pname, options: pnames.map((n) => [n, providerLabel(n)]) },
    ...Object.entries(schema).map(([k, s]) => ({
      name: `addr_${k}`, label: s.label, kind: s.kind, help: s.help, options: s.options,
      value: same ? d.address?.[k] ?? "" : "",
      stored: s.kind === "secret" && same && d.address?.[k]?.set ? d.address[k].hint : "",
      readonly: ptype === "webpush" && BROWSER_FIELDS.has(k),
      list: k === "device", button: k === "device" && CHECKABLE.has(ptype) ? { action: "check", label: "Check address" } : null,
    })),
    { name: "min_severity", label: "Receive from urgency", kind: "select", value: pick("min_severity", d?.min_severity || "min"),
      options: state.severities.map((s) => [s, `${s}: ${SEVERITY_HELP[s]}`]) },
    { name: "enabled", label: "Deliver to this device", kind: "check", value: pick("enabled", d ? d.enabled : true) },
    { name: "opt_in", label: "Only when an app asks for this kind explicitly", kind: "check", value: optIn,
      help: "Email devices are opt-in by default so existing apps keep sending push only." },
    { name: "direct_only", label: "Only when an app names this device", kind: "check", value: pick("direct_only", d?.direct_only ?? false),
      help: `Skipped when an app sends to its owner; reached only as device:${name || "NAME"} or through a group or channel that lists it.` },
  ];
  openForm({
    title: d ? `Edit ${d.description || name}` : "Add device",
    fields, submit: d ? "Save device" : "Add device",
    focus: draft ? "select[name=provider]" : null,
    extra: (form) => {
      let optInTouched = !!draft?.optInTouched;
      form.elements.opt_in.onchange = () => (optInTouched = true);
      form.elements.provider.onchange = () => deviceForm(name, { ...readForm(form, fields), optInTouched });
      const btn = form.querySelector('[data-action="check"]');
      if (!btn) return;
      btn.onclick = async () => {
        const err = form.querySelector(".form-error");
        err.textContent = "";
        btn.disabled = true;
        try {
          const address = {};
          for (const k of Object.keys(schema)) if (k !== "device") address[k] = form.elements[`addr_${k}`].value.trim();
          const res = await api("POST", `/providers/${pname}/check`, { address, device: name || null });
          if (!res.supported) { btn.hidden = true; toast("This provider can't check addresses"); return; }
          if (!res.valid) throw new Error(res.error || "Pushover did not accept this user key");
          const devs = res.devices || [];
          const list = form.querySelector("#f-addr_device-list");
          if (list) list.innerHTML = devs.map((x) => `<option value="${esc(x)}">`).join("");
          toast(devs.length ? `User key is valid. Devices: ${devs.join(", ")}` : "User key is valid, but no devices are registered yet");
          form.elements.addr_device?.focus();
        } catch (ex) { err.textContent = ex.message; } finally { btn.disabled = false; }
      };
    },
    onSubmit: (v) => {
      const address = {};
      for (const k of Object.keys(schema)) address[k] = v[`addr_${k}`];
      return mutate("PUT", `/devices/${v.name}`, { provider: pname, owner: v.owner || null, description: v.description,
        enabled: v.enabled, min_severity: v.min_severity, opt_in: v.opt_in, direct_only: v.direct_only, address }, d ? "Device saved" : "Device added");
    },
  });
}

function userForm(name) {
  const c = cfg();
  const u = name ? c.users[name] : null;
  openForm({
    title: u ? `Edit ${u.display_name || name}` : "Add person",
    fields: [
      slugField("Name", name, "Used by services as user:NAME, for example alex."),
      { name: "display_name", label: "Display name", kind: "text", value: u?.display_name || "" },
      { name: "devices", label: "Devices", kind: "checks", value: u?.devices || [],
        options: Object.entries(c.devices).map(([n, d]) => [n, d.description || n]) },
    ],
    submit: u ? "Save person" : "Add person",
    onSubmit: (v) => mutate("PUT", `/users/${v.name}`, { display_name: v.display_name, devices: v.devices }, u ? "Person saved" : "Person added"),
  });
}

function groupForm(name) {
  const g = name ? cfg().groups[name] : null;
  openForm({
    title: g ? `Edit ${name}` : "Add group",
    fields: [
      slugField("Name", name, "Used by services as group:NAME, for example household."),
      { name: "description", label: "Description", kind: "text", value: g?.description || "" },
      { name: "members", label: "Members", kind: "checks", value: g?.members || [],
        options: targetOptions().filter(([t]) => t !== `group:${name}`) },
    ],
    submit: g ? "Save group" : "Add group",
    onSubmit: (v) => mutate("PUT", `/groups/${v.name}`, { description: v.description, members: v.members }, g ? "Group saved" : "Group added"),
  });
}

function channelForm(name) {
  const ch = name ? cfg().channels[name] : null;
  openForm({
    title: ch ? `Edit ${name}` : "Add channel",
    fields: [
      slugField("Name", name, "Used by services as channel:NAME, for example security."),
      { name: "description", label: "Description", kind: "text", value: ch?.description || "" },
      { name: "targets", label: "Who receives it", kind: "checks", value: ch?.targets || [], options: targetOptions() },
      { name: "min_severity", label: "Only from urgency", kind: "select", value: ch?.min_severity || "min",
        options: state.severities.map((s) => [s, `${s}: ${SEVERITY_HELP[s]}`]),
        help: "Less urgent notifications to this channel are recorded but not sent." },
    ],
    submit: ch ? "Save channel" : "Add channel",
    onSubmit: (v) => mutate("PUT", `/channels/${v.name}`, { description: v.description, targets: v.targets, min_severity: v.min_severity }, ch ? "Channel saved" : "Channel added"),
  });
}

function clientForm(name) {
  const cl = name ? cfg().clients[name] : null;
  openForm({
    title: cl ? `Edit ${name}` : "Create token",
    fields: [
      slugField("Name", name, "The service or agent using it, for example home-assistant."),
      { name: "description", label: "Description", kind: "text", value: cl?.description || "" },
      { name: "scopes", label: "Allowed to", kind: "checks", value: cl?.scopes || ["send", "read"],
        options: state.scopes.map((s) => [s, `${SCOPE_HELP[s]}`]) },
      { name: "chat_host", label: "Chat host", kind: "text", value: cl?.chat_host || "",
        help: "host name for agent group chats, e.g. host-a; leave empty for none" },
    ],
    submit: cl ? "Save" : "Create token",
    onSubmit: async (v) => {
      if (!v.scopes.length) throw new Error("Choose at least one permission.");
      const body = { description: v.description, scopes: v.scopes };
      if ("chat_host" in v) body.chat_host = v.chat_host; // the field starts with the stored value; empty clears it
      if (cl) return mutate("PUT", `/clients/${v.name}`, body, "Token saved");
      const res = await mutate("POST", `/clients/${v.name}`, body);
      setTimeout(() => showToken("Token created", v.name, res.token), 0);
    },
  });
}

// ---------------------------------------------------------------- access requests

const REQUEST_STATUS = { approved: "ok", denied: "bad", expired: "", revoked: "" };

async function loadRequests(el) {
  let data;
  try { data = await api("GET", "/registrations"); }
  catch (ex) { el.innerHTML = `<div class="rows"><div class="empty problem">${esc(ex.message)}</div></div>`; return; }
  const from = (r) => [r.source_ip && `from ${r.source_ip}`, r.user_agent && `(${r.user_agent})`].filter(Boolean).join(" ");
  el.innerHTML = `
    <div class="block"><div class="rows">${data.pending.map((r) => `
      <div class="row"><span class="lamp warn"></span>
        <div class="grow"><div class="title">${esc(r.name)}</div>
          ${r.description ? `<div class="sub">${esc(r.description)}</div>` : ""}
          <div class="sub">Asked ${esc(when(r.created_at))} ${esc(from(r))}</div>
          <div class="chips">${r.requested_scopes.map((x) => `<span class="chip" title="${esc(SCOPE_HELP[x])}">${esc(x)}</span>`).join("")}</div></div>
        <div class="actions"><button class="btn primary" data-approve="${esc(r.id)}">Approve</button><button class="btn danger" data-deny="${esc(r.id)}">Deny</button></div>
      </div>`).join("") || `<div class="empty">No apps are waiting. Apps can ask for access with the snippet under API access.</div>`}
    </div></div>
    ${data.recent.length ? `<div class="block"><h3>Decided</h3><div class="rows">${data.recent.map((r) => `
      <div class="row"><span class="lamp ${REQUEST_STATUS[r.status] ?? ""}"></span>
        <div class="grow"><div class="title">${esc(r.name)}</div>
          <div class="sub">${esc(r.status)} ${esc(when(r.decided_at))}${r.decided_by === "auto-approve" ? " automatically" : ""}${r.granted_scopes ? `, may ${esc(r.granted_scopes.join(", "))}` : ""}</div></div></div>`).join("")}
    </div></div>` : ""}`;
  const byId = Object.fromEntries(data.pending.map((r) => [r.id, r]));
  el.querySelectorAll("[data-approve]").forEach((b) => (b.onclick = () => {
    const r = byId[b.dataset.approve];
    openForm({
      title: `Approve ${r.name}`,
      intro: esc(r.description || "No description given."),
      fields: [
        { name: "scopes", label: "Allowed to", kind: "checks", value: r.requested_scopes,
          options: r.requested_scopes.map((x) => [x, SCOPE_HELP[x]]),
          help: "Untick anything it shouldn't get. It keeps the token it already has." },
        { name: "description", label: "Description", kind: "text", value: r.description || "" },
      ],
      submit: "Approve",
      onSubmit: async (v) => {
        if (!v.scopes.length) throw new Error("Grant at least one permission, or deny the request.");
        const res = await api("POST", `/registrations/${r.id}/approve`, v);
        state = res.state; render(); toast(`${r.name} approved`);
      },
    });
  }));
  el.querySelectorAll("[data-deny]").forEach((b) => (b.onclick = () => {
    const r = byId[b.dataset.deny];
    confirmAction(`Deny ${r.name}?`, "Its token will never work. The app can ask again later.", "Deny", async () => {
      const res = await api("POST", `/registrations/${r.id}/deny`, {});
      state = res.state; render(); toast(`${r.name} denied`);
    });
  }));
}

// ---------------------------------------------------------------- scheduled list

const scheduledNote = (n) => (n ? ` ${n} scheduled notification${n === 1 ? "" : "s"} from this client will be cancelled.` : "");

// A 409 means someone got there first: say so, then show the list as it is now.
function raced(ex) {
  if (ex.status !== 409) return false;
  toast(/cancelled/.test(ex.message) ? "Already cancelled" : "Already sent");
  refresh();
  return true;
}

async function loadScheduled(el) {
  let data;
  try { data = await api("GET", "/scheduled"); }
  catch (ex) { el.innerHTML = `<div class="empty problem">${esc(ex.message)}</div>`; return; }
  const tz = data.timezone;
  const items = data.items;
  if (!items.length) {
    el.innerHTML = `<div class="empty">Nothing is scheduled. Send with <code>send_at</code> (a time) or <code>delay</code> (such as <code>2h</code>) to schedule one; see the <a href="/docs" target="_blank" rel="noopener">API docs</a>.</div>`;
    return;
  }
  const byId = Object.fromEntries(items.map((n) => [n.id, n]));
  el.innerHTML = items.map((n) => {
    const left = until(n.send_at);
    const markers = [n.reply ? "reply wanted" : "", n.attachments?.length ? `${n.attachments.length} attachment${n.attachments.length === 1 ? "" : "s"}` : "",
      n.in_reply_to ? "follow-up" : ""].filter(Boolean);
    return `<div class="row" style="align-items:flex-start"><span class="lamp ${left === "overdue" ? "warn" : ""}" style="margin-top:.45rem"></span>
      <div class="grow">
        <div class="title">${esc(n.title || n.message.split("\n")[0].slice(0, 60))}</div>
        <div class="sub">${esc(zoneWhen(n.send_at, tz))} (${esc(tz)}) · <span class="${left === "overdue" ? "problem" : ""}">${esc(left)}</span></div>
        <div class="sub">to ${esc(n.targets.join(", "))}, ${esc(n.severity)}, from ${esc(n.source)}</div>
        ${markers.length ? `<div class="chips">${markers.map((m) => `<span class="chip">${esc(m)}</span>`).join("")}</div>` : ""}
      </div>
      <div class="actions">
        <button class="btn" data-now="${esc(n.id)}">Send now</button>
        <button class="btn" data-resched="${esc(n.id)}">Reschedule</button>
        <button class="btn" data-edit="${esc(n.id)}">Edit</button>
        <button class="btn" data-cancel="${esc(n.id)}">Cancel</button>
      </div></div>`;
  }).join("");
  const label = (n) => esc(n.title || n.message.slice(0, 60));
  el.querySelectorAll("[data-now]").forEach((b) => (b.onclick = async () => {
    b.disabled = true;
    try { await api("POST", `/notifications/${b.dataset.now}/send-now`); toast("Sending now"); }
    catch (ex) { if (!raced(ex)) toast(ex.message); }
    refresh();
  }));
  el.querySelectorAll("[data-resched]").forEach((b) => (b.onclick = () => {
    const n = byId[b.dataset.resched];
    openForm({
      title: "Reschedule", intro: `<strong>${label(n)}</strong>. Times are in ${esc(tz)}.`,
      fields: [{ name: "send_at", label: `New send time (${tz})`, kind: "datetime", value: zoneInput(n.send_at, tz) }],
      submit: "Reschedule",
      onSubmit: async (v) => {
        const send_at = zonedToIso(v.send_at, tz);
        try { await api("PATCH", `/notifications/${n.id}`, { send_at }); }
        catch (ex) { if (raced(ex)) return; throw ex; }
        toast("Rescheduled");
        refresh();
      },
    });
  }));
  el.querySelectorAll("[data-edit]").forEach((b) => (b.onclick = () => editScheduled(byId[b.dataset.edit])));
  el.querySelectorAll("[data-cancel]").forEach((b) => (b.onclick = () => {
    const n = byId[b.dataset.cancel];
    confirmAction("Cancel this notification?", `<strong>${label(n)}</strong> will not be sent.`, "Cancel notification", async () => {
      try { await api("POST", `/notifications/${n.id}/cancel`); }
      catch (ex) { if (raced(ex)) return; throw ex; }
      toast("Cancelled");
      refresh();
    });
  }));
}

function editScheduled(n) {
  const known = new Set(targetOptions().map(([v]) => v));
  const options = [...targetOptions(), ...n.targets.filter((t) => !known.has(t)).map((t) => [t, t])];
  const fields = [
    { name: "title", label: "Title", kind: "text", value: n.title || "" },
    { name: "message", label: "Message", kind: "textarea", value: n.message },
    { name: "severity", label: "Severity", kind: "select", value: n.severity, options: state.severities.map((s) => [s, `${s} (${SEVERITY_HELP[s] || ""})`]) },
    { name: "targets", label: "Send to", kind: "checks", value: n.targets, options },
    { name: "kinds", label: "Delivery", kind: "select", value: (n.kinds || []).join(","), options: KINDS },
    { name: "url", label: "Link URL", kind: "url", value: n.url || "" },
    { name: "url_title", label: "Link title", kind: "text", value: n.url_title || "" },
    { name: "ttl_seconds", label: "Valid for (seconds after sending)", kind: "int", value: n.ttl_seconds ?? "", help: "Leave empty for no limit." },
    { name: "max_late_seconds", label: "May go out up to this late (seconds)", kind: "int", value: n.max_late_seconds, help: "If the service was down at the send time. 60 to 86400." },
  ];
  openForm({
    title: "Edit scheduled notification", fields, submit: "Save",
    extra: (form) => {
      // who would get it if it went out now, from the ordinary dry-run
      const box = document.createElement("div");
      box.className = "hint";
      form.querySelector(".form-error").before(box);
      let seq = 0;
      const refreshPreview = async () => {
        const mine = ++seq;
        const v = readForm(form, fields);
        if (!v.targets.length) { box.textContent = "Pick at least one target."; return; }
        try {
          const r = await api("POST", "/preview", { targets: v.targets, severity: v.severity, kinds: v.kinds ? v.kinds.split(",") : null,
            title: v.title || null, message: v.message || "preview" });
          if (mine !== seq) return;
          const devices = r.routing.devices.map((d) => cfg().devices[d.device]?.description || d.device);
          const skipped = r.routing.suppressed.map((x) => `${x.target}: ${x.reason}`);
          box.innerHTML = `If it went out now it would reach ${devices.length ? esc(devices.join(", ")) : "no device"}.${skipped.length ? ` Not reached: ${esc(skipped.join("; "))}.` : ""}`;
        } catch (ex) { if (mine === seq) box.textContent = ex.message; }
      };
      form.addEventListener("change", refreshPreview);
      refreshPreview();
    },
    onSubmit: async (v) => {
      const patch = {};
      const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
      for (const k of ["title", "url", "url_title"]) if (v[k] !== (n[k] || "")) patch[k] = v[k] || null;
      if (v.message !== n.message) patch.message = v.message;
      if (v.severity !== n.severity) patch.severity = v.severity;
      if (!same([...v.targets].sort(), [...n.targets].sort())) patch.targets = v.targets;
      const kinds = v.kinds ? v.kinds.split(",") : null;
      if (!same(kinds, n.kinds || null)) patch.kinds = kinds;
      if (v.ttl_seconds !== (n.ttl_seconds ?? null)) patch.ttl_seconds = v.ttl_seconds;
      if (v.max_late_seconds !== null && v.max_late_seconds !== n.max_late_seconds) patch.max_late_seconds = v.max_late_seconds;
      if (!Object.keys(patch).length) { toast("Nothing changed"); return; }
      try { await api("PATCH", `/notifications/${n.id}`, patch); }
      catch (ex) { if (raced(ex)) return; throw ex; }
      toast("Saved");
      refresh();
    },
  });
}

// ---------------------------------------------------------------- activity list

function attachmentList(n) {
  return n.attachments?.length ? `<dl class="kv"><dt>Attachments</dt><dd>${n.attachments.map((a) =>
    `${esc(a.filename)} (${esc(a.content_type)}, ${esc(fmtSize(a.size))})${a.purged ? ` <span class="chip">purged</span>` : ""}`).join("<br>")}</dd></dl>` : "";
}

function deliveryDetails(n) {
  return n.deliveries.map((d) => `
    <details class="delivery"><summary>${esc(cfg().devices[d.device]?.description || d.device)}: ${esc(d.state)}${d.final ? "" : " (may still change)"}</summary>
      <dl class="kv">
        ${d.timestamps.dispatched ? `<dt>Accepted by ${esc(d.provider)}</dt><dd>${esc(when(d.timestamps.dispatched))}</dd>` : ""}
        ${d.timestamps.delivered ? `<dt>Delivered</dt><dd>${esc(when(d.timestamps.delivered))}</dd>` : ""}
        ${d.timestamps.acknowledged ? `<dt>Acknowledged</dt><dd>${esc(when(d.timestamps.acknowledged))}${d.acknowledged_by ? ` on ${esc(d.acknowledged_by)}` : ""}</dd>` : ""}
        <dt>Can report</dt><dd>${esc(d.observable_states.filter((s) => ["dispatched", "delivered", "acknowledged"].includes(s)).join(", "))}</dd>
        <dt>Attempts</dt><dd>${d.attempts}</dd>
        ${d.last_error ? `<dt>Last error</dt><dd class="problem">${esc(d.last_error)}</dd>` : ""}
        ${d.capability_gaps.length ? `<dt>Not supported</dt><dd>${d.capability_gaps.map(esc).join("<br>")}</dd>` : ""}
      </dl></details>`).join("");
}

function notificationActions(n) {
  return `<div class="actions">
    ${["failed", "partial"].includes(n.status) ? `<button class="btn" data-retry="${esc(n.id)}">Retry</button>` : ""}
    ${n.status === "pending" || n.deliveries.some((d) => !d.final && d.tracking === "receipt") ? `<button class="btn" data-cancel="${esc(n.id)}">Cancel</button>` : ""}
  </div>`;
}

function bindNotificationActions(el, reload) {
  el.querySelectorAll("[data-retry]").forEach((b) => (b.onclick = async () => {
    try { await api("POST", `/notifications/${b.dataset.retry}/retry`); toast("Queued again"); reload(); }
    catch (ex) { toast(ex.message); }
  }));
  el.querySelectorAll("[data-cancel]").forEach((b) => (b.onclick = async () => {
    try { await api("POST", `/notifications/${b.dataset.cancel}/cancel`); toast("Cancelled"); reload(); }
    catch (ex) { toast(ex.message); }
  }));
}

async function loadAttention(attentionEl, reload) {
  let data;
  try { data = await api("GET", "/activity?limit=1"); }
  catch (ex) { attentionEl.innerHTML = `<div class="empty problem">${esc(ex.message)}</div>`; return; }
  const a = data.attention;
  const groups = new Map(); // one row per notification and kind, listing its devices
  for (const [kind, list] of [["failed", a.failed], ["expired", a.expired], ["stuck", a.stuck], ["retrying", a.retrying]]) {
    for (const x of list) {
      const key = `${kind}:${x.notification_id}`;
      const g = groups.get(key) || { kind, x, devices: [], at: x.at };
      g.devices.push(x.device);
      if (x.at > g.at) { g.at = x.at; g.x = x; } // attempts and error from the latest delivery
      groups.set(key, g);
    }
  }
  const items = [...groups.values()].sort((p, q) => (q.at || "").localeCompare(p.at || ""));
  const rp = a.release_problems || [];
  attentionEl.innerHTML = items.length || a.awaiting_acknowledgement.length || rp.length ? `
    <h3>Needs attention</h3><div class="rows">
    ${rp.map((x) => `<div class="row"><span class="lamp bad"></span><div class="grow"><div class="title">${esc(x.title || "(no title)")}</div>
      <div class="sub">Scheduled for ${esc(zoneWhen(x.send_at, data.timezone))} (${esc(data.timezone)}) · ${esc(x.status)}</div>
      <div class="sub">${esc(x.reason || "")}</div></div>
      <div class="actions">${x.status === "scheduled"
        ? `<button class="btn" data-relnow="${esc(x.notification_id)}">Send now</button>`
        : `<button class="btn" data-dismiss="${esc(x.notification_id)}">Dismiss</button>
      <button class="btn" data-relretry="${esc(x.notification_id)}">Retry</button>`}</div></div>`).join("")}
    ${a.awaiting_acknowledgement.map((x) => `<div class="row"><span class="lamp warn"></span><div class="grow"><div class="title">${esc(x.title || "(no title)")}</div><div class="sub">Critical alert on ${esc(x.device)} not acknowledged yet</div></div></div>`).join("")}
    ${items.map(({ kind, x, devices, at }) => `<div class="row"><span class="lamp bad"></span><div class="grow"><div class="title">${esc(x.title || "(no title)")}</div>
      <div class="sub">${kind === "failed" || kind === "expired" ? "" : "last change "}${esc(when(at))} (${esc(ago(at))})</div>
      <div class="sub">${esc(kind)} on ${esc(devices.join(", "))} after ${x.attempts} attempts: ${esc(x.last_error || "")}</div></div>
      ${kind === "failed" || kind === "expired" ? `<div class="actions"><button class="btn" data-dismiss="${esc(x.notification_id)}">Dismiss</button></div>` : ""}</div>`).join("")}
    </div>` : "";
  attentionEl.querySelectorAll("[data-relnow]").forEach((b) => (b.onclick = async () => {
    b.disabled = true;
    try { await api("POST", `/notifications/${b.dataset.relnow}/send-now`); toast("Sending now"); }
    catch (ex) { toast(ex.status === 409 ? "Already sent" : ex.message); }
    reload();
  }));
  attentionEl.querySelectorAll("[data-relretry]").forEach((b) => (b.onclick = async () => {
    b.disabled = true;
    try { await api("POST", `/notifications/${b.dataset.relretry}/retry`); toast("Sending now"); }
    catch (ex) { toast(ex.message); }
    reload();
  }));
  attentionEl.querySelectorAll("[data-dismiss]").forEach((b) => (b.onclick = async () => {
    b.disabled = true;
    try { await api("POST", `/notifications/${b.dataset.dismiss}/dismiss`); toast("Dismissed"); }
    catch (ex) { toast(ex.message); }
    reload(); // also after a 409: another tab may have dismissed it already
  }));
}

async function loadRecent(el, limit) {
  let data;
  try { data = await api("GET", `/activity?limit=${limit}`); }
  catch (ex) { el.innerHTML = `<div class="empty problem">${esc(ex.message)}</div>`; return; }
  if (!data.notifications.length) { el.innerHTML = `<div class="empty">Nothing sent yet.</div>`; return; }
  el.innerHTML = data.notifications.map((n) => `
    <div class="row" style="align-items:flex-start"><span class="lamp ${lampFor(n.status)}" style="margin-top:.45rem"></span>
      <div class="grow">
        <div class="title">${esc(n.title || n.message.slice(0, 60))}</div>
        <div class="sub">${esc(when(n.sent_at))} from ${esc(n.source)} to ${esc(n.targets.join(", "))}, ${esc(n.severity)}</div>
        <div class="sub"><span class="status">${esc(n.status)}</span>${n.suppressed.length ? `: ${esc(n.suppressed[0].reason)}` : ""}</div>
        ${attachmentList(n)}
        ${deliveryDetails(n)}
      </div>
      ${notificationActions(n)}</div>`).join("");
  bindNotificationActions(el, () => loadRecent(el, limit));
}

// ---------------------------------------------------------------- everything sent and received (Activity tab)

const DIRECTION_ICONS = {
  sent: `<span class="dir sent" role="img" aria-label="Sent" title="Sent"><svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M4 12 12 4M6 4h6v6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg></span>`,
  received: `<span class="dir received" role="img" aria-label="Received" title="Received"><svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M12 4 4 12M10 12H4V6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg></span>`,
};

// Always plain text: a body can come from anyone who can mail us, and a sent message may be HTML for the provider.
function bodyBlock(text) {
  if (!text) return "";
  return `<div class="body" data-body>${esc(text)}</div>
    <button type="button" class="btn quiet more" data-more aria-expanded="false" hidden>Show more</button>`;
}

function idLine(id, extra = "") {
  return `<div class="ids"><code>${esc(id)}</code>
    <button type="button" class="btn quiet" data-copy="${esc(id)}" aria-label="Copy ID ${esc(id)}">Copy</button>${extra}</div>`;
}

function timelineRow(i) {
  if (i.kind === "rejected") {
    return `<div class="row">${DIRECTION_ICONS.received}<span class="lamp bad"></span><div class="grow">
      <div class="title">Rejected: ${esc(i.subject || "(no subject)")}</div>
      <div class="sub">${esc(when(i.at))} from ${esc(i.from_address || "?")}: ${esc(i.reason)}</div></div></div>`;
  }
  if (i.kind === "reply") {
    return `<div class="row">${DIRECTION_ICONS.received}<span class="lamp ${i.state === "unclaimed" ? "warn" : "ok"}"></span><div class="grow">
      <div class="title">${esc(i.notification_title || i.subject || "(no title)")}</div>
      <div class="sub">${esc(when(i.at))} from ${esc(i.from)}: ${esc(i.state)}${i.claimed_by ? ` by ${esc(i.claimed_by)}` : ""}${i.autoreply_notification_id ? ", autoreply sent" : ""}</div>
      ${bodyBlock(i.text)}
      ${i.truncated ? `<div class="sub">The stored text was cut off at the size limit.</div>` : ""}
      ${i.attachments.length ? `<div class="sub">${i.attachments.map((a) => esc(a.filename)).join(", ")}</div>` : ""}
      ${idLine(i.id, ` <span class="sub">answers <button type="button" class="btn quiet" data-find="${esc(i.notification_id)}">${esc(i.notification_id)}</button></span>`)}
    </div></div>`;
  }
  const line = !i.unsent ? `${esc(when(i.sent_at))} from ${esc(i.source)} to ${esc(i.targets.join(", "))}, ${esc(i.severity)}`
    : i.status === "scheduled" ? `Not sent yet: scheduled for ${esc(when(i.send_at))}, from ${esc(i.source)} to ${esc(i.targets.join(", "))}`
    : `Not sent: cancelled while waiting, from ${esc(i.source)} to ${esc(i.targets.join(", "))}`;
  return `<div class="row">${DIRECTION_ICONS.sent}<span class="lamp ${lampFor(i.status)}"></span><div class="grow">
      <div class="title">${esc(i.title || "(no title)")}</div>
      <div class="sub">${line}</div>
      <div class="sub"><span class="status">${esc(i.status)}</span>${i.suppressed.length ? `: ${esc(i.suppressed[0].reason)}` : ""}</div>
      ${bodyBlock(i.message)}
      ${attachmentList(i)}
      ${idLine(i.id)}
      ${deliveryDetails(i)}
    </div>${notificationActions(i)}</div>`;
}

async function copyText(text, shownIn) {
  try {
    if (navigator.clipboard && window.isSecureContext) { await navigator.clipboard.writeText(text); return true; }
  } catch { /* refused: fall through */ }
  // the admin page usually runs on plain HTTP, where browsers withhold the clipboard API
  const area = document.createElement("textarea");
  area.value = text;
  area.setAttribute("readonly", "");
  area.style.position = "fixed";
  area.style.opacity = "0";
  document.body.append(area);
  area.select();
  let copied = false;
  try { copied = document.execCommand("copy"); } catch { /* reported below */ }
  area.remove();
  if (!copied && shownIn) { // leave it selected, so the keyboard can finish the job
    const range = document.createRange();
    range.selectNodeContents(shownIn);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
  }
  return copied;
}

function activityList(main) {
  const els = {
    controls: main.querySelector("#tl-controls"), inbound: main.querySelector("#tl-inbound"),
    list: main.querySelector("#tl-list"), pager: main.querySelector("#tl-pager"),
  };
  const state = { direction: "all", source: "", find: "", before: null, after: null, request: 0 };
  const firstPage = () => { state.before = null; state.after = null; };

  els.controls.innerHTML = `
    <div class="seg" role="group" aria-label="Show">
      ${[["all", "All"], ["sent", "Sent"], ["received", "Received"]].map(([v, label]) =>
        `<button type="button" class="btn" data-direction="${v}" aria-pressed="${v === "all"}">${label}</button>`).join("")}
    </div>
    <label class="tl-source">Sender <select id="tl-source"><option value="">Everyone</option></select></label>
    <form id="tl-find" class="tl-find">
      <input type="text" name="find" aria-label="Find by ID" placeholder="Find by ID: ntf_… or rpl_…" autocomplete="off" spellcheck="false">
      <button type="submit" class="btn">Find</button>
      <button type="button" class="btn quiet" id="tl-clear" hidden>Show all</button>
    </form>`;
  const sourceEl = els.controls.querySelector("#tl-source");
  const findForm = els.controls.querySelector("#tl-find");
  const clearEl = els.controls.querySelector("#tl-clear");

  const search = (needle) => {
    state.find = needle.trim();
    findForm.elements.find.value = state.find;
    firstPage();
    load();
  };
  els.controls.querySelectorAll("[data-direction]").forEach((b) => (b.onclick = () => {
    state.direction = b.dataset.direction;
    els.controls.querySelectorAll("[data-direction]").forEach((o) => o.setAttribute("aria-pressed", String(o === b)));
    firstPage();
    load();
  }));
  sourceEl.onchange = () => { state.source = sourceEl.value; firstPage(); load(); };
  findForm.onsubmit = (e) => { e.preventDefault(); search(findForm.elements.find.value); };
  clearEl.onclick = () => search("");

  function renderBodies() {
    els.list.querySelectorAll("[data-body]").forEach((body) => {
      const more = body.nextElementSibling;
      more.hidden = body.scrollHeight <= body.clientHeight + 1;
      more.onclick = () => {
        const open = body.classList.toggle("open");
        more.textContent = open ? "Show less" : "Show more";
        more.setAttribute("aria-expanded", String(open));
      };
    });
  }

  async function load({ scroll = false } = {}) {
    const request = ++state.request; // a slow answer must not overwrite a newer choice
    const q = new URLSearchParams({ limit: "25" });
    if (state.find) q.set("find", state.find);
    else {
      if (state.direction !== "all") q.set("direction", state.direction);
      if (state.source) q.set("source", state.source);
      if (state.before) q.set("before", state.before);
      if (state.after) q.set("after", state.after);
    }
    let data;
    try { data = await api("GET", `/timeline?${q}`); }
    catch (ex) {
      if (request === state.request) { els.list.innerHTML = `<div class="empty problem">${esc(ex.message)}</div>`; els.pager.hidden = true; }
      return;
    }
    if (request !== state.request) return;
    if (!data.items.length && (state.before || state.after)) { firstPage(); load(); return; } // that page was purged

    els.inbound.innerHTML = Object.entries(data.inbound).map(([name, s]) => `<div class="sub">${esc(name)}: ${s.last_error
      ? `<span class="problem">${esc(s.last_error)}</span>` : s.last_success ? `checked ${esc(when(s.last_success))}` : "not checked yet"}${deletedLeftText(s)}</div>`).join("");
    const known = [...new Set([...data.sources, ...(state.source ? [state.source] : [])])].sort();
    sourceEl.innerHTML = `<option value="">Everyone</option>${known.map((s) => `<option value="${esc(s)}">${esc(s)}</option>`).join("")}`;
    sourceEl.value = state.source;
    clearEl.hidden = !state.find;
    els.controls.querySelectorAll("[data-direction]").forEach((b) => (b.disabled = Boolean(state.find)));
    sourceEl.disabled = Boolean(state.find);

    els.list.innerHTML = data.items.length ? data.items.map(timelineRow).join("")
      : `<div class="empty">${state.find ? "Nothing with exactly that ID. It may have passed the retention period."
        : state.direction === "all" && !state.source ? "Nothing sent or received yet." : "Nothing matches these filters."}</div>`;
    renderBodies();
    bindNotificationActions(els.list, () => reloadAll());
    els.list.querySelectorAll("[data-find]").forEach((b) => (b.onclick = () => search(b.dataset.find)));
    els.list.querySelectorAll("[data-copy]").forEach((b) => (b.onclick = async () => {
      toast(await copyText(b.dataset.copy, b.previousElementSibling) ? "ID copied" : "Could not copy: press Ctrl+C or Cmd+C");
    }));

    els.pager.hidden = !data.older && !data.newer;
    els.pager.innerHTML = `
      <button type="button" class="btn" data-page="newer" ${data.newer ? "" : "disabled"}>Newer</button>
      <button type="button" class="btn" data-page="older" ${data.older ? "" : "disabled"}>Older</button>`;
    els.pager.querySelector("[data-page=newer]").onclick = () => { state.before = null; state.after = data.newer; load({ scroll: true }); };
    els.pager.querySelector("[data-page=older]").onclick = () => { state.after = null; state.before = data.older; load({ scroll: true }); };
    if (scroll) els.controls.scrollIntoView({ block: "start" });
  }

  const attentionEl = main.querySelector("#attention");
  const reloadAll = () => { loadAttention(attentionEl, reloadAll); load(); };
  reloadAll();
}

// ---------------------------------------------------------------- reply mailbox (GET /admin/api/mailbox)

const MIB = 1048576;
const mib = (bytes) => `${(bytes / MIB).toFixed(1)} MiB`;
const mailboxNotes = {}; // provider -> result line of the last manual cleanup, shown after the panel reloads

function mailboxFields(name, st) {
  const f = (n, label) => ({ name: `${name}__${n}`, label, kind: "int", value: st[n] });
  return [
    { name: `${name}__enabled`, label: "Clean up automatically", kind: "check", value: st.enabled,
      help: "Once a day. Off stops the daily run; “Clean up now” still works." },
    f("processed_days", "Keep handled replies (days)"),
    f("quarantine_days", "Keep rejected mail (days)"),
    f("processed_max_mib", "Max size handled replies (MiB)"),
    f("quarantine_max_mib", "Max size rejected mail (MiB)"),
    { name: `${name}__alert_targets`, label: "Send size alerts to", kind: "checks", value: st.alert_targets,
      options: [...targetOptions(), ...Object.keys(cfg().channels).map((n) => [`channel:${n}`, `${n} (channel)`])],
      help: "Sent when a folder outgrows its size limit. Nothing ticked: the people who hear about access requests." },
  ];
}

function mailboxResultText(r) {
  if (r.error) return `The cleanup could not run: ${r.error}`;
  if (r.refused) return `Nothing was deleted: ${r.refused}.`;
  const parts = Object.entries(r.folders).filter(([, f]) => f.removed_age + f.removed_cap)
    .map(([n, f]) => `${f.removed_age + f.removed_cap} from ${n} (${mib(f.removed_bytes)})`);
  const problems = Object.entries(r.folders).filter(([, f]) => f.error).map(([n, f]) => `${n}: ${f.error}`);
  const unfinished = Object.values(r.folders).some((f) => f.unfinished);
  return `${parts.length ? `Deleted ${parts.join(", ")}.` : "Nothing was past the limits."}${unfinished ? " It stopped early; run it again to continue." : ""}${problems.length ? ` Problems: ${problems.join("; ")}` : ""}`;
}

const DAY = 86400000;
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

// One folder: what is in it, a size gauge against its limit, and the two rules that act on it, side by side.
function mailboxFolder(p, role, folderName, f) {
  const st = p.settings, days = st[`${role}_days`], capMib = st[`${role}_max_mib`];
  const label = role === "processed" ? "Handled replies" : "Rejected mail";
  const why = role === "processed" ? "Copies of replies agents already have." : "The only copy of mail that failed the checks.";
  const field = (key, aria, unit) => `<label class="rule"><span>${key === "days" ? "Keep" : "At most"}</span>
      <input type="number" min="0" inputmode="numeric" name="${esc(`${p.name}__${role}_${key === "days" ? "days" : "max_mib"}`)}"
        value="${esc(key === "days" ? days : capMib)}" aria-label="${esc(aria)}"><span>${unit}</span></label>`;
  const rules = `<div class="rules">${field("days", role === "processed" ? "Keep handled replies (days)" : "Keep rejected mail (days)", "days")}
      ${field("cap", role === "processed" ? "Max size handled replies (MiB)" : "Max size rejected mail (MiB)", "MiB")}</div>`;
  if (!f) {
    return `<div class="mbox-folder"><div class="mbox-head"><div><div class="title">${esc(label)}</div>
      <div class="sub">${esc(folderName)} folder, not read</div></div></div>${rules}</div>`;
  }
  const cap = capMib * MIB, going = f.removed_bytes, kept = Math.max(0, f.bytes - going);
  const scale = Math.max(cap, f.bytes, 1);
  const pct = (b) => `${Math.min(100, (b / scale) * 100).toFixed(2)}%`;
  const gone = f.removed_age + f.removed_cap;
  const sizeLine = cap ? `${esc(mib(f.bytes))} of ${esc(capMib)} MiB` : `${esc(mib(f.bytes))}, no size limit`;
  let ageLine = "Empty.";
  if (f.oldest) {
    const age = Math.floor((Date.now() - new Date(f.oldest)) / DAY);
    if (!days) ageLine = `Oldest mail is ${plural(age, "day", "days")} old; no age limit.`;
    else if (age >= days) ageLine = `${plural(f.removed_age, "mail is", "mails are")} older than ${days} days.`;
    else ageLine = `Oldest mail is ${plural(age, "day", "days")} old; the first goes on ${esc(new Date(new Date(f.oldest).getTime() + days * DAY).toLocaleDateString([], { day: "numeric", month: "short" }))}.`;
  }
  const meterLabel = `${mib(f.bytes)} used${cap ? ` of a ${mib(cap)} limit` : ""}${gone ? `, ${mib(going)} would be deleted` : ""}`;
  return `<div class="mbox-folder${f.error ? " has-error" : ""}">
    <div class="mbox-head">
      <div><div class="title">${esc(label)}</div><div class="sub">${esc(folderName)} folder. ${esc(why)}</div></div>
      <div class="mbox-size"><strong>${plural(Number(f.messages) || 0, "mail", "mails")}</strong><span>${sizeLine}</span></div>
    </div>
    <div class="gauge" role="img" aria-label="${esc(meterLabel)}">
      <span class="track"><span class="kept" style="width:${pct(kept)}"></span><span class="going" style="width:${pct(going)}"></span></span>
      ${cap ? `<span class="cap" style="left:${pct(cap)}"></span>` : ""}
    </div>
    <div class="sub mbox-age">${ageLine}${gone ? ` <span class="going-note">${plural(gone, "mail", "mails")} (${esc(mib(going))}) would be deleted now.</span>` : ""}</div>
    ${f.error ? `<div class="problem">Reading or cleaning this folder failed: ${esc(f.error)}</div>` : ""}
    ${rules}
  </div>`;
}

function mailboxPanel(p) {
  const pv = p.preview, st = p.status || {};
  const prov = cfg().providers[p.name] || {};
  const names = { processed: prov.reply_processed || "Processed", quarantine: prov.reply_quarantine || "Quarantine" };
  const folders = pv.folders || {};
  const would = Object.values(folders).reduce((a, f) => ({ n: a.n + f.removed_age + f.removed_cap, b: a.b + f.removed_bytes }), { n: 0, b: 0 });
  const blocked = pv.error || pv.refused;
  const lamp = blocked ? "bad" : would.n ? "warn" : "ok";
  const headline = pv.error ? "The mailbox could not be read."
    : pv.refused ? "Cleanup can't run for this mailbox."
    : would.n ? `${plural(would.n, "mail", "mails")} (${esc(mib(would.b))}) ${would.n === 1 ? "is" : "are"} past the limits below.`
    : "Nothing is past the limits below.";
  const detail = pv.error ? esc(pv.error) : pv.refused ? `${esc(pv.refused)}.`
    : would.n ? (st.last_run && p.settings.enabled ? "The daily cleanup deletes them, or clean up now." : "Clean up now to delete them.")
    : "Mail is deleted once it passes them.";
  const last = st.last_run
    ? `Last cleanup ${esc(when(st.last_run))}${st.last_by && st.last_by !== "hnl-notify" ? `, started from ${esc(st.last_by)}` : ", automatic"}: ${st.last_error ? `<span class="problem">${esc(st.last_error)}</span>` : esc(mailboxResultText(st.last_result))}`
    : "No cleanup has run since the service started.";
  const fields = mailboxFields(p.name, p.settings);
  const [enabled, , , , , targets] = fields;
  return `<form class="block mbox" data-provider="${esc(p.name)}" data-settings novalidate>
    <h3>${esc(p.name)}</h3>
    <div class="mbox-status"><span class="lamp ${lamp}"></span>
      <div class="grow"><div class="title">${headline}</div><div class="sub">${detail}</div></div>
      <button class="btn${would.n && !blocked ? " primary" : ""}" type="button" data-clean ${blocked ? "disabled" : ""}>Clean up now</button>
    </div>
    ${mailboxNotes[p.name] ? `<p class="hint mbox-note" role="status">${esc(mailboxNotes[p.name])}</p>` : ""}
    <div class="rows mbox-folders">
      ${mailboxFolder(p, "processed", names.processed, folders[names.processed])}
      ${mailboxFolder(p, "quarantine", names.quarantine, folders[names.quarantine])}
    </div>
    <p class="hint">Deleting is permanent. 0 switches the rule off. Over a size limit, the oldest mail goes first.</p>
    ${p.alert_warning ? `<p class="problem">${esc(p.alert_warning)}</p>` : ""}
    <div class="mbox-settings">${fieldHtml(enabled)}${fieldHtml(targets)}</div>
    <p class="hint">${last}</p>
    <div class="form-error" role="alert"></div>
    <div class="form-actions"><span class="hint mbox-dirty" hidden>Unsaved changes. The numbers above use the saved limits.</span>
      <button class="btn primary" type="submit">Save cleanup settings</button></div>
  </form>`;
}

// One line per reply mailbox on the Providers page; the server caches the folder reading for 30 s.
async function loadMailboxSummaries(main) {
  let data;
  try { data = await api("GET", "/mailbox"); } catch { data = { providers: [] }; }
  main.querySelectorAll("[data-mbox-sum]").forEach((el) => {
    const p = data.providers.find((x) => x.name === el.dataset.mboxSum);
    const pv = p?.preview;
    if (!pv || pv.error) { el.textContent = "Reply mailbox: could not be read. Open it for details."; return; }
    if (pv.refused) { el.textContent = "Reply mailbox: cleanup can't run. Open it for details."; return; }
    const fs = Object.values(pv.folders || {});
    const n = fs.reduce((a, f) => a + (Number(f.messages) || 0), 0), b = fs.reduce((a, f) => a + f.bytes, 0);
    const past = fs.reduce((a, f) => a + f.removed_age + f.removed_cap, 0);
    el.textContent = `Reply mailbox: ${plural(n, "mail", "mails")} (${mib(b)}), ${past ? `${plural(past, "mail", "mails")} past the limits` : "nothing past the limits"}.`;
  });
}

async function loadMailbox(el) {
  let data;
  el.innerHTML = `<div class="empty">Reading the mailbox…</div>`;
  try { data = await api("GET", "/mailbox"); }
  catch (ex) { el.innerHTML = `<div class="empty problem">${esc(ex.message)}</div>`; return; }
  if (!data.providers.length) { el.innerHTML = `<div class="empty">No provider has a reply mailbox yet. Add the IMAP settings to an email provider first.</div>`; return; }
  el.innerHTML = data.providers.map(mailboxPanel).join("");
  data.providers.forEach((p) => {
    const form = el.querySelector(`[data-provider="${CSS.escape(p.name)}"]`);
    const fields = mailboxFields(p.name, p.settings);
    const dirty = form.querySelector(".mbox-dirty");
    form.addEventListener("input", () => { dirty.hidden = false; });
    form.onsubmit = async (e) => {
      e.preventDefault();
      const err = form.querySelector(".form-error");
      err.textContent = "";
      const raw = readForm(form, fields);
      const v = Object.fromEntries(Object.entries(raw).map(([k, x]) => [k.slice(p.name.length + 2), x]));
      try { state = await api("PUT", `/mailbox/${encodeURIComponent(p.name)}`, v); toast("Cleanup settings saved"); loadMailbox(el); }
      catch (ex) { err.textContent = ex.message; }
    };
    const would = Object.values(p.preview.folders || {}).reduce((a, f) => ({ n: a.n + f.removed_age + f.removed_cap, b: a.b + f.removed_bytes }), { n: 0, b: 0 });
    form.querySelector("[data-clean]").onclick = () => confirmAction(
      "Clean up the reply mailbox?",
      would.n ? `This permanently deletes about <strong>${esc(would.n)} mails (${esc(mib(would.b))})</strong> that are past the saved limits. It cannot be undone.`
              : "Nothing is past the saved limits, so nothing will be deleted.",
      "Clean up now",
      async () => {
        const r = await api("POST", `/mailbox/${encodeURIComponent(p.name)}/cleanup`);
        mailboxNotes[p.name] = mailboxResultText(r);
        toast("Cleanup finished");
        loadMailbox(el);
      });
  });
}

boot().catch((ex) => { root.innerHTML = `<main class="gate"><div class="panel"><p class="problem">${esc(ex.message)}</p></div></main>`; });


// ---------------------------------------------------------------- chats

const chats = { colors: {}, names: {}, folders: [], selected: null, currentId: null, lastId: null, timer: null, replyTo: null, msgs: {} };
// The Chats page covers exactly what the viewer can see. visualViewport shrinks when a phone keyboard
// opens (100dvh does not on iOS), and iOS also slides the visible area down (offsetTop) to show the
// field; the page is pinned to that area (top + height), so the composer sits right above the keyboard.
if (window.visualViewport) {
  const vv = window.visualViewport;
  const IOS = /iPhone|iPod/.test(navigator.userAgent); // diagnostics only; sizing follows the measured viewport
  const fit = () => {
    if (vv.scale > 1.01) return; // pinch zoom: keep the layout as it was
    const s = document.documentElement.style;
    // While a field has focus the keyboard is up, and iOS scrolls the view down to show the field (it reported
    // offsetTop 330 with the page left 330 px above the view). Undo that scroll, so the page sits right above the
    // keyboard; if iOS keeps an offset anyway, follow it. Window sizes say nothing here: on current iOS the window
    // height shrinks with the keyboard too. Without focus nothing is followed: a swipe or bounce must not move the page.
    const typing = document.activeElement?.matches?.("textarea, input, [contenteditable]");
    // only the Chats page is pinned to the view; other pages scroll normally and are left alone
    const onChats = !!document.getElementById("chats");
    const keyboardOpen = !!typing && onChats;
    // The visual viewport already ends above the keyboard in the measured iPhone layout. A fixed toolbar
    // deduction makes a visible gap there; use the viewport itself rather than guessing from window sizes.
    s.setProperty("--app-h", `${Math.round(vv.height)}px`);
    // nothing on Chats scrolls the page itself (html and body are overflow: hidden), so a leftover scroll is iOS's
    if (onChats && (window.scrollY > 0 || (keyboardOpen && vv.offsetTop > 0))) window.scrollTo(0, 0);
    s.setProperty("--app-top", `${keyboardOpen ? Math.max(0, Math.round(vv.offsetTop)) : 0}px`);
    const el = document.getElementById("chats");
    if (el) chatRosterSize(el); // the keyboard took or gave back room under an open roster
    debug?.(keyboardOpen);
  };
  // ?vvdebug=1 (before the #): the numbers iOS gives while the keyboard opens, on the page, for a screenshot
  let debug = null;
  if (new URLSearchParams(location.search).has("vvdebug")) {
    const box = document.createElement("pre");
    box.style.cssText = "position:fixed;left:4px;z-index:99;margin:0;padding:4px 6px;font:11px/1.3 monospace;"
      + "background:rgba(0,0,0,.78);color:#fff;border-radius:4px;pointer-events:none;white-space:pre";
    document.body.append(box);
    const r = (q) => { const b = document.querySelector(q)?.getBoundingClientRect(); return b ? `${Math.round(b.top)}..${Math.round(b.bottom)}` : "-"; };
    let last = false;
    debug = (kb = last) => {
      last = kb;
      box.style.top = `${Math.round(vv.offsetTop) + 4}px`;
      const a = document.activeElement;
      box.textContent = [`vv ${Math.round(vv.width)}x${Math.round(vv.height)} offsetTop ${Math.round(vv.offsetTop)} pageTop ${Math.round(vv.pageTop)} scale ${vv.scale.toFixed(2)}`,
        `inner ${innerWidth}x${innerHeight} scrollY ${Math.round(scrollY)} keyboardOpen ${kb} ios ${IOS}`,
        `--app-top ${s0("--app-top")} --app-h ${s0("--app-h")}`,
        `shell ${r(".shell")} composer ${r("#chat-compose")} field ${r("#chat-text")}`,
        `focus ${a?.id || a?.tagName || "-"}`].join("\n");
    };
    const s0 = (v) => document.documentElement.style.getPropertyValue(v) || "-";
    addEventListener("scroll", () => debug(), { passive: true });
    setInterval(() => debug(), 500);
  }
  // A tap on the Chats message box: iOS scrolls the page to show the box before the page has shrunk above the
  // keyboard, and the correction above then shows as a jump. So the first tap on the unfocused box is taken over
  // and the box focused without scrolling. Only a short, still tap; a box that already has focus is left to iOS
  // (caret placement, selection, magnifier). The correction in fit() stays as a fallback.
  let tap = null;
  document.addEventListener("touchstart", (e) => {
    const t = e.touches[0];
    tap = e.touches.length === 1 && e.target.id === "chat-text" && document.activeElement !== e.target
      ? { x: t.clientX, y: t.clientY, at: Date.now() } : null;
  }, { passive: true, capture: true });
  document.addEventListener("touchmove", (e) => {
    const t = e.touches[0];
    if (tap && (e.touches.length > 1 || Math.hypot(t.clientX - tap.x, t.clientY - tap.y) > 10)) tap = null;
  }, { passive: true, capture: true });
  document.addEventListener("touchend", (e) => {
    const ta = e.target;
    const ok = tap && ta.id === "chat-text" && Date.now() - tap.at < 500 && document.activeElement !== ta && !ta.disabled;
    tap = null;
    if (!ok || !e.cancelable) return;
    e.preventDefault(); // no native focus, so no native scroll; the click that would follow is skipped too
    ta.focus({ preventScroll: true });
    const end = ta.value.length;
    ta.setSelectionRange(end, end); // a draft continues where it ended
    ta.dispatchEvent(new Event("click")); // the cancelled tap gave no click: the @ picker still looks at the caret
    setTimeout(fit, 50);
  }, { passive: false, capture: true });
  vv.addEventListener("resize", fit);
  vv.addEventListener("scroll", fit);
  document.addEventListener("focusin", () => setTimeout(fit, 50)); // a field got focus: the keyboard comes up
  document.addEventListener("focusout", () => setTimeout(fit, 50)); // keyboard gone: back to the top
  fit();
}
// Unsent text is never lost by leaving: one draft per chat, kept in this browser (localStorage) as it is typed and
// put back when the chat opens, removed once sent or on sign-out. Attached files that finished uploading are kept the
// same way (their ids; the server holds them for an hour). Where storage is blocked, or a file is still uploading,
// leaving the page asks first.
const DRAFT_KEY = "iris-draft:";
const DRAFT_DAYS = 14;
const chatDrafts = { mem: {}, stored: true };
// Each document gets its own identity, including a duplicated tab or a reload. An earlier document's lease
// expires naturally; it is never cleared by another document that might have copied sessionStorage.
const draftBrowserId = (() => {
  try {
    const bytes = new Uint8Array(16); crypto.getRandomValues(bytes);
    const h = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
  } catch { return null; }
})();
const draftLeaseQueues = new Map();
const draftLeaseFailures = new Set();
let draftLeaseSequence = 0;
function chatDraftLease(gid, active) {
  if (!draftBrowserId) {
    if (active && !draftLeaseFailures.has(gid)) { draftLeaseFailures.add(gid); toast("Could not keep this chat open for your draft."); }
    return;
  }
  if (active && serverClockOffset === null) {
    if (!draftLeaseFailures.has(gid)) { draftLeaseFailures.add(gid); toast("Could not verify the server time to keep this draft open."); }
    return;
  }
  // The deadline is captured on input, not when a delayed request finally reaches the server.
  const update = { browser_id: draftBrowserId, active, sequence: ++draftLeaseSequence,
    expires_ms: active ? Date.now() + serverClockOffset + 600000 : 0 };
  const pending = draftLeaseQueues.get(gid);
  if (pending) { pending.next = update; return; }
  const state = { next: update };
  draftLeaseQueues.set(gid, state);
  (async () => {
    while (state.next !== null) {
      const value = state.next; state.next = null;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 10000);
      try {
        await api("POST", `/chats/${encodeURIComponent(gid)}/draft-lease`, value, controller.signal);
        draftLeaseFailures.delete(gid);
      } catch {
        if (value.active && !draftLeaseFailures.has(gid)) {
          draftLeaseFailures.add(gid);
          toast("Could not keep this chat open for your draft. Check your connection.");
        }
      } finally { clearTimeout(timer); }
    }
    draftLeaseQueues.delete(gid);
  })();
}
function chatDraftGet(gid) {
  if (gid in chatDrafts.mem) return chatDrafts.mem[gid];
  try {
    const d = JSON.parse(localStorage.getItem(DRAFT_KEY + gid) || "null");
    if (d && typeof d.t === "string" && Date.now() - d.at < DRAFT_DAYS * 864e5) return (chatDrafts.mem[gid] = d.t);
    localStorage.removeItem(DRAFT_KEY + gid);
  } catch { chatDrafts.stored = false; /* storage blocked: memory only, and leaving asks first */ }
  return "";
}
function chatDraftSet(gid, text) {
  chatDrafts.mem[gid] = text;
  try {
    if (text.trim()) localStorage.setItem(DRAFT_KEY + gid, JSON.stringify({ t: text, at: Date.now() }));
    else localStorage.removeItem(DRAFT_KEY + gid);
    chatDrafts.stored = true;
  } catch { chatDrafts.stored = false; }
}
function chatDraftsForget() {
  chats.flushDraft = null; // a save still pending from the composer writes nothing after sign-out
  chatDrafts.mem = {};
  chats.pendingFiles = {};
  try { Object.keys(localStorage).filter((k) => k.startsWith(DRAFT_KEY) || k.startsWith("iris-pending:")).forEach((k) => localStorage.removeItem(k)); } catch { /* blocked */ }
}
// leaving or hiding the page saves the draft of the composer that is open (once, here: not one listener per thread)
addEventListener("pagehide", () => chats.flushDraft?.());
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") chats.flushDraft?.(); });
addEventListener("beforeunload", (e) => {
  const unsavedText = !chatDrafts.stored && Object.values(chatDrafts.mem).some((t) => t.trim());
  // files still uploading cannot be kept; uploaded ones can, unless storage is blocked
  const files = Object.values(chats.pendingFiles || {}).some((l) => l.some((p) => p.state === "up" || (p.state === "ok" && !chatDrafts.stored)));
  if (unsavedText || files) { e.preventDefault(); e.returnValue = ""; }
});
const chatUnread = () => chats.folders.reduce((n, g) => n + Math.max(g.unread || 0, g.pending_confirm_requests ? 1 : 0), 0);
const CHAT_WHO = { claude: "Claude", codex: "Codex", owner: "You" };
const CHAT_ACTIVE_MS = 10 * 60 * 1000; // the owner counts as watching this long after the last input
let chatLastInput = Date.now();
["mousemove", "keydown", "wheel", "touchstart", "click"].forEach((t) =>
  document.addEventListener(t, () => { chatLastInput = Date.now(); }, { passive: true, capture: true }));
const chatWatchingNow = () => document.visibilityState === "visible" && Date.now() - chatLastInput < CHAT_ACTIVE_MS;
const CHAT_LIVE_SECONDS = 180; // matches the server's stale sweep

// one thread per host and folder; the key is what the list rows and the selection carry
const chatKey = (g) => JSON.stringify([g.host, g.folder]);
const chatFolderOf = (key) => chats.folders.find((f) => chatKey(f) === key);

function chatPresent(g) {
  return g.state === "open" && g.members.some((m) => !m.left_at);
}

// Mail the poller moved but could not expunge (the server has no UIDPLUS) stays flagged \Deleted in the folder.
function deletedLeftText(s) {
  const n = s.deleted_left || 0;
  if (!n) return "";
  const text = `${n} ${n === 1 ? "message" : "messages"} left flagged deleted in the reply folder (the server cannot expunge single messages); remove them with a mail client`;
  return ` · <span class="${n >= 500 ? "problem" : "hint"}">${esc(text)}</span>`;
}

function chatMembersText(g) {
  const here = g.members.filter((m) => !m.left_at).map(chatMemberLabel);
  if (g.state === "closed") return `Closed ${when(g.closed_at)}`;
  return here.length ? `Here now: ${here.join(", ")}` : "Nobody here";
}

// ---- one colour per agent within its chat. A member takes the first colour that no member still present at its
// join holds, so agents in the chat at the same time never share one (up to CHAT_COLORS of them), and a member keeps
// its colour (also on its old messages) whoever leaves later. Counting departed members too gave two present agents
// one colour. Picked with palette-pick (OKLab distance >= 0.15, 30 deg from every status hue, text contrast 4.5): green, amber, red, blue and teal mean a status or an action on
// this page, orange and blue the Claude/Codex kinds, so a name never looks like a state (tests/test_appearance.py)
const CHAT_COLORS = 6; // a soft ceiling of six agents present at once (owner, 2026-11-10)
function chatColorIndex(members) {
  const out = {};
  const ordered = [...(members || [])].sort((a, b) => String(a.joined_at).localeCompare(String(b.joined_at)));
  ordered.forEach((m, i) => {
    const taken = new Set(ordered.slice(0, i).filter((o) => !o.left_at || o.left_at > m.joined_at).map((o) => out[o.id]));
    let c = 0;
    while (c < CHAT_COLORS && taken.has(c)) c += 1;
    out[m.id] = c < CHAT_COLORS ? c : i % CHAT_COLORS; // more present than colours: they have to share
  });
  // then the members here now: one that shares its colour with an earlier one here now (because more were here when
  // it joined) takes a free colour, so the chat as it is never shows two agents in one colour
  const used = new Set();
  for (const m of ordered.filter((o) => !o.left_at)) {
    if (used.has(out[m.id])) {
      let c = 0;
      while (c < CHAT_COLORS && used.has(c)) c += 1;
      if (c < CHAT_COLORS) out[m.id] = c;
    }
    used.add(out[m.id]);
  }
  return out;
}
function chatLearnColors(g) {
  Object.assign(chats.colors, chatColorIndex(g?.members));
}
// a group's members by name (lower case), for coloured @mentions: a member here now wins over one that left
function chatNamesOf(g) {
  const names = {};
  const ordered = [...(g?.members || [])].sort((a, b) => String(a.joined_at).localeCompare(String(b.joined_at)));
  for (const m of [...ordered.filter((o) => o.left_at), ...ordered.filter((o) => !o.left_at)]) {
    if (m.name) names[String(m.name).toLowerCase()] = m.id;
  }
  return names;
}
function chatLearnNames(g) {
  chats.names = chatNamesOf(g);
}
// @Name -> the agent colour index of that member (names: chatNamesOf), or undefined (then it stays plain text)
// (0.23.1) the owner's name as agents write it (Settings, "I'd like to be addressed as"), and @owner: "owner"
const chatIsOwnerName = (name) => [String(cfg()?.server?.chat_owner_name || "Klaas").toLowerCase(), "owner"].includes(String(name).toLowerCase());
const chatMentionColour = (names) => (name) => chatIsOwnerName(name) ? "owner" : chats.colors[names[String(name).toLowerCase()]];

// ---- members of the open thread: status dot, name, kind, what it said it would do, claims held
const CHAT_STATUS = {
  busy: ["busy", "busy"],
  "busy?": ["busyq", "busy?"],
  waiting: ["waiting", "waiting for you"],
  free: ["free", "free"],
  unknown: ["unknown", "no status yet"],
};
function chatStatusOf(m) {
  const [cls, text] = CHAT_STATUS[m.status] || CHAT_STATUS.unknown;
  const quiet = m.status === "busy?" && m.quiet_minutes ? ` (quiet ${m.quiet_minutes} min)` : "";
  return { cls, text: text + quiet };
}
// 0.27.0: who set a member's role (a higher level locks it against the lower ones)
const CHAT_ROLE_BY = {
  owner: "Role set by you: only you can change it",
  lead: "Role set by the lead developer: the agent cannot change it",
  self: "Role set by the agent itself",
};
// members still in the chat; one who left only shows as its "left the chat" line in the thread
const chatMembersShown = (g) => g.members.filter((m) => !m.left_at);
function chatMembersHtml(g) {
  if (g.state !== "open") return "";
  const rows = chatMembersShown(g).map((m) => {
    const st = chatStatusOf(m);
    const kind = CHAT_WHO[m.kind] || m.kind;
    const name = m.name || kind;
    const status = m.status_since ? `${esc(st.text)} since ${esc(when(m.status_since))}` : esc(st.text);
    const sub = `<span class="cmem-status">${status}</span>`
      + `<span class="tmux" title="tmux session:window.pane">tmux ${m.tmux ? esc(m.tmux) : "not reported"}</span>`
      + (m.external && m.label ? `<span class="cmem-label">Label: ${esc(m.label)}</span>` : "")
      + (m.is_lead ? '<span class="lead-tag">Lead developer</span>' : "")
      + (m.role ? `<span class="role-tag" title="${esc(CHAT_ROLE_BY[m.role_set_by] || "")}">Role: ${esc(m.role)}${m.role_set_by === "owner" ? '<svg class="role-lock" viewBox="0 0 16 16" role="img" aria-label="locked by you"><path d="M5 7V5a3 3 0 0 1 6 0v2" fill="none" stroke="currentColor" stroke-width="1.6"/><rect x="3" y="7" width="10" height="7" rx="1.5" fill="currentColor"/></svg>' : ""}</span>` : "")
      + (m.resettable === false ? `<span class="noreset">Context reset unavailable${m.reset_note ? `: ${esc(m.reset_note)}` : ""}</span>` : "");
    const claims = m.claims ? `<span class="cmem-break"></span><button type="button" class="cmem-claims" data-claim="${esc(m.oldest_claim)}" title="Show the oldest request it holds">holds ${m.claims} claim${m.claims === 1 ? "" : "s"} · show oldest</button>` : "";
    return `<li class="cmem"><button type="button" class="cmem-main" data-agent-menu="${esc(m.id)}" aria-haspopup="menu" aria-expanded="${chats.agentMenu?.id === m.id}" title="Actions for ${esc(name)}">
      <span class="sdot ${esc(st.cls)}" role="img" aria-label="${esc(st.text)}"></span><span class="cmem-heading"><span class="nm"${chatNameStyle(m)}>${esc(name)}</span>${m.external ? ' <span class="outside-tag" title="An agent from outside this server; you approved it">outside</span>' : ""} <small>${esc(kind)}${m.model ? `<span class="km"${m.model_id ? ` title="${esc(m.model_id)}"` : ""}> \u00b7 ${esc(m.model)}</span>` : ""}</small></span>
      <span class="sub">${sub}</span></button>${claims}</li>`;
  }).join("");
  const others = (g.presences || []).map((p) => `<li class="cmem away"><span class="sdot unknown" aria-hidden="true"></span><span class="nm">${esc(CHAT_WHO[p.kind] || p.kind)}</span> <small>not in the chat</small></li>`).join("");
  return `<div class="chat-members" aria-label="Members"><ul>${rows || `<li class="cmem empty-row">Nobody here</li>`}</ul>${others ? `<div class="also">Also here</div><ul>${others}</ul>` : ""}</div>`;
}
// the same members folded into the thread header on a narrow screen: dots and names
// a member's name in its agent colour (style attribute, or nothing before the colours are known); used by the member
// list and by the compact strip that replaces it on narrow screens
function chatNameStyle(m) {
  const ci = chats.colors[m.id];
  return ci !== undefined ? ` style="color: var(--a${ci})"` : "";
}

function chatMembersMini(g) {
  if (g.state !== "open") return "";
  return g.members.filter((m) => !m.left_at).map((m) => {
    const st = chatStatusOf(m);
    return `<span class="mini"><span class="sdot ${esc(st.cls)}" role="img" aria-label="${esc(st.text)}"></span><span class="nm"${chatNameStyle(m)}>${esc(m.name || CHAT_WHO[m.kind] || m.kind)}</span></span>`;
  }).join("");
}

// the bell on a folder's row: an agent there sent a notification the owner has not looked at yet. Not drawn on the
// chat the owner is looking at right now (open, window focused): that one is cleared in the same refresh.
const chatBellShown = (g) => !!g.alert && !(chatKey(g) === chats.selected && document.hasFocus());
const chatAtShown = (g) => !!g.owner_mention && !(chatKey(g) === chats.selected && document.hasFocus());

function chatGroupRow(g) {
  const lm = g.last_message;
  // an envelope when every unseen notification of the folder was an email, else the bell
  const mail = g.alert_kind === "email";
  const what = mail ? "An agent sent an email" : "An agent sent a notification";
  const bell = chatBellShown(g) ? `<svg class="chat-bell" viewBox="0 0 16 16" role="img" aria-label="${what}" focusable="false"><title>${what}</title>${mail ? CHAT_ENVELOPE : CHAT_BELL}</svg>` : "";
  const atMark = chatAtShown(g) ? `<svg class="chat-bell chat-at-mark" viewBox="0 0 16 16" role="img" aria-label="An agent wrote to you" focusable="false"><title>An agent wrote to you</title>${CHAT_AT}</svg>` : "";
  const preview = lm ? `${CHAT_WHO[lm.author] || "Notice"}: ${chatPlain(lm.text_preview)}` : "No messages yet";
  return `<button type="button" class="chat-row${chatKey(g) === chats.selected ? " on" : ""}" data-key="${esc(chatKey(g))}">
    <span class="t"><span class="name"><span class="dot${chatPresent(g) ? "" : " off"}" aria-hidden="true"></span>${esc(chatTitleOf(g))}</span>
      <span class="r">${atMark}${bell}${g.unread ? `<span class="badge" aria-label="${g.unread} unread">${g.unread}</span>` : `<small>${esc(lm ? when(lm.created_at) : "")}</small>`}</span></span>
    <span class="p">${g.impromptu ? `<span class="outside-tag">impromptu</span>` : esc(g.host)} · ${g.state === "open" ? `${g.adhoc ? "open on demand" : "open"} · ${chatAgentCount(g)}` : "closed"}${g.paused ? ` · <span class="paused-tag">paused</span>` : ""}${g.pending_history_requests ? ` · <span class="paused-tag">history request</span>` : ""}${g.pending_join_requests ? ` · <span class="paused-tag">join request</span>` : ""}${g.pending_confirm_requests ? ` · <span class="paused-tag">confirmation requested</span>` : ""}</span>
    <span class="p">${esc(preview)}</span></button>`;
}

// 0.30.0: an impromptu chat has a title the owner typed; a folder chat is named by its folder
function chatTitleOf(g) {
  return g.impromptu && g.title ? g.title : g.folder;
}

// "4 agents": the members still in an open chat, for the rail row
const chatAgentCount = (g) => { const n = (g.members || []).filter((m) => !m.left_at).length; return `${n} agent${n === 1 ? "" : "s"}`; };

const CHAT_EXCERPT = 120;
const chatExcerpt = (t) => {
  const x = chatPlain(t);
  return x.length > CHAT_EXCERPT ? `${x.slice(0, CHAT_EXCERPT)}…` : x;
};
const chatMemberLabel = (m) => m.name ? `${m.name} (${CHAT_WHO[m.kind] || m.kind})` : (CHAT_WHO[m.kind] || m.kind);
const chatWhoLabel = (author, memberId, name) => author === "owner" ? "you"
  : name ? `${name} (${CHAT_WHO[author] || author})` : `${CHAT_WHO[author] || author} ${memberId || ""}`.trim();
// the author line of a message: the member's name with its kind small, "You" for the owner
// "Wren  Claude · Fable 5.2": the agent, and the model it ran when it wrote the message (when its hook reported one)
const chatKindModel = (kind, model) => (CHAT_WHO[kind] || kind) + (model ? ` \u00b7 ${model}` : "");
const chatAuthorHtml = (author, name, model) => author === "owner" || !name ? esc(CHAT_WHO[author] || author)
  : `${esc(name)} <span class="kind">${esc(chatKindModel(author, model))}</span>`;

// one dot on the owner's own messages: orange until an agent has read or explicitly accepted it, then green
// ("read" = it reached the agent's session and the agent made a group call since; Iris cannot see more)
function chatTicksHtml(id, r, author) {
  if (r?.failed || r?.retrying) {
    const text = r.failed ? `delivery failed to ${r.failed}` : `delivery failed to ${r.retrying}; retrying`;
    return `<span class="ticks unseen" data-ticks="${esc(id)}"><i aria-hidden="true"></i>${esc(text)}</span>`;
  }
  if (author !== "owner" || !r || r.state === "none") return `<span class="ticks" data-ticks="${esc(id)}"></span>`;
  const done = r.claimed || r.read > 0;
  const text = r.claimed ? "claimed" : r.read > 0 ? (r.read >= r.recipients ? "read" : `read by ${r.read} of ${r.recipients}`) : "not read yet";
  return `<span class="ticks ${done ? "seen" : "unseen"}" data-ticks="${esc(id)}"><i aria-hidden="true"></i>${esc(text)}</span>`;
}

// join and leave lines get an icon (the words stay: the icon is for scanning, screen readers read the text)
const CHAT_BELL = '<path d="M4 11.500V7.500a4 4 0 0 1 8 0v4l1.200 1.500H2.800z"/><path d="M6.700 14.200a1.400 1.400 0 0 0 2.600 0"/>';
// an agent @mentioned the owner: an @ on the folder's row (0.23.0), drawn like the bell
const CHAT_AT = '<circle cx="8" cy="8" r="2.600"/><path d="M10.600 5.400v3.700a1.700 1.700 0 0 0 3.400 0V8a6 6 0 1 0-2.400 4.800"/>';
const CHAT_ENVELOPE = '<rect x="2" y="3.5" width="12" height="9" rx="1.2"/><path d="M2.5 4.5 8 9l5.5-4.5"/>';
const CHAT_NOTICE_ICONS = {
  alert: CHAT_BELL,
  mail: CHAT_ENVELOPE,
  join: '<path d="M9.5 2.5h3v11h-3"/><path d="M2 8h7.5"/><path d="M6.5 5l3 3-3 3"/>',
  leave: '<path d="M6.5 2.5h-3v11h3"/><path d="M6.5 8H14"/><path d="M11 5l3 3-3 3"/>',
};
function chatNoticeKind(text) {
  const t = String(text ?? "");
  if (/^(Claude|Codex|Agent) \S+ (joined the chat$|opened the chat: |is back$)/.test(t)) return "join";
  if (/^(Claude|Codex|Agent) \S+ left the chat/.test(t)) return "leave";
  return "";
}

// files of a message: raster images as previews whose box is reserved from their size (nothing moves when they load),
// everything else as a download chip; an expired file as a muted chip
const chatFileUrl = (id) => `/admin/api/chats/files/${encodeURIComponent(id)}`;
function chatSize(n) {
  return n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${Math.round(n / 1024)} KB` : `${(n / 1048576).toFixed(n < 10485760 ? 1 : 0)} MB`;
}
// "2 files: a.png, b.log", like the server says it for a message without text
const chatFilesSummary = (files) => `${files.length === 1 ? "1 file" : `${files.length} files`}: ${files.map((f) => f.name).join(", ")}`;
function chatFilesHtml(files) {
  if (!files || !files.length) return "";
  return `<div class="cm-files">${files.map((f) => {
    if (f.expired) return `<span class="cm-file expired" title="Files are kept for a limited time">${esc(f.name)} · file expired</span>`;
    if (f.kind === "image" && f.width && f.height) {
      // max 280 px high and the bubble's width; the width follows from the height, so the box is known before loading
      return `<a class="cm-img" href="${esc(chatFileUrl(f.id))}" target="_blank" rel="noopener" title="${esc(f.name)} · ${esc(chatSize(f.size))}" style="aspect-ratio: ${f.width} / ${f.height}; width: min(100%, ${Math.max(24, Math.round(Math.min(f.height, 280) * f.width / f.height))}px)"><img src="${esc(chatFileUrl(f.id))}" alt="${esc(f.name)}" width="${f.width}" height="${f.height}" loading="lazy" decoding="async"></a>`;
    }
    return `<a class="cm-file" href="${esc(chatFileUrl(f.id))}" download="${esc(f.name)}"><svg viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path d="M4 1.5h5l3 3v10H4z M9 1.5v3h3" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/></svg><span class="nm">${esc(f.name)}</span><span class="sz">${esc(chatSize(f.size))}</span></a>`;
  }).join("")}</div>`;
}

// 0.29.0: an outside agent asks to join; the owner decides (same shape as the history request card)
function chatJoinCardHtml(m) {
  const jr = m.join_request;
  const facts = [["Label", jr.label], ["Model", jr.model], ["Address", jr.source_ip]].filter(([, v]) => v)
    .map(([k, v]) => `<dt>${k}</dt><dd>${esc(v)}</dd>`).join("");
  const controls = jr.state === "pending"
    ? `<span class="req-actions"><button type="button" class="btn primary" data-jreq="${esc(jr.id)}" data-act="approve">Approve</button> <button type="button" class="btn" data-jreq="${esc(jr.id)}" data-act="deny">Deny</button></span>`
    : `<span>Status: ${esc(jr.state)}</span>`;
  return `<div class="cm sys${jr.state === "pending" ? " ask" : ""} join-request" data-id="${esc(m.id)}"${jr.state === "pending" ? ` data-jcard="${esc(jr.id)}"` : ""}>${m.created_at ? `${esc(when(m.created_at))} · ` : ""}${esc(m.text ?? "An outside agent asks to join")}${facts ? `<dl>${facts}</dl>` : ""}${controls}</div>`;
}

function chatMessageHtml(m, canReply = false, names = chats.names) {
  if (m.author === "system") {
    const hr = m.history_request;
    const cr = m.confirm_request;
    if (m.join_request) return chatJoinCardHtml(m);
    if (cr && cr.action != null) {
      const controls = cr.state === "pending" ? `<span class="req-actions"><button type="button" class="btn primary" data-creq="${esc(cr.id)}" data-act="approve">Approve</button> <button type="button" class="btn" data-creq="${esc(cr.id)}" data-act="deny">Deny</button></span>` : `<span>Status: ${esc(cr.state)}</span>`;
      return `<div class="cm sys ask confirm-request" data-id="${esc(m.id)}" data-confirm="${esc(cr.id)}">${m.created_at ? `${esc(when(m.created_at))} · ` : ""}${esc(m.text ?? "Confirmation requested")}<dl><dt>Action</dt><dd><pre>${esc(cr.action)}</pre></dd><dt>Target</dt><dd><pre>${esc(cr.target)}</pre></dd><dt>Details</dt><dd><pre>${esc(cr.details)}</pre></dd></dl><p>Expires ${esc(when(cr.expires_at))}. Owner consent applies only to this exact action; runtime permissions still apply.</p>${controls}</div>`;
    }
    const ask = hr && hr.state === "pending"
      ? `<span class="req-reason">Reason: ${esc(hr.reason ?? "hidden")}</span><span class="req-actions"><button type="button" class="btn primary" data-hreq="${esc(hr.id)}" data-act="approve">Approve</button> <button type="button" class="btn" data-hreq="${esc(hr.id)}" data-act="deny">Deny</button></span>`
      : "";
    // a notice of an email only (no push in it): the envelope; any other notification notice: the bell
    const kind = m.kind === "alert" ? (/^[^:]* (sent|scheduled) an email(:|$| for)/.test(m.text ?? "") ? "mail" : "alert")
      : chatNoticeKind(m.text);
    const icon = kind ? `<svg class="notice-ico ${kind}" viewBox="0 0 16 16" aria-hidden="true" focusable="false">${CHAT_NOTICE_ICONS[kind]}</svg>` : "";
    return `<div class="cm sys${ask ? " ask" : ""}${kind ? ` notice-${kind}` : ""}" data-id="${esc(m.id)}"${ask ? ` data-req="${esc(hr.id)}"` : ""}>${icon}${esc(when(m.created_at))} · ${esc(m.text ?? "notice")}${ask}</div>`;
  }
  chats.msgs[m.id] = { author: m.author, member_id: m.member_id, name: m.member_name, text: m.text === "" && m.files?.length ? chatFilesSummary(m.files) : m.text };
  const quote = m.in_reply_to
    ? `<button type="button" class="quote" data-quote="${esc(m.in_reply_to)}"><span class="sr">Go to original message: </span>${m.reply_excerpt == null ? `Reply to ${esc(m.in_reply_to)}` : `<b>${chatAuthorHtml(m.reply_author, m.reply_member_name)}</b> ${esc(chatPlain(m.reply_excerpt))}`}</button>`
    : "";
  // 0.26.0: the message of yours an agent says its handed-on work is for (not shown again when it is the quote above)
  const serves = !m.serves || (m.serves.id && m.serves.id === m.in_reply_to) ? ""
    : m.serves.outside ? `<div class="serves-out" title="The agent named no message of yours in this chat">Says you asked for this outside the chat</div>`
    : `<button type="button" class="quote serves" data-quote="${esc(m.serves.id)}"><span class="sr">Go to your message: </span><b>For your message</b> ${m.serves.excerpt == null ? esc(m.serves.id) : esc(chatPlain(m.serves.excerpt))}</button>`;
  const tag = m.kind === "checkpoint" ? `<span class="kind-tag checkpoint" title="Written for you at a pause: what you asked, what is being done, what was added">checkpoint</span>`
    : m.kind === "fyi" ? `<span class="kind-tag fyi" title="Everyone reads it, nobody acts on it">heads-up</span>`
    : m.kind === "all" ? `<span class="kind-tag all" title="Each member acts on it">for everyone</span>`
    : m.mentions && m.mentions.length ? `<span class="kind-tag for" title="Only they act; the others read it">for ${esc([...m.mentions, ...(m.for_owner ? ["you"] : [])].join(", "))}</span>` : "";
  const forYou = m.for_owner && !(m.kind === "request" && m.mentions && m.mentions.length)
    ? `<span class="kind-tag for you" title="An agent wrote this to you">for you</span>` : "";
  const w = m.wakes || {};
  const notes = [];
  if (w.skipped) notes.push(`not delivered to ${w.skipped}`);
  const ci = m.author !== "owner" ? chats.colors[m.member_id] : undefined;
  return `<div class="cm ${esc(m.author)}${ci !== undefined ? " agent" : ""}${m.for_owner ? " for-me" : ""}" data-id="${esc(m.id)}"${ci !== undefined ? ` style="--who: var(--a${ci})"` : ""}><div class="who">${chatAuthorHtml(m.author, m.member_name, m.member_model)}${tag}${forYou}</div>
    ${quote}${serves}${m.text === "" && m.files?.length ? "" :`<div class="body">${m.text == null ? `<em class="hint">hidden</em>` : chatMarkdown(m.text, chatMentionColour(names))}</div>`}${chatFilesHtml(m.files)}
    ${notes.length ? `<div class="act">${esc(notes.join(" · "))}</div>` : ""}${m.claimed_by ? `<div class="act claimed">${m.claim_accepted ? "claimed by" : "assigned to"} ${esc(m.claimed_by)}${canReply ? ` <button type="button" class="btn quiet release-btn" data-release="${esc(m.id)}">release</button>` : ""}</div>` : ""}<div class="cm-foot">${canReply && m.text != null ? `<button type="button" class="btn quiet reply-btn" data-reply="${esc(m.id)}">Reply</button>` : ""}<span class="cm-meta"><span class="cm-time">${esc(when(m.created_at))}</span>${chatTicksHtml(m.id, m.receipt, m.author)}</span></div></div>`;
}

// Keep only the newest pending confirmation sticky, so multiple requests never stack over the chat.
function chatSyncConfirmations(box, pendingIds) {
  const cards = [...box.querySelectorAll(':scope > [data-confirm]')];
  const pending = new Set(pendingIds);
  const waitingCards = cards.filter((card) => pending.has(card.dataset.confirm));
  const newest = waitingCards.at(-1);
  for (const card of cards) {
    const waiting = pending.has(card.dataset.confirm);
    const becomingSticky = waiting && card === newest && !card.classList.contains("confirm-sticky");
    card.classList.toggle("confirm-sticky", waiting && card === newest);
    let more = card.querySelector(".confirm-more");
    if (card === newest && waitingCards.length > 1) {
      if (!more) { more = document.createElement("button"); more.type = "button"; more.className = "confirm-more"; card.prepend(more); }
      more.dataset.confirmJump = waitingCards.at(-2).dataset.id;
      more.textContent = `+${waitingCards.length - 1} more pending`;
    } else if (more) more.remove();
    if (becomingSticky) card.scrollTop = card.scrollHeight;
  }
}

// an earlier session of the folder: one bar (expandable), or one small line when nobody said anything
function chatEarlierHtml(g) {
  const span = `${when(g.opened_at)}–${when(g.closed_at)}`;
  if (!g.message_count) return `<div class="cm sys chat-earlier-empty" data-earlier="${esc(g.id)}">Earlier session ${esc(span)} · opened and closed, no messages</div>`;
  const n = `${g.message_count} message${g.message_count === 1 ? "" : "s"}`;
  return `<div class="chat-earlier" data-earlier="${esc(g.id)}">
    <button type="button" class="chat-earlier-bar" aria-expanded="false">Earlier session ${esc(span)} · ${esc(n)} · agents can read it only on request, as history</button>
    <div class="chat-earlier-body" hidden></div></div>`;
}

async function chatsPage(main) {
  clearInterval(chats.timer);
  main.innerHTML = `
    <div class="section-head"><h2>Chats</h2><p>Agent sessions in the same folder talk here, one thread per folder. Read along, and post into an open group to steer it.</p></div>
    <div class="chats${chats.selected ? " thread" : ""}" id="chats">
      <div class="chat-sync" id="chat-sync" role="status" aria-live="polite"></div>
      <div class="chat-list" id="chat-list"><div class="empty">Loading…</div></div>
      <div class="chat-pane" id="chat-pane"></div>
    </div>`;
  const el = main.querySelector("#chats");
  chatRosterToggle(el, false); // drops listeners an earlier roster left on the document
  try { await chatsLoadList(el); } catch (ex) { el.querySelector("#chat-list").innerHTML = `<div class="empty problem">${esc(ex.message)}</div>`; return; }
  if (chats.foldersOpen) await chatFolders(el);
  else if (chats.selected && chatFolderOf(chats.selected)) await chatOpen(el, chats.selected, true);
  else { chats.selected = null; el.classList.remove("thread"); chatPaneEmpty(el); }
  chats.timer = setInterval(() => chatTick(el), 5000);
}

function chatPaneEmpty(el) {
  el.querySelector("#chat-pane").innerHTML = `<div class="empty">${chats.folders.length ? "Pick a folder on the left." : "No group chats yet. Switch chats on for a folder under Folders, or an agent opens one when it helps."}<br><span class="hint">Agent sessions in the same folder talk here, one thread per folder. Read along, and post into an open group to steer it.</span></div>`;
}

async function chatsLoadList(el) {
  const data = await api("GET", "/chats");
  chats.folders = data.folders;
  tabAlerts.update(data.folders);
  chats.folders.forEach(chatLearnColors); // each entry carries its current group's members, in join order
  chatsRenderList(el);
}

// Keep native click targets alive from press through release, including Space activation.
const chatListPresses = new WeakMap();
function chatListPressState(list, el) {
  if (chatListPresses.has(list)) return chatListPresses.get(list);
  const state = { held: false, pending: false, timer: null, controller: null };
  chatListPresses.set(list, state);
  const start = (event) => {
    const pointer = event.type === "pointerdown";
    if (pointer ? event.button !== 0 : ![" ", "Enter"].includes(event.key)) return;
    if (!event.target.closest("button")) return;
    clearTimeout(state.timer);
    state.controller?.abort();
    state.controller = new AbortController();
    state.held = true;
    const finish = (end) => {
      if (end.type !== "blur" && (pointer ? end.pointerId !== event.pointerId : end.key !== event.key)) return;
      state.controller.abort();
      // The browser dispatches click after pointerup/keyup, before the next task.
      state.timer = setTimeout(() => {
        state.held = false;
        if (state.pending && list.isConnected && el.isConnected) chatsRenderList(el);
        state.pending = false;
      }, 0);
    };
    const options = { signal: state.controller.signal };
    document.addEventListener(pointer ? "pointerup" : "keyup", finish, options);
    if (pointer) document.addEventListener("pointercancel", finish, options);
    window.addEventListener("blur", finish, options);
  };
  list.addEventListener("pointerdown", start);
  list.addEventListener("keydown", start);
  return state;
}

function chatsRenderList(el) {
  const list = el.querySelector("#chat-list");
  const press = chatListPressState(list, el);
  if (press.held) { press.pending = true; chatNavBadge(); return; }
  const top = `<div class="chat-list-top"><button type="button" class="btn quiet${chats.foldersOpen ? " on" : ""}" id="chat-folders-btn">Folders · chats on or off</button>
    <button type="button" class="btn quiet" id="chat-newimpromptu" aria-haspopup="dialog" aria-expanded="${chats.impromptuPanel ? "true" : "false"}">New impromptu chat…</button></div>`;
  list.innerHTML = top + (chats.folders.map((f) => chatGroupRow(f) + (chatKey(f) === chats.selected ? chatMembersHtml(f) : "")).join("")
    || `<div class="empty">No chats yet.</div>`);
  list.querySelectorAll("[data-key]").forEach((b) => (b.onclick = () => chatOpen(el, b.dataset.key)));
  chatBindMembers(list, el);
  const fb = list.querySelector("#chat-folders-btn");
  if (fb) fb.onclick = () => chatFolders(el);
  const nb = list.querySelector("#chat-newimpromptu");
  if (nb) nb.onclick = (e) => chatNewImpromptu(el, e.currentTarget);
  chatNavBadge();
}

function chatNavBadge() {
  const nav = document.querySelector('[data-nav="chats"]');
  if (nav) nav.querySelector(".badge")?.remove();
  const n = chatUnread();
  if (nav && n) nav.insertAdjacentHTML("beforeend", ` <span class="badge" aria-label="${n} unread">${n}</span>`);
}

// A member opens its action menu; its claims link still jumps to the oldest held request.
function chatBindMembers(root, el) {
  root.querySelectorAll("[data-agent-menu]").forEach((b) => (b.onclick = () => chatAgentMenu(el, b)));
  root.querySelectorAll("[data-claim]").forEach((b) => (b.onclick = () => chatShowMessage(el, b.dataset.claim)));
}

// The panel's content. The paste block comes first; the `claude mcp add` line is optional and folded away.
// An impromptu chat has no folder to stop joins for, so only a new secret is offered there.
function chatOutsideBodyHtml(code, impromptu) {
  if (!code) return `<p class="hint">No outside joins are open for this chat. Create a Chat ID and secret, then paste them into an agent's session on another machine.</p>
           <div class="op-actions"><button type="button" class="btn primary" data-op="create">Create</button></div>`;
  const row = (label, key, value) => `<div class="op-row"><span class="op-k">${label}</span><code>${esc(value)}</code><button type="button" class="btn quiet" data-copy="${key}" aria-label="Copy ${label}">Copy</button></div>`;
  return `<div class="op-k">Paste into the other agent's session</div><textarea readonly rows="6" aria-label="Paste block">${esc(code.paste)}</textarea>
           <div class="op-actions"><button type="button" class="btn" data-copy="paste">Copy paste block</button></div>
           ${row("Chat ID", "chat_id", code.chat_id)}${row("Secret", "secret", code.secret)}
           <details><summary>Optional: MCP setup</summary>
             <textarea readonly rows="3" aria-label="MCP setup line">${esc(code.setup)}</textarea>
             <div class="op-actions"><button type="button" class="btn" data-copy="setup">Copy setup line</button></div></details>
           <div class="op-actions"><button type="button" class="btn" data-op="new">New secret</button>${impromptu ? "" : ` <button type="button" class="btn danger" data-op="stop">Stop outside joins</button>`}</div>`;
}

// A top-layer popover stays clear of the roster's scrolling and works with a click, tap or keyboard.
// 0.29.0: the join code of this chat, in a popover over the page (nothing in the flow moves)
async function chatOutsidePanel(el, trigger, preset = null) {
  const wasOpen = !!chats.outsidePanel;
  chats.outsidePanel?.close();
  if (wasOpen) return;
  const gid = chats.currentId;
  const impromptu = !!chats.group?.impromptu;
  const panel = document.createElement("div");
  panel.className = "outside-panel";
  panel.setAttribute("popover", "auto");
  panel.setAttribute("role", "dialog");
  panel.setAttribute("aria-label", "Outside agent");
  document.body.append(panel);
  const close = (restoreFocus = false) => {
    if (chats.outsidePanel?.panel !== panel) return;
    chats.outsidePanel = null;
    window.removeEventListener("resize", close);
    trigger.setAttribute("aria-expanded", "false");
    panel.remove();
    if (restoreFocus === true && trigger.isConnected) trigger.focus({ preventScroll: true });
  };
  chats.outsidePanel = { panel, close };
  panel.addEventListener("toggle", (e) => { if (e.newState === "closed") close(); });
  window.addEventListener("resize", close);
  const path = `/chats/groups/${encodeURIComponent(gid)}/join-code`;
  const place = () => {
    const rect = trigger.getBoundingClientRect();
    const view = window.visualViewport;
    const left = view?.offsetLeft || 0, top = view?.offsetTop || 0;
    const width = view?.width || innerWidth, height = view?.height || innerHeight;
    panel.style.maxHeight = `${Math.max(120, height - 16)}px`;
    panel.style.left = `${Math.max(left + 8, Math.min(rect.right - panel.offsetWidth, left + width - panel.offsetWidth - 8))}px`;
    panel.style.top = `${Math.max(top + 8, Math.min(rect.bottom + 4, top + height - panel.offsetHeight - 8))}px`;
  };
  const draw = (code, error = "") => {
    panel.innerHTML = `<div class="agent-menu-name">Outside agent</div>${chatOutsideBodyHtml(code, impromptu)}`
      + `<div class="form-error" role="alert">${esc(error)}</div>`;
    panel._code = code;
    if (panel.matches(":popover-open")) place();
  };
  panel.onclick = async (e) => {
    const b = e.target.closest("button[data-copy], button[data-op]");
    if (!b) return;
    if (b.dataset.copy) {
      const ok = await copyText(panel._code?.[b.dataset.copy] ?? "", panel);
      toast(ok === false ? "Could not copy" : "Copied");
      return;
    }
    const op = b.dataset.op;
    if (op === "stop" && !confirm("Stop outside joins? The secret stops working; agents that already joined stay.")) return;
    b.disabled = true;
    try {
      if (op === "stop") { await api("DELETE", path); draw(null); }
      else draw((await api("POST", path)).code);
    } catch (ex) { draw(panel._code, ex.message); }
  };
  panel.onkeydown = (e) => { if (e.key === "Escape") { e.preventDefault(); close(true); } };
  panel.innerHTML = '<div class="agent-menu-name">Outside agent</div><div class="hint">Loading…</div>';
  panel.showPopover();
  trigger.setAttribute("aria-expanded", "true");
  place();
  try { draw(preset || (await api("GET", path)).code); }
  catch (ex) { draw(null, ex.message); }
  panel.querySelector("button")?.focus();
}
// 0.30.0: a chat without a folder. A popover with a title field; on success the chat opens with its Outside agent panel.
function chatNewImpromptu(el, trigger) {
  const wasOpen = !!chats.impromptuPanel;
  chats.impromptuPanel?.close();
  if (wasOpen) return;
  const panel = document.createElement("div");
  panel.className = "impromptu-panel";
  panel.setAttribute("popover", "auto");
  panel.setAttribute("role", "dialog");
  panel.setAttribute("aria-label", "New impromptu chat");
  panel.innerHTML = `<form><label class="op-k" for="chat-imp-title">Title</label>
    <input type="text" id="chat-imp-title" maxlength="80" autocomplete="off" placeholder="What is this chat for?">
    <div class="op-actions"><button type="submit" class="btn primary">Create</button></div>
    <div class="form-error" role="alert"></div></form>`;
  document.body.append(panel);
  const close = () => {
    if (chats.impromptuPanel?.panel !== panel) return;
    chats.impromptuPanel = null;
    window.removeEventListener("resize", close);
    trigger.setAttribute("aria-expanded", "false");
    panel.remove();
  };
  chats.impromptuPanel = { panel, close };
  panel.addEventListener("toggle", (e) => { if (e.newState === "closed") close(); });
  window.addEventListener("resize", close);
  const form = panel.querySelector("form");
  const err = panel.querySelector(".form-error");
  form.onsubmit = async (e) => {
    e.preventDefault();
    const btn = form.querySelector("button[type=submit]");
    btn.disabled = true;
    try {
      const r = await api("POST", "/chats/impromptu", { title: form.querySelector("input").value.trim() });
      close();
      await chatsLoadList(el);
      const f = chats.folders.find((x) => x.id === r.group_id);
      if (!f) return;
      await chatOpen(el, chatKey(f));
      const open = el.querySelector("#chat-outsidebtn");
      if (open && chats.currentId === r.group_id) chatOutsidePanel(el, open, { chat_id: r.chat_id, secret: r.secret, paste: r.paste, setup: r.setup });
    } catch (ex) { err.textContent = ex.message; btn.disabled = false; }
  };
  panel.onkeydown = (e) => { if (e.key === "Escape") { e.preventDefault(); close(); trigger.focus({ preventScroll: true }); } };
  panel.showPopover();
  trigger.setAttribute("aria-expanded", "true");
  const rect = trigger.getBoundingClientRect();
  const view = window.visualViewport;
  const left = view?.offsetLeft || 0, top = view?.offsetTop || 0;
  const width = view?.width || innerWidth, height = view?.height || innerHeight;
  panel.style.left = `${Math.max(left + 8, Math.min(rect.left, left + width - panel.offsetWidth - 8))}px`;
  panel.style.top = `${Math.max(top + 8, Math.min(rect.bottom + 4, top + height - panel.offsetHeight - 8))}px`;
  panel.querySelector("input").focus({ preventScroll: true });
}
function chatAgentMenu(el, trigger) {
  const id = trigger.dataset.agentMenu;
  const wasOpen = chats.agentMenu?.id === id;
  chats.agentMenu?.close();
  if (wasOpen) return;
  const g = chatFolderOf(chats.selected);
  const m = g?.members.find((member) => member.id === id && !member.left_at);
  if (!m) return;
  const name = m.name || CHAT_WHO[m.kind] || "Agent";
  const menu = document.createElement("div");
  menu.className = "agent-menu";
  menu.setAttribute("popover", "auto");
  menu.setAttribute("role", "menu");
  menu.setAttribute("aria-label", `Actions for ${name}`);
  menu.innerHTML = `<div class="agent-menu-name">${esc(name)}</div>
    <button type="button" role="menuitem" data-action="rename">Rename</button>
    <button type="button" role="menuitem" data-action="role">${m.role ? "Change role…" : "Set role…"}</button>
    ${m.role ? '<button type="button" role="menuitem" data-action="role-clear">Clear role</button>' : ""}
    ${m.external ? "" : `<button type="button" role="menuitem" data-action="reset" ${m.resettable === false ? `disabled title="${esc(m.reset_note || "Context cannot be cleared here")}"` : ""}>Clear context</button>`}
    <button type="button" role="menuitem" data-action="lead" ${m.is_lead ? "disabled" : ""}>${m.is_lead ? "Lead developer" : "Make lead developer"}</button>
    <button type="button" role="menuitem" class="danger" data-action="remove">Remove from chat</button>
    <button type="button" role="menuitem" class="agent-menu-mention" data-action="mention">Mention @${esc(name)}</button>`;
  document.body.append(menu);
  const close = (restoreFocus = false) => {
    if (chats.agentMenu?.menu !== menu) return;
    chats.agentMenu = null;
    window.removeEventListener("resize", close);
    window.visualViewport?.removeEventListener("resize", close);
    trigger.setAttribute("aria-expanded", "false");
    menu.remove();
    if (restoreFocus === true && el.isConnected) {
      const back = trigger.isConnected ? trigger : el.querySelector(`[data-agent-menu="${CSS.escape(id)}"]`);
      back?.focus({ preventScroll: true });
    }
  };
  chats.agentMenu = { id, menu, close };
  menu.addEventListener("toggle", (e) => { if (e.newState === "closed") close(); });
  window.addEventListener("resize", close);
  window.visualViewport?.addEventListener("resize", close);
  menu.showPopover();
  trigger.setAttribute("aria-expanded", "true");
  const rect = trigger.getBoundingClientRect();
  const view = window.visualViewport;
  const left = view?.offsetLeft || 0;
  const top = view?.offsetTop || 0;
  const width = view?.width || innerWidth;
  const height = view?.height || innerHeight;
  menu.style.maxHeight = `${Math.max(44, height - 16)}px`;
  menu.style.left = `${Math.max(left + 8, Math.min(rect.left, left + width - menu.offsetWidth - 8))}px`;
  menu.style.top = `${Math.max(top + 8, Math.min(rect.bottom + 4, top + height - menu.offsetHeight - 8))}px`;
  const items = [...menu.querySelectorAll("button:not(:disabled)")];
  items[0]?.focus();
  menu.onkeydown = (e) => {
    const i = items.indexOf(document.activeElement);
    let next;
    if (e.key === "ArrowDown") next = (i + 1) % items.length;
    if (e.key === "ArrowUp") next = (i - 1 + items.length) % items.length;
    if (e.key === "Home") next = 0;
    if (e.key === "End") next = items.length - 1;
    if (next !== undefined) { e.preventDefault(); items[next].focus(); }
    if (e.key === "Escape") { e.preventDefault(); close(true); }
    if (e.key === "Tab") close(true);
  };
  menu.onclick = async (e) => {
    const action = e.target.closest("[data-action]")?.dataset.action;
    if (!action) return;
    close();
    if (chats.currentId !== g.id) return;
    chatRosterToggle(el, false);
    if (action === "rename") return chatRename(el, id, name);
    if (action === "role") return chatRole(el, id, name, m.role || "");
    if (action === "reset") return chatReset(el, id, name);
    if (action === "mention") return chatMention(el, m.name || "");
    if (action === "remove" && !confirm(`Remove ${name} from this chat? Its session keeps running, but its claims are released and it needs a new session to rejoin.`)) return;
    try {
      if (action === "lead") await api("PUT", `/chats/members/${encodeURIComponent(id)}/lead`);
      if (action === "role-clear") await api("PUT", `/chats/members/${encodeURIComponent(id)}/role`, { role: "" });
      if (action === "remove") await api("DELETE", `/chats/members/${encodeURIComponent(id)}`);
      await chatTick(el);
    } catch (ex) { toast(ex.message); }
  };
}

// the reset button: after a confirm, the member's host relay types /clear in its window; the thread gets the outcome
async function chatReset(el, id, name) {
  if (!confirm(`Clear the context of ${name}? Its window gets /clear typed in, as if you did it there.`)) return;
  try { await api("POST", `/chats/${encodeURIComponent(chats.currentId)}/reset`, { member_ids: [id] }); await chatTick(el); }
  catch (ex) { toast(ex.message); }
}

// On a phone the members fold into one line in the header; tapping it opens all of them, as on desktop, in a
// panel that floats over the thread (nothing moves). Escape, a tap outside or picking someone closes it.
// The 5 s poll refills it only when a member changed: replacing the rows under a finger ends an iOS swipe and
// resets the scroll. Its buttons are handled by one listener on the roster (chatOpen), so a refill needs no rebinding.
function chatRosterFill(el, g) {
  const roster = el.querySelector("#chat-roster");
  const html = chatMembersHtml(g);
  if (roster.dataset.sig === html) return;
  const top = roster.scrollTop;
  roster.innerHTML = html;
  roster.dataset.sig = html;
  roster.scrollTop = top;
}
// as tall as the space left between the header and the bottom of what the viewer sees (keyboard included)
function chatRosterSize(el) {
  const roster = el.querySelector("#chat-roster");
  const head = el.querySelector(".chat-head");
  if (!roster || roster.hidden || !head) return;
  const room = el.getBoundingClientRect().bottom - head.getBoundingClientRect().bottom - 16;
  roster.style.maxHeight = `${Math.max(120, Math.floor(room))}px`;
}
function chatRosterToggle(el, open) {
  document.removeEventListener("pointerdown", chats.rosterOutside, true);
  document.removeEventListener("keydown", chats.rosterKey, true);
  chats.rosterOutside = chats.rosterKey = null;
  const roster = el.querySelector("#chat-roster");
  const mini = el.querySelector("#chat-mini");
  if (!roster || !mini) return;
  const g = chatFolderOf(chats.selected);
  open = open ?? roster.hidden;
  const hadFocus = roster.contains(document.activeElement);
  if (open && g) chatRosterFill(el, g);
  roster.hidden = !open;
  mini.setAttribute("aria-expanded", String(open));
  if (!open) { if (hadFocus) mini.focus(); return; }
  roster.scrollTop = 0;
  chatRosterSize(el);
  chats.rosterOutside = (e) => {
    if (!roster.isConnected) { chatRosterToggle(el, false); return; }
    if (chats.agentMenu?.menu.contains(e.target)) return;
    if (!roster.contains(e.target) && !mini.contains(e.target)) chatRosterToggle(el, false);
  };
  chats.rosterKey = (e) => { if (e.key === "Escape" && !chats.agentMenu) { chatRosterToggle(el, false); if (mini.isConnected) mini.focus(); } };
  document.addEventListener("pointerdown", chats.rosterOutside, true);
  document.addEventListener("keydown", chats.rosterKey, true);
}

// a wider window has the member list beside the thread, so a roster left open there would float with no button
matchMedia("(max-width: 760px), (max-height: 500px) and (hover: none)").addEventListener("change", () => { const el = document.getElementById("chats"); if (el) chatRosterToggle(el, false); });

// "@" in the composer: a list of the members' names (and all) to pick from, filtered as you type
function chatAtPicker(el, ta, list) {
  let hits = [], pick = 0, start = -1;
  const close = () => { list.hidden = true; hits = []; start = -1; ta.removeAttribute("aria-activedescendant"); };
  const names = () => {
    const f = chatFolderOf(chats.selected);
    const here = f ? f.members.filter((m) => !m.left_at && m.name) : [];
    return [...here.map((m) => ({ name: m.name, kind: CHAT_WHO[m.kind] || m.kind })), { name: "all", kind: "everyone acts" }];
  };
  const draw = () => {
    list.innerHTML = hits.map((h, i) => `<li role="option" id="chat-at-${i}" data-i="${i}" aria-selected="${i === pick}" class="${i === pick ? "on" : ""}">@${esc(h.name)} <small>${esc(h.kind)}</small></li>`).join("");
    list.hidden = !hits.length;
    if (hits.length) ta.setAttribute("aria-activedescendant", `chat-at-${pick}`);
  };
  const choose = (i) => {
    const h = hits[i];
    if (!h) return;
    const end = ta.selectionStart;
    ta.value = `${ta.value.slice(0, start)}@${h.name} ${ta.value.slice(end)}`;
    const pos = start + h.name.length + 2;
    close();
    ta.focus({ preventScroll: true });
    ta.setSelectionRange(pos, pos);
    ta.dispatchEvent(new Event("input"));
  };
  const update = () => {
    const before = ta.value.slice(0, ta.selectionStart ?? 0);
    const m = /(^|[\s(\[{<"'])@([A-Za-z0-9]*)$/.exec(before);
    if (!m) { close(); return; }
    start = before.length - m[2].length - 1;
    const q = m[2].toLowerCase();
    hits = names().filter((h) => h.name.toLowerCase().startsWith(q)).slice(0, 8);
    pick = Math.min(pick, Math.max(0, hits.length - 1));
    draw();
  };
  ta.addEventListener("input", update);
  ta.addEventListener("click", update);
  ta.addEventListener("blur", () => setTimeout(close, 150));
  list.onmousedown = (e) => { const li = e.target.closest("[data-i]"); if (li) { e.preventDefault(); choose(+li.dataset.i); } };
  return {
    key(e) {
      if (list.hidden || !hits.length) return false;
      if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); pick = (pick + (e.key === "ArrowDown" ? 1 : hits.length - 1)) % hits.length; draw(); return true; }
      if (e.key === "Enter" || e.key === "Tab") { e.preventDefault(); choose(pick); return true; }
      if (e.key === "Escape") { e.preventDefault(); close(); return true; }
      return false;
    },
  };
}

function chatRename(el, id, name) {
  openForm({
    title: `Rename ${name}`,
    intro: "The other members see a line in the chat. Names are unique in the group.",
    fields: [{ name: "name", label: "Name", kind: "text", value: name, help: "One word, 2–20 letters or digits, starting with a letter." }],
    submit: "Rename",
    onSubmit: async (v) => { await api("PUT", `/chats/members/${encodeURIComponent(id)}`, { name: v.name }); await chatTick(el); },
  });
}

function chatRole(el, id, name, role) {
  openForm({
    title: `Role of ${name}`,
    intro: "What this agent is in the chat for. Your role locks it: the lead and the agent can no longer change it. It never limits what the agent may take on.",
    fields: [{ name: "role", label: "Role", kind: "text", value: role, help: "Free text, at most 40 characters. Leave it empty to clear it." }],
    submit: "Save role",
    onSubmit: async (v) => { await api("PUT", `/chats/members/${encodeURIComponent(id)}/role`, { role: v.role }); await chatTick(el); },
  });
}

// ---- Folders: where chats are on (sessions join when they start) and where a chat can be opened now
async function chatFolders(el) {
  chats.selected = null;
  chats.currentId = null;
  chats.foldersOpen = true;
  el.classList.add("thread");
  chatsRenderList(el);
  const pane = el.querySelector("#chat-pane");
  pane.innerHTML = `<div class="empty">Loading…</div>`;
  let data;
  try { data = await api("GET", "/chats/folders"); } catch (ex) { pane.innerHTML = `<div class="empty problem">${esc(ex.message)}</div>`; return; }
  if (!chats.foldersOpen) return;
  const row = (f) => {
    const bits = [f.host];
    if (f.present) bits.push(`${f.present} session${f.present === 1 ? "" : "s"} here, not in a chat`);
    if (f.open_group_id) bits.push(`chat open${f.adhoc ? " (opened on demand)" : ""} · ${f.members} member${f.members === 1 ? "" : "s"}`);
    const key = esc(JSON.stringify([f.host, f.folder]));
    return `<li class="cf-row"><div class="cf-name"><span class="mono">${esc(f.folder)}</span><small>${esc(bits.join(" · "))}</small></div>
      <label class="fyi-toggle cf-on" title="Agent sessions that start here join the folder's chat"><input type="checkbox" data-fen="${key}" ${f.enabled ? "checked" : ""}> Chats on</label>
      ${f.open_group_id ? `<button type="button" class="btn quiet" data-fshow="${key}">Show chat</button>`
        : `<button type="button" class="btn" data-fopen="${key}" title="Open a chat now and invite the sessions here">Open chat</button>`}
      ${f.editable || f.deletable ? `<span class="cf-edit">${f.editable ? `<button type="button" class="btn quiet" data-fedit="${key}">Edit</button>` : ""}<button type="button" class="btn quiet danger" data-fdel="${key}" data-chats="${f.closed_chats}" data-msgs="${f.closed_messages}">Delete</button></span>` : `<span class="cf-edit" aria-hidden="true"></span>`}</li>`;
  };
  pane.innerHTML = `
    <div class="chat-head"><button type="button" class="btn quiet back" id="chat-back" aria-label="All folders">‹ Chats</button>
      <div class="grow"><b>Folders</b><span class="hint">Chats on: agent sessions that start in the folder join its chat and report in. Off: they stay out, and an agent (or you) can still open a chat there when it helps.</span></div>
      <button type="button" class="btn" id="cf-add">Add folder…</button></div>
    <div class="chat-folders">${data.folders.length ? `<ul>${data.folders.map(row).join("")}</ul>` : `<div class="empty">No folders yet. They appear when an agent session starts, or add one.</div>`}</div>`;
  const back = () => { chats.foldersOpen = false; el.classList.remove("thread"); chatsRenderList(el); chatPaneEmpty(el); };
  pane.querySelector("#chat-back").onclick = back;
  const parse = (k) => { const [host, folder] = JSON.parse(k); return { host, folder }; };
  pane.querySelectorAll("[data-fen]").forEach((cb) => (cb.onchange = async () => {
    cb.disabled = true;
    try { await api("PUT", "/chats/folders", { ...parse(cb.dataset.fen), enabled: cb.checked }); toast(cb.checked ? "Chats on: new sessions there join" : "Chats off: an open chat stays until it empties"); }
    catch (ex) { cb.checked = !cb.checked; toast(ex.message); }
    finally { cb.disabled = false; }
  }));
  pane.querySelectorAll("[data-fopen]").forEach((b) => (b.onclick = async () => {
    b.disabled = true;
    try {
      const r = await api("POST", "/chats/folders/open", parse(b.dataset.fopen));
      toast(r.invited ? `Chat opened; ${r.invited} session${r.invited === 1 ? "" : "s"} invited` : "Chat opened; no session is here to invite yet");
      await chatsLoadList(el);
      await chatFolders(el);
    } catch (ex) { toast(ex.message); b.disabled = false; }
  }));
  pane.querySelectorAll("[data-fshow]").forEach((b) => (b.onclick = async () => {
    chats.foldersOpen = false;
    await chatsLoadList(el);
    const k = JSON.stringify(JSON.parse(b.dataset.fshow));
    if (chatFolderOf(k)) chatOpen(el, k); else back();
  }));
  pane.querySelectorAll("[data-fedit]").forEach((b) => (b.onclick = () => {
    const f = parse(b.dataset.fedit);
    openForm({
      title: "Edit folder",
      intro: "Correct the host or path. Chats stay on or off as they were.",
      fields: [
        { name: "host", label: "Host", kind: "select", value: f.host, options: data.hosts.map((h) => [h, h]) },
        { name: "folder", label: "Folder", kind: "text", value: f.folder, help: "Absolute path of the git checkout (or folder) the agents work in." },
      ],
      submit: "Save",
      onSubmit: async (v) => { await api("POST", "/chats/folders/move", { ...f, new_host: v.host, new_folder: v.folder }); await chatFolders(el); },
    });
  }));
  pane.querySelectorAll("[data-fdel]").forEach((b) => (b.onclick = () => {
    const f = parse(b.dataset.fdel);
    const n = +b.dataset.chats || 0, m = +b.dataset.msgs || 0;
    const what = n ? ` This also deletes its ${n} earlier chat${n === 1 ? "" : "s"} (${m} message${m === 1 ? "" : "s"}) now, instead of after the retention period. This cannot be undone.` : "";
    confirmAction("Delete folder", `Remove <span class="mono">${esc(f.folder)}</span> on ${esc(f.host)} from the list? Sessions that start there stay out of chats.${what}`, n ? "Delete with history" : "Delete",
      async () => { await api("POST", "/chats/folders/delete", { ...f, with_history: n > 0 }); await chatsLoadList(el); await chatFolders(el); });
  }));
  pane.querySelector("#cf-add").onclick = () => openForm({
    title: "Add a folder",
    intro: "Switch chats on for a folder before any agent has started there.",
    fields: [
      { name: "host", label: "Host", kind: "select", value: data.hosts[0] || "", options: data.hosts.map((h) => [h, h]), help: "The chat host of the API client the agents there use." },
      { name: "folder", label: "Folder", kind: "text", value: "", placeholder: "/home/alex/project", help: "Absolute path of the git checkout (or folder) the agents work in." },
    ],
    submit: "Switch chats on",
    onSubmit: async (v) => { await api("PUT", "/chats/folders", { host: v.host, folder: v.folder, enabled: true }); await chatFolders(el); },
  });
}

// The mentions in the composer, each on a tint of its agent colour: a layer behind the textarea holds the same text
// (transparent) with the mentions marked, laid out exactly as the textarea lays out its own (same box, font and
// wrapping; the width of the textarea's text area, so a scrollbar does not change the wrapping).
function chatMarksSync(ta, marks) {
  if (!marks) return;
  const text = ta.value;
  const has = text.includes("@");
  if (has || marks.dataset.had === "1") { // no @ now and none before: the layer stays empty, nothing to redraw
    marks.innerHTML = has ? chatMentionMarks(text, chatMentionColour(chats.names)) + (text.endsWith("\n") ? " " : "") : "";
    marks.dataset.had = has ? "1" : "";
  }
  if (!has) return;
  const size = `${ta.clientWidth}x${ta.offsetHeight}`;
  if (marks.dataset.size !== size) { // measuring forces a layout: only when the box changed size
    const cs = getComputedStyle(ta);
    marks.style.width = `${ta.clientWidth + parseFloat(cs.borderLeftWidth) + parseFloat(cs.borderRightWidth)}px`;
    marks.style.height = `${ta.offsetHeight}px`;
    marks.dataset.size = size;
  }
  marks.scrollTop = ta.scrollTop;
}

// a click on a member: "@Name " at the cursor in the composer
function chatMention(el, name) {
  const ta = el.querySelector("#chat-text");
  if (!name || !ta || el.querySelector("#chat-compose")?.hidden) return;
  const at = ta.selectionStart ?? ta.value.length;
  const before = ta.value.slice(0, at);
  const pad = before && !/\s$/.test(before) ? " " : "";
  ta.value = `${before}${pad}@${name} ${ta.value.slice(ta.selectionEnd ?? at)}`;
  const pos = before.length + pad.length + name.length + 2;
  ta.focus({ preventScroll: true });
  ta.setSelectionRange(pos, pos);
  ta.dispatchEvent(new Event("input"));
}

function chatShowMessage(el, id) {
  const m = id && el.querySelector(`#chat-msgs [data-id="${CSS.escape(id)}"]`);
  if (!m) return false;
  m.scrollIntoView({ block: "center", behavior: "smooth" });
  m.classList.remove("flash");
  void m.offsetWidth;
  m.classList.add("flash");
  return true;
}

// Opening a thread replaces the pane; the poll skips its turn meanwhile (it would see no current group and open
// the same thread a second time).
async function chatOpen(el, key, keep = false) {
  chatRosterToggle(el, false);
  const version = chats.openVersion = (chats.openVersion || 0) + 1;
  chats.opening = (chats.opening || 0) + 1;
  try { await chatOpenThread(el, key, keep, version); } finally { chats.opening -= 1; }
}

async function chatOpenThread(el, key, keep = false, version = chats.openVersion) {
  const f = chatFolderOf(key);
  if (!f) return;
  const current = () => chats.openVersion === version && chats.selected === key && el.isConnected;
  chats.foldersOpen = false;
  chats.selected = key;
  chats.lastId = null;
  chats.currentId = null;
  chats.replyTo = null;
  chats.msgs = {};
  el.classList.add("thread");
  chatsRenderList(el);
  const pane = el.querySelector("#chat-pane");
  pane.innerHTML = `<div class="empty">Loading…</div>`;
  let data, info;
  try {
    info = await api("GET", `/chats/folder?host=${encodeURIComponent(f.host)}&folder=${encodeURIComponent(f.folder)}`);
    if (!current()) return;
    const id = info.groups[info.groups.length - 1].id;
    data = await api("GET", `/chats/${encodeURIComponent(id)}/messages`);
  } catch (ex) {
    if (current()) pane.innerHTML = `<div class="empty problem">${esc(ex.message)}</div>`;
    return;
  }
  if (!current()) return;
  const g = data.group;
  chatLearnColors(g);
  chatLearnNames(g);
  const id = g.id;
  chats.currentId = id;
  pane.innerHTML = `
    <div class="chat-head thread-head"><button type="button" class="btn quiet back" id="chat-back" aria-label="All folders"><svg viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path d="M10 3 5 8l5 5"/></svg></button>
      <div class="grow"><b id="chat-title"></b><span class="hint" id="chat-sub"></span><button type="button" class="chat-mini" id="chat-mini" aria-expanded="false" aria-controls="chat-roster" hidden></button></div>
      <div class="chat-head-note"><button type="button" class="btn quiet" id="chat-limitbtn" hidden title="How many messages each agent may post while this group is paused"></button>
        <button type="button" class="btn quiet" id="chat-closebtn" hidden title="End this chat for everyone">Close chat</button>
        <button type="button" class="btn quiet" id="chat-outsidebtn" aria-haspopup="dialog" aria-expanded="false" hidden title="Let an agent from another machine join this chat">Outside agent…</button>
        <span class="hint chat-watch off" id="chat-watch" title="While you're watching, the group does not pause itself"><i aria-hidden="true"></i><span class="long">You're watching: no auto-pause</span><span class="short">Watching</span></span></div>
      <button type="button" class="btn" id="chat-pausebtn" hidden></button>
      <div class="chat-roster" id="chat-roster" role="region" aria-label="Members" hidden></div>
      <div class="chat-paused" id="chat-paused" role="status" hidden></div></div>
    <div class="chat-msgs" id="chat-msgs" tabindex="0" aria-live="polite" aria-label="Messages"></div>
    <button type="button" class="chat-newer" id="chat-newer" hidden></button>
    <form class="chat-compose" id="chat-compose" hidden>
      <div class="chat-replying" id="chat-replying" hidden><span class="rq"></span><button type="button" class="btn quiet" id="chat-reply-cancel" aria-label="Cancel reply">✕</button></div>
      <label class="sr" for="chat-text">Message this group</label>
      <button type="button" class="btn quiet chat-attach" id="chat-attach" aria-label="Attach files" title="Attach files (or paste, or drop them here)"><svg viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path d="M10.5 4.5 5.3 9.7a1.5 1.5 0 0 0 2.1 2.1l5.4-5.4a3 3 0 0 0-4.2-4.2L3.2 7.6a4.5 4.5 0 0 0 6.4 6.4l4-4" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg></button>
      <input type="file" id="chat-file" multiple hidden>
      <div class="chat-pending" id="chat-pending" aria-live="polite" hidden></div>
      <div class="chat-field"><div class="chat-marks" id="chat-marks" aria-hidden="true"></div><textarea id="chat-text" rows="2" placeholder="Message the group (@ to pick who acts)" spellcheck="true" autocorrect="on" autocapitalize="sentences" autocomplete="off" aria-autocomplete="list" aria-controls="chat-at"></textarea></div>
      <ul class="chat-at" id="chat-at" role="listbox" aria-label="Members to mention" hidden></ul>
      <div class="compose-side"><label class="fyi-toggle" title="A heads-up: everyone reads it, nobody acts on it"><input type="checkbox" id="chat-fyi"> FYI</label>
      <button type="submit" class="btn primary">Send</button></div>
      <div class="form-error" role="alert"></div>
    </form>
    <div class="chat-readonly hint" id="chat-readonly" hidden>This group is closed. It is read-only.</div>
    <div class="chat-drop" id="chat-drop" hidden><span>Drop files to attach them</span></div>`;
  pane.querySelector("#chat-pausebtn").onclick = async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    try { await api("POST", `/chats/${encodeURIComponent(chats.currentId)}/${btn.dataset.act}`); await chatTick(el); }
    catch (ex) { toast(ex.message); }
    finally { btn.disabled = false; }
  };
  const roster = pane.querySelector("#chat-roster");
  pane.querySelector("#chat-mini").onclick = (e) => {
    chatRosterToggle(el);
    if (e.detail === 0 && !roster.hidden) roster.querySelector(".cmem-main")?.focus(); // opened from the keyboard
  };
  roster.onclick = (e) => {
    const b = e.target.closest("[data-agent-menu], [data-claim]");
    if (!b) return;
    if (b.dataset.agentMenu) { chatAgentMenu(el, b); return; }
    chatRosterToggle(el, false);
    chatShowMessage(el, b.dataset.claim);
  };
  pane.querySelector("#chat-back").onclick = () => { chatRosterToggle(el, false); chats.selected = null; el.classList.remove("thread"); chatsRenderList(el); chatPaneEmpty(el); };
  pane.querySelector("#chat-outsidebtn").onclick = (e) => chatOutsidePanel(el, e.currentTarget);
  pane.querySelector("#chat-closebtn").onclick = async (e) => {
    if (!confirm("Close this chat? Everyone is removed and the thread becomes read-only.")) return;
    const btn = e.currentTarget;
    btn.disabled = true;
    try { await api("POST", `/chats/${encodeURIComponent(chats.currentId)}/close`); chats.outsidePanel?.close(); await chatTick(el); }
    catch (ex) { toast(ex.message); }
    finally { btn.disabled = false; }
  };
  pane.querySelector("#chat-limitbtn").onclick = () => {
    const cur = chats.group || {};
    openForm({
      title: "Messages while paused",
      intro: `How many messages each agent may still post while this group is paused. Empty: the setting (${esc(String(cur.paused_posts_effective ?? 5))} now, unless overridden here).`,
      fields: [{ name: "paused_posts", label: "Per agent", kind: "int", value: cur.paused_posts ?? "", help: "0–50; 0: none. Beyond it an agent is told to wait for you." }],
      submit: "Save",
      onSubmit: async (v) => { await api("PUT", `/chats/${encodeURIComponent(chats.currentId)}/settings`, { paused_posts: v.paused_posts }); await chatTick(el); },
    });
  };
  const box = pane.querySelector("#chat-msgs");
  const earlier = g.impromptu ? [] : info.groups.slice(0, -1); // oldest first, above the current group; an impromptu chat has none
  box.innerHTML = earlier.map(chatEarlierHtml).join("") + (data.messages.map((m) => chatMessageHtml(m, g.state === "open")).join("") || `<div class="empty">No messages yet.</div>`);
  const replying = pane.querySelector("#chat-replying");
  const setReply = (id) => {
    const m = id ? chats.msgs[id] : null;
    chats.replyTo = m ? id : null;
    replying.hidden = !m;
    replying.querySelector(".rq").textContent = m ? `Replying to ${chatWhoLabel(m.author, m.member_id, m.name)}: ${chatExcerpt(m.text)}` : "";
  };
  replying.querySelector("#chat-reply-cancel").onclick = () => { setReply(null); pane.querySelector("#chat-text").focus({ preventScroll: true }); };
  box.onclick = async (e) => {
    const more = e.target.closest("[data-confirm-jump]");
    if (more) { chatShowMessage(el, more.dataset.confirmJump); return; }
    const quote = e.target.closest("[data-quote]");
    if (quote) {
      if (!chatShowMessage(el, quote.dataset.quote)) toast("Original message is not available in this chat.");
      return;
    }
    const rel = e.target.closest("[data-release]");
    if (rel) {
      rel.disabled = true;
      try { await api("POST", `/chats/messages/${encodeURIComponent(rel.dataset.release)}/release`); await chatTick(el); }
      catch (ex) { toast(ex.message); rel.disabled = false; }
      return;
    }
    const rb = e.target.closest("[data-reply]");
    if (rb) { setReply(rb.dataset.reply); pane.querySelector("#chat-text").focus({ preventScroll: true }); return; }
    const bar = e.target.closest(".chat-earlier-bar");
    if (bar) { chatToggleEarlier(bar); return; }
    const confirm = e.target.closest("[data-creq]");
    if (confirm) {
      pane.querySelectorAll(`[data-creq="${CSS.escape(confirm.dataset.creq)}"]`).forEach((x) => { x.disabled = true; });
      try { await api("POST", `/chats/confirm-requests/${encodeURIComponent(confirm.dataset.creq)}/${confirm.dataset.act}`); await chatTick(el); }
      catch (ex) {
        // A failed response may still have committed: a retry is safe because the server accepts one decision only.
        pane.querySelectorAll(`[data-creq="${CSS.escape(confirm.dataset.creq)}"]`).forEach((x) => { x.disabled = false; });
        toast(ex.message); await chatTick(el);
      }
      return;
    }
    const jb = e.target.closest("[data-jreq]");
    if (jb) {
      box.querySelectorAll(`[data-jreq="${CSS.escape(jb.dataset.jreq)}"]`).forEach((x) => { x.disabled = true; });
      try { await api("POST", `/chats/join-requests/${encodeURIComponent(jb.dataset.jreq)}/${jb.dataset.act}`); await chatTick(el); }
      catch (ex) { toast(ex.message); await chatTick(el); }
      return;
    }
    const b = e.target.closest("[data-hreq]");
    if (!b) return;
    box.querySelectorAll(`[data-hreq="${CSS.escape(b.dataset.hreq)}"]`).forEach((x) => { x.disabled = true; });
    try { await api("POST", `/chats/history-requests/${encodeURIComponent(b.dataset.hreq)}/${b.dataset.act}`); await chatTick(el); }
    catch (ex) { toast(ex.message); await chatTick(el); }
  };
  chatSyncConfirmations(box, data.pending_confirm_requests || []);
  chats.lastId = data.messages.length ? data.messages[data.messages.length - 1].id : null;
  chatHeader(el, g, f);
  box.scrollTop = box.scrollHeight;
  // reading the newest message stays that way when the list gets shorter (keyboard, a longer draft, the reply bar)
  let stick = true;
  chats.unseen = 0;
  chatNewerShow(el);
  box.onscroll = () => {
    stick = box.scrollHeight - box.scrollTop - box.clientHeight < 40;
    if (stick && chats.unseen) { chats.unseen = 0; chatNewerShow(el); }
  };
  pane.querySelector("#chat-newer").onclick = () => chatToBottom(el);
  if (window.ResizeObserver) {
    new ResizeObserver(() => { if (stick) box.scrollTop = box.scrollHeight; }).observe(box);
    // the floating "Paused" banner: the thread keeps exactly its height free at the top (it wraps on a phone),
    // and a thread showing the newest message keeps showing it when the banner comes or goes
    const banner = pane.querySelector("#chat-paused");
    new ResizeObserver(() => {
      pane.style.setProperty("--paused-h", `${banner.offsetHeight}px`);
      if (stick) box.scrollTop = box.scrollHeight;
    }).observe(banner);
  }
  const form = pane.querySelector("#chat-compose");
  const ta = form.querySelector("textarea");
  const draftFor = chats.currentId;
  ta.value = chatDraftGet(draftFor);
  const marks = form.querySelector("#chat-marks");
  // Typing must stay cheap with a long thread: the box's height and the mention layer are brought up to date once
  // per frame, not per key; the height is only reset (a full layout) when text was removed, else only read; the
  // mention layer is redrawn only when the text has or had an @, and measured only when the box changed size.
  // The box's height follows its text without ever resizing the real box just to measure it (that resized the
  // composer, so the thread above, so every message was laid out again on each Backspace): a hidden copy outside
  // the layout is measured, and the real box only changes when the number of lines does. The box itself is
  // size-contained (app.css), so an edit inside it never reaches the rest of the page. (Not field-sizing: that
  // makes the box's size depend on its text, and every edit would reach the page again.)
  let mirror = null;
  let shrink = true;
  let queued = 0;
  const measure = () => {
    if (!mirror) {
      mirror = ta.cloneNode(false);
      mirror.removeAttribute("id"); mirror.removeAttribute("name");
      mirror.setAttribute("aria-hidden", "true"); mirror.tabIndex = -1;
      mirror.className = "chat-measure";
      form.append(mirror);
    }
    mirror.style.width = `${ta.offsetWidth}px`;
    mirror.value = ta.value;
    return mirror.scrollHeight;
  };
  const grow = () => {
    queued = 0;
    if (!ta.value) ta.style.height = "";
    else { // always the copy: the box itself is size-contained, so its own scrollHeight says nothing
      const h = `${measure() + 2}px`;
      if (ta.style.height !== h) ta.style.height = h;
    }
    shrink = false;
    chatMarksSync(ta, marks);
  };
  const later = () => { if (!queued) queued = requestAnimationFrame(grow); };
  // the draft goes to the browser's storage at most every 400 ms while typing, and at once when the box loses
  // focus or the page is hidden or left, so nothing typed is lost and a keystroke never waits on storage
  let saveTimer = 0;
  // only the composer that is open saves (chats.flushDraft): an earlier thread's, or one after sign-out, never does
  const saveNow = () => {
    clearTimeout(saveTimer); saveTimer = 0;
    if (chats.flushDraft === saveNow && ta.isConnected) chatDraftSet(draftFor, ta.value);
  };
  chats.flushDraft = saveNow;
  let lastLen = ta.value.length;
  ta.oninput = (e) => {
    // anything that made the text shorter (a delete, typing or pasting over a selection, autocorrect, undo)
    if (!e || !e.inputType || e.inputType.startsWith("delete") || ta.value.length < lastLen) shrink = true;
    lastLen = ta.value.length;
    chatDrafts.mem[draftFor] = ta.value;
    chatDraftLease(draftFor, !!ta.value.trim());
    if (!saveTimer) saveTimer = setTimeout(saveNow, 400);
    later();
  };
  ta.addEventListener("blur", saveNow);
  ta.addEventListener("scroll", () => { marks.scrollTop = ta.scrollTop; }, { passive: true });
  if (window.ResizeObserver) new ResizeObserver(() => { if (marks) marks.dataset.size = ""; later(); }).observe(ta);
  grow();
  const at = chatAtPicker(el, ta, form.querySelector("#chat-at"));
  const fyi = form.querySelector("#chat-fyi");
  ta.onkeydown = (e) => {
    if (at.key(e)) return;
    // touch keyboards: Enter is a new line and Send sends; hardware keyboards: Enter sends (compose-keys.js)
    if (enterAction(e, { touch: matchMedia(TOUCH_QUERY).matches }) === "send") { e.preventDefault(); form.requestSubmit(); }
  };
  const files = chatAttach(el, pane, form, ta);
  form.onsubmit = async (e) => {
    e.preventDefault();
    const text = ta.value.trim();
    if (files.busy()) return; // Send waits for uploads
    const err0 = form.querySelector(".form-error");
    if (files.failed()) { err0.textContent = "Remove the files that could not be attached first."; return; }
    const going = files.sending();
    const ids = going.map((p) => p.file.id);
    if (!text && !ids.length) return;
    const err = form.querySelector(".form-error");
    const btn = form.querySelector("button[type=submit]");
    btn.disabled = true;
    err.textContent = "";
    try {
      const payload = chats.replyTo ? { text, in_reply_to: chats.replyTo } : { text };
      if (fyi.checked) payload.fyi = true;
      if (ids.length) payload.files = ids;
      const res = await api("POST", `/chats/${encodeURIComponent(chats.currentId)}/messages`, payload);
      if (res && res.unknown_mentions && res.unknown_mentions.length) toast(`Nobody here is called ${res.unknown_mentions.map((n) => `@${n}`).join(", ")}: sent as plain text`);
      setReply(null);
      fyi.checked = false;
      ta.value = "";
      chatDraftSet(draftFor, "");
      chatDraftLease(draftFor, false);
      files.sent(going);
      grow();
      await chatTick(el);
      chatToBottom(el); // you see what you sent, wherever you were reading
    } catch (ex) {
      err.textContent = ex.message;
      if (ex.status === 422 && /attach it again/i.test(ex.message)) files.gone();
    }
    finally { btn.disabled = false; ta.focus({ preventScroll: true }); }
  };
  // picking the chat clears its bell; a thread that only reloaded (keep) clears it when the window has focus
  const look = !keep || document.hasFocus();
  const bell = f.alert && look;
  const atSeen = f.owner_mention && look;  // the @ goes the same way as the bell
  const q = [bell ? `alert_upto=${encodeURIComponent(f.alert_at)}` : "", atSeen ? `mention_upto=${encodeURIComponent(f.owner_mention_at)}` : ""].filter(Boolean).join("&");
  if ((g.unread && look) || bell || atSeen) { try { await api("POST", `/chats/${encodeURIComponent(id)}/seen${q ? `?${q}` : ""}`); await chatsLoadList(el); } catch { /* the badge stays; harmless */ } }
}

// Attaching files in the composer: the paperclip, pasting an image, dropping files on the thread. Each file is sent
// as soon as it is picked (one PUT with the raw bytes) and waits on the server until Send names it. The strip of
// pending files floats above the composer, so the thread never moves.
const CHAT_FILE_MAX = 10 * 1024 * 1024;
function chatAttach(el, pane, form, ta) {
  const gid = chats.currentId;
  chats.pendingFiles = chats.pendingFiles || {};
  chats.pendingRender = chats.pendingRender || {};
  // survives a re-render of the thread; after a reload the uploaded ones come back from this browser's storage (the
  // server keeps a pending file for an hour)
  const list = (chats.pendingFiles[gid] = chats.pendingFiles[gid] || chatPendingLoad(gid));
  const strip = form.querySelector("#chat-pending");
  const input = form.querySelector("#chat-file");
  const err = form.querySelector(".form-error");
  const send = form.querySelector("button[type=submit]");
  const box = pane.querySelector("#chat-msgs");
  // the server keeps a pending file for an hour; a chip older than that is shown as gone before Send can fail on it
  const stale = (p) => p.state === "ok" && Date.now() - p.at > 55 * 60 * 1000;
  const render = () => {
    for (const p of list) if (stale(p)) { p.state = "err"; p.error = "expired, attach it again"; }
    strip.hidden = !list.length;
    // as much room at the thread's end as the strip covers, so the lines under it can still be scrolled into view;
    // only the scrollable length grows, nothing on screen moves. When the strip goes, the room stays until it is
    // out of view or a new message comes in (chatDropRoom), so closing the strip never moves the thread either.
    if (list.length) {
      el.classList.add("has-pending");
      requestAnimationFrame(() => { if (!strip.hidden) el.style.setProperty("--pending-h", `${strip.offsetHeight + 8}px`); });
    }
    send.disabled = list.some((p) => p.state === "up");
    chatPendingSave(gid, list);
    strip.innerHTML = list.map((p, i) => {
      const thumb = p.state === "ok" && p.file.kind === "image" ? `<img src="${esc(chatFileUrl(p.file.id))}" alt="">` : `<span class="ph" aria-hidden="true"></span>`;
      const label = p.state === "up" ? "uploading…" : p.state === "err" ? p.error : chatSize(p.size);
      return `<span class="pend ${p.state}">${thumb}<span class="nm">${esc(p.name)}</span><span class="sz">${esc(label)}</span><button type="button" class="btn quiet" data-unpend="${i}" aria-label="Remove ${esc(p.name)}">✕</button></span>`;
    }).join("");
  };
  chats.pendingRender[gid] = render; // an upload that ends after the thread re-rendered updates the strip on screen
  box.onscroll = ((prev) => (e) => {
    prev?.(e);
    const room = parseFloat(el.style.getPropertyValue("--pending-h")) || 0;
    if (!list.length && room && box.scrollHeight - box.scrollTop - box.clientHeight > room) chatDropRoom(el);
  })(box.onscroll);
  const add = (fileList) => {
    err.textContent = "";
    for (const f of fileList) {
      if (list.length >= 10) { err.textContent = "At most 10 files per message."; break; }
      const total = list.filter((q) => q.state !== "err").reduce((n, q) => n + q.size, 0);
      const p = { name: f.name || "pasted.png", size: f.size, state: "up", at: Date.now() };
      list.push(p);
      if (f.size > CHAT_FILE_MAX) { p.state = "err"; p.error = "over 10 MB"; continue; }
      if (total + f.size > CHAT_FILE_MAX) { p.state = "err"; p.error = "over 10 MB in total"; continue; }
      fetch(`/admin/api/chats/${encodeURIComponent(gid)}/files?name=${encodeURIComponent(p.name)}`, {
        method: "PUT", credentials: "same-origin", body: f,
        headers: { "X-Notify-Admin": "1", "Content-Type": f.type || "application/octet-stream" },
      }).then(async (res) => {
        const data = await res.json().catch(() => null);
        if (res.status === 408) throw new Error("too slow; try again on a faster connection");
        if (!res.ok) throw new Error(typeof data?.detail === "string" ? data.detail : `upload failed (HTTP ${res.status})`);
        p.file = data; p.state = "ok"; p.at = Date.now();
      }).catch((ex) => { p.state = "err"; p.error = ex.message; })
        .finally(() => { if (list.includes(p)) chats.pendingRender[gid]?.(); else if (p.file) chatDiscard(gid, p.file.id); });
    }
    render();
  };
  form.querySelector("#chat-attach").onclick = () => input.click();
  input.onchange = () => { add([...input.files]); input.value = ""; };
  ta.addEventListener("paste", (e) => {
    const fs = [...(e.clipboardData?.files || [])];
    // text wins: Word and Excel put a picture of the copied text on the clipboard too
    if (!fs.length || e.clipboardData.getData("text/plain")) return;
    e.preventDefault();
    const stamp = new Date().toISOString().slice(0, 19).replace(/[:T-]/g, "");
    add(fs.map((f, i) => (f.name && f.name !== "image.png" ? f : new File([f], `pasted-${stamp}${fs.length > 1 ? `-${i + 1}` : ""}.${(f.type.split("/")[1] || "png").split("+")[0].replace("jpeg", "jpg")}`, { type: f.type }))));
  });
  strip.onclick = (e) => {
    const b = e.target.closest("[data-unpend]");
    if (!b) return;
    const [p] = list.splice(Number(b.dataset.unpend), 1);
    if (p?.file) chatDiscard(gid, p.file.id);
    render();
  };
  // drop anywhere on the open thread; the overlay covers it without moving anything
  const drop = pane.querySelector("#chat-drop");
  let depth = 0;
  const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes("Files");
  pane.ondragenter = (e) => { if (!hasFiles(e) || form.hidden) return; depth++; drop.hidden = false; };
  pane.ondragleave = () => { if (depth && --depth === 0) drop.hidden = true; };
  pane.ondragover = (e) => { if (hasFiles(e) && !form.hidden) e.preventDefault(); };
  pane.ondrop = (e) => {
    if (!hasFiles(e) || form.hidden) return;
    e.preventDefault(); depth = 0; drop.hidden = true;
    add([...e.dataTransfer.files]);
  };
  if (!list.length) chatDropRoom(el); // a freshly drawn thread starts without room
  render();
  return {
    busy: () => list.some((p) => p.state === "up"),
    failed: () => list.some((p) => p.state === "err"),
    sending: () => list.filter((p) => p.state === "ok"),
    // after Send: only the files that went out; one added while the post was on its way stays
    sent: (done) => { for (const p of done) { const k = list.indexOf(p); if (k >= 0) list.splice(k, 1); } render(); },
    gone: () => { for (const p of list) if (p.state === "ok") { p.state = "err"; p.error = "gone, attach it again"; } render(); },
  };
}
const PENDING_KEY = "iris-pending:";
function chatPendingLoad(gid) {
  try {
    const l = JSON.parse(localStorage.getItem(PENDING_KEY + gid) || "[]");
    return Array.isArray(l) ? l.filter((p) => p && p.file && p.file.id && Date.now() - p.at < 55 * 60 * 1000)
      .map((p) => ({ name: String(p.name), size: Number(p.size) || 0, state: "ok", at: p.at, file: p.file })) : [];
  } catch { return []; }
}
function chatPendingSave(gid, list) {
  const ok = list.filter((p) => p.state === "ok").map(({ name, size, at, file }) => ({ name, size, at, file }));
  try { if (ok.length) localStorage.setItem(PENDING_KEY + gid, JSON.stringify(ok)); else localStorage.removeItem(PENDING_KEY + gid); }
  catch { chatDrafts.stored = false; }
}
// what the pill counts: what someone said, and a history request that waits for you; not notices (claims, joins, …)
const chatCountsAsNew = (m) => m.author !== "system" || m.history_request?.state === "pending" || m.join_request?.state === "pending" || m.confirm_request?.state === "pending";
// "3 new messages": floats over the bottom of the thread (nothing moves) while new ones arrived out of view
function chatNewerShow(el) {
  const b = el.querySelector("#chat-newer");
  if (!b) return;
  const n = chats.unseen || 0;
  b.hidden = !n;
  if (!n) return;
  b.textContent = `${n} new message${n === 1 ? "" : "s"}, click to view`;
  const form = el.querySelector("#chat-compose");
  b.style.bottom = `${(form && !form.hidden ? form.offsetHeight : 0) + 12}px`;
}
function chatToBottom(el) {
  const box = el.querySelector("#chat-msgs");
  if (!box) return;
  box.scrollTop = box.scrollHeight;
  chats.unseen = 0;
  chatNewerShow(el);
}
// the room under the pending strip goes once nothing is pending and it is out of view, or with a new message
function chatDropRoom(el) {
  el.classList.remove("has-pending");
  el.style.removeProperty("--pending-h");
}
function chatDiscard(gid, fid) {
  api("DELETE", `/chats/${encodeURIComponent(gid)}/files/${encodeURIComponent(fid)}`).catch(() => { /* goes after an hour anyway */ });
}

async function chatToggleEarlier(bar) {
  const wrap = bar.closest(".chat-earlier");
  const body = wrap.querySelector(".chat-earlier-body");
  const open = bar.getAttribute("aria-expanded") !== "true";
  bar.setAttribute("aria-expanded", String(open));
  body.hidden = !open;
  if (!open || body.dataset.loaded) return;
  body.innerHTML = `<div class="empty">Loading…</div>`;
  try {
    const d = await api("GET", `/chats/${encodeURIComponent(wrap.dataset.earlier)}/messages`);
    chatLearnColors(d.group);
    const names = chatNamesOf(d.group); // its own members: a name may have belonged to another agent then
    body.innerHTML = d.messages.map((m) => chatMessageHtml(m, false, names)).join("") || `<div class="empty">No messages.</div>`;
    body.querySelectorAll("[data-hreq], [data-jreq]").forEach((x) => x.remove()); // an old session cannot be decided any more
    body.dataset.loaded = "1";
  } catch (ex) { body.innerHTML = `<div class="empty problem">${esc(ex.message)}</div>`; }
}

function chatHeader(el, g, f) {
  chats.group = g;
  const lb = el.querySelector("#chat-limitbtn");
  lb.hidden = g.state !== "open";
  el.querySelector("#chat-outsidebtn").hidden = g.state !== "open";
  el.querySelector("#chat-closebtn").hidden = !(g.impromptu && g.state === "open");
  lb.textContent = `While paused: ${g.paused_posts_effective ?? "?"} each${g.paused_posts == null ? "" : " (this chat)"}`;
  el.querySelector("#chat-title").textContent = chatTitleOf(g);
  // open: the members are listed under the thread (or as dots in the header on a phone); closed: when it closed
  el.querySelector("#chat-sub").textContent = g.state === "open" ? (g.impromptu ? "impromptu" : g.host) : `${g.impromptu ? "impromptu" : g.host} · ${chatMembersText(g)}`;
  const mini = el.querySelector("#chat-mini");
  const n = chatMembersShown(g).length;
  mini.hidden = g.state !== "open";
  const miniHtml = `<span class="mini-list">${chatMembersMini(g)}</span><span class="mini-count" aria-hidden="true">${n}<svg viewBox="0 0 16 16" focusable="false"><path d="M4 6l4 4 4-4"/></svg></span>`;
  if (mini.dataset.sig !== miniHtml) { mini.innerHTML = miniHtml; mini.dataset.sig = miniHtml; }
  mini.setAttribute("aria-label", `${n} member${n === 1 ? "" : "s"}: show all with their status`);
  const roster = el.querySelector("#chat-roster");
  if (roster && !roster.hidden) { if (g.state === "open") chatRosterFill(el, g); else chatRosterToggle(el, false); }
  const p = el.querySelector("#chat-paused");
  p.hidden = !(g.paused && g.state === "open");
  // 0.26.0: the agents' checkpoints sit in the banner, above Resume: what you asked, what they do, what they added
  const cps = g.checkpoints || [];
  const pausedHtml = `<div>Paused. Each agent may post ${esc(g.paused_posts_effective ?? "a few")} more message${g.paused_posts_effective === 1 ? "" : "s"}; post here or press Resume to let them continue.</div>`
    + cps.map((c) => `<div class="cp"><b>${esc(c.name || "Agent")}</b><span>${c.text == null ? "checkpoint posted" : esc(c.text)}</span></div>`).join("");
  if (p.dataset.sig !== pausedHtml) { p.innerHTML = pausedHtml; p.dataset.sig = pausedHtml; }
  const pb = el.querySelector("#chat-pausebtn");
  pb.hidden = g.state !== "open";
  pb.dataset.act = g.paused ? "resume" : "pause";
  const label = chatPauseLabel(g.paused);
  if (pb.dataset.sig !== label) { pb.innerHTML = label; pb.dataset.sig = label; }
  if (g.paused) el.querySelector("#chat-watch").classList.add("off");
  el.querySelector("#chat-compose").hidden = g.state !== "open";
  el.querySelector("#chat-readonly").hidden = g.state === "open";
}

// the pause control: two bars and "Pause now", or a play triangle and "Resume" (amber: the group is paused)
function chatPauseLabel(paused) {
  return paused
    ? `<svg viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path d="M5 3.5v9l7.5-4.5z" class="fill"/></svg>Resume`
    : `<svg viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path d="M5.5 3.5v9M10.5 3.5v9"/></svg>Pause now`;
}

// One refresh at a time. A call while one runs (a post, the tab coming back) waits for it and then runs once more,
// so the caller always sees what was there after its own action.
function chatTick(el) {
  if (chats.ticking) { chats.tickAgain = true; return chats.ticking; }
  chats.ticking = (async () => {
    do { chats.tickAgain = false; await chatTickOnce(el); } while (chats.tickAgain);
  })().finally(() => { chats.ticking = null; });
  return chats.ticking;
}

// Back on the tab (or the window): the browser held the 5 s poll while it was away, so refresh now and show it.
// Overlapping catch-ups share the pill: only the last one to finish hides it. A failed refresh says so.
async function chatCatchUp(el) {
  const t0 = Date.now();
  chats.lastCatchUp = t0;
  chats.syncing = (chats.syncing || 0) + 1;
  chatSync(el, true);
  try { await chatTick(el); } catch { /* reported by chatTickOnce */ }
  const failed = !!chats.tickError;
  if (failed) chatSync(el, true, "Could not update; trying again in a few seconds");
  setTimeout(() => {
    chats.syncing -= 1;
    if (!chats.syncing) chatSync(el, false);
  }, failed ? 3000 : Math.max(0, 500 - (Date.now() - t0))); // no one-frame flash
}
const chatOnReturn = () => {
  const el = document.getElementById("chats");
  if (!el || section !== "chats" || document.visibilityState !== "visible") return;
  if (Date.now() - (chats.lastCatchUp || 0) < 1500) return; // focus and visibilitychange arrive together
  chatLastInput = Date.now(); // coming back to the tab is the owner looking: they count as watching again
  chatCatchUp(el);
};
document.addEventListener("visibilitychange", chatOnReturn);
window.addEventListener("focus", chatOnReturn);
window.addEventListener("pageshow", (e) => { if (e.persisted) chatOnReturn(); });

// the "Updating…" pill: floats under the thread header (or over the folder list), so showing it moves nothing
function chatSync(el, on, text = "Updating…") {
  const pill = el.querySelector("#chat-sync");
  if (!pill) return;
  if (on) {
    const head = el.querySelector(".chat-head");
    const list = el.querySelector("#chat-list");
    const box = el.getBoundingClientRect();
    const underHead = !!(head && head.getClientRects().length);
    const a = underHead ? head.getBoundingClientRect() : list?.getBoundingClientRect();
    if (a) {
      pill.style.top = `${(underHead ? a.bottom : a.top) - box.top + 8}px`;
      pill.style.left = `${a.left - box.left + a.width / 2}px`;
    }
  }
  pill.textContent = on ? text : "";
  pill.classList.toggle("bad", on && text !== "Updating…");
  pill.classList.toggle("on", on);
}

async function chatTickOnce(el) {
  if (section !== "chats" || !el.isConnected) { clearInterval(chats.timer); return; }
  if (document.visibilityState !== "visible" || chats.opening) return;
  chats.tickError = null;
  try {
    const selected = chats.selected;
    await chatsLoadList(el);
    if (chats.opening || chats.selected !== selected || section !== "chats" || !el.isConnected) return;
    const key = chats.selected;
    if (!key) return;
    const f = chatFolderOf(key);
    if (!f) return;
    if (f.id !== chats.currentId) { await chatOpen(el, key, true); return; } // a new session opened in this folder
    const id = chats.currentId;
    const watch = el.querySelector("#chat-watch");
    const open = f.state === "open";
    if (open && chatWatchingNow()) {
      try { await api("POST", `/chats/${encodeURIComponent(id)}/watching`); watch?.classList.toggle("off", !!f.paused); }
      catch { watch?.classList.add("off"); }
    } else watch?.classList.add("off");
    const path = `/chats/${encodeURIComponent(id)}/messages${chats.lastId ? `?after=${encodeURIComponent(chats.lastId)}` : ""}`;
    const data = await api("GET", path);
    if (chats.selected !== key || chats.currentId !== id) return;
    chatLearnColors(data.group);
    chatLearnNames(data.group);
    const draft = el.querySelector("#chat-text");
    if (draft?.value.includes("@")) chatMarksSync(draft, el.querySelector("#chat-marks")); // a name may be new
    chatHeader(el, data.group, f);
    const box = el.querySelector("#chat-msgs");
    // a request decided elsewhere (phone link, expiry) loses its buttons
    box.querySelectorAll("[data-req]").forEach((n) => {
      if (!data.pending_history_requests.includes(n.dataset.req)) { n.querySelector(".req-actions")?.remove(); n.removeAttribute("data-req"); n.classList.remove("ask"); }
    });
    box.querySelectorAll("[data-jcard]").forEach((n) => {
      if (!(data.pending_join_requests || []).includes(n.dataset.jcard)) { n.querySelector(".req-actions")?.remove(); n.removeAttribute("data-jcard"); n.classList.remove("ask"); }
    });
    for (const [mid, r] of Object.entries(data.receipts || {})) {
      const t = box.querySelector(`:scope > [data-id="${CSS.escape(mid)}"] [data-ticks]`);
      if (t) t.outerHTML = chatTicksHtml(mid, r, chats.msgs[mid]?.author);
    }
    if (data.messages.length) {
      const stick = box.scrollHeight - box.scrollTop - box.clientHeight < 40;
      box.querySelector(":scope > .empty")?.remove();
      let added = false;
      for (const m of data.messages) {
        const old = box.querySelector(`:scope > [data-id="${CSS.escape(m.id)}"]`);
        if (old && old.dataset.confirm && (data.pending_confirm_requests || []).includes(old.dataset.confirm)) continue;
        if (old) old.outerHTML = chatMessageHtml(m, data.group.state === "open"); else { box.insertAdjacentHTML("beforeend", chatMessageHtml(m, data.group.state === "open")); added = true; if (!stick && chatCountsAsNew(m)) chats.unseen = (chats.unseen || 0) + 1; }
      }
      chats.lastId = data.messages[data.messages.length - 1].id;
      if (added && !(chats.pendingFiles?.[chats.currentId] || []).length) chatDropRoom(el); // the room goes with new content
      if (stick) box.scrollTop = box.scrollHeight;
      chatNewerShow(el);
    }
    // A pending request decided elsewhere loses its controls once. Already-decided cards keep their rendered status.
    box.querySelectorAll(':scope > [data-confirm]').forEach((card) => {
      if (!(data.pending_confirm_requests || []).includes(card.dataset.confirm)) {
        const actions = card.querySelector('.req-actions');
        if (actions?.querySelector('[data-creq]')) actions.textContent = "Decision recorded or request no longer pending.";
      }
    });
    chatSyncConfirmations(box, data.pending_confirm_requests || []);
    // the bell goes once the owner is looking: the chat open and the window focused (coming back runs this too)
    const bell = f.alert && document.hasFocus();
    const atSeen = f.owner_mention && document.hasFocus();  // the @ of a message for the owner goes the same way
    const q = [bell ? `alert_upto=${encodeURIComponent(f.alert_at)}` : "", atSeen ? `mention_upto=${encodeURIComponent(f.owner_mention_at)}` : ""].filter(Boolean).join("&");
    if ((data.group.unread && document.hasFocus()) || bell || atSeen) { await api("POST", `/chats/${encodeURIComponent(id)}/seen${q ? `?${q}` : ""}`); await chatsLoadList(el); }
  } catch (ex) { chats.tickError = ex; console.error("chat refresh failed (retried in 5 s)", ex); } // sign-out: api()
}
