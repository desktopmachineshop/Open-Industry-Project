// Installs the desktop app from its real packages, starts it, and removes it again. For a CI machine: it refuses to
// run elsewhere, because it would replace and then remove the copy of whoever uses the computer.
//
//   node scripts/native-install-check.mjs <Setup.exe>             over the released app, as its updater does
//   node scripts/native-install-check.mjs <Setup.exe> --all-users under Program Files, as software management does
//   node scripts/native-install-check.mjs --start <program>       only start an installed program, ten times (Linux)
//   node scripts/native-install-check.mjs --signed                start a copy of the staged build that is signed with
//                                                                 a throwaway certificate (Windows, as administrator)
//
// With OIP_CORES, the folder where the system writes core files, a crash prints where the program was.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { openNative } from '../e2e/_native-window.mjs'
import { releaseFolder } from './lib/nativePaths.mjs'
import { assemble, FEED, signProgram } from './native-installer.mjs'

if (!process.env.CI) throw Error('This installs and removes the desktop app. It runs only in CI.')
const allUsers = process.argv.includes('--all-users')
const starts = process.argv.includes('--start')
const target = process.argv.slice(2).find(a => !a.startsWith('--'))
const UNINSTALL = 'SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall'

async function until(what, check) {
  for (let i = 0; i < 240; i++) {
    if (check()) return
    await delay(500)
  }
  throw Error('Timed out: ' + what)
}

/** The program shows the editor and finds the native parts beside it. */
async function start(exe) {
  const { page, child } = await openNative({ dir: mkdtempSync(join(tmpdir(), 'oip-start-')), exe,
    size: { width: 1200, height: 800 }, launcher: exe.endsWith('.AppImage') })
  child.on('exit', (code, signal) => { if (code !== 0) console.error('The program ended with', signal ?? code) })
  await page.waitForFunction(() => window.__oip?.store?.getState().projectName, null, { timeout: 60000 })
  assert.ok(await page.evaluate(() => window.crossOriginIsolated))
  const ended = once(child, 'exit')
  // The page has window buttons only on Windows. Elsewhere Chromium closes the page, and the program ends with it.
  if (process.platform === 'win32') await page.evaluate(() => window.__oipNative.window.close(''))
  else await page.close()
  const [code, signal] = await Promise.race([ended, delay(30000, ['still running'], { ref: false })])
  assert.equal(signal ?? code, 0, 'The program did not end cleanly')
  console.log('Started', exe)
}

/** Print the stacks from every core file that is not in `old`. */
function traces(exe, old) {
  // An AppImage is no longer mounted by now. The .deb of the same build has the same files.
  const program = exe.endsWith('.AppImage') ? '/opt/Open Industry Project/open-industry-project' : exe
  const cores = readdirSync(process.env.OIP_CORES).filter(name => !old.includes(name))
  if (!cores.length) console.error('No core file in', process.env.OIP_CORES)
  for (const name of cores) {
    console.error('Core file', name)
    // The library addresses let a frame in Chromium, which has no symbols here, be looked up in its SDK.
    spawnSync('gdb', ['-batch', '-nx', '-ex', 'set solib-search-path ' + dirname(program), '-ex', 'core-file ' + join(process.env.OIP_CORES, name),
      '-ex', 'bt 60', '-ex', 'info registers rip', '-ex', 'info sharedlibrary', '-ex', 'thread apply all bt 20', program],
    { stdio: ['ignore', 2, 2], timeout: 300000 })
  }
}

function entry(hive) {
  const found = spawnSync('reg', ['query', `${hive}\\${UNINSTALL}`, '/s', '/f', 'Open Industry Project', '/d'], { encoding: 'utf8' })
  const key = found.stdout.split(/\r?\n/).find(line => line.startsWith('HKEY_'))?.trim()
  if (!key) return
  const { status, stdout } = spawnSync('reg', ['query', key], { encoding: 'utf8' })
  // The uninstaller can remove the key between the two calls.
  if (status !== 0) return
  const value = name => new RegExp(`^\\s*${name}\\s+REG_SZ\\s+(.+)`, 'm').exec(stdout)?.[1].trim()
  return { version: value('DisplayVersion'), remove: /^"([^"]+)"/.exec(value('QuietUninstallString'))[1] }
}

/** The installer that people have, from the public feed. */
async function released() {
  const feed = await (await fetch(FEED + 'latest.yml')).text()
  const [, name] = /^path:\s*([\w.-]+)\s*$/m.exec(feed)
  const [, sha512] = /^sha512:\s*(\S+)\s*$/m.exec(feed)
  const bytes = Buffer.from(await (await fetch(FEED + name)).arrayBuffer())
  assert.equal(createHash('sha512').update(bytes).digest('base64'), sha512)
  const path = join(mkdtempSync(join(tmpdir(), 'oip-released-')), name)
  writeFileSync(path, bytes)
  return path
}

/** Chromium's starter checks signatures only in a signed program, so the unsigned packages cannot show that a signed
 *  one starts. The certificate is trusted on this machine only, and only during this check. */
