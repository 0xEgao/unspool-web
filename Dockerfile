FROM rust:1.100-bookworm AS protocol
WORKDIR /source/wasm
RUN rustup target add wasm32-unknown-unknown \
    && cargo install wasm-bindgen-cli --version 0.2.129 --locked
COPY wasm/Cargo.* ./
COPY wasm/src ./src
RUN cargo build --locked --release --target wasm32-unknown-unknown \
    && wasm-bindgen --target web --out-dir /generated --out-name core \
       target/wasm32-unknown-unknown/release/unspool_web_protocol.wasm

FROM node:24-bookworm-slim AS web
WORKDIR /source
COPY package*.json ./
RUN npm ci
COPY . .
COPY --from=protocol /generated ./src/generated
RUN npm run build:web

FROM caddy:2-alpine
COPY Caddyfile /etc/caddy/Caddyfile
COPY --from=web /source/dist /srv
EXPOSE 8080
