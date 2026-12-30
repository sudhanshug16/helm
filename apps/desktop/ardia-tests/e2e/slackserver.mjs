// Stands in for every web site at once; Ardia is told that all names live here. Made-up values, never a real Slack account.
// app.slack.com is signed in once someone asks for /sign-in. bank.example has a cookie nobody here may read.
import { readFileSync } from "node:fs";
import { createServer } from "node:https";
const [port, dir] = process.argv.slice(2);
const teams = { T0ACME: { id: "T0ACME", name: "Acme", domain: "acme", url: "https://acme.slack.com/", token: `xoxc-${"a".repeat(24)}` } };
createServer({ key: readFileSync(`${dir}/key.pem`), cert: readFileSync(`${dir}/cert.pem`) }, (request, answer) => {
  const { host } = request.headers, signedIn = host === "app.slack.com" && request.url === "/sign-in";
  if (signedIn) answer.setHeader("set-cookie", `d=xoxd-${"f".repeat(24)}; Domain=.slack.com; HttpOnly; Secure; Path=/`);
  if (host === "bank.example") answer.setHeader("set-cookie", `d=xoxd-${"b".repeat(24)}; HttpOnly; Secure; Path=/`);
  answer.setHeader("content-type", "text/html");
  answer.end(`<!doctype html><title>${signedIn ? "Signed in" : `Page of ${host}`}</title>${signedIn ? `<script>localStorage.setItem("localConfig_v2", ${JSON.stringify(JSON.stringify({ teams }))})</script>` : ""}`);
}).listen(Number(port), "127.0.0.1");
