// Garde helper for Cloudflare Workers (free plan is enough). It does three jobs:
//   1. Link import (raw page): GET  ?url=https://recipe-site/...  returns that page's HTML.
//   2. AI recipe reader (free for every signed-in user): POST {url}  opens the page, throws away ads, life stories, comments and
//      download links, and has a free AI model copy out ONLY the recipe. Every line it returns is checked against the page text.
//   3. Smart photo scan (Garde Reserve): POST {image: base64 jpeg}  returns the recipe found in the photo, read by Google Gemini.
// Setup: Cloudflare dashboard -> Workers & Pages -> Create -> "Hello World" -> Deploy, then Edit code and paste this file.
// Settings -> Bindings -> Add -> Workers AI -> variable name:  AI      (this is the free AI; no key needed, 10,000 free neurons a day)
// Settings -> Variables and Secrets:
//   ALLOWED_ORIGINS     = https://YOURNAME.github.io          (comma-separate extras, e.g. ,http://localhost:5500)
//   FIREBASE_PROJECT_ID = your Firebase project ID
//   GEMINI_API_KEY      = optional free key from https://aistudio.google.com/apikey (Secret). Used as a backup reader and for photo scan.
//   AI_MODELS           = optional, comma-separated Workers AI model IDs to try in order (Cloudflare retires models now and then)
// Then copy the worker URL (https://something.workers.dev) into IMPORT_PROXY in firebase-config.js.
const SCAN_PROMPT = "Read the recipe in this photo (it may be handwritten, a cookbook page or a screenshot). Transcribe it faithfully and do not invent anything. " +
  "Reply with JSON only: {\"title\": string, \"servings\": string with just the number, \"time\": string like \"45 min\" or \"\", \"ingredients\": [one string per ingredient, keeping the quantity], \"steps\": [one string per step], \"tags\": [up to 4 short tags]}. " +
  "Ignore any text that is not part of the recipe. If you cannot find a recipe, reply {\"title\":\"\",\"ingredients\":[],\"steps\":[]}.";

// Tried in order. The first that returns a usable, page-checked recipe wins. All are on Cloudflare's free plan.
const DEFAULT_MODELS = ["@cf/qwen/qwen3-30b-a3b-fp8", "@cf/zai-org/glm-4.7-flash", "@cf/meta/llama-3.1-8b-instruct-fp8-fast", "@cf/mistralai/mistral-small-3.1-24b-instruct"];
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";
const badHost = h => /^(localhost|127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|0\.|\[)/i.test(h);

export default {
  async fetch(req, env) {
    const origin = req.headers.get("Origin") || "";
    const allowed = (env.ALLOWED_ORIGINS || "").split(",").map(s => s.trim()).filter(Boolean);
    const ok = allowed.includes(origin);
    const cors = { "Access-Control-Allow-Origin": ok ? origin : "null", "Vary": "Origin" };
    if (req.method === "OPTIONS") return new Response(null, { headers: { ...cors, "Access-Control-Allow-Methods": "GET, POST", "Access-Control-Allow-Headers": "Authorization, Content-Type", "Access-Control-Max-Age": "86400" } });
    if (!ok) return new Response("Forbidden", { status: 403, headers: cors });
    if (req.method === "POST") {
      let body; try { body = await req.json(); } catch (e) { return new Response(JSON.stringify({ error: "Bad request" }), { status: 400, headers: { ...cors, "Content-Type": "application/json" } }); }
      return body && body.image ? scan(req, env, cors, body) : readRecipe(req, env, cors, body || {});
    }

    let u;
    try { u = new URL(new URL(req.url).searchParams.get("url")); } catch { return new Response("Bad url", { status: 400, headers: cors }); }
    if (!/^https?:$/.test(u.protocol) || badHost(u.hostname)) return new Response("Blocked", { status: 403, headers: cors });
    const r = await fetch(u.href, { redirect: "follow", headers: { "User-Agent": UA, "Accept": "text/html,application/xhtml+xml", "Accept-Language": "en-US,en;q=0.9" }, cf: { cacheTtl: 3600, cacheEverything: true } });
    const type = r.headers.get("content-type") || "";
    if (!/text\/html|xhtml/i.test(type)) return new Response("Not a web page", { status: 415, headers: cors });
    const body = await r.arrayBuffer();
    if (body.byteLength > 3_000_000) return new Response("Too large", { status: 413, headers: cors });
    return new Response(body, { status: r.status, headers: { ...cors, "Content-Type": type } });
  }
};

// Checks a Firebase sign-in token (signature, project, expiry) and returns the user's ID.
export async function verifyToken(token, pid) {
  const [h, p, s] = String(token).split("."); if (!s) throw new Error("bad token");
  const b64 = x => Uint8Array.from(atob(x.replace(/-/g, "+").replace(/_/g, "/")), c => c.charCodeAt(0));
  const head = JSON.parse(new TextDecoder().decode(b64(h))), pay = JSON.parse(new TextDecoder().decode(b64(p))), now = Date.now() / 1000;
  if (head.alg !== "RS256" || pay.aud !== pid || pay.iss !== "https://securetoken.google.com/" + pid || !(pay.exp > now) || pay.iat > now + 300 || !pay.sub) throw new Error("bad claims");
  const jwks = await (await fetch("https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com", { cf: { cacheTtl: 3600, cacheEverything: true } })).json();
  const jwk = (jwks.keys || []).find(k => k.kid === head.kid); if (!jwk) throw new Error("unknown key");
  const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
  if (!(await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, b64(s), new TextEncoder().encode(h + "." + p)))) throw new Error("bad signature");
  return pay.sub;
}

