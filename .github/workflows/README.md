# GitHub Actions

| Workflow | Runs on | What it does |
|---|---|---|
| [CI](./ci.yml) | push and pull request to `main`, manual | Lint, typecheck (TypeScript, the stx templates, translation keys, docs links and build), unit and feature tests, and the seeded browser acceptance journeys, side by side. On `main`, a green run hands its commit to Deploy. |
| [Deploy](./deploy.yml) | called by CI, manual | Builds `.env` from the `production` environment's secrets and variables and deploys the site and the docs to the Hetzner server over SSH with `buddy deploy`, then checks the live site and puts the previous release back if a check it cannot trade without fails. |
| [Uptime](./uptime.yml) | every 20 minutes, manual | Checks that the live site renders and that every service in `/api/health` is up. |
| [Release](./release.yml) | a `v*` tag, manual | Creates the GitHub release for the tag with the changes since the previous one. |
| [Docs screenshots and stories](./docs-media.yml) | nightly, manual | Captures every screen and records every user story against seeded demo data, and publishes them as the `docs-media` release asset the docs build fetches. |
| [Mobile builds](./mobile-build.yml) | push and pull request to `main`, building only when they touch a path in `.github/mobile-paths.yml`; manual | Checks paths before queuing the [iOS and Android builds and installed journeys](./mobile-matrix.yml). |
| [Desktop build](./desktop-build.yml) | push and pull request to `main`, manual | Builds the macOS Craft desktop app. |
| [Prepare Android release bundle](./android-release.yml) | manual | Signs and verifies an Android App Bundle for Google Play. |
| [Hosted iOS payment acceptance](./ios-hosted-payment.yml) | manual | Pays in the installed iOS app against the Stripe sandbox and checks the return. |
| [Verify group shares in Stripe sandbox](./group-share-sandbox.yml) | manual | Group payments, merchant transfers and reversals in USD and EUR, and two diners in separate browsers. |
| [Build road graphs](./road-graphs.yml) | manual | Builds the regional OSRM road graphs for private routing. |
| [Build demo history routes](./demo-history-routes.yml) | manual | Generates the routes the demo order history draws, through private OSRM. |
| [Build Ventura address index](./ventura-addresses.yml) | manual | Extracts the Ventura County rooftop addresses from the USDOT National Address Database. |
| [Buddy Bot](./buddy-bot.yml) | every two hours, nightly, manual | Dependency update pull requests and the dashboard that tracks them; nightly, closes the ones already landed and deletes their branches. |
| [Pull Request Labeler](./labeler.yml) | pull request | Labels pull requests from `.github/labeler.yml`. |
