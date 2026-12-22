# github-actions

The GitHub Actions the tinkerbench-studio repositories share. Each began as a script in one repository that another had copied or needed; here there is one copy, with its tests.

| Action | What it does | Needs a checkout |
| --- | --- | --- |
| [`verified-tree`](verified-tree/action.yml) | Says whether the commit a push put on main holds exactly the files a pull request's CI already passed for, so the push's run can skip testing them again | No |
| [`changes`](changes/action.yml) | Lists the files a change touches and answers the repository's own yes-or-no questions about them, so a workflow starts only the jobs the change needs | Yes |
| [`migration-numbers`](migration-numbers/action.yml) | Checks that a folder of D1 migrations is numbered once each | Yes |
| [`d1-migrations-apply`](d1-migrations-apply/action.yml) | Applies a D1 database's pending migrations, and waits and applies again when D1 refuses them for load (code 7429) | Yes |
| [`release-version`](release-version/action.yml) | Says whether a push raised a package's version and no tag names it yet, so a workflow can tag, release and publish it | Yes |
| [`version-check`](version-check/action.yml) | Fails a pull request that changes a version the repository raises after the merge, so two pull requests cannot take the same next version | Yes |
| [`version-raise`](version-raise/action.yml) | After a merge that changed the paths you name, raises the version in every copy the repository keeps (the minor or major for a `release:minor` or `release:major` label), or with `prerelease` writes `<next version>-<identifier>.<n>`, for the workflow to commit, tag and release | Yes |
| [`untrusted-pool-check`](untrusted-pool-check/action.yml) | Fails a job that runs on the runner pool for untrusted pull request code and names an environment or a secret | Yes |
| [`node-install`](node-install/action.yml) | Installs `node_modules` with `npm ci`, or by hard-linking a tree a self-hosted runner already holds | Yes |
| [`node-install/warm-workerd`](node-install/warm-workerd/action.yml) | Reads workerd's binary through before the tests that start it | Yes |

Nothing here installs a package: the actions run on Node from a bare checkout of this repository, and the tests are `node --test`. All but `node-install` are JavaScript actions on the runner's own Node 24 (`using: node24`), which a self-hosted runner must be recent enough to have; `node-install` runs on the job's Node.

## Using one

Name the action by its folder and pin it to a commit, with the version in a comment, as the other actions in these repositories are pinned:

```yaml
- uses: tinkerbench-studio/github-actions/verified-tree@<commit sha> # v1.0.0
```

This repository is public, so a workflow in any repository, public or private, can use these actions. It has to be: a public repository can use an action only from a public one, and some of the organisation's repositories (`drawing-board`, `marketplace`, `tick-it-claude-mod`) are public.

## verified-tree

A merge queue that brings a pull request up to date before it merges has already tested the tree that lands on main. A squash gives main a new commit, so GitHub holds no pass for that commit, but its tree is the pull request head's. This action asks GitHub for that evidence. It never asks whether the queue did the merge: a merge that went round the queue has no such evidence and is tested in full, and one that has it is as safe as a queued one.

A commit is verified when all of these hold ([`verified-tree.mjs`](verified-tree/verified-tree.mjs)):

1. It is the merge commit of exactly one merged pull request into this branch, from a branch of this repository.
2. Its tree is the pull request head's tree.
3. The pull request's head held every commit of the branch as it stood before the merge.
4. The newest run of the workflow for that head is complete and succeeded, and in it the gate job succeeded. A skipped gate is not a pass.
5. The commit before it on the branch is verified too: its own push run succeeded, or, while that run has not finished, the same evidence holds for it.

Anything else, and anything GitHub cannot be asked, answers `verified: false` with the reason, and the run tests everything. The step never fails a job.

```yaml
permissions:
  contents: read
  pull-requests: read
  actions: read

jobs:
  changes:
    runs-on: ubuntu-latest
    outputs:
      verified: ${{ steps.tree.outputs.verified }}
    steps:
      - id: tree
        uses: tinkerbench-studio/github-actions/verified-tree@<commit sha>
        with:
          workflow: ci.yml # this workflow's file
          gate: qa # the job a pull request must pass

  tests:
    needs: changes
    if: ${{ needs.changes.outputs.verified != 'true' }}
```

What a workflow must keep true for this to be sound:

