// Installed in hive/bin and run by the owner between writes to their memory.
export const APPLY_REFLECTION = String.raw`
const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const dir = process.argv[2] || process.cwd();
const kind = process.argv[3] || 'memory';
if (!['memory', 'handoff'].includes(kind)) throw Error('Expected memory or handoff');
const source = path.join(dir, kind + '.md');
const proposal = path.join(dir, kind + '.reflect.json');
const temp = source + '.' + randomUUID() + '.tmp';
try {
  const plan = JSON.parse(fs.readFileSync(proposal, 'utf8'));
  if (plan.source !== kind + '.md' || typeof plan.text !== 'string' || !/^[a-f0-9]{64}$/.test(plan.sourceSha256)) {
    throw Error('Invalid reflection proposal');
  }
  fs.writeFileSync(temp, plan.text, { flag: 'wx', mode: fs.statSync(source).mode & 0o777 });
  const hash = createHash('sha256').update(fs.readFileSync(source)).digest('hex');
  if (hash !== plan.sourceSha256) {
    fs.renameSync(proposal, proposal + '.stale');
    throw Error('Refused: source changed. The next reflection will plan from the current file.');
  }
  fs.renameSync(temp, source);
  fs.unlinkSync(proposal);
  console.log('Applied the ' + kind + ' proposal.');
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  fs.rmSync(temp, { force: true });
}
`;
