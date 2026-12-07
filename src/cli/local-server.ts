/**
 * How the local servers (`tjs-playground`, `bun run dev`, the doc-site preview) admit requests.
 *
 * They listen on 127.0.0.1 unless told otherwise: until 0.14.5 the playground and the dev server
 * listened on EVERY interface, so anyone on the network could read what they served (0.14.4
 * security review L12). On a loopback server a request is admitted only when its `Host` names
 * this machine on this port: listening on 127.0.0.1 is not enough on plain HTTP, because a page
 * on another site can point its own hostname at 127.0.0.1 (DNS rebinding), and the browser then
 * treats its requests as same-origin. Their `Host` still carries the attacker's hostname, which
 * is what this refuses (0.14.3 review M4).
 */

/** The address a local server listens on when the user names none. */
export const LOCAL_HOSTNAME = '127.0.0.1'

/** Is `hostname` this machine only? */
export function isLoopbackAddress(hostname: string): boolean {
  return (
    hostname === '127.0.0.1' ||
    hostname === 'localhost' ||
    hostname === '::1' ||
    hostname === '[::1]'
  )
}

/** Does the request's `Host` name this machine on `port`? */
export function isLoopbackHost(request: Request, port: number): boolean {
  const host = request.headers.get('host')
  return (
    host === `127.0.0.1:${port}` ||
    host === `localhost:${port}` ||
    host === `[::1]:${port}`
  )
}

/**
 * A server's request gate: on a loopback server, a request whose `Host` is not this machine is
 * refused (403). A server the user put on another interface (`--host 0.0.0.0`) chose to be
 * reachable, and is not gated.
 */
export function localRequestGate(
  hostname: string,
  port: number
): (request: Request) => Response | undefined {
  if (!isLoopbackAddress(hostname)) return () => undefined
  let logged = false
  return (request) => {
    if (isLoopbackHost(request, port)) return undefined
    // say how to opt out, and log the first refusal (0.14.5 pre-release review, nit)
    if (!logged) {
      logged = true
      console.warn(
        `Refused a request for Host ${JSON.stringify(
          (request.headers.get('host') ?? '').slice(0, 100)
        )}: this server listens on ${hostname} and answers only to localhost`
      )
    }
    return new Response(
      'Forbidden: this server answers only to localhost. To serve other machines, start it on ' +
        'another interface: `tjs playground --host 0.0.0.0`, or TJS_DEV_HOST=0.0.0.0 for the dev ' +
        'server.',
      { status: 403 }
    )
  }
}
