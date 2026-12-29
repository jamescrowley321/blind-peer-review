# Changelog

All notable changes to this project are documented here. Format loosely follows
[Keep a Changelog](https://keepachangelog.com); this project uses semantic
version tags (`v1`, `v1.0.0`, …), and consumers pin `@v1` (it tracks the latest
`v1.x.x`).

Releases are automated with [release-please](https://github.com/googleapis/release-please):
each `## [x.y.z]` section below is drafted from the Conventional Commits since the
previous release and can be curated in the release PR before it is merged. See
[CONTRIBUTING.md](CONTRIBUTING.md#cutting-a-release) for the flow. `[1.4.1]` and
the older sections below it predate the automation and were written by hand.

## [3.18.1](https://github.com/jamescrowley321/blind-peer-review/compare/v3.18.0...v3.18.1) (2026-12-29)


### Bug Fixes

* **check:** match renamed documents, a closed verifier command list, and step 5 parity ([c629e18](https://github.com/jamescrowley321/blind-peer-review/commit/c629e18f1eb5663eb00d4d5bf5e54cef01cdc277)), closes [#303](https://github.com/jamescrowley321/blind-peer-review/issues/303)
* **check:** real-line claim checks, a Codex-readable verifier, and stop on missing trusted files ([7c52022](https://github.com/jamescrowley321/blind-peer-review/commit/7c52022053e4a866a8b7e772475bac77e88df02f))
* **check:** real-line claim checks, a Codex-readable verifier, and stop on missing trusted files ([ad0a224](https://github.com/jamescrowley321/blind-peer-review/commit/ad0a224999bf517f423c02ce13416a7fbbe0f576)), closes [#303](https://github.com/jamescrowley321/blind-peer-review/issues/303) [#309](https://github.com/jamescrowley321/blind-peer-review/issues/309)

## [3.18.0](https://github.com/jamescrowley321/blind-peer-review/compare/v3.17.7...v3.18.0) (2026-12-29)


### Features

* **codex:** in-host MUST FIX second reader for the Codex adapter ([75b9306](https://github.com/jamescrowley321/blind-peer-review/commit/75b9306d009c15e6d048867aae26897756bd5869))
* **codex:** in-host MUST FIX second reader for the Codex adapter ([99262dd](https://github.com/jamescrowley321/blind-peer-review/commit/99262ddc901c3d33c84e34d0ea83268b82cdcb22)), closes [#285](https://github.com/jamescrowley321/blind-peer-review/issues/285)


### Bug Fixes

* **check:** path-neutral verifier persona, and skip the second reader when it is not vendored ([97ef102](https://github.com/jamescrowley321/blind-peer-review/commit/97ef102f90d1f996b4bc855deb758a53afee0dab)), closes [#285](https://github.com/jamescrowley321/blind-peer-review/issues/285)

## [3.17.7](https://github.com/jamescrowley321/blind-peer-review/compare/v3.17.6...v3.17.7) (2026-12-29)


### Bug Fixes

* **codex:** checkable trusted extraction, trusted claim-check paths, and a real manifest test ([dd83391](https://github.com/jamescrowley321/blind-peer-review/commit/dd83391b6a77461c3b7592bc959811a2e6831db9)), closes [#306](https://github.com/jamescrowley321/blind-peer-review/issues/306)
* **codex:** pin trusted helpers from the merge base before running any of them ([5f8eb14](https://github.com/jamescrowley321/blind-peer-review/commit/5f8eb143db197b74ae88ecfc6a48cb5992fbbaa2))

## [3.17.6](https://github.com/jamescrowley321/blind-peer-review/compare/v3.17.5...v3.17.6) (2026-12-29)


### Bug Fixes

* **codex:** a lens floor the branch cannot remove, one default-base order, user-only --mode ([b998318](https://github.com/jamescrowley321/blind-peer-review/commit/b998318646dbad9cb19223dfd78bc425c7313518))
* **codex:** a lens floor the branch cannot remove, one default-base order, user-only --mode ([2984c5e](https://github.com/jamescrowley321/blind-peer-review/commit/2984c5e9ecc0637f51df45b396daeea08bf8bcbf)), closes [#284](https://github.com/jamescrowley321/blind-peer-review/issues/284)
* **codex:** check persona overrides too, fail closed, and load trusted copies from the merge base ([3cf8567](https://github.com/jamescrowley321/blind-peer-review/commit/3cf8567c4f852c9520746f6d93dd3be22eaa2e0d)), closes [#284](https://github.com/jamescrowley321/blind-peer-review/issues/284)

## [3.17.5](https://github.com/jamescrowley321/blind-peer-review/compare/v3.17.4...v3.17.5) (2026-12-29)


### Bug Fixes

* **check:** cap the splitter's numbers and state the readers' output exactly ([28430fe](https://github.com/jamescrowley321/blind-peer-review/commit/28430fe86960b0a0bdd0bb0cf96c324392286211)), closes [#288](https://github.com/jamescrowley321/blind-peer-review/issues/288)
* **check:** state that the claim readers have no way to leak, and mark cut '#' paths ([2e4c7d8](https://github.com/jamescrowley321/blind-peer-review/commit/2e4c7d82425508c3fd205a386e4f0e09b8b5b515))

## [3.17.4](https://github.com/jamescrowley321/blind-peer-review/compare/v3.17.3...v3.17.4) (2026-12-29)


### Bug Fixes

* **check:** exact prior-uses hit lines, a verifier cited flag, and '#' paths ([779f093](https://github.com/jamescrowley321/blind-peer-review/commit/779f0938ce1178f20bca310bcc17fe76d4a09791))
* **check:** exact prior-uses hit lines, a verifier cited flag, and '#' paths ([5fe7fb0](https://github.com/jamescrowley321/blind-peer-review/commit/5fe7fb0eb272f7ebd361424d916534a1cbabf1bf)), closes [#297](https://github.com/jamescrowley321/blind-peer-review/issues/297)
* **check:** scope the hit-line rule to prior uses and classify raw lines ([f9f41b9](https://github.com/jamescrowley321/blind-peer-review/commit/f9f41b9ccea904867b84a6b7b0bcc2eba4b2ee61)), closes [#297](https://github.com/jamescrowley321/blind-peer-review/issues/297)

## [3.17.3](https://github.com/jamescrowley321/blind-peer-review/compare/v3.17.2...v3.17.3) (2026-12-29)


### Bug Fixes

* **check:** build the claim report only from trusted fields ([5e76285](https://github.com/jamescrowley321/blind-peer-review/commit/5e762850f871ea092534ca6c1e765caf5684827d))
* **check:** rebuild the source reference from path and sha, and fix the detail template ([a5abfa4](https://github.com/jamescrowley321/blind-peer-review/commit/a5abfa462b52d342962ec916d8667f6c1d3a18b8)), closes [#290](https://github.com/jamescrowley321/blind-peer-review/issues/290)
* **check:** take the sha from the label's last field and require hex ([3dd8684](https://github.com/jamescrowley321/blind-peer-review/commit/3dd86842a4c7764d8c4912d4f87b583175960db3)), closes [#290](https://github.com/jamescrowley321/blind-peer-review/issues/290)

## [3.17.2](https://github.com/jamescrowley321/blind-peer-review/compare/v3.17.1...v3.17.2) (2026-12-29)


### Bug Fixes

* **check:** enforce shell-safe claim paths in code and report skipped documents ([d7f825e](https://github.com/jamescrowley321/blind-peer-review/commit/d7f825ebc986872d1b3c850d69ca734b6c13296a))
* **check:** enforce shell-safe claim paths in code and report skipped documents ([a77be59](https://github.com/jamescrowley321/blind-peer-review/commit/a77be59a445c334b8ebad2a999a091ca317d9cba)), closes [#290](https://github.com/jamescrowley321/blind-peer-review/issues/290)
* **check:** never downgrade a cited contradiction over a dropped cite ([9468aa0](https://github.com/jamescrowley321/blind-peer-review/commit/9468aa08476c1cd79aace3a56c15b06fc3af8b87)), closes [#290](https://github.com/jamescrowley321/blind-peer-review/issues/290)

## [3.17.1](https://github.com/jamescrowley321/blind-peer-review/compare/v3.17.0...v3.17.1) (2026-12-29)


### Bug Fixes

* **check:** shell-safe claim paths and no statement drift in the claim check ([81b4801](https://github.com/jamescrowley321/blind-peer-review/commit/81b48014f038027d2a3622d41d987d9d2f683675))
* **check:** shell-safe claim paths and no statement drift in the claim check ([bf51e19](https://github.com/jamescrowley321/blind-peer-review/commit/bf51e198e3427be56054fbd02b68fff4d6d491a3)), closes [#290](https://github.com/jamescrowley321/blind-peer-review/issues/290)

## [3.17.0](https://github.com/jamescrowley321/blind-peer-review/compare/v3.16.0...v3.17.0) (2026-12-29)


### Features

* **check:** in-host claim verification with a read-only claim splitter ([306670a](https://github.com/jamescrowley321/blind-peer-review/commit/306670a8e8e8a9a15b3b607cfe67f93fdd19d1eb))
* **check:** in-host claim verification with a read-only claim splitter ([ddc7584](https://github.com/jamescrowley321/blind-peer-review/commit/ddc75846796a1a72660b33fc133946101b593fb2)), closes [#281](https://github.com/jamescrowley321/blind-peer-review/issues/281)

## [3.16.0](https://github.com/jamescrowley321/blind-peer-review/compare/v3.15.0...v3.16.0) (2026-12-28)


### Features

* **codex:** document review mode and source context for the Codex adapter ([b8b37e6](https://github.com/jamescrowley321/blind-peer-review/commit/b8b37e6d2be3ac6ca3f7fe184d057802c6d7a1af))
* **codex:** document review mode and source context for the Codex adapter ([c135220](https://github.com/jamescrowley321/blind-peer-review/commit/c1352202ee810d97567d26fb3beda2e2a873c208))


### Bug Fixes

* **codex:** cite only vendored paths in the adapter ([9d16f99](https://github.com/jamescrowley321/blind-peer-review/commit/9d16f99d8b1b567defd3590c709242a446b7535f))
* **codex:** reuse --base, refuse an empty lens set, check the bundle file ([95dd040](https://github.com/jamescrowley321/blind-peer-review/commit/95dd040cd216c9854da3893a1abccfbc5f782b8d))

## [3.15.0](https://github.com/jamescrowley321/blind-peer-review/compare/v3.14.1...v3.15.0) (2026-12-27)


### Features

* **check:** verify MUST FIX findings in-host with a fresh verifier subagent ([cc33496](https://github.com/jamescrowley321/blind-peer-review/commit/cc33496d401e96a4b9ecee3f30810894920feff9))
* **check:** verify MUST FIX findings in-host with a fresh verifier subagent ([00ccf19](https://github.com/jamescrowley321/blind-peer-review/commit/00ccf19cbbb765da70040dd33a9a57fc23bf9147))

## [3.14.1](https://github.com/jamescrowley321/blind-peer-review/compare/v3.14.0...v3.14.1) (2026-12-27)


### Bug Fixes

* **dispatch:** give every lens the --pr-body description ([2c6684f](https://github.com/jamescrowley321/blind-peer-review/commit/2c6684f461c1ca9df22a7a4cc910a5413de5f07a))
* **dispatch:** give every lens the --pr-body description ([8559341](https://github.com/jamescrowley321/blind-peer-review/commit/855934133d2250e57cf02206e13e8cc779d56c8f)), closes [#271](https://github.com/jamescrowley321/blind-peer-review/issues/271)
* **dispatch:** read --pr-body pipes, refuse its own copy, point host mode at a file ([797ca3a](https://github.com/jamescrowley321/blind-peer-review/commit/797ca3a28ebf5430cae48cd4ac7b72091a6754a5)), closes [#271](https://github.com/jamescrowley321/blind-peer-review/issues/271)

## [3.14.0](https://github.com/jamescrowley321/blind-peer-review/compare/v3.13.0...v3.14.0) (2026-12-27)


### Features

* add advisory-only review mode ([cbff319](https://github.com/jamescrowley321/blind-peer-review/commit/cbff3190c06ab515fa8da2966587c50395ef2330))
* **ci:** fall back along each lens's model chain in CI lens jobs ([0c5cdee](https://github.com/jamescrowley321/blind-peer-review/commit/0c5cdee54d20cbf5990e6241c85eb1f33a06e673))
* **ci:** fall back along each lens's model chain in CI lens jobs ([b61fb1e](https://github.com/jamescrowley321/blind-peer-review/commit/b61fb1ee585fa1a0d271d09234cf1db434f153b8))
* **claims:** claim classification and source-checked verification for document reviews ([6a1c050](https://github.com/jamescrowley321/blind-peer-review/commit/6a1c050b1b3161bcc96fe4deb0459ab230e288f2))
* **claims:** classify document claims and verify them against source context ([63dff93](https://github.com/jamescrowley321/blind-peer-review/commit/63dff933a27137a04781e2362d24c14868e4dbc3))
* **dispatch:** shared concurrency slots for model calls ([a82fd6e](https://github.com/jamescrowley321/blind-peer-review/commit/a82fd6e52c5f5544c1eb0156dfae17dbd87a85e8))
* **dispatch:** shared concurrency slots for model calls ([aad665a](https://github.com/jamescrowley321/blind-peer-review/commit/aad665a88e79216b3005d16159ce5d72ea0d2a28)), closes [#217](https://github.com/jamescrowley321/blind-peer-review/issues/217)
* **document-review:** wire pinned source context into evidence and existing_work ([33d449f](https://github.com/jamescrowley321/blind-peer-review/commit/33d449f808083ac58b6f5e8fd0ea95148bade125))
* **document-review:** wire pinned source context into evidence and existing_work ([78de905](https://github.com/jamescrowley321/blind-peer-review/commit/78de905e1e96b25084c87aa33decb0245f24112e))
* **documents:** add optional offline local evidence package with pinned models ([4a0724e](https://github.com/jamescrowley321/blind-peer-review/commit/4a0724e8278466890bae887a82446b1acfd8a782)), closes [#236](https://github.com/jamescrowley321/blind-peer-review/issues/236)
* **documents:** add the Node bridge to the local evidence pipeline ([8d0c01c](https://github.com/jamescrowley321/blind-peer-review/commit/8d0c01cdcec9473a4729c557188b62e3e80479de)), closes [#236](https://github.com/jamescrowley321/blind-peer-review/issues/236)
* **documents:** document review mode for spec and knowledge-base repos ([f01d66b](https://github.com/jamescrowley321/blind-peer-review/commit/f01d66b5c9388dab0b7b42beb90ffb00417818e3))
* **documents:** document review mode with six document lenses ([cd184bf](https://github.com/jamescrowley321/blind-peer-review/commit/cd184bfd3eb0800882b711d52c26df5950d003ad))
* **documents:** optional local evidence pipeline with pinned Hugging Face models ([d5aef28](https://github.com/jamescrowley321/blind-peer-review/commit/d5aef2831b902b8231bbc172d5db88aa14789836))
* **documents:** pinned source context and existing-work index ([c92f161](https://github.com/jamescrowley321/blind-peer-review/commit/c92f161e1557d482535c8b56f0f4e038b2e8f3ae)), closes [#234](https://github.com/jamescrowley321/blind-peer-review/issues/234)
* **documents:** pinned source context and existing-work index for document reviews ([973bf41](https://github.com/jamescrowley321/blind-peer-review/commit/973bf41615c4e3a0e5c37d4816d8225a1df8b1a1))
* **documents:** share the documents config with [#234](https://github.com/jamescrowley321/blind-peer-review/issues/234) and add a source-context seam ([4116e03](https://github.com/jamescrowley321/blind-peer-review/commit/4116e0340da06d1b07e4268aa49292455f40b6d4))
* **evals:** add review-insights pipeline and first-cycle findings ([8a551d0](https://github.com/jamescrowley321/blind-peer-review/commit/8a551d0f9a418270fc54553d313db2d35783af4b))
* **evals:** add review-insights pipeline and first-cycle findings ([4fecf32](https://github.com/jamescrowley321/blind-peer-review/commit/4fecf3227e4363799cb9e5531899332f990b20ba))
* **local:** isolated pi config for local review runs ([ab11572](https://github.com/jamescrowley321/blind-peer-review/commit/ab1157222972b0f4f1a69354f17f1e604ffb5c8e)), closes [#215](https://github.com/jamescrowley321/blind-peer-review/issues/215)
* **local:** isolated pi config for local review runs ([#228](https://github.com/jamescrowley321/blind-peer-review/issues/228)) ([1bebdc8](https://github.com/jamescrowley321/blind-peer-review/commit/1bebdc8bf34710ef6e3e19962f54de0bf40cde49))
* **local:** user-level routing floors file for local pi reviews ([98e3c08](https://github.com/jamescrowley321/blind-peer-review/commit/98e3c0886ac7d98ca8a08b7eda99c66f553e0330))
* **local:** user-level routing floors file for local pi reviews ([8a9f178](https://github.com/jamescrowley321/blind-peer-review/commit/8a9f1786af6f8b5fbea0e47b7b915c1ebeeb6054)), closes [#238](https://github.com/jamescrowley321/blind-peer-review/issues/238)
* **models:** drop zdr-strict, floor budget with data_collection:deny only ([f322b64](https://github.com/jamescrowley321/blind-peer-review/commit/f322b642f921a65fa2e3ef87b1f10db1cdd03279))
* **models:** named OpenRouter + pi config presets ([7be0723](https://github.com/jamescrowley321/blind-peer-review/commit/7be0723d3997c9575679122f08b0e61e5eef5df2))
* **models:** named OpenRouter + pi config presets ([8a418ab](https://github.com/jamescrowley321/blind-peer-review/commit/8a418abb25f71686a1aa44cb82344bfc6ddf8268))
* **models:** per-lens fallback chain with bounded attempts, and one shared lens-output parser ([54c12da](https://github.com/jamescrowley321/blind-peer-review/commit/54c12da408057422bd0403e4754d5680dac3f9f4))
* **models:** per-lens OpenRouter fallback chain with bounded attempts ([441048a](https://github.com/jamescrowley321/blind-peer-review/commit/441048a1ccf30370a51614400a6cfd5b39798e0e)), closes [#212](https://github.com/jamescrowley321/blind-peer-review/issues/212)
* **models:** quality floors on budget and no price sort in presets ([ef7a845](https://github.com/jamescrowley321/blind-peer-review/commit/ef7a845796d5a16b053f6e0ef6b18a1139f82085))
* opt-in report-only lens reviews (advisory_only) ([4f886de](https://github.com/jamescrowley321/blind-peer-review/commit/4f886de7b8ab9949cce224567b3e64ce0a40bdee))
* **report:** attempt ledger with requested vs served model, latency and cost ([2385b12](https://github.com/jamescrowley321/blind-peer-review/commit/2385b122390427a282221bc401a37e8eb414bd3d))
* **report:** attempt ledger with requested vs served model, latency and cost ([d778d23](https://github.com/jamescrowley321/blind-peer-review/commit/d778d231a32aa57702b70610bfb48add6c12a4d6)), closes [#213](https://github.com/jamescrowley321/blind-peer-review/issues/213)
* **report:** label a verdict that came from a fallback attempt ([9f25b8c](https://github.com/jamescrowley321/blind-peer-review/commit/9f25b8c1500623fc62e85a1bf8d77d0f57680d67))
* **report:** separate reviewer failures from findings ([e6201d1](https://github.com/jamescrowley321/blind-peer-review/commit/e6201d102f0962e4430813d5d5389a5839b6e472))
* **report:** separate reviewer failures from findings ([6bb064c](https://github.com/jamescrowley321/blind-peer-review/commit/6bb064c96d313cd174f8b7e1bdaa270c48af1aa0)), closes [#216](https://github.com/jamescrowley321/blind-peer-review/issues/216)
* require successful probes for bounded review pilots ([6e5e1fb](https://github.com/jamescrowley321/blind-peer-review/commit/6e5e1fb42e93d596c907fa065f138c6f0a5ca838))
* **review:** enforce model-family independence in the runners, lens job and gate ([856673e](https://github.com/jamescrowley321/blind-peer-review/commit/856673e5c01b6cd5557f393f21cf8469e8dfa3dd)), closes [#218](https://github.com/jamescrowley321/blind-peer-review/issues/218)
* **review:** model-family independence between author and reviewers ([de176b7](https://github.com/jamescrowley321/blind-peer-review/commit/de176b7ebaceae96b177900b941640984828f4ec))
* **review:** model-family module for author/reviewer independence ([d473168](https://github.com/jamescrowley321/blind-peer-review/commit/d473168689fd869504f50516dd11d4839a2a64fb)), closes [#218](https://github.com/jamescrowley321/blind-peer-review/issues/218)
* **verify:** verify blocking findings with a second model ([8f91ef4](https://github.com/jamescrowley321/blind-peer-review/commit/8f91ef44d19a52111431a2d3447f308bfd346ba1))
* **verify:** verify blocking findings with a second model ([f1a9bf7](https://github.com/jamescrowley321/blind-peer-review/commit/f1a9bf749fd8600b83328ac3d1ab31c9153a0e0e)), closes [#220](https://github.com/jamescrowley321/blind-peer-review/issues/220)


### Bug Fixes

* apply routing guardrails to provider probes ([7267082](https://github.com/jamescrowley321/blind-peer-review/commit/72670824eb0beb710ef45b2095ceb9fb83c57ca5))
* **chain:** fallback-chain follow-ups (out-of-diff severity, fallback labels, [#254](https://github.com/jamescrowley321/blind-peer-review/issues/254), [#252](https://github.com/jamescrowley321/blind-peer-review/issues/252) review) ([25bb734](https://github.com/jamescrowley321/blind-peer-review/commit/25bb7341f4a1c0e8be7738ab6aeafdcabf2807c8))
* **chain:** keep out-of-diff findings at their severity, marked [UNVERIFIED LOCATION] ([da45980](https://github.com/jamescrowley321/blind-peer-review/commit/da459805a159ec37f89b13ae4efe6fcc3bfebe1a)), closes [#254](https://github.com/jamescrowley321/blind-peer-review/issues/254)
* **chain:** mark an unverified location once, warn on unchecked win32 floors, drop the 1/ 2/ prefixes ([e241b8f](https://github.com/jamescrowley321/blind-peer-review/commit/e241b8f5625f4d9e95d03aabb12095b9e4578148))
* **chain:** mark carried findings by position, and stop advising a re-run for an unrecorded attempt ([36b286d](https://github.com/jamescrowley321/blind-peer-review/commit/36b286d204afecd1598207ba68afafa24dd7763b))
* **chain:** never lose a valid MUST FIX to a later attempt ([40c5350](https://github.com/jamescrowley321/blind-peer-review/commit/40c5350ed2324e884af7d93d6fa4fbfff60cb4d8))
* **chain:** normalise finding locations before judging them against the diff ([9177d54](https://github.com/jamescrowley321/blind-peer-review/commit/9177d54454a1080ce983ef2a7f0be38f581c76a1)), closes [#254](https://github.com/jamescrowley321/blind-peer-review/issues/254)
* **chain:** post a repeated carried MUST FIX once, credit a carried BLOCK, refuse the win32 floors file by default ([cc6da92](https://github.com/jamescrowley321/blind-peer-review/commit/cc6da9262afd28909419bf0f4d1ec3e35c9774a5))
* **chain:** track an already-marked location by provenance, not by the model's text ([db16cb0](https://github.com/jamescrowley321/blind-peer-review/commit/db16cb0c26aff9a9df9906ca54ed5d3661d3f276))
* **ci:** absolute script grants, pinned git config, refuse a stale reviewer config ([5edaf4a](https://github.com/jamescrowley321/blind-peer-review/commit/5edaf4a3d3f45d331c689d17624a074efaa6467d))
* **ci:** cover the OIDC request token and scope the [@claude](https://github.com/claude) session's writes ([fd7439c](https://github.com/jamescrowley321/blind-peer-review/commit/fd7439c717bbdfd58663b83f495d76a7e457f245))
* **ci:** cover the OIDC request token and scope the [@claude](https://github.com/claude) session's writes ([9bc0877](https://github.com/jamescrowley321/blind-peer-review/commit/9bc0877e54441956808e55928bbf242c0bcbbdf4)), closes [#253](https://github.com/jamescrowley321/blind-peer-review/issues/253)
* **ci:** deliver [@claude](https://github.com/claude) review mentions and install the Bash sandbox ([cc921eb](https://github.com/jamescrowley321/blind-peer-review/commit/cc921ebeceaadec53cb79f7f8b5834408d4d792c)), closes [#253](https://github.com/jamescrowley321/blind-peer-review/issues/253)
* **ci:** enforce base-branch lenses for subagents and close remaining [#189](https://github.com/jamescrowley321/blind-peer-review/issues/189) escapes ([49ceeed](https://github.com/jamescrowley321/blind-peer-review/commit/49ceeedc0acd733b452cad62769e5b0a522aaeaa))
* **ci:** exclude the sandbox's mount points and make the sandbox mandatory ([256231e](https://github.com/jamescrowley321/blind-peer-review/commit/256231ea249bd7e563ecaa9b4fbb42de9cb909b1))
* **ci:** gate every validate step on its provider check, reject require_successful_probe typos, clear findings per attempt ([aa0bdd1](https://github.com/jamescrowley321/blind-peer-review/commit/aa0bdd111112de3906ea47dbed3eb1a744f34f82)), closes [#254](https://github.com/jamescrowley321/blind-peer-review/issues/254)
* **ci:** keep model text out of workflow commands; start each chain clean ([2dd64b6](https://github.com/jamescrowley321/blind-peer-review/commit/2dd64b6cbff9f781ae0f28702484e79925232bbc))
* **ci:** lock the review tooling before the Claude session starts ([53cffe8](https://github.com/jamescrowley321/blind-peer-review/commit/53cffe8e5aa910647728c224dbc6383b8badce33))
* **ci:** lock the review tooling before the Claude session starts ([bbb8556](https://github.com/jamescrowley321/blind-peer-review/commit/bbb85567eb173c2554fa3c4d47b4edcb20a425e5)), closes [#189](https://github.com/jamescrowley321/blind-peer-review/issues/189)
* **ci:** narrow the sandbox comments and exclude .claude settings as a precaution ([827495d](https://github.com/jamescrowley321/blind-peer-review/commit/827495d926e9c7ffe5401c2eb22eeb7efb9ba432))
* **ci:** post [@claude](https://github.com/claude) reviews from a fixed file and read lenses from the base branch ([e04c9aa](https://github.com/jamescrowley321/blind-peer-review/commit/e04c9aa924b52d211e5d9d3c21e6a9fdc818131e))
* **ci:** post [@claude](https://github.com/claude) reviews from a fixed file and read lenses from the base branch ([0b44b3f](https://github.com/jamescrowley321/blind-peer-review/commit/0b44b3f165a0abf524365cf264ee6abb5a13fb3c))
* **ci:** post a carried BLOCK when PR files are unreadable; 404 advice ([d91fb4a](https://github.com/jamescrowley321/blind-peer-review/commit/d91fb4a1d1629d1d825a6c2fa944748d9a35e520))
* **ci:** refuse a mention review whose checkout moved past the staged head ([91020b6](https://github.com/jamescrowley321/blind-peer-review/commit/91020b650c3af984d004e2d13129037c9ce12111)), closes [#253](https://github.com/jamescrowley321/blind-peer-review/issues/253)
* **ci:** refuse every symlink in the reviewed trees and close round-2 review gaps ([76ce9a0](https://github.com/jamescrowley321/blind-peer-review/commit/76ce9a010445fa357cd9052fe0bf18528cc46e5b))
* **ci:** set the local evidence model home in a step, not job env ([da6780e](https://github.com/jamescrowley321/blind-peer-review/commit/da6780e5c533d92be16ed9d2133ed063bc0eeeb3)), closes [#236](https://github.com/jamescrowley321/blind-peer-review/issues/236)
* **ci:** strip whitespace from both sides of the credential scan ([5077d3b](https://github.com/jamescrowley321/blind-peer-review/commit/5077d3bf62874a84cfd355d5866d639dbe20d4c7)), closes [#253](https://github.com/jamescrowley321/blind-peer-review/issues/253)
* **dispatch:** escalate timeouts to SIGKILL; no report for an aborted run ([23e346c](https://github.com/jamescrowley321/blind-peer-review/commit/23e346c705471369390104aac350c0a68c773bd4))
* **dispatch:** keep codex's last-message dir out of the reviewed repo ([c9ec1aa](https://github.com/jamescrowley321/blind-peer-review/commit/c9ec1aa24df97546bcf60e07083abb20a44edb10))
* **dispatch:** stop reviewer processes on signals and on exit ([e823102](https://github.com/jamescrowley321/blind-peer-review/commit/e8231027792e6ccabb5def595ec531d53d712bcc))
* **dispatch:** stop reviewer processes on signals and on exit ([3c7f184](https://github.com/jamescrowley321/blind-peer-review/commit/3c7f184795f7666c0e7986f99b54c0fa8f8fbece))
* **document-review:** address review of [#261](https://github.com/jamescrowley321/blind-peer-review/issues/261) ([9c0ab35](https://github.com/jamescrowley321/blind-peer-review/commit/9c0ab3581c6db668c790649c4eaf2378c3320a78))
* **document-review:** harden source-context output and diff headers ([03b0598](https://github.com/jamescrowley321/blind-peer-review/commit/03b0598821bfab98724808f97e04fe5a0da5b44a))
* **documents:** accept document-review-mode keys in the documents config ([950ba30](https://github.com/jamescrowley321/blind-peer-review/commit/950ba30fb937d0d41c531544ecdcea454a5b3ea1)), closes [#234](https://github.com/jamescrowley321/blind-peer-review/issues/234)
* **documents:** address source-context review findings ([34193f5](https://github.com/jamescrowley321/blind-peer-review/commit/34193f57325d0b9145761759d5485da01db892cc)), closes [#234](https://github.com/jamescrowley321/blind-peer-review/issues/234)
* **documents:** bridge kills children with the parent and never rejects on bad payloads ([9172227](https://github.com/jamescrowley321/blind-peer-review/commit/91722272eb9f3ce09db1470d1e1e6a09c2c0c775)), closes [#236](https://github.com/jamescrowley321/blind-peer-review/issues/236)
* **documents:** escape every regex metacharacter in globs; setext in list items ([8cd6dde](https://github.com/jamescrowley321/blind-peer-review/commit/8cd6dde7b3ca13f0ef320c2bbe49fa8d72e31c61))
* **documents:** harden fences and bound quoted lists in source context ([a8be9c7](https://github.com/jamescrowley321/blind-peer-review/commit/a8be9c703e604b9c737765a651472d2472a75d88)), closes [#234](https://github.com/jamescrowley321/blind-peer-review/issues/234)
* **documents:** harden local evidence loading, inputs and errors after review ([e54d540](https://github.com/jamescrowley321/blind-peer-review/commit/e54d540d09982f714e65f5222c16ccf2d40f6501)), closes [#236](https://github.com/jamescrowley321/blind-peer-review/issues/236)
* **evals:** address code-scanning and review findings in review-insights ([2156c1d](https://github.com/jamescrowley321/blind-peer-review/commit/2156c1d483d416ca56ee0d606e609f88e402d45f))
* **evals:** close the [#210](https://github.com/jamescrowley321/blind-peer-review/issues/210) review-insights follow-ups ([4963732](https://github.com/jamescrowley321/blind-peer-review/commit/4963732bfd0d2684b76b572bf29fd24cc7264cb7)), closes [#246](https://github.com/jamescrowley321/blind-peer-review/issues/246)
* **evals:** harden review-insights classify, outcomes and config checks ([b4939b4](https://github.com/jamescrowley321/blind-peer-review/commit/b4939b4a2eea7257ca29c3154657bc48b29e6fa5))
* **evals:** review-insights follow-ups from the [#210](https://github.com/jamescrowley321/blind-peer-review/issues/210) review ([85202a0](https://github.com/jamescrowley321/blind-peer-review/commit/85202a01e44aabdf13298a76d84a60024e77a4ff))
* **evals:** take the ingest run id from below the ingest root ([210ee22](https://github.com/jamescrowley321/blind-peer-review/commit/210ee221378c6e4ecc9c2d13c81e4e0c6e8ddefa))
* **evals:** take the ingest run id from below the ingest root ([07910fc](https://github.com/jamescrowley321/blind-peer-review/commit/07910fc34e368e68837b21ecad3b8fe54b3cb22f)), closes [#142](https://github.com/jamescrowley321/blind-peer-review/issues/142)
* **example:** backstop the gate on adjudication; no Dependabot exemption on edits ([ed093e5](https://github.com/jamescrowley321/blind-peer-review/commit/ed093e59ededd8feae833a3da991a7cd0595b376))
* **example:** fail the gate on drafts, exempt only Dependabot-triggered runs ([844f56b](https://github.com/jamescrowley321/blind-peer-review/commit/844f56b546e326aef4964d871ae7c8b9c31748a0))
* **example:** run the draft step in a cancelled run; test the no-retry docs ([e10ef3f](https://github.com/jamescrowley321/blind-peer-review/commit/e10ef3f30454b4f510afc7a17d2cdbb61be2b0ae))
* **example:** skip drafts, detect Dependabot by author, explain the gate ([d0d3e0d](https://github.com/jamescrowley321/blind-peer-review/commit/d0d3e0dd148a78931aa336a6dc61868d14fed060))
* **example:** skip drafts, detect Dependabot by author, explain the gate ([9aae45d](https://github.com/jamescrowley321/blind-peer-review/commit/9aae45d9b1f64efab6b41c7b733273f5cb2df6ac)), closes [#179](https://github.com/jamescrowley321/blind-peer-review/issues/179)
* **example:** test "same repository" by name, not head.repo.fork ([bcddae3](https://github.com/jamescrowley321/blind-peer-review/commit/bcddae3bb97181a1f66a5903c0306c169cb75078))
* **example:** test "same repository" by name, not head.repo.fork ([ef048e2](https://github.com/jamescrowley321/blind-peer-review/commit/ef048e27da3d0847ef25b33155b5236352aee5d9)), closes [#178](https://github.com/jamescrowley321/blind-peer-review/issues/178)
* **failure:** classify from stderr and structured exit fields ([d538e27](https://github.com/jamescrowley321/blind-peer-review/commit/d538e279f7e04e311c8529063142f8042feabb37))
* **family:** report every scan cut and trim id punctuation by loop ([1d26692](https://github.com/jamescrowley321/blind-peer-review/commit/1d2669213ab7f125f27055405460f768f848dd9e)), closes [#218](https://github.com/jamescrowley321/blind-peer-review/issues/218)
* **floors:** close the user-file gaps from review ([48350d6](https://github.com/jamescrowley321/blind-peer-review/commit/48350d6d63d3add4115adfdb6c3b1ee353496ad3))
* **floors:** warn on an unused user floors file, skip POSIX mode checks on win32, reject an invalid MODELS_CONFIG ([519ee56](https://github.com/jamescrowley321/blind-peer-review/commit/519ee56dd5a0ecd236f810e660481ea743e186c1)), closes [#254](https://github.com/jamescrowley321/blind-peer-review/issues/254)
* **floors:** warn only for world-writable parents of the user floors file ([d856374](https://github.com/jamescrowley321/blind-peer-review/commit/d8563748a5acf6b697ab08d21ed29df846684e80))
* **gate:** fail closed on MUST FIX in advisory reviews ([84efa7b](https://github.com/jamescrowley321/blind-peer-review/commit/84efa7bcea649785b7cc396e82a971194607f359))
* **gate:** say advisory MUST FIX has no dismissal override ([87c003c](https://github.com/jamescrowley321/blind-peer-review/commit/87c003c9565a3711ffd1a08ec02f99288fe6117a))
* **ledger:** isolate pi sessions per lens and harden the ledger ([90d0728](https://github.com/jamescrowley321/blind-peer-review/commit/90d0728ab5788ed8b95b01476d7174595c7fa47b))
* **local-evidence:** address [#250](https://github.com/jamescrowley321/blind-peer-review/issues/250) review: symlinked dirs, unlistable dirs, status, token-shaped ids ([3a52b7d](https://github.com/jamescrowley321/blind-peer-review/commit/3a52b7d55ef8d56015a290da03ed0b314749d6a7)), closes [#245](https://github.com/jamescrowley321/blind-peer-review/issues/245)
* **local-evidence:** block every DNS resolver call and UDP datagrams offline ([eb38b49](https://github.com/jamescrowley321/blind-peer-review/commit/eb38b4991628ca400d411a18d23214539de3532a)), closes [#245](https://github.com/jamescrowley321/blind-peer-review/issues/245)
* **local-evidence:** degrade unreadable models to models_missing and refuse unlisted files ([6435db3](https://github.com/jamescrowley321/blind-peer-review/commit/6435db3a54c833393d2bf4fd2157df0d17b713af)), closes [#245](https://github.com/jamescrowley321/blind-peer-review/issues/245)
* **local-evidence:** follow-ups from the [#242](https://github.com/jamescrowley321/blind-peer-review/issues/242) review ([dcffcc2](https://github.com/jamescrowley321/blind-peer-review/commit/dcffcc2a46073ba63cf3a579e5c55d91b2fce7e0))
* **local-evidence:** report evidence_span in UTF-16 code units to JavaScript ([e876eff](https://github.com/jamescrowley321/blind-peer-review/commit/e876eff03bdf05a681b1f708d8e5d07bc956c5d8)), closes [#245](https://github.com/jamescrowley321/blind-peer-review/issues/245)
* **local:** check the routing floor for every model a lens runs ([6f7b7be](https://github.com/jamescrowley321/blind-peer-review/commit/6f7b7becc86fdf9ee966d52a81c0e5a4b3755e95))
* **local:** classify an output overflow before the exit status ([6461eef](https://github.com/jamescrowley321/blind-peer-review/commit/6461eefa8079482cb216e089f0c0e6de4d1d63f0))
* **local:** fail closed on unpinned floored pi runs and isolate run-local's pi ([be859d0](https://github.com/jamescrowley321/blind-peer-review/commit/be859d0fb1e0afc58f46c33255b86a19cd67bacd))
* **local:** read lens output with one shared parser that accepts prose around one fenced block ([435b080](https://github.com/jamescrowley321/blind-peer-review/commit/435b080b43672b782db7fa001d2f7af3f645950d)), closes [#230](https://github.com/jamescrowley321/blind-peer-review/issues/230)
* **post:** keep inline comments when a location could not be checked ([f8d8066](https://github.com/jamescrowley321/blind-peer-review/commit/f8d8066dc5f2562ffe8a165233d1dbbc846d344a))
* **post:** label unverified repository locations ([5f2fb89](https://github.com/jamescrowley321/blind-peer-review/commit/5f2fb89927e8402a3b6216c4e5a32e23008d02be))
* **post:** mark unverified finding locations without changing severity ([bfde782](https://github.com/jamescrowley321/blind-peer-review/commit/bfde7825b2c0d034ac07672de61a91564634dc2b))
* **presets:** close review gaps in evidence, lens mode and run-local ([32ec2a0](https://github.com/jamescrowley321/blind-peer-review/commit/32ec2a0bd4d879564cb57bb7e8eb478c9ab28ea8))
* **probe:** read the preset-resolved models_config, like the lens ([d1781a5](https://github.com/jamescrowley321/blind-peer-review/commit/d1781a52c2ef8f653072c01f403b953c4bce44be))
* **probe:** send the lens's routing policy with the provider probe ([2ef5714](https://github.com/jamescrowley321/blind-peer-review/commit/2ef5714c858411425d176c2542f0c1d9b6d3b8bd))
* **provider-check:** honest strict-mode message, route by the lens's provider ([53a4776](https://github.com/jamescrowley321/blind-peer-review/commit/53a4776a054cae819d077779d100fb26267de574))
* **report:** render evidence gaps after findings ([f159fe2](https://github.com/jamescrowley321/blind-peer-review/commit/f159fe240efb50d20e3e11719fe1a7dba2f1c6d4))
* **review-mode:** classify renames by both paths and widen the denylist ([c870690](https://github.com/jamescrowley321/blind-peer-review/commit/c870690dfda2bb84c9bedc1e2e0e06997eccb900))
* **review-mode:** never drop code lenses for code files in auto mode ([07a08a7](https://github.com/jamescrowley321/blind-peer-review/commit/07a08a7be5b4c3ba17775f7a7393cd4c73450ac8))
* **review-output:** parse the diff with hunk state and anchor deletion-only hunks ([bad9d5e](https://github.com/jamescrowley321/blind-peer-review/commit/bad9d5e8b713ee68d1cae9c8db0212b1d78fac0b))
* **review:** bound PR-text scanning and close the [#259](https://github.com/jamescrowley321/blind-peer-review/issues/259) follow-ups ([fbb81a0](https://github.com/jamescrowley321/blind-peer-review/commit/fbb81a0e7799631e475e6ef812701c8ef3eecd3c)), closes [#218](https://github.com/jamescrowley321/blind-peer-review/issues/218)
* **review:** bound PR-text scanning and close the model-family follow-ups ([d755a29](https://github.com/jamescrowley321/blind-peer-review/commit/d755a29b0775cdc088ae641cd6159ff8fe40796a))
* **review:** find model ids in any token form and fail closed on unread PR text ([0a463d0](https://github.com/jamescrowley321/blind-peer-review/commit/0a463d0b81c682bb803e69a7e8eb089a3b17581f)), closes [#218](https://github.com/jamescrowley321/blind-peer-review/issues/218)
* **review:** PR provenance never makes an undeclared author known ([4bfaa05](https://github.com/jamescrowley321/blind-peer-review/commit/4bfaa0579deec81337038165549762128ae0b25d)), closes [#218](https://github.com/jamescrowley321/blind-peer-review/issues/218)
* **run-local:** reject a blank --model, --preset or BPR_PRESET ([06ffbab](https://github.com/jamescrowley321/blind-peer-review/commit/06ffbabc349e8603e4a6d8dd31ce1c047476603f))
* **scope:** skip untracked devices, FIFOs and sockets with a warning ([7d59862](https://github.com/jamescrowley321/blind-peer-review/commit/7d59862705d348ed5e85d982658c2e803dae01d5))
* skip sandbox mount points in scope-diff and make the CI sandbox mandatory ([f2bca1f](https://github.com/jamescrowley321/blind-peer-review/commit/f2bca1fd6cc51793860b238288d1c6c78c489b99))
* **slots:** track cancellation with a flag, cap the pool, stop pi on non-signal exits ([015b908](https://github.com/jamescrowley321/blind-peer-review/commit/015b908a6a53635c0ead438b939834f06b5a6d68))
* **verify:** never verify a MUST FIX carried into a completed chain ([3ee07cd](https://github.com/jamescrowley321/blind-peer-review/commit/3ee07cd28f12de2f6e2d0dba0ab35faa8ecaa970))


### Refactors

* **documents:** drop PDF table extraction from the local evidence pipeline ([1cea3ad](https://github.com/jamescrowley321/blind-peer-review/commit/1cea3add8efae2bb44b1ffecb8cca0576fe6f2e0)), closes [#236](https://github.com/jamescrowley321/blind-peer-review/issues/236)
* **documents:** read packaged data files relative to the module ([d591bab](https://github.com/jamescrowley321/blind-peer-review/commit/d591babd9151e1f4c6f090c643cb4cb4ab899039)), closes [#236](https://github.com/jamescrowley321/blind-peer-review/issues/236)
* **documents:** strip inline HTML tags without a replace chain ([345eb31](https://github.com/jamescrowley321/blind-peer-review/commit/345eb317853504fa88c825460db3c6acbae302f9)), closes [#234](https://github.com/jamescrowley321/blind-peer-review/issues/234)
* **verify:** share the verifier chain and let parseVerdict take a vocabulary ([d1be8a3](https://github.com/jamescrowley321/blind-peer-review/commit/d1be8a34f26aaa866b4d6d4622980c822fdebaf4))


### Documentation

* **claims:** document claim verification and its CI gap; register its tests ([2166862](https://github.com/jamescrowley321/blind-peer-review/commit/216686280bdafe861905d16ee9ed8c931c3afdb2))
* document the optional local evidence pipeline ([ead0444](https://github.com/jamescrowley321/blind-peer-review/commit/ead0444c7027c076f173ac7bd0748e5512c010d1)), closes [#236](https://github.com/jamescrowley321/blind-peer-review/issues/236)
* **documents:** explain document review mode ([95456fc](https://github.com/jamescrowley321/blind-peer-review/commit/95456fc230613306e80788b297dcd6aea449da96))
* **evals:** name the cycle run behind the first-cycle figures ([539f07e](https://github.com/jamescrowley321/blind-peer-review/commit/539f07e8a51ede6f0a964c51ff08c13319c12b43))
* **local-evidence:** say no review flow calls the bridge yet; document spans and checks ([d5da08d](https://github.com/jamescrowley321/blind-peer-review/commit/d5da08dc67b33ac513cc167ebab3ba6b991a254b)), closes [#245](https://github.com/jamescrowley321/blind-peer-review/issues/245)
* **local:** say fatal-error cancellation is not wired into the runners yet ([f6cce9d](https://github.com/jamescrowley321/blind-peer-review/commit/f6cce9dfc95f7e896867e1a9a8e5f4c881240604))
* **model-selection:** name the user floors file as the third local source ([a7481ab](https://github.com/jamescrowley321/blind-peer-review/commit/a7481ab2cf0997a5e268d950c8930ed8b82d833e))
* **models:** glm-5.2 served with budget floors after account change ([04b3a67](https://github.com/jamescrowley321/blind-peer-review/commit/04b3a6717b2c6722154d5251a76af3784d42eaa0))
* **models:** record 2026-12-26 ZDR probe for preset models ([470041d](https://github.com/jamescrowley321/blind-peer-review/commit/470041dc34aecd23cf77d081a9b04f835030343e))
* **models:** record deny-only routing probe on the current account ([f61b69c](https://github.com/jamescrowley321/blind-peer-review/commit/f61b69cc07c19d8ee7354030d42c2cfd5f78a199))
* **review:** document model-family independence and the verifier interface ([21a8eea](https://github.com/jamescrowley321/blind-peer-review/commit/21a8eea398bcf4a56eb300722c21e679ba281c4c)), closes [#218](https://github.com/jamescrowley321/blind-peer-review/issues/218)

## [3.13.0](https://github.com/jamescrowley321/blind-peer-review/compare/v3.12.1...v3.13.0) (2026-11-08)


### Features

* **policy:** drop the human-accountability rule ([#192](https://github.com/jamescrowley321/blind-peer-review/issues/192)) ([78abab7](https://github.com/jamescrowley321/blind-peer-review/commit/78abab77a60ef912830d07c24d3a0e991afd9f5b))

## [3.12.1](https://github.com/jamescrowley321/blind-peer-review/compare/v3.12.0...v3.12.1) (2026-10-24)


### Bug Fixes

* **post:** stop posting the "See the review summary." placeholder thread ([#182](https://github.com/jamescrowley321/blind-peer-review/issues/182)) ([74972be](https://github.com/jamescrowley321/blind-peer-review/commit/74972be26f877b9e86162f58b85df60b7bdf5034))

## [3.12.0](https://github.com/jamescrowley321/blind-peer-review/compare/v3.11.0...v3.12.0) (2026-10-21)


### Features

* **corpus:** diffstat-only state, combined rule and time split for the lens gate ([#177](https://github.com/jamescrowley321/blind-peer-review/issues/177)) ([d6d4ff3](https://github.com/jamescrowley321/blind-peer-review/commit/d6d4ff37057a24aa77d8f2d8413cdbedaa48252c)), closes [#169](https://github.com/jamescrowley321/blind-peer-review/issues/169)

## [3.11.0](https://github.com/jamescrowley321/blind-peer-review/compare/v3.10.0...v3.11.0) (2026-10-20)


### Features

* **corpus:** Jev off-surface finding detector and worksheet phase ([#174](https://github.com/jamescrowley321/blind-peer-review/issues/174)) ([49a74d6](https://github.com/jamescrowley321/blind-peer-review/commit/49a74d6cca7f677101c7da9d1aa26eeac7ddbbd9))

## [3.10.0](https://github.com/jamescrowley321/blind-peer-review/compare/v3.9.0...v3.10.0) (2026-10-20)


### Features

* **corpus:** measure Jev as a pre-gate for the conditional lenses ([#168](https://github.com/jamescrowley321/blind-peer-review/issues/168)) ([5d4ea59](https://github.com/jamescrowley321/blind-peer-review/commit/5d4ea59ef3524136fb00d41fba0ad24398276a0e))


### Documentation

* remove remaining references to a private downstream repository ([#167](https://github.com/jamescrowley321/blind-peer-review/issues/167)) ([d4a6aaa](https://github.com/jamescrowley321/blind-peer-review/commit/d4a6aaa8bd0f70e64cf2f72fb372d9c74f32f8e5))

## [3.9.0](https://github.com/jamescrowley321/blind-peer-review/compare/v3.8.0...v3.9.0) (2026-10-17)


### Features

* **plugin:** configurable reviewer instead of auto-dispatching to codex ([3c56238](https://github.com/jamescrowley321/blind-peer-review/commit/3c56238474b650acae9ab17cbc37edcd8e14edd2))

## [3.8.0](https://github.com/jamescrowley321/blind-peer-review/compare/v3.7.0...v3.8.0) (2026-10-17)


### Features

* **corpus:** deterministic review-round filters with typed reasons ([c527252](https://github.com/jamescrowley321/blind-peer-review/commit/c52725297220487300a572d8e8cb26ae1e043e85))
* **corpus:** Jev screening of filter-accepted rounds ([#157](https://github.com/jamescrowley321/blind-peer-review/issues/157)) ([5fea0cf](https://github.com/jamescrowley321/blind-peer-review/commit/5fea0cf3b79a45e38b38d0a61a7340721fa9abdc))
* **corpus:** read verdicts from lens tables, MUST FIX sections and verdict words ([78a37e3](https://github.com/jamescrowley321/blind-peer-review/commit/78a37e379fc6718467d32f209f56d70a5f4fe705))


### Bug Fixes

* **corpus:** close false PASS and false policy_only_block paths; back off on rate limits ([e7981d7](https://github.com/jamescrowley321/blind-peer-review/commit/e7981d713d3d34e3cebfc8e7c221bd70218be596))
* **corpus:** read every hand-written local-run verdict and head marker ([2cdb91f](https://github.com/jamescrowley321/blind-peer-review/commit/2cdb91f2bfdafca2f789277593f671f94fa08df8))

## [3.7.0](https://github.com/jamescrowley321/blind-peer-review/compare/v3.6.0...v3.7.0) (2026-10-17)


### Features

* **corpus:** harvest historical PR reviews into review-time snapshots ([#155](https://github.com/jamescrowley321/blind-peer-review/issues/155)) ([4c69cb9](https://github.com/jamescrowley321/blind-peer-review/commit/4c69cb9cb30cce71b7c475093072acc648fb2768))

## [3.6.0](https://github.com/jamescrowley321/blind-peer-review/compare/v3.5.6...v3.6.0) (2026-10-17)


### Features

* **evals:** persist arm-labelled provider usage telemetry ([#145](https://github.com/jamescrowley321/blind-peer-review/issues/145)) ([daceee1](https://github.com/jamescrowley321/blind-peer-review/commit/daceee174a95eff3a200491559016d8def6c6b5d))

## [3.5.6](https://github.com/jamescrowley321/blind-peer-review/compare/v3.5.5...v3.5.6) (2026-10-17)


### Bug Fixes

* **acceptance:** distinguish required tests from optional coverage ([#144](https://github.com/jamescrowley321/blind-peer-review/issues/144)) ([0c2a6f7](https://github.com/jamescrowley321/blind-peer-review/commit/0c2a6f70d9ff15d4719144d6acfee9cd0f132eb8))

## [3.5.5](https://github.com/jamescrowley321/blind-peer-review/compare/v3.5.4...v3.5.5) (2026-10-17)


### Documentation

* remove references to a private downstream repository ([#154](https://github.com/jamescrowley321/blind-peer-review/issues/154)) ([6c3bdd5](https://github.com/jamescrowley321/blind-peer-review/commit/6c3bdd5bf6438eef33c9b3ab19fb6dc99a01177f))

## [3.5.4](https://github.com/jamescrowley321/blind-peer-review/compare/v3.5.3...v3.5.4) (2026-10-14)


### Bug Fixes

* **security:** pin the Claude adapter's actions and drop two dynamic regexes ([#138](https://github.com/jamescrowley321/blind-peer-review/issues/138)) ([c3c2780](https://github.com/jamescrowley321/blind-peer-review/commit/c3c278099e563e3988474c2bb292b0abb1bb124f))

## [3.5.3](https://github.com/jamescrowley321/blind-peer-review/compare/v3.5.2...v3.5.3) (2026-10-14)


### Bug Fixes

* **evals:** run dispatched evals at the push ceiling, not 8000 ([#136](https://github.com/jamescrowley321/blind-peer-review/issues/136)) ([d35907d](https://github.com/jamescrowley321/blind-peer-review/commit/d35907dc297ddef45f7a827a7eaffb40c3b925d2))

## [3.5.2](https://github.com/jamescrowley321/blind-peer-review/compare/v3.5.1...v3.5.2) (2026-10-14)


### Bug Fixes

* **lenses:** make the acceptance PARTIAL severity rule mechanical ([#134](https://github.com/jamescrowley321/blind-peer-review/issues/134)) ([5bc73e3](https://github.com/jamescrowley321/blind-peer-review/commit/5bc73e3befe56a42949dc78303a658dec58f8b3e))

## [3.5.1](https://github.com/jamescrowley321/blind-peer-review/compare/v3.5.0...v3.5.1) (2026-10-14)


### Bug Fixes

* **lenses:** align personas with the CI tool contract and the manifest ([#126](https://github.com/jamescrowley321/blind-peer-review/issues/126)) ([59036ba](https://github.com/jamescrowley321/blind-peer-review/commit/59036ba7f57fe6690e3412c0c5355c89b55c7ba7))

## [3.5.0](https://github.com/jamescrowley321/blind-peer-review/compare/v3.4.0...v3.5.0) (2026-10-14)


### Features

* **citations:** resolve finding citations against pinned OWASP and CWE catalogues ([#123](https://github.com/jamescrowley321/blind-peer-review/issues/123)) ([a2bdeeb](https://github.com/jamescrowley321/blind-peer-review/commit/a2bdeeb8dd848d9747b179a64d713fdb799ca178))

## [3.4.0](https://github.com/jamescrowley321/blind-peer-review/compare/v3.3.2...v3.4.0) (2026-10-02)


### Features

* harden local review and report combined findings ([#106](https://github.com/jamescrowley321/blind-peer-review/issues/106)) ([f7704c7](https://github.com/jamescrowley321/blind-peer-review/commit/f7704c755bba4dc4bf3a90e13e18220fe317121e))

## [3.3.2](https://github.com/jamescrowley321/blind-peer-review/compare/v3.3.1...v3.3.2) (2026-10-02)


### Documentation

* refresh contributor guidance and historical backlog ([#104](https://github.com/jamescrowley321/blind-peer-review/issues/104)) ([a7229c5](https://github.com/jamescrowley321/blind-peer-review/commit/a7229c5af3f308fea513239d6d15e9540b07b7ae))

## [3.3.1](https://github.com/jamescrowley321/blind-peer-review/compare/v3.3.0...v3.3.1) (2026-10-02)


### Bug Fixes

* preflight the lens budget and distinguish provider limits ([#107](https://github.com/jamescrowley321/blind-peer-review/issues/107)) ([0af438d](https://github.com/jamescrowley321/blind-peer-review/commit/0af438dd32ce0e15c9260b055382e57f1c052ede))

## [3.3.0](https://github.com/jamescrowley321/blind-peer-review/compare/v3.2.1...v3.3.0) (2026-09-15)


### Features

* **lenses:** run all eight lenses by default, not five ([#99](https://github.com/jamescrowley321/blind-peer-review/issues/99)) ([0a65916](https://github.com/jamescrowley321/blind-peer-review/commit/0a65916ad4484a6961244b58b71176dc4fd96491))

## [3.2.1](https://github.com/jamescrowley321/blind-peer-review/compare/v3.2.0...v3.2.1) (2026-09-15)


### Bug Fixes

* **ci:** releases needed a manual merge because the auto-merge arm always raced ([#96](https://github.com/jamescrowley321/blind-peer-review/issues/96)) ([c6c179f](https://github.com/jamescrowley321/blind-peer-review/commit/c6c179f2daf9c64b73403c62edc0406d50477f01))
* **ci:** the release auto-merge failed because gh had no repo, not a race ([#98](https://github.com/jamescrowley321/blind-peer-review/issues/98)) ([95b2e9c](https://github.com/jamescrowley321/blind-peer-review/commit/95b2e9c3a8fd73b22e68aec460e7f761352083ef))

## [3.2.0](https://github.com/jamescrowley321/blind-peer-review/compare/v3.1.3...v3.2.0) (2026-09-14)


### Features

* **adapters:** adversarial review on GitHub via the Claude App, one lens per job ([#94](https://github.com/jamescrowley321/blind-peer-review/issues/94)) ([9a6d3c5](https://github.com/jamescrowley321/blind-peer-review/commit/9a6d3c5b949eb665dbbb8d2bcaf04b1dc75dee3d))
* **evals:** run them locally for free, and stop shipping a ceiling we measured as too low ([#93](https://github.com/jamescrowley321/blind-peer-review/issues/93)) ([14c6f39](https://github.com/jamescrowley321/blind-peer-review/commit/14c6f39995d1b79b1694b81e2195c4eca3cbd114))
* **plugin:** dispatch the lenses to codex, one process per lens ([#92](https://github.com/jamescrowley321/blind-peer-review/issues/92)) ([135aef7](https://github.com/jamescrowley321/blind-peer-review/commit/135aef7623af29a078fc56a155df9a6185c82094))

## [3.1.3](https://github.com/jamescrowley321/blind-peer-review/compare/v3.1.2...v3.1.3) (2026-09-14)


### Bug Fixes

* a dropped compliance floor fails the step, and lens identity is now tested ([#88](https://github.com/jamescrowley321/blind-peer-review/issues/88)) ([46edc59](https://github.com/jamescrowley321/blind-peer-review/commit/46edc596e2c9c5eee0989239be172044e7719efc))
* **adapters:** one lens per session — batching them loses findings ([ce2a476](https://github.com/jamescrowley321/blind-peer-review/commit/ce2a476978554f6e3f325399762c01482c84e894))
* resolve the PR head SHA so the dispatch path can actually run ([#85](https://github.com/jamescrowley321/blind-peer-review/issues/85)) ([c298071](https://github.com/jamescrowley321/blind-peer-review/commit/c2980718714fee8be4807115d29467b3085dde72))

## [3.1.2](https://github.com/jamescrowley321/blind-peer-review/compare/v3.1.1...v3.1.2) (2026-09-14)


### Bug Fixes

* **adapters:** the Cursor rule pointed at paths no consumer has ([deeb7de](https://github.com/jamescrowley321/blind-peer-review/commit/deeb7dee226523c32e9535535b21814976475ef4))

## [3.1.1](https://github.com/jamescrowley321/blind-peer-review/compare/v3.1.0...v3.1.1) (2026-09-14)


### Bug Fixes

* **vendor:** the vendored manifest pointed at a file it never shipped ([5980c16](https://github.com/jamescrowley321/blind-peer-review/commit/5980c163b5a68f2e1b3f200769c448d6d76375c2))


### Documentation

* stop shipping a config that fails closed on every PR ([#82](https://github.com/jamescrowley321/blind-peer-review/issues/82)) ([39e9e62](https://github.com/jamescrowley321/blind-peer-review/commit/39e9e62aacec63b9df3416cb355ca40408a31dce))

## [3.1.0](https://github.com/jamescrowley321/blind-peer-review/compare/v3.0.1...v3.1.0) (2026-09-14)


### Features

* default to google/gemini-3.8-flash, and correct the evidence for it ([#78](https://github.com/jamescrowley321/blind-peer-review/issues/78)) ([11cac10](https://github.com/jamescrowley321/blind-peer-review/commit/11cac10ab00e43e3de4b40b193dec4e12eb450fa))
* **evals:** abandon a run whose provider is failing, and emit no scorecard ([#76](https://github.com/jamescrowley321/blind-peer-review/issues/76)) ([6841572](https://github.com/jamescrowley321/blind-peer-review/commit/6841572ea978b662f5aba15d520932f1ebd0d53f))
* **evals:** document the process, and commit the measurements ([#77](https://github.com/jamescrowley321/blind-peer-review/issues/77)) ([275da4f](https://github.com/jamescrowley321/blind-peer-review/commit/275da4f89f50efe334d5a9f7f628e21739415af0))
* per-lens models via a new `mode: config` — no inline scripts in the caller ([#63](https://github.com/jamescrowley321/blind-peer-review/issues/63)) ([1841ef6](https://github.com/jamescrowley321/blind-peer-review/commit/1841ef6c99a025e9a11b54b08c8cd40b47850101))


### Bug Fixes

* **codex:** a Codex install that works without cloning, and the install-from-git facts ([#57](https://github.com/jamescrowley321/blind-peer-review/issues/57)) ([3ab33c5](https://github.com/jamescrowley321/blind-peer-review/commit/3ab33c550d7cdb7114804696f8c39bf562e84c0f))
* **evals:** apply the dispatched max-tokens ceiling instead of ignoring it ([#72](https://github.com/jamescrowley321/blind-peer-review/issues/72)) ([760dae8](https://github.com/jamescrowley321/blind-peer-review/commit/760dae84eaab83dd66f30968f39759459315f42e))
* **evals:** make the max-tokens ceiling reachable from a dispatch ([#66](https://github.com/jamescrowley321/blind-peer-review/issues/66)) ([08d4d62](https://github.com/jamescrowley321/blind-peer-review/commit/08d4d626ce62fd0b5c6f3d739b941508a4825a3b))
* tell the truth when the provider, not the code, is the problem ([#79](https://github.com/jamescrowley321/blind-peer-review/issues/79)) ([80b7599](https://github.com/jamescrowley321/blind-peer-review/commit/80b7599b7ff9c4d107871185b1a5ce7357afb7cc))


### Refactors

* extract the context and compose steps out of action.yml ([#68](https://github.com/jamescrowley321/blind-peer-review/issues/68)) ([c756efa](https://github.com/jamescrowley321/blind-peer-review/commit/c756efad3ff31eb6fc133701cb8024b170fcfbab))
* extract the gate and preflight steps out of action.yml ([#67](https://github.com/jamescrowley321/blind-peer-review/issues/67)) ([fe23b0a](https://github.com/jamescrowley321/blind-peer-review/commit/fe23b0ad8b475491a0cdb3dc5cdead859bead8e7))
* extract the parse step — action.yml is 1135 lines to 345 ([#70](https://github.com/jamescrowley321/blind-peer-review/issues/70)) ([d2caee0](https://github.com/jamescrowley321/blind-peer-review/commit/d2caee02d495d8cbf0c2c7a18785b04cfb1edaeb))


### Documentation

* how to choose the model a lens runs on ([#71](https://github.com/jamescrowley321/blind-peer-review/issues/71)) ([f741f0d](https://github.com/jamescrowley321/blind-peer-review/commit/f741f0d74c81011a56aee1db5365ca446756eed2))

## [3.0.1](https://github.com/jamescrowley321/blind-peer-review/compare/v3.0.0...v3.0.1) (2026-09-13)


### Bug Fixes

* **evals:** let a model comparison actually run in parallel ([#64](https://github.com/jamescrowley321/blind-peer-review/issues/64)) ([269b3e1](https://github.com/jamescrowley321/blind-peer-review/commit/269b3e167f54b66b2c6063ef09dc578b49d402d7))
* **preflight:** tell a missing check name apart from a pending one ([#60](https://github.com/jamescrowley321/blind-peer-review/issues/60)) ([6cc75b0](https://github.com/jamescrowley321/blind-peer-review/commit/6cc75b036325bc30a1e78e13751940bb343563d0))
* supersede a lens's prior reviews on the same commit ([#59](https://github.com/jamescrowley321/blind-peer-review/issues/59)) ([6d800ff](https://github.com/jamescrowley321/blind-peer-review/commit/6d800ff1ac3277730e368e8e101b7d00107d2bd3))
* warn when models_config routing applies to no model the lens runs ([#62](https://github.com/jamescrowley321/blind-peer-review/issues/62)) ([63bbba1](https://github.com/jamescrowley321/blind-peer-review/commit/63bbba1b53da2dfc77501ebb778d5749934f36db))


### Documentation

* add `edited` to the trigger types, and call the policy lens by its name ([#61](https://github.com/jamescrowley321/blind-peer-review/issues/61)) ([e80cc9c](https://github.com/jamescrowley321/blind-peer-review/commit/e80cc9ceeda11a8998be962d2bcfb28e6a79a18c))

## [3.0.0](https://github.com/jamescrowley321/blind-peer-review/compare/v2.0.0...v3.0.0) (2026-09-08)


### ⚠ BREAKING CHANGES

* none for callers — but the action now reads lenses/manifest.json at runtime, so a consumer vendoring only action.yml no longer works. Use the action by reference, as documented.
* `lenses` is now JSON, and `required_checks` is one name per line. Callers pass `lenses: ${{ needs.config.outputs.matrix }}` and a block scalar for `required_checks`.

### Features

* **codex:** give the Codex adapter a real install path ([46441aa](https://github.com/jamescrowley321/blind-peer-review/commit/46441aa29b7417be38b4af47a637e1772ef01e1b))
* take the gate's lens set as JSON and check names one per line ([a5abb74](https://github.com/jamescrowley321/blind-peer-review/commit/a5abb742011b0f7843cc5fe070606c7fa55621ba))


### Bug Fixes

* **action:** no templated expression in an input description, and see it next time ([5afe14b](https://github.com/jamescrowley321/blind-peer-review/commit/5afe14b52d0d47cda1803fdf2e7969023713ce9a))
* address the gate's findings on the vendor script and its own tests ([7b2e274](https://github.com/jamescrowley321/blind-peer-review/commit/7b2e2749d0d05b83aa3ad8d4cb7fb41959a9376d))
* **ci:** the guard's own comment broke the workflow it guards ([4abceb1](https://github.com/jamescrowley321/blind-peer-review/commit/4abceb19cf98b65c35a1c5267fdf98d23d383a61))
* **extension:** send the nudge on the ctx pi hands the handler ([1b45ab6](https://github.com/jamescrowley321/blind-peer-review/commit/1b45ab62a38519a82b34cf34634ba432011db3d2))


### Refactors

* action.yml reads the lens registry instead of carrying a copy ([2de1bcf](https://github.com/jamescrowley321/blind-peer-review/commit/2de1bcfc698848c6040a813b0fd30c76829a7fac))

## [2.0.0](https://github.com/jamescrowley321/blind-peer-review/compare/v1.8.0...v2.0.0) (2026-09-08)


### ⚠ BREAKING CHANGES

* lens keys are snake_case. `blind,edge-case,acceptance,sentinel, viper` is now `cold_read,edge_case,acceptance,security,red_team`, and the persona, contract and fixture filenames follow.
* the action, the plugin, the lens keys and the local override directory are all renamed. Consumers must update `uses:`, any `lens:`/`lenses:` values, and `.adversarial-review/` paths.

### Features

* put every local harness on one lens registry and one findings contract ([fd44b64](https://github.com/jamescrowley321/blind-peer-review/commit/fd44b64629b8233d249f7ee870120a4c24ad6059))
* rename to blind-peer-review and give every lens a descriptive name ([c2a7417](https://github.com/jamescrowley321/blind-peer-review/commit/c2a7417f8ae09639ddd35494bf5eb98ad3224d0b))
* ship a Claude Code plugin + harness-neutral lens library; close the compliance injection point ([33aae5d](https://github.com/jamescrowley321/blind-peer-review/commit/33aae5db9c9a0c1729388e76a8493d1eecc7db44))


### Bug Fixes

* **action:** validate the lens key against the registry before it becomes a path ([c0594fd](https://github.com/jamescrowley321/blind-peer-review/commit/c0594fdfa3f5bd3a34b79348dae8270f4a89a2bb))
* **agents:** repair the renamed persona paths and take shell away from the lenses ([6822c90](https://github.com/jamescrowley321/blind-peer-review/commit/6822c906ad5e0c61bbddde273fa802ce26ed995d))
* correct the policy lens's override path and read the lint list from the registry ([867881c](https://github.com/jamescrowley321/blind-peer-review/commit/867881c386128712b371b286bbe106610b1f85e7))
* **evals:** make the incident-3 guard era-aware after the lens rename ([a7e77a3](https://github.com/jamescrowley321/blind-peer-review/commit/a7e77a3cda2ec6e370d1b5762d86de3387c617ed))
* fail legibly when the registry or contract cannot be read ([5a43832](https://github.com/jamescrowley321/blind-peer-review/commit/5a43832d4152df441ea3b6f835a76d2d26493709))


### Refactors

* standardize lens identifiers on snake_case ([95b71aa](https://github.com/jamescrowley321/blind-peer-review/commit/95b71aa83ddabfa2a6e5db17da12d07f70a5164e))


### Documentation

* add AI code-review market analysis + long-term roadmap ([21d8d32](https://github.com/jamescrowley321/blind-peer-review/commit/21d8d3209952b4a8e495ae77488e50aaccf89588))

## [1.8.0](https://github.com/jamescrowley321/adversarial-review/compare/v1.7.2...v1.8.0) (2026-09-07)


### Features

* **action:** deliver findings through a schema-checked tool call ([b975c5a](https://github.com/jamescrowley321/adversarial-review/commit/b975c5aa5a08796540cc2eefd456c4a627eb6422))
* **action:** deliver findings through a schema-checked tool call ([49d0e53](https://github.com/jamescrowley321/adversarial-review/commit/49d0e53d2f15e3d76340124dbcfa6188102e3a64))


### Bug Fixes

* **action:** ask a lens that stopped without submitting to submit ([e882f67](https://github.com/jamescrowley321/adversarial-review/commit/e882f67f4ade156c1ab7284ecb42b0147905a936))
* **action:** ask a lens that stopped without submitting to submit ([1bbab6a](https://github.com/jamescrowley321/adversarial-review/commit/1bbab6ac6204ce9357c08087d8c9b89101f45fa2))
* **action:** never throw out of submit_findings ([d5c4928](https://github.com/jamescrowley321/adversarial-review/commit/d5c4928a7f8ecabeac761cdb328f67e93f9a8a5a))
* **action:** say why 0 is refused, and tolerate a commented default ([f61abc2](https://github.com/jamescrowley321/adversarial-review/commit/f61abc2e0a5eeb068712dd89f92b5e0e151abdab))
* **action:** validate the diff caps before they reach the engine ([6abbf1b](https://github.com/jamescrowley321/adversarial-review/commit/6abbf1b8777aa16434edd306efd5d4956315cadc))
* **action:** validate the diff caps before they reach the engine ([7716638](https://github.com/jamescrowley321/adversarial-review/commit/771663849957a6ed1685a31275710e30c1df9c06))
* **ci:** catch secrets['NAME'] in a condition too, not just secrets.NAME ([d73cb3d](https://github.com/jamescrowley321/adversarial-review/commit/d73cb3d91bcdc88c2830ed00baa8c8a5cd42ece2))
* **ci:** read the whole if: value, not just its first line ([a306d70](https://github.com/jamescrowley321/adversarial-review/commit/a306d701e5412336795f91a882bcc59d84242aa6))
* **ci:** scope the release token to the steps that use it ([ef93bfc](https://github.com/jamescrowley321/adversarial-review/commit/ef93bfc3f732a2f927b6651f5c9fc797f4a7d5bf))
* **ci:** the secrets context is not available in a workflow if: ([f9b46f8](https://github.com/jamescrowley321/adversarial-review/commit/f9b46f8ea439bc901a2eec7e3e83f4a5d831c393))
* **ci:** the secrets context is not available in a workflow if: ([add9983](https://github.com/jamescrowley321/adversarial-review/commit/add998353f9967a876c36b5c753e3d1354dc5b8e))
* disclose the diff truncation limits, and stop discarding scorecards ([db1bfc4](https://github.com/jamescrowley321/adversarial-review/commit/db1bfc427b7387f10c04c044cee127e80ac92422))
* **evals:** a trailing comment is not part of a default value ([1292fc6](https://github.com/jamescrowley321/adversarial-review/commit/1292fc66f6eede27b38e3d76eb1b24ea33db838e))
* **evals:** renderGetPrDiff refuses a fence instead of emitting one ([5a3cedd](https://github.com/jamescrowley321/adversarial-review/commit/5a3cedd3f4dd2adb76580c601eeda3f4506111db))
* **evals:** use a bare nosemgrep so alert 24 actually closes ([8bf5031](https://github.com/jamescrowley321/adversarial-review/commit/8bf503122bd86591b09cd2451385b8bcdefed4f4))
* **lenses:** a visible weakness is not automatically this PR's to fix ([bdf495f](https://github.com/jamescrowley321/adversarial-review/commit/bdf495f0261fa50ea4e1e04370900410be1e1103))
* **lenses:** a visible weakness is not automatically this PR's to fix ([38228c1](https://github.com/jamescrowley321/adversarial-review/commit/38228c10d5af38f2b803a9b78331061d719ac21e))
* **lenses:** the refactor exemption is for changes you checked, not labelled ([df8430a](https://github.com/jamescrowley321/adversarial-review/commit/df8430a56c684ffea5590d43163f817c18807819))


### Refactors

* **evals:** scan action.yml for defaults instead of matching a built regex ([771b4e7](https://github.com/jamescrowley321/adversarial-review/commit/771b4e708dae421d0332ead3797f044c231001ae))

## [1.7.2](https://github.com/jamescrowley321/adversarial-review/compare/v1.7.1...v1.7.2) (2026-09-06)


### Bug Fixes

* **acceptance:** report an incomplete review instead of absorbing it ([cefe42e](https://github.com/jamescrowley321/adversarial-review/commit/cefe42e73e9db877d1276ac70bbcbd6bb3563f82))
* **acceptance:** stop the Auditor blocking on absence it cannot verify ([98632f3](https://github.com/jamescrowley321/adversarial-review/commit/98632f333ee1dfb6b0e2bf698e2d0dc6ba40a10b))
* **acceptance:** stop the Auditor blocking on absence it cannot verify ([3d5c6a8](https://github.com/jamescrowley321/adversarial-review/commit/3d5c6a84293ff779c3f75914abdc6889f276929a))
* **action:** delete the agent's duplicate raw-JSON PR comment ([8c115ba](https://github.com/jamescrowley321/adversarial-review/commit/8c115baec38682779210aea349a698325749790b))
* **action:** derive accepted lens names from the shipped persona heading ([f05acd2](https://github.com/jamescrowley321/adversarial-review/commit/f05acd2881892ce4fa1b11fc3fcb377e5a089f8e))
* **evals:** address lens findings and a harness token-cap bug ([2c5cd5b](https://github.com/jamescrowley321/adversarial-review/commit/2c5cd5ba674ed32f57e2270c1af786d455e5da22))
* **evals:** close the remaining gate findings ([5a7f358](https://github.com/jamescrowley321/adversarial-review/commit/5a7f35800d7db3f0c25af44bfc92bee207867543))
* **evals:** drop checkout credentials from the PR-triggered job ([ff3fe1d](https://github.com/jamescrowley321/adversarial-review/commit/ff3fe1d6188cfc0a57d8bb41d2f771c012175b65))
* **evals:** keep additive prompt grounding instead of stripping it ([0df086a](https://github.com/jamescrowley321/adversarial-review/commit/0df086a53c1124969df5ae1b5e2aba8bb13d2208))
* **evals:** keep the provider key off pull-request-triggered runs ([38eeff7](https://github.com/jamescrowley321/adversarial-review/commit/38eeff714e1f8f0f46e895436a10ef0a38a7f184))
* **evals:** separate provider failures from lens quality; close a fixture gap ([fc4a5ab](https://github.com/jamescrowley321/adversarial-review/commit/fc4a5abf91387e09f6859ea70191dd286e2f641d))
* **evals:** stop fixture patches leaking their contents into the reviewed diff ([7e39699](https://github.com/jamescrowley321/adversarial-review/commit/7e39699e82a74a4e10dccdeac28fd800da2f407f))
* **evals:** use the singular [allowlist] table gitleaks 8.24 understands ([4934fdc](https://github.com/jamescrowley321/adversarial-review/commit/4934fdc64aa7e45bcdc5951403c64cdba95527fc))
* prefer GitHub's event timestamp over the runner clock for grounding ([1254f34](https://github.com/jamescrowley321/adversarial-review/commit/1254f3413c7143b5ad2ce31205a81d94353be890))
* tell lenses what they cannot see, and stop reviewing docs as commands ([5d3aacd](https://github.com/jamescrowley321/adversarial-review/commit/5d3aacd1aca4f74b5edd12124a8c32490fb64336))
* tell lenses what they cannot see, and stop reviewing docs as commands ([ddd07fb](https://github.com/jamescrowley321/adversarial-review/commit/ddd07fbe985b331373b726e90ec7d2aa1f0afe69))
* temporally ground lenses to the CI run date (stop 2026-date false positives) ([2863b61](https://github.com/jamescrowley321/adversarial-review/commit/2863b611a6ecb849e9ab2ef51cb24dfc9d511edf))
* temporally ground lenses to the CI run date (stop 2026-date false positives) ([fa7edc7](https://github.com/jamescrowley321/adversarial-review/commit/fa7edc7661c4952f42458c59233ecd6c963a4c73))

## [1.7.1](https://github.com/jamescrowley321/adversarial-review/compare/v1.7.0...v1.7.1) (2026-09-04)


### Bug Fixes

* switch default review model to google/gemini-2.5-pro (sonnet-5 unusable via openrouter+pi) ([#23](https://github.com/jamescrowley321/adversarial-review/issues/23)) ([037954f](https://github.com/jamescrowley321/adversarial-review/commit/037954f49cf16021036e02eee5de2af04381530e))

## [1.7.0](https://github.com/jamescrowley321/adversarial-review/compare/v1.6.0...v1.7.0) (2026-09-04)


### Features

* default to OpenRouter Auto Router (model: auto) ([#16](https://github.com/jamescrowley321/adversarial-review/issues/16)) ([c9de526](https://github.com/jamescrowley321/adversarial-review/commit/c9de526657a6b1b9253fb371dce47ed960527bc6))
* pin default model to anthropic/claude-sonnet-5 (ZDR) ([#18](https://github.com/jamescrowley321/adversarial-review/issues/18)) ([de5a7f0](https://github.com/jamescrowley321/adversarial-review/commit/de5a7f0fe3b6a09f4d2493e34c83ee8755ea5bdb))


### Bug Fixes

* **ci:** make consumer gates fail closed ([#19](https://github.com/jamescrowley321/adversarial-review/issues/19)) ([f7a5183](https://github.com/jamescrowley321/adversarial-review/commit/f7a5183223d4490445c06f950b641c079c573228))
* **sentinel:** emit lens name "Sentinel", not "Security Auditor" ([#21](https://github.com/jamescrowley321/adversarial-review/issues/21)) ([b643856](https://github.com/jamescrowley321/adversarial-review/commit/b643856776837834244fef21fb44daa9ea770aa8))

## [1.6.0](https://github.com/jamescrowley321/adversarial-review/compare/v1.5.0...v1.6.0) (2026-08-20)


### Features

* **action:** add models_config input for per-model OpenRouter routing guardrails ([c8eb0ac](https://github.com/jamescrowley321/adversarial-review/commit/c8eb0ac52691b7f27546c749c1be7774db738283))
* **action:** add models_config input for per-model OpenRouter routing guardrails ([9b11b89](https://github.com/jamescrowley321/adversarial-review/commit/9b11b89eb748be9d42e71fe6e55b1a1ab34e1ba2))


### Bug Fixes

* **action:** block prototype pollution + HOME-unset backward-compat regression ([c47db9d](https://github.com/jamescrowley321/adversarial-review/commit/c47db9dc3dbddea50959769d4a2fa368bac43261))
* **action:** strict-allowlist models_config validation (secret-exfil path) + tests ([20ac69c](https://github.com/jamescrowley321/adversarial-review/commit/20ac69c18e1ed389a246c19bed1912f81b0de3ce))

## [Unreleased]

### Added
- **`models_config` input** — optional JSON for pi's `~/.pi/agent/models.json`,
  written before a lens runs (`mode: lens` only). Lets callers enforce per-model
  OpenRouter routing guardrails (`compat.openRouterRouting`: `zdr`, `sort`,
  `quantizations`, `ignore`) on the provider request itself, instead of relying
  solely on account-level toggles. **Strict allowlist validation:** only
  `providers.<provider>.modelOverrides.<model>.compat.openRouterRouting` with
  safe scalar/array keys is accepted; dangerous keys (`baseUrl`, `endpoint`,
  `headers`, `apiKey`, `token`, …) are rejected loudly, closing a secret-
  exfiltration path if the input were ever derived from untrusted data. Empty/
  omitted input removes any stale file (no-op on ephemeral runners). Backward
  compatible. Validation lives in `scripts/models-config.mjs`, unit-tested in
  `scripts/models-config.test.mjs` and enforced in CI (`lint.yml`).

## [1.5.0](https://github.com/jamescrowley321/adversarial-review/compare/v1.4.1...v1.5.0) (2026-08-18)


### Features

* **lens:** auto-dismiss superseded reviews + budget-cap spend controls (no approval gate) ([#10](https://github.com/jamescrowley321/adversarial-review/issues/10)) ([af87a1b](https://github.com/jamescrowley321/adversarial-review/commit/af87a1b483b10470c4ef2d1910a8bf9680b3d7c5))

## [1.4.1] — 2026-08-17

### Changed
- **Severity is now grounded in what the lens can actually see.** Added a
  Grounding rule to `lenses/shared-instructions.md`: a lens may not raise
  **MUST FIX**/**SHOULD FIX** on a concern that rests on code outside the diff
  (a workflow/job `name:`, an `if:`/fork guard in an unchanged hunk, whether a
  pinned SHA is malicious, whether an external model slug exists) — those become
  a single **NITPICK** verification request or are omitted. The gate counts the
  severity, not the "cannot confirm" caveat, so hedged-but-blocking findings
  were failing merges on unverifiable speculation (observed: 3 false MUST
  FIX/SHOULD FIX on one CI-only PR, each provably wrong). Genuine conflicts
  between two visible sources (diff vs. fetched PR description) and prompt-
  injection carve-outs remain MUST FIX.

## [1.4.0] — 2026-08-17

### Changed
- **Decoupled review posting from the agent.** `mode: lens` no longer has the
  agent call `create_pull_request_review` itself. The agent now emits its
  findings as a JSON object in its final message (`steps.pi.outputs.response`);
  the action parses/validates that JSON, renders the `## <Lens>` review body, and
  posts the PR review deterministically via Octokit (`pulls.createReview`). This
  eliminates the flake class where the model botched the review-posting tool call
  under concurrent load (observed: ~2/7 lenses per run failed to post, different
  lenses each time).
- Removed `create_pull_request_review` from the default `loaded_tools`. The
  lens agent is now strictly read-only (`get_pr_diff`, `get_issue_or_pr_thread`)
  — it cannot post reviews, run shell, write files, or reach secrets. Tighter
  security boundary (OWASP LLM01).
- Removed automatic per-lens retry from `mode: lens`. Each lens runs exactly
  once; a flaky/empty/malformed model output fails the lens job loudly and
  attributably so a human re-runs it. The agent no longer needs retries to post,
  since posting is deterministic. End users who want retry can add it in their
  caller workflow.
- Restored parallel lens execution (the `max-parallel: 1` interim measure is
  no longer needed now that posting doesn't depend on the model).
- Lens personas updated to emit JSON findings instead of review-body prose.

## [1.3.1] — 2026-08-15

### Added
- Initial extraction of the adversarial-review gate into a standalone,
  reusable composite GitHub Action (`mode: lens` and `mode: gate`).
- Five domain-neutral defect-hunting personas: Blind Hunter, Edge Case Hunter,
  Acceptance Auditor, Sentinel, Viper.
- **Compliance lens** (opt-in): an agent that enforces an AI-provenance policy
  (disclose harness + model, human accountability, no committed secrets).
- Contribution policy: `CONTRIBUTING.md` (with the AI-assisted-contribution
  requirements) and a PR template carrying the AI-provenance block.
- Shared output contract with a prompt-injection trust boundary, a single
  severity vocabulary (MUST FIX / SHOULD FIX / NITPICK), and a strict
  `## <Lens>` review envelope for gate parsing.
- Per-lens "review landed" verification and attributable fail-loud (no
  automatic retry — see [Unreleased]).
- Fail-closed merge gate with same-SHA scoping and latest-per-lens dedup.
- `scripts/run-local.mjs` for pre-CI local review of a working branch.
- Example consumer workflow (`examples/caller-workflow.yml`).

### Security
- Removed the `compliance_rules_file` input and the runtime read of a rules file
  from the pull-request checkout. The reviewer's instructions now come only from
  the action's pinned, trusted lenses — a PR can no longer inject reviewer
  instructions via a repo file (OWASP LLM01). CI runs the static base set only.

### Notes
- Action step logic is written in Node (`shell: node {0}`) — no Bash.
- Generalized the Sentinel and Viper security lenses away from the
  multi-tenant / PHI framing of their originating application repo, so they
  apply to any codebase.
- Credit: personas derive from the BMAD Method and ralph-orchestrator; the
  reviewer runtime is the pi coding agent.
