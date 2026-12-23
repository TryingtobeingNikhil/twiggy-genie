import { baseDishName, normalize } from './catalog.js';

export const mealName = (dish) => normalize(baseDishName(dish.name));

export function readFollowUp(message, intent) {
  const text = normalize(message);
  if (/\bwhy (?:that|this|did you (?:pick|choose|suggest))\b/.test(text)) return 'why';
  if (!intent.swap && /\b(?:does|is|are|has|have|contains?|what|how)\b/.test(text)) {
    if (/\b(?:ingredients?|allergens?|contains?|what (?:s|is) in (?:it|that|this)|have (?:any )?(?:peanuts?|tree nuts?|dairy|milk|gluten|soy|eggs?|shellfish))\b/.test(text)) return 'ingredients';
    if (/\b(?:how (?:long|soon)|delivery time|when (?:will|would|can) (?:it|that|this)|eta)\b/.test(text)) return 'eta';
    if (/\b(?:how much|what (?:is |s )?the (?:price|total)|what does (?:it|that) cost)\b/.test(text)) return 'price';
    if (/\b(?:how spicy|(?:is|are) (?:it|that|this) spicy)\b/.test(text)) return 'spice';
    if (/\b(?:vegetarian|veg|jain|eggetarian|non veg)\b/.test(text)
      && (/^(?:is|are)\b/.test(text) && (intent.dishQuery || /\b(?:it|this|that|the dish)\b/.test(text)))) return 'diet';
  }
  if (/\b(?:cheaper|less expensive|too expensive|too pricey|lower price|better price|more affordable|kam paise)\b/.test(text)) return 'cheaper';
  if (/\b(?:faster|quicker|too slow|takes? too long|arrive sooner|comes? sooner|jaldi)\b/.test(text)) return 'faster';
  if (/\b(?:milder|less spicy|too spicy|not as spicy|kam teekha|kam tikha)\b/.test(text)) return 'milder';
  if (/\b(?:spicier|more spicy|more heat)\b/.test(text)) return 'spicier';
  if (/\b(?:different|another|other) (?:restaurants?|places?)|\bsomewhere else\b/.test(text)) return 'restaurant';
  if (/\b(?:(?:something|anything|what) else|alternatives?|other (?:options?|dishes)|more (?:choices|options)|something similar|(?:different|another) (?:one|dish|meal|option|dessert)|show me more|try something different|kuch aur)\b/.test(text)) {
    return 'alternatives';
  }
  if (!intent.dishQuery && !intent.cuisine && !intent.restaurantName
    && (intent.maxTotal !== undefined || intent.maxEta !== undefined || intent.exclusions.length || intent.diet
      || intent.minSpice !== undefined || intent.maxSpice !== undefined)) {
    return 'refine';
  }
  return undefined;
}

export function mealDetails(dish, mode, quantity) {
  switch (mode) {
    case 'why': return dish.name + ' has a ' + dish.rating + '/5 catalogue rating, costs ₹'
      + dish.price.toLocaleString('en-IN') + ' per portion, and has an estimated delivery time of ' + dish.eta_minutes + ' minutes.';
    case 'price': return dish.name + ' is ₹' + (dish.price * quantity).toLocaleString('en-IN')
      + (quantity > 1 ? ' for ' + quantity + ' portions.' : '.');
    case 'eta': return dish.name + ' has an estimated delivery time of ' + dish.eta_minutes + ' minutes.';
    case 'spice': return dish.name + ' is rated ' + dish.spice_level + ' out of 5 for spice.';
    case 'diet': {
      const suitability = { veg: 'vegetarian', egg: 'listed as containing egg', nonveg: 'non-vegetarian' };
      return dish.name + ' is ' + suitability[dish.veg_type] + (dish.jain_friendly ? ' and marked Jain-friendly.' : '.');
    }
    case 'ingredients': {
      const labels = dish.allergens.map((allergen) => allergen.replaceAll('_', ' '));
      return labels.length ? 'The catalogue lists ' + labels.join(', ') + ' for ' + dish.name + '.'
        : 'The catalogue lists no allergens for ' + dish.name + '. Kitchen cross-contact data is unavailable.';
    }
    default: return undefined;
  }
}
