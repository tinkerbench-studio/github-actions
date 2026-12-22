import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

import { expect } from '../lib/expect.mjs'
import { checkFiles, checkWorkflow, expressions, names, references } from './check.mjs'

/** A workflow of one job, `build`, with these lines, and `top` at the workflow's level. */
const workflow = (lines, top = '') => `on: pull_request\n${top}jobs:\n  build:\n${lines.replace(/^/gm, '    ')}\n`
const POOL = "runs-on: ${{ vars.CI_RUNNER || 'ubuntu-latest' }}"
const TRUSTED = "runs-on: ${{ vars.CI_TRUSTED_RUNNER || 'ubuntu-latest' }}"
const SECRET = 'env:\n  TOKEN: ${{ secrets.DEPLOY_TOKEN }}'
const problems = (text, options) => checkWorkflow(text, options).map(found => found.problem)
const onPool = (lines, top, options) => problems(workflow(`${POOL}\n${lines}`, top), options)
const NAMED = 'runs on the untrusted pool and names the secret DEPLOY_TOKEN'

describe('a job on the untrusted pool', () => {
  it('fails when it names an environment, as a name or a mapping or an expression', () => {
    for (const environment of ['environment: production', 'environment:\n  name: production\n  url: https://example.com', 'environment: ${{ inputs.stage }}']) {
      expect(checkWorkflow(workflow(`${POOL}\n${environment}`))).toEqual([{ job: 'build', problem: 'runs on the untrusted pool and names an environment' }])
    }
  })

  it('fails when it names a secret, wherever in the job it does', () => {
    for (const lines of [
      SECRET,
      'steps:\n  - uses: x/y@1\n    with:\n      token: ${{ secrets.DEPLOY_TOKEN }}',
      'steps:\n  - run: |\n      # a comment in a script is still expanded: ${{ secrets.DEPLOY_TOKEN }}\n      make',
      "env:\n  TOKEN: ${{ secrets['DEPLOY_TOKEN'] }}",
      'env:\n  TOKEN: ${{ SECRETS.DEPLOY_TOKEN }}',
      "env:\n  TOKEN: ${{ format('{0}}}', secrets.DEPLOY_TOKEN) }}",
      'container:\n  image: node\n  credentials:\n    password: ${{ secrets.DEPLOY_TOKEN }}',
      "if: secrets.DEPLOY_TOKEN != ''",
      "steps:\n  - if: secrets.DEPLOY_TOKEN != ''\n    run: make",
    ]) {
      expect(onPool(lines)).toEqual([NAMED])
    }
  })

  it('fails when the workflow’s own env names a secret, which reaches every job', () => {
    expect(onPool('steps: []', 'env:\n  TOKEN: ${{ secrets.DEPLOY_TOKEN }}\n')).toEqual([NAMED])
  })

  it('fails when it takes every secret, or one named at run time', () => {
    for (const value of ['toJSON(secrets)', 'secrets[matrix.key]', 'secrets.*']) {
      expect(onPool(`env:\n  ALL: \${{ ${value} }}`)).toEqual(['runs on the untrusted pool and reads every secret, or one named at run time'])
    }
  })

  it('passes with GITHUB_TOKEN, a variable, and words that only look like a secret', () => {
    const lines = [
      'env:',
      '  TOKEN: ${{ secrets.GITHUB_TOKEN }}',
      '  OTHER: ${{ github.token }}',
      '  ACCOUNT: ${{ vars.ACCOUNT_ID }}',
      "  WORDS: ${{ format('secrets.DEPLOY_TOKEN {0}', github.sha) }}",
      'steps:',
      '  # ${{ secrets.DEPLOY_TOKEN }} in a YAML comment is not part of the workflow',
      '  - run: rm -f worker-secrets.json && echo secrets.DEPLOY_TOKEN',
    ].join('\n')
    expect(onPool(lines)).toEqual([])
  })

  it('is one however runs-on reads the variable', () => {
    for (const runsOn of [
      'runs-on: ${{ vars.CI_RUNNER }}',
      'runs-on: ${{ vars.ci_runner }}',
      "runs-on: ${{ vars['CI_RUNNER'] }}",
      "runs-on: ${{ vars.CI_RUNNER && format('{0}-d1', vars.CI_RUNNER) || 'ubuntu-latest' }}",
      'runs-on: ${{ vars.CI_TRUSTED_RUNNER || vars.CI_RUNNER }}',
      'runs-on: [self-hosted, "${{ vars.CI_RUNNER }}"]',
      'runs-on:\n  group: small\n  labels: ${{ vars.CI_RUNNER }}',
      'runs-on: ${{ matrix.runner }}\nstrategy:\n  matrix:\n    runner: ["${{ vars.CI_RUNNER }}", ubuntu-latest]',
    ]) {
      expect(problems(workflow(`${runsOn}\n${SECRET}`))).toEqual([NAMED])
    }
  })

  it('is one when a reusable workflow call hands the pool variable on', () => {
    const call = 'uses: ./.github/workflows/build.yml\nwith:\n  runner: ${{ vars.CI_RUNNER }}'
    expect(problems(workflow(`${call}\nsecrets: inherit`))).toEqual(['runs on the untrusted pool and hands every secret on (secrets: inherit)'])
    expect(problems(workflow(`${call}\nsecrets:\n  token: \${{ secrets.DEPLOY_TOKEN }}`))).toEqual([NAMED])
    expect(problems(workflow('uses: ./.github/workflows/deploy.yml\nsecrets: inherit'))).toEqual([])
  })

  it('is one when a call takes the pool variable from its matrix', () => {
    for (const matrix of ["runner: ['${{ vars.CI_RUNNER }}']", "include:\n      - runner: ${{ vars.CI_RUNNER }}"]) {
      const call = `strategy:\n  matrix:\n    ${matrix}\nuses: o/r/.github/workflows/x.yml@v1\nwith:\n  runner: \${{ matrix.runner }}\nsecrets: inherit`
      expect(problems(workflow(call))).toEqual(['runs on the untrusted pool and hands every secret on (secrets: inherit)'])
    }
  })

  it('takes its pool variables and allowed secrets from the options', () => {
    const text = workflow(`runs-on: \${{ vars.PR_POOL }}\n${SECRET}`)
    expect(problems(text)).toEqual([])
    expect(problems(text, { poolVariables: ['CI_RUNNER', 'PR_POOL'] })).toEqual([NAMED])
    expect(onPool(SECRET, '', { allowedSecrets: ['deploy_token'] })).toEqual([])
  })
})

