# lasso-nginx

`lasso-nginx` is the canonical Service Lasso service repo for packaging NGINX Open Source as a release-backed core service.

The repo does not fork NGINX. It downloads official NGINX Open Source release artifacts from `nginx.org`, wraps them in Service Lasso-compatible platform archives, and publishes those archives from protected `main` pushes using the project version pattern:

```text
yyyy.m.d-<shortsha>
```

## Release Assets

Each release publishes NGINX `1.30.0` archives:

- `lasso-nginx-1.30.0-win32.zip`
- `lasso-nginx-1.30.0-linux.tar.gz`
- `lasso-nginx-1.30.0-darwin.tar.gz`
- `service.json`
- `SHA256SUMS.txt`

Windows packaging wraps the official NGINX Windows zip. Linux and macOS packaging build the official NGINX source tarball with a minimal HTTP-only module set for Service Lasso local routing smoke tests.

## Service Lasso Contract

The service manifest declares:

- service id `nginx`
- a managed daemon process, not a provider marker
- canonical `endpoints[]` entries for the local HTTP listener, web URL, and `/health` URL
- preferred HTTP endpoint port `18080`
- `/health` readiness on `http://127.0.0.1:${endpoint.web.port}/health`
- `NGINX_HTTP_PORT`, `NGINX_URL`, and `NGINX_ROOT` environment outputs
- manifest-owned `runtime/nginx.conf` and `runtime/www/index.html` files

## Local Verification

```powershell
npm test
```

This packages the current platform, extracts the archive, starts NGINX with the manifest-style config, verifies `/health`, and stops the process.
