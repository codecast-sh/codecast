// A gate answered at the terminal (a run with no server): the prompts that read stdin. The key a label offers is
// shared contracts/gateReply.ts gateEdgeKey.
import * as readline from "readline";

export async function promptUser(question: string): Promise<string> {
  return new Promise(resolve => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(question, answer => {
      rl.close();
      resolve(answer);
    });
  });
}

export async function waitForEnter(label: string): Promise<void> {
  await promptUser(`  ${label} — press Enter to continue`);
}
