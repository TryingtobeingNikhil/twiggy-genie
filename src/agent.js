import { baseDishName, normalize } from './catalog.js';
import { CommerceError, highValueThreshold } from './commerce.js';
import { mealDetails, mealName, readFollowUp } from './conversation.js';
import { connectMcp, unpackToolResult } from './mcp.js';
import { dishSubstitutions, isYes, isNo, knownAllergenForDish } from './interpret.js';

const formatPrice = (value) => '₹' + Number(value).toLocaleString('en-IN');
const outcomes = (text, outcome, details = {}) => ({ text, outcome, ...details });
const names = (cart) => cart.items.map((item) => item.quantity + ' × ' + item.name).join(', ');
const pickLine = (cart, message) => {
  if (cart.items.length === 1) return cart.items[0];
  const text = normalize(message);
  const matching = cart.items.filter((item) => normalize(baseDishName(item.name)).split(' ')
    .some((word) => word.length > 3 && new RegExp('\\b' + word + '\\b').test(text)));
  return matching.length === 1 ? matching[0] : undefined;
};

export function createAgent({ db, commerce, endpoint, interpret, interpreter }) {
  const readState = db.prepare('SELECT state FROM chat_state WHERE user_id = ?');
  const writeState = db.prepare(`INSERT INTO chat_state VALUES (?, ?) ON CONFLICT(user_id)
    DO UPDATE SET state = excluded.state`);

  return async ({ user, token, message, emit }) => {
    const saved = JSON.parse(readState.get(user.id)?.state ?? '{}');
    let context = saved.context;
    const setState = (state) => writeState.run(user.id, JSON.stringify({ ...state, context }));
    let text = message.trim();
    let client;
    let toolCalls = 0;
    let usage = { inputTokens: 0, outputTokens: 0, costUsd: 0 };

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
      setState({ pending: result.requires_extra_confirmation ? 'spend' : 'checkout',
        confirmation: result.confirmation_id });
      return result.requires_extra_confirmation
        ? outcomes('This is over ₹2,000. Do you approve this spend? I’ll ask once more before placing it.', 'spend')
        : outcomes('Shall I place the order?', 'preview');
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

    async function offer(dish, quantity, filters, reason, search) {
      const total = dish.price * quantity;
      const exceedsDefault = total > user.profile.budget && filters.max_total === undefined;
      const budget = exceedsDefault ? total : filters.max_total;
      const note = (exceedsDefault ? ' This is above your ' + formatPrice(user.profile.budget) + ' default budget.' : '')
        + (total > highValueThreshold ? ' A spend above ₹2,000 requires an extra confirmation.' : '');
      const cart = await call('view_cart');
      const args = { ...cartArgs(dish, quantity, { ...filters, max_total: budget }, 'replace'), expected_revision: cart.revision };
      remember(dish, search);
      setState({ pending: 'offer', args });
      const question = cart.items.length ? ' Would you like to replace your bag with this option?'
        : ' Would you like to preview this option?';
      return outcomes(reason + ' ' + quantity + ' × ' + dish.name + ' from ' + dish.restaurant_name
        + ' would cost ' + formatPrice(total) + ' and arrive in about ' + dish.eta_minutes + ' min.'
        + note + question, 'offer', { highValue: total > highValueThreshold });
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

    function pendingAction() {
      return { offer: 'offer', spend: 'spend', checkout: 'preview' }[saved.pending];
    }

    async function followMeal(mode, intent) {
      if (['price', 'eta', 'diet', 'spice', 'ingredients', 'why'].includes(mode) && intent.dishQuery
        && (!context?.last || !mealName(context.last).includes(intent.dishQuery))) {
        const [dish] = await findDishes({ dish_query: intent.dishQuery, exclude_allergens: intent.exclusions }, intent.restaurantName);
        return dish
          ? outcomes(mealDetails(dish, mode, intent.quantity ?? 1) + ' This is the listing from ' + dish.restaurant_name + '.', 'detail')
          : outcomes('I couldn’t find a matching menu entry for ' + intent.dishQuery + '. Which dish did you mean?', 'unavailable');
      }
      const previous = await previousMeal();
      if (!previous) return outcomes('Which dish or kind of food should I use as the starting point?', 'clarify');
      const { last, seen } = previous;
      const quantity = intent.quantity ?? previous.filters.quantity ?? 1;
      const detail = mealDetails(last, mode, quantity);
      if (detail) {
        setState(saved);
        return outcomes(detail, 'detail', { nextAction: pendingAction() });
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
      return outcomes('I’ve looked for another option within those limits. Would you like to try a different cuisine or change a preference?', 'unavailable');
    }

    async function processTurn() {
      if (isNo(text)) {
        setState({});
        return outcomes('Okay, I’ll wait for your next request.', 'declined');
      }
      if (isYes(text) && saved.pending === 'restaurant') text = saved.request;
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
          default:
            return outcomes('What would you like me to put in your cart?', 'clarify');
        }
      }

      setState({});
      if (/^(?:please )?(?:do not|don't|never)\s+(?:order|place|cancel|clear|empty|swap|replace|remove|add)\b/i.test(text.replaceAll('’', "'"))) {
        return outcomes('Okay. I’ll wait for your next request.', 'declined');
      }
      const cleanText = normalize(text);
      if (/^(?:hi|hello|hey|namaste|what can you do|help)(?: genie)?$/.test(cleanText)) {
        return outcomes('I can find meals, compare prices and delivery times, and track Twiggy orders. What sounds good?', 'help');
      }
      if (/^(?:thanks|thank you|thx)(?: genie)?$/.test(cleanText)) {
        setState(saved);
        return outcomes('You’re welcome.', 'detail', { nextAction: pendingAction() });
      }
      let intent = interpret(text);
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
        return outcomes(cart.items.length ? names(cart) + ' · ' + formatPrice(cart.total) + '.' : 'Your cart is empty.', 'cart');
      }
      if (intent.unknown || /\b(?:vegan|kosher|halal|low sodium|cross.contact)\b/i.test(text)) {
        return outcomes('The catalogue can’t verify that food requirement. I’ll leave your cart as it is.', 'refused');
      }
      if (intent.quantity > 50 || intent.editCount > 50) {
        return outcomes('The limit is 50 portions per dish. How many portions up to 50 should I look for?', 'clarify');
      }
      if (intent.maxTotal === 0 || intent.maxTotal > 100000 || intent.maxEta === 0 || intent.maxEta > 240) {
        return outcomes('What budget and delivery window should I use?', 'clarify');
      }
      const mealExclusions = [...new Set([...(context?.filters.exclude_allergens ?? []), ...intent.exclusions])];
      const exclusions = [...new Set([...user.profile.allergens, ...mealExclusions])];
      const known = knownAllergenForDish(intent.dishQuery);
      if (known && exclusions.includes(known) && !intent.swap) {
        return outcomes('That dish conflicts with your ' + known.replace('_', ' ') + ' exclusion. Would you like me to look for another dish?', 'refused');
      }

      const followUp = readFollowUp(text, intent);
      if (!intent.swap && !intent.editCount && !intent.remove && !intent.add && !intent.usual
        && (followUp && (followUp !== 'refine' || context?.last))) {
        return followMeal(followUp, intent);
      }

      if (intent.editCount || intent.swap || intent.remove || intent.add || intent.usual || /^(?:checkout|preview|review order)$/.test(normalize(text))) {
        const cart = await call('view_cart');
        if (/^(?:checkout|preview|review order)$/.test(normalize(text))) {
          return cart.items.length ? preview() : outcomes('What would you like to add first?', 'clarify');
        }
        const line = pickLine(cart, text);
        if (intent.editCount || intent.remove) {
          if (!line) return outcomes('Which dish should I ' + (intent.remove ? 'remove' : 'change the quantity of') + '?', 'clarify');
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
          const previous = commerce.listOrders(user).find((order) => order.status !== 'CANCELLED')?.items[0];
          if (!previous) return outcomes('What kind of food would you like for your first order?', 'clarify');
          intent = { ...intent, dishQuery: baseDishName(previous.name), restaurantId: previous.restaurant_id,
            quantity: previous.quantity, specific: true };
        }
        if (intent.add && cart.items.length) intent = { ...intent, currentCart: cart, restaurantId: cart.items[0].restaurant_id };
      }

      if (!intent.specific && !intent.multiple && interpreter) {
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
      if ((!intent.specific && !intent.discoveryOnly) || intent.multiple) {
        return outcomes(intent.multiple ? 'Which dish should I start with?' : 'What are you in the mood for, such as biryani, a light meal, or a dessert?', 'clarify');
      }

      const quantity = intent.quantity ?? 1;
      const totalBudget = intent.maxTotal ?? intent.currentCart?.budget ?? user.profile.budget;
      const filters = {
        diet: intent.diet ?? intent.currentCart?.constraints.diet ?? context?.filters.diet,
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
      let candidates = await findDishes(filters, restaurantName, restaurantId);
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
          setState({ pending: 'restaurant', request: text.replace(restaurantName, similar.name) });
          return outcomes('I couldn’t find ' + restaurantName + ' in ' + user.profile.city
            + '. Did you mean ' + similar.name + '?', 'clarify');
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
