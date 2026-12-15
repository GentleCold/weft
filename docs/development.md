# Development

Building Weft, where its code lives and how its interface is styled.
[AGENTS.md](../AGENTS.md) has the rules the design follows, how a change is
verified, and how versions and releases work.

## Building from source

Needs stable Rust and Node 22 or newer.

```
cargo build --release              # weftd in target/release
cd app && npm ci
npm run dev                        # the client in a browser, for development
npx tauri build                    # the desktop app for this platform
cd ../relay && npm ci
npm run dev                        # local Worker and relay for development
```

The Tauri shell needs the platform's WebView libraries
([prerequisites](https://tauri.app/start/prerequisites/)); `cargo build` in the
repository root skips it.

## Layout

```
crates/proto     wire types and protocol constants; generates app/src/proto
crates/common    daemon infrastructure for startup, the tunnels through
                 the relay, the listener they end at, releases, database
crates/daemon    weftd: sessions, store, client server, workspace queries,
                 terminals, the way out through another machine, CLI
                 adapters
app/src          the SolidJS client: lib (no state), state (the stores),
                 views, styles (a file per screen)
app/src-tauri    the Tauri 2 shell
relay            one Worker for the Hub, relay and device approval
docs             the guide, setup, security, limits and this page;
                 docs/zh-CN holds them in Chinese
docs/design      the architecture diagram and its source, logo
docs/screenshots the pictures in the README
```

The architecture diagram in the README is a capture of
`docs/design/architecture.html`.

## Cloud Hub

The `cf` CLI and Cloudflare Vite plugin build one Worker from
`relay/cloudflare.config.ts`. Use `npm run hub -- check my-weft` in
`relay` to verify the bundle without a login. The cloud deployment serves the relay paths alongside
a TLS control socket at `/<prefix>/weft/v1`. The Hub owns the encrypted index.
Device authorization comes from the live Hub connection. Cached lists
remain readable offline. See [setup](setup.md) for private bindings.

## UI style

The UI follows the knowledge-base site theme: white ground, near-black ink
text, 2 px ink outlines, square corners, an OKLCH pastel palette, and a
CJK-first sans. A hard offset shadow marks only what can be pressed; pressable
things lift on hover and sink when pressed. Motion is disabled under
`prefers-reduced-motion`.

Code, commands, paths, branches and model ids are set in
[JetBrains Mono](https://www.jetbrains.com/lp/mono/) (OFL-1.1), which ships
with the app so they look the same on every device, without ligatures. A
bot's avatar is one of 16 patterns on a tile in the palette's colours. Icons
are line drawings of one weight at every size, with square ends and corners.
