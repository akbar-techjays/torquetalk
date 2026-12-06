// Loads torquetalk/.env before anything else reads process.env (import this first).
// Values in .env win over the same names exported in the shell (e.g. an old GEMINI_API_KEY in ~/.zshenv);
// empty values in .env are ignored, so a blank line never wipes out a working key.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

const file = path.join(path.dirname(path.dirname(fileURLToPath(import.meta.url))), '.env');
// ENV_KEEP=PORT,PERSIST lets a launcher (e.g. the demo recorder) keep its own values for those names.
const keep = new Set(String(process.env.ENV_KEEP || '').split(',').map((k) => k.trim()).filter(Boolean));
if (fs.existsSync(file)) {
  for (const [k, v] of Object.entries(dotenv.parse(fs.readFileSync(file)))) if (v !== '' && !keep.has(k)) process.env[k] = v;
}
