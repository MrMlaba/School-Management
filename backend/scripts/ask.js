// Terminal prompts for the setup scripts in this folder.
const readline = require('readline');

function ask(question) {
  return new Promise(resolve => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(question, answer => { rl.close(); resolve(answer); });
  });
}

// Like ask(), but what's typed isn't shown (for passwords and secrets).
function askHidden(question) {
  return new Promise(resolve => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    let muted = false;
    rl._writeToOutput = (s) => { if (!muted || s.includes('\n')) rl.output.write(muted ? '\n' : s); };
    rl.question(question, answer => { rl.close(); resolve(answer); });
    muted = true;
  });
}

module.exports = { ask, askHidden };
