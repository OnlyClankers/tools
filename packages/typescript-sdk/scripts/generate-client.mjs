// Writes the clients of both programs, src/generated/onlyclankers and src/generated/oc-hook, and the forms of the
// events, src/generated/events.ts, from the programs' interface files (IDLs) in idl/ at the top of the repository.
// With --check it writes nothing and fails if a file is not what it would write.
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  addPdasVisitor,
  bottomUpTransformerVisitor,
  camelCase,
  constantPdaSeedNodeFromString,
  createFromRoot,
  isNode,
  numberTypeNode,
  pdaLinkNode,
  pdaNode,
  pdaValueNode,
  programIdValueNode,
  publicKeyTypeNode,
  snakeCase,
  variablePdaSeedNode,
} from 'codama';
import { rootNodeFromAnchor } from '@codama/nodes-from-anchor';
import { renderVisitor } from '@codama/renderers-js';
import { format, resolveConfig } from 'prettier';
import { plainField, plainText, withWords } from './client-words.mjs';

const sdk = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CLIENTS = ['onlyclankers', 'oc-hook'];
const EVENTS_FILE = 'src/generated/events.ts';

if (process.argv.includes('--check')) await check();
else await write(sdk);

async function write(packageDir) {
  await render(packageDir, 'onlyclankers', prepareProgram);
  await render(packageDir, 'oc_hook');
  const generated = join(packageDir, 'src/generated');
  fixInstructions(join(generated, 'onlyclankers/instructions'), readIdl('onlyclankers'));
  fixErrors(generated);
  fixConstants(join(generated, 'onlyclankers/constants/onlyclankers.ts'));
  const events = join(packageDir, EVENTS_FILE);
  writeFileSync(
    events,
    await format(eventsSource(readIdl('onlyclankers')), { ...(await resolveConfig(events)), filepath: events }),
  );
}

async function check() {
  const written = mkdtempSync(join(tmpdir(), 'oc-client-'));
  try {
    copyFileSync(join(sdk, '.prettierrc.json'), join(written, '.prettierrc.json'));
    await write(written);
    const [now, ours] = [filesIn(written), filesIn(sdk)];
    const different = [...new Set([...now.keys(), ...ours.keys()])].filter((file) => now.get(file) !== ours.get(file));
    if (different.length === 0) return;
    console.error(`Not what the interface files say. Run \`npm run generate\`.\n${different.join('\n')}`);
    process.exitCode = 1;
  } finally {
    rmSync(written, { recursive: true, force: true });
  }
}

function filesIn(packageDir) {
  const clients = CLIENTS.flatMap((client) =>
    readdirSync(join(packageDir, 'src/generated', client), { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name)),
  );
  return new Map(
    [...clients, join(packageDir, EVENTS_FILE)].map((path) => [
      path.slice(packageDir.length + 1),
      readFileSync(path, 'utf8'),
    ]),
  );
}

function readIdl(name) {
  return withWords(JSON.parse(readFileSync(join(sdk, '../../idl', `${name}.json`), 'utf8')));
}

async function render(packageDir, name, prepare) {
  const idl = readIdl(name);
  const codama = createFromRoot(rootNodeFromAnchor(idl));
  prepare?.(codama, idl);
  await codama.accept(
    renderVisitor(packageDir, {
      generatedFolder: `src/generated/${name.replace('_', '-')}`,
      importExtension: 'js',
      kitImportStrategy: 'rootOnly',
      formatCode: true,
      deleteFolderBeforeRendering: true,
      syncPackageJson: false,
    }),
  );
}

