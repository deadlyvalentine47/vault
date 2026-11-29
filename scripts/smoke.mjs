// Drives the real app in a browser: create a vault, encrypt a file into it,
// lock it, unlock it again, and read the file back. Run against the dev
// server:
//
//   npm run dev          # in one terminal
//   npm run smoke        # in another
//
// Set BRAVE_PATH if the browser lives somewhere other than /usr/bin/brave.
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import puppeteer from 'puppeteer-core'

const URL = process.env.VAULT_URL ?? 'http://localhost:5173/'
const BROWSER = process.env.BRAVE_PATH ?? '/usr/bin/brave'
const PASSWORD = 'correct horse battery staple'
const CONTENT = 'SUPER_SECRET_CONTENT_MARKER'

if (!existsSync(BROWSER)) {
  console.error(`No browser at ${BROWSER}. Set BRAVE_PATH.`)
  process.exit(1)
}

const workdir = mkdtempSync(join(tmpdir(), 'vault-smoke-'))
const source = join(workdir, 'secret.txt')
writeFileSync(source, CONTENT)

const failures = []
const browser = await puppeteer.launch({
  executablePath: BROWSER,
  headless: true,
  args: ['--no-sandbox', '--disable-dev-shm-usage'],
})

try {
  const page = await browser.newPage()
  const consoleErrors = []
  page.on('console', (message) => {
    if (message.type() === 'error') consoleErrors.push(message.text())
  })
  page.on('pageerror', (error) => consoleErrors.push(String(error)))

  await page.goto(URL, { waitUntil: 'networkidle0' })

  // --- the start screen offers local and remote ---
  await page.waitForSelector('.card.start', { timeout: 20000 })
  const options = await page.$$eval('.card.start button', (buttons) =>
    buttons.map((button) => button.textContent?.trim()),
  )
  if (!options.includes('Local account') || !options.includes('Connect to server')) {
    failures.push(`start screen offered ${JSON.stringify(options)}`)
  }
  await page.click('.card.start button')
  console.log('start screen offered both options')

  // --- create the vault ---
  await page.waitForSelector('input[type="password"]')
  await page.type('input[type="text"]', 'tester')
  const passwords = await page.$$('input[type="password"]')
  await passwords[0].type(PASSWORD)
  await passwords[1].type(PASSWORD)
  await page.click('button[type="submit"]')

  await page.waitForSelector('.dropzone', { timeout: 20000 })
  console.log('created a vault')

  // --- encrypt a file into it ---
  const input = await page.$('input[type="file"]')
  await input.uploadFile(source)
  await page.waitForFunction(
    () => document.querySelectorAll('.listing .row').length === 1,
    { timeout: 20000 },
  )
  const listed = await page.$eval('.listing .row .name', (element) => element.textContent)
  if (listed !== 'secret.txt') failures.push(`expected secret.txt in the list, got ${listed}`)
  console.log('encrypted secret.txt into the vault')

  // --- the viewer decrypts and renders it ---
  await page.click('.listing .row .name')
  await page.waitForSelector('.viewer-body pre', { timeout: 20000 })
  const previewed = await page.$eval('.viewer-body pre', (element) => element.textContent)
  if (previewed !== CONTENT) failures.push(`viewer showed ${JSON.stringify(previewed)}`)
  await page.keyboard.press('Escape')
  await page.waitForSelector('.dropzone', { timeout: 20000 })
  console.log('opened secret.txt in the viewer and closed it')

  // --- edit it, save as a new version, then revert ---
  async function clickButton(label) {
    const buttons = await page.$$('button')
    for (const button of buttons) {
      const text = await button.evaluate((element) => element.textContent?.trim())
      if (text === label) {
        await button.click()
        return
      }
    }
    throw new Error(`no button labelled ${label}`)
  }

  await page.click('.listing .row .name')
  await page.waitForSelector('.viewer-body pre', { timeout: 20000 })
  await clickButton('Edit')
  await page.waitForSelector('textarea.editor', { timeout: 20000 })
  await page.$eval('textarea.editor', (element) => {
    element.focus()
    element.setSelectionRange(element.value.length, element.value.length)
  })
  await page.keyboard.type(' EDITED')
  await clickButton('Save as new version')

  await page.waitForSelector('.dropzone', { timeout: 20000 })
  await page.waitForFunction(() => document.querySelectorAll('.listing .row').length === 1, {
    timeout: 20000,
  })
  await page.click('.listing .row .name')
  await page.waitForSelector('.viewer-body pre', { timeout: 20000 })
  const afterEdit = await page.$eval('.viewer-body pre', (element) => element.textContent)
  if (afterEdit !== `${CONTENT} EDITED`) failures.push(`after edit the viewer showed ${JSON.stringify(afterEdit)}`)
  console.log('edited, saved as a new version')

  await clickButton('Revert')
  await page.waitForSelector('.dropzone', { timeout: 20000 })
  await page.waitForFunction(() => document.querySelectorAll('.listing .row').length === 1, {
    timeout: 20000,
  })
  await page.click('.listing .row .name')
  await page.waitForSelector('.viewer-body pre', { timeout: 20000 })
  const afterRevert = await page.$eval('.viewer-body pre', (element) => element.textContent)
  if (afterRevert !== CONTENT) failures.push(`after revert the viewer showed ${JSON.stringify(afterRevert)}`)
  await page.keyboard.press('Escape')
  await page.waitForSelector('.dropzone', { timeout: 20000 })
  console.log('reverted to the original')

  // --- folders: create, open, move a file in ---
  await clickButton('New folder')
  await page.waitForSelector('input[placeholder="Folder name"]', { timeout: 20000 })
  await page.type('input[placeholder="Folder name"]', 'Photos')
  await clickButton('Create')
  await page.waitForSelector('.listing .folder-row', { timeout: 20000 })
  console.log('created a folder')

  await page.click('.listing .folder-row .name')
  await page.waitForSelector('.crumb', { timeout: 20000 })
  const insideNewFolder = await page.$$eval('.listing .row', (rows) => rows.length)
  if (insideNewFolder !== 0) failures.push(`expected an empty folder, found ${insideNewFolder} rows`)

  await page.click('.crumb button')
  await page.waitForSelector('.listing .row:not(.folder-row)', { timeout: 20000 })

  await clickButton('Move')
  await page.waitForSelector('.row-actions select', { timeout: 20000 })
  const targets = await page.$$eval('.row-actions select option', (options) =>
    options.map((option) => option.value),
  )
  const target = targets.find((value) => value !== '' && value !== 'root')
  if (!target) throw new Error('no folder to move into')
  await page.select('.row-actions select', target)
  await page.waitForFunction(
    () => document.querySelectorAll('.listing .row:not(.folder-row)').length === 0,
    { timeout: 20000 },
  )

  await page.click('.listing .folder-row .name')
  await page.waitForSelector('.listing .row:not(.folder-row)', { timeout: 20000 })
  const moved = await page.$eval('.listing .row .name', (element) => element.textContent)
  if (moved !== 'secret.txt') failures.push(`expected secret.txt in the folder, got ${moved}`)
  console.log('moved secret.txt into the folder')

  await page.click('.crumb button')
  await page.waitForSelector('.dropzone', { timeout: 20000 })

  // --- the plaintext must not be sitting in the page or in storage ---
  const leaked = await page.evaluate(async (marker) => {
    const root = await navigator.storage.getDirectory()
    const chunks = []
    for await (const [, handle] of root.entries()) {
      if (handle.kind === 'file') {
        const file = await handle.getFile()
        chunks.push(new TextDecoder().decode(await file.arrayBuffer()))
      }
    }
    return chunks.join('').includes(marker)
  }, CONTENT)
  if (leaked) failures.push('the plaintext is present in browser storage')

  // --- lock, then unlock again ---
  await clickButton('Lock')
  await page.waitForSelector('.card.start', { timeout: 20000 })
  await page.click('.card.start button')
  await page.waitForSelector('input[type="password"]', { timeout: 20000 })
  await page.type('input[type="password"]', PASSWORD)
  await page.click('button[type="submit"]')
  await page.waitForSelector('.listing .row', { timeout: 20000 })
  console.log('locked and unlocked again')

  // --- a wrong password must be refused ---
  await clickButton('Lock')
  await page.waitForSelector('.card.start', { timeout: 20000 })
  await page.click('.card.start button')
  await page.waitForSelector('input[type="password"]', { timeout: 20000 })
  await page.type('input[type="password"]', 'not the password')
  await page.click('button[type="submit"]')
  await page.waitForSelector('.error', { timeout: 20000 })
  console.log('refused a wrong master password')

  if (consoleErrors.length > 0) failures.push(`console errors: ${consoleErrors.join(' | ')}`)
} catch (error) {
  failures.push(String(error))
} finally {
  await browser.close()
  rmSync(workdir, { recursive: true, force: true })
}

if (failures.length > 0) {
  console.error(`\nFAILED:\n- ${failures.join('\n- ')}`)
  process.exit(1)
}
console.log('\nsmoke passed')
