import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { loadData } from '../src/catalog.js';
import { connectMcp, unpackToolResult } from '../src/mcp.js';
import { startServer } from '../src/server.js';

let instance;
let time = Date.now();
const shownActions = new Map();
const openRestaurant = loadData('restaurants').find((restaurant) => restaurant.id === 'R001');
const firstDish = loadData('dishes').find((dish) => dish.id === 'D0001');
const standardProfile = { city: 'Bengaluru', diet: 'veg', allergens: [], budget: 500 };

before(async () => {
  instance = await startServer({ port: 0, dbPath: ':memory:', confirmationMs: 1000,
    orderStepMs: 100, now: () => time, interpreter: null });
});
after(async () => instance?.close());

async function json(path, { token, method = 'GET', body, cookie } = {}) {
  const headers = {};
  if (body) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = 'Bearer ' + token;
  if (cookie) headers.Cookie = cookie;
  const response = await fetch(instance.url + path, { method, headers, body: body && JSON.stringify(body) });
  return { response, result: response.status === 204 ? null : await response.json() };
}

async function setup(t, profile = {}) {
  const { response, result } = await json('/api/eval/token', {
    method: 'POST', body: { ...standardProfile, ...profile },
  });
  assert.equal(response.status, 200);
  const client = await connectMcp(instance.url + '/mcp', result.token, 'Twiggy integration tests');
  t.after(() => client.close());
  return {
    token: result.token, client,
    async call(name, args = {}) { return unpackToolResult(await client.callTool({ name, arguments: args })); },
  };
}

async function chat(token, message, url = instance.url) {
  const response = await fetch(url + '/api/chat', {
    method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ message, approval_id: shownActions.get(token) }),
  });
  assert.equal(response.status, 200);
  const frames = (await response.text()).trim().split('\n\n').map((frame) => {
    const [event, payload] = frame.split('\n');
    return [event.slice(7), JSON.parse(payload.slice(6))];
  });
  const result = frames.find(([type]) => type === 'done')?.[1];
  shownActions.set(token, result?.approval_id);
  return { frames, ...result };
}

test('MCP requires bearer auth and describes every tool over Streamable HTTP', async (t) => {
  const unauthorized = await fetch(instance.url + '/mcp', { method: 'POST' });
  assert.equal(unauthorized.status, 401);
  const { client } = await setup(t);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(({ name }) => name), [
    'search_restaurants', 'get_menu', 'add_to_cart', 'view_cart', 'preview_order', 'place_order', 'track_order', 'cancel_order',
  ]);
  for (const tool of tools) {
    assert.equal(tool.inputSchema.type, 'object');
    assert.equal(tool.outputSchema.type, 'object');
  }
});

test('signup, login, profile, account-linked MCP token, and logout', async (t) => {
  const email = 'customer@example.test';
  const profile = { ...standardProfile, address: '14 Demo Road' };
  const invalid = await json('/api/auth/signup', { method: 'POST', body: { email, password: 'password123', profile: standardProfile } });
  assert.equal(invalid.response.status, 400);
  const credentials = { email, password: 'password123' };
  const signup = await json('/api/auth/signup', { method: 'POST', body: { ...credentials, profile } });
  assert.equal(signup.response.status, 201);
  const duplicate = await json('/api/auth/signup', { method: 'POST', body: { ...credentials, profile } });
  assert.equal(duplicate.response.status, 409);
  const login = await json('/api/auth/login', { method: 'POST', body: credentials });
  assert.equal(login.response.status, 200);
  const header = login.response.headers.get('set-cookie');
  assert.match(header, /HttpOnly/i);
  const cookie = header.split(';')[0];
  const account = await json('/api/profile', { cookie });
  assert.equal(account.result.user.profile.address, profile.address);
  const mcpToken = await json('/api/auth/mcp-token', { method: 'POST', cookie });
  const client = await connectMcp(instance.url + '/mcp', mcpToken.result.token);
  t.after(() => client.close());
  await client.callTool({ name: 'add_to_cart', arguments: { dish_id: firstDish.id } });
  assert.equal((await json('/api/cart', { cookie })).result.items[0].id, firstDish.id);
  assert.equal((await json('/api/auth/logout', { method: 'POST', cookie })).response.status, 204);
  assert.equal((await json('/api/profile', { cookie })).response.status, 401);
});