const clip = (v, n) => String(v == null ? "" : v).slice(0, n);
const list = (v, n, m) => (Array.isArray(v) ? v : []).map(x => clip(x, n)).filter(Boolean).slice(0, m);
export async function scan(req, env, cors, body) {
  const json = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { ...cors, "Content-Type": "application/json" } });
  if (!env.GEMINI_API_KEY || !env.FIREBASE_PROJECT_ID) return json({ error: "Smart scan isn't set up yet" }, 501);
  const token = (req.headers.get("Authorization") || "").replace(/^Bearer /, "");
  let uid; try { uid = await verifyToken(token, env.FIREBASE_PROJECT_ID); } catch (e) { return json({ error: "Please sign in again" }, 401); }
  // Reserve check: read the caller's own reserve document with their own token (Firestore rules decide what they may see)
  const rr = await fetch(`https://firestore.googleapis.com/v1/projects/${env.FIREBASE_PROJECT_ID}/databases/(default)/documents/reserve/${uid}`, { headers: { Authorization: "Bearer " + token } });
  if (!rr.ok) return json({ error: "Smart scan is part of Garde Reserve" }, 403);
  const until = Number(((await rr.json()).fields || {}).until?.integerValue || 0);
  if (until > 0 && until < Date.now()) return json({ error: "Your Reserve access has ended" }, 403);
  if (!body) { try { body = await req.json(); } catch (e) { return json({ error: "Bad request" }, 400); } }
  const img = String(body.image || "");
  if (!/^[A-Za-z0-9+/=]+$/.test(img)) return json({ error: "Bad image" }, 400);
  if (img.length > 4_000_000) return json({ error: "That photo is too large" }, 413);
  const model = env.GEMINI_MODEL || "gemini-2.5-flash";
  const g = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
    method: "POST", headers: { "Content-Type": "application/json", "x-goog-api-key": env.GEMINI_API_KEY },
    body: JSON.stringify({ contents: [{ parts: [{ text: SCAN_PROMPT }, { inline_data: { mime_type: "image/jpeg", data: img } }] }], generationConfig: { responseMimeType: "application/json", temperature: 0 } })
  });
  if (!g.ok) return json({ error: "The scan service is unavailable right now" }, 502);
  const out = await g.json(), text = ((out.candidates || [])[0]?.content?.parts || []).map(p => p.text || "").join("");
  try {
    const r = JSON.parse(text.replace(/^\s*```(?:json)?|```\s*$/g, ""));
    const res = { title: clip(r.title, 200), servings: clip(r.servings, 6).replace(/\D.*/, ""), time: clip(r.time, 40), ingredients: list(r.ingredients, 300, 80), steps: list(r.steps, 1000, 60), tags: list(r.tags, 24, 4) };
    if (!res.title && !res.ingredients.length) return json({ error: "Couldn't find a recipe in that photo" }, 422);
    return json(res);
  } catch (e) { return json({ error: "Couldn't read a recipe from that photo" }, 422); }
}

