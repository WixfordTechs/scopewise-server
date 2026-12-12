# Hosting and proxies (`TRUST_PROXY`)

The API needs the visitor's real address for rate limits and blocking. Behind a load balancer or CDN the
socket address is the proxy's, so the API reads `X-Forwarded-For`, but only from proxies you list in
`TRUST_PROXY`. Anyone can send that header themselves; trusting it from the wrong place lets one visitor
pick any address and walk around every limit.

## Choosing a value

| Your setup                                    | `TRUST_PROXY`                     | Why                                                                                                |
| --------------------------------------------- | --------------------------------- | -------------------------------------------------------------------------------------------------- |
| API reachable directly (local development)    | `0`                               | There is no proxy; the header is ignored.                                                          |
| One load balancer or platform router in front | `1`                               | The proxy appends the real address; the last entry is trusted, earlier ones are not.               |
| CDN **and** a load balancer (two hops)        | `2`, or list their address ranges | A list survives adding or removing a hop; a count does not.                                        |
| Proxy on the same machine (nginx, Caddy)      | `loopback`                        | Only requests from the machine itself may set the header.                                          |
| Private network of known proxies              | `10.0.0.0/8` (your ranges)        | Names (`loopback`, `linklocal`, `uniquelocal`), IPs and CIDR ranges can be mixed, comma separated. |

A hop count is exact: `1` with two real proxies makes the inner proxy's address look like the visitor's;
`2` with one proxy lets a visitor choose their own. When unsure, prefer the address-range form.

## Check it

1. In production the API logs a warning once if `X-Forwarded-For` arrives while `TRUST_PROXY=0`: every
   visitor would share one address.
2. From outside, call any endpoint that reports `req.ip` through the logs (the access log records it) with
   a made-up `X-Forwarded-For: 203.0.113.99`. If that address appears as the client, a proxy is not
   overwriting the header or `TRUST_PROXY` is too high.
3. `tests/integration/trust-proxy.test.ts` pins the behaviour for 0, 1, a client-supplied chain and
   address lists.

## The two Next.js servers (web and admin) are proxy clients too

`scopewise-web` and `scopewise-admin` forward the visitor's address to the API in
`X-User-Client-IP` / `X-Staff-Client-IP`. They read `cf-connecting-ip`, then the first
`x-forwarded-for` entry. That is correct **only** when the platform in front of them overwrites those
headers (Cloudflare, Vercel and most managed platforms do). If either app is exposed directly, or behind a
proxy that appends to a client-supplied header, a visitor can choose the address the API rate-limits.
Before launch, confirm which platform serves them and that it replaces the header (X-OPS-01).