- **The gate job runs on every pull request and is not itself skipped on a pull request.** Jobs it `needs` may be skipped for a change that cannot affect them; point 5 covers those.
- **A push run that skips its tests still concludes `success`.** The next merge reads that run as "main was good" (point 5), and a workflow that deploys from the push run's success keeps doing so.
- **Whatever only the push run did still happens.** A baseline it uploaded, or a job that runs on main alone, needs another home or stays outside the `if`.
- **A run started by hand (`workflow_dispatch`) is never verified**, so it is the way to test main in full.

## changes

Each repository keeps its questions in one JSON file, so "documentation" is defined once there:

```json
{
  "outputs": {
    "docs_only": { "every": ["/docs/**", "*.md", "/.claude/**"], "except": ["/docs/**/*.test.ts"] },
    "storybook": { "any": ["/stories/**", "/components/**"] }
  }
}
```

- `every` is true when the change lists at least one file and every file matches a glob. A file an `except` glob matches does not count as matching.
- `any` is true when some file matches a glob and no `except` glob.
- A change that could not be listed (a push, a diff git cannot read) or that lists nothing is never guessed at: `every` answers false and `any` answers true, the answers that run the work. `"unlisted": true` or `false` on a question sets another.

The globs are the ones Tick-it's merge rules use ([`lib/glob.mjs`](lib/glob.mjs)): `*` stays inside a path segment, `**` crosses them, and a glob matches at any depth unless it starts with `/`.

```yaml
- uses: actions/checkout@<commit sha>
  with:
    fetch-depth: 0
- id: changes
  uses: tinkerbench-studio/github-actions/changes@<commit sha>
  with:
    config: .github/changes.json
    base: ${{ github.event_name == 'pull_request' && format('origin/{0}', github.base_ref) || '' }}
- if: ${{ steps.changes.outputs.docs_only != 'true' }}
  run: npm run typecheck
```

`first-parent: true` compares a pull request's merge commit with its first parent instead, which needs only `fetch-depth: 2`. The step also sets `listed`, `count` and `files-path`, a file with the changed files one a line, for a later step with questions a glob cannot answer.

## migration-numbers

```yaml
- uses: tinkerbench-studio/github-actions/migration-numbers@<commit sha>
  with:
    directory: apps/mcp/migrations
```

| Input | For |
| --- | --- |
| `directory` | The migrations folder; `migrations` when left out |
| `contiguous` | `true` to also require the numbers to run from 0001 with no gaps |
| `shared` | JSON naming the files allowed to share a number, for a clash that already ran everywhere: `{"0026": ["0026_a.sql", "0026_b.sql"]}` |
| `against`, `base` | Adds the migrations `against` (such as `origin/main`) gained since `base` (such as `HEAD^1`), so a pull request's run sees what merged after its merge commit was made |
| `pull-request-files` | A JSON file of a pull request's files as GitHub's API lists them, applied to the checkout: for checking open pull requests against the latest main |

[`migration-numbers.mjs`](migration-numbers/migration-numbers.mjs) imports nothing, so a repository's own test can run the same check.

## d1-migrations-apply

```yaml
- uses: actions/checkout@<commit sha>
- run: npm ci # wrangler has to be installed: the action runs `npx wrangler`
- uses: tinkerbench-studio/github-actions/d1-migrations-apply@<commit sha>
  env:
    CLOUDFLARE_API_TOKEN: ${{ secrets.CLOUDFLARE_API_TOKEN }}
    CLOUDFLARE_ACCOUNT_ID: ${{ vars.CLOUDFLARE_ACCOUNT_ID }}
  with:
    database: DB
    config: wrangler.generated.toml
```

| Input | For |
| --- | --- |
| `database` | The D1 database's name, or its binding in the config, as `wrangler d1 migrations apply` takes it. Letters, digits, `_`, `.` and `-`; anything else is refused |
| `config` | The wrangler config file; wrangler finds its own when left out |
| `remote` | `true` (the default) for the deployed database, `false` for wrangler's local one |
| `working-directory` | The folder wrangler runs in; the repository's root when left out |
| `waits` | Seconds to wait before each further attempt, separated by commas: `15,30,60,120` (the default) is five attempts in all. `0` for no wait, empty for no retry. Anything else is refused |

The output `attempts` is how many times wrangler ran, the one that worked included.

D1 refuses a run of migrations for load now and then, and answers with Cloudflare's code 7429 in one of two messages: `D1 DB exceeded its CPU time limit and was reset` (one statement was too much) and `D1 DB is overloaded. Too many resources consumed within a 10 second window` (a run of small statements was). `wrangler d1 migrations apply` records each migration it finishes, so an attempt after a failure starts at the first one not yet applied. The second message clears with time. The first fails the same way again, so it is given up on after the last wait, and the step fails with wrangler's own text. **Only code 7429 is retried**: any other failure fails the step at once.

