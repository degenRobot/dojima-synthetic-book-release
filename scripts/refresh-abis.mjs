import { readFileSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'

const contracts = ['SyntheticQueueBook']
const source = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()

for (const name of contracts) {
  const artifact = new URL(`../contracts/out/${name}.sol/${name}.json`, import.meta.url)
  const { abi, bytecode } = JSON.parse(readFileSync(artifact, 'utf8'))
  const output = name === 'GatewaySubAccount' ? { source, abi, bytecode: bytecode.object } : { source, abi }
  writeFileSync(new URL(`../app/src/book/abi/${name}.json`, import.meta.url), JSON.stringify(output, null, 2) + '\n')
}
