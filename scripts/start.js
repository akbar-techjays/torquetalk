// One-command launcher: checks the key, installs packages if missing, renews the phone certificate when the
// laptop's Wi-Fi address changed (or it is about to expire), then runs the server and prints the links.
//   npm start            (or double-click TorqueTalk.command on a Mac)
import '../server/env.js'; // .env first: it wins over keys exported in the shell
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const say = (s) => console.log(`▸ ${s}`);

if (!process.env.GEMINI_API_KEY) {
  console.error('\n✘ GEMINI_API_KEY is not set.\n  Put it in torquetalk/.env (see .env.example) or `export GEMINI_API_KEY=...` in ~/.zshenv, then run again.\n');
  process.exit(1);
}

if (!fs.existsSync(path.join(root, 'node_modules', '@google', 'genai'))) {
  say('Installing packages (first run only)…');
  execFileSync('npm', ['install', '--no-audit', '--no-fund'], { cwd: root, stdio: 'inherit' });
}

// The phone needs HTTPS for the microphone; the certificate must name the laptop's current Wi-Fi address.
const ips = Object.values(os.networkInterfaces()).flat().filter((i) => i && i.family === 'IPv4' && !i.internal).map((i) => i.address);
const certFile = path.join(root, 'certs', 'cert.pem');
let renew = !fs.existsSync(certFile);
if (!renew) {
  try {
    const sans = execFileSync('openssl', ['x509', '-in', certFile, '-noout', '-ext', 'subjectAltName'], { encoding: 'utf8' });
    const fresh = (() => { try { execFileSync('openssl', ['x509', '-in', certFile, '-noout', '-checkend', String(3 * 86400)]); return true; } catch { return false; } })();
    renew = !fresh || ips.some((ip) => !sans.includes(ip));
  } catch { renew = true; }
}
if (renew) {
  say(`Making a phone certificate for ${ips.join(', ') || 'localhost'}…`);
  execFileSync(process.execPath, [path.join(root, 'scripts', 'cert.js')], { cwd: root, stdio: 'inherit' });
}

const env = { ...process.env, DEMO_LOGINS: process.env.DEMO_LOGINS ?? '1' };
const port = env.PORT || 8080;

// An older TorqueTalk server still running (another terminal, a crashed run) holds the ports: stop it.
// Anything else on the port is left alone, with a clear message.
for (const p of [port, env.HTTPS_PORT || 8443]) {
  let pids = [];
  try { pids = execFileSync('lsof', ['-ti', `:${p}`, '-sTCP:LISTEN'], { encoding: 'utf8' }).split('\n').filter(Boolean); } catch { /* port free */ }
  for (const pid of pids) {
    let cmd = '';
    let cwd = '';
    try { cmd = execFileSync('ps', ['-o', 'command=', '-p', pid], { encoding: 'utf8' }).trim(); } catch { continue; }
    try { cwd = execFileSync('lsof', ['-a', '-p', pid, '-d', 'cwd', '-Fn'], { encoding: 'utf8' }).split('\n').find((l) => l.startsWith('n'))?.slice(1) || ''; } catch { /* unknown */ }
    if (/server\/index\.js|scripts\/start\.js/.test(cmd) && (cwd === root || cmd.includes(root))) {
      say(`Stopping the TorqueTalk server already running on port ${p} (pid ${pid})…`);
      try { process.kill(Number(pid)); } catch { /* already gone */ }
      execFileSync('sleep', ['1']);
    } else {
      console.error(`\n✘ Port ${p} is used by another program (pid ${pid}: ${cmd.slice(0, 80)}).\n  Close it, or set PORT / HTTPS_PORT in .env, then run again.\n`);
      process.exit(1);
    }
  }
}
const child = spawn(process.execPath, [path.join(root, 'server', 'index.js')], { cwd: root, env, stdio: 'inherit' });
setTimeout(() => {
  console.log(`
  ┌───────────────────────────────────────────────────────────
  │ Laptop:  http://localhost:${port}/login
  │ Phone (same Wi-Fi): ${ips.map((ip) => `https://${ip}:${env.HTTPS_PORT || 8443}/login`).join('  or  ') || 'no Wi-Fi address found'}
  │   first time: tap "Advanced" → "Proceed" on the certificate warning
  │ Logins: R01/1111 reception · M01/2222 Mani · M02/3333 Karthik · G01/9999 manager
  │ Stop: Ctrl+C
  └───────────────────────────────────────────────────────────`);
}, 1200);
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => child.kill(sig));
child.on('exit', (code) => process.exit(code ?? 0));
