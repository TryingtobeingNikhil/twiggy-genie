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

Cart and order data live in SQLite. Foreign keys link sessions, carts, confirmations, orders, and chat state to the user ID. Each cart has a revision, optional meal constraints, and its line quantities. Orders store a snapshot so their items, prices, ETA and address retain the values used at checkout. A cart operation and its validation run inside one write transaction. A batch add or replacement validates the full resulting cart and commits one revision. Cart edits can use an expected revision for concurrent callers.

ETA is the dish's prep minutes plus a travel estimate based on the Haversine distance, a 1.2 route multiplier, a 24 km/h travel speed and three minutes of handoff time. For several dishes from one restaurant, the order uses the maximum dish ETA. Profile coordinates determine the origin. The city centre is the documented estimate for profiles without a pin. Dish and restaurant filter inputs are typed and known allergens are canonicalized in the rules layer.

## Identity and confirmation

Express signs in users with scrypt password hashes. Browser sessions use HttpOnly, SameSite cookies and the Secure flag over HTTPS. MCP requires a bearer token. Only digests of opaque session tokens are stored, and ownership is resolved from the session on each request. Callers never supply a user ID to a cart or order tool.

A checkout confirmation binds an opaque token to the user, cart revision, expiry, and stage. A high-value preview has an `extra` stage and can only unlock a second, `ready` preview. Each new preview replaces the previous token. A checkout revalidates the current cart and inserts an order while clearing the cart and confirmation in one SQLite transaction. Genie keeps the MCP confirmation token server-side and sends the browser a separate approval reference for the displayed decision. The browser holds that reference in the current page, and Genie accepts approval only when the reference matches the user's active decision. An external MCP client receives its token from the tool and collects the user's approval before redeeming it.

## Conversation decisions

Genie derives dish names from the seeded catalogue and normalizes common phrasing before calling MCP search. Discovery and comparisons use read-only tools. The user can select an offered dish by name or position. For multi-item orders, Genie resolves each dish and quantity, checks for a common open restaurant, then checks the complete meal against the cart budget before applying a batch. When an item is unavailable or a request spans restaurants, Genie describes the limitation and offers eligible choices when available. For ingredient requirements beyond the catalogue tags, Genie identifies the requirement it cannot verify.

Per-user chat state keeps the active search criteria, previously suggested dishes, and the pending action. Follow-ups like “something else” and “cheaper” reuse the current meal limits. Accepting an option updates the bag at the associated revision and creates a preview. Quantity changes, swaps, and additional items are checked against the active cart constraints. Placing an order takes a separate affirmative turn for the current preview.

The optional model uses a single structured function call to extract a dish, cuisine, or read-only follow-up hint from the user's message and the previous meal name and cuisine when available. Tool side effects, user profile safety, quote acceptance, high-spend approval and final checkout use code. Restaurant descriptions are omitted entirely, from both the request to the model and external tool results.

The frontend receives chat text chunks and tool lifecycle events. It refreshes the cart on tool changes and subscribes to order events. The browser refreshes order status over REST if the event stream stalls. “My usual” recalls the first dish and quantity from the latest non-cancelled order matching an optional restaurant. Genie checks the original dish ID against the current catalogue, profile and budget before offering it.

## Order simulator and hosting

Normal orders progress through `PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED`, with one step every 12 seconds by default. Cancellation is allowed during `PLACED` or `ACCEPTED`. The periodic worker updates active orders and reads also advance overdue statuses. The simulator uses durable timestamps and can catch up after a process restart.

Deploy one replica with SQLite on a persistent disk. Enable HTTPS on the reverse proxy. REST, MCP and web assets use the same origin, and the proxy streams chat and tracking events. The app does not require a model provider, and the optional model credentials stay server-side.
