// Creates a Square payment page. Prices live here so shoppers cannot change them.
// When you change a price on the website, change it here too.
const PRICES = {
 "Mystery gift box": {
  "8 in × 12 in": 3999
 },
 "Potato dolls": {
  "Each": 1999
 },
 "Potato doll outfit": {
  "Each": 999
 },
 "Squishy": {
  "Big": 1099,
  "Small": 899
 },
 "Squishcakes": {
  "One small plate": 999
 },
 "Ugly dolls": {
  "Each": 999
 },
 "MiMi Frequency of Memories blind box plush": {
  "One": 2399,
  "Full box": 18999
 },
 "Guadi in Wondertown blind box plush": {
  "One": 1599,
  "Full box": 13999
 },
 "Angry Animals blind box plush": {
  "One": 1199,
  "Full box": 11999
 },
 "Sweet Dream blind box plush": {
  "One": 1199,
  "Full box": 11999
 },
 "Pom-pom painting": {
  "Kit": 1499
 },
 "Lucky treasure box": {
  "Kit": 1099
 },
 "Slime making (clear or white)": {
  "Kit": 1999
 },
 "Beaded pen DIY": {
  "1 pen": 699,
  "3 pens": 1499
 },
 "Fidget keys": {
  "3 keys": 499,
  "4 keys": 599,
  "9 keys": 899
 },
 "Cream glue DIY – Small": {
  "Kit": 1699
 },
 "Cream glue DIY – Medium": {
  "Kit": 2199
 },
 "Cream glue DIY – Big": {
  "Kit": 2899
 },
 "DIY potato forest doll": {
  "Kit": 3999
 },
 "DIY wool doll": {
  "Kit": 3999
 },
 "Wind chime DIY": {
  "Kit": 2599
 },
 "Imagination glue DIY": {
  "Kit": 1999
 },
 "Beaded bracelet DIY": {
  "1 bracelet": 599,
  "3 bracelets": 1299
 },
 "Bead painting": {
  "Big": 2499,
  "Small": 1499
 }
};

function dealDiscount(items){
  var q=function(n){return items.reduce(function(t,i){return t+(i.name===n?i.qty:0)},0)};
  var ugly=Math.floor(q("Ugly dolls")/3),outfits=q("Potato doll outfit");
  var fromDolls=Math.min(outfits,Math.floor(q("Potato dolls")/2));
  return (ugly+fromDolls+Math.floor((outfits-fromDolls)/4))*999;
}

const reply = (status, body) => ({ statusCode: status, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

exports.handler = async (event) => {
  if (event.httpMethod !== "POST") return reply(405, { error: "Method not allowed." });
  const { SQUARE_ACCESS_TOKEN: token, SQUARE_LOCATION_ID: location, SQUARE_ENV: env } = process.env;
  if (!token || !location) return reply(500, { error: "Online payment is not set up yet." });

  let order, lines;
  try {
    order = JSON.parse(event.body);
    if (!Array.isArray(order.items) || !order.items.length || order.items.length > 100) throw 0;
    lines = order.items.map((i) => {
      const price = PRICES[i.name]?.[String(i.variant).split(" · ")[0]];
      if (!Number.isInteger(price) || !Number.isInteger(i.qty) || i.qty < 1 || i.qty > 999) throw 0;
      return { name: i.name, variation_name: String(i.variant).slice(0, 255), quantity: String(i.qty), base_price_money: { amount: price, currency: "USD" } };
    });
  } catch { return reply(400, { error: "Something in your cart has changed. Please empty it and add the items again." }); }

  if (order.delivery !== "pickup") return reply(400, { error: "Instant payment is for store pickup only." });

  const off = dealDiscount(order.items);
  const discounts = off ? [{ name: "Free item deals", amount_money: { amount: off, currency: "USD" }, scope: "ORDER" }] : [];
  const c = order.customer || {};
  const host = env === "sandbox" ? "https://connect.squareupsandbox.com" : "https://connect.squareup.com";
  try {
    const res = await fetch(host + "/v2/online-checkout/payment-links", {
      method: "POST",
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json", "Square-Version": "2025-01-23" },
      body: JSON.stringify({
        idempotency_key: String(order.key).slice(0, 45),
        order: { location_id: location, line_items: lines, discounts, taxes: [{ name: "NYC sales tax", percentage: "8.875", scope: "ORDER" }] },
        payment_note: ("Store pickup: " + c.name + ", " + c.phone + ", " + c.email).slice(0, 500),
      }),
    });
    const data = await res.json();
    if (!res.ok) { console.error(data.errors); throw 0; }
    return reply(200, { url: data.payment_link.url });
  } catch { return reply(502, { error: "Square checkout is temporarily unavailable." }); }
};
