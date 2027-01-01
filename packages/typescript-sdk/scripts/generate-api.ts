// Writes src/generated/api.ts, the types of the API, from openapi.json and asyncapi.json at the top of the repository.
// With --check it writes nothing and fails if the file is not what it would write.
import { readFileSync, writeFileSync } from 'node:fs';

const WIDTH = 110;
const TARGET = new URL('../src/generated/api.ts', import.meta.url);

interface Schema {
  readonly $ref?: string;
  readonly type?: string | readonly string[];
  readonly description?: string;
  readonly const?: string | number | boolean;
  readonly enum?: readonly (string | number | boolean | null)[];
  readonly properties?: Readonly<Record<string, Schema>>;
  readonly required?: readonly string[];
  readonly additionalProperties?: boolean | Schema;
  readonly items?: Schema | readonly Schema[] | false;
  readonly prefixItems?: readonly Schema[];
  readonly oneOf?: readonly Schema[];
  readonly anyOf?: readonly Schema[];
  readonly allOf?: readonly Schema[];
}

interface Parameter {
  readonly name: string;
  readonly in: 'path' | 'query' | 'header';
  readonly required?: boolean;
  readonly description?: string;
  readonly schema: Schema;
}

type Content = Readonly<Record<string, { readonly schema: Schema }>>;

interface Operation {
  readonly operationId: string;
  readonly summary: string;
  readonly parameters?: readonly Parameter[];
  readonly requestBody?: { readonly content: Content };
  readonly responses: Readonly<Record<string, { readonly content?: Content }>>;
}

interface OpenApi {
  readonly info: { readonly description: string };
  readonly paths: Readonly<Record<string, Readonly<Record<string, Operation>>>>;
  readonly components: { readonly schemas: Readonly<Record<string, Schema>> };
}

interface AsyncApi {
  readonly channels: Readonly<
    Record<
      string,
      {
        readonly address: string | null;
        readonly title: string;
        readonly messages: Readonly<Record<string, { readonly title?: string; readonly payload: Schema }>>;
      }
    >
  >;
  readonly components: { readonly schemas: Readonly<Record<string, Schema>> };
}

const read = (name: string): unknown => JSON.parse(readFileSync(new URL(`../../../${name}`, import.meta.url), 'utf8'));
const openApi = read('openapi.json') as OpenApi;
const asyncApi = read('asyncapi.json') as AsyncApi;

const isName = (text: string): boolean => /^[A-Za-z_]\w*$/.test(text);
const literal = (value: unknown): string =>
  typeof value === 'string' ? `'${value.replace(/['\\]/g, '\\$&')}'` : String(value);

/** The description as a comment, in lines that fit. */
function comment(text: string | undefined, indent: string): string {
  if (text === undefined || text.trim() === '') return '';
  const room = WIDTH - indent.length - 3;
  const lines: string[] = [];
  for (const paragraph of text.trim().replaceAll('*/', '* /').split('\n')) {
    let line = '';
    for (const word of paragraph.split(' ')) {
      if (line !== '' && line.length + 1 + word.length > room) {
        lines.push(line);
        line = word;
      } else {
        line = line === '' ? word : `${line} ${word}`;
      }
    }
    lines.push(line);
  }
  if (lines.length === 1 && lines[0]!.length + 4 <= room) return `${indent}/** ${lines[0]!} */\n`;
  return `${indent}/**\n${lines.map((line) => `${indent} * ${line}`.trimEnd()).join('\n')}\n${indent} */\n`;
}

/** Whether the type has an `|` or an `&` outside of its braces. */
const isCompound = ({
  $ref,
  enum: values,
  oneOf,
  anyOf,
  allOf,
  type,
  additionalProperties,
  properties,
}: Schema): boolean =>
  $ref === undefined &&
  ((values ?? (properties === undefined ? (oneOf ?? anyOf) : undefined) ?? allOf ?? []).length > 1 ||
    (Array.isArray(type) && type.length > 1) ||
    (properties !== undefined && (oneOf !== undefined || typeof additionalProperties === 'object')));

