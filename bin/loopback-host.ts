/**
 * Admit a request to a local-only endpoint only when its `Host` names this machine on this
 * port: `127.0.0.1`, `localhost` or `[::1]`.
 *
 * Listening on 127.0.0.1 is not enough on plain HTTP. A page on another site can point its own
 * hostname at 127.0.0.1 (DNS rebinding); the browser then treats requests to the preview as
 * SAME-origin, so a same-origin check admits them. Their `Host` still carries the attacker's
 * hostname, which is what this refuses (0.14.3 review, M4: `admit: () => true` let a rebound
 * page read the test checklist and post a verdict, making `tosijs-checklist wait` exit 0).
 */
export function isLoopbackHost(request: Request, port: number): boolean {
  const host = request.headers.get('host')
  return (
    host === `127.0.0.1:${port}` ||
    host === `localhost:${port}` ||
    host === `[::1]:${port}`
  )
}