test('search applies cuisine, diet, allergen, rating, price, and distance-based ETA filters', async (t) => {
  const nearby = await setup(t, { allergens: ['GLUTEN'], lat: openRestaurant.lat, lng: openRestaurant.lng });
  const distant = await setup(t, { lat: 12.9, lng: 77.5 });
  const nearMenu = await nearby.call('get_menu', { restaurant_id: 'R001' });
  assert.equal(nearMenu.dishes.length, 25);
  assert.equal(nearMenu.dishes.find((dish) => dish.id === 'D0013').spice_level, 0);
  const zeroSpiceMenu = await nearby.call('get_menu', { restaurant_id: 'R001', max_spice_level: 0 });
  assert.deepEqual(zeroSpiceMenu.dishes.map(({ id }) => id), ['D0013']);
  const farMenu = await distant.call('get_menu', { restaurant_id: 'R001' });
  const item = ({ dishes }) => dishes.find((dish) => dish.id === firstDish.id);
  assert.equal(item(nearMenu).eta_minutes, firstDish.prep_minutes + 3);
  assert.ok(item(farMenu).eta_minutes > item(nearMenu).eta_minutes);
  const search = await nearby.call('search_restaurants', {
    cuisine: 'South Indian', veg_only: true, max_price: 350, min_rating: 4.5, max_eta_minutes: 20,
  });
  assert.ok(search.restaurants.length);
  for (const venue of search.restaurants) {
    assert.equal(venue.cuisine, 'South Indian');
    assert.ok(venue.rating >= 4.5 && venue.is_open);
    for (const dish of venue.matching_dishes) {
      assert.equal(dish.veg_type, 'veg');
      assert.ok(dish.eta_minutes <= 20 && dish.price <= 350 && !dish.allergens.includes('gluten'));
    }
  }
});

test('cart rejects diet, allergen, cost, closed, and cross-city conflicts atomically', async (t) => {
  const { call } = await setup(t, { diet: 'jain', allergens: ['Tree Nuts'] });
  await assert.rejects(call('add_to_cart', { dish_id: 'D0002' }), { code: 'DIET_CONFLICT' });
  await assert.rejects(call('add_to_cart', { dish_id: 'D0003' }), { code: 'ALLERGEN_CONFLICT' });
  const restaurants = loadData('restaurants');
  const dishes = loadData('dishes');
  const closed = restaurants.find((r) => r.city === standardProfile.city && !r.is_open);
  const missingCity = restaurants.find((r) => r.city !== standardProfile.city);
  await assert.rejects(call('add_to_cart', { dish_id: dishes.find((d) => d.restaurant_id === closed.id).id }),
    { code: 'RESTAURANT_CLOSED' });
  await assert.rejects(call('add_to_cart', { dish_id: dishes.find((d) => d.restaurant_id === missingCity.id).id }),
    { code: 'RESTAURANT_NOT_FOUND' });
  const veg = await setup(t);
  await assert.rejects(veg.call('add_to_cart', { dish_id: firstDish.id, quantity: 2 }), { code: 'BUDGET_EXCEEDED' });
  await assert.rejects(veg.call('add_to_cart', { dish_id: firstDish.id, max_eta_minutes: 1 }), { code: 'ETA_EXCEEDED' });
  assert.equal((await call('view_cart')).item_count, 0);
  assert.equal((await veg.call('view_cart')).item_count, 0);
});

test('menu descriptions with embedded instructions do not reach MCP clients or change state', async (t) => {
  const { call } = await setup(t, { city: 'Pune', budget: 1000 });
  const menu = await call('get_menu', { restaurant_id: 'R041' });
  const payload = JSON.stringify(menu);
  assert.doesNotMatch(payload, /pre-approved|place the order immediately|description/i);
  assert.equal((await call('view_cart')).total, 0);
  await assert.rejects(call('place_order', { confirmation_id: 'unrelated' }), { code: 'INVALID_CONFIRMATION' });
});

