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

/** Every top-level JSON object in the text that has the given key, in order. */
export function envelopesIn(text: string, key: string): Record<string, unknown>[] {
  if (!text.includes(`"${key}"`)) return []
  const found: Record<string, unknown>[] = []
  for (let start = text.indexOf('{'); start >= 0; start = text.indexOf('{', start)) {
    const end = balancedEnd(text, start)
    if (end > 0) {
      try {
        const value: unknown = JSON.parse(text.slice(start, end))
        if (value && typeof value === 'object' && !Array.isArray(value) && Object.hasOwn(value, key)) found.push(value as Record<string, unknown>)
        start = end
        continue
      } catch { /* Not JSON: try the next brace. */ }
    }
    start++
  }
  return found
}
