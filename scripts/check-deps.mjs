import fs from 'node:fs';
import { builtinModules, createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const rootDir = fs.realpathSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'));
const nodeRequire = createRequire(import.meta.url);

const NODE_BUILTINS = new Set(
  builtinModules.flatMap((name) => (name.startsWith('node:') ? [name, name.slice(5)] : [name, `node:${name}`])),
);

const FORBIDDEN_PURE_AND_RENDERER_PACKAGES = new Set([
  'better-sqlite3',
  'electron',
]);

// Explicit runtime-safe external package allowlist for pure packages & renderer
const ZONE_EXTERNAL_ALLOWLIST = {
  'packages/contracts': new Set(['zod']),
  'packages/domain': new Set(['zod']),
  'tv-kiosk/renderer': new Set(['zod', 'react', 'react-dom', 'scheduler']),
  'apps/admin-web': new Set(['zod']),
};

const SOURCE_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']);

function isTestFile(filePath) {
  return /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(filePath);
}

function isSourceFile(filePath) {
  return SOURCE_EXTENSIONS.has(path.extname(filePath));
}

function walkFiles(dir, predicate) {
  if (!fs.existsSync(dir)) return [];
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFiles(full, predicate));
    } else if (predicate(full)) {
      results.push(fs.realpathSync(full));
    }
  }
  return results;
}

function loadCompilerOptions(tsconfigPath) {
  if (!fs.existsSync(tsconfigPath)) {
    tsconfigPath = path.join(rootDir, 'tsconfig.base.json');
  }
  const readRes = ts.readConfigFile(tsconfigPath, ts.sys.readFile);
  if (readRes.error) {
    throw new Error(ts.flattenDiagnosticMessageText(readRes.error.messageText, '\n'));
  }
  const parsed = ts.parseJsonConfigFileContent(
    readRes.config,
    ts.sys,
    path.dirname(tsconfigPath),
  );
  return parsed.options;
}

function extractPackageName(specifier) {
  if (specifier.startsWith('@')) {
    const parts = specifier.split('/');
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : specifier;
  }
  return specifier.split('/')[0] ?? specifier;
}

function extractPackageRootFromNodeModules(filePath) {
  const normalized = filePath.replace(/\\/g, '/');
  const marker = '/node_modules/';
  const idx = normalized.lastIndexOf(marker);
  if (idx === -1) return null;
  const rest = normalized.slice(idx + marker.length);
  const parts = rest.split('/');
  if (parts[0]?.startsWith('@') && parts[1]) {
    return {
      pkgName: `${parts[0]}/${parts[1]}`,
      pkgDir: normalized.slice(0, idx + marker.length) + `${parts[0]}/${parts[1]}`,
    };
  }
  if (parts[0]) {
    return {
      pkgName: parts[0],
      pkgDir: normalized.slice(0, idx + marker.length) + parts[0],
    };
  }
  return null;
}

/**
 * Parse a file with TypeScript AST and extract all module specifiers
 * (import, export-from, import=, dynamic import(), require()).
 */
function extractAstSpecifiers(filePath) {
  const text = fs.readFileSync(filePath, 'utf8');
  const sourceFile = ts.createSourceFile(filePath, text, ts.ScriptTarget.Latest, true);
  const specifiers = [];

  function pushNode(specifierNode) {
    if (ts.isStringLiteralLike(specifierNode)) {
      const { line } = sourceFile.getLineAndCharacterOfPosition(specifierNode.getStart(sourceFile));
      specifiers.push({ specifier: specifierNode.text, line: line + 1 });
    }
  }

  function visit(node) {
    if (ts.isImportDeclaration(node) && node.moduleSpecifier) {
      pushNode(node.moduleSpecifier);
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier) {
      pushNode(node.moduleSpecifier);
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference) &&
      node.moduleReference.expression
    ) {
      pushNode(node.moduleReference.expression);
    } else if (ts.isCallExpression(node) && node.arguments.length >= 1) {
      const firstArg = node.arguments[0];
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword && firstArg) {
        pushNode(firstArg);
      } else if (ts.isIdentifier(node.expression) && node.expression.text === 'require' && firstArg) {
        pushNode(firstArg);
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return specifiers;
}

/**
 * Resolve runtime JS entrypoints from package.json exports/browser/module/main
 * so a `.d.ts`-only TS resolution cannot hide a Node-dependent runtime JS entry.
 */
function resolveRuntimeEntryFiles(pkgDir, subpath = '.') {
  const pkgJsonPath = path.join(pkgDir, 'package.json');
  if (!fs.existsSync(pkgJsonPath)) return [];
  const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'));
  const candidates = [];

  function collectExportTargets(node) {
    if (typeof node === 'string') {
      candidates.push(node);
    } else if (node && typeof node === 'object') {
      for (const key of ['browser', 'import', 'module', 'default', 'require', 'node']) {
        if (key in node) collectExportTargets(node[key]);
      }
    }
  }

  if (pkg.exports) {
    if (typeof pkg.exports === 'string') {
      if (subpath === '.') candidates.push(pkg.exports);
    } else if (typeof pkg.exports === 'object') {
      if (subpath in pkg.exports) {
        collectExportTargets(pkg.exports[subpath]);
      } else if (subpath === '.' && !Object.keys(pkg.exports).some((k) => k.startsWith('.'))) {
        collectExportTargets(pkg.exports);
      }
    }
  }

  if (subpath === '.') {
    if (typeof pkg.browser === 'string') candidates.push(pkg.browser);
    if (typeof pkg.module === 'string') candidates.push(pkg.module);
    if (typeof pkg.main === 'string') candidates.push(pkg.main);
  }

  const resolvedFiles = [];
  for (const rel of candidates) {
    const abs = path.resolve(pkgDir, rel);
    if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
      resolvedFiles.push(fs.realpathSync(abs));
    }
  }
  return [...new Set(resolvedFiles)];
}

