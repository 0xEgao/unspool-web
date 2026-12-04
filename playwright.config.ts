import { defineConfig } from '@playwright/test';

const firefox = process.env.UNSPOOL_TEST_BROWSER === 'firefox';

export default defineConfig({
  testDir: './tests',
  timeout: 100_000,
  expect: { timeout: 18_000 },
  use: {
    baseURL: process.env.UNSPOOL_TEST_ORIGIN ?? 'http://localhost:4173',
    browserName: firefox ? 'firefox' : 'chromium',
    launchOptions: firefox ? {
      firefoxUserPrefs: {
        'media.peerconnection.ice.loopback': true,
        'media.peerconnection.ice.obfuscate_host_addresses': false,
      },
    } : {
      executablePath: process.env.UNSPOOL_TEST_CHROMIUM,
      args: ['--allow-loopback-in-peer-connection', '--disable-features=WebRtcHideLocalIpsWithMdns'],
    },
  },
});
