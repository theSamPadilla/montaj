/**
 * puppeteer.js: puppeteer, but a browser whose start fails is ended at once. The render scripts import puppeteer from here.
 *
 * puppeteer itself gives such a browser five more seconds, then deletes its profile folder, and only then ends it. Windows
 * deletes no file that is in use: there the browser ran on, and the failed deletion, a rejection nobody waits for, ended the
 * whole process about 16 s after the start, though the second try had worked (MEASURED, puppeteer 22.15: 20 of 20 exports).
 * puppeteer 25.13 ends the browser first, and a folder that stays is no error there: from that version on, drop this file.
 */
import puppeteer, { ChromeLauncher } from 'puppeteer'

const { closeBrowser, cleanUserDataDir } = ChromeLauncher.prototype

/** No `connection`: the browser never said where it listens. The start's own error is already on its way to the caller. */
ChromeLauncher.prototype.closeBrowser = async function (chrome, connection) {
  if (connection) return closeBrowser.call(this, chrome, connection)
  const { exitCode, signalCode } = chrome.nodeProcess
  try {
    if (exitCode === null && signalCode === null) {
      chrome.kill()
      await chrome.hasClosed() // on a very busy PC Windows takes a minute to end it, and its files are in use until then
    }
    await chrome.close() // deletes the profile folder
  } catch {
    // It could not be ended (access denied, say). Nobody waits for this, so nobody could be told.
  }
}

/** A profile folder that cannot be deleted stays in the temp folder: no reason to lose an export. */
ChromeLauncher.prototype.cleanUserDataDir = async function (...args) {
  await cleanUserDataDir.apply(this, args).catch(() => {})
}

export default puppeteer
