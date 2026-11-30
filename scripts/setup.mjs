// Installs the git pre-commit hook. Run via `npm run setup`.
import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

let hooksDir;
try {
  hooksDir = execFileSync('git', ['rev-parse', '--git-path', 'hooks'], { cwd: root, encoding: 'utf8' }).trim();
} catch {
  console.log('setup: not a git checkout, skipping hook install');
  process.exit(0);
}

const target = join(resolve(root, hooksDir), 'pre-commit');
if (!existsSync(dirname(target))) mkdirSync(dirname(target), { recursive: true });
copyFileSync(join(root, 'scripts', 'pre-commit'), target);
chmodSync(target, 0o755);
console.log(`setup: installed pre-commit hook at ${target}`);
