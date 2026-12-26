import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { CommerceError } from './commerce.js';
import {
  searchInput, searchOutput, menuInput, menuOutput, addInput, cartOutput, previewInput,
  previewOutput, placeInput, orderInput, orderOutput,
} from './schemas.js';

export const tools = {
  search_restaurants: {
    title: 'Search restaurants', input: searchInput, output: searchOutput, action: 'search', readOnly: true,
    description: 'Find restaurants in your delivery city and matching dishes. Use dish_query for food and restaurant_name for a venue. Pass meal constraints such as max_total (INR), quantity, max_eta_minutes, min_spice_level, diet and exclude_allergens.',
  },
  get_menu: {
    title: 'Read menu', input: menuInput, output: menuOutput, action: 'menu', readOnly: true,
    description: 'Get a restaurant menu by restaurant_id. Check eligible before adding, or pass eligible_only to only show compatible items.',
  },
  add_to_cart: {
    title: 'Update cart', input: addInput, output: cartOutput, action: 'mutateCart',
    description: 'Add a dish_id and quantity, or send items with dish_id and quantity for an atomic add or replacement. Use set to change quantity, remove to delete, replace plus replace_dish_id to swap, replace alone to replace the cart, or clear to empty it. Use max_total only for an explicitly requested budget. Pass dietary, allergen, and ETA constraints so the cart can enforce them through checkout.',
  },
  view_cart: {
    title: 'View cart', input: z.object({}), output: cartOutput, action: 'viewCart', readOnly: true,
    description: 'Read the current user’s cart, quantities, delivery estimate, and total in rupees.',
  },
  preview_order: {
    title: 'Preview order', input: previewInput, output: previewOutput, action: 'preview',
    description: 'Show the returned cart, total, ETA, and address and get explicit approval. For totals over ₹2,000, ask the user to approve the spend, then pass confirm_high_value with the first confirmation_id and ask for final approval of the new preview.',
  },
  place_order: {
    title: 'Place order', input: placeInput, output: orderOutput, action: 'place', destructive: true,
    description: 'Place the previewed order only after explicit user approval of that exact preview. Requires a valid confirmation_id.',
  },
  track_order: {
    title: 'Track order', input: orderInput, output: orderOutput, action: 'track', readOnly: true,
    description: 'Get current status for an order_id that belongs to this user.',
  },
  cancel_order: {
    title: 'Cancel order', input: orderInput, output: orderOutput, action: 'cancel', destructive: true,
    description: 'Cancel an owned order_id while the order is placed or accepted. Only use after the user requests cancellation.',
  },
};

export function registerMcpRoute(app, commerce, authorizeBearer) {
  app.all('/mcp', (req, res, next) => {
    if (req.method !== 'OPTIONS') return next();
    return res.sendStatus(204);
  });
  app.all('/mcp', authorizeBearer, async (req, res) => {
    if (req.method !== 'POST') {
      res.set('Allow', 'POST');
      return res.status(405).json({ jsonrpc: '2.0', error: { code: -32000, message: 'Only POST is supported.' }, id: null });
    }
    const server = new McpServer({ name: 'Twiggy', version: '1.0.0' });
    for (const [name, tool] of Object.entries(tools)) {
      server.registerTool(name, {
        title: tool.title, description: tool.description, inputSchema: tool.input, outputSchema: tool.output,
        annotations: { readOnlyHint: tool.readOnly === true, destructiveHint: tool.destructive === true,
          openWorldHint: false },
      }, async (input) => {
        try {
          const data = commerce[tool.action](req.user, input);
          return { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data };
        } catch (error) {
          if (!(error instanceof CommerceError)) throw error;
          return { isError: true, content: [{ type: 'text', text: JSON.stringify({ code: error.code, message: error.message }) }] };
        }
      });
    }
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.once('close', () => { void server.close().catch(() => {}); });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (error) {
      console.error('MCP request failed', error);
      if (!res.headersSent) res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal error.' }, id: null });
    }
  });
}

export async function connectMcp(endpoint, token, clientName = 'Genie') {
  const transport = new StreamableHTTPClientTransport(new URL(endpoint), {
    requestInit: { headers: { Authorization: 'Bearer ' + token } },
  });
  const client = new Client({ name: clientName, version: '1.0.0' });
  await client.connect(transport);
  return client;
}

export function unpackToolResult(result) {
  if (!result.isError && result.structuredContent) return result.structuredContent;
  const text = result.content?.find((part) => part.type === 'text')?.text;
  if (result.isError) {
    let payload;
    try { payload = JSON.parse(text); } catch { payload = {}; }
    throw new CommerceError(payload.code ?? 'TOOL_ERROR', payload.message ?? text ?? 'The tool could not complete the request.');
  }
  return JSON.parse(text);
}
