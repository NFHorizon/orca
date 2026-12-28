// Build the pinned fork without running Electron or attaching to an installed Orca.
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync, copyFileSync, cpSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync,
  readdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const root = fileURLToPath(new URL('../', import.meta.url));
const source = join(root, 'vendor/orca');
const build = join(root, '.tmp/build');
const cache = join(root, '.tmp/cache');
const output = join(build, 'orca-runtime');

const TARGET_MAP = {
  'aarch64-apple-darwin': ['darwin-arm64'],
  'x86_64-apple-darwin': ['darwin-x64'],
  'universal-apple-darwin': ['darwin-arm64', 'darwin-x64'],
  'darwin-arm64': ['darwin-arm64'],
  'darwin-x64': ['darwin-x64'],
  'x86_64-pc-windows-msvc': ['win32-x64'],
  'aarch64-pc-windows-msvc': ['win32-arm64'],
  'win32-x64': ['win32-x64'],
  'win32-arm64': ['win32-arm64'],
  'x86_64-unknown-linux-gnu': ['linux-x64-glibc'],
  'aarch64-unknown-linux-gnu': ['linux-arm64-glibc'],
  'x86_64-unknown-linux-musl': ['linux-x64-musl'],
  'aarch64-unknown-linux-musl': ['linux-arm64-musl'],
  'linux-x64-glibc': ['linux-x64-glibc'],
  'linux-arm64-glibc': ['linux-arm64-glibc'],
  'linux-x64-musl': ['linux-x64-musl'],
  'linux-arm64-musl': ['linux-arm64-musl'],
};

export function detectLinuxLibc(header = process.report?.getReport?.()?.header) {
  return header && typeof header === 'object' && 'glibcVersionRuntime' in header ? 'glibc' : 'musl';
}

export function detectHostTarget(platform = process.platform, arch = process.arch, libc = detectLinuxLibc()) {
  if (platform === 'darwin') return `darwin-${arch}`;
  if (platform === 'win32') return `win32-${arch}`;
  if (platform === 'linux') return `linux-${arch}-${libc}`;
  throw new Error(`Unsupported Orca build platform: ${platform}`);
}

function normalizeArch(arch) {
  if (arch === 'x86_64' || arch === 'x64') return 'x64';
  if (arch === 'aarch64' || arch === 'arm64') return 'arm64';
  return arch;
}

export function resolveTargetNames({
  requestedTarget,
  env = process.env,
  platform = process.platform,
  arch = process.arch,
  libc = detectLinuxLibc(),
} = {}) {
  const host = detectHostTarget(platform, arch, libc);
  let requested = requestedTarget || env.TAURI_ENV_TARGET_TRIPLE || env.CARGO_BUILD_TARGET;
  if (!requested && env.TAURI_ENV_ARCH) {
    const normalizedArch = normalizeArch(env.TAURI_ENV_ARCH);
    if (platform === 'darwin') requested = `darwin-${normalizedArch}`;
    else if (platform === 'win32') requested = `win32-${normalizedArch}`;
    else if (platform === 'linux') requested = `linux-${normalizedArch}-${libc}`;
  }
  requested ||= host;
  const targetNames = TARGET_MAP[requested];
  if (!targetNames) throw new Error(`Unsupported Orca build target: ${requested}`);
  return { host, targetNames };
}

export function slotRequiredPaths(target, nodePtyNativeArtifacts) {
  return [
    'orcad-server.js',
    'daemon-entry.js',
    'out/cli/index.js',
    'package.json',
    '.runtime-node',
    '.server-target',
    'node_modules/@parcel/watcher/watcher.node',
    ...nodePtyNativeArtifacts,
  ];
}

const run = (file, args, cwd, env = process.env, extra = {}) =>
  execFileSync(file, args, { cwd, env, stdio: 'inherit', ...extra });
const read = (file, args, cwd) => execFileSync(file, args, { cwd, encoding: 'utf8' }).trim();
const sha256 = path => createHash('sha256').update(readFileSync(path)).digest('hex');

const DEFAULT_ORCA_RUNTIME_BASE_URL = 'https://aiegress.cypridina.cn/updates/orca-runtime';

