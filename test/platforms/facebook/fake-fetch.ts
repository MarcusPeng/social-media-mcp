// Loaded with --import into the real server process, after the one of Threads. Sends requests for Facebook to the test's FakeFacebook.
const previous = globalThis.fetch;
const port = process.env["FAKE_FACEBOOK_PORT"];
if (!port) throw new Error("FAKE_FACEBOOK_PORT is not set");
const real = (await import("node:http")).request;

globalThis.fetch = ((url: string, init: RequestInit = {}) => {
  const target = new URL(url);
  if (target.origin !== "https://graph.facebook.com") return previous(url, init);
  // Not fetch, because the one that is left at this point accepts only Threads.
  return new Promise<Response>((resolve, reject) => {
    const headers = Object.fromEntries(new Headers(init.headers));
    const request = real(`http://127.0.0.1:${port}${target.pathname}${target.search}`, { method: init.method ?? "GET", headers }, async (answer) => {
      let body = "";
      for await (const chunk of answer) body += chunk;
      resolve(new Response(body, { status: answer.statusCode ?? 500 }));
    });
    request.on("error", reject);
    request.end(init.body === undefined ? undefined : String(init.body));
  });
}) as typeof fetch;
