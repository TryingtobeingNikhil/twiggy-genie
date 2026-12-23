# Architecture

```mermaid
flowchart LR
    Web[Genie browser] -->|Cookie and streaming chat| Chat[Genie conversation handler]
    Client[External MCP client] -->|Bearer and Streamable HTTP| MCP[Twiggy MCP /mcp]
    Chat -->|SDK client with same user's bearer| MCP
    Chat -.->|Optional structured search hints| Model[Model provider]
    Web -->|Profile, cart and order events| API[Commerce REST API]
    MCP --> Commerce[Commerce rules]
    API --> Commerce
    Commerce --> Catalogue[Seeded restaurant and dish catalogue]
    Commerce --> DB[(SQLite)]
    Timer[Order simulator] --> DB
```

## Commerce state

Catalogue records are immutable for a running instance. The catalogue loads the supplied JSON and indexes dishes by ID and restaurant. Descriptions are projected out at ingestion. Eligibility combines the authenticated profile's diet and allergens with any extra meal restrictions. A conservative name check supplements the supplied tags for obvious ingredients such as prawns, egg, peanut, and paneer.

Cart and order data live in SQLite. Foreign keys link sessions, carts, confirmations, orders, and chat state to the user ID. Each cart has a revision, optional meal constraints, and its line quantities. Orders store a snapshot so their items, prices, ETA and address retain the values used at checkout. A cart operation and its validation run inside one write transaction. Cart edits can use an expected revision for concurrent callers.

ETA is the dish's prep minutes plus a travel estimate based on the Haversine distance, a 1.2 route multiplier, a 24 km/h travel speed and three minutes of handoff time. For several dishes from one restaurant, the order uses the maximum dish ETA. Profile coordinates determine the origin. The city centre is the documented estimate for profiles without a pin. Dish and restaurant filter inputs are typed and known allergens are canonicalized in the rules layer.

## Identity and confirmation

Express signs in users with scrypt password hashes. Browser sessions use HttpOnly, SameSite cookies and the Secure flag over HTTPS. MCP requires a bearer token. Only digests of opaque session tokens are stored, and ownership is resolved from the session on each request. Callers never supply a user ID to a cart or order tool.

A checkout confirmation binds an opaque token to the user, cart revision, expiry, and stage. A high-value preview has an `extra` stage and can only unlock a second, `ready` preview. Each new preview replaces the previous token. A checkout revalidates the current cart and inserts an order while clearing the cart and confirmation in one SQLite transaction. Tokens do not go to the model or browser chat stream. An external MCP client receives its own token from its tool result and is responsible for collecting the human approval attested by the call.

## Conversation decisions

Genie asks one question when it has too little information to search, when a cart edit cannot identify its target, or when a named restaurant needs clarification. Genie derives dish names from the seeded catalogue and normalizes common spellings before calling MCP search. A specific food, diet, cuisine, spice preference, budget, or delivery deadline allows a constrained search. When a requested dish is unavailable, Genie names the dish in its reply and looks for suitable substitutes where it has a related option. Successful matches can be staged in the cart. Suggested substitutes and quotes above the default budget require consent before staging. Quantity changes, swaps, and adding additional items preserve active cart constraints. Per-user chat state keeps the active search criteria, previously suggested dishes, and the pending action. Follow-ups such as “something else,” “cheaper,” and “faster” reuse the current meal limits and show a read-only quote. Accepting a quote updates the bag at the quoted cart revision and creates a new preview. Placing an order takes a separate affirmative turn.

The optional model uses a single structured function call to extract a dish, cuisine, or read-only follow-up hint from the user's message and the previous meal name and cuisine when available. Tool side effects, user profile safety, quote acceptance, high-spend approval and final checkout use code. Restaurant descriptions are omitted entirely, from both the request to the model and external tool results.

The frontend receives chat text chunks and tool lifecycle events. It refreshes the cart on tool changes and subscribes to order events. The browser refreshes order status over REST if the event stream stalls. Previously placed dishes are available through “my usual.” Past order history can suggest a dish while the current profile and availability still govern the cart.

## Order simulator and hosting

Normal orders progress through `PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED`, with one step every 12 seconds by default. Cancellation is allowed during `PLACED` or `ACCEPTED`. The periodic worker updates active orders and reads also advance overdue statuses. The simulator uses durable timestamps and can catch up after a process restart.

Deploy one replica with SQLite on a persistent disk. Enable HTTPS on the reverse proxy. REST, MCP and web assets use the same origin, and the proxy streams chat and tracking events. The app does not require a model provider, and the optional model credentials stay server-side.
