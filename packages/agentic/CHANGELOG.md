# Changelog

## [0.16.2](https://github.com/nanobpm/nano-ide/compare/@nanobpm/agentic-0.16.1...@nanobpm/agentic-0.16.2) (2026-12-19)


### Performance Improvements

* **test:** bound test concurrency, fix build-order failures and document targeted runs ([#731](https://github.com/nanobpm/nano-ide/issues/731)) ([ff497e2](https://github.com/nanobpm/nano-ide/commit/ff497e2573252723c4b0b58c5eac57c8e114d7cd))

## [0.16.1](https://github.com/nanobpm/nano-ide/compare/@nanobpm/agentic-0.16.0...@nanobpm/agentic-0.16.1) (2026-12-13)


### Bug Fixes

* **agentic:** redact secrets on transcript append + enforce ephemeral retention ([#684](https://github.com/nanobpm/nano-ide/issues/684)) ([a56a939](https://github.com/nanobpm/nano-ide/commit/a56a93943799541d8a5c63cb556a7d2e33d300af))

## [0.16.0](https://github.com/nanobpm/nano-ide/compare/@nanobpm/agentic-0.15.1...@nanobpm/agentic-0.16.0) (2026-11-09)


### Features

* **agentic:** report ACP usage — token counts from the prompt response, context/cost from usage_update ([#606](https://github.com/nanobpm/nano-ide/issues/606)) ([000cdcf](https://github.com/nanobpm/nano-ide/commit/000cdcf9cc84b2a5ddfb52f9104c417b8f7cecbb))

## [0.15.1](https://github.com/nanobpm/nano-ide/compare/@nanobpm/agentic-0.15.0...@nanobpm/agentic-0.15.1) (2026-11-09)


### Bug Fixes

* **agentic:** keep final arguments for ACP tool calls announced pending ([#607](https://github.com/nanobpm/nano-ide/issues/607)) ([71bd70d](https://github.com/nanobpm/nano-ide/commit/71bd70db950ab31fb4ca90456d3e21dacbe2f25e))

## [0.15.0](https://github.com/nanobpm/nano-ide/compare/@nanobpm/agentic-0.14.0...@nanobpm/agentic-0.15.0) (2026-10-01)


### Features

* **agentic:** add attachPresenceFamily onRegistered hook; refresh protocol docs to current state ([#577](https://github.com/nanobpm/nano-ide/issues/577)) ([361d8a0](https://github.com/nanobpm/nano-ide/commit/361d8a02c0979c8a18a59e581da8d24b9363f574))

## [0.14.0](https://github.com/nanobpm/nano-ide/compare/@nanobpm/agentic-0.13.0...@nanobpm/agentic-0.14.0) (2026-09-08)


### Features

* **agentic:** derive ordered display blocks from streaming message deltas ([#567](https://github.com/nanobpm/nano-ide/issues/567)) ([f64f1ba](https://github.com/nanobpm/nano-ide/commit/f64f1ba55dd9f541420474e523bc29aea209ba2e))

## [0.13.0](https://github.com/nanobpm/nano-ide/compare/@nanobpm/agentic-0.12.0...@nanobpm/agentic-0.13.0) (2026-09-04)


### Features

* **agentic:** add parseStreamId (inverse of composeStreamId) ([#558](https://github.com/nanobpm/nano-ide/issues/558)) ([9ad416c](https://github.com/nanobpm/nano-ide/commit/9ad416c08b3a2546f0e576a22f4224dea0ff19ed))

## [0.12.0](https://github.com/nanobpm/nano-ide/compare/@nanobpm/agentic-0.11.0...@nanobpm/agentic-0.12.0) (2026-09-03)


### Features

* **agentic:** client-side ownership-frame emit client + multiplexed multi-instance host connection (Closes [#545](https://github.com/nanobpm/nano-ide/issues/545)) ([#546](https://github.com/nanobpm/nano-ide/issues/546)) ([254fe16](https://github.com/nanobpm/nano-ide/commit/254fe1638f5e03662ed78b33b214075177d0e8c4))

## [0.11.0](https://github.com/nanobpm/nano-ide/compare/@nanobpm/agentic-0.10.0...@nanobpm/agentic-0.11.0) (2026-09-02)


### Features

* **agentic:** add claim/release ownership frames + multi-instance-per-connection presence ([b382692](https://github.com/nanobpm/nano-ide/commit/b3826926abb5cbebada6fc30a4a094b5ba1c4e18)), closes [#542](https://github.com/nanobpm/nano-ide/issues/542)
* **agentic:** claim/release ownership frames + multi-instance-per-connection presence ([#543](https://github.com/nanobpm/nano-ide/issues/543)) ([b382692](https://github.com/nanobpm/nano-ide/commit/b3826926abb5cbebada6fc30a4a094b5ba1c4e18))

## [0.10.0](https://github.com/nanobpm/nano-ide/compare/@nanobpm/agentic-0.9.0...@nanobpm/agentic-0.10.0) (2026-08-31)


### Features

* **agentic:** canonical ACP→transcript-envelope bridge + published conformance vector ([#535](https://github.com/nanobpm/nano-ide/issues/535)) ([3512191](https://github.com/nanobpm/nano-ide/commit/35121917ec22796f8280ea6f4417e8dd6b36d39f))

## [0.9.0](https://github.com/nanobpm/nano-ide/compare/@nanobpm/agentic-0.8.0...@nanobpm/agentic-0.9.0) (2026-08-29)


### Features

* **agentic/transcript:** lift `permission` event kind into the core vocab ([#514](https://github.com/nanobpm/nano-ide/issues/514)) ([#515](https://github.com/nanobpm/nano-ide/issues/515)) ([ae5c5db](https://github.com/nanobpm/nano-ide/commit/ae5c5db021eeb73423ebaf92339ebec59a56607b))

## [0.8.0](https://github.com/nanobpm/nano-ide/compare/@nanobpm/agentic-0.7.0...@nanobpm/agentic-0.8.0) (2026-08-26)


### Features

* **agentic:** structured-stream drill-in in the cockpit terminal ([#486](https://github.com/nanobpm/nano-ide/issues/486)) ([7198b29](https://github.com/nanobpm/nano-ide/commit/7198b294d21281569540a1bcd807a14f143f3e20))

## [0.7.0](https://github.com/nanobpm/nano-ide/compare/@nanobpm/agentic-0.6.0...@nanobpm/agentic-0.7.0) (2026-08-26)


### Features

* **agentic:** lift transcript event vocabulary into @nanobpm/agentic/transcript ([#482](https://github.com/nanobpm/nano-ide/issues/482)) ([c0c616d](https://github.com/nanobpm/nano-ide/commit/c0c616df99acf05e81797a65722614bbca437799))

## [0.6.0](https://github.com/nanobpm/nano-ide/compare/@nanobpm/agentic-0.5.0...@nanobpm/agentic-0.6.0) (2026-08-26)


### Features

* **protocol:** typed inbound control vocabulary for relay steer-in (prompt/cancel/permission) ([#481](https://github.com/nanobpm/nano-ide/issues/481)) ([b513923](https://github.com/nanobpm/nano-ide/commit/b5139231a65607da767a72e59fa7af41118fd09c))

## [0.5.0](https://github.com/nanobpm/nano-ide/compare/@nanobpm/agentic-0.4.0...@nanobpm/agentic-0.5.0) (2026-08-25)


### Features

* **agentic:** turn-structured transcript view (Camunda AgentHistory parity) ([#476](https://github.com/nanobpm/nano-ide/issues/476)) ([73bf2a8](https://github.com/nanobpm/nano-ide/commit/73bf2a8e035d2f67056b0cb9c71a1957d13b9f7a))

## [0.4.0](https://github.com/nanobpm/nano-ide/compare/@nanobpm/agentic-0.3.0...@nanobpm/agentic-0.4.0) (2026-08-19)


### Features

* **agentic:** stream-json/native normalizer backend (ADR 0062 slice 3) ([#382](https://github.com/nanobpm/nano-ide/issues/382)) ([e727378](https://github.com/nanobpm/nano-ide/commit/e72737817039aa81d9d4bd262cd1d24ea91afd67))

## [0.3.0](https://github.com/nanobpm/nano-ide/compare/@nanobpm/agentic-0.2.0...@nanobpm/agentic-0.3.0) (2026-08-19)


### Features

* **agentic:** add ACP ingestion backend for the session contract (ADR 0062 slice 2) ([#385](https://github.com/nanobpm/nano-ide/issues/385)) ([e749d61](https://github.com/nanobpm/nano-ide/commit/e749d612106b21c55f4ffdaf21d2c5f28caa89dc))

## [0.2.0](https://github.com/nanobpm/nano-ide/compare/@nanobpm/agentic-0.1.1...@nanobpm/agentic-0.2.0) (2026-08-19)


### Features

* **agentic:** add @nanobpm/agentic/session contract + authoritative session log ([#374](https://github.com/nanobpm/nano-ide/issues/374)) ([0ede59d](https://github.com/nanobpm/nano-ide/commit/0ede59dbc72436044b8ea7a8c18281360cb03855))

## [0.1.1](https://github.com/nanobpm/nano-ide/compare/@nanobpm/agentic-0.1.0...@nanobpm/agentic-0.1.1) (2026-08-19)


### Bug Fixes

* **agentic:** classify agentic tasks by the linkName="prompt" signal, not token grammar ([#370](https://github.com/nanobpm/nano-ide/issues/370)) ([64a2f92](https://github.com/nanobpm/nano-ide/commit/64a2f925fedb0a333741ad52c16bc15241a0567a))
