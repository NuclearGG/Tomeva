const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createActivityLog } = require('../main/activity-log');
const formatter = path.resolve(__dirname, '../main/local-time.js');

test('activity-log labels follow the workstation time zone and preserve its offset', () => {
  const source = `const { formatLocalTimestamp } = require(${JSON.stringify(formatter)}); process.stdout.write(formatLocalTimestamp(new Date('2026-12-07T18:45:06Z')));`;
  const render = timezone => execFileSync(process.execPath, ['-e', source], { env: { ...process.env, TZ: timezone }, encoding: 'utf8' });
  assert.equal(render('Asia/Kolkata'), '2026-12-08 00:15:06 +05:30');
  assert.equal(render('America/New_York'), '2026-12-07 13:45:06 -05:00');
});

test('activity events replay once, survive restart, and detect forged lines', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tomeva-audit-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const protection = require('./os-protection.cjs')();
  const event = { id: 'event-1', created_at: new Date().toISOString() };
  const log = createActivityLog(directory, protection);
  log.append('Issued B1', event);
  log.append('Issued B1', event);
  const reopened = createActivityLog(directory, protection);
  assert.equal(reopened.records(log.fileFor()).length, 1);
  const file = log.fileFor();
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('Issued B1', 'Issued B2'));
  assert.throws(() => reopened.records(file), /integrity/);
});
