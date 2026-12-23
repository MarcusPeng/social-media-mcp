// Loaded with --import into the real server process. Sends every request to the test's FakeX.
const real = globalThis.fetch;
const port = process.env["FAKE_X_PORT"];
if (!port) throw new Error("FAKE_X_PORT is not set");

globalThis.fetch = ((url: string, init: RequestInit = {}) => {
  const target = new URL(url);
  const headers = new Headers(init.headers);
  headers.set("x-fake-origin", target.origin);
  return real(`http://127.0.0.1:${port}${target.pathname}${target.search}`, { ...init, headers });
}) as typeof fetch;
