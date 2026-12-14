'use strict';
// Supervisor: spawns src/main.js as a child and restarts it on any crash/exit.
// Run: node start.js [config]
// Handles NAPI/native crashes that bypass Node.js error handlers.

// Loads .env into process.env for local runs (VS Code, terminal, etc.) —
// harmless no-op on Render/hosts that inject env vars directly, since
// there's no .env file there for it to find. spawn() below inherits
// process.env into the child by default, so main.js sees these too.
require('dotenv').config();

const { spawn } = require('child_process');

const RESTART_DELAY_MS = 5000;
const FAST_CRASH_MS    = 8000;   // died within 8s → it's a boot-loop, wait longer
const LONG_DELAY_MS    = 30000;

let child  = null;
let active = true;

function launch() {
  const args = ['src/main.js', ...process.argv.slice(2)];
  const startedAt = Date.now();
  console.log(`[Supervisor] Starting: node ${args.join(' ')}`);

  child = spawn(process.execPath, args, { stdio: 'inherit' });

  child.on('exit', (code, signal) => {
    if (!active) return;
    const uptime = Date.now() - startedAt;
    const delay  = uptime < FAST_CRASH_MS ? LONG_DELAY_MS : RESTART_DELAY_MS;
    console.log(`\n[Supervisor] Process exited (code=${code} signal=${signal}) — restarting in ${delay / 1000}s`);
    setTimeout(launch, delay);
  });
}

process.on('SIGINT', () => {
  active = false;
  console.log('\n[Supervisor] Shutting down');
  child?.kill('SIGINT');
  process.exit(0);
});

launch();
