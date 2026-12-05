// The server nudges the model when the employee said yes to a read-back but no confirm_update call followed.
process.env.MECHANIC_MODE = 'readback';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Shop } from '../server/shop.js';
import { Agent } from '../server/agent.js';

const seedPath = fileURLToPath(new URL('../data/seed.json', import.meta.url));
const photoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-photos-'));
function deskAgent() {
  const shop = new Shop({ seedPath, photoDir });
  const agent = new Agent(shop, shop.publicEmployee(shop.employee('R01')), { mode: 'quiet' });
  agent.setForm({ number: 'TN37CD5678', model: 'MT-15', owner: 'Priya', phone: '9000000003', complaints: ['General service'] });
  const r = agent.run('review_form');
  return { agent, id: r.pending_id };
}
const heard = (agent, text) => { agent.noteUserInput(text); agent.ctx.lastUserInputAt += 1; agent.ctx.utterances.at(-1).t = agent.ctx.lastUserInputAt; };

test('a clear yes with no confirm call gets exactly one nudge', () => {
  const { agent, id } = deskAgent();
  heard(agent, 'sari');
  const nudge = agent.missedAction([]);
  assert.match(nudge, new RegExp(`confirm_update.*${id}`));
  assert.equal(agent.missedAction([]), null, 'only once per read-back');
});

test('no nudge when the model already confirmed, or the answer is not a yes', () => {
  const a = deskAgent();
  heard(a.agent, 'sari');
  assert.equal(a.agent.missedAction([{ name: 'confirm_update' }]), null);
  const b = deskAgent();
  heard(b.agent, 'illa, venam');
  assert.equal(b.agent.missedAction([]), null);
  const c = deskAgent(); // read-back just spoken, employee has not answered
  assert.equal(c.agent.missedAction([]), null);
});
