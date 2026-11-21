// Runs every test-*.js of the web frontend (pure logic: control frames, lobby rules, minimap math, lobby login, names, telemetry).
//   node test/run-all.js          (or: npm test, in AndroidPilot_Cockpit)
// The relay's own tests (rooms, API, static serving) are in ../../Relay/test.js.
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const files = fs.readdirSync(__dirname).filter((f) => /^test-.*\.js$/.test(f)).sort();
let failed = 0;
for (const f of files) {
  const r = spawnSync(process.execPath, [path.join(__dirname, f)], { encoding: 'utf8' });
  const out = (r.stdout || '').trim().split('\n').pop();
  if (r.status === 0) console.log(`ok    ${f}: ${out}`);
  else { failed++; console.log(`FAIL  ${f}\n${r.stdout}${r.stderr}`); }
}
console.log(failed ? `\n${failed} of ${files.length} test files failed` : `\nall ${files.length} frontend test files passed`);
process.exit(failed ? 1 : 0);
