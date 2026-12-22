#!/usr/bin/env node
/** The untrusted-pool-check action's entry: checks every workflow file in the folder and fails the step with each problem as an error. */
import { readdirSync, readFileSync } from 'node:fs'

import { input, oneLine, summarise } from '../lib/actions.mjs'
import { checkFiles, names } from './check.mjs'

const title = 'Untrusted runner pool'
/** A workflow command's property: `%`, a line break, `:` and `,` would end or change it. */
const property = text => String(text).replace(/[%\r\n:,]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`)

try {
  const directory = (input('directory') || '.github/workflows').replace(/\/+$/, '')
  const poolVariables = names(input('pool-variables'))
  const files = readdirSync(directory)
    .filter(name => /\.ya?ml$/.test(name))
    .sort()
    .map(name => ({ path: `${directory}/${name}`, text: readFileSync(`${directory}/${name}`, 'utf8') }))
  if (files.length === 0) throw new Error(`no workflow files in ${directory}`)

  const problems = checkFiles(files, {
    poolVariables: poolVariables.length > 0 ? poolVariables : undefined,
    allowedSecrets: names(input('allowed-secrets')),
  })
  for (const { file, job, problem } of problems) {
    const line = job === null ? `${file} ${problem}` : `${file}: the job ${job} ${problem}`
    console.error(`::error file=${property(file)},title=${title}::${oneLine(line).replace(/%/g, '%25')}`)
  }
  const verdict = problems.length > 0 ? `${problems.length} problem(s)` : 'no job on the untrusted pool holds a secret or names an environment'
  summarise(`${title}: ${files.length} workflow file(s) in ${directory}, ${verdict}.`)
  console.log(`${files.length} workflow file(s) in ${directory}: ${verdict}.`)
  if (problems.length > 0) process.exit(1)
} catch (error) {
  console.error(`::error title=${title}::${oneLine(error.message).replace(/%/g, '%25')}`)
  process.exit(1)
}
