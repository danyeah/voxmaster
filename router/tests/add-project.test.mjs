import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConflictError, InvalidInputError, addProject, listCandidates, loadRegistry, slugId } from '../dist/registry.js';
import { loadConfig } from '../dist/config.js';

/**
 * base/
 *   Scaling/   Enercoin (registered)  Fresh  .hidden  notes.txt  inside-link -> Documents/gridbot  escape-link -> outside
 *   Documents/ gridbot  hyperbot
 *   outside/   (not a root)
 */
function fixture() {
  const base = mkdtempSync(join(tmpdir(), 'router-add-'));
  const scaling = join(base, 'Scaling');
  const documents = join(base, 'Documents');
  for (const dir of [
    join(scaling, 'Enercoin'), join(scaling, 'Fresh'), join(scaling, '.hidden'),
    join(documents, 'gridbot'), join(documents, 'hyperbot'), join(base, 'outside'),
  ]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(scaling, 'notes.txt'), 'not a folder');
  symlinkSync(join(base, 'outside'), join(scaling, 'escape-link'));
  symlinkSync(join(documents, 'hyperbot'), join(scaling, 'inside-link'));
  const file = join(base, 'projects.json');
  writeFileSync(file, JSON.stringify([
    { id: 'enercoin', name: 'Enercoin', cwd: join(scaling, 'Enercoin'), aliases: ['ener coin'], note: 'hand' },
  ], null, 2));
  return { base, scaling, documents, file, roots: [scaling, documents] };
}

test('candidates are visible, unregistered subfolders of the roots, symlinks only when they stay inside a root', () => {
  const f = fixture();
  const found = listCandidates(f.roots, loadRegistry(f.file));
  assert.deepEqual(found, [
    { cwd: join(f.scaling, 'Fresh'), root: 'Scaling', folder: 'Fresh' },
    { cwd: join(f.scaling, 'inside-link'), root: 'Scaling', folder: 'inside-link' },
    { cwd: join(f.documents, 'gridbot'), root: 'Documents', folder: 'gridbot' },
    { cwd: join(f.documents, 'hyperbot'), root: 'Documents', folder: 'hyperbot' },
  ]);
});

test('a folder already registered through a symlink is not offered again', () => {
  const f = fixture();
  addProject(f.file, f.roots, join(f.scaling, 'inside-link'), 'Hyper');
  const folders = listCandidates(f.roots, loadRegistry(f.file)).map((c) => c.folder);
  assert.deepEqual(folders, ['Fresh', 'gridbot']);
});

test('no roots means no candidates, and a missing root is skipped', () => {
  const f = fixture();
  assert.deepEqual(listCandidates([], loadRegistry(f.file)), []);
  assert.equal(listCandidates([join(f.base, 'missing'), f.documents], loadRegistry(f.file)).length, 2);
});

test('slugId derives a registry id from the name', () => {
  assert.equal(slugId('Grid Bot'), 'grid-bot');
  assert.equal(slugId('  Città Già  '), 'citta-gia');
  assert.equal(slugId('duches.dev'), 'duches-dev');
  assert.equal(slugId('a'.repeat(40)), 'a'.repeat(32));
  assert.equal(slugId('ab' + ' '.repeat(30) + 'cd'), 'ab-cd');
  assert.equal(slugId('x'.repeat(31) + ' y'), 'x'.repeat(31));
  assert.throws(() => slugId('!!!'), InvalidInputError);
});

test('addProject appends the project, keeps existing entries as they are and leaves no temp file', () => {
  const f = fixture();
  const added = addProject(f.file, f.roots, join(f.documents, 'gridbot'), '  Grid Bot ');
  assert.deepEqual(added, { id: 'grid-bot', name: 'Grid Bot', aliases: [] });
  const saved = JSON.parse(readFileSync(f.file, 'utf8'));
  assert.deepEqual(saved, [
    { id: 'enercoin', name: 'Enercoin', cwd: join(f.scaling, 'Enercoin'), aliases: ['ener coin'], note: 'hand' },
    { id: 'grid-bot', name: 'Grid Bot', cwd: join(f.documents, 'gridbot'), aliases: [] },
  ]);
  assert.equal(readdirSync(f.base).filter((n) => n.endsWith('.tmp')).length, 0);
});

test('addProject only accepts a folder from the current candidate list', () => {
  const f = fixture();
  const before = readFileSync(f.file, 'utf8');
  for (const cwd of [
    join(f.base, 'outside'),
    join(f.scaling, 'escape-link'),
    join(f.scaling, '.hidden'),
    join(f.scaling, 'Enercoin'),
    join(f.scaling, 'notes.txt'),
    join(f.scaling, 'Fresh', '..', '..', 'outside'),
    join(f.scaling, 'Fresh') + '/',
    '/',
  ]) {
    assert.throws(() => addProject(f.file, f.roots, cwd, 'X'), InvalidInputError, cwd);
  }
  assert.throws(() => addProject(f.file, [], join(f.scaling, 'Fresh'), 'Fresh'), InvalidInputError);
  assert.equal(readFileSync(f.file, 'utf8'), before);
});

test('addProject rejects a bad name and an id that already exists', () => {
  const f = fixture();
  const before = readFileSync(f.file, 'utf8');
  assert.throws(() => addProject(f.file, f.roots, join(f.scaling, 'Fresh'), '   '), InvalidInputError);
  assert.throws(() => addProject(f.file, f.roots, join(f.scaling, 'Fresh'), 'x'.repeat(81)), InvalidInputError);
  assert.throws(() => addProject(f.file, f.roots, join(f.scaling, 'Fresh'), 'ENERCOIN'), ConflictError);
  assert.equal(readFileSync(f.file, 'utf8'), before);
});

test('addProject refuses to write when the registry on disk is already invalid', () => {
  const f = fixture();
  writeFileSync(f.file, JSON.stringify([{ id: 'x', name: 'X', cwd: join(f.base, 'gone') }]));
  const before = readFileSync(f.file, 'utf8');
  assert.throws(() => addProject(f.file, f.roots, join(f.scaling, 'Fresh'), 'Fresh'), /cwd is not a directory/);
  assert.equal(readFileSync(f.file, 'utf8'), before);
});

test('PROJECT_ROOTS is optional, comma separated and must be absolute', () => {
  const base = { ROUTER_TOKEN: 'x'.repeat(16), AGENT_BIN: '/usr/bin/claude' };
  assert.deepEqual(loadConfig(base).PROJECT_ROOTS, []);
  assert.deepEqual(loadConfig({ ...base, PROJECT_ROOTS: ' /a/Scaling , /b/Documents ,' }).PROJECT_ROOTS, ['/a/Scaling', '/b/Documents']);
  assert.throws(() => loadConfig({ ...base, PROJECT_ROOTS: '/a,Documents' }));
});
