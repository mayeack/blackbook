// Bundles the server into packages/server/dist/index.js (and the `yb` CLI into dist/cli.js), and the gate in front of
// it (packages/gate: its server and its access code command) the same way, so production runs
// on plain `node`: no tsx at runtime (it keeps a transform cache on disk) and no npm (it writes a log per run).
// The @yb/* workspace packages are TypeScript and get bundled in; everything else in node_modules stays
// external and loads from there (better-sqlite3 is a native addon).
import { build } from 'esbuild';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const bundle = (dir) => ({
  entryPoints: { index: resolve(dir, 'src/index.ts'), cli: resolve(dir, 'src/cli.ts') },
  outdir: resolve(dir, 'dist'),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node24',
  sourcemap: true,
  logLevel: 'warning',
  plugins: [
    {
      name: 'external-node-modules',
      setup(b) {
        b.onResolve({ filter: /^[^./]/ }, (args) => (args.path.startsWith('@yb/') ? undefined : { path: args.path, external: true }));
      },
    },
  ],
});

for (const name of ['server', 'gate']) {
  const dir = resolve(root, 'packages', name);
  await build(bundle(dir));
  process.stdout.write(`bundled ${relative(process.cwd(), resolve(dir, 'dist/index.js'))} and dist/cli.js\n`);
}
