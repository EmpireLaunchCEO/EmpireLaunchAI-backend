/**
 * THE ONE PLACE THE SECURITY HEADERS ARE DECIDED (owner, 30 Nov).
 *
 * The Studio lives on www.empirelaunchai.com; the API lives on Railway. Every
 * voice sample, still and finished video the picker plays is therefore a
 * CROSS-ORIGIN media load: `<audio src>`, `<img src>`, `<video src>` are all
 * no-cors requests, and Chrome refuses any no-cors subresource whose response
 * carries `Cross-Origin-Resource-Policy: same-origin` — which is helmet's
 * default. curl still saw `200 audio/mpeg`; only the browser was refused, so
 * the owner heard "the sound could not be fetched" on every card.
 *
 * `cross-origin` is the honest answer for this service: the API is meant to be
 * consumed by the site and by the mobile shell, and its media routes already
 * answer `Access-Control-Allow-Origin: *` (see `cors()` in index.ts). Nothing
 * here loosens the frame, script or transport protections — only the one header
 * that was blocking our own media.
 *
 * Mounted once, before every route, so `/api/voices/:voice/sample`,
 * `/api/studio/video/:id/stream`, `/api/studio/download/:id`, the static
 * `/assets` and `/renders` trees and every future media route inherit it.
 */
import helmet from 'helmet';

/** The value every response carries. Exported so a test can name it, not spell it. */
export const CROSS_ORIGIN_RESOURCE_POLICY = 'cross-origin' as const;

export const securityHeaders = helmet({
  // For easier testing with external assets/dashboard (unchanged behaviour).
  contentSecurityPolicy: false,
  // The defect this fixes: our own media is served from another origin than
  // the page that plays it, so `same-origin` makes it unloadable in a browser.
  crossOriginResourcePolicy: { policy: CROSS_ORIGIN_RESOURCE_POLICY },
});

export default securityHeaders;