const isOneObject = (schema: Schema): boolean => schema.properties !== undefined && !isCompound(schema);

/** A schema as a type. */
function typeOf(schema: Schema, indent: string): string {
  if (schema.$ref !== undefined) return schema.$ref.split('/').at(-1)!;
  if (schema.const !== undefined) return literal(schema.const);
  if (schema.enum !== undefined) return schema.enum.map(literal).join(' | ');
  if (schema.properties !== undefined && schema.oneOf !== undefined) return togetherOf(schema, indent);
  // Beside `properties`, `anyOf` only says which of them go together, and the comment says that.
  const choices = schema.properties === undefined ? (schema.oneOf ?? schema.anyOf) : undefined;
  if (choices !== undefined) return [...new Set(choices.map((one) => typeOf(one, indent)))].join(' | ');
  if (schema.allOf !== undefined) {
    return schema.allOf
      .map((one) => typeOf(one, indent))
      .filter((type) => type !== 'unknown')
      .join(' & ');
  }
  const types = typeof schema.type === 'string' ? [schema.type] : (schema.type ?? []);
  if (types.length === 0) return schema.properties === undefined ? 'unknown' : objectOf(schema, indent);
  return types.map((type) => plainType(type, schema, indent)).join(' | ');
}

function plainType(type: string, schema: Schema, indent: string): string {
  switch (type) {
    case 'integer':
    case 'number':
      return 'number';
    case 'array':
      return arrayOf(schema, indent);
    case 'object':
      return objectOf(schema, indent);
    default:
      return type;
  }
}

function arrayOf({ items: each, prefixItems }: Schema, indent: string): string {
  // The places of a row are `prefixItems` in openapi.json and a list of `items` in asyncapi.json.
  const places = prefixItems ?? (Array.isArray(each) ? (each as readonly Schema[]) : undefined);
  if (places !== undefined) return `readonly [${places.map((one) => typeOf(one, indent)).join(', ')}]`;
  const items = each as Schema | false | undefined;
  const item = items === undefined || items === false ? 'unknown' : typeOf(items, indent);
  return `readonly ${items !== undefined && items !== false && (isCompound(items) || items.type === 'array') ? `(${item})` : item}[]`;
}

function objectOf({ properties = {}, required = [], additionalProperties }: Schema, indent: string): string {
  const inner = `${indent}  `;
  const fields = Object.entries(properties).map(([name, field]) => {
    const optional = required.includes(name) ? '' : '?';
    const key = isName(name) ? name : literal(name);
    return `${comment(field.description, inner)}${inner}readonly ${key}${optional}: ${typeOf(field, inner)};\n`;
  });
  const others =
    typeof additionalProperties === 'object'
      ? `Readonly<Record<string, ${typeOf(additionalProperties, indent)}>>`
      : null;
  if (fields.length === 0) return others ?? 'Readonly<Record<string, unknown>>';
  return `{\n${fields.join('')}${indent}}${others === null ? '' : ` & ${others}`}`;
}

/** An object in one of several forms. Each `oneOf` names the fields of its form, which shut out those of the others. */
function togetherOf({ properties = {}, oneOf = [], ...rest }: Schema, indent: string): string {
  const chosen = new Set(oneOf.flatMap(({ required = [] }) => required));
  const shared = Object.entries(properties).filter(([name]) => !chosen.has(name));
  const forms = oneOf.map(({ required = [] }) => {
    const fields = [...chosen].map((name) => [name, required.includes(name) ? properties[name]! : { type: 'never' }]);
    return objectOf({ properties: Object.fromEntries(fields) as Record<string, Schema>, required }, indent);
  });
  return `${objectOf({ ...rest, properties: Object.fromEntries(shared) }, indent)} & (${forms.join(' | ')})`;
}

function declaration(name: string, schema: Schema): string {
  const type = typeOf(schema, '');
  const start = isOneObject(schema) ? `interface ${name} ${type}` : `type ${name} = ${type};`;
  return `${comment(schema.description, '')}export ${start}\n`;
}

