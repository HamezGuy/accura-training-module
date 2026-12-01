# Program deployments and governed authoring

The existing EDC uses its native account, study, source-custody, signature and clinical-duty authorities. Another program runs the same training service against a separate, initially empty PostgreSQL database. Each database binds the issuer, tenant, host, program and identity mode on its first successful migration. Never reuse an EDC database for another host. External credits, acknowledgements and practical observations qualify a program curriculum. A native clinical duty still needs its own approved policy, verified assessment and required signature records.

## Configure a program

Set `TRAINING_PROGRAM_POLICY` to JSON matching `ProgramPolicy` in `src/services/training-program.ts`. The default EDC binding uses program, tenant and host `edc` and issuer `accura-edc`. Select the actual namespace before first startup. A new policy version names the prior version in `supersedes`. Old instances refuse new program grants after activation. New policy versions can remove courses and roles without deleting retained people, completions or approvals.

Each course pins the shared course code, version, release SHA-256, rendered content digest and exact local content revision. Its program policy sets the eligible roles, duties, prerequisites, passing score, validity period, locale and completion method. A policy may specify a renewal notice interval within its validity period. The existing expiration scheduler emits renewal notices into the learner's status feed. Observed tasks also require the assessor's role and a complete rubric. External equivalence decisions require a named credit authority, reviewer roles, maximum source observation age, and both the external course and version.

For an external host, set `mode` to `introspection`, configure the fixed HTTPS `introspectionUrl`, `audience`, and the server-held HTTP Basic value in `TRAINING_HOST_CLIENT_BASIC`. The endpoint accepts a form-encoded opaque access token. Its JSON response supplies `active`, `iss`, `aud`, `sub`, `exp` (Unix seconds), `program`, `tenant`, `host` and `role`. Practical assessment also uses a fixed `membersUrl` with a JSON subject, program, tenant and host lookup and the same live response. The credential belongs to the deployment. Configure external-credit verification credentials separately in `TRAINING_CREDIT_SOURCE_TOKEN`. Neither credential is sent to a learner or placed in policy evidence.

Point `TRAINING_PORTABLE_CATALOG` at the operator-controlled UTF-8 JSON array of `PortableRelease` objects defined in `src/services/training-portable-releases.ts`. Each release includes a source-text digest, provider, license, attribution, locale, accessible text, author, distinct reviewer, dated approval reference, eligible programs and permissions to host and redistribute. Text and display credits are escaped during provisioning. A `linkOut` references a course hosted by its owner. Local review and redistribution permissions apply to the local instructions. The link grants no rights to copy linked material. Use `portableContentDigest(release)` for the projected content digest and `trainingEvidenceHash(release)` for the release digest. On a new course the local revision is one plus the number of inserted slides and questions. A changed release or overlay must pin the revision its database triggers produce. A collision with a pre-existing unbound course stops the migration for reconciliation.

Startup stores the deployment binding and policies alongside the historical records. Existing EDC learner integers keep their prior IDs. Startup links those IDs to the native namespace in a separate table. A release, policy change or replay never re-hashes a historical receipt. For recovery, retain the database and its policies, take the deployment out of service, reconcile the conflicting original and reference with its program owner, then issue a new approved policy version. The program pilot in `tests/integration/program-pilot.test.ts` shows two isolated deployment configurations using identical content bytes.

Operators can group `acc_training_native_identity_reconciliation` by `disposition` to reconcile mapped, missing, conflicting and invalid source IDs. A conflict stays out of the grant path. Preserve the source rows and route the conflicting identity to the program's identity owner before proposing a correction.

## Public routes

All routes use the authenticated identity. Program routes live under `/api/training/program`.

| Route | Result |
| --- | --- |
| GET /self | Current host identity and stable internal person reference |
| GET /curriculum | Applicable releases, prerequisites, methods, rights attribution, availability and recorded credit |
| GET /courses/:id/progress | Current slide, acknowledgement and practical outcome for this learner and release |
| POST /courses/:id/progress | Save a validated slide index, exact content revision and UUID idempotency key |
| POST /courses/:id/acknowledge | Record the learner's reason for acknowledging this release after opening the lesson |
| POST /courses/:id/observe | Record an independently assessed mapped person's complete rubric and reason, including remediation |
| POST /credits/observe | Verify a named external decision and record its acceptance or revocation under an approved equivalence |
| GET /status-events?after=0 | Read up to 100 committed notices for the authenticated person using its decimal-string cursor |

For quiz releases use `GET /api/training/courses/:id/content`, `POST /api/training/start/:id` and `POST /api/training/submit-quiz/:id`. The standard learner DTO binds the grade to the started cycle, exact revision, and server-issued receipt. External program instances expose only the program, course-content, start, submit and personal history routes. A current source failure or withheld grant returns an explicit error.

## AI drafting

`POST /api/training/material-drafts/assist` accepts `training-authoring-request/1`. Read the shared contract under `@accura-trial/shared-types/training-governance`. A native source authority must confirm the exact study/site, arms and pinned originals. Set `TRAINING_AUTHORIZED_SOURCE_CATALOG` to a server-controlled UTF-8 JSON array of `AuthorizedSource` objects. Each entry binds a program namespace, native scope, exact original text bytes, SHA-256, provider/version, license, attribution, locale, accessibility, withdrawal, expiry and approved purposes. Approve model identity as `provider/model` and individually authorize the objectives sent to that provider. The current adapter supports whole UTF-8 text originals. Other file types require a separately reviewed source adapter.

Configure `TRAINING_AUTHORING_PROVIDER`, `TRAINING_AUTHORING_MODEL`, `TRAINING_AUTHORING_ENDPOINT` (fixed HTTPS gateway) and `TRAINING_AUTHORING_TOKEN`. The gateway receives `training-model-draft/1` with model identity, versioned instructions, approved objective, locale and the permitted file IDs/text. The idempotency key binds actor, program, request and model. It returns `training-model-draft-result/1` with the same provider/model, status `draft` and structured `material`. Each lesson cites line numbers in the retained text. Every assessed question needs an answer rationale. An abstention or unavailable model produces no new course or grade.

The service retains the request, model identity, versioned template, rights, original digests and generated output digest. A human correction retains the previous draft reference and output digest. An independent authorized native reviewer accepts the current draft before its author publishes. Current hosting rights are checked when published content is used. Previously retained drafts and receipts remain available to authorized historical inspection after withdrawal. An outage of the model itself does not interrupt published playback.

The tests use synthetic identities, source rights and non-production approvals. Before using real material, content owners supply the actual license, permissions and independent approval. Four unreviewed legacy seed course codes (GCP-101, CFR11-101, LOGIN-NAV and E-SIGN) require a governed release for production training or duty credit.
