// Resolve ESM exclusively from the verified snapshot, even if the previous
// installation directory disappears while a request is using it.
let sources;
export function initialize({ root, files }) {
  sources = new Map([...files].map(([name, text]) => [new URL(name, root).href, text]));
}

export function resolve(specifier, context, next) {
  if (specifier.startsWith('node:')) return next(specifier, context);
  const url = new URL(specifier, context.parentURL).href;
  if (!sources.has(url)) throw new Error('Module outside active Team-Hub package');
  return { url, shortCircuit: true };
}

export function load(url, context, next) {
  if (url.startsWith('node:')) return next(url, context);
  if (!sources.has(url)) throw new Error('Unknown Team-Hub source');
  return { format: 'module', source: sources.get(url), shortCircuit: true };
}
