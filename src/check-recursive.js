const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { DebugLogger } = require('./util/DebugLogger');

const ROOT = path.resolve(__dirname, '..');
const TARGET_DIRS = [
  path.join(ROOT, 'src')
];
const JS_EXTENSIONS = new Set(['.js', '.cjs']);
const REQUIRE_REGEX = /require\(\s*['"](.+?)['"]\s*\)/g;
const logger = new DebugLogger({ scope: 'check' });

function shouldSkipPath(targetPath) {
  const normalized = targetPath.split(path.sep).join('/');
  return normalized.includes('/_old/') || normalized.endsWith('_old.js') || normalized.endsWith('_old.cjs');
}

function listJavaScriptFiles(dirPath, results = []) {
  const entries = fs.readdirSync(dirPath, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dirPath, entry.name);
    if (shouldSkipPath(fullPath)) {
      continue;
    }
    if (entry.isDirectory()) {
      listJavaScriptFiles(fullPath, results);
      continue;
    }
    if (entry.isFile() && JS_EXTENSIONS.has(path.extname(entry.name))) {
      results.push(fullPath);
    }
  }
  return results;
}

function runSyntaxChecks(files) {
  for (const filePath of files) {
    const result = spawnSync(process.execPath, ['--check', filePath], {
      cwd: ROOT,
      stdio: 'inherit'
    });
    if (result.status !== 0) {
      process.exit(result.status || 1);
    }
  }
}

function resolveRequireTarget(fromFile, request) {
  if (!request.startsWith('.')) {
    return null;
  }

  const absoluteBase = path.resolve(path.dirname(fromFile), request);
  const candidates = [
    absoluteBase,
    `${absoluteBase}.js`,
    `${absoluteBase}.cjs`,
    path.join(absoluteBase, 'index.js'),
    path.join(absoluteBase, 'index.cjs')
  ];

  for (const candidate of candidates) {
    if (!candidate.startsWith(ROOT) || shouldSkipPath(candidate)) {
      continue;
    }
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return candidate;
    }
  }

  return null;
}

function buildDependencyGraph(files) {
  const fileSet = new Set(files);
  const graph = new Map();

  for (const filePath of files) {
    const content = fs.readFileSync(filePath, 'utf8');
    const dependencies = new Set();
    for (const match of content.matchAll(REQUIRE_REGEX)) {
      const resolved = resolveRequireTarget(filePath, match[1]);
      if (resolved && fileSet.has(resolved)) {
        dependencies.add(resolved);
      }
    }
    graph.set(filePath, [...dependencies]);
  }

  return graph;
}

function detectCycles(graph) {
  const visited = new Set();
  const active = new Set();
  const stack = [];
  const cycles = [];
  const cycleKeys = new Set();

  function visit(node) {
    if (active.has(node)) {
      const startIndex = stack.indexOf(node);
      const cycle = [...stack.slice(startIndex), node];
      const key = cycle.join('->');
      if (!cycleKeys.has(key)) {
        cycleKeys.add(key);
        cycles.push(cycle);
      }
      return;
    }
    if (visited.has(node)) {
      return;
    }

    visited.add(node);
    active.add(node);
    stack.push(node);
    for (const dependency of graph.get(node) || []) {
      visit(dependency);
    }
    stack.pop();
    active.delete(node);
  }

  for (const node of graph.keys()) {
    visit(node);
  }

  return cycles;
}

function formatRelative(filePath) {
  return path.relative(ROOT, filePath).split(path.sep).join('/');
}

function main() {
  const files = TARGET_DIRS.flatMap((dirPath) => listJavaScriptFiles(dirPath)).sort();
  runSyntaxChecks(files);

  const graph = buildDependencyGraph(files);
  const cycles = detectCycles(graph);
  if (cycles.length > 0) {
    logger.error('Circular local require() dependencies detected:');
    for (const cycle of cycles) {
      logger.error(`- ${cycle.map(formatRelative).join(' -> ')}`);
    }
    process.exit(1);
  }

  logger.info(`Checked ${files.length} files. No syntax errors or local require() cycles detected.`);
}

main();
