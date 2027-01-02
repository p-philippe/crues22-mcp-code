import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('../scripts/releve-mensuel.sh', import.meta.url));

// Le script réel, avec une fausse date et un faux relevé (`npm`).
function passage({ date, releve = '2026-12-21', message = '', code = 0, evenement = 'schedule', compact = true }) {
  const d = mkdtempSync(join(tmpdir(), 'releve-'));
  try {
    for (const x of ['bin', 'data']) mkdirSync(join(d, x));
    writeFileSync(join(d, 'data/enjeux.json'), JSON.stringify({ releve_le: releve, sources: {} }, null, compact ? 0 : 1));
    writeFileSync(join(d, 'bin/npm'), `#!/bin/bash\necho RELEVE\necho "$MESSAGE" >&2\nexit ${code}\n`, { mode: 0o755 });
    writeFileSync(join(d, 'bin/date'), `#!/bin/bash\nexec /usr/bin/env -i /bin/date -d ${date} "$@"\n`, { mode: 0o755 });
    const r = spawnSync('bash', [SCRIPT, 'enjeux'], { cwd: d, encoding: 'utf8', env: { ...process.env, PATH: `${join(d, 'bin')}:${process.env.PATH}`, MESSAGE: message, GITHUB_EVENT_NAME: evenement } });
    return { code: r.status, lance: r.stdout.includes('RELEVE'), avertit: r.stdout.includes('::warning::') };
  } finally { rmSync(d, { recursive: true }); }
}

test('relevé mensuel : une source muette attend le lendemain, puis compte comme un échec le 7', () => {
  for (const message of ['www.vigicrues.gouv.fr injoignable (fetch failed)', "georisques.gouv.fr : réponse illisible (Unexpected token '<', \"<!DOCTYPE \"... is not valid JSON)"]) {
    assert.deepEqual(passage({ date: '2027-01-02', message, code: 1 }), { code: 0, lance: true, avertit: true });
    assert.deepEqual(passage({ date: '2027-01-07', message, code: 1 }), { code: 1, lance: true, avertit: false });
  }
});

test('relevé mensuel : une valeur douteuse est un échec dès le premier jour', () => {
  assert.deepEqual(passage({ date: '2027-01-01', message: 'Hydroportail J1 : seuil(s) ambigu(s)', code: 1 }), { code: 1, lance: true, avertit: false });
});

test('relevé mensuel : fait une fois par mois, sauf lancement à la main', () => {
  assert.deepEqual(passage({ date: '2027-01-01' }), { code: 0, lance: true, avertit: false });
  // enjeux.json tient sur une ligne, referentiels.json est indenté.
  for (const compact of [true, false]) assert.deepEqual(passage({ date: '2027-01-03', releve: '2027-01-02', compact }), { code: 0, lance: false, avertit: false });
  assert.deepEqual(passage({ date: '2027-01-03', releve: '2027-01-02', evenement: 'workflow_dispatch' }), { code: 0, lance: true, avertit: false });
});
