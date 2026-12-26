const byId = (id) => document.getElementById(id);
const money = (amount) => '₹' + Number(amount).toLocaleString('en-IN');
const labels = { veg: 'Vegetarian', nonveg: 'Non-vegetarian', jain: 'Jain', eggetarian: 'Eggetarian' };
const allergyNames = { peanut: 'Peanut', tree_nut: 'Tree nut', dairy: 'Dairy', gluten: 'Gluten', soy: 'Soy', egg: 'Egg', shellfish: 'Shellfish' };
const tools = {
  search_restaurants: ['Search restaurants', 'search'],
  get_menu: ['Check menu', 'utensils'],
  add_to_cart: ['Update bag', 'shopping-bag'],
  view_cart: ['Check bag', 'shopping-bag'],
  preview_order: ['Preview order', 'clipboard-list'],
  place_order: ['Place order', 'circle-check'],
  track_order: ['Track order', 'truck'],
  cancel_order: ['Cancel order', 'x'],
};
const orderStatus = {
  PLACED: 'Placed', ACCEPTED: 'Accepted', PREPARING: 'Preparing',
  OUT_FOR_DELIVERY: 'Out for delivery', DELIVERED: 'Delivered', CANCELLED: 'Cancelled',
};
const orderStages = Object.keys(orderStatus).filter((status) => status !== 'CANCELLED');
const compactLayout = matchMedia('(max-width: 930px)');
const initialProfile = { city: 'Bengaluru', diet: 'veg', allergens: [], budget: 500 };
const state = { user: null, profile: initialProfile, cart: null, busy: false, tab: 'chat', accountTab: 'profile',
  orders: new Map(), watched: new Set(), orderMessages: new Map(), feed: null, feedTimer: null, approvalId: null };

function element(tag, className, content) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (content !== undefined) node.textContent = content;
  return node;
}

function icon(name) {
  const image = element('img');
  image.alt = '';
  image.src = '/icons/' + name + '.svg';
  return image;
}

async function api(path, options = {}) {
  const headers = options.body ? { 'Content-Type': 'application/json', ...options.headers } : options.headers;
  const response = await fetch('/api' + path, { ...options, headers,
    body: options.body ? JSON.stringify(options.body) : undefined });
  if (response.status === 204) return null;
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error?.message ?? 'Request failed. Try again in a moment.');
  return data;
}

function scrollChat() {
  const scroller = byId('chat-scroll');
  scroller.scrollTop = scroller.scrollHeight;
}

function showUser(user) {
  state.user = user;
  state.profile = user?.profile ?? initialProfile;
  byId('location-name').textContent = state.profile.city;
  byId('diet-summary').textContent = labels[state.profile.diet];
  byId('allergy-summary').textContent = state.profile.allergens.length
    ? state.profile.allergens.map((item) => allergyNames[item] ?? item).join(', ') : 'None set';
  byId('budget-summary').textContent = money(state.profile.budget);
  const name = user?.email?.split('@')[0] ?? (user ? 'Demo guest' : 'Guest');
  byId('account-name').textContent = name;
  byId('avatar').textContent = name.charAt(0).toUpperCase();
  byId('logout').hidden = !user;
}

