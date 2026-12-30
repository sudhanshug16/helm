// Stands in for every web site at once, with a page and a service worker that raise notifications.
import { readFileSync } from "node:fs";
import { createServer } from "node:https";
const [port, dir] = process.argv.slice(2);
const WORKER = `self.addEventListener("install", () => self.skipWaiting()); self.addEventListener("activate", (e) => e.waitUntil(clients.claim()));
self.addEventListener("message", (e) => e.waitUntil(self.registration.showNotification(e.data, { body: "from the worker" })));`;
// What the page itself sees first is kept, before any of its own code changes it.
const PAGE = (host) => `<!doctype html><title>${host}</title><script>window.first = { own: Object.getOwnPropertyDescriptor(window, "Notification")?.get ? "watched" : "plain", permission: Notification.permission };
navigator.serviceWorker.register("/sw.js")</script><p>${host}</p>`;
createServer({ key: readFileSync(`${dir}/key.pem`), cert: readFileSync(`${dir}/cert.pem`) }, (request, answer) => {
  const worker = request.url === "/sw.js";
  answer.setHeader("content-type", worker ? "text/javascript" : "text/html");
  answer.end(worker ? WORKER : PAGE(request.headers.host));
}).listen(Number(port), "127.0.0.1");
