// Agents wrap the requested JSON in prose or a fenced block. These helpers find the
// explicit envelope in that text; they never infer a result from the prose itself.

function balancedEnd(text: string, start: number): number {
  let depth = 0, quoted = false
  for (let index = start; index < text.length; index++) {
    const c = text[index]
    if (quoted) {
      if (c === '\\') index++
      else if (c === '"') quoted = false
      continue
    }
    if (c === '"') quoted = true
    else if (c === '{') depth++
    else if (c === '}' && --depth === 0) return index + 1
  }
  return -1
}

/**
 * Agents often forget the last brace of the nested envelope. Only that exact slip is
 * closed: the envelope starts here, the text ends with a brace and one more makes it
 * valid JSON. A truncated answer never ends that way inside a string, so it is refused.
 */
function closeLastBrace(text: string, start: number, key: string): string | undefined {
  const rest = text.slice(start).replace(/\s*```\s*$/, '').trimEnd()
  return rest.endsWith('}') && /^\{\s*"([^"]+)"\s*:/.exec(rest)?.[1] === key ? rest + '}' : undefined
}

/** Every top-level JSON object in the text that has the given key, in order. */
export function envelopesIn(text: string, key: string): Record<string, unknown>[] {
  if (!text.includes(`"${key}"`)) return []
  const found: Record<string, unknown>[] = []
  for (let start = text.indexOf('{'); start >= 0; start = text.indexOf('{', start)) {
    const end = balancedEnd(text, start)
    const source = end > 0 ? text.slice(start, end) : closeLastBrace(text, start, key)
    if (source) {
      try {
        const value: unknown = JSON.parse(source)
        if (value && typeof value === 'object' && !Array.isArray(value) && Object.hasOwn(value, key)) found.push(value as Record<string, unknown>)
        if (end < 0) break
        start = end
        continue
      } catch { /* Not JSON: try the next brace. */ }
    }
    start++
  }
  return found
}
