/**
 * A tiny demo webhook receiver. Verifies the RelayPost signature the way a
 * real receiver should, then prints the event.
 *
 *   npm run receiver            # listens on :4000, accepts everything
 *   FAIL_TIMES=2 npm run receiver   # 500s the first 2 requests, then accepts
 *
 * Set RELAYPOST_SECRET to the endpoint secret to enforce verification.
 */
import { createServer } from "node:http";
import { verifySignature } from "../src/signing.js";

const port = Number.parseInt(process.env.RECEIVER_PORT ?? "4000", 10);
const failTimes = Number.parseInt(process.env.FAIL_TIMES ?? "0", 10);
const secret = process.env.RELAYPOST_SECRET;
let seen = 0;

createServer((req, res) => {
  let body = "";
  req.on("data", (chunk) => (body += chunk));
  req.on("end", () => {
    seen += 1;
    const signature = String(req.headers["x-relaypost-signature"] ?? "");
    const verified = secret ? verifySignature(secret, body, signature) : null;
    console.log(
      `[receiver] #${seen} event=${req.headers["x-relaypost-event-id"]} ` +
        `attempt=${req.headers["x-relaypost-attempt"]} ` +
        `signature=${verified === null ? "not checked (no RELAYPOST_SECRET)" : verified ? "valid" : "INVALID"}`,
    );
    console.log(`[receiver] body: ${body}`);
    if (verified === false) {
      res.writeHead(401).end("bad signature");
    } else if (seen <= failTimes) {
      console.log(`[receiver] simulating failure (${seen}/${failTimes})`);
      res.writeHead(500).end("simulated failure");
    } else {
      res.writeHead(200).end("ok");
    }
  });
}).listen(port, () => console.log(`[receiver] listening on http://localhost:${port}/hook`));