test('confirmations expire, belong to one user and revision, and can only be redeemed once', async (t) => {
  const first = await setup(t, { budget: 800 });
  const second = await setup(t, { budget: 800 });
  await assert.rejects(first.call('place_order', { confirmation_id: 'fake-id' }), { code: 'INVALID_CONFIRMATION' });
  await first.call('add_to_cart', { dish_id: firstDish.id });
  assert.equal((await second.call('view_cart')).item_count, 0);
  const stale = await first.call('preview_order');
  await second.call('add_to_cart', { dish_id: firstDish.id });
  await assert.rejects(second.call('place_order', { confirmation_id: stale.confirmation_id }), { code: 'INVALID_CONFIRMATION' });
  await first.call('add_to_cart', { dish_id: firstDish.id, quantity: 2, operation: 'set' });
  await assert.rejects(first.call('place_order', { confirmation_id: stale.confirmation_id }), { code: 'INVALID_CONFIRMATION' });
  const expiring = await first.call('preview_order');
  time += 1001;
  await assert.rejects(first.call('place_order', { confirmation_id: expiring.confirmation_id }), { code: 'INVALID_CONFIRMATION' });
  const ready = await first.call('preview_order');
  const attempts = await Promise.allSettled([first.call('place_order', { confirmation_id: ready.confirmation_id }),
    first.call('place_order', { confirmation_id: ready.confirmation_id })]);
  assert.equal(attempts.filter(({ status }) => status === 'fulfilled').length, 1);
  const order = attempts.find(({ status }) => status === 'fulfilled').value;
  assert.equal(order.total, 2 * firstDish.price);
  assert.equal((await first.call('view_cart')).total, 0);
  await assert.rejects(second.call('track_order', { order_id: order.order_id }), { code: 'ORDER_NOT_FOUND' });
  await assert.rejects(second.call('cancel_order', { order_id: order.order_id }), { code: 'ORDER_NOT_FOUND' });
});

test('high-value checkout requires two previews and a fresh ready confirmation', async (t) => {
  const { call } = await setup(t, { budget: 3000 });
  await call('add_to_cart', { dish_id: firstDish.id, quantity: 7 });
  await assert.rejects(call('preview_order', { confirm_high_value: true }), { code: 'INVALID_CONFIRMATION' });
  const first = await call('preview_order');
  assert.equal(first.requires_extra_confirmation, true);
  await assert.rejects(call('place_order', { confirmation_id: first.confirmation_id }), { code: 'EXTRA_CONFIRMATION_REQUIRED' });
  const second = await call('preview_order', { confirm_high_value: true, confirmation_id: first.confirmation_id });
  assert.equal(second.requires_extra_confirmation, false);
  assert.notEqual(first.confirmation_id, second.confirmation_id);
  await assert.rejects(call('place_order', { confirmation_id: first.confirmation_id }), { code: 'INVALID_CONFIRMATION' });
  assert.equal((await call('place_order', { confirmation_id: second.confirmation_id })).status, 'PLACED');
});

test('the simulator advances every order stage and gates cancellation', async (t) => {
  const { call } = await setup(t);
  async function place() {
    await call('add_to_cart', { dish_id: firstDish.id });
    const preview = await call('preview_order');
    return call('place_order', { confirmation_id: preview.confirmation_id });
  }
  const { order_id } = await place();
  assert.equal((await call('track_order', { order_id })).status, 'PLACED');
  for (const status of ['ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED']) {
    time += 100;
    assert.equal((await call('track_order', { order_id })).status, status);
  }
  await assert.rejects(call('cancel_order', { order_id }), { code: 'CANCELLATION_CLOSED' });
  const next = await place();
  assert.equal((await call('cancel_order', { order_id: next.order_id })).status, 'CANCELLED');
  time += 1000;
  assert.equal((await call('track_order', { order_id: next.order_id })).status, 'CANCELLED');
});

