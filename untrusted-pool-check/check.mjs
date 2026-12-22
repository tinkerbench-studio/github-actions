/**
 * The rule: a job that can run on a runner pool which runs pull request code holds no secret and names no environment.
 *
 * It reads what a workflow file says. A job is on that pool when its `runs-on`, or what `runs-on` takes from the job's matrix, reads
 * one of the pool variables; a job that calls a reusable workflow, when its `with` hands one on. When `runs-on` takes the runner from
 * something the file does not settle (an input, another job's output), the job cannot be placed, and it must hold nothing either.
 */
import { parseYaml } from './yaml.mjs'

const isMap = node => node !== null && typeof node === 'object' && !Array.isArray(node)

/** Every string in a node, keys included. An alias makes one node appear twice; it is walked once. */
const strings = (node, seen = new Set()) => {
  if (typeof node === 'string') return [node]
  if (node === null || typeof node !== 'object' || seen.has(node)) return []
  seen.add(node)
  return Object.entries(node).flatMap(([key, value]) => [...(Array.isArray(node) ? [] : [key]), ...strings(value, seen)])
}

/** The inside of each `${{ }}` in a string. A `}}` inside a quoted string does not close it; one never closed runs to the end. */
export const expressions = text => {
  const found = []
  let from = text.indexOf('${{')
  while (from !== -1) {
    let at = from + 3
    let inString = false
    while (at < text.length && (inString || !text.startsWith('}}', at))) {
      if (text[at] === "'") inString = !inString
      at++
    }
    found.push(text.slice(from + 3, at))
    from = text.indexOf('${{', at)
  }
  return found
}

/**
 * The contexts an expression reads, as `{ context, name }`: `secrets.A` and `secrets['A']` name `A`; the context whole, `.*` or an
 * index worked out at run time (`toJSON(secrets)`, `secrets[matrix.key]`) has the name null. Text in quotes is not read.
 */
export const references = expression => {
  const tokens = expression.match(/'(?:[^']|'')*'?|[A-Za-z_][A-Za-z0-9_-]*|\S/g) ?? []
  const found = []
  tokens.forEach((token, i) => {
    if (!/^[A-Za-z_]/.test(token) || tokens[i - 1] === '.') return
    let name = null
    if (tokens[i + 1] === '.' && /^[A-Za-z_]/.test(tokens[i + 2] ?? '')) name = tokens[i + 2]
    else if (tokens[i + 1] === '[' && tokens[i + 2]?.startsWith("'") && tokens[i + 3] === ']') name = tokens[i + 2].slice(1, -1)
    else if (tokens[i + 1] === '(') return
    found.push({ context: token.toLowerCase(), name, rest: tokens.slice(i + 1, i + 7).join('') })
  })
  return found
}

const referencesIn = node => strings(node).flatMap(text => expressions(text).flatMap(references))

/** The `if:` of a job and of its steps is an expression with or without `${{ }}`. */
const bareConditions = job =>
  [job, ...(Array.isArray(job.steps) ? job.steps : [])]
    .map(holder => (isMap(holder) ? holder.if : undefined))
    .filter(condition => typeof condition === 'string' && !condition.includes('${{'))
    .flatMap(references)

const readsPool = (refs, pool) => refs.some(ref => ref.context === 'vars' && ref.name !== null && pool.has(ref.name.toUpperCase()))

