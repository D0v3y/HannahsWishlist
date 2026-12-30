// Are the wished-for products still available under their saved links?
//   GET  /api/availability             → { unavailable: [{ id, link }] }
//   POST /api/availability { wishId }  → "Ist noch da" (Hannah): don't question this link again
//   checkNextLink(env)                 run by the cron trigger, one link per run
// The cron job has no sign-in for Firestore, so each visit copies the links into D1 (using the
// visitor's own sign-in) and the job works through that copy: every link about once a day.
//
// Hiding a wish by mistake is worse than noticing late. So a link only counts as gone after two
// checks a few hours apart, and a shop that blocks us or is down never counts.
import { verifyUser } from "./auth.js";
import { json } from "./http.js";
import { BROWSER_HEADERS, isVinted, shopUrl } from "./lookup.js";
import { existingWishes } from "./received.js";
import { database } from "./reservations.js";
import { isVestiaire, vestiaireDetails } from "./vestiaire.js";

const HOUR = 3600_000;
const CHECKS_UNTIL_GONE = 2;

export async function handleAvailability(request, env) {
  const user = await verifyUser(request, env);
  if (!user) return json({ error: "not signed in" }, 401);
  const guest = user.email === String(env.GUEST_EMAIL || "").toLowerCase();
  const db = await database(env);

  if (request.method === "POST") {
    if (guest) return json({ error: "not for guests" }, 403);
    const { wishId } = (await request.json().catch(() => null)) || {};
    if (typeof wishId !== "string" || !/^[\w-]{1,128}$/.test(wishId)) return json({ error: "invalid input" }, 400);
    if (!(await existingWishes(env, [wishId], user.token))) return json({ error: "editors only" }, 403);
    await db.prepare("UPDATE link_checks SET keep = 1, gone_count = 0 WHERE wish_id = ?").bind(wishId).run();
    return json({ ok: true });
  }
  if (request.method !== "GET") return json({ error: "method not allowed" }, 405);

  const links = await wishLinks(env, user.token);
  if (!links) return json({ error: "not allowed" }, 403);
  await syncLinks(db, links);

  // A giver who buys a one-off item (Vinted, Vestiaire) makes it "sold". Telling Hannah would give
  // the surprise away, so reserved wishes are never reported, and for her neither are wishes
  // someone has recently asked about. Once she has answered "not received", they count again.
  const { results } = await db
    .prepare(
      `SELECT wish_id AS id, link FROM link_checks WHERE gone_count >= ? AND keep = 0 AND wish_id NOT IN (
         SELECT wish_id FROM reservations WHERE status IN ('confirmed', ?) AND id NOT IN (SELECT reservation_id FROM received_answers))`,
    )
    .bind(CHECKS_UNTIL_GONE, guest ? "confirmed" : "pending")
    .all();
  return json({ unavailable: results });
}

// Every wish with a link: Map id → link, or null when this account may not read the list.
async function wishLinks(env, idToken) {
  const base = env.FIRESTORE_URL || "https://firestore.googleapis.com"; // overridable only for local tests
  const links = new Map();
  let pageToken = "";
  do {
    const query = new URLSearchParams({ pageSize: "300", "mask.fieldPaths": "link", ...(pageToken && { pageToken }) });
    const res = await fetch(`${base}/v1/projects/${env.FIREBASE_PROJECT_ID}/databases/(default)/documents/wishes?${query}`, {
      headers: { Authorization: `Bearer ${idToken}` },
    });
    if (res.status === 401 || res.status === 403) return null;
    if (!res.ok) throw new Error(`Firestore answered ${res.status}`);
    const page = await res.json();
    for (const doc of page.documents || []) {
      const link = doc.fields?.link?.stringValue;
      if (link) links.set(doc.name.split("/").pop(), link);
    }
    pageToken = page.nextPageToken || "";
  } while (pageToken);
  return links;
}

async function syncLinks(db, links) {
  const { results } = await db.prepare("SELECT wish_id, link FROM link_checks").all();
  const known = new Map(results.map((r) => [r.wish_id, r.link]));
  const changes = [];
  for (const [id, link] of links) {
    if (known.get(id) === link) continue;
    // new wish or new link: start over
    changes.push(db.prepare("INSERT OR REPLACE INTO link_checks (wish_id, link, gone_count, keep, checked_at, next_at) VALUES (?, ?, 0, 0, 0, 0)").bind(id, link));
  }
  for (const id of known.keys()) {
    if (!links.has(id)) changes.push(db.prepare("DELETE FROM link_checks WHERE wish_id = ?").bind(id));
  }
  if (changes.length) await db.batch(changes);
}

