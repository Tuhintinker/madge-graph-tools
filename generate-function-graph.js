#!/usr/bin/env node
import path from 'path';
import fs from 'fs/promises';
import { fileURLToPath } from 'url';
import yargs from 'yargs';
import { hideBin } from 'yargs/helpers';
import fg from 'fast-glob';
import { parse } from '@babel/parser';
import traverse from '@babel/traverse';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const argv = yargs(hideBin(process.argv))
  .scriptName('generate-function-graph')
  .usage('$0 <repo> [options]')
  .positional('repo', {
    describe: 'Path to the project repository (relative or absolute)',
    type: 'string'
  })
  .option('extensions', {
    alias: 'e',
    describe: 'Comma-separated list of file extensions to include',
    type: 'string',
    default: 'js,jsx,ts,tsx,mjs,cjs'
  })
  .option('exclude', {
    describe: 'Regex to exclude files/dirs',
    type: 'string',
    default: '(node_modules|dist|build|coverage|\\.git|\\.next|out|tmp|\\.cache)'
  })
  .option('dot', {
    describe: 'Output DOT filepath',
    type: 'string',
    default: path.join(__dirname, 'function-graph.dot')
  })
  .option('json', {
    describe: 'Output JSON filepath',
    type: 'string',
    default: path.join(__dirname, 'function-graph.json')
  })
  .help()
  .demandCommand(1)
  .argv;

const repoPathArg = argv._[0];
if (!repoPathArg) {
  console.error('❌ Please provide the path to your project repo.\nExample: node generate-function-graph.js ../my-project');
  process.exit(1);
}

const projectPath = path.resolve(__dirname, String(repoPathArg));
console.log(`🔬 Building function-level graph for: ${projectPath}`);

const exts = argv.extensions.split(',').map(s => s.trim()).filter(Boolean);
const excludeRe = new RegExp(argv.exclude);

const parserPlugins = [
  'jsx',
  'classProperties',
  'classPrivateProperties',
  'classPrivateMethods',
  'dynamicImport',
  'exportDefaultFrom',
  'exportNamespaceFrom',
  'objectRestSpread',
  'optionalChaining',
  'nullishCoalescingOperator',
  'topLevelAwait',
  'decorators-legacy',
  'typescript'
];

function parseFile(code, isModule = true) {
  return parse(code, {
    sourceType: isModule ? 'module' : 'unambiguous',
    plugins: parserPlugins
  });
}

function normalizeFile(p) {
  return path.relative(projectPath, p).replace(/\\/g, '/');
}

// Data structures
// exportedFunctions: Map<file, Map<exportedName, functionMeta>>
// importBindings: Map<file, Map<localName, { importedName, fromFile }>>
// functionCalls: edges from exported function -> caller function
const exportedFunctions = new Map();
const importBindings = new Map();
const edges = new Set();
const nodes = new Map(); // key -> { id, file, name, exported }

function addNode(file, name, exported) {
  const id = `${file}#${name}`;
  if (!nodes.has(id)) nodes.set(id, { id, file, name, exported: !!exported });
  return id;
}

function addEdge(fromId, toId) {
  edges.add(`${fromId} -> ${toId}`);
}

async function scanFiles() {
  const patterns = exts.map(ext => `**/*.${ext}`);
  const paths = await fg(patterns, {
    cwd: projectPath,
    absolute: true,
    dot: false,
    ignore: ['**/node_modules/**', '**/dist/**', '**/build/**', '**/.git/**', '**/.next/**', '**/out/**', '**/tmp/**', '**/.cache/**']
  });
  return paths.filter(p => !excludeRe.test(p));
}

function recordExport(file, name) {
  if (!exportedFunctions.has(file)) exportedFunctions.set(file, new Map());
  exportedFunctions.get(file).set(name, { file, name });
  addNode(file, name, true);
}

function recordImport(file, localName, importedName, fromFile) {
  if (!importBindings.has(file)) importBindings.set(file, new Map());
  importBindings.get(file).set(localName, { importedName, fromFile });
}

function resolveImportSource(currentFile, source) {
  if (!source) return null;
  if (source.startsWith('.')) {
    const full = path.resolve(path.dirname(currentFile), source);
    // try with extensions
    const candidates = ['', ...exts.map(ext => `.${ext}`), '/index.js', '/index.ts', '/index.tsx', '/index.jsx', '/index.mjs', '/index.cjs'];
    for (const suff of candidates) {
      const p = full + suff;
      // We cannot sync check reliably; accept best-effort relative normalization
      return normalizeFile(p);
    }
  }
  // non-relative import: skip mapping
  return null;
}

