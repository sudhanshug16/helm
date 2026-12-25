/** An `XMLHttpRequest` driven by the test. */
export class FakeXhr {
  static all: FakeXhr[] = [];
  upload: { onprogress: (() => void) | null } = { onprogress: null };
  onprogress: (() => void) | null = null;
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  status = 0;
  responseText = "";
  method = "";
  url = "";
  headers: Record<string, string> = {};
  body: unknown;
  aborted = false;
  constructor() { FakeXhr.all.push(this); }
  open(method: string, url: string) { this.method = method; this.url = url; }
  setRequestHeader(name: string, value: string) { this.headers[name] = value; }
  getResponseHeader() { return "application/json"; }
  send(body: unknown) { this.body = body; }
  abort() { this.aborted = true; }
  answer(value: unknown, status = 200) { this.status = status; this.responseText = JSON.stringify(value); this.onload?.(); }

  static install(): () => void {
    const scope = globalThis as { XMLHttpRequest?: unknown };
    const original = scope.XMLHttpRequest;
    FakeXhr.all = [];
    scope.XMLHttpRequest = FakeXhr;
    return () => { scope.XMLHttpRequest = original; };
  }
}
