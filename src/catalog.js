import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

export const datasetDirectory = resolve(process.env.DATASET_DIR || 'twiggy_genie_v1');
export const loadData = (name) => JSON.parse(readFileSync(resolve(datasetDirectory, name + '.json'), 'utf8'));

export const cityCenters = {
  Bengaluru: [12.9716, 77.5946], Mumbai: [19.076, 72.8777],
  Delhi: [28.6139, 77.209], Hyderabad: [17.385, 78.4867],
  Chennai: [13.0827, 80.2707], Pune: [18.5204, 73.8567],
};
export const cities = Object.keys(cityCenters);
export const allergens = ['peanut', 'tree_nut', 'dairy', 'gluten', 'soy', 'egg', 'shellfish'];
export const diets = ['veg', 'jain', 'eggetarian', 'nonveg'];
const allergenAliases = {
  peanuts: 'peanut', groundnut: 'peanut', groundnuts: 'peanut', nuts: 'tree_nut',
  nut: 'tree_nut', tree_nuts: 'tree_nut', cashew: 'tree_nut', cashews: 'tree_nut',
  almonds: 'tree_nut', almond: 'tree_nut', milk: 'dairy', lactose: 'dairy',
  wheat: 'gluten', eggs: 'egg', prawns: 'shellfish', prawn: 'shellfish',
  shrimp: 'shellfish', crab: 'shellfish', soya: 'soy',
};
export const normalize = (value = '') => value.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
export const baseDishName = (name) => name.replace(/\s*\((?:regular|large|special|combo)\)$/i, '');
export const allergenName = (value) => {
  const key = normalize(value).replaceAll(' ', '_');
  return allergenAliases[key] || key;
};
export const uniqueAllergens = (values = []) => [...new Set(values.flatMap((value) => {
  if (/^(nuts?|all nuts|nut allergy)$/i.test(value.trim())) return ['peanut', 'tree_nut'];
  return [allergenName(value)];
}))];

const terminalAllergens = [
  [/\b(?:paneer|rasmalai|lassi|butter|curd|yogurt|cheese|kulfi|gulab jamun)\b/i, 'dairy'],
  [/\b(?:egg|eggs|omelette)\b/i, 'egg'],
  [/\b(?:prawns?|shrimps?|crabs?|lobsters?)\b/i, 'shellfish'],
  [/\b(?:peanuts?|groundnuts?|kung pao)\b/i, 'peanut'],
  [/\b(?:cashews?|almonds?|pistachios?|walnuts?)\b/i, 'tree_nut'],
];
const enrichDish = (dish) => ({
  ...dish,
  allergens: uniqueAllergens([
    ...dish.allergens,
    ...terminalAllergens.filter(([pattern]) => pattern.test(dish.name)).map(([, allergen]) => allergen),
    ...(dish.veg_type === 'egg' ? ['egg'] : []),
  ]),
});

const containsMeat = /\b(?:chicken|mutton|lamb|fish|prawns?|shrimps?|crabs?|lobsters?)\b/i;
export function dietAllows(dish, diet = 'nonveg') {
  if (diet === 'nonveg') return true;
  if (containsMeat.test(dish.name) || dish.veg_type === 'nonveg') return false;
  if (diet === 'eggetarian') return ['veg', 'egg'].includes(dish.veg_type);
  return dish.veg_type === 'veg' && !dish.allergens.includes('egg')
    && (diet !== 'jain' || dish.jain_friendly);
}

export function dishSafety(dish, profile, limits = {}) {
  if (!dietAllows(dish, profile.diet) || !dietAllows(dish, limits.diet)) return 'DIET_CONFLICT';
  const exclusions = uniqueAllergens([...profile.allergens, ...(limits.exclude_allergens || [])]);
  if (exclusions.some((value) => dish.allergens.includes(value))) return 'ALLERGEN_CONFLICT';
  return null;
}

function distanceKm([lat1, lng1], [lat2, lng2]) {
  const radians = Math.PI / 180;
  const a = Math.sin((lat2 - lat1) * radians / 2) ** 2
    + Math.cos(lat1 * radians) * Math.cos(lat2 * radians) * Math.sin((lng2 - lng1) * radians / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export function deliveryMinutes(dish, restaurant, profile) {
  const coords = [profile.lat, profile.lng];
  const travel = distanceKm(coords, [restaurant.lat, restaurant.lng]) * 1.2 / 24 * 60;
  return dish.prep_minutes + Math.ceil(travel + 3);
}

export function createCatalog() {
  const restaurants = new Map(loadData('restaurants').map(({ description, ...restaurant }) => [restaurant.id, restaurant]));
  const dishes = new Map(loadData('dishes').map((dish) => [dish.id, enrichDish(dish)]));
  const menus = new Map([...restaurants.keys()].map((id) => [id, []]));
  for (const dish of dishes.values()) menus.get(dish.restaurant_id).push(dish);
  return { restaurants, dishes, menus };
}

export function dishView(dish, restaurant, profile, limits) {
  const restriction = dishSafety(dish, profile, limits);
  return {
    id: dish.id, restaurant_id: dish.restaurant_id, name: dish.name, veg_type: dish.veg_type,
    jain_friendly: dish.jain_friendly, spice_level: dish.spice_level, allergens: dish.allergens,
    price: dish.price, prep_minutes: dish.prep_minutes, rating: dish.rating,
    eta_minutes: deliveryMinutes(dish, restaurant, profile),
    eligible: !restriction && restaurant.is_open,
    restriction: restriction || (restaurant.is_open ? null : 'RESTAURANT_CLOSED'),
  };
}

export function listMenu(catalog, restaurant, profile, filters) {
  const query = normalize(filters.dish_query);
  return catalog.menus.get(restaurant.id)
    .map((dish) => dishView(dish, restaurant, profile, filters))
    .filter((dish) =>
      (!filters.eligible_only || dish.eligible)
      && (!filters.veg_type || dish.veg_type === filters.veg_type)
      && (!filters.jain_friendly || dish.jain_friendly)
      && (!filters.veg_only || dietAllows(dish, 'veg'))
      && (!filters.diet || dietAllows(dish, filters.diet))
      && !(filters.exclude_allergens || []).some((value) => dish.allergens.includes(value))
      && (!query || query.split(' ').every((word) => normalize(dish.name).includes(word)))
      && dish.price <= (filters.max_price ?? Infinity)
      && dish.price * (filters.quantity ?? 1) <= (filters.max_total ?? Infinity)
      && dish.price >= (filters.min_price ?? 0)
      && dish.rating >= (filters.min_dish_rating ?? 0)
      && dish.eta_minutes <= (filters.max_eta_minutes ?? Infinity)
      && dish.spice_level >= (filters.min_spice_level ?? 0)
      && dish.spice_level <= (filters.max_spice_level ?? 5))
    .sort((a, b) => b.rating - a.rating || a.price - b.price || a.eta_minutes - b.eta_minutes);
}

export function restaurantView(restaurant) {
  const { id, name, city, cuisine, rating, is_open, price_band, open_hours, lat, lng } = restaurant;
  return { id, name, city, cuisine, rating, is_open, price_band, open_hours, lat, lng };
}
