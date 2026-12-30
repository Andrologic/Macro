// Key of a synthetic device, held by the Rust code of Desktop in a child process.
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { Wire } from '../../../contracts/macro-pilot/v2/macro-server/rules.mjs';

/** `recipe` is the test binary of macro-server. It answers in order. */
export async function recipeDevice(recipe: string) {
  const child = spawn(recipe, ['--exact', 'cli::recipe::device', '--ignored', '--nocapture'], {
    stdio: ['pipe', 'pipe', 'inherit'], env: {},
  });
  child.on('exit', () => process.exit(1));
  const waiting: ((line: string) => void)[] = [];
  const next = () => new Promise<string>(resolve => waiting.push(resolve));
  const key = next();
  createInterface({ input: child.stdout }).on('line', line => {
    if (line.startsWith('@')) waiting.shift()!(line.slice(1));
  });
  async function work(input: Wire): Promise<Wire> {
    const answer = next();
    child.stdin.write(`${JSON.stringify(input)}\n`);
    return JSON.parse(await answer);
  }
  return {
    public: await key,
    async seal(recipientPublicKey: string, associatedData: string, message: string) {
      const { encapsulatedKey, ciphertext } = await work({ recipientPublicKey, associatedData, message });
      return { encapsulatedKey, ciphertext } as { encapsulatedKey: string; ciphertext: string };
    },
    async open(senderPublicKey: string, encapsulatedKey: string, associatedData: string, ciphertext: string) {
      return (await work({ senderPublicKey, encapsulatedKey, associatedData, ciphertext })).message as string;
    },
    /** Archive of the shared report, with this `model` for its agent. */
    async archive(model: Wire, command?: string): Promise<Uint8Array> { return Buffer.from((await work({ report: model, command })).archive, 'base64'); },
  };
}
