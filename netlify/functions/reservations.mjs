import { getStore } from "@netlify/blobs";

const DUR = { appointment: 30, party: 120, workshop: 60 };
const MAX = { party: 30, workshop: 8 };
const TYPES = { "Appointment": "appointment", "Party reservation": "party", "DIY workshop": "workshop", "Mystery gift box": "mystery" };

const DEPOSIT = 1000, HOLD = 30 * 60000; // $10, and 30 minutes to pay

async function square(path, method = "GET", body) {
  const { SQUARE_ACCESS_TOKEN: token, SQUARE_ENV: env } = process.env;
  const host = env === "sandbox" ? "https://connect.squareupsandbox.com" : "https://connect.squareup.com";
  const res = await fetch(host + "/v2/" + path, { method, headers: { Authorization: "Bearer " + token, "Content-Type": "application/json", "Square-Version": "2025-01-23" }, body: body && JSON.stringify(body) });
  const data = await res.json();
  if (!res.ok) { console.error(data.errors); throw new Error("Square error"); }
  return data;
}
const isPaid = async r => !!(await square("orders/" + r.orderId)).order.tenders?.length;

// Change one day's bookings safely, even if two people book at once
async function update(store, date, change) {
  for (let tries = 0; tries < 5; tries++) {
    const saved = await store.getWithMetadata(date, { type: "json" });
    const next = change(saved?.data || []);
    if (!next) return false;
    const { modified } = await store.setJSON(date, next, saved ? { onlyIfMatch: saved.etag } : { onlyIfNew: true });
    if (modified) return true;
  }
  return false;
}

// Mark paid holds as paid, and release holds not paid in time
async function load(store, date) {
  for (const r of await store.get(date, { type: "json" }) || []) {
    if (r.status !== "pending") continue;
    const old = Date.now() - Date.parse(r.created) > HOLD;
    try {
      let paid = r.orderId ? await isPaid(r) : false;
      if (!paid && old && r.linkId) {
        try { await square("online-checkout/payment-links/" + r.linkId, "DELETE"); }
        catch { paid = await isPaid(r); if (!paid) throw new Error("Could not release"); }
      }
      if (paid) await update(store, date, l => l.map(x => x.id === r.id ? { ...x, status: "paid" } : x));
      else if (old) await update(store, date, l => l.filter(x => x.id !== r.id));
    } catch (e) { console.error(e); } // keep the hold if Square can't be reached
  }
  return await store.get(date, { type: "json" }) || [];
}

const reply = (body, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });
const mins = t => { const m = /^(\d{1,2}):(\d\d) (am|pm)$/.exec(t || ""); return m ? (m[1] % 12 + (m[3] === "pm" ? 12 : 0)) * 60 + +m[2] : null; };
const label = m => `${Math.floor(m / 60) % 12 || 12}:${String(m % 60).padStart(2, "0")} ${m >= 720 ? "pm" : "am"}`;
const realDate = d => /^\d{4}-\d\d-\d\d$/.test(d) && !isNaN(Date.parse(d)) && new Date(d).toISOString().startsWith(d);

// Current date and time in New York
function now() {
  const s = new Date().toLocaleString("sv-SE", { timeZone: "America/New_York" });
  return { date: s.slice(0, 10), min: +s.slice(11, 13) * 60 + +s.slice(14, 16) };
}

function slots(type, date) {
  const day = new Date(date + "T12:00:00Z").getUTCDay(), today = now(), out = [];
  const close = type === "party" ? 1200 : day >= 1 && day <= 4 ? 1080 : 1140;
  for (let m = 690; m + DUR[type] <= close; m += 30)
    if (date > today.date || (date === today.date && m > today.min)) out.push(m);
  return out;
}

// Parties are private. One appointment at a time. Workshops share 8 spots.
function free(list, type, start, guests, choice) {
  let spots = 0;
  for (const r of list) {
    if (r.start === null || start >= r.start + DUR[r.type] || r.start >= start + DUR[type]) continue;
    if (type === "party" || r.type === "party") return false;
    if (type !== r.type) continue;
    if (type === "appointment" || r.start !== start || r.choice !== choice) return false;
    spots += r.guests;
  }
  return type !== "workshop" || spots + guests <= MAX.workshop;
}

// Ask Netlify Identity who this login token belongs to
async function who(req) {
  const auth = req.headers.get("authorization");
  if (!auth) return null;
  const res = await fetch(new URL("/.netlify/identity/user", req.url), { headers: { Authorization: auth } });
  return res.ok ? res.json() : null;
}

