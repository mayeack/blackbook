# The gate

The front door of yeackbot.com: a weekly access code and a splash page with a tile per app. Every request to yeackbot.com
and Proper Thought lands here first (`127.0.0.1:4350`) and goes on to the app only with this week's session.

| Tile | Address | App |
| --- | --- | --- |
| Yeackbot | `yeackbot.com` (every path but `/`) | `127.0.0.1:4320`; also behind Cloudflare Access, which it checks itself |
| Itinerary | `itinerary.yeackbot.com` | Only a tile here: its tunnel route goes straight to `127.0.0.1:4340`, and it has its own code, which doesn't rotate |
| Proper Thought | `properthought.mysteriumcaedis.com` | `127.0.0.1:1984` |

## The access code

Four words, e.g. `maple-otter-canyon-drum`; capitals, spaces and dashes don't matter. It changes every Monday at 11:00 UTC
(3 am in California, 4 am in summer), and everyone signs in again with the new one.

It doesn't open Itinerary, whose own code changes only by hand (`npm run access-code` in the itinerary repo).

Ask Claude in any session on this Mac ("what's the yeackbot access code?"), or:

```bash
npm run gate:code
```

To change it right away and sign everyone out:

```bash
npm run gate:code -- rotate
```

The code is computed from a random secret and the current week, so there is no rotation job to miss and the command
works even when the gate is down. The secret lives in `~/Library/Application Support/Yeackbot Gate/` (0700), never in
the repo. Wrong codes are limited to 10 per visitor and 500 overall per 15 minutes.

## Run it

```bash
npm run gate:install    # test, build, install the LaunchAgent (from the stable checkout only)
npm run gate:restart    # after changing the code
npm run gate:status
```

It writes no logs: Proper Thought promises its visitors that nothing about them reaches the disk.

The tunnel routes of yeackbot.com and Proper Thought point at the gate, not at the apps: see `deploy/cloudflared/yeackbot.yml.example`. For the splash page to
open with the code alone, the Cloudflare Access application on yeackbot.com needs two public path overrides
(Zero Trust → Access controls → Applications → yeackbot → Edit → Destinations → Manage public paths): `/` and
`/_gate/*`. Everything else on yeackbot.com keeps the Cloudflare sign-in.

## Add an app

An entry in `src/apps.ts`, its icon as `public/icons/<id>.svg`, and its hostname in the tunnel config pointed at
`http://127.0.0.1:4350`. An app with a code of its own (`ownCode`) keeps its own route instead.

## Try it locally

```bash
npm run build:server
GATE_DEV=1 GATE_PORT=4359 GATE_DATA_DIR=/tmp/gate GATE_UPSTREAMS=yeackbot=4329 node packages/gate/dist/index.js
```

Open http://yeackbot.localhost:4359. Proper Thought is at `properthought.localhost:4359`; the apps are expected on their
usual ports unless `GATE_UPSTREAMS` says otherwise. The code: `GATE_DATA_DIR=/tmp/gate npm run gate:code`.