const answerOf = ({ responses }: Operation): Schema | undefined =>
  (responses['200'] ?? responses['201'])?.content?.['application/json']?.schema;

/** Whether a call answers JSON and takes none but JSON. Files are loaded with `fetch` and sent with `upload`. */
const isJson = (operation: Operation): boolean =>
  answerOf(operation) !== undefined &&
  (operation.requestBody === undefined || operation.requestBody.content['application/json'] !== undefined);

const inputField = ({ name, required = false, description, schema }: Parameter): string =>
  `${comment(description, '      ')}      readonly ${name}${required ? '' : '?'}: ${typeOf(schema, '      ')}${required ? '' : ' | undefined'};\n`;

const SIGNED = ['message_base64', 'signature'];

/** A request that only carries a signed message has the same two fields each time. */
function bodyOf(schema: Schema | undefined): Schema | undefined {
  const { properties = {} } = schema ?? {};
  if (!SIGNED.every((name) => name in properties)) return schema;
  const others = Object.entries(properties).filter(([name]) => !SIGNED.includes(name));
  const signed: Schema = { $ref: '#/SignedRequest' };
  const required = schema?.required?.filter((name) => !SIGNED.includes(name)) ?? [];
  return others.length === 0
    ? signed
    : { allOf: [signed, { type: 'object', properties: Object.fromEntries(others), required, oneOf: schema?.oneOf }] };
}

function callOf(path: string, method: string, operation: Operation): string {
  const { operationId, parameters = [], requestBody, summary } = operation;
  // `post` sends every input that isn't in the path in the body.
  const lost = method === 'post' ? parameters.find((one) => one.in === 'query') : undefined;
  if (lost !== undefined) throw new Error(`${operationId} takes ${lost.name} in its query, but it is a POST`);
  const inputs = parameters.filter((one) => one.in !== 'header');
  const fields = inputs.length === 0 ? '' : `{\n${inputs.map(inputField).join('')}    }`;
  const body = bodyOf(requestBody?.content['application/json']?.schema);
  const parts = [fields, body === undefined ? '' : typeOf(body, '    ')].filter((part) => part !== '');
  if (parts.includes('unknown')) throw new Error(`${operationId}: the types don't know what its body holds`);
  if (body?.$ref !== undefined && inputs.length > 0) {
    const names = Object.keys(openApi.components.schemas[body.$ref.split('/').at(-1)!]?.properties ?? {});
    const twice = inputs.find(({ name }) => names.includes(name));
    if (twice !== undefined) throw new Error(`${operationId} takes ${twice.name} in its path and in its body`);
  }
  return `${comment(`${operationId}: ${summary}`, '  ')}  readonly '${path}': {\n    readonly inputs: ${parts.join(' & ') || 'Readonly<Record<string, never>>'};\n    readonly answer: ${typeOf(answerOf(operation)!, '    ')};\n  };\n`;
}

function callsOf(method: 'get' | 'post'): string {
  return Object.entries(openApi.paths)
    .flatMap(([path, { [method]: operation }]) =>
      operation === undefined || !isJson(operation) ? [] : [callOf(path, method, operation)],
    )
    .join('');
}

function channels(): string {
  return Object.values(asyncApi.channels)
    .filter(({ address }) => address !== null && address !== '/')
    .map(({ address, messages, title }) => {
      const dataOf = (type: string): string => {
        const data = messages[type]?.payload.properties?.['data'];
        if (data === undefined) throw new Error(`${address ?? ''} has no ${type}`);
        return `    readonly ${type}: ${typeOf(data, '    ')};\n`;
      };
      return `${comment(title, '  ')}  readonly '${address ?? ''}': {\n${dataOf('snapshot')}${dataOf('update')}  };\n`;
    })
    .join('');
}

