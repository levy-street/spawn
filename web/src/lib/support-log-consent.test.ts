import { expect, test } from "bun:test";
import vectors from "../../../proto/support-log-consent-v1-vectors.json";
import fixture from "../../../proto/support-log-copy.json";
import copy from "./support-log-copy.json";

test("Account uses the shared diagnostic log copy", () => expect(copy).toEqual(fixture));

for (const vector of vectors.positive) {
  test(`bounded browser proof matches the sharing=${vector.consent.enabled} vector and binds every byte`, async () => {
    // Both vectors use the same account and time. Each needs a fresh app instance,
    // which a worker has: evicting the shared modules instead would hand later test
    // files a second BrowserDeviceIdentityError that fails `instanceof`.
    const worker = new Worker(new URL("./support-log-consent-vector.fixture.ts", import.meta.url));
    try {
      const outcome = await new Promise<unknown>((resolve, reject) => {
        worker.onmessage = (event) => resolve(event.data);
        worker.onerror = reject;
        worker.postMessage(vector);
      });
      expect(outcome).toBe("proved");
    } finally {
      worker.terminate();
    }
  });
}
