import { randomUUID } from 'node:crypto';
import { baseDishName, normalize } from './catalog.js';
import { CommerceError, highValueThreshold } from './commerce.js';
import { mealDetails, mealName, readFollowUp } from './conversation.js';
import { connectMcp, unpackToolResult } from './mcp.js';
import { dishSubstitutions, isYes, isNo, knownAllergenForDish } from './interpret.js';

const formatPrice = (value) => '₹' + Number(value).toLocaleString('en-IN');
const outcomes = (text, outcome, details = {}) => ({ text, outcome, ...details });
const names = (cart) => cart.items.map((item) => item.quantity + ' × ' + item.name).join(', ');
const pickLine = (cart, message, dishQuery, last) => {
  const text = normalize(message);
  if (!dishQuery && /\b(?:it|this|that|quantity)\b/.test(text)) {
    return cart.items.find((item) => item.id === last?.id) ?? (cart.items.length === 1 ? cart.items[0] : undefined);
  }
  if (!dishQuery && cart.items.length === 1) return cart.items[0];
  const exact = cart.items.filter((item) => normalize(item.name) === dishQuery);
  if (exact.length === 1) return exact[0];
  const matching = cart.items.filter((item) => normalize(baseDishName(item.name)).split(' ')
    .every((word) => new RegExp('\\b' + word + 's?\\b').test(dishQuery ?? text)));
  if (!matching.length && dishQuery) {
    const partial = cart.items.filter((item) => mealName(item).includes(dishQuery));
    return partial.length === 1 ? partial[0] : undefined;
  }
  return matching.length === 1 ? matching[0] : undefined;
};

const ordinals = ['first', 'second', 'third', 'fourth', 'fifth', 'sixth', 'seventh', 'eighth', 'ninth', 'tenth'];
function selectedIndex(message, choices) {
  const text = normalize(message).replace(/^(?:i (?:ll take|will take|want)|i d like|start with|go with|pick|choose|select|give me|let s (?:do|go with)|take) /, '')
    .replace(/^the /, '').replace(/ please$/, '');
  const number = text.match(/^(?:option |number )?(\d+)(?:st|nd|rd|th)?(?: one| option)?$/)?.[1];
  if (number) return Number(number) - 1;
  const ordinal = ordinals.indexOf(text.replace(/ (?:one|option)$/, ''));
  if (ordinal >= 0) return ordinal;
  return choices.findIndex((choice) => [normalize(choice.name), mealName(choice), choice.query]
    .filter(Boolean).some((name) => text === name || text === name + 's'));
}

function dishSummary(dish) {
  return dish.name + ' from ' + dish.restaurant_name + ' · ' + formatPrice(dish.price)
    + ' · about ' + dish.eta_minutes + ' min';
}

function fitMeal(matches, lines, budget) {
  const minimums = matches.map((items, index) =>
    Math.min(...items.map((dish) => dish.price * lines[index].quantity)));
  if (minimums.reduce((total, cost) => total + cost, 0) > budget) return undefined;
  return matches.map((items, index) => {
    const reserve = minimums.slice(index + 1).reduce((total, cost) => total + cost, 0);
    const quantity = lines[index].quantity;
    const dish = items.find((item) => item.price * quantity + reserve <= budget);
    budget -= dish.price * quantity;
    return dish;
  });
}

