/** Token counts for one or more Antigravity turns. */
export interface TokenCounts {
  input: number;
  output: number;
  cacheRead: number;
  thinking: number;
}

/** $ per million tokens: [input, output, cacheRead]. Thinking uses output rate. */
type Price = [number, number, number];

// Order matters: first match wins.
const PRICES: [RegExp, Price][] = [
  [/claude-opus|opus/, [5, 25, 0.5]],
  [/claude-sonnet|sonnet/, [3, 15, 0.3]],
  [/claude-haiku|haiku/, [1, 5, 0.1]],
  [/gemini-4-neon|gemini-4-carbon|gemini-4-argon|gemini-3-1-pro|gemini-.*-pro/, [1.25, 10, 0.125]],
  [/gemini-helium|gemini-4-hydrogen|gemini-.*-flash/, [0.15, 0.6, 0.015]],
];

const M = 1_000_000;

/** Estimated list-price cost in USD, or null when the model is unknown. */
export function estimateCost(model: string, t: TokenCounts): number | null {
  const price = PRICES.find(([re]) => re.test(model.toLowerCase()))?.[1];
  if (!price) return null;
  const [inp, out, cr] = price;
  return (t.input * inp + (t.output + t.thinking) * out + t.cacheRead * cr) / M;
}

/** Provider group label for a model ID. */
export function modelProvider(model: string): 'Gemini' | 'Claude' | 'Other' {
  const lower = model.toLowerCase();
  if (lower.includes('claude')) return 'Claude';
  if (lower.includes('gemini')) return 'Gemini';
  return 'Other';
}
