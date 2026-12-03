// Loads torquetalk/.env before anything else reads process.env (import this first).
// Values in .env win over the same names exported in the shell (e.g. an old GEMINI_API_KEY in ~/.zshenv);
// empty values in .env are ignored, so a blank line never wipes out a working key.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

const file = path.join(path.dirname(path.dirname(fileURLToPath(import.meta.url))), '.env');
if (fs.existsSync(file)) {
  for (const [k, v] of Object.entries(dotenv.parse(fs.readFileSync(file)))) if (v !== '') process.env[k] = v;
}
