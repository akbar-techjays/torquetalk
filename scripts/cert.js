// Make a self-signed certificate for the laptop's LAN addresses so phones on the same
// Wi-Fi or hotspot get HTTPS (needed for the microphone) without any tunnel.
// Re-run it when you join a different network (the laptop's IP changes).
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = path.join(path.dirname(path.dirname(fileURLToPath(import.meta.url))), 'certs');
fs.mkdirSync(dir, { recursive: true });
const ips = Object.values(os.networkInterfaces()).flat()
  .filter((i) => i && i.family === 'IPv4' && !i.internal).map((i) => i.address);
const san = ['DNS:localhost', 'IP:127.0.0.1', ...ips.map((ip) => `IP:${ip}`)].join(',');
execFileSync('openssl', [
  'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '30',
  '-keyout', path.join(dir, 'key.pem'), '-out', path.join(dir, 'cert.pem'),
  '-subj', '/CN=torquetalk-local', '-addext', `subjectAltName=${san}`,
], { stdio: 'ignore' });
console.log(`certs/ written for ${ips.join(', ') || 'localhost only'}. Restart the server if it is running (npm start does this for you).`);
