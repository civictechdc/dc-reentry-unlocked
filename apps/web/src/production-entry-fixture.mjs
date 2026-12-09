// Spawned only by the production entry process tests: starts the real entry
// server with a controllable handler on an ephemeral loopback port.
import { startServer } from "../server.mjs";

const mode = process.env.FIXTURE_MODE ?? "drain";
const { server } = await startServer({
  handler: async (request, response) => {
    console.log(`REQ ${request.url}`);
    // The entry registers its close listeners before the handler runs, so a
    // line logged from these listeners is causally after the reap decision.
    request.on("close", () => console.log(`REQ-CLOSED ${request.url}`));
    response.on("close", () => console.log(`RES-CLOSED ${request.url}`));
    if (mode === "hang") {
      response.writeHead(200);
      response.write("partial");
      return;
    }
    if (mode === "body") {
      // Fully consume the request body first: the request's close event then
      // fires before the response has been sent.
      let bodyBytes = 0;
      for await (const chunk of request) bodyBytes += chunk.length;
    }
    setTimeout(() => {
      response.statusCode = 200;
      response.end("drained");
    }, 200);
  },
  host: "127.0.0.1",
  port: 0,
});
const address = server.address();
if (!address || typeof address === "string") throw new Error("fixture did not bind a TCP port");
console.log(`READY ${address.port}`);
