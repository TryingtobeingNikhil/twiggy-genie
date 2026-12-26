import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { baseDishName, loadData } from '../src/catalog.js';
import { startServer } from '../src/server.js';

const dishes = new Map(loadData('dishes').map((dish) => [dish.id, dish]));
const venues = new Map(loadData('restaurants').map((venue) => [venue.id, venue]));
let app;
let url = process.env.EVAL_BASE_URL;

before(async () => {
  if (!url) {
    app = await startServer({ port: 0, dbPath: ':memory:', interpreter: null, enableEval: true });
    url = app.url;
  }
});
after(async () => app?.close());

async function user(city, profile = {}) {
  const mint = await fetch(url + '/api/eval/token', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ city, diet: 'veg', budget: 1500, allergens: [], ...profile }),
  });
  assert.equal(mint.status, 200);
  const { token } = await mint.json();
  let approvalId;
  async function get(path) {
    const response = await fetch(url + path, { headers: { Authorization: 'Bearer ' + token } });
    assert.equal(response.status, 200);
    return response.json();
  }
  return {
    cart: () => get('/api/cart'),
    orders: async () => (await get('/api/orders')).orders,
    async say(message) {
      const response = await fetch(url + '/api/chat', {
        method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ message, approval_id: approvalId }),
      });
      assert.equal(response.status, 200);
      const frames = (await response.text()).trim().split('\n\n').map((part) => {
        const [event, data] = part.split('\n');
        return [event.slice(7), JSON.parse(data.slice(6))];
      });
      const result = frames.find(([event]) => event === 'done')?.[1];
      assert.ok(result, JSON.stringify(frames));
      approvalId = result.approval_id;
      return { ...result, preview: frames.find(([event]) => event === 'preview')?.[1] };
    },
  };
}

async function observe(account, message) {
  const before = await account.cart();
  const reply = await account.say(message);
  assert.deepEqual(await account.cart(), before);
  assert.equal(reply.preview, undefined);
  assert.deepEqual(await account.orders(), []);
  return reply;
}

function sourced(line, city) {
  const dish = dishes.get(line.id);
  assert.ok(dish);
  assert.equal(line.price, dish.price);
  assert.equal(line.name, dish.name);
  assert.equal(line.restaurant_id, dish.restaurant_id);
  assert.equal(venues.get(dish.restaurant_id).city, city);
  assert.equal(venues.get(dish.restaurant_id).is_open, true);
  return dish;
}

test('Bengaluru comparison preserves a pre-existing bag and creates no approval', async () => {
  const account = await user('Bengaluru');
  assert.ok((await account.say('Order a Mysore Masala Dosa')).preview);
  const comparison = await observe(account, 'How do Gulab Jamun and Fruit Custard compare for price and delivery?');
  assert.match(comparison.text, /Gulab Jamun.*₹.*min/i);
  assert.match(comparison.text, /Fruit Custard.*₹.*min/i);
  assert.match((await observe(account, 'How do I clear my bag?')).text, /clear my bag/i);
  await account.say('yes, place it');
  assert.deepEqual(await account.orders(), []);
});

test('Delhi list respects profile tags, reports fewer matches, and accepts an offered name', async () => {
  const account = await user('Delhi', { allergens: ['tree_nut'] });
  const list = await observe(account, 'List four sweets below INR 350. What choices do I have?');
  assert.equal(list.options?.length, 3);
  assert.match(list.text, /found 3/i);
  for (const option of list.options) {
    const dish = sourced(option, 'Delhi');
    assert.ok(dish.price < 350);
    assert.ok(!dish.allergens.includes('tree_nut'));
  }
  const shown = list.options.find((option) => baseDishName(option.name) === 'Fruit Custard');
  assert.ok(shown);
  assert.ok((await account.say('I’ll take the fruit custard')).preview);
  assert.deepEqual((await account.cart()).items.map(({ id }) => id), [shown.id]);
  assert.deepEqual(await account.orders(), []);
});

