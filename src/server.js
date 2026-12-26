import express from 'express';
import { rateLimit } from 'express-rate-limit';
import { fileURLToPath } from 'node:url';
import { createAgent } from './agent.js';
import { allergens, cities, createCatalog } from './catalog.js';
import { CommerceError, createCommerce } from './commerce.js';
import { authenticate, createSession, createUser, getUser, hashPassword, openDatabase, tokenDigest, verifyPassword } from './db.js';
import { createInterpreter, createRequestParser } from './interpret.js';
import { registerMcpRoute, tools as mcpTools } from './mcp.js';
import { loginInput, profileInput, signupInput } from './schemas.js';
import { z } from 'zod';

const protectedCookie = 'twiggy_session';
const webRoot = fileURLToPath(new URL('../public', import.meta.url));
const iconRoot = fileURLToPath(new URL('../node_modules/lucide-static/icons', import.meta.url));
const chatInput = z.object({
  message: z.string().trim().min(1).max(1200),
  approval_id: z.uuid().optional(),
});

function input(schema, value) {
  const checked = schema.safeParse(value);
  if (!checked.success) throw new CommerceError('INVALID_INPUT',
    checked.error.issues.map((issue) => [issue.path.join('.'), issue.message].filter(Boolean).join(' — ')).join(' '));
  return checked.data;
}

function sessionCookie(req) {
  const entry = req.headers.cookie?.split(';').map((part) => part.trim())
    .find((part) => part.startsWith(protectedCookie + '='));
  return entry?.slice(protectedCookie.length + 1);
}

function bearer(req) {
  return req.headers.authorization?.match(/^Bearer ([A-Za-z0-9_-]+)$/i)?.[1];
}

function stream(res) {
  res.status(200).set({
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform', 'X-Accel-Buffering': 'no',
  });
  res.flushHeaders();
  return (type, data) => {
    if (!res.destroyed && !res.writableEnded) res.write('event: ' + type + '\ndata: ' + JSON.stringify(data) + '\n\n');
  };
}

