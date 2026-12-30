"use strict"

//@ts-check

/**
 * @file check-integrity.mjs
 * @description CI check: every `sha256-…` / `sha384-…` / `sha512-…` hash written in HTML, Markdown and PHP files must match
 * the current content of the file referenced on the same line ( importmap `integrity` or `integrity=""` attribute ).
 * Address of a module in importmap `integrity` must be exactly the same as in `imports` ( including `?v=1.0.0` ),
 * otherwise the browser loads the module without checking its hash.
 * Also checks that version in package.json matches `@version` in style-switch.mjs and version line in README.md.
 * Usage: `node .github/scripts/check-integrity.mjs` ( run `npm ci` first, some hashes point into node_modules )
 */

import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, normalize, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join( dirname( fileURLToPath( import.meta.url ) ), '..', '..' )
const CHECKED_EXTENSIONS = [ '.html', '.md', '.php' ]
const HASH_ALGORITHMS = [ 'sha256', 'sha384', 'sha512' ]
const BASE64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/='
const PATH_END_CHARS = [ '?', '#', '"', '\'', '&', ' ', '`', '<', ')' ]

/** @typedef {{ imports?: Record<string, string>, integrity?: Record<string, string> }} Importmap */

/** @type {(fileName: string) => boolean} */
const isCheckedFile = ( fileName ) => CHECKED_EXTENSIONS.some( ( extension ) => fileName.endsWith( extension ) )

/** @type {() => Array<string>} */
const listCheckedFiles = () => readdirSync( ROOT, { withFileTypes: true } )
	.filter( ( entry ) => entry.isFile() && isCheckedFile( entry.name ) )
	.map( ( entry ) => join( ROOT, entry.name ) )

/** @type {(text: string, start: number) => string} */
const readHashValue = ( text, start ) =>
{
	let end = start
	while ( end < text.length && BASE64_CHARS.includes( text[ end ] ) ) {
		end++
	}
	return text.slice( start, end )
}

/** @type {(linePart: string) => string} */
const findReferencedPath = ( linePart ) =>
{
	const pathStart = linePart.lastIndexOf( './' )
	if ( pathStart === -1 ) {
		return ''
	}
	const endPositions = PATH_END_CHARS
		.map( ( char ) => linePart.indexOf( char, pathStart ) )
		.filter( ( position ) => position !== -1 )
	return linePart.slice( pathStart, endPositions.length ? Math.min( ...endPositions ) : linePart.length )
}

/** @type {(filePath: string, algorithm: string) => string} */
const computeHash = ( filePath, algorithm ) => createHash( algorithm ).update( readFileSync( filePath ) ).digest( 'base64' )

/**
 * @description finds all hashes on one line and returns list of problems
 * @type {(line: string, lineNumber: number, sourceFile: string) => Array<string>}
 */
const checkLine = ( line, lineNumber, sourceFile ) =>
{
	/** @type {Array<string>} */
	const problems = []
	for ( const algorithm of HASH_ALGORITHMS ) {
		const prefix = algorithm + '-'
		let position = line.indexOf( prefix )
		while ( position !== -1 ) {
			const expected = readHashValue( line, position + prefix.length )
			const referencedPath = findReferencedPath( line.slice( 0, position ) )
			const location = `${ relative( ROOT, sourceFile ) }:${ lineNumber }`
			if ( referencedPath && expected ) {
				const absolutePath = join( dirname( sourceFile ), referencedPath )
				if ( !existsSync( absolutePath ) ) {
					problems.push( `${ location } file ${ referencedPath } does not exist` )
				} else {
					const actual = computeHash( absolutePath, algorithm )
					if ( actual !== expected ) {
						problems.push( `${ location } ${ referencedPath }: expected ${ prefix }${ expected }, actual ${ prefix }${ actual }` )
					}
				}
			}
			position = line.indexOf( prefix, position + prefix.length )
		}
	}
	return problems
}