/**
 * Deduplicate byte-identical files across multi-target slots using hard links
 * so duplicate bundles (such as 22 MB orcad-server.js across darwin-arm64 and
 * darwin-x64) occupy storage only once while keeping all relative paths intact.
 */
export function deduplicateSlotFiles(bundleDir, slotDirs) {
  if (!Array.isArray(slotDirs) || slotDirs.length < 2) return 0;
  const canonical = new Map();
  let linked = 0;

  function collectFiles(rootDir, relative = '') {
    const out = [];
    const current = relative ? join(rootDir, relative) : rootDir;
    if (!existsSync(current)) return out;
    for (const name of readdirSync(current).sort()) {
      const rel = relative ? `${relative}/${name}` : name;
      const full = join(rootDir, rel);
      const stat = lstatSync(full);
      if (stat.isDirectory()) out.push(...collectFiles(rootDir, rel));
      else if (stat.isFile()) out.push({ rel, full, stat });
    }
    return out;
  }

  for (const slot of slotDirs) {
    const slotRoot = join(bundleDir, slot);
    for (const { rel, full, stat } of collectFiles(slotRoot)) {
      if (stat.size < 4096) continue;
      const digest = sha256(full);
      const key = `${rel}:${digest}`;
      const existing = canonical.get(key);
      if (!existing) {
        canonical.set(key, { full, ino: stat.ino, dev: stat.dev });
        continue;
      }
      if (existing.ino === stat.ino && existing.dev === stat.dev) continue;
      try {
        unlinkSync(full);
        linkSync(existing.full, full);
        linked += 1;
      } catch {
        // Cross-device or filesystem without hard links: leave original intact.
      }
    }
  }
  return linked;
}

/**
 * Package per-architecture Orca runtime archives (.tar.gz) and manifest.json
 * for on-demand first-open workbench downloads.
 */
export function packageRuntimeArchives({
  bundleDir,
  packagesDir = join(build, 'orca-runtime-packages'),
  baseUrl = process.env.AIEGRESS_ORCA_RUNTIME_BASE_URL || DEFAULT_ORCA_RUNTIME_BASE_URL,
  version,
  commit,
  targets,
}) {
  const normalizedBase = baseUrl.replace(/\/+$/, '');
  mkdirSync(packagesDir, { recursive: true });
  const manifestPath = join(packagesDir, 'manifest.json');
  let manifest = { schemaVersion: 1, version, commit, targets: {} };
  if (existsSync(manifestPath)) {
    try {
      const previous = JSON.parse(readFileSync(manifestPath, 'utf8'));
      if (previous.schemaVersion === 1 && previous.version === version && previous.commit === commit && previous.targets) {
        manifest = previous;
      }
    } catch {
      // Rewrite corrupt manifest cleanly.
    }
  }

  for (const { target, hash, slot, node } of targets) {
    const filename = `orca-runtime-${target}-${version}.tar.gz`;
    const archivePath = join(packagesDir, filename);
    const stage = mkdtempSync(join(packagesDir, `.stage-${target}-`));
    try {
      const stageRoot = join(stage, 'orca-runtime');
      mkdirSync(stageRoot, { recursive: true });
      cpSync(join(bundleDir, slot), join(stageRoot, slot), { recursive: true });
      const nodeDest = join(stageRoot, node);
      mkdirSync(dirname(nodeDest), { recursive: true });
      copyFileSync(join(bundleDir, node), nodeDest);
      if (!target.startsWith('win32-')) chmodSync(nodeDest, 0o755);
      cpSync(join(bundleDir, 'web'), join(stageRoot, 'web'), { recursive: true });
      for (const meta of ['LICENSE-Orca', 'LICENSE-Node']) {
        const src = join(bundleDir, meta);
        if (existsSync(src)) copyFileSync(src, join(stageRoot, meta));
      }
      const targetSource = {
        version,
        commit,
        target,
        nodeSha256: { [target]: hash },
      };
      writeFileSync(join(stageRoot, 'source.json'), JSON.stringify(targetSource, null, 2) + '\n');
      const partial = `${archivePath}.partial`;
      rmSync(partial, { force: true });
      execFileSync('tar', ['-czf', partial, '-C', stageRoot, '.'], {
        env: { ...process.env, COPYFILE_DISABLE: '1' },
        stdio: 'inherit',
      });
      renameSync(partial, archivePath);
      const digest = sha256(archivePath);
      const bytes = statSync(archivePath).size;
      manifest.targets[target] = {
        filename,
        url: `${normalizedBase}/${encodeURIComponent(filename)}`,
        sha256: digest,
        bytes,
        nodeSha256: hash,
      };
    } finally {
      rmSync(stage, { recursive: true, force: true });
    }
  }

  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
  return { manifestPath, manifest };
}

