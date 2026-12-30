// After the holidays: which reserved wishes should Hannah be asked about ("Hast du das bekommen?")
//   GET  /api/received             → { wishIds: [...] }   reserved, still on the list, not answered yet
//   POST /api/received { wishId }  → she has not received it: the wish stays, don't ask again
// Received wishes need no call: the site deletes them, and wishes that are gone are never asked about.
// The answer never says who reserved something. ASK_RECEIVED_FROM (wrangler.toml) keeps this silent
// until the holidays are over, and leaves out reservations made after that day.
import { verifyUser } from "./auth.js";
import { json } from "./http.js";
import { database } from "./reservations.js";

export async function handleReceived(request, env) {
  if (request.method !== "GET" && request.method !== "POST") return json({ error: "method not allowed" }, 405);
  const user = await verifyUser(request, env);
  if (!user) return json({ error: "not signed in" }, 401);
  if (user.email === String(env.GUEST_EMAIL || "").toLowerCase()) return json({ error: "not for guests" }, 403);

  const cutoff = askCutoff(env);
  if (!cutoff) return json({ wishIds: [] });
  const db = await database(env);
  await db.prepare("CREATE TABLE IF NOT EXISTS received_answers (reservation_id TEXT PRIMARY KEY, answered_at INTEGER NOT NULL)").run();
  const { results } = await db
    .prepare(
      "SELECT id, wish_id FROM reservations WHERE status = 'confirmed' AND confirmed_at < ? AND id NOT IN (SELECT reservation_id FROM received_answers) ORDER BY confirmed_at",
    )
    .bind(cutoff)
    .all();

  if (request.method === "GET") {
    if (!results.length) return json({ wishIds: [] });
    const existing = await existingWishes(env, results.map((r) => r.wish_id), user.token);
    if (!existing) return json({ error: "editors only" }, 403);
    return json({ wishIds: results.map((r) => r.wish_id).filter((id) => existing.has(id)) });
  }

  const body = await request.json().catch(() => null);
  const row = results.find((r) => r.wish_id === body?.wishId);
  if (!row) return json({ error: "unknown wish" }, 404);
  if (!(await existingWishes(env, [row.wish_id], user.token))) return json({ error: "editors only" }, 403);
  await db.prepare("INSERT OR IGNORE INTO received_answers (reservation_id, answered_at) VALUES (?, ?)").bind(row.id, Date.now()).run();
  return json({ ok: true });
}

// Reservations confirmed before this moment are asked about; 0 while it is too early to ask.
function askCutoff(env) {
  if (env.ASK_RECEIVED_FROM === "always") return Date.now(); // test copy
  const from = Date.parse(env.ASK_RECEIVED_FROM || "");
  return Date.now() >= from ? from : 0;
}

// Which of these wishes are still on the list. Read with the visitor's own sign-in, so the
// Firestore rules decide who gets an answer: null when this account may not read the list.
async function existingWishes(env, ids, idToken) {
  const base = env.FIRESTORE_URL || "https://firestore.googleapis.com"; // overridable only for local tests
  const root = `projects/${env.FIREBASE_PROJECT_ID}/databases/(default)/documents`;
  const res = await fetch(`${base}/v1/${root}:batchGet`, {
    method: "POST",
    headers: { Authorization: `Bearer ${idToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ documents: ids.map((id) => `${root}/wishes/${id}`), mask: { fieldPaths: ["name"] } }),
  });
  if (res.status === 401 || res.status === 403) return null;
  if (!res.ok) throw new Error(`Firestore answered ${res.status}`);
  return new Set((await res.json()).filter((r) => r.found).map((r) => r.found.name.split("/").pop()));
}
