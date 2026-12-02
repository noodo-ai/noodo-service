import { existsSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn, spawnSync } from 'node:child_process'

/** @param {string} version */
function supportsSqlite(version) {
  const match = /^v?22\.(\d+)\.\d+$/.exec(version)
  return match !== null && Number(match[1]) >= 13
}

/** @param {string} executable @param {string} version @param {string} nvmRoot @returns {string} */
export function selectNode22(executable, version, nvmRoot) {
  if (supportsSqlite(version)) return executable
  const versions = join(nvmRoot, 'versions', 'node')
  const installed = existsSync(versions)
    ? readdirSync(versions)
        .filter((name) => name.startsWith('v') && supportsSqlite(name))
        .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
    : []
  const candidate = installed
    .map((name) => join(versions, name, 'bin', 'node'))
    .find(existsSync)
  if (!candidate)
    throw new Error(
      'Node.js 22.13 or later in the 22.x line is required. Run nvm install 22 and nvm use, then npm ci.',
    )
  return candidate
}

function run() {
  let executable
  try {
    executable = selectNode22(
      process.execPath,
      process.versions.node,
      process.env.NVM_DIR ?? join(homedir(), '.nvm'),
    )
    const checked = spawnSync(executable, ['-p', 'process.versions.node'], {
      encoding: 'utf8',
    })
    if (checked.status !== 0 || !supportsSqlite(checked.stdout?.trim() ?? ''))
      throw new Error(
        'The selected executable must run Node.js 22.13 or later in the 22.x line. Run nvm install 22 and npm ci.',
      )
    if (executable !== process.execPath)
      console.log(`Using Node.js ${checked.stdout.trim()} for noodo-service.`)
  } catch (error) {
    console.error(
      error instanceof Error
        ? error.message
        : 'Node.js 22 could not be selected.',
    )
    process.exitCode = 1
    return
  }
  const child = spawn(executable, process.argv.slice(2), {
    stdio: 'inherit',
    env: {
      ...process.env,
      PATH: `${dirname(executable)}${process.platform === 'win32' ? ';' : ':'}${process.env.PATH ?? ''}`,
    },
  })
  const interrupt = () => child.kill('SIGINT')
  const terminate = () => child.kill('SIGTERM')
  process.on('SIGINT', interrupt)
  process.on('SIGTERM', terminate)
  child.once('error', () => {
    console.error('Node.js 22 could not start the service command.')
    process.exitCode = 1
  })
  child.once('exit', (code, signal) => {
    process.off('SIGINT', interrupt)
    process.off('SIGTERM', terminate)
    process.exitCode = code ?? (signal === 'SIGINT' ? 130 : 1)
  })
}
if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
)
  run()