/** What is around the data of a message, for the first one of a channel and for the later ones. */
function envelope(type: 'snapshot' | 'update'): string {
  const payloads = Object.values(asyncApi.channels).flatMap(
    ({ messages: { [type]: message } }) => message?.payload ?? [],
  );
  const properties: Record<string, Schema> = {};
  for (const { properties: own = {} } of payloads) {
    for (const [name, schema] of Object.entries(own)) if (name !== 'data') properties[name] = schema;
  }
  const required = Object.keys(properties).filter((name) => payloads.every((one) => one.required?.includes(name)));
  const fields = objectOf({ type: 'object', properties, required }, '      ');
  return `${fields.slice(0, fields.lastIndexOf('}'))}  readonly data: FeedChannels[Name]['${type}'];\n      }`;
}

/** How amounts, times and hashes are written. The descriptions of the fields do not repeat it. */
const values = /## Values\n\n([^]*?)\n\n## /.exec(openApi.info.description)?.[1];
if (values === undefined) throw new Error('openapi.json has no part "Values"');

/** What the server says about the connection itself. */
function connectionMessages(): string {
  const { messages } = Object.values(asyncApi.channels).find(({ address }) => address === null || address === '/')!;
  const nameOf = (name: string): string => `Feed${name[0]!.toUpperCase()}${name.slice(1)}`;
  return Object.keys(messages)
    .map((name) => declaration(nameOf(name), messages[name]!.payload))
    .join('\n');
}

/** The two descriptions write the same thing in two ways: words beside a `$ref`, what tells the choices apart, and the places of a row. */
const formOf = (schema: Schema): string =>
  JSON.stringify(schema, (key, value: Schema | null | undefined) => {
    if (key === 'discriminator' || key === 'prefixItems') return undefined;
    if (value?.prefixItems !== undefined) return { ...value, items: value.prefixItems };
    const [only, ...others] = value?.allOf ?? [];
    if (only?.$ref === undefined || others.length > 0) return value;
    const { allOf: _, ...words } = { ...value };
    return { ...only, ...words };
  });

const schemas = { ...asyncApi.components.schemas, ...openApi.components.schemas };
for (const [name, schema] of Object.entries(asyncApi.components.schemas)) {
  const other = openApi.components.schemas[name];
  if (other !== undefined && formOf(other) !== formOf(schema)) {
    throw new Error(`${name} means two things in openapi.json and asyncapi.json`);
  }
}

// `Address` comes from kit, and `signMessage` writes the messages.
const records = Object.keys(schemas)
  .filter((name) => name !== 'Address' && !name.endsWith('Message'))
  .sort();
const text = `// Generated by scripts/generate-api.ts from openapi.json and asyncapi.json. Don't edit it.
import type { Address } from '@solana/kit';

export type { Address };

${comment(`The types of the API and of its live feed.\n\n${values}\n\n@module`, '')}
${records.map((name) => declaration(name, schemas[name]!)).join('\n')}
/** A signed message, as \`signMessage\` returns it. */
export interface SignedRequest {
  /** The message: its UTF-8 bytes, in base64. */
  readonly message_base64: string;
  /** The signature of the message by the wallet that it names as \`signer\`, in base58. */
  readonly signature: string;
}

${connectionMessages()}
/** The calls that read with GET, by their path. */
export interface GetCalls {
${callsOf('get')}}

/** The calls that take a POST, by their path. */
export interface PostCalls {
${callsOf('post')}}

/** The channels of the live feed: what the first message about one holds, and what each later one holds. */
export interface FeedChannels {
${channels()}}

/** A message of the live feed on one of these channels, such as \`FeedMessage<'price:{mint}'>\`. */
export type FeedMessage<Channel extends keyof FeedChannels = keyof FeedChannels> = {
  [Name in Channel]:
    | ${envelope('snapshot')}
    | ${envelope('update')};
}[Channel];
`;

if (!process.argv.includes('--check')) writeFileSync(TARGET, text);
else if (readFileSync(TARGET, 'utf8') !== text) {
  console.error('src/generated/api.ts is not what openapi.json and asyncapi.json say. Run `npm run generate`.');
  process.exitCode = 1;
}
