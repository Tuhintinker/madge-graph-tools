#!/usr/bin/env node
import madge from 'madge';
import path from 'path';
import fs from 'fs/promises';
import { fileURLToPath } from 'url';
import yargs from 'yargs';
import { hideBin } from 'yargs/helpers';

// Resolve __dirname for ESM
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// CLI parsing
const argv = yargs(hideBin(process.argv))
  .scriptName('generate-graph')
  .usage('$0 <repo> [options]')
  .positional('repo', {
    describe: 'Path to the project repository (relative or absolute)',
    type: 'string'
  })
  .option('format', {
    alias: 'f',
    describe: 'Output image format',
    choices: ['png', 'svg', 'none'],
    default: 'png'
  })
  .option('output', {
    alias: 'o',
    describe: 'Output image path (png/svg), defaults to dependency-graph.[ext] in script folder',
    type: 'string'
  })
  .option('dot', {
    describe: 'Also write Graphviz DOT to this file path',
    type: 'string',
    default: path.join(__dirname, 'dependency-graph.dot')
  })
  .option('json', {
    describe: 'Also write dependency graph JSON to this file path',
    type: 'string',
    default: path.join(__dirname, 'dependency-graph.json')
  })
  .option('include-npm', {
    describe: 'Include npm dependencies (node_modules) in the graph',
    type: 'boolean',
    default: false
  })
  .option('extensions', {
    alias: 'e',
    describe: 'Comma-separated list of file extensions to include (e.g. js,jsx,ts,tsx)',
    type: 'string'
  })
  .option('exclude', {
    describe: 'Regex to exclude files/dirs (applied by madge excludeRegExp)',
    type: 'string'
  })
  .option('tsconfig', {
    describe: 'Path to tsconfig.json to resolve TS paths',
    type: 'string'
  })
  .option('webpack-config', {
    describe: 'Path to webpack config for alias resolution',
    type: 'string'
  })
  .option('layout', {
    describe: 'Graphviz layout engine used by madge (dot, neato, circo, fdp, sfdp, twopi)',
    choices: ['dot', 'neato', 'circo', 'fdp', 'sfdp', 'twopi'],
    default: 'dot'
  })
  .option('show-circular', {
    describe: 'Log circular dependencies summary',
    type: 'boolean',
    default: true
  })
  .option('show-orphans', {
    describe: 'Log orphan files (no dependents and no dependencies)',
    type: 'boolean',
    default: true
  })
  .demandCommand(1)
  .help()
  .argv;

const repoPathArg = argv._[0];
if (!repoPathArg) {
  console.error('❌ Please provide the path to your project repo.\nExample: node generate-graph.js ../my-project');
  process.exit(1);
}

const projectPath = path.resolve(__dirname, String(repoPathArg));
console.log(`📦 Generating dependency graph for: ${projectPath}`);

const fileExtensions = argv.extensions
  ? argv.extensions.split(',').map((s) => s.trim()).filter(Boolean)
  : ['js', 'jsx', 'ts', 'tsx', 'mjs', 'cjs'];

const excludeRegExp = argv.exclude
  ? [new RegExp(argv.exclude)]
  : [/(node_modules|dist|build|coverage|\.git|\.next|out|tmp|\.cache)/];

const baseMadgeOptions = {
  includeNpm: argv['include-npm'],
  fileExtensions,
  excludeRegExp,
  baseDir: projectPath,
  layout: argv.layout,
  detectiveOptions: {
    es6: { mixedImports: true },
    ts: { jsx: true }
  }
};

const imageExt = argv.format === 'none' ? null : argv.format;
const defaultImageOut = imageExt ? path.join(__dirname, `dependency-graph.${imageExt}`) : null;
const imageOutPath = imageExt ? path.resolve(__dirname, argv.output || defaultImageOut) : null;
const dotOutPath = path.resolve(__dirname, argv.dot);
const jsonOutPath = path.resolve(__dirname, argv.json);

(async () => {
  try {
    // Resolve optional configs only if they exist
    const resolveIfExists = async (p, base) => {
      if (!p) return undefined;
      const full = path.isAbsolute(p) ? p : path.resolve(base, p);
      try {
        await fs.access(full);
        return full;
      } catch {
        return undefined;
      }
    };

    const tsConfigPath = await resolveIfExists(argv.tsconfig, projectPath);
    const webpackConfigPath = await resolveIfExists(argv['webpack-config'], projectPath);

    const madgeOptions = {
      ...baseMadgeOptions,
      tsConfig: tsConfigPath,
      webpackConfig: webpackConfigPath
    };

    const res = await madge(projectPath, madgeOptions);

    // Basic stats
    const graphObj = res.obj();
    const nodeCount = Object.keys(graphObj).length;
    const edgeCount = Object.values(graphObj).reduce((acc, deps) => acc + deps.length, 0);
    console.log(`📊 Nodes: ${nodeCount}, Edges: ${edgeCount}`);

    if (argv['show-circular']) {
      const circular = res.circular();
      if (circular.length) {
        console.log(`🔁 Circular dependencies (${circular.length}):`);
        circular.forEach((cycle, i) => console.log(`  #${i + 1}: ${cycle.join(' -> ')}`));
      } else {
        console.log('🔁 No circular dependencies found.');
      }
    }

    if (argv['show-orphans']) {
      const orphans = res.orphans();
      if (orphans.length) {
        console.log(`🧩 Orphan (${orphans.length}):`);
        orphans.forEach((f) => console.log(`  - ${f}`));
      } else {
        console.log('🧩 No orphans found.');
      }
    }

    // Ensure output directories exist
    await fs.mkdir(path.dirname(dotOutPath), { recursive: true });
    await fs.mkdir(path.dirname(jsonOutPath), { recursive: true });
    if (imageExt && imageOutPath) {
      await fs.mkdir(path.dirname(imageOutPath), { recursive: true });
    }

    // Write DOT
    const dot = await res.dot();
    await fs.writeFile(dotOutPath, dot, 'utf8');
    console.log(`📝 DOT written to: ${dotOutPath}`);

    // Write JSON
    await fs.writeFile(jsonOutPath, JSON.stringify(graphObj, null, 2), 'utf8');
    console.log(`🧾 JSON written to: ${jsonOutPath}`);

    // Optionally create image
    if (imageExt && imageOutPath) {
      const out = await res.image(imageOutPath);
      console.log(`✅ ${imageExt.toUpperCase()} graph image created at: ${out}`);
      console.log('ℹ️ Tip: Use --format svg for clickable, zoomable detail in browsers.');
    } else {
      console.log('ℹ️ Skipping image generation (format set to none).');
    }
  } catch (err) {
    console.error('⚠️ Error generating graph:', err);
    process.exit(1);
  }
})();
