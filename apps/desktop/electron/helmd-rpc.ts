/** Asks this computer's helmd as the owner. Undefined when helmd refused; throws when it is not there or too slow. */
export async function helmdRpc<T>(origin: string, token: string | undefined, method: string, params: unknown, timeoutMs = 1000): Promise<T | undefined> {
  const answer = await fetch(`${origin}/api/rpc`, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(timeoutMs),
    headers: { "content-type": "application/json", ...(token && { authorization: `Bearer ${token}` }) }, body: JSON.stringify({ id: "app", method, params }),
  });
  return (await answer.json() as { result?: T }).result;
}
