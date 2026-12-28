/**
 * Text checks shared by names and custom properties.
 *
 * @module
 */

/**
 * Is this code point one that hides or reorders text for a human reviewer? C0 and C1 controls,
 * zero-width characters (U+200B–U+200F), bidi embeddings and overrides (U+202A–U+202E), word
 * joiners and bidi isolates (U+2060–U+2069) and the BOM (U+FEFF). Tab, line feed and carriage
 * return are allowed unless `singleLine`.
 */
function hidden(code: number, singleLine: boolean): boolean {
  if (code === 0x09 || code === 0x0a || code === 0x0d) return singleLine
  return (
    code <= 0x1f ||
    (code >= 0x7f && code <= 0x9f) ||
    (code >= 0x200b && code <= 0x200f) ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2060 && code <= 0x2069) ||
    code === 0xfeff
  )
}

/**
 * Does `text` contain hidden characters? `singleLine` also refuses tabs and line breaks.
 *
 * @example
 * hasHiddenCharacters('invoice\u202Etxt.exe') // true
 */
export function hasHiddenCharacters(text: string, singleLine = false): boolean {
  for (let i = 0; i < text.length; i++) if (hidden(text.charCodeAt(i), singleLine)) return true
  return false
}
