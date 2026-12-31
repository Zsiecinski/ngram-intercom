// One Placement Helper call outside the live service: its own data folder, its own port, its own throwaway token.
// Usage (as the placement user): node helper_once.mjs < request.json   -> prints the helper's JSON answer
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import crypto from 'node:crypto';
const SRC = process.env.PICKER_SRC || '/opt/placement-picker/src';
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'replay-helper-'));
process.env.PUBLIC_BASE_URL = 'https://preview.replay.invalid';
const body = JSON.parse(fs.readFileSync(0, 'utf8'));
delete body.store_password; // the replay never sends a storefront password
const token = crypto.randomBytes(16).toString('hex');
const { createApp } = await import(SRC + '/server.js');
const { initStore } = await import(SRC + '/store.js');
initStore();
const app = createApp({ token, syncBudgetMs: () => 90000 });
const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
const t0 = Date.now();
let out;
try {
  const res = await fetch('http://127.0.0.1:' + server.address().port + '/placement-scan', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token }, body: JSON.stringify(body) });
  out = await res.json();
} catch (e) { out = { status: 'error', error_reason: 'replay_runner: ' + (e.code || e.name) }; }
out._ms = Date.now() - t0;
console.log(JSON.stringify(out));
fs.rmSync(process.env.DATA_DIR, { recursive: true, force: true });
process.exit(0);
