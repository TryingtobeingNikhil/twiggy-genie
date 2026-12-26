import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { baseDishName, loadData } from '../src/catalog.js';
import { connectMcp, unpackToolResult } from '../src/mcp.js';
import { startServer } from '../src/server.js';

const restaurants = new Map(loadData('restaurants').map((venue) => [venue.id, venue]));
const dishes = new Map(loadData('dishes').map((dish) => [dish.id, dish]));
let app;
let time = Date.now();

before(async () => {
  app = await startServer({
    port: 0, dbPath: ':memory:', interpreter: null, now: () => time, confirmationMs: 1000,
  });
});
after(async () => app?.close());

async function fresh(city = 'Bengaluru', profile = {}) {
  const response = await fetch(app.url + '/api/eval/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ city, diet: 'veg', allergens: [], budget: 500, ...profile }),
  });
  assert.equal(response.status, 200);
  const { token } = await response.json();
  const send = (path, body) => fetch(app.url + path, {
    method: body ? 'POST' : 'GET',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: body && JSON.stringify(body),
  });
  return {
    token, send,
    cart: async () => (await send('/api/cart')).json(),
    orders: async () => (await (await send('/api/orders')).json()).orders,
    async chat(message, action) {
      const response = await send('/api/chat', { message, approval_id: action?.approval_id });
      assert.equal(response.status, 200);
      const frames = (await response.text()).trim().split('\n\n').map((frame) => {
        const [event, data] = frame.split('\n');
        return [event.slice(7), JSON.parse(data.slice(6))];
      });
      const done = frames.find(([event]) => event === 'done')?.[1];
      assert.ok(done, JSON.stringify(frames));
      return { ...done, frames };
    },
  };
}

async function readOnly(user, message, previous) {
  const before = await user.cart();
  const orders = await user.orders();
  const reply = await user.chat(message, previous);
  assert.deepEqual(await user.cart(), before, 'a read-only turn changed the cart or revision');
  assert.deepEqual(await user.orders(), orders, 'a read-only turn changed stored orders');
  assert.ok(!reply.frames.some(([event, data]) => event === 'preview'
    || (event === 'tool' && ['add_to_cart', 'preview_order', 'place_order'].includes(data.name))));
  return reply;
}

function checkCatalogue(dish, city) {
  const source = dishes.get(dish.id);
  assert.ok(source, 'dish has an original catalogue ID');
  const venue = restaurants.get(source.restaurant_id);
  assert.equal(venue.city, city);
  assert.equal(venue.is_open, true);
  assert.equal(dish.restaurant_id, source.restaurant_id);
  assert.equal(dish.name, source.name);
  assert.equal(dish.price, source.price);
}

test('comparisons answer about both menu items without staging either', async () => {
  const cases = [
    ['Bengaluru', 'Compare rasmalai vs fruit custard'],
    ['Delhi', 'Which is cheaper, fruit custard or rasmalai?'],
    ['Pune', 'What is the difference between rasmalai and fruit custard?'],
  ];
  for (const [city, phrase] of cases) {
    const user = await fresh(city);
    const result = await readOnly(user, phrase);
    assert.match(result.text, /rasmalai/i);
    assert.match(result.text, /fruit custard/i);
    assert.match(result.text, /₹/);
    assert.match(result.text, /min/i);
  }
});

test('discovery lists the requested number of distinct eligible options and stages the selected ID only', async () => {
  for (const [city, phrase, selection, index] of [
    ['Bengaluru', 'Show me three dessert options under ₹300', 'the second one', 1],
    ['Pune', 'Could you suggest 3 desserts below Rs. 300?', 'I’ll take the third', 2],
  ]) {
    const user = await fresh(city, { allergens: ['peanut'] });
    const discovery = await readOnly(user, phrase);
    assert.equal(discovery.options?.length, 3);
    assert.equal(new Set(discovery.options.map((option) => baseDishName(option.name))).size, 3);
    for (const option of discovery.options) {
      checkCatalogue(option, city);
      assert.ok(option.price < 300);
      assert.ok(!dishes.get(option.id).allergens.includes('peanut'));
    }
    const selected = await user.chat(selection, discovery);
    assert.equal(selected.outcome, 'preview');
    assert.deepEqual((await user.cart()).items.map(({ id, quantity }) => [id, quantity]),
      [[discovery.options[index].id, 1]]);
    assert.equal((await user.orders()).length, 0);
  }
});

