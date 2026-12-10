import { readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { z } from 'zod';

const ALIAS_MAX = 80;

const ProjectSchema = z.object({
  id: z.string().regex(/^[a-z0-9-]{1,32}$/),
  name: z.string().min(1).max(80),
  cwd: z.string().regex(/^\//, 'cwd must be absolute'),
  aliases: z.array(z.string().min(1).max(ALIAS_MAX)).default([]),
});

export type Project = z.infer<typeof ProjectSchema>;

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** The registry is the only source of working directories: any bad entry rejects the whole file. */
export function parseRegistry(raw: unknown, isDir: (path: string) => boolean = isDirectory): Project[] {
  const projects = z.array(ProjectSchema).min(1).parse(raw);
  const seen = new Set<string>();
  for (const project of projects) {
    if (seen.has(project.id)) throw new Error(`duplicate project id: ${project.id}`);
    seen.add(project.id);
    if (!isDir(project.cwd)) throw new Error(`cwd is not a directory: ${project.cwd}`);
  }
  return projects;
}

export function loadRegistry(file: string): Project[] {
  return parseRegistry(JSON.parse(readFileSync(file, 'utf8')));
}

/** What clients may see of a project: never the working directory. */
export type PublicProject = Pick<Project, 'id' | 'name' | 'aliases'>;

export const publicProject = ({ id, name, aliases }: Project): PublicProject => ({ id, name, aliases });

export class AliasError extends Error {}
export class UnknownProjectError extends Error {}

/** Aliases are dictated free text: trim, drop empties and case-insensitive duplicates (first spelling wins). */
export function normalizeAliases(input: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of input) {
    const alias = raw.trim();
    if (!alias) continue;
    if (alias.length > ALIAS_MAX) throw new AliasError(`an alias is longer than ${ALIAS_MAX} characters`);
    const key = alias.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(alias);
  }
  return out;
}

/**
 * Replaces the aliases of one project and nothing else. The current file and the result are both
 * validated with parseRegistry, and the write is temp file + rename, so a failure leaves the file as it was.
 * Fully synchronous: concurrent requests cannot interleave between the read and the rename.
 */
export function updateAliases(
  file: string,
  id: string,
  aliases: string[],
  isDir: (path: string) => boolean = isDirectory,
): PublicProject {
  const raw: unknown = JSON.parse(readFileSync(file, 'utf8'));
  parseRegistry(raw, isDir);
  const entries = raw as Record<string, unknown>[];
  const index = entries.findIndex((entry) => entry.id === id);
  if (index < 0) throw new UnknownProjectError(`unknown project: ${id}`);

  // Only the `aliases` key of the matched entry changes; cwd, id, name and any hand-written keys are copied as they are.
  const next = entries.map((entry, i) => (i === index ? { ...entry, aliases: normalizeAliases(aliases) } : entry));
  const updated = parseRegistry(next, isDir)[index];

  const tmp = `${file}.tmp`;
  try {
    rmSync(tmp, { force: true });
    writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', { mode: statSync(file).mode & 0o777 });
    renameSync(tmp, file);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
  return publicProject(updated);
}
