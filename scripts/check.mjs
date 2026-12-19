#!/usr/bin/env node
/**
 * Dependency-free repository check:
 * - syntax-checks every .js/.mjs file with `node --check`,
 * - verifies required files/scripts exist,
 * - verifies sensitive local files are ignored / not tracked,
 * - scans source/public/scripts for hard-coded API-key-like strings.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SKIP_DIRS = new Set(['node_modules', '.git', 'data', '.tmp', '.scratch', '.opencode']);

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walk(path.join(dir, entry.name), out);
    } else {
      out.push(path.join(dir, entry.name));
    }
  }
  return out;
}

const errors = [];
const files = walk(ROOT);
const jsFiles = files.filter((file) => /\.(?:js|mjs)$/.test(file));
console.log(`check: syntax checking ${jsFiles.length} JS files`);

for (const file of jsFiles) {
  try {
    execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
  } catch (err) {
    errors.push(`syntax error in ${path.relative(ROOT, file)}: ${String(err.stderr || err.message).trim()}`);
  }
}

const requiredFiles = [
  'package.json',
  'config.example.json',
  'keys.example.json',
  'src/index.js',
  'src/proxy-server.js',
  'src/config.js',
  'src/config-watcher.js',
  'src/history.js',
  'src/shutdown.js',
  'public/dashboard.html',
  'scripts/bench-tps.mjs',
];
for (const relative of requiredFiles) {
  if (!fs.existsSync(path.join(ROOT, relative))) errors.push(`missing required file: ${relative}`);
}

const packageJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
for (const script of ['start', 'test', 'check', 'bench:tps']) {
  if (!packageJson.scripts?.[script]) errors.push(`package.json missing script: ${script}`);
}

const gitignore = fs.existsSync(path.join(ROOT, '.gitignore'))
  ? fs.readFileSync(path.join(ROOT, '.gitignore'), 'utf8')
  : '';
for (const pattern of ['keys.json', '.env', 'data/']) {
  if (!gitignore.split(/\r?\n/).some((line) => line.trim() === pattern || line.trim() === `${pattern}*` || line.trim() === `${pattern}/`)) {
    errors.push(`.gitignore should ignore ${pattern}`);
  }
}

// Ensure sensitive local files are not tracked when running inside a git repo.
try {
  const tracked = execFileSync('git', ['ls-files'], { cwd: ROOT, encoding: 'utf8' }).split(/\r?\n/).filter(Boolean);
  for (const file of tracked) {
    const base = path.basename(file);
    if (base === 'keys.json' || base.startsWith('.env') || /^keys\..*\.json$/.test(base) && base !== 'keys.example.json') {
      errors.push(`sensitive file is tracked by git: ${file}`);
    }
    if (file.startsWith('data/') || /\.sqlite(?:-|$)/.test(file)) {
      errors.push(`runtime data file is tracked by git: ${file}`);
    }
  }
} catch {
  console.log('check: git not available, skipping tracked-file check');
}

const secretPatterns = [
  /sk-[A-Za-z0-9_-]{20,}/g,
];
const secretScanDirs = ['src', 'public', 'scripts'];
for (const dir of secretScanDirs) {
  const abs = path.join(ROOT, dir);
  if (!fs.existsSync(abs)) continue;
  for (const file of walk(abs)) {
    if (!/\.(?:js|mjs|json|html|css)$/.test(file)) continue;
    const text = fs.readFileSync(file, 'utf8');
    for (const pattern of secretPatterns) {
      pattern.lastIndex = 0;
      const match = pattern.exec(text);
      if (match) errors.push(`possible hard-coded secret in ${path.relative(ROOT, file)}: ${match[0].slice(0, 8)}…`);
    }
  }
}

if (errors.length) {
  for (const error of errors) console.error(`check: ${error}`);
  process.exit(1);
}

console.log('check: ok');
