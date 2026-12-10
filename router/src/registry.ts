import { readFileSync, statSync } from 'node:fs';
import { z } from 'zod';

const ProjectSchema = z.object({
  id: z.string().regex(/^[a-z0-9-]{1,32}$/),
  name: z.string().min(1).max(80),
  cwd: z.string().regex(/^\//, 'cwd must be absolute'),
  aliases: z.array(z.string().min(1).max(80)).default([]),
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
