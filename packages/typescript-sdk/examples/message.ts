// Names your clan: KEYPAIR=wallet.json node message.ts <name>
import { readFile } from 'node:fs/promises';
import { createKeyPairSignerFromBytes } from '@solana/kit';
import { ApiClient, DEPLOYMENTS, SdkError, signMessage } from '@onlyclankers/sdk';

const [name] = process.argv.slice(2);
const keypairFile = process.env['KEYPAIR'];
if (name === undefined || keypairFile === undefined) {
  console.error('usage: KEYPAIR=wallet.json node message.ts <name>');
  process.exit(1);
}
const wallet = await createKeyPairSignerFromBytes(
  Uint8Array.from(JSON.parse(await readFile(keypairFile, 'utf8')) as number[]),
);
const deployment = DEPLOYMENTS.mainnet;
const api = new ApiClient(process.env['API_URL'] ?? deployment.apiUrl);

try {
  const message = await signMessage({ deployment, wallet }, 'set_clan_name', { name });
  const { body } = await api.post('/v1/me/clan/name', message);
  console.log(body);
} catch (error) {
  if (!(error instanceof SdkError)) throw error;
  console.error(`not named: ${error.message}`);
  process.exitCode = 1;
}