describe('a job that is not on the pool', () => {
  it('passes on the trusted pool with an environment and a secret', () => {
    expect(checkWorkflow(workflow(`${TRUSTED}\nenvironment: production\n${SECRET}`))).toEqual([])
  })

  it('passes on a GitHub-hosted runner, a literal matrix and a variable of another pool', () => {
    for (const runsOn of [
      'runs-on: ubuntu-latest',
      'runs-on: ${{ matrix.os }}\nstrategy:\n  matrix:\n    os: [ubuntu-latest, macos-latest]',
      'runs-on: ${{ vars.CI_RUNNER_LARGE }}',
      'runs-on: ${{ matrix.os }}\nstrategy:\n  matrix:\n    os: [ubuntu-latest]\n    shard: ${{ fromJSON(needs.plan.outputs.shards) }}',
    ]) {
      expect(problems(workflow(`${runsOn}\nenvironment: production\n${SECRET}`))).toEqual([])
    }
  })
})

describe('a job whose runner the file does not settle', () => {
  it('holds nothing', () => {
    for (const [runsOn, from] of [
      ['runs-on: ${{ inputs.runner }}', 'inputs'],
      ['runs-on: ${{ github.event.inputs.runner }}', 'github'],
      ['runs-on: ${{ needs.pick.outputs.runner }}', 'needs'],
      ["runs-on: ${{ github.event['inputs'].runner }}", 'github'],
      ["runs-on: ${{ github['event'].client_payload.runner }}", 'github'],
      ['runs-on: ${{ matrix.runner }}\nstrategy:\n  matrix:\n    include: ${{ fromJSON(needs.list.outputs.rows) }}', 'needs'],
      ['runs-on: ${{ vars[github.ref_name] }}', 'vars'],
      ['runs-on: ${{ matrix.runner }}\nstrategy:\n  matrix: ${{ fromJSON(needs.list.outputs.matrix) }}', 'needs'],
    ]) {
      expect(problems(workflow(`${runsOn}\nenvironment: production`))).toEqual([`takes its runner from ${from}, which may be the untrusted pool, and names an environment`])
      expect(problems(workflow(runsOn))).toEqual([])
    }
  })
})

