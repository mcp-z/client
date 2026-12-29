// Per test: `failed` rejects with the first failed consent fetch, so a test racing against it fails with its cause instead of hanging on a sign-in that never completes.
export default function createConsent() {
  let reject: (error: unknown) => void = () => {};
  const failed = new Promise<never>((_, r) => {
    reject = r;
  });
  return {
    failed,
    // Follows an authorization URL as a consent click would.
    give(url: string): void {
      fetch(url).catch((error: unknown) => reject(error));
    },
  };
}
