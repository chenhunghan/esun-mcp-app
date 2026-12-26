# Changelog

## [0.4.2](https://github.com/chenhunghan/esun-mcp-app/compare/esun-mcp-app-v0.4.1...esun-mcp-app-v0.4.2) (2026-12-26)


### Bug Fixes

* **muse:** leave the list of tools to the server ([#23](https://github.com/chenhunghan/esun-mcp-app/issues/23)) ([163b7c0](https://github.com/chenhunghan/esun-mcp-app/commit/163b7c0575bb8c5528f118d8d786fcba0623b4c9))

## [0.4.1](https://github.com/chenhunghan/esun-mcp-app/compare/esun-mcp-app-v0.4.0...esun-mcp-app-v0.4.1) (2026-12-25)


### Bug Fixes

* an order at the closing price is counted at the most it can cost, and is taken only while its session is open ([7383ab6](https://github.com/chenhunghan/esun-mcp-app/commit/7383ab6c7e5a42fd32fd3a8da3b12dbb7359e2fd))
* an order at the closing price is never told as one at 0.00 ([7383ab6](https://github.com/chenhunghan/esun-mcp-app/commit/7383ab6c7e5a42fd32fd3a8da3b12dbb7359e2fd))
* an order can still be cancelled after E.SUN was away for hours ([7383ab6](https://github.com/chenhunghan/esun-mcp-app/commit/7383ab6c7e5a42fd32fd3a8da3b12dbb7359e2fd))
* an order can't go over your limits by a rounded amount ([7383ab6](https://github.com/chenhunghan/esun-mcp-app/commit/7383ab6c7e5a42fd32fd3a8da3b12dbb7359e2fd))
* an order that waits for a later day is still watched after demo mode ([7383ab6](https://github.com/chenhunghan/esun-mcp-app/commit/7383ab6c7e5a42fd32fd3a8da3b12dbb7359e2fd))
* keep working when the first visitor leaves while the server starts ([7383ab6](https://github.com/chenhunghan/esun-mcp-app/commit/7383ab6c7e5a42fd32fd3a8da3b12dbb7359e2fd))
* order updates say when there are more than fit in one answer ([7383ab6](https://github.com/chenhunghan/esun-mcp-app/commit/7383ab6c7e5a42fd32fd3a8da3b12dbb7359e2fd))
* what's set in demo mode doesn't stay for the real account ([7383ab6](https://github.com/chenhunghan/esun-mcp-app/commit/7383ab6c7e5a42fd32fd3a8da3b12dbb7359e2fd))

## [0.4.0](https://github.com/chenhunghan/esun-mcp-app/compare/esun-mcp-app-v0.3.0...esun-mcp-app-v0.4.0) (2026-12-25)


### Features

* assistants may use this in routines, and are told to be proactive ([b1dc21a](https://github.com/chenhunghan/esun-mcp-app/commit/b1dc21a13b8be51507d1386234828731724017c9))


### Bug Fixes

* a no in the chat stops the order, and never denies one that was sent before ([b1dc21a](https://github.com/chenhunghan/esun-mcp-app/commit/b1dc21a13b8be51507d1386234828731724017c9))
* a saved login that can't be opened any more is asked for again, not blamed on E.SUN ([b1dc21a](https://github.com/chenhunghan/esun-mcp-app/commit/b1dc21a13b8be51507d1386234828731724017c9))
* an order can be cancelled, or its price lowered, once the day's limit is below what's used ([b1dc21a](https://github.com/chenhunghan/esun-mcp-app/commit/b1dc21a13b8be51507d1386234828731724017c9))
* an order for a later trading day isn't held to today's price limits ([b1dc21a](https://github.com/chenhunghan/esun-mcp-app/commit/b1dc21a13b8be51507d1386234828731724017c9))
* an order placed outside trading hours is found by either of its numbers, and announced only once ([b1dc21a](https://github.com/chenhunghan/esun-mcp-app/commit/b1dc21a13b8be51507d1386234828731724017c9))
* an order that may have reached E.SUN is never told as refused ([b1dc21a](https://github.com/chenhunghan/esun-mcp-app/commit/b1dc21a13b8be51507d1386234828731724017c9))
* an order that waits for a later trading day is watched on that day, also after a holiday ([b1dc21a](https://github.com/chenhunghan/esun-mcp-app/commit/b1dc21a13b8be51507d1386234828731724017c9))
* ETNs and REITs can be ordered at all their valid prices ([b1dc21a](https://github.com/chenhunghan/esun-mcp-app/commit/b1dc21a13b8be51507d1386234828731724017c9))
* fills of the last month or three months include today's ([b1dc21a](https://github.com/chenhunghan/esun-mcp-app/commit/b1dc21a13b8be51507d1386234828731724017c9))
* order updates can be read again after the server's key changed ([b1dc21a](https://github.com/chenhunghan/esun-mcp-app/commit/b1dc21a13b8be51507d1386234828731724017c9))
* practice orders don't use up the day's limit for real money ([b1dc21a](https://github.com/chenhunghan/esun-mcp-app/commit/b1dc21a13b8be51507d1386234828731724017c9))
* the time to try again is right after the hourly limit was lowered ([b1dc21a](https://github.com/chenhunghan/esun-mcp-app/commit/b1dc21a13b8be51507d1386234828731724017c9))
* whether today is a trading day isn't answered for yesterday after midnight ([b1dc21a](https://github.com/chenhunghan/esun-mcp-app/commit/b1dc21a13b8be51507d1386234828731724017c9))

## [0.3.0](https://github.com/chenhunghan/esun-mcp-app/compare/esun-mcp-app-v0.2.0...esun-mcp-app-v0.3.0) (2026-12-23)


### Features

* say on a pressed button that its answer is on its way ([#17](https://github.com/chenhunghan/esun-mcp-app/issues/17)) ([74f26ac](https://github.com/chenhunghan/esun-mcp-app/commit/74f26ac4d4807e06892df7998adcf7d94feff459))

## [0.2.0](https://github.com/chenhunghan/esun-mcp-app/compare/esun-mcp-app-v0.1.0...esun-mcp-app-v0.2.0) (2026-12-23)


### Features

* say in every answer about the account whose money it is ([#16](https://github.com/chenhunghan/esun-mcp-app/issues/16)) ([1f00efa](https://github.com/chenhunghan/esun-mcp-app/commit/1f00efa9d53bd93cf2b3ebed8fbf56dac89fc88b))
* tell Muse how to connect and use the server, at /muse.md ([#14](https://github.com/chenhunghan/esun-mcp-app/issues/14)) ([a259064](https://github.com/chenhunghan/esun-mcp-app/commit/a259064fd84e8c433c304ab9aca9afa619bd33b8))

## 0.1.0 (2026-12-23)


### Features

* E.SUN MCP server on Cloudflare Workers with a TypeScript E.SUN client ([aa30799](https://github.com/chenhunghan/esun-mcp-app/commit/aa307994a6ed5d3eb77b72fae0cfe69bef578850))
* market data, live order stream, simulation probe, hand-off docs ([4c0e4de](https://github.com/chenhunghan/esun-mcp-app/commit/4c0e4de00ef03af54a24099f04c556d1fee06835))
* pages with one question each, and approve orders in two steps ([#10](https://github.com/chenhunghan/esun-mcp-app/issues/10)) ([85f3cdf](https://github.com/chenhunghan/esun-mcp-app/commit/85f3cdfa1824d8855f9f3d6c30ae93c19acfd0ae))
* run on your own computer with npx -y esun-mcp-app ([#9](https://github.com/chenhunghan/esun-mcp-app/issues/9)) ([5b0f1bb](https://github.com/chenhunghan/esun-mcp-app/commit/5b0f1bb16c5900035dd75c8f2c5333a825c0964b))


### Bug Fixes

* a higher price books its increase against the order limits ([#3](https://github.com/chenhunghan/esun-mcp-app/issues/3)) ([4f0f6b5](https://github.com/chenhunghan/esun-mcp-app/commit/4f0f6b50c81c247e62ad79ee53abf27ede1679bd))
* close races found by model checking, and run the models in CI ([#2](https://github.com/chenhunghan/esun-mcp-app/issues/2)) ([bf768ce](https://github.com/chenhunghan/esun-mcp-app/commit/bf768ce4a4cdfbc37ab9d705cdf6b57cad5f1c6c))
* don't ask on the Deploy form for a value nobody has ([#13](https://github.com/chenhunghan/esun-mcp-app/issues/13)) ([d9527d0](https://github.com/chenhunghan/esun-mcp-app/commit/d9527d085c57fa37827f963a6c919ea27fd913f0))
* holdings count today's trades, and the repo is ready to be public ([#5](https://github.com/chenhunghan/esun-mcp-app/issues/5)) ([7ce0155](https://github.com/chenhunghan/esun-mcp-app/commit/7ce0155234fb4fb6d85ff8dcb3ee97fc28ea7674))
* move plain HTTP to HTTPS, and keep updates from stopping ([#6](https://github.com/chenhunghan/esun-mcp-app/issues/6)) ([46750f2](https://github.com/chenhunghan/esun-mcp-app/commit/46750f2876ce8d2f7bab07eb2d109e28e2389cfc))
* orders and the stream work against E.SUN's real simulation, and survive a key change ([#4](https://github.com/chenhunghan/esun-mcp-app/issues/4)) ([3588ac2](https://github.com/chenhunghan/esun-mcp-app/commit/3588ac296defbf8298f4fbb93c6e21568e6a77f9))
* prepare price changes and cancels only from today's limit orders as they are now ([#8](https://github.com/chenhunghan/esun-mcp-app/issues/8)) ([1aa572c](https://github.com/chenhunghan/esun-mcp-app/commit/1aa572cf9e7ef90513b71e41eb02a9c8ac503ac3))
* the server's E.SUN connection is created near Taiwan ([f045697](https://github.com/chenhunghan/esun-mcp-app/commit/f045697ea9c4f1d193b148988f6ec9cfc72d9ba4))


### Documentation

* list each release in the official MCP registry ([#12](https://github.com/chenhunghan/esun-mcp-app/issues/12)) ([afc4bbb](https://github.com/chenhunghan/esun-mcp-app/commit/afc4bbbf2b686d0d37f576bfb0856e2abec79fb8))
