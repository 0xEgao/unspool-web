import { defineConfig } from 'vite';

const control = process.env.UNSPOOL_CONTROL_URL ?? 'http://127.0.0.1:8080';
const websocket = process.env.UNSPOOL_PUBLIC_WEBSOCKET ?? 'ws://localhost:4173';
const proxy = { '/v1': { target: control, ws: true } };
const policy = [
  "default-src 'self'", `connect-src 'self' ${websocket}`, "script-src 'self' 'wasm-unsafe-eval'",
  "style-src 'self'", "img-src 'self' data:", "worker-src 'self'", "object-src 'none'",
  "base-uri 'none'", "frame-ancestors 'none'", "form-action 'self'",
].join('; ');

export default defineConfig({
  server: { port: 5173, strictPort: true, proxy },
  preview: {
    port: 4173,
    strictPort: true,
    proxy,
    headers: { 'Content-Security-Policy': policy },
  },
});
