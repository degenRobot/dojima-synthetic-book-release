import { spawn } from 'node:child_process'

const port = process.env.PORT || '8080'
const environment = { PATH: process.env.PATH, PORT: port, RISEX_NETWORK: 'testnet', KEEPER_CHAIN_ID: '11155931' }
const children = [
  spawn('npm', ['run', 'api'], { env: environment, stdio: 'inherit' }),
  spawn('npm', ['run', 'keeper:book'], { env: environment, stdio: 'inherit' }),
  spawn('npm', ['run', 'dev:app', '--', ...process.argv.slice(2)], {
    env: { ...process.env, VITE_BOOK_API: process.env.VITE_BOOK_API || `http://localhost:${port}` },
    stdio: 'inherit',
  }),
]
const stop = () => {
  for (const child of children) child.kill()
}
for (const child of children) {
  child.once('exit', (code) => {
    if (code) process.exitCode = code
    stop()
  })
  child.once('error', (error) => {
    console.error(error.message)
    process.exitCode = 1
    stop()
  })
}
process.once('SIGTERM', stop)
process.once('SIGINT', stop)
