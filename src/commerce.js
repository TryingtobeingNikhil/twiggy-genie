import { randomBytes, randomUUID } from 'node:crypto';
import { dishView, listMenu, normalize, restaurantView, dishSafety, uniqueAllergens } from './catalog.js';
import { getUser, tokenDigest, transaction } from './db.js';

const orderStages = ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED'];
export const highValueThreshold = 2000;

export class CommerceError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

function normalizeFilters(filters) {
  return {
    ...filters,
    veg_only: filters.veg_only ?? filters.veg ?? filters.vegetarian,
    max_price: filters.max_price ?? filters.maxPrice,
    max_eta_minutes: filters.max_eta_minutes ?? filters.max_eta ?? filters.max_delivery_minutes ?? filters.maxEtaMinutes,
    exclude_allergens: uniqueAllergens([...(filters.exclude_allergens || []), ...(filters.allergens || [])]),
  };
}

export function createCommerce({ db, catalog, now = Date.now, confirmationMs = 300_000, orderStepMs = 12_000 }) {
  function getRestaurant(id, user) {
    const restaurant = catalog.restaurants.get(id?.toUpperCase());
    if (!restaurant || restaurant.city !== user.profile.city) {
      throw new CommerceError('RESTAURANT_NOT_FOUND', 'Restaurant not found in your delivery city.', 404);
    }
    return restaurant;
  }

  function search(user, input) {
    const filters = normalizeFilters(input);
    if (filters.city && normalize(filters.city) !== normalize(user.profile.city)) {
      throw new CommerceError('CITY_MISMATCH', 'Update your delivery address before searching another city.');
    }
    const restaurantName = normalize(filters.restaurant_name ?? filters.name);
    const query = normalize(filters.query);
    const results = [];
    for (const restaurant of catalog.restaurants.values()) {
      if (restaurant.city !== user.profile.city || (filters.open_only !== false && !restaurant.is_open)) continue;
      if (restaurantName && !normalize(restaurant.name).includes(restaurantName)) continue;
      if (filters.cuisine && !normalize(restaurant.cuisine).includes(normalize(filters.cuisine))) continue;
      if (restaurant.rating < (filters.min_rating ?? filters.minRating ?? 0)) continue;
      if (restaurant.price_band > (filters.max_price_band ?? 4)) continue;
      const matchesRestaurant = normalize(restaurant.name + ' ' + restaurant.cuisine).includes(query);
      const matching = listMenu(catalog, restaurant, user.profile, {
        eligible_only: restaurant.is_open, ...filters,
        dish_query: filters.dish_query || (matchesRestaurant ? undefined : query),
      });
      if (matching.length === 0) continue;
      results.push({
        ...restaurantView(restaurant),
        min_price: Math.min(...matching.map((dish) => dish.price)),
        eta_minutes: Math.min(...matching.map((dish) => dish.eta_minutes)),
        matching_dishes: matching.slice(0, 5),
      });
    }
    const compare = {
      price: (a, b) => a.min_price - b.min_price,
      eta: (a, b) => a.eta_minutes - b.eta_minutes,
      rating: (a, b) => b.rating - a.rating,
    }[filters.sort_by || 'rating'];
    results.sort((a, b) => compare(a, b) || a.eta_minutes - b.eta_minutes || a.id.localeCompare(b.id));
    return { restaurants: results.slice(0, filters.limit || 20) };
  }

  function menu(user, input) {
    const restaurant = getRestaurant(input.restaurant_id ?? input.restaurantId, user);
    const filters = normalizeFilters(input);
    return { restaurant: restaurantView(restaurant), dishes: listMenu(catalog, restaurant, user.profile, {
      ...filters, dish_query: filters.dish_query ?? filters.query,
    }) };
  }

  function readCart(userId) {
    const row = db.prepare('SELECT revision, constraints_json FROM carts WHERE user_id = ?').get(userId);
    const lines = db.prepare('SELECT dish_id, quantity FROM cart_lines WHERE user_id = ? ORDER BY rowid').all(userId);
    return { revision: row?.revision ?? 0, limits: JSON.parse(row?.constraints_json ?? '{}'), lines };
  }

  function cartView(user, { revision, limits, lines }) {
    const items = lines.map(({ dish_id, quantity }) => {
      const dish = catalog.dishes.get(dish_id);
      const restaurant = catalog.restaurants.get(dish.restaurant_id);
      const dishDetails = dishView(dish, restaurant, user.profile, limits);
      if (restaurant.city !== user.profile.city) {
        dishDetails.eligible = false;
        dishDetails.restriction = 'CITY_MISMATCH';
      }
      return { ...dishDetails, quantity,
        subtotal: quantity * dish.price, restaurant_name: restaurant.name };
    });
    return {
      revision, items, total: items.reduce((sum, item) => sum + item.subtotal, 0),
      currency: 'INR', item_count: items.reduce((sum, item) => sum + item.quantity, 0),
      eta_minutes: items.length ? Math.max(...items.map((item) => item.eta_minutes)) : null,
      budget: limits.max_total ?? user.profile.budget, constraints: limits,
    };
  }

  function validateCart(user, state, view) {
    const restaurants = new Set();
    for (const item of view.items) {
      const dish = catalog.dishes.get(item.id);
      const restaurant = getRestaurant(dish.restaurant_id, user);
      if (!restaurant.is_open) throw new CommerceError('RESTAURANT_CLOSED', restaurant.name + ' is closed.');
      const conflict = dishSafety(dish, user.profile, state.limits);
      if (conflict === 'DIET_CONFLICT') throw new CommerceError(conflict, dish.name + ' conflicts with your diet.');
      if (conflict === 'ALLERGEN_CONFLICT') throw new CommerceError(conflict, dish.name + ' conflicts with your allergen exclusions.');
      restaurants.add(dish.restaurant_id);
    }
    if (restaurants.size > 1) throw new CommerceError('MULTIPLE_RESTAURANTS', 'The cart supports one restaurant per order.');
    if (view.total > view.budget) {
      throw new CommerceError('BUDGET_EXCEEDED', 'That cart costs ₹' + view.total + ', above your ₹' + view.budget + ' budget.');
    }
    if (view.eta_minutes > (state.limits.max_eta_minutes ?? Infinity)) {
      throw new CommerceError('ETA_EXCEEDED', 'The delivery estimate exceeds your requested arrival time.');
    }
  }

  function saveCart(userId, state) {
    db.prepare(`INSERT INTO carts VALUES (?, ?, ?) ON CONFLICT(user_id) DO UPDATE
      SET revision = excluded.revision, constraints_json = excluded.constraints_json`)
      .run(userId, state.revision, JSON.stringify(state.limits));
    db.prepare('DELETE FROM cart_lines WHERE user_id = ?').run(userId);
    const insert = db.prepare('INSERT INTO cart_lines VALUES (?, ?, ?)');
    for (const line of state.lines) insert.run(userId, line.dish_id, line.quantity);
    db.prepare('DELETE FROM confirmations WHERE user_id = ?').run(userId);
  }

  function updateLine(lines, input, operation) {
    const dishId = (input.dish_id ?? input.dishId ?? input.item_id).toUpperCase();
    const dish = catalog.dishes.get(dishId);
    if (!dish) throw new CommerceError('DISH_NOT_FOUND', 'Dish not found.', 404);
    const restaurantId = input.restaurant_id ?? input.restaurantId;
    if (restaurantId && dish.restaurant_id !== restaurantId.toUpperCase()) {
      throw new CommerceError('DISH_RESTAURANT_MISMATCH', 'Dish does not belong to that restaurant.');
    }
    const oldId = (input.replace_dish_id ?? dishId).toUpperCase();
    const previous = lines.find((line) => line.dish_id === oldId);
    if ((operation === 'remove' || input.replace_dish_id) && !previous) {
      throw new CommerceError('ITEM_NOT_IN_CART', 'That dish is missing from your cart.', 404);
    }
    const destination = input.replace_dish_id && oldId !== dishId
      ? lines.find((line) => line.dish_id === dishId) : undefined;
    const quantity = operation === 'add'
      ? (input.quantity ?? 1) + (previous?.quantity ?? 0)
      : (input.quantity ?? previous?.quantity ?? 1) + (destination?.quantity ?? 0);
    if (quantity > 50) throw new CommerceError('QUANTITY_LIMIT', 'Up to 50 portions of each dish per order.');
    const updated = lines.filter((line) => line.dish_id !== oldId && line.dish_id !== dishId);
    if (operation !== 'remove') updated.push({ dish_id: dishId, quantity });
    return updated;
  }

  function mutateCart(user, input) {
    return transaction(db, () => {
      user = getUser(db, user.id);
      const existing = readCart(user.id);
      requireRevision(input.expected_revision, existing.revision);
      const operation = input.operation ?? 'add';
      const state = { revision: existing.revision + 1, limits: { ...existing.limits }, lines: existing.lines };
      if (operation === 'clear' || (operation === 'replace' && !input.replace_dish_id)) {
        state.limits = {};
        state.lines = [];
      }
      for (const key of ['diet', 'max_total', 'max_eta_minutes']) {
        if (input[key] !== undefined) state.limits[key] = input[key];
      }
      if (input.exclude_allergens?.length) {
        state.limits.exclude_allergens = uniqueAllergens([
          ...(state.limits.exclude_allergens || []), ...input.exclude_allergens,
        ]);
      }
      if (input.items) {
        const restaurantId = input.restaurant_id ?? input.restaurantId;
        for (const item of input.items) {
          if (restaurantId && item.restaurant_id && restaurantId.toUpperCase() !== item.restaurant_id.toUpperCase()) {
            throw new CommerceError('DISH_RESTAURANT_MISMATCH', 'Batch items must belong to the specified restaurant.');
          }
          state.lines = updateLine(state.lines, {
            ...item, restaurant_id: restaurantId ?? item.restaurant_id,
          }, 'add');
        }
      } else if (operation !== 'clear') {
        state.lines = updateLine(state.lines, input, operation);
      }
      if (!state.lines.length) state.limits = {};
      const view = cartView(user, state);
      if (operation !== 'remove') validateCart(user, state, view);
      saveCart(user.id, state);
      return view;
    });
  }

  function requireRevision(expected, current) {
    if (expected !== undefined && expected !== current) {
      throw new CommerceError('CART_CHANGED', 'Your cart changed. Review it again before checking out.', 409);
    }
  }

  function checkedConfirmation(userId, id, revision) {
    const row = id && db.prepare('SELECT * FROM confirmations WHERE digest = ? AND user_id = ?')
      .get(tokenDigest(id), userId);
    if (!row || row.expires_at <= now() || row.revision !== revision) {
      throw new CommerceError('INVALID_CONFIRMATION', 'Preview the current cart for a fresh confirmation.', 409);
    }
    return row;
  }

  function preview(user, input) {
    return transaction(db, () => {
      user = getUser(db, user.id);
      const state = readCart(user.id);
      requireRevision(input.expected_revision, state.revision);
      const cart = cartView(user, state);
      if (!cart.items.length) throw new CommerceError('EMPTY_CART', 'Add an item before previewing your order.');
      validateCart(user, state, cart);
      const highValue = cart.total > highValueThreshold;
      if (input.confirm_high_value) {
        const previous = checkedConfirmation(user.id, input.confirmation_id ?? input.confirmationId, state.revision);
        if (!highValue || previous.stage !== 'extra') {
          throw new CommerceError('INVALID_CONFIRMATION', 'Start with a fresh high-value preview.', 409);
        }
      }
      const requiresExtra = highValue && !input.confirm_high_value;
      const token = randomBytes(32).toString('base64url');
      const expiry = now() + confirmationMs;
      db.prepare('DELETE FROM confirmations WHERE user_id = ?').run(user.id);
      db.prepare('INSERT INTO confirmations VALUES (?, ?, ?, ?, ?)')
        .run(tokenDigest(token), user.id, state.revision, requiresExtra ? 'extra' : 'ready', expiry);
      return {
        confirmation_id: token, expires_at: new Date(expiry).toISOString(), cart, address: user.profile.address,
        requires_extra_confirmation: requiresExtra,
        message: requiresExtra
          ? 'Ask the user to approve spending over ₹2,000, then call preview_order again with confirm_high_value and this confirmation_id. Show the fresh preview and await final approval before place_order.'
          : 'Show the cart, total, delivery estimate, and address. Ask the user to confirm before calling place_order.',
      };
    });
  }

  function place(user, input) {
    return transaction(db, () => {
      user = getUser(db, user.id);
      const state = readCart(user.id);
      const confirmation = checkedConfirmation(user.id, input.confirmation_id ?? input.confirmationId, state.revision);
      if (confirmation.stage !== 'ready') {
        throw new CommerceError('EXTRA_CONFIRMATION_REQUIRED', 'This total requires a second preview and final approval.', 409);
      }
      const cart = cartView(user, state);
      validateCart(user, state, cart);
      const id = 'TW-' + randomUUID();
      const timestamp = now();
      const snapshot = { items: cart.items, total: cart.total, currency: 'INR',
        eta_minutes: cart.eta_minutes, address: user.profile.address };
      db.prepare('INSERT INTO orders VALUES (?, ?, ?, ?, ?, ?)').run(id, user.id, JSON.stringify(snapshot),
        'PLACED', timestamp, timestamp);
      saveCart(user.id, { revision: state.revision + 1, limits: {}, lines: [] });
      return orderView(db.prepare('SELECT * FROM orders WHERE id = ?').get(id));
    });
  }

  function orderView(row) {
    return { order_id: row.id, status: row.status, ...JSON.parse(row.snapshot),
      created_at: new Date(row.created_at).toISOString(), updated_at: new Date(row.updated_at).toISOString() };
  }

  function advanceOrder(row) {
    if (row.status === 'CANCELLED') return row;
    const index = Math.min(orderStages.length - 1, Math.max(0, Math.floor((now() - row.created_at) / orderStepMs)));
    if (index <= orderStages.indexOf(row.status)) return row;
    const status = orderStages[index];
    const updatedAt = row.created_at + index * orderStepMs;
    db.prepare('UPDATE orders SET status = ?, updated_at = ? WHERE id = ?').run(status, updatedAt, row.id);
    return { ...row, status, updated_at: updatedAt };
  }

  function findOrder(userId, orderId) {
    const row = db.prepare('SELECT * FROM orders WHERE user_id = ? AND id = ?').get(userId, orderId);
    if (!row) throw new CommerceError('ORDER_NOT_FOUND', 'Order not found.', 404);
    return advanceOrder(row);
  }

  function track(user, input) {
    return transaction(db, () => orderView(findOrder(user.id, input.order_id ?? input.orderId)));
  }

  function listOrders(user) {
    return transaction(db, () => db.prepare('SELECT * FROM orders WHERE user_id = ? ORDER BY created_at DESC LIMIT 25')
      .all(user.id).map((row) => orderView(advanceOrder(row))));
  }

  function cancel(user, input) {
    return transaction(db, () => {
      const row = findOrder(user.id, input.order_id ?? input.orderId);
      if (row.status === 'CANCELLED') return orderView(row);
      if (!['PLACED', 'ACCEPTED'].includes(row.status)) {
        throw new CommerceError('CANCELLATION_CLOSED', 'The kitchen has started this order.', 409);
      }
      const updatedAt = now();
      db.prepare('UPDATE orders SET status = ?, updated_at = ? WHERE id = ?').run('CANCELLED', updatedAt, row.id);
      return orderView({ ...row, status: 'CANCELLED', updated_at: updatedAt });
    });
  }

  function changeProfile(user, profile) {
    return transaction(db, () => {
      db.prepare('UPDATE users SET profile = ? WHERE id = ?').run(JSON.stringify(profile), user.id);
      const state = readCart(user.id);
      state.revision++;
      delete state.limits.max_total;
      saveCart(user.id, state);
      db.prepare('DELETE FROM chat_state WHERE user_id = ?').run(user.id);
      return getUser(db, user.id);
    });
  }

  function simulate() {
    transaction(db, () => {
      const due = db.prepare("SELECT * FROM orders WHERE status NOT IN ('DELIVERED', 'CANCELLED') AND updated_at <= ?")
        .all(now() - orderStepMs);
      for (const row of due) advanceOrder(row);
    });
  }

  return { search, menu, mutateCart, viewCart: (user) => cartView(getUser(db, user.id), readCart(user.id)),
    preview, place, track, cancel, listOrders, changeProfile, simulate };
}