function resolveTarget(specifier, containingFile, compilerOptions, workspacePkgByName) {
  if (NODE_BUILTINS.has(specifier) || specifier.startsWith('node:')) {
    return { kind: 'node_builtin', specifier };
  }

  const resolved = ts.resolveModuleName(specifier, containingFile, compilerOptions, ts.sys);
  const resolvedFile = resolved.resolvedModule?.resolvedFileName;
  const files = [];
  if (resolvedFile && fs.existsSync(resolvedFile)) {
    files.push(fs.realpathSync(resolvedFile));
  }

  // Also resolve runtime JS entry if specifier points to a package (workspace or external)
  if (!specifier.startsWith('.')) {
    const pkgName = extractPackageName(specifier);
    const subpath = specifier === pkgName ? '.' : `./${specifier.slice(pkgName.length + 1)}`;
    const workspacePkg = workspacePkgByName.get(pkgName);
    if (workspacePkg) {
      const pkgDir = fs.realpathSync(workspacePkg.pkgDir);
      for (const runtimeEntry of resolveRuntimeEntryFiles(pkgDir, subpath)) {
        if (!files.includes(runtimeEntry)) files.push(runtimeEntry);
      }
      if (files.length === 0 && subpath === '.') {
        for (const srcCandidate of ['src/index.ts', 'src/index.tsx', 'src/index.js']) {
          const abs = path.join(pkgDir, srcCandidate);
          if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
            files.push(fs.realpathSync(abs));
            break;
          }
        }
      }
    } else {
      try {
        const pkgJsonResolved = nodeRequire.resolve(`${pkgName}/package.json`, {
          paths: [path.dirname(containingFile), rootDir],
        });
        const pkgDir = fs.realpathSync(path.dirname(pkgJsonResolved));
        for (const runtimeEntry of resolveRuntimeEntryFiles(pkgDir, subpath)) {
          if (!files.includes(runtimeEntry)) files.push(runtimeEntry);
        }
      } catch {
        // Package may lack exports for ./package.json; fall back to node_modules lookup from resolvedFile
        if (resolvedFile) {
          const pkgInfo = extractPackageRootFromNodeModules(fs.realpathSync(resolvedFile));
          if (pkgInfo) {
            for (const runtimeEntry of resolveRuntimeEntryFiles(pkgInfo.pkgDir, subpath)) {
              if (!files.includes(runtimeEntry)) files.push(runtimeEntry);
            }
          }
        }
      }
    }
  } else if (files.length === 0) {
    const base = path.resolve(path.dirname(containingFile), specifier);
    const candidates = [base, ...[...SOURCE_EXTENSIONS].map((ext) => `${base}${ext}`)];
    for (const candidate of candidates) {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        files.push(fs.realpathSync(candidate));
        break;
      }
    }
    if (files.length === 0) {
      const relAttempt = path.relative(rootDir, base).replace(/\\/g, '/');
      return { kind: 'unresolved_relative', relAttempt };
    }
  }

  if (files.length > 0) {
    return {
      kind: 'files',
      targets: files.map((realResolved) => ({
        realResolved,
        relResolved: path.relative(rootDir, realResolved).replace(/\\/g, '/'),
      })),
    };
  }

  return { kind: 'external_name', packageName: extractPackageName(specifier) };
}