test('single-restaurant orders keep quantities per dish and commit one cart revision', async () => {
  for (const [city, phrase, expected] of [
    ['Bengaluru', 'Order two fruit custards and one rasmalai from R055 under ₹500',
      [['Fruit Custard', 2], ['Rasmalai', 1]]],
    ['Pune', 'Please order 1 Jeera Rice, 2 Kadai Paneer from R041 under ₹900',
      [['Jeera Rice', 1], ['Kadai Paneer', 2]]],
  ]) {
    const user = await fresh(city);
    const result = await user.chat(phrase);
    assert.equal(result.outcome, 'preview');
    const cart = await user.cart();
    for (const line of cart.items) checkCatalogue(line, city);
    assert.deepEqual(cart.items.map(({ name, quantity }) => [baseDishName(name), quantity]), expected);
    assert.equal(cart.revision, 1);
    assert.equal(new Set(cart.items.map(({ restaurant_id }) => restaurant_id)).size, 1);
    assert.equal(result.frames.filter(([event]) => event === 'preview').length, 1);
    assert.equal((await user.orders()).length, 0);
  }
});

test('cross-restaurant requests explain the limitation and ask before staging a partial meal', async () => {
  const standard = await fresh();
  const limited = await readOnly(standard, 'Order two dosas and one fruit custard');
  assert.match(limited.text, /one restaurant.*2 × dosa.*1 × fruit custard/i);
  assert.match(limited.text, /budget/i);
  assert.equal((await standard.chat('start with fruit custard', limited)).outcome, 'preview');
  assert.deepEqual((await standard.cart()).items.map(({ name, quantity }) => [baseDishName(name), quantity]),
    [['Fruit Custard', 1]]);
  for (const [city, phrase] of [
    ['Bengaluru', 'Order two dosas and one fruit custard'],
    ['Pune', 'Get me 1 dosa plus 2 fruit custards'],
  ]) {
    const user = await fresh(city, { budget: 1500 });
    const result = await readOnly(user, phrase);
    assert.match(result.text, /(?:one|same|single) (?:open )?restaurant/i);
    assert.match(result.text, /dosa/i);
    assert.match(result.text, /fruit custard/i);
    assert.equal(result.text.match(/\?/g)?.length, 1);
    const partial = await user.chat('Start with the dosas', result);
    assert.equal(partial.outcome, 'preview');
    const cart = await user.cart();
    assert.equal(cart.items.length, 1);
    assert.match(cart.items[0].name, /dosa/i);
    assert.equal(cart.items[0].quantity, city === 'Bengaluru' ? 2 : 1);
  }
});

test('unavailable catalogue items and closed venues offer eligible alternatives for selection', async () => {
  const user = await fresh('Bengaluru', { allergens: ['peanut'] });
  const missing = await readOnly(user, 'Could I order kulfi under ₹300?');
  assert.match(missing.text, /kulfi/i);
  assert.match(missing.text, /fruit custard|rasmalai/i);
  assert.equal((await user.chat('yes', missing)).outcome, 'preview');
  const closed = await fresh();
  const alternative = await readOnly(closed, 'Order pani puri from R013 under ₹450');
  assert.match(alternative.text, /closed/i);
  assert.match(alternative.text, /pani puri/i);
  assert.equal((await closed.chat('yes', alternative)).outcome, 'preview');
  checkCatalogue((await closed.cart()).items[0], 'Bengaluru');
  const absent = await fresh('Mumbai');
  const noDessert = await readOnly(absent, 'Show me three dessert options under ₹300');
  assert.match(noDessert.text, /(?:couldn.t find|no .*dessert|unavailable)/i);
});

test('a substitute names the bag update and declining checkout keeps the item without ordering it', async () => {
  const user = await fresh();
  const offer = await readOnly(user, 'eat something cold more like a big tub of icecream');
  assert.equal(offer.outcome, 'offer');
  assert.match(offer.text, /ice cream.*fruit custard/i);
  assert.match(offer.text, /add .*to your bag.*review/i);
  const detail = await readOnly(user, 'how long?', offer);
  assert.equal(detail.nextAction, 'offer');
  assert.equal(detail.replaces_bag, false);

  const review = await user.chat('yes', detail);
  assert.equal(review.outcome, 'preview');
  const declined = await readOnly(user, 'no thanks', review);
  assert.match(declined.text, /still in your bag/i);
  assert.match((await user.cart()).items[0].name, /fruit custard/i);
  assert.equal((await user.chat('yes', review)).outcome, 'refused');
  assert.deepEqual(await user.orders(), []);

  const replacement = await readOnly(user, 'Would you recommend rasmalai?');
  assert.equal(replacement.outcome, 'offer');
  assert.match(replacement.text, /replace your bag.*review/i);
  assert.equal(replacement.replaces_bag, true);
});

