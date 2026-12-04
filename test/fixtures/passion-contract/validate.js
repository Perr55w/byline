// JavaScript port of Passion's contract v1 validator (server/contract/validate.ts). Supports exactly the keywords
// the copied schemas use: type, required, properties, items, enum, pattern, const, additionalProperties, minimum.
// Annotation keywords ($schema, $id, title, description) are ignored. Errors carry JSON paths like `$.facts[0].kind`.
import fs from 'node:fs';

const load = (name) => JSON.parse(fs.readFileSync(new URL(`./${name}.v1.json`, import.meta.url), 'utf8'));
const schemas = { manifest: load('manifest'), summary: load('summary'), facts: load('facts') };

const typeOf = (v) => v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v === 'number' ? (Number.isInteger(v) ? 'integer' : 'number') : typeof v;
const matchesType = (v, t) => t === 'number' ? (typeof v === 'number' && Number.isFinite(v)) : typeOf(v) === t;
const child = (p, k) => /^[A-Za-z_$][\w$]*$/.test(k) ? `${p}.${k}` : `${p}[${JSON.stringify(k)}]`;

function check(schema, v, p, errors) {
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some(t => matchesType(v, t))) { errors.push(`${p}: expected ${types.join(' or ')}, got ${typeOf(v)}`); return; }
  }
  if ('const' in schema && v !== schema.const) errors.push(`${p}: must equal ${JSON.stringify(schema.const)}`);
  if (schema.enum && !schema.enum.includes(v)) errors.push(`${p}: must be one of ${schema.enum.map(e => JSON.stringify(e)).join(', ')}`);
  if (schema.pattern !== undefined && typeof v === 'string' && !new RegExp(schema.pattern, 'u').test(v)) errors.push(`${p}: does not match pattern ${schema.pattern}`);
  if (schema.minimum !== undefined && typeof v === 'number' && v < schema.minimum) errors.push(`${p}: must be >= ${schema.minimum}`);
  if (schema.items && Array.isArray(v)) v.forEach((item, i) => check(schema.items, item, `${p}[${i}]`, errors));
  if (typeOf(v) === 'object') {
    for (const key of schema.required ?? []) if (!Object.hasOwn(v, key)) errors.push(`${p}: missing required property "${key}"`);
    const props = schema.properties ?? {};
    for (const [key, val] of Object.entries(v)) {
      if (Object.hasOwn(props, key)) check(props[key], val, child(p, key), errors);
      else if (schema.additionalProperties === false) errors.push(`${child(p, key)}: unknown property`);
      else if (typeof schema.additionalProperties === 'object') check(schema.additionalProperties, val, child(p, key), errors);
    }
  }
}

/** Validate a value against one of the contract v1 schemas: { ok: true } or { ok: false, errors }. */
export function validate(name, value) {
  if (!schemas[name]) throw new Error(`unknown contract schema: ${name}`);
  const errors = [];
  check(schemas[name], value, '$', errors);
  return errors.length ? { ok: false, errors } : { ok: true };
}
