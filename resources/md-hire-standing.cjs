// Submit a lasting-seat request with the orchestrator's process credential.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const {createHmac, randomUUID} = require('node:crypto');

function submit(request, env) {
  if (!env.MD_STANDING_HIRE_GRANT) throw new Error('Run from the orchestrator session.');
  if (!request || typeof request.id !== 'string' || !/^[a-zA-Z0-9_-][a-zA-Z0-9._-]{0,96}$/.test(request.id))
    throw new Error('Give the request an id of up to 97 letters, digits, dots, underscores or hyphens.');
  const {signature: _discard, ...body} = request;
  body.standing = true;
  const signature = createHmac('sha256', env.MD_STANDING_HIRE_GRANT).update(JSON.stringify(body)).digest('hex');
  const dir = path.join(env.HIVE_ROOT, 'spawn-requests');
  fs.mkdirSync(dir, {recursive: true});
  const draft = path.join(dir, randomUUID() + '.tmp');
  fs.writeFileSync(draft, JSON.stringify({...body, signature}), {flag: 'wx', mode: 0o600});
  try { fs.linkSync(draft, path.join(dir, body.id + '.json')); }
  finally { fs.unlinkSync(draft); }
}

try { submit(JSON.parse(fs.readFileSync(0, 'utf8')), process.env); }
catch (error) { console.error(error.message); process.exitCode = 1; }