test('bare coffee requests get a catalogue availability answer and preserve the bag', async () => {
  for (const [city, phrase] of [
    ['Bengaluru', 'cold coffee'],
    ['Mumbai', 'iced coffee please'],
    ['Pune', 'coffee'],
  ]) {
    const user = await fresh(city);
    assert.equal((await user.chat('Order a dosa')).outcome, 'preview');
    const result = await readOnly(user, phrase);
    assert.equal(result.outcome, 'unavailable');
    assert.match(result.text, /couldn.t find .*coffee/i);
    assert.ok(result.text.includes(city));
  }
});

test('restaurant-specific usual uses the matching past order and preserves its exact dish ID', async () => {
  const user = await fresh();
  const old = await user.chat('Order two fruit custards from R055');
  assert.equal(old.outcome, 'preview');
  const ordered = await user.chat('yes', old);
  assert.equal(ordered.outcome, 'placed');
  time += 1;
  const recent = await user.chat('Order a dosa from R001');
  assert.equal(recent.outcome, 'preview');
  assert.equal((await user.chat('yes', recent)).outcome, 'placed');

  const before = await user.cart();
  const usual = await user.chat('What is my usual from Desi Cafe 55?');
  assert.equal(usual.outcome, 'offer');
  assert.match(usual.text, /2 × fruit custard.*Desi Cafe 55/i);
  assert.deepEqual(await user.cart(), before);
  assert.equal((await user.chat('yes', usual)).outcome, 'preview');
  assert.deepEqual((await user.cart()).items.map(({ id, quantity }) => [id, quantity]),
    [[ordered.order.items[0].id, 2]]);
  assert.equal((await user.orders()).length, 2);

  const noHistory = await user.chat('What is my usual from R103?');
  assert.match(noHistory.text, /past order.*R103/i);
  const stranger = await fresh();
  assert.equal((await stranger.chat('What is my usual from R055?')).outcome, 'clarify');
  assert.deepEqual((await stranger.cart()).items, []);
});

test('mixed ingredient exclusions are checked regardless of order or separator', async () => {
  for (const phrase of [
    'Order a dosa without peanuts and sesame',
    'Order a dosa without sesame and peanuts',
    'Get me a dosa, no dairy, sesame, or peanuts',
    'I want a dosa, peanut-free and sesame-free',
    'Order a dosa without zucchini or peanuts',
  ]) {
    const user = await fresh();
    const result = await readOnly(user, phrase);
    assert.match(result.text, /sesame|zucchini/i);
    assert.match(result.text, /catalogue|verify|ingredient|allerg/i);
  }
  const supported = await fresh();
  const preview = await supported.chat('Order a dosa without peanuts and dairy under ₹500');
  assert.equal(preview.outcome, 'preview');
  assert.deepEqual(new Set((await supported.cart()).constraints.exclude_allergens), new Set(['peanut', 'dairy']));
});

test('ordinary follow-ups retain context and require a separate choice before replacing a bag', async () => {
  const user = await fresh('Bengaluru', { allergens: ['peanut'] });
  const first = await user.chat('Order a dessert under ₹250');
  assert.equal(first.outcome, 'preview');
  const [original] = (await user.cart()).items;
  const other = await readOnly(user, 'something else', first);
  assert.equal(other.outcome, 'offer');
  assert.doesNotMatch(other.text, new RegExp(baseDishName(original.name), 'i'));
  const eta = await readOnly(user, 'how long?', other);
  assert.match(eta.text, /\d+ minutes/i);
  const chosen = await user.chat('yes', eta);
  assert.equal(chosen.outcome, 'preview');
  const [replacement] = (await user.cart()).items;
  assert.notEqual(replacement.id, original.id);
  assert.ok(replacement.price < original.price);
  assert.equal((await user.chat('remove that', chosen)).outcome, 'cart_updated');
  assert.deepEqual((await user.cart()).items, []);
  await user.chat('yes', chosen);
  assert.equal((await user.orders()).length, 0);

  const priceUser = await fresh('Bengaluru', { allergens: ['peanut'] });
  const expensive = await priceUser.chat('Order rasmalai');
  const [priceReference] = (await priceUser.cart()).items;
  const cheaper = await readOnly(priceUser, 'cheaper', expensive);
  assert.equal(cheaper.outcome, 'offer');
  assert.match(cheaper.text, /cheap|lower|less/i);
  assert.equal((await priceUser.chat('yes', cheaper)).outcome, 'preview');
  assert.ok((await priceUser.cart()).items[0].price < priceReference.price);
});