function renderCart(cart) {
  state.cart = cart;
  const count = cart?.item_count ?? 0;
  const total = cart?.total ?? 0;
  byId('cart-count').textContent = count + (count === 1 ? ' item' : ' items');
  byId('cart-total').textContent = money(total);
  byId('cart-footer').hidden = !count;
  byId('nav-cart-count').textContent = count > 99 ? '99+' : count;
  byId('nav-cart-count').hidden = !count;
  byId('mobile-cart').setAttribute('aria-label', 'Open bag, ' + count + (count === 1 ? ' item' : ' items'));
  byId('review-btn').disabled = !count || state.busy;
  const body = byId('cart-body');
  if (!count) {
    const empty = element('div', 'cart-empty');
    const graphic = element('div', 'empty-mark');
    graphic.append(icon('shopping-bag'));
    const start = element('button', 'secondary-button', 'Start an order');
    start.type = 'button';
    start.addEventListener('click', focusComposer);
    empty.append(graphic, element('strong', '', 'Your bag is empty'),
      element('p', '', 'Ask Genie for a meal to get started.'), start);
    body.replaceChildren(empty);
    return;
  }

  const restaurant = element('div', 'cart-store', cart.items[0].restaurant_name);
  const items = cart.items.map((item) => {
    const node = element('article', 'cart-item');
    const metadata = [labels[item.veg_type] ?? (item.veg_type === 'egg' ? 'Contains egg' : item.veg_type),
      item.jain_friendly ? 'Jain-friendly' : null, item.spice_level + '/5 spice'].filter(Boolean).join(', ');
    const price = element('div', 'cart-line-price');
    price.append(element('span', '', item.quantity + ' × ' + money(item.price)), element('strong', '', money(item.subtotal)));
    node.append(element('strong', '', item.name), element('small', '', metadata), price);
    return node;
  });
  const estimate = element('p', 'cart-eta');
  estimate.append(icon('clock'), document.createTextNode('About ' + cart.eta_minutes + ' min for delivery'));
  body.replaceChildren(restaurant, ...items, estimate);
}

function showTab(tab) {
  state.tab = tab;
  byId('chat-panel').hidden = tab !== 'chat';
  byId('orders-panel').hidden = tab !== 'orders';
  for (const [id, active] of [['chat-nav', tab === 'chat'], ['orders-nav', tab === 'orders']]) {
    byId(id).classList.toggle('active', active);
    if (active) byId(id).setAttribute('aria-current', 'page');
    else byId(id).removeAttribute('aria-current');
  }
  if (tab === 'orders') {
    renderOrders();
    if (state.user) api('/orders').then(({ orders }) => orders.forEach((order) => recordOrder(order))).catch(() => {});
  } else {
    scrollChat();
  }
}

function progressOrder(status, container) {
  const index = orderStages.indexOf(status);
  if (index === -1) return;
  const progress = element('ol', 'order-progress');
  progress.setAttribute('aria-label', 'Order progress');
  for (const [position, stage] of orderStages.entries()) {
    const step = element('li', position === index ? 'current' : position < index ? 'complete' : '');
    if (position === index) step.setAttribute('aria-current', 'step');
    step.append(element('span', 'sr-only', orderStatus[stage]));
    progress.append(step);
  }
  container.append(progress);
}

function renderOrders() {
  const container = byId('orders-list');
  const orders = [...state.orders.values()].sort((a, b) => b.created_at.localeCompare(a.created_at));
  if (!orders.length) {
    const empty = element('div', 'orders-empty');
    const start = element('button', 'text-button', 'Order with Genie');
    start.type = 'button';
    start.addEventListener('click', focusComposer);
    empty.append(element('strong', '', 'You haven’t placed an order yet.'),
      element('p', '', 'Once you place an order, you can track it here.'), start);
    container.replaceChildren(empty);
    return;
  }
  container.replaceChildren(...orders.map((order) => {
    const card = element('article', 'order-list-card');
    const head = element('div', 'order-list-head');
    head.append(element('h2', '', order.items[0].restaurant_name), element('span', 'order-status', orderStatus[order.status]));
    card.append(head, element('p', '', order.items.map((item) => item.quantity + ' × ' + item.name).join(', ')),
      element('p', '', money(order.total) + '  •  ' + order.address));
    progressOrder(order.status, card);
    const controls = element('div', 'order-controls');
    const track = element('button', 'text-button', 'Track in chat');
    track.type = 'button';
    track.addEventListener('click', () => sendMessage('Track order ' + order.order_id));
    controls.append(track);
    if (['PLACED', 'ACCEPTED'].includes(order.status)) {
      const cancel = element('button', 'text-button danger', 'Cancel order');
      cancel.type = 'button';
      cancel.addEventListener('click', () => sendMessage('Cancel order ' + order.order_id));
      controls.append(cancel);
    }
    card.append(controls);
    return card;
  }));
}

