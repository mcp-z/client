import waitFor from './wait-for.ts';

export async function waitForOutput(getOutput: () => string, pattern: RegExp): Promise<void> {
  await waitFor(`output matching ${pattern}`, () => (pattern.test(getOutput()) ? true : undefined));
}
