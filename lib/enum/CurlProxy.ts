/**
 * Copyright (c) Jonathan Cardoso Machado. All Rights Reserved.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */
// https://github.com/curl/curl/blob/e1be8254534898f/include/curl/curl.h#L692
/**
 * Object with constants for option `PROXYTYPE`
 *
 * `CURLPROXY_HTTP` becomes `CurlProxy.Http`
 *
 * @public
 */
export enum CurlProxy {
  Http = 0,
  Http_1_0 = 1,
  Https = 2,
  Https2 = 3,
  Socks4 = 4,
  Socks5 = 5,
  Socks4A = 6,
  Socks5Hostname = 7,
  /**
   * HTTPS proxy, attempting HTTP/3 (QUIC) to the proxy. Tunnels use CONNECT-UDP
   * for HTTP/3 to the origin. Requires a libcurl built with HTTP/3 proxy support
   * (`proxy-HTTP3` in `Curl.getVersionInfo().features`), which is experimental.
   *
   * Added in libcurl 8.21.0.
   */
  Https3 = 8,
}