export async function startServer({
  port = Number(process.env.PORT ?? 3000),
  host = process.env.HOST ?? '127.0.0.1',
  dbPath = process.env.DATABASE_PATH ?? 'runtime/twiggy.sqlite',
  orderStepMs = Number(process.env.ORDER_STEP_MS ?? 12000),
  confirmationMs = 300_000,
  now = Date.now,
  interpreter = createInterpreter(),
  enableEval = process.env.ENABLE_EVAL_TOKENS !== 'false',
  trustProxy = Number(process.env.TRUST_PROXY ?? 0),
} = {}) {
  const app = express();
  const db = openDatabase(dbPath);
  const catalog = createCatalog();
  const commerce = createCommerce({ db, catalog, now, confirmationMs, orderStepMs });
  const chatLocks = new Set();
  const liveStreams = new Set();
  const allowedMcpOrigins = new Set((process.env.MCP_ALLOWED_ORIGINS ?? '').split(',').map((value) => value.trim()));
  let server;
  const interpret = createRequestParser(catalog.dishes.values());
  const modelAgent = createAgent({ db, commerce, interpret, interpreter,
    endpoint: () => 'http://127.0.0.1:' + server.address().port + '/mcp' });

  app.disable('x-powered-by');
  app.set('trust proxy', trustProxy);
  app.use((req, res, next) => {
    res.set({
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'same-origin',
      'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; style-src 'self'; font-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
    });
    if (req.path === '/mcp' && req.headers.origin) {
      const origin = req.headers.origin;
      const sameOrigin = origin === req.protocol + '://' + req.get('host');
      if (!sameOrigin && !allowedMcpOrigins.has(origin)) {
        return res.status(403).json({ jsonrpc: '2.0', error: { code: -32000, message: 'Origin is not allowed.' }, id: null });
      }
      res.set({
        'Access-Control-Allow-Origin': origin,
        'Access-Control-Allow-Methods': 'POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Authorization, Content-Type, MCP-Protocol-Version, MCP-Method, MCP-Name',
        'Access-Control-Expose-Headers': 'MCP-Protocol-Version',
        Vary: 'Origin',
      });
    }
    if (req.path.startsWith('/api/') && !['GET', 'HEAD', 'OPTIONS'].includes(req.method)
        && req.get('sec-fetch-site') === 'cross-site') {
      return res.status(403).json({ error: { code: 'CROSS_SITE', message: 'Cross-site requests are not allowed.' } });
    }
    if (req.path.startsWith('/api/') || req.path === '/mcp') res.set('Cache-Control', 'no-store');
    return next();
  });
  app.use(express.json({ limit: '32kb' }));

  const authLimit = rateLimit({ windowMs: 60_000, limit: 15, standardHeaders: 'draft-8', legacyHeaders: false });
  const evalLimit = rateLimit({ windowMs: 60_000, limit: 90, standardHeaders: 'draft-8', legacyHeaders: false });
  const chatLimit = rateLimit({ windowMs: 60_000, limit: 120, standardHeaders: 'draft-8', legacyHeaders: false });
  const protect = (bearerOnly = false) => (req, res, next) => {
    req.token = bearer(req) ?? (!bearerOnly ? sessionCookie(req) : undefined);
    req.user = authenticate(db, req.token);
    if (req.user) return next();
    if (bearerOnly) {
      res.set('WWW-Authenticate', 'Bearer realm="Twiggy MCP"');
      return res.status(401).json({ jsonrpc: '2.0', error: { code: -32000, message: 'A valid Twiggy bearer token is required.' }, id: null });
    }
    return res.status(401).json({ error: { code: 'AUTH_REQUIRED', message: 'Log in or start a demo to continue.' } });
  };
  const authorize = protect();
  const cookieOptions = (req) => ({ httpOnly: true, sameSite: 'lax', secure: req.secure, path: '/' });
  function signIn(req, res, result, status = 200) {
    res.cookie(protectedCookie, result.token, { ...cookieOptions(req), maxAge: 7 * 24 * 60 * 60 * 1000 });
    return res.status(status).json({ user: result.user });
  }

  app.get('/api/health', (_, res) => res.json({ status: 'ok', restaurants: catalog.restaurants.size, dishes: catalog.dishes.size }));
  app.get('/api/options', (_, res) => res.json({ cities, allergens }));
  app.post('/api/auth/signup', authLimit, async (req, res) => {
    const { email, password, profile } = input(signupInput, req.body);
    if (!profile.address || profile.address.endsWith('city centre (demo)')) {
      throw new CommerceError('ADDRESS_REQUIRED', 'Enter a delivery address.');
    }
    try {
      return signIn(req, res, createUser(db, profile, email, await hashPassword(password)), 201);
    } catch (error) {
      if (error.errcode === 2067) throw new CommerceError('EMAIL_EXISTS', 'An account already uses that email.', 409);
      throw error;
    }
  });
  app.post('/api/auth/login', authLimit, async (req, res) => {
    const { email, password } = input(loginInput, req.body);
    const account = db.prepare('SELECT id, password FROM users WHERE email = ?').get(email);
    if (!await verifyPassword(password, account?.password)) {
      throw new CommerceError('BAD_CREDENTIALS', 'That email and password do not match.', 401);
    }
    return signIn(req, res, { user: getUser(db, account.id), token: createSession(db, account.id) });
  });
  app.post('/api/auth/demo', authLimit, (req, res) => {
    const profile = input(profileInput, { city: 'Bengaluru', diet: 'veg', budget: 500, ...req.body });
    return signIn(req, res, createUser(db, profile), 201);
  });
  app.post('/api/auth/logout', authorize, (req, res) => {
    db.prepare('DELETE FROM sessions WHERE digest = ?').run(tokenDigest(req.token));
    res.clearCookie(protectedCookie, cookieOptions(req)).status(204).end();
  });
  if (enableEval) app.post('/api/eval/token', evalLimit, (req, res) => {
    const profile = input(profileInput, req.body);
    const { token } = createUser(db, profile);
    res.json({ token });
  });
  app.post('/api/auth/mcp-token', authLimit, authorize, (req, res) => {
    res.json({ token: createSession(db, req.user.id) });
  });
  app.get('/api/profile', authorize, (req, res) => res.json({ user: req.user }));
  app.put('/api/profile', authorize, (req, res) => {
    if (chatLocks.has(req.user.id)) throw new CommerceError('CHAT_BUSY', 'Wait for Genie to finish this reply.', 409);
    const profile = input(profileInput, req.body);
    return res.json({ user: commerce.changeProfile(req.user, profile) });
  });

  function apiTool(name, req, res, value = req.body ?? {}) {
    const tool = mcpTools[name];
    return res.json(commerce[tool.action](req.user, input(tool.input, value)));
  }
  app.post('/api/restaurants/search', authorize, (req, res) => apiTool('search_restaurants', req, res));
  app.get('/api/restaurants/:id/menu', authorize, (req, res) => apiTool('get_menu', req, res, { restaurant_id: req.params.id }));
  app.get('/api/cart', authorize, (req, res) => apiTool('view_cart', req, res, {}));
  app.post('/api/cart/items', authorize, (req, res) => apiTool('add_to_cart', req, res));
  app.post('/api/orders/preview', authorize, (req, res) => apiTool('preview_order', req, res));
  app.post('/api/orders', authorize, (req, res) => apiTool('place_order', req, res));
  app.get('/api/orders', authorize, (req, res) => res.json({ orders: commerce.listOrders(req.user) }));
  app.get('/api/orders/:id', authorize, (req, res) => apiTool('track_order', req, res, { order_id: req.params.id }));
  app.post('/api/orders/:id/cancel', authorize, (req, res) => apiTool('cancel_order', req, res, { order_id: req.params.id }));

  app.get('/api/order-events', authorize, (req, res) => {
    const send = stream(res);
    const delivered = new Map();
    function sendUpdates() {
      if (!authenticate(db, req.token)) return res.end();
      for (const order of commerce.listOrders(req.user)) {
        if (delivered.get(order.order_id) === order.status) continue;
        delivered.set(order.order_id, order.status);
        send('order', order);
      }
    }
    sendUpdates();
    const interval = setInterval(sendUpdates, 1000);
    const ping = setInterval(() => send('heartbeat', {}), 4000);
    liveStreams.add(res);
    res.once('close', () => { clearInterval(interval); clearInterval(ping); liveStreams.delete(res); });
  });
  app.post('/api/chat', chatLimit, authorize, async (req, res) => {
    const { message, approval_id: approvalId } = input(chatInput, req.body);
    if (chatLocks.has(req.user.id)) throw new CommerceError('CHAT_BUSY', 'Genie is still working on your last request.', 409);
    chatLocks.add(req.user.id);
    const emit = stream(res);
    try {
      const result = await modelAgent({ user: req.user, token: req.token, message, approvalId, emit });
      for (const chunk of result.text.match(/.{1,32}(?:\s|$)|\S+/g) ?? []) {
        emit('delta', { text: chunk });
        if (req.get('X-Genie-UI') === 'true') await new Promise((done) => setTimeout(done, 24));
      }
      emit('done', result);
    } catch (error) {
      console.error('Chat request failed', error);
      emit('error', { message: 'Genie couldn’t complete that request. Check your cart and try again.' });
    } finally {
      chatLocks.delete(req.user.id);
      res.end();
    }
  });
  registerMcpRoute(app, commerce, protect(true));

  app.use('/font-instrument', express.static(fileURLToPath(new URL(
    '../node_modules/@fontsource-variable/instrument-sans/files', import.meta.url)), { maxAge: '1d' }));
  app.use('/font-serif', express.static(fileURLToPath(new URL(
    '../node_modules/@fontsource-variable/fraunces/files', import.meta.url)), { maxAge: '1d' }));
  app.use('/icons', express.static(iconRoot, { fallthrough: false, maxAge: '1d' }));
  app.use(express.static(webRoot, { etag: true }));
  app.use((req, res) => res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Route not found.' } }));
  app.use((error, req, res, next) => {
    if (res.headersSent) return next(error);
    const expected = error instanceof CommerceError;
    const invalid = error.status === 400 || error.status === 413;
    if (!expected && !invalid && !error.status) console.error(error);
    return res.status(expected || invalid || error.status === 404 ? error.status : 500).json({
      error: { code: error.code ?? (invalid ? 'INVALID_INPUT' : 'SERVER_ERROR'),
        message: expected || invalid ? error.message : 'Unable to complete the request.' },
    });
  });

  await new Promise((resolve, reject) => {
    server = app.listen(port, host, (error) => error ? reject(error) : resolve());
  });
  const timer = setInterval(() => {
    try { commerce.simulate(); } catch (error) { console.error('Order simulator failed', error); }
  }, Math.min(orderStepMs, 2000));
  timer.unref();
  return {
    app, db, commerce, server,
    url: 'http://127.0.0.1:' + server.address().port,
    async close() {
      clearInterval(timer);
      for (const res of liveStreams) res.end();
      await new Promise((resolve) => server.close(resolve));
      db.close();
    },
  };
}