A retry runs the migration it stopped at again from its start, so a file that changes several things must be safe to run twice, or be one change per file. A migration that keeps meeting the CPU-time message is too heavy for one request and needs rewriting, not waiting for.

wrangler's output is passed on as it comes. The arguments reach `npx` as an array and never through a shell, and the credentials stay in the step's environment: the action takes none as an input.

[`apply.mjs`](d1-migrations-apply/apply.mjs) imports nothing, so a repository whose deploy is a script and not a workflow step can run the same logic.

## node-install

```yaml
- uses: actions/checkout@<commit sha>
- uses: tinkerbench-studio/github-actions/node-install@<commit sha>
  with:
    node-version: 22
    store: ${{ github.event_name == 'pull_request' && 'use' || 'never' }}
```

On a GitHub-hosted runner, and whenever `store` is not `use`, this is `npm ci`. On a self-hosted runner with `store: use` it keeps one prepared `node_modules` per lockfile and Node version under `<cache-dir>/node_modules/<owner>/<name>` (the store is kept per repository, from `GITHUB_REPOSITORY`; a run never links a tree another repository stored, and a run without a valid `GITHUB_REPOSITORY` has no store and runs `npm ci`) and hard-links it into the checkout, which writes directory entries and no file contents. Whatever goes wrong with the store, the job falls back to `npm ci` with a warning.

**Any job on a shared runner can write the store, so say `use` only for runs nothing trusts.** A push to `protected-ref` (main unless you name another) never links from the store or adds to it, whatever `store` says: that run is what a deploy trusts, so it installs from the lockfile. It does remove the stored trees of other lockfiles, but only its own repository's, plus trees stored before the per-repository layout; other repositories' trees stay.

`max-age-days` (default `7`) bounds the store on the runs that use it: after the install, a run with `store: use` removes its own repository's trees no job has used for that many days, by the time a link last wrote (else when the tree was stored). The tree the run linked or stored is never removed, and a tree whose time cannot be read is left in place. A job that is linking a tree as it is removed finds its `cp -al` fail and falls back to `npm ci` with a warning, as it does for any store it cannot use. `0` or empty removes nothing by age; a GitHub-hosted runner, a run without `store: use` and a push to `protected-ref` do none (that push keeps its own removal of other lockfiles' trees). The summary line counts these trees in its `removed N old tree(s)`.

`ignore-scripts` (default `false`) set to `true` runs `npm ci --ignore-scripts`, so no dependency's install script runs. The store key includes it: a tree installed without its scripts is never linked into a run that runs them, nor the other way round. Every `npm ci` the action runs also gets `--no-audit --no-fund`, whatever `ignore-scripts` says: they only change what npm prints and whether it asks the registry for an audit, not what it installs.

`npm-version` runs `ci` with that npm through `npx`, for a tree the runner's own npm cannot install. `node-auth-token` reaches npm as `NODE_AUTH_TOKEN`, for a private registry. Leave `node-version` and `node-version-file` out when the job has set Node up already.

## release-version

Decides; the workflow does the rest. The step reads the version in each file you name, compares the first with the commit before the push, and asks the remote whether the version's tag exists. It tags and publishes nothing, because `npm publish` needs `setup-node`'s registry configuration and a tag made with `GITHUB_TOKEN` starts no workflow, so the job that releases must also publish.

```yaml
on:
  push:
    branches: [main]
    tags: ['v*'] # a tag pushed by hand still runs your publish job

jobs:
  release:
    if: github.event_name == 'push' && github.ref == 'refs/heads/main'
    needs: check
    runs-on: ubuntu-latest
    concurrency:
      group: release
      cancel-in-progress: false
    permissions:
      contents: write
      packages: write
    steps:
      - uses: actions/checkout@<commit sha>
        with:
          fetch-depth: 0
      - uses: actions/setup-node@<commit sha>
        with:
          node-version: 22
          registry-url: https://npm.pkg.github.com
          scope: '@tinkerbench-studio'
      - id: version
        uses: tinkerbench-studio/github-actions/release-version@<commit sha>
        with:
          files: |
            package.json
            .claude-plugin/plugin.json
          before: ${{ github.event.before }}
      - if: steps.version.outputs.release == 'true'
        run: gh release create "${{ steps.version.outputs.tag }}" --target "$GITHUB_SHA" --title "${{ steps.version.outputs.tag }}" --generate-notes
        env:
          GH_TOKEN: ${{ github.token }}
      - if: steps.version.outputs.release == 'true'
        run: npm publish
        env:
          NODE_AUTH_TOKEN: ${{ secrets.GITHUB_TOKEN }}
```

