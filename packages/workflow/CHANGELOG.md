# Changelog

## [0.20.1](https://github.com/nanobpm/nano-ide/compare/@nanobpm/workflow-0.20.0...@nanobpm/workflow-0.20.1) (2026-12-19)


### Performance Improvements

* **test:** bound test concurrency, fix build-order failures and document targeted runs ([#731](https://github.com/nanobpm/nano-ide/issues/731)) ([ff497e2](https://github.com/nanobpm/nano-ide/commit/ff497e2573252723c4b0b58c5eac57c8e114d7cd))

## [0.20.0](https://github.com/nanobpm/nano-ide/compare/@nanobpm/workflow-0.19.0...@nanobpm/workflow-0.20.0) (2026-11-15)


### Features

* **workflow:** expose a flow as an MCP tool (exposeAsTool) ([#621](https://github.com/nanobpm/nano-ide/issues/621)) ([330e47a](https://github.com/nanobpm/nano-ide/commit/330e47a15e4b07ba0741431ccdbaa1e9a14c8999))

## [0.19.0](https://github.com/nanobpm/nano-ide/compare/@nanobpm/workflow-0.18.0...@nanobpm/workflow-0.19.0) (2026-11-11)


### Features

* **workflow:** name forEach sub-processes; lay out embedded sub-processes expanded ([#615](https://github.com/nanobpm/nano-ide/issues/615)) ([47b904b](https://github.com/nanobpm/nano-ide/commit/47b904b64591facd466404c2015f28200382f5cf))

## [0.18.0](https://github.com/nanobpm/nano-ide/compare/@nanobpm/workflow-0.17.0...@nanobpm/workflow-0.18.0) (2026-11-10)


### Features

* **workflow:** w.end() — end a path early, or the whole instance with { terminate: true } ([#612](https://github.com/nanobpm/nano-ide/issues/612)) ([78fca2f](https://github.com/nanobpm/nano-ide/commit/78fca2feb07d53929a456dfb2386a543d931a69c))

## [0.17.0](https://github.com/nanobpm/nano-ide/compare/@nanobpm/workflow-0.16.0...@nanobpm/workflow-0.17.0) (2026-11-10)


### Features

* **workflow:** flow input — the Start contract's envelope on the start event, flow.input, validateEnvelope ([#610](https://github.com/nanobpm/nano-ide/issues/610)) ([cf5f381](https://github.com/nanobpm/nano-ide/commit/cf5f381c7083481c4103fc8338a14aee7d2af16e))

## [0.16.0](https://github.com/nanobpm/nano-ide/compare/@nanobpm/workflow-0.15.1...@nanobpm/workflow-0.16.0) (2026-11-03)


### Features

* **urban:** job lock timeout (timeoutMs) for manifest, connector, and code-first workers ([#600](https://github.com/nanobpm/nano-ide/issues/600)) ([4184f33](https://github.com/nanobpm/nano-ide/commit/4184f3351a435d85c4fa981becc8961af9fcc8b1))

## [0.15.1](https://github.com/nanobpm/nano-ide/compare/@nanobpm/workflow-0.15.0...@nanobpm/workflow-0.15.1) (2026-11-03)


### Bug Fixes

* **urban:** never scaffold worker stubs for inline-handled w.run steps ([#599](https://github.com/nanobpm/nano-ide/issues/599)) ([b946a1a](https://github.com/nanobpm/nano-ide/commit/b946a1a774382e072dabec00bd7b7d8b6f0183d2))
* **workflow:** emit zeebe:agentDefinition marker on agent tasks ([#598](https://github.com/nanobpm/nano-ide/issues/598)) ([6a2e2cf](https://github.com/nanobpm/nano-ide/commit/6a2e2cf8087a31ba3de51eb493cfaee31586a8d0))

## [0.15.0](https://github.com/nanobpm/nano-ide/compare/@nanobpm/workflow-0.14.0...@nanobpm/workflow-0.15.0) (2026-10-04)


### Features

* **urban:** engineClient searches process instances by processDefinitionId and createInstance returns definition key/id/version ([#584](https://github.com/nanobpm/nano-ide/issues/584)) ([92c8cef](https://github.com/nanobpm/nano-ide/commit/92c8cef248ff9fc859468bdd84e50b1b0e202347))


### Bug Fixes

* **workflow:** live deploySmoke tests never started the gateway ([92c8cef](https://github.com/nanobpm/nano-ide/commit/92c8cef248ff9fc859468bdd84e50b1b0e202347))

## [0.14.0](https://github.com/nanobpm/nano-ide/compare/@nanobpm/workflow-0.13.1...@nanobpm/workflow-0.14.0) (2026-08-21)


### Features

* **workflow:** fireAndForget boundary body (non-converging onTimeout escape) ([#426](https://github.com/nanobpm/nano-ide/issues/426)) ([d319970](https://github.com/nanobpm/nano-ide/commit/d319970d595e8bdebd8e61fd2538c19968c51bc7))

## [0.13.1](https://github.com/nanobpm/nano-ide/compare/@nanobpm/workflow-0.13.0...@nanobpm/workflow-0.13.1) (2026-08-20)


### Bug Fixes

* **workflow:** make job-worker adapter start() null-safe against nano-sdk self-start ([#417](https://github.com/nanobpm/nano-ide/issues/417)) ([a1c7c07](https://github.com/nanobpm/nano-ide/commit/a1c7c07210cc0fd49dadc2cfd6ee35a96ccc946d))

## [0.13.0](https://github.com/nanobpm/nano-ide/compare/@nanobpm/workflow-0.12.0...@nanobpm/workflow-0.13.0) (2026-08-20)


### Features

* **workflow:** support a general service-task ioMapping in defineFlow (task/run io) ([#406](https://github.com/nanobpm/nano-ide/issues/406)) ([9e92165](https://github.com/nanobpm/nano-ide/commit/9e9216542a16c77bc49fea4e8a0ef1620825eabc))
* **workflow:** support a general service-task ioMapping on task/run ([9e92165](https://github.com/nanobpm/nano-ide/commit/9e9216542a16c77bc49fea4e8a0ef1620825eabc)), closes [#405](https://github.com/nanobpm/nano-ide/issues/405)

## [0.12.0](https://github.com/nanobpm/nano-ide/compare/@nanobpm/workflow-0.11.0...@nanobpm/workflow-0.12.0) (2026-08-19)


### Features

* **workflow:** w.human user-task builder (S3, epic [#314](https://github.com/nanobpm/nano-ide/issues/314)) ([#354](https://github.com/nanobpm/nano-ide/issues/354)) ([07fcbcc](https://github.com/nanobpm/nano-ide/commit/07fcbccf1bc28d3cfba6a1b0df768a56f6992606))

## [0.11.0](https://github.com/nanobpm/nano-ide/compare/@nanobpm/workflow-0.10.0...@nanobpm/workflow-0.11.0) (2026-08-19)


### Features

* **workflow:** defineFlow activity boundary timer — .boundary({ timer, interrupting, onTimeout }) ([#317](https://github.com/nanobpm/nano-ide/issues/317)) ([#353](https://github.com/nanobpm/nano-ide/issues/353)) ([3038b5e](https://github.com/nanobpm/nano-ide/commit/3038b5eb68cb8f95790402f1f3d9692f06c652ce))

## [0.10.0](https://github.com/nanobpm/nano-ide/compare/@nanobpm/workflow-0.9.0...@nanobpm/workflow-0.10.0) (2026-08-19)


### Features

* **workflow:** add w.race event-based gateway builder ([#352](https://github.com/nanobpm/nano-ide/issues/352)) ([4830304](https://github.com/nanobpm/nano-ide/commit/4830304a9a55972ab93f00491bc3789aa191e091))

## [0.9.0](https://github.com/nanobpm/nano-ide/compare/@nanobpm/workflow@0.8.2...@nanobpm/workflow-0.9.0) (2026-08-19)


### Features

* **workflow:** defineFlow parity harness + builder-extension seam + nwf goldens ([#330](https://github.com/nanobpm/nano-ide/issues/330)) ([0abe9f0](https://github.com/nanobpm/nano-ide/commit/0abe9f03a63b0704629aadd21d45a69747fccf84))