function recordOrder(order, chatWatch = false) {
  const previous = state.orders.get(order.order_id);
  if (previous && previous.updated_at > order.updated_at) return;
  state.orders.set(order.order_id, order);
  if (chatWatch) state.watched.add(order.order_id);
  if (state.tab === 'orders' && previous?.status !== order.status) renderOrders();
  if (state.watched.has(order.order_id) && (!state.orderMessages.has(order.order_id) || previous?.status !== order.status)) {
    let note = state.orderMessages.get(order.order_id);
    if (!note) {
      note = element('article', 'order-note');
      byId('messages').append(note);
      state.orderMessages.set(order.order_id, note);
    }
    note.replaceChildren(element('strong', '', orderStatus[order.status]),
      element('p', '', order.items[0].restaurant_name + '  •  ' + money(order.total)));
    progressOrder(order.status, note);
    if (chatWatch || !state.busy) scrollChat();
  }
}

function stopOrderFeed() {
  state.feed?.close();
  clearInterval(state.feedTimer);
  state.feed = null;
}

function connectOrderFeed() {
  stopOrderFeed();
  if (!state.user) return;
  const feed = new EventSource('/api/order-events');
  state.feed = feed;
  let lastActivity = Date.now();
  feed.addEventListener('heartbeat', () => { lastActivity = Date.now(); });
  feed.addEventListener('order', (event) => {
    lastActivity = Date.now();
    recordOrder(JSON.parse(event.data));
  });
  state.feedTimer = setInterval(async () => {
    const tracking = [...state.watched].some((id) => !['DELIVERED', 'CANCELLED'].includes(state.orders.get(id)?.status));
    if ((state.tab !== 'orders' && !tracking) || Date.now() - lastActivity < 6500) return;
    try {
      const { orders } = await api('/orders');
      if (state.feed === feed) orders.forEach((order) => recordOrder(order));
    } catch { /* The next stream event or refresh can recover a temporary network failure. */ }
  }, 2500);
}

async function ensureSession() {
  if (state.user) return;
  const { user } = await api('/auth/demo', { method: 'POST', body: state.profile });
  showUser(user);
  connectOrderFeed();
}

function createReply() {
  const section = element('article', 'message-genie');
  const badge = element('span', 'assistant-icon');
  badge.append(icon('utensils'));
  badge.setAttribute('aria-label', 'Genie');
  const content = element('div', 'message-content');
  const trace = element('details', 'tool-trace');
  trace.hidden = true;
  const summary = element('summary', '', 'Tool activity');
  trace.append(summary);
  const text = element('div', 'message-text');
  content.append(trace, text);
  section.append(badge, content);
  byId('messages').append(section);
  return { text, content, trace, summary, toolRuns: new Map() };
}

function updateTrace(reply, data) {
  const [title, glyph] = tools[data.name] ?? [data.name, 'wrench'];
  if (!reply.toolRuns.has(data.run)) {
    const row = element('div', 'tool-line');
    const status = element('span', 'tool-status');
    row.append(icon(glyph), element('span', '', title), status);
    reply.trace.append(row);
    reply.toolRuns.set(data.run, status);
  }
  reply.trace.hidden = false;
  reply.summary.textContent = 'Tool activity (' + reply.toolRuns.size + ')';
  reply.toolRuns.get(data.run).textContent = { running: 'Working…', done: 'Done', error: 'Couldn’t complete' }[data.status];
}

