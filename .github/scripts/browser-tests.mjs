"use strict"

//@ts-check

/**
 * @file browser-tests.mjs
 * @description CI check: serves repository on localhost, opens tests-runner.html in headless Chromium and fails when
 * any test fails or does not finish, any error is logged into console, page throws an error or shows a dialog ( alert ).
 * Usage: `node .github/scripts/browser-tests.mjs` ( run `npm ci` and `npx playwright install chromium` first )
 * Optional env `CHROMIUM_PATH` points to already installed Chromium binary instead of the Playwright one.
 */

import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { dirname, extname, join, normalize } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'

const ROOT = join( dirname( fileURLToPath( import.meta.url ) ), '..', '..' )
const TEST_PAGE = '/tests-runner.html'
const SPEC_NAME = 'styleSwitchSpec' // from the import map in the test page
const TIMEOUT_MS = 60000

/** @type {Record<string, string>} */
const CONTENT_TYPES = {
	'.html': 'text/html; charset=utf-8',
	'.js': 'text/javascript; charset=utf-8',
	'.mjs': 'text/javascript; charset=utf-8',
	'.css': 'text/css; charset=utf-8',
	'.json': 'application/json; charset=utf-8',
	'.ico': 'image/x-icon',
	'.png': 'image/png',
}

/** @type {(request: import('node:http').IncomingMessage, response: import('node:http').ServerResponse) => Promise<void>} */
const serveFile = async ( request, response ) =>
{
	const urlPath = decodeURIComponent( new URL( request.url ?? '/', 'http://localhost' ).pathname )
	const filePath = normalize( join( ROOT, urlPath ) )
	if ( !filePath.startsWith( ROOT ) ) {
		response.writeHead( 403 ).end()
		return
	}
	try {
		const body = await readFile( filePath )
		response.writeHead( 200, { 'Content-Type': CONTENT_TYPES[ extname( filePath ) ] ?? 'application/octet-stream' } )
		response.end( body )
	} catch {
		response.writeHead( 404 ).end()
	}
}

const server = createServer( serveFile )
await new Promise( ( resolve ) => server.listen( 0, '127.0.0.1', () => resolve( undefined ) ) )
const address = /** @type {import('node:net').AddressInfo} */ ( server.address() )

const browser = await chromium.launch( { executablePath: process.env.CHROMIUM_PATH || undefined } )
const page = await browser.newPage()

/** @type {Array<string>} */
const problems = []
let passedCount = 0

page.on( 'console', ( message ) =>
{
	if ( message.type() === 'error' ) {
		problems.push( `console.error: ${ message.text() }` )
	}
} )
page.on( 'pageerror', ( error ) => problems.push( `page error: ${ error.message }` ) )
page.on( 'requestfailed', ( request ) => problems.push( `request failed: ${ request.url() }` ) )
page.on( 'dialog', async ( dialog ) =>
{
	problems.push( `dialog ( ${ dialog.type() } ): ${ dialog.message() }` )
	await dialog.dismiss()
} )

try {
	await page.goto( `http://127.0.0.1:${ address.port }${ TEST_PAGE }`, { waitUntil: 'load' } )

	// the page has already imported the same module, so tests don't run again, this only waits for their end
	const isFinished = await Promise.race( [
		page.evaluate( async ( specName ) => Boolean( await import( specName ) ), SPEC_NAME ),
		wait( TIMEOUT_MS, false, { ref: false } ),
	] )
	passedCount = await page.evaluate( () => window.ictestResults?.passed ?? 0 )
	if ( !isFinished ) {
		problems.push( `tests did not finish in ${ TIMEOUT_MS / 1000 } seconds` )
	}
} catch ( error ) {
	problems.push( `tests were interrupted: ${ error instanceof Error ? error.message : String( error ) }` )
} finally {
	await browser.close()
	server.close()
}

if ( passedCount === 0 ) {
	problems.push( 'no passed test found, tests probably did not run at all' )
}

if ( problems.length ) {
	for ( const problem of problems ) {
		console.error( `✗ ${ problem }` )
	}
	process.exitCode = 1
} else {
	console.log( `✓ ${ passedCount } tests passed in Chromium` )
}