/** @type {(text: string) => Array<Importmap>} all importmaps written in the text */
const findImportmaps = ( text ) => text
	.split( 'type="importmap"' )
	.slice( 1 )
	.map( ( part ) => JSON.parse( part.slice( part.indexOf( '>' ) + 1, part.indexOf( '</script>' ) ) ) )

/** @type {(address: string) => string} path without `./` and without parameters like `?v=1.0.0` */
const getFilePath = ( address ) => normalize( address.split( '?' )[ 0 ] )

/**
 * @description finds modules which have a hash, but for a different address than the one in `imports`
 * @type {(importmap: Importmap) => Array<{ imported: string, hashed: string }>}
 */
const findDifferentAddresses = ( { imports = {}, integrity = {} } ) =>
{
	const hashedAddresses = Object.keys( integrity ).filter( ( address ) => integrity[ address ] )
	return Object.values( imports )
		.filter( ( imported ) => !Object.hasOwn( integrity, imported ) )
		.flatMap( ( imported ) => hashedAddresses
			.filter( ( hashed ) => getFilePath( hashed ) === getFilePath( imported ) )
			.map( ( hashed ) => ( { imported, hashed } ) )
		)
}

/** @type {(text: string, address: string) => number} number of the line with this address in `integrity` */
const findHashLineNumber = ( text, address ) => text
	.slice( 0, text.indexOf( JSON.stringify( address ), text.indexOf( '"integrity"' ) ) )
	.split( '\n' )
	.length

/** @type {(text: string, sourceFile: string) => Array<string>} */
const checkImportmaps = ( text, sourceFile ) =>
{
	const fileName = relative( ROOT, sourceFile )
	try {
		return findImportmaps( text ).flatMap( findDifferentAddresses ).map( ( { imported, hashed } ) =>
			`${ fileName }:${ findHashLineNumber( text, hashed ) } address ${ hashed } in "integrity" is not the same as ${ imported } `
			+ 'in "imports", browser would load that file without checking its hash'
		)
	} catch ( error ) {
		return [ `${ fileName } importmap is not valid, ${ error }` ]
	}
}

/** @type {(sourceFile: string) => Array<string>} */
const checkFile = ( sourceFile ) =>
{
	const text = readFileSync( sourceFile, 'utf8' )
	return [
		...text.split( '\n' ).flatMap( ( line, index ) => checkLine( line, index + 1, sourceFile ) ),
		...checkImportmaps( text, sourceFile ),
	]
}

/** @type {(text: string, marker: string) => string} */
const readValueAfter = ( text, marker ) =>
{
	const start = text.indexOf( marker )
	if ( start === -1 ) {
		return ''
	}
	const rest = text.slice( start + marker.length ).trimStart()
	return rest.slice( 0, rest.indexOf( '\n' ) ).split( '`' ).join( '' ).trim()
}

/** @type {() => Array<string>} */
const checkVersions = () =>
{
	const packageVersion = JSON.parse( readFileSync( join( ROOT, 'package.json' ), 'utf8' ) ).version
	const found = {
		'style-switch.mjs @version': readValueAfter( readFileSync( join( ROOT, 'style-switch.mjs' ), 'utf8' ), '@version' ),
		'README.md version': readValueAfter( readFileSync( join( ROOT, 'README.md' ), 'utf8' ), '- version:' ),
	}
	return Object.entries( found )
		.filter( ( [ , version ] ) => version !== packageVersion )
		.map( ( [ place, version ] ) => `${ place } is "${ version }", but package.json version is "${ packageVersion }"` )
}

const problems = [ ...listCheckedFiles().flatMap( checkFile ), ...checkVersions() ]

if ( problems.length ) {
	for ( const problem of problems ) {
		console.error( `✗ ${ problem }` )
	}
	process.exitCode = 1
} else {
	console.log( '✓ all integrity hashes and versions match' )
}
