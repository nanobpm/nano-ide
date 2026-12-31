# Changelog

## [1.7.0](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-1.6.0...@nanobpm/urban-1.7.0) (2026-12-31)


### Features

* **urban:** mobile nav cards, card-list hardening and full-screen drill-down (Part of [#484](https://github.com/nanobpm/nano-ide/issues/484)) ([#829](https://github.com/nanobpm/nano-ide/issues/829)) ([9a5fc87](https://github.com/nanobpm/nano-ide/commit/9a5fc875d8a87506c651686d2a1fb2aef550b7cb))

## [1.6.0](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-1.5.1...@nanobpm/urban-1.6.0) (2026-12-31)


### Features

* **urban:** export the OpenAPI spec validator from a browser-safe entry ([#828](https://github.com/nanobpm/nano-ide/issues/828)) ([28bd69c](https://github.com/nanobpm/nano-ide/commit/28bd69c1d159782c6d0a66ef58941e3f073cdbd6))

## [1.5.1](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-1.5.0...@nanobpm/urban-1.5.1) (2026-12-31)


### Bug Fixes

* **urban:** read the api binding through nano-app-schema's readApiBinding ([#824](https://github.com/nanobpm/nano-ide/issues/824)) ([272425d](https://github.com/nanobpm/nano-ide/commit/272425d4bd623752cda472fc48d29a238d226618))

## [1.5.0](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-1.4.0...@nanobpm/urban-1.5.0) (2026-12-30)


### Features

* **urban:** expose element-instance startDate/endDate in EngineClient ([#821](https://github.com/nanobpm/nano-ide/issues/821)) ([a498f72](https://github.com/nanobpm/nano-ide/commit/a498f72ef36134d601028c4bcd71550fbc0de308))

## [1.4.0](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-1.3.0...@nanobpm/urban-1.4.0) (2026-12-30)


### Features

* **urban:** expose reasoning and cache token totals on AgentInstanceMetrics ([#818](https://github.com/nanobpm/nano-ide/issues/818)) ([347a0e7](https://github.com/nanobpm/nano-ide/commit/347a0e7382c4bc25ca2f3ed8b85461903deb17a6))

## [1.3.0](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-1.2.2...@nanobpm/urban-1.3.0) (2026-12-30)


### Features

* **urban:** validate specs against the OpenAPI meta-schema and lint dangling local $refs ([#816](https://github.com/nanobpm/nano-ide/issues/816)) ([5f8d71a](https://github.com/nanobpm/nano-ide/commit/5f8d71a0938e77902324cb37a61e061d770e35c8))

## [1.2.2](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-1.2.1...@nanobpm/urban-1.2.2) (2026-12-30)


### Bug Fixes

* **urban:** pass per-turn reasoning and cache token counts through ([#815](https://github.com/nanobpm/nano-ide/issues/815)) ([7456397](https://github.com/nanobpm/nano-ide/commit/74563974761715cb23ddb3e308c28d6431f05f92))

## [1.2.1](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-1.2.0...@nanobpm/urban-1.2.1) (2026-12-30)


### Bug Fixes

* **urban:** let explicit engine auth config win over empty env vars ([#811](https://github.com/nanobpm/nano-ide/issues/811)) ([68ab02e](https://github.com/nanobpm/nano-ide/commit/68ab02ead41e3fa49b8b89c75eb745a5dd089ac1))

## [1.2.0](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-1.1.0...@nanobpm/urban-1.2.0) (2026-12-27)


### Features

* **urban:** variadic last positional in the x-cli projection (ADR 0068) ([#801](https://github.com/nanobpm/nano-ide/issues/801)) ([b88c453](https://github.com/nanobpm/nano-ide/commit/b88c453d1b38a733a7c87d7e4939d7b4547e9ad1))

## [1.1.0](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-1.0.0...@nanobpm/urban-1.1.0) (2026-12-23)


### Features

* **urban:** generated search types and search*Page for jobs, incidents, element instances, wait states ([#796](https://github.com/nanobpm/nano-ide/issues/796)) ([e2c25f3](https://github.com/nanobpm/nano-ide/commit/e2c25f3c1584d60bde1b937ae01ee2cb1dc9bd01))

## [1.0.0](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-0.113.2...@nanobpm/urban-1.0.0) (2026-12-22)


### ⚠ BREAKING CHANGES

* **urban:** OIDC bearer tokens are only accepted when URBAN_OIDC_AUDIENCE (or security.providers[].audience) is set to the app's API audience, which must not contain the OIDC client id. Register that audience at the issuer (Dex: a client such as `<app>-api` whose trustedPeers lists the machine clients, requested with the scope `audience:server:client_id:<app>-api`) and set URBAN_OIDC_AUDIENCE to it. Without it, every bearer request is a 401.

### Bug Fixes

* **urban:** require a separate API audience for OIDC bearer tokens ([#790](https://github.com/nanobpm/nano-ide/issues/790)) ([9ad6a13](https://github.com/nanobpm/nano-ide/commit/9ad6a13d409fb98efa08839d93f61ebb1b5e5369))

## [0.113.2](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-0.113.1...@nanobpm/urban-0.113.2) (2026-12-22)


### Bug Fixes

* **urban:** break embedded OIDC login out of frames and set a framing policy on HTML ([#785](https://github.com/nanobpm/nano-ide/issues/785)) ([d282091](https://github.com/nanobpm/nano-ide/commit/d282091a8ef620a128f801c481f4990f7f881bfd))

## [0.113.1](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-0.113.0...@nanobpm/urban-0.113.1) (2026-12-22)


### Performance Improvements

* **urban-testkit:** reuse parsed BPMN models across bootTestApp boots ([#779](https://github.com/nanobpm/nano-ide/issues/779)) ([8595c69](https://github.com/nanobpm/nano-ide/commit/8595c69006c8b7301eb9afd6beacbead0eb93376))

## [0.113.0](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-0.112.2...@nanobpm/urban-0.113.0) (2026-12-22)


### Features

* **urban:** surface SUSPENDED instances as not waiting on a human ([#782](https://github.com/nanobpm/nano-ide/issues/782)) ([f4f00db](https://github.com/nanobpm/nano-ide/commit/f4f00db7a0015fa0a52765067bb5a9590b098d1b))

## [0.112.2](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-0.112.1...@nanobpm/urban-0.112.2) (2026-12-22)


### Bug Fixes

* **urban:** reject blank legacy search selectors with a 400 instead of widening ([#780](https://github.com/nanobpm/nano-ide/issues/780)) ([3de0e24](https://github.com/nanobpm/nano-ide/commit/3de0e24e77544809fd8a6c427c2078fa7185384a))

## [0.112.1](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-0.112.0...@nanobpm/urban-0.112.1) (2026-12-22)


### Bug Fixes

* **urban:** harden OIDC session identity and JWT segment decoding ([#778](https://github.com/nanobpm/nano-ide/issues/778)) ([3755d2f](https://github.com/nanobpm/nano-ide/commit/3755d2ff4058586d50c65eac9faa1c5702637bcc)), closes [#676](https://github.com/nanobpm/nano-ide/issues/676)

## [0.112.0](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-0.111.0...@nanobpm/urban-0.112.0) (2026-12-21)


### Features

* **urban:** expose a completion-failure hook (HTTP status + cause) in registerWorker ([#770](https://github.com/nanobpm/nano-ide/issues/770)) ([fae9131](https://github.com/nanobpm/nano-ide/commit/fae9131a0def06886410db3613414ff85ba778e5))

## [0.111.0](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban@0.110.0...@nanobpm/urban-0.111.0) (2026-12-21)


### Features

* **urban:** accept the agentic { mode: secure | local } manifest block ([#772](https://github.com/nanobpm/nano-ide/issues/772)) ([679da87](https://github.com/nanobpm/nano-ide/commit/679da8742d242f95af8d34041a14d35484442d00)), closes [#768](https://github.com/nanobpm/nano-ide/issues/768)

## [0.110.0](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-0.109.0...@nanobpm/urban-0.110.0) (2026-12-20)


### Features

* **urban:** accept x-cli.table.columns in parseCliExtension ([#762](https://github.com/nanobpm/nano-ide/issues/762)) ([894a307](https://github.com/nanobpm/nano-ide/commit/894a3074371af5265feb881d64c66705fb6decff)), closes [#703](https://github.com/nanobpm/nano-ide/issues/703)

## [0.109.0](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-0.108.0...@nanobpm/urban-0.109.0) (2026-12-20)


### Features

* **urban-testkit:** assert SUSPENDED instances via engine-testkit isSuspended ([#758](https://github.com/nanobpm/nano-ide/issues/758)) ([8123e26](https://github.com/nanobpm/nano-ide/commit/8123e26d332f32d647ceb627c33c36a6c7650388))

## [0.108.0](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-0.107.6...@nanobpm/urban-0.108.0) (2026-12-19)


### Features

* **urban:** expose transport response size on paged agent-instance searches ([#754](https://github.com/nanobpm/nano-ide/issues/754)) ([917e9f2](https://github.com/nanobpm/nano-ide/commit/917e9f27be1e7da696d2abe859e7dd460e4fa5be))

## [0.107.6](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-0.107.5...@nanobpm/urban-0.107.6) (2026-12-19)


### Bug Fixes

* **urban:** confine SQLite datasource paths and deny ATTACH/DETACH/load_extension ([#718](https://github.com/nanobpm/nano-ide/issues/718)) ([4beceb7](https://github.com/nanobpm/nano-ide/commit/4beceb761e82b351ac760791819fd17389ed153b))

## [0.107.5](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-0.107.4...@nanobpm/urban-0.107.5) (2026-12-19)


### Performance Improvements

* **urban-testkit:** cut bootTestApp per-boot overhead ([#746](https://github.com/nanobpm/nano-ide/issues/746)) ([a8239b8](https://github.com/nanobpm/nano-ide/commit/a8239b829d79a076343965453da258568de3fefd))

## [0.107.4](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-0.107.3...@nanobpm/urban-0.107.4) (2026-12-19)


### Bug Fixes

* **urban:** map SUSPENDED process instances instead of dropping them ([#745](https://github.com/nanobpm/nano-ide/issues/745)) ([2e76a8e](https://github.com/nanobpm/nano-ide/commit/2e76a8ede33e3574e2c1e7c030d41c8c9246ea6a))

## [0.107.3](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-0.107.2...@nanobpm/urban-0.107.3) (2026-12-19)


### Performance Improvements

* **urban:** memoise validated zone and formatter per zone in localDay ([#742](https://github.com/nanobpm/nano-ide/issues/742)) ([c99f406](https://github.com/nanobpm/nano-ide/commit/c99f406eb93cd0ecc51ddb5fc4bb9549d437ffa2))

## [0.107.2](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-0.107.1...@nanobpm/urban-0.107.2) (2026-12-19)


### Bug Fixes

* **urban:** lifecycle-lock app teardown so in-flight work never hits a closed data layer or freed engine ([#715](https://github.com/nanobpm/nano-ide/issues/715)) ([499b2ad](https://github.com/nanobpm/nano-ide/commit/499b2ad2ca7cbd0b52a974640e3d66b16a26bda5))

## [0.107.1](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-0.107.0...@nanobpm/urban-0.107.1) (2026-12-19)


### Performance Improvements

* **test:** bound test concurrency, fix build-order failures and document targeted runs ([#731](https://github.com/nanobpm/nano-ide/issues/731)) ([ff497e2](https://github.com/nanobpm/nano-ide/commit/ff497e2573252723c4b0b58c5eac57c8e114d7cd))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @nanobpm/agentic bumped from ^0.16.1 to ^0.16.2
    * @nanobpm/workflow bumped from ^0.20.0 to ^0.20.1
    * create-urban-app bumped from ^0.15.3 to ^0.15.4

## [0.107.0](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-0.106.0...@nanobpm/urban-0.107.0) (2026-12-18)


### Features

* **urban:** carry the viewer's IANA timezone to page datasources ([#724](https://github.com/nanobpm/nano-ide/issues/724)) ([2c3d1c5](https://github.com/nanobpm/nano-ide/commit/2c3d1c5e04db24bb008b0dd0adad1b0f60a858bc))

## [0.106.0](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-0.105.0...@nanobpm/urban-0.106.0) (2026-12-18)


### Features

* **urban:** process-instance/user-task/variable searches take generated filters + paging ([#721](https://github.com/nanobpm/nano-ide/issues/721)) ([4d42d0d](https://github.com/nanobpm/nano-ide/commit/4d42d0d248b983d4678ab07010f06d4b9e33c33e))

## [0.105.0](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-0.104.0...@nanobpm/urban-0.105.0) (2026-12-18)


### Features

* **urban:** build user-task form context from the task's scope chain ([#716](https://github.com/nanobpm/nano-ide/issues/716)) ([97b1bfd](https://github.com/nanobpm/nano-ide/commit/97b1bfd5a1583618e2d86f2d3cecd125d14cf812))

## [0.104.0](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-0.103.0...@nanobpm/urban-0.104.0) (2026-12-18)


### Features

* **urban:** api: { enabled: true } with conventional spec + spec coherence lints in urban check ([#710](https://github.com/nanobpm/nano-ide/issues/710)) ([0a3fc1d](https://github.com/nanobpm/nano-ide/commit/0a3fc1df1e98d8c6fa252ad969df4bbc56ae72a5))


### Bug Fixes

* **urban:** bound stale-JWKS fallback and accept common group-claim shapes ([#709](https://github.com/nanobpm/nano-ide/issues/709)) ([fee3890](https://github.com/nanobpm/nano-ide/commit/fee3890dbd15bb90a7ad615761cb9d1975973275))

## [0.103.0](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-0.102.2...@nanobpm/urban-0.103.0) (2026-12-18)


### Features

* **urban:** let workers fail a job with back-off without spending a retry ([#697](https://github.com/nanobpm/nano-ide/issues/697)) ([6fe8a11](https://github.com/nanobpm/nano-ide/commit/6fe8a114989e0049f3179d6b5def172d5d59cc8f))
* **urban:** page width layout option and content-sized appView height ([#700](https://github.com/nanobpm/nano-ide/issues/700)) ([65ee8d2](https://github.com/nanobpm/nano-ide/commit/65ee8d257573ad8bc4e58bdc7775bc40c837782e))
* **urban:** typed non-retryable incident for missing required variables ([#706](https://github.com/nanobpm/nano-ide/issues/706)) ([83a6784](https://github.com/nanobpm/nano-ide/commit/83a6784fc1180186d58af633c7e5c867f3ad2ed3))

## [0.102.2](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-0.102.1...@nanobpm/urban-0.102.2) (2026-12-14)


### Bug Fixes

* **urban:** /app/data where= matches computed view columns regardless of affinity ([#689](https://github.com/nanobpm/nano-ide/issues/689)) ([42b3e8d](https://github.com/nanobpm/nano-ide/commit/42b3e8d0af44bf131e801614930d2ff062671232))

## [0.102.1](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-0.102.0...@nanobpm/urban-0.102.1) (2026-12-13)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @nanobpm/agentic bumped from ^0.16.0 to ^0.16.1

## [0.102.0](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-0.101.2...@nanobpm/urban-0.102.0) (2026-12-11)


### Features

* **urban:** add OIDC login and a verified caller for apps ([#674](https://github.com/nanobpm/nano-ide/issues/674)) ([0db4e8f](https://github.com/nanobpm/nano-ide/commit/0db4e8fa7bf9d1a9b2344df91684b6114d6dacf6))

## [0.101.2](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-0.101.1...@nanobpm/urban-0.101.2) (2026-12-09)


### Bug Fixes

* **urban:** adopt @nanobpm/engine-wasm ^0.19.0 ([#669](https://github.com/nanobpm/nano-ide/issues/669)) ([5e5738c](https://github.com/nanobpm/nano-ide/commit/5e5738ceeb791a8b1d0299a43cde6db3ba3c0693))

## [0.101.1](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-0.101.0...@nanobpm/urban-0.101.1) (2026-11-27)


### Bug Fixes

* **urban-testkit:** spec-conformant user-task search for engine-wasm 0.14 ([#646](https://github.com/nanobpm/nano-ide/issues/646)) ([dba8b51](https://github.com/nanobpm/nano-ide/commit/dba8b510f868f3dd75bf0c58f12e625b48e2d049))

## [0.101.0](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-0.100.1...@nanobpm/urban-0.101.0) (2026-11-25)


### Features

* **urban:** agent searches take the engine's generated filters, sort and paging (part of [#630](https://github.com/nanobpm/nano-ide/issues/630)) ([#637](https://github.com/nanobpm/nano-ide/issues/637)) ([d6a4eac](https://github.com/nanobpm/nano-ide/commit/d6a4eacfda4be7f3c3406ca801600a02d1613b23))

## [0.100.1](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-0.100.0...@nanobpm/urban-0.100.1) (2026-11-24)


### Bug Fixes

* **urban:** pass a client-disconnect AbortSignal on the HttpRequest ([#634](https://github.com/nanobpm/nano-ide/issues/634)) ([78f332f](https://github.com/nanobpm/nano-ide/commit/78f332f44dc3ade144cf83914ab2349f9c06e5f7))

## [0.100.0](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-0.99.2...@nanobpm/urban-0.100.0) (2026-11-24)


### Features

* **urban:** urban data --serve — long-lived NDJSON data gateway ([#627](https://github.com/nanobpm/nano-ide/issues/627)) ([2bd7acd](https://github.com/nanobpm/nano-ide/commit/2bd7acdaf82989a24b251bf45baab31812661ce7))

## [0.99.2](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-0.99.1...@nanobpm/urban-0.99.2) (2026-11-24)


### Performance Improvements

* **urban:** index-friendly EXISTS predicates in read-model SQL ([#626](https://github.com/nanobpm/nano-ide/issues/626)) ([005a0a5](https://github.com/nanobpm/nano-ide/commit/005a0a51a0e08723710dff1a19fd5b0f7be3c42a))

## [0.99.1](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-0.99.0...@nanobpm/urban-0.99.1) (2026-11-15)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @nanobpm/workflow bumped from ^0.19.0 to ^0.20.0

## [0.99.0](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-0.98.5...@nanobpm/urban-0.99.0) (2026-11-14)


### Features

* **urban:** x-cli OpenAPI operation extension for CLI command projection ([#618](https://github.com/nanobpm/nano-ide/issues/618)) ([f469578](https://github.com/nanobpm/nano-ide/commit/f469578bef05f4cbe9c8f31fbf45d65456f36ab8))

## [0.98.5](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-0.98.4...@nanobpm/urban-0.98.5) (2026-11-11)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @nanobpm/workflow bumped from ^0.18.0 to ^0.19.0

## [0.98.4](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-0.98.3...@nanobpm/urban-0.98.4) (2026-11-10)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @nanobpm/workflow bumped from ^0.17.0 to ^0.18.0

## [0.98.3](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-0.98.2...@nanobpm/urban-0.98.3) (2026-11-10)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @nanobpm/workflow bumped from ^0.16.0 to ^0.17.0

## [0.98.2](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-0.98.1...@nanobpm/urban-0.98.2) (2026-11-09)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @nanobpm/agentic bumped from ^0.15.1 to ^0.16.0

## [0.98.1](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-0.98.0...@nanobpm/urban-0.98.1) (2026-11-09)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @nanobpm/agentic bumped from ^0.15.0 to ^0.15.1

## [0.98.0](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-0.97.0...@nanobpm/urban-0.98.0) (2026-11-04)


### Features

* **urban:** taskInbox/engineForm render task variables — {{var}} text templating, image component, prefill ([#604](https://github.com/nanobpm/nano-ide/issues/604)) ([01e3a4b](https://github.com/nanobpm/nano-ide/commit/01e3a4b1be45db7353d29468dcae93474d6cd27b))

## [0.97.0](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-0.96.3...@nanobpm/urban-0.97.0) (2026-11-03)


### Features

* **urban:** job lock timeout (timeoutMs) for manifest, connector, and code-first workers ([#600](https://github.com/nanobpm/nano-ide/issues/600)) ([4184f33](https://github.com/nanobpm/nano-ide/commit/4184f3351a435d85c4fa981becc8961af9fcc8b1))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @nanobpm/workflow bumped from ^0.15.1 to ^0.16.0

## [0.96.3](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-0.96.2...@nanobpm/urban-0.96.3) (2026-11-03)


### Bug Fixes

* **urban:** never scaffold worker stubs for inline-handled w.run steps ([#599](https://github.com/nanobpm/nano-ide/issues/599)) ([b946a1a](https://github.com/nanobpm/nano-ide/commit/b946a1a774382e072dabec00bd7b7d8b6f0183d2))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @nanobpm/workflow bumped from ^0.15.0 to ^0.15.1
    * create-urban-app bumped from ^0.15.2 to ^0.15.3

## [0.96.2](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-0.96.1...@nanobpm/urban-0.96.2) (2026-10-07)


### Performance Improvements

* **urban:** lazy-load CLI command modules so `urban data` skips the toolkit ([#593](https://github.com/nanobpm/nano-ide/issues/593)) ([d6ef7cb](https://github.com/nanobpm/nano-ide/commit/d6ef7cb2ccae9bd56d2bd46a85de4c917bff5817))

## [0.96.1](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-0.96.0...@nanobpm/urban-0.96.1) (2026-10-05)


### Bug Fixes

* **urban:** run the CLI in-process from bin.mjs instead of spawning a second Node ([#590](https://github.com/nanobpm/nano-ide/issues/590)) ([c4eec9c](https://github.com/nanobpm/nano-ide/commit/c4eec9c297bfb4f91eebbbd2934035253634e65b))

## [0.96.0](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-0.95.0...@nanobpm/urban-0.96.0) (2026-10-04)


### Features

* **urban:** engineClient searches process instances by processDefinitionId and createInstance returns definition key/id/version ([#584](https://github.com/nanobpm/nano-ide/issues/584)) ([92c8cef](https://github.com/nanobpm/nano-ide/commit/92c8cef248ff9fc859468bdd84e50b1b0e202347))


### Bug Fixes

* **workflow:** live deploySmoke tests never started the gateway ([92c8cef](https://github.com/nanobpm/nano-ide/commit/92c8cef248ff9fc859468bdd84e50b1b0e202347))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @nanobpm/workflow bumped from ^0.14.0 to ^0.15.0

## [0.95.0](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-0.94.2...@nanobpm/urban-0.95.0) (2026-10-02)


### Features

* **urban:** app-owned stylesheet + script by convention (pages/app.css, pages/app.js) ([#579](https://github.com/nanobpm/nano-ide/issues/579)) ([a4702c8](https://github.com/nanobpm/nano-ide/commit/a4702c892b2052633ac972e4fe383ad0963739f1))

## [0.94.2](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-0.94.1...@nanobpm/urban-0.94.2) (2026-10-01)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @nanobpm/agentic bumped from ^0.14.0 to ^0.15.0

## [0.94.1](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-0.94.0...@nanobpm/urban-0.94.1) (2026-10-01)


### Bug Fixes

* **urban:** pin @nanobpm/nano-app-schema ^0.11.0 so surfaces.pages.gridLayout validates ([#575](https://github.com/nanobpm/nano-ide/issues/575)) ([e9488fb](https://github.com/nanobpm/nano-ide/commit/e9488fb971f08744238f2898d357320a73aea511)), closes [#572](https://github.com/nanobpm/nano-ide/issues/572)

## [0.94.0](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-0.93.1...@nanobpm/urban-0.94.0) (2026-09-30)


### Features

* **urban:** app-wide dataGrid card layout (surfaces.pages.gridLayout: "cards") ([#573](https://github.com/nanobpm/nano-ide/issues/573)) ([bacaba6](https://github.com/nanobpm/nano-ide/commit/bacaba6d5125d7794ccd3d227ef5394ab368b86f))

## [0.93.1](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-0.93.0...@nanobpm/urban-0.93.1) (2026-09-08)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @nanobpm/agentic bumped from ^0.13.0 to ^0.14.0

## [0.93.0](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-0.92.1...@nanobpm/urban-0.93.0) (2026-09-07)


### Features

* **urban:** add engine-native AgentInstance/AgentHistory reads to EngineClient ([#564](https://github.com/nanobpm/nano-ide/issues/564)) ([71e78b7](https://github.com/nanobpm/nano-ide/commit/71e78b74970a13bb17357dfee4ceab3c89c7908e))

## [0.92.1](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-0.92.0...@nanobpm/urban-0.92.1) (2026-09-04)


### Bug Fixes

* **urban:** read engine truth in urban_debug_instance_state ([#561](https://github.com/nanobpm/nano-ide/issues/561)) ([87b30c2](https://github.com/nanobpm/nano-ide/commit/87b30c2a4fb0105bbb454fca9d727f0a23f13faa)), closes [#560](https://github.com/nanobpm/nano-ide/issues/560)

## [0.92.0](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-0.91.0...@nanobpm/urban-0.92.0) (2026-09-04)


### Features

* **urban:** re-extend wait-state emulation to USER_TASK now nbpm[#1042](https://github.com/nanobpm/nano-ide/issues/1042) shipped ([#555](https://github.com/nanobpm/nano-ide/issues/555)) ([7e9136b](https://github.com/nanobpm/nano-ide/commit/7e9136b87506af18573731762a47827e6a46e090))

## [0.91.0](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-0.90.2...@nanobpm/urban-0.91.0) (2026-09-04)


### Features

* **urban:** add optional completePath to detail.engineForm ([#553](https://github.com/nanobpm/nano-ide/issues/553)) ([3e47671](https://github.com/nanobpm/nano-ide/commit/3e476711fee747143d059e8cb4739102f9b991f5))

## [0.90.2](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-0.90.1...@nanobpm/urban-0.90.2) (2026-09-04)


### Bug Fixes

* **urban:** drain stdio before process.exit so large `urban data` replies aren't truncated ([#550](https://github.com/nanobpm/nano-ide/issues/550)) ([de3d07c](https://github.com/nanobpm/nano-ide/commit/de3d07c81e3d05bd137705945bc4cdd1b5ec0f90))

## [0.90.1](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-0.90.0...@nanobpm/urban-0.90.1) (2026-09-01)


### Bug Fixes

* **urban/mcp:** return 404 (not 400) for an unknown/stale mcp-session-id so clients auto-reconnect after a restart ([#539](https://github.com/nanobpm/nano-ide/issues/539)) ([3d0a5b3](https://github.com/nanobpm/nano-ide/commit/3d0a5b31df7e832c0f852a86ccc9746461bc9bbd))

## [0.90.0](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-0.89.0...@nanobpm/urban-0.90.0) (2026-08-31)


### Features

* **urban:** surface parent/root process-instance keys on the typed EngineClient seam ([#533](https://github.com/nanobpm/nano-ide/issues/533)) ([95943de](https://github.com/nanobpm/nano-ide/commit/95943de4208350263a0fafd8bfaa9e3da935c6ef))

## [0.89.0](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-0.88.1...@nanobpm/urban-0.89.0) (2026-08-31)


### Features

* add urban_debug engine-truth reads for variables, jobs, and process-definition XML ([#529](https://github.com/nanobpm/nano-ide/issues/529)) ([fb6b0e1](https://github.com/nanobpm/nano-ide/commit/fb6b0e1055c126044770873fc6125522d8eafa84))

## [0.88.1](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-0.88.0...@nanobpm/urban-0.88.1) (2026-08-31)


### Bug Fixes

* **urban:** relay nested App-View postMessages (host-up + sibling-across bridge) ([#519](https://github.com/nanobpm/nano-ide/issues/519)) ([20b4665](https://github.com/nanobpm/nano-ide/commit/20b46653052a2fbdec086353ca4f6e70b4f71123))
* **urban:** relay nested App-View postMessages (host-up + sibling-across) ([20b4665](https://github.com/nanobpm/nano-ide/commit/20b46653052a2fbdec086353ca4f6e70b4f71123)), closes [#518](https://github.com/nanobpm/nano-ide/issues/518)

## [0.88.0](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-0.87.1...@nanobpm/urban-0.88.0) (2026-08-29)


### Features

* **urban:** real-spec MCP projection conformance guard (P2 [#504](https://github.com/nanobpm/nano-ide/issues/504)) ([#509](https://github.com/nanobpm/nano-ide/issues/509)) ([9964785](https://github.com/nanobpm/nano-ide/commit/9964785a058809fa3517dab7272cd6aa7d87aac6))

## [0.87.1](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-0.87.0...@nanobpm/urban-0.87.1) (2026-08-29)


### Bug Fixes

* **urban:** faithful object-body MCP tool transport, never double-encode ([#507](https://github.com/nanobpm/nano-ide/issues/507)) ([5df575f](https://github.com/nanobpm/nano-ide/commit/5df575ff107089138dd8bd4e16bb232eceb55bf8))

## [0.87.0](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-0.86.1...@nanobpm/urban-0.87.0) (2026-08-29)


### Features

* **urban:** self-contained MCP tool input schemas — resolve component $refs ([#502](https://github.com/nanobpm/nano-ide/issues/502)) ([#505](https://github.com/nanobpm/nano-ide/issues/505)) ([23ea4de](https://github.com/nanobpm/nano-ide/commit/23ea4de7cefe222709ba76cb56ade69c02051d39))

## [0.86.1](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-0.86.0...@nanobpm/urban-0.86.1) (2026-08-28)


### Bug Fixes

* **urban:** pin wait-state parity to the deployed JOB|MESSAGE floor ([#499](https://github.com/nanobpm/nano-ide/issues/499)) ([0a92e65](https://github.com/nanobpm/nano-ide/commit/0a92e65a59662a0aa17a6af4e27e8b420f92be44))

## [0.86.0](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-0.85.0...@nanobpm/urban-0.86.0) (2026-08-27)


### Features

* **urban:** mutating MCP tools with shared-secret guard, x-mcp exclusion, and CI parity gate ([#494](https://github.com/nanobpm/nano-ide/issues/494)) ([ea362c6](https://github.com/nanobpm/nano-ide/commit/ea362c6fc0192b8c0b7620c9beaa601993bfceb5))

## [0.85.0](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-0.84.0...@nanobpm/urban-0.85.0) (2026-08-27)


### Features

* **urban:** serve a read-only MCP surface at /app/mcp (ADR 0067) ([#491](https://github.com/nanobpm/nano-ide/issues/491)) ([904fb21](https://github.com/nanobpm/nano-ide/commit/904fb21363724c3921893754fed8c6fedaa8ea50))

## [0.84.0](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-0.83.0...@nanobpm/urban-0.84.0) (2026-08-27)


### Features

* **urban:** extend EngineClient seam with incidents, resolve/retry, and setVariables ([#490](https://github.com/nanobpm/nano-ide/issues/490)) ([b7c0d48](https://github.com/nanobpm/nano-ide/commit/b7c0d48a6b81477e7cf68697a566b7db24ff8c96))

## [0.83.0](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-0.82.1...@nanobpm/urban-0.83.0) (2026-08-25)


### Features

* **urban:** surface element-instance queries on EngineClient ([#477](https://github.com/nanobpm/nano-ide/issues/477)) ([d80eddb](https://github.com/nanobpm/nano-ide/commit/d80eddb6501fd19724a9a9099eea39558fe91ba4))

## [0.82.1](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-0.82.0...@nanobpm/urban-0.82.1) (2026-08-24)


### Bug Fixes

* **urban:** emit appView title as an &lt;h2&gt; so collapsible panels don't double-render it ([#472](https://github.com/nanobpm/nano-ide/issues/472)) ([8354b8c](https://github.com/nanobpm/nano-ide/commit/8354b8c0de9b66f02e041db4f5b9877b8896b1e1))

## [0.82.0](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-0.81.0...@nanobpm/urban-0.82.0) (2026-08-24)


### Features

* **urban:** add defineRollup GROUP-BY primitive + read-model rollup lookup ([#469](https://github.com/nanobpm/nano-ide/issues/469)) ([d6c6d91](https://github.com/nanobpm/nano-ide/commit/d6c6d91e497602b115017b6e1aaa881764d94cc0))

## [0.81.0](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-0.80.0...@nanobpm/urban-0.81.0) (2026-08-23)


### Features

* **urban:** invert instanceTracking reconciler from writer to source (ADR 0065) ([#462](https://github.com/nanobpm/nano-ide/issues/462)) ([912c16a](https://github.com/nanobpm/nano-ide/commit/912c16a08314d5db43d414398196d0d00a972e56))

## [0.80.0](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-0.79.0...@nanobpm/urban-0.80.0) (2026-08-23)


### Features

* **urban:** render engine-declared forms in a pages dataGrid detail ([#463](https://github.com/nanobpm/nano-ide/issues/463)) ([cdef0df](https://github.com/nanobpm/nano-ide/commit/cdef0df435209614a0980cba12e79cbdbb235c42))

## [0.79.0](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-0.78.0...@nanobpm/urban-0.79.0) (2026-08-22)


### Features

* **urban:** canonical engine-truth projection sidecars — urban_open_user_tasks + urban_instance_state (ADR 0065 [#1](https://github.com/nanobpm/nano-ide/issues/1)) ([#460](https://github.com/nanobpm/nano-ide/issues/460)) ([ddafa47](https://github.com/nanobpm/nano-ide/commit/ddafa471cb939845fc953e0cc4681348c700ac43))

## [0.78.0](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-0.77.4...@nanobpm/urban-0.78.0) (2026-08-22)


### Features

* **urban:** defineReadModel — declare-once, compile-to-both derived read models (ADR 0065) ([#455](https://github.com/nanobpm/nano-ide/issues/455)) ([277b162](https://github.com/nanobpm/nano-ide/commit/277b16272eb71a439a7d7648c97141b28e31ec92))

## [0.77.4](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-0.77.3...@nanobpm/urban-0.77.4) (2026-08-22)


### Bug Fixes

* **create-urban-app:** scaffolded app is lint-green out of the box ([#454](https://github.com/nanobpm/nano-ide/issues/454)) ([945fabf](https://github.com/nanobpm/nano-ide/commit/945fabfafda7acd1dfac5d34c02dbd441e01aa51))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * create-urban-app bumped from ^0.15.1 to ^0.15.2

## [0.77.3](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-0.77.2...@nanobpm/urban-0.77.3) (2026-08-22)


### Bug Fixes

* **urban-testkit:** close() awaits in-flight handlers before free() (use-after-free) ([#447](https://github.com/nanobpm/nano-ide/issues/447)) ([eadca4e](https://github.com/nanobpm/nano-ide/commit/eadca4e8d73b00c2717f0a7523ec38f5d868d29c))

## [0.77.2](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-0.77.1...@nanobpm/urban-0.77.2) (2026-08-22)


### Bug Fixes

* **urban:** emit lint-clean nano-generated code; lint it in the scaffold ([#448](https://github.com/nanobpm/nano-ide/issues/448)) ([a19485d](https://github.com/nanobpm/nano-ide/commit/a19485d1730cdf27ae56d4e27c10acf215adb293))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * create-urban-app bumped from ^0.15.0 to ^0.15.1

## [0.77.1](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-0.77.0...@nanobpm/urban-0.77.1) (2026-08-22)


### Bug Fixes

* **urban:** serve nested multi-appView sidecars from the pages tree ([#442](https://github.com/nanobpm/nano-ide/issues/442)) ([#443](https://github.com/nanobpm/nano-ide/issues/443)) ([538e864](https://github.com/nanobpm/nano-ide/commit/538e8649c788f6ab358590cdcfa25657c8ccf99f))

## [0.77.0](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-0.76.0...@nanobpm/urban-0.77.0) (2026-08-22)


### Features

* **urban:** allow relative same-origin cross-surface nav links ([#437](https://github.com/nanobpm/nano-ide/issues/437)) ([6fd6961](https://github.com/nanobpm/nano-ide/commit/6fd69619e5458254fc04812046695a25ed9101f9))

## [0.76.0](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-0.75.1...@nanobpm/urban-0.76.0) (2026-08-22)


### Features

* **urban:** scope taskInbox by assignee / candidateGroup ([#439](https://github.com/nanobpm/nano-ide/issues/439)) ([45e8b6e](https://github.com/nanobpm/nano-ide/commit/45e8b6e70535bdef59b43681ee530ad3b8d17f34))

## [0.75.1](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-0.75.0...@nanobpm/urban-0.75.1) (2026-08-22)


### Bug Fixes

* **urban:** repair taskInbox client-script backslash collapse ([#434](https://github.com/nanobpm/nano-ide/issues/434)) ([7095cd0](https://github.com/nanobpm/nano-ide/commit/7095cd0112f090fdcfab215f465eb15772da2de5))

## [0.75.0](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-0.74.1...@nanobpm/urban-0.75.0) (2026-08-21)


### Features

* **urban:** let page datasources read SQL VIEWs (schema introspects views, tagged read-only) ([#429](https://github.com/nanobpm/nano-ide/issues/429)) ([917a0ea](https://github.com/nanobpm/nano-ide/commit/917a0ea5b679961eb7aa3c145b4b6b9bbe2960d9))

## [0.74.1](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-0.74.0...@nanobpm/urban-0.74.1) (2026-08-21)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @nanobpm/workflow bumped from ^0.13.1 to ^0.14.0

## [0.74.0](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-0.73.0...@nanobpm/urban-0.74.0) (2026-08-21)


### Features

* **urban:** serve appView sidecar + dist assets so the embed iframe 200s in deployed apps ([944aa7c](https://github.com/nanobpm/nano-ide/commit/944aa7c7ab67282cdbd394f8071ce53c89d6de44)), closes [#420](https://github.com/nanobpm/nano-ide/issues/420) [#416](https://github.com/nanobpm/nano-ide/issues/416)
* **urban:** serve appView sidecar + dist assets so the embed iframe 200s in deployed apps (closes [#420](https://github.com/nanobpm/nano-ide/issues/420)) ([#428](https://github.com/nanobpm/nano-ide/issues/428)) ([944aa7c](https://github.com/nanobpm/nano-ide/commit/944aa7c7ab67282cdbd394f8071ce53c89d6de44))

## [0.73.0](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-0.72.2...@nanobpm/urban-0.73.0) (2026-08-20)


### Features

* **urban:** add the appView page-node renderer (mount the App View iframe) ([#419](https://github.com/nanobpm/nano-ide/issues/419)) ([57cc8bd](https://github.com/nanobpm/nano-ide/commit/57cc8bd7d67d4b7f5481218f14bace640a385b2e))

## [0.72.2](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-0.72.1...@nanobpm/urban-0.72.2) (2026-08-20)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @nanobpm/workflow bumped from ^0.13.0 to ^0.13.1

## [0.72.1](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-0.72.0...@nanobpm/urban-0.72.1) (2026-08-20)


### Bug Fixes

* **connectors:** fail loud on a job with no processInstanceKey ([3ebe752](https://github.com/nanobpm/nano-ide/commit/3ebe752e61e02d3880158f082e993b047f069cf7))
* **connectors:** fail loud on a job with no processInstanceKey instead of masking to '' ([#413](https://github.com/nanobpm/nano-ide/issues/413)) ([3ebe752](https://github.com/nanobpm/nano-ide/commit/3ebe752e61e02d3880158f082e993b047f069cf7))

## [0.72.0](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-0.71.1...@nanobpm/urban-0.72.0) (2026-08-20)


### Features

* **urban:** thread virtual-clock scheduler into mountWorkers + expose an app clock/wait seam ([#409](https://github.com/nanobpm/nano-ide/issues/409)) ([c41b066](https://github.com/nanobpm/nano-ide/commit/c41b066493b18179e00772d8c7861628a3b2448e))

## [0.71.1](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-0.71.0...@nanobpm/urban-0.71.1) (2026-08-20)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @nanobpm/workflow bumped from ^0.12.0 to ^0.13.0

## [0.71.0](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-0.70.0...@nanobpm/urban-0.71.0) (2026-08-19)


### Features

* **urban:** build-time no-PII gate + layout-aware classification + erasure/immutability docs ([#386](https://github.com/nanobpm/nano-ide/issues/386)) ([1bde841](https://github.com/nanobpm/nano-ide/commit/1bde8417e68c50ffa1548a2403705fb0c73209cd))

## [0.70.0](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-0.69.1...@nanobpm/urban-0.70.0) (2026-08-19)


### Features

* **urban/retrieval:** retrieval over the git system-of-record (@nanobpm/urban/context/retrieval) ([#387](https://github.com/nanobpm/nano-ide/issues/387)) ([70a1854](https://github.com/nanobpm/nano-ide/commit/70a18548e44a76707df3be925f6967b50b13b096))

## [0.69.1](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-0.69.0...@nanobpm/urban-0.69.1) (2026-08-19)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * create-urban-app bumped from ^0.14.0 to ^0.15.0

## [0.69.0](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-0.68.1...@nanobpm/urban-0.69.0) (2026-08-19)


### Features

* **urban:** git substrate + PR-governance write layer with mandatory PII guard (@nanobpm/urban/context/git) ([#363](https://github.com/nanobpm/nano-ide/issues/363)) ([3c38d01](https://github.com/nanobpm/nano-ide/commit/3c38d01867a29cf568a9ecb83aba7f8ece0d9421))

## [0.68.1](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-0.68.0...@nanobpm/urban-0.68.1) (2026-08-19)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @nanobpm/workflow bumped from ^0.11.0 to ^0.12.0

## [0.68.0](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-0.67.0...@nanobpm/urban-0.68.0) (2026-08-19)


### Features

* **urban:** schema-derived multi-field / choice detail.form ([#375](https://github.com/nanobpm/nano-ide/issues/375)) ([be43540](https://github.com/nanobpm/nano-ide/commit/be43540c9e6d96df11b01e8ba586355245ea5182))

## [0.67.0](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-0.66.2...@nanobpm/urban-0.67.0) (2026-08-19)


### Features

* **urban:** add PII classifier + mandatory pre-commit guard for @nanobpm/urban/context/pii ([#358](https://github.com/nanobpm/nano-ide/issues/358)) ([f794ec3](https://github.com/nanobpm/nano-ide/commit/f794ec3c64de47b42698615107518b7e69c95e97))

## [0.66.2](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-0.66.1...@nanobpm/urban-0.66.2) (2026-08-19)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @nanobpm/workflow bumped from ^0.10.0 to ^0.11.0

## [0.66.1](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-0.66.0...@nanobpm/urban-0.66.1) (2026-08-19)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @nanobpm/workflow bumped from ^0.9.0 to ^0.10.0

## [0.66.0](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-0.65.0...@nanobpm/urban-0.66.0) (2026-08-19)


### Features

* **urban:** derive awaiting_operator from open user tasks (onWaitingHuman) ([#356](https://github.com/nanobpm/nano-ide/issues/356)) ([d27c8d8](https://github.com/nanobpm/nano-ide/commit/d27c8d8babd4d58414aa9b476e85bec9f49d8cb4))

## [0.65.0](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-0.64.0...@nanobpm/urban-0.65.0) (2026-08-19)


### Features

* **urban:** bindable `context` resource + binding descriptor ([#309](https://github.com/nanobpm/nano-ide/issues/309)) ([c833a02](https://github.com/nanobpm/nano-ide/commit/c833a02cde3bc7f5302070f83d23ec3f8d941991))

## [0.64.0](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-0.63.1...@nanobpm/urban-0.64.0) (2026-08-19)


### Features

* **urban:** pipeline locus supports a processExplorer link ([#348](https://github.com/nanobpm/nano-ide/issues/348)) ([7f9fe1a](https://github.com/nanobpm/nano-ide/commit/7f9fe1ab8328c02e5e488640f35ed6710cb330ff))

## [0.63.1](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-0.63.0...@nanobpm/urban-0.63.1) (2026-08-19)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @nanobpm/workflow bumped from ^0.8.0 to ^0.9.0

## [0.63.0](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-0.62.0...@nanobpm/urban-0.63.0) (2026-08-19)


### Features

* **urban:** let dataGrid child-grid rows host a detail.form (inline answer/resume) ([#336](https://github.com/nanobpm/nano-ide/issues/336)) ([1abd913](https://github.com/nanobpm/nano-ide/commit/1abd913833c6ffdc779e2fea8490904a6d6a79bf))

## [0.62.0](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-0.61.0...@nanobpm/urban-0.62.0) (2026-08-19)


### Features

* **urban-testkit:** guard the fake against the full EngineClient surface ([#343](https://github.com/nanobpm/nano-ide/issues/343)) ([a2e57e9](https://github.com/nanobpm/nano-ide/commit/a2e57e92ac0db07f670e96ca8966bd6ea2e4342d))

## [0.61.0](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-0.60.0...@nanobpm/urban-0.61.0) (2026-08-19)


### Features

* **urban:** live count badge on nav items (datasource-bound) ([#342](https://github.com/nanobpm/nano-ide/issues/342)) ([ee99d4f](https://github.com/nanobpm/nano-ide/commit/ee99d4fcbcc0d80f98acc393da62b582c44f7edf))

## [0.60.0](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-0.59.0...@nanobpm/urban-0.60.0) (2026-08-19)


### Features

* **urban:** collapsible per-row expansion for dataGrid child grids ([#332](https://github.com/nanobpm/nano-ide/issues/332)) ([#335](https://github.com/nanobpm/nano-ide/issues/335)) ([6b2a37a](https://github.com/nanobpm/nano-ide/commit/6b2a37ac0f6e33269cbf20e9f0604ac2346c668e))

## [0.59.0](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-0.58.0...@nanobpm/urban-0.59.0) (2026-08-19)


### Features

* **urban:** col.format="datetime" — render grid timestamps in the viewer's local time ([#329](https://github.com/nanobpm/nano-ide/issues/329)) ([66bfdb7](https://github.com/nanobpm/nano-ide/commit/66bfdb7acb34f151509334251677bbc1b72246d1))
* **urban:** col.format="datetime" renders grid timestamps in the viewer's local time ([66bfdb7](https://github.com/nanobpm/nano-ide/commit/66bfdb7acb34f151509334251677bbc1b72246d1)), closes [#327](https://github.com/nanobpm/nano-ide/issues/327)

## [0.58.0](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-0.57.0...@nanobpm/urban-0.58.0) (2026-08-18)


### Features

* **urban:** add S2 memory-record schema, provenance/mode model, and conformance corpus ([#311](https://github.com/nanobpm/nano-ide/issues/311)) ([11d90c1](https://github.com/nanobpm/nano-ide/commit/11d90c15a6cf2a42093a7236f32a9baa67f134ec))

## [0.57.0](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-0.56.0...@nanobpm/urban-0.57.0) (2026-08-18)


### Features

* **urban:** scaffold @nanobpm/urban context-layer skeleton (exports, scripts, subdir seams, barrels) ([#306](https://github.com/nanobpm/nano-ide/issues/306)) ([3025ace](https://github.com/nanobpm/nano-ide/commit/3025acedf39eeee6411f5c000b2d02c3a10becd9))

## [0.56.0](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban-0.55.0...@nanobpm/urban-0.56.0) (2026-08-18)


### Features

* **urban:** extract browser runtime from String.raw blob into type-checked source ([#298](https://github.com/nanobpm/nano-ide/issues/298)) ([6800871](https://github.com/nanobpm/nano-ide/commit/6800871fb1fc4a2ff7cc3ac01a7d106d255a2e61))

## [0.55.0](https://github.com/nanobpm/nano-ide/compare/@nanobpm/urban@0.54.0...@nanobpm/urban-0.55.0) (2026-08-17)


### Miscellaneous Chores

* **urban:** trigger release for openUserTasks accessor ([#283](https://github.com/nanobpm/nano-ide/issues/283)) ([#285](https://github.com/nanobpm/nano-ide/issues/285)) ([0416c85](https://github.com/nanobpm/nano-ide/commit/0416c8500e7e3f16a9d4d4a9746f8fd739aa7882))
