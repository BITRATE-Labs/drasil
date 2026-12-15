import { mkdir, readFile, writeFile } from 'node:fs/promises';
import ts from 'typescript';

// Only these SDK-free leaves are published as ESM. Bot and server entries stay CommonJS.
const entries = {
  'setup/settings': 'settings',
  'delegation/approvalPresentation': 'approvalPresentation',
  'reports/analysis': 'reportAnalysis',
  'cases/reviewPriority': 'cases/reviewPriority',
  'cases/moderationReasonForm': 'cases/moderationReasonForm',
  'protocols/index': 'protocols/index',
  'protocols/model': 'protocols/model',
  'protocols/decisions': 'protocols/decisions',
  'protocols/examples': 'protocols/examples',
  'protocols/lifecycle': 'protocols/lifecycle',
  'protocols/editor': 'protocols/editor',
};
for (const [input, output] of Object.entries(entries)) {
  const fileName = input + '.ts';
  const source = await readFile(new URL('../src/' + fileName, import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.ES2020 },
    fileName,
  });
  const file = new URL('../dist/browser/' + output + '.mjs', import.meta.url);
  await mkdir(new URL('.', file), { recursive: true });
  // Native ESM needs extensions on relative imports and re-exports.
  await writeFile(file, outputText.replace(/(\bfrom\s+['"])(\.\.?\/[^'"]+)(['"])/g, '$1$2.mjs$3'));
}
