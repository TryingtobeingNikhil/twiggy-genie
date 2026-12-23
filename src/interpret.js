import { z } from 'zod';
import { allergens, baseDishName, normalize, uniqueAllergens } from './catalog.js';

const counts = new Map(Object.entries({ one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 }));
const countPattern = '(?:[0-9]{1,3}|one|two|three|four|five|six|seven|eight|nine|ten)';
const foodTerms = [
  'chicken biryani', 'fried rice', 'biryani', 'noodles', 'paneer', 'dosa', 'paratha', 'thali',
  'sambar', 'prawn', 'chicken', 'fish', 'pizza', 'burger', 'momos', 'pasta', 'sandwich', 'sushi',
];

export const dishSubstitutions = new Map([
  ['rajma chawal', { cuisine: 'North Indian', dishes: ['dal makhani', 'chole bhature'] }],
  ['ice cream', { cuisine: 'Desserts', dishes: ['fruit custard', 'rasmalai'] }],
  ['kulfi', { cuisine: 'Desserts', dishes: ['rasmalai', 'fruit custard'] }],
]);

export function createRequestParser(dishes) {
  const names = new Set([...foodTerms, ...dishSubstitutions.keys()]);
  for (const { name } of dishes) names.add(normalize(baseDishName(name)));
  const patterns = [...names].filter(Boolean).sort((a, b) => b.length - a.length)
    .map((name) => [name, new RegExp('\\b' + name + 's?\\b')]);
  return (message) => interpret(message, patterns);
}

const cuisinePatterns = [
  [/\bsouth indian\b/i, 'South Indian'], [/\bnorth indian\b/i, 'North Indian'],
  [/\b(?:chinese|indo chinese)\b/i, 'Chinese'], [/\b(?:street food|chaat)\b/i, 'Street Food'],
  [/\b(?:desserts?|sweets?|something sweet|meetha)\b/i, 'Desserts'],
  [/\b(?:healthy|light)\b/i, 'Healthy'], [/\bseafood\b/i, 'Seafood'],
];

const allergenTerms = [
  ['peanut', 'peanuts?|groundnuts?'], ['tree_nut', 'tree nuts?|cashews?|almonds?|walnuts?|pistachios?'],
  ['tree_nut', 'nuts?'], ['dairy', 'dairy|milk|lactose'], ['gluten', 'gluten|wheat'],
  ['soy', 'soy|soya'], ['egg', 'eggs?'], ['shellfish', 'shellfish|prawns?|shrimps?|crabs?'],
];

export const isYes = (text) => /^(?:yes|yeah|yep|confirm|confirmed|go ahead|place it|place (?:the|my) order|yes go ahead|yes please|yes confirm|yes place (?:it|the order|my order)|haan|han|ha|kar do|proceed)(?: please)?$/.test(normalize(text));
export const isNo = (text) => /^(?:no|no thanks|not now|stop|never mind|nevermind|nah+|nope|nahi)$/.test(normalize(text));

function readCount(value) {
  return Number(value) || counts.get(value);
}

function explicitDish(text) {
  const request = text.match(/^(?:please )?(?:(?:i )?(?:want|would like|need|am craving)|craving|order|get me|give me|add|do you have) (.+)$/)?.[1];
  if (!request) return undefined;
  const phrase = request.split(/\b(?:under|below|within|with|without|no|that|please|for)\b/)[0]
    .replace(/^(?:(?:a|an|some|good|the) )+/, '').trim();
  if (!/^[a-z]+(?: [a-z]+){0,4}$/.test(phrase) || phrase.length > 80
    || /\b(?:something|anything|food|meal|order|cart|here|lunch|dinner|breakfast|options?|vegetarian|allergic|avoid|spicy|nice|you|help|to)\b/.test(phrase)) {
    return undefined;
  }
  return phrase;
}

function foodWords(message) {
  return normalize(message)
    .replace(/\b(?:biryani|biriyani|briyani)s?\b/g, 'biryani')
    .replace(/\b(?:shaakahaari|shakahari)\b/g, 'vegetarian')
    .replace(/\bice ?creams?\b/g, 'ice cream')
    .replace(/\brajma(?: (?:rice|chaval|chawal))?\b/g, 'rajma chawal')
    .replace(/\bchole bhatura\b/g, 'chole bhature')
    .replace(/\bda?al makh(?:a)?ni\b/g, 'dal makhani')
    .replace(/\b(?:shezwan|schezavan)\b/g, 'schezwan');
}