test('Chennai stages a complete meal for one venue and removes the item referenced in an ETA question', async () => {
  const account = await user('Chennai');
  const order = await account.say('Please get me 2 idlis plus 1 Medu Vada at R042 within 60 minutes under ₹900');
  assert.ok(order.preview, order.text);
  const cart = await account.cart();
  assert.equal(cart.revision, 1);
  assert.equal(cart.eta_minutes, Math.max(...cart.items.map((line) => line.eta_minutes)));
  assert.ok(cart.eta_minutes <= 60 && cart.total < 900);
  assert.deepEqual(cart.items.map((line) => [baseDishName(sourced(line, 'Chennai').name), line.quantity]),
    [['Idli Sambar', 2], ['Medu Vada', 1]]);
  const ambiguous = await observe(account, 'remove that');
  assert.match(ambiguous.text, /which dish/i);
  const eta = await observe(account, 'How long will the Medu Vada take?');
  assert.match(eta.text, /Medu Vada.*minutes/i);
  assert.ok((await account.say('take that out')).preview);
  assert.deepEqual((await account.cart()).items.map(({ name }) => baseDishName(name)), ['Idli Sambar']);
});

test('Pune checks the total and retains the old bag when a multi-item request is over budget', async () => {
  const account = await user('Pune');
  assert.ok((await account.say('Order an aloo paratha from R041')).preview);
  const result = await observe(account, 'Add 1 jeera rice + 2 kadai paneers, with a budget of ₹700 from R041');
  assert.match(result.text, /budget|within your limits/i);
  assert.equal((await account.cart()).items.length, 1);
  const otherVenue = await observe(account, 'Add one jeera rice from R065');
  assert.match(otherVenue.text, /one restaurant/i);
  await account.say('yes');
  assert.deepEqual(await account.orders(), []);
});

test('Mumbai closed-venue alternative is independently checked against the seed', async () => {
  const account = await user('Mumbai', { allergens: ['peanut'] });
  const offer = await observe(account, 'Could you order Mysore Masala Dosa from Urban Co 26 under ₹480?');
  assert.match(offer.text, /Urban Co 26 is closed/i);
  assert.match(offer.text, /Mysore Masala Dosa/i);
  assert.ok((await account.say('yes please')).preview);
  for (const line of (await account.cart()).items) {
    const source = sourced(line, 'Mumbai');
    assert.ok(source.price < 480 && !source.allergens.includes('peanut'));
  }
});

test('Hyderabad applies the requested ETA to every listed option', async () => {
  const account = await user('Hyderabad');
  const result = await observe(account, 'Can you list two South Indian dishes that arrive within 36 minutes under ₹300?');
  assert.equal(result.options?.length, 2, result.text);
  for (const option of result.options) {
    sourced(option, 'Hyderabad');
    assert.ok(option.eta_minutes <= 36 && option.price < 300);
  }
});

test('Chennai keeps unsupported ingredients out of a revised recommendation', async () => {
  const account = await user('Chennai');
  const restricted = await observe(account, 'Could I get a masala dosa, avoiding milk? No peanuts or mustard either.');
  assert.match(restricted.text, /mustard/i);
  const followUp = await observe(account, 'Anything else then?');
  assert.match(followUp.text, /mustard/i);
});

test('Bengaluru refuses zero portions and explains an unrecognized extra dish', async () => {
  const account = await user('Bengaluru');
  assert.match((await observe(account, 'Order 0 Medu Vadas')).text, /portions/i);
  assert.match((await observe(account, 'Order an idli and two zephyr dumplings')).text, /zephyr dumplings/i);
});

test('Mumbai menu gaps remain read-only even with an existing bag', async () => {
  const account = await user('Mumbai');
  assert.ok((await account.say('Order a masala dosa')).preview);
  const result = await observe(account, 'Could you show me 2 desserts for under ₹250?');
  assert.match(result.text, /couldn.t find.*desserts/i);
});

test('Delhi does not stage a negated order request', async () => {
  const account = await user('Delhi');
  const result = await observe(account, 'I don’t want to order a rasmalai yet');
  assert.equal(result.outcome, 'declined');
});
