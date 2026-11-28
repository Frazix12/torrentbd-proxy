// src/test/setup.ts
// Shared test bootstrap, preloaded for every test file by bunfig.toml.
// Provides sane defaults so each test file can pass in isolation, but never
// overrides values supplied by the environment (CI, explicit CLI invocations).

process.env.NODE_ENV ??= "test";
process.env.TBD_USERNAME ??= "test@example.com";
process.env.TBD_PASSWORD ??= "test-password";
process.env.TBD_TOTP_SECRET ??= "JBSWY3DPEHPK3PXP";
process.env.PROXY_API_KEY ??= "test-api-key";
// Legacy dashboard/reseed tests call their own routes without the key header,
// so keep dashboard auth disabled by default in tests. Auth-enabled behavior is
// covered explicitly in security.test.ts.
process.env.DASHBOARD_API_KEY ??= "";
process.env.CLOAKBROWSER_LICENSE_KEY ??= "test-license";
process.env.CACHE_DB_PATH ??= ":memory:";
process.env.RESEED_DB_PATH ??= ":memory:";
// Cloudflare matches the browser's JS timezone against the visitor IP. Tests
// that touch date parsing must use the same timezone as the deployed app.
process.env.TZ ??= "Asia/Dhaka";