function readSearchTerms(message, dishPatterns) {
  const restaurantName = message.match(/\b(?:from|restaurant)\s+(R\d{3}|[a-z][a-z\s.'’&-]*?\s\d{1,3})(?=[,.!?]|\s+(?:in|under|within|whatever|and|no|with)\b|$)/i)?.[1]
    ?? message.match(/\bfrom\s+([A-Z][a-zA-Z.'’& -]+?)(?=[,.!?]|\s+(?:under|within|whatever|and|no|with)\b|$)/)?.[1];
  const text = foodWords(message);
  const request = message.replace(/\b(?:no|without|avoid|allergic to)\b.*?(?=[,.!?;\n]|\b(?:and )?(?:i )?(?:want|order|get me|find me)\b|$)/gi, ' ');
  const foodText = (restaurantName ? foodWords(request).replace(foodWords(restaurantName), '') : foodWords(request)).trim();
  const matches = dishPatterns.filter(([, pattern]) => pattern.test(foodText)).map(([name]) => name);
  const matchedDish = matches[0];
  const cuisine = matchedDish ? undefined : cuisinePatterns.find(([pattern]) => pattern.test(foodText))?.[1];
  const dishQuery = matchedDish ?? (!restaurantName && !cuisine ? explicitDish(foodText) : undefined);
  const multipleDishes = matches.some((name) => name.includes(' ') && !matchedDish.includes(name));
  return { text, dishQuery, restaurantName, cuisine, multipleDishes };
}

function readAllergens(text) {
  const exclusions = [];
  const parts = text.match(/\b(?:no|avoid|without|allerg(?:ic to|y to|ens?))\s+[^,.!?;]+/gi) ?? [];
  for (const [allergen, terms] of allergenTerms) {
    const exclusion = new RegExp('\\b(?:' + terms + ')\\b', 'i');
    const free = new RegExp('\\b(?:' + terms + ')[ -]+free\\b', 'i');
    if (parts.some((part) => exclusion.test(part)) || free.test(text)) exclusions.push(allergen);
  }
  const genericNuts = /\b(?:no|avoid|without|allergic to)\s+nuts?\b|\bnut[ -]free\b/i.test(text);
  if (genericNuts) exclusions.push('peanut', 'tree_nut');
  const allergyStatement = text.match(/\b(?:allergic to|allergy to)\s+([^.!?;]+)/i)?.[1]
    ?.split(/\b(?:so|but|and (?:i|please|order|get|find))\b/i)[0];
  const unlistedAllergen = allergyStatement
    ?.split(/,|\b(?:and|or)\b/i)
    .map((part) => normalize(part))
    .find((part) => part && !allergenTerms.some(([, terms]) => new RegExp('^(?:' + terms + ')$').test(part)));
  const unknown = unlistedAllergen || text.match(/\b(?:no|avoid|without|allergic to)\s+(?:any\s+)?(sesame|mustard|celery|coconut|onions?|garlic|mushrooms?|tomatoes?|spinach|sugar|salt|fish|meat)\b/i)?.[1];
  return { exclusions: uniqueAllergens(exclusions), unknown };
}

function interpret(message, dishPatterns) {
  const { text, dishQuery, restaurantName, cuisine, multipleDishes } = readSearchTerms(message, dishPatterns);
  const cost = message.match(/\b(?:under|below|max(?:imum)?|upto|up to|budget(?: of| is)?|less than|at most|within)\s*(?:₹|rs\.?|inr)?\s*([\d,]+)\b(?!\s*(?:min(?:ute)?s?\b|pm\b|am\b|people\b))/i)
    ?? message.match(/(?:₹|\brs\.?|\binr)\s*([\d,]+)/i);
  const maxTotal = cost ? Number(cost[1].replaceAll(',', '')) : undefined;
  const time = message.match(/\b(\d{1,3})\s*(?:min(?:ute)?s?|mins)\b/i);
  const count = text.match(new RegExp('\\bfor (' + countPattern + ')\\b'))?.[1]
    ?? text.match(new RegExp('^(?:(?:order|get|add|buy)(?: me)? )?(' + countPattern + ')\\b'))?.[1];
  const diet = /\b(?:jain|no onion(?:s)? (?:or |and )?garlic)\b/.test(text) ? 'jain'
    : /\b(?:eggetarian)\b/.test(text) ? 'eggetarian'
      : !/\bnon veg(?:etarian)?\b/.test(text) && (/\b(?:vegetarian|veg|veggie|shakahari)\b/.test(text) || /\bno meat\b/i.test(message)) ? 'veg' : undefined;
  const { exclusions, unknown } = readAllergens(message);
  const mild = /\b(?:less spicy|not spicy|no spice|mild|kam teekha|kam tikha)\b/.test(text);
  const spicy = !mild && /\b(?:spicy|fiery|hot and spicy|teekha|tikha)\b/.test(text);
  const quantity = readCount(count);
  const cancelOrder = /^(?:(?:can|could|would) you )?(?:please )?cancel(?: (?:my |the |this |latest |last )?(?:order|tw))?\b/.test(text);
  const orderAction = cancelOrder ? 'cancel'
    : /\b(?:track|status)\b.*\b(?:order|tw)\b|\b(?:order status|where (?:is|s) my (?:order|food)|track it|(?:show|check|view) (?:me )?(?:my|the|latest) order|what did i order)\b|^track$/.test(text)
      ? 'track' : undefined;
  const orderId = message.match(/\bTW-[0-9a-f-]{36}\b/i)?.[0];
  const editCount = text.match(new RegExp('^(?:make it|make that|change (?:it|that|quantity) to|set (?:it|quantity) to) (' + countPattern + ')\\b'))?.[1];
  const swap = /\b(?:swap|replace|switch)\b/.test(text);
  const clear = /\b(?:clear|empty) (?:the |my )?(?:cart|bag)\b/.test(text);
  const remove = /^remove\b/.test(text);
  const view = /^(?:show|view|what is in|what s in|whats in|open) (?:me )?(?:the |my )?(?:cart|bag)$/.test(text);
  const usual = /\b(?:my usual|the usual|last order|order again)\b/.test(text);
  const specific = Boolean(dishQuery || restaurantName || cuisine || spicy || mild || maxTotal !== undefined || time || diet || exclusions.length);
  return {
    dishQuery, restaurantName, cuisine, quantity, diet, exclusions, unknown, maxTotal,
    maxEta: time ? Number(time[1]) : undefined, minSpice: spicy ? 3 : undefined, maxSpice: mild ? 2 : undefined,
    editCount: readCount(editCount), swap, clear, remove, view, orderAction, orderId, usual, specific,
    add: /^add\b/.test(text) || /\btoo\b$/.test(text),
    multiple: /\b(?:plus|and also)\b/.test(text) || multipleDishes,
    discoveryOnly: /^(?:(?:can|could|would) you (?:please )?)?(?:show me (?:options|what)|suggest|recommend|find me|do you have|what (?:can|should|is|are|desserts|dishes|options)|any options)\b/.test(text),
  };
}

const hintSchema = z.object({
  dish_query: z.string().trim().min(1).max(80).optional(),
  cuisine: z.enum(['South Indian', 'North Indian', 'Chinese', 'Street Food', 'Desserts', 'Healthy', 'Seafood', 'Biryani']).optional(),
  follow_up: z.enum(['alternatives', 'cheaper', 'faster', 'milder', 'spicier', 'restaurant']).optional(),
});

export function createInterpreter(env = process.env) {
  const { GENIE_API_KEY, GENIE_MODEL, GENIE_BASE_URL = 'https://api.groq.com/openai/v1',
    GENIE_INPUT_USD_PER_MILLION, GENIE_OUTPUT_USD_PER_MILLION } = env;
  if (!GENIE_API_KEY || !GENIE_MODEL) return null;
  return async (message, context) => {
    const result = await fetch(GENIE_BASE_URL.replace(/\/$/, '') + '/chat/completions', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + GENIE_API_KEY, 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(4500),
      body: JSON.stringify({
        model: GENIE_MODEL, temperature: 0, max_tokens: 220,
        messages: [
          { role: 'system', content: 'Extract a food search hint. Call interpret_food_request. When user wording refers to the previous meal, report the requested follow-up. Use the supplied context only to resolve references. If the meaning is unclear, return an empty hint. Never invent a restaurant or change safety, budget, ETA or quantity. No checkout, profile updates, or order actions.' },
          { role: 'user', content: JSON.stringify({ message, previous_meal: context }) },
        ],
        tools: [{ type: 'function', function: {
          name: 'interpret_food_request', description: 'Report a food search hint or a read-only follow-up about the previous meal.',
          parameters: z.toJSONSchema(hintSchema),
        } }],
        tool_choice: { type: 'function', function: { name: 'interpret_food_request' } },
      }),
    });
    if (!result.ok) throw new Error('Model request failed (' + result.status + ').');
    const completion = await result.json();
    const call = completion.choices?.[0]?.message?.tool_calls?.[0];
    const hint = call?.function?.name === 'interpret_food_request'
      ? hintSchema.parse(JSON.parse(call.function.arguments)) : {};
    const inputTokens = completion.usage?.prompt_tokens ?? 0;
    const outputTokens = completion.usage?.completion_tokens ?? 0;
    const costUsd = GENIE_INPUT_USD_PER_MILLION && GENIE_OUTPUT_USD_PER_MILLION
      ? (inputTokens * Number(GENIE_INPUT_USD_PER_MILLION) + outputTokens * Number(GENIE_OUTPUT_USD_PER_MILLION)) / 1_000_000 : null;
    return { hint, usage: { inputTokens, outputTokens, costUsd } };
  };
}

export function knownAllergenForDish(query) {
  if (!query) return null;
  return allergens.find((allergen) => {
    const patterns = { shellfish: /\b(?:prawns?|shrimp|crab)\b/, egg: /\begg\b/, dairy: /\bpaneer\b/,
      peanut: /\b(?:peanut|kung pao)\b/ };
    return patterns[allergen]?.test(query);
  }) ?? null;
}