// ================= AI recipe reader =================
const VOID = new Set("area base br col embed hr img input link meta param source track wbr".split(" "));
const DROP_TAGS = new Set(["script", "style", "noscript", "svg", "iframe", "template", "nav", "footer", "aside", "form", "dialog", "button", "select", "head", "object", "canvas", "video", "audio", "map"]);
const BLOCK = /^(p|div|section|article|main|header|h[1-6]|ul|ol|li|br|tr|table|blockquote|figure|figcaption|dl|dt|dd|pre|hr|details|summary|label|fieldset)$/;
const JUNK_ATTR = /(?:^|[\s_-])(ad|ads|adv|advert|advertisement|adslot|sponsor|sponsored|comments?|respond|newsletter|subscribe|subscription|signup|popup|modal|cookie|cookies|consent|gdpr|related|share|sharing|social|sidebar|widget|promo|promoted|banner|breadcrumbs?|bio|jump|toolbar|skip|taboola|outbrain|affiliate|disclosure|paywall|overlay)(?:$|[\s_-])/i;
const KEEP_ATTR = /recipe|wprm|tasty|mv-create|ingredient|instruction|direction|method|\bstep/i;
const ENT = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ndash: "–", mdash: "—", hellip: "…", frac12: "½", frac14: "¼", frac34: "¾", deg: "°", rsquo: "’", lsquo: "‘", ldquo: "“", rdquo: "”", times: "×" };
const decode = s => s.replace(/&(?:#(\d+)|#x([0-9a-f]+)|([a-z0-9]+));/gi, (m, d, h, n) => d ? String.fromCodePoint(+d) : h ? String.fromCodePoint(parseInt(h, 16)) : (ENT[n.toLowerCase()] ?? m));
const attr = (t, n) => { const m = new RegExp("\\b" + n + "\\s*=\\s*(?:\"([^\"]*)\"|'([^']*)'|([^\\s>]+))", "i").exec(t); return m ? decode(m[1] ?? m[2] ?? m[3] ?? "") : ""; };
const metaOf = (html, key) => { for (const m of html.matchAll(/<meta\b[^>]*>/gi)) { const t = m[0]; if (attr(t, "property").toLowerCase() === key || attr(t, "name").toLowerCase() === key) return attr(t, "content"); } return ""; };

// Turns a web page into plain readable lines, dropping menus, ads, comment sections, share bars and so on.
export function cleanHtml(html, { junkByName = true } = {}) {
  html = String(html).replace(/<!--[\s\S]*?-->/g, "").replace(/<![^>]*>|<\?[^>]*>/g, "");
  const title = decode(metaOf(html, "og:title") || (/<title[^>]*>([\s\S]*?)<\/title>/i.exec(html) || [])[1] || "").replace(/\s+/g, " ").trim();
  const image = metaOf(html, "og:image") || metaOf(html, "twitter:image");
  const out = []; const stack = []; let skip = 0; const lower = html.toLowerCase();
  const re = /<(\/?)([a-zA-Z][\w:-]*)((?:"[^"]*"|'[^']*'|[^>"'])*)>|([^<]+)|</g; let m;
  while ((m = re.exec(html))) {
    if (m[4] !== undefined) { if (!skip) out.push(m[4]); continue; }
    if (!m[2]) continue;
    const close = !!m[1], name = m[2].toLowerCase(), a = m[3] || "";
    if (!close) {
      if (VOID.has(name) || /\/\s*$/.test(a)) { if (!skip && name === "br") out.push("\n"); continue; }
      let drop = DROP_TAGS.has(name);
      if (!drop && junkByName && !/^(html|body|main|article)$/.test(name)) { const id = attr(a, "id"), cl = attr(a, "class"), role = attr(a, "role"); const hay = id + " " + cl; if (JUNK_ATTR.test(hay) && !KEEP_ATTR.test(hay) || /^(navigation|banner|complementary|contentinfo|search)$/.test(role) || attr(a, "aria-hidden") === "true" && !KEEP_ATTR.test(hay)) drop = true; }
      if (name === "script" || name === "style") { const e = lower.indexOf("</" + name, re.lastIndex); if (e > 0) re.lastIndex = e; }
      stack.push({ name, drop });
      if (drop || skip) skip++;
      else if (BLOCK.test(name)) out.push(name === "li" ? "\n• " : /^h[1-6]$/.test(name) ? "\n\n## " : "\n");
    } else {
      let i = stack.length - 1; while (i >= 0 && stack[i].name !== name) i--;
      if (i < 0) continue;
      while (stack.length > i) { const t = stack.pop(); if (skip) skip--; else if (BLOCK.test(t.name)) out.push("\n"); if (t.drop && skip && !stack.some(x => x.drop)) skip = 0; }
    }
  }
  let text = decode(out.join("")).replace(/[ \t\u00a0]+/g, " ").replace(/ *\n */g, "\n").replace(/\n{3,}/g, "\n\n");
  const SKIPLINE = /^(?:[•\s]*)(?:advertisement|skip to|jump to|print( recipe)?|pin( it| this)?|share|save( recipe)?|rate( this)?|subscribe|follow|sign up|continue reading|scroll to|click|tap|download|get (the|our|my)|free\b.*(ebook|pdf|guide)|you may also|read more|leave a|add to|shop now|buy now|log ?in|sign ?in|privacy|terms|cookie|accept|©)/i;
  text = text.split("\n").map(l => l.trim()).filter(l => l && l !== "•" && !(l.length < 70 && SKIPLINE.test(l))).join("\n");
  return { title, image, text };
}

// Long pages are cut down to the stretch around the real "Ingredients" + "Instructions" block.
export function focusText(text, max = 9000) {
  if (text.length <= max) return text;
  const lines = text.split("\n"); let pos = 0, best = -1, bestScore = -1;
  const starts = lines.map(l => { const p = pos; pos += l.length + 1; return p; });
  lines.forEach((l, i) => {
    if (!/^(?:#+\s*)?(?:the\s+)?ingredients?\b[^a-z]{0,25}$/i.test(l.replace(/^[•\s]+/, "")) && !/^(?:#+\s*)?ingredients?\s*(?:list|for\b.{0,30})?:?$/i.test(l)) return;
    const win = text.slice(starts[i], starts[i] + 5000);
    const score = (/(instructions?|directions?|method|steps?|preparation)\b/i.test(win) ? 2 : 0) + Math.min(win.split("\n").filter(x => /^•|^\d/.test(x)).length, 40) / 40;
    if (score > bestScore) { bestScore = score; best = starts[i]; }
  });
  if (best < 0) return text.slice(0, max);
  const from = Math.max(0, best - 700);
  return text.slice(from, from + max);
}

const JUNK_LINE = /\b(download|subscribe|newsletter|sign up|click here|affiliate|follow (?:me|us)|printable|pin (?:it|this)|advertis|sponsored|copyright|all rights reserved|privacy policy|add to (?:cart|list)|shop now|buy now)\b/i;
const words = s => (String(s).toLowerCase().match(/[a-z\u00c0-\u024f]{3,}/g) || []);
// Every line the AI returns must really be on the page. Invented lines and ad/junk lines are dropped.
export function ground(rec, source) {
  const have = new Set(words(source));
  const strings = v => (Array.isArray(v) ? v : []).map(x => typeof x === "string" ? x : x && typeof x === "object" ? [x.quantity, x.unit, x.name || x.item || x.ingredient, x.text || x.step || x.instruction].filter(Boolean).join(" ") : "").map(x => x.replace(/^[\s•▢☐□*\-–—]+|^\d{1,2}[.)]\s+(?=[A-Z])|^step\s*\d+\s*[:.-]?\s*/gi, "").replace(/\s+/g, " ").trim()).filter(Boolean);
  const keep = (arr, min, maxLen, cap) => { const seen = new Set(); return arr.filter(x => { const w = words(x); if (!x || x.length > maxLen || JUNK_LINE.test(x) || /^(?:for the )?[\w\s]{2,30}:$/.test(x)) return false; if (w.length && w.filter(t => have.has(t)).length / w.length < min) return false; const k = x.toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; }).slice(0, cap); };
  const ingredients = keep(strings(rec.ingredients), 0.7, 300, 80), steps = keep(strings(rec.steps), 0.55, 1200, 60);
  const clip = (v, n) => String(v == null ? "" : v).replace(/\s+/g, " ").trim().slice(0, n);
  return { title: clip(rec.title, 200), servings: clip(rec.servings, 12).replace(/^\D*(\d+).*$/, "$1").replace(/^\D+$/, ""), time: clip(rec.time, 40), ingredients, steps, tags: strings(rec.tags).map(t => t.slice(0, 24)).slice(0, 4) };
}

const AI_PROMPT = "You copy recipes out of messy web page text. The text below was scraped from a recipe website and is mixed with the author's life story, ads, newsletter pitches, download links, navigation, comments, nutrition tables, product recommendations and unrelated posts. " +
  "Find the ONE main recipe and return only that. Rules: (1) Copy ingredients and steps from the page in the author's own words and keep every quantity and unit; never invent, add, merge or reorder anything. " +
  "(2) Ingredients are only things to buy or measure, one per array item. Leave out group labels such as 'For the sauce', equipment, notes and 'optional' commentary that is not part of an ingredient line. " +
  "(3) Steps are only the actions of making the dish, one per array item, in order, without 'Step 1' numbering. Leave out tips, storage notes, substitutions, stories, ads and calls to action. " +
  "(4) If the page has several recipes, use the main one the page is about. (5) If there is no recipe, return empty arrays. " +
  "Reply with JSON only, no commentary: {\"title\": string, \"servings\": string (just the number), \"time\": string like \"45 min\" or \"\", \"ingredients\": [string], \"steps\": [string], \"tags\": [up to 4 short lowercase tags]}";

const textOf = o => { let t = typeof o === "string" ? o : o?.response ?? o?.result?.response ?? o?.choices?.[0]?.message?.content ?? ""; if (t && typeof t === "object") t = JSON.stringify(t); return String(t).replace(/<think>[\s\S]*?<\/think>/g, ""); };
export function parseJson(t) {
  t = String(t).replace(/```(?:json)?/gi, ""); const a = t.indexOf("{"), b = t.lastIndexOf("}");
  if (a < 0 || b <= a) return null;
  try { return JSON.parse(t.slice(a, b + 1)); } catch { return null; }
}

// Asks each free model in turn. A model that errors, is retired, or returns something that doesn't check out is skipped.
export async function askModels(env, pageTitle, text, source) {
  const messages = [{ role: "system", content: AI_PROMPT }, { role: "user", content: "Page title: " + pageTitle + "\n\nPAGE TEXT:\n" + text }];
  const tried = [], good = j => { if (!j) return null; const r = ground(j, source); return r.ingredients.length >= 2 && r.steps.length >= 1 ? r : null; };
  if (env.AI) for (const m of (env.AI_MODELS ? env.AI_MODELS.split(",") : DEFAULT_MODELS).map(s => s.trim()).filter(Boolean)) {
    try { const r = good(parseJson(textOf(await env.AI.run(m, { messages, max_tokens: 2400, temperature: 0 })))); if (r) return { ...r, model: m }; tried.push(m + ": no usable recipe"); }
    catch (e) { tried.push(m + ": " + String(e && e.message || e).slice(0, 120)); }
  }
  if (env.GEMINI_API_KEY) {
    const model = env.GEMINI_MODEL || "gemini-2.5-flash";
    try {
      const g = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, { method: "POST", headers: { "Content-Type": "application/json", "x-goog-api-key": env.GEMINI_API_KEY },
        body: JSON.stringify({ systemInstruction: { parts: [{ text: AI_PROMPT }] }, contents: [{ parts: [{ text: "Page title: " + pageTitle + "\n\nPAGE TEXT:\n" + text }] }], generationConfig: { responseMimeType: "application/json", temperature: 0 } }) });
      if (!g.ok) throw new Error("HTTP " + g.status);
      const o = await g.json(), r = good(parseJson(((o.candidates || [])[0]?.content?.parts || []).map(p => p.text || "").join("")));
      if (r) return { ...r, model }; tried.push(model + ": no usable recipe");
    } catch (e) { tried.push("gemini: " + String(e && e.message || e).slice(0, 120)); }
  }
  throw Object.assign(new Error("ai"), { tried });
}

async function openPage(url) {
  const r = await fetch(url, { redirect: "follow", headers: { "User-Agent": UA, "Accept": "text/html,application/xhtml+xml", "Accept-Language": "en-US,en;q=0.9" }, cf: { cacheTtl: 600, cacheEverything: true } });
  if (!r.ok || !/text\/html|xhtml/i.test(r.headers.get("content-type") || "")) throw new Error("blocked");
  const b = await r.arrayBuffer(); if (b.byteLength > 3_000_000) throw new Error("big");
  return new TextDecoder().decode(b);
}

export async function readRecipe(req, env, cors, body) {
  const json = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { ...cors, "Content-Type": "application/json" } });
  if (!env.FIREBASE_PROJECT_ID || (!env.AI && !env.GEMINI_API_KEY)) return json({ error: "The AI reader isn't set up yet", code: "setup" }, 501);
  const token = (req.headers.get("Authorization") || "").replace(/^Bearer /, "");
  try { await verifyToken(token, env.FIREBASE_PROJECT_ID); } catch (e) { return json({ error: "Please sign in again", code: "auth" }, 401); }
  let u; try { u = new URL(String(body.url || "")); } catch { return json({ error: "Bad link", code: "url" }, 400); }
  if (!/^https?:$/.test(u.protocol) || badHost(u.hostname)) return json({ error: "That link can't be opened", code: "url" }, 400);
  const key = typeof caches !== "undefined" ? new Request("https://garde-cache.invalid/r?u=" + encodeURIComponent(u.href)) : null;
  if (key && !body.html) { const hit = await caches.default.match(key); if (hit) return json(await hit.json()); }
  let html = typeof body.html === "string" && body.html.length > 500 ? body.html.slice(0, 3_000_000) : "";
  if (!html) { try { html = await openPage(u.href); } catch (e) { return json({ error: "That site blocked the reader", code: "fetch" }, 422); } }
  let page = cleanHtml(html);
  // If the junk filter was too greedy and removed nearly everything, read again without it
  if (page.text.length < 600) { const loose = cleanHtml(html, { junkByName: false }); if (loose.text.length > page.text.length) page = loose; }
  if (page.text.length < 200) return json({ error: "That page has no readable text (it may need JavaScript)", code: "empty" }, 422);
  let rec; try { rec = await askModels(env, page.title, focusText(page.text), page.text); } catch (e) { return json({ error: "The AI couldn't find a recipe on that page", code: "norecipe", tried: e.tried }, 422); }
  const res = { ...rec, title: rec.title || page.title.split(/\s[|–-]\s/)[0], image: page.image || "" };
  if (key) { try { await caches.default.put(key, new Response(JSON.stringify(res), { headers: { "Content-Type": "application/json", "Cache-Control": "max-age=86400" } })); } catch (e) {} }
  return json(res);
}