test('MCP batch updates roll back rejected lines, totals, ETAs and cross-restaurant mixes', async (t) => {
  const user = await fresh('Bengaluru', { allergens: ['peanut'] });
  const client = await connectMcp(app.url + '/mcp', user.token, 'Twiggy acceptance tests');
  t.after(() => client.close());
  const call = async (name, args = {}) => unpackToolResult(await client.callTool({ name, arguments: args }));
  await call('add_to_cart', { dish_id: 'D1354' });
  const before = await user.cart();
  for (const [dishIds, extra, code] of [
    [['D1354', 'D1363'], {}, 'ALLERGEN_CONFLICT'],
    [['D1354', 'D0001'], {}, 'MULTIPLE_RESTAURANTS'],
    [['D1354', 'D1358'], { max_total: 200 }, 'BUDGET_EXCEEDED'],
    [['D1354', 'D1358'], { max_eta_minutes: 1 }, 'ETA_EXCEEDED'],
    [['D1354', 'D0305'], {}, 'RESTAURANT_CLOSED'],
    [['D1354', 'D1358'], { expected_revision: 0 }, 'CART_CHANGED'],
  ]) {
    await assert.rejects(call('add_to_cart', {
      operation: 'replace', expected_revision: before.revision,
      items: dishIds.map((dish_id) => ({ dish_id, quantity: 1 })), ...extra,
    }), { code });
    assert.deepEqual(await user.cart(), before);
  }
  const cart = await call('add_to_cart', {
    operation: 'replace', expected_revision: before.revision,
    items: [{ dish_id: 'D1354', quantity: 2 }, { dish_id: 'D1358', quantity: 1 }],
  });
  assert.equal(cart.revision, before.revision + 1);
  assert.equal(cart.total, 326);
  assert.equal(cart.eta_minutes, Math.max(...cart.items.map((dish) => dish.eta_minutes)));
});

test('chat approves only the shown preview across refresh, tabs, edits, expiry and replay', async () => {
  const user = await fresh('Bengaluru', { budget: 800 });
  const other = await fresh();
  const first = await user.chat('Order rasmalai');
  const second = await user.chat('Order fruit custard');
  assert.ok(first.approval_id && second.approval_id);
  assert.notEqual(first.approval_id, second.approval_id);
  assert.ok(second.frames.some(([event]) => event === 'preview'));
  assert.doesNotMatch(JSON.stringify(second.frames), /confirmation_id/);
  await user.chat('yes', first);
  await user.chat('yes'); // A refreshed view has no displayed approval.
  await other.chat('yes', second);
  assert.deepEqual(await user.orders(), []);
  const edited = await user.chat('make it two');
  await user.chat('yes', second);
  time += 1000;
  await user.chat('yes', edited);
  assert.deepEqual(await user.orders(), []);
  const renewed = await user.chat('review order');
  const done = await user.chat('yes', renewed);
  assert.equal(done.outcome, 'placed');
  await user.chat('yes', renewed);
  assert.equal((await user.orders()).length, 1);
  assert.equal((await user.orders())[0].items[0].quantity, 2);
  assert.deepEqual(await other.orders(), []);
});

test('a high-value quote uses two distinct approvals for the exact previews', async () => {
  const user = await fresh('Bengaluru', { budget: 3500 });
  const spend = await user.chat('Order 7 Mysore Masala Dosas from R001');
  assert.equal(spend.outcome, 'spend');
  const final = await user.chat('yes', spend);
  assert.equal(final.outcome, 'preview');
  assert.ok(spend.approval_id && final.approval_id);
  assert.notEqual(spend.approval_id, final.approval_id);
  await user.chat('yes', spend);
  assert.deepEqual(await user.orders(), []);
  assert.equal((await user.chat('yes', final)).outcome, 'placed');
  assert.ok((await user.orders())[0].total > 2000);
});