function classifyZone(relPath) {
  if (relPath.startsWith('..')) return 'outside_repo';
  if (relPath.includes('node_modules/')) return 'node_modules';
  if (relPath.startsWith('packages/contracts/')) return 'packages/contracts';
  if (relPath.startsWith('packages/domain/')) return 'packages/domain';
  if (relPath.startsWith('apps/tv-kiosk/src/renderer/')) return 'tv-kiosk/renderer';
  if (relPath.startsWith('apps/tv-kiosk/src/main/')) return 'tv-kiosk/main';
  if (relPath.startsWith('apps/tv-kiosk/src/preload/')) return 'tv-kiosk/preload';
  if (relPath.startsWith('apps/tv-kiosk/')) return 'tv-kiosk/other';
  if (relPath.startsWith('apps/edge-daemon/')) return 'apps/edge-daemon';
  if (relPath.startsWith('apps/admin-web/')) return 'apps/admin-web';
  if (relPath.startsWith('tools/')) return 'tools';
  return 'other';
}

const errors = [];

// 1. Inspect workspace package.json manifests
const workspaceGroups = ['packages', 'apps', 'tools'];
const workspacePackages = new Map();

for (const group of workspaceGroups) {
  const groupDir = path.join(rootDir, group);
  if (!fs.existsSync(groupDir)) continue;
  for (const entry of fs.readdirSync(groupDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const pkgDir = path.join(groupDir, entry.name);
    const pkgJsonPath = path.join(pkgDir, 'package.json');
    if (!fs.existsSync(pkgJsonPath)) continue;
    const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'));
    workspacePackages.set(`${group}/${entry.name}`, { pkgDir, pkgJsonPath, pkg });
  }
}

const workspacePkgByName = new Map(
  [...workspacePackages.values()]
    .filter((item) => Boolean(item.pkg.name))
    .map((item) => [item.pkg.name, item]),
);
const internalNames = new Set(workspacePkgByName.keys());

for (const [relPkgPath, { pkgJsonPath, pkg }] of workspacePackages.entries()) {
  const relJson = path.relative(rootDir, pkgJsonPath);
  const allDeps = {
    ...(pkg.dependencies ?? {}),
    ...(pkg.devDependencies ?? {}),
    ...(pkg.optionalDependencies ?? {}),
    ...(pkg.peerDependencies ?? {}),
  };

  for (const [depName, version] of Object.entries(allDeps)) {
    if (internalNames.has(depName) && version !== 'workspace:*') {
      errors.push(`${relJson}: internal dependency "${depName}" must use "workspace:*" (got "${version}")`);
    }
  }

  if ('better-sqlite3' in allDeps && relPkgPath !== 'apps/edge-daemon') {
    errors.push(`${relJson}: "better-sqlite3" is ONLY allowed in apps/edge-daemon`);
  }

  if ('electron' in allDeps && (relPkgPath === 'apps/edge-daemon' || relPkgPath.startsWith('packages/'))) {
    errors.push(`${relJson}: "electron" is forbidden in ${relPkgPath}`);
  }

  if (relPkgPath === 'packages/contracts') {
    for (const depName of Object.keys(allDeps)) {
      if (internalNames.has(depName)) {
        errors.push(`${relJson}: packages/contracts must not depend on workspace package "${depName}"`);
      }
    }
  }

  if (relPkgPath === 'packages/domain') {
    for (const depName of Object.keys(allDeps)) {
      if (internalNames.has(depName) && depName !== '@laodou/contracts') {
        errors.push(`${relJson}: packages/domain may only depend on @laodou/contracts (found "${depName}")`);
      }
    }
  }

  if (relPkgPath.startsWith('packages/')) {
    for (const depName of Object.keys(allDeps)) {
      const target = [...workspacePackages.entries()].find(([, v]) => v.pkg.name === depName);
      if (target && !target[0].startsWith('packages/')) {
        errors.push(`${relJson}: ${relPkgPath} cannot depend on "${depName}" (${target[0]})`);
      }
    }
  }
}

// 2. AST + resolved TS & runtime entrypoint graph validation for isolated zones
function verifyZoneGraph(zoneName, entryFiles, allowedZones, tsconfigPath) {
  const compilerOptions = loadCompilerOptions(tsconfigPath);
  const allowlist = ZONE_EXTERNAL_ALLOWLIST[zoneName] ?? new Set();
  const visited = new Set();
  const queue = [...entryFiles];

  while (queue.length > 0) {
    const file = queue.shift();
    if (!file || visited.has(file)) continue;
    visited.add(file);

    const relFile = path.relative(rootDir, file).replace(/\\/g, '/');
    const specifiers = extractAstSpecifiers(file);

    for (const { specifier, line } of specifiers) {
      const target = resolveTarget(specifier, file, compilerOptions, workspacePkgByName);

      if (target.kind === 'node_builtin') {
        errors.push(`${relFile}:${line}: [${zoneName}] must not import Node builtin "${specifier}"`);
        continue;
      }

      if (target.kind === 'external_name') {
        if (
          FORBIDDEN_PURE_AND_RENDERER_PACKAGES.has(target.packageName) ||
          !allowlist.has(target.packageName)
        ) {
          errors.push(
            `${relFile}:${line}: [${zoneName}] unallowlisted external package "${specifier}"`,
          );
        }
        continue;
      }

      if (target.kind === 'unresolved_relative') {
        const targetZone = classifyZone(target.relAttempt);
        if (!allowedZones.has(targetZone)) {
          errors.push(
            `${relFile}:${line}: [${zoneName}] relative import "${specifier}" escapes to forbidden zone "${targetZone}" (${target.relAttempt})`,
          );
        }
        continue;
      }

      for (const { realResolved, relResolved } of target.targets) {
        const targetZone = classifyZone(relResolved);

        if (targetZone === 'node_modules') {
          const pkgInfo = extractPackageRootFromNodeModules(realResolved);
          const pkgName = pkgInfo?.pkgName ?? null;
          if (!pkgName || FORBIDDEN_PURE_AND_RENDERER_PACKAGES.has(pkgName) || !allowlist.has(pkgName)) {
            errors.push(
              `${relFile}:${line}: [${zoneName}] resolved "${specifier}" to forbidden/unallowlisted package "${pkgName ?? relResolved}"`,
            );
            continue;
          }
          // Traverse runtime JS files of allowlisted external packages to ensure zero Node builtins
          if (isSourceFile(realResolved) && !realResolved.endsWith('.d.ts') && !visited.has(realResolved)) {
            queue.push(realResolved);
          }
          continue;
        }

        if (!allowedZones.has(targetZone)) {
          errors.push(
            `${relFile}:${line}: [${zoneName}] resolved "${specifier}" to forbidden zone "${targetZone}" (${relResolved})`,
          );
          continue;
        }

        // Traverse both src/ and built dist/ runtime JS files inside allowed workspace zones
        if (isSourceFile(realResolved) && !visited.has(realResolved)) {
          queue.push(realResolved);
        }
      }
    }
  }
}

const contractsEntries = [
  ...walkFiles(path.join(rootDir, 'packages/contracts/src'), (f) => isSourceFile(f) && !isTestFile(f)),
  ...walkFiles(path.join(rootDir, 'packages/contracts/dist'), (f) => f.endsWith('.js')),
];
verifyZoneGraph(
  'packages/contracts',
  contractsEntries,
  new Set(['packages/contracts']),
  path.join(rootDir, 'packages/contracts/tsconfig.json'),
);

const domainEntries = [
  ...walkFiles(path.join(rootDir, 'packages/domain/src'), (f) => isSourceFile(f) && !isTestFile(f)),
  ...walkFiles(path.join(rootDir, 'packages/domain/dist'), (f) => f.endsWith('.js')),
];
verifyZoneGraph(
  'packages/domain',
  domainEntries,
  new Set(['packages/domain', 'packages/contracts']),
  path.join(rootDir, 'packages/domain/tsconfig.json'),
);

const rendererEntries = walkFiles(
  path.join(rootDir, 'apps/tv-kiosk/src/renderer'),
  (f) => isSourceFile(f) && !isTestFile(f),
);
verifyZoneGraph(
  'tv-kiosk/renderer',
  rendererEntries,
  new Set(['tv-kiosk/renderer', 'packages/contracts', 'packages/domain']),
  path.join(rootDir, 'apps/tv-kiosk/tsconfig.renderer.json'),
);

const adminWebEntries = walkFiles(
  path.join(rootDir, 'apps/admin-web/src'),
  (f) => isSourceFile(f) && !isTestFile(f),
);
verifyZoneGraph(
  'apps/admin-web',
  adminWebEntries,
  new Set(['apps/admin-web', 'packages/contracts', 'packages/domain']),
  path.join(rootDir, 'apps/admin-web/tsconfig.json'),
);

if (errors.length > 0) {
  console.error('Dependency boundary check FAILED:');
  for (const err of errors) {
    console.error(`  - ${err}`);
  }
  process.exit(1);
}

console.log('Dependency boundary check passed.');
