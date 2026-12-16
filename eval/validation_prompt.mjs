// Render the actual extension prompt and schema without loading Chrome.
import { readFileSync } from 'node:fs';
import { createContext, SourceTextModule } from 'node:vm';

const spec = JSON.parse(readFileSync(new URL('../spec/wilo_prompt.json', import.meta.url)));
const context = createContext();
const config = new SourceTextModule(
  'export const CONFIG = ' + JSON.stringify({ rules: spec.rules, memoryHeader: spec.memory_header }),
  { context },
);
const wilo = new SourceTextModule(readFileSync(new URL('../apps/extension/wilo.js', import.meta.url), 'utf8'), { context });
await wilo.link(() => config);
await wilo.evaluate();
console.log(JSON.stringify({
  system: wilo.namespace.systemPrompt(),
  schema: wilo.namespace.REPLY_SCHEMA,
  maxTokens: spec.max_tokens,
}));
