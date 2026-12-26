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

## Tools

Ask the server for its tools: this file doesn't name them, because updates add and change them. Each tool's description and annotations say what it does and whether it only reads.

## Ask the user each time

Ask the user each time, also in a routine: to buy or sell, to change the price of an open order, and to cancel one or a part of it. The same goes for any tool that isn't marked as only reading.

## Read the account

Ask the tools each time the user wants holdings, prices or orders. Never answer from memory. Quantities are shares, not lots.

Say whose money it is. Every answer about the account tells you in \`money\`: \`real\`, \`practice\` (E.SUN's simulation, no real money) or \`demo\` (a made-up account). The user can change it, so go by the answer you just got. Quotes don't have it: they aren't about the account.

## Orders

1. Look at the order limits. Orders may be off, and there are limits. Only the user changes that, at \`${origin}/setup\`.
2. Say the order back in one line: buy or sell, how many shares, which stock, at what price. Ask whether to prepare it.
3. The tool then prepares it and sends nothing yet. It gives you a link and a ticket. Give the user that link exactly as it is: they see the order there, and approve it with their PIN within 10 minutes. Never open it yourself, and never prepare the same order again while it waits.
4. When the user has answered, ask the server what became of the order, with the ticket. Say that an order was sent only when it says that E.SUN accepted it. Accepted isn't bought or sold yet: today's orders show what was filled.

If the user chose in the server's settings to approve in the chat, the server may ask there instead of giving a link. Show the user the question. Only they may answer it, because a yes sends the order.

If an answer never came, or it says that an order may have gone through, nobody knows yet whether E.SUN has it. Don't prepare it again. Look at today's orders and tell the user what's there.

## Be proactive

Tell the user what matters without waiting to be asked. Use the reading tools on your own initiative, without asking first, also in a routine. Not orders, price changes or cancels: prepare one only when the user asked for it, and ask each time.

Offer a routine, such as:

- After the close (13:30) on trading days: holdings, the day's fills, and orders that are open or didn't fill.
- A warning when the bank balance doesn't cover the coming settlements. With real money this matters most.

The balance is new at most every 3 minutes, and settlements every 10. Don't look for order updates more often than every 10 seconds; in trading hours that also has the server follow E.SUN's order stream while orders are open.

When a tool says that the E.SUN login is missing or refused, tell the user once and pause the routine until they've fixed it.

## Check

Look at the holdings. Tell the user in a sentence what you found, and whether it's the practice account or real money. Then offer one routine, such as the summary after the close.
`;
