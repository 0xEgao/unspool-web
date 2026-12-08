# Unspool Web

Unspool Web is the browser sender and Mac receiver. It pairs both browsers through Unspool Core and uses a direct WebRTC data channel for files. The Mac saves selected bytes to a user-approved folder, verifies the saved copy with SHA-256, and signs a receipt. For camera originals, export unmodified originals from Photos and select the exports in Files. [Apple export instructions](https://support.apple.com/en-us/111762)

The browser's WebAssembly adapter depends on the `unspool-proto` crate from GitHub. The revision is pinned in `wasm/Cargo.toml` and recorded in `wasm/Cargo.lock`. The adapter uses the shared protocol for v2 pairing, Nostr proofs, and signed WebRTC signaling. Pairings created with v1 need a new QR approval. Browser profiles retain their existing identity and add an X25519 agreement key on first use. Archives already written remain accessible in Finder. [Unspool Core](https://github.com/AnythingHQ/unspool-core/tree/7f8bc31ae4b93d5d0370eda10b7f71501e7b8b74)

## Build and run

Install Node 24 and Rust with `rustup`. From this checkout:

```sh
rustup target add wasm32-unknown-unknown
cargo install wasm-bindgen-cli --version 0.2.129 --locked
npm ci
npm run build
```

The build generates the WebAssembly module, checks TypeScript, and outputs static files in `dist/`. `WASM_BINDGEN` can point to an alternate installation of the required CLI version.

Run `unspool-control` from the pinned core revision against PostgreSQL. For a production-build preview, set its `UNSPOOL_ORIGIN=http://localhost:4173` and run `npm run preview` here. For hot reload, use `UNSPOOL_ORIGIN=http://localhost:5173` and `npm run dev`. Both proxy `/v1/` and the signaling WebSocket to `http://127.0.0.1:8080` by default. Set `UNSPOOL_CONTROL_URL` to change that upstream.

```sh
cargo test --locked --manifest-path wasm/Cargo.toml
npx playwright install chromium
npm test
```

The browser suite expects the port 4173 preview with the current Rust core and a test database. It exercises real authentication, v2 pairing, signed signaling, receipts, and recovery. It uses an isolated browser filesystem and a deterministic data channel by default. Set `UNSPOOL_NATIVE_ICE=1` for native WebRTC or `UNSPOOL_TEST_ORIGIN` to change the test origin.

## Deploy

### Render Core and Vercel Web

1. Choose a stable HTTPS origin for the Vercel project. Deploy the `render.yaml` Blueprint from Unspool Core and set `UNSPOOL_ORIGIN` to that exact origin without a trailing slash. The Blueprint creates Core and PostgreSQL and advertises Core's Render URL for signaling. It uses Render's free plans. [Render free plan limits](https://render.com/docs/free)
2. Import the browser repository in Vercel. Use Node 24 and the production origin configured in Core. `vercel.json` sets the build command, `/v1/*` HTTP rewrite, and Content Security Policy for `unspool-core.onrender.com`. If deploying a different Core service, update the host in both the rewrite destination and `connect-src`. [Vercel deployment configuration](https://vercel.com/docs/project-configuration/vercel-json)
3. Check that `/v1/health` returns 204 through the Vercel origin. In a browser session, confirm `POST /v1/signal-ticket` succeeds on Vercel and the `/v1/signal` WebSocket opens on Render. Pair two devices and send a small file.

The browser keeps its session cookie on the Vercel origin. It uses a separate one-time ticket for the direct WebSocket to Render. Files still use a peer-to-peer data channel.

### Same-origin container

Serve `dist/` over HTTPS and proxy `/v1/` to the Rust service on the same origin. Preserve the `/v1/` path, browser Origin header, and WebSocket upgrades. Serve `.wasm` with `Content-Type: application/wasm`. The page's Content Security Policy needs `script-src 'self' 'wasm-unsafe-eval'` and the signaling WebSocket origin in `connect-src`. The core's built-in static file handler uses a different page policy, so serve the web assets separately. [Content Security Policy](https://www.w3.org/TR/CSP3/#unsafe-eval-usage)

The Dockerfile builds the frontend and uses Caddy to serve it and proxy the API. Set `UNSPOOL_CONTROL_UPSTREAM` to the core service address and `UNSPOOL_PUBLIC_WEBSOCKET` to the public WebSocket origin, for example `wss://app.example.com`. Set the core's `UNSPOOL_ORIGIN` to the same public HTTPS origin and terminate TLS in front of the web container.

The browser uses direct ICE candidates and keeps transfer data between devices. Leave the core's TURN settings and `UNSPOOL_MAILBOX_DIR` unset for a direct-only deployment. Google recovery is optional and enabled through the core.