async function startSigned() {
  const root = resolve(import.meta.dirname, '../apps/native')
  const { signtoolPath } = createRequire(import.meta.url)(join(root, 'packaging/sign.cjs'))
  const stage = join(root, 'target', releaseFolder)
  const folder = mkdtempSync(join(root, 'target/signed-'))
  const keys = mkdtempSync(join(tmpdir(), 'oip-cert-'))
  const pfx = join(keys, 'test.pfx'), cer = join(keys, 'test.cer')
  const thumbprint = execFileSync('powershell.exe', ['-NoProfile', '-Command', `
$ErrorActionPreference = 'Stop'
$key = [Security.Cryptography.RSA]::Create(2048)
$request = New-Object Security.Cryptography.X509Certificates.CertificateRequest('CN=OIP signing test', $key, 'SHA256', [Security.Cryptography.RSASignaturePadding]::Pkcs1)
$uses = New-Object Security.Cryptography.OidCollection
$null = $uses.Add((New-Object Security.Cryptography.Oid('1.3.6.1.5.5.7.3.3')))
$request.CertificateExtensions.Add((New-Object Security.Cryptography.X509Certificates.X509EnhancedKeyUsageExtension($uses, $false)))
$cert = $request.CreateSelfSigned([DateTimeOffset]::Now.AddDays(-1), [DateTimeOffset]::Now.AddDays(1))
[IO.File]::WriteAllBytes($env:OIP_TEST_PFX, $cert.Export('Pfx', 'test'))
[IO.File]::WriteAllBytes($env:OIP_TEST_CER, $cert.Export('Cert'))
$cert.Thumbprint`], { encoding: 'utf8', env: { ...process.env, OIP_TEST_PFX: pfx, OIP_TEST_CER: cer } }).trim()
  try {
    execFileSync('certutil', ['-f', '-addstore', 'Root', cer], { stdio: 'inherit' })
    assemble(stage, folder, '0.0.1')
    signProgram(stage, folder, file => {
      execFileSync(signtoolPath(), ['sign', '/q', '/f', pfx, '/p', 'test', '/fd', 'sha256', file], { stdio: 'inherit' })
      execFileSync(signtoolPath(), ['verify', '/q', '/pa', file], { stdio: 'inherit' })
      return 'the test certificate'
    })
    await start(join(folder, 'Open Industry Project.exe'))
  } finally {
    spawnSync('certutil', ['-delstore', 'Root', thumbprint], { stdio: 'inherit' })
    for (const path of [folder, keys]) rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 })
  }
}

if (process.argv.includes('--signed')) {
  await startSigned()
  console.log('PASS: a signed copy starts')
  process.exit(0)
}
if (starts) {
  // A crash at the end can depend on timing, so one clean run shows little.
  for (let i = 1; i <= 10; i++) {
    const old = process.env.OIP_CORES ? readdirSync(process.env.OIP_CORES) : []
    try {
      await start(resolve(target))
    } catch (error) {
      console.error('Start', i, 'of 10 failed')
      if (process.env.OIP_CORES) {
        // The page can close before the system has written the whole file.
        await delay(5000)
        traces(resolve(target), old)
      }
      throw error
    }
  }
  process.exit(0)
}
const hive = allUsers ? 'HKLM' : 'HKCU'
assert.ok(!entry('HKLM') && !entry('HKCU'), 'The app is installed here already')
const setup = resolve(target)
let before
if (!allUsers) {
  execFileSync(await released(), ['/S'], { stdio: 'inherit' })
  before = entry(hive)
  assert.ok(before, 'The released app did not install')
  console.log('Released version', before.version)
}
execFileSync(setup, allUsers ? ['/S', '/allusers'] : ['/S', '--updated'], { stdio: 'inherit' })
const now = entry(hive)
assert.ok(now, 'The app did not install')
const folder = dirname(now.remove)
const exe = join(folder, 'Open Industry Project.exe')
if (before) {
  assert.equal(folder, dirname(before.remove), 'The update went to another folder')
  assert.notEqual(now.version, before.version)
  assert.ok(!existsSync(join(folder, 'resources/app.asar')), 'Files of the released app are left')
} else {
  assert.ok(folder.toLowerCase().startsWith(process.env.ProgramFiles.toLowerCase()), folder)
  assert.ok(!entry('HKCU'))
}
assert.equal(existsSync(join(folder, 'all-users.txt')), allUsers)
assert.equal(JSON.parse(readFileSync(join(folder, 'release.json'), 'utf8')).version, now.version)
const link = `${hive}\\Software\\Classes\\openindustry\\shell\\open\\command`
assert.ok(execFileSync('reg', ['query', link, '/ve'], { encoding: 'utf8' }).includes(`"${exe}" "%1"`))
await start(exe)
// The uninstaller goes on from a copy of itself after this returns.
execFileSync(now.remove, [allUsers ? '/allusers' : '/currentuser', '/S'], { stdio: 'inherit' })
await until('the app is removed', () => !existsSync(exe) && !entry(hive))
assert.notEqual(spawnSync('reg', ['query', link]).status, 0, 'The link is left')
console.log('PASS: install', allUsers ? 'for all users' : 'over the released app')
process.exit(0)
