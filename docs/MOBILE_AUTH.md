# Mobile API authentication

## Login and refresh

Send `X-Client-Type: mobile` to `POST /auth/login` and `POST /auth/refresh`.
Successful mobile responses include `access` and `refresh` in JSON and do not
set cookies. Login still accepts the same `{ "email", "password" }` body.
Refresh accepts `{ "refresh": "<refresh JWT>" }`; it does not read a refresh
cookie when the mobile header is present.

Without that header, the existing web contract is unchanged: login and refresh
set the `access_token`, `refresh_token`, and `XSRF-TOKEN` cookies and return only
the role and email in JSON.

`X-Client-Type` selects the response transport; it is not an authentication
credential. Mobile clients should send the returned access token as
`Authorization: Bearer <access>` for protected API requests and store refresh
tokens in platform-protected storage.

Refresh tokens are currently stateless JWTs: they are valid for seven days and
are neither rotated nor revocable. Web logout clears its cookies; it does not
revoke an already-issued token. Mobile logout must therefore discard locally
stored tokens. Rotation and server-side revocation require persistent refresh
token state and are not enabled by this change.

## CSRF and credential precedence

For state-changing requests, CSRF double-submit remains required when the
request is authenticated using the `access_token` cookie. When both an access
cookie and an Authorization header are present, the cookie has priority;
therefore a Bearer token cannot replace or bypass the cookie's CSRF check.

If there is no access cookie, a valid `Authorization: Bearer <access>` token
authenticates the request without CSRF. An invalid Bearer token does not
authenticate a request on its own.

## Rate limiting and Turnstile

Login is limited to 10 attempts per 15 minutes by the existing route-level
rate limiter, in addition to the API-wide limit of 200 requests per minute.
The login route does **not** currently require Turnstile for either web or
mobile clients; no challenge is silently disabled for mobile. Ensure
`TRUST_PROXY` is configured for the deployment's trusted reverse proxies so
IP-based limits use the actual client address.

Turnstile is currently required for public alert submission, not login. The
API verifies the submitted token with Cloudflare Siteverify and fails closed
if verification is unavailable. The existing client integration renders a web
widget and submits its token as `captchaToken`. A mobile alert client cannot
omit that token.

Cloudflare's documented widget integration is browser-oriented: it embeds
JavaScript and HTML, obtains a token, and sends that token to the server for
Siteverify validation
([widget documentation](https://developers.cloudflare.com/turnstile/get-started/client-side-rendering/)).
There is no native mobile challenge integration in this repository. If a
Turnstile challenge is later required for mobile login or alert submission,
the recommended approach is an explicitly designed mobile challenge flow
(for example, presenting the widget in a supported browser/WebView and passing
the resulting token to the API). The API must continue validating the token
server-side; do not exempt requests based only on `X-Client-Type`.

Login remains protected by its rate limit while such a challenge flow is
absent. Adding Turnstile to login should be a separate behavior change that
defines how a mobile client obtains and submits a challenge token.