function addPreview(reply, preview) {
  const card = element('div', 'preview-card');
  card.append(element('strong', '', preview.requires_extra_confirmation ? 'High-value order preview' : 'Order preview'));
  card.append(element('p', 'preview-restaurant', preview.cart.items[0].restaurant_name));
  for (const item of preview.cart.items) {
    const row = element('p', 'preview-row');
    row.append(element('span', '', item.quantity + ' × ' + item.name), element('span', '', money(item.subtotal)));
    card.append(row);
  }
  const total = element('p', 'preview-row preview-total');
  total.append(element('span', '', 'Total'), element('span', '', money(preview.cart.total)));
  card.append(total, element('p', '', 'About ' + preview.cart.eta_minutes + ' min to ' + preview.address));
  reply.content.insertBefore(card, reply.text);
}

function addConfirmation(reply, result) {
  const labels = {
    preview: 'Yes, place order', spend: 'Yes, approve spend',
    offer: result.replaces_bag ? 'Replace bag and review' : 'Add to bag and review',
  };
  const nextAction = result.nextAction ?? result.outcome;
  const id = result.approval_id;
  if (!id) return;
  const actions = element('div', 'confirm-actions');
  function button(label, message, style) {
    const control = element('button', style, label);
    control.type = 'button';
    control.addEventListener('click', () => sendMessage(message, id));
    actions.append(control);
  }
  if (result.options?.length && result.outcome === 'options') {
    result.options.forEach((option, index) => button('Choose ' + (index + 1), 'Option ' + (index + 1), 'secondary-button'));
  } else if (labels[nextAction]) {
    button(labels[nextAction], 'Yes', 'primary-button');
    button(nextAction === 'offer' ? 'No thanks' : 'Keep in bag', 'No thanks', 'secondary-button');
  }
  if (actions.childElementCount) reply.content.append(actions);
}

async function readStream(response, onEvent) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let pending = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    pending += decoder.decode(value, { stream: true });
    const frames = pending.split('\n\n');
    pending = frames.pop();
    for (const frame of frames) {
      const name = frame.match(/^event: (.+)$/m)?.[1];
      const data = frame.match(/^data: (.+)$/m)?.[1];
      if (name && data) onEvent(name, JSON.parse(data));
    }
  }
}

async function sendMessage(message, approvalId = state.approvalId) {
  const text = message.trim();
  if (!text || state.busy) return;
  state.approvalId = null;
  for (const actions of document.querySelectorAll('.confirm-actions')) actions.remove();
  showTab('chat');
  closeCart();
  state.busy = true;
  byId('send-btn').disabled = true;
  byId('review-btn').disabled = true;
  byId('welcome').hidden = true;
  byId('suggestions').hidden = true;
  byId('chat-panel').classList.add('is-active');
  byId('message').placeholder = 'Message Genie…';
  byId('message').value = '';
  resizeMessage();
  byId('messages').append(element('div', 'message-user', text));
  const reply = createReply();
  reply.text.textContent = 'Thinking…';
  scrollChat();
  let finish = false;
  let streaming = false;
  try {
    await ensureSession();
    const response = await fetch('/api/chat', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Genie-UI': 'true' },
      body: JSON.stringify({ message: text, approval_id: approvalId ?? undefined }),
    });
    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      throw new Error(data.error?.message ?? 'Genie is busy. Try again in a moment.');
    }
    await readStream(response, (event, data) => {
      if (event === 'tool') updateTrace(reply, data);
      if (event === 'cart') renderCart(data);
      if (event === 'preview') addPreview(reply, data);
      if (event === 'order') recordOrder(data, true);
      if (event === 'delta') {
        if (!streaming) reply.text.textContent = '';
        streaming = true;
        reply.text.append(document.createTextNode(data.text));
      }
      if (event === 'done') {
        finish = true;
        reply.text.textContent = data.text;
        state.approvalId = data.approval_id ?? null;
        addConfirmation(reply, data);
      }
      if (event === 'error') throw new Error(data.message);
      scrollChat();
    });
    if (!finish) throw new Error('The connection dropped before the reply was complete. Check your cart before retrying.');
  } catch (error) {
    reply.text.textContent = error.message;
  } finally {
    state.busy = false;
    byId('send-btn').disabled = false;
    byId('review-btn').disabled = !state.cart?.item_count;
    byId('message').focus({ preventScroll: true });
    scrollChat();
  }
}

