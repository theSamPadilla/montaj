// usage: node program.mjs <folder with the built program and its libraries> <whisper.cpp's source>
// The program's code page set to UTF-8 as a build would do it: twice (the same bytes?), read back, tried in folders of any name, signed afterwards and tried again.
import { execFileSync, spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

const [built, src] = process.argv.slice(2).map((p) => path.resolve(p))
const work = path.resolve('_p'); fs.rmSync(work, { recursive: true, force: true }); fs.mkdirSync(work)
const say = (...a) => console.log('RESULT', a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' | '))
const sha = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex').slice(0, 16)
let bad = 0
const want = (what, ok, more = '') => { bad += ok ? 0 : 1; say(ok ? 'as it should be' : 'NOT AS IT SHOULD BE', what, more) }

const bin = path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Windows Kits', '10', 'bin')
const versions = fs.readdirSync(bin).filter((v) => /^\d+(\.\d+)+$/.test(v) && fs.existsSync(path.join(bin, v, 'x64', 'mt.exe')))
  .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }))
const mt = path.join(bin, versions.at(-1), 'x64', 'mt.exe')
say('SDKs with the tool', versions)
const ENTRY = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<assembly xmlns="urn:schemas-microsoft-com:asm.v1" manifestVersion="1.0">
  <application xmlns="urn:schemas-microsoft-com:asm.v3">
    <windowsSettings>
      <activeCodePage xmlns="http://schemas.microsoft.com/SMI/2019/WindowsSettings">UTF-8</activeCodePage>
    </windowsSettings>
  </application>
</assembly>
`
function setUtf8(exe) {
  const manifest = path.join(work, 'x.manifest')
  fs.writeFileSync(manifest, ENTRY)
  execFileSync(mt, ['-nologo', '-manifest', manifest, `-updateresource:${exe};#1`], { stdio: 'inherit' })
  execFileSync(mt, ['-nologo', `-inputresource:${exe};#1`, `-out:${manifest}`], { stdio: 'inherit' })
  return fs.readFileSync(manifest, 'utf8')
}
/** The small test model, one second of the sample and the words' file in a folder called `name`; null, or why not. */
function reads(dir, name) {
  const at = path.join(work, 'names', name); fs.rmSync(at, { recursive: true, force: true }); fs.mkdirSync(at, { recursive: true })
  const [model, wav, words] = ['model.bin', 'speech.wav', 'words'].map((n) => path.join(at, n))
  fs.copyFileSync(path.join(src, 'models', 'for-tests-ggml-tiny.en.bin'), model); fs.copyFileSync(path.join(src, 'samples', 'jfk.wav'), wav)
  const r = spawnSync(path.join(dir, 'whisper-cli.exe'), ['-m', model, '-f', wav, '-d', '1000', '-oj', '-of', words], { cwd: dir, encoding: 'utf8', timeout: 60_000 })
  if (r.status !== 0) return `ends with ${r.status}: ${String(r.stderr).trim().split('\n').at(-1).slice(0, 160)}`
  return fs.existsSync(`${words}.json`) ? null : 'no words written'
}
const NAMES = ['Anna', 'Pat O\'Neil', 'Zoë', 'Łukasz', '李', "Zoë O'Neil Łukasz 李"]
const copy = (n) => { const d = path.join(work, n); fs.cpSync(built, d, { recursive: true }); return d }
const [asBuilt, one, two] = [copy('as-built'), copy('one'), copy('two')]
const exe = (d) => path.join(d, 'whisper-cli.exe')

say('as built', Object.fromEntries(NAMES.map((n) => [n, reads(asBuilt, n) ?? 'works'])))
want('as built it fails in the folder with foreign letters', reads(asBuilt, NAMES.at(-1)) !== null)
const manifest = setUtf8(exe(one)); setUtf8(exe(two))
say('the manifest now', manifest.replace(/\s+/g, ' '))
want('its two settings are both in it', /activeCodePage[^>]*>\s*UTF-8\s*</.test(manifest) && /requestedExecutionLevel level="asInvoker"/.test(manifest))
want('done twice, the same bytes', sha(exe(one)) === sha(exe(two)), { before: `${sha(exe(asBuilt))}, ${fs.statSync(exe(asBuilt)).size} bytes`, after: `${sha(exe(one))}, ${fs.statSync(exe(one)).size} bytes` })
const now = Object.fromEntries(NAMES.map((n) => [n, reads(one, n) ?? 'works']))
want('with the setting it works in every folder', Object.values(now).every((x) => x === 'works'), now)

// Signed afterwards, with a certificate this throwaway machine trusts.
fs.writeFileSync(path.join(work, 'sign.ps1'), `$ErrorActionPreference = 'Stop'
$c = New-SelfSignedCertificate -Type CodeSigningCert -Subject 'CN=Throwaway' -CertStoreLocation Cert:\\CurrentUser\\My
Export-Certificate -Cert $c -FilePath '${work}\\c.cer' | Out-Null
Import-Certificate -FilePath '${work}\\c.cer' -CertStoreLocation Cert:\\LocalMachine\\Root | Out-Null
Set-AuthenticodeSignature -FilePath '${exe(one)}' -Certificate $c -HashAlgorithm SHA256 | Out-Null
(Get-AuthenticodeSignature -FilePath '${exe(one)}').Status.ToString()
`)
const status = execFileSync('pwsh.exe', ['-NoProfile', '-File', path.join(work, 'sign.ps1')], { encoding: 'utf8' }).trim()
want('signed afterwards the signature is valid', status === 'Valid', status)
const signed = Object.fromEntries(NAMES.map((n) => [n, reads(one, n) ?? 'works']))
want('signed it works in every folder', Object.values(signed).every((x) => x === 'works'), signed)
// The other way round: a setting put in after the signing.
const late = copy('late')
fs.writeFileSync(path.join(work, 'sign2.ps1'), `$ErrorActionPreference = 'Stop'
$c = Get-ChildItem Cert:\\CurrentUser\\My | Where-Object Subject -eq 'CN=Throwaway' | Select-Object -First 1
Set-AuthenticodeSignature -FilePath '${exe(late)}' -Certificate $c -HashAlgorithm SHA256 | Out-Null
(Get-AuthenticodeSignature -FilePath '${exe(late)}').Status.ToString()
`)
const first = execFileSync('pwsh.exe', ['-NoProfile', '-File', path.join(work, 'sign2.ps1')], { encoding: 'utf8' }).trim()
let after
try { setUtf8(exe(late)); after = execFileSync('pwsh.exe', ['-NoProfile', '-Command', `(Get-AuthenticodeSignature -FilePath '${exe(late)}').Status.ToString()`], { encoding: 'utf8' }).trim() } catch (e) { after = `the tool refuses: ${String(e.message).slice(0, 200)}` }
want('put in after the signing, the signature is broken', first === 'Valid' && after !== 'Valid', { first, after })
say(bad, 'not as they should be')
process.exit(bad ? 1 : 0)