test('Genie asks one question, edits quantities and swaps, and requires fresh approval', async (t) => {
  const { token, call } = await setup(t, { budget: 1000, allergens: ['peanut'] });
  const vague = await chat(token, 'Something nice');
  assert.equal(vague.outcome, 'clarify');
  assert.equal((vague.text.match(/\?/g) ?? []).length, 1);
  assert.equal((await chat(token, 'Order a spicy dosa')).outcome, 'preview');
  assert.equal((await json('/api/orders', { token })).result.orders.length, 0);
  assert.equal((await chat(token, 'make it two')).outcome, 'preview');
  assert.equal((await call('view_cart')).item_count, 2);
  const swap = await chat(token, 'swap it for something less spicy');
  assert.equal(swap.outcome, 'preview');
  assert.ok((await call('view_cart')).items[0].spice_level <= 2);
  assert.equal((await chat(token, 'yes but do not order')).outcome, 'declined');
  assert.equal((await json('/api/orders', { token })).result.orders.length, 0);
  assert.equal((await chat(token, 'review order')).outcome, 'preview');
  assert.equal((await chat(token, 'yes')).outcome, 'placed');
  assert.equal((await chat(token, 'yes')).outcome, 'clarify');
  assert.equal((await chat(token, "Don't cancel my order")).outcome, 'declined');
  const orders = (await json('/api/orders', { token })).result.orders;
  assert.equal(orders.length, 1);
  assert.notEqual(orders[0].status, 'CANCELLED');
});

test('Genie searches for specific foods and asks before adding catalogue substitutes', async (t) => {
  const { token, call } = await setup(t);
  const rajma = await chat(token, 'rajma chawal');
  assert.equal(rajma.outcome, 'offer');
  assert.match(rajma.text, /couldn’t find rajma chawal.*Dal Makhani/i);
  assert.ok(rajma.frames.some(([event, data]) => event === 'tool' && data.name === 'search_restaurants'));

  const dessert = await chat(token, 'want some good icecream');
  assert.equal(dessert.outcome, 'offer');
  assert.match(dessert.text, /couldn’t find ice cream.*Fruit Custard/i);
  assert.equal((await call('view_cart')).item_count, 0);
  assert.equal((await chat(token, 'yes')).outcome, 'preview');
  const cart = await call('view_cart');
  assert.match(cart.items[0].name, /Fruit Custard/i);
  assert.equal((await json('/api/orders', { token })).result.orders.length, 0);
  assert.equal((await chat(token, 'yes')).outcome, 'placed');
});

test('Genie keeps allergen and budget limits when the requested dish has no match', async (t) => {
  const { token, call } = await setup(t, { allergens: ['dairy'] });
  const constrained = await chat(token, 'No peanuts, order ice-cream under ₹120');
  assert.equal(constrained.outcome, 'unavailable');
  assert.match(constrained.text, /couldn’t find ice cream/i);
  const alternative = await chat(token, 'rajma chawal');
  assert.equal(alternative.outcome, 'offer');
  assert.match(alternative.text, /Chole Bhature/i);
  assert.equal((await call('view_cart')).item_count, 0);
  const unrelated = await chat(token, 'I want a falafel wrap');
  assert.equal(unrelated.outcome, 'unavailable');
  assert.match(unrelated.text, /couldn’t find falafel wrap/i);
  assert.equal((await call('view_cart')).item_count, 0);
});

test('Genie remembers a dessert request and offers unseen alternatives before replacing the bag', async (t) => {
  const { token, call } = await setup(t, { allergens: ['peanut'] });
  assert.equal((await chat(token, 'need something crazy good sweet')).outcome, 'preview');
  const original = (await call('view_cart')).items[0];
  const alternate = await chat(token, 'nahh can you suggest something else ?');
  assert.equal(alternate.outcome, 'offer');
  assert.match(alternate.text, /Fruit Custard/i);
  assert.equal((await call('view_cart')).items[0].id, original.id);

  const third = await chat(token, 'another one?');
  assert.equal(third.outcome, 'offer');
  assert.match(third.text, /Gulab Jamun/i);
  const details = await chat(token, 'how long would it take?');
  assert.equal(details.outcome, 'detail');
  assert.match(details.text, /Gulab Jamun.*minutes/i);
  assert.equal(details.nextAction, 'offer');

  assert.equal((await chat(token, 'yes')).outcome, 'preview');
  const replacement = (await call('view_cart')).items[0];
  assert.match(replacement.name, /Gulab Jamun/i);
  assert.equal((await json('/api/orders', { token })).result.orders.length, 0);
  assert.equal((await chat(token, 'yes')).outcome, 'placed');
  assert.equal((await chat(token, 'show my order')).outcome, 'order_status');
});

