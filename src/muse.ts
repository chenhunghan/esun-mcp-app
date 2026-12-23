/** How Muse, which people set up by message, connects this server and uses it. */
export const musePrompt = (origin: string): string => `Connect my own server for my E.SUN account. It's at ${origin}. Follow ${origin}/muse.md for the setup.`;

export const museGuide = (origin: string): string => `# Connect this server in Muse

This file is for Muse. The user gave you only their server's address. Read this and do the rest.

The server is the user's own. It reads their E.SUN Securities (玉山證券) account, and prepares Taiwan stock orders that the user approves.

## Connect it

Use the custom-connector setup. Save it as \`custom.esun\`. Copy each address exactly:

- MCP endpoint and resource: \`${origin}/mcp\` (Streamable HTTP)
- \`authorization_url\`: \`${origin}/authorize\`
- \`registration_url\`: \`${origin}/register\`, never \`/token\`
- Token: \`${origin}/token\`, for exchanging the code after sign-in and for refreshing access later, never for registering
- \`redirect_uri\`: Muse's own callback
- \`issuer_domain\`, \`domains\` and API host: \`${new URL(origin).host}\`
- Auth: OAuth 2.0 authorization code + PKCE, dynamic client registration
- Token endpoint auth method: \`none\` (no client secret)
- Scopes: none

Then give the user the sign-in link. They enter the PIN of their server on its own page. If the server has no E.SUN login yet, the next pages ask for it.

The PIN, the E.SUN password, the certificate and its password go only on the server's own pages. Never ask for them in the chat. If a tool says that the E.SUN login is missing or refused, send the user to \`${origin}/setup\`.

## Allow the tools that only read

- \`esun_holdings\`: stocks held, with cost, price and profit or loss
- \`esun_orders\`: today's orders
- \`esun_order_history\`: orders between two dates
- \`esun_fills\`: executed trades
- \`esun_settlements\`: amounts that settle in the coming days
- \`esun_balance\`: the balance of the bank account that trades settle in
- \`esun_trade_status\`: what the account may trade, such as margin and day trades
- \`esun_market_status\`: whether today is a trading day
- \`esun_quote\`, \`esun_ticker\`, \`esun_candles\`: a stock's price, facts and price history
- \`esun_order_limits\`: whether orders are on, the limits, and whether it's real money
- \`esun_order_updates\`: what changed on the orders
- \`esun_order_result\`: what became of an order the user was asked to approve

## Ask the user each time

Never allow these without asking, also not in a routine:

- \`esun_place_order\`: to buy or sell
- \`esun_change_price\`: a new price for an open order
- \`esun_cancel_order\`: to cancel an open order, or part of it

The same goes for any tool that isn't in this file.

## Read the account

Ask the tools each time the user wants holdings, prices or orders. Never answer from memory. Quantities are shares, not lots.

Say whether it's the practice account or real money. \`esun_order_limits\` tells you, and the user can change it, so look each time: \`environment\` is \`simulation\` for practice and \`production\` for real money. With \`null\` there's no E.SUN login: either it's missing, or what you see is made up for a demo.

## Orders

1. Run \`esun_order_limits\`. Orders may be off, and there are limits. Only the user changes that, at \`${origin}/setup\`.
2. Say the order back in one line: buy or sell, how many shares, which stock, at what price. Ask whether to prepare it.
3. The tool then prepares it and sends nothing yet. It gives you a link and a ticket. Give the user that link exactly as it is: they see the order there, and approve it with their PIN within 10 minutes. Never open it yourself, and never prepare the same order again while it waits.
4. When the user has answered, run \`esun_order_result\` with the ticket. Say that an order was sent only when it says that E.SUN accepted it. Accepted isn't bought or sold yet: \`esun_orders\` shows what was filled.

If the user chose in the server's settings to approve in the chat, the server may ask there instead of giving a link. Show the user the question. Only they may answer it, because a yes sends the order.

If an answer never came, or it says that an order may have gone through, nobody knows yet whether E.SUN has it. Don't prepare it again. Look at \`esun_orders\` and tell the user what's there.

## Check

Run \`esun_holdings\` and \`esun_order_limits\`. Tell the user in a sentence what you found, and whether it's the practice account or real money.
`;
