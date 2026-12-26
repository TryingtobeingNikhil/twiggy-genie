import { z } from 'zod';
import { allergens, cities, cityCenters, diets, normalize, uniqueAllergens } from './catalog.js';

const money = z.number().int().min(1).max(100_000);
const text = z.string().trim().min(1).max(120);
const id = text;
const quantity = z.number().int().min(1).max(50);
const eligible = z.enum(diets);
const city = text.refine((value) => cities.some((name) => normalize(name) === normalize(value)), 'Choose a supported city.');
const exclusions = z.array(text).max(25)
  .refine((values) => uniqueAllergens(values).every((value) => allergens.includes(value)),
    'Unknown allergen. See supported profile allergens.');
const eta = z.number().int().min(1).max(240);
const rating = z.number().min(1).max(5);
const spice = z.number().int().min(0).max(5);
const vegType = z.enum(['veg', 'egg', 'nonveg']);

export const profileInput = z.object({
  city, diet: eligible.default('nonveg'), allergens: exclusions.default([]), budget: money.default(500),
  address: z.string().trim().min(3).max(240).optional(),
  lat: z.number().min(-90).max(90).optional(),
  lng: z.number().min(-180).max(180).optional(),
}).refine((profile) => (profile.lat === undefined) === (profile.lng === undefined),
  'Supply both delivery coordinates or neither.')
  .transform((profile) => {
    const cityName = cities.find((name) => normalize(name) === normalize(profile.city));
    return {
      ...profile, city: cityName, allergens: uniqueAllergens(profile.allergens),
      address: profile.address ?? cityName + ' city centre (demo)',
      lat: profile.lat ?? cityCenters[cityName][0],
      lng: profile.lng ?? cityCenters[cityName][1],
    };
  });

export const loginInput = z.object({
  email: z.email().max(254).transform((value) => value.toLowerCase()),
  password: z.string().min(8).max(128),
});

export const signupInput = loginInput.extend({ profile: profileInput });

const limits = {
  diet: eligible.optional(), exclude_allergens: exclusions.optional(),
  max_total: money.optional(), max_eta_minutes: eta.optional(),
};

const menuFilters = {
  ...limits, query: text.optional(), dish_query: text.optional(),
  eligible_only: z.boolean().optional(), veg_only: z.boolean().optional(),
  veg: z.boolean().optional(), vegetarian: z.boolean().optional(),
  veg_type: vegType.optional(), jain_friendly: z.boolean().optional(),
  allergens: exclusions.optional(),
  min_price: money.optional(), max_price: money.optional(), maxPrice: money.optional(),
  max_eta: eta.optional(), max_delivery_minutes: eta.optional(), maxEtaMinutes: eta.optional(),
  min_dish_rating: rating.optional(), min_spice_level: spice.optional(), max_spice_level: spice.optional(),
  quantity: quantity.optional(),
};

export const searchInput = z.object({
  ...menuFilters, city: city.optional(), cuisine: text.optional(), restaurant_name: text.optional(),
  name: text.optional(), min_rating: rating.optional(), minRating: rating.optional(),
  open_only: z.boolean().optional(), max_price_band: z.number().int().min(1).max(4).optional(),
  sort_by: z.enum(['rating', 'price', 'eta']).optional(),
  limit: z.number().int().min(1).max(30).optional(),
});

export const menuInput = z.object({ ...menuFilters, restaurant_id: id.optional(), restaurantId: id.optional() })
  .refine((value) => value.restaurant_id || value.restaurantId, 'restaurant_id is required.');

export const addInput = z.object({
  ...limits, dish_id: id.optional(), dishId: id.optional(), item_id: id.optional(),
  restaurant_id: id.optional(), restaurantId: id.optional(), quantity: quantity.optional(),
  operation: z.enum(['add', 'set', 'remove', 'replace', 'clear']).optional(),
  replace_dish_id: id.optional(), expected_revision: z.number().int().min(0).optional(),
  items: z.array(z.object({ dish_id: id, quantity, restaurant_id: id.optional() })).min(1).max(25).optional(),
}).refine((value) => {
  const single = value.dish_id || value.dishId || value.item_id;
  if (!value.items) return value.operation === 'clear' || Boolean(single);
  return !single && value.quantity === undefined && !value.replace_dish_id
    && [undefined, 'add', 'replace'].includes(value.operation);
}, 'Provide dish_id, use clear, or pass items for a batch add or replacement.');

export const previewInput = z.object({
  confirmation_id: id.optional(), confirmationId: id.optional(),
  confirm_high_value: z.boolean().optional(), expected_revision: z.number().int().min(0).optional(),
});

export const placeInput = z.object({ confirmation_id: id.optional(), confirmationId: id.optional() })
  .refine((value) => value.confirmation_id || value.confirmationId, 'confirmation_id is required.');

export const orderInput = z.object({ order_id: id.optional(), orderId: id.optional() })
  .refine((value) => value.order_id || value.orderId, 'order_id is required.');

export const restaurantOutput = z.object({
  id, name: z.string(), city: z.string(), cuisine: z.string(), rating: z.number(), is_open: z.boolean(),
  price_band: z.number(), open_hours: z.string(), lat: z.number(), lng: z.number(),
});

export const dishOutput = z.object({
  id, restaurant_id: id, name: z.string(), veg_type: vegType, jain_friendly: z.boolean(),
  spice_level: z.number(), allergens: z.array(z.string()), price: z.number(),
  prep_minutes: z.number(), rating: z.number(), eta_minutes: z.number(), eligible: z.boolean(),
  restriction: z.string().nullable(),
});

export const searchOutput = z.object({
  restaurants: z.array(restaurantOutput.extend({
    min_price: z.number(), eta_minutes: z.number(), matching_dishes: z.array(dishOutput),
  })),
});

export const menuOutput = z.object({ restaurant: restaurantOutput, dishes: z.array(dishOutput) });

const cartLineOutput = dishOutput.extend({
  quantity: z.number(), subtotal: z.number(), restaurant_name: z.string(),
});

export const cartOutput = z.object({
  items: z.array(cartLineOutput), total: z.number(), currency: z.literal('INR'), item_count: z.number(),
  eta_minutes: z.number().nullable(), revision: z.number(), budget: z.number(), constraints: z.object(limits),
});

export const previewOutput = z.object({
  confirmation_id: z.string(), expires_at: z.string(), cart: cartOutput, address: z.string(),
  requires_extra_confirmation: z.boolean(), message: z.string(),
});

export const orderOutput = z.object({
  order_id: id, status: z.enum(['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED', 'CANCELLED']),
  items: z.array(cartLineOutput), total: z.number(), currency: z.literal('INR'),
  eta_minutes: z.number(), address: z.string(), created_at: z.string(), updated_at: z.string(),
});
