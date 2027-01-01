import { getStore } from "@netlify/blobs";

const DUR = { appointment: 30, party: 120, workshop: 60 };
const MAX = { party: 30, workshop: 8 };
const TYPES = { "Appointment": "appointment", "Party reservation": "party", "DIY workshop": "workshop", "Mystery gift box": "mystery" };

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
        if (b.key >= now().date) all.push(...await store.get(b.key, { type: "json" }));
      return reply(all);
    }
    const type = q.get("type"), date = q.get("date");
    if (!Object.hasOwn(DUR, type) || !realDate(date)) return reply({ error: "Bad request." }, 400);
    const list = await store.get(date, { type: "json" }) || [];
    return reply({ times: slots(type, date).filter(m => free(list, type, m, +q.get("guests") || 1, q.get("choice") || "")).map(label) });
  }

  if (req.method !== "POST") return reply({ error: "Method not allowed." }, 405);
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

  const booking = { id: crypto.randomUUID(), type, date, start, time: start === null ? "" : label(start), guests, choice, name, email, created: new Date().toISOString() };
  for (let tries = 0; tries < 4; tries++) { // retry if someone else booked at the same moment
    const saved = await store.getWithMetadata(date, { type: "json" });
    const list = saved?.data || [];
    if (start !== null && !free(list, type, start, guests, choice))
      return reply({ error: "That time was just taken. Choose another." }, 409);
    const { modified } = await store.setJSON(date, [...list, booking], saved ? { onlyIfMatch: saved.etag } : { onlyIfNew: true });
    if (modified) return reply({ id: booking.id });
  }
  return reply({ error: "We’re busy right now. Please try again." }, 503);
};

export const config = { path: "/api/reservations" };
