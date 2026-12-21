import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_ROOT = path.resolve(__dirname, '..');

function resolveModuleId(fromId, specifier) {
  const fromDir = path.posix.dirname(fromId.replace(/^\.\//, ''));
  const joined = path.posix.normalize(fromDir === '.' ? specifier : `${fromDir}/${specifier}`);
  return joined.startsWith('./') ? joined : `./${joined}`;
}

function transformModule(id, rawSource) {
  let code = rawSource.replace(/^\uFEFF/, '');

  if (id === './regex-worker.js') {
    const marker = code.search(/\r?\nif\s*\(\s*typeof\s+self\s*!==\s*'undefined'/);
    if (marker >= 0) code = code.slice(0, marker) + '\n';
  }
  if (id === './scanner.js') {
    code = code
      .replace(/const\s+url\s*=\s*new\s+URL\(\s*'\.\/regex-worker\.js'\s*,\s*import\.meta\.url\s*\)\s*;/, "const url = '';")
      .replace(/\(await\s+import\(\s*'node:worker_threads'\s*\)\)\.Worker/, 'null');
  }

  const deps = [];
  code = code.replace(/^import\s*\{([\s\S]*?)\}\s*from\s*['"](\.[^'"]+)['"]\s*;?/gm, (_, names, specifier) => {
    const depId = resolveModuleId(id, specifier);
    if (!deps.includes(depId)) deps.push(depId);
    const mapped = names
      .split(',')
      .map(s => s.trim())
      .filter(Boolean)
      .map(part => {
        const m = part.match(/^([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)$/);
        return m ? `${m[1]}: ${m[2]}` : part;
      })
      .join(', ');
    return `const { ${mapped} } = __req(${JSON.stringify(depId)});`;
  });

  const exportEntries = [];
  code = code.replace(/^export\s*\{([^}]*)\}\s*;?/gm, (_, names) => {
    for (const part of names.split(',').map(s => s.trim()).filter(Boolean)) {
      const m = part.match(/^([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)$/);
      exportEntries.push({ local: m ? m[1] : part, exported: m ? m[2] : part });
    }
    return '';
  });

  code = code.replace(/^export\s+((?:async\s+)?function\*?|class)\s+([A-Za-z_$][\w$]*)\b/gm, (_, decl, name) => {
    exportEntries.push({ local: name, exported: name });
    return `${decl} ${name}`;
  });

  code = code.replace(/^export\s+(const|let|var)\s+([A-Za-z_$][\w$]*)\b/gm, (_, kind, name) => {
    exportEntries.push({ local: name, exported: name });
    return `${kind} ${name}`;
  });

  if (/^\s*(import|export)\b/m.test(code)) {
    const match = code.match(/^\s*(import|export)\b[^\n]*/m);
    throw new Error(`Unsupported ESM syntax remaining in ${id}: ${match?.[0]}`);
  }
  if (/\bimport\.meta\b/.test(code)) {
    throw new Error(`Unsupported import.meta remaining in ${id}`);
  }

  const getters = exportEntries
    .map(({ exported, local }) => `Object.defineProperty(__exp,${JSON.stringify(exported)},{enumerable:true,get(){return ${local};}});`)
    .join('');

  return { deps, factoryBody: `${getters}\n${code}` };
}

export function buildStarfall({ rootDir = DEFAULT_ROOT, outDir = path.join(rootDir, 'dist') } = {}) {
  const entryId = './starfall-adapter.js';
  const manifest = JSON.parse(fs.readFileSync(path.join(rootDir, 'manifest.json'), 'utf8'));
  const css = fs.readFileSync(path.join(rootDir, 'style.css'), 'utf8').replace(/^\uFEFF/, '');

  const queue = [entryId];
  const modules = new Map();
  while (queue.length) {
    const id = queue.shift();
    if (modules.has(id)) continue;
    const absPath = path.join(rootDir, id.replace(/^\.\//, ''));
    const raw = fs.readFileSync(absPath, 'utf8');
    const transformed = transformModule(id, raw);
    modules.set(id, transformed);
    for (const dep of transformed.deps) {
      if (!modules.has(dep)) queue.push(dep);
    }
  }

  const factoryEntries = [...modules.entries()]
    .map(([id, { factoryBody }]) => `${JSON.stringify(id)}: function(__req, __exp) {\n${factoryBody}\n}`)
    .join(',\n');

  const bundleCode = `(function() {\n'use strict';\nglobalThis.__TR_STARFALL_CSS__ = ${JSON.stringify(css)};\nconst __factories = {\n${factoryEntries}\n};\nconst __cache = {};\nfunction __req(id) {\n  if (__cache[id]) return __cache[id].exports;\n  const mod = { exports: {} };\n  __cache[id] = mod;\n  __factories[id](__req, mod.exports);\n  return mod.exports;\n}\n__req(${JSON.stringify(entryId)});\n})();\n`;

  // Validate classic script syntax before writing outputs.
  new Function(bundleCode);

  fs.mkdirSync(outDir, { recursive: true });
  const testZip = path.join(outDir, 'sillytavern-text-revision-test.zip');
  if (fs.existsSync(testZip)) fs.rmSync(testZip);

  const jsOut = path.join(outDir, '词句修订-星落酒馆助手版.js');
  const jsonOut = path.join(outDir, '词句修订-星落酒馆助手版.json');

  const scriptPayload = {
    type: 'script',
    enabled: true,
    name: '词句修订',
    id: 'sillytavern-text-revision-starfall',
    content: bundleCode,
    info: `词句修订 v${manifest.version}（星落·酒馆助手适配版）`,
    button: {
      enabled: false,
      buttons: [],
    },
    data: {},
  };

  fs.writeFileSync(jsOut, bundleCode, 'utf8');
  fs.writeFileSync(jsonOut, JSON.stringify(scriptPayload, null, 2) + '\n', 'utf8');

  return { jsOut, jsonOut, moduleCount: modules.size, version: manifest.version, bundleBytes: Buffer.byteLength(bundleCode, 'utf8') };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = buildStarfall();
  console.log(`Built Starfall bundle v${result.version} (${result.moduleCount} modules, ${result.bundleBytes} bytes):`);
  console.log(`- ${result.jsonOut}`);
  console.log(`- ${result.jsOut}`);
}