export default async req => {
  const store = getStore({ name: "reservations", consistency: "strong" });
  const q = new URL(req.url).searchParams;

  if (req.method === "GET") {
    const key = process.env.ADMIN_KEY;
    if (q.has("key")) { // owner: list, or cancel with &date=...&cancel=ID
      if (!key || q.get("key") !== key) return reply({ error: "Wrong key." }, 401);
      if (q.has("cancel")) {
        const saved = await store.getWithMetadata(q.get("date"), { type: "json" });
        const left = saved?.data.filter(r => r.id !== q.get("cancel"));
        if (!saved || left.length === saved.data.length) return reply({ error: "Not found." }, 404);
        const { modified } = await store.setJSON(q.get("date"), left, { onlyIfMatch: saved.etag });
        return reply({ cancelled: modified }, modified ? 200 : 409);
      }
      const all = [];
      const { blobs } = await store.list();
      for (const b of blobs.sort((a, z) => a.key.localeCompare(z.key)))
        if (b.key >= now().date) all.push(...await load(store, b.key));
      return reply(all);
    }
    if (q.has("mine")) { // a customer's own reservations
      const user = await who(req);
      if (!user) return reply({ error: "Please log in." }, 401);
      const mine = [], { blobs } = await store.list();
      for (const b of blobs.sort((a, z) => a.key.localeCompare(z.key))) {
        if (b.key < now().date) continue;
        let list = await store.get(b.key, { type: "json" }) || [];
        if (list.some(r => r.userId === user.id && r.status === "pending")) list = await load(store, b.key);
        mine.push(...list.filter(r => r.userId === user.id).map(({ type, date, time, guests, choice, status }) => ({ type, date, time, guests, choice, status })));
      }
      return reply(mine);
    }
    if (q.has("check")) { // customer returning from Square
      const found = (await load(store, q.get("date") || "")).find(r => r.id === q.get("check"));
      return reply({ status: found?.status || "gone" });
    }
    const type = q.get("type"), date = q.get("date");
    if (!Object.hasOwn(DUR, type) || !realDate(date)) return reply({ error: "Bad request." }, 400);
    const list = await load(store, date);
    return reply({ times: slots(type, date).filter(m => free(list, type, m, +q.get("guests") || 1, q.get("choice") || "")).map(label) });
  }

  if (req.method !== "POST") return reply({ error: "Method not allowed." }, 405);
  const user = await who(req);
  if (!user) return reply({ error: "Please log in or sign up to book." }, 401);
  const f = new URLSearchParams(await req.text());
  const text = k => (f.get(k) || "").trim().slice(0, 150);
  const type = TYPES[f.get("type")], date = text("date");
  const name = text("name"), email = text("email"), choice = text("choice");
  const guests = MAX[type] ? Number(f.get("guests")) : 1;
  const start = DUR[type] ? mins(f.get("time")) : null;
  if (!type || !name || !/^\S+@\S+\.\S+$/.test(email) || !realDate(date) || date < now().date)
    return reply({ error: "Check your name, email and date." }, 400);
  if (MAX[type] && !(Number.isInteger(guests) && guests >= 1 && guests <= MAX[type]))
    return reply({ error: `Choose between 1 and ${MAX[type]} people.` }, 400);
  if (DUR[type] && !slots(type, date).includes(start))
    return reply({ error: "That time isn’t available. Choose another." }, 409);

  const booking = { id: crypto.randomUUID(), type, date, start, time: start === null ? "" : label(start), guests, choice, name, email, userId: user.id, created: new Date().toISOString() };
  const deposit = type === "workshop"; // Craft & Go only
  if (deposit && (!process.env.SQUARE_ACCESS_TOKEN || !process.env.SQUARE_LOCATION_ID))
    return reply({ error: "Online payment is not set up yet." }, 500);
  if (deposit) { booking.status = "pending"; await load(store, date); }

  const saved = await update(store, date, list => start !== null && !free(list, type, start, guests, choice) ? null : [...list, booking]);
  if (!saved) return reply({ error: "That time was just taken. Choose another." }, 409);
  if (!deposit) return reply({ id: booking.id });

  try {
    const { payment_link: link } = await square("online-checkout/payment-links", "POST", {
      idempotency_key: booking.id,
      order: { location_id: process.env.SQUARE_LOCATION_ID, line_items: [{ name: `Reservation down payment: ${type} ${date} ${booking.time}`, quantity: "1", base_price_money: { amount: DEPOSIT, currency: "USD" } }] },
      checkout_options: { redirect_url: `${new URL(req.url).origin}/?paid=${booking.id}&date=${date}#book` },
      payment_note: `${name}, ${email}, ${guests} people, ${choice}`.slice(0, 500),
    });
    await update(store, date, l => l.map(x => x.id === booking.id ? { ...x, linkId: link.id, orderId: link.order_id } : x));
    return reply({ id: booking.id, url: link.url });
  } catch {
    await update(store, date, l => l.filter(x => x.id !== booking.id));
    return reply({ error: "Payment is temporarily unavailable. Please try again." }, 502);
  }
};

export const config = { path: "/api/reservations" };
