/**
 * puppeteer.js: puppeteer, but a browser whose start fails is ended at once. The render scripts import puppeteer from here.
 *
 * puppeteer itself gives such a browser five more seconds, then deletes its profile folder, and only then ends it. Windows
 * deletes no file that is in use: there the browser ran on, and the failed deletion, a rejection nobody waits for, ended the
 * whole process about 16 s after the start, though the second try had worked (MEASURED, puppeteer 22.15: 20 of 20 exports).
 * puppeteer 25.13 ends the browser first, and a folder that stays is no error there: from that version on, drop this file.
 */
import { basename } from 'node:path'
import puppeteer, { ChromeLauncher } from 'puppeteer'

const { closeBrowser, cleanUserDataDir } = ChromeLauncher.prototype
/** How long a browser that was told to end is waited for when there is nothing else left to do. */
const END_LIMIT_MS = 20_000

/** No `connection`: the browser never said where it listens. The start's own error is already on its way to the caller. */
ChromeLauncher.prototype.closeBrowser = async function (chrome, connection) {
  if (connection) return closeBrowser.call(this, chrome, connection)
  const { exitCode, signalCode } = chrome.nodeProcess
  let late
  try {
    if (exitCode === null && signalCode === null) {
      chrome.kill()
      // Its files are in use until it has ended, for which Windows takes a minute on a very busy PC.
      await Promise.race([chrome.hasClosed(), new Promise((_, no) => { late = setTimeout(no, END_LIMIT_MS, new Error(`still there after ${END_LIMIT_MS / 1000} s`)) })])
    }
    await chrome.close() // deletes the profile folder
  } catch (err) {
    letGo(chrome, err)
  } finally {
    clearTimeout(late)
  }
}

/**
 * A browser that cannot be ended (access denied, say) runs on, and this process ends without it. It would stay for as long as
 * the browser does, long after the film was written, and nobody would know why.
 */
function letGo(chrome, err) {
  const { pid, stdio } = chrome.nodeProcess
  console.error(`[montaj render] a browser that did not start could not be ended either and is left behind (process ${pid}): ${String(err.message).split('\nError cause: ').pop().split('\n')[0]}`)
  // As this process exits, puppeteer tries once more, and an error there would make a failure of a finished export.
  const { kill } = chrome
  chrome.kill = () => { try { kill.call(chrome) } catch { /* said above */ } }
  for (const held of [chrome.nodeProcess, ...stdio]) held?.unref()
}

/** A profile folder that cannot be deleted stays in the temp folder: no reason to lose an export. */
ChromeLauncher.prototype.cleanUserDataDir = async function (folder, ...more) {
  await cleanUserDataDir.call(this, folder, ...more).catch((err) => console.error(`[montaj render] a browser's profile folder stays in the temp folder: ${basename(folder)} (${err.code ?? err.message})`))
}

export default puppeteer