async function main() {
  const { values: options } = parseArgs({
    options: {
      target: { type: 'string' },
      'if-needed': { type: 'boolean' },
      package: { type: 'boolean' },
      'base-url': { type: 'string' },
    },
  });
  if (!['darwin', 'win32', 'linux'].includes(process.platform) || Number(process.versions.node.split('.')[0]) !== 24) {
    throw new Error('Building the Orca workspace requires macOS, Windows, or Linux and Node.js 24.');
  }
  if (!existsSync(join(source, 'package.json'))) {
    throw new Error('Initialize the vendor/orca submodule before building.');
  }
  const commit = read('git', ['rev-parse', 'HEAD'], source);
  // Frozen local releases have no parent index. Their standalone clone records its original gitlink.
  const pin = existsSync(join(root, '.git'))
    ? /^160000 ([0-9a-f]+) 0\t/.exec(read('git', ['ls-files', '--stage', '--', 'vendor/orca'], root))?.[1]
    : read('git', ['rev-parse', '--verify', 'refs/cockpit/frozen-gitlink'], source);
  if (commit !== pin || read('git', ['status', '--porcelain'], source)) {
    throw new Error('Build from a clean checkout of the vendor/orca revision pinned by this worktree.');
  }

  const manifest = JSON.parse(readFileSync(join(source, 'package.json'), 'utf8'));
  const { NODE_RUNTIME_PIN, nodeRuntimeAsset, nodeRuntimeReleaseUrl, nodeRuntimeExecutablePath } =
    await import('../vendor/orca/src/shared/node-runtime/node-runtime-pin.ts');
  const { orcadNodePtyNativeArtifacts, orcadNodeRuntimeExecutable } =
    await import('../vendor/orca/src/shared/remote-runtime/orcad-distribution/orcad-artifacts.ts');

  const { host, targetNames } = resolveTargetNames({ requestedTarget: options.target });
  const targets = targetNames.map(target => {
    const asset = nodeRuntimeAsset(target);
    if (!asset) throw new Error(`No pinned Node runtime asset for target: ${target}`);
    const hash = asset.executableSha256;
    const executableRel = orcadNodeRuntimeExecutable(target);
    return {
      target,
      asset,
      hash,
      slot: `slot-${target}`,
      node: join('runtimes', `node-${hash}`, ...executableRel.split('/')),
      requiredPaths: slotRequiredPaths(target, orcadNodePtyNativeArtifacts(target)),
    };
  });
  const sourceRecord = JSON.stringify({
    version: manifest.version, commit, recipeSha256: sha256(fileURLToPath(import.meta.url)),
    nodeSha256: Object.fromEntries(targets.map(({ target, hash }) => [target, hash])),
  }, null, 2) + '\n';

  function hasCurrentBundle() {
    const provenance = join(output, 'source.json');
    if (!existsSync(provenance) || readFileSync(provenance, 'utf8') !== sourceRecord ||
        !existsSync(join(output, 'web/web-index.html'))) return false;
    return targets.every(({ target, hash, slot, node, requiredPaths }) =>
      requiredPaths.every(path => existsSync(join(output, slot, path))) &&
      readFileSync(join(output, slot, '.runtime-node'), 'utf8').trim() === hash &&
      readFileSync(join(output, slot, '.server-target'), 'utf8').trim() === target &&
      existsSync(join(output, node)) && sha256(join(output, node)) === hash
    );
  }
  if (options['if-needed'] && hasCurrentBundle()) {
    console.log(`Orca runtime is current (${commit.slice(0, 12)}, ${targetNames.join(', ')}).`);
    if (options.package) {
      const { manifestPath } = packageRuntimeArchives({
        bundleDir: output,
        baseUrl: options['base-url'],
        version: manifest.version,
        commit,
        targets,
      });
      console.log(`Packaged Orca runtime archives: ${manifestPath}`);
    }
    process.exit(0);
  }

  const pnpmVersion = manifest.packageManager.split('+')[0].slice('pnpm@'.length);
  const tools = join(cache, 'orca-build-tools', `pnpm-${pnpmVersion}`);
  const toolsBin = join(tools, 'node_modules', '.bin');
  const pnpm = join(tools, 'node_modules/pnpm/bin/pnpm.mjs');
  if (!existsSync(pnpm)) {
    mkdirSync(tools, { recursive: true });
    run(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['install', '--prefix', tools, '--no-save', '--package-lock=false',
      '--no-audit', '--no-fund', `pnpm@${pnpmVersion}`], tools, process.env, { shell: process.platform === 'win32' });
  }
  if (read(process.execPath, [pnpm, '--version'], source) !== pnpmVersion) {
    throw new Error('The build package manager differs from the fork’s version.');
  }
  const runtimeCache = join(cache, 'orca-node-runtime');
  const env = {
    ...process.env, PATH: toolsBin + delimiter + process.env.PATH, HUSKY: '0', CI: 'true',
    ORCA_NODE_RUNTIME_CACHE_DIR: runtimeCache,
  };
  const task = (args, dir = source) => run(process.execPath, [pnpm, ...args], dir, env);
  const install = ['install', '--frozen-lockfile', '--ignore-scripts', '--prefer-offline'];
  task(install);
  task(install, join(source, 'mobile'));
  task(['run', 'build:web']);
  // The standalone daemon also serves its mobile page. Generate its engines before building it.
  task(['run', 'postinstall'], join(source, 'mobile'));
  task(['run', 'build:mobile-web']);

  const { extract } =
    await import('../vendor/orca/config/scripts/node-runtime/archive-identity/update-node-runtime-pin.mjs');
  const { ensurePinnedNodeExecutable, fetchPinnedFile } =
    await import('../vendor/orca/config/scripts/orcad-distribution/prebuilds/pinned-node-downloads.mjs');
  const upstream = join(source, 'config/scripts/orcad-distribution/prebuilds');
  const prebuilds = join(source, 'out/orcad-prebuilds');

  async function buildSlot(bundle, stage, { target, asset, hash, slot, node }) {
    const [targetPlatform, arch] = target.split('-');
    const isDarwin = targetPlatform === 'darwin';
    const isWindows = targetPlatform === 'win32';
    if (!isDarwin && target !== host) {
      throw new Error(`Building Orca slot ${target} requires a matching ${target} host (current: ${host}).`);
    }
    const pinned = await ensurePinnedNodeExecutable({ target, cacheDir: runtimeCache });
    const probe = spawnSync(pinned, ['-p', 'process.arch'], { encoding: 'utf8' });
    // An Intel Mac cannot execute ARM; an ARM Mac without Rosetta cannot execute Intel.
    const crossCompile = isDarwin && target !== host && probe.error?.errno === -86; // macOS EBADARCH
    if (!crossCompile && probe.stdout?.trim() !== arch) {
      throw probe.error || new Error(`Could not execute the pinned ${target} Node runtime.`);
    }
    run(crossCompile ? process.execPath : pinned, [
      join(upstream, 'build-orcad-prebuilds.mjs'), `--slot=${target}`,
    ], source, { ...env, npm_package_config_node_gyp_arch: arch });
    if (isWindows) {
      run(process.execPath, [
        join(source, 'config/scripts/native-build/windows/build-windows-process-tree-addon.mjs'),
        `--arch=${arch}`,
      ], source, env);
    }
    if (isDarwin) {
      const cpu = arch === 'x64' ? 'x86_64' : 'arm64';
      for (const name of ['pty.node', 'spawn-helper']) {
        read('lipo', [join(prebuilds, target, name), '-verify_arch', cpu], source);
      }
      if (crossCompile) {
        // The upstream manifest records process.arch. The two binaries above were cross-compiled.
        const path = join(prebuilds, 'manifest.json');
        const record = JSON.parse(readFileSync(path, 'utf8'));
        record.slots[target].arch = arch;
        writeFileSync(path, JSON.stringify(record, null, 2) + '\n');
      }
    }

    const slotDir = join(bundle, slot);
    // The fork's profile workers resolve this sibling during the bundle's own smoke test.
    const executable = join(bundle, node);
    mkdirSync(dirname(executable), { recursive: true });
    copyFileSync(pinned, executable);
    if (!isWindows) chmodSync(executable, 0o755);
    run(process.execPath, [
      join(upstream, 'build-orcad-node.mjs'), '--target', target, '--out-dir', slotDir,
    ], source, { ...env, ...(!crossCompile && { ORCAD_NODE_RUNTIME_PATH: executable }) });
    writeFileSync(join(slotDir, 'package.json'), '{"type":"commonjs"}\n');
    if (readFileSync(join(slotDir, '.runtime-node'), 'utf8').trim() !== hash ||
        readFileSync(join(slotDir, '.server-target'), 'utf8').trim() !== target) {
      throw new Error(`The built ${target} slot differs from its runtime pin.`);
    }
    if (sha256(executable) !== hash) throw new Error(`Packaged ${target} Node failed its checksum.`);
    if (!crossCompile) {
      read(executable, [join(slotDir, 'orcad-server.js'), '--help'], slotDir);
      run(executable, [join(upstream, 'orcad-prebuild-smoke-child.cjs'),
        join(slotDir, 'node_modules/node-pty'), NODE_RUNTIME_PIN.version], slotDir, env);
    }
    if (!existsSync(join(bundle, 'LICENSE-Node'))) {
      const archive = await fetchPinnedFile({
        url: nodeRuntimeReleaseUrl(asset.source, asset.archive),
        destination: join(runtimeCache, asset.archive), sha256: asset.archiveSha256,
      });
      const archiveRoot = nodeRuntimeExecutablePath(target, asset.archive).split('/')[0];
      const licenseEntry = `${archiveRoot}/LICENSE`;
      const licenseStage = join(stage, 'node-license');
      mkdirSync(licenseStage, { recursive: true });
      extract(archive, licenseStage, licenseEntry);
      copyFileSync(join(licenseStage, ...licenseEntry.split('/')), join(bundle, 'LICENSE-Node'));
    }
  }

  mkdirSync(build, { recursive: true });
  const stage = mkdtempSync(join(build, '.orca-runtime-'));
  const previous = join(stage, 'previous');
  const bundle = join(stage, 'bundle');
  try {
    mkdirSync(bundle);
    // Upstream runs the generated CommonJS workers before each slot receives its own module boundary.
    writeFileSync(join(stage, 'package.json'), '{"type":"commonjs"}\n');
    for (const target of targets) await buildSlot(bundle, stage, target);
    const deduped = deduplicateSlotFiles(bundle, targets.map(({ slot }) => slot));
    if (deduped > 0) console.log(`Deduplicated ${deduped} shared Orca slot files via hard links.`);
    cpSync(join(source, 'out/web'), join(bundle, 'web'), { recursive: true, dereference: true });
    copyFileSync(join(source, 'LICENSE'), join(bundle, 'LICENSE-Orca'));
    writeFileSync(join(bundle, 'source.json'), sourceRecord);
    if (existsSync(output)) renameSync(output, previous);
    try {
      renameSync(bundle, output);
    } catch (error) {
      if (existsSync(previous)) renameSync(previous, output);
      throw error;
    }
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
  console.log(`Staged Orca ${manifest.version} (${commit.slice(0, 12)}, ${targetNames.join(', ')}) at ${output}`);
  if (options.package) {
    const { manifestPath } = packageRuntimeArchives({
      bundleDir: output,
      baseUrl: options['base-url'],
      version: manifest.version,
      commit,
      targets,
    });
    console.log(`Packaged Orca runtime archives: ${manifestPath}`);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  await main();
}