function resizeMessage() {
  const field = byId('message');
  field.style.height = 'auto';
  field.style.height = Math.min(119, field.scrollHeight) + 'px';
}

function focusComposer() {
  closeCart();
  showTab('chat');
  byId('message').focus();
}

function openCart() {
  const cart = byId('cart-panel');
  cart.classList.add('open');
  cart.setAttribute('role', 'dialog');
  cart.setAttribute('aria-modal', 'true');
  byId('drawer-scrim').hidden = false;
  byId('mobile-cart').setAttribute('aria-expanded', 'true');
  byId('topbar').inert = byId('main').inert = true;
  byId('close-cart').focus();
}

function closeCart(restoreFocus = false) {
  const cart = byId('cart-panel');
  if (!cart.classList.contains('open')) return;
  cart.classList.remove('open');
  cart.removeAttribute('role');
  cart.removeAttribute('aria-modal');
  byId('drawer-scrim').hidden = true;
  byId('mobile-cart').setAttribute('aria-expanded', 'false');
  byId('topbar').inert = byId('main').inert = false;
  if (restoreFocus) byId('mobile-cart').focus();
}

function fillProfile() {
  const profile = state.profile;
  for (const field of ['city', 'diet', 'budget']) byId(field).value = profile[field];
  byId('address').value = profile.address && !profile.address.endsWith('(demo)') ? profile.address : '';
  for (const field of ['lat', 'lng']) byId(field).value = profile.address?.endsWith('(demo)') ? '' : (profile[field] ?? '');
  for (const checkbox of document.querySelectorAll('[name="allergen"]')) checkbox.checked = profile.allergens.includes(checkbox.value);
}

function accountTab(tab) {
  state.accountTab = tab;
  const withCredentials = tab !== 'profile';
  byId('credentials').hidden = !withCredentials;
  byId('profile-fields').hidden = tab === 'login';
  byId('email').required = byId('password').required = withCredentials;
  byId('address').required = tab === 'signup';
  byId('city').required = byId('budget').required = tab !== 'login';
  byId('password').autocomplete = tab === 'signup' ? 'new-password' : 'current-password';
  byId('account-save').textContent = { profile: 'Save preferences', login: 'Log in', signup: 'Create account' }[tab];
  byId('account-error').hidden = true;
  for (const button of document.querySelectorAll('[data-account-tab]')) button.classList.toggle('selected', button.dataset.accountTab === tab);
}

function openAccount(event) {
  fillProfile();
  accountTab('profile');
  byId('account-dialog').showModal();
  if (event.currentTarget.id === 'location-btn') byId('city').focus();
}

function formProfile() {
  const address = byId('address').value.trim();
  return {
    city: byId('city').value, diet: byId('diet').value, budget: Number(byId('budget').value),
    allergens: [...document.querySelectorAll('[name="allergen"]:checked')].map((input) => input.value),
    address: address || undefined, lat: byId('lat').value === '' ? undefined : Number(byId('lat').value),
    lng: byId('lng').value === '' ? undefined : Number(byId('lng').value),
  };
}

function resetConversation() {
  state.approvalId = null;
  state.orders.clear();
  state.watched.clear();
  state.orderMessages.clear();
  byId('messages').replaceChildren();
  byId('welcome').hidden = false;
  byId('suggestions').hidden = false;
  byId('chat-panel').classList.remove('is-active');
  byId('message').placeholder = 'What are you craving?';
  renderCart(null);
}