| Input | For |
| --- | --- |
| `files` | The JSON manifests whose `version` must agree, one a line or comma-separated; `package.json` when left out. The first is compared with the commit before the push. The step fails when they disagree |
| `before` | The commit before the push, `${{ github.event.before }}`. Left out, all zeros, a commit the checkout does not hold, or a manifest that had no version there: the tag alone decides |
| `tag-prefix` | What a tag puts before the version; `v` when left out |

| Output | Is |
| --- | --- |
| `release` | `true` or `false` |
| `version`, `tag` | The version in the files, and the tag it would be released as |
| `reason` | One line saying why |

A version is released when no tag names it and this push changed it. A push that leaves the version as it was releases nothing, so a version merged before the workflow existed is tagged by hand once. When the remote cannot be asked the answer is `false`, and the step never guesses. The checkout needs the commit before the push (`fetch-depth: 0`, or `2` for a push of one commit); without it the tag decides, which releases a version that has no tag even when this push did not change it.

[`release-version.mjs`](release-version/release-version.mjs) imports nothing, so a repository's own test can run the same decision.

## version-check and version-raise

For a repository where a pull request never changes the version: `version-check` fails one that does, and after the merge `version-raise` raises it. Without them, a pull request that forgets the raise ships nothing, and two open at once can both take the same next version.

A version can live in several copies that must agree: a plugin's `plugin.json` and its `package.json`, or a constant in the code that a server checks. Both actions take the same `copies` input, one a line. A path alone is a JSON manifest's top-level `version`. A path, whitespace and a regular expression is any other file: the expression must match the file once and have one capture group, the version.

```yaml
copies: |
  .claude-plugin/plugin.json
  hooks/state.ts MOD_VERSION = '([^']+)'
  tests/contract-fixtures.json "modVersion": "([^"]+)"
```

`version-raise` edits the files and does nothing else: the workflow commits, tags and releases, as with `release-version`. A version kept apart from another (a package and the plugin it ships, each with its own number) is a second `version-raise` step with its own `copies` and `paths`: in the same run, each raises its own copies only when the merge touched its own paths.

It raises the patch, or more when the merged pull request asks: a `release:minor` label raises the minor and `release:major` the major (the larger wins, over `part` too). Any other label that starts with `release:` fails the step, naming it, so a misspelt label cannot ship as a patch; other labels are not read. Give the labels with `labels`, or give `token` and the action reads the labels of the pull request merged as `after` (a push that came from no pull request has none). When the labels cannot be read the step fails rather than guess the part.

```yaml
on:
  pull_request:
  push:
    branches: [main]

jobs:
  version:
    if: github.event_name == 'pull_request'
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@<commit sha>
        with:
          fetch-depth: 0
      - uses: tinkerbench-studio/github-actions/version-check@<commit sha>
        with:
          copies: |
            package.json
            plugin/.claude-plugin/plugin.json

  release:
    if: github.event_name == 'push'
    runs-on: ubuntu-latest
    concurrency:
      group: release
      cancel-in-progress: false
    permissions:
      contents: write
      # For version-raise's token, to read the merged pull request's labels.
      pull-requests: read
    steps:
      - uses: actions/checkout@<commit sha>
        with:
          ref: main
          fetch-depth: 0
      # A push made with GITHUB_TOKEN starts no workflow, but skip the raise commit anyway if this job is ever run on it.
      - id: own
        run: git log -1 --format=%s "$GITHUB_SHA" | grep -q '^Raise the version to ' && echo skip=true >> "$GITHUB_OUTPUT" || true
      - id: raise
        if: steps.own.outputs.skip != 'true'
        uses: tinkerbench-studio/github-actions/version-raise@<commit sha>
        with:
          copies: package.json
          paths: |
            /src/**
            /package.json
            /package-lock.json
            /plugin/**
          before: ${{ github.event.before }}
          # Reads the merged pull request's release:minor or release:major label.
          token: ${{ github.token }}
      # The plugin's own number, raised only when the merge touched the plugin.
      - id: plugin
        if: steps.own.outputs.skip != 'true'
        uses: tinkerbench-studio/github-actions/version-raise@<commit sha>
        with:
          copies: plugin/.claude-plugin/plugin.json
          paths: /plugin/**
          before: ${{ github.event.before }}
      - if: steps.raise.outputs.raised == 'true'
        env:
          GH_TOKEN: ${{ github.token }}
          VERSION: ${{ steps.raise.outputs.version }}
        run: |
          git config user.name "github-actions[bot]"
          git config user.email "41898282+github-actions[bot]@users.noreply.github.com"
          git commit -am "Raise the version to $VERSION"
          git push origin HEAD:main
          gh release create "v$VERSION" --target "$(git rev-parse HEAD)" --title "v$VERSION" --generate-notes
```