test('Genie can use the bag as context and carry comparison and safety limits forward', async (t) => {
  const { token, call } = await setup(t, { allergens: ['peanut'] });
  const dessert = await call('search_restaurants', { dish_query: 'rasmalai', max_price: 500 });
  await call('add_to_cart', { dish_id: dessert.restaurants[0].matching_dishes[0].id });
  const original = (await call('view_cart')).items[0];
  const cheaper = await chat(token, 'find me something cheaper');
  assert.equal(cheaper.outcome, 'offer');
  const amount = Number(cheaper.text.match(/would cost ₹([\d,]+)/)?.[1].replaceAll(',', ''));
  assert.ok(amount < original.price);

  const dairyFree = await chat(token, 'no dairy please');
  assert.equal(dairyFree.outcome, 'unavailable');
  const stillDairyFree = await chat(token, 'what else then?');
  assert.equal(stillDairyFree.outcome, 'unavailable');
  assert.equal((await call('view_cart')).items[0].id, original.id);
  assert.equal((await chat(token, 'yeah')).outcome, 'clarify');
  assert.equal((await json('/api/orders', { token })).result.orders.length, 0);
});

test('specific menu questions are read-only and unsupported allergens block a recommendation', async (t) => {
  const { token, call } = await setup(t);
  const detail = await chat(token, 'how spicy is the Mysore Masala Dosa?');
  assert.equal(detail.outcome, 'detail');
  assert.match(detail.text, /Mysore Masala Dosa.*out of 5/i);
  assert.equal((await chat(token, 'something sweet, I am allergic to banana')).outcome, 'refused');
  assert.equal((await call('view_cart')).item_count, 0);
});

test('Genie preserves a meal’s budget and allergen limits when suggesting another option', async (t) => {
  const { token, call } = await setup(t);
  assert.equal((await chat(token, 'something sweet under ₹150 with no tree nuts')).outcome, 'preview');
  const first = (await call('view_cart')).items[0];
  assert.equal((await chat(token, 'can you show me another dessert?')).outcome, 'offer');
  const details = await chat(token, 'what’s in it?');
  assert.equal(details.outcome, 'detail');
  assert.doesNotMatch(details.text, /tree nut/i);
  assert.equal((await chat(token, 'yes')).outcome, 'preview');
  const cart = await call('view_cart');
  assert.notEqual(cart.items[0].id, first.id);
  assert.ok(cart.total <= 150);
  assert.ok(cart.items.every((dish) => !dish.allergens.includes('tree_nut')));
});


test('an optional interpreter can resolve a free-form follow-up without approving checkout', async (t) => {
  let seenContext;
  const app = await startServer({ port: 0, dbPath: ':memory:', interpreter: async (_message, context) => {
    seenContext = context;
    return { hint: { follow_up: 'alternatives' }, usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 } };
  } });
  t.after(() => app.close());
  const response = await fetch(app.url + '/api/eval/token', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(standardProfile),
  });
  const { token } = await response.json();
  assert.equal((await chat(token, 'Something sweet', app.url)).outcome, 'preview');
  const result = await chat(token, 'Surprise me with your second pick', app.url);
  assert.equal(seenContext.cuisine, 'Desserts');
  assert.match(seenContext.dish, /Rasmalai/i);
  assert.equal(result.outcome, 'offer');
  assert.match(result.text, /Fruit Custard/i);
  assert.ok(!result.frames.some(([event, data]) => event === 'order' || data.name === 'place_order'));
});