function prepareProgram(codama, idl) {
  // Three addresses for which the IDL gives Codama no finder: the launch checks the crew's in its own code,
  // the claim record's seeds come from arguments, and Anchor leaves out the seeds of its event authority.
  codama.update(
    addPdasVisitor({
      onlyclankers: [
        pdaNode({
          name: 'crew',
          seeds: [constantPdaSeedNodeFromString('utf8', 'crew'), variablePdaSeedNode('mint', publicKeyTypeNode())],
        }),
        pdaNode({
          name: 'packClaimBitset',
          seeds: [
            constantPdaSeedNodeFromString('utf8', 'pack_claim'),
            variablePdaSeedNode('shard', numberTypeNode('u8')),
            variablePdaSeedNode('page', numberTypeNode('u64')),
          ],
        }),
        pdaNode({
          name: 'eventAuthority',
          seeds: [constantPdaSeedNodeFromString('utf8', '__event_authority')],
        }),
      ],
    }),
  );

  // The IDL names these two after an account of an instruction, which does not say what they are.
  codama.update(renamePdas({ position: 'liquidityPosition', collection: 'cardCollection' }));

  // The IDL gives the settings account, the card authority and the program itself as fixed addresses. That is wrong for
  // every program address but mainnet's. These defaults follow the program address of the call.
  codama.update(bottomUpTransformerVisitor([(node) => (isNode(node, 'instructionNode') ? withDefaults(node) : node)]));

  // The IDL says what happened at each event's type, and the conversion to Codama leaves that out.
  const docs = new Map(idl.types.map((type) => [camelCase(type.name), type.docs ?? []]));
  codama.update(
    bottomUpTransformerVisitor([
      (node) => (isNode(node, 'eventNode') ? { ...node, docs: docs.get(node.name) ?? [] } : node),
    ]),
  );
}

function renamePdas(names) {
  const renamed = (node) => (Object.hasOwn(names, node.name) ? { ...node, name: camelCase(names[node.name]) } : node);
  return bottomUpTransformerVisitor([
    (node) => (isNode(node, 'pdaNode') || isNode(node, 'pdaLinkNode') ? renamed(node) : node),
  ]);
}

function withDefaults(instruction) {
  const accounts = instruction.accounts.map((account) => {
    if (['globalConfig', 'cardAuthority', 'eventAuthority'].includes(account.name)) {
      return {
        ...account,
        defaultValue: pdaValueNode(pdaLinkNode(account.name)),
      };
    }
    if (account.name === 'program' || account.name === 'thisProgram') {
      return { ...account, defaultValue: programIdValueNode() };
    }
    return account;
  });
  return { ...instruction, accounts };
}

/**
 * Two more places where the renderer writes mainnet's program address and Codama has no option for it. The
 * renderer also leaves out what an instruction does, so both of its builders get the IDL's words.
 */
function fixInstructions(directory, idl) {
  const docs = new Map(idl.instructions.map((instruction) => [`${camelCase(instruction.name)}.ts`, instruction.docs]));
  const builder = /^export (?:async )?function get\w+Instruction(?:Async)?</gm;
  const hookDefault = /(if \(!accounts\.hookProgram\.value\) \{\n)(\s*)(?=accounts\.hookProgram\.value =)/g;
  const mainnetOnly = 'return accountMeta.address === ONLYCLANKERS_PROGRAM_ADDRESS';
  let optionalAccounts = 0;
  for (const name of readdirSync(directory)) {
    const file = join(directory, name);
    let source = readFileSync(file, 'utf8');
    // A missing optional account is the called program's own address.
    if (source.includes(mainnetOnly)) optionalAccounts++;
    source = source.replaceAll(mainnetOnly, 'return accountMeta.address === instruction.programAddress');
    if (['agentBuy.ts', 'agentSell.ts', 'agentLaunchCoin.ts'].includes(name)) {
      // Once in the asynchronous builder and once in the synchronous one.
      if (source.match(hookDefault)?.length !== 2) {
        throw new Error(`${name}: the default of hookProgram is not where it used to be`);
      }
      source = source.replace(
        hookDefault,
        '$1$2if (programAddress !== ONLYCLANKERS_PROGRAM_ADDRESS) {\n' +
          '$2  throw new Error("Pass hookProgram: its default is only right for mainnet\'s program");\n' +
          '$2}\n$2',
      );
    }
    if (docs.has(name)) {
      if (!source.match(builder)) throw new Error(`${name}: the builders are not where they used to be`);
      const lines = docs.get(name);
      const text = lines.map((line) => ` * ${line}`.trimEnd()).join('\n');
      const comment = lines.length === 1 ? `/** ${lines[0]} */` : `/**\n${text}\n */`;
      source = source.replace(builder, (line) => `${comment}\n${line}`);
    }
    writeFileSync(file, source);
  }
  if (optionalAccounts === 0) throw new Error('the check for a missing optional account is not where it used to be');
}

/**
 * The renderer writes "a" before every program's name. It also keeps the errors' sentences for development, by a
 * variable that only Node.js has: in a browser, reading it fails.
 */
function fixErrors(directory) {
  for (const name of ['onlyclankers/programs/onlyclankers.ts', 'oc-hook/programs/ocHook.ts']) {
    const file = join(directory, name);
    writeFileSync(
      file,
      readFileSync(file, 'utf8').replace(/could not be identified as a (?=o)/g, 'could not be identified as an '),
    );
  }
  for (const name of ['onlyclankers/errors/onlyclankers.ts', 'oc-hook/errors/ocHook.ts']) {
    const file = join(directory, name);
    const source = readFileSync(file, 'utf8')
      .replace(
        /let (\w+): (Record<\w+, string>) \| undefined;\nif \(process\.env\['NODE_ENV'\] !== 'production'\) \{\n\s*\1 = (\{[^]*?\n?\s*\});\n\}/,
        'const $1: $2 = $3;',
      )
      .replace(
        /if \(process\.env\['NODE_ENV'\] !== 'production'\) \{\n\s*return \((\w+) as [^)]*\)\[code\];\n\s*\}\n\n\s*return '[^']*';/,
        'return $1[code];',
      )
      .replace(/^ {4}(?=\[)/gm, '  ')
      .replace(/^ {2}\};$/gm, '};');
    if (source.includes('process.env')) throw new Error(`${name}: the sentences are not where they used to be`);
    writeFileSync(file, source);
  }
}

