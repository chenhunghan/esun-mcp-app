/**
 * Guidance shipped with the server (Skills extension, SEP-2640): how to use
 * these tools well. Served from memory; no filesystem in a Worker.
 */
import { memorySkillFiles, SkillsExtension, type SkillCatalog } from "@modelcontextprotocol/server/ext/skills";

const trading = (approvalSecret: string, inChat: boolean) => `---
name: esun-trading
description: How to read an E.SUN Securities (玉山證券) account and place Taiwan stock orders safely with this server. Use before any order, change or cancel.
---
# Trading Taiwan stocks with esun-mcp-app

## Units
- Always speak and pass **shares**. One lot (張) is usually 1,000 shares (股); the server converts.
- Whole lots trade in the \`regular\` session (09:00–13:30). Fewer than a lot trades as odd lots: \`intraday_odd\` (09:00–13:30) or \`after_hours_odd\` (13:40–14:30). \`after_hours\` is the fixed-price session after the close (14:00–14:30), whole lots: leave the price out, it trades at the day's closing price. It counts against the limits at today's limit up, the most that can be, so it can be prepared only from 14:00 to 14:28 on a trading day.
- Prices are TWD on the exchange's tick ladder: 0.01 below 10, 0.05 below 50, 0.1 below 100, 0.5 below 500, 1 below 1000, 5 above; ETFs (codes starting 00), ETNs (02) and REITs (01, ending in T) 0.01 below 50 and 0.05 above.
- This version places **limit orders only**.

## Whose money
- Every answer about the account has \`money\`: \`real\`, \`practice\` (E.SUN's simulation, no real money) or \`demo\` (a made-up account). Say which, also when there's nothing to show. It's about that answer: the user can change the login, and earlier orders stay the earlier account's.
- Market data doesn't have it: it isn't about the account.

## Be proactive
- Tell the user what matters without waiting to be asked, and offer a routine for it.
- Use the reading tools on your own initiative, without asking first, also in a routine. Not orders, price changes or cancels: prepare one only when the user asked for it, and ask each time.
- After the close (13:30) on trading days (\`esun_market_status\`): holdings, the day's fills, and orders that are open or didn't fill.
- When \`esun_balance\` doesn't cover the coming \`esun_settlements\`: warn at once. With real money this matters most.

## Before an order
1. Call \`esun_order_limits\`: orders may be off, and there is a daily budget, a per-order limit and an hourly limit set by the owner.
2. Check holdings (\`esun_holdings\`) before a sell, and \`esun_balance\` before a buy if the amount matters. The balance can be asked of E.SUN once every 3 minutes; the answer says when it's from.
3. State the order back to the user in one line: side, shares, symbol, price, session, and the approximate total.

## Market data
- \`esun_quote\`: the latest price, best 5 bids and asks, volume, and today's limit-up/limit-down band. Use it before suggesting a price. \`oddLot: true\` shows the intraday odd-lot book.
- \`esun_ticker\`: facts for the day: reference price, limit band, day-trade eligibility, board lot, and warning flags (attention 注意股, disposition 處置股 with slower matching, suspended). Mention any warning to the user.
- \`esun_candles\`: today's minute bars, or daily/weekly/monthly bars for under a year. Ask for only the rows you need.
- Quotes can lag the exchange by a few seconds and are reused for up to 3 seconds; \`trialMatching\` means pre-open or pre-close trial prices, not trades. Volumes and book sizes are shares.
- A limit price outside the day's band is rejected: keep it between \`limitDown\` and \`limitUp\`, on the tick ladder, and say how far it is from the last price. The band is the one of the quote's \`date\`: an order that waits for the next trading day gets that day's own, and the server says that it couldn't check it.
- Market data has its own rate limits; don't poll quotes in a loop.

## Confirming
- An order tool never sends right away. It ${inChat ? "either asks the user in the chat, or " : ""}returns an approval link: give the user the link (they confirm with ${approvalSecret}), then call \`esun_order_result\` with the ticket.
- Never confirm on the user's behalf, never open the approval link yourself, and never place the same order again while a ticket is pending.
- If a result says **unconfirmed**, or an order tool gave no answer, the order may exist at E.SUN: check \`esun_orders\` before doing anything else, and never resend it blindly.

## Watching orders
- \`esun_order_updates\` lists what changed (accepted, filled, cancelled, errors) since a sequence number you keep. Apps that support MCP Events can subscribe to \`esun.order_updated\` instead.
- An order placed outside trading hours gets another number once it trades; \`preOrderNo\` is the first one. Both work for a price change or a cancel.
- E.SUN limits order queries to about 12 a minute; don't poll faster than every 10 seconds.
`;

// The values, not promises of them, which never settle once their request has ended
const catalogs = new Map<string, SkillCatalog>();

/** `approvalSecret`: what the approval page asks for. `inChat`: whether an order can also be confirmed there. */
export async function skills(approvalSecret: string, inChat: boolean): Promise<SkillCatalog> {
  const text = trading(approvalSecret, inChat);
  let catalog = catalogs.get(text);
  if (!catalog) {
    catalog = await SkillsExtension.load(memorySkillFiles({ "esun-trading/SKILL.md": text }), { prefix: "esun" });
    catalogs.set(text, catalog);
  }
  return catalog;
}