### A prerelease

A repository that holds its releases keeps the last released version on its default branch and marks each merge between releases as a prerelease: a tag such as `v0.50.44-pre.2` on a commit that is not pushed to the branch. With `prerelease: pre` the copies are written as `<the version part raises them to>-pre.<n>` instead, `n` being one more than the highest `n` among the tags `<tag-prefix><that version>-pre.<n>` (compared as a number, so `pre.10` follows `pre.9`; tags of another version or identifier, or not on that pattern, are not counted) and 1 when there is none. The `release:` labels are not read, so every prerelease between two releases has the same base version. The action still only edits the files: the job commits them off the branch, tags and publishes. The checkout needs the tags (`fetch-tags: true` with `fetch-depth: 0`), since the number comes from them.

```yaml
  prerelease:
    if: github.event_name == 'push'
    runs-on: ubuntu-latest
    permissions:
      contents: write
    steps:
      - uses: actions/checkout@<commit sha>
        with:
          fetch-depth: 0
          fetch-tags: true
      - id: raise
        uses: tinkerbench-studio/github-actions/version-raise@<commit sha>
        with:
          copies: package.json
          paths: /src/**
          before: ${{ github.event.before }}
          prerelease: pre
      - if: steps.raise.outputs.raised == 'true'
        env:
          GH_TOKEN: ${{ github.token }}
          VERSION: ${{ steps.raise.outputs.version }}
        run: |
          git config user.name "github-actions[bot]"
          git config user.email "41898282+github-actions[bot]@users.noreply.github.com"
          # The commit is never pushed to the branch: only the tag reaches the repository.
          git commit -am "Prerelease $VERSION"
          git tag "v$VERSION"
          git push origin "v$VERSION"
          gh release create "v$VERSION" --target "$(git rev-parse HEAD)" --title "v$VERSION" --prerelease --generate-notes
```

| Input | Of | For |
| --- | --- | --- |
| `copies` | both | The copies of the version, as above; `package.json` when left out. Every copy must hold the same version, or the step fails naming each |
| `base` | `version-check` | The branch the pull request goes into, as a ref the checkout holds; `origin/` and the pull request's base branch when left out, else `origin/main` |
| `paths` | `version-raise` | Globs, one a line or comma-separated, of the files whose change raises the version; `**` (any file) when left out. A glob matches at any depth unless it starts with `/` |
| `before` | `version-raise` | The commit before the merge, `${{ github.event.before }}`. Left out, all zeros or a commit the checkout does not hold: nothing is raised, and the reason says why |
| `after` | `version-raise` | The commit after the merge; `HEAD` when left out |
| `part` | `version-raise` | `patch` (the default), `minor` or `major`. Anything else fails the step. A `release:` label that asks for a larger part raises that one instead |
| `labels` | `version-raise` | The merged pull request's labels, one a line or comma-separated. `release:minor` and `release:major` raise that part; any other `release:` label fails the step, naming it. Left out, read with `token`, or none |
| `prerelease` | `version-raise` | A prerelease identifier such as `pre`: a lowercase letter, then lowercase letters or digits. Set, the copies are written as `<the version part raises them to>-<identifier>.<n>` and the `release:` labels are not read (see "A prerelease"). Left out, the copies hold the full version |
| `tag-prefix` | `version-raise` | What a release tag starts with; `v` when left out. Read only with `prerelease` |
| `token` | `version-raise` | A token that can read pull requests (`${{ github.token }}` with `pull-requests: read`), to read the labels of the pull request merged as `after` when `labels` is left out. Left out with `labels`: no label is read. When the labels cannot be read the step fails |