describe('checkFiles', () => {
  it('names the file and the job of each problem, and reads every job', () => {
    const text = `jobs:\n  safe:\n    ${TRUSTED}\n    environment: a\n  unsafe:\n    ${POOL}\n    environment: a\n`
    expect(checkFiles([{ path: 'a.yml', text }])).toEqual([{ file: 'a.yml', job: 'unsafe', problem: 'runs on the untrusted pool and names an environment' }])
  })

  it('reads a job another job’s alias repeats', () => {
    const text = `jobs:\n  safe:\n    ${TRUSTED}\n    env: &env\n      TOKEN: \${{ secrets.DEPLOY_TOKEN }}\n  unsafe:\n    ${POOL}\n    env: *env\n`
    expect(checkFiles([{ path: 'a.yml', text }])).toEqual([{ file: 'a.yml', job: 'unsafe', problem: NAMED }])
  })

  it('fails a file it cannot check, and goes on to the next', () => {
    for (const [text, why] of [
      ['jobs:\n  a: {', /cannot be checked: line 2/],
      ['on: push\n', /it has no jobs/],
      ['jobs:\n  a: none\n', /the job a is not a mapping/],
      ['jobs:\n  a:\n    steps: []\n', /neither runs-on nor uses/],
    ]) {
      const [bad, next] = checkFiles([
        { path: 'bad.yml', text },
        { path: 'next.yml', text: workflow(`${POOL}\nenvironment: a`) },
      ])
      expect(bad.file).toBe('bad.yml')
      expect(bad.problem).toMatch(why)
      expect(next.file).toBe('next.yml')
    }
  })
})

describe('expressions and references', () => {
  it('reads an expression to its closing braces, quoted ones aside, and to the end when it has none', () => {
    expect(expressions("a ${{ x }} b ${{ '}}' }} ${{ secrets.A")).toEqual([' x ', " '}}' ", ' secrets.A'])
  })

  it('does not take a property or a function for a context', () => {
    expect(references('github.secrets.A && secrets(1)').map(ref => ref.context)).toEqual(['github'])
  })
})

describe('names', () => {
  it('splits on lines and commas, and refuses what is not a name', () => {
    expect(names(' A_1,b\n\n C \n')).toEqual(['A_1', 'b', 'C'])
    expect(() => names('vars.CI_RUNNER')).toThrow('"vars.CI_RUNNER" is not the name')
  })
})

describe('the action', () => {
  const main = fileURLToPath(new URL('main.mjs', import.meta.url))
  const run = (files, env = {}) => {
    const root = mkdtempSync(join(tmpdir(), 'untrusted-pool-'))
    try {
      mkdirSync(join(root, '.github/workflows'), { recursive: true })
      for (const [name, text] of Object.entries(files)) writeFileSync(join(root, '.github/workflows', name), text)
      const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(INPUT_|GITHUB_)/.test(name)))
      return spawnSync(process.execPath, [main], { cwd: root, env: { ...inherited, ...env }, encoding: 'utf8' })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }

  it('fails the step, naming the file and the job', () => {
    const result = run({ 'ci.yml': workflow(`${POOL}\n${SECRET}`), 'ok.yaml': workflow(TRUSTED), 'notes.md': 'jobs:' })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain(`::error file=.github/workflows/ci.yml,title=Untrusted runner pool::.github/workflows/ci.yml: the job build ${NAMED}`)
    expect(result.stderr).not.toContain('ok.yaml')
  })

  it('takes pool-variables and allowed-secrets from its inputs', () => {
    const files = { 'ci.yml': workflow(`runs-on: \${{ vars.PR_POOL }}\n${SECRET}`) }
    expect(run(files).status).toBe(0)
    expect(run(files, { 'INPUT_POOL-VARIABLES': 'PR_POOL' }).status).toBe(1)
    expect(run(files, { 'INPUT_POOL-VARIABLES': 'PR_POOL', 'INPUT_ALLOWED-SECRETS': 'DEPLOY_TOKEN' }).status).toBe(0)
  })

  it('fails when there is no workflow to read, or the folder is not there', () => {
    expect(run({}).stderr).toContain('no workflow files in .github/workflows')
    expect(run({}).status).toBe(1)
    expect(run({}, { INPUT_DIRECTORY: 'nowhere' }).status).toBe(1)
  })
})
