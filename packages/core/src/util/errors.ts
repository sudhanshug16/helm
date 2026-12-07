import type { RpcErrorCode } from "@helm/protocol";

/** Error carrying a protocol `RpcErrorCode`, so transports can map it 1:1. */
export class HelmError extends Error {
  readonly code: RpcErrorCode;
  readonly data?: unknown;

  constructor(code: RpcErrorCode, message: string, data?: unknown) {
    super(message);
    this.name = "HelmError";
    this.code = code;
    this.data = data;
  }
}

export const notFound = (what: string, id: string): HelmError => new HelmError("not_found", `${what} not found: ${id}`);
export const badRequest = (message: string, data?: unknown): HelmError => new HelmError("bad_request", message, data);
export const conflict = (message: string, data?: unknown): HelmError => new HelmError("conflict", message, data);