export function createAgent({ db, commerce, endpoint, interpret, interpreter }) {
  const readState = db.prepare('SELECT state FROM chat_state WHERE user_id = ?');
  const writeState = db.prepare(`INSERT INTO chat_state VALUES (?, ?) ON CONFLICT(user_id)
    DO UPDATE SET state = excluded.state`);

  return async ({ user, token, message, approvalId, emit }) => {
    const saved = JSON.parse(readState.get(user.id)?.state ?? '{}');
    let context = saved.context;
    const setState = (state) => writeState.run(user.id, JSON.stringify({ ...state, context }));
    let text = message.trim();
    let client;
    let toolCalls = 0;
    let usage = { inputTokens: 0, outputTokens: 0, costUsd: 0 };
    const currentAction = Boolean(saved.approvalId) && approvalId === saved.approvalId;

    function pending(pendingType, details) {
      const id = randomUUID();
      setState({ ...details, pending: pendingType, approvalId: id });
      return { approval_id: id };
    }

    function retainedAction() {
      const nextAction = { offer: 'offer', spend: 'spend', checkout: 'preview' }[saved.pending];
      return currentAction ? { nextAction, approval_id: saved.approvalId, replaces_bag: saved.replacesBag } : {};
    }

    async function call(name, input = {}) {
      const run = ++toolCalls;
      emit('tool', { run, name, status: 'running' });
      try {
        client ??= await connectMcp(endpoint(), token);
        const result = unpackToolResult(await client.callTool({ name, arguments: input }));
        emit('tool', { run, name, status: 'done' });
        if (name === 'add_to_cart') emit('cart', result);
        if (name === 'preview_order') {
          const { confirmation_id, ...publicPreview } = result;
          emit('cart', result.cart);
          emit('preview', publicPreview);
        }
        if (name === 'place_order') {
          emit('order', result);
          try { emit('cart', await call('view_cart')); } catch { /* The receipt is already committed. */ }
        }
        return result;
      } catch (error) {
        emit('tool', { run, name, status: 'error', code: error.code });
        throw error;
      }
    }

    async function preview(extra = {}) {
      const result = await call('preview_order', extra);
      const [item] = result.cart.items;
      if (result.cart.items.length === 1 && context?.last?.id === item.id) {
        context = { ...context, filters: { ...context.filters, ...result.cart.constraints,
          max_total: result.cart.budget, quantity: item.quantity } };
      } else {
        context = undefined;
      }
      const action = pending(result.requires_extra_confirmation ? 'spend' : 'checkout',
        { confirmation: result.confirmation_id });
      return result.requires_extra_confirmation
        ? outcomes('This is over ₹2,000. Do you approve this spend? I’ll ask once more before placing it.', 'spend', action)
        : outcomes('Shall I place the order?', 'preview', action);
    }

    async function findDishes(filters, restaurantName, restaurantId) {
      if (restaurantId) {
        const result = await call('get_menu', { ...filters, eligible_only: true, restaurant_id: restaurantId });
        return result.dishes.map((dish) => ({ ...dish, restaurant_name: result.restaurant.name, cuisine: result.restaurant.cuisine }));
      }
      const result = await call('search_restaurants', {
        ...filters, restaurant_name: restaurantName, eligible_only: true, limit: 20,
      });
      return result.restaurants.flatMap((restaurant) => restaurant.matching_dishes
        .map((dish) => ({ ...dish, restaurant_name: restaurant.name, cuisine: restaurant.cuisine })))
        .sort((a, b) => b.rating - a.rating || a.eta_minutes - b.eta_minutes || a.price - b.price);
    }

    function cartArgs(dish, quantity, filters, operation, replaceDishId) {
      return {
        dish_id: dish.id, restaurant_id: dish.restaurant_id, quantity, operation,
        replace_dish_id: replaceDishId, diet: filters.diet, exclude_allergens: filters.exclude_allergens,
        max_total: filters.max_total, max_eta_minutes: filters.max_eta_minutes,
      };
    }

    function remember(dish, search) {
      context = { ...search, last: dish, seen: [...new Set([...(search.seen ?? []), mealName(dish)])].slice(-20) };
    }

    async function stageChoice(choice) {
      const updated = await call('add_to_cart', choice.args);
      remember(choice.dish, choice.search);
      return preview({ expected_revision: updated.revision });
    }

    async function discovery(filters, search, intent) {
      if (intent.comparison) {
        if (intent.comparedDishes.length < 2) {
          return outcomes('Which two dishes would you like to compare?', 'clarify');
        }
        const summaries = await Promise.all(intent.comparedDishes.slice(0, 10).map(async (query) => {
          const [dish] = await findDishes({ ...filters, quantity: 1, dish_query: query }, search.restaurantName, search.restaurantId);
          return dish ? dishSummary(dish) : 'I couldn’t find an eligible ' + query + ' listing within those limits';
        }));
        return outcomes(summaries.join('\n'), 'comparison');
      }
      const count = intent.optionsCount;
      if (!count) return undefined;
      if (count < 1 || count > 10) return outcomes('How many options would you like to see, up to ten?', 'clarify');
      const matches = await findDishes(filters, search.restaurantName, search.restaurantId);
      const unique = new Map();
      for (const dish of matches) {
        if (!unique.has(mealName(dish))) unique.set(mealName(dish), dish);
      }
      if (unique.size < count && !search.restaurantId) {
        for (const restaurantId of new Set(matches.map((dish) => dish.restaurant_id))) {
          const menu = await findDishes(filters, undefined, restaurantId);
          for (const dish of menu) {
            if (!unique.has(mealName(dish))) unique.set(mealName(dish), dish);
          }
          if (unique.size >= count) break;
        }
      }
      const options = [...unique.values()].slice(0, count);
      if (!options.length) {
        return outcomes('I couldn’t find any ' + (filters.dish_query ?? filters.cuisine?.toLowerCase() ?? 'matching dishes')
          + ' within those limits in ' + user.profile.city + '. Which preference would you like to change?', 'unavailable');
      }
      const cart = await call('view_cart');
      const choices = options.map((dish) => ({
        dish, search, args: { ...cartArgs(dish, filters.quantity, filters, 'replace'), expected_revision: cart.revision },
      }));
      context = { ...search, last: options[0], seen: options.map(mealName) };
      const action = pending('options', { choices });
      const intro = options.length < count ? 'I found ' + options.length + ' within those limits.\n' : '';
      const question = cart.item_count ? 'Which option would you like to replace your bag with?'
        : 'Which option would you like to add to your bag?';
      return outcomes(intro + options.map((dish, index) => (index + 1) + '. ' + dishSummary(dish)).join('\n')
        + '\n' + question, 'options', { ...action, options });
    }

    async function multiItem(intent, filters, search, cart) {
      const { lines } = intent;
      if (lines.length > 10 || lines.some((line) => line.quantity < 1 || line.quantity > 50)) {
        return outcomes('Choose up to ten dishes with 1 to 50 portions each. Which portions would you like?', 'clarify');
      }
      const unknown = lines.find((line) => !line.query);
      if (unknown) {
        return outcomes('I couldn’t identify “' + unknown.label + '” in the catalogue. What dish did you mean?', 'clarify');
      }
      const lineFilters = lines.map((line) => ({ ...filters, dish_query: line.query, quantity: line.quantity }));
      const labels = lines.map((line) => line.quantity + ' × ' + line.label);
      // Use availability to find common venues before applying the combined budget.
      const matches = await Promise.all(lineFilters.map((filter) =>
        findDishes({ ...filter, max_total: undefined }, search.restaurantName, search.restaurantId)));
      const unavailable = matches.findIndex((items) => !items.length);
      if (unavailable >= 0) {
        return outcomes('Each order needs one restaurant. I couldn’t find ' + lines[unavailable].label
          + ' within your limits' + (search.restaurantId || search.restaurantName ? ' at that restaurant' : '')
          + '. Which dish would you like to use in its place?', 'unavailable');
      }
      const venueIds = [...new Set(matches[0].map((dish) => dish.restaurant_id))]
        .filter((id) => matches.every((items) => items.some((dish) => dish.restaurant_id === id)));
      const constraints = {
        diet: filters.diet, exclude_allergens: filters.exclude_allergens,
        max_eta_minutes: filters.max_eta_minutes, max_total: intent.maxTotal ?? intent.currentCart?.constraints.max_total,
      };
      const operation = intent.currentCart ? 'add' : 'replace';
      if (!venueIds.length) {
        const choices = [];
        const outsideBudget = [];
        for (const [index, line] of lines.entries()) {
          let dish = matches[index].find((candidate) => candidate.price * line.quantity <= filters.max_total);
          if (!dish) [dish] = await findDishes(lineFilters[index], search.restaurantName, search.restaurantId);
          if (!dish) {
            outsideBudget.push(labels[index]);
            continue;
          }
          choices.push({ dish, query: line.query, search: { ...search, filters: lineFilters[index] },
            args: { ...cartArgs(dish, line.quantity, constraints, operation), expected_revision: cart.revision } });
        }
        const reason = 'Each order needs one restaurant, and I couldn’t find one that serves ' + labels.join(' and ') + '.'
          + (outsideBudget.length ? ' ' + outsideBudget.join(' and ') + ' also exceed the ' + formatPrice(filters.max_total)
            + ' remaining budget at those quantities.' : '');
        if (!choices.length) return outcomes(reason + ' Which quantity or budget would you like to change?', 'clarify');
        const action = pending('partial', { choices });
        const question = choices.length === 1 ? 'Would you like to ' + (cart.item_count && operation === 'replace'
          ? 'replace your bag with the ' : 'start with the ') + choices[0].query + '?'
          : cart.item_count && operation === 'replace' ? 'Which item should I replace your bag with?'
          : 'Which item should I start with?';
        return outcomes(reason + ' ' + question, 'clarify', action);
      }
      let selected;
      for (const restaurantId of venueIds) {
        let venueMatches = matches.map((items) => items.filter((dish) => dish.restaurant_id === restaurantId));
        selected = fitMeal(venueMatches, lines, filters.max_total);
        if (!selected && !search.restaurantId) {
          venueMatches = await Promise.all(lineFilters.map((filter) => findDishes(filter, undefined, restaurantId)));
          selected = fitMeal(venueMatches, lines, filters.max_total);
        }
        if (selected) break;
      }
      if (!selected) {
        return outcomes('I found the dishes together, but the complete meal exceeds your '
          + formatPrice(filters.max_total) + ' remaining budget. Which item or quantity should I change?', 'clarify');
      }
      const items = selected.map((dish, index) => ({ dish_id: dish.id, quantity: lines[index].quantity }));
      const updated = await call('add_to_cart', { ...constraints, items, operation, expected_revision: cart.revision });
      return preview({ expected_revision: updated.revision });
    }

    async function offer(dish, quantity, filters, reason, search) {
      const total = dish.price * quantity;
      const exceedsDefault = total > user.profile.budget && filters.max_total === undefined;
      const budget = exceedsDefault ? total : filters.max_total;
      const note = (exceedsDefault ? ' This is above your ' + formatPrice(user.profile.budget) + ' default budget.' : '')
        + (total > highValueThreshold ? ' A spend above ₹2,000 requires an extra confirmation.' : '');
      const cart = await call('view_cart');
      const args = { ...cartArgs(dish, quantity, { ...filters, max_total: budget }, 'replace'), expected_revision: cart.revision };
      const replacesBag = cart.items.length > 0;
      remember(dish, search);
      const action = pending('offer', { args, replacesBag });
      const question = replacesBag ? ' Would you like to replace your bag with this option and review it?'
        : ' Would you like to add this to your bag and review it?';
      return outcomes(reason + ' ' + quantity + ' × ' + dish.name + ' from ' + dish.restaurant_name
        + ' would cost ' + formatPrice(total) + ' and arrive in about ' + dish.eta_minutes + ' min.'
        + note + question, 'offer', { ...action, replaces_bag: replacesBag, highValue: total > highValueThreshold });
    }

    async function previousMeal() {
      if (context?.last) return context;
      const cart = await call('view_cart');
      if (cart.items.length !== 1) return undefined;
      const [item] = cart.items;
      const { restaurant } = await call('get_menu', { restaurant_id: item.restaurant_id, dish_query: baseDishName(item.name) });
      const dish = { ...item, cuisine: restaurant.cuisine };
      remember(dish, { filters: { ...cart.constraints, max_total: cart.budget, quantity: item.quantity } });
      return context;
    }

    async function followMeal(mode, intent) {
      const detailModes = ['price', 'eta', 'diet', 'spice', 'ingredients', 'why'];
      if (saved.pending === 'options' && !intent.dishQuery && detailModes.includes(mode)) {
        setState(saved);
        return outcomes('Which of the listed dishes should I check?', 'clarify', retainedAction());
      }
      if (detailModes.includes(mode) && intent.dishQuery
        && (!context?.last || !mealName(context.last).includes(intent.dishQuery))) {
        const cart = await call('view_cart');
        const cartLine = pickLine(cart, '', intent.dishQuery);
        const [dish] = cartLine ? [cartLine] : await findDishes({ dish_query: intent.dishQuery,
          exclude_allergens: intent.exclusions }, intent.restaurantName);
        if (cartLine) remember(cartLine, { filters: { ...cart.constraints, max_total: cart.budget, quantity: cartLine.quantity },
          restaurantId: cartLine.restaurant_id });
        setState(saved);
        return dish
          ? outcomes(mealDetails(dish, mode, intent.quantity ?? cartLine?.quantity ?? 1)
            + ' This is the listing from ' + dish.restaurant_name + '.', 'detail', retainedAction())
          : outcomes('I couldn’t find a matching menu entry for ' + intent.dishQuery + '. Which dish did you mean?', 'unavailable');
      }
      if (['eta', 'price'].includes(mode) && !intent.dishQuery && !context?.last) {
        const cart = await call('view_cart');
        if (cart.items.length > 1) {
          setState(saved);
          return outcomes(mode === 'eta' ? 'The current bag has an estimated delivery time of ' + cart.eta_minutes + ' minutes.'
            : 'The current bag totals ' + formatPrice(cart.total) + '.', 'detail', retainedAction());
        }
      }
      const previous = await previousMeal();
      if (!previous) return outcomes('Which dish or kind of food should I use as the starting point?', 'clarify');
      const { last, seen } = previous;
      const quantity = intent.quantity ?? previous.filters.quantity ?? 1;
      const detail = mealDetails(last, mode, quantity);
      if (detail) {
        setState(saved);
        return outcomes(detail, 'detail', retainedAction());
      }

      const filters = {
        ...previous.filters,
        cuisine: intent.cuisine ?? previous.filters.cuisine ?? last.cuisine,
        dish_query: intent.dishQuery ?? (mode === 'alternatives' ? undefined : previous.filters.dish_query),
        diet: intent.diet ?? previous.filters.diet,
        exclude_allergens: [...new Set([...(previous.filters.exclude_allergens ?? []), ...intent.exclusions])],
        quantity, max_total: intent.maxTotal ?? previous.filters.max_total ?? user.profile.budget,
        max_eta_minutes: intent.maxEta ?? previous.filters.max_eta_minutes,
        min_spice_level: intent.minSpice ?? previous.filters.min_spice_level,
        max_spice_level: intent.maxSpice ?? previous.filters.max_spice_level,
      };
      if (mode === 'cheaper') filters.max_total = Math.min(filters.max_total, last.price * quantity - 1);
      if (mode === 'faster') filters.max_eta_minutes = Math.min(filters.max_eta_minutes ?? Infinity, last.eta_minutes - 1);
      if (mode === 'milder') {
        filters.min_spice_level = intent.minSpice;
        filters.max_spice_level = Math.min(filters.max_spice_level ?? 5, last.spice_level - 1);
      }
      if (mode === 'spicier') {
        filters.max_spice_level = intent.maxSpice;
        filters.min_spice_level = Math.max(filters.min_spice_level ?? 0, last.spice_level + 1);
      }
      if (mode === 'restaurant') filters.dish_query ??= baseDishName(last.name);
      const sufficientlyDifferent = (dish) => {
        if (mode === 'restaurant') return dish.restaurant_id !== last.restaurant_id;
        if (mode === 'alternatives') return intent.dishQuery ? dish.id !== last.id : !seen.includes(mealName(dish));
        return dish.id !== last.id;
      };
      const reason = {
        alternatives: 'Here’s another option.', cheaper: 'I found a cheaper option.', faster: 'I found a faster option.',
        milder: 'I found a milder option.', spicier: 'I found a spicier option.',
        restaurant: 'I found it at a different restaurant.', refine: 'I found an option that fits the updated request.',
      }[mode];
      if (filters.max_total < 1 || filters.max_eta_minutes < 1
        || (filters.max_spice_level ?? 5) < (filters.min_spice_level ?? 0) || filters.min_spice_level > 5) {
        setState({});
        return outcomes('There’s no ' + ({ cheaper: 'cheaper', faster: 'faster', milder: 'milder', spicier: 'spicier' }[mode] ?? 'matching')
          + ' option within those limits. Would you like a different dish?', 'unavailable');
      }
      const restaurantName = intent.restaurantName ?? (mode === 'restaurant' ? undefined : previous.restaurantName);
      const restaurantId = mode === 'restaurant' ? undefined : previous.restaurantId;
      let matches = (await findDishes(filters, restaurantName, restaurantId)).filter(sufficientlyDifferent);
      if (!matches.length && filters.dish_query && !intent.dishQuery && mode !== 'restaurant') {
        filters.dish_query = undefined;
        matches = (await findDishes(filters, restaurantName, restaurantId)).filter(sufficientlyDifferent);
      }
      if (mode === 'cheaper') matches.sort((a, b) => a.price - b.price);
      if (mode === 'faster') matches.sort((a, b) => a.eta_minutes - b.eta_minutes);
      if (matches.length) {
        return offer(matches[0], quantity, filters, reason, { filters, restaurantId, restaurantName, seen });
      }
      context = { ...previous, filters, restaurantId, restaurantName };
      setState({});
      return outcomes(mode === 'cheaper'
        ? 'I couldn’t find a cheaper option within those limits. Would you like a different dish?'
        : 'I’ve looked for another option within those limits. Would you like to try a different cuisine or change a preference?', 'unavailable');
    }

    async function processTurn() {
      if ((isYes(text) || isNo(text)) && (approvalId || saved.pending) && !currentAction) {
        return outcomes('That choice isn’t active in this view. Review your bag or ask for fresh options.', 'refused');
      }
      if (isNo(text)) {
        setState({});
        if (saved.pending === 'checkout' || saved.pending === 'spend') {
          const cart = await call('view_cart');
          emit('cart', cart);
          return outcomes(cart.item_count ? 'Your items are still in your bag. You can review them any time.'
            : 'Checkout is closed. Your bag is empty.', 'declined');
        }
        return outcomes('Okay, I’ll wait for your next request.', 'declined');
      }
      if (isYes(text) && saved.pending === 'restaurant') text = saved.request;
      if (saved.choices) {
        const index = selectedIndex(text, saved.choices.map(({ dish, query }) => ({ ...dish, query })));
        if (index >= 0 && (currentAction || approvalId || /\b(?:option|one|first|second|third|start with)\b/i.test(text))) {
          if (!currentAction) return outcomes('That choice isn’t active in this view. Ask Genie for fresh options.', 'refused');
          if (!saved.choices[index]) {
            return outcomes('Which of the listed options would you like?', 'clarify', retainedAction());
          }
          setState({});
          return stageChoice(saved.choices[index]);
        }
      }
      if (currentAction && saved.pending === 'offer' && context?.last && selectedIndex(text, [context.last]) === 0) {
        text = 'yes';
      }
      if (isYes(text)) {
        switch (saved.pending) {
          case 'spend':
            setState({});
            return preview({ confirm_high_value: true, confirmation_id: saved.confirmation });
          case 'checkout': {
            setState({});
            const order = await call('place_order', { confirmation_id: saved.confirmation });
            context = undefined;
            setState({});
            return outcomes('Your order from ' + order.items[0].restaurant_name + ' is placed. I’ll post status updates here.',
              'placed', { order });
          }
          case 'offer':
            setState({});
            return preview({ expected_revision: (await call('add_to_cart', saved.args)).revision });
          case 'options':
            return outcomes('Which dish would you like?', 'clarify', retainedAction());
          case 'partial':
            if (saved.choices.length === 1) {
              setState({});
              return stageChoice(saved.choices[0]);
            }
            return outcomes('Which dish would you like?', 'clarify', retainedAction());
          default:
            return outcomes('What would you like me to put in your cart?', 'clarify');
        }
      }

      setState({});
      const cleanText = normalize(text);
      if (/^(?:hi|hello|hey|namaste|what can you do|help)(?: genie)?$/.test(cleanText)) {
        return outcomes('I can find meals, compare prices and delivery times, and track Twiggy orders. What sounds good?', 'help');
      }
      if (/^how (?:do|can) i (?:clear|empty) (?:the |my )?(?:bag|cart)$/.test(cleanText)) {
        setState(saved);
        return outcomes('You can say “clear my bag” to remove all the items.', 'help', retainedAction());
      }
      if (/^(?:thanks|thank you|thx)(?: genie)?$/.test(cleanText)) {
        setState(saved);
        return outcomes('You’re welcome.', 'detail', retainedAction());
      }
      let intent = interpret(text);
      if (!intent.discoveryOnly && /\b(?:do not|don t|never) (?:want to |need to |ever )?(?:order|place|cancel|clear|empty|swap|replace|remove|add)\b/.test(cleanText)) {
        return outcomes('Okay. I’ll wait for your next request.', 'declined');
      }
      if (intent.orderAction) {
        const orderId = intent.orderId ?? commerce.listOrders(user)[0]?.order_id;
        if (!orderId) return outcomes('Which order would you like to check? You can share its order ID.', 'clarify');
        const order = await call(intent.orderAction === 'cancel' ? 'cancel_order' : 'track_order', { order_id: orderId });
        emit('order', order);
        return outcomes('Your order from ' + order.items[0].restaurant_name + ' is '
          + order.status.toLowerCase().replaceAll('_', ' ') + '.', 'order_status', { order });
      }
      if (intent.clear) {
        await call('add_to_cart', { operation: 'clear' });
        context = undefined;
        setState({});
        return outcomes('Your cart is empty.', 'cart_updated');
      }
      if (intent.view) {
        const cart = await call('view_cart');
        emit('cart', cart);
        setState(saved);
        return outcomes(cart.items.length ? names(cart) + ' · ' + formatPrice(cart.total) + '.' : 'Your cart is empty.',
          'cart', retainedAction());
      }
      const unsupported = intent.unknown ?? text.match(/\b(?:vegan|kosher|halal|low sodium|cross.contact)\b/i)?.[0];
      if (unsupported) {
        context = { ...context, unsupported };
        setState({});
        return outcomes('The catalogue can’t verify the “' + unsupported + '” requirement.', 'refused');
      }
      if (intent.quantity < 1 || intent.quantity > 50 || intent.editCount < 1 || intent.editCount > 50) {
        return outcomes('How many portions should I look for, from 1 to 50 per dish?', 'clarify');
      }
      if (intent.maxTotal < 1 || intent.maxTotal > 100000 || intent.maxEta === 0 || intent.maxEta > 240) {
        return outcomes('What budget and delivery window should I use?', 'clarify');
      }
      const mealExclusions = [...new Set([...(context?.filters?.exclude_allergens ?? []), ...intent.exclusions])];
      const exclusions = [...new Set([...user.profile.allergens, ...mealExclusions])];
      const known = knownAllergenForDish(intent.dishQuery);
      if (known && exclusions.includes(known) && !intent.swap && !intent.comparison && !intent.lines.length) {
        return outcomes('That dish conflicts with your ' + known.replace('_', ' ') + ' exclusion. Would you like me to look for another dish?', 'refused');
      }

      const followUp = intent.comparison ? undefined : readFollowUp(text, intent);
      if (context?.unsupported && (followUp || !intent.specific)) {
        return outcomes('The catalogue still can’t verify “' + context.unsupported + '”. What else would you like to check?', 'refused');
      }
      if (!intent.optionsCount && !intent.swap && !intent.editCount && !intent.remove && !intent.add && !intent.usual
        && (followUp && (followUp !== 'refine' || context?.last))) {
        return followMeal(followUp, intent);
      }

      if (intent.editCount || intent.swap || intent.remove || intent.add || intent.usual || /^(?:checkout|preview|review order)$/.test(normalize(text))) {
        const cart = await call('view_cart');
        if (/^(?:checkout|preview|review order)$/.test(normalize(text))) {
          return cart.items.length ? preview() : outcomes('What would you like to add first?', 'clarify');
        }
        const swapSource = intent.swap ? text.match(/\b(?:swap|replace|switch)\s+(.+?)\s+(?:for|to|with)\s+/i)?.[1] : undefined;
        const lineQuery = swapSource ? interpret(swapSource).dishQuery : (intent.remove || intent.editCount ? intent.dishQuery : undefined);
        const line = pickLine(cart, swapSource ?? text, lineQuery, context?.last);
        if (intent.editCount || intent.remove) {
          if (!line || intent.lines.length > 1) {
            return outcomes('Which dish should I ' + (intent.remove ? 'remove' : 'change the quantity of') + '?', 'clarify');
          }
          const updated = await call('add_to_cart', {
            dish_id: line.id, operation: intent.remove ? 'remove' : 'set', quantity: intent.editCount || undefined,
            max_total: intent.maxTotal, expected_revision: cart.revision,
          });
          return updated.items.length ? preview({ expected_revision: updated.revision }) : outcomes('Your cart is empty.', 'cart_updated');
        }
        if (intent.swap) {
          if (!line) return outcomes('Which dish would you like to swap?', 'clarify');
          const target = text.match(/\b(?:for|to|with)\s+(.+)/i)?.[1];
          const targetIntent = target ? interpret(target) : {};
          const maxSpice = intent.maxSpice ? Math.min(intent.maxSpice, line.spice_level - 1) : undefined;
          if ((!targetIntent.dishQuery && !targetIntent.cuisine && maxSpice === undefined) || (maxSpice !== undefined && maxSpice < 0)) {
            return outcomes('What would you like instead of ' + line.name + '?', 'clarify');
          }
          const filters = { ...cart.constraints, cuisine: targetIntent.cuisine, dish_query: targetIntent.dishQuery,
            quantity: line.quantity, max_spice_level: maxSpice,
            max_total: intent.maxTotal ?? cart.budget - (cart.total - line.subtotal),
            max_eta_minutes: intent.maxEta ?? cart.constraints.max_eta_minutes,
            exclude_allergens: [...new Set([...cart.constraints.exclude_allergens ?? [], ...mealExclusions])],
          };
          const candidate = (await findDishes(filters, undefined, line.restaurant_id))
            .find((dish) => baseDishName(dish.name) !== baseDishName(line.name));
          if (!candidate) return outcomes('This restaurant has no matching swap within your limits. Which other dish would you like?', 'unavailable');
          const updated = await call('add_to_cart', { ...cartArgs(candidate, line.quantity,
            { ...filters, max_total: intent.maxTotal ?? cart.constraints.max_total }, 'replace', line.id),
            expected_revision: cart.revision });
          remember(candidate, { filters: { ...filters, max_total: updated.budget }, restaurantId: line.restaurant_id });
          return preview({ expected_revision: updated.revision });
        }
        if (intent.usual) {
          const requested = normalize(intent.restaurantName);
          const previous = commerce.listOrders(user)
            .filter((order) => order.status !== 'CANCELLED')
            .map((order) => order.items[0])
            .find((item) => !requested || normalize(item.restaurant_id) === requested
              || normalize(item.restaurant_name).includes(requested));
          if (!previous) {
            return outcomes(requested ? 'I couldn’t find a past order from ' + intent.restaurantName
              + '. What would you like to try there?' : 'What kind of food would you like for your first order?', 'clarify');
          }
          intent = { ...intent, dishQuery: baseDishName(previous.name), restaurantId: previous.restaurant_id,
            usualDishId: previous.id, quantity: previous.quantity, specific: true };
        }
        if (intent.add && cart.items.length) {
          const [first] = cart.items;
          const requested = intent.restaurantName;
          if (requested && requested.toUpperCase() !== first.restaurant_id
            && !normalize(first.restaurant_name).includes(normalize(requested))) {
            return outcomes('Your bag is from ' + first.restaurant_name
              + ', and each order needs one restaurant. Would you like to keep this bag or start a new one?', 'clarify');
          }
          intent = { ...intent, currentCart: cart, restaurantId: first.restaurant_id };
        }
      }

      if (!intent.specific && !intent.lines.length && interpreter) {
        try {
          const inference = await interpreter(text, context?.last
            ? { dish: context.last.name, cuisine: context.filters.cuisine ?? context.last.cuisine } : undefined);
          usage = inference.usage;
          if (inference.hint.follow_up && context?.last) return followMeal(inference.hint.follow_up, intent);
          intent.dishQuery = inference.hint.dish_query;
          intent.cuisine = inference.hint.cuisine;
          intent.specific = Boolean(intent.dishQuery || intent.cuisine);
          intent.discoveryOnly ||= intent.specific;
        } catch {
          usage.costUsd = null;
          emit('notice', { message: 'Genie is using its built-in food search.' });
        }
      }
      if (!intent.specific && !intent.comparison) {
        return outcomes('What are you in the mood for, such as biryani, a light meal, or a dessert?', 'clarify');
      }

      const quantity = intent.quantity ?? 1;
      const totalBudget = intent.maxTotal ?? intent.currentCart?.budget ?? user.profile.budget;
      const filters = {
        diet: intent.diet ?? intent.currentCart?.constraints.diet ?? context?.filters?.diet,
        exclude_allergens: [...new Set([...(intent.currentCart?.constraints.exclude_allergens || []), ...mealExclusions])],
        cuisine: intent.cuisine, dish_query: intent.dishQuery, quantity,
        max_total: totalBudget - (intent.currentCart?.total ?? 0),
        max_eta_minutes: intent.maxEta ?? intent.currentCart?.constraints.max_eta_minutes,
        min_spice_level: intent.minSpice, max_spice_level: intent.maxSpice,
      };
      if (filters.max_total < 1) return outcomes('Your cart has reached your budget. What item should I replace?', 'clarify');
      let restaurantId = intent.restaurantId;
      let restaurantName = intent.restaurantName;
      if (/^R\d{3}$/i.test(restaurantName)) { restaurantId = restaurantName; restaurantName = undefined; }
      let search = { filters, restaurantName, restaurantId };
      if (intent.lines.length > 1) {
        return multiItem(intent, filters, search, intent.currentCart ?? await call('view_cart'));
      }
      if (intent.discoveryOnly && (intent.comparison || intent.optionsCount)) {
        return discovery(filters, search, intent);
      }
      let candidates = await findDishes(filters, restaurantName, restaurantId);
      if (intent.usualDishId) candidates = candidates.filter((dish) => dish.id === intent.usualDishId);
      if (!candidates.length && filters.cuisine === 'Healthy') {
        search = { ...search, filters: { ...filters, cuisine: undefined, max_spice_level: filters.max_spice_level ?? 2 } };
        candidates = await findDishes(search.filters, restaurantName, restaurantId);
      }
      const planned = { ...filters, max_total: intent.maxTotal };
      if (candidates.length) {
        if (intent.discoveryOnly && !intent.currentCart) return offer(candidates[0], quantity, planned, 'I found an option.', search);
        const updated = await call('add_to_cart', { ...cartArgs(candidates[0], quantity, planned,
          intent.currentCart ? 'add' : 'replace'), expected_revision: intent.currentCart?.revision });
        remember(candidates[0], search);
        const result = await preview({ expected_revision: updated.revision });
        return { ...result, alternative: intent.cuisine === 'Chinese' && exclusions.includes('soy') };
      }

      if (restaurantName) {
        const restaurantNumber = restaurantName.match(/\b\d+$/)?.[0];
        const names = await call('search_restaurants', { limit: 20, eligible_only: false, open_only: false });
        const exact = names.restaurants.find((venue) => normalize(venue.name) === normalize(restaurantName));
        const similar = restaurantNumber && names.restaurants.find((venue) => venue.name.endsWith(' ' + restaurantNumber));
        if (!exact && similar) {
          const action = pending('restaurant', { request: text.replace(restaurantName, similar.name) });
          return outcomes('I couldn’t find ' + restaurantName + ' in ' + user.profile.city
            + '. Did you mean ' + similar.name + '?', 'clarify', action);
        }
      }
      if ((restaurantId || restaurantName) && !intent.currentCart && intent.dishQuery) {
        const venue = restaurantId
          ? (await call('get_menu', { restaurant_id: restaurantId })).restaurant
          : (await call('search_restaurants', { restaurant_name: restaurantName, open_only: false, eligible_only: false }))
            .restaurants.find((entry) => normalize(entry.name) === normalize(restaurantName));
        if (venue) {
          const [alternative] = await findDishes(filters);
          const reason = venue.is_open ? venue.name + ' doesn’t have an eligible ' + intent.dishQuery + ' within your limits.'
            : venue.name + ' is closed.';
          if (alternative) return offer(alternative, quantity, planned, reason, { filters });
          return outcomes(reason + ' Which other dish would you like?', 'unavailable');
        }
      }
      if (intent.currentCart || restaurantId || restaurantName) {
        return outcomes('I couldn’t find an eligible item there within those limits. Which other restaurant would you like?', 'unavailable');
      }
      if (intent.dishQuery) {
        const substitute = dishSubstitutions.get(intent.dishQuery);
        const alternateQuery = intent.dishQuery.includes('paneer') ? 'paneer'
          : intent.dishQuery.includes('chicken') ? 'chicken'
            : intent.dishQuery.includes('biryani') ? 'biryani' : undefined;
        const nearby = 'I couldn’t find ' + intent.dishQuery + ' in ' + user.profile.city + ' within your limits.';
        const keepBudget = Boolean(substitute) || intent.maxTotal !== undefined || quantity < 6;
        const alternateFilters = { ...filters, cuisine: substitute?.cuisine ?? filters.cuisine,
          max_total: keepBudget ? totalBudget : undefined };
        for (const query of substitute?.dishes ?? (alternateQuery ? [alternateQuery] : [])) {
          const alternatives = await findDishes({ ...alternateFilters, dish_query: query });
          if (alternatives.length) return offer(alternatives[0], quantity, planned, nearby,
            { filters: { ...alternateFilters, dish_query: query, max_total: totalBudget } });
        }
        return outcomes(nearby + ' What else would you like?', 'unavailable');
      }
      if (exclusions.length && intent.cuisine === 'Chinese') {
        return outcomes('I couldn’t find a Chinese dish that meets your allergen exclusions. Would you like another cuisine?', 'refused');
      }
      return outcomes('I couldn’t find a dish that meets all those limits. Which preference would you like to change?', 'unavailable');
    }

    try {
      return { ...await processTurn(), toolCalls, usage };
    } catch (error) {
      if (!(error instanceof CommerceError)) throw error;
      const notAvailable = ['BUDGET_EXCEEDED', 'ETA_EXCEEDED', 'DISH_NOT_FOUND', 'RESTAURANT_NOT_FOUND',
        'RESTAURANT_CLOSED', 'CANCELLATION_CLOSED'].includes(error.code);
      return { ...outcomes(error.message, notAvailable ? 'unavailable' : 'refused'), toolCalls, usage };
    } finally {
      await client?.close();
    }
  };
}