/** The renderer writes a list of numbers as a text. */
function fixConstants(file) {
  const source = readFileSync(file, 'utf8');
  const list = /export const CARD_AMOUNTS: string = '\[([\d, ]+)\]';/;
  if (!list.test(source)) throw new Error('CARD_AMOUNTS is not where it used to be');
  writeFileSync(
    file,
    source.replace(
      list,
      (_, amounts) =>
        '/** The tokens of one card, in base units: Common, Uncommon, Rare and Ultra Rare. */\n' +
        `export const CARD_AMOUNTS: readonly bigint[] = [${amounts.replaceAll(/\d+/g, '$&n')}];`,
    ),
  );
}

/** The events with the names and the forms that the SDK gives them, and how each field comes about. */
function eventsSource(idl) {
  const types = new Map(idl.types.map((type) => [type.name, type]));
  const comment = (lines) =>
    lines.length === 1 ? `/** ${lines[0]} */` : `/**\n${lines.map((line) => ` * ${line}`.trimEnd()).join('\n')}\n */`;
  const fields = new Map();
  const body = (name) =>
    types
      .get(name)
      .type.fields.map((field) => {
        const plain = plainField(name, field);
        const row = plain.form ? `['${plain.name}', '${plain.form}']` : `['${plain.name}']`;
        fields.set(plain.from, [...(fields.get(plain.from) ?? []), [snakeCase(name), row]]);
        return `${comment(plain.docs)}\nreadonly ${plain.name}: ${plain.type};`;
      })
      .join('\n');
  const events = idl.events.map(
    ({ name }) =>
      `${comment(plainText(types.get(name).docs))}\nreadonly ${snakeCase(name)}: {\n` +
      `readonly kind: '${snakeCase(name)}';\n${body(name)}\n};`,
  );
  const payment = `${comment(types.get('CrewPayment').docs)}\nexport interface CrewPayment {\n${body('CrewPayment')}\n}`;
  // A field can be optional in one event and always there in another.
  const rows = [...fields].flatMap(([from, uses]) => {
    const changed = uses.filter(([, row]) => row !== `['${from}']`);
    const isSame = changed.length === uses.length && new Set(uses.map(([, row]) => row)).size === 1;
    return isSame ? [`${from}: ${uses[0][1]},`] : changed.map(([kind, row]) => `'${kind}.${from}': ${row},`);
  });
  return `// Written by scripts/generate-client.mjs from idl/onlyclankers.json. Do not edit.
import type { Address } from '@solana/kit';
import type { Rarity } from '../rarity.js';
import type { CrewMember } from './onlyclankers/index.js';

${payment}

/** The program's events by their kind. Token amounts are in base units, millionths of a token. */
export interface ProgramEvents {
${events.join('\n')}
}

/**
 * The fields that have another name here than in the client of the program, or another form. One with the kind of an
 * event before it is only about that event.
 */
export const PLAIN_FIELDS = {
${rows.join('\n')}
} as const;
`;
}
