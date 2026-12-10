import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AliasError, UnknownProjectError, normalizeAliases, updateAliases } from '../dist/registry.js';

function registryFile(entries) {
  const dir = mkdtempSync(join(tmpdir(), 'router-aliases-'));
  const file = join(dir, 'projects.json');
  writeFileSync(file, JSON.stringify(entries(dir), null, 2));
  return { dir, file, read: () => JSON.parse(readFileSync(file, 'utf8')) };
}

const two = (dir) => [
  { id: 'enercoin', name: 'Enercoin', cwd: dir, aliases: ['ener coin'] },
  { id: 'paseo', name: 'Paseo', cwd: dir, aliases: [], note: 'kept by hand' },
];

test('normalizeAliases trims, drops empties and case-insensitive duplicates, keeps order', () => {
  assert.deepEqual(normalizeAliases(['  ener coin ', '', '   ', 'Enercoyn', 'ENER COIN', 'enercoyn']), [
    'ener coin',
    'Enercoyn',
  ]);
  assert.deepEqual(normalizeAliases([]), []);
});

test('normalizeAliases rejects an alias over 80 characters instead of truncating it', () => {
  assert.doesNotThrow(() => normalizeAliases([' ' + 'a'.repeat(80) + ' ']));
  assert.throws(() => normalizeAliases(['a'.repeat(81)]), AliasError);
});

test('updateAliases replaces only the aliases of the given project and returns the public view', () => {
  const reg = registryFile(two);
  const result = updateAliases(reg.file, 'enercoin', ['enercoyn', ' ener coin ', 'enercoyn']);
  assert.deepEqual(result, { id: 'enercoin', name: 'Enercoin', aliases: ['enercoyn', 'ener coin'] });
  assert.deepEqual(reg.read(), [
    { id: 'enercoin', name: 'Enercoin', cwd: reg.dir, aliases: ['enercoyn', 'ener coin'] },
    { id: 'paseo', name: 'Paseo', cwd: reg.dir, aliases: [], note: 'kept by hand' },
  ]);
  assert.deepEqual(readdirSync(reg.dir), ['projects.json'], 'no temp file left behind');
});

test('updateAliases on an unknown project throws and leaves the file untouched', () => {
  const reg = registryFile(two);
  const before = readFileSync(reg.file, 'utf8');
  assert.throws(() => updateAliases(reg.file, 'nope', ['x']), UnknownProjectError);
  assert.equal(readFileSync(reg.file, 'utf8'), before);
});

test('updateAliases refuses to write when the registry on disk is already invalid', () => {
  const reg = registryFile((dir) => [
    { id: 'enercoin', name: 'Enercoin', cwd: dir },
    { id: 'enercoin', name: 'Dup', cwd: dir },
  ]);
  const before = readFileSync(reg.file, 'utf8');
  assert.throws(() => updateAliases(reg.file, 'enercoin', ['x']), /duplicate project id/);
  assert.equal(readFileSync(reg.file, 'utf8'), before);
});

test('updateAliases refuses to write when the result would not validate', () => {
  const reg = registryFile(two);
  const before = readFileSync(reg.file, 'utf8');
  assert.throws(() => updateAliases(reg.file, 'enercoin', ['a'.repeat(81)]), AliasError);
  assert.equal(readFileSync(reg.file, 'utf8'), before);
});
