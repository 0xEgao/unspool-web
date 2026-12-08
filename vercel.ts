import type { VercelConfig } from '@vercel/config/v1';

const configured = process.env.UNSPOOL_CORE_URL;
const core = configured ? new URL(configured) : undefined;
if (!core || core.protocol !== 'https:' || core.origin !== configured) {
  throw new Error('Set UNSPOOL_CORE_URL to the Render service HTTPS origin, without a trailing slash.');
}
const signaling = 'wss://' + core.host;
const policy = [
  "default-src 'self'",
  `connect-src 'self' ${signaling}`,
  "script-src 'self' 'wasm-unsafe-eval'",
  "style-src 'self'",
  "img-src 'self' data:",
  "worker-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
  "form-action 'self'",
].join('; ');

export const config: VercelConfig = {
  buildCommand: 'sh scripts/build-vercel.sh',
  outputDirectory: 'dist',
  rewrites: [{ source: '/v1/:path*', destination: `${core.origin}/v1/:path*` }],
  headers: [{
    source: '/(.*)',
    headers: [
      { key: 'Content-Security-Policy', value: policy },
      { key: 'Referrer-Policy', value: 'no-referrer' },
      { key: 'X-Content-Type-Options', value: 'nosniff' },
    ],
  }],
};