| Output | Of | Is |
| --- | --- | --- |
| `ok` | `version-check` | `true` when the pull request left the version as it was. The step fails otherwise |
| `raised` | `version-raise` | `true` when the copies were raised and written |
| `prerelease` | `version-raise` | `true` when the copies were written as a prerelease, `false` otherwise |
| `version`, `previous` | `version-raise` | The version written (the prerelease version when `prerelease` is `true`) and the version the copies held before; empty when nothing was raised |
| `reason` | both | One line saying why |

`version-check` fails when it cannot find the merge base (check out with `fetch-depth: 0`) or cannot read a copy: a check that cannot tell does not pass. A copy the base did not have, or held in a form the pattern does not match, is one the pull request adds, and passes. `version-raise` raises nothing when it cannot list the files the merge changed, and fails when a copy cannot be read, the copies disagree, the version is not `major.minor.patch`, a `release:` label is unknown, or the labels cannot be read; with `prerelease` it also fails, writing nothing, for a wrong identifier, copies that already hold a prerelease, or tags it cannot list. The logic is in [`version-copies.mjs`](lib/version-copies.mjs), [`check.mjs`](version-check/check.mjs) and [`raise.mjs`](version-raise/raise.mjs), which read nothing themselves.

## untrusted-pool-check

A self-hosted pool that runs pull request code keeps what one job leaves behind for the next, so a job there must hold no secret and name no environment. This action reads every `.yml` and `.yaml` file of the workflows folder and fails the step, naming each file and job that breaks that rule.

```yaml
- uses: actions/checkout@<commit sha>
- uses: tinkerbench-studio/github-actions/untrusted-pool-check@<commit sha> # v1.9.0
  with:
    pool-variables: CI_RUNNER # the default
    allowed-secrets: '' # GITHUB_TOKEN is always allowed
```

| Input | For |
| --- | --- |
| `pool-variables` | The names of the repository variables that pick the untrusted pool, one a line or comma-separated; `CI_RUNNER` when left out |
| `allowed-secrets` | Secrets a job on the pool may name, one a line or comma-separated. `GITHUB_TOKEN` is always allowed |
| `directory` | The folder of workflow files; `.github/workflows` when left out |

**A job is on the pool** when its `runs-on` reads `vars.<pool variable>`, alone or inside a larger expression (`vars.CI_RUNNER || 'ubuntu-latest'` counts: it can run there), or when `runs-on` reads the job's matrix and the matrix does. A job that calls a reusable workflow is on it when its `with` hands a pool variable on. When `runs-on` takes the runner from something the file does not settle (`inputs`, `needs`, `env`, `steps`, the event's inputs or payload, or a variable named at run time), the job may be on the pool, so it must hold nothing either.

**It breaks the rule** when it has an `environment:`, or names a secret that is not allowed anywhere in the job or in the workflow's own `env`, which reaches every job. `secrets: inherit`, `toJSON(secrets)` and a secret named at run time are every secret, which no allow-list covers.

A file the action cannot read fails the step too, as does a folder with no workflow in it. The action installs nothing, so [`yaml.mjs`](untrusted-pool-check/yaml.mjs) is its own reader of YAML: it takes what workflows are written in, anchors included, and refuses tags, `? ` keys, `<<` merge keys, directives, a second document, a repeated anchor, the line breaks U+0085, U+2028 and U+2029, and tabs used as indentation.

**What it does not see:** a `runs-on` that names the pool's labels themselves instead of the variable; and a reusable workflow of another repository, which is not read. It reads the files of the checkout, so it guards against mistakes and not against a pull request that edits the workflow running it: keep secrets in environments limited to protected branches for that.

## Releases

Each release is a tag `v<version>` and a GitHub release, made when a push to `main` raises `version` in `package.json` ([`ci.yml`](.github/workflows/ci.yml), the `release` job, which uses [`release-version`](release-version/action.yml)). A pull request that changes an action raises it: the minor for a new action or input, the major for a breaking change. Nothing is published to a registry, because a workflow pins a commit, `@<commit sha> # v1.1.0`, and the tag is how a person finds which commit that is. A commit that does not raise the version is not released; run the CI workflow by hand on `main` to release a version that no push raised.

## Changing an action

- `npm test` runs every `*.test.mjs`. CI runs them on Node 22 and 24, then uses each action once as a workflow would.
- A change here reaches no repository until that repository's pin moves, so a pull request there is what proves it.
- `verified-tree` decides what main's runs skip, and in a repository that deploys from that run, what is deployed without a second test. Review a change to it as you would a change to that deploy.
