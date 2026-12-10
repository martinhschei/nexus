import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import type ts from 'typescript';
import { didYouMean, problem, type Problem } from './problem.js';
import type { FieldSpec, ModelSpec } from './models/spec.js';

// Type checks an extension against the SDK and the manifest's own models, so a wrong model or field name, a wrong
// value type or a misused ctx call fails in `try`/`check` with a line number instead of at run time.
const SDK_FILE = fileURLToPath(new URL('../sdk/index.ts', import.meta.url));
const SDK = '/nexus/sdk/index.ts';
const MODELS = '/nexus/models.d.ts';
const AMBIENT = '/nexus/ambient.d.ts';

const AMBIENT_SOURCE = 'declare const console: { log(...a: unknown[]): void; info(...a: unknown[]): void; warn(...a: unknown[]): void; error(...a: unknown[]): void };\n';

function fieldType(f: FieldSpec): string {
  if (f.ref !== undefined) return 'string';
  switch (f.type) {
    case 'integer': case 'decimal': return 'number';
    case 'boolean': return 'boolean';
    case 'json': return 'import("@nexus/sdk").Json';
    case 'enum': return f.values?.length ? f.values.map((v) => JSON.stringify(v)).join(' | ') : 'string';
    default: return 'string';
  }
}

/** The `Models` interface of the SDK, filled from the manifest's models. */
export function modelTypes(specs: ModelSpec[]): string {
  if (!specs.length) return '';
  const body = specs.map((s) => `    ${JSON.stringify(s.name)}: { ${Object.entries(s.fields).map(([n, f]) => `${JSON.stringify(n)}: ${fieldType(f)}${f.required ? '' : ' | null'}`).join('; ')} };`).join('\n');
  return `declare module '@nexus/sdk' {\n  interface Models {\n${body}\n  }\n}\nexport {};\n`;
}

let tsLib: typeof ts | undefined;
let sdkSource: string | undefined;
const libCache = new Map<string, ts.SourceFile>();

export async function typecheckExtension(source: string, file: string, specs: ModelSpec[]): Promise<Problem[]> {
  tsLib ??= (await import('typescript')).default;
  const t = tsLib;
  sdkSource ??= await readFile(SDK_FILE, 'utf8');
  const entry = '/nexus/extension.ts';
  const virtual = new Map<string, string>([[entry, source], [SDK, sdkSource], [AMBIENT, AMBIENT_SOURCE], [MODELS, modelTypes(specs)]]);
  const options: ts.CompilerOptions = {
    target: t.ScriptTarget.ES2022, module: t.ModuleKind.ESNext, moduleResolution: t.ModuleResolutionKind.Bundler, lib: ['lib.es2022.d.ts'], types: [],
    strict: true, noImplicitAny: false, noEmit: true, skipLibCheck: true, baseUrl: '/nexus', paths: { '@nexus/sdk': [SDK] }
  };
  const base = t.createCompilerHost(options);
  const host: ts.CompilerHost = {
    ...base,
    fileExists: (name) => virtual.has(name) || base.fileExists(name),
    readFile: (name) => virtual.get(name) ?? base.readFile(name),
    getSourceFile: (name, languageVersion) => {
      const text = virtual.get(name);
      if (text !== undefined) return t.createSourceFile(name, text, languageVersion, true);
      const cached = libCache.get(name);
      if (cached) return cached;
      const loaded = base.getSourceFile(name, languageVersion);
      if (loaded) libCache.set(name, loaded);
      return loaded;
    }
  };
  const roots = [entry, AMBIENT, ...(virtual.get(MODELS) ? [MODELS] : [])];
  const program = t.createProgram(roots, options, host);
  const fields = [...new Set(specs.flatMap((s) => Object.keys(s.fields)))].concat(['id', 'external_id', 'created_at', 'updated_at']);
  const models = specs.map((s) => s.name);

  return [...program.getSyntacticDiagnostics(program.getSourceFile(entry)), ...program.getSemanticDiagnostics(program.getSourceFile(entry))].slice(0, 10).map((d) => {
    const message = t.flattenDiagnosticMessageText(d.messageText, '\n');
    const at = d.file && d.start !== undefined ? d.file.getLineAndCharacterOfPosition(d.start) : undefined;
    const name = /(?:Property|Object literal may only specify known properties, (?:and|but)) '([^']+)'/.exec(message)?.[1];
    const suggestion = name ? didYouMean(name, /does not exist on type '\{ ?id: string/.test(message) || message.includes('known properties') ? fields : models.concat(fields)) : undefined;
    return problem('extension_type_error', `${message.split('\n')[0]}`, suggestion ? `Did you mean "${suggestion}"?` : `Fix the type error. ctx.db.<model> rows have the fields of your models: ${specs.map((s) => `${s.name}(${Object.keys(s.fields).join(', ')})`).join('; ') || '(no models yet)'}`, {
      location: { file, ...(at ? { line: at.line + 1 } : {}) }, ...(suggestion ? { suggestion } : {}), context: { code: `TS${d.code}`, ...(at ? { column: at.character + 1 } : {}) }
    });
  });
}