function analyzeAST(fileAbs, code) {
  const file = normalizeFile(fileAbs);
  let ast;
  try {
    ast = parseFile(code);
  } catch (e) {
    return; // skip unparsable files
  }

  // Track current function name stack
  const funcStack = [];
  const pushFunc = (name) => funcStack.push(name || '<anonymous>');
  const popFunc = () => funcStack.pop();
  const currentFunc = () => funcStack[funcStack.length - 1] || '<top-level>';

  // First pass: collect exports and imports
  traverse(ast, {
    ImportDeclaration(pathNode) {
      const src = pathNode.node.source.value;
      for (const spec of pathNode.node.specifiers) {
        if (spec.type === 'ImportSpecifier') {
          recordImport(file, spec.local.name, spec.imported.name, resolveImportSource(fileAbs, src));
        } else if (spec.type === 'ImportDefaultSpecifier') {
          recordImport(file, spec.local.name, 'default', resolveImportSource(fileAbs, src));
        } else if (spec.type === 'ImportNamespaceSpecifier') {
          // namespace imports not handled at function symbol granularity
        }
      }
    },
    ExportNamedDeclaration(pathNode) {
      const { declaration, specifiers, source } = pathNode.node;
      if (declaration) {
        if (declaration.type === 'FunctionDeclaration' && declaration.id) {
          recordExport(file, declaration.id.name);
        }
        if (declaration.type === 'VariableDeclaration') {
          for (const d of declaration.declarations) {
            if (d.id && d.id.type === 'Identifier' && d.init && (d.init.type === 'ArrowFunctionExpression' || d.init.type === 'FunctionExpression')) {
              recordExport(file, d.id.name);
            }
          }
        }
      }
      if (specifiers && specifiers.length && !source) {
        for (const s of specifiers) {
          if (s.exported && s.exported.type === 'Identifier') {
            recordExport(file, s.exported.name);
          }
        }
      }
      // re-exports from other files skipped for now
    },
    ExportDefaultDeclaration(pathNode) {
      const decl = pathNode.node.declaration;
      if (decl.type === 'FunctionDeclaration' && decl.id) {
        recordExport(file, decl.id.name);
      } else {
        // default anonymous -> name as 'default'
        recordExport(file, 'default');
      }
    }
  });

  // Second pass: find calls to imported functions and link to the current function
  traverse(ast, {
    enter(p) {
      if (p.isFunctionDeclaration()) {
        pushFunc(p.node.id ? p.node.id.name : '<anonymous>');
      } else if (p.isFunctionExpression() || p.isArrowFunctionExpression()) {
        // Try to infer name if assigned: const foo = () => {}
        let name = '<anonymous>';
        if (p.parent && p.parent.type === 'VariableDeclarator' && p.parent.id.type === 'Identifier') {
          name = p.parent.id.name;
        } else if (p.parent && p.parent.type === 'AssignmentExpression' && p.parent.left.type === 'Identifier') {
          name = p.parent.left.name;
        }
        pushFunc(name);
      }
    },
    exit(p) {
      if (p.isFunctionDeclaration() || p.isFunctionExpression() || p.isArrowFunctionExpression()) {
        popFunc();
      }
    },
    CallExpression(p) {
      const callee = p.node.callee;
      if (callee.type === 'Identifier') {
        const local = callee.name;
        const imports = importBindings.get(file);
        if (imports && imports.has(local)) {
          const { importedName, fromFile } = imports.get(local);
          if (fromFile && exportedFunctions.has(fromFile)) {
            const expMap = exportedFunctions.get(fromFile);
            // default maps to 'default' export or any function if not found
            const targetName = importedName === 'default' ? (expMap.has('default') ? 'default' : Array.from(expMap.keys())[0]) : importedName;
            if (targetName && expMap.has(targetName)) {
              const fromId = addNode(fromFile, targetName, true);
              const toId = addNode(file, currentFunc(), false);
              addEdge(fromId, toId);
            }
          }
        }
      }
    }
  });
}

function toDOT() {
  const lines = [];
  lines.push('digraph FunctionGraph {');
  lines.push('  rankdir=LR;');
  lines.push('  node [shape=box, style=filled, fillcolor="#eef5ff", color="#6699cc", fontname="Segoe UI" ];');
  for (const node of nodes.values()) {
    const label = `${node.name}\n(${node.file})`;
    const color = node.exported ? '#ccffcc' : '#ffffff';
    lines.push(`  "${node.id}" [label="${label}", fillcolor="${color}"];`);
  }
  for (const e of edges) {
    lines.push(`  ${e};`);
  }
  lines.push('}');
  return lines.join('\n');
}

(async () => {
  try {
    const files = await scanFiles();
    for (const f of files) {
      try {
        const code = await fs.readFile(f, 'utf8');
        analyzeAST(f, code);
      } catch (_) {
        // skip unreadable files
      }
    }

    // Ensure output directories exist
    const dotPath = path.resolve(__dirname, argv.dot);
    const jsonPath = path.resolve(__dirname, argv.json);
    await fs.mkdir(path.dirname(dotPath), { recursive: true });
    await fs.mkdir(path.dirname(jsonPath), { recursive: true });

    // Emit
    const dot = toDOT();
    await fs.writeFile(dotPath, dot, 'utf8');

    const json = {
      nodes: Array.from(nodes.values()),
      edges: Array.from(edges).map(e => {
        const [from, , to] = e.split(' ');
        return { from: from.replaceAll('"', ''), to: to.replaceAll('"', '').replace(';', '') };
      })
    };
    await fs.writeFile(jsonPath, JSON.stringify(json, null, 2), 'utf8');

    console.log(`📝 Function DOT written to: ${dotPath}`);
    console.log(`🧾 Function JSON written to: ${jsonPath}`);
    console.log('ℹ️ Render DOT with: dot -Tsvg function-graph.dot -o function-graph.svg');
  } catch (err) {
    console.error('⚠️ Error generating function graph:', err);
    process.exit(1);
  }
})();