/** What a runner could be taken from that the workflow file alone does not settle. */
const unsettled = refs =>
  refs.find(
    ref =>
      ['inputs', 'needs', 'env', 'steps'].includes(ref.context) ||
      (ref.context === 'vars' && ref.name === null) ||
      (ref.context === 'github' && /^(\.|\[')event('\])?(\.|\[')(inputs|client_payload)/i.test(ref.rest)),
  )

/**
 * The parts of a job's matrix that can give `matrix.<key>` its value: that key's own list and its place in each `include` entry, or the
 * whole of a matrix or an `include` that is itself worked out at run time.
 */
const matrixValues = (job, key) => {
  const matrix = job.strategy?.matrix
  if (key === null || !isMap(matrix)) return job.strategy
  const own = name => Object.entries(isMap(name) ? name : {}).find(([other]) => other.toLowerCase() === key.toLowerCase())?.[1]
  const include = Array.isArray(matrix.include) ? matrix.include.map(entry => (isMap(entry) ? own(entry) : entry)) : matrix.include
  return [own(matrix), include].filter(part => part !== undefined)
}

/** 'pool', 'other', or the context that leaves the job unplaced. A call of a reusable workflow is placed by what its `with` hands on. */
const placement = (job, pool) => {
  const call = job.uses !== undefined
  const refs = referencesIn(call ? job.with : job['runs-on'])
  refs.push(...refs.filter(ref => ref.context === 'matrix').flatMap(ref => referencesIn(matrixValues(job, ref.name))))
  if (readsPool(refs, pool)) return 'pool'
  // What a call hands on may be anything, not only a runner.
  if (call) return 'other'
  const open = unsettled(refs)
  return open ? open.context : 'other'
}

/** What the job holds that a job on the pool must not, one line each. */
const holdings = (job, shared, allowed) => {
  const held = []
  if (job.environment !== undefined) held.push('names an environment')
  if (job.secrets === 'inherit') held.push('hands every secret on (secrets: inherit)')
  const secrets = new Map()
  for (const ref of [...referencesIn(job), ...bareConditions(job), ...shared]) {
    if (ref.context !== 'secrets') continue
    if (ref.name === null) secrets.set('', 'reads every secret, or one named at run time')
    else if (!allowed.has(ref.name.toUpperCase())) secrets.set(ref.name.toUpperCase(), `names the secret ${ref.name}`)
  }
  return [...held, ...secrets.values()]
}

/**
 * The problems of one workflow file, as `{ job, problem }`. `poolVariables` are the names of the `vars` that pick the pool, and
 * `allowedSecrets` the secrets a job there may hold besides GITHUB_TOKEN. Throws on a file it cannot read.
 */
export const checkWorkflow = (text, { poolVariables = ['CI_RUNNER'], allowedSecrets = [] } = {}) => {
  const pool = new Set(poolVariables.map(name => name.toUpperCase()))
  const allowed = new Set(['GITHUB_TOKEN', ...allowedSecrets].map(name => name.toUpperCase()))
  const workflow = parseYaml(text)
  if (!isMap(workflow) || !isMap(workflow.jobs)) throw new Error('it has no jobs')
  // The workflow's own `env` reaches every job.
  const shared = referencesIn(workflow.env)

  return Object.entries(workflow.jobs).flatMap(([id, job]) => {
    if (!isMap(job)) throw new Error(`the job ${id} is not a mapping`)
    if (job.uses === undefined && job['runs-on'] === undefined) throw new Error(`the job ${id} has neither runs-on nor uses`)
    const placed = placement(job, pool)
    if (placed === 'other') return []
    const where = placed === 'pool' ? 'runs on the untrusted pool' : `takes its runner from ${placed}, which may be the untrusted pool,`
    return holdings(job, shared, allowed).map(held => ({ job: id, problem: `${where} and ${held}` }))
  })
}

/** Each problem of each file (`{ path, text }`), as `{ file, job, problem }`. A file that cannot be read is a problem, with no job. */
export const checkFiles = (files, options) =>
  files.flatMap(({ path, text }) => {
    try {
      return checkWorkflow(text, options).map(found => ({ file: path, ...found }))
    } catch (error) {
      return [{ file: path, job: null, problem: `cannot be checked: ${error.message}` }]
    }
  })

/** A list input: names one a line or comma-separated. Anything that is not a name is refused. */
export const names = text => {
  const list = text.split(/[\n,]/).map(name => name.trim()).filter(Boolean)
  const bad = list.find(name => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name))
  if (bad !== undefined) throw new Error(`"${bad}" is not the name of a variable or a secret`)
  return list
}