byId('chat-form').addEventListener('submit', (event) => {
  event.preventDefault();
  void sendMessage(byId('message').value);
});
byId('message').addEventListener('input', resizeMessage);
byId('message').addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    void sendMessage(byId('message').value);
  }
});
for (const button of document.querySelectorAll('[data-prompt]')) {
  button.addEventListener('click', () => sendMessage(button.dataset.prompt));
}
for (const id of ['account-btn', 'edit-preferences', 'location-btn']) byId(id).addEventListener('click', openAccount);
byId('close-account').addEventListener('click', () => byId('account-dialog').close());
byId('mobile-cart').addEventListener('click', openCart);
for (const id of ['close-cart', 'drawer-scrim']) byId(id).addEventListener('click', () => closeCart(true));
compactLayout.addEventListener('change', () => { if (!compactLayout.matches) closeCart(); });
byId('cart-panel').addEventListener('keydown', (event) => {
  const cart = event.currentTarget;
  if (!cart.classList.contains('open')) return;
  if (event.key === 'Escape') {
    event.preventDefault();
    closeCart(true);
  }
  if (event.key !== 'Tab') return;
  const controls = [...cart.querySelectorAll('button:not(:disabled)')].filter((button) => button.getClientRects().length);
  const boundary = event.shiftKey ? controls[0] : controls.at(-1);
  if (document.activeElement === boundary) {
    event.preventDefault();
    (event.shiftKey ? controls.at(-1) : controls[0]).focus();
  }
});
byId('chat-nav').addEventListener('click', () => showTab('chat'));
byId('orders-nav').addEventListener('click', () => showTab('orders'));
byId('review-btn').addEventListener('click', () => sendMessage('Review order'));
byId('city').addEventListener('change', () => { byId('lat').value = ''; byId('lng').value = ''; });

for (const [key, label] of Object.entries(allergyNames)) {
  const check = element('label', 'check');
  const input = element('input');
  input.type = 'checkbox';
  input.name = 'allergen';
  input.value = key;
  check.append(input, document.createTextNode(label));
  byId('allergy-options').append(check);
}
for (const button of document.querySelectorAll('[data-account-tab]')) {
  button.addEventListener('click', () => accountTab(button.dataset.accountTab));
}

byId('account-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  if (state.busy) return;
  const tab = state.accountTab;
  byId('account-error').hidden = true;
  byId('account-save').disabled = true;
  try {
    const credentials = { email: byId('email').value, password: byId('password').value };
    const profile = formProfile();
    let payload;
    if (tab === 'profile') {
      payload = state.user ? await api('/profile', { method: 'PUT', body: profile })
        : await api('/auth/demo', { method: 'POST', body: profile });
    } else {
      payload = await api('/auth/' + tab, {
        method: 'POST', body: tab === 'signup' ? { ...credentials, profile } : credentials,
      });
      resetConversation();
    }
    showUser(payload.user);
    renderCart(await api('/cart'));
    state.approvalId = null;
    for (const actions of document.querySelectorAll('.confirm-actions')) actions.remove();
    connectOrderFeed();
    byId('password').value = '';
    byId('account-dialog').close();
  } catch (error) {
    byId('account-error').textContent = error.message;
    byId('account-error').hidden = false;
  } finally {
    byId('account-save').disabled = false;
  }
});

byId('logout').addEventListener('click', async () => {
  if (state.busy) return;
  try {
    await api('/auth/logout', { method: 'POST' });
    stopOrderFeed();
    showUser(null);
    resetConversation();
    showTab('chat');
    byId('account-dialog').close();
  } catch (error) {
    byId('account-error').textContent = error.message;
    byId('account-error').hidden = false;
  }
});

async function restoreSession() {
  try {
    const { user } = await api('/profile');
    if (state.user) return;
    showUser(user);
    renderCart(await api('/cart'));
    connectOrderFeed();
  } catch { /* A new visitor uses Genie as a guest. */ }
}

renderCart(null);
await restoreSession();
