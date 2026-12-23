// Loaded with --import into the real server process. Sends every request to the test's FakeThreads.
const real = globalThis.fetch;
const port = process.env["FAKE_THREADS_PORT"];
if (!port) throw new Error("FAKE_THREADS_PORT is not set");

globalThis.fetch = ((url: string, init?: RequestInit) => {
  const target = new URL(url);
  if (target.origin !== "https://graph.threads.com") throw new Error("unexpected host");
  return real(`http://127.0.0.1:${port}${target.pathname}${target.search}`, init);
}) as typeof fetch;
