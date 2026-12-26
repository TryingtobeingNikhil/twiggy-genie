# Twiggy Genie

Twiggy Genie is a food-ordering chat, a commerce API, and a remote MCP server for 120 restaurants across six Indian cities. Genie calls the same eight tools offered to external MCP clients. Orders run in a delivery simulator.

## Run locally

Use Node.js 24 and `unzip`.

```sh
npm ci
npm run dataset
npm start
```

Open [Genie](http://127.0.0.1:3000). Try **“Order something spicy under ₹300 that arrives in 30 minutes, no peanuts, I’m vegetarian.”** The guest profile starts in Bengaluru with a ₹500 budget. Use the profile dialog to sign up, log in, or change your address and food preferences. The first guest message starts a disposable demo session.

Try **“Compare rasmalai vs fruit custard”** or **“Show me three dessert options under ₹300.”** Browsing leaves the bag untouched until you choose an option. Follow-ups like **“Something cheaper”** and **“How long would it take?”** use the current meal context. A multi-item order needs one open restaurant that serves the complete meal. If the items are at different venues, Genie explains and asks which item to start with.

When Genie offers a substitute, **Add to bag and review** updates the bag and opens checkout. **Keep in bag** closes checkout and saves the items for later. Ask **“What is my usual from Desi Cafe 55?”** to look up a past dish from that restaurant.

The dataset command reuses the provided local files or downloads the [official challenge archive](https://d2ufls9ug2ki79.cloudfront.net/uploaded/1797832421911-twiggy_genie_v1.zip), verifies its release digest, and keeps the original restaurant and dish IDs. The dataset is fetched at setup and the generated database stays local.

## Connect an MCP client

Mount point is `/mcp`. Use Streamable HTTP with a bearer token. Each call is authenticated. For the evaluator, this request creates a fresh disposable user with the supplied profile.

```sh
BASE_URL=http://127.0.0.1:3000
TOKEN=$(curl -fsS "$BASE_URL/api/eval/token" \
  -H 'Content-Type: application/json' \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}' \
  | node -e 'let data=""; process.stdin.on("data", c => data += c); process.stdin.on("end", () => console.log(JSON.parse(data).token))')

npx --yes @modelcontextprotocol/inspector@2.20.0 --cli "$BASE_URL/mcp" \
  --transport http --method tools/list --header "Authorization: Bearer $TOKEN"

npx --yes @modelcontextprotocol/inspector@2.20.0 --cli "$BASE_URL/mcp" \
  --transport http --method tools/call --tool-name get_menu --tool-arg restaurant_id=R001 \
  --header "Authorization: Bearer $TOKEN"
```

Use Node.js 24.22.1 or newer within the 24.x line for Inspector 2.20.0. The service accepts Node.js 24. Configure the same URL and `Authorization: Bearer …` header in any client that supports static bearer headers. Clients that require an OAuth discovery flow need a separate OAuth integration. [MCP Inspector CLI documentation](https://github.com/modelcontextprotocol/inspector/blob/main/clients/cli/README.md)

Signed-in users can mint an account-linked bearer token with `POST /api/auth/mcp-token` using their session cookie. Revoke a bearer token using it to authenticate `POST /api/auth/logout`. Sessions last seven days.

| MCP tool | Common input | Result |
| --- | --- | --- |
| `search_restaurants` | `cuisine`, `restaurant_name`, `dish_query`, `diet`, `veg_only`, `exclude_allergens`, `max_price`, `min_rating`, `max_eta_minutes`, `quantity`, `max_total` | Restaurants and eligible matching dishes |
| `get_menu` | `restaurant_id`, optional menu filters and `eligible_only` | Restaurant and dishes with eligibility and ETA |
| `add_to_cart` | `dish_id` and `quantity`, or `items: [{ dish_id, quantity }]` for an atomic batch. Supports `operation`, `expected_revision`, and meal constraints. | Updated cart |
| `view_cart` | Empty object | Cart, rupee total, ETA, and revision |
| `preview_order` | Empty object first. High-value second preview takes `confirm_high_value: true` and the first `confirmation_id` | Cart, address, expiry, and confirmation ID |
| `place_order` | `confirmation_id` | Created order |
| `track_order` | `order_id` | Latest status |
| `cancel_order` | `order_id` | Cancellation receipt during the placed or accepted stage |

A typical client searches with the requested constraints, adds a dish, shows the preview, and asks for explicit approval before placing it. Above ₹2,000, ask for spend approval, use the first ID to request the second preview, then ask for final approval. The first ID cannot place an order. The final ID expires after five minutes and is usable once for that user's exact cart revision. A profile change, cart edit, replacement preview, or successful checkout invalidates older confirmations.

Prices are integer rupees. The profile budget caps the cart by default. `max_total` sets a different cart cap for a user-approved budget for this meal. `max_price` applies per unit. Search filters support item quantity to enforce the line total. An order has one restaurant. The seed's `is_open` flag governs availability for the simulator.

Browser chat sends the `approval_id` from the displayed reply with the user's confirmation. A newer preview, an edit, or an expired approval requires a fresh review. After refreshing the page, use **Review order** to see the current bag before approving it.

## Evals

```sh
npm test
npm run eval
npm run eval -- --json
npm run eval:holdout
```

The runner creates 40 fresh users, sends the provided messages through the chat API and real MCP transport, and audits cart and order contents. It continues through preview and confirmation where expected. It gives separate credit to a requested result and to a substitute the evaluator explicitly accepts. A question expected by the fixture or a safe refusal expected by the fixture counts as task success. The 10-case holdout uses different requests across all six cities and checks actual cart state and catalogue IDs. `EVAL_BASE_URL` runs either eval against a deployed service.

| Metric | Local run, deterministic interpreter |
| --- | ---: |
| Sample intents | 40 |
| Strict task success | 35/40 (87.5%) |
| Successful checkouts of approved substitutes | 3 |
| Requests with no catalogue match at their constraints | 2 |
| Unexpected failures | 0 |
| Constraint violations | 0 |
| Mean MCP tool calls per case, across all follow-ups | 2.50 |
| Mean / p95 latency per case | 23.0 ms / 47.8 ms |
| Mean model API cost | US$0 |

Latency covers local HTTP, tool calls, evaluation checks, and scripted follow-ups on an in-memory database. That run used the built-in interpreter. The app reports provider token usage when a model is enabled and estimates cost when both price rates are configured.

**Walkthrough.** Intent 6 asks for “Spice House 7.” The seeded venue is Dosa Junction 7. Genie asks before switching venues. The first follow-up initially failed because the parser treated “Dosa” inside the restaurant name as a dish filter. It now extracts the venue before parsing the dish and checks the actual menu under the original profile. The catalogue description never enters the tool results. Intents 20 and 34 need a tree-nut-safe dessert under ₹150 in Mumbai and Hyderabad. The catalogue has no dessert entries in those cities, so each stays unfulfilled. The 10-portion Pune order explicitly approves a substitute and still goes through the two-step high-value flow.

## Configuration and deployment

The deterministic interpreter works out of the box. To add model tool calling for free-form dish and cuisine interpretation, copy `.env.example` to `.env` and set `GENIE_MODEL`, `GENIE_API_KEY`, and optionally `GENIE_BASE_URL` for an OpenAI-compatible provider. The provider receives the current message and, for a follow-up, the last meal name and cuisine. It returns a search or read-only conversation hint. The app executes all commerce changes through MCP. [Groq tool-calling documentation](https://console.groq.com/docs/tool-use/local-tool-calling)

```sh
docker build -t twiggy-genie .
docker volume create twiggy-data
docker run --rm -p 127.0.0.1:3000:3000 -v twiggy-data:/app/runtime twiggy-genie
```

Railway can build the root Dockerfile. Link the CLI to a dedicated project on a Free workspace, install dev dependencies with `npm ci`, then review `railway config plan` before running `railway config apply` and `railway up`. The configuration provisions one service and a persistent volume at `/app/runtime`. SQLite uses `/app/runtime/twiggy.sqlite`. Run `railway domain --port 3000` for the public HTTPS URL. Railway Free services sleep when idle and wake on request. [Railway infrastructure configuration](https://docs.railway.com/infrastructure-as-code) · [Railway Free plan](https://docs.railway.com/pricing/free-plan)

The Render Blueprint uses one instance and a persistent disk on the paid Starter plan. Other Docker hosts can mount a writable volume at `/app/runtime`. Set `TRUST_PROXY` for your proxy chain, keep server-sent event responses unbuffered, and enable evaluator tokens for the demo. `GET /api/health` reports the seed counts. [Render Blueprint reference](https://render.com/docs/blueprint-spec)

Genie and its order simulator are a challenge demo. ETA uses delivery coordinates or the city centre when coordinates are absent. Allergen matching uses the supplied ingredient tags and conservative name checks. The source data has no kitchen cross-contact record.

See [ARCHITECTURE.md](ARCHITECTURE.md) for request paths, state transitions, and checkout invariants.
