import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const web = fileURLToPath(new URL('../', import.meta.url));
const manifest = resolve(web, 'wasm/Cargo.toml');
const version = readFileSync(manifest, 'utf8').match(/^wasm-bindgen = "=(\d+\.\d+\.\d+)"$/m)?.[1];
const bindgen = process.env.WASM_BINDGEN ?? 'wasm-bindgen';

let installed;
try {
  installed = execFileSync(bindgen, ['--version'], { encoding: 'utf8' }).trim().split(/\s+/)[1];
} catch {
  throw new Error(`Install wasm-bindgen-cli ${version} or set WASM_BINDGEN to its executable.`);
}
if (!version || installed !== version) {
  throw new Error(`This build requires wasm-bindgen-cli ${version}, found ${installed}.`);
}

const target = resolve(web, 'wasm/target');
execFileSync('cargo', [
  'build', '--manifest-path', manifest, '--target-dir', target, '--locked', '--release',
  '--target', 'wasm32-unknown-unknown',
], { cwd: web, stdio: 'inherit' });

execFileSync(bindgen, [
  '--target', 'web', '--out-dir', resolve(web, 'src/generated'), '--out-name', 'core',
  resolve(target, 'wasm32-unknown-unknown/release/unspool_web_protocol.wasm'),
], { cwd: web, stdio: 'inherit' });
