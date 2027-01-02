# Changelog

## [0.3.0](https://github.com/benganellison/scouttavling.se/compare/v0.2.1...v0.3.0) (2027-01-02)


### Nytt

* an association outside Scoutnet can own a competition ([#88](https://github.com/benganellison/scouttavling.se/issues/88)) ([d2a3d05](https://github.com/benganellison/scouttavling.se/commit/d2a3d05345990b6c6c138f43d98e514d88d502b9))
* changes in a competition go through one entry (ADR-0017) ([#87](https://github.com/benganellison/scouttavling.se/issues/87)) ([271db6e](https://github.com/benganellison/scouttavling.se/commit/271db6e40dde0ad9560246e678a9cc6785123fe4))
* **field:** tell every volunteer in a conflict, with times and a comment ([#27](https://github.com/benganellison/scouttavling.se/issues/27)) ([4ca2733](https://github.com/benganellison/scouttavling.se/commit/4ca273360101dde8810dbb66ddb0cc2291093aa1))
* one module for reports and conflicts ([#25](https://github.com/benganellison/scouttavling.se/issues/25)) ([758cd5d](https://github.com/benganellison/scouttavling.se/commit/758cd5d741f7bdaea2093235687ec4cdc1dd700f))
* owners decide the owning organisation, and representatives manage each other ([#91](https://github.com/benganellison/scouttavling.se/issues/91)) ([54f301c](https://github.com/benganellison/scouttavling.se/commit/54f301c59bf54ca59985e12507f197f93c035633))
* removed patrols and members can be restored, and are deleted permanently with the personal data ([#62](https://github.com/benganellison/scouttavling.se/issues/62)) ([c258f62](https://github.com/benganellison/scouttavling.se/commit/c258f626dfcd5b7efcc355c69b082df561de0c7a))
* rights in the entry for changes, one rule for site admins' reasons, and one format for the error log ([#92](https://github.com/benganellison/scouttavling.se/issues/92)) ([55304b0](https://github.com/benganellison/scouttavling.se/commit/55304b07f7a0dab1733a614b5095be15b8370f2a))
* station leads decide conflicts and correct scores at their own station ([#29](https://github.com/benganellison/scouttavling.se/issues/29)) ([2493399](https://github.com/benganellison/scouttavling.se/commit/2493399a9ab905c212f2519e1e73adcf36d622db))
* station signs with number and name only, and the volunteers' codes on sheets of their own ([#86](https://github.com/benganellison/scouttavling.se/issues/86)) ([3da52b9](https://github.com/benganellison/scouttavling.se/commit/3da52b99b27e0b2e737e148585492f53fcde02c6))
* the patrol leader, and one home each for patrol status, saving a patrol and personal data ([#32](https://github.com/benganellison/scouttavling.se/issues/32)) ([4fd0813](https://github.com/benganellison/scouttavling.se/commit/4fd08134fb9b69785db8a298c4ad93268cb02a5f))


### Rättat

* an import row without members keeps the patrol's, and the member number goes with the contact ([#35](https://github.com/benganellison/scouttavling.se/issues/35)) ([858fac5](https://github.com/benganellison/scouttavling.se/commit/858fac5b72ccdfcdef2c59dbbe62111fe35679ff))
* **deps:** mysql2 3.27.0, for a high-severity SQL injection advisory ([#21](https://github.com/benganellison/scouttavling.se/issues/21)) ([56b40d7](https://github.com/benganellison/scouttavling.se/commit/56b40d78b94fa4d8d62bf7a2e8b2b803def76eac))
* **field:** a sync under way no longer brings back a forgotten competition ([#28](https://github.com/benganellison/scouttavling.se/issues/28)) ([1cddcad](https://github.com/benganellison/scouttavling.se/commit/1cddcad2b5791f9afead1c12d1870b6ec8c6510a))


### Dokumentation

* feature page with videos, and recorded UATs for new features (ADR-0015) ([#30](https://github.com/benganellison/scouttavling.se/issues/30)) ([1a23fc9](https://github.com/benganellison/scouttavling.se/commit/1a23fc966530d5734ef0e0dd350b608dd3fb0c11))
* glossary, 13 decision records and setup for agent skills ([#11](https://github.com/benganellison/scouttavling.se/issues/11)) ([192e299](https://github.com/benganellison/scouttavling.se/commit/192e2997d07ab3c9bbecbb5165f15bf4250db7ef))

## [0.2.1](https://github.com/benganellison/scouttavling.se/compare/v0.2.0...v0.2.1) (2026-11-09)


### Dokumentation

* **scoutid:** realm scoutid on dev1 and prod; drop phone and post-logout from the request ([#8](https://github.com/benganellison/scouttavling.se/issues/8)) ([8650950](https://github.com/benganellison/scouttavling.se/commit/8650950004aeb07a17a1c9b402df0c778ce3dd15))

## [0.2.0](https://github.com/benganellison/scouttavling.se/compare/v0.1.0...v0.2.0) (2026-11-02)


### Nytt

* **deploy:** pull-based auto deploy, Monday to Thursday; one image for any domain ([#5](https://github.com/benganellison/scouttavling.se/issues/5)) ([8e69ef2](https://github.com/benganellison/scouttavling.se/commit/8e69ef202a1d2f4f9d6b2b7324163f88446dbabf))


### Dokumentation

* credit Erik Rydberg and gokapp, in the app and the repo ([#6](https://github.com/benganellison/scouttavling.se/issues/6)) ([36675db](https://github.com/benganellison/scouttavling.se/commit/36675db7dcbbe9d1fa5e3e1e0afc412d05ab5763))

## 0.1.0 (2026-11-01)


### Nytt

* scouttavling.se v0.1 — first working version ([#1](https://github.com/benganellison/scouttavling.se/issues/1)) ([e47b6dd](https://github.com/benganellison/scouttavling.se/commit/e47b6dd257e1f168c8046b65ac6aa707d231bb36))