export async function checkNextLink(env) {
  const db = await database(env);
  const now = Date.now();
  const due = env.RECHECK_NOW ? Infinity : now; // RECHECK_NOW: only for local tests
  const row = await db
    .prepare("SELECT wish_id, link, gone_count FROM link_checks WHERE keep = 0 AND next_at <= ? ORDER BY next_at, checked_at LIMIT 1")
    .bind(due === Infinity ? Number.MAX_SAFE_INTEGER : due)
    .first();
  if (!row) return;
  const state = await linkState(row.link, env);
  const count = state === "gone" ? Math.min(row.gone_count + 1, CHECKS_UNTIL_GONE) : state === "ok" ? 0 : row.gone_count;
  const wait = state === "gone" && count < CHECKS_UNTIL_GONE ? 4 * HOUR : 24 * HOUR;
  await db
    .prepare("UPDATE link_checks SET gone_count = ?, checked_at = ?, next_at = ? WHERE wish_id = ? AND link = ?")
    .bind(count, now, now + wait, row.wish_id, row.link)
    .run();
  console.log(`link check: ${new URL(row.link).hostname} ${state}`); // which shop, not which item
}

// "ok", "gone", or "unknown" when the shop gives no usable answer.
async function linkState(link, env) {
  const target = shopUrl(link, env);
  if (!target) return "unknown";
  const direct = await fetchState(target, { headers: BROWSER_HEADERS });
  if (direct === "ok" || !env.HOME_FETCH_URL || !env.HOME_FETCH_KEY) return direct;
  // Blocked, or gone: ask from the home connection too. Some shops show servers a false "not found".
  const home = await fetchState(target, { headers: { "X-Fetch-Key": env.HOME_FETCH_KEY } }, `${env.HOME_FETCH_URL.replace(/\/$/, "")}/fetch?url=${encodeURIComponent(target)}`);
  return home === "unknown" ? direct : home;
}

async function fetchState(target, options, via) {
  try {
    const res = await fetch(via || target, { ...options, redirect: "follow", signal: AbortSignal.timeout(20000) });
    if (res.status === 404 || res.status === 410) return "gone"; // the home helper passes a shop's 404 on as 410
    if (!res.ok || !(res.headers.get("content-type") || "").includes("html")) return "unknown";
    return pageState(await res.text(), target);
  } catch {
    return "unknown";
  }
}

const BLOCKED = /validateCaptcha|<title>\s*(just a moment|access denied|attention required|robot check|zugriff verweigert)/i;
const NOT_FOUND = /<title>\s*(404\b|page not found|not found|(die )?seite (wurde )?nicht gefunden)/i;
const SOLD = /(OutOfStock|SoldOut|Discontinued)$/i;

export function pageState(html, url) {
  if (BLOCKED.test(html)) return "unknown";
  if (NOT_FOUND.test(html)) return "gone";
  if (isVinted(url)) {
    // the item's own entry in the page data: "is_closed":false,"item_id":"123" (quotes may be escaped)
    const id = new URL(url).pathname.match(/\/items\/(\d+)/)?.[1];
    const closed = id && html.match(new RegExp(`is_closed\\\\*":(true|false),\\\\*"item_id\\\\*":\\\\*"?${id}\\b`))?.[1];
    return closed === "true" ? "gone" : "ok";
  }
  if (isVestiaire(url)) {
    const data = html.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/)?.[1];
    if (data && vestiaireDetails(data)?.sold) return "gone";
  }
  if (/(^|\.)amazon\.[a-z.]+$/i.test(new URL(url).hostname)) {
    const start = html.search(/id="availability"/);
    const text = start < 0 ? "" : html.slice(start, start + 1500);
    return /id="outOfStock"/.test(html) || /derzeit nicht verfügbar|currently unavailable/i.test(text) ? "gone" : "ok";
  }
  // Every offer of the product must be sold out: one size that is left still counts as available.
  const offers = [];
  for (const [, block] of html.matchAll(/<script[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)) {
    try { collectOffers(JSON.parse(block), offers, 0); } catch { /* not valid JSON — skip */ }
  }
  if (offers.length) return offers.every((a) => SOLD.test(a)) ? "gone" : "ok";
  const meta = html.match(/<meta[^>]*(?:product|og):availability["'][^>]*>/i)?.[0] || "";
  return /content=["'](oos|out of stock|discontinued)["']/i.test(meta) ? "gone" : "ok";
}

function collectOffers(node, found, depth) {
  if (!node || typeof node !== "object" || depth > 6) return;
  if (Array.isArray(node)) return node.forEach((n) => collectOffers(n, found, depth + 1));
  for (const offer of [].concat(node.offers ?? [])) {
    const inner = [].concat(offer?.offers ?? []); // AggregateOffer
    for (const o of inner.length ? inner : [offer]) found.push(String(o?.availability ?? ""));
  }
  for (const key of ["@graph", "mainEntity", "hasVariant"]) collectOffers(node[key], found, depth + 1);
}
