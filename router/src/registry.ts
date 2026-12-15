import { readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, join, sep } from 'node:path';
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

/** The request is wrong (answered 400). */
export class InvalidInputError extends Error {}
export class AliasError extends InvalidInputError {}
export class UnknownProjectError extends Error {}
/** The request clashes with the registry (answered 409). */
export class ConflictError extends Error {}

const NAME_MAX = 80;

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
  const entries = readRawRegistry(file, isDir);
  const index = entries.findIndex((entry) => entry.id === id);
  if (index < 0) throw new UnknownProjectError(`unknown project: ${id}`);

  // Only the `aliases` key of the matched entry changes; cwd, id, name and any hand-written keys are copied as they are.
  const next = entries.map((entry, i) => (i === index ? { ...entry, aliases: normalizeAliases(aliases) } : entry));
  return publicProject(writeRegistry(file, next, isDir)[index]);
}

/** Reads the file as written (hand-added keys included) after checking that it is a valid registry. */
function readRawRegistry(file: string, isDir: (path: string) => boolean): Record<string, unknown>[] {
  const raw: unknown = JSON.parse(readFileSync(file, 'utf8'));
  parseRegistry(raw, isDir);
  return raw as Record<string, unknown>[];
}

/** Validates the new content with parseRegistry, then writes temp file + rename so a failure leaves the file as it was. */
function writeRegistry(file: string, next: Record<string, unknown>[], isDir: (path: string) => boolean): Project[] {
  const parsed = parseRegistry(next, isDir);
  const tmp = `${file}.tmp`;
  try {
    rmSync(tmp, { force: true });
    writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', { mode: statSync(file).mode & 0o777 });
    renameSync(tmp, file);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
  return parsed;
}

export interface Candidate {
  /** Path as listed under the root; the exact string POST /projects must send back. */
  cwd: string;
  /** Root folder name, for grouping in the UI. */
  root: string;
  folder: string;
}

function realOrNull(path: string): string | null {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

const isInside = (path: string, dir: string) => path.startsWith(dir.endsWith(sep) ? dir : dir + sep);

/**
 * Folders that may become projects: direct, visible subfolders of PROJECT_ROOTS that are not registered yet.
 * A symlink counts only when its real path is still inside one of the roots.
 */
export function listCandidates(roots: string[], projects: Project[]): Candidate[] {
  const realRoots = roots.map(realOrNull).filter((r): r is string => r !== null);
  const registered = new Set(projects.map((p) => realOrNull(p.cwd) ?? p.cwd));
  const out: Candidate[] = [];
  for (const root of roots) {
    if (realOrNull(root) === null) continue;
    const folders = readdirSync(root)
      .filter((name) => !name.startsWith('.'))
      .sort((a, b) => a.localeCompare(b, 'en', { sensitivity: 'base' }));
    for (const folder of folders) {
      const cwd = join(root, folder);
      const real = realOrNull(cwd);
      if (!real || !isDirectory(real) || registered.has(real)) continue;
      if (!realRoots.some((r) => isInside(real, r))) continue;
      out.push({ cwd, root: basename(root), folder });
    }
  }
  return out;
}

/** Registry id from a display name: lowercase ASCII, other characters become '-', at most 32 characters. */
export function slugId(name: string): string {
  const id = name
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32)
    .replace(/-+$/, '');
  if (!id) throw new InvalidInputError('the name must contain letters or digits');
  return id;
}

/**
 * Adds a project for one of the current candidate folders. The folder must match a candidate exactly,
 * so the phone can only pick from what the server offers, never name a path of its own.
 */
export function addProject(
  file: string,
  roots: string[],
  cwd: string,
  name: string,
  isDir: (path: string) => boolean = isDirectory,
): PublicProject {
  const entries = readRawRegistry(file, isDir);
  const projects = parseRegistry(entries, isDir);
  if (!listCandidates(roots, projects).some((c) => c.cwd === cwd)) {
    throw new InvalidInputError('folder is not available to add');
  }
  const display = name.trim();
  if (!display || display.length > NAME_MAX) throw new InvalidInputError(`the name must be 1-${NAME_MAX} characters`);
  const id = slugId(display);
  if (projects.some((p) => p.id === id)) throw new ConflictError(`project id already exists: ${id}`);

  const next = [...entries, { id, name: display, cwd, aliases: [] }];
  return publicProject(writeRegistry(file, next, isDir)[next.length - 1]);
}
