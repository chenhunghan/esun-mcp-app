# Security

esun-mcp-app holds the key to a brokerage account and can send real orders, so security reports are welcome and handled first.

## Reporting a vulnerability

Use **Report a vulnerability** on this repository's *Security* tab. Please don't open a public issue for it. Include what you found, how to repeat it, and the version (at the bottom of the server's first page). Never include a real key, password, PIN, certificate or account number.

**In scope:** this repository's code (`src/`), its npm package, the update workflow and the Deploy to Cloudflare setup. **Not in scope:** E.SUN, Fugle, Cloudflare and the assistants themselves; report to them.

## Everywhere

- **No order, change or cancel is sent before a person approves that exact one.** Orders are off until the owner turns them on, with a daily, a per-order and an hourly limit. Each is sent at most once.
- **Secrets are typed only on the server's own pages,** never in a chat. Assistants never see them.
- **5 wrong PINs in 15 minutes** lock that network out, and 20 a day lock everyone out.
- **Forms** must come from the server's own page, so another website can't send one.
- **Nothing is logged.**

## On Cloudflare

- Assistants connect with OAuth, and each connection needs the PIN.
- The E.SUN key, the passwords it needs and the key that signs orders are sealed with AES-GCM. The server makes the sealing key itself, or uses the `TOKEN_ENCRYPTION_KEY` secret. The certificate's password isn't kept. The `.p12` waits sealed between the steps of setup, for 15 minutes at most, and is then deleted.
- Whoever controls your Cloudflare account or your GitHub copy controls the server. Use two-step verification on both.

## On your own computer

**The saved files alone can't send an order.** The key that signs orders is saved only locked with your certificate's password (PBKDF2-SHA-256 with 600,000 rounds, AES-GCM). That password, the `.p12` and the unlocked key are never saved. For each order you type the password on the approval page. It opens the key in memory for that order, and is then forgotten. Orders can't be confirmed in the chat.

**What remains.** A harmful program that runs as you can do what you can:
- It can read your prices, holdings and orders. The E.SUN login password, the API key and the PIN are sealed, but what opens them is in the same file.
- It can change this program, its limits or its pages, so that they show one order and send another.
- It can watch you type the certificate's password, and then sign orders itself.

So turn orders on only on a computer you trust, or leave them off there.

**What makes it weaker:**
- **A short password.** Someone who has a copy of the files can try passwords without a limit. Use a long one that you use nowhere else. Setup refuses one that's the same as your login password, PIN, account number or ID number, and later a new login password that's the same as the certificate's.
- **The `.p12` left on the computer.** With its password it can sign orders. Move it elsewhere or delete it after uploading.
- **The password saved in the browser.** Then it's only as safe as the browser's saved passwords. A password manager with a lock of its own is better.
- **Backups.** Removing or replacing the key overwrites it in the file, but a copy in a backup stays. Leave the folder out of backups.

**The rest:**
- **Who can use it.** Any program that runs as you can start the command, so there's no OAuth and no list of connected apps. The folder `.esun-mcp-app` in your home folder is open to your user account only.
- **The pages** answer on 127.0.0.1 only, and only under that name, so a website can't reach them through a name of its own. All of the computer counts as one network: 5 wrong tries lock everyone on it out. Wrong certificate passwords have the same limits as wrong PINs.
- **Other people with an account on this computer** can open the pages, but not without the PIN. If the page asks for a PIN before you chose one, someone else did: run `npx -y esun-mcp-app reset`. While the server is off, another account could answer at its address. So open the pages with `npx -y esun-mcp-app setup` or a link your assistant just gave you, not from a bookmark.
- **The settings' cookie** can't be marked `Secure`, because Safari drops such cookies at `http://127.0.0.1`. Browsers also send it to other programs' pages at 127.0.0.1. Such a program could use your settings for up to 15 minutes. Press **Close settings** when you're done, and browsers stop sending it. It couldn't approve an order.
- **Updates** come from npm each time an assistant starts the command. This repository's release workflow publishes them without a stored token, and npm shows which commit each was built from. To decide yourself when to update, name a version: `npx -y esun-mcp-app@0.1.0`.
